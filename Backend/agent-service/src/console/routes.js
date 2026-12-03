// src/console/routes.js
// 主控台使用的 API：SIWE 登入、OAuth 授權同意、客戶端清單與撤銷、客戶端的自主付款旗標、支出委託（./mandates.js）。
//
//   - 只接受 Authorization: Bearer（不用 cookie：避開 Safari 與 iOS PWA 的第三方 cookie 限制，也沒有 CSRF 面）。
//   - CORS 只允許 CONSOLE_ORIGIN（Authorization 標頭會觸發預檢，這裡處理 OPTIONS）。
//   - 未登入的兩個端點（nonce、verify）以 IP 限流。

"use strict";

const express = require("express");
const { ethers } = require("ethers");
const { SiweError } = require("../siwe/message");
const { OAuthError } = require("@modelcontextprotocol/sdk/server/auth/errors.js");
const { rateLimitMiddleware } = require("../http/rateLimit");
const { createApprovalsRouter, createCredentialsRouter } = require("./approvals");
const { createMandatesRouter } = require("./mandates");
const { createAllowlistRouter } = require("../allowlist/routes");

const checksum = (addr) => ethers.getAddress(addr);

/** body-parser 的錯誤（JSON 不合法、太大、編碼不支援、中途斷線）對應到客戶端錯誤；不是 body-parser 的錯誤回 null */
function bodyParseError(err) {
  if (!err || typeof err.type !== "string") return null;
  if (err.type === "entity.too.large") return { status: 413, error: "payload_too_large", description: "body 太大" };
  if (err.type === "entity.parse.failed") return { status: 400, error: "invalid_request", description: "body 不是合法的 JSON" };
  if (/^(entity|encoding|charset|request|stream|parameters)./.test(err.type) && (err.status === 400 || err.status === 415 || err.status === 413)) {
    return { status: err.status, error: err.status === 413 ? "payload_too_large" : "invalid_request", description: "請求本文無法處理" };
  }
  return null;
}

/** 只允許 CONSOLE_ORIGIN 的 CORS */
function consoleCors(config) {
  return (req, res, next) => {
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
  };
}

/**
 * @param {{ config: object, siwe: object, oauth: object, limiters: { siwe: object, approvals?: object }, payments?: object, mandates?: object, allowlist?: { store: object, maxPerOwner?: number, now?: () => Date } }} deps
 *   payments：付款層的服務（src/payments/service.js）。沒有時不提供 /approvals 與 /credentials（只有身分層）
 *   mandates：支出委託的管理（src/payments/mandates.js）。沒有時不提供 /mandates
 *   allowlist：收款對象白名單（src/allowlist/）。只需要 siwe 與儲存，不依賴付款層；沒有時不提供 /allowlist
 */
function createConsoleRouter({ config, siwe, oauth, limiters, payments, mandates, allowlist }) {
  const router = express.Router();
  router.use(consoleCors(config));
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(express.json({ limit: "16kb" }));

  const fail = (res, status, error, description) => res.status(status).json({ error, error_description: description });

  /** Bearer 驗證：通過後 req.console = { sessionId, ownerAddress, expiresAt } */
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

  // ---- 登入（未驗證）----
  const siweLimit = rateLimitMiddleware(limiters.siwe, config, "siwe");

  router.get("/siwe/nonce", siweLimit, async (_req, res, next) => {
    try {
      const { nonce, expiresAt, serverTime } = await siwe.issueNonce();
      res.json({ nonce, expiresAt: expiresAt.toISOString(), domain: config.consoleHost, uri: config.consoleOrigin, chainId: config.chainId, version: "1", serverTime: serverTime.toISOString() });
    } catch (e) {
      next(e);
    }
  });

  router.post("/siwe/verify", siweLimit, async (req, res, next) => {
    try {
      const { message, signature } = req.body || {};
      const out = await siwe.verify({ message, signature });
      res.json({ token: out.token, tokenType: "Bearer", expiresAt: out.expiresAt.toISOString(), address: out.address });
    } catch (e) {
      if (e instanceof SiweError) return fail(res, e.code === "invalid_message" ? 400 : 401, e.code, e.message);
      next(e);
    }
  });

  // ---- 已登入 ----
  router.get("/me", requireSession, (req, res) => {
    res.json({ address: checksum(req.console.ownerAddress), expiresAt: req.console.expiresAt.toISOString() });
  });

  router.post("/logout", requireSession, async (req, res, next) => {
    try {
      await siwe.logout(req.console.sessionId);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // OAuth 授權同意
  router.get("/oauth/request/:id", requireSession, async (req, res, next) => {
    try {
      const r = await oauth.getAuthRequestForConsole(req.params.id);
      if (!r) return fail(res, 404, "not_found", "授權請求不存在、已使用或已過期");
      res.json({
        requestId: r.requestId,
        client: { id: r.client.id, name: r.client.name, nameTrusted: false, redirectHost: r.client.redirectHost, createdAt: r.client.createdAt.toISOString() },
        redirectUri: r.redirectUri,
        resource: r.resource,
        expiresAt: r.expiresAt.toISOString(),
      });
    } catch (e) {
      next(e);
    }
  });

  router.post("/oauth/consent", requireSession, async (req, res, next) => {
    try {
      const { request_id: requestId, approve, autonomous } = req.body || {};
      if (typeof approve !== "boolean") return fail(res, 400, "invalid_request", "approve 必須是 boolean");
      if (autonomous !== undefined && typeof autonomous !== "boolean") return fail(res, 400, "invalid_request", "autonomous 必須是 boolean");
      const out = await oauth.decide({ ownerAddress: req.console.ownerAddress, requestId, approve, autonomous: autonomous === true });
      res.json({ redirect_url: out.redirectUrl, approved: out.approved });
    } catch (e) {
      if (e instanceof OAuthError) return fail(res, 400, e.errorCode, e.message);
      next(e);
    }
  });

  // 客戶端清單與撤銷
  router.get("/clients", requireSession, async (req, res, next) => {
    try {
      const list = await oauth.listClientsForOwner(req.console.ownerAddress);
      res.json({
        clients: list.map((c) => ({
          ...c,
          createdAt: c.createdAt.toISOString(),
          lastUsedAt: c.lastUsedAt ? c.lastUsedAt.toISOString() : null,
          firstAuthorizedAt: c.firstAuthorizedAt.toISOString(),
          lastAuthorizedAt: c.lastAuthorizedAt.toISOString(),
        })),
      });
    } catch (e) {
      next(e);
    }
  });

  router.post("/clients/:id/revoke", requireSession, async (req, res, next) => {
    try {
      const r = await oauth.revokeClientForOwner(req.console.ownerAddress, req.params.id);
      if (!r) return fail(res, 404, "not_found", "找不到這個客戶端的授權");
      res.json({ ok: true, revoked: r.revoked });
    } catch (e) {
      next(e);
    }
  });

  // 客戶端的自主付款旗標：開啟後這個客戶端才能在委託額度內自主付款（其餘客戶端維持每張確認）。立即生效，不需要重新授權
  router.post("/clients/:id/autonomous", requireSession, async (req, res, next) => {
    try {
      const enabled = (req.body || {}).enabled;
      if (typeof enabled !== "boolean") return fail(res, 400, "invalid_request", "enabled 必須是 boolean");
      const r = await oauth.setClientAutonomous(req.console.ownerAddress, req.params.id, enabled);
      if (r === undefined) return fail(res, 501, "autonomous_unavailable", "這個服務沒有啟用付款層，沒有自主付款功能");
      if (!r) return fail(res, 404, "not_found", "找不到這個客戶端的授權");
      res.json({ ok: true, autonomous: r.autonomous });
    } catch (e) {
      next(e);
    }
  });

  // 收款對象白名單（刪除用 POST：CORS 只允許 GET、POST、OPTIONS）
  if (allowlist) router.use("/allowlist", createAllowlistRouter({ store: allowlist.store, requireSession, limiter: limiters.approvals, maxPerOwner: allowlist.maxPerOwner, now: allowlist.now }));

  // 付款層：待簽請求、憑證與證據
  if (payments) {
    router.use("/approvals", createApprovalsRouter({ service: payments, requireSession, limiter: limiters.approvals }));
    router.use("/credentials", createCredentialsRouter({ service: payments, requireSession, limiter: limiters.approvals }));
  }
  // 支出委託：產生委派金鑰與簽名、列表、丟棄（契約 §1～§3）
  if (mandates) router.use("/mandates", createMandatesRouter({ mandates, requireSession, limiter: limiters.approvals }));

  // 請求本文的解析錯誤（express.json）：JSON 不合法 → 400、超過上限 → 413，不是 500，也不記成伺服器錯誤
  // eslint-disable-next-line no-unused-vars
  router.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const bodyError = bodyParseError(err);
    if (bodyError) return fail(res, bodyError.status, bodyError.error, bodyError.description);
    return next(err);
  });

  return router;
}

module.exports = { createConsoleRouter, consoleCors, bodyParseError };
