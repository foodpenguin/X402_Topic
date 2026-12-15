// src/redis/keyBuilder.js
// Redis key 命名空間（v3）
//
// 前綴包含協議版本、chainId 與 Vault 地址：重新部署合約後自動換到新的命名空間，
// 新舊部署的投影資料不會混用。Redis 內所有資料都可由 PostgreSQL 重建。

"use strict";

const { config } = require("../core/config");

function validateAddress(address) {
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`無效的地址格式: ${address}`);
  }
  return address.toLowerCase();
}

function prefix() {
  const vault = (config.chain.contracts.vault || "0x0").toLowerCase();
  return `x402:v3:${config.chain.chainId}:${vault.slice(2, 10)}`;
}

const keys = {
  /** 帳戶餘額快照（Hash；由 PG Account 投影，帶 version） */
  account(address) {
    return `${prefix()}:acct:${validateAddress(address)}`;
  },
  /** 限流計數 */
  rateLimit(routeId, key) {
    return `${prefix()}:rl:${routeId}:${String(key).toLowerCase()}`;
  },
  /** 出金告警的滑動窗（Sorted Set；只用於告警） */
  withdrawAlertWindow() {
    return `${prefix()}:alert:withdraw-window`;
  },
  /** 供應商公開付款設定的讀取結果（String，JSON；providerProbe 寫入、供應商目錄讀取；可隨時重讀，不由 PG 重建） */
  providerPaymentInfo(address) {
    return `${prefix()}:payinfo:${validateAddress(address)}`;
  },
  /** 本命名空間的全部 key（重建時清除用；只作用於本部署） */
  allPattern() {
    return `${prefix()}:*`;
  },
};

module.exports = { keys, prefix, validateAddress };
