// src/core/config.js
// 統一環境設定與啟動時驗證（v3）
//
// 原則: 缺少關鍵設定時**啟動即失敗**，而非執行到一半才炸。
// 鏈與合約設定優先取自部署 manifest（foundry/deployments/<chainId>.json），
// 避免手動抄寫地址造成新舊部署混用。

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
 *   來源鏈的 SourceRouter 是每條來源鏈各自的設定（舊格式 SOURCE_ROUTER_MANIFEST；新格式
 *   CROSSCHAIN_SOURCE_<chainId>_ROUTER_MANIFEST），由 crosschainSources.js 讀取與核對。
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

const sameAddr = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const { parseSources, missingFor: sourcesMissingFor, dexOf } = require("./crosschainSources");

const NODE_ENV = optional("NODE_ENV", "development");
const isProduction = NODE_ENV === "production";
const manifest = loadManifest();
const xManifest = loadCrossChainManifest(manifest);
const depositRouterManifest = loadRouterManifest("DEPOSIT_ROUTER_MANIFEST", "depositRouter", ["vault"]);
if (depositRouterManifest) {
  if (!manifest) throw new Error("DEPOSIT_ROUTER_MANIFEST 需要同時設定 DEPLOYMENT_MANIFEST");
  if (Number(depositRouterManifest.chainId) !== Number(manifest.chainId)) {
    throw new Error(`DepositRouter manifest 的 chainId (${depositRouterManifest.chainId}) 與部署 manifest (${manifest.chainId}) 不一致`);
  }
  if (!sameAddr(depositRouterManifest.vault, manifest.contracts.vault) || !sameAddr(depositRouterManifest.usdc, manifest.contracts.usdc)) {
    throw new Error("DepositRouter manifest 的 Vault／USDC 與部署 manifest 不同：該 Router 屬於另一個部署");
  }
}
const gaslessEnabled = optional("GASLESS_ENABLED", "false") === "true";

const chainId = manifest ? Number(manifest.chainId) : int("CHAIN_ID", 84532); // 預設 Base Sepolia
if (manifest && process.env.CHAIN_ID && Number(process.env.CHAIN_ID) !== chainId) {
  throw new Error(`CHAIN_ID (${process.env.CHAIN_ID}) 與部署 manifest 的 chainId (${chainId}) 不一致`);
}

// 跨鏈入金的來源鏈清單（規格 v3 §12.10）：舊的單一來源設定對應成只有一條的清單
const { sources: xSources, legacy: xSourcesLegacy } = parseSources({ env: process.env, xManifest, destinationChainId: chainId });

// 目標鏈的 RPC 端點，依序嘗試：RPC_URL 是主要端點，RPC_URL_FALLBACKS 是逗號分隔的備援。
// 單一供應商的免費額度用盡會讓 Indexer 停住並連帶暫停資金操作（實測 Infura 429 → indexerHealth
// 的 blocksFundOps = true，簽發與出金一起停），所以備援端點是可用性的一部分，不是選配。
//
// 備援刻意放在另一個變數而不是讓 RPC_URL 收逗號清單：examples/ 與 sdk/ 的參考實作會把
// process.env.RPC_URL 原樣交給 ethers.JsonRpcProvider，清單會讓它們直接壞掉。
const rpcUrls = [...new Set([optional("RPC_URL", ""), ...list("RPC_URL_FALLBACKS")].filter(Boolean))];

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
    rpcUrls, // 依序嘗試的完整清單（主要 + 備援）；實際連線用這個
    rpcUrl: rpcUrls[0] || "", // 主要端點；既有呼叫端與啟動檢查沿用
    rpcCacheMs: int("RPC_CACHE_MS", 250),
    // 單一 HTTP 請求內合併的 JSON-RPC 呼叫數上限（ethers 的 batchMaxCount）。
    // 有流量限制的公開 RPC 在節流時會讓整批請求失敗且無法逐筆重試；設為 1 時每個呼叫各自送出，遇 429 由 ethers 自動退避重試。
    rpcBatchMax: int("RPC_BATCH_MAX_COUNT", 100),
    // 單一 JSON-RPC 請求的網路逾時。ethers 的預設是 300 秒：節流時會讓任何會讀鏈的 HTTP 請求
    // 一起卡住（實測 GET /v1/meta 超過 60 秒不回，而同時 GET /v1/providers 正常）。
    rpcTimeoutMs: int("RPC_TIMEOUT_MS", 15000),
    // 有多個端點時，區塊掃描每一輪固定用同一個端點；該端點在一輪中出 RPC 錯誤（逾時、節流、額度用盡、
    // 回傳 null 區塊）就冷卻這麼久，期間改用下一個端點，冷卻結束回到主要端點（src/chain/scanEndpoints.js）。
    rpcScanCooldownMs: int("RPC_SCAN_COOLDOWN_MS", 60000),
    // 一次鏈上唯讀呼叫的總時間上限（含 ethers 內部的退避重試）。超過即視為「未知」回傳 null，
    // 由呼叫端依 fail-closed 原則停止資金動作，而不是讓請求無限等待。
    readTimeoutMs: int("CHAIN_READ_TIMEOUT_MS", 20000),
    // API 路由（GET /v1/health、GET /v1/meta）內的鏈上探測上限。這兩個端點的用途是回報狀態，
    // 讀不到時回報 down／null 就夠，不值得讓呼叫端等上面那個較長的上限。
    statusReadTimeoutMs: int("CHAIN_STATUS_READ_TIMEOUT_MS", 2000),
    get caip2() {
      return `eip155:${this.chainId}`;
    },
    contracts,
    // manifest 的部署區塊；未使用 manifest 時必須以 INDEXER_START_BLOCK 明確指定
    deployBlock: manifest ? Number(manifest.deployBlock) : null,
    // manifest 記錄的後端 ABI 檔雜湊；舊 manifest 沒有此欄位時為 null，不核對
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
    // 供應商曝險上限 = 質押 × 倍數（Gateway 風控，不是鏈上保證）
    providerExposureMultiplier: int("PROVIDER_EXPOSURE_MULTIPLIER", 10),
    // 委託憑證（支出委託；規格 v3 §5.1）：預設 TTL 沿用 defaultTtlSeconds（600 秒），上限 900 秒。
    // 自主路徑沒有人工簽名的延遲，較短的 TTL 只降低「簽了沒用到」的圈存與額度占用（對雙重入侵幾乎沒有效果，見該節）。
    delegatedMaxTtlSeconds: int("MACAROON_DELEGATED_MAX_TTL", 900),
  },

  // 支出委託與代理政策（規格 v3 §5.1）
  mandate: {
    // 回報 0 的憑證占用額度的比例（openZeroReport / totalCap）超過這個值時，簽發當下發告警（同一份委託依告警節流）。暫定 50%
    zeroReportAlertRatio: Number(optional("MANDATE_ZERO_REPORT_ALERT_RATIO", "0.5")),
    // 登記與撤銷的代送（Gateway 付 gas，手續費 0；比照 x402 exact）：每個 UTC 日各自的全體筆數預算、授權的最短剩餘有效時間
    relay: {
      enabled: optional("MANDATE_RELAY_ENABLED", process.env.GASLESS_RELAYER_KEY || process.env.SETTLEMENT_POSTER_KEY ? "true" : "false") === "true",
      dailyTxBudget: int("MANDATE_RELAY_DAILY_TX_BUDGET", 500),
      minValiditySeconds: int("MANDATE_RELAY_MIN_VALIDITY_SECONDS", 60),
    },
  },

  // 代理服務（agent-service）從同一台主機的 loopback 呼叫 Gateway，所有租戶落在同一個 `ip:127.0.0.1` 桶。
  // loopbackIpFactor：只有「來源是 loopback 而且沒有 proxy 標頭」的請求，IP 桶的上限乘上這個倍數，其餘來源完全不變。
  // 預設 1（關閉）：判斷依賴「前面的反向代理一定會加上 X-Forwarded-For／Forwarded／CF-Connecting-IP」，
  // 沒有加這些標頭的代理（例如 nginx 只寫 proxy_pass、SSH 或 TCP 轉送）會讓所有外部請求都被當成本機。
  // 只在確認前面只有 Cloudflare Tunnel（或其他一定帶這些標頭的代理）時才設定（建議 20）。開啟後：
  // 所以不給任何外部來源特權（與「無須許可」不衝突）：TRUST_PROXY=loopback 時外部請求的 req.ip 是真實的用戶端 IP；
  // 經 Cloudflare Tunnel 轉進來的請求一定帶 X-Forwarded-For／CF-Connecting-IP，即使 req.ip 是 127.0.0.1 也不套用倍數。
  // 真正限制濫用的是驗簽後以簽名者（每份委託一把委派金鑰）為鍵的桶與 Gateway 政策的每小時簽發張數，不是 IP 桶。
  // 代理服務若搬到別台主機，要改用服務之間的認證，不能改成信任某個來源 IP。
  agent: {
    loopbackIpFactor: int("AGENT_LOOPBACK_IP_FACTOR", 1),
  },

  settlement: {
    intervalMs: int("SETTLEMENT_INTERVAL_MS", 60 * 60 * 1000), // 每小時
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

  // 告警：level "alert" 的事件另外 POST 到這個網址；同一類每 throttleSeconds 秒最多一次。未設定時只寫日誌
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
    // "safe"（預設）｜"finalized"｜"latest"（僅限明確指定；不會自動降級）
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
    // 委託已用額度與鏈上 mandateSpent 的對帳（mandateReconciler；規格 v3 §5.1）
    mandateReconcilerMs: int("MANDATE_RECONCILER_MS", 5 * 60 * 1000),
    exitChallengerMs: int("EXIT_CHALLENGER_MS", 30 * 1000),
    // 讀取各供應商公開的付款設定（providerProbe：端點網域根目錄或端點路徑底下的 /.well-known/settle402，是否接受支出委託）。
    // allowPrivate 只給測試：允許端點解析到本機或內網位址（預設拒絕，避免 Gateway 被當成打內網的跳板）
    providerProbe: {
      intervalMs: int("PROVIDER_PROBE_MS", 30 * 60 * 1000),
      timeoutMs: int("PROVIDER_PROBE_TIMEOUT_MS", 5000),
      allowPrivate: optional("PROVIDER_PROBE_ALLOW_PRIVATE", "false") === "true",
    },
    // 行程啟動後多久跑各個 worker 的第一輪（之後依各自的間隔）。不等滿一個間隔：每小時的結算在重啟後要先處理累積的項目
    firstRunDelayMs: int("WORKER_FIRST_RUN_DELAY_MS", 5000),
  },

  auth: {
    adminApiKey: optional("ADMIN_API_KEY", ""),
    signatureWindowSeconds: int("SIGNATURE_WINDOW_SECONDS", 300),
  },

  // 三把金鑰必須分開：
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
    // 來源鏈清單（規格 v3 §12.10；格式見 crosschainSources.js）。每條各自的 RPC、USDC、確認數、起始區塊、getLogs 範圍、
    // 瀏覽器、SourceRouter 與代送 gas 上限。來源鏈的燒毀達到該鏈的確認數後 Solver 才墊付，來源鏈重組的風險由 Solver 承擔。
    // 起始區塊必須明確指定（與 Indexer 相同的原則）；較早的入金可用 POST /crosschain/deposits 以交易雜湊登記
    sources: xSources,
    legacySourceConfig: xSourcesLegacy,
    // deprecated：第一條來源鏈（只為尚未改寫的呼叫端保留；新程式一律依 chainId 取 sources 中的那一條）
    source: xSources[0] || null,
    // 來源鏈 RPC 單一請求的逾時：一條來源鏈的節點沒有回應時，不讓它把同一輪的其他來源鏈拖住太久
    sourceRpcTimeoutMs: int("CROSSCHAIN_SOURCE_RPC_TIMEOUT_MS", 30000),
    // 來源鏈 RPC 在啟動時無法核對（例如節點暫時無法連線）時，之後每隔這麼久重試一次核對；核對通過前不使用該來源鏈
    sourceVerifyRetryMs: int("CROSSCHAIN_SOURCE_VERIFY_RETRY_MS", 30000),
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
    // 來源鏈的 SourceRouter 在 crosschain.sources[i].router。deprecated：第一個有 Router 的來源鏈
    source: (xSources.find((s) => s.router) || {}).router || null,
  },

  // Gasless（規格 v3 §13）：使用者只簽名，由代送者付 gas 送出交易。代送者沒有任何鏈上特權，
  // 也不能更改簽名涵蓋的條件（受益人、手續費、跨鏈參數都綁在 EIP-3009 的 nonce 裡）。
  //   入金、跨鏈燒毀：手續費從金額中扣除（使用者簽名同意），付給送出交易的地址。
  //   出金：Gateway 免費代送既有的 WithdrawProof（Vault.*WithdrawFor；款項只付給帳戶本人）。
  gasless: {
    enabled: gaslessEnabled,
    deposit: gaslessEnabled && !!depositRouterManifest,
    burn: gaslessEnabled && xSources.some((s) => s.router),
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
    // 全部帳戶合計、每個 UTC 日免費代送出金的次數上限（Gateway 的 gas 預算）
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
    // 代送出金時 Vault 只接受晚於區塊時間不超過 RELAY_CONSENT_MAX_SKEW（300 秒，合約常數）的同意。
    // 區塊時間可能落後伺服器時鐘，所以 Gateway 再留 60 秒的安全邊際：代送請求的時間戳不得晚於伺服器時間 + 240 秒。
    // 啟動時 verifyDeployment 會比對 Vault 的值（有這個常數的部署）。
    relayConsentMaxSkewSeconds: 300,
    relayConsentSafetySeconds: 60,
  },

  // x402 標準 `exact` scheme 的 facilitator：驗證使用者對 USDC 的 EIP-3009 TransferWithAuthorization，
  // 由 Gateway 的代送者送出 transferWithAuthorization 並付 gas，款項直接從付款人轉給收款方（payTo），不經過 Vault。
  // 代送者沒有任何 Vault 角色；與 Gasless 共用代送者金鑰與 gaslessRelayer 的送出流程（RelayRequest.kind = EXACT）。
  // Gateway 不收手續費（gas 由 Gateway 負擔），所以以單筆金額上下限、限流與每日筆數預算限制濫用。
  x402: {
    exact: {
      enabled: optional("X402_EXACT_ENABLED", "false") === "true",
      minAmount: BigInt(optional("X402_EXACT_MIN_AMOUNT", "1000")), // 0.001 USDC
      maxAmount: BigInt(optional("X402_EXACT_MAX_AMOUNT", "100000000")), // 100 USDC
      // 全部付款人合計，每個 UTC 日由 Gateway 付 gas 送出的筆數上限
      dailyTxBudget: int("X402_EXACT_DAILY_TX_BUDGET", 2000),
      // 授權的 validBefore 至少要比鏈上時間晚這麼久，代送者才有時間送出
      minValiditySeconds: int("X402_EXACT_MIN_VALIDITY_SECONDS", 15),
      // POST /x402/settle 等待交易確認的上限；逾時回 settlement_pending（已廣播）或 settlement_queued（尚未廣播），
      // 請求本身仍在佇列中（交易可能稍後確認）；同一份授權再呼叫 settle 回 duplicate_settlement（一份授權只換一次交付）
      settleWaitMs: int("X402_EXACT_SETTLE_WAIT_MS", 20000),
    },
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
// 結算批次的上限：每筆最壞情況的 gas 與 calldata 長度，以及低於 Base 單筆交易上限、留出餘裕的交易上限
const SETTLEMENT_ITEM_MAX_GAS = 137000;
const SETTLEMENT_ITEM_MAX_BYTES = 1000;
const SETTLEMENT_TX_MAX_GAS = 14000000;
const SETTLEMENT_TX_MAX_BYTES = 100000;

function validate(role) {
  const missing = [];

  if (!process.env.DATABASE_URL) missing.push("DATABASE_URL");
  if (!process.env.REDIS_URL) missing.push("REDIS_URL");
  if (config.chain.rpcUrls.length === 0) missing.push("RPC_URL");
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
    // 清單層級的一致性（chainId／domain 重複、等於目標鏈等）在解析時已檢查；這裡檢查各角色的必填設定
    const xMissing = sourcesMissingFor(config.crosschain.sources, role);
    if (xMissing.length > 0) throw new Error(`[${role}] 跨鏈已啟用（CROSSCHAIN_MANIFEST），缺少設定: ${xMissing.join(", ")}`);
  }

  if (!["safe", "finalized", "latest"].includes(config.indexer.finality)) {
    throw new Error(`INDEXER_FINALITY 必須是 safe、finalized 或 latest: ${config.indexer.finality}`);
  }
  if (config.isProduction && config.indexer.finality === "latest") {
    throw new Error("生產環境不得使用 INDEXER_FINALITY=latest");
  }

  if (config.gasless.enabled) {
    const g = config.gasless;
    if (g.depositMinFee < 0n || g.burnMinFee < 0n || g.minAmount <= 0n) throw new Error("GASLESS_*_MIN_FEE 與 GASLESS_MIN_AMOUNT 必須為非負整數");
    if (g.maxAmount > 9223372036854775807n) throw new Error("GASLESS_MAX_AMOUNT 超出資料庫可表示的範圍");
    if (!config.signer.senderKey && !g.relayerKey) throw new Error("Gasless 代送需要 GASLESS_RELAYER_KEY 或 SETTLEMENT_POSTER_KEY（手續費的收款人就是代送者地址）");
    if (!(g.maxGasPriceGwei >= 0) || !(g.sourceMaxGasPriceGwei >= 0)) throw new Error("GASLESS_*_MAX_GAS_PRICE_GWEI 必須為非負數");
  }
  if (config.x402.exact.enabled) {
    const x = config.x402.exact;
    if (!config.signer.senderKey && !config.gasless.relayerKey) throw new Error("X402_EXACT_ENABLED 需要 GASLESS_RELAYER_KEY 或 SETTLEMENT_POSTER_KEY（代送者付 gas）");
    if (x.minAmount <= 0n || x.maxAmount < x.minAmount) throw new Error("X402_EXACT_MIN_AMOUNT 必須大於 0，且不大於 X402_EXACT_MAX_AMOUNT");
    if (x.maxAmount > 9223372036854775807n) throw new Error("X402_EXACT_MAX_AMOUNT 超出資料庫可表示的範圍");
    if (!(x.dailyTxBudget >= 1) || !(x.settleWaitMs >= 0) || !(x.minValiditySeconds >= 0)) throw new Error("X402_EXACT_* 的數值設定錯誤");
  }
  if (!(config.macaroon.delegatedMaxTtlSeconds >= config.macaroon.minTtlSeconds) || config.macaroon.delegatedMaxTtlSeconds > config.macaroon.maxTtlSeconds) {
    throw new Error("MACAROON_DELEGATED_MAX_TTL 必須介於最短 TTL 與 MACAROON_MAX_TTL 之間");
  }
  if (!(config.mandate.zeroReportAlertRatio >= 0) || !(config.agent.loopbackIpFactor >= 1)) {
    throw new Error("MANDATE_ZERO_REPORT_ALERT_RATIO 必須為非負數，AGENT_LOOPBACK_IP_FACTOR 至少為 1");
  }
  if (config.mandate.relay.enabled) {
    if (!config.signer.senderKey && !config.gasless.relayerKey) throw new Error("MANDATE_RELAY_ENABLED 需要 GASLESS_RELAYER_KEY 或 SETTLEMENT_POSTER_KEY（代送者付 gas）");
    if (!(config.mandate.relay.dailyTxBudget >= 1) || !(config.mandate.relay.minValiditySeconds >= 0)) throw new Error("MANDATE_RELAY_* 的數值設定錯誤");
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

  // 結算批次不得超過單筆交易的上限：Base 的單筆交易 gas 上限 16,777,216、交易池約 128 KiB。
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

  // 代送出金的簽名窗口：Gateway 對代送請求另以 RELAY_CONSENT_MAX_SKEW − 60 秒為未來時間的上限，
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
