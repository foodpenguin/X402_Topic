// src/core/db.js
// Prisma Client 單例 + 交易輔助
//
// 資料權威層級: 鏈上 > PostgreSQL > Redis
// 本層是鏈下的權威來源，所有「錢真正移動」的操作以此為準（§13.2 寫入順序原則）。

"use strict";

const { PrismaClient } = require("@prisma/client");
const { PrismaPg } = require("@prisma/adapter-pg");
const { parse: parsePgUrl } = require("pg-connection-string");

let prisma = null;

/**
 * 每條連線一開始就把 session 時區設成 UTC（PostgreSQL 的啟動參數 options=-c TimeZone=UTC）。
 *
 * 原因：@prisma/adapter-pg 在 timestamptz 與 JS Date 之間轉換時都不帶時區 —— 寫入時送出不帶時區的 UTC 字串
 * （formatDateTime），讀取時也把伺服器回傳的時間當成 UTC 解讀，而伺服器是依 session 時區來解讀與輸出的。
 * session 不是 UTC 時，經 Prisma 寫入的時刻會偏移，讀出的時刻（包括資料庫端 now() 寫入的值）也會反向偏移；
 * 程式自己寫、自己讀還算一致，但與資料庫端的 now()、其他用戶端以及已存在的資料都對不上
 * （2026-12-01 切到 Asia/Taipei 的服務 Postgres 時發生，見 ops/windows/README.md）。
 *
 * 以 pg 自己的解析器（pg-connection-string，與 pg/lib/connection-parameters.js 相同的呼叫方式）把網址拆成設定物件，
 * 合併 options 後交給 PrismaPg，物件裡不留 connectionString：
 *   - pg 會讓連線字串裡的參數覆蓋設定物件的同名欄位，只在物件加 options 會被網址自帶的 options 蓋掉；
 *   - 不重新組合網址：pg 接受的寫法（Unix socket 的空主機 `postgresql://u@/db?host=/run/postgresql`、
 *     密碼裡沒有跳脫的 %）用 WHATWG URL 改寫會拋錯或被二次編碼。
 * 網址原本的 options 保留，TimeZone 放在最後（同一個 -c 參數以後面的為準）。
 * 注意：經 pgbouncer 等 transaction 模式的連線池時，啟動參數可能不會傳到伺服器；目前沒有使用。
 */
const UTC_SESSION_OPTION = "-c TimeZone=UTC";

function pgAdapterConfig(connectionString) {
  if (!connectionString) throw new Error("DATABASE_URL 未設定");
  const config = parsePgUrl(connectionString);
  config.options = config.options ? `${config.options} ${UTC_SESSION_OPTION}` : UTC_SESSION_OPTION;
  return config;
}

function getPrisma() {
  if (!prisma) {
    const adapter = new PrismaPg(pgAdapterConfig(process.env.DATABASE_URL));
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

module.exports = { getPrisma, disconnect, enqueueOutbox, audit, serializeBigInt, pgAdapterConfig, UTC_SESSION_OPTION };
