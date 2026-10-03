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

test("E10 帶著未上鏈債務發起 Exit：已回報的立即上鏈，未回報的圈存被挑戰；只能領走扣除債務後的餘額", async () => {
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

  // 挑戰服務：A 直接上鏈結算（扣 3）；B 以使用者簽名的授權挑戰（可領額扣 2）
  const r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.urgentSettled, 1, j(r));
  assert.equal(r.challenged, 1);
  assert.equal(r.errors, 0);
  assert.equal(await env.read.vault.isSettled(a.res.body.macaroonIdHash), true);
  assert.equal(await env.chainBalance("user"), 7_000000n);
  const onChain = await env.read.exitManager.getExit(user);
  assert.equal(onChain.claimable, 8_000000n);
  // 再跑一次：不重複挑戰
  const r2 = await env.workers.exitChallenger.runOnce();
  assert.equal(r2.challenged, 0);
  assert.equal((await env.read.exitManager.getExit(user)).claimable, 8_000000n);

  // 期限前不能領
  await assert.rejects(() => env.send(em.finalizeExit()));

  // 申報金額不得超過可用餘額（否則挑戰扣減的是任意大的數字）
  await assert.rejects(() => env.send(env.contracts(env.wallets.user2).exitManager.requestExit(2n ** 255n)));

  await env.warp(3600 + period + 60);
  const usdcBefore = await env.read.usdc.balanceOf(user);
  await env.send(em.finalizeExit());
  const paid = (await env.read.usdc.balanceOf(user)) - usdcBefore;
  // 餘額 7（已扣掉付給供應商的 3），其中被挑戰的上限 2 保留在 Vault：領走 5
  assert.equal(paid, 5_000000n, "payout = min(claimable 8, balance 7 − challenged 2)");
  assert.equal(await env.chainBalance("user"), 2_000000n, "the challenged cap stays in the Vault");
  assert.equal(await env.chainBalance("provider"), 3_000000n);

  await env.sync();
  await env.workers.expiry.runOnce();
  // B 一直沒有回報：過結算期限後債務消滅、圈存釋放；保留下來的 2 回到可用餘額，可再出金或 Exit
  const acct = await env.account("user");
  assert.equal(acct.available, 2_000000n);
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

test("E10 600 筆有效圈存的帳戶發起 Exit：分頁分批全部挑戰，可領額扣到 0", async () => {
  const N = 600;
  const cap = 10000n; // 0.01 USDC × 600 = 6 USDC
  for (let i = 0; i < N; i += 20) {
    const batch = await Promise.all(Array.from({ length: Math.min(20, N - i) }, () => env.issue("user2", "provider", cap, 3600)));
    for (const t of batch) assert.equal(t.res.status, 200, j(t.res.body));
  }
  const acct = await env.account("user2");
  assert.equal(acct.locked, BigInt(N) * cap);
  assert.equal(acct.available, 0n);

  const em = env.contracts(env.wallets.user2).exitManager;
  await env.send(em.requestExit(6_000000n));
  await env.sync();

  const r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.errors, 0, j(r));
  assert.equal(r.challenged, N);
  const onChain = await env.read.exitManager.getExit(env.address("user2"));
  assert.equal(onChain.claimable, 0n);

  await env.sync();
  const mirror = await env.prisma.exitRequest.findFirst({ where: { account: env.address("user2") } });
  assert.equal(mirror.claimable, 0n);
  assert.equal(mirror.lastError, null);

  const r2 = await env.workers.exitChallenger.runOnce();
  assert.equal(r2.challenged, 0, "idempotent across runs");
});
