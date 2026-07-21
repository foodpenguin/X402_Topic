// src/workers/expiryCron.js
// Macaroon 過期退款 — 設計文件 §13.2 流程 [C]、§12.2 約束 3
//
// ⚠️ 這是**主機制**，不是 fallback。
//    Redis keyspace notification 是 fire-and-forget（重啟期間過期的 key 不發通知、
//    高負載下 Pub/Sub 可能背壓丟棄），把「退錢給使用者」押在上面是不可接受的。
//    expiryListener 只是加速通道。
//
// 寫入順序: PG-first（錢移動）。Redis 釋放失敗由 Outbox Worker 重放。

"use strict";

const { config } = require("../core/config");
const { getPrisma, enqueueOutbox } = require("../core/db");
const redis = require("../redis");
const { keys } = require("../redis/keyBuilder");

let _running = false;
let _timer = null;

/**
 * 處理單筆過期 —— 冪等：以 PG 樂觀鎖為準
 * @returns {Promise<boolean>} 是否確實處理了（false = 已被他人處理）
 */
async function expireOne(ticket) {
  const prisma = getPrisma();

  const result = await prisma.$transaction(async (tx) => {
    // 樂觀鎖：只有仍為 LOCKED 才處理，與結算流程互斥
    const updated = await tx.macaroonTicket.updateMany({
      where: { macaroonId: ticket.macaroonId, status: "LOCKED" },
      data: { status: "EXPIRED", refundedAmount: ticket.maxCapAmount },
    });
    if (updated.count === 0) return { handled: false };

    await enqueueOutbox(tx, {
      aggregateType: "MacaroonTicket",
      aggregateId: ticket.macaroonId,
      eventType: "MACAROON_EXPIRED",
      payload: {
        userAddress: ticket.userAddress,
        providerAddress: ticket.providerAddress,
        maxCapAmount: ticket.maxCapAmount,
      },
    });

    return { handled: true };
  });

  if (!result.handled) return false;

  // Redis 釋放圈存（冪等；失敗由 Outbox 兜底）
  try {
    await redis.balance.releaseFromLocked(ticket.userAddress, ticket.maxCapAmount);
    await redis.getClient().del(keys.macaroonLocked(ticket.macaroonId));
  } catch (e) {
    console.warn(
      JSON.stringify({
        level: "warn",
        type: "expiry_redis_release_deferred",
        macaroonId: ticket.macaroonId,
        error: e.message,
        hint: "PG 已標記 EXPIRED，Redis 釋放將由 Outbox Worker 重放",
      })
    );
  }
  return true;
}

async function runOnce() {
  const prisma = getPrisma();
  const expired = await prisma.macaroonTicket.findMany({
    where: { status: "LOCKED", expiresAt: { lt: new Date() } },
    select: {
      macaroonId: true,
      userAddress: true,
      providerAddress: true,
      maxCapAmount: true,
    },
    take: 200,
  });

  let handled = 0;
  for (const t of expired) {
    if (await expireOne(t)) handled++;
  }

  if (handled > 0) {
    console.log(JSON.stringify({ level: "info", type: "macaroons_expired", count: handled }));
  }
  return handled;
}

async function start() {
  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      await runOnce();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "expiry_cron_error", error: e.message }));
    }
    _timer = setTimeout(loop, config.workers.expiryCronMs);
  };
  loop();
  console.log(JSON.stringify({ level: "info", msg: "expiryCron started", intervalMs: config.workers.expiryCronMs }));
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

module.exports = { start, stop, runOnce, expireOne };
