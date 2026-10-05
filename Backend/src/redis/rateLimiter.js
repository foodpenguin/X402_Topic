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
  disputes: { maxRequests: 30, windowSeconds: 60 },
  settlements: { maxRequests: 60, windowSeconds: 60 },
  meta: { maxRequests: 60, windowSeconds: 60 },
  crosschain_read: { maxRequests: 120, windowSeconds: 60 }, // 前端輪詢入金進度
  crosschain_register: { maxRequests: 20, windowSeconds: 60 }, // 每次會向來源鏈 RPC 取一次收據
  gasless_read: { maxRequests: 120, windowSeconds: 60 }, // 輪詢代送進度
  gasless_submit: { maxRequests: 10, windowSeconds: 60 }, // 每次受理會讀數次鏈上狀態，成立後由 Gateway 付 gas
  zap_read: { maxRequests: 60, windowSeconds: 60 },
  zap_quote: { maxRequests: 30, windowSeconds: 60 }, // 每次報價是數個 eth_call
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

module.exports = { checkLimit, LIMITS, IP_FACTOR };
