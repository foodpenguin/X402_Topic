// src/redis/services/disputeService.js
// 爭議管理 — 覆蓋 Key Pattern P (凍結標記) + Q (狀態快取)
//
// 當使用者對供應商開啟爭議時:
//   1. 設置凍結標記 → 阻止供應商出金
//   2. 快取爭議狀態 → Gateway 快速查詢，避免每次讀 PostgreSQL

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

// =============================================================================
// P. 爭議凍結標記
// =============================================================================

/**
 * 凍結供應商 (開啟爭議時)
 * @param {string} providerAddress
 * @param {string} disputeId
 */
async function freezeProvider(providerAddress, disputeId) {
  const redis = getClient();
  await redis.set(keys.disputeFreezeProvider(providerAddress), disputeId);
}

/**
 * 解凍供應商 (爭議裁決後)
 * @param {string} providerAddress
 */
async function unfreezeProvider(providerAddress) {
  const redis = getClient();
  await redis.del(keys.disputeFreezeProvider(providerAddress));
}

/**
 * 檢查供應商是否被凍結
 * @param {string} providerAddress
 * @returns {Promise<{frozen: boolean, disputeId: string|null}>}
 */
async function isProviderFrozen(providerAddress) {
  const redis = getClient();
  const disputeId = await redis.get(
    keys.disputeFreezeProvider(providerAddress)
  );
  return {
    frozen: disputeId !== null,
    disputeId,
  };
}

// =============================================================================
// Q. 爭議狀態快取
// =============================================================================

/**
 * 設定爭議狀態快取
 *
 * @param {string} disputeId
 * @param {object} data
 * @param {string} data.status - EVIDENCE_PERIOD | ARBITRATION | RESOLVED | REJECTED
 * @param {string} data.userAddress
 * @param {string} data.providerAddress
 * @param {string} data.macaroonId
 * @param {string|bigint} data.disputedAmount - USDC 微單位
 * @param {number|string} [data.evidenceDeadline] - Unix timestamp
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
  // Q. 狀態
  setDisputeStatus,
  getDisputeStatus,
  updateDisputeStatus,
  deleteDisputeStatus,
  setDisputeExpiry,
};
