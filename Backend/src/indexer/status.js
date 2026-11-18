// src/indexer/status.js
// Indexer 進度的對外語意（規格 v3 §10；GET /meta、健康檢查與對帳共用）
//
//   scannedBlock  已取回 log 的最高區塊
//   appliedBlock  連續完整套用的最高區塊：其下沒有死信
//   status        synced ／ lagging ／ degraded ／ unknown —— 有缺口或 safe 不可用時不得回報 synced

"use strict";

const { config } = require("../core/config");
const { redactUrls } = require("../../sdk/common/redact");

function stateId() {
  return `${config.chain.chainId}:${config.chain.contracts.vault.toLowerCase()}`;
}

/**
 * Indexer 是否健康的唯一判斷（FIX_PLAN BP-7、N-4）：/meta 的狀態與資金操作的阻擋都用這裡，兩邊不會給出相反的結論。
 *   - 停滯：進度列超過 INDEXER_STALE_MS 沒有更新（行程停止或卡住）
 *   - 錯誤：最近一輪有任何錯誤（finality／RPC／重組，或 "handler retry pending" 這類事件處理的重試）
 * 兩者任一成立：/meta 不回報 synced，簽發與出金停止。
 * @returns {{ stale: boolean, error: string|null, rpcDown: boolean, blocksFundOps: boolean, reason: string|null }}
 */
function indexerHealth(state, nowMs = Date.now()) {
  if (!state) return { stale: true, error: null, rpcDown: false, blocksFundOps: true, reason: "indexer has not reported any progress" };
  const stale = nowMs - state.updatedAt.getTime() > config.indexer.staleMs;
  // 寫入端已經遮蔽（indexer/index.js），這裡再遮一次是為了 lastError 修正前就寫下的舊資料列：
  // reason 會由 GET /v1/health（無驗證、無限流）與 GET /v1/meta 回傳出去
  const error = state.lastError ? redactUrls(state.lastError) : null;
  const rpcDown = !!error && /^(finality|rpc|reorg)/.test(error);
  const reason = error || (stale ? "indexer progress is stale" : null);
  return { stale, error, rpcDown, blocksFundOps: stale || !!error, reason };
}

async function getStatus(prisma) {
  const state = await prisma.indexerState.findUnique({ where: { id: stateId() } });
  if (!state) {
    return {
      status: "unknown",
      reason: "indexer has not reported any progress",
      finality: config.indexer.finality,
      headBlock: null,
      safeBlock: null,
      scannedBlock: null,
      appliedBlock: null,
      lagBlocks: null,
      gaps: { count: 0, lowestBlock: null },
      updatedAt: null,
    };
  }

  const dead = await prisma.processedEvent.aggregate({
    where: { chainId: config.chain.chainId, status: "DEAD" },
    _count: { _all: true },
    _min: { blockNumber: true },
  });
  const gapCount = dead._count._all;
  const lowest = dead._min.blockNumber;
  const scanned = Number(state.scannedBlock);
  const applied = gapCount > 0 ? Math.min(scanned, Number(lowest) - 1) : scanned;
  const safe = state.safeBlock === null ? null : Number(state.safeBlock);
  const head = state.headBlock === null ? null : Number(state.headBlock);

  // 進度列久未更新代表 Indexer 行程停止或卡住；此時 head／safe 是舊值，不能據以回報 synced。
  // 停滯與錯誤的判斷與資金操作的阻擋相同（indexerHealth）
  const health = indexerHealth(state);
  const { stale, rpcDown } = health;

  let status;
  let reason = null;
  if (gapCount > 0) {
    status = "degraded";
    reason = `${gapCount} unprocessed event(s); lowest at block ${lowest}`;
  } else if (health.error) {
    status = "degraded";
    reason = health.error;
  } else if (stale) {
    status = "lagging";
    reason = "indexer progress is stale";
  } else if (safe !== null && safe - applied > config.indexer.lagTolerance) {
    status = "lagging";
  } else {
    status = "synced";
  }

  const live = !rpcDown && !stale;
  return {
    status,
    reason,
    finality: state.finality,
    headBlock: live ? head : null,
    safeBlock: live ? safe : null,
    scannedBlock: scanned,
    appliedBlock: applied,
    lagBlocks: live && safe !== null ? Math.max(0, safe - applied) : null,
    gaps: { count: gapCount, lowestBlock: lowest === null ? null : Number(lowest) },
    updatedAt: state.updatedAt.toISOString(),
  };
}

module.exports = { getStatus, stateId, indexerHealth };
