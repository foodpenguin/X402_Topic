// src/allowlist/routes.js
// 主控台的收款對象白名單 API（掛在 /console/allowlist，由 createConsoleRouter 掛載，所以沿用它的 CORS、no-store、JSON 解析）。
// 驗證用 Bearer（requireSession 由主控台 router 傳入），條目永遠限定在 Bearer 對應的擁有者。
//
//   GET  /console/allowlist                 -> 200 { entries: Entry[] }（依建立時間由舊到新）
//   POST /console/allowlist                 { kind: "address" | "url", value, label? }
//                                            -> 201 { entry, created: true } | 200 { entry, created: false }（已存在就更新暱稱）
//                                               400 invalid_request | 409 allowlist_full
//   POST /console/allowlist/:id/delete      -> 200 { ok: true, removed: true } | 404 not_found（不存在或是別人的）
//
// Entry = { id, kind, value, label, createdAt: ISO 字串 }。CORS 只允許 GET、POST、OPTIONS，所以刪除用 POST。
// 伺服器只儲存與驗證；不在付款流程中強制白名單（見 normalize.js）。

"use strict";

const express = require("express");
const { AllowlistInputError, normalizeEntry } = require("./normalize");

const DEFAULT_MAX_ENTRIES_PER_OWNER = 200;

const toEntry = (e) => ({ id: e.id, kind: e.kind, value: e.value, label: e.label, createdAt: new Date(e.createdAt).toISOString() });

/**
 * @param {{ store: object, requireSession: Function, limiter?: { check: Function }, maxPerOwner?: number, now?: () => Date }} deps
 */
function createAllowlistRouter({ store, requireSession, limiter, maxPerOwner = DEFAULT_MAX_ENTRIES_PER_OWNER, now = () => new Date() }) {
  if (!store || !requireSession) throw new Error("createAllowlistRouter 需要 store 與 requireSession");
  const router = express.Router();

  // 每個擁有者的呼叫量上限（Bearer 已驗證之後才計）；與待簽請求共用 approvals 限流器，鍵不同
  const limit = (req, res, next) => {
    if (!limiter) return next();
    const r = limiter.check(`allowlist:${req.console.ownerAddress}`);
    if (r.allowed) return next();
    res.set("Retry-After", String(r.retryAfterSeconds));
    res.status(429).json({ error: "too_many_requests", error_description: "請求過於頻繁，請稍後再試" });
  };
  router.use(requireSession, limit);

  const fail = (res, status, error, description) => res.status(status).json({ error, error_description: description });
  const owner = (req) => req.console.ownerAddress;

  router.get("/", async (req, res, next) => {
    try {
      res.json({ entries: (await store.list(owner(req))).map(toEntry) });
    } catch (e) {
      next(e);
    }
  });

  router.post("/", async (req, res, next) => {
    try {
      let input;
      try {
        input = normalizeEntry(req.body);
      } catch (e) {
        if (e instanceof AllowlistInputError) return fail(res, 400, "invalid_request", e.message);
        throw e;
      }
      const out = await store.upsert({ ownerAddress: owner(req), ...input }, { maxPerOwner, now: now() });
      if (out.status === "limit") return fail(res, 409, "allowlist_full", `白名單最多 ${maxPerOwner} 筆，請先刪除不用的項目`);
      const created = out.status === "created";
      res.status(created ? 201 : 200).json({ entry: toEntry(out.entry), created });
    } catch (e) {
      next(e);
    }
  });

  router.post("/:id/delete", async (req, res, next) => {
    try {
      const removed = await store.remove(owner(req), req.params.id);
      if (!removed) return fail(res, 404, "not_found", "找不到這筆白名單項目");
      res.json({ ok: true, removed: true });
    } catch (e) {
      next(e);
    }
  });

  return router;
}

module.exports = { createAllowlistRouter, DEFAULT_MAX_ENTRIES_PER_OWNER };
