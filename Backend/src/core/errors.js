// src/core/errors.js
// 統一業務錯誤碼 — 對應設計文件 §3 錯誤碼表與 Gateway_interface.yaml
//
// ⚠️ 三層同步要求: 此處新增/修改錯誤碼時，必須同步
//    docs/Gateway_interface.yaml 的 ErrorResponse.code 說明
//    docs/X402_Interface_Design.md §3 統一錯誤碼表
//    frontend/libs/api/errors.ts 的 CODE_MESSAGES
//
// 標示「保留」的碼目前沒有程式丟出，但前端仍有對應訊息，保留以免舊版或日後恢復時無法顯示。
// 已移除、不要重新使用的碼：40030、40040、40041、40042、40045、40046、40403、40903、40904
// （v3 沒有開爭議、提交證據或批次結算的 API，爭議與結算條件由合約檢查）。

"use strict";

/** @type {Record<string, {code:number, status:number, message:string}>} */
const ERRORS = {
  // ── 請求 / 簽名 ──
  BAD_REQUEST:            { code: 40001, status: 400, message: "Invalid request format" },
  INVALID_ADDRESS:        { code: 40010, status: 400, message: "Address does not conform to EIP-55 checksum" },
  INVALID_AMOUNT:         { code: 40011, status: 400, message: "Amount must be a positive integer string (USDC micro-units)" },
  INVALID_SIGNATURE:      { code: 40013, status: 400, message: "Invalid EIP-712 signature" },
  INVALID_PROVIDER_SIG:   { code: 40014, status: 400, message: "Invalid provider signature (UsageReport)" },
  UNSUPPORTED_CHAIN:      { code: 40016, status: 400, message: "Unsupported chainId" },
  INVALID_LOCK_AUTH:      { code: 40017, status: 400, message: "Invalid LockAuthorization signature" },
  REPLAYED_REQUEST:       { code: 40018, status: 409, message: "This signed request has already been used" },
  PREPARE_NOT_FOUND:      { code: 40019, status: 400, message: "No matching prepared authorization (expired, already issued, or parameters differ)" },

  // ── 餘額 / 額度 ──
  INSUFFICIENT_BALANCE:   { code: 40012, status: 402, message: "Insufficient available balance" },
  AMOUNT_EXCEEDS_CAP:     { code: 40015, status: 400, message: "Actual amount exceeds max cap" },
  DAILY_LIMIT_EXCEEDED:   { code: 40043, status: 400, message: "Daily withdraw limit exceeded" }, // 保留（目前未丟出）：每日上限由 Vault 鏈上強制
  BELOW_MIN_WITHDRAW:     { code: 40044, status: 400, message: "Below minimum withdraw amount" },
  EXCEEDS_ONCHAIN_BALANCE:{ code: 40047, status: 402, message: "Amount exceeds on-chain settled balance. Retry after next settlement batch (hourly)." },
  ACCOUNT_DEFICIT:        { code: 40048, status: 409, message: "Account has a negative available balance pending reconciliation" },
  EXIT_IN_PROGRESS:       { code: 40049, status: 409, message: "Account has an exit in progress; issuance is suspended until it is finalized or cancelled" },
  PROVIDER_EXPOSURE_LIMIT:{ code: 40050, status: 403, message: "Provider exposure limit reached (stake-based risk control)" },

  FEE_TOO_LOW:            { code: 40051, status: 400, message: "Signed relay fee is below the current minimum" },
  AUTHORIZATION_WINDOW:   { code: 40052, status: 400, message: "Authorization is not yet valid or expires too soon to be relayed" },
  INSUFFICIENT_WALLET_BALANCE: { code: 40053, status: 402, message: "Wallet USDC balance is lower than the authorized amount" },
  NO_ROUTE:               { code: 40054, status: 400, message: "No swap route to USDC was found for this token" },
  // 跨鏈入金的來源鏈（規格 v3 §12.10）：設定了多條來源鏈時，需要指定來源鏈的請求必須帶 sourceChainId
  UNKNOWN_SOURCE_CHAIN:   { code: 40055, status: 400, message: "sourceChainId is not a configured cross-chain source chain" },
  SOURCE_CHAIN_REQUIRED:  { code: 40056, status: 400, message: "sourceChainId is required: this deployment has more than one source chain" },

  // ── 供應商 / 爭議 ──
  PROVIDER_INACTIVE:      { code: 40020, status: 403, message: "Provider not registered or inactive" },
  PROVIDER_FROZEN:        { code: 40031, status: 403, message: "Provider has active disputes. Withdrawal frozen." }, // 保留（目前未丟出）：v3 改為只保留爭議金額

  // ── 不存在 ──
  MACAROON_NOT_FOUND:     { code: 40401, status: 404, message: "Macaroon not found" },
  PROVIDER_NOT_FOUND:     { code: 40402, status: 404, message: "Provider not found" },
  DEPOSIT_NOT_FOUND:      { code: 40404, status: 404, message: "Cross-chain deposit not found" },
  RELAY_NOT_FOUND:        { code: 40405, status: 404, message: "Relay request not found" },
  MANDATE_NOT_FOUND:      { code: 40406, status: 404, message: "Spending mandate not found" },
  POLICY_NOT_FOUND:       { code: 40407, status: 404, message: "No policy has been uploaded for this mandate" },

  // ── 衝突 / 冪等 ──
  ALREADY_SETTLED:        { code: 40901, status: 409, message: "Macaroon already settled (replay rejected)" },
  NONCE_USED:             { code: 40902, status: 409, message: "Nonce already used" },
  MACAROON_EXPIRED:       { code: 40905, status: 409, message: "Reporting window for this credential has closed" },
  DUPLICATE_MACAROON:     { code: 40906, status: 409, message: "A credential with this id already exists" },
  LEGACY_CREDENTIAL:      { code: 40908, status: 409, message: "This credential belongs to a previous deployment and cannot be processed here" },
  RECONCILIATION_HOLD:    { code: 40909, status: 409, message: "Reconciliation found the ledger above the on-chain balance (or could not read it); issuance and withdrawals are paused until it clears" },
  CONFLICTING_REPORT:     { code: 40907, status: 409, message: "A different usage amount was already reported for this credential" },

  // ── 支出委託與代理政策（AGENT_MANDATE_PLAN_2026-12）：回應另帶 error（小寫蛇形原因，例如 mandate_revoked）──
  INVALID_MANDATE:        { code: 40057, status: 400, message: "Invalid spending mandate fields or time window" },
  MANDATE_INVALID:        { code: 40058, status: 400, message: "The credential is outside the mandate's per-lock cap or time bounds" },
  INVALID_POLICY:         { code: 40059, status: 400, message: "Invalid agent policy document" },
  ISSUED_IN_FUTURE:       { code: 40060, status: 400, message: "Policy issuedAt is too far in the future" },
  MANDATE_REVOKED:        { code: 40910, status: 409, message: "The spending mandate has been revoked" },
  MANDATE_PAUSED:         { code: 40911, status: 409, message: "Issuance against this mandate is paused pending reconciliation" },
  MANDATE_NOT_YET_VALID:  { code: 40912, status: 409, message: "The spending mandate is not valid yet" },
  DELEGATE_USED:          { code: 40913, status: 409, message: "This delegate key is already registered to another mandate" },
  VERSION_MISMATCH:       { code: 40914, status: 409, message: "Policy version must be the current version plus one" },
  MANDATE_QUOTA_EXCEEDED: { code: 40306, status: 403, message: "The mandate's remaining quota is lower than this credential's cap" },
  POLICY_MISSING:         { code: 40307, status: 403, message: "The mandate has no policy; issuance is denied" },
  PROVIDER_NOT_ALLOWED:   { code: 40308, status: 403, message: "The provider is not in the mandate policy's allow list" },

  // ── 認證 ──
  UNAUTHORIZED:           { code: 40100, status: 401, message: "Unauthorized" },
  FORBIDDEN:              { code: 40300, status: 403, message: "Forbidden" },

  // ── 限流 / 系統 ──
  RATE_LIMITED:           { code: 42901, status: 429, message: "Rate limit exceeded. Try again later." },
  POLICY_RATE_LIMITED:    { code: 42903, status: 429, message: "The mandate policy's hourly issuance limit has been reached" },
  RELAY_LIMIT_REACHED:    { code: 42902, status: 429, message: "Relay quota for this account is used up; send the transaction yourself or try again later" },
  REDIS_UNAVAILABLE:      { code: 50001, status: 500, message: "Redis connection failed" },
  SIGNER_UNAVAILABLE:     { code: 50002, status: 500, message: "Signing service unavailable" }, // 保留（目前未丟出）：金鑰未設定時丟出一般錯誤（50000）
  FEATURE_DISABLED:       { code: 50003, status: 501, message: "Feature disabled" },
  CHAIN_UNAVAILABLE:      { code: 50301, status: 503, message: "On-chain state is temporarily unavailable; fund operations are paused" },
  SYNC_DEGRADED:          { code: 50302, status: 503, message: "Indexer has unresolved gaps affecting this account; fund operations are paused" },
  MANDATE_STATUS_UNAVAILABLE: { code: 50304, status: 503, message: "The mandate's revocation status could not be read from the chain; delegated issuance is paused" },
  SOURCE_CHAIN_UNAVAILABLE: { code: 50303, status: 503, message: "This source chain is not available (its RPC could not be verified, or it was disabled at startup)" },
  INTERNAL:               { code: 50000, status: 500, message: "Internal server error" },
};

/**
 * 業務錯誤 — 由路由拋出，統一由 errorHandler 中介層轉為 HTTP 回應
 */
class ApiError extends Error {
  /**
   * @param {keyof typeof ERRORS} key
   * @param {string} [detail] 覆寫或補充訊息（不會洩漏內部細節時才使用）
   * @param {object} [meta] 附加於回應的欄位
   */
  constructor(key, detail, meta) {
    const spec = ERRORS[key] || ERRORS.INTERNAL;
    super(detail || spec.message);
    this.name = "ApiError";
    this.key = key;
    this.code = spec.code;
    this.status = spec.status;
    this.meta = meta;
  }

  toJSON(requestId) {
    const body = { code: this.code, message: this.message };
    if (requestId) body.requestId = requestId;
    if (this.meta) Object.assign(body, this.meta);
    return body;
  }
}

module.exports = { ERRORS, ApiError };
