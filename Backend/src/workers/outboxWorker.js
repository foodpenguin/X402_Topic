// src/workers/outboxWorker.js
// Outbox → Redis 冪等同步 — 設計文件 §13.1 ③、§13.3
//
// 職責: PG 是權威層，Redis 是熱帳本。凡「PG 已寫但 Redis 未跟上」的操作
// 都由本 worker 重放至成功，這是 §13.3 補償表中多數項目的執行者。
//
// 查詢模式: FOR UPDATE SKIP LOCKED —— 多實例可安全並行，不會重複處理同一事件。

"use strict";

const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const redis = require("../redis");

let _running = false;
let _timer = null;

/** 處理單一事件 — 所有 handler 都必須冪等 */
async function handleEvent(evt) {
  const p = evt.payload || {};

  switch (evt.eventType) {
    case "MACAROON_SETTLED": {
      // Redis Lua settle 內含冪等鎖，重放安全
      const r = await redis.macaroon.settle(evt.aggregateId, {
        userAddress: p.userAddress,
        providerAddress: p.providerAddress,
        maxCapAmount: BigInt(p.maxCapAmount),
        actualAmount: BigInt(p.actualAmount),
      });
      // ALREADY_SETTLED / MACAROON_EXPIRED 都代表無需再做，視為完成
      return { done: true, note: r.success ? "settled" : r.reason };
    }

    case "MACAROON_EXPIRED": {
      // 以 PG status=EXPIRED 為準；釋放圈存
      await redis.balance.releaseFromLocked(p.userAddress, BigInt(p.maxCapAmount));
      await redis.getClient().del(require("../redis/keyBuilder").keys.macaroonLocked(evt.aggregateId));
      return { done: true };
    }

    case "MACAROON_ISSUED":
      // 圈存於簽發時已同步寫入 Redis（Redis-first），此事件僅供稽核與 WS 推播
      return { done: true };

    case "WITHDRAW_SIGNED":
      // 扣款於出金流程中同步完成，此事件僅供稽核
      return { done: true };

    case "BALANCE_CREDITED": {
      await redis.balance.increaseAvailable(p.address, BigInt(p.amount));
      return { done: true };
    }

    case "PROVIDER_SYNCED": {
      await redis.provider.setMetadata(p.address, p.metadata);
      if (p.metadata?.isActive === "true" || p.metadata?.isActive === true) {
        await redis.provider.addActiveProvider(p.address, p.metadata.stakeAmount || 0);
      } else {
        await redis.provider.removeActiveProvider(p.address);
      }
      return { done: true };
    }

    case "DISPUTE_OPENED": {
      await redis.dispute.freezeProvider(p.providerAddress, evt.aggregateId);
      await redis.dispute.setDisputeStatus(evt.aggregateId, {
        status: p.status || "EVIDENCE_PERIOD",
        userAddress: p.userAddress,
        providerAddress: p.providerAddress,
        macaroonId: p.macaroonId,
        disputedAmount: p.disputedAmount,
        evidenceDeadline: p.evidenceDeadline,
        onChainDisputeId: p.onChainDisputeId,
      });
      return { done: true };
    }

    case "DISPUTE_RESOLVED": {
      // 只解除該筆爭議 —— 供應商若仍有其他爭議，凍結必須維持（F8）
      await redis.dispute.unfreezeProvider(p.providerAddress, evt.aggregateId);
      await redis.dispute.updateDisputeStatus(evt.aggregateId, { status: p.status });
      await redis.dispute.setDisputeExpiry(evt.aggregateId);
      return { done: true };
    }

    case "SETTLEMENT_BATCH_POSTED":
      // 鏈上入帳不影響 Redis 熱帳本（熱帳本早已反映），僅稽核
      return { done: true };

    default:
      // 未知事件不阻塞佇列，標記完成並記錄
      console.warn(JSON.stringify({ level: "warn", type: "unknown_outbox_event", eventType: evt.eventType, id: evt.id }));
      return { done: true, note: "unknown_event_type" };
  }
}

/** 拉取並處理一批 */
async function processBatch() {
  const prisma = getPrisma();

  // FOR UPDATE SKIP LOCKED: 多實例安全並行
  const rows = await prisma.$queryRaw`
    SELECT id, "aggregateType", "aggregateId", "eventType", payload, "retryCount"
    FROM "OutboxEvent"
    WHERE processed = false AND "retryCount" < ${config.workers.outboxMaxRetry}
    ORDER BY "createdAt" ASC
    LIMIT ${config.workers.outboxBatchSize}
    FOR UPDATE SKIP LOCKED
  `;

  if (rows.length === 0) return 0;

  for (const evt of rows) {
    try {
      const result = await handleEvent(evt);
      if (result.done) {
        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: { processed: true, processedAt: new Date(), error: result.note || null },
        });
      }
    } catch (e) {
      const retryCount = evt.retryCount + 1;
      await prisma.outboxEvent.update({
        where: { id: evt.id },
        data: { retryCount, error: e.message },
      });

      // §13.3: 重試 >5 次即告警（可能是資料異常而非暫時性故障）
      if (retryCount >= config.workers.outboxMaxRetry) {
        console.error(
          JSON.stringify({
            level: "alert",
            type: "outbox_event_exhausted",
            eventId: evt.id,
            eventType: evt.eventType,
            aggregateId: evt.aggregateId,
            error: e.message,
            hint: "已達重試上限並停止處理；Redis 熱帳本可能落後於 PG，需人工介入",
          })
        );
      }
    }
  }

  return rows.length;
}

async function start() {
  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      const n = await processBatch();
      // 有事件時立即續處理，無事件才等待（降低尖峰延遲）
      _timer = setTimeout(loop, n > 0 ? 0 : config.workers.outboxPollMs);
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "outbox_loop_error", error: e.message }));
      _timer = setTimeout(loop, config.workers.outboxPollMs);
    }
  };
  loop();
  console.log(JSON.stringify({ level: "info", msg: "outboxWorker started" }));
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

module.exports = { start, stop, processBatch, handleEvent };
