// src/console/approvals.js
// 主控台的待簽請求 API。全部是 Bearer 驗證（由 createConsoleRouter 的 requireSession 提供），
// 擁有者必須相符：別人的請求一律回 404（不洩漏存在與否）。
//
//   GET  /console/approvals?scope=open|all&limit=&before=&macaroonId=   列出待簽請求（一頁）：{ requests, nextCursor }
//        limit 1–100（預設 50）；before 是上一頁回傳的 nextCursor（依建立時間與 id 由新到舊）；macaroonId（UUID 或 bytes32 雜湊）只列綁定過那張憑證的請求；
//        沒有 nextCursor 的舊呼叫者照舊讀 requests（沒帶新參數時的行為不變）
//   GET  /console/approvals/:id                      讀取一個請求（唯讀，不鎖定）
//   POST /console/approvals/:id/lock                 鎖定給這個裝置 { deviceId }（DEVICE_LOCKED）
//   POST /console/approvals/:id/reprobe              重新探測價格 { deviceId }
//   POST /console/approvals/:id/prepared             回填 prepare 得到的憑證 UUID { deviceId, macaroonId }（PREPARED）
//   POST /console/approvals/:id/session-key          索取新的會話金鑰地址 { deviceId, macaroonId }（CREDENTIAL_ISSUED）
//   POST /console/approvals/:id/deliver              交付憑證與 SessionKey 授權，立即執行（EXECUTING）
//   POST /console/approvals/:id/exact/typed-data     exact：取得要簽的 EIP-3009 { deviceId }
//   POST /console/approvals/:id/exact/submit         exact：交付簽名 { deviceId, authorization, signature }
//   POST /console/approvals/:id/reject               拒絕
//   GET  /console/credentials                        這個擁有者的憑證（會話）清單
//   GET  /console/credentials/:macaroonId/evidence   一張憑證的證據（JSON）
//
// 錯誤格式：{ error: <代碼>, error_description: <說明>, ...extra }。

"use strict";

const express = require("express");
const { ServiceError } = require("../payments/service");
const { InputError } = require("../payments/inputs");

/** 錯誤 → HTTP 回應 */
function sendError(res, e, next) {
  if (e instanceof ServiceError) {
    return res.status(e.status).json({ error: e.code, error_description: e.message, ...(e.extra || {}) });
  }
  if (e instanceof InputError) return res.status(400).json({ error: e.code, error_description: e.message });
  return next(e);
}

/**
 * @param {{ service: object, requireSession: Function, limiter?: { check: Function } }} deps
 */
function createApprovalsRouter({ service, requireSession, limiter }) {
  const router = express.Router();

  // 每個擁有者的 API 呼叫量上限（Bearer 已驗證之後才計；防止一個被盜的主控台權杖拿來灌爆服務）
  const limit = (req, res, next) => {
    if (!limiter) return next();
    const r = limiter.check(`approvals:${req.console.ownerAddress}`);
    if (r.allowed) return next();
    res.set("Retry-After", String(r.retryAfterSeconds));
    res.status(429).json({ error: "too_many_requests", error_description: "請求過於頻繁，請稍後再試" });
  };
  router.use(requireSession, limit);

  const wrap = (fn) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      sendError(res, e, next);
    }
  };
  const owner = (req) => req.console.ownerAddress;
  const body = (req) => (req.body && typeof req.body === "object" ? req.body : {});

  // 查詢字串只接受單一的字串值（?limit=1&limit=2 這種陣列或物件一律 400，不當成預設值悄悄放行）
  const queryString = (req, name) => {
    const v = req.query[name];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new InputError(`${name} must be a single value`);
    return v;
  };

  router.get(
    "/",
    wrap(async (req) => {
      const rawLimit = queryString(req, "limit");
      if (rawLimit !== undefined && !/^[0-9]{1,4}$/.test(rawLimit)) throw new InputError("limit must be an integer between 1 and 100");
      return service.listApprovalsPage(owner(req), {
        scope: req.query.scope === "all" ? "all" : "open",
        limit: rawLimit === undefined ? undefined : Number(rawLimit),
        before: queryString(req, "before"),
        macaroonId: queryString(req, "macaroonId"),
      });
    }),
  );

  router.get(
    "/:id",
    wrap(async (req) => ({ request: await service.getApproval(owner(req), req.params.id, { deviceId: typeof req.query.deviceId === "string" ? req.query.deviceId : undefined }) })),
  );

  router.post("/:id/lock", wrap(async (req) => service.lock(owner(req), req.params.id, body(req).deviceId)));
  router.post("/:id/reprobe", wrap(async (req) => service.reprobe(owner(req), req.params.id, body(req).deviceId)));
  router.post("/:id/prepared", wrap(async (req) => service.markPrepared(owner(req), req.params.id, body(req).deviceId, body(req))));
  router.post("/:id/session-key", wrap(async (req) => service.issueSessionKey(owner(req), req.params.id, body(req).deviceId, body(req))));
  router.post("/:id/deliver", wrap(async (req, res) => {
    const out = await service.deliver(owner(req), req.params.id, body(req).deviceId, body(req));
    res.status(202).json(out); // 已受理：執行在背景進行，以 GET 輪詢狀態
  }));
  router.post("/:id/exact/typed-data", wrap(async (req) => service.exactTypedData(owner(req), req.params.id, body(req).deviceId)));
  router.post("/:id/exact/submit", wrap(async (req, res) => {
    const out = await service.exactSubmit(owner(req), req.params.id, body(req).deviceId, body(req));
    res.status(202).json(out);
  }));
  router.post("/:id/reject", wrap(async (req) => service.reject(owner(req), req.params.id)));

  return router;
}

/** 憑證與證據（不在 /approvals 之下） */
function createCredentialsRouter({ service, requireSession, limiter }) {
  const router = express.Router();
  const limit = (req, res, next) => {
    if (!limiter) return next();
    const r = limiter.check(`approvals:${req.console.ownerAddress}`);
    if (r.allowed) return next();
    res.set("Retry-After", String(r.retryAfterSeconds));
    res.status(429).json({ error: "too_many_requests", error_description: "請求過於頻繁，請稍後再試" });
  };
  router.use(requireSession, limit);
  const wrap = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      sendError(res, e, next);
    }
  };
  router.get("/", wrap(async (req) => ({ credentials: await service.listCredentials(req.console.ownerAddress) })));
  router.get("/:macaroonId/evidence", wrap(async (req) => service.credentialEvidence(req.console.ownerAddress, req.params.macaroonId)));
  return router;
}

module.exports = { createApprovalsRouter, createCredentialsRouter, sendError };
