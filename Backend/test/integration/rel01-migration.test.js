// REL-01：帶歷史資料與未完成義務的 v2 資料庫 → v3 遷移演練
//
// 驗證：
//   - 既有 v2 資料庫（沒有 Prisma migration 歷史）依 runbook 步驟升級，不清庫、不遺失資料。
//   - 舊部署的未了結義務在切換前的盤點報告中可見；遷移不改動其金額與狀態。
//   - v3 在新部署上從 0 開始：不把舊的鏈下餘額快照憑空記入新帳本。
//   - v3 的 worker 與 API 不處理舊憑證；舊供應商紀錄不能用來簽發。

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const { Client } = require("pg");
const { ethers } = require("ethers");
const { setup, teardown, createDatabaseFromSql, dropDatabase, j, KEYS, ROLE, BACKEND } = require("./harness");

const MIG = path.join(BACKEND, "prisma", "migrations");
const OLD_CHAIN = 11155111;
const addr = (name) => new ethers.Wallet(KEYS[ROLE[name]]).address;

let legacyDb;
let env;
let before02;
const ids = { locked: crypto.randomUUID(), unposted: crypto.randomUUID(), posted: crypto.randomUUID(), expired: crypto.randomUUID(), disputed: crypto.randomUUID() };

function run(cmd, args, extraEnv = {}) {
  return execFileSync(cmd, args, {
    cwd: BACKEND,
    env: { ...process.env, DATABASE_URL: legacyDb.url, ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32" && cmd === "npx",
  });
}

async function withDb(fn) {
  const c = new Client({ connectionString: legacyDb.url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const TABLES = ["User", "Provider", "MacaroonTicket", "SettlementBatch", "Dispute", "DisputeEvidence", "AuditLog", "OutboxEvent", "IndexerCursor", "OnChainTransaction"];

async function fingerprint(c) {
  const out = {};
  for (const t of TABLES) out[t] = Number((await c.query('SELECT COUNT(*) AS n FROM "' + t + '"')).rows[0].n);
  out.tickets = (
    await c.query(
      'SELECT "macaroonId", "status"::text AS status, "maxCapAmount"::text AS cap, "actualAmount"::text AS actual, "settlementBatchId"::text AS batch, "chainId" FROM "MacaroonTicket" ORDER BY 1'
    )
  ).rows;
  out.audit = (await c.query('SELECT "action"::text AS action, "targetId" FROM "AuditLog" ORDER BY "action"::text')).rows;
  out.users = (await c.query('SELECT "address", "availableBalance"::text AS a, "lockedBalance"::text AS l, "nonce" FROM "User" ORDER BY 1')).rows;
  out.disputes = (await c.query('SELECT "macaroonId", "status"::text AS status, "disputedAmount"::text AS amt FROM "Dispute" ORDER BY 1')).rows;
  return out;
}

before(async () => {
  // 1. 既有的 v2 資料庫：只有 0000（v2 schema）與 0001（CHECK 約束），沒有 _prisma_migrations
  legacyDb = await createDatabaseFromSql([
    path.join(MIG, "0000_baseline", "migration.sql"),
    path.join(MIG, "0001_check_constraints", "migration.sql"),
  ]);

  const user = addr("user");
  const provider = addr("provider");
  const batchPosted = crypto.randomUUID();
  const batchFailed = crypto.randomUUID();
  const disputeId = crypto.randomUUID();
  const w = ethers.Wallet.createRandom();
  const sig65 = await w.signMessage("legacy");
  const sig64 = ethers.Signature.from(sig65).compactSerialized;

  await withDb(async (c) => {
    await c.query(
      'INSERT INTO "User" ("address", "depositedTotal", "availableBalance", "lockedBalance", "nonce", "primaryChainId", "updatedAt") VALUES ($1, 1000000000, 500000000, 2000000, 3, $2, now())',
      [user, OLD_CHAIN]
    );
    await c.query(
      'INSERT INTO "Provider" ("address", "endpointUrl", "stakeAmount", "isActive", "chainId", "pendingBalance", "withdrawNonce", "updatedAt") VALUES ($1, $2, 100000000, true, $3, 1500000, 1, now())',
      [provider, "https://legacy.example", OLD_CHAIN]
    );
    await c.query(
      'INSERT INTO "SettlementBatch" ("id", "batchRoot", "chainId", "status", "totalDebits", "totalCredits", "macaroonCount", "postedAt", "updatedAt") VALUES ($1, $2, $3, \'POSTED\', 1000000, 1000000, 1, now(), now()), ($4, $5, $3, \'FAILED\', 700000, 700000, 0, NULL, now())',
      [batchPosted, ethers.id("posted"), OLD_CHAIN, batchFailed, ethers.id("failed")]
    );
    const ticket = (id, status, cap, actual, batch, userSig, att) =>
      c.query(
        'INSERT INTO "MacaroonTicket" ("macaroonId", "identifier", "userAddress", "providerAddress", "maxCapAmount", "actualAmount", "status", "expiresAt", "chainId", "userLockSignature", "gatewayAttestation", "lockNonce", "settlementBatchId", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7::"MacaroonStatus", now() - interval \'1 day\', $8, $9, $10, 7, $11, now())',
        [id, "x402:" + id, user, provider, cap, actual, status, OLD_CHAIN, userSig, att, batch]
      );
    await ticket(ids.locked, "LOCKED", 2000000, null, null, sig64, sig65); // 64-byte 簽名：遷移時正規化
    await ticket(ids.unposted, "SETTLED", 1000000, 700000, null, sig65, sig65); // 已鏈下結算、未上鏈
    await ticket(ids.posted, "SETTLED", 1000000, 1000000, batchPosted, sig65, sig65);
    await ticket(ids.expired, "EXPIRED", 500000, null, null, null, null); // 無簽名的歷史憑證
    await ticket(ids.disputed, "DISPUTED", 800000, 800000, null, sig65, "0xnot-a-signature");
    await c.query(
      'INSERT INTO "Dispute" ("id", "macaroonId", "userAddress", "providerAddress", "reason", "status", "disputedAmount", "evidenceDeadline", "updatedAt") VALUES ($1, $2, $3, $4, \'OVERCHARGE\', \'EVIDENCE_PERIOD\', 800000, now() + interval \'1 day\', now())',
      [disputeId, ids.disputed, user, provider]
    );
    await c.query(
      'INSERT INTO "DisputeEvidence" ("id", "disputeId", "submitterAddress", "submitterRole", "evidenceHash") VALUES ($1, $2, $3, \'user\', $4)',
      [crypto.randomUUID(), disputeId, user, ethers.id("ev")]
    );
    for (const action of ["MACAROON_ISSUED", "MACAROON_SETTLED", "USER_WITHDRAW_SIGNED", "DISPUTE_OPENED", "SETTLEMENT_BATCH_POSTED"]) {
      await c.query('INSERT INTO "AuditLog" ("id", "action", "actorAddress", "targetId") VALUES ($1, $2::"AuditAction", $3, $4)', [
        crypto.randomUUID(),
        action,
        user.toLowerCase(),
        ids.posted,
      ]);
    }
    await c.query(
      'INSERT INTO "OutboxEvent" ("id", "aggregateType", "aggregateId", "eventType", "payload") VALUES ($1, \'MacaroonTicket\', $2, \'MACAROON_SETTLED\', $3)',
      [crypto.randomUUID(), ids.unposted, JSON.stringify({ userAddress: user, providerAddress: provider, maxCapAmount: "1000000", actualAmount: "700000" })]
    );
    await c.query(
      'INSERT INTO "IndexerCursor" ("id", "chainId", "contractAddress", "eventName", "lastBlockNumber", "updatedAt") VALUES ($1, $2, $3, \'Deposit\', 12345, now())',
      [OLD_CHAIN + ":vault:Deposit", OLD_CHAIN, "0x00000000000000000000000000000000000000A1"]
    );
    await c.query(
      'INSERT INTO "OnChainTransaction" ("id", "txHash", "chainId", "type", "status", "userAddress", "grossAmount", "netAmount", "logIndex", "updatedAt") VALUES ($1, $2, $3, \'DEPOSIT\', \'SUCCESS\', $4, 1000000000, 1000000000, 0, now())',
      [crypto.randomUUID(), ethers.id("legacy-deposit"), OLD_CHAIN, user]
    );
    before02 = await fingerprint(c);
  });
});

after(async () => {
  if (env) await teardown(env, { keepDb: true });
  if (legacyDb) await dropDatabase(legacyDb.name);
});

test("REL-01 切換前的唯讀盤點：舊部署未了結的義務全部可見", async () => {
  const report = JSON.parse(run(process.execPath, ["scripts/migrate-v3.js", "--report"]));
  assert.equal(report.schema, "v2");
  assert.equal(report.hasUnresolvedObligations, true);
  // 已鏈下結算但未上鏈：unposted（0.7）與 disputed（0.8）
  assert.equal(report.unpostedSettlements.length, 1);
  assert.equal(report.unpostedSettlements[0].count, 2);
  assert.equal(report.unpostedSettlements[0].total, "1500000");
  assert.equal(report.activeLocks[0].total, "2000000");
  assert.equal(report.ticketsMissingSignatures, 0);
  assert.deepEqual(report.settlementBatches.map((b) => [b.status, b.count]), [["FAILED", 1], ["POSTED", 1]]);
  assert.deepEqual(report.disputes.map((d) => [d.status, d.total]), [["EVIDENCE_PERIOD", "800000"]]);
  assert.equal(report.unprocessedOutbox[0].count, 1);
  assert.equal(report.withdrawProofsSigned, 0);
  assert.equal(report.offChainSnapshots.users.available, "500000000");
  // 盤點不寫入
  await withDb(async (c) => assert.deepEqual(await fingerprint(c), before02));
});

test("REL-01 schema 升級：以既有資料庫為基準（不重建），資料完整保留", async () => {
  // 尚未升級時，--apply 拒絕執行
  assert.throws(() => run(process.execPath, ["scripts/migrate-v3.js", "--apply"]));

  // runbook：把既有結構標記為已套用的基準，再套用 v3 migration
  run("npx", ["prisma", "migrate", "resolve", "--applied", "0000_baseline"]);
  run("npx", ["prisma", "migrate", "resolve", "--applied", "0001_check_constraints"]);
  const out = run("npx", ["prisma", "migrate", "deploy"]);
  assert.match(out, /0002_v3_ledger/);

  await withDb(async (c) => {
    const after02 = await fingerprint(c);
    assert.deepEqual(after02, before02, "no row lost or altered by the schema migration");
    // AuditLog.action 由 enum 轉為文字，值不變
    const t = await c.query("SELECT data_type FROM information_schema.columns WHERE table_name = 'AuditLog' AND column_name = 'action'");
    assert.equal(t.rows[0].data_type, "text");
    // 新帳本是空的：沒有把舊的餘額快照搬進來
    assert.equal(Number((await c.query('SELECT COUNT(*) AS n FROM "Account"')).rows[0].n), 0);
    assert.equal(Number((await c.query('SELECT COUNT(*) AS n FROM "LedgerOp"')).rows[0].n), 0);
  });
  // 再次 deploy 是無動作
  assert.match(run("npx", ["prisma", "migrate", "deploy"]), /No pending migrations/);
});

test("REL-01 資料遷移：標記舊憑證、補齊 ID、正規化簽名；可重複執行", async () => {
  const dry = JSON.parse(run(process.execPath, ["scripts/migrate-v3.js", "--apply", "--dry-run"]));
  assert.equal(dry.legacyTickets, 5);
  assert.equal(dry.legacyMarked, 5);
  await withDb(async (c) => {
    assert.equal(Number((await c.query('SELECT COUNT(*) AS n FROM "MacaroonTicket" WHERE "settleSource" = \'LEGACY\'')).rows[0].n), 0, "dry-run writes nothing");
  });

  const applied = JSON.parse(run(process.execPath, ["scripts/migrate-v3.js", "--apply"]));
  assert.equal(applied.legacyMarked, 5);
  assert.equal(applied.hashesBackfilled, 5);
  assert.equal(applied.signaturesNormalized, 1, "the 64-byte signature is expanded");
  assert.deepEqual(applied.signaturesUnparseable, [{ macaroonId: ids.disputed, field: "gatewayAttestation" }]);

  const again = JSON.parse(run(process.execPath, ["scripts/migrate-v3.js", "--apply"]));
  assert.equal(again.legacyMarked + again.hashesBackfilled + again.signaturesNormalized, 0, "idempotent");

  await withDb(async (c) => {
    assert.deepEqual(await fingerprint(c), before02, "amounts and statuses untouched");
    const r = await c.query('SELECT "macaroonIdHash", "userLockSignature" FROM "MacaroonTicket" WHERE "macaroonId" = $1', [ids.locked]);
    assert.equal(r.rows[0].macaroonIdHash, ethers.keccak256(ethers.toUtf8Bytes(ids.locked)));
    assert.equal((r.rows[0].userLockSignature.length - 2) / 2, 65);
  });
  const report = JSON.parse(run(process.execPath, ["scripts/migrate-v3.js", "--report"]));
  assert.equal(report.schema, "v3");
  assert.equal(report.unpostedSettlements[0].total, "1500000", "legacy obligations remain visible after migration");
});

test("REL-01 v3 在新部署上啟動：新帳本從 0 開始，舊資料不被處理也不被動用", async () => {
  env = await setup({ database: legacyDb });
  const user = env.address("user");
  const provider = env.address("provider");
  await env.sync();

  // 舊的鏈下餘額快照（500 USDC）不會出現在 v3
  const bal = await env.api("GET", "/user/" + user + "/balance");
  assert.equal(bal.body.availableBalance, "0");
  assert.equal(bal.body.lockedBalance, "0");
  assert.equal(bal.body.activeMacaroons, 0, "legacy LOCKED tickets are not counted as active");
  assert.equal(bal.body.onChainBalance, "0");

  // 舊部署的供應商紀錄不是本鏈的註冊：不在清單內，也不能簽發
  assert.equal((await env.api("GET", "/providers")).body.data.length, 0);
  assert.equal((await env.api("GET", "/providers/" + provider)).status, 404);
  await env.mintAndDeposit("user", 10_000000n);
  await env.sync();
  const denied = await env.issue("user", "provider", 1_000000n);
  assert.equal(denied.prep.status, 403);
  assert.equal(denied.prep.body.code, 40020);

  // 舊憑證不能在 v3 回報或取證
  const rep = await env.report("provider", ids.locked, ethers.keccak256(ethers.toUtf8Bytes(ids.locked)), 100000n);
  assert.equal(rep.status, 409);
  assert.equal(rep.body.code, 40908);
  const ev = await env.api("GET", "/macaroons/" + ids.locked + "/evidence", undefined, await env.authHeaders("user", ids.locked));
  assert.equal(ev.status, 409);

  // workers 不處理舊憑證（即使它們早已過期），也不因它們出錯
  await env.mine(2);
  const ex = await env.workers.expiry.runOnce();
  assert.equal(ex.expired + ex.voided, 0);
  const st = await env.workers.settlement.runOnce();
  assert.equal(st.sent, 0);
  // 舊版 Outbox 事件被消化為無動作（先前的 sync 已處理），不寫入任何餘額
  await env.workers.outbox.drain();
  const legacyEvt = await env.prisma.outboxEvent.findFirst({ where: { eventType: "MACAROON_SETTLED" } });
  assert.equal(legacyEvt.processed, true);
  assert.equal(await env.prisma.account.count({ where: { address: provider } }), 0, "legacy event credited nothing");
  assert.equal((await env.account("user")).available, 10_000000n);

  // 供應商在新部署註冊後，正常流程可運作
  await env.registerProvider("provider", 200_000000n);
  await env.sync();
  const p = await env.prisma.provider.findUnique({ where: { address: provider } });
  assert.equal(p.chainId, env.config.chain.chainId);
  assert.equal(p.stakeAmount, 200_000000n);
  const t = await env.issue("user", "provider", 2_000000n);
  assert.equal(t.res.status, 200, j(t.res.body));
  const r = await env.report("provider", t.res.body.macaroonId, t.res.body.macaroonIdHash, 1_200000n);
  assert.equal(r.status, 200, j(r.body));
  assert.equal((await env.workers.settlement.runOnce()).sent, 1);
  await env.sync();
  assert.equal(await env.chainBalance("provider"), 1_200000n);
  await env.assertReconciled(assert);

  // 舊資料仍原封不動
  const legacy = await env.prisma.macaroonTicket.findMany({ where: { settleSource: "LEGACY" }, orderBy: { macaroonId: "asc" } });
  assert.equal(legacy.length, 5);
  const byId = Object.fromEntries(legacy.map((x) => [x.macaroonId, x]));
  assert.equal(byId[ids.locked].status, "LOCKED");
  assert.equal(byId[ids.unposted].status, "SETTLED");
  assert.equal(byId[ids.unposted].onChainStatus, "NONE");
  assert.equal(byId[ids.disputed].status, "DISPUTED");
  assert.equal((await env.prisma.dispute.findFirst({ where: { macaroonId: ids.disputed } })).status, "EVIDENCE_PERIOD");
  assert.equal(await env.prisma.auditLog.count({ where: { action: "USER_WITHDRAW_SIGNED" } }), 1);
  const u = await env.prisma.user.findUnique({ where: { address: user } });
  assert.equal(u.availableBalance, 500000000n, "legacy snapshot column preserved as history");
  // 清單端點標示舊憑證
  const list = await env.api("GET", "/user/" + user + "/macaroons?pageSize=50");
  assert.equal(list.body.data.filter((m) => m.legacy).length, 5);
  assert.equal(list.body.data.filter((m) => !m.legacy).length, 1);
});
