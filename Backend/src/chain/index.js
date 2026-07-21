// src/chain/index.js
// 鏈上讀寫封裝 — 唯一的合約互動入口
//
// 設計原則: 鏈上是最高權威層。凡「Redis 說可以但鏈上說不行」的情況，
// 一律以鏈上為準（出金上限、nonce 是否已用、批次是否已入帳）。
//
// RPC 不可用時的策略採 **fail-open for reads / fail-closed for money**:
//   - 純查詢（餘額顯示）可回傳 null 讓上層降級
//   - 資金決策（出金上限、nonce）若查不到，上層必須拒絕放行

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");

// 只放實際用到的 ABI 片段，避免載入完整 artifact
const VAULT_ABI = [
  "function getUserBalance(address) view returns (uint256)",
  "function getTreasuryBalance() view returns (uint256)",
  "function isNonceUsed(address,uint256) view returns (bool)",
  "function isBatchPosted(bytes32) view returns (bool)",
  "function getDailyWithdrawLimit() view returns (uint256)",
  "function MAX_MACAROON_TTL() view returns (uint256)",
  "function postSettlementBatch(address[],uint256[],address[],uint256[],uint256,bytes32)",
  "event SettlementPosted(bytes32 indexed batchRoot, uint256 totalDebited, uint256 userCount, uint256 providerCount)",
];

const DISPUTE_ABI = [
  "function getProviderActiveDisputeCount(address) view returns (uint256)",
  "function isValidAttestationSigner(address) view returns (bool)",
];

let _provider = null;

function getProvider() {
  if (!config.chain.rpcUrl) return null;
  if (!_provider) _provider = new ethers.JsonRpcProvider(config.chain.rpcUrl, config.chain.chainId);
  return _provider;
}

function getVault(runner) {
  const p = runner || getProvider();
  if (!p || !config.chain.contracts.vault) return null;
  return new ethers.Contract(config.chain.contracts.vault, VAULT_ABI, p);
}

function getDispute(runner) {
  const p = runner || getProvider();
  if (!p || !config.chain.contracts.dispute) return null;
  return new ethers.Contract(config.chain.contracts.dispute, DISPUTE_ABI, p);
}

/**
 * 查詢鏈上已入帳餘額
 *
 * @returns {Promise<bigint|null>} null = RPC 未設定或查詢失敗
 *
 * ⚠️ 呼叫端契約: 資金決策路徑（出金上限）收到 null 時**必須拒絕放行**（fail-closed）。
 *    僅供顯示用途的呼叫可將 null 降級為「未知」。
 */
async function getVaultBalance(account) {
  const vault = getVault();
  if (!vault) return null;
  try {
    return await vault.getUserBalance(account);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", type: "chain_read_failed", fn: "getUserBalance", error: e.message }));
    return null;
  }
}

/**
 * 查詢 nonce 是否已在鏈上使用（防重放的最終權威）
 * @returns {Promise<boolean>} 查詢失敗時回傳 false（上層另有 Redis 計數器把關）
 */
async function isNonceUsed(account, nonce) {
  const vault = getVault();
  if (!vault) return false;
  try {
    return await vault.isNonceUsed(account, nonce);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", type: "chain_read_failed", fn: "isNonceUsed", error: e.message }));
    return false;
  }
}

/** 查詢結算批次是否已上鏈（settlementPoster 啟動時的補記依據，§13.3-E） */
async function isBatchPosted(batchRoot) {
  const vault = getVault();
  if (!vault) return null;
  try {
    return await vault.isBatchPosted(batchRoot);
  } catch {
    return null;
  }
}

/** 查詢供應商鏈上進行中爭議數 */
async function getProviderActiveDisputeCount(provider) {
  const dispute = getDispute();
  if (!dispute) return null;
  try {
    return await dispute.getProviderActiveDisputeCount(provider);
  } catch {
    return null;
  }
}

/**
 * 啟動時核對鏈上安全常數 — MAX_MACAROON_TTL
 *
 * 為何要核對: 這個值是 v2 Exit 挑戰窗口的下界。
 * 若 Gateway 設定大於鏈上常數，簽發出的憑證存續期可能超出
 * ExitManager 的挑戰涵蓋範圍 —— 使用者可在挑戰期外仍持有有效圈存。
 */
async function verifyOnChainConstants() {
  const vault = getVault();
  if (!vault) {
    console.warn(JSON.stringify({ level: "warn", type: "chain_constants_unverified", hint: "RPC 未設定，略過鏈上常數核對" }));
    return { verified: false };
  }
  const onChainTtl = Number(await vault.MAX_MACAROON_TTL());
  if (config.macaroon.maxTtlSeconds > onChainTtl) {
    throw new Error(
      `MACAROON_MAX_TTL (${config.macaroon.maxTtlSeconds}) 大於鏈上 Vault.MAX_MACAROON_TTL (${onChainTtl})。\n` +
        `這會使簽發的憑證超出 ExitManager 挑戰窗口的涵蓋範圍，屬安全設定錯誤。`
    );
  }
  return { verified: true, onChainTtl };
}

module.exports = {
  getProvider,
  getVault,
  getDispute,
  getVaultBalance,
  isNonceUsed,
  isBatchPosted,
  getProviderActiveDisputeCount,
  verifyOnChainConstants,
  VAULT_ABI,
  DISPUTE_ABI,
};
