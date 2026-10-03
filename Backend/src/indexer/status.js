// src/indexer/status.js
// Indexer 進度的對外語意（規格 v3 §10；GET /meta、健康檢查與對帳共用）
//
//   scannedBlock  已取回 log 的最高區塊
//   appliedBlock  連續完整套用的最高區塊：其下沒有死信
//   status        synced ／ lagging ／ degraded ／ unknown —— 有缺口或 safe 不可用時不得回報 synced

"use strict";

const { config } = require("../core/config");

function stateId() {
  return `${config.chain.chainId}:${config.chain.contracts.vault.toLowerCase()}`;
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

  // 進度列久未更新代表 Indexer 行程停止或卡住；此時 head／safe 是舊值，不能據以回報 synced
  const staleMs = Math.max(30000, config.indexer.pollMs * 10);
  const stale = Date.now() - state.updatedAt.getTime() > staleMs;
  const rpcDown = !!state.lastError && /^(finality|rpc|reorg)/.test(state.lastError);

  let status;
  let reason = null;
  if (gapCount > 0) {
    status = "degraded";
    reason = `${gapCount} unprocessed event(s); lowest at block ${lowest}`;
  } else if (rpcDown) {
    status = "degraded";
    reason = state.lastError;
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

module.exports = { getStatus, stateId };
