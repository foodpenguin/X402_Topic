// src/redis/index.js
// Barrel export — 統一匯出所有 Redis 模組
//
// 使用方式:
//   const redis = require('./src/redis');
//   await redis.balance.getBalance('0x...');
//   await redis.macaroon.settle(macaroonId, data);

"use strict";

const { getClient, disconnect } = require("./client");
const { keys, prefix, validateAddress, validateIntentId } = require("./keyBuilder");
const { registerScripts } = require("./luaScripts");

// Services
const balance = require("./services/balanceService");
const macaroon = require("./services/macaroonService");
const provider = require("./services/providerService");
const solver = require("./services/solverService");
const nonce = require("./services/nonceService");
const rateLimiter = require("./services/rateLimiter");
const lock = require("./services/lockService");
const dispute = require("./services/disputeService");
const indexer = require("./services/indexerService");
const gas = require("./services/gasService");

let initialized = false;

/**
 * 初始化 Redis 模組
 * 建立連線並註冊 Lua Script。
 * 必須在使用任何 service 之前呼叫一次。
 *
 * @param {object} [options] - 傳遞給 getClient 的覆蓋參數
 * @returns {Promise<void>}
 */
async function initialize(options = {}) {
  if (initialized) return;

  const client = getClient(options);
  registerScripts(client);

  // 等待連線就緒
  if (client.status !== "ready") {
    await new Promise((resolve, reject) => {
      client.once("ready", resolve);
      client.once("error", reject);
    });
  }

  initialized = true;
  console.log("[Redis] 模組初始化完成");
}

/**
 * 關閉 Redis 連線 (graceful shutdown)
 */
async function shutdown() {
  await disconnect();
  initialized = false;
  console.log("[Redis] 模組已關閉");
}

module.exports = {
  // 生命週期
  initialize,
  shutdown,
  getClient,

  // 工具
  keys,
  prefix,
  validateAddress,
  validateIntentId,

  // Services
  balance,
  macaroon,
  provider,
  solver,
  nonce,
  rateLimiter,
  lock,
  dispute,
  indexer,
  gas,
};
