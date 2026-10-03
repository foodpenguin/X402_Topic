// E6：無 User 列的 Provider Exit、毒化事件、大量憑證
// Indexer 不會因單一事件永久停擺；缺口對外可見；修復後重放不重複記帳。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 100_000000n);
  await env.sync();
});
after(async () => teardown(env));

const ADMIN = { "X-Admin-Api-Key": "test-admin-key" };

test("E6 從未入金的供應商（沒有 User 列）執行 Exit：Indexer 正常套用", async () => {
  // 供應商只有結算收入，從未入金
  const t = await env.issue("user", "provider", 5_000000n);
  await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 4_000000n);
  await env.workers.settlement.runOnce();
  await env.sync();
  assert.equal(await env.prisma.user.count({ where: { address: env.address("provider") } }), 0);
  assert.equal(await env.chainBalance("provider"), 4_000000n);

  const em = env.contracts(env.wallets.provider).exitManager;
  await env.send(em.requestExit(4_000000n));
  await env.sync();
  const exit = await env.prisma.exitRequest.findFirst({ where: { account: env.address("provider") } });
  assert.equal(exit.status, "ACTIVE");

  const period = Number(await env.read.exitManager.getChallengePeriod());
  await env.warp(3600 + period + 60);
  const usdcBefore = await env.read.usdc.balanceOf(env.address("provider"));
  await env.send(em.finalizeExit());
  assert.equal((await env.read.usdc.balanceOf(env.address("provider"))) - usdcBefore, 4_000000n);
  await env.sync();

  const done = await env.prisma.exitRequest.findUnique({ where: { id: exit.id } });
  assert.equal(done.status, "FINALIZED");
  assert.equal(done.payout, 4_000000n);
  assert.equal((await env.account("provider")).available, 0n);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);
  const st = await env.indexerStatus.getStatus(env.prisma);
  assert.equal(st.status, "synced");
  await env.assertReconciled(assert);
});

test("E6 毒化事件：不停擺、缺口可見、受影響帳戶停止資金操作；修復後重放只入帳一次", async () => {
  const user = env.address("user");
  const before = await env.account("user");

  // 一筆入金事件在套用時必定失敗：預先放入與它衝突的交易紀錄（真實的 PG 唯一鍵衝突）
  const receipt = await env.mintAndDeposit("user", 7_000000n);
  const vaultAddr = env.manifest.contracts.vault.toLowerCase();
  const depositLog = receipt.logs.find((l) => l.address.toLowerCase() === vaultAddr);
  const poison = await env.prisma.onChainTransaction.create({
    data: { txHash: receipt.hash, chainId: env.config.chain.chainId, type: "DEPOSIT", status: "SUCCESS", logIndex: depositLog.index },
  });

  // 之後另一個帳戶的入金
  await env.mintAndDeposit("user2", 3_000000n);
  await env.sync();

  // 1. 沒有停擺：後面的事件已套用
  assert.equal((await env.account("user2")).available, 3_000000n);
  // 2. 毒化事件成為死信，未入帳
  const dead = await env.prisma.processedEvent.findMany({ where: { status: "DEAD" } });
  assert.equal(dead.length, 1);
  assert.equal(dead[0].eventName, "Deposit");
  assert.deepEqual(dead[0].accounts.includes(user), true);
  assert.equal((await env.account("user")).available, before.available);

  // 3. 缺口對外可見：scanned 繼續前進，applied 停在缺口之前，狀態不是 synced
  const meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.status, "degraded");
  assert.equal(meta.body.indexer.gaps.count, 1);
  assert.equal(meta.body.indexer.gaps.lowestBlock, receipt.blockNumber);
  assert.equal(meta.body.indexer.appliedBlock, receipt.blockNumber - 1);
  assert.ok(meta.body.indexer.scannedBlock > meta.body.indexer.appliedBlock);
  const health = await env.api("GET", "/health");
  assert.equal(health.body.status, "degraded");

  // 4. 受影響帳戶的簽發與出金停止；其他帳戶不受影響
  const blocked = await env.issue("user", "provider", 1_000000n);
  assert.equal(blocked.res.status, 503, j(blocked.res.body));
  assert.equal(blocked.res.body.code, 50302);
  const wd = await env.requestWithdraw("user", "user", 1_000000n);
  assert.equal(wd.status, 503);
  const other = await env.issue("user2", "provider", 1_000000n);
  assert.equal(other.res.status, 200, j(other.res.body));

  // 對帳把該帳戶列為缺口，而不是靜默通過
  const recon = await env.workers.reconciliation.runOnce();
  assert.equal(recon.gapAccounts, 1);
  assert.equal(recon.consistent, false);

  // 5. 尚未修復時重試仍失敗，且不會造成部分入帳
  const list = await env.api("GET", "/admin/dead-letters", undefined, ADMIN);
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 1);
  const id = list.body.data[0].id;
  const failed = await env.api("POST", "/admin/dead-letters/" + id + "/retry", {}, ADMIN);
  assert.equal(failed.body.ok, false);
  assert.equal((await env.account("user")).available, before.available);
  // 沒有 admin key 不能操作
  assert.equal((await env.api("POST", "/admin/dead-letters/" + id + "/retry", {})).status, 401);

  // 6. 修復原因後重放：只入帳一次
  await env.prisma.onChainTransaction.delete({ where: { id: poison.id } });
  const ok = await env.api("POST", "/admin/dead-letters/" + id + "/retry", {}, ADMIN);
  assert.equal(ok.body.ok, true, j(ok.body));
  const again = await env.api("POST", "/admin/dead-letters/" + id + "/retry", {}, ADMIN);
  assert.equal(again.body.ok, false);
  assert.equal((await env.account("user")).available, before.available + 7_000000n);
  assert.equal(await env.prisma.ledgerOp.count({ where: { kind: "deposit", refId: receipt.hash + ":" + depositLog.index } }), 1);

  await env.sync();
  const meta2 = await env.api("GET", "/meta");
  assert.equal(meta2.body.indexer.status, "synced");
  assert.equal(meta2.body.indexer.gaps.count, 0);
  const unblocked = await env.issue("user", "provider", 1_000000n);
  assert.equal(unblocked.res.status, 200, j(unblocked.res.body));
  await env.assertReconciled(assert);
});

test("E6 大量憑證：120 筆在一次觸發內分成多個有界批次全部上鏈", async () => {
  const N = 120;
  const batch = env.config.settlement.batchSize;
  const userBefore = await env.chainBalance("user");
  const ids = [];
  for (let i = 0; i < N; i++) {
    const t = await env.issue("user", "provider", 100000n);
    assert.equal(t.res.status, 200, j(t.res.body));
    const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 50000n);
    assert.equal(r.status, 200, j(r.body));
    ids.push(t.res.body.macaroonId);
  }
  const txBefore = await env.prisma.settlementTx.count();
  const run = await env.workers.settlement.runOnce();
  assert.equal(run.sent, N);
  assert.equal(run.batches, Math.ceil(N / batch));
  assert.equal(run.inFlight, 0);

  const txs = await env.prisma.settlementTx.findMany({ orderBy: { createdAt: "asc" }, skip: txBefore });
  assert.equal(txs.length, Math.ceil(N / batch));
  assert.ok(txs.every((t) => t.status === "MINED" && t.itemCount <= batch && t.appliedCount === t.itemCount));

  await env.sync();
  assert.equal(await env.prisma.macaroonTicket.count({ where: { macaroonId: { in: ids }, onChainStatus: "POSTED" } }), N);
  assert.equal(userBefore - (await env.chainBalance("user")), BigInt(N) * 50000n);
  const acct = await env.account("user");
  assert.equal(acct.spentUnposted, 0n);
  await env.assertReconciled(assert);
});
