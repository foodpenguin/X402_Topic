// src/config.js
// 設定：全部來自環境變數，啟動時一次檢查完；不合理的值直接拋錯，不靜默採用預設。
//
// 監聽位址固定是 127.0.0.1（不可設定）：對外一律經 Cloudflare Tunnel，
// 且埠在作業系統臨時埠範圍（49152–65535）之外。

"use strict";

const { ethers } = require("ethers");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** 預設監聽埠：不與 Gateway API 3001、前端 3000、供應商 4021／4022、Postgres 25432、Redis 26379（測試 15432／16379）衝突 */
const DEFAULT_PORT = 4040;
const DEFAULT_CHAIN_ID = 84532;

function parseOrigin(name, value, { allowPath = false } = {}) {
  if (!value) throw new Error(`${name} 未設定`);
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} 不是合法的網址：${value}`);
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname))) {
    throw new Error(`${name} 必須是 https（只有 localhost／127.0.0.1 可以用 http）：${value}`);
  }
  if (u.username || u.password) throw new Error(`${name} 不可含帳號密碼`);
  if (u.hash) throw new Error(`${name} 不可含 fragment`);
  if (!allowPath && (u.pathname !== "/" || u.search)) throw new Error(`${name} 只能是 origin（不含路徑與查詢）：${value}`);
  return u;
}

function intEnv(env, name, def, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} 必須是整數：${raw}`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${name} 必須介於 ${min} 與 ${max}：${raw}`);
  return n;
}

function boolEnv(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`${name} 必須是 true 或 false：${raw}`);
}

function addressEnv(env, name, required) {
  const raw = env[name];
  if (!raw) {
    if (required) throw new Error(`${name} 未設定`);
    return "";
  }
  if (!ethers.isAddress(raw)) throw new Error(`${name} 不是合法的位址：${raw}`);
  return ethers.getAddress(raw);
}

/**
 * @param {Record<string,string|undefined>} env
 * @param {{ requireDatabase?: boolean, requirePayments?: boolean }} [opts]
 *   requirePayments：付款層（GATEWAY_URL、RPC_URL、VAULT_ADDRESS、REGISTRY_ADDRESS、MASTER_KEY_FILE）必填；
 *   main() 一律要求，單元測試可以不給（只測身分層）。
 */
function loadConfig(env = process.env, opts = {}) {
  const base = parseOrigin("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL);
  const publicBaseUrl = base.origin; // 沒有結尾斜線

  const resource = parseOrigin("MCP_RESOURCE_URL", env.MCP_RESOURCE_URL || `${publicBaseUrl}/mcp`, { allowPath: true });
  if (resource.origin !== publicBaseUrl) throw new Error("MCP_RESOURCE_URL 必須與 PUBLIC_BASE_URL 同一個 origin");
  if (resource.search) throw new Error("MCP_RESOURCE_URL 不可含查詢");
  if (resource.pathname === "/") throw new Error("MCP_RESOURCE_URL 必須含路徑（預設 /mcp）");
  const mcpResourceUrl = env.MCP_RESOURCE_URL || `${publicBaseUrl}/mcp`; // 原樣保存：metadata 的 resource 要完全等於它

  const consoleOriginUrl = parseOrigin("CONSOLE_ORIGIN", env.CONSOLE_ORIGIN);
  const authorize = parseOrigin("CONSOLE_AUTHORIZE_URL", env.CONSOLE_AUTHORIZE_URL, { allowPath: true });
  if (authorize.origin !== consoleOriginUrl.origin) throw new Error("CONSOLE_AUTHORIZE_URL 必須與 CONSOLE_ORIGIN 同一個 origin");
  if (authorize.search) throw new Error("CONSOLE_AUTHORIZE_URL 不可含查詢（服務會自己附上 request 參數）");

  const databaseUrl = env.DATABASE_URL || "";
  if (opts.requireDatabase && !databaseUrl) throw new Error("DATABASE_URL 未設定");

  const chainId = intEnv(env, "CHAIN_ID", DEFAULT_CHAIN_ID);

  // ---- 付款層 ----
  const req = !!opts.requirePayments;
  const gatewayUrl = env.GATEWAY_URL ? parseOrigin("GATEWAY_URL", env.GATEWAY_URL, { allowPath: true }).href.replace(/\/$/, "") : "";
  if (req && !gatewayUrl) throw new Error("GATEWAY_URL 未設定（Gateway 的 API 位址，含 /v1）");
  let rpcUrl = "";
  if (env.RPC_URL) {
    let u;
    try {
      u = new URL(env.RPC_URL);
    } catch {
      throw new Error("RPC_URL 不是合法的網址");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("RPC_URL 必須是 http(s)");
    rpcUrl = env.RPC_URL;
  } else if (req) throw new Error("RPC_URL 未設定（唯讀 RPC，讀 Registry 與 Vault）");
  const vaultAddress = addressEnv(env, "VAULT_ADDRESS", req);
  const registryAddress = addressEnv(env, "REGISTRY_ADDRESS", req);
  const masterKeyFile = (env.MASTER_KEY_FILE || "").trim();
  if (req && !masterKeyFile) throw new Error("MASTER_KEY_FILE 未設定：沒有主金鑰，服務不啟動");
  const approvalUrl = parseOrigin("CONSOLE_APPROVAL_URL", env.CONSOLE_APPROVAL_URL || `${consoleOriginUrl.origin}/approvals`, { allowPath: true });
  if (approvalUrl.origin !== consoleOriginUrl.origin) throw new Error("CONSOLE_APPROVAL_URL 必須與 CONSOLE_ORIGIN 同一個 origin");
  if (approvalUrl.search) throw new Error("CONSOLE_APPROVAL_URL 不可含查詢（服務會自己附上 id 參數）");

  const clientIpHeader = (env.CLIENT_IP_HEADER || "").trim().toLowerCase();

  return Object.freeze({
    host: "127.0.0.1",
    port: intEnv(env, "PORT", DEFAULT_PORT, { max: 49151 }),
    publicBaseUrl,
    issuer: publicBaseUrl,
    mcpResourceUrl,
    mcpPath: resource.pathname,
    consoleOrigin: consoleOriginUrl.origin,
    consoleHost: consoleOriginUrl.host,
    consoleAuthorizeUrl: authorize.href,
    chainId,
    databaseUrl,
    gatewayUrl,
    rpcUrl,
    vaultAddress,
    registryAddress,
    masterKeyFile,
    consoleApprovalUrl: approvalUrl.href,

    // 付款層的參數
    payments: Object.freeze({
      requestTtlSeconds: intEnv(env, "PENDING_REQUEST_TTL_SECONDS", 15 * 60, { min: 60, max: 3600 }), // 待簽請求有效期，預設 15 分鐘
      approvalWaitSeconds: intEnv(env, "APPROVAL_WAIT_SECONDS", 90, { min: 0, max: 180 }), // paid_call 在同一個 POST 內最多等待擁有者簽名的秒數
      keepAliveSeconds: intEnv(env, "SSE_KEEPALIVE_SECONDS", 20, { min: 1, max: 60 }), // 回應串流上的保活間隔，必須遠低於 Cloudflare 的 125 秒
      deviceLockSeconds: intEnv(env, "DEVICE_LOCK_SECONDS", 300, { min: 30, max: 1800 }), // 裝置鎖定到 prepare 完成的期限（含餘裕）
      deliverWindowSeconds: intEnv(env, "DELIVER_WINDOW_SECONDS", 600, { min: 60, max: 1800 }), // 憑證簽發後，交付 SessionKey 的期限
      maxActivePerFamily: intEnv(env, "MAX_PENDING_PER_FAMILY", 3), // 防疲勞轟炸
      maxActivePerOwner: intEnv(env, "MAX_PENDING_PER_OWNER", 10),
      maxCreatedPerFamilyPerHour: intEnv(env, "MAX_CREATED_PER_FAMILY_PER_HOUR", 20),
      maxCreatedPerOwnerPerHour: intEnv(env, "MAX_CREATED_PER_OWNER_PER_HOUR", 30),
      callTimeoutMs: intEnv(env, "CALL_TIMEOUT_MS", 60_000, { min: 1000, max: 120_000 }), // 對供應商的單次呼叫（持鎖的最長時間）
      resultRetentionSeconds: intEnv(env, "RESULT_RETENTION_SECONDS", 2 * 3600, { min: 3600 }), // 結果至少保存 1 小時
      terminalRetentionSeconds: intEnv(env, "REQUEST_RETENTION_SECONDS", 7 * 24 * 3600), // 已結束的請求（不含內容）保留多久才整列刪除
      sessionKeyGraceSeconds: intEnv(env, "SESSION_KEY_GRACE_SECONDS", 900), // 會話金鑰在 expiresAt 加上這個寬限後銷毀（與 Gateway 的 REPORT_GRACE_SECONDS 預設相同）
      maxResultChars: intEnv(env, "MAX_RESULT_CHARS", 100_000, { max: 140_000 }), // 單一工具結果的字元上限（claude.ai 約 150,000）
      gatewayBalanceTtlMs: intEnv(env, "GATEWAY_BALANCE_TTL_MS", 5_000, { max: 60_000 }),
      gatewayMetaTtlMs: intEnv(env, "GATEWAY_META_TTL_MS", 60_000),
      providerCacheTtlMs: intEnv(env, "PROVIDER_CACHE_TTL_MS", 60_000, { min: 0, max: 300_000 }), // Gateway 供應商清單與商家資料的讀取快取（list_providers、get_provider）
      walletUsdcTtlMs: intEnv(env, "WALLET_USDC_TTL_MS", 15_000, { min: 0, max: 120_000 }), // 擁有者錢包的 USDC 餘額（鏈上 balanceOf）的快取；讀取失敗另有 5 秒的短暫記憶，RPC 異常時不會每次呼叫都重打
      lockPoolMax: intEnv(env, "LOCK_POOL_MAX", 20, { max: 100 }), // advisory lock 專用連線池：全服務同時在途的「最外層」持鎖呼叫數上限（巢狀的鎖共用外層連線，不另占；每個在途的付費呼叫占 1 條，最長 CALL_TIMEOUT_MS，宜留餘裕給 open:/adopt: 等短鎖）
      quoteRatePerMinute: intEnv(env, "QUOTE_RATE_PER_MINUTE", 30), // 每個家族每分鐘的探測次數（會對供應商端點發請求）
      providerGatewayRatePerMinute: intEnv(env, "PROVIDER_GATEWAY_RATE_PER_MINUTE", 20, { min: 1, max: 600 }), // 全服務（所有家族加總）每分鐘對 Gateway 的供應商讀取次數，清單與詳細頁各自計數、只計快取未命中的；Gateway 對同一個來源每種各 30 次，這裡要明顯更低
      allowHttpProviders: boolEnv(env, "ALLOW_HTTP_PROVIDERS", false), // 允許連往 http（非 https）的供應商端點；正式環境應維持 false
      // 預算政策（USDC 最小單位）：由程式強制，Claude 無法調高
      maxPricePerCall: BigInt(intEnv(env, "MAX_PRICE_PER_CALL", 1_000_000)),
      maxCapPerSession: BigInt(intEnv(env, "MAX_CAP_PER_SESSION", 5_000_000)),
      callsPerSession: intEnv(env, "CALLS_PER_SESSION", 10, { max: 1000 }),
      minProviderStake: BigInt(intEnv(env, "MIN_PROVIDER_STAKE", 0, { min: 0 })),
      maxExactAmount: BigInt(intEnv(env, "MAX_EXACT_AMOUNT", 1_000_000)),
      // 支出委託與自主付款
      delegatedTtlSeconds: intEnv(env, "DELEGATED_TTL_SECONDS", 600, { min: 60, max: 900 }), // 委派簽名的憑證有效期（Gateway 上限 900；自主路徑沒有人工簽名的延遲，所以比人工核准的憑證有效期短）
      mandateCacheTtlMs: intEnv(env, "MANDATE_CACHE_TTL_MS", 5_000, { min: 0, max: 30_000 }), // Gateway 的委託與政策讀取快取（上限 30 秒；緊急停用在這段時間內傳到沿用中的會話，新憑證由 Gateway 立即拒絕）
      mandateRegisterGraceSeconds: intEnv(env, "MANDATE_REGISTER_GRACE_SECONDS", 900, { min: 0, max: 3600 }), // registerBy 之後再等多久才把「從沒登記」的金鑰退役（Indexer 看到鏈上登記要時間）
    }),

    // 有效期（秒）
    siweNonceTtlSeconds: intEnv(env, "SIWE_NONCE_TTL_SECONDS", 600),
    siweMaxMessageAgeSeconds: intEnv(env, "SIWE_MAX_MESSAGE_AGE_SECONDS", 600),
    consoleSessionTtlSeconds: intEnv(env, "CONSOLE_SESSION_TTL_SECONDS", 7200),
    authRequestTtlSeconds: intEnv(env, "AUTH_REQUEST_TTL_SECONDS", 600),
    authCodeTtlSeconds: intEnv(env, "AUTH_CODE_TTL_SECONDS", 300),
    accessTokenTtlSeconds: intEnv(env, "ACCESS_TOKEN_TTL_SECONDS", 3600),
    refreshTokenTtlSeconds: intEnv(env, "REFRESH_TOKEN_TTL_SECONDS", 30 * 24 * 3600),

    // 動態註冊的客戶端總數上限（DCR 不需要登入，靠限流與這個上限避免資料表被灌爆；沒在用的會定期清掉）
    maxClients: intEnv(env, "MAX_CLIENTS", 10_000),
    // 註冊後從沒兌換過授權碼的客戶端，超過這個秒數就清掉（DCR 不需登入，攻擊者註冊的客戶端不會有人兌換；
    // 合法的客戶端在註冊後幾分鐘內就會完成授權）。預設 24 小時
    unusedClientTtlSeconds: intEnv(env, "UNUSED_CLIENT_TTL_SECONDS", 24 * 3600, { min: 600 }),

    // 反向代理（Cloudflare Tunnel）後面的真實用戶端 IP 來自哪個標頭，例如 cf-connecting-ip；
    // 只有連線來自 loopback（本機的 cloudflared）時才採用，空字串表示不採用
    clientIpHeader,

    // IP 限流：{ windowMs, max }。claude.ai 的請求全部從 Anthropic 的出口 IP 來，所以 token 端點的上限要寬
    rateLimits: Object.freeze({
      register: Object.freeze({ windowMs: 10 * 60_000, max: intEnv(env, "RATE_LIMIT_REGISTER_MAX", 60) }),
      authorize: Object.freeze({ windowMs: 10 * 60_000, max: intEnv(env, "RATE_LIMIT_AUTHORIZE_MAX", 120) }),
      token: Object.freeze({ windowMs: 60_000, max: intEnv(env, "RATE_LIMIT_TOKEN_MAX", 300) }),
      revoke: Object.freeze({ windowMs: 60_000, max: intEnv(env, "RATE_LIMIT_REVOKE_MAX", 120) }),
      siwe: Object.freeze({ windowMs: 10 * 60_000, max: intEnv(env, "RATE_LIMIT_SIWE_MAX", 60) }),
      // 主控台的待簽請求 API：已登入的擁有者每分鐘的呼叫數（以擁有者位址為鍵）
      approvals: Object.freeze({ windowMs: 60_000, max: intEnv(env, "RATE_LIMIT_APPROVALS_MAX", 240) }),
    }),
  });
}

module.exports = { loadConfig, DEFAULT_PORT, DEFAULT_CHAIN_ID };
