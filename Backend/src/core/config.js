// src/core/config.js
// 統一環境設定與啟動時驗證
//
// 原則: 缺少關鍵設定時**啟動即失敗**，而非執行到一半才炸。
// 資金相關的設定（金鑰、合約地址、限額）尤其必須在啟動時確認齊全。

"use strict";

require("dotenv").config();

/** 讀取必填環境變數，缺少即拋錯 */
function required(name) {
  const v = process.env[name];
  if (v === undefined || v === "") {
    throw new Error(`缺少必要環境變數: ${name}`);
  }
  return v;
}

function optional(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function int(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`環境變數 ${name} 必須為整數: ${v}`);
  return n;
}

const NODE_ENV = optional("NODE_ENV", "development");
const isProduction = NODE_ENV === "production";

const config = {
  env: NODE_ENV,
  isProduction,

  server: {
    port: int("PORT", 3000),
    // 對外 base URL，用於 x402 PaymentRequired 的 resource.url
    publicUrl: optional("PUBLIC_URL", "http://localhost:3000"),
  },

  chain: {
    chainId: int("CHAIN_ID", 11155111), // 預設 Sepolia
    rpcUrl: optional("RPC_URL", ""),
    // CAIP-2 格式，x402 v2 規格要求
    get caip2() {
      return `eip155:${this.chainId}`;
    },
    contracts: {
      vault: optional("VAULT_ADDRESS", ""),
      registry: optional("REGISTRY_ADDRESS", ""),
      dispute: optional("DISPUTE_ADDRESS", ""),
      exitManager: optional("EXIT_MANAGER_ADDRESS", ""),
      crossChainSettlement: optional("CROSS_CHAIN_SETTLEMENT_ADDRESS", ""),
      solver: optional("SOLVER_ADDRESS", ""),
      usdc: optional("USDC_ADDRESS", ""),
    },
  },

  macaroon: {
    // 對應鏈上 Vault.MAX_MACAROON_TTL 常數（安全參數，v2 Exit 挑戰窗口下界）
    // ⚠️ 此值不得大於鏈上常數，啟動時會與鏈上核對（見 verifyOnChainConstants）
    maxTtlSeconds: int("MACAROON_MAX_TTL", 3600),
    defaultTtlSeconds: int("MACAROON_DEFAULT_TTL", 600),
    minTtlSeconds: 60,
    // 兩段式簽發: prepare 產出的待簽 payload 有效期
    prepareTtlSeconds: int("MACAROON_PREPARE_TTL", 120),
  },

  settlement: {
    // §4 決策：每小時結算入帳
    intervalMs: int("SETTLEMENT_INTERVAL_MS", 60 * 60 * 1000),
    batchSize: int("SETTLEMENT_BATCH_SIZE", 500),
    // 平台抽成 (basis points)
    feeBps: int("SETTLEMENT_FEE_BPS", 0),
  },

  withdraw: {
    // WithdrawProof 簽名有效期
    proofTtlSeconds: int("WITHDRAW_PROOF_TTL", 3600),
    // 最低出金金額 (USDC 微單位)，避免 gas 成本超過出金額
    minAmount: BigInt(optional("WITHDRAW_MIN_AMOUNT", "1000000")),
    // §13.5 約束 3: 單筆與滑動窗告警閾值
    alertSingleAmount: BigInt(optional("WITHDRAW_ALERT_SINGLE", "10000000000")),
    alertWindowAmount: BigInt(optional("WITHDRAW_ALERT_WINDOW", "100000000000")),
    alertWindowSeconds: int("WITHDRAW_ALERT_WINDOW_SECONDS", 86400),
  },

  workers: {
    outboxPollMs: int("OUTBOX_POLL_MS", 1000),
    outboxBatchSize: int("OUTBOX_BATCH_SIZE", 50),
    outboxMaxRetry: int("OUTBOX_MAX_RETRY", 5),
    expiryCronMs: int("EXPIRY_CRON_MS", 60 * 1000),
    reconciliationMs: int("RECONCILIATION_MS", 10 * 60 * 1000),
  },

  auth: {
    adminApiKey: optional("ADMIN_API_KEY", ""),
    internalApiKey: optional("INTERNAL_API_KEY", ""),
    // 身份簽名的時間窗（防重放）
    signatureWindowSeconds: int("SIGNATURE_WINDOW_SECONDS", 300),
  },

  // §13.5: 三把金鑰**必須分開**，單鑰洩漏不全損
  signer: {
    withdrawKey: optional("WITHDRAW_SIGNER_KEY", ""),
    attestationKey: optional("ATTESTATION_SIGNER_KEY", ""),
    settlementKey: optional("SETTLEMENT_POSTER_KEY", ""),
    // Macaroon HMAC 根密鑰（與 ECDSA 附署不同用途）
    macaroonRootKey: optional("MACAROON_ROOT_KEY", ""),
  },
};

/**
 * 啟動時驗證 — 依進程角色檢查所需設定是否齊全
 * @param {string} role - 'api' | 'signer' | 'worker' | 'indexer'
 */
function validate(role) {
  const missing = [];

  if (!process.env.DATABASE_URL) missing.push("DATABASE_URL");
  if (!process.env.REDIS_URL) missing.push("REDIS_URL");

  if (role === "api" || role === "signer") {
    if (!config.signer.macaroonRootKey) missing.push("MACAROON_ROOT_KEY");
    if (!config.signer.attestationKey) missing.push("ATTESTATION_SIGNER_KEY");
    if (!config.signer.withdrawKey) missing.push("WITHDRAW_SIGNER_KEY");
    if (!config.chain.contracts.vault) missing.push("VAULT_ADDRESS");
  }

  if (role === "worker" || role === "indexer") {
    if (!config.chain.rpcUrl) missing.push("RPC_URL");
    if (!config.chain.contracts.vault) missing.push("VAULT_ADDRESS");
  }

  if (missing.length > 0) {
    throw new Error(
      `[${role}] 啟動失敗，缺少環境變數: ${missing.join(", ")}\n` +
        `請參考 .env.example 補齊後重新啟動。`
    );
  }

  // §12.1 約束 2: 生產環境三把金鑰不得相同
  if (config.isProduction) {
    const keys = [
      config.signer.withdrawKey,
      config.signer.attestationKey,
      config.signer.settlementKey,
    ].filter(Boolean);
    if (new Set(keys).size !== keys.length) {
      throw new Error(
        "生產環境三把簽名金鑰必須各自獨立（§13.5 約束 1）：" +
          "單鑰洩漏不得導致全部權限失守。"
      );
    }
  }

  // Macaroon TTL 不得超過鏈上安全常數
  if (config.macaroon.defaultTtlSeconds > config.macaroon.maxTtlSeconds) {
    throw new Error(
      `MACAROON_DEFAULT_TTL (${config.macaroon.defaultTtlSeconds}) ` +
        `不得大於 MACAROON_MAX_TTL (${config.macaroon.maxTtlSeconds})`
    );
  }
}

module.exports = { config, validate };
