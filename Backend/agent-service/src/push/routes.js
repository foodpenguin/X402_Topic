// src/push/routes.js
// 主控台的 Web Push 訂閱 API（掛在 /console/push）。驗證方式與 src/console/routes.js 相同：
// 只接受 Authorization: Bearer（主控台 SIWE 登入換到的權杖），不用 cookie；CORS 只允許 CONSOLE_ORIGIN。
//
//   GET  /vapid-public-key   -> { publicKey }             瀏覽器訂閱時的 applicationServerKey
//   POST /subscribe          { endpoint, keys: { p256dh, auth } }（即 PushSubscription.toJSON()）-> { ok: true, created }
//   POST /unsubscribe        { endpoint } -> { ok: true, removed }
//
// 訂閱永遠綁在 Bearer 對應的擁有者：body 裡沒有擁有者欄位，也不能刪除別人的訂閱（removeByEndpoint 以擁有者過濾）。
// 每個擁有者的訂閱數有上限（預設 10）；每個擁有者的寫入也有限流（防止用同一個權杖狂灌）。

"use strict";

const express = require("express");
const { createMemoryRateLimiter } = require("../http/rateLimit");
const { DEFAULT_ALLOWED_HOSTS, EndpointError, validatePushEndpoint } = require("./endpoint");

const DEFAULT_MAX_SUBSCRIPTIONS_PER_OWNER = 10;

/** base64url（無填充）字串 → 位元組長度；格式不符回 -1 */
function b64uLength(s, maxChars) {
  if (typeof s !== "string" || s.length === 0 || s.length > maxChars || !/^[A-Za-z0-9_-]+$/.test(s)) return -1;
  return Buffer.from(s, "base64url").length;
}

/**
 * 驗證並取出訂閱欄位。p256dh 必須是 65 位元組、以 0x04 開頭的未壓縮 P-256 點；auth 是 16 位元組。
 * （空 body 推播用不到這兩個值，但依規格保存，並確認格式，以便日後改用 RFC 8291 加密 payload。）
 */
function parseSubscription(body, endpointOpts) {
  if (!body || typeof body !== "object") throw new EndpointError("invalid_request", "需要 JSON 物件");
  const url = validatePushEndpoint(body.endpoint, endpointOpts);
  const keys = body.keys;
  if (!keys || typeof keys !== "object") throw new EndpointError("invalid_request", "缺少 keys");
  if (b64uLength(keys.p256dh, 128) !== 65 || Buffer.from(keys.p256dh, "base64url")[0] !== 0x04) throw new EndpointError("invalid_request", "keys.p256dh 格式不正確");
  if (b64uLength(keys.auth, 64) !== 16) throw new EndpointError("invalid_request", "keys.auth 格式不正確");
  return { endpoint: url.href, p256dh: keys.p256dh, auth: keys.auth };
}

/**
 * @param {{
 *   config: { consoleOrigin: string },
 *   siwe: { authenticate: (token: string) => Promise<{ ownerAddress: string } | null> },
 *   store: object,
 *   vapidPublicKey: string | null,
 *   maxPerOwner?: number,
 *   extraAllowedHosts?: string[],
 *   limiter?: { check: (key: string) => { allowed: boolean, retryAfterSeconds: number } },
 *   now?: () => Date,
 *   testOnly?: { allowHttp?: boolean, allowedPorts?: number[] },
 * }} deps
 *   vapidPublicKey 為 null 表示推播未啟用：所有端點回 503 push_disabled。
 */
function createPushRoutes({ config, siwe, store, vapidPublicKey, maxPerOwner = DEFAULT_MAX_SUBSCRIPTIONS_PER_OWNER, extraAllowedHosts = [], limiter, now = () => new Date(), testOnly } = {}) {
  if (!config || !siwe || !store) throw new Error("createPushRoutes 需要 config、siwe、store");
  if (testOnly && process.env.NODE_ENV === "production") throw new Error("push routes: testOnly 不可用於 NODE_ENV=production");
  const endpointOpts = { allowedHosts: [...DEFAULT_ALLOWED_HOSTS, ...extraAllowedHosts], allowHttp: !!testOnly?.allowHttp, allowedPorts: testOnly?.allowedPorts || [443] };
  const writeLimiter = limiter || createMemoryRateLimiter({ windowMs: 10 * 60_000, max: 60 });

  const router = express.Router();

  // CORS：只允許主控台 origin（Authorization 標頭會觸發預檢）
  router.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && origin === config.consoleOrigin) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.set("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(express.json({ limit: "8kb" }));

  const fail = (res, status, error, description) => res.status(status).json({ error, error_description: description });

  const requireSession = async (req, res, next) => {
    try {
      const m = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || "");
      const session = m ? await siwe.authenticate(m[1]) : null;
      if (!session) {
        res.set("WWW-Authenticate", 'Bearer realm="console"');
        return fail(res, 401, "unauthorized", "需要有效的主控台登入權杖");
      }
      req.console = session;
      next();
    } catch (e) {
      next(e);
    }
  };

  const requireEnabled = (_req, res, next) => (vapidPublicKey ? next() : fail(res, 503, "push_disabled", "這個服務沒有啟用 Web Push"));

  const limitWrites = (req, res, next) => {
    const r = writeLimiter.check(`push:${String(req.console.ownerAddress).toLowerCase()}`);
    if (r.allowed) return next();
    res.set("Retry-After", String(r.retryAfterSeconds));
    return fail(res, 429, "rate_limited", "請求太頻繁");
  };

  router.get("/vapid-public-key", requireSession, requireEnabled, (_req, res) => {
    res.json({ publicKey: vapidPublicKey });
  });

  router.post("/subscribe", requireSession, requireEnabled, limitWrites, async (req, res, next) => {
    try {
      let sub;
      try {
        sub = parseSubscription(req.body, endpointOpts);
      } catch (e) {
        if (e instanceof EndpointError) return fail(res, 400, "invalid_subscription", e.message);
        throw e;
      }
      const out = await store.add({ ownerAddress: req.console.ownerAddress, ...sub }, { maxPerOwner, now: now() });
      if (out.status === "limit") return fail(res, 409, "subscription_limit", `每個帳戶最多 ${maxPerOwner} 個推播訂閱，請先取消不用的裝置`);
      res.status(out.status === "created" ? 201 : 200).json({ ok: true, created: out.status === "created" });
    } catch (e) {
      next(e);
    }
  });

  router.post("/unsubscribe", requireSession, requireEnabled, limitWrites, async (req, res, next) => {
    try {
      const endpoint = req.body && req.body.endpoint;
      if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2048) return fail(res, 400, "invalid_request", "需要 endpoint");
      // 取消訂閱不要求白名單（即使之後白名單收窄，也要能刪掉舊的）；只刪這個擁有者自己的
      // 訂閱時存的是 URL 正規化後的字串，所以原樣與正規化後的兩種寫法都試
      let normalized = endpoint;
      try {
        normalized = new URL(endpoint).href;
      } catch {
        /* 不是網址就只用原樣比對 */
      }
      let removed = await store.removeByEndpoint(req.console.ownerAddress, endpoint);
      if (normalized !== endpoint) removed = (await store.removeByEndpoint(req.console.ownerAddress, normalized)) || removed;
      res.json({ ok: true, removed });
    } catch (e) {
      next(e);
    }
  });

  // body 解析錯誤（非法 JSON、過大）在這裡回 4xx，不交給應用程式層的 500 處理器
  // eslint-disable-next-line no-unused-vars
  router.use((err, _req, res, next) => {
    if (err && err.type === "entity.parse.failed") return fail(res, 400, "invalid_request", "body 不是合法的 JSON");
    if (err && err.type === "entity.too.large") return fail(res, 413, "payload_too_large", "body 太大");
    return next(err);
  });

  return router;
}

module.exports = { createPushRoutes, parseSubscription, DEFAULT_MAX_SUBSCRIPTIONS_PER_OWNER };
