// src/core/db.js
// Prisma Client 單例 + 交易輔助
//
// 資料權威層級: 鏈上 > PostgreSQL > Redis
// 本層是鏈下的權威來源，所有「錢真正移動」的操作以此為準（§13.2 寫入順序原則）。

"use strict";

const { PrismaClient } = require("@prisma/client");
const { PrismaPg } = require("@prisma/adapter-pg");

let prisma = null;

function getPrisma() {
  if (!prisma) {
    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
    prisma = new PrismaClient({ adapter });
  }
  return prisma;
}

async function disconnect() {
  if (prisma) {
    await prisma.$disconnect();
    prisma = null;
  }
}

/**
 * 寫入 Outbox 事件 — 必須與業務寫入在**同一交易**內
 *
 * Outbox Pattern 的關鍵: 業務狀態與事件記錄同生共死。
 * 若分開兩個交易，就可能出現「狀態已改但事件遺失」導致 Redis 永遠追不上。
 *
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 */
async function enqueueOutbox(tx, { aggregateType, aggregateId, eventType, payload }) {
  return tx.outboxEvent.create({
    data: {
      aggregateType,
      aggregateId: String(aggregateId),
      eventType,
      // BigInt 無法直接進 JSON 欄位，統一轉字串
      payload: serializeBigInt(payload),
    },
  });
}

/** 遞迴將 BigInt 轉為字串，供 JSON 欄位儲存 */
function serializeBigInt(value) {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(serializeBigInt);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = serializeBigInt(v);
    return out;
  }
  return value;
}

/**
 * 寫入審計日誌
 * @param {import('@prisma/client').Prisma.TransactionClient} [tx]
 */
async function audit(client, { action, actorAddress, actorRole, targetId, targetType, details, requestId, ipAddress }) {
  return client.auditLog.create({
    data: {
      action,
      actorAddress: actorAddress ? actorAddress.toLowerCase() : null,
      actorRole: actorRole || null,
      targetId: targetId ? String(targetId) : null,
      targetType: targetType || null,
      details: details ? serializeBigInt(details) : null,
      requestId: requestId || null,
      ipAddress: ipAddress || null,
    },
  });
}

module.exports = { getPrisma, disconnect, enqueueOutbox, audit, serializeBigInt };
