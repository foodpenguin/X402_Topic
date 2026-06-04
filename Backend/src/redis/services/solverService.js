// src/redis/services/solverService.js
// Solver 相關操作 — 覆蓋 Key Pattern G (總流動性) + H (分鏈流動性)
//                   + R (意圖追蹤) + S (CCTP Attestation 快取)
//
// Solver 是跨鏈墊付的執行者，需要精確追蹤流動性以決定是否接受新意圖。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

// ─── TTL 常數 ───
const INTENT_TTL = 86400; // 24 小時
const ATTESTATION_TTL = 3600; // 1 小時

// =============================================================================
// G. Solver 總流動性
// =============================================================================

/**
 * 取得 Solver 總可用流動性
 * @param {string} address
 * @returns {Promise<bigint>}
 */
async function getLiquidity(address) {
  const redis = getClient();
  const val = await redis.get(keys.solverLiquidity(address));
  return BigInt(val || "0");
}

/**
 * 減少流動性 (墊付時)
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<{success: boolean, balance: bigint}>}
 */
async function decreaseLiquidity(address, amount) {
  const redis = getClient();
  const [success, balance] = await redis.safeDecrby(
    keys.solverLiquidity(address),
    amount.toString()
  );
  return {
    success: success === 1,
    balance: BigInt(balance),
  };
}

/**
 * 增加流動性 (CCTP 報銷確認後)
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<bigint>} 新流動性
 */
async function increaseLiquidity(address, amount) {
  const redis = getClient();
  const newVal = await redis.incrby(
    keys.solverLiquidity(address),
    amount.toString()
  );
  return BigInt(newVal);
}

/**
 * 直接設定流動性 (災難重建專用)
 * @param {string} address
 * @param {bigint|number|string} amount
 */
async function setLiquidity(address, amount) {
  const redis = getClient();
  await redis.set(keys.solverLiquidity(address), amount.toString());
}

// =============================================================================
// H. Solver 分鏈流動性
// =============================================================================

/**
 * 取得 Solver 在指定鏈的可用流動性
 * @param {string} address
 * @param {number|string} chainId
 * @returns {Promise<bigint>}
 */
async function getChainLiquidity(address, chainId) {
  const redis = getClient();
  const val = await redis.get(keys.solverChainLiquidity(address, chainId));
  return BigInt(val || "0");
}

/**
 * 減少指定鏈的流動性
 * @param {string} address
 * @param {number|string} chainId
 * @param {bigint|number|string} amount
 * @returns {Promise<{success: boolean, balance: bigint}>}
 */
async function decreaseChainLiquidity(address, chainId, amount) {
  const redis = getClient();
  const [success, balance] = await redis.safeDecrby(
    keys.solverChainLiquidity(address, chainId),
    amount.toString()
  );
  return {
    success: success === 1,
    balance: BigInt(balance),
  };
}

/**
 * 增加指定鏈的流動性
 * @param {string} address
 * @param {number|string} chainId
 * @param {bigint|number|string} amount
 * @returns {Promise<bigint>}
 */
async function increaseChainLiquidity(address, chainId, amount) {
  const redis = getClient();
  const newVal = await redis.incrby(
    keys.solverChainLiquidity(address, chainId),
    amount.toString()
  );
  return BigInt(newVal);
}

/**
 * 直接設定分鏈流動性 (災難重建專用)
 * @param {string} address
 * @param {number|string} chainId
 * @param {bigint|number|string} amount
 */
async function setChainLiquidity(address, chainId, amount) {
  const redis = getClient();
  await redis.set(
    keys.solverChainLiquidity(address, chainId),
    amount.toString()
  );
}

// =============================================================================
// R. Solver 意圖追蹤
// =============================================================================

/**
 * 建立意圖追蹤記錄
 *
 * @param {string} intentId - 0x 開頭的 64 字元 bytes32
 * @param {object} data
 * @param {string} data.solverAddress
 * @param {string} data.userAddress
 * @param {string|number} data.sourceDomain - CCTP 來源鏈 domain
 * @param {string|number} data.destinationDomain
 * @param {string|bigint} data.grossAmount
 * @param {string|bigint} data.netAmount
 * @param {string|bigint} data.platformFee
 * @param {string|bigint} data.solverSpread
 * @param {string} [data.cctpNonce]
 * @param {string} [data.status] - 預設 'PENDING'
 * @returns {Promise<boolean>} false 表示 intentId 已存在 (防重放)
 */
async function createIntent(intentId, data) {
  const redis = getClient();
  const key = keys.solverIntent(intentId);

  // 用 HSETNX 檢查 status 欄位是否已存在，防止重放
  const isNew = await redis.hsetnx(key, "status", data.status || "PENDING");
  if (isNew === 0) return false;

  const fields = {
    solverAddress: data.solverAddress.toLowerCase(),
    userAddress: data.userAddress.toLowerCase(),
    sourceDomain: data.sourceDomain.toString(),
    destinationDomain: data.destinationDomain.toString(),
    grossAmount: data.grossAmount.toString(),
    netAmount: data.netAmount.toString(),
    platformFee: data.platformFee.toString(),
    solverSpread: data.solverSpread.toString(),
    status: data.status || "PENDING",
  };

  if (data.cctpNonce) fields.cctpNonce = data.cctpNonce.toString();

  await redis.hset(key, fields);
  // REIMBURSED 後設 TTL，初始不設 (或設很長的 TTL 作為安全網)
  await redis.expire(key, INTENT_TTL);

  return true;
}

/**
 * 取得意圖追蹤記錄
 * @param {string} intentId
 * @returns {Promise<object|null>}
 */
async function getIntent(intentId) {
  const redis = getClient();
  const data = await redis.hgetall(keys.solverIntent(intentId));
  if (!data || Object.keys(data).length === 0) return null;
  return data;
}

/**
 * 更新意圖狀態
 * @param {string} intentId
 * @param {string} status - PENDING | FULFILLED | REIMBURSED | FAILED
 * @param {object} [extraFields] - 額外要更新的欄位
 */
async function updateIntentStatus(intentId, status, extraFields = {}) {
  const redis = getClient();
  const key = keys.solverIntent(intentId);

  const updates = { status, ...extraFields };
  if (status === "FULFILLED") {
    updates.fulfilledAt = Math.floor(Date.now() / 1000).toString();
  }

  await redis.hset(key, updates);

  // REIMBURSED 或 FAILED 後設定 TTL，讓 key 最終自動清除
  if (status === "REIMBURSED" || status === "FAILED") {
    await redis.expire(key, INTENT_TTL);
  }
}

// =============================================================================
// S. CCTP Attestation 快取
// =============================================================================

/**
 * 快取 CCTP attestation
 * @param {string} messageHash
 * @param {string} attestationHex - hex 編碼的 attestation bytes
 */
async function cacheAttestation(messageHash, attestationHex) {
  const redis = getClient();
  await redis.set(
    keys.cctpAttestation(messageHash),
    attestationHex,
    "EX",
    ATTESTATION_TTL
  );
}

/**
 * 取得快取的 CCTP attestation
 * @param {string} messageHash
 * @returns {Promise<string|null>}
 */
async function getAttestation(messageHash) {
  const redis = getClient();
  return redis.get(keys.cctpAttestation(messageHash));
}

module.exports = {
  // G. 總流動性
  getLiquidity,
  decreaseLiquidity,
  increaseLiquidity,
  setLiquidity,
  // H. 分鏈流動性
  getChainLiquidity,
  decreaseChainLiquidity,
  increaseChainLiquidity,
  setChainLiquidity,
  // R. 意圖追蹤
  createIntent,
  getIntent,
  updateIntentStatus,
  // S. CCTP
  cacheAttestation,
  getAttestation,
  // 常數
  INTENT_TTL,
  ATTESTATION_TTL,
};
