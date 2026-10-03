// src/api/services/guards.js
// 資金操作的共用前置檢查（簽發、出金）。全部在呼叫端的 PG 交易內執行。

"use strict";

const { config } = require("../../core/config");
const { ApiError } = require("../../core/errors");
const { stateId } = require("../../indexer/status");

/**
 * 帳戶可否進行新的資金操作：
 *   - 可用餘額為負（鏈上事實與鏈下帳不符，待對帳）→ 停止
 *   - 有尚未處理的事件缺口（死信）涉及此地址 → 停止（規格 v3 §10）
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
}

/**
 * Indexer 必須在運作中：進度列在 INDEXER_STALE_MS 內更新過，且最近一輪沒有失敗。
 * 帳本（含 Exit 鏡像）只反映到 Indexer 的進度；Indexer 停滯時無法判斷帳戶在鏈上是否已退出或提領。
 */
async function assertIndexerLive(tx) {
  const state = await tx.indexerState.findUnique({ where: { id: stateId() } });
  const fresh = state && Date.now() - state.updatedAt.getTime() <= config.indexer.staleMs;
  if (!fresh || state.lastError) {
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
 */
async function assertProviderExposure(tx, provider, newCap) {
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

/** Prisma 唯一鍵衝突 → 指定的業務錯誤（其他錯誤原樣拋出） */
function rethrowUnique(e, key) {
  if (e && e.code === "P2002") throw new ApiError(key);
  throw e;
}

module.exports = { assertIndexerLive, assertAccountOperable, assertNoActiveExit, assertProviderExposure, rethrowUnique };
