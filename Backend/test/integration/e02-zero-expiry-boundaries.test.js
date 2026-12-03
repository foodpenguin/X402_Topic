// E2：0 元回報、無回報到期、期限邊界
// 圈存依定案規則（規格 v3 §3）單次釋放；零額不上鏈，也不卡住其他項目。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.registerProvider("provider");
  await env.mintAndDeposit("user", 20_000000n);
  await env.sync();
});
after(async () => teardown(env));

test("E2 0 元回報：全額釋放、不上鏈，且不阻擋同批其他項目", async () => {
  const a = await env.issue("user", "provider", 1_000000n);
  const b = await env.issue("user", "provider", 1_000000n);
  assert.equal(a.res.status, 200, j(a.res.body));
  assert.equal(b.res.status, 200, j(b.res.body));

  const zero = await env.report("provider", a.res.body.macaroonId, a.res.body.macaroonIdHash, 0n);
  assert.equal(zero.status, 200, j(zero.body));
  assert.equal(zero.body.settledAmount, "0");
  assert.equal(zero.body.refundedAmount, "1000000");
  assert.equal(zero.body.onChainStatus, "NONE");
  assert.equal(zero.body.settlementAttestation, null);

  const paid = await env.report("provider", b.res.body.macaroonId, b.res.body.macaroonIdHash, 400000n);
  assert.equal(paid.status, 200, j(paid.body));

  let acct = await env.account("user");
  assert.equal(acct.locked, 0n);
  assert.equal(acct.spentUnposted, 400000n);
  assert.equal(acct.available, 19_600000n);

  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 1, "only the non-zero item is posted");
  await env.sync();

  assert.equal((await env.ticket(a.res.body.macaroonId)).onChainStatus, "NONE");
  assert.equal(await env.read.vault.isSettled(a.res.body.macaroonIdHash), false);
  assert.equal((await env.ticket(b.res.body.macaroonId)).onChainStatus, "POSTED");

  // 重送 0 元回報是冪等的
  const again = await env.report("provider", a.res.body.macaroonId, a.res.body.macaroonIdHash, 0n);
  assert.equal(again.status, 200);
  assert.equal(again.body.replay, true);
  acct = await env.account("user");
  assert.equal(acct.available, 19_600000n);
  await env.assertReconciled(assert);
});

test("E2 無回報：圈存保留到 settleDeadline（E+4h）後才釋放，且只釋放一次", async () => {
  const before = (await env.account("user")).available;
  const t = await env.issue("user", "provider", 2_000000n, 600);
  assert.equal(t.res.status, 200, j(t.res.body));
  const id = t.res.body.macaroonId;

  // E + 回報寬限之後：不釋放（供應商在 E+4h 前都可能自行送鏈）
  await env.warp(600 + 900 + 60);
  await env.mine(2);
  let r = await env.workers.expiry.runOnce();
  assert.equal(r.expired, 0);
  assert.equal((await env.account("user")).locked, 2_000000n);

  // E + SETTLEMENT_GRACE（2h）之後：仍不釋放 —— 不存在「寬限期一到即退款」
  await env.warp(2 * 3600);
  await env.mine(2);
  r = await env.workers.expiry.runOnce();
  assert.equal(r.expired, 0);
  assert.equal((await env.ticket(id)).status, "LOCKED");

  // 過了 E + 4h：釋放
  await env.warp(2 * 3600);
  await env.mine(2);
  const [r1, r2] = await Promise.all([env.workers.expiry.runOnce(), env.workers.expiry.runOnce()]);
  assert.equal(r1.expired + r2.expired, 1, "two concurrent runs release exactly once");
  r = await env.workers.expiry.runOnce();
  assert.equal(r.expired, 0);

  const acct = await env.account("user");
  assert.equal(acct.locked, 0n);
  assert.equal(acct.available, before);
  assert.equal((await env.ticket(id)).status, "EXPIRED");
  const ops = await env.prisma.ledgerOp.count({ where: { refId: id, kind: "expire" } });
  assert.equal(ops, 1);
  await env.assertReconciled(assert);
});

test("E2 回報期限邊界：E+寬限內接受，之後拒絕並保存證據；金額上限邊界", async () => {
  const grace = env.config.macaroon.reportGraceSeconds;
  const a = await env.issue("user", "provider", 1_000000n, 60);
  const b = await env.issue("user", "provider", 1_000000n, 60);
  const c = await env.issue("user", "provider", 1_000000n, 60);
  assert.equal(c.res.status, 200, j(c.res.body));

  // 超過上限：拒絕（簽名有效，保存為證據）
  const over = await env.report("provider", c.res.body.macaroonId, c.res.body.macaroonIdHash, 1_000001n);
  assert.equal(over.status, 400);
  assert.equal(over.body.code, 40015);
  // 剛好等於上限：接受
  const full = await env.report("provider", c.res.body.macaroonId, c.res.body.macaroonIdHash, 1_000000n);
  assert.equal(full.status, 200, j(full.body));
  assert.equal(full.body.refundedAmount, "0");

  // 到期後、寬限內：接受
  await env.warp(60 + grace - 30);
  const inGrace = await env.report("provider", a.res.body.macaroonId, a.res.body.macaroonIdHash, 300000n);
  assert.equal(inGrace.status, 200, j(inGrace.body));

  // 超過寬限：拒絕，圈存不動，簽名保存
  await env.warp(60);
  const late = await env.report("provider", b.res.body.macaroonId, b.res.body.macaroonIdHash, 300000n);
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 40905);
  assert.ok(late.body.selfSettleAfter > 0 && late.body.settleDeadline > late.body.selfSettleAfter);
  assert.equal((await env.ticket(b.res.body.macaroonId)).status, "LOCKED");
  const ev = await env.prisma.usageReportEvidence.findMany({ where: { macaroonId: b.res.body.macaroonId } });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].accepted, false);
  assert.equal(ev[0].rejectReason, "REPORT_WINDOW_CLOSED");

  // 他人冒充供應商簽名：拒絕
  const forged = await env.report("other", a.res.body.macaroonId, a.res.body.macaroonIdHash, 300000n);
  assert.equal(forged.status, 400);
  assert.equal(forged.body.code, 40014);
});

test("E2 已回報但在結算期限前始終無法上鏈：期限後依規格 v3 §7 的 void 沖銷一次，使用者取回、供應商承擔", async () => {
  // 先把前面測試留下的待上鏈項目送完，讓本測試只剩一筆未上鏈
  await env.workers.settlement.runOnce();
  await env.sync();
  const t = await env.issue("user", "provider", 1_000000n, 60);
  const rep = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 600000n);
  assert.equal(rep.status, 200, j(rep.body));
  const id = t.res.body.macaroonId;
  const u0 = await env.account("user");
  const p0 = await env.account("provider");
  assert.equal(u0.spentUnposted >= 600000n, true);

  // 期限前：不沖銷（RPC 錯誤、暫時無法上鏈都不是永久失敗）
  await env.mine(2);
  let r = await env.workers.expiry.runOnce();
  assert.equal(r.voided, 0);
  env.faults.down = true;
  try {
    r = await env.workers.expiry.runOnce();
    assert.equal(r.chainUnknown, true);
    assert.equal(r.voided, 0);
  } finally {
    env.faults.down = false;
  }

  // 代送者一直沒有送出（模擬 Gateway 代送失效），供應商也沒有自行送鏈：過了 E + 4h
  await env.warp(60 + 4 * 3600 + 60);
  await env.mine(2);
  const [a, b] = await Promise.all([env.workers.expiry.runOnce(), env.workers.expiry.runOnce()]);
  assert.equal(a.voided + b.voided, 1, "voided exactly once");

  const tk = await env.ticket(id);
  assert.equal(tk.status, "VOID");
  assert.equal(tk.onChainStatus, "VOID");
  const u1 = await env.account("user");
  const p1 = await env.account("provider");
  assert.equal(u1.spentUnposted, u0.spentUnposted - 600000n);
  // 同一輪也釋放了先前測試留下的逾期圈存；這裡只看本筆沖銷的分錄
  const entries = await env.prisma.ledgerEntry.findMany({ where: { opKey: "void:" + id }, orderBy: { id: "asc" } });
  assert.deepEqual(
    entries.map((e) => [e.address, e.bucket, e.delta]),
    [
      [env.address("user"), "SPENT_UNPOSTED", -600000n],
      [env.address("user"), "AVAILABLE", 600000n],
      [env.address("provider"), "EARNED_UNPOSTED", -600000n],
    ],
    "the user gets the amount back; the provider's unposted earning is removed"
  );
  assert.ok(u1.available >= u0.available + 600000n);
  assert.equal(p1.earnedUnposted, p0.earnedUnposted - 600000n, "the provider bears the loss");
  assert.equal(p1.totalEarned, p0.totalEarned - 600000n);
  assert.equal(await env.prisma.auditLog.count({ where: { action: "SETTLEMENT_VOIDED", targetId: id } }), 1);

  // 之後代送者不會再送這一筆；合約也不會接受（期限已過）
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, 0);
  assert.equal(await env.read.vault.isSettled(t.res.body.macaroonIdHash), false);
  await env.assertReconciled(assert);
});
