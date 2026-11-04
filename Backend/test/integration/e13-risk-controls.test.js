// E13：風控與同步（FIX_PLAN 階段 2）
//
//   B-5   到期掃描以游標往後掃：前面被略過的列不會讓後面的列永遠處理不到
//   B-8   對帳的快照恰好對應 scannedBlock：與 Indexer 並行時不誤報
//   BP-1  對帳發現帳本高於鏈上（或讀不到鏈上餘額）時暫停受影響帳戶的簽發與出金，比對一致後解除
//   BP-2  /admin/metrics 的最近一次對帳由資料庫讀取（對帳在 worker 行程執行）
//   BP-4  Exit 放款超過帳本的可用餘額時當下告警；BP-6 告警送到 ALERT_WEBHOOK_URL 並節流
//   BP-7／N-4  /meta 與資金操作對 Indexer 健康的判斷一致
//   BP-8  非 Vault 合約的事件無法解碼時，全部帳戶暫停（Gateway 看不到這筆 Exit 就不能繼續簽發）

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

const ADMIN = { "X-Admin-Api-Key": "test-admin-key" };
const SCAN_BATCH = 5;
let env;
let hook;
const received = [];

before(async () => {
  // 告警的接收端
  hook = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end("ok");
    });
  });
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  env = await setup({
    env: {
      WORKER_SCAN_BATCH_SIZE: String(SCAN_BATCH),
      ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`,
      ALERT_THROTTLE_SECONDS: "300",
    },
  });
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 50_000000n);
  await env.mintAndDeposit("user2", 50_000000n);
  await env.sync();
});
after(async () => {
  await teardown(env);
  await new Promise((r) => hook.close(r));
});

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("E13 到期掃描（B-5）：最早到期的一整頁都是「鏈上已結算、事件尚未套用」時，後面的圈存仍在同一輪釋放", async () => {
  const ids = [];
  for (let i = 0; i < SCAN_BATCH + 1; i++) {
    const t = await env.issue("user", "provider", 100000n);
    assert.equal(t.res.status, 200, j(t.res.body));
    ids.push(t.res.body.macaroonId);
  }
  await env.warp(600 + 4 * 3600 + 60); // 過了 settleDeadline（E + 4h）
  await env.sync();

  const ordered = await env.prisma.macaroonTicket.findMany({
    where: { macaroonId: { in: ids } },
    orderBy: [{ settleDeadline: "asc" }, { macaroonId: "asc" }],
  });
  // 前 SCAN_BATCH 張在節點上看起來已經結算（Indexer 還沒套用事件）
  const fakeSettled = new Set(ordered.slice(0, SCAN_BATCH).map((t) => t.macaroonIdHash.slice(2).toLowerCase()));
  const iface = env.read.vault.interface;
  const selector = iface.getFunction("getSettlement").selector;
  env.faults.rules.push({
    method: "eth_call",
    match: (p) => typeof p[0]?.data === "string" && p[0].data.startsWith(selector) && fakeSettled.has(p[0].data.slice(10, 74).toLowerCase()),
    mode: "result",
    result: iface.encodeFunctionResult("getSettlement", [[env.address("user"), 100000n, env.address("provider"), 1n]]),
  });
  try {
    const r = await env.workers.expiry.runOnce();
    assert.equal(r.pendingOnChain, SCAN_BATCH, j(r));
    assert.equal(r.expired, 1, "the credential after the skipped page is released in the same round");
    assert.equal((await env.ticket(ordered[SCAN_BATCH].macaroonId)).status, "EXPIRED");
  } finally {
    env.faults.rules.length = 0;
  }
  // 規則移除後（其實沒有結算）：其餘的照常釋放
  assert.equal((await env.workers.expiry.runOnce()).expired, SCAN_BATCH);
  await env.sync();
  await env.assertReconciled(assert);
});

test("E13 對帳發現帳本高於鏈上（BP-1）：該帳戶暫停簽發與出金；帳本低於鏈上只告警；比對一致後解除", async () => {
  const user = env.address("user");
  const user2 = env.address("user2");
  await env.prisma.account.update({ where: { address: user }, data: { available: { increment: 1_000000n } } });
  await env.prisma.account.update({ where: { address: user2 }, data: { available: { decrement: 1_000000n } } });

  const r = await env.workers.reconciliation.runOnce();
  assert.equal(r.chainMismatches.length, 2, j(r));
  assert.equal(r.holds.opened, 1);
  const holds = await env.prisma.reconciliationHold.findMany({ where: { clearedAt: null } });
  assert.deepEqual(holds.map((h) => [h.account, h.kind]), [[user, "LEDGER_ABOVE_CHAIN"]]);

  const blocked = await env.issue("user", "provider", 1_000000n);
  assert.deepEqual([blocked.res.status, blocked.res.body.code], [409, 40909], j(blocked.res.body));
  const wd = await env.requestWithdraw("user", "user", 1_000000n);
  assert.deepEqual([wd.status, wd.body.code], [409, 40909], j(wd.body));
  // 帳本低於鏈上：風險在使用者自己，不暫停
  const other = await env.issue("user2", "provider", 1_000000n);
  assert.equal(other.res.status, 200, j(other.res.body));

  // 第二輪：同一個暫停不重複開
  assert.equal((await env.workers.reconciliation.runOnce()).holds.opened, 0);

  // 修正帳本（查明原因後）：下一輪比對一致即解除
  await env.prisma.account.update({ where: { address: user }, data: { available: { decrement: 1_000000n } } });
  await env.prisma.account.update({ where: { address: user2 }, data: { available: { increment: 1_000000n } } });
  const r2 = await env.workers.reconciliation.runOnce();
  assert.equal(r2.holds.cleared, 1);
  assert.equal(r2.holds.open, 0);
  const ok = await env.issue("user", "provider", 1_000000n);
  assert.equal(ok.res.status, 200, j(ok.res.body));
});

test("E13 對帳讀不到鏈上餘額（BP-1、D-h）：全部帳戶暫停；讀得到之後解除", async () => {
  const selector = env.read.vault.interface.getFunction("getUserBalance").selector;
  env.faults.rules.push({ method: "eth_call", match: (p) => typeof p[0]?.data === "string" && p[0].data.startsWith(selector), mode: "error" });
  let r;
  try {
    r = await env.workers.reconciliation.runOnce();
  } finally {
    env.faults.rules.length = 0;
  }
  assert.ok(r.chainUnknown > 0, j(r));
  const blocked = await env.issue("user2", "provider", 1_000000n);
  assert.deepEqual([blocked.res.status, blocked.res.body.code, blocked.res.body.scope], [409, 40909, "all"], j(blocked.res.body));
  const r2 = await env.workers.reconciliation.runOnce();
  assert.equal(r2.chainUnknown, 0);
  assert.equal(r2.holds.open, 0);
  assert.equal((await env.issue("user2", "provider", 1_000000n)).res.status, 200);
});

test("E13 /admin/metrics 的最近一次對帳由資料庫讀取（BP-2）", async () => {
  await env.workers.reconciliation.runOnce();
  const m = await env.api("GET", "/admin/metrics", undefined, ADMIN);
  assert.equal(m.status, 200, j(m.body));
  assert.ok(m.body.lastReconciliation && m.body.lastReconciliation.lastRunAt, j(m.body.lastReconciliation));
  // 不是 API 行程的記憶體：刪掉資料庫的紀錄後就沒有
  await env.prisma.reconciliationRun.deleteMany({});
  const m2 = await env.api("GET", "/admin/metrics", undefined, ADMIN);
  assert.equal(m2.body.lastReconciliation, null);
});

test("E13 對帳與 Indexer 並行（B-8）：100 輪都沒有誤報的鏈上差異，也沒有開出任何暫停", async () => {
  let skipped = 0;
  for (let i = 0; i < 100; i++) {
    // 每輪兩筆入金、落在不同的區塊：Indexer 的一輪會逐事件提交，對帳可能剛好在中途取得快照
    await env.mintAndDeposit(i % 2 ? "user" : "user2", 10000n);
    await env.mintAndDeposit(i % 2 ? "user2" : "user", 10000n);
    await env.mine(2);
    const [, r] = await Promise.all([env.indexer.tick(), env.workers.reconciliation.runOnce()]);
    assert.deepEqual(r.chainMismatches, [], `round ${i}: ${j(r)}`);
    assert.equal(r.holds.opened, 0);
    if (r.skipped) skipped++;
  }
  await env.sync();
  const last = await env.workers.reconciliation.runOnce();
  assert.equal(last.consistent, true, j(last));
  // 只是記錄：有多少輪剛好落在 Indexer 的中途而略過比對
  assert.ok(skipped >= 0);
});

test("E13 /meta 與資金操作對 Indexer 健康的判斷一致（BP-7、N-4）", async () => {
  const id = (await env.prisma.indexerState.findFirst()).id;
  // 事件處理在重試中：兩邊都不是正常
  await env.prisma.indexerState.update({ where: { id }, data: { lastError: "handler retry pending" } });
  let meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.status, "degraded");
  let t = await env.issue("user2", "provider", 100000n);
  assert.deepEqual([t.res.status, t.res.body.code], [503, 50302], j(t.res.body));

  // 進度停滯（超過 INDEXER_STALE_MS）：兩邊都不是正常。
  // updatedAt 以產品判斷停滯時用的同一個時鐘（Gateway 行程的 Date.now()；正式環境由 Prisma 的 @updatedAt 以同一種時鐘寫入）設定，
  // 並與設定的門檻保持明確的距離。原本以資料庫的 now() − 1 小時寫入，恰好等於測試環境的 INDEXER_STALE_MS（1 小時），
  // 又混用資料庫與 Node 兩個時鐘：餘裕只有幾毫秒，資料庫時鐘稍快（例如 Docker Desktop 的 VM）就判為未停滯（第二輪審查 S-0）
  const staleMs = env.config.indexer.staleMs;
  await env.prisma.indexerState.update({ where: { id }, data: { lastError: null, updatedAt: new Date(Date.now() - staleMs + 60_000) } });
  meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.status, "synced", "one minute inside INDEXER_STALE_MS is not stale");
  await env.prisma.indexerState.update({ where: { id }, data: { updatedAt: new Date(Date.now() - staleMs - 60_000) } });
  meta = await env.api("GET", "/meta");
  assert.notEqual(meta.body.indexer.status, "synced");
  t = await env.issue("user2", "provider", 100000n);
  assert.deepEqual([t.res.status, t.res.body.code], [503, 50302], j(t.res.body));

  await env.sync();
  meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.status, "synced");
  t = await env.issue("user2", "provider", 100000n);
  assert.equal(t.res.status, 200, j(t.res.body));
});

test("E13 非 Vault 合約的事件無法解碼（BP-8）：死信以 '*' 暫停全部帳戶；修正並重試後恢復", async () => {
  const handlers = require("../../src/indexer/handlers");
  const original = handlers.decode;
  // 模擬 ExitManager 的 ABI 與部署不符：ExitRequested 無法解碼
  handlers.decode = (log) => {
    const d = original(log);
    return d && d.name === "ExitRequested" ? null : d;
  };
  await env.mintAndDeposit("other", 2_000000n);
  try {
    await env.send(env.contracts(env.wallets.other).exitManager.requestExit(1_000000n));
    await env.sync();
  } finally {
    handlers.decode = original;
  }
  const dead = await env.prisma.processedEvent.findMany({ where: { status: "DEAD" } });
  assert.equal(dead.length, 1);
  assert.deepEqual(dead[0].accounts, ["*"]);
  // 與這筆 Exit 無關的帳戶也暫停：看不到它，就無法判斷誰在退出
  const t = await env.issue("user2", "provider", 100000n);
  assert.deepEqual([t.res.status, t.res.body.code], [503, 50302], j(t.res.body));

  const retry = await env.api("POST", "/admin/dead-letters/" + dead[0].id + "/retry", {}, ADMIN);
  assert.equal(retry.body.ok, true, j(retry.body));
  assert.equal((await env.prisma.exitRequest.findFirst({ where: { account: env.address("other") } })).status, "ACTIVE");
  const ok = await env.issue("user2", "provider", 100000n);
  assert.equal(ok.res.status, 200, j(ok.res.body));
  await env.send(env.contracts(env.wallets.other).exitManager.cancelExit());
  await env.sync();
});

test("E13 結算交易卡在低手續費（N-13）：以同一個 nonce 提高手續費重簽；重簽的版本上鏈後結案，只扣款一次", async () => {
  const t = await env.issue("user", "provider", 300000n);
  assert.equal(t.res.status, 200, j(t.res.body));
  assert.equal((await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 200000n)).status, 200);
  const before = await env.chainBalance("user");
  const original = env.config.settlement.feeBumpAfterMs;
  await env.provider.send("evm_setAutomine", [false]);
  try {
    // 送出後不出塊：交易留在交易池
    const r1 = await env.workers.settlement.runOnce({ waitMs: 300 });
    assert.equal(r1.inFlight, 1, j(r1));
    const stx = await env.prisma.settlementTx.findFirst({ where: { status: "SENDING" } });
    const first = ethers.Transaction.from(stx.rawTx);
    // base fee 漲到高於這筆交易的 maxFeePerGas：出塊也不會納入它
    const above = ethers.toQuantity(first.maxFeePerGas + 1n);
    await env.provider.send("anvil_setNextBlockBaseFeePerGas", [above]);
    await env.provider.send("evm_mine", []);
    assert.equal(await env.provider.getTransactionReceipt(stx.txHash), null);

    // 還沒到提高手續費的時間：只重送同一筆
    assert.equal((await env.workers.settlement.runOnce({ waitMs: 300 })).inFlight, 1);
    assert.deepEqual((await env.prisma.settlementTx.findUnique({ where: { id: stx.id } })).replacements, []);

    // 到時間了：以同一個 nonce、更高的手續費重簽
    env.config.settlement.feeBumpAfterMs = 0;
    assert.equal((await env.workers.settlement.runOnce({ waitMs: 300 })).inFlight, 1);
    const bumped = await env.prisma.settlementTx.findUnique({ where: { id: stx.id } });
    assert.equal(bumped.replacements.length, 1);
    const second = ethers.Transaction.from(bumped.replacements[0].rawTx);
    assert.equal(second.nonce, first.nonce, "same nonce");
    assert.ok(second.maxFeePerGas >= (first.maxFeePerGas * 120n) / 100n, "at least +20%");

    // 下一個區塊的 base fee 仍高於原始交易的手續費：只有重簽的版本能上鏈
    await env.provider.send("anvil_setNextBlockBaseFeePerGas", [above]);
    await env.provider.send("evm_mine", []);
    const r3 = await env.workers.settlement.runOnce({ waitMs: 300 });
    assert.equal(r3.inFlight, 0, j(r3));
    const done = await env.prisma.settlementTx.findUnique({ where: { id: stx.id } });
    assert.equal(done.status, "MINED");
    assert.equal(done.txHash, bumped.replacements[0].txHash, "the mined version becomes the transaction's hash");
    assert.equal(done.replacements[0].txHash, stx.txHash, "the original is kept as history");
  } finally {
    env.config.settlement.feeBumpAfterMs = original;
    await env.provider.send("evm_setAutomine", [true]);
  }
  await env.sync();
  assert.equal((await env.ticket(t.res.body.macaroonId)).onChainStatus, "POSTED");
  assert.equal(before - (await env.chainBalance("user")), 200000n, "charged exactly once");
  await env.assertReconciled(assert);
});

test("E13 Exit 放款超過帳本的可用餘額（BP-4）：Indexer 套用時當下告警，並送到 ALERT_WEBHOOK_URL（BP-6）；同類告警節流", async () => {
  const user2 = env.address("user2");
  // 帳本：圈存 5 後可用餘額少於鏈上餘額；使用者繞過 Gateway 以 Exit 領走鏈上全部
  const lock = await env.issue("user2", "provider", 5_000000n, 3600);
  assert.equal(lock.res.status, 200, j(lock.res.body));
  const onChain = await env.chainBalance("user2");
  const em = env.contracts(env.wallets.user2).exitManager;
  await env.send(em.requestExit(onChain));
  const ex = await env.read.exitManager.getExit(user2);
  const now = (await env.provider.getBlock("latest")).timestamp;
  await env.warp(Number(ex.claimableAt) - now + 60);
  received.length = 0;
  await env.send(em.finalizeExit());
  await env.sync();

  const acct = await env.account("user2");
  assert.ok(acct.available < 0n, "the deficit is kept, not clamped to zero");
  const got = await waitFor(() => received.find((r) => r.key === "handler:exit_payout_exceeds_ledger"));
  assert.ok(got, j(received));
  assert.equal(got.account, user2);

  // 同一類告警在節流期間只送一次
  const alerts = require("../../src/core/alerts");
  const before = received.length;
  await alerts.notify("test:same-kind", { msg: "first" });
  await alerts.notify("test:same-kind", { msg: "second" });
  await waitFor(() => received.length > before);
  assert.equal(received.filter((r) => r.key === "test:same-kind").length, 1);
});
