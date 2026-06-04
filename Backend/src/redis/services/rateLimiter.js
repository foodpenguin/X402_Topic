// src/redis/services/rateLimiter.js
// API 速率限制 — 覆蓋 Key Pattern J
//
// 使用滑動窗口計數器 (Sliding Window Counter) 實現，
// 透過 Lua Script 保證 INCR + EXPIRE 的原子性。
// 可作為 Express 中介層使用。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

/**
 * 各路由的預設速率限制配置
 * 對應 Redis_key_struct.txt J 節，第 277~281 行
 */
const DEFAULT_LIMITS = {
  auth_macaroon: { maxRequests: 10, windowSeconds: 60 },
  provider_report: { maxRequests: 100, windowSeconds: 60 },
  provider_report_batch: { maxRequests: 20, windowSeconds: 60 },
  user_balance: { maxRequests: 30, windowSeconds: 60 },
  user_withdraw: { maxRequests: 5, windowSeconds: 60 },
  user_transactions: { maxRequests: 30, windowSeconds: 60 },
  user_macaroons: { maxRequests: 30, windowSeconds: 60 },
  provider_withdraw: { maxRequests: 5, windowSeconds: 60 },
  provider_balance: { maxRequests: 30, windowSeconds: 60 },
  providers_list: { maxRequests: 30, windowSeconds: 60 },
  provider_detail: { maxRequests: 30, windowSeconds: 60 },
  provider_openapi: { maxRequests: 30, windowSeconds: 60 },
  dispute_create: { maxRequests: 5, windowSeconds: 60 },
  dispute_list: { maxRequests: 30, windowSeconds: 60 },
  dispute_detail: { maxRequests: 30, windowSeconds: 60 },
  dispute_evidence: { maxRequests: 10, windowSeconds: 60 },
  dispute_resolve: { maxRequests: 5, windowSeconds: 60 },
  dispute_auto_resolve: { maxRequests: 5, windowSeconds: 60 },
  x402_external_pay: { maxRequests: 5, windowSeconds: 60 },
  health: { maxRequests: 60, windowSeconds: 60 },
  admin_metrics: { maxRequests: 10, windowSeconds: 60 },
};

/**
 * 檢查速率限制
 *
 * @param {string} routeId - 路由 ID (對應 DEFAULT_LIMITS 的 key)
 * @param {string} address - 使用者地址
 * @param {object} [options]
 * @param {number} [options.maxRequests] - 覆蓋預設最大請求數
 * @param {number} [options.windowSeconds] - 覆蓋預設窗口秒數
 * @returns {Promise<{allowed: boolean, current: number, limit: number, remaining: number, retryAfter: number}>}
 */
async function checkLimit(routeId, address, options = {}) {
  const redis = getClient();
  const config = DEFAULT_LIMITS[routeId] || {
    maxRequests: 30,
    windowSeconds: 60,
  };
  const maxRequests = options.maxRequests || config.maxRequests;
  const windowSeconds = options.windowSeconds || config.windowSeconds;

  const [count, ttl, allowed] = await redis.rateLimit(
    keys.rateLimit(routeId, address),
    windowSeconds.toString(),
    maxRequests.toString()
  );

  return {
    allowed: allowed === 1,
    current: count,
    limit: maxRequests,
    remaining: Math.max(0, maxRequests - count),
    retryAfter: allowed === 1 ? 0 : ttl,
  };
}

/**
 * 建立 Express 中介層
 *
 * @param {string} routeId
 * @param {object} [options]
 * @param {number} [options.maxRequests]
 * @param {number} [options.windowSeconds]
 * @param {function} [options.keyExtractor] - 自訂 address 提取邏輯，預設從 req.params.address 或 req.user.address 取值
 * @returns {function} Express middleware (req, res, next)
 */
function createMiddleware(routeId, options = {}) {
  return async (req, res, next) => {
    // 提取使用者地址
    const extractKey =
      options.keyExtractor ||
      ((r) => r.params?.address || r.user?.address || r.ip);
    const address = extractKey(req);

    if (!address) {
      return next(); // 無法識別身份，跳過限制
    }

    try {
      const result = await checkLimit(routeId, address, options);

      // 設定標準速率限制 headers (RFC 6585)
      res.set("X-RateLimit-Limit", result.limit.toString());
      res.set("X-RateLimit-Remaining", result.remaining.toString());
      res.set("X-RateLimit-Reset", result.retryAfter.toString());

      if (!result.allowed) {
        res.set("Retry-After", result.retryAfter.toString());
        return res.status(429).json({
          error: "Too Many Requests",
          message: `速率限制: ${result.limit} 次/${options.windowSeconds || DEFAULT_LIMITS[routeId]?.windowSeconds || 60}秒`,
          retryAfter: result.retryAfter,
        });
      }

      next();
    } catch (err) {
      // Redis 故障時放行 (降級策略: 寧可放行也不拒絕合法請求)
      console.error(`[RateLimiter] ${routeId} 檢查失敗:`, err.message);
      next();
    }
  };
}

module.exports = {
  checkLimit,
  createMiddleware,
  DEFAULT_LIMITS,
};
