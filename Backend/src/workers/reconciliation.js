// src/workers/reconciliation.js
// Redis ↔ PostgreSQL 對帳 — 設計文件 §12.2 約束 5、§13.6
//
// 「對帳是託管系統的生命線。」
// Redis 在 Macaroon 生命週期內是即時熱帳本，PG 經 Outbox 非同步跟上。
// 兩者若長期分歧，代表 Outbox 有事件卡住或某條路徑漏寫 —— 必須立即察覺。
//
// 本 worker **只偵測與記錄，不自動修復**：
//   自動「修復」等於用可能錯誤的一方覆蓋另一方，反而掩蓋根因。
//   差額非零即告警，由人工判斷哪一方為真。

"use strict";

const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const redis = require("../redis");

let _running = false;
let _timer = null;

/** 對帳單一使用者 */
async function reconcileUser(user) {
  const { available, locked } = await redis.balance.getBalance(user.address);
  const isConsistent = available === user.availableBalance && locked === user.lockedBalance;
  const discrepancy = available - user.availableBalance;

  return {
    entityType: "user",
    entityAddress: user.address,
    redisAvailable: available,
    redisLocked: locked,
    pgAvailable: user.availableBalance,
    pgLocked: user.lockedBalance,
    isConsistent,
    discrepancy: isConsistent ? 0n : discrepancy,
  };
}

/** 對帳單一供應商 */
async function reconcileProvider(provider) {
  const pending = await redis.provider.getPendingBalance(provider.address);
  const isConsistent = pending === provider.pendingBalance;

  return {
    entityType: "provider",
    entityAddress: provider.address,
    redisAvailable: pending,
    redisPending: pending,
    pgAvailable: provider.pendingBalance,
    pgPending: provider.pendingBalance,
    isConsistent,
    discrepancy: isConsistent ? 0n : pending - provider.pendingBalance,
  };
}

async function runOnce() {
  const prisma = getPrisma();
  const snapshots = [];

  // 只對帳近期活躍的帳戶，避免全表掃描
  const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const [users, providers] = await Promise.all([
    prisma.user.findMany({ where: { updatedAt: { gt: cutoff } }, take: 1000 }),
    prisma.provider.findMany({ where: { updatedAt: { gt: cutoff } }, take: 1000 }),
  ]);

  for (const u of users) snapshots.push(await reconcileUser(u));
  for (const p of providers) snapshots.push(await reconcileProvider(p));

  const inconsistent = snapshots.filter((s) => !s.isConsistent);

  if (snapshots.length > 0) {
    await prisma.balanceSnapshot.createMany({
      data: snapshots.map((s) => ({
        entityType: s.entityType,
        entityAddress: s.entityAddress,
        redisAvailable: s.redisAvailable,
        redisLocked: s.redisLocked ?? null,
        redisPending: s.redisPending ?? null,
        pgAvailable: s.pgAvailable,
        pgLocked: s.pgLocked ?? null,
        pgPending: s.pgPending ?? null,
        isConsistent: s.isConsistent,
        discrepancy: s.discrepancy,
        autoRepaired: false,
      })),
    });
  }

  // §13.6 告警紅線: 對帳不一致
  if (inconsistent.length > 0) {
    console.error(
      JSON.stringify({
        level: "alert",
        type: "reconciliation_discrepancy",
        count: inconsistent.length,
        totalChecked: snapshots.length,
        samples: inconsistent.slice(0, 5).map((s) => ({
          entity: `${s.entityType}:${s.entityAddress}`,
          redis: s.redisAvailable.toString(),
          pg: s.pgAvailable.toString(),
          diff: s.discrepancy.toString(),
        })),
        hint:
          "不自動修復 —— 先確認 Outbox 是否有卡住的事件（processed=false 且 retryCount 高），" +
          "再判斷哪一方為真。權威層級: 鏈上 > PostgreSQL > Redis",
      })
    );
  }

  return { checked: snapshots.length, inconsistent: inconsistent.length };
}

async function start() {
  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      await runOnce();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "reconciliation_error", error: e.message }));
    }
    _timer = setTimeout(loop, config.workers.reconciliationMs);
  };
  loop();
  console.log(
    JSON.stringify({ level: "info", msg: "reconciliation started", intervalMs: config.workers.reconciliationMs })
  );
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

module.exports = { start, stop, runOnce };
