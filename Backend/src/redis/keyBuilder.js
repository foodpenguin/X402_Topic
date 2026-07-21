// src/redis/keyBuilder.js
// 統一 Key 前綴組裝工具
//
// 為什麼需要 keyBuilder: Redis key 散落在各 service 中容易打錯或不一致，
// 集中管理後可保證前綴、環境隔離、地址格式統一。

"use strict";

// 根據環境自動決定前綴 (生產 vs 開發/測試)
const ENV_PREFIX_MAP = {
  production: "x402:v1",
  staging: "x402:v1:staging",
  development: "x402:v1:dev",
  test: "x402:v1:test",
};

const prefix =
  ENV_PREFIX_MAP[process.env.NODE_ENV] || ENV_PREFIX_MAP.development;

/**
 * 驗證 Ethereum 地址格式
 * @param {string} address - 0x 開頭的 42 字元 hex string
 * @returns {string} lowercase 地址
 */
function validateAddress(address) {
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`無效的地址格式: ${address}`);
  }
  return address.toLowerCase();
}

/**
 * 驗證 intentId 格式 (Solidity bytes32)
 * @param {string} intentId - 0x 開頭的 64 字元 lowercase hex string
 * @returns {string}
 */
function validateIntentId(intentId) {
  if (
    typeof intentId !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(intentId)
  ) {
    throw new Error(`無效的 intentId 格式: ${intentId}`);
  }
  return intentId.toLowerCase();
}

/**
 * 所有 Key Pattern 的建構函式
 * 對應 Redis_key_struct.txt 中的 A~T 節
 */
const keys = {
  // ─── A. 使用者可用餘額 ───
  userAvailableBalance(address) {
    return `${prefix}:user:${validateAddress(address)}:available_balance`;
  },

  // ─── B. Macaroon 圈存 ───
  macaroonLocked(macaroonId) {
    return `${prefix}:macaroon:${macaroonId}:locked`;
  },

  // ─── C. 供應商待結算餘額 ───
  providerPendingBalance(address) {
    return `${prefix}:provider:${validateAddress(address)}:pending_balance`;
  },

  // ─── D. 供應商元數據快取 ───
  providerMetadata(address) {
    return `${prefix}:provider:${validateAddress(address)}:metadata`;
  },

  // ─── E. 使用者圈存總額 ───
  userLockedBalance(address) {
    return `${prefix}:user:${validateAddress(address)}:locked_balance`;
  },

  // ─── F. 結算冪等鎖 ───
  idempotentSettle(macaroonId) {
    return `${prefix}:idempotent:settle:${macaroonId}`;
  },

  // ─── G. Solver 總流動性 ───
  solverLiquidity(address) {
    return `${prefix}:solver:${validateAddress(address)}:liquidity`;
  },

  // ─── H. Solver 分鏈流動性 ───
  solverChainLiquidity(address, chainId) {
    return `${prefix}:solver:${validateAddress(address)}:chain:${chainId}:liquidity`;
  },

  // ─── I. 出金 Nonce ───
  withdrawNonce(address) {
    return `${prefix}:nonce:withdraw:${validateAddress(address)}`;
  },

  // ─── J. 速率限制 ───
  rateLimit(routeId, address) {
    return `${prefix}:ratelimit:${routeId}:${validateAddress(address)}`;
  },

  // ─── K. 分散式鎖 ───
  lockUserWithdraw(address) {
    return `${prefix}:lock:user:${validateAddress(address)}:withdraw`;
  },
  lockProviderWithdraw(address) {
    return `${prefix}:lock:provider:${validateAddress(address)}:withdraw`;
  },
  lockMacaroonSettle(macaroonId) {
    return `${prefix}:lock:macaroon:${macaroonId}:settle`;
  },

  // ─── L. 活躍供應商索引 ───
  providersActive() {
    return `${prefix}:providers:active`;
  },

  // ─── M. 鏈別供應商索引 ───
  providersChain(chainId) {
    return `${prefix}:providers:chain:${chainId}`;
  },

  // ─── N. 供應商 OpenAPI 規格快取 ───
  providerOpenapiSpec(address) {
    return `${prefix}:provider:${validateAddress(address)}:openapi_spec`;
  },

  // ─── O. Indexer 事件冪等追蹤 ───
  indexerEvent(chainId, txHash, logIndex) {
    return `${prefix}:indexer:event:${chainId}:${txHash}:${logIndex}`;
  },

  // ─── P. 爭議凍結標記 (Set of active disputeIds, v2.0 由 String 改為 Set) ───
  // 凍結 = 集合非空。Set 使多筆併發爭議正確處理，SADD/SREM 天然冪等 (F8 修復)。
  disputeFreezeProvider(address) {
    return `${prefix}:dispute:freeze:provider:${validateAddress(address)}`;
  },

  // ─── Q. 爭議狀態快取 ───
  disputeStatus(disputeId) {
    return `${prefix}:dispute:${disputeId}:status`;
  },

  // ─── R. Solver 意圖追蹤 ───
  solverIntent(intentId) {
    return `${prefix}:solver:intent:${validateIntentId(intentId)}`;
  },

  // ─── S. CCTP Attestation 快取 ───
  cctpAttestation(messageHash) {
    return `${prefix}:cctp:attestation:${messageHash}`;
  },

  // ─── T. Gas 代付追蹤 ───
  gasDeductedTotal(address) {
    return `${prefix}:gas:deducted:${validateAddress(address)}:total`;
  },
};

module.exports = { keys, prefix, validateAddress, validateIntentId };
