// E7：Redis 遺失、PostgreSQL 由備份還原、重建三方帳本
// 歷史已消費的金額不會被加回；持續中的義務保留；還原後的差額可由鏈上事件解釋。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const { setup, teardown, withAdmin, j, dbUrl, BACKEND } = require("./harness");

const PG_CONTAINER = process.env.TEST_PG_CONTAINER || "x402-mvp-test-postgres-1";

let env;
let tickets = {};
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 10_000000n);
  await env.sync();

  // A：已回報並上鏈；B：圈存中（未回報）；C：已回報未上鏈；另有一張待使用的出金 proof
  const a = await env.issue("user", "provider", 2_000000n);
  await env.report("provider", a.res.body.macaroonId, a.res.body.macaroonIdHash, 1_000000n);
  await env.workers.settlement.runOnce();
  await env.sync();
  const b = await env.issue("user", "provider", 2_000000n);
  const c = await env.issue("user", "provider", 1_000000n);
  await env.report("provider", c.res.body.macaroonId, c.res.body.macaroonIdHash, 500000n);
  // 出金請求以 (帳戶, 金額, 時間戳) 識別：相同的請求是同一個請求的重送，Gateway 回傳同一張 proof（冪等）。
  // 之後的請求以這個時間戳為基準各自加 1、2 秒，不依經過的時間決定，才不會意外與這一張相同（第四輪審查 U-0）
  const wTs = env.clock.nowSec();
  const w = await env.requestWithdraw("user", "user", 1_000000n, wTs);
  assert.equal(w.status, 200, j(w.body));
  await env.workers.outbox.drain();
  tickets = { a: a.res.body, b: b.res.body, c: c.res.body, w: w.body, wTs };
});
after(async () => teardown(env));

// 入金 10；A 消費 1（已上鏈）；B 圈存 2；C 消費 0.5（未上鏈）；出金待用 1
const EXPECT = { available: 5_500000n, locked: 2_000000n, spentUnposted: 500000n, withdrawPending: 1_000000n };

function assertLedger(acct) {
  for (const [k, v] of Object.entries(EXPECT)) assert.equal(acct[k], v, k);
}

test("E7 Redis 資料全部遺失：餘額與資金判斷仍以 PG 為準，已消費金額不會加回", async () => {
  const user = env.address("user");
  assertLedger(await env.account("user"));
  const before = await env.api("GET", "/user/" + user + "/balance");

  await env.redis.getClient().flushdb();
  assert.equal(await env.redis.projection.readSnapshot(user), null);

  // 讀取端點改讀 PG，數字相同（舊版 Redis 是帳本，遺失後以累計入金重建會把已消費金額加回）
  const afterLoss = await env.api("GET", "/user/" + user + "/balance");
  assert.equal(afterLoss.status, 200);
  for (const k of ["availableBalance", "lockedBalance", "spentUnposted", "withdrawPending", "totalBalance"]) {
    assert.equal(afterLoss.body[k], before.body[k], k);
  }
  assert.equal(afterLoss.body.availableBalance, "5500000");

  // 資金判斷不受影響：超過可用額的簽發被拒，額度內成功
  const over = await env.issue("user", "provider", 5_600000n);
  assert.equal(over.res.status, 402);
  const ok = await env.issue("user", "provider", 500000n);
  assert.equal(ok.res.status, 200, j(ok.res.body));
  const zero = await env.report("provider", ok.res.body.macaroonId, ok.res.body.macaroonIdHash, 0n);
  assert.equal(zero.status, 200);
  assertLedger(await env.account("user"));
});

test("E7 以重建腳本由 PG 重建 Redis：持續中的義務完整保留", async () => {
  await env.redis.getClient().flushdb();
  const script = path.join(BACKEND, "scripts", "rebuild-redis.js");
  const out = execFileSync(process.execPath, [script], { env: process.env, encoding: "utf8" });
  assert.match(out, /redis projection rebuilt/);
  assert.match(out, /"mismatches":\[\]/);

  const snap = await env.redis.projection.readSnapshot(env.address("user"));
  for (const [k, v] of Object.entries(EXPECT)) assert.equal(snap[k], v, k);
  const pg = await env.account("user");
  assert.equal(snap.version, pg.version);

  // 只驗證模式：竄改一個快照後應偵測到差異並以非 0 結束
  await env.redis.getClient().hset(env.redis.keys.account(env.address("user")), "available", "1");
  let code = 0;
  try {
    execFileSync(process.execPath, [script, "--verify"], { env: process.env, encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    code = e.status;
  }
  assert.equal(code, 1);
  // 對帳 worker 以 PG 修復
  const recon = await env.workers.reconciliation.runOnce();
  assert.ok(recon.redisRepaired >= 1);
  assert.equal((await env.redis.projection.readSnapshot(env.address("user"))).available, EXPECT.available);
});

test("E7 Redis 不可用：讀取端點由 PG 提供；寫入端點暫停（沒有濫用防護時不簽發）", async () => {
  const origLimit = env.redis.rateLimiter.checkLimit;
  const origRead = env.redis.projection.readSnapshot;
  env.redis.rateLimiter.checkLimit = async () => {
    throw new Error("injected: redis down");
  };
  env.redis.projection.readSnapshot = async () => {
    throw new Error("injected: redis down");
  };
  try {
    const bal = await env.api("GET", "/user/" + env.address("user") + "/balance");
    assert.equal(bal.status, 200);
    assert.equal(bal.body.availableBalance, "5500000");
    const prep = await env.api("POST", "/auth/macaroon/prepare", {
      userAddress: env.address("user"),
      providerAddress: env.address("provider"),
      maxCapAmount: "1000",
    });
    assert.equal(prep.status, 500);
    assert.equal(prep.body.code, 50001);
  } finally {
    env.redis.rateLimiter.checkLimit = origLimit;
    env.redis.projection.readSnapshot = origRead;
  }
});

test("E7 PG 由較舊的備份還原：Indexer 自斷點重放鏈上事件，帳本回到與鏈上一致", async () => {
  // 1. 備份（T1）
  const dumpFile = "/tmp/x402_it_" + crypto.randomBytes(4).toString("hex") + ".dump";
  execFileSync("docker", ["exec", PG_CONTAINER, "pg_dump", "-U", "x402_test", "-d", env.db.name, "-Fc", "-f", dumpFile], { stdio: "pipe" });
  const atBackup = await env.account("user");
  const scannedAtBackup = (await env.prisma.indexerState.findFirst()).scannedBlock;

  // 2. 備份之後繼續有活動
  await env.mintAndDeposit("user", 5_000000n); // 鏈上入金
  await env.workers.settlement.runOnce(); // C 上鏈
  const d = await env.issue("user", "provider", 1_000000n); // 備份後才簽發並上鏈的憑證
  await env.report("provider", d.res.body.macaroonId, d.res.body.macaroonIdHash, 800000n);
  await env.workers.settlement.runOnce();
  await env.executeWithdraw("user", tickets.w); // 備份時待用的 proof 被使用
  const w2 = await env.requestWithdraw("user", "user", 1_000000n, tickets.wTs + 1); // 備份後才簽的 proof（另一個請求）
  assert.equal(w2.status, 200, j(w2.body));
  assert.equal(w2.body.replay, false, "a new request, not a replay of the first proof");
  await env.executeWithdraw("user", w2.body);
  await env.sync();
  await env.assertReconciled(assert);
  const chainUser = await env.chainBalance("user");
  const chainProvider = await env.chainBalance("provider");

  // 3. 災難：資料庫遺失，由 T1 備份還原到新的資料庫；Redis 也由還原後的 PG 重建
  const restored = "x402_it_restore_" + crypto.randomBytes(4).toString("hex");
  await withAdmin((c) => c.query('CREATE DATABASE "' + restored + '"'));
  execFileSync("docker", ["exec", PG_CONTAINER, "pg_restore", "-U", "x402_test", "-d", restored, "--no-owner", dumpFile], { stdio: "pipe" });
  execFileSync("docker", ["exec", PG_CONTAINER, "rm", "-f", dumpFile], { stdio: "pipe" });
  await env.switchDatabase(dbUrl(restored), restored);

  const afterRestore = await env.account("user");
  assert.equal(afterRestore.available, atBackup.available);
  assert.equal((await env.prisma.indexerState.findFirst()).scannedBlock, scannedAtBackup);
  const { rebuild } = require("../../scripts/rebuild-redis");
  await rebuild();
  assert.equal((await env.redis.projection.readSnapshot(env.address("user"))).available, atBackup.available);

  // 4. Indexer 從備份時的斷點重放之後的鏈上事件
  await env.sync();
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);

  // 5. 帳本與鏈上一致（對帳通過）；鏈上餘額沒有改變
  const recon = await env.assertReconciled(assert);
  assert.equal(recon.deficits.length, 0);
  assert.equal(await env.chainBalance("user"), chainUser);
  assert.equal(await env.chainBalance("provider"), chainProvider);

  // 6. 差額可解釋：
  //    C（備份中為已回報未上鏈）→ 依鏈上事件轉為已上鏈
  const c = await env.ticket(tickets.c.macaroonId);
  assert.equal(c.onChainStatus, "POSTED");
  //    備份時待用的 proof → 以 nonce 配對為已使用
  const w1 = await env.prisma.withdrawal.findUnique({ where: { id: tickets.w.withdrawalId } });
  assert.equal(w1.status, "USED");
  //    備份後才簽發的憑證 D 與 proof w2 不在還原的資料中：依鏈上事實入帳並留下稽核紀錄
  assert.equal(await env.ticket(d.res.body.macaroonId), null);
  const audits = await env.prisma.auditLog.findMany({ where: { action: { in: ["UNKNOWN_SETTLEMENT_POSTED", "WITHDRAWAL_WITHOUT_PENDING_PROOF"] } } });
  assert.deepEqual(audits.map((a) => a.action).sort(), ["UNKNOWN_SETTLEMENT_POSTED", "WITHDRAWAL_WITHOUT_PENDING_PROOF"]);
  //    B 的圈存（備份中已存在）仍然保留
  const acct = await env.account("user");
  assert.equal(acct.locked, 2_000000n);
  assert.equal((await env.ticket(tickets.b.macaroonId)).status, "LOCKED");
  //    鏈上餘額 = 可用 + 圈存 + 未上鏈消費 + 待出金
  assert.equal(acct.available + acct.locked + acct.spentUnposted + acct.withdrawPending, chainUser);

  // 7. 還原後仍可正常出金：nonce 起點已依鏈上事件往前推，不會配出已用過的 nonce
  const w3 = await env.requestWithdraw("user", "user", 1_000000n, tickets.wTs + 2);
  assert.equal(w3.status, 200, j(w3.body));
  assert.equal(w3.body.replay, false);
  assert.equal(w3.body.nonce, 3);
  await env.executeWithdraw("user", w3.body);
  await env.assertReconciled(assert);
});
