// src/api/middlewares/index.js
// Express 中介層
//
// 無須許可原則：使用者與供應商端點全部採簽名認證，無 API key、無註冊審批。
// Admin key 只用於營運端點（指標、死信、對帳），不是任何資金操作的前提。

"use strict";

const crypto = require("crypto");
const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const clock = require("../../core/clock");
const eip712 = require("../../core/eip712");
const redis = require("../../redis");
const { redactUrls } = require("../../../sdk/common/redact");

const EXPOSED_HEADERS = "X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After, Content-Disposition"; // Content-Disposition：前端存檔時用它的檔名（中介層下載）
const ALLOWED_HEADERS = "Content-Type, X-Request-Id, X-Auth-Account, X-Auth-Timestamp, X-Auth-Signature";

/**
 * 這個請求是不是「本機行程直接呼叫」（代理服務從同一台主機的 loopback 呼叫 Gateway）：
 * 來源 IP 是 loopback，而且沒有任何 proxy 轉送標頭（X-Forwarded-For、Forwarded、CF-Connecting-IP）。
 * 經 Cloudflare Tunnel 或其他反向代理轉進來的外部請求，即使 TRUST_PROXY 沒設定而讓 req.ip 變成 127.0.0.1，也一定帶這些標頭，所以不算；
 * 外部請求自己加標頭只會讓自己不被算作本機，不會取得特權。這個判斷只用在 AGENT_LOOPBACK_IP_FACTOR（見 config.agent）。
 */
function isLocalDirect(req) {
  const ip = req.ip || "";
  const loopback = ip === "::1" || ip === "127.0.0.1" || /^::ffff:127\.\d+\.\d+\.\d+$/i.test(ip) || /^127\.\d+\.\d+\.\d+$/.test(ip);
  if (!loopback) return false;
  const header = (name) => (typeof req.get === "function" ? req.get(name) : undefined);
  return !header("X-Forwarded-For") && !header("Forwarded") && !header("CF-Connecting-IP");
}

/** 為每個請求附上追蹤 ID */
function requestId(req, res, next) {
  const given = req.get("X-Request-Id");
  req.id = given && /^[A-Za-z0-9._-]{1,128}$/.test(given) ? given : crypto.randomUUID();
  res.set("X-Request-Id", req.id);
  next();
}

/**
 * CORS：只允許設定中列出的來源（CORS_ORIGINS）。未列出的來源不會收到 Allow-Origin 標頭。
 * 端點不使用 cookie，因此不開啟 credentials。
 */
function cors(req, res, next) {
  const origin = req.get("Origin");
  if (origin && config.server.corsOrigins.includes(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    res.append("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", ALLOWED_HEADERS);
      res.set("Access-Control-Max-Age", "600");
      return res.status(204).end();
    }
  } else if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
}

/** 統一錯誤處理 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    // 服務層的限流（以已驗證的地址）把等待秒數放在 meta：與中介層一樣帶 Retry-After
    if (err.key === "RATE_LIMITED" && err.meta && err.meta.retryAfter) res.set("Retry-After", String(err.meta.retryAfter));
    return res.status(err.status).json(err.toJSON(req.id));
  }
  if (err && err.type === "entity.parse.failed") {
    const bad = new ApiError("BAD_REQUEST", "Malformed JSON body");
    return res.status(bad.status).json(bad.toJSON(req.id));
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ code: 41300, message: "Request body too large", requestId: req.id });
  }

  // 未預期錯誤：記錄完整堆疊，但不對外洩漏內部細節
  console.error(JSON.stringify({ level: "error", requestId: req.id, path: req.path, message: err.message, stack: err.stack }));
  const internal = new ApiError("INTERNAL");
  return res.status(internal.status).json(internal.toJSON(req.id));
}

/**
 * 速率限制（Redis 固定窗口）
 *
 * 鍵：有合法地址時同時以地址與來源 IP（較高的總量上限）限流；否則只用來源 IP。
 * 這裡的地址是請求中「宣稱」的地址，尚未驗證簽名：換一個地址就換一個桶，只受來源 IP 的總量上限約束；
 * 反過來，任何人只要知道某個地址，就能用那個地址把它的桶打滿，讓本人被擋。所以「擁有者自己要用的寫入端點」
 * 不應以宣稱的地址為鍵：改用 { keyExtractor: () => null, ipFactor }，驗簽前只以來源 IP 限流，
 * 驗簽之後在服務層改以簽名者本人限流（redis.rateLimiter.assertVerified），例如 /auth/macaroon。
 * 選項：
 *   keyExtractor  取得限流用的地址；回傳 null 表示不看地址、只用來源 IP。
 *   ipFactor      只用來源 IP 時，該 IP 桶的上限倍數（預設 1；地址桶已不存在時，用它維持單一 IP 的總量上限）。
 * 本機直接呼叫（isLocalDirect：loopback 且沒有 proxy 標頭，即同一台主機上的代理服務）的 IP 桶再乘上 AGENT_LOOPBACK_IP_FACTOR（預設 1，即關閉；見 config.agent）：
 * 所有租戶的代理服務請求都落在同一個 ip:127.0.0.1 桶。其餘來源不變，所以不給任何外部來源特權（與「無須許可」不衝突）；
 * 真正限制濫用的是驗簽後以簽名者（每份委託一把委派金鑰）為鍵的桶與 Gateway 政策的每小時簽發張數，不是 IP 桶。
 * IP 取自 req.ip —— 只有設定 TRUST_PROXY 時才會採信 X-Forwarded-For。
 * Redis 不可用時：讀取端點放行（Redis 不是任何資金判斷的依據）；寫入端點回 REDIS_UNAVAILABLE（HTTP 500），避免在沒有濫用防護下簽發。
 */
function rateLimit(routeId, options = {}) {
  return async (req, res, next) => {
    let result;
    try {
      const addr =
        options.keyExtractor !== undefined
          ? options.keyExtractor(req)
          : req.params?.address || req.body?.userAddress || req.body?.lockAuthorization?.user || null;
      const ipKey = `ip:${req.ip || "unknown"}`;
      const local = isLocalDirect(req) ? config.agent.loopbackIpFactor : 1;
      if (addr && ethers.isAddress(addr)) {
        // 請求中的地址未經簽名驗證，換一個地址就換一個桶：同時套用來源 IP 的總量上限
        const ip = await redis.rateLimiter.checkLimit(routeId, ipKey, redis.rateLimiter.IP_FACTOR * local);
        result = ip.allowed ? await redis.rateLimiter.checkLimit(routeId, addr) : ip;
      } else {
        result = await redis.rateLimiter.checkLimit(routeId, ipKey, (options.ipFactor || 1) * local);
      }
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "rate_limiter_unavailable", routeId, error: redactUrls(e.message) }));
      if (req.method === "GET") return next();
      return next(new ApiError("REDIS_UNAVAILABLE", "Rate limiter unavailable; write operations are paused"));
    }
    res.set("X-RateLimit-Limit", String(result.limit));
    res.set("X-RateLimit-Remaining", String(result.remaining));
    if (!result.allowed) {
      res.set("Retry-After", String(result.retryAfter));
      return next(new ApiError("RATE_LIMITED"));
    }
    next();
  };
}

/**
 * 驗簽之後以簽名者本人限流（放在 requireAuthQuery 之後，鍵為 req.authAccount）。
 * 給讀取受保護資料的 GET 端點用：驗簽前的 rateLimit 只看來源 IP，第三方無法用路徑上的地址把本人的桶打滿；
 * 鍵與服務層的 assertVerified 相同（verified:{address}）。Redis 不可用時與其他讀取端點一樣放行。
 */
function rateLimitSigner(routeId) {
  return async (req, res, next) => {
    if (!req.authAccount) return next(new ApiError("UNAUTHORIZED"));
    let result;
    try {
      result = await redis.rateLimiter.checkLimit(routeId, `verified:${req.authAccount.toLowerCase()}`);
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "rate_limiter_unavailable", routeId, error: redactUrls(e.message) }));
      return next();
    }
    res.set("X-RateLimit-Limit", String(result.limit));
    res.set("X-RateLimit-Remaining", String(result.remaining));
    if (!result.allowed) {
      res.set("Retry-After", String(result.retryAfter));
      return next(new ApiError("RATE_LIMITED"));
    }
    next();
  };
}

function _timingSafeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Admin API Key（營運端點）。未設定金鑰時端點一律不可用。 */
function requireAdmin(req, res, next) {
  const key = req.get("X-Admin-Api-Key");
  if (!config.auth.adminApiKey || !key || !_timingSafeEqual(key, config.auth.adminApiKey)) {
    return next(new ApiError("UNAUTHORIZED"));
  }
  next();
}

/** 驗證路徑參數為合法地址，並正規化為 EIP-55 */
function validateAddressParam(req, res, next) {
  const raw = req.params.address;
  if (!raw || !ethers.isAddress(raw)) return next(new ApiError("INVALID_ADDRESS"));
  req.params.address = ethers.getAddress(raw);
  next();
}

/**
 * AuthQuery 簽名認證（讀取受保護的結算證據）
 * 標頭：X-Auth-Account、X-Auth-Timestamp、X-Auth-Signature
 * 簽名內容：AuthQuery{ account, macaroonId: scope(req), timestamp }（domain A）
 * @param {(req) => string} scope  此請求要求簽署的 macaroonId 字串（單筆為路徑上的 id，整批為 "*"）
 */
function requireAuthQuery(scope) {
  return (req, res, next) => {
    try {
      const account = req.get("X-Auth-Account");
      const timestamp = Number(req.get("X-Auth-Timestamp"));
      const signature = req.get("X-Auth-Signature");
      if (!account || !ethers.isAddress(account) || !Number.isInteger(timestamp) || !signature) {
        throw new ApiError("UNAUTHORIZED", "X-Auth-Account, X-Auth-Timestamp and X-Auth-Signature are required");
      }
      if (Math.abs(clock.nowSec() - timestamp) > config.auth.signatureWindowSeconds) {
        throw new ApiError("UNAUTHORIZED", "Auth timestamp is outside the accepted window");
      }
      let recovered;
      try {
        recovered = eip712.recoverAuthQuerySigner({ account, macaroonId: scope(req), timestamp }, signature);
      } catch {
        throw new ApiError("UNAUTHORIZED", "Invalid auth signature");
      }
      if (recovered !== ethers.getAddress(account)) throw new ApiError("UNAUTHORIZED", "Invalid auth signature");
      req.authAccount = recovered;
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** 非同步路由包裝 */
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = {
  isLocalDirect,
  requestId,
  cors,
  errorHandler,
  rateLimit,
  rateLimitSigner,
  requireAdmin,
  validateAddressParam,
  requireAuthQuery,
  asyncRoute,
};
