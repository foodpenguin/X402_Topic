// src/redis/services/gasService.js
// ERC-4337 Gas 代付追蹤 — 覆蓋 Key Pattern T
//
// 追蹤使用者因 ERC-4337 Paymaster Gas 代付被扣除的 USDC 總額。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

/**
 * 記錄 Gas 代付扣除 (Paymaster 呼叫 deductGasFromBalance 時)
 * @param {string} address
 * @param {bigint|number|string} amount - USDC 微單位
 * @returns {Promise<bigint>} 累計扣除總額
 */
async function deductGas(address, amount) {
  const redis = getClient();
  const newVal = await redis.incrby(
    keys.gasDeductedTotal(address),
    amount.toString()
  );
  return BigInt(newVal);
}

/**
 * 取得累計 Gas 代付扣除金額
 * @param {string} address
 * @returns {Promise<bigint>}
 */
async function getGasDeducted(address) {
  const redis = getClient();
  const val = await redis.get(keys.gasDeductedTotal(address));
  return BigInt(val || "0");
}

/**
 * 重設 Gas 代付計數 (管理員操作或災難重建)
 * @param {string} address
 * @param {bigint|number|string} value
 */
async function resetGasDeducted(address, value = 0) {
  const redis = getClient();
  await redis.set(keys.gasDeductedTotal(address), value.toString());
}

module.exports = {
  deductGas,
  getGasDeducted,
  resetGasDeducted,
};
