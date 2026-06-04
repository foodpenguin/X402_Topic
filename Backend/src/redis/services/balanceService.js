// src/redis/services/balanceService.js
// 使用者餘額操作 — 覆蓋 Key Pattern A (可用餘額) + E (圈存總額)
//
// 所有金額均以 BigInt 微單位操作 (1 USDC = 1_000_000)，
// Redis 端用 INCRBY/DECRBY 保證原子性。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

/**
 * 取得使用者完整餘額
 * @param {string} address
 * @returns {Promise<{available: bigint, locked: bigint}>}
 */
async function getBalance(address) {
  const redis = getClient();
  const [available, locked] = await redis.mget(
    keys.userAvailableBalance(address),
    keys.userLockedBalance(address)
  );
  return {
    available: BigInt(available || "0"),
    locked: BigInt(locked || "0"),
  };
}

/**
 * 增加可用餘額 (入金 / Deposit 確認 / 過期退款)
 * @param {string} address
 * @param {bigint|number|string} amount - 微單位金額
 * @returns {Promise<bigint>} 新餘額
 */
async function increaseAvailable(address, amount) {
  const redis = getClient();
  const newVal = await redis.incrby(
    keys.userAvailableBalance(address),
    amount.toString()
  );
  return BigInt(newVal);
}

/**
 * 安全扣減可用餘額 (出金時使用)
 * 若餘額不足則拒絕操作。
 *
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<{success: boolean, balance: bigint}>}
 */
async function decreaseAvailable(address, amount) {
  const redis = getClient();
  const [success, balance] = await redis.safeDecrby(
    keys.userAvailableBalance(address),
    amount.toString()
  );
  return {
    success: success === 1,
    balance: BigInt(balance),
  };
}

/**
 * 原子性從可用餘額轉移到圈存 (簽發 Macaroon 時使用)
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<{success: boolean, reason?: string}>}
 */
async function transferToLocked(address, amount) {
  const redis = getClient();
  const [success, reason] = await redis.transferToLocked(
    keys.userAvailableBalance(address),
    keys.userLockedBalance(address),
    amount.toString()
  );
  return {
    success: success === 1,
    reason: success === 1 ? undefined : reason,
  };
}

/**
 * 原子性從圈存釋放回可用餘額 (Macaroon 過期退款)
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<void>}
 */
async function releaseFromLocked(address, amount) {
  const redis = getClient();
  await redis.releaseFromLocked(
    keys.userAvailableBalance(address),
    keys.userLockedBalance(address),
    amount.toString()
  );
}

/**
 * 直接設定餘額 (災難重建專用)
 * @param {string} address
 * @param {bigint|number|string} available
 * @param {bigint|number|string} locked
 */
async function setBalance(address, available, locked) {
  const redis = getClient();
  const pipeline = redis.pipeline();
  pipeline.set(keys.userAvailableBalance(address), available.toString());
  pipeline.set(keys.userLockedBalance(address), locked.toString());
  await pipeline.exec();
}

module.exports = {
  getBalance,
  increaseAvailable,
  decreaseAvailable,
  transferToLocked,
  releaseFromLocked,
  setBalance,
};
