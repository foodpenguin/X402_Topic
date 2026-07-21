// src/redis/services/disputeService.js
// 爭議管理 — 覆蓋 Key Pattern P (凍結標記) + Q (狀態快取)
//
// 當使用者對供應商開啟爭議時:
//   1. 將 disputeId 加入凍結集合 → 阻止供應商出金
//   2. 快取爭議狀態 → Gateway 快速查詢，避免每次讀 PostgreSQL
//
// v2.0 兩項修正:
//
//   [F8] Key P 由 String 改為 Set
//     舊版以 String 儲存單一 disputeId，供應商同時有多筆爭議時後者覆蓋前者，
//     任一筆結案即 DEL 解凍，其餘進行中的爭議失去凍結保護。
//     改用 Set 後「凍結 = 集合非空」，SADD/SREM 天然冪等且併發正確。
//
//   [12.3] 凍結狀態必須可從權威層推導
//     Redis flag 僅為加速快取。若 Indexer 在爭議結案後、清除 flag 前崩潰，
//     供應商會被永久凍結。因此 isProviderFrozen 支援注入 verifier，
//     由呼叫端提供 PostgreSQL 查詢以確認爭議是否真的仍進行中；
//     已結案者自動清除並放行。
//     ⚠️ redis 層保持純淨（不 import prisma），DB 存取以 callback 注入。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

// =============================================================================
// P. 爭議凍結標記 (Set of active disputeIds)
// =============================================================================

/**
 * 凍結供應商 (開啟爭議時)
 * @param {string} providerAddress
 * @param {string} disputeId
 * @returns {Promise<number>} 目前進行中的爭議數
 */
async function freezeProvider(providerAddress, disputeId) {
  const redis = getClient();
  const key = keys.disputeFreezeProvider(providerAddress);
  await redis.sadd(key, disputeId);
  return redis.scard(key);
}

/**
 * 解除單一爭議的凍結 (該爭議裁決後)
 *
 * ⚠️ 只移除指定的 disputeId。供應商若仍有其他進行中的爭議，
 *    集合非空，凍結狀態維持 —— 這是 F8 的修復重點。
 *
 * @param {string} providerAddress
 * @param {string} disputeId
 * @returns {Promise<{remaining: number, stillFrozen: boolean}>}
 */
async function unfreezeProvider(providerAddress, disputeId) {
  const redis = getClient();
  const key = keys.disputeFreezeProvider(providerAddress);

  if (disputeId === undefined || disputeId === null) {
    throw new Error(
      "unfreezeProvider 需要 disputeId：清除整個凍結集合會誤放行其他進行中的爭議"
    );
  }

  await redis.srem(key, disputeId);
  const remaining = await redis.scard(key);
  return { remaining, stillFrozen: remaining > 0 };
}

/**
 * 取得供應商所有進行中的爭議 ID
 * @param {string} providerAddress
 * @returns {Promise<string[]>}
 */
async function getActiveDisputeIds(providerAddress) {
  const redis = getClient();
  return redis.smembers(keys.disputeFreezeProvider(providerAddress));
}

/**
 * 檢查供應商是否被凍結
 *
 * 不帶 verifier 時為純快取查詢（快速路徑，適用於一般讀取）。
 * 帶 verifier 時執行權威層核對（適用於**出金等資金決策路徑**）：
 *   對集合中每個 disputeId 呼叫 verifier，回報已結案者自動從集合移除。
 *   確保 Indexer 崩潰不會造成永久凍結（設計文件 §12.3 / §13.3）。
 *
 * @param {string} providerAddress
 * @param {object} [options]
 * @param {(disputeId: string) => Promise<boolean>} [options.verifyActive]
 *        回傳 true 表示該爭議仍進行中。應查詢 PostgreSQL Dispute.status
 *        （進行中 = OPENED / EVIDENCE_PERIOD / ARBITRATION）。
 *        ⚠️ verifier 拋錯時採 fail-closed：維持凍結，不放行資金。
 * @returns {Promise<{frozen: boolean, disputeIds: string[], staleCleared: string[]}>}
 */
async function isProviderFrozen(providerAddress, options = {}) {
  const redis = getClient();
  const key = keys.disputeFreezeProvider(providerAddress);
  const disputeIds = await redis.smembers(key);

  if (disputeIds.length === 0) {
    return { frozen: false, disputeIds: [], staleCleared: [] };
  }

  const { verifyActive } = options;
  if (typeof verifyActive !== "function") {
    // 快速路徑：純快取結果
    return { frozen: true, disputeIds, staleCleared: [] };
  }

  // 權威層核對
  const staleCleared = [];
  const stillActive = [];

  for (const disputeId of disputeIds) {
    let active;
    try {
      active = await verifyActive(disputeId);
    } catch (err) {
      // fail-closed：查不到權威狀態時維持凍結，寧可誤擋不可誤放
      stillActive.push(disputeId);
      continue;
    }
    if (active) {
      stillActive.push(disputeId);
    } else {
      staleCleared.push(disputeId);
    }
  }

  if (staleCleared.length > 0) {
    await redis.srem(key, ...staleCleared);
  }

  return {
    frozen: stillActive.length > 0,
    disputeIds: stillActive,
    staleCleared,
  };
}

/**
 * 直接設定凍結集合 (災難重建專用)
 * @param {string} providerAddress
 * @param {string[]} disputeIds
 */
async function setFrozenDisputes(providerAddress, disputeIds) {
  const redis = getClient();
  const key = keys.disputeFreezeProvider(providerAddress);
  const pipeline = redis.pipeline();
  pipeline.del(key);
  if (disputeIds.length > 0) {
    pipeline.sadd(key, ...disputeIds);
  }
  await pipeline.exec();
}

// =============================================================================
// Q. 爭議狀態快取
// =============================================================================

/**
 * 設定爭議狀態快取
 *
 * @param {string} disputeId
 * @param {object} data
 * @param {string} data.status - EVIDENCE_PERIOD | ARBITRATION | RESOLVED | REJECTED | AUTO_RESOLVED
 * @param {string} data.userAddress
 * @param {string} data.providerAddress
 * @param {string} data.macaroonId
 * @param {string|bigint} data.disputedAmount - USDC 微單位
 * @param {number|string} [data.evidenceDeadline] - Unix timestamp
 * @param {string} [data.onChainDisputeId] - 鏈上 bytes32 disputeId（權威識別碼）
 * @param {number|string} [data.userEvidenceCount]
 * @param {number|string} [data.providerEvidenceCount]
 */
async function setDisputeStatus(disputeId, data) {
  const redis = getClient();
  const key = keys.disputeStatus(disputeId);

  const fields = {
    status: data.status,
    userAddress: data.userAddress.toLowerCase(),
    providerAddress: data.providerAddress.toLowerCase(),
    macaroonId: data.macaroonId,
    disputedAmount: data.disputedAmount.toString(),
  };

  if (data.evidenceDeadline !== undefined) {
    fields.evidenceDeadline = data.evidenceDeadline.toString();
  }
  if (data.onChainDisputeId !== undefined) {
    fields.onChainDisputeId = data.onChainDisputeId;
  }
  if (data.userEvidenceCount !== undefined) {
    fields.userEvidenceCount = data.userEvidenceCount.toString();
  }
  if (data.providerEvidenceCount !== undefined) {
    fields.providerEvidenceCount = data.providerEvidenceCount.toString();
  }

  await redis.hset(key, fields);
}

/**
 * 取得爭議狀態
 * @param {string} disputeId
 * @returns {Promise<object|null>}
 */
async function getDisputeStatus(disputeId) {
  const redis = getClient();
  const data = await redis.hgetall(keys.disputeStatus(disputeId));
  if (!data || Object.keys(data).length === 0) return null;
  return data;
}

/**
 * 更新爭議狀態的部分欄位
 * @param {string} disputeId
 * @param {object} updates - 要更新的欄位
 */
async function updateDisputeStatus(disputeId, updates) {
  const redis = getClient();
  const key = keys.disputeStatus(disputeId);

  // 確保 key 存在才更新
  const exists = await redis.exists(key);
  if (exists === 0) return;

  const fields = {};
  for (const [k, v] of Object.entries(updates)) {
    fields[k] = v.toString();
  }
  await redis.hset(key, fields);
}

/**
 * 刪除爭議狀態快取 (爭議生命週期結束後)
 * @param {string} disputeId
 */
async function deleteDisputeStatus(disputeId) {
  const redis = getClient();
  await redis.del(keys.disputeStatus(disputeId));
}

/**
 * 為已結束的爭議設定自動清除 TTL
 * @param {string} disputeId
 * @param {number} [ttlSeconds=86400] - 預設 24 小時後清除
 */
async function setDisputeExpiry(disputeId, ttlSeconds = 86400) {
  const redis = getClient();
  await redis.expire(keys.disputeStatus(disputeId), ttlSeconds);
}

module.exports = {
  // P. 凍結
  freezeProvider,
  unfreezeProvider,
  isProviderFrozen,
  getActiveDisputeIds,
  setFrozenDisputes,
  // Q. 狀態
  setDisputeStatus,
  getDisputeStatus,
  updateDisputeStatus,
  deleteDisputeStatus,
  setDisputeExpiry,
};
