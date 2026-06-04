// src/redis/services/lockService.js
// 分散式鎖 — 覆蓋 Key Pattern K
//
// 使用 Redis SET NX PX 實現，Lua Script 安全釋放 (比對 UUID)。
// 適用於: 出金互斥 (防雙重出金)、結算互斥 (配合冪等鎖雙重保護)。

"use strict";

const { getClient } = require("../client");
const crypto = require("crypto");

/**
 * 嘗試取得分散式鎖
 *
 * @param {string} lockKey - 完整的 Redis key (需透過 keyBuilder 取得)
 * @param {number} [ttlMs=30000] - 鎖的自動過期時間 (毫秒)，防止死鎖
 * @returns {Promise<{acquired: boolean, token: string|null}>}
 */
async function acquire(lockKey, ttlMs = 30000) {
  const redis = getClient();
  const token = crypto.randomUUID();

  // SET key token NX PX ttlMs
  const result = await redis.set(lockKey, token, "NX", "PX", ttlMs);

  if (result === "OK") {
    return { acquired: true, token };
  }
  return { acquired: false, token: null };
}

/**
 * 安全釋放分散式鎖
 * 只有持有正確 token 的呼叫者才能釋放。
 *
 * @param {string} lockKey
 * @param {string} token - acquire() 返回的 token
 * @returns {Promise<boolean>} true = 釋放成功
 */
async function release(lockKey, token) {
  const redis = getClient();
  const result = await redis.releaseLock(lockKey, token);
  return result === 1;
}

/**
 * 封裝鎖的取得、執行、釋放流程
 *
 * @param {string} lockKey
 * @param {function} fn - 在持有鎖期間要執行的非同步函式
 * @param {object} [options]
 * @param {number} [options.ttlMs=30000] - 鎖 TTL
 * @param {number} [options.retryCount=0] - 取得鎖失敗時的重試次數
 * @param {number} [options.retryDelayMs=200] - 重試間隔
 * @returns {Promise<*>} fn 的回傳值
 * @throws {Error} 無法取得鎖時拋出
 */
async function withLock(lockKey, fn, options = {}) {
  const { ttlMs = 30000, retryCount = 0, retryDelayMs = 200 } = options;

  let attempts = 0;
  let lock = null;

  while (attempts <= retryCount) {
    lock = await acquire(lockKey, ttlMs);
    if (lock.acquired) break;

    attempts++;
    if (attempts <= retryCount) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  if (!lock || !lock.acquired) {
    throw new Error(`無法取得鎖: ${lockKey} (嘗試 ${attempts} 次)`);
  }

  try {
    return await fn();
  } finally {
    // 確保鎖一定被釋放，即使 fn() 拋出異常
    await release(lockKey, lock.token).catch((err) => {
      console.error(`[Lock] 釋放鎖失敗 ${lockKey}:`, err.message);
    });
  }
}

module.exports = {
  acquire,
  release,
  withLock,
};
