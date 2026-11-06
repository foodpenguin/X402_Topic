// src/core/config.js
// 統一環境設定與啟動時驗證（v3）
//
// 原則: 缺少關鍵設定時**啟動即失敗**，而非執行到一半才炸。
// 鏈與合約設定優先取自部署 manifest（foundry/deployments/<chainId>.json，TASK-SC-09），
// 避免手動抄寫地址造成新舊部署混用（TASK-OPS-02）。

"use strict";

// X402_ENV_FILE：要載入的 env 檔（預設 .env）。設為 "none" 時不載入任何檔案 ——
// 整合測試以此確保只使用自己設定的環境變數，不受開發者本機 .env 影響。
if (process.env.X402_ENV_FILE !== "none") {
  require("dotenv").config({ quiet: true, path: process.env.X402_ENV_FILE || ".env" });
}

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

/**
 * 跨鏈入金的部署 manifest（foundry/deployments/<chainId>.crosschain.json，由 script/DeploySolver.s.sol 產生）。
 * 未設定 CROSSCHAIN_MANIFEST 時跨鏈功能停用，回傳 null。
 */
function loadCrossChainManifest(core) {
  const p = optional("CROSSCHAIN_MANIFEST", "");
  if (!p) return null;
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw new Error(`CROSSCHAIN_MANIFEST 指向的檔案不存在: ${abs}`);
  const m = JSON.parse(fs.readFileSync(abs, "utf8"));
  for (const k of ["chainId", "deployBlock", "contracts", "source", "localDomain"]) {
    if (m[k] === undefined) throw new Error(`跨鏈 manifest 缺少欄位: ${k}`);
  }
  if (!core) throw new Error("CROSSCHAIN_MANIFEST 需要同時設定 DEPLOYMENT_MANIFEST");
  if (Number(m.chainId) !== Number(core.chainId)) {
    throw new Error(`跨鏈 manifest 的 chainId (${m.chainId}) 與部署 manifest (${core.chainId}) 不一致`);
  }
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  if (!same(m.contracts.vault, core.contracts.vault) || !same(m.contracts.usdc, core.contracts.usdc)) {
    throw new Error("跨鏈 manifest 的 Vault／USDC 與部署 manifest 不同：Solver 合約屬於另一個部署");
  }
  return m;
}

/**
 * 入金周邊合約的 manifest（foundry/script/DeployRouters.s.sol 產生；規格 v3 §13、§14）。
 *   DEPOSIT_ROUTER_MANIFEST  目標鏈的 DepositRouter（<chainId>.deposit-router.json）
 *   SOURCE_ROUTER_MANIFEST   來源鏈的 SourceRouter（<來源 chainId>.source-router.json；需要跨鏈已啟用）
 * 未設定即停用對應功能。位址與核心／跨鏈 manifest 不一致時啟動即失敗。
 */
function loadRouterManifest(envName, key, required) {
  const p = optional(envName, "");
  if (!p) return null;
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw new Error(`${envName} 指向的檔案不存在: ${abs}`);
  const m = JSON.parse(fs.readFileSync(abs, "utf8"));
  for (const k of ["chainId", "deployBlock", key, "usdc", ...required]) {
    if (m[k] === undefined) throw new Error(`${envName} 缺少欄位: ${k}`);
  }
  return m;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const sameAddr = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
/** manifest 的 Uniswap 區塊；未部署 Zap（swapRouter 為零位址）時為 null */
function dexOf(m) {
  if (!m || !m.swapRouter || sameAddr(m.swapRouter, ZERO_ADDRESS)) return null;
  const has = (a) => a && !sameAddr(a, ZERO_ADDRESS);
  return {
    swapRouter: m.swapRouter,
    weth: m.weth,
    quoter: has(m.quoter) ? m.quoter : "",
    testToken: has(m.testToken) ? m.testToken : "",
    mock: !!m.mockDex,
  };
}

const NODE_ENV = optional("NODE_ENV", "development");
const isProduction = NODE_ENV === "production";
const manifest = loadManifest();
const xManifest = loadCrossChainManifest(manifest);
const depositRouterManifest = loadRouterManifest("DEPOSIT_ROUTER_MANIFEST", "depositRouter", ["vault"]);
const sourceRouterManifest = loadRouterManifest("SOURCE_ROUTER_MANIFEST", "sourceRouter", ["tokenMessenger", "destinationDomain", "destinationSolver"]);
if (depositRouterManifest) {
  if (!manifest) throw new Error("DEPOSIT_ROUTER_MANIFEST 需要同時設定 DEPLOYMENT_MANIFEST");
  if (Number(depositRouterManifest.chainId) !== Number(manifest.chainId)) {
    throw new Error(`DepositRouter manifest 的 chainId (${depositRouterManifest.chainId}) 與部署 manifest (${manifest.chainId}) 不一致`);
  }
  if (!sameAddr(depositRouterManifest.vault, manifest.contracts.vault) || !sameAddr(depositRouterManifest.usdc, manifest.contracts.usdc)) {
    throw new Error("DepositRouter manifest 的 Vault／USDC 與部署 manifest 不同：該 Router 屬於另一個部署");
  }
}
if (sourceRouterManifest) {
  if (!xManifest) throw new Error("SOURCE_ROUTER_MANIFEST 需要同時設定 CROSSCHAIN_MANIFEST");
  if (!sameAddr(sourceRouterManifest.destinationSolver, xManifest.contracts.solver)) {
    throw new Error("SourceRouter manifest 的 destinationSolver 不是跨鏈 manifest 的 Solver 合約：該 Router 屬於另一個部署");
  }
  if (Number(sourceRouterManifest.destinationDomain) !== Number(xManifest.localDomain)) {
    throw new Error("SourceRouter manifest 的 destinationDomain 與跨鏈 manifest 的 localDomain 不同");
  }
  if (!sameAddr(sourceRouterManifest.tokenMessenger, xManifest.source.tokenMessenger)) {
    throw new Error("SourceRouter manifest 的 TokenMessenger 與跨鏈 manifest 的來源 TokenMessenger 不同");
  }
}
const gaslessEnabled = optional("GASLESS_ENABLED", "false") === "true";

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
    // 單一 HTTP 請求內合併的 JSON-RPC 呼叫數上限（ethers 的 batchMaxCount）。
    // 有流量限制的公開 RPC 在節流時會讓整批請求失敗且無法逐筆重試；設為 1 時每個呼叫各自送出，遇 429 由 ethers 自動退避重試。
    rpcBatchMax: int("RPC_BATCH_MAX_COUNT", 100),
    get caip2() {
      return `eip155:${this.chainId}`;
    },
    contracts,
    // manifest 的部署區塊；未使用 manifest 時必須以 INDEXER_START_BLOCK 明確指定（TASK-IX-05）
    deployBlock: manifest ? Number(manifest.deployBlock) : null,
    // manifest 記錄的後端 ABI 檔雜湊（FIX_PLAN CP-8）；舊 manifest 沒有此欄位時為 null，不核對
    abiVersion: manifest && manifest.abiVersion && manifest.abiVersion !== "unrecorded" ? manifest.abiVersion : null,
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
    // 單筆交易的項目數上限。EXP-3 實測每筆 87k（同一對帳戶）～137k gas（各不相同）、calldata 約 1 KB；
    // 50 筆約 4.4M～6.9M gas、50 KB。啟動時檢查不超過單筆交易的 gas 與大小上限（見 validate）。
    batchSize: int("SETTLEMENT_BATCH_SIZE", 50),
    maxBatchesPerRun: int("SETTLEMENT_MAX_BATCHES_PER_RUN", 40),
    // 上鏈後執行失敗的批次（src/workers/revertTracker.js）：同一張憑證在這段時間內第二次出現在失敗的批次中就視為可疑，
    // 之後與其他憑證分開、以一半的大小送出；單獨送出仍失敗時暫停自動重送（每次加倍，最多 8 倍）並告警
    revertWindowMs: int("SETTLEMENT_REVERT_WINDOW_MS", 3 * 60 * 60 * 1000),
    revertHoldMs: int("SETTLEMENT_REVERT_HOLD_MS", 2 * 60 * 60 * 1000),
    txTimeoutMs: int("SETTLEMENT_TX_TIMEOUT_MS", 120000),
    // 在途交易的重送、加價、放棄與「被取代」的判定（規格 v3 §17；與供應商 SDK、Gasless 代送共用 sdk/common/txpool.js）
    // 最後一個版本建立後這麼久仍未上鏈：以同一個 nonce、以簽過的最高版本為基準提高手續費（每次至少 +feeBumpPercent%，不超過第一版的 maxFeeMultiplier 倍）
    feeBumpAfterMs: int("SETTLEMENT_FEE_BUMP_AFTER_MS", 10 * 60 * 1000),
    feeBumpPercent: int("SETTLEMENT_FEE_BUMP_PERCENT", 20),
    maxFeeMultiplier: int("SETTLEMENT_MAX_FEE_MULTIPLIER", 5),
    rebroadcastMs: int("SETTLEMENT_REBROADCAST_MS", 15000), // 同一個版本兩次廣播至少相隔這麼久
    replacedGraceMs: int("SETTLEMENT_REPLACED_GRACE_MS", 30000), // nonce 已被用掉、沒有收據時，等這麼久再查一次收據才判定 DROPPED
    // 放棄（標為 DROPPED、項目放回佇列）：nonce 未用、相隔 absentRecheckMs 的兩次檢查所有版本都不在交易池，
    // 而且節點連續明確拒絕 maxRejections 次，或項目中最早的結算期限只剩 abandonMarginSeconds 以內
    maxRejections: int("SETTLEMENT_MAX_REJECTIONS", 5),
    abandonMarginSeconds: int("SETTLEMENT_ABANDON_MARGIN_SECONDS", 900),
    absentRecheckMs: int("SETTLEMENT_ABSENT_RECHECK_MS", 30000),
    // 交易已結案但項目仍停在 SENDING 超過此時間，且鏈上確認無紀錄時，放回佇列（例如該區塊被重組）
    stuckSweepMs: int("SETTLEMENT_STUCK_SWEEP_MS", 120000),
  },

  // 告警（FIX_PLAN BP-6）：level "alert" 的事件另外 POST 到這個網址；同一類每 throttleSeconds 秒最多一次。未設定時只寫日誌
  alerts: {
    webhookUrl: optional("ALERT_WEBHOOK_URL", "") || null,
    throttleSeconds: int("ALERT_THROTTLE_SECONDS", 300),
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
    // 到期與回收掃描每頁的列數（以游標往後掃，見 expiryCron／reclaimCron）
    scanBatchSize: int("WORKER_SCAN_BATCH_SIZE", 200),
    reconciliationMs: int("RECONCILIATION_MS", 10 * 60 * 1000),
    exitChallengerMs: int("EXIT_CHALLENGER_MS", 30 * 1000),
    // 行程啟動後多久跑各個 worker 的第一輪（之後依各自的間隔）。不等滿一個間隔：每小時的結算在重啟後要先處理累積的項目
    firstRunDelayMs: int("WORKER_FIRST_RUN_DELAY_MS", 5000),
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

  // 跨鏈入金（規格 v3 §12）：Circle CCTP V2 ＋ 白名單 Solver 墊付。未設定 CROSSCHAIN_MANIFEST 時停用。
  // 本模組不需要任何 Vault 角色；入帳一律經由 Vault.depositFor，帳本仍只由 Vault 的 Deposit 事件入帳。
  crosschain: {
    enabled: !!xManifest,
    solver: xManifest ? xManifest.contracts.solver : "",
    messageTransmitter: xManifest ? xManifest.contracts.messageTransmitter : "",
    tokenMessenger: xManifest ? xManifest.contracts.tokenMessenger : "",
    localDomain: xManifest ? Number(xManifest.localDomain) : null,
    deployBlock: xManifest ? Number(xManifest.deployBlock) : null,
    mockCctp: xManifest ? !!xManifest.mockCctp : false,
    source: {
      chainId: int("CROSSCHAIN_SOURCE_CHAIN_ID", 11155111), // Ethereum Sepolia
      name: optional("CROSSCHAIN_SOURCE_NAME", "Ethereum Sepolia"),
      domain: xManifest ? Number(xManifest.source.domain) : null,
      tokenMessenger: xManifest ? xManifest.source.tokenMessenger : "",
      usdc: optional("CROSSCHAIN_SOURCE_USDC", ""),
      rpcUrl: optional("CROSSCHAIN_SOURCE_RPC_URL", ""),
      // 來源鏈的燒毀達到此確認數後 Solver 才墊付。來源鏈重組的風險由 Solver 承擔。
      confirmations: int("CROSSCHAIN_SOURCE_CONFIRMATIONS", 2),
      // 起始區塊必須明確指定（與 Indexer 相同的原則）；較早的入金可用 POST /crosschain/deposits 以交易雜湊登記
      startBlock: process.env.CROSSCHAIN_SOURCE_START_BLOCK ? int("CROSSCHAIN_SOURCE_START_BLOCK", 0) : null,
      maxRange: int("CROSSCHAIN_SOURCE_MAX_RANGE", 2000),
      explorerUrl: optional("CROSSCHAIN_SOURCE_EXPLORER", "https://sepolia.etherscan.io"),
    },
    // Circle 證明服務（Iris）。測試網為 sandbox；主網為 https://iris-api.circle.com
    attestationApi: optional("CCTP_ATTESTATION_API", "https://iris-api-sandbox.circle.com"),
    attestationTimeoutMs: int("CCTP_ATTESTATION_TIMEOUT_MS", 10000),
    // 快速轉帳（finality threshold 1000）的費率查不到時使用的預設值（bps）
    fastFeeBpsFallback: int("CCTP_FAST_FEE_BPS", 1),
    fastFinalityThreshold: 1000,
    standardFinalityThreshold: 2000,
    // 參考 Solver（選填）。未設定時不墊付，入金一律走標準路徑（Circle 證明後直接入帳）。
    solverKey: optional("SOLVER_KEY", ""),
    bot: {
      minAmount: BigInt(optional("SOLVER_MIN_AMOUNT", "100000")), // 0.1 USDC
      maxAmount: BigInt(optional("SOLVER_MAX_AMOUNT", "100000000")), // 單筆上限 100 USDC
      maxPending: BigInt(optional("SOLVER_MAX_PENDING", "500000000")), // 已墊付未報銷的總額上限
      // 超過此時間仍無法墊付（流動性不足等）就放棄，改等標準路徑
      giveUpSeconds: int("SOLVER_GIVE_UP_SECONDS", 600),
      // 是否也墊付快速轉帳（finality threshold <= 1000）。預設不墊付：Circle 的證明數十秒內就會出來
      frontFastTransfers: optional("SOLVER_FRONT_FAST_TRANSFERS", "false") === "true",
    },
    watcherPollMs: int("CROSSCHAIN_WATCHER_POLL_MS", 4000),
    botPollMs: int("CROSSCHAIN_BOT_POLL_MS", 3000),
    relayerPollMs: int("CROSSCHAIN_RELAYER_POLL_MS", 5000),
    // Gateway 代送 settle 的最低金額（未墊付的入金）。未達者由使用者自行送出；避免替灰塵金額付 gas
    relayMinAmount: BigInt(optional("CROSSCHAIN_RELAY_MIN_AMOUNT", "10000")), // 0.01 USDC
    // settle 無法送出時的重試間隔：次數 × base，上限 max
    relayRetryBaseMs: int("CROSSCHAIN_RELAY_RETRY_BASE_MS", 20000),
    relayRetryMaxMs: int("CROSSCHAIN_RELAY_RETRY_MAX_MS", 600000),
    txTimeoutMs: int("CROSSCHAIN_TX_TIMEOUT_MS", 120000),
    manifest: xManifest,
  },

  // 入金周邊合約（規格 v3 §13、§14）。兩者都不持有任何 Vault 角色、不可升級、沒有 owner。
  routers: {
    deposit: depositRouterManifest
      ? { address: depositRouterManifest.depositRouter, deployBlock: Number(depositRouterManifest.deployBlock), dex: dexOf(depositRouterManifest) }
      : null,
    source: sourceRouterManifest
      ? {
          address: sourceRouterManifest.sourceRouter,
          chainId: Number(sourceRouterManifest.chainId),
          usdc: sourceRouterManifest.usdc,
          deployBlock: Number(sourceRouterManifest.deployBlock),
          dex: dexOf(sourceRouterManifest),
        }
      : null,
  },

  // Gasless（規格 v3 §13）：使用者只簽名，由代送者付 gas 送出交易。代送者沒有任何鏈上特權，
  // 也不能更改簽名涵蓋的條件（受益人、手續費、跨鏈參數都綁在 EIP-3009 的 nonce 裡）。
  //   入金、跨鏈燒毀：手續費從金額中扣除（使用者簽名同意），付給送出交易的地址。
  //   出金：Gateway 免費代送既有的 WithdrawProof（Vault.*WithdrawFor；款項只付給帳戶本人）。
  gasless: {
    enabled: gaslessEnabled,
    deposit: gaslessEnabled && !!depositRouterManifest,
    burn: gaslessEnabled && !!sourceRouterManifest,
    withdraw: gaslessEnabled && optional("GASLESS_WITHDRAW_ENABLED", "true") === "true",
    depositMinFee: BigInt(optional("GASLESS_DEPOSIT_MIN_FEE", "10000")), // 0.01 USDC
    burnMinFee: BigInt(optional("GASLESS_BURN_MIN_FEE", "50000")), // 0.05 USDC（來源鏈的 gas 較貴）
    minAmount: BigInt(optional("GASLESS_MIN_AMOUNT", "100000")), // 扣除手續費後至少 0.1 USDC
    maxAmount: BigInt(optional("GASLESS_MAX_AMOUNT", "100000000000")), // 單筆上限 100,000 USDC
    // 授權的 validBefore 至少要比現在晚這麼久，代送者才有時間送出並確認
    minValiditySeconds: int("GASLESS_MIN_VALIDITY_SECONDS", 120),
    // 每個帳戶同時排隊中的代送上限，與每 24 小時免費代送出金的次數上限
    maxPendingPerAccount: int("GASLESS_MAX_PENDING_PER_ACCOUNT", 3),
    withdrawDailyLimit: int("GASLESS_WITHDRAW_DAILY_LIMIT", 5),
    // 代送者金鑰（只付 gas、收取簽名指定的手續費；沒有鏈上特權）。
    //   relayerKey        目標鏈；未設定時與結算共用 SETTLEMENT_POSTER_KEY（同一個 nonce 序列，彼此會互相等待）
    //   sourceRelayerKey  來源鏈（需要來源鏈的原生代幣）；未設定時使用目標鏈代送者的同一個地址
    relayerKey: optional("GASLESS_RELAYER_KEY", ""),
    sourceRelayerKey: optional("GASLESS_SOURCE_RELAYER_KEY", ""),
    // gas 價格高於上限時暫不送出（請求留在佇列，授權過期即結案）。0 = 不限制。單位 gwei
    maxGasPriceGwei: Number(optional("GASLESS_MAX_GAS_PRICE_GWEI", "0")),
    sourceMaxGasPriceGwei: Number(optional("GASLESS_SOURCE_MAX_GAS_PRICE_GWEI", "0")),
    // 全部帳戶合計、每 24 小時免費代送出金的次數上限（Gateway 的 gas 預算）
    withdrawGlobalDailyLimit: int("GASLESS_WITHDRAW_GLOBAL_DAILY_LIMIT", 1000),
    // 已廣播但還沒有收據的交易（規格 v3 §17；代送不加價）：每隔這麼久原樣重播一次；
    // 代送者的 nonce 已被用掉、沒有收據時，等 replacedGraceMs 再查一次收據才判定被取代；
    // 放棄：nonce 未用、相隔 absentRecheckMs 的兩次檢查都不在交易池，而且連續明確拒絕 maxRejections 次或授權只剩 abandonMarginSeconds
    rebroadcastMs: int("GASLESS_REBROADCAST_MS", 15000),
    replacedGraceMs: int("GASLESS_REPLACED_GRACE_MS", 30000),
    maxRejections: int("GASLESS_MAX_REJECTIONS", 5),
    abandonMarginSeconds: int("GASLESS_ABANDON_MARGIN_SECONDS", 60),
    absentRecheckMs: int("GASLESS_ABSENT_RECHECK_MS", 30000),
    pollMs: int("GASLESS_POLL_MS", 3000),
    txTimeoutMs: int("GASLESS_TX_TIMEOUT_MS", 120000),
    retryBaseMs: int("GASLESS_RETRY_BASE_MS", 15000),
    maxAttempts: int("GASLESS_MAX_ATTEMPTS", 3),
    // 授權已被使用但找不到 Router 的事件時，隔這麼久再查一次仍沒有才判定為使用者自行取消（公開 RPC 的節點可能落後）
    cancelConfirmMs: int("GASLESS_CANCEL_CONFIRM_MS", 30000),
    // 代送出金時 Vault 只接受晚於區塊時間不超過 RELAY_CONSENT_MAX_SKEW（300 秒，合約常數；FIX_PLAN C-7）的同意。
    // 區塊時間可能落後伺服器時鐘，所以 Gateway 再留 60 秒的安全邊際：代送請求的時間戳不得晚於伺服器時間 + 240 秒（審查 R-5）。
    // 啟動時 verifyDeployment 會比對 Vault 的值（有這個常數的部署）。
    relayConsentMaxSkewSeconds: 300,
    relayConsentSafetySeconds: 60,
  },

  // 原子化 Zap（規格 v3 §14）：Uniswap v3 換成 USDC 後入金（同鏈）或燒毀（跨鏈），單筆交易完成。
  // 交易由使用者自己送出；Gateway 只提供報價（QuoterV2 的 eth_call），不經手資金。
  zap: {
    feeTiers: list("ZAP_FEE_TIERS").length > 0 ? list("ZAP_FEE_TIERS").map((s) => Number.parseInt(s, 10)) : [500, 3000, 100, 10000],
    defaultSlippageBps: int("ZAP_DEFAULT_SLIPPAGE_BPS", 50),
    maxSlippageBps: int("ZAP_MAX_SLIPPAGE_BPS", 1000),
    deadlineSeconds: int("ZAP_DEADLINE_SECONDS", 600),
  },

  manifest,
};

/**
 * 啟動時驗證 — 依進程角色檢查所需設定是否齊全
 * @param {'api'|'worker'|'indexer'|'script'} role
 */
// 結算批次的上限（N-3）：每筆最壞情況的 gas 與 calldata 長度，以及低於 Base 單筆交易上限、留出餘裕的交易上限
const SETTLEMENT_ITEM_MAX_GAS = 137000;
const SETTLEMENT_ITEM_MAX_BYTES = 1000;
const SETTLEMENT_TX_MAX_GAS = 14000000;
const SETTLEMENT_TX_MAX_BYTES = 100000;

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

  if (config.crosschain.enabled) {
    const x = config.crosschain;
    const xMissing = [];
    if (!x.source.rpcUrl) xMissing.push("CROSSCHAIN_SOURCE_RPC_URL");
    if (!x.source.usdc) xMissing.push("CROSSCHAIN_SOURCE_USDC");
    if (role === "worker" && x.source.startBlock === null) {
      xMissing.push("CROSSCHAIN_SOURCE_START_BLOCK（不會自動從最新區塊開始）");
    }
    if (xMissing.length > 0) throw new Error(`[${role}] 跨鏈已啟用（CROSSCHAIN_MANIFEST），缺少設定: ${xMissing.join(", ")}`);
    if (x.source.chainId === config.chain.chainId) throw new Error("CROSSCHAIN_SOURCE_CHAIN_ID 不得與目標鏈相同");
    if (x.source.domain === x.localDomain) throw new Error("跨鏈 manifest 的來源 domain 與本鏈 domain 相同");
    if (x.source.confirmations < 1) throw new Error("CROSSCHAIN_SOURCE_CONFIRMATIONS 至少為 1");
  }

  if (!["safe", "finalized", "latest"].includes(config.indexer.finality)) {
    throw new Error(`INDEXER_FINALITY 必須是 safe、finalized 或 latest: ${config.indexer.finality}`);
  }
  if (config.isProduction && config.indexer.finality === "latest") {
    throw new Error("生產環境不得使用 INDEXER_FINALITY=latest（D20）");
  }

  if (config.routers.source && config.routers.source.chainId !== config.crosschain.source.chainId) {
    throw new Error(`SourceRouter manifest 的 chainId (${config.routers.source.chainId}) 與 CROSSCHAIN_SOURCE_CHAIN_ID (${config.crosschain.source.chainId}) 不一致`);
  }
  if (config.routers.source && config.crosschain.source.usdc && !sameAddr(config.routers.source.usdc, config.crosschain.source.usdc)) {
    throw new Error("SourceRouter manifest 的 USDC 與 CROSSCHAIN_SOURCE_USDC 不同");
  }
  if (config.gasless.enabled) {
    const g = config.gasless;
    if (g.depositMinFee < 0n || g.burnMinFee < 0n || g.minAmount <= 0n) throw new Error("GASLESS_*_MIN_FEE 與 GASLESS_MIN_AMOUNT 必須為非負整數");
    if (g.maxAmount > 9223372036854775807n) throw new Error("GASLESS_MAX_AMOUNT 超出資料庫可表示的範圍");
    if (!config.signer.senderKey && !g.relayerKey) throw new Error("Gasless 代送需要 GASLESS_RELAYER_KEY 或 SETTLEMENT_POSTER_KEY（手續費的收款人就是代送者地址）");
    if (!(g.maxGasPriceGwei >= 0) || !(g.sourceMaxGasPriceGwei >= 0)) throw new Error("GASLESS_*_MAX_GAS_PRICE_GWEI 必須為非負數");
  }
  if (config.zap.feeTiers.some((f) => !Number.isInteger(f) || f <= 0 || f >= 1000000)) throw new Error("ZAP_FEE_TIERS 格式錯誤");

  if (config.alerts.webhookUrl) {
    let u = null;
    try {
      u = new URL(config.alerts.webhookUrl);
    } catch {
      u = null;
    }
    const local = u && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
    if (!u || !(u.protocol === "https:" || (local && u.protocol === "http:"))) throw new Error("ALERT_WEBHOOK_URL 必須是 https 網址（本機可用 http）");
  }

  // 結算批次不得超過單筆交易的上限（FIX_PLAN N-3）：Base 的單筆交易 gas 上限 16,777,216、交易池約 128 KiB。
  // 以每筆最壞情況 137k gas、1 KB 估算，留出估算誤差：一批超過上限時整批送不出去，積壓的憑證會一路逼近結算期限
  const b = config.settlement.batchSize;
  if (!Number.isInteger(b) || b < 1) throw new Error("SETTLEMENT_BATCH_SIZE 至少為 1");
  if (b * SETTLEMENT_ITEM_MAX_GAS + 21000 > SETTLEMENT_TX_MAX_GAS || b * SETTLEMENT_ITEM_MAX_BYTES > SETTLEMENT_TX_MAX_BYTES) {
    const max = Math.min(Math.floor((SETTLEMENT_TX_MAX_GAS - 21000) / SETTLEMENT_ITEM_MAX_GAS), Math.floor(SETTLEMENT_TX_MAX_BYTES / SETTLEMENT_ITEM_MAX_BYTES));
    throw new Error(`SETTLEMENT_BATCH_SIZE (${b}) 超過單筆交易的 gas 或大小上限；最多 ${max}`);
  }

  // 替換交易至少要比被替換的版本高 10%（節點的 price bump；規格 v3 §17 規則 1）；上限至少要容得下一次替換
  if (!(config.settlement.feeBumpPercent >= 10)) throw new Error("SETTLEMENT_FEE_BUMP_PERCENT 至少為 10（節點要求替換交易至少 +10%）");
  if (!(config.settlement.maxFeeMultiplier >= 2)) throw new Error("SETTLEMENT_MAX_FEE_MULTIPLIER 至少為 2");
  if (!(config.settlement.maxRejections >= 1) || !(config.gasless.maxRejections >= 1)) throw new Error("SETTLEMENT_MAX_REJECTIONS、GASLESS_MAX_REJECTIONS 至少為 1");

  // 代送出金的簽名窗口（審查 R-5）：Gateway 對代送請求另以 RELAY_CONSENT_MAX_SKEW − 60 秒為未來時間的上限，
  // 所以較寬的 SIGNATURE_WINDOW_SECONDS 不會讓 Vault 拒絕代送；但不代送的請求與代送請求的容許值不同，啟動時提醒
  if (config.gasless.withdraw && config.auth.signatureWindowSeconds > config.gasless.relayConsentMaxSkewSeconds) {
    console.warn(
      JSON.stringify({
        level: "warn",
        component: "config",
        msg: `SIGNATURE_WINDOW_SECONDS (${config.auth.signatureWindowSeconds}) is larger than the Vault's RELAY_CONSENT_MAX_SKEW (${config.gasless.relayConsentMaxSkewSeconds}); relayed withdrawals still reject timestamps more than ${config.gasless.relayConsentMaxSkewSeconds - config.gasless.relayConsentSafetySeconds}s ahead`,
      })
    );
  }

  // 金鑰不得共用（任何環境；單鑰洩漏不得導致全部權限失守）
  const keys = [
    config.signer.withdrawKey,
    config.signer.attestationKey,
    config.signer.senderKey,
    config.crosschain.solverKey,
    config.gasless.relayerKey,
    config.gasless.sourceRelayerKey,
  ].filter(Boolean);
  if (new Set(keys.map((k) => k.toLowerCase())).size !== keys.length) {
    throw new Error("WITHDRAW_SIGNER_KEY、ATTESTATION_SIGNER_KEY、SETTLEMENT_POSTER_KEY、SOLVER_KEY、GASLESS_RELAYER_KEY、GASLESS_SOURCE_RELAYER_KEY 必須各自不同");
  }

  if (config.macaroon.defaultTtlSeconds > config.macaroon.maxTtlSeconds) {
    throw new Error(
      `MACAROON_DEFAULT_TTL (${config.macaroon.defaultTtlSeconds}) 不得大於 MACAROON_MAX_TTL (${config.macaroon.maxTtlSeconds})`
    );
  }
}

module.exports = { config, validate };
