// E4：已廣播但 RPC 回應遺失／請求未送達／交易被替換
// 結果未知時保留在途並追蹤原交易，不另組批次、不重複收款、不沖銷帳本。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 50_000000n);
  await env.sync();
});
after(async () => teardown(env));

async function settledTicket(amount) {
  const t = await env.issue("user", "provider", amount);
  assert.equal(t.res.status, 200, j(t.res.body));
  const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, amount);
  assert.equal(r.status, 200, j(r.body));
  return t.res.body;
}

test("E4 交易已被節點接受但回應遺失：保持在途，之後以收據結案，只扣款一次", async () => {
  const a = await settledTicket(1_000000n);
  const userBefore = await env.chainBalance("user");
  const ledgerBefore = await env.account("user");

  env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 });
  const run1 = await env.workers.settlement.runOnce({ waitMs: 0 });
  assert.equal(run1.sent, 1);
  assert.equal(run1.inFlight, 1, "outcome unknown: kept in flight");
  assert.equal(env.faults.log.filter((l) => l.method === "eth_sendRawTransaction").length, 1);

  let stx = await env.prisma.settlementTx.findMany();
  assert.equal(stx.length, 1);
  assert.equal(stx[0].status, "SENDING");
  assert.match(stx[0].error, /^broadcast:/);
  assert.equal((await env.ticket(a.macaroonId)).onChainStatus, "SENDING");
  // 帳本未因「送出失敗」而變動：沒有退款、沒有解除
  const ledgerMid = await env.account("user");
  assert.equal(ledgerMid.spentUnposted, ledgerBefore.spentUnposted);
  assert.equal(ledgerMid.available, ledgerBefore.available);

  // 新的待送項目在判明前不會另組批次
  const b = await settledTicket(500000n);
  // 節點其實已執行該交易
  assert.equal(await env.read.vault.isSettled(a.macaroonIdHash), true);

  const run2 = await env.workers.settlement.runOnce();
  stx = await env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" } });
  assert.equal(stx[0].status, "MINED");
  assert.equal(stx[0].appliedCount, 1);
  assert.equal(run2.sent, 1, "after the first tx is resolved, the next batch goes out");
  assert.equal(stx.length, 2);

  await env.sync();
  assert.equal((await env.ticket(a.macaroonId)).onChainStatus, "POSTED");
  assert.equal((await env.ticket(b.macaroonId)).onChainStatus, "POSTED");
  assert.equal(userBefore - (await env.chainBalance("user")), 1_500000n, "charged exactly once per ticket");
  assert.equal(await env.prisma.ledgerOp.count({ where: { kind: "posted", refId: a.macaroonId } }), 1);
  await env.assertReconciled(assert);
});

test("E4 廣播請求未送達節點：原樣重送同一筆已簽名交易（同一 hash），不產生第二筆", async () => {
  const a = await settledTicket(700000n);
  const userBefore = await env.chainBalance("user");
  const countBefore = await env.prisma.settlementTx.count();

  env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "drop", times: 1 });
  const run1 = await env.workers.settlement.runOnce({ waitMs: 0 });
  assert.equal(run1.inFlight, 1);
  assert.equal(await env.read.vault.isSettled(a.macaroonIdHash), false);
  const stx1 = await env.prisma.settlementTx.findFirst({ orderBy: { createdAt: "desc" } });
  assert.equal(stx1.status, "SENDING");

  // 尚未逾時：不重送、不送新批次
  const run2 = await env.workers.settlement.runOnce({ waitMs: 0 });
  assert.equal(run2.sent, 0);
  assert.equal(run2.inFlight, 1);
  assert.equal(await env.read.vault.isSettled(a.macaroonIdHash), false);

  // 到了重送的間隔（SETTLEMENT_REBROADCAST_MS；規格 v3 §17 規則 2）後重送同一筆 raw tx
  const saved = env.config.settlement.rebroadcastMs;
  env.config.settlement.rebroadcastMs = 0;
  try {
    await env.workers.settlement.runOnce({ waitMs: 0 });
  } finally {
    env.config.settlement.rebroadcastMs = saved;
  }
  assert.equal(await env.read.vault.isSettled(a.macaroonIdHash), true);
  await env.workers.settlement.runOnce();
  const stx2 = await env.prisma.settlementTx.findUnique({ where: { id: stx1.id } });
  assert.equal(stx2.status, "MINED");
  assert.equal(stx2.txHash, stx1.txHash);
  assert.equal(await env.prisma.settlementTx.count(), countBefore + 1);

  await env.sync();
  assert.equal(userBefore - (await env.chainBalance("user")), 700000n);
  await env.assertReconciled(assert);
});

test("E4 交易被同 nonce 的其他交易替換：寬限期後再查一次收據才判定 DROPPED，重新排入，最終只入帳一次", async () => {
  const a = await settledTicket(900000n);
  const userBefore = await env.chainBalance("user");

  await env.provider.send("evm_setAutomine", [false]);
  let stx1;
  try {
    const run1 = await env.workers.settlement.runOnce({ waitMs: 0 });
    assert.equal(run1.sent, 1);
    assert.equal(run1.inFlight, 1);
    stx1 = await env.prisma.settlementTx.findFirst({ orderBy: { createdAt: "desc" } });

    // 同一把送出者金鑰、同一 nonce、較高手續費的另一筆交易
    const sender = new ethers.Wallet(env.keys[env.ROLE.sender], env.provider);
    const replacement = await sender.sendTransaction({
      to: sender.address,
      value: 0,
      nonce: stx1.txNonce,
      maxFeePerGas: ethers.parseUnits("200", "gwei"),
      maxPriorityFeePerGas: ethers.parseUnits("50", "gwei"),
      gasLimit: 21000,
    });
    await env.provider.send("anvil_mine", ["0x1"]);
    const rr = await env.provider.getTransactionReceipt(replacement.hash);
    assert.equal(rr.status, 1);
    assert.equal(await env.provider.getTransactionReceipt(stx1.txHash), null);
  } finally {
    await env.provider.send("evm_setAutomine", [true]);
  }

  // 第一次觀察到 nonce 已用、沒有收據：只記下時間（規格 v3 §17 規則 5），不判定、不送新批次
  const grace = env.config.settlement.replacedGraceMs;
  env.config.settlement.replacedGraceMs = 0;
  let run2;
  try {
    const first = await env.workers.settlement.runOnce();
    assert.equal(first.inFlight, 1, "not judged dropped on the first observation");
    assert.equal((await env.prisma.settlementTx.findUnique({ where: { id: stx1.id } })).status, "SENDING");
    // 寬限期後的一輪再查一次收據仍沒有：DROPPED，項目重新排入；這一輪不送新批次（第五輪審查 V-6），下一輪送出
    run2 = await env.workers.settlement.runOnce();
    assert.equal(run2.sent, 0, "no new batch in the run that judged the transaction replaced");
    assert.equal(run2.dropped, 1);
    run2 = await env.workers.settlement.runOnce();
  } finally {
    env.config.settlement.replacedGraceMs = grace;
  }
  const all = await env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" } });
  const dropped = all.find((s) => s.id === stx1.id);
  assert.equal(dropped.status, "DROPPED");
  assert.equal(run2.sent, 1, "requeued item is posted in a new tx in the next run");
  assert.equal(all[all.length - 1].status, "MINED");
  assert.notEqual(all[all.length - 1].txHash, stx1.txHash);

  await env.sync();
  const t = await env.ticket(a.macaroonId);
  assert.equal(t.onChainStatus, "POSTED");
  assert.equal(userBefore - (await env.chainBalance("user")), 900000n);
  assert.equal(await env.prisma.ledgerOp.count({ where: { kind: "posted", refId: a.macaroonId } }), 1);
  await env.assertReconciled(assert);
});

test("E4 判定交易結果時 RPC 不可用：不改變任何狀態", async () => {
  const a = await settledTicket(300000n);
  env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 });
  await env.workers.settlement.runOnce({ waitMs: 0 });

  env.faults.down = true;
  let run;
  try {
    run = await env.workers.settlement.runOnce({ waitMs: 0 });
  } finally {
    env.faults.down = false;
  }
  assert.equal(run.inFlight, 1);
  assert.equal(run.sent, 0);
  const stx = await env.prisma.settlementTx.findFirst({ orderBy: { createdAt: "desc" } });
  assert.equal(stx.status, "SENDING");
  assert.equal((await env.ticket(a.macaroonId)).onChainStatus, "SENDING");

  await env.workers.settlement.runOnce();
  await env.sync();
  assert.equal((await env.ticket(a.macaroonId)).onChainStatus, "POSTED");
  await env.assertReconciled(assert);
});

test("R-6 判定結果時第一次查不到收據（節點延遲）、nonce 已被用掉：判為 DROPPED 之前再查一次收據，以 MINED 結案、不重新排入", async () => {
  const a = await settledTicket(300000n);
  const userBefore = await env.chainBalance("user");
  const countBefore = await env.prisma.settlementTx.count();
  const droppedBefore = await env.prisma.settlementTx.count({ where: { status: "DROPPED" } });

  // 交易照常送出並由 anvil 立即打包；Gateway 第一次查收據時節點還沒有它（回 null）
  env.faults.rules.push({ method: "eth_getTransactionReceipt", mode: "null", times: 1 });
  const run = await env.workers.settlement.runOnce();
  assert.equal(env.faults.log.filter((l) => l.method === "eth_getTransactionReceipt" && l.mode === "null").length, 1);
  assert.equal(run.sent, 1);

  const created = await env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" }, skip: countBefore });
  assert.equal(created.length, 1, "no second batch for the same item");
  assert.equal(created[0].status, "MINED");
  assert.equal(created[0].appliedCount, 1);
  assert.equal(await env.prisma.settlementTx.count({ where: { status: "DROPPED" } }), droppedBefore, "not misjudged as dropped");

  await env.sync();
  assert.equal((await env.ticket(a.macaroonId)).onChainStatus, "POSTED");
  assert.equal(userBefore - (await env.chainBalance("user")), 300000n);
  await env.assertReconciled(assert);
});
