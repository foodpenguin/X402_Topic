// src/chain/txversion.js
// 由已簽名的原始交易組出在途紀錄的一個版本（規格 v3 §17.1；格式見 sdk/common/txpool.js）。
// 用於第三輪審查之前寫入、還沒有 txState 的資料列（SettlementTx 的 txHash／rawTx／replacements、RelayRequest 的 rawTx）。

"use strict";

const { ethers } = require("ethers");

/**
 * @param {string} raw        已簽名的原始交易
 * @param {number} signedAt   毫秒
 */
function versionFromRaw(raw, signedAt) {
  const t = ethers.Transaction.from(raw);
  const type = Number(t.type);
  return {
    hash: t.hash,
    raw,
    type,
    maxFeePerGas: t.maxFeePerGas != null ? t.maxFeePerGas.toString() : null,
    maxPriorityFeePerGas: t.maxPriorityFeePerGas != null ? t.maxPriorityFeePerGas.toString() : null,
    gasPrice: type === 2 ? null : t.gasPrice != null ? t.gasPrice.toString() : null,
    signedAt: Number(signedAt),
    broadcasts: [],
  };
}

module.exports = { versionFromRaw };
