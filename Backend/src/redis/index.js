// src/redis/index.js
// Redis 模組（v3）— 只保存可由 PostgreSQL 重建的資料：帳戶餘額投影與限流計數。
// 例外：供應商公開付款設定的讀取結果（providerPaymentInfo）是外部資料的快取，遺失時由 providerProbe 下一輪重讀，只作顯示。
// 任何資金判斷都不得讀取 Redis。

"use strict";

const { getClient, disconnect } = require("./client");
const { keys, prefix, validateAddress } = require("./keyBuilder");
const { registerScripts } = require("./luaScripts");
const projection = require("./projection");
const rateLimiter = require("./rateLimiter");

let initialized = false;

async function initialize(options = {}) {
  if (initialized) return;
  const client = getClient(options);
  registerScripts(client);
  if (client.status !== "ready") {
    await new Promise((resolve, reject) => {
      client.once("ready", resolve);
      client.once("error", reject);
    });
  }
  initialized = true;
}

async function close() {
  await disconnect();
  initialized = false;
}

module.exports = { initialize, close, getClient, keys, prefix, validateAddress, projection, rateLimiter };
