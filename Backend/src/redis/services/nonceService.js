// src/redis/services/nonceService.js
// 出金 Nonce 管理 — 覆蓋 Key Pattern I
//
// Nonce 用於防止 WithdrawProof 重放攻擊。
// 每次 Gateway 簽發 WithdrawProof 時 INCR，並同步更新 PostgreSQL。
// Redis 故障重建時從 DB 的 User.nonce / Provider.withdrawNonce / Solver.withdrawNonce 取值。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

/**
 * 取得並遞增 nonce (原子操作)
 * 返回遞增後的值，作為 WithdrawProof.nonce 使用。
 *
 * @param {string} address
 * @returns {Promise<bigint>} 遞增後的 nonce
 */
async function getAndIncrement(address) {
  const redis = getClient();
  const newVal = await redis.incr(keys.withdrawNonce(address));
  return BigInt(newVal);
}

/**
 * 取得目前 nonce 值 (不遞增)
 * @param {string} address
 * @returns {Promise<bigint>}
 */
async function getCurrent(address) {
  const redis = getClient();
  const val = await redis.get(keys.withdrawNonce(address));
  return BigInt(val || "0");
}

/**
 * 重設 nonce 到指定值 (災難重建專用)
 * @param {string} address
 * @param {bigint|number|string} value
 */
async function resetTo(address, value) {
  const redis = getClient();
  await redis.set(keys.withdrawNonce(address), value.toString());
}

module.exports = {
  getAndIncrement,
  getCurrent,
  resetTo,
};
