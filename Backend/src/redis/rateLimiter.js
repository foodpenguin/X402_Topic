// src/redis/rateLimiter.js
// 固定窗口限流（Redis Lua 原子 INCR + EXPIRE）

"use strict";

const { getClient } = require("./client");
const { keys } = require("./keyBuilder");
const { config } = require("../core/config");

/** 每路由每 60 秒的上限。未列出的路由使用 DEFAULT。 */
const LIMITS = {
  auth_prepare: { maxRequests: 30, windowSeconds: 60 },
  auth_macaroon: { maxRequests: 30, windowSeconds: 60 },
  provider_report: { maxRequests: 300, windowSeconds: 60 },
  provider_evidence: { maxRequests: 60, windowSeconds: 60 },
  provider_sdk: { maxRequests: 10, windowSeconds: 60 }, // 付款中介層下載（固定內容，一次約數十 KB）
  user_balance: { maxRequests: 30, windowSeconds: 60 },
  user_withdraw: { maxRequests: 5, windowSeconds: 60 },
  user_transactions: { maxRequests: 30, windowSeconds: 60 },
  user_macaroons: { maxRequests: 30, windowSeconds: 60 },
  provider_withdraw: { maxRequests: 5, windowSeconds: 60 },
  provider_balance: { maxRequests: 30, windowSeconds: 60 },
  providers_list: { maxRequests: 30, windowSeconds: 60 },
  provider_detail: { maxRequests: 30, windowSeconds: 60 },
  x402_supported: { maxRequests: 60, windowSeconds: 60 },
  x402_verify: { maxRequests: 120, windowSeconds: 60 },
  x402_settle: { maxRequests: 30, windowSeconds: 60 },
  // exact 的 settle 由 Gateway 付 gas 送出交易：以驗證後的付款人另外限流（assertVerified）
  x402_exact_settle: { maxRequests: 10, windowSeconds: 60 },
  disputes: { maxRequests: 30, windowSeconds: 60 },
  settlements: { maxRequests: 60, windowSeconds: 60 },
  meta: { maxRequests: 60, windowSeconds: 60 },
  crosschain_read: { maxRequests: 120, windowSeconds: 60 }, // 前端輪詢入金進度
  crosschain_register: { maxRequests: 20, windowSeconds: 60 }, // 每次會向來源鏈 RPC 取一次收據
  gasless_read: { maxRequests: 120, windowSeconds: 60 }, // 輪詢代送進度
  gasless_submit: { maxRequests: 10, windowSeconds: 60 }, // 每次受理會讀數次鏈上狀態，成立後由 Gateway 付 gas
  zap_read: { maxRequests: 60, windowSeconds: 60 },
  zap_quote: { maxRequests: 30, windowSeconds: 60 }, // 每次報價是數個 eth_call
  // 支出委託（規格 v3 §5.1）：公開查詢給主控台與代理服務輪詢；登記、撤銷與政策上傳寫入資料庫，登記與撤銷成立後由 Gateway 付 gas（驗簽後另以擁有者限流）
  mandate_read: { maxRequests: 120, windowSeconds: 60 },
  mandate_write: { maxRequests: 10, windowSeconds: 60 },
  policy_write: { maxRequests: 20, windowSeconds: 60 },
  // 供應商商家資料：寫入資料庫（驗簽後另以簽名者本人限流）；公開查詢沿用 providers_list、provider_detail
  provider_profile_write: { maxRequests: 10, windowSeconds: 60 },
};
const DEFAULT = { maxRequests: 30, windowSeconds: 60 };

/**
 * @param {number} [factor] 此鍵的上限倍數（來源 IP 的總量上限高於單一地址）
 */
async function checkLimit(routeId, key, factor = 1) {
  const cfg = LIMITS[routeId] || DEFAULT;
  const max = cfg.maxRequests * Math.max(1, config.server.rateLimitMultiplier) * factor;
  const [count, ttl, allowed] = await getClient().rateLimit(keys.rateLimit(routeId, key), String(cfg.windowSeconds), String(max));
  return {
    allowed: allowed === 1,
    limit: max,
    remaining: Math.max(0, max - count),
    retryAfter: allowed === 1 ? 0 : Math.max(1, ttl),
  };
}

/** 同一來源 IP 在單一路由上、跨所有地址的總量上限 = 單一地址上限 × 此倍數 */
const IP_FACTOR = 5;

/**
 * 簽名驗證之後，以已驗證的地址再限流一次。
 * 中介層的限流只看得到請求裡「宣稱」的地址（加上來源 IP 的總量上限）；這裡的鍵是簽名者本人，
 * 宣稱別人的地址或不帶地址都無法繞過。超過時拋出 RATE_LIMITED；Redis 不可用時拋出 REDIS_UNAVAILABLE（寫入端點不在沒有濫用防護下執行）。
 */
async function assertVerified(routeId, address) {
  const { ApiError } = require("../core/errors");
  let r;
  try {
    r = await checkLimit(routeId, `verified:${String(address).toLowerCase()}`);
  } catch {
    throw new ApiError("REDIS_UNAVAILABLE", "Rate limiter unavailable; write operations are paused");
  }
  if (!r.allowed) throw new ApiError("RATE_LIMITED", undefined, { retryAfter: r.retryAfter });
}

module.exports = { checkLimit, assertVerified, LIMITS, IP_FACTOR };
