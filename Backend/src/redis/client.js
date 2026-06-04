// src/redis/client.js
// Redis 連線管理 — Singleton 模式
//
// 為什麼用 Singleton: 整個 Gateway 進程只需要一條 Redis 連線 (ioredis 內建 pipeline 與 multiplexing)，
// 多個 service 共用同一個 client 避免連線數爆炸。

"use strict";

const Redis = require("ioredis");

/** @type {Redis | null} */
let client = null;

/**
 * 取得 Redis client (Singleton)
 * 首次呼叫時建立連線，後續呼叫返回同一實例。
 *
 * @param {object} [overrideOptions] - 測試用途，覆蓋預設連線參數
 * @returns {Redis}
 */
function getClient(overrideOptions = {}) {
  if (client && client.status !== "end") {
    return client;
  }

  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379/0";

  client = new Redis(redisUrl, {
    // 連線中斷時的重連策略: 指數退避，上限 10 秒
    retryStrategy(times) {
      const delay = Math.min(times * 200, 10000);
      console.warn(`[Redis] 重連中... 第 ${times} 次，${delay}ms 後重試`);
      return delay;
    },

    // 確保 Redis 真正 ready 後才回傳命令結果
    enableReadyCheck: true,

    // 單次命令最多重試 3 次 (null = 無限重試，不建議)
    maxRetriesPerRequest: 3,

    // 斷線時將命令排入佇列，重連後自動重發
    enableOfflineQueue: true,

    // 連線名稱，方便在 Redis CLIENT LIST 中識別
    connectionName: "x402-gateway",

    // 覆蓋參數 (測試用)
    ...overrideOptions,
  });

  client.on("connect", () => {
    console.log("[Redis] 連線建立");
  });

  client.on("ready", () => {
    console.log("[Redis] 就緒，可接受命令");
  });

  client.on("error", (err) => {
    // 只記錄，不拋出 — ioredis 會自動重連
    console.error("[Redis] 連線錯誤:", err.message);
  });

  client.on("close", () => {
    console.warn("[Redis] 連線已關閉");
  });

  return client;
}

/**
 * 安全斷開 Redis 連線
 * 用於 graceful shutdown 或測試清理。
 */
async function disconnect() {
  if (client) {
    await client.quit();
    client = null;
    console.log("[Redis] 已斷開連線");
  }
}

module.exports = { getClient, disconnect };
