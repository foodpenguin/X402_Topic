// src/api/services/mandateErrors.js
// 支出委託與政策的錯誤：沿用 ApiError（數字 code、HTTP 狀態與訊息見 src/core/errors.js），另在回應內帶 `error`（小寫蛇形原因），
// 例如 { code: 40910, error: "mandate_revoked", message, requestId }。客戶端（代理服務、主控台）以 `error` 判斷，不依賴訊息文字。
// 預設的 error 是錯誤鍵的小寫（MANDATE_REVOKED → mandate_revoked），與 /x402/settle 回報的 errorReason（e.key.toLowerCase()）一致。

"use strict";

const { ApiError } = require("../../core/errors");

/**
 * @param {keyof typeof import("../../core/errors").ERRORS} key
 * @param {string} [detail] 覆寫訊息
 * @param {object} [meta]   附加欄位；meta.error 可覆寫預設的原因字串（例如同一個錯誤碼在不同端點對應不同的 error）
 */
function mandateError(key, detail, meta) {
  return new ApiError(key, detail, { error: key.toLowerCase(), ...meta });
}

module.exports = { mandateError };
