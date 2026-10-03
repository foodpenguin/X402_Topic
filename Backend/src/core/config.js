// src/core/config.js
// 統一環境設定與啟動時驗證（v3）
//
// 原則: 缺少關鍵設定時**啟動即失敗**，而非執行到一半才炸。
// 鏈與合約設定優先取自部署 manifest（foundry/deployments/<chainId>.json，TASK-SC-09），
// 避免手動抄寫地址造成新舊部署混用（TASK-OPS-02）。

"use strict";

require("dotenv").config({ quiet: true });

const fs = require("fs");
const path = require("path");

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

function list(name) {
  return optional(name, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 讀取部署 manifest；未設定時回傳 null（改用個別環境變數） */
function loadManifest() {
  const p = optional("DEPLOYMENT_MANIFEST", "");
  if (!p) return null;
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw new Error(`DEPLOYMENT_MANIFEST 指向的檔案不存在: ${abs}`);
  const m = JSON.parse(fs.readFileSync(abs, "utf8"));
  for (const k of ["chainId", "deployBlock", "contracts", "protocolVersion"]) {
    if (m[k] === undefined) throw new Error(`部署 manifest 缺少欄位: ${k}`);
  }
  if (m.protocolVersion !== "v3") throw new Error(`不支援的部署版本: ${m.protocolVersion}（需要 v3）`);
  return m;
}

const NODE_ENV = optional("NODE_ENV", "development");
const isProduction = NODE_ENV === "production";
const manifest = loadManifest();

const chainId = manifest ? Number(manifest.chainId) : int("CHAIN_ID", 84532); // 預設 Base Sepolia（D7）
if (manifest && process.env.CHAIN_ID && Number(process.env.CHAIN_ID) !== chainId) {
  throw new Error(`CHAIN_ID (${process.env.CHAIN_ID}) 與部署 manifest 的 chainId (${chainId}) 不一致`);
}

const contracts = manifest
  ? {
      vault: manifest.contracts.vault,
      registry: manifest.contracts.registry,
      dispute: manifest.contracts.dispute,
      exitManager: manifest.contracts.exitManager,
      usdc: manifest.contracts.usdc,
    }
  : {
      vault: optional("VAULT_ADDRESS", ""),
      registry: optional("REGISTRY_ADDRESS", ""),
      dispute: optional("DISPUTE_ADDRESS", ""),
      exitManager: optional("EXIT_MANAGER_ADDRESS", ""),
      usdc: optional("USDC_ADDRESS", ""),
    };

const config = {
  env: NODE_ENV,
  isProduction,

  server: {
    port: int("PORT", 3001), // Gateway 3001、Next.js 3000（前端 B3）
    publicUrl: optional("PUBLIC_URL", "http://localhost:3001"),
    corsOrigins: list("CORS_ORIGINS"), // 明確來源白名單；空 = 不允許跨來源
    // 可信代理層數或 CIDR（express trust proxy）；未設定時不信任任何 X-Forwarded-For
    trustProxy: optional("TRUST_PROXY", ""),
    // 各路由限流上限的倍數（預設 1）。壓力或整合測試可調高；不影響限流機制本身
    rateLimitMultiplier: int("RATE_LIMIT_MULTIPLIER", 1),
  },

  chain: {
    chainId,
    rpcUrl: optional("RPC_URL", ""),
    rpcCacheMs: int("RPC_CACHE_MS", 250),
    get caip2() {
      return `eip155:${this.chainId}`;
    },
    contracts,
    // manifest 的部署區塊；未使用 manifest 時必須以 INDEXER_START_BLOCK 明確指定（TASK-IX-05）
    deployBlock: manifest ? Number(manifest.deployBlock) : null,
    protocolVersion: "v3",
    usdcDecimals: 6,
  },

  macaroon: {
    maxTtlSeconds: int("MACAROON_MAX_TTL", 3600), // 不得大於鏈上 Vault.MAX_MACAROON_TTL
    defaultTtlSeconds: int("MACAROON_DEFAULT_TTL", 600),
    minTtlSeconds: 60,
    prepareTtlSeconds: int("MACAROON_PREPARE_TTL", 120), // PREPARED 逾時未簽發即取消
    reportGraceSeconds: int("REPORT_GRACE_SECONDS", 900), // 規格 v3 §2
    // D6: 供應商曝險上限 = 質押 × 倍數（Gateway 風控，不是鏈上保證）
    providerExposureMultiplier: int("PROVIDER_EXPOSURE_MULTIPLIER", 10),
  },

  settlement: {
    intervalMs: int("SETTLEMENT_INTERVAL_MS", 60 * 60 * 1000), // 每小時（D19）
    // 單筆交易的項目數上限。實測每筆約 78k gas（forge test_gas_batchSizes），50 筆約 3.9M。
    batchSize: int("SETTLEMENT_BATCH_SIZE", 50),
    maxBatchesPerRun: int("SETTLEMENT_MAX_BATCHES_PER_RUN", 40),
    txTimeoutMs: int("SETTLEMENT_TX_TIMEOUT_MS", 120000),
    // 交易已結案但項目仍停在 SENDING 超過此時間，且鏈上確認無紀錄時，放回佇列（例如該區塊被重組）
    stuckSweepMs: int("SETTLEMENT_STUCK_SWEEP_MS", 120000),
  },

  withdraw: {
    proofTtlSeconds: int("WITHDRAW_PROOF_TTL", 3600),
    minAmount: BigInt(optional("WITHDRAW_MIN_AMOUNT", "1000000")),
    reclaimMarginSeconds: int("WITHDRAW_RECLAIM_MARGIN", 300),
    alertSingleAmount: BigInt(optional("WITHDRAW_ALERT_SINGLE", "10000000000")),
    alertWindowAmount: BigInt(optional("WITHDRAW_ALERT_WINDOW", "100000000000")),
    alertWindowSeconds: int("WITHDRAW_ALERT_WINDOW_SECONDS", 86400),
  },

  indexer: {
    // "safe"（預設，D20）｜"finalized"｜"latest"（僅限明確指定；不會自動降級）
    finality: optional("INDEXER_FINALITY", "safe"),
    pollMs: int("INDEXER_POLL_MS", 3000),
    maxRange: int("INDEXER_MAX_RANGE", 2000),
    startBlock: process.env.INDEXER_START_BLOCK ? int("INDEXER_START_BLOCK", 0) : null,
    maxAttempts: int("INDEXER_MAX_ATTEMPTS", 5),
    reorgWindow: int("INDEXER_REORG_WINDOW", 256), // 保留最近 N 個區塊 hash 供重組偵測
    lagTolerance: int("INDEXER_LAG_TOLERANCE", 5), // appliedBlock 落後 safeBlock 幾個區塊內仍算 synced
    // Indexer 進度超過此時間沒有更新，或最近一輪失敗，即視為停滯：停止簽發與出金。
    // 停滯期間看不到鏈上的 Exit、出金與結算，繼續簽發會讓供應商承擔沒有擔保的圈存。
    staleMs: int("INDEXER_STALE_MS", 60000),
  },

  workers: {
    outboxPollMs: int("OUTBOX_POLL_MS", 500),
    outboxBatchSize: int("OUTBOX_BATCH_SIZE", 50),
    outboxLeaseMs: int("OUTBOX_LEASE_MS", 30000),
    outboxMaxRetry: int("OUTBOX_MAX_RETRY", 8),
    expiryCronMs: int("EXPIRY_CRON_MS", 60 * 1000),
    reclaimCronMs: int("RECLAIM_CRON_MS", 60 * 1000),
    reconciliationMs: int("RECONCILIATION_MS", 10 * 60 * 1000),
    exitChallengerMs: int("EXIT_CHALLENGER_MS", 30 * 1000),
  },

  auth: {
    adminApiKey: optional("ADMIN_API_KEY", ""),
    signatureWindowSeconds: int("SIGNATURE_WINDOW_SECONDS", 300),
  },

  // 三把金鑰必須分開（TASK-BE-13）：
  //   withdrawKey     簽 WithdrawProof
  //   attestationKey  圈存附署與結算附署
  //   senderKey       付 gas 送出結算與 Exit 挑戰交易；**沒有任何鏈上特權**
  signer: {
    withdrawKey: optional("WITHDRAW_SIGNER_KEY", ""),
    attestationKey: optional("ATTESTATION_SIGNER_KEY", ""),
    senderKey: optional("SETTLEMENT_POSTER_KEY", ""),
  },

  manifest,
};

/**
 * 啟動時驗證 — 依進程角色檢查所需設定是否齊全
 * @param {'api'|'worker'|'indexer'|'script'} role
 */
function validate(role) {
  const missing = [];

  if (!process.env.DATABASE_URL) missing.push("DATABASE_URL");
  if (!process.env.REDIS_URL) missing.push("REDIS_URL");
  if (!config.chain.rpcUrl) missing.push("RPC_URL");
  for (const [k, v] of Object.entries(config.chain.contracts)) {
    if (!v) missing.push(`${k} 合約地址（DEPLOYMENT_MANIFEST 或對應環境變數）`);
  }

  if (role === "api") {
    if (!config.signer.attestationKey) missing.push("ATTESTATION_SIGNER_KEY");
    if (!config.signer.withdrawKey) missing.push("WITHDRAW_SIGNER_KEY");
  }
  if (role === "worker") {
    if (!config.signer.senderKey) missing.push("SETTLEMENT_POSTER_KEY");
    if (!config.signer.attestationKey) missing.push("ATTESTATION_SIGNER_KEY");
  }
  if (role === "indexer") {
    if (config.chain.deployBlock === null && config.indexer.startBlock === null) {
      missing.push("INDEXER_START_BLOCK（未使用 DEPLOYMENT_MANIFEST 時必填；不會自動從最新區塊開始）");
    }
  }

  if (missing.length > 0) {
    throw new Error(`[${role}] 啟動失敗，缺少設定: ${missing.join(", ")}\n請參考 .env.example 補齊後重新啟動。`);
  }

  if (!["safe", "finalized", "latest"].includes(config.indexer.finality)) {
    throw new Error(`INDEXER_FINALITY 必須是 safe、finalized 或 latest: ${config.indexer.finality}`);
  }
  if (config.isProduction && config.indexer.finality === "latest") {
    throw new Error("生產環境不得使用 INDEXER_FINALITY=latest（D20）");
  }

  // 金鑰不得共用（任何環境；單鑰洩漏不得導致全部權限失守）
  const keys = [config.signer.withdrawKey, config.signer.attestationKey, config.signer.senderKey].filter(Boolean);
  if (new Set(keys.map((k) => k.toLowerCase())).size !== keys.length) {
    throw new Error("WITHDRAW_SIGNER_KEY、ATTESTATION_SIGNER_KEY、SETTLEMENT_POSTER_KEY 必須各自不同");
  }

  if (config.macaroon.defaultTtlSeconds > config.macaroon.maxTtlSeconds) {
    throw new Error(
      `MACAROON_DEFAULT_TTL (${config.macaroon.defaultTtlSeconds}) 不得大於 MACAROON_MAX_TTL (${config.macaroon.maxTtlSeconds})`
    );
  }
}

module.exports = { config, validate };
