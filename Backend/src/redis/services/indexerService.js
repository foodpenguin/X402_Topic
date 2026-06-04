// src/redis/services/indexerService.js
// Indexer 事件冪等追蹤 — 覆蓋 Key Pattern O
//
// Indexer 處理鏈上事件前先 SETNX，防止 Reorg 後重新掃描時重複處理。
// 配合 PostgreSQL IndexerCursor 的 lastBlockNumber/lastLogIndex 雙重保護。

"use strict";

const { getClient } = require("../client");
const { keys } = require("../keyBuilder");

// 事件去重 key 的 TTL: 24 小時
const EVENT_DEDUP_TTL = 86400;

/**
 * 嘗試標記事件為已處理
 * 若事件已被處理過，返回 false (冪等保護)。
 *
 * @param {number|string} chainId
 * @param {string} txHash
 * @param {number|string} logIndex
 * @returns {Promise<boolean>} true = 新事件，已標記；false = 事件已處理過
 */
async function markEventProcessed(chainId, txHash, logIndex) {
  const redis = getClient();
  const key = keys.indexerEvent(chainId, txHash, logIndex);

  // SETNX + EX 原子操作
  const result = await redis.set(key, "1", "EX", EVENT_DEDUP_TTL, "NX");
  return result === "OK";
}

/**
 * 檢查事件是否已處理過
 * @param {number|string} chainId
 * @param {string} txHash
 * @param {number|string} logIndex
 * @returns {Promise<boolean>}
 */
async function isEventProcessed(chainId, txHash, logIndex) {
  const redis = getClient();
  return (
    (await redis.exists(keys.indexerEvent(chainId, txHash, logIndex))) === 1
  );
}

module.exports = {
  markEventProcessed,
  isEventProcessed,
  EVENT_DEDUP_TTL,
};
