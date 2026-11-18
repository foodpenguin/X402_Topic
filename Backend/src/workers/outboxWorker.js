// src/workers/outboxWorker.js
// Outbox → Redis 投影（D8；TASK-BE-07／WK-01）
//
// PostgreSQL 是權威帳本；Redis 只保存帳戶餘額快照。本 worker 消費 ACCOUNT_PROJECTION 事件：
// 讀取 PG 當下的 Account 列，以版本號覆寫 Redis 快照（只會前進，重複或亂序投遞都安全）。
//
// 多行程安全：以單一 UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED) 原子取得租約，
// 其他行程在租約到期前不會取到同一批事件；行程當掉後租約到期即可被接手。

"use strict";

const crypto = require("crypto");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const redis = require("../redis");
const { makeLoop, log } = require("./loop");
const { redactUrls } = require("../../sdk/common/redact");

const WORKER_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

async function claim(prisma, workerId, limit) {
  return prisma.$queryRawUnsafe(
    `UPDATE "OutboxEvent" SET "lockedBy" = $1, "lockedUntil" = now() + ($2 || ' milliseconds')::interval
     WHERE "id" IN (
       SELECT "id" FROM "OutboxEvent"
       WHERE "processed" = false AND "retryCount" < $3
         AND ("lockedUntil" IS NULL OR "lockedUntil" < now())
       ORDER BY "createdAt" ASC
       LIMIT $4
       FOR UPDATE SKIP LOCKED
     )
     RETURNING "id", "aggregateType", "aggregateId", "eventType", "payload", "retryCount"`,
    workerId,
    String(config.workers.outboxLeaseMs),
    config.workers.outboxMaxRetry,
    limit
  );
}

async function handle(prisma, evt) {
  if (evt.eventType === "ACCOUNT_PROJECTION") {
    const address = evt.payload?.address || evt.aggregateId;
    const account = await prisma.account.findUnique({ where: { address } });
    if (account) await redis.projection.writeSnapshot(account);
    return;
  }
  // 舊版事件型別（v2 的 Redis 熱帳本同步）在 v3 沒有對應動作：帳戶投影已涵蓋全部餘額變動
}

/**
 * 處理一批事件
 * @returns {Promise<{claimed:number, done:number, failed:number}>}
 */
async function runOnce({ workerId = WORKER_ID, limit = config.workers.outboxBatchSize } = {}) {
  const prisma = getPrisma();
  const events = await claim(prisma, workerId, limit);
  let done = 0;
  let failed = 0;

  for (const evt of events) {
    try {
      await handle(prisma, evt);
      // 只有仍持有租約時才標記完成
      const r = await prisma.outboxEvent.updateMany({
        where: { id: evt.id, lockedBy: workerId, processed: false },
        data: { processed: true, processedAt: new Date(), lockedBy: null, lockedUntil: null, error: null },
      });
      done += r.count;
    } catch (e) {
      failed++;
      const retryCount = evt.retryCount + 1;
      await prisma.outboxEvent.updateMany({
        where: { id: evt.id, lockedBy: workerId },
        data: { retryCount, error: redactUrls(e.message).slice(0, 1000), lockedBy: null, lockedUntil: null },
      });
      if (retryCount >= config.workers.outboxMaxRetry) {
        // 不再重試的投影事件不影響帳本正確性；對帳 worker 會以 PG 重寫 Redis
        log("alert", "outbox", "event exceeded retry limit", { id: evt.id, eventType: evt.eventType, error: e.message });
      }
    }
  }
  return { claimed: events.length, done, failed };
}

/** 持續處理直到沒有待辦（測試與重建腳本使用） */
async function drain(opts) {
  let total = 0;
  for (;;) {
    const r = await runOnce(opts);
    total += r.done;
    if (r.claimed === 0 || r.done === 0) return total;
  }
}

const loop = makeLoop("outbox", () => config.workers.outboxPollMs, () => runOnce());

module.exports = { ...loop, runOnce, drain, claim, WORKER_ID };
