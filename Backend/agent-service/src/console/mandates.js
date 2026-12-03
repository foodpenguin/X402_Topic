// src/console/mandates.js
// 主控台的支出委託 API（共用契約 phase3-contract §1～§3；規劃 AGENT_MANDATE_PLAN_2026-12 §6、§7）。全部是 Bearer 驗證，
// 擁有者來自主控台工作階段（絕不來自 body）；別人的委託一律回 404（不洩漏存在與否）。
//
//   POST /console/mandates/prepare       產生新的委派金鑰、算 mandateHash、簽 DelegateAcceptance → 201 { mandate, mandateHash, delegateSignature }
//   GET  /console/mandates               列出這個擁有者的委託（PREPARED／ACTIVE／RETIRED；新的在前，最多 50 筆）
//   POST /console/mandates/:hash/retire  永久丟棄委派金鑰（不在鏈上撤銷）→ 200 { ok: true, status: "RETIRED" }（冪等）
//
// 前端必須自己重算 mandateHash、核對 mandate.owner 是已連線的錢包、驗證 delegateSignature 還原成 mandate.delegate，才請錢包簽名；
// 絕不簽服務給的 typed data。錯誤格式同其他主控台路由：{ error, error_description, ...extra }。

"use strict";

const express = require("express");
const { sendError } = require("./approvals");

/**
 * @param {{ mandates: object, requireSession: Function, limiter?: { check: Function } }} deps
 */
function createMandatesRouter({ mandates, requireSession, limiter }) {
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
      const out = await fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      sendError(res, e, next);
    }
  };

  router.post(
    "/prepare",
    wrap(async (req, res) => {
      const out = await mandates.prepare(req.console.ownerAddress, req.body);
      res.status(201).json(out);
    }),
  );

  router.get(
    "/",
    wrap(async (req) => ({ mandates: await mandates.list(req.console.ownerAddress) })),
  );

  router.post(
    "/:hash/retire",
    wrap(async (req) => mandates.retire(req.console.ownerAddress, req.params.hash)),
  );

  return router;
}

module.exports = { createMandatesRouter };
