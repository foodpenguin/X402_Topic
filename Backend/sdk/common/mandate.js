// sdk/common/mandate.js
// 支出委託的結算原因碼與歸類（AGENT_MANDATE_PLAN_2026-12 第 4.2、5.6 節；協議規格 v3 §5）。
//
// 委託憑證是由「已登記的委派金鑰」而不是 auth.user 簽名的 LockAuthorization。合約在 _trySettle 依固定順序比較委託與憑證，
// 第一個不符的就是回傳的原因碼（11～16）。鏈下（Gateway 的 settlementPoster 預檢、供應商 SDK、Exit 挑戰者）要用同一個順序
// 自己歸類原因，所以這裡把規則寫成一個純函式 classifyDelegated，並與 foundry 合約以跨語言向量對照。
//
// 純函式：不讀鏈、不讀資料庫、不碰時間；所有輸入由呼叫端提供。全部以 BigInt 計算，沒有溢位或截斷：
//   - 剩餘額度的比較寫成 amount > totalCap − spent，不把負值截成 0（spent 超過 totalCap 只會讓任何 amount > 0 被拒）。
// 只依賴 Node 內建模組（不引用 Backend/src）。

"use strict";

// 既有原因碼（規格 §5 的 5）：查不到委託時，與沒有委託的語意相同
const R_INVALID_USER_SIG = 5;

// 委託的原因碼（從 11 起編）
const MANDATE_OWNER_MISMATCH = 11; // 委託的 owner 不是 auth.user（永久）
const MANDATE_CAP_PER_LOCK = 12; // auth.maxCap 超過委託的 maxPerLock（永久）
const MANDATE_NOT_YET_VALID = 13; // 區塊時間早於 validAfter（暫時：時間到了就會成立，可在 settleDeadline 前重送）
const MANDATE_REVOKED_BOUND = 14; // 已撤銷，且憑證的 expiresAt 超過撤銷界線（永久）
const MANDATE_TOTAL_EXCEEDED = 15; // 金額超過剩餘額度（永久：已用額度只增不減）
const MANDATE_TIME_BOUND = 16; // 憑證有效期落在委託期間之外（永久）

const MANDATE_REASONS = Object.freeze({
  MANDATE_OWNER_MISMATCH,
  MANDATE_CAP_PER_LOCK,
  MANDATE_NOT_YET_VALID,
  MANDATE_REVOKED_BOUND,
  MANDATE_TOTAL_EXCEEDED,
  MANDATE_TIME_BOUND,
});

/** 原因碼 → 名稱（與合約事件、REJECT_REASONS 的名稱相同） */
const MANDATE_REASON_NAMES = Object.freeze({
  [MANDATE_OWNER_MISMATCH]: "MANDATE_OWNER_MISMATCH",
  [MANDATE_CAP_PER_LOCK]: "MANDATE_CAP_PER_LOCK",
  [MANDATE_NOT_YET_VALID]: "MANDATE_NOT_YET_VALID",
  [MANDATE_REVOKED_BOUND]: "MANDATE_REVOKED_BOUND",
  [MANDATE_TOTAL_EXCEEDED]: "MANDATE_TOTAL_EXCEEDED",
  [MANDATE_TIME_BOUND]: "MANDATE_TIME_BOUND",
});

// 合約常數的鏡像
const MAX_MACAROON_TTL = 3600n; // Vault.MAX_MACAROON_TTL（秒）
const REVOKE_GRACE = 600n; // Vault.REVOKE_GRACE：涵蓋 Gateway 讀到撤銷的延遲與時鐘誤差（秒）

/** 是不是委託的原因碼（11～16） */
function isMandateReason(code) {
  return Number.isInteger(code) && code >= MANDATE_OWNER_MISMATCH && code <= MANDATE_TIME_BOUND;
}

/**
 * 是不是「永久」的委託原因：重送也不會成功，應告警並排除出批次（11、12、14、15、16）。
 * 13 是暫時的，和 INSUFFICIENT_BALANCE 一樣保留到 settleDeadline；非委託的原因碼（含 5）一律回傳 false。
 */
function isPermanentMandateReason(code) {
  return isMandateReason(code) && code !== MANDATE_NOT_YET_VALID;
}

function _sameAddress(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

/**
 * 委託憑證被拒時的原因歸類，順序與鏈上 _trySettle 完全相同（第一個不符的就是答案）：
 *   委託不存在      → 5  R_INVALID_USER_SIG
 *   1. owner ≠ auth.user                                                    → 11
 *   2. auth.maxCap > maxPerLock                                             → 12
 *   3. NOT(auth.expiresAt > validAfter 且 auth.expiresAt ≤ m.expiresAt + maxMacaroonTtl) → 16
 *   4. 已撤銷且 auth.expiresAt > revokedAt + maxMacaroonTtl + revokeGrace   → 14
 *   5. amount > totalCap − spent                                            → 15
 *   6. blockTimestamp < validAfter                                          → 13（暫時）
 *   否則 0（委託這一層沒有問題；被拒的原因在別處）。
 * 永久原因排在暫時原因之前：同時違反 15 與 13 的憑證，重送也不會成功，要回報永久的那個。
 *
 * @param {object} p
 * @param {{user: string, maxCap: bigint|string|number, expiresAt: bigint|string|number}} p.auth 憑證的授權內容
 * @param {bigint|string|number} p.amount 本次要結算的金額（毛額，含手續費）
 * @param {{owner: string, validAfter, expiresAt, maxPerLock, totalCap}|null} p.mandate 以簽名者查到的委託（delegateMandate → mandates）；查不到為 null
 * @param {bigint|string|number} p.spent 該委託已用額度（mandateSpent）
 * @param {bigint|string|number} p.revokedAt 撤銷時間（revokedAt；0 表示未撤銷）
 * @param {bigint|string|number} p.blockTimestamp 判斷用的區塊時間（模擬時用 latest／pending 區塊，不是本機時間）
 * @param {bigint|string|number} [p.maxMacaroonTtl=3600] Vault.MAX_MACAROON_TTL
 * @param {bigint|string|number} [p.revokeGrace=600] Vault.REVOKE_GRACE
 * @returns {{reason: number}} 0、5 或 11～16
 */
function classifyDelegated({ auth, amount, mandate, spent, revokedAt, blockTimestamp, maxMacaroonTtl = MAX_MACAROON_TTL, revokeGrace = REVOKE_GRACE }) {
  if (!mandate) return { reason: R_INVALID_USER_SIG };

  const authMaxCap = BigInt(auth.maxCap);
  const authExpiresAt = BigInt(auth.expiresAt);
  const validAfter = BigInt(mandate.validAfter);
  const mandateExpiresAt = BigInt(mandate.expiresAt);
  const ttl = BigInt(maxMacaroonTtl);
  const revoked = BigInt(revokedAt);

  if (!_sameAddress(mandate.owner, auth.user)) return { reason: MANDATE_OWNER_MISMATCH };
  if (authMaxCap > BigInt(mandate.maxPerLock)) return { reason: MANDATE_CAP_PER_LOCK };
  if (!(authExpiresAt > validAfter && authExpiresAt <= mandateExpiresAt + ttl)) return { reason: MANDATE_TIME_BOUND };
  if (revoked !== 0n && authExpiresAt > revoked + ttl + BigInt(revokeGrace)) return { reason: MANDATE_REVOKED_BOUND };
  if (BigInt(amount) > BigInt(mandate.totalCap) - BigInt(spent)) return { reason: MANDATE_TOTAL_EXCEEDED };
  if (BigInt(blockTimestamp) < validAfter) return { reason: MANDATE_NOT_YET_VALID };
  return { reason: 0 };
}

module.exports = {
  R_INVALID_USER_SIG,
  MANDATE_OWNER_MISMATCH,
  MANDATE_CAP_PER_LOCK,
  MANDATE_NOT_YET_VALID,
  MANDATE_REVOKED_BOUND,
  MANDATE_TOTAL_EXCEEDED,
  MANDATE_TIME_BOUND,
  MANDATE_REASONS,
  MANDATE_REASON_NAMES,
  MAX_MACAROON_TTL,
  REVOKE_GRACE,
  isMandateReason,
  isPermanentMandateReason,
  classifyDelegated,
};
