// src/redis/services/providerService.js
// 供應商相關操作 — 覆蓋 Key Pattern C (待結算餘額) + D (Metadata 快取)
//                  + L (活躍供應商索引) + M (鏈別索引) + N (OpenAPI 快取)
//
// 資料權威層級: 鏈上 IRegistry > PostgreSQL Provider > Redis (純快取)

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

// ─── TTL 常數 ───
const METADATA_TTL = 3600; // 1 小時
const OPENAPI_SPEC_TTL = 3600; // 1 小時

// =============================================================================
// C. 供應商待結算餘額
// =============================================================================

/**
 * 取得供應商待結算餘額
 * @param {string} address
 * @returns {Promise<bigint>}
 */
async function getPendingBalance(address) {
  const redis = getClient();
  const val = await redis.get(keys.providerPendingBalance(address));
  return BigInt(val || "0");
}

/**
 * 增加待結算餘額 (供應商回報 actualAmount 後)
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<bigint>} 新餘額
 */
async function increasePending(address, amount) {
  const redis = getClient();
  const newVal = await redis.incrby(
    keys.providerPendingBalance(address),
    amount.toString()
  );
  return BigInt(newVal);
}

/**
 * 減少待結算餘額 (供應商出金時)
 * @param {string} address
 * @param {bigint|number|string} amount
 * @returns {Promise<{success: boolean, balance: bigint}>}
 */
async function decreasePending(address, amount) {
  const redis = getClient();
  const [success, balance] = await redis.safeDecrby(
    keys.providerPendingBalance(address),
    amount.toString()
  );
  return {
    success: success === 1,
    balance: BigInt(balance),
  };
}

/**
 * 直接設定待結算餘額 (災難重建專用)
 * @param {string} address
 * @param {bigint|number|string} amount
 */
async function setPendingBalance(address, amount) {
  const redis = getClient();
  await redis.set(keys.providerPendingBalance(address), amount.toString());
}

// =============================================================================
// D. 供應商元數據快取
// =============================================================================

/**
 * 設定供應商 metadata (鏈上 ProviderUpdated 事件觸發時刷新)
 *
 * @param {string} address
 * @param {object} metadata
 * @param {string} metadata.endpointUrl
 * @param {string} metadata.pubKey - X25519 公鑰 (Base64)
 * @param {string} metadata.openapiURI
 * @param {string} metadata.stakeAmount
 * @param {string} metadata.isActive
 * @param {string[]} [metadata.tags]
 * @param {number[]} [metadata.supportedChains]
 */
async function setMetadata(address, metadata) {
  const redis = getClient();
  const key = keys.providerMetadata(address);

  const fields = {
    endpointUrl: metadata.endpointUrl || "",
    pubKey: metadata.pubKey || "",
    openapiURI: metadata.openapiURI || "",
    stakeAmount: (metadata.stakeAmount || "0").toString(),
    isActive: String(metadata.isActive ?? "true"),
    tags: JSON.stringify(metadata.tags || []),
    supportedChains: JSON.stringify(metadata.supportedChains || []),
    lastSyncAt: Math.floor(Date.now() / 1000).toString(),
  };

  if (metadata.openapiSpecHash) {
    fields.openapiSpecHash = metadata.openapiSpecHash;
  }

  const pipeline = redis.pipeline();
  pipeline.hset(key, fields);
  pipeline.expire(key, METADATA_TTL);
  await pipeline.exec();
}

/**
 * 取得供應商 metadata
 * @param {string} address
 * @returns {Promise<object|null>}
 */
async function getMetadata(address) {
  const redis = getClient();
  const raw = await redis.hgetall(keys.providerMetadata(address));
  if (!raw || Object.keys(raw).length === 0) return null;

  // 複製後再反序列化：不修改 client 回傳的物件。
  // 真實 ioredis 每次回傳新物件，原地修改雖無害，但這是隱性假設 ——
  // 一旦底層改為回傳共用參照（如快取層、測試替身），二次呼叫就會
  // 對已解析的陣列再做 JSON.parse 而爆炸。
  const data = { ...raw };
  data.tags = parseJsonField(raw.tags, []);
  data.supportedChains = parseJsonField(raw.supportedChains, []);
  return data;
}

/** 容錯解析 JSON 欄位：已是物件則直接沿用，格式錯誤則退回預設值 */
function parseJsonField(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * 刪除供應商 metadata 快取 (強制下次從 DB 重拉)
 * @param {string} address
 */
async function invalidateMetadata(address) {
  const redis = getClient();
  await redis.del(keys.providerMetadata(address));
}

// =============================================================================
// L. 活躍供應商索引 (Sorted Set)
// =============================================================================

/**
 * 新增或更新活躍供應商
 * @param {string} address
 * @param {number|string} stakeAmount - score (質押金額)
 */
async function addActiveProvider(address, stakeAmount) {
  const redis = getClient();
  await redis.zadd(
    keys.providersActive(),
    Number(stakeAmount),
    address.toLowerCase()
  );
}

/**
 * 移除活躍供應商
 * @param {string} address
 */
async function removeActiveProvider(address) {
  const redis = getClient();
  await redis.zrem(keys.providersActive(), address.toLowerCase());
}

/**
 * 分頁取得活躍供應商 (按質押金額降序)
 * @param {number} [offset=0]
 * @param {number} [limit=20]
 * @returns {Promise<Array<{address: string, stakeAmount: string}>>}
 */
async function listActiveProviders(offset = 0, limit = 20) {
  const redis = getClient();
  const results = await redis.zrevrange(
    keys.providersActive(),
    offset,
    offset + limit - 1,
    "WITHSCORES"
  );

  // ioredis 返回 [member, score, member, score, ...]
  const providers = [];
  for (let i = 0; i < results.length; i += 2) {
    providers.push({
      address: results[i],
      stakeAmount: results[i + 1],
    });
  }
  return providers;
}

/**
 * 取得活躍供應商總數
 * @returns {Promise<number>}
 */
async function countActiveProviders() {
  const redis = getClient();
  return redis.zcard(keys.providersActive());
}

// =============================================================================
// M. 鏈別供應商索引 (Set)
// =============================================================================

/**
 * 將供應商加入指定鏈的索引
 * @param {string} address
 * @param {number|string} chainId
 */
async function addToChainIndex(address, chainId) {
  const redis = getClient();
  await redis.sadd(keys.providersChain(chainId), address.toLowerCase());
}

/**
 * 從指定鏈的索引移除供應商
 * @param {string} address
 * @param {number|string} chainId
 */
async function removeFromChainIndex(address, chainId) {
  const redis = getClient();
  await redis.srem(keys.providersChain(chainId), address.toLowerCase());
}

/**
 * 取得指定鏈的所有供應商地址
 * @param {number|string} chainId
 * @returns {Promise<string[]>}
 */
async function getProvidersByChain(chainId) {
  const redis = getClient();
  return redis.smembers(keys.providersChain(chainId));
}

/**
 * 批次更新供應商的鏈別索引 (註冊/更新時使用)
 * @param {string} address
 * @param {number[]} chainIds - 新的支援鏈列表
 * @param {number[]} [oldChainIds] - 舊的支援鏈列表 (若提供則會從舊的中移除)
 */
async function updateChainIndices(address, chainIds, oldChainIds = []) {
  const redis = getClient();
  const pipeline = redis.pipeline();
  const addr = address.toLowerCase();

  // 從舊的鏈中移除
  for (const chainId of oldChainIds) {
    if (!chainIds.includes(chainId)) {
      pipeline.srem(keys.providersChain(chainId), addr);
    }
  }

  // 加入新的鏈
  for (const chainId of chainIds) {
    pipeline.sadd(keys.providersChain(chainId), addr);
  }

  await pipeline.exec();
}

// =============================================================================
// N. 供應商 OpenAPI 規格快取
// =============================================================================

/**
 * 快取 OpenAPI 規格文件
 * @param {string} address
 * @param {string} specJson - 完整的 OpenAPI 3.x 規格 (JSON 字串)
 */
async function setOpenapiSpec(address, specJson) {
  const redis = getClient();
  await redis.set(
    keys.providerOpenapiSpec(address),
    specJson,
    "EX",
    OPENAPI_SPEC_TTL
  );
}

/**
 * 取得快取的 OpenAPI 規格
 * @param {string} address
 * @returns {Promise<string|null>} JSON 字串或 null
 */
async function getOpenapiSpec(address) {
  const redis = getClient();
  return redis.get(keys.providerOpenapiSpec(address));
}

/**
 * 失效 OpenAPI 規格快取
 * @param {string} address
 */
async function invalidateOpenapiSpec(address) {
  const redis = getClient();
  await redis.del(keys.providerOpenapiSpec(address));
}

module.exports = {
  // C. 待結算餘額
  getPendingBalance,
  increasePending,
  decreasePending,
  setPendingBalance,
  // D. Metadata
  setMetadata,
  getMetadata,
  invalidateMetadata,
  // L. 活躍供應商索引
  addActiveProvider,
  removeActiveProvider,
  listActiveProviders,
  countActiveProviders,
  // M. 鏈別索引
  addToChainIndex,
  removeFromChainIndex,
  getProvidersByChain,
  updateChainIndices,
  // N. OpenAPI
  setOpenapiSpec,
  getOpenapiSpec,
  invalidateOpenapiSpec,
  // 常數
  METADATA_TTL,
  OPENAPI_SPEC_TTL,
};
