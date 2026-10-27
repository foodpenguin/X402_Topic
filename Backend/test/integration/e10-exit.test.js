// E10：使用者 Exit 與待結算競態、pause、600 筆圈存的 Exit
// 應付債務不可帶走；合法退出一定可以完成（不需要 Gateway 簽名，也不受 pause 影響）。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown, j } = require("./harness");

let env;
let period;
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 10_000000n);
  await env.mintAndDeposit("user2", 6_000000n);
  await env.mintAndDeposit("other", 5_000000n);
  await env.sync();
  period = Number(await env.read.exitManager.getChallengePeriod());
});
after(async () => teardown(env));

test("E10 帶著未上鏈債務發起 Exit：已回報的立即上鏈；一次 Exit 領走扣除債務後的全部餘額", async () => {
  const user = env.address("user");
  // A：已回報 3（未上鏈）；B：圈存 2（未回報）
  const a = await env.issue("user", "provider", 3_000000n);
  await env.report("provider", a.res.body.macaroonId, a.res.body.macaroonIdHash, 3_000000n);
  const b = await env.issue("user", "provider", 2_000000n, 3600);
  assert.equal(b.res.status, 200, j(b.res.body));
  assert.equal(await env.chainBalance("user"), 10_000000n, "debts are not yet on-chain");

  // 使用者繞過 Gateway，要求領走全部 10
  const em = env.contracts(env.wallets.user).exitManager;
  await env.send(em.requestExit(10_000000n));
  await env.sync();
  const exit = await env.prisma.exitRequest.findFirst({ where: { account: user } });
  assert.equal(exit.status, "ACTIVE");
  const exitApi = await env.api("GET", "/user/" + user + "/exit");
  assert.equal(exitApi.body.data[0].status, "ACTIVE");

  // Exit 進行中：Gateway 停止為該帳戶簽發與出金
  const blocked = await env.issue("user", "provider", 1_000000n);
  assert.equal(blocked.res.status, 409);
  assert.equal(blocked.res.body.code, 40049);
  const wd = await env.requestWithdraw("user", "user", 1_000000n);
  assert.equal(wd.status, 409);

  // 挑戰服務：A 直接上鏈結算（扣 3）。B 是發起前簽的一般憑證，結算期限早於可領取時間：
  // 到領取時不是已結算就是已消滅，不需要也不能挑戰。
  const r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.urgentSettled, 1, j(r));
  assert.equal(r.challenged, 0);
  assert.equal(r.errors, 0);
  assert.equal(await env.read.vault.isSettled(a.res.body.macaroonIdHash), true);
  assert.equal(await env.chainBalance("user"), 7_000000n);
  assert.equal((await env.read.exitManager.getExit(user)).claimable, 10_000000n);
  // 任何人想拿 B 來壓低使用者的可領額都會被合約拒絕
  const evB = (await env.api("GET", "/macaroons/" + b.res.body.macaroonId + "/evidence", undefined, await env.authHeaders("provider", b.res.body.macaroonId))).body.evidence;
  await assert.rejects(() =>
    env.send(
      env.contracts(env.wallets.other).exitManager.challenge(user, [env.eip712.normalizeLockAuth(evB.authorization)], [evB.userSignature], [evB.lockAttestation])
    )
  );
  assert.equal((await env.read.exitManager.getExit(user)).claimable, 10_000000n);

  // 期限前不能領
  await assert.rejects(() => env.send(em.finalizeExit()));

  // 申報金額不得超過可用餘額（否則挑戰扣減的是任意大的數字）
  await assert.rejects(() => env.send(env.contracts(env.wallets.user2).exitManager.requestExit(2n ** 255n)));

  await env.warp(3600 + period + 60);
  const usdcBefore = await env.read.usdc.balanceOf(user);
  await env.send(em.finalizeExit());
  const paid = (await env.read.usdc.balanceOf(user)) - usdcBefore;
  // 餘額 7（已扣掉付給供應商的 3）一次領走；B 沒有回報，債務已在可領取前消滅
  assert.equal(paid, 7_000000n, "payout = min(claimable 10, balance 7): the 3 owed to the provider stays with the provider");
  assert.equal(await env.chainBalance("user"), 0n);
  assert.equal(await env.chainBalance("provider"), 3_000000n);

  await env.sync();
  await env.workers.expiry.runOnce();
  // B 一直沒有回報：過結算期限後鏈下圈存釋放；帳本與鏈上一致
  const acct = await env.account("user");
  assert.equal(acct.available, 0n);
  assert.equal(acct.locked, 0n);
  assert.equal((await env.prisma.exitRequest.findUnique({ where: { id: exit.id } })).status, "FINALIZED");
  await env.assertReconciled(assert);

  // Exit 結束後恢復正常：重新入金即可簽發
  await env.mintAndDeposit("user", 1_000000n);
  await env.sync();
  const again = await env.issue("user", "provider", 500000n);
  assert.equal(again.res.status, 200, j(again.res.body));
});

test("E10 pause 期間：入金與 Gateway 出金停止；結算與 Exit 仍可完成（D16）", async () => {
  const other = env.address("other");
  const t = await env.issue("other", "provider", 1_000000n);
  await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 1_000000n);
  const proof = await env.requestWithdraw("other", "user", 1_000000n);
  assert.equal(proof.status, 200, j(proof.body));

  await env.send(env.contracts(env.wallets.owner).vault.pause());
  try {
    // Gateway 簽名出金與入金被暫停
    await assert.rejects(() => env.executeWithdraw("other", proof.body));
    await assert.rejects(() => env.mintAndDeposit("other", 1_000000n));

    // 結算不受影響：供應商收入照常上鏈
    const run = await env.workers.settlement.runOnce();
    assert.equal(run.sent, 1);
    assert.equal(await env.read.vault.isSettled(t.res.body.macaroonIdHash), true);

    // Exit 不受影響
    const em = env.contracts(env.wallets.other).exitManager;
    await env.send(em.requestExit(3_000000n));
    await env.warp(3600 + period + 60);
    const before = await env.read.usdc.balanceOf(other);
    await env.send(em.finalizeExit());
    assert.equal((await env.read.usdc.balanceOf(other)) - before, 3_000000n);
  } finally {
    await env.send(env.contracts(env.wallets.owner).vault.unpause());
  }

  await env.sync();
  // 治理操作留下可見紀錄
  const gov = await env.prisma.governanceEvent.findMany({ where: { eventName: { in: ["Paused", "Unpaused"] } } });
  assert.deepEqual(gov.map((g) => g.eventName).sort(), ["Paused", "Unpaused"]);

  // 未使用的 proof 逾期後回收
  await env.mine(2);
  const rc = await env.workers.reclaim.runOnce();
  assert.equal(rc.reclaimed, 1);
  await env.sync();
  const acct = await env.account("other");
  assert.equal(acct.withdrawPending, 0n);
  assert.equal(acct.available + acct.locked + acct.spentUnposted, await env.chainBalance("other"));
  await env.assertReconciled(assert);
});

test("E10 鏡像落後時簽發的 600 筆圈存：分頁分批全部挑戰，上限保留在 Vault", async () => {
  // 使用者在鏈上發起 Exit，但 Gateway 的鏡像一直沒有同步（模擬 Indexer 嚴重落後；
  // 正式環境的停滯保護會在此時停止簽發，測試環境把該保護關到很寬才重現得出來）。
  const user2 = env.address("user2");
  const em = env.contracts(env.wallets.user2).exitManager;
  await env.send(em.requestExit(6_000000n));
  const onChainExit = await env.read.exitManager.getExit(user2);

  // 8.5 小時後 Gateway 仍不知情，照常簽發 600 張 TTL 1 小時的憑證：
  // 它們的結算期限（到期後 4 小時）晚於可領取時間，領取當下債務可能仍未結算。
  await env.warp(8.5 * 3600);
  const N = 600;
  const cap = 10000n; // 0.01 USDC × 600 = 6 USDC
  for (let i = 0; i < N; i += 20) {
    const batch = await Promise.all(Array.from({ length: Math.min(20, N - i) }, () => env.issue("user2", "provider", cap, 3600)));
    for (const t of batch) assert.equal(t.res.status, 200, j(t.res.body));
  }
  assert.equal((await env.account("user2")).locked, BigInt(N) * cap);

  // 鏡像終於同步：看到進行中的 Exit
  await env.sync();
  const r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.errors, 0, j(r));
  assert.equal(r.challenged, N);
  assert.equal((await env.read.exitManager.getExit(user2)).claimable, 0n);
  assert.equal(await env.read.exitManager.getChallengedTotal(onChainExit.exitId), BigInt(N) * cap);

  await env.sync();
  const mirror = await env.prisma.exitRequest.findFirst({ where: { account: user2 } });
  assert.equal(mirror.claimable, 0n);
  assert.equal(mirror.lastError, null);
  // 鏡像記錄每筆被挑戰的上限（ExitChallengeRecorded；FIX_PLAN C-1／C-2）
  assert.equal(mirror.outstandingChallenged, BigInt(N) * cap);
  assert.equal(await env.read.exitManager.getOutstandingChallenged(onChainExit.exitId), BigInt(N) * cap);
  const r2 = await env.workers.exitChallenger.runOnce();
  assert.equal(r2.challenged, 0, "idempotent across runs");

  // 可領取時間到了：被挑戰的圈存仍可能結算，沒有可領金額（全部被保留）
  await env.warp(5 * 3600);
  await assert.rejects(() => env.send(em.finalizeExit()));
  assert.equal(await env.chainBalance("user2"), 6_000000n, "funds stay in the Vault backing the challenged credentials");

  // 過了這些圈存的結算期限：債務已消滅，挑戰可以釋放（C-2）。Gateway 也把過期的圈存放回可用餘額
  await env.warp(3600);
  for (;;) {
    const ex = await env.workers.expiry.runOnce();
    assert.equal(ex.chainUnknown, false);
    if (ex.expired === 0) break;
  }
  const ids = [...(await env.read.exitManager.getChallengedIds(onChainExit.exitId))];
  assert.equal(ids.length, N);
  // 每次最多釋放 MAX_RELEASE_ITEMS（500）筆：先釋放一批，最後一批與領取同一筆交易
  await env.send(env.contracts(env.wallets.other).exitManager.releaseChallenges(user2, ids.slice(0, 500)));
  await env.sync();
  const partial = await env.prisma.exitRequest.findFirst({ where: { account: user2 } });
  assert.equal(partial.outstandingChallenged, 100n * cap);
  assert.equal(partial.claimable, 6_000000n - 100n * cap);

  const before = await env.read.usdc.balanceOf(user2);
  await env.send(em.finalizeExitWithRelease(ids.slice(500)));
  assert.equal((await env.read.usdc.balanceOf(user2)) - before, 6_000000n, "full amount once every challenge is released");
  await env.sync();
  const done = await env.prisma.exitRequest.findFirst({ where: { account: user2 } });
  assert.equal(done.status, "FINALIZED");
  assert.equal(done.payout, 6_000000n);
  assert.equal(done.outstandingChallenged, 0n);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);
  const acct = await env.account("user2");
  assert.equal(acct.locked, 0n);
  assert.equal(acct.available, 0n);
  await env.assertReconciled(assert);
});
