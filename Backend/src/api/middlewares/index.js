// src/api/middlewares/index.js
// Express 中介層 — 設計文件 §13.1
//
// 免審核原則: 使用者與供應商端點**全部採純簽名認證，無 API key、無註冊審批**。
// Admin key 僅保留給營運監控與仲裁代理端點。

"use strict";

const crypto = require("crypto");
const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const redis = require("../../redis");

/** 為每個請求附上追蹤 ID（分散式追蹤 + 錯誤回報） */
function requestId(req, res, next) {
  req.id = req.get("X-Request-Id") || crypto.randomUUID();
  res.set("X-Request-Id", req.id);
  next();
}

/** 統一錯誤處理 — 所有路由的錯誤最終匯集於此 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json(err.toJSON(req.id));
  }

  // 未預期錯誤: 記錄完整堆疊，但**不對外洩漏內部細節**
  console.error(
    JSON.stringify({
      level: "error",
      requestId: req.id,
      path: req.path,
      message: err.message,
      stack: err.stack,
    })
  );

  const internal = new ApiError("INTERNAL");
  return res.status(internal.status).json(internal.toJSON(req.id));
}

/**
 * 速率限制 — 使用既有 Redis rateLimiter（Key Pattern J）
 *
 * 免審核架構下這是主要的濫用防線之一（另兩道是質押與爭議雙簽）。
 * 依 address + IP 雙維度：純看 address 則攻擊者可無限造地址；
 * 純看 IP 則同一 NAT 後的正常使用者互相影響。
 */
function rateLimit(routeId, options = {}) {
  return async (req, res, next) => {
    try {
      const addr =
        options.keyExtractor?.(req) ||
        req.params?.address ||
        req.body?.userAddress ||
        req.body?.lockAuthorization?.user ||
        null;

      // 有地址時以地址為主鍵；無地址則退回 IP（雜湊為合法地址格式）
      const key = addr && ethers.isAddress(addr) ? addr : _ipToPseudoAddress(req.ip);

      const result = await redis.rateLimiter.checkLimit(routeId, key, options);
      res.set("X-RateLimit-Limit", String(result.limit));
      res.set("X-RateLimit-Remaining", String(result.remaining));

      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfter));
        throw new ApiError("RATE_LIMITED");
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** 把 IP 映射為合法的 20-byte 地址格式，以沿用 keyBuilder 的地址驗證 */
function _ipToPseudoAddress(ip) {
  const h = crypto.createHash("sha256").update(String(ip || "unknown")).digest("hex");
  return ethers.getAddress("0x" + h.slice(0, 40));
}

/** Admin API Key（僅營運監控與仲裁代理） */
function requireAdmin(req, res, next) {
  const key = req.get("X-Admin-Api-Key");
  if (!config.auth.adminApiKey || key !== config.auth.adminApiKey) {
    return next(new ApiError("UNAUTHORIZED"));
  }
  next();
}

/** Internal API Key（Indexer / Cron webhook） */
function requireInternal(req, res, next) {
  const key = req.get("X-Internal-Api-Key");
  if (!config.auth.internalApiKey || key !== config.auth.internalApiKey) {
    return next(new ApiError("UNAUTHORIZED"));
  }
  next();
}

/** 驗證路徑參數為合法 EIP-55 地址，並正規化 */
function validateAddressParam(req, res, next) {
  const raw = req.params.address;
  if (!raw || !ethers.isAddress(raw)) {
    return next(new ApiError("INVALID_ADDRESS"));
  }
  req.params.address = ethers.getAddress(raw);
  next();
}

/** 非同步路由包裝：讓 async 錯誤自動進入 errorHandler */
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  requestId,
  errorHandler,
  rateLimit,
  requireAdmin,
  requireInternal,
  validateAddressParam,
  asyncRoute,
};
