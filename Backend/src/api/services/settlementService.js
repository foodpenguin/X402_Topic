// src/api/services/settlementService.js
// 結算回報 — 設計文件 §13.2 流程 [B]
//
// 寫入順序: **PG-first**（錢真正移動）
//   結算本來就是非同步場景，不趕時間。先寫 PG 取得樂觀鎖，
//   雙花視窗即關閉；Redis 分帳失敗由 Outbox Worker 重放（冪等）。
//
// 這與簽發（Redis-first）的差異是刻意的：
//   延遲敏感的走 Redis-first，錢真正移動的走 PG-first。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const eip712 = require("../../core/eip712");
const { getPrisma, enqueueOutbox } = require("../../core/db");
const redis = require("../../redis");

/**
 * 單筆結算回報
 *
 * @returns {{success:boolean, settledAmount:string, refundedAmount:string,
 *            status:string, usageReportDigest:string, settlementEta:number}}
 */
async function reportUsage({ macaroonId, actualAmount, reportedAt, providerSignature, usageBreakdown, metadata, requestId }) {
  const actual = _parseAmount(actualAmount);
  const ts = Number(reportedAt);
  if (!Number.isFinite(ts) || ts <= 0) {
    throw new ApiError("BAD_REQUEST", "reportedAt is required (unix timestamp)");
  }

  const prisma = getPrisma();

  // 1. 取憑證（PG 為權威）
  const ticket = await prisma.macaroonTicket.findUnique({ where: { macaroonId } });
  if (!ticket) throw new ApiError("MACAROON_NOT_FOUND");

  // 2. 驗證 UsageReport EIP-712 簽名 == 憑證上的供應商
  const report = {
    macaroonId: eip712.macaroonIdToBytes32(macaroonId),
    actualAmount: actual,
    reportedAt: ts,
  };
  let recovered;
  try {
    recovered = eip712.recoverUsageReportSigner(report, providerSignature);
  } catch {
    throw new ApiError("INVALID_PROVIDER_SIG");
  }
  if (!eip712.addressEquals(recovered, ticket.providerAddress)) {
    throw new ApiError("INVALID_PROVIDER_SIG", "Signature does not match the macaroon's provider");
  }

  // 3. 金額上限
  if (actual > ticket.maxCapAmount) {
    throw new ApiError("AMOUNT_EXCEEDS_CAP");
  }

  const refund = ticket.maxCapAmount - actual;

  // 4. PG 交易 + 樂觀鎖（雙花防護的主防線）
  //    updateMany 的 count=0 表示狀態已非 LOCKED → 已結算或已過期
  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.macaroonTicket.updateMany({
      where: { macaroonId, status: "LOCKED" },
      data: {
        status: "SETTLED",
        actualAmount: actual,
        refundedAmount: refund,
        settledAt: new Date(),
      },
    });

    if (updated.count === 0) return { conflicted: true };

    await tx.provider.update({
      where: { address: ticket.providerAddress },
      data: {
        pendingBalance: { increment: actual },
        totalEarned: { increment: actual },
      },
    });

    await enqueueOutbox(tx, {
      aggregateType: "MacaroonTicket",
      aggregateId: macaroonId,
      eventType: "MACAROON_SETTLED",
      payload: {
        userAddress: ticket.userAddress,
        providerAddress: ticket.providerAddress,
        maxCapAmount: ticket.maxCapAmount,
        actualAmount: actual,
        refundedAmount: refund,
        usageBreakdown: usageBreakdown || null,
        metadata: metadata || null,
      },
    });

    return { conflicted: false };
  });

  if (result.conflicted) {
    throw new ApiError("ALREADY_SETTLED");
  }

  // 5. Redis 分帳（Lua: 冪等鎖 + 圈存互斥 + 分帳）
  //    失敗不阻塞回應 —— PG 已是權威，Outbox Worker 會重放
  const settled = await redis.macaroon.settle(macaroonId, {
    userAddress: ticket.userAddress,
    providerAddress: ticket.providerAddress,
    maxCapAmount: ticket.maxCapAmount,
    actualAmount: actual,
  });

  if (!settled.success && settled.reason === "MACAROON_EXPIRED") {
    // §13.3-B 罕見競態: 過期發生在 PG 更新與 Redis 分帳之間。
    // 圈存已由過期流程退回使用者，此筆回報不能成立 → 更正 PG 為 EXPIRED。
    await _reconcileExpiredRace(macaroonId, ticket, requestId);
    throw new ApiError("ALREADY_SETTLED", "Macaroon expired before settlement was applied");
  }

  return {
    success: true,
    settledAmount: actual.toString(),
    refundedAmount: refund.toString(),
    status: "SETTLED",
    receiptId: `${macaroonId}:${ts}`,
    usageReportDigest: eip712.usageReportDigest(report),
    settlementEta: _nextSettlementEta(),
  };
}

/** 批次結算 — 逐筆處理，個別成敗互不影響 */
async function reportUsageBatch({ reports, batchSignature, requestId }) {
  if (!Array.isArray(reports) || reports.length === 0) {
    throw new ApiError("BAD_REQUEST", "reports must be a non-empty array");
  }
  if (reports.length > 50) {
    throw new ApiError("BAD_REQUEST", "batch size exceeds 50");
  }

  const results = [];
  let totalSettled = 0;
  let totalFailed = 0;

  for (const r of reports) {
    try {
      const out = await reportUsage({ ...r, requestId });
      results.push({ macaroonId: r.macaroonId, success: true, settledAmount: out.settledAmount, error: null });
      totalSettled++;
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : "internal error";
      results.push({ macaroonId: r.macaroonId, success: false, settledAmount: null, error: msg });
      totalFailed++;
    }
  }

  return { totalSettled, totalFailed, results };
}

/** 處理「過期先於結算」的競態 */
async function _reconcileExpiredRace(macaroonId, ticket, requestId) {
  const prisma = getPrisma();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.macaroonTicket.update({
        where: { macaroonId },
        data: { status: "EXPIRED", actualAmount: null, refundedAmount: ticket.maxCapAmount, settledAt: null },
      });
      await tx.provider.update({
        where: { address: ticket.providerAddress },
        data: {
          pendingBalance: { decrement: ticket.actualAmount ?? 0n },
          totalEarned: { decrement: ticket.actualAmount ?? 0n },
        },
      });
    });
  } catch (e) {
    console.error(
      JSON.stringify({
        level: "alert",
        type: "expired_race_reconcile_failed",
        requestId,
        macaroonId,
        error: e.message,
        hint: "PG 狀態可能停留在 SETTLED 但圈存已退回；需人工核對",
      })
    );
  }
}

function _nextSettlementEta() {
  const interval = config.settlement.intervalMs;
  return Math.floor((Math.ceil(Date.now() / interval) * interval) / 1000);
}

function _parseAmount(v) {
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) throw new ApiError("INVALID_AMOUNT");
  return BigInt(v);
}

module.exports = { reportUsage, reportUsageBatch };
