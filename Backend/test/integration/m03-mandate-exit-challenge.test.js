// M03：Exit 的委託憑證挑戰（AGENT_MANDATE_PLAN_2026-12 第 4.6、5.6 節；AC-3）
// 真實的 PostgreSQL 與 anvil（目前的 ExitManager）：
//   - exitChallenger 對委託憑證的挑戰：與擁有者簽的憑證相同，每張保留全額 maxCap，沒有委託層級的額度上限
//     （保留額加總可以超過 totalCap，全部挑戰、不延後）；
//   - 委託額度用完後：新的挑戰被合約略過（MandateChallengeSkipped why=3，不 revert），Indexer 記入稽核紀錄；
//     已挑戰的不會因額度用完而提早釋放（只有已結算的挑戰可以釋放）。
//
// 挑戰只對「結算期限不早於可領取時間」的圈存有意義；一般簽發的憑證（TTL ≤ 1 小時）達不到，所以這裡把 Gateway 時鐘撥快 10 小時再簽發，
// 讓憑證的到期時間落在可領取時間之後（等同 Indexer 嚴重落後、Exit 發起很久之後仍簽發的情況）。委託憑證的列由本測試直接改資料庫產生
// （見 m01 檔頭的說明）。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
let delegate;
let mandate;
let hash;
let tickets;

before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 100_000000n);
  await env.sync();
});
after(async () => teardown(env));

test("M03 委託挑戰：保留額可超過 totalCap（全部挑戰）；額度用完後新的挑戰被略過並記稽核；額度用完不會提早釋放已挑戰的", async () => {
  // 委託：單張 5、總額 6（兩張 3 就用滿）
  const now = (await env.provider.getBlock("latest")).timestamp;
  delegate = ethers.Wallet.createRandom();
  mandate = {
    owner: env.address("user"),
    delegate: delegate.address,
    maxPerLock: 5_000000n,
    totalCap: 6_000000n,
    validAfter: BigInt(now - 100),
    expiresAt: BigInt(now + 3 * 86400),
    registerBy: BigInt(now + 3600),
    salt: ethers.hexlify(ethers.randomBytes(32)),
  };
  hash = env.eip712.mandateHash(mandate).toLowerCase();
  const td = env.eip712.buildSpendingMandateTypedData(mandate);
  const ownerSig = await env.rawWallet("user").signTypedData(td.domain, td.types, td.message);
  const dtd = env.eip712.buildDelegateAcceptanceTypedData(hash);
  const delegateSig = await delegate.signTypedData(dtd.domain, dtd.types, dtd.message);
  await env.send(env.contracts(env.wallets.other).vault.registerMandate(mandate, ownerSig, delegateSig));

  // 五張圈存（每張 3）：Gateway 時鐘撥快 10 小時再簽發（發起 Exit 後 Gateway 不再簽發，所以全部先簽好）
  const baseOffset = env.clock.getOffsetSeconds();
  env.clock.setOffsetSeconds(baseOffset + 10 * 3600);
  tickets = [];
  for (let i = 0; i < 5; i++) {
    const t = await env.issue("user", "provider", 3_000000n, 600);
    assert.equal(t.res.status, 200, j(t.res.body));
    const ttd = t.prep.body.typedData;
    const sig = await delegate.signTypedData(ttd.domain, ttd.types, ttd.message);
    await env.prisma.macaroonTicket.update({ where: { macaroonId: t.uuid }, data: { userLockSignature: sig, mandateHash: hash, signerAddress: delegate.address } });
    tickets.push({ uuid: t.uuid, hash: t.res.body.macaroonIdHash, id: t.res.body.macaroonId });
  }
  env.clock.setOffsetSeconds(baseOffset);
  // 挑戰服務依 macaroonId 排序處理（與資料庫的排序相同）：測試的「第幾張」以同一個順序為準
  const order = (await env.prisma.macaroonTicket.findMany({ where: { macaroonId: { in: tickets.map((t) => t.uuid) } }, orderBy: { macaroonId: "asc" }, select: { macaroonId: true } })).map((r) => r.macaroonId);
  tickets.sort((x, y) => order.indexOf(x.uuid) - order.indexOf(y.uuid));
  await env.sync();

  // 使用者發起 Exit（繞過 Gateway）
  const user = env.address("user");
  await env.send(env.contracts(env.wallets.user).exitManager.requestExit(50_000000n));
  await env.sync();
  const exit = await env.prisma.exitRequest.findFirst({ where: { account: user, status: "ACTIVE" } });
  assert.ok(exit, "the exit is mirrored");
  const exitId = exit.exitId;
  const claimableAt = Number((await env.read.exitManager.getExit(user)).claimableAt);
  const settleDeadline = Math.floor((await env.ticket(tickets[0].uuid)).settleDeadline.getTime() / 1000);
  assert.ok(settleDeadline >= claimableAt, "the credentials can be challenged (settle deadline is not before claimableAt)");

  // 第五張暫時移出挑戰服務的查詢範圍（settleDeadline 設成過去），留給「額度用完後」的略過情境
  const t4 = await env.ticket(tickets[4].uuid);
  await env.prisma.macaroonTicket.update({ where: { macaroonId: tickets[4].uuid }, data: { settleDeadline: new Date(0) } });

  // ── 第一輪：前四張全部挑戰（保留 4 x 3 = 12，超過委託 totalCap 6）；沒有延後、沒有略過 ──
  let r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.errors, 0, j(r));
  assert.equal(r.challenged, 4, j(r));
  assert.equal("deferred" in r || "released" in r, false, "no deferral or release step any more");
  assert.equal(await env.read.exitManager.getOutstandingChallenged(exitId), 12_000000n, "every delegated challenge reserves the full maxCap");
  for (let i = 0; i < 4; i++) assert.equal(await env.read.exitManager.isChallenged(exitId, tickets[i].hash), true, `ticket ${i} is challenged`);
  assert.equal(await env.read.exitManager.isChallenged(exitId, tickets[4].hash), false);
  await env.sync();
  assert.equal(await env.prisma.auditLog.count({ where: { action: "MANDATE_CHALLENGE_SKIPPED" } }), 0);
  // 再跑一輪：已挑戰的不重送
  r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.challenged, 0, j(r));
  assert.equal(r.errors, 0, j(r));

  // ── 前兩張回報全額並結算上鏈：委託額度用完（3 + 3 = totalCap 6）──
  for (const i of [0, 1]) {
    const rep = await env.report("provider", tickets[i].id, tickets[i].hash, 3_000000n);
    assert.equal(rep.status, 200, j(rep.body));
  }
  r = await env.workers.exitChallenger.runOnce(); // 第 1 步：Exit 帳戶的已回報債務立即上鏈
  assert.equal(r.urgentSettled, 2, j(r));
  assert.equal(r.errors, 0, j(r));
  assert.equal(await env.read.vault.isSettled(tickets[0].hash), true);
  assert.equal(await env.read.vault.isSettled(tickets[1].hash), true);
  assert.equal(await env.read.vault.getMandateSpent(hash), 6_000000n, "the mandate quota is used up");

  // 把第五張放回挑戰範圍：額度已用完，挑戰服務預測合約會略過（why=3），所以不送
  await env.prisma.macaroonTicket.update({ where: { macaroonId: tickets[4].uuid }, data: { settleDeadline: t4.settleDeadline } });
  const outstandingBefore = await env.read.exitManager.getOutstandingChallenged(exitId);
  r = await env.workers.exitChallenger.runOnce();
  assert.equal(r.challenged, 0, j(r));
  assert.equal(r.errors, 0, j(r));
  assert.equal(await env.read.exitManager.isChallenged(exitId, tickets[4].hash), false, "an exhausted mandate: the service does not send a challenge the contract would skip");
  assert.equal(await env.prisma.auditLog.count({ where: { action: "MANDATE_CHALLENGE_SKIPPED" } }), 0, "nothing was sent, so no skip event");

  // ── 任何人送出額度用完的挑戰：合約略過（不 revert）並發事件（why=3），Indexer 記稽核 ──
  const credential = require("../../src/core/credential");
  const evidence = async (uuid) => credential.buildEvidence({ chainId: env.config.chain.chainId, vault: env.manifest.contracts.vault, ticket: await env.ticket(uuid) });
  const ev4 = await evidence(tickets[4].uuid);
  const auth4 = env.eip712.normalizeLockAuth(ev4.authorization);
  const rc = await env.send(env.contracts(env.wallets.other).exitManager.challenge(user, [auth4], [ev4.userSignature], [ev4.lockAttestation]));
  const emIface = new ethers.Interface(env.contracts(env.wallets.other).exitManager.interface.fragments.map((f) => f.format("full")));
  const skipped = rc.logs.map((l) => { try { return emIface.parseLog({ topics: [...l.topics], data: l.data }); } catch { return null; } }).filter((p) => p && p.name === "MandateChallengeSkipped");
  assert.equal(skipped.length, 1);
  assert.equal(Number(skipped[0].args.why), 3, "mandate exhausted");
  assert.equal(await env.read.exitManager.isChallenged(exitId, tickets[4].hash), false, "a skipped challenge is not recorded");
  assert.equal(await env.read.exitManager.getOutstandingChallenged(exitId), outstandingBefore);
  await env.sync();
  const audit = await env.prisma.auditLog.findFirst({ where: { action: "MANDATE_CHALLENGE_SKIPPED" } });
  assert.ok(audit, "recorded by the Indexer");
  assert.equal(audit.targetId, tickets[4].hash);
  assert.equal(audit.details.reason, "EXHAUSTED");
  assert.equal(audit.details.mandateHash, hash);
  assert.equal(audit.details.exitId, String(exitId));
  assert.equal(audit.details.account, user);

  // ── 額度用完不會提早釋放已挑戰的：第 3、4 張（未結算）的釋放被合約忽略；已結算的第 1、2 張可以釋放 ──
  const w = env.contracts(env.wallets.other).exitManager;
  await env.send(w.releaseChallenges(user, [tickets[2].hash, tickets[3].hash]));
  assert.equal(await env.read.exitManager.getOutstandingChallenged(exitId), 12_000000n, "an exhausted mandate does not release unsettled challenges early");
  assert.equal((await env.read.exitManager.getChallengeInfo(exitId, tickets[2].hash)).cap, 3_000000n);
  assert.equal((await env.read.exitManager.getChallengeInfo(exitId, tickets[3].hash)).cap, 3_000000n);
  await env.send(w.releaseChallenges(user, [tickets[0].hash, tickets[1].hash]));
  assert.equal(await env.read.exitManager.getOutstandingChallenged(exitId), 6_000000n, "only the settled challenges are released");
  await env.sync();
  const mirror = await env.prisma.exitRequest.findUnique({ where: { id: exit.id } });
  assert.equal(mirror.outstandingChallenged, 6_000000n);

  // urgentOnly：只做已回報債務的結算，不送挑戰
  r = await env.workers.exitChallenger.runOnce({ urgentOnly: true });
  assert.equal(r.challenged, 0);
  assert.equal(await env.read.exitManager.getOutstandingChallenged(exitId), 6_000000n);
});
