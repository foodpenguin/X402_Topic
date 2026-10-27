// E8：入金／結算／爭議退款被重組；safe 區塊不可用
// 重組時正確撤銷並在新鏈上重放；finality 不可用時停在原地，不靜默降級為 latest。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup({ env: { SETTLEMENT_STUCK_SWEEP_MS: "0" } });
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 10_000000n);
  await env.sync();
});
after(async () => teardown(env));

async function snapshotLedger() {
  const out = {};
  for (const n of ["user", "user2", "provider"]) {
    const a = await env.account(n);
    out[n] = [a.available, a.locked, a.spentUnposted, a.withdrawPending, a.earnedUnposted, a.bondHeld, a.disputeReserved, a.totalEarned].map(String);
  }
  return out;
}

test("E8 入金、結算、爭議退款所在的區塊被重組：全部撤銷；新鏈上的事件各入帳一次", async () => {
  const t = await env.issue("user", "provider", 2_000000n);
  const rep = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 1_000000n);
  assert.equal(rep.status, 200, j(rep.body));
  const { macaroonId, macaroonIdHash } = t.res.body;
  await env.sync();
  await env.assertReconciled(assert);

  const base = await snapshotLedger();
  const baseTicket = await env.ticket(macaroonId);
  const clockBase = env.clock.getOffsetSeconds();
  const snap = await env.provider.send("evm_snapshot", []);

  // ── 分支 A：入金 5、結算上鏈、使用者開爭議、供應商未回應 → 全額退款 ──
  await env.mintAndDeposit("user", 5_000000n);
  await env.workers.settlement.runOnce();
  await env.fundWallet("user", 1_000000n); // 保證金由錢包支付
  const dispute = env.contracts(env.wallets.user).dispute;
  await env.send(dispute.openDispute(macaroonIdHash, 0, 1_000000n, ethers.id("evidence")));
  const [, disputeId] = await env.read.dispute.getMacaroonDispute(macaroonIdHash);
  await env.sync();

  let a = await env.account("user");
  assert.equal(a.bondHeld, 100000n);
  assert.equal((await env.account("provider")).disputeReserved, 1_000000n);
  assert.equal((await env.prisma.dispute.findFirst()).status, "EVIDENCE_PERIOD");

  await env.warp(2 * 86400 + 60);
  await env.send(env.contracts(env.wallets.other).dispute.autoResolve(disputeId));
  await env.sync();

  a = await env.account("user");
  // 10 入金 + 5 入金 − 1 消費 + 1 退款 + 0.1 退還的保證金（由錢包繳入、退回 Vault 餘額）
  assert.equal(a.available + a.locked, 15_100000n);
  assert.equal(a.bondHeld, 0n);
  assert.equal((await env.account("provider")).available, 0n);
  assert.equal((await env.prisma.dispute.findFirst()).status, "AUTO_RESOLVED");
  assert.equal((await env.ticket(macaroonId)).onChainStatus, "POSTED");
  await env.assertReconciled(assert);
  const appliedOnA = await env.prisma.processedEvent.count({ where: { status: "APPLIED" } });

  // ── 重組：回到分叉點，改走分支 B ──
  await env.reorg(snap);
  env.clock.setOffsetSeconds(clockBase);
  await env.mintAndDeposit("user2", 2_000000n);
  await env.sync();

  const state = await env.prisma.indexerState.findFirst();
  assert.equal(state.reorgCount, 1);
  const reverted = await env.prisma.processedEvent.count({ where: { status: "REVERTED" } });
  assert.ok(reverted >= 6, "deposit, settlement, bond, reserve, refund, dispute events are reverted: " + reverted);
  assert.ok(reverted < appliedOnA);

  // 分支 A 的全部效果消失：帳本回到分叉點（加上分支 B 的 user2 入金）
  const afterReorg = await snapshotLedger();
  assert.deepEqual(afterReorg.user, base.user);
  assert.deepEqual(afterReorg.provider, base.provider);
  assert.equal((await env.account("user2")).available, 2_000000n);
  assert.equal(await env.prisma.dispute.count(), 0);
  assert.equal(await env.prisma.exitRequest.count(), 0);
  const tk = await env.ticket(macaroonId);
  assert.equal(tk.status, "SETTLED");
  assert.notEqual(tk.onChainStatus, "POSTED");
  assert.equal(tk.onChainAmount, baseTicket.onChainAmount);
  assert.equal(await env.read.vault.isSettled(macaroonIdHash), false);
  // 每個被撤銷的帳本效果都有對應的反向分錄
  const reverts = await env.prisma.ledgerOp.count({ where: { opKey: { startsWith: "revert:" } } });
  assert.ok(reverts >= 5);
  await env.assertReconciled(assert);

  // ── 分支 B：結算重新上鏈，只入帳一次 ──
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.requeued + run.sent >= 1, true, j(run));
  if (run.sent === 0) await env.workers.settlement.runOnce();
  await env.sync();
  const final = await env.ticket(macaroonId);
  assert.equal(final.onChainStatus, "POSTED");
  assert.equal(await env.read.vault.isSettled(macaroonIdHash), true);
  const u = await env.account("user");
  assert.equal(u.spentUnposted, 0n);
  assert.equal(await env.chainBalance("user"), 9_000000n);
  assert.equal((await env.account("provider")).available, 1_000000n);
  const live = await env.prisma.processedEvent.count({ where: { status: "APPLIED", eventName: "SettlementItemApplied" } });
  assert.equal(live, 1);
  await env.assertReconciled(assert);
});

test("E8 連續重組（撤銷後再載回先前的鏈狀態）：帳本仍與鏈上一致", async () => {
  const snap = await env.provider.send("evm_snapshot", []);
  const before = (await env.account("user")).available;
  await env.mintAndDeposit("user", 1_000000n);
  await env.sync();
  assert.equal((await env.account("user")).available, before + 1_000000n);
  const stateBefore = await env.provider.send("anvil_dumpState", []);

  await env.reorg(snap);
  await env.mine(3);
  await env.sync();
  assert.equal((await env.account("user")).available, before, "deposit reverted");

  // 再載回含入金的原鏈狀態；新分支長過已索引的高度（真實的鏈在重組後繼續長高，見 env.reorg）
  const tip = await env.provider.getBlockNumber();
  await env.provider.send("anvil_loadState", [stateBefore]);
  const loaded = await env.provider.getBlockNumber();
  if (tip >= loaded) await env.mine(tip - loaded + 1);
  await env.sync();
  const now = (await env.account("user")).available;
  const chain = await env.chainBalance("user");
  const a = await env.account("user");
  assert.equal(a.available + a.locked + a.spentUnposted + a.withdrawPending, chain);
  assert.ok(now === before || now === before + 1_000000n);
  await env.assertReconciled(assert);
});

test("E8 safe 區塊不可用：Indexer 停在原地並回報 degraded，不降級為 latest；恢復後補上", async () => {
  const before = await env.account("user");
  const state0 = await env.prisma.indexerState.findFirst();

  env.faults.rules.push({ method: "eth_getBlockByNumber", match: (p) => p[0] === "safe", mode: "null" });
  try {
    await env.mintAndDeposit("user", 3_000000n);
    await env.mine(3);
    const r = await env.indexer.tick();
    assert.ok(r.error, "tick reports the finality error");
    assert.match(r.error, /safe/);

    const state1 = await env.prisma.indexerState.findFirst();
    assert.equal(state1.scannedBlock, state0.scannedBlock, "no progress without a finality block");
    assert.equal((await env.account("user")).available, before.available, "latest blocks are not applied");

    const meta = await env.api("GET", "/meta");
    assert.equal(meta.body.indexer.status, "degraded");
    assert.match(meta.body.indexer.reason, /finality/);
    assert.equal(meta.body.indexer.safeBlock, null);
    assert.equal(meta.body.indexer.lagBlocks, null);

    // 以 finality 區塊時間判定期限的 worker 同樣停止動作
    const ex = await env.workers.expiry.runOnce();
    assert.equal(ex.chainUnknown, true);
    const rc = await env.workers.reclaim.runOnce();
    assert.equal(rc.chainUnknown, true);
  } finally {
    env.faults.rules.length = 0;
  }

  await env.sync();
  assert.equal((await env.account("user")).available, before.available + 3_000000n);
  const meta2 = await env.api("GET", "/meta");
  assert.equal(meta2.body.indexer.status, "synced");
  await env.assertReconciled(assert);
});

test("E8 RPC 對已索引的區塊回傳 null（節點落後、負載平衡）：當成未知、不撤銷任何事件；恢復後照常同步（FIX_PLAN B-3）", async () => {
  await env.mintAndDeposit("user", 1_000000n);
  await env.sync();
  await env.assertReconciled(assert);
  const before = {
    reverted: await env.prisma.processedEvent.count({ where: { status: "REVERTED" } }),
    applied: await env.prisma.processedEvent.count({ where: { status: "APPLIED" } }),
    reorgs: (await env.prisma.indexerState.findFirst()).reorgCount,
    user: (await env.account("user")).available,
  };
  const last = await env.prisma.indexedBlock.findFirst({ orderBy: { number: "desc" } });
  // 最後索引的區塊與它之前的幾個，前 6 次查詢都回傳 null
  const hidden = new Set([0n, 1n, 2n].map((d) => ethers.toQuantity(last.number - d)));
  env.faults.rules.push({ method: "eth_getBlockByNumber", match: (p) => hidden.has(p[0]), mode: "null", times: 6 });
  await env.mine(2);
  try {
    for (let i = 0; i < 3; i++) {
      const r = await env.indexer.tick();
      assert.match(String(r.error), /^rpc: block \d+ unavailable/, j(r));
      const st = await env.prisma.indexerState.findFirst();
      assert.match(st.lastError, /^rpc: /);
      assert.equal(st.reorgCount, before.reorgs, "not counted as a reorg");
    }
    assert.equal(await env.prisma.processedEvent.count({ where: { status: "REVERTED" } }), before.reverted, "nothing was reverted");
    assert.equal((await env.account("user")).available, before.user, "balances unchanged");
  } finally {
    env.faults.rules.length = 0;
  }
  await env.sync();
  const st = await env.prisma.indexerState.findFirst();
  assert.equal(st.lastError, null);
  assert.equal(st.reorgCount, before.reorgs);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "REVERTED" } }), before.reverted);
  assert.ok((await env.prisma.processedEvent.count({ where: { status: "APPLIED" } })) >= before.applied);
  await env.assertReconciled(assert);
});

test("E8 設定為 latest 必須明確指定；production 不允許", async () => {
  const { validate, config } = require("../../src/core/config");
  const saved = { finality: config.indexer.finality, prod: config.isProduction };
  try {
    config.indexer.finality = "latest";
    config.isProduction = true;
    assert.throws(() => validate("indexer"), /latest/);
    config.indexer.finality = "bogus";
    config.isProduction = false;
    assert.throws(() => validate("indexer"), /INDEXER_FINALITY/);
  } finally {
    config.indexer.finality = saved.finality;
    config.isProduction = saved.prod;
  }
});
