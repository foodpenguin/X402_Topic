// E5：同額出金逆序使用、nonce 回收、RPC 狀態未知
// 以 nonce 配對該筆出金；只回收確定未使用者，且只回收一次。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.mintAndDeposit("user", 10_000000n);
  await env.mintAndDeposit("user2", 3_000000n);
  await env.sync();
});
after(async () => teardown(env));

const TTL = 3600; // WITHDRAW_PROOF_TTL 預設
const MARGIN = 60; // harness 設定的 WITHDRAW_RECLAIM_MARGIN

test("E5 同一份簽名請求重送：回傳同一張 proof，不重複扣款", async () => {
  const ts = env.clock.nowSec();
  const first = await env.requestWithdraw("user", "user", 1_000000n, ts);
  assert.equal(first.status, 200, j(first.body));
  assert.equal(first.body.nonce, 1);
  const again = await env.requestWithdraw("user", "user", 1_000000n, ts);
  assert.equal(again.status, 200);
  assert.equal(again.body.replay, true);
  assert.equal(again.body.signature, first.body.signature);
  assert.equal(again.body.nonce, 1);

  const acct = await env.account("user");
  assert.equal(acct.withdrawPending, 1_000000n);
  assert.equal(acct.available, 9_000000n);

  await env.executeWithdraw("user", first.body);
  await env.sync();
  // 已使用的請求再重送：拒絕
  const used = await env.requestWithdraw("user", "user", 1_000000n, ts);
  assert.equal(used.status, 409);
  assert.equal(used.body.code, 40018);
  await env.assertReconciled(assert);
});

test("E5 兩張同額 proof 逆序使用：以 nonce 配對；未用的那張到期後只回收一次", async () => {
  const ts = env.clock.nowSec();
  // 同額、不同時間戳的兩份請求（時間戳不同即為不同的簽名請求）
  const w2 = await env.requestWithdraw("user", "user", 1_000000n, ts - 10);
  const w3 = await env.requestWithdraw("user", "user", 1_000000n, ts - 20);
  assert.equal(w2.body.nonce, 2, j(w2.body));
  assert.equal(w3.status, 200, j(w3.body));
  assert.equal(w3.body.nonce, 3);
  assert.equal((await env.account("user")).withdrawPending, 2_000000n);

  // 後簽的先用
  await env.executeWithdraw("user", w3.body);
  await env.sync();
  let rows = await env.prisma.withdrawal.findMany({ where: { account: env.address("user") }, orderBy: { nonce: "asc" } });
  assert.deepEqual(rows.map((r) => r.status), ["USED", "PENDING", "USED"]);
  assert.equal((await env.account("user")).withdrawPending, 1_000000n);

  // 期限前：不回收
  let r = await env.workers.reclaim.runOnce();
  assert.equal(r.reclaimed, 0);

  await env.warp(TTL + MARGIN + 30);
  await env.mine(2);
  const [a, b] = await Promise.all([env.workers.reclaim.runOnce(), env.workers.reclaim.runOnce()]);
  assert.equal(a.reclaimed + b.reclaimed, 1, "reclaimed exactly once across concurrent runs");
  r = await env.workers.reclaim.runOnce();
  assert.equal(r.reclaimed, 0);

  rows = await env.prisma.withdrawal.findMany({ where: { account: env.address("user") }, orderBy: { nonce: "asc" } });
  assert.deepEqual(rows.map((r) => r.status), ["USED", "RECLAIMED", "USED"]);
  const acct = await env.account("user");
  assert.equal(acct.withdrawPending, 0n);
  assert.equal(acct.available, 8_000000n);
  assert.equal(await env.prisma.ledgerOp.count({ where: { kind: "reclaim" } }), 1);

  // 已回收的 proof 在鏈上已過期，無法使用
  await assert.rejects(() => env.executeWithdraw("user", w2.body));
  await env.assertReconciled(assert);
});

test("E5 已在鏈上使用但 Indexer 尚未同步、且 RPC 查詢失敗：不回收（舊版在此重複入帳）", async () => {
  const w = await env.requestWithdraw("user", "user", 2_000000n);
  assert.equal(w.status, 200, j(w.body));
  await env.executeWithdraw("user", w.body); // 鏈上已出金；刻意不同步 Indexer
  const before = await env.account("user");
  assert.equal(before.withdrawPending, 2_000000n);

  await env.warp(TTL + MARGIN + 30);
  await env.mine(2);

  // isNonceUsed 查詢失敗（eth_call 回錯）：未知，不得當成「未使用」
  env.faults.rules.push({ method: "eth_call", mode: "error" });
  let r;
  try {
    r = await env.workers.reclaim.runOnce();
  } finally {
    env.faults.rules.length = 0;
  }
  assert.equal(r.reclaimed, 0);
  assert.equal(r.unknown, 1);

  // RPC 完全中斷
  env.faults.down = true;
  try {
    r = await env.workers.reclaim.runOnce();
  } finally {
    env.faults.down = false;
  }
  assert.equal(r.chainUnknown, true);
  assert.equal((await env.account("user")).available, before.available);

  // RPC 恢復：查得已使用 → 不回收，等 Indexer 銷帳
  r = await env.workers.reclaim.runOnce();
  assert.equal(r.reclaimed, 0);
  assert.equal(r.used, 1);

  await env.sync();
  const acct = await env.account("user");
  assert.equal(acct.withdrawPending, 0n);
  assert.equal(acct.available, before.available, "no double credit");
  await env.assertReconciled(assert);
});

test("E5 RPC 不可用時不簽出金 proof", async () => {
  const before = await env.account("user");
  env.faults.down = true;
  let res;
  try {
    res = await env.requestWithdraw("user", "user", 1_000000n, env.clock.nowSec() - 30);
  } finally {
    env.faults.down = false;
  }
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 50301);
  const after = await env.account("user");
  assert.equal(after.available, before.available);
  assert.equal(after.withdrawPending, before.withdrawPending);

  // 餘額端點在 RPC 不可用時回報 null，不是 0
  env.faults.down = true;
  try {
    const bal = await env.api("GET", "/user/" + env.address("user") + "/balance");
    assert.equal(bal.status, 200);
    assert.equal(bal.body.onChainBalance, null);
    assert.equal(bal.body.availableBalance, before.available.toString());
  } finally {
    env.faults.down = false;
  }
});

test("E5 並行出金請求：不超過可用餘額，nonce 不重複", async () => {
  // user2 有 3 USDC；同時要求 6 筆各 1 USDC
  const base = env.clock.nowSec();
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => env.requestWithdraw("user2", "user", 1_000000n, base - 40 - i)));
  const ok = rs.filter((r) => r.status === 200);
  assert.equal(ok.length, 3, j(rs.map((r) => [r.status, r.body.code])));
  assert.equal(rs.filter((r) => r.status === 402).length, 3);
  assert.deepEqual(ok.map((r) => r.body.nonce).sort(), [1, 2, 3]);
  const acct = await env.account("user2");
  assert.equal(acct.available, 0n);
  assert.equal(acct.withdrawPending, 3_000000n);

  for (const r of ok) await env.executeWithdraw("user2", r.body);
  await env.sync();
  assert.equal((await env.account("user2")).withdrawPending, 0n);
  assert.equal(await env.chainBalance("user2"), 0n);
  await env.assertReconciled(assert);
});
