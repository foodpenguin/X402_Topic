// src/redis/services/macaroonService.js
// Macaroon 圈存管理 — 覆蓋 Key Pattern B (圈存 Hash) + F (結算冪等)
//
// Macaroon 是本系統的核心授權憑證，生命週期:
//   建立 (createLock) → 結算 (settle) 或 過期 (TTL 到期 → Keyspace Notification)

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

// 結算冪等鎖 TTL: 7 天 (604800 秒)
const IDEMPOTENT_TTL = 604800;

/**
 * 建立 Macaroon 圈存
 * 對應 Key Pattern B — 設置 Hash + TTL
 *
 * @param {string} macaroonId
 * @param {object} data
 * @param {string} data.userAddress
 * @param {string} data.providerAddress
 * @param {string|bigint} data.amount - maxCapAmount (USDC 微單位)
 * @param {string|number} data.chainId
 * @param {string} [data.serviceId]
 * @param {Array} [data.caveats]
 * @param {number} ttlSeconds - Macaroon 有效期 (秒)
 * @returns {Promise<void>}
 */
async function createLock(macaroonId, data, ttlSeconds) {
  const redis = getClient();
  const key = keys.macaroonLocked(macaroonId);

  const fields = {
    userAddress: data.userAddress.toLowerCase(),
    providerAddress: data.providerAddress.toLowerCase(),
    amount: data.amount.toString(),
    chainId: data.chainId.toString(),
    createdAt: Math.floor(Date.now() / 1000).toString(),
  };

  // 選填欄位
  if (data.serviceId) fields.serviceId = data.serviceId;
  if (data.caveats) fields.caveats = JSON.stringify(data.caveats);

  const pipeline = redis.pipeline();
  pipeline.hset(key, fields);
  pipeline.expire(key, ttlSeconds);
  await pipeline.exec();
}

/**
 * 取得 Macaroon 圈存資訊
 * @param {string} macaroonId
 * @returns {Promise<object|null>} null 表示已過期或不存在
 */
async function getLock(macaroonId) {
  const redis = getClient();
  const data = await redis.hgetall(keys.macaroonLocked(macaroonId));
  // hgetall 對不存在的 key 返回空物件 {}
  if (!data || Object.keys(data).length === 0) return null;
  return data;
}

/**
 * 檢查 Macaroon 圈存是否仍存在
 * @param {string} macaroonId
 * @returns {Promise<boolean>}
 */
async function isLocked(macaroonId) {
  const redis = getClient();
  return (await redis.exists(keys.macaroonLocked(macaroonId))) === 1;
}

/**
 * 執行結算 (對應 F 節 Lua Script)
 *
 * 原子性操作:
 *   1. 設置冪等鎖 (防止雙重結算)
 *   2. 確認 macaroon 鎖仍存在 (防止與過期退款衝突)
 *   3. 刪除圈存、更新餘額
 *
 * @param {string} macaroonId
 * @param {object} data
 * @param {string} data.userAddress
 * @param {string} data.providerAddress
 * @param {string|bigint} data.maxCapAmount
 * @param {string|bigint} data.actualAmount
 * @returns {Promise<{success: boolean, reason?: string}>}
 */
async function settle(macaroonId, data) {
  const redis = getClient();

  const maxCap = BigInt(data.maxCapAmount);
  const actual = BigInt(data.actualAmount);
  const refund = maxCap - actual;

  if (actual > maxCap) {
    return { success: false, reason: "ACTUAL_EXCEEDS_CAP" };
  }
  if (actual < 0n) {
    return { success: false, reason: "NEGATIVE_AMOUNT" };
  }

  const [success, reason] = await redis.settle(
    keys.macaroonLocked(macaroonId),
    keys.idempotentSettle(macaroonId),
    keys.userAvailableBalance(data.userAddress),
    keys.userLockedBalance(data.userAddress),
    keys.providerPendingBalance(data.providerAddress),
    maxCap.toString(),
    actual.toString(),
    refund.toString(),
    IDEMPOTENT_TTL.toString()
  );

  return {
    success: success === 1,
    reason: success === 1 ? undefined : reason,
  };
}

/**
 * 檢查是否已結算
 * @param {string} macaroonId
 * @returns {Promise<boolean>}
 */
async function isSettled(macaroonId) {
  const redis = getClient();
  return (await redis.exists(keys.idempotentSettle(macaroonId))) === 1;
}

/**
 * 取得 Macaroon 圈存的剩餘 TTL (秒)
 * @param {string} macaroonId
 * @returns {Promise<number>} -2 = key 不存在, -1 = 無 TTL
 */
async function getRemainingTTL(macaroonId) {
  const redis = getClient();
  return redis.ttl(keys.macaroonLocked(macaroonId));
}

module.exports = {
  createLock,
  getLock,
  isLocked,
  settle,
  isSettled,
  getRemainingTTL,
  IDEMPOTENT_TTL,
};
