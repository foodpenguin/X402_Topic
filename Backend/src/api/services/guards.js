// src/api/services/guards.js
// 資金操作的共用前置檢查（簽發、出金）。全部在呼叫端的 PG 交易內執行。

"use strict";

const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const { stateId, indexerHealth } = require("../../indexer/status");

// 對帳（Indexer 的委託對帳／還原備份偵測）為「委託額度帳本落後鏈上」建立的 ReconciliationHold 種類
const MANDATE_HOLD_KIND = "MANDATE_LEDGER_BEHIND";

/**
 * 帳戶可否進行新的資金操作：
 *   - 可用餘額為負（鏈上事實與鏈下帳不符，待對帳）→ 停止
 *   - 有尚未處理的事件缺口（死信）涉及此地址 → 停止（規格 v3 §10）
 *   - 對帳發現的資金差異尚未解除（帳本高於鏈上，或無法讀取鏈上餘額）→ 停止
 */
async function assertAccountOperable(tx, address, account) {
  await assertIndexerLive(tx);
  if (BigInt(account.available) < 0n) throw new ApiError("ACCOUNT_DEFICIT");
  const gaps = await tx.$queryRawUnsafe(
    `SELECT 1 FROM "ProcessedEvent" WHERE "status" = 'DEAD' AND "chainId" = $1 AND "accounts" && ARRAY[$2, '*']::text[] LIMIT 1`,
    config.chain.chainId,
    address
  );
  if (gaps.length > 0) throw new ApiError("SYNC_DEGRADED");
  // 對帳發現帳本高於鏈上（或無法讀取鏈上餘額，帳戶為 '*'）且尚未解除（FIX_PLAN BP-1）：
  // 這時簽發的圈存附署可能對應鏈上不存在的資金，風險落在供應商身上
  // MANDATE_LEDGER_BEHIND（委託的已用額度帳本落後鏈上；AGENT_MANDATE_PLAN 第 5.1、8 節）只停止「委派金鑰簽的」簽發，
  // 擁有者自己簽的憑證與出金不受影響：由 assertMandateOperable 檢查（issuanceService 的委託路徑），這裡排除
  const hold = await tx.reconciliationHold.findFirst({
    where: { chainId: config.chain.chainId, clearedAt: null, account: { in: [address, "*"] }, kind: { not: MANDATE_HOLD_KIND } },
    select: { kind: true, account: true },
  });
  if (hold) throw new ApiError("RECONCILIATION_HOLD", undefined, { reason: hold.kind, scope: hold.account === "*" ? "all" : "account" });
}

/**
 * Indexer 必須在運作中：進度列在 INDEXER_STALE_MS 內更新過，且最近一輪沒有失敗。
 * 帳本（含 Exit 鏡像）只反映到 Indexer 的進度；Indexer 停滯時無法判斷帳戶在鏈上是否已退出或提領。
 */
async function assertIndexerLive(tx) {
  const state = await tx.indexerState.findUnique({ where: { id: stateId() } });
  // 與 /meta 的狀態用同一個判斷（indexerHealth）：/meta 顯示 synced 時這裡不會阻擋，反之亦然
  if (indexerHealth(state).blocksFundOps) {
    throw new ApiError("SYNC_DEGRADED", "Indexer is not keeping up with the chain; fund operations are paused");
  }
}

/** Exit 進行中的帳戶不得取得新憑證（F19）：否則可在領取前持續製造應付款 */
async function assertNoActiveExit(tx, address) {
  const exit = await tx.exitRequest.findFirst({
    where: { chainId: config.chain.chainId, account: address, status: "ACTIVE" },
    select: { id: true },
  });
  if (exit) throw new ApiError("EXIT_IN_PROGRESS");
}

/**
 * 供應商曝險上限（D6，Gateway 風控）：
 *   未上鏈的應收（圈存中上限 + 已回報未上鏈）不得超過 質押 × 倍數。
 * 這是風控措施，不是鏈上保證；倍數為公開設定（/meta 可查）。
 *
 * 加總之前先取得這個供應商的交易層級 advisory lock（FIX_PLAN B-2）：簽發只鎖使用者的帳戶列，
 * 不同使用者並行簽發給同一個供應商時，各自讀到的加總都不含對方，會一起通過上限。
 * 只有簽發會取這把鎖，順序固定為「使用者列鎖 → 供應商 advisory lock」，不會與其他路徑形成死結。
 */
async function assertProviderExposure(tx, provider, newCap) {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `exposure:${config.chain.chainId}:${provider.address}`);
  const rows = await tx.$queryRawUnsafe(
    `SELECT
       COALESCE(SUM(CASE WHEN "status" = 'LOCKED' THEN "maxCapAmount" ELSE 0 END), 0)::text AS locked,
       COALESCE(SUM(CASE WHEN "status" = 'SETTLED' AND "onChainStatus" IN ('QUEUED', 'SENDING')
                         THEN COALESCE("actualAmount", 0) ELSE 0 END), 0)::text AS unposted
     FROM "MacaroonTicket"
     WHERE "providerAddress" = $1 AND "chainId" = $2 AND "status" IN ('LOCKED', 'SETTLED')
       AND "settleDeadline" IS NOT NULL`, // 舊部署遺留的憑證不屬於本部署的曝險
    provider.address,
    config.chain.chainId
  );
  const exposure = BigInt(rows[0].locked) + BigInt(rows[0].unposted) + BigInt(newCap);
  const limit = BigInt(provider.stakeAmount) * BigInt(config.macaroon.providerExposureMultiplier);
  if (exposure > limit) {
    throw new ApiError("PROVIDER_EXPOSURE_LIMIT", undefined, {
      exposure: exposure.toString(),
      limit: limit.toString(),
    });
  }
}

/**
 * 委託路徑的額外前置檢查（呼叫端已鎖住委託列）：
 *   - 委託列的 pausedReason 不為空（Indexer 對帳發現已用額度與鏈上不符）→ mandate_paused；
 *   - 該擁有者（或全部，account = '*'）有未解除的 MANDATE_LEDGER_BEHIND hold → mandate_paused。
 * 兩者都只停止委派金鑰簽的簽發（擁有者自己簽的憑證照常）。
 */
async function assertMandateOperable(tx, mandate) {
  const { mandateError } = require("./mandateErrors");
  if (mandate.pausedReason) throw mandateError("MANDATE_PAUSED", undefined, { reason: mandate.pausedReason });
  const hold = await tx.reconciliationHold.findFirst({
    where: { chainId: config.chain.chainId, clearedAt: null, kind: MANDATE_HOLD_KIND, account: { in: [mandate.ownerAddress, "*"] } },
    select: { kind: true, account: true },
  });
  if (hold) throw mandateError("MANDATE_PAUSED", undefined, { reason: hold.kind, scope: hold.account === "*" ? "all" : "account" });
}

/** Prisma 唯一鍵衝突 → 指定的業務錯誤（其他錯誤原樣拋出） */
function rethrowUnique(e, key) {
  if (e && e.code === "P2002") throw new ApiError(key);
  throw e;
}

module.exports = { assertIndexerLive, assertAccountOperable, assertNoActiveExit, assertProviderExposure, assertMandateOperable, rethrowUnique, MANDATE_HOLD_KIND };
