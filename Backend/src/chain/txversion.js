// src/chain/txversion.js
// Gateway 的資料列（SettlementTx、RelayRequest）與共用的在途紀錄（規格 v3 §17.1；格式見 sdk/common/txpool.js）之間的共用轉換：
//   - 由已簽名的原始交易組出一個版本：用於第三輪審查之前寫入、還沒有 txState 的資料列
//    （SettlementTx 的 txHash／rawTx／replacements、RelayRequest 的 rawTx）
//   - 紀錄 → txState 欄位（去掉比較後寫入用的 _rev）

"use strict";

const { ethers } = require("ethers");
const { CLASS } = require("../../sdk/common/txpool");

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

/**
 * 舊資料列（沒有 txState）的第一版的廣播紀錄。這些列在廣播之後才可能留在 SENDING／SENT，或停在 PENDING 而廣播結果沒寫回，
 * 沒有逐次的結果：視為「可能已被節點接受」（一筆 accepted，legacy: true），所以期限之前不放棄、照常重送與加價
 *（規格 v3 §17 規則 1、4；第四輪審查 U-2、U-5）。
 * @param {number} at  毫秒：廣播（或建立）的時間
 */
function legacyBroadcasts(at) {
  return [{ result: CLASS.ACCEPTED, count: 1, first: Number(at), last: Number(at), error: null, legacy: true }];
}

/** 在途紀錄 → txState 欄位（不含比較後寫入用的 _rev，它存在 txRev 欄位） */
function stateOf(rec) {
  const { _rev, ...state } = rec;
  return state;
}

module.exports = { versionFromRaw, legacyBroadcasts, stateOf };
