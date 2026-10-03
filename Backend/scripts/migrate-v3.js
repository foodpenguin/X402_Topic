#!/usr/bin/env node
// scripts/migrate-v3.js
// v2 → v3 資料遷移（TASK-REL-01）。完整切換順序見 docs/Runbook_v3_Cutover.md。
//
// 前提（D21）：v3 是**重新部署**的合約。新 Vault 的餘額從 0 開始，只由新 Vault 的鏈上事件產生；
// 舊部署的資產不自動搬移、也不在 v3 帳本憑空重記。舊資料全部保留為歷史紀錄。
//
//   node scripts/migrate-v3.js --report            唯讀盤點：列出舊部署尚未了結的義務（切換前執行，保存輸出）
//   node scripts/migrate-v3.js --apply             schema 已升到 0002 之後執行：標記舊憑證、補齊 bytes32 ID、正規化簽名
//   node scripts/migrate-v3.js --apply --dry-run   顯示將變更的筆數，不寫入
//
// --apply 只做三件事，全部可重複執行（冪等），且不刪除、不改動任何金額或狀態：
//   1. 舊憑證（沒有 v3 結算期限者）標記 settleSource = 'LEGACY'。v3 的回報、代送、到期、挑戰流程都不處理它們。
//   2. 補上 macaroonIdHash = keccak256(utf8(uuid))（爭議與查詢需要；唯一）。
//   3. 已保存的簽名正規化為 65-byte（鏈上只接受此形式）；無法解析者保留原值並列入報告。
//
// 不做的事：不建立 Account 列、不搬移餘額、不把 DISPUTED／LOCKED 的舊憑證改成終態。
// 舊部署的未了結義務必須在舊部署上了結（由舊版代送、到期，或使用者自行 Exit），本腳本只負責讓它們可見。

"use strict";

const { ethers } = require("ethers");
const { getPrisma, disconnect, serializeBigInt } = require("../src/core/db");

const str = (v) => (v === null || v === undefined ? "0" : v.toString());

async function hasColumn(prisma, table, column) {
  const r = await prisma.$queryRawUnsafe(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    table,
    column
  );
  return r.length > 0;
}

async function hasTable(prisma, table) {
  const r = await prisma.$queryRawUnsafe(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1`,
    table
  );
  return r.length > 0;
}

/** 唯讀盤點。可在 v2 schema（0002 之前）或 v3 schema 上執行。 */
async function report(prisma) {
  const v3 = await hasColumn(prisma, "MacaroonTicket", "settleDeadline");
  const legacyWhere = v3 ? `WHERE "settleDeadline" IS NULL` : ``;
  const q = (sql, ...args) => prisma.$queryRawUnsafe(sql, ...args);

  const ticketsByStatus = await q(
    `SELECT "status"::text AS status, "chainId", COUNT(*)::int AS count,
            COALESCE(SUM("maxCapAmount"), 0)::text AS "maxCapTotal",
            COALESCE(SUM("actualAmount"), 0)::text AS "actualTotal"
     FROM "MacaroonTicket" ${legacyWhere} GROUP BY 1, 2 ORDER BY 2, 1`
  );
  // 已鏈下結算、但沒有歸屬到任何已上鏈批次：舊部署上供應商尚未收到的款項
  const unposted = await q(
    `SELECT t."providerAddress", COUNT(*)::int AS count, COALESCE(SUM(t."actualAmount"), 0)::text AS total
     FROM "MacaroonTicket" t LEFT JOIN "SettlementBatch" b ON b."id" = t."settlementBatchId"
     WHERE t."status"::text IN ('SETTLED', 'DISPUTED') AND COALESCE(t."actualAmount", 0) > 0
       AND (t."settlementBatchId" IS NULL OR b."status"::text <> 'POSTED')
       ${v3 ? `AND t."settleDeadline" IS NULL` : ``}
     GROUP BY 1 ORDER BY 1`
  );
  const locked = await q(
    `SELECT "userAddress", COUNT(*)::int AS count, COALESCE(SUM("maxCapAmount"), 0)::text AS total, MAX("expiresAt") AS "lastExpiry"
     FROM "MacaroonTicket" WHERE "status"::text = 'LOCKED' ${v3 ? `AND "settleDeadline" IS NULL` : ``} GROUP BY 1 ORDER BY 1`
  );
  const missingSignatures = await q(
    `SELECT COUNT(*)::int AS count FROM "MacaroonTicket"
     WHERE ("userLockSignature" IS NULL OR "gatewayAttestation" IS NULL) AND "status"::text IN ('LOCKED', 'SETTLED', 'DISPUTED')
       ${v3 ? `AND "settleDeadline" IS NULL` : ``}`
  );
  const batches = await q(
    `SELECT "status"::text AS status, COUNT(*)::int AS count, COALESCE(SUM("totalDebits"), 0)::text AS "totalDebits"
     FROM "SettlementBatch" GROUP BY 1 ORDER BY 1`
  );
  const disputes = await q(
    `SELECT "status"::text AS status, COUNT(*)::int AS count, COALESCE(SUM("disputedAmount"), 0)::text AS total
     FROM "Dispute" ${v3 ? `WHERE "onChainDisputeId" IS NULL OR "openedTxHash" IS NULL` : ``} GROUP BY 1 ORDER BY 1`
  );
  const users = await q(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM("availableBalance"), 0)::text AS available, COALESCE(SUM("lockedBalance"), 0)::text AS locked
     FROM "User"`
  );
  const providers = await q(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM("pendingBalance"), 0)::text AS pending, COALESCE(SUM("stakeAmount"), 0)::text AS stake
     FROM "Provider"`
  );
  const outbox = await q(`SELECT "eventType", COUNT(*)::int AS count FROM "OutboxEvent" WHERE "processed" = false GROUP BY 1 ORDER BY 1`);
  const intents = await q(`SELECT "status"::text AS status, COUNT(*)::int AS count FROM "SolverIntent" GROUP BY 1 ORDER BY 1`);
  const cursors = await q(`SELECT "id", "lastBlockNumber"::text AS "lastBlockNumber" FROM "IndexerCursor" ORDER BY 1`);
  // v2 沒有出金表：已簽出的 proof 只留在稽核紀錄
  const withdrawAudits = await q(`SELECT COUNT(*)::int AS count FROM "AuditLog" WHERE "action"::text = 'WITHDRAW_SIGNED'`);

  const unresolved =
    unposted.length > 0 ||
    locked.length > 0 ||
    batches.some((b) => b.status !== "POSTED") ||
    disputes.some((d) => ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION"].includes(d.status)) ||
    intents.some((i) => i.status === "PENDING" || i.status === "FULFILLED");

  return serializeBigInt({
    generatedAt: new Date().toISOString(),
    schema: v3 ? "v3" : "v2",
    note:
      "以下是舊部署（v2）的資料。v3 不會接手這些義務：未上鏈的結算與有效圈存必須在舊部署上了結，" +
      "或由使用者／供應商依舊合約的 Exit 取回。鏈上餘額請以舊 Vault 為準，下列鏈下快照僅供比對。",
    tickets: ticketsByStatus,
    unpostedSettlements: unposted,
    activeLocks: locked,
    ticketsMissingSignatures: missingSignatures[0].count,
    settlementBatches: batches,
    disputes,
    solverIntents: intents,
    unprocessedOutbox: outbox,
    indexerCursors: cursors,
    withdrawProofsSigned: withdrawAudits[0].count,
    offChainSnapshots: {
      users: { count: users[0].count, available: str(users[0].available), locked: str(users[0].locked) },
      providers: { count: providers[0].count, pending: str(providers[0].pending), stake: str(providers[0].stake) },
    },
    hasUnresolvedObligations: unresolved,
  });
}

function normalizeSig(sig) {
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) return null;
  const len = (sig.length - 2) / 2;
  if (len !== 64 && len !== 65) return null;
  try {
    return ethers.Signature.from(sig).serialized.toLowerCase();
  } catch {
    return null;
  }
}

/** @returns {Promise<object>} 變更統計 */
async function apply(prisma, { dryRun = false } = {}) {
  if (!(await hasColumn(prisma, "MacaroonTicket", "settleDeadline")) || !(await hasTable(prisma, "LedgerOp"))) {
    throw new Error("schema 尚未升級到 v3：請先執行 prisma migrate resolve（基準）與 prisma migrate deploy");
  }
  const out = { dryRun, legacyMarked: 0, hashesBackfilled: 0, signaturesNormalized: 0, signaturesUnparseable: [] };

  const legacy = await prisma.macaroonTicket.findMany({
    where: { settleDeadline: null },
    select: { macaroonId: true, macaroonIdHash: true, settleSource: true, userLockSignature: true, gatewayAttestation: true },
  });

  for (const t of legacy) {
    const data = {};
    if (t.settleSource !== "LEGACY") {
      data.settleSource = "LEGACY";
      out.legacyMarked++;
    }
    if (!t.macaroonIdHash) {
      data.macaroonIdHash = ethers.keccak256(ethers.toUtf8Bytes(t.macaroonId.toLowerCase()));
      out.hashesBackfilled++;
    }
    for (const f of ["userLockSignature", "gatewayAttestation"]) {
      if (!t[f]) continue;
      const n = normalizeSig(t[f]);
      if (n === null) out.signaturesUnparseable.push({ macaroonId: t.macaroonId, field: f });
      else if (n !== t[f]) {
        data[f] = n;
        out.signaturesNormalized++;
      }
    }
    if (!dryRun && Object.keys(data).length > 0) {
      await prisma.macaroonTicket.update({ where: { macaroonId: t.macaroonId }, data });
    }
  }
  out.legacyTickets = legacy.length;
  return out;
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const prisma = getPrisma();
  const args = process.argv.slice(2);
  let result;
  if (args.includes("--report")) result = await report(prisma);
  else if (args.includes("--apply")) result = await apply(prisma, { dryRun: args.includes("--dry-run") });
  else {
    console.error("usage: migrate-v3.js --report | --apply [--dry-run]");
    process.exit(2);
  }
  console.log(JSON.stringify(result, null, 2));
  await disconnect();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(JSON.stringify({ level: "fatal", msg: e.message }));
    await disconnect();
    process.exit(1);
  });
}

module.exports = { report, apply };
