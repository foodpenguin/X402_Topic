// examples/agent-mcp/config.js
// 啟動設定：環境變數、金鑰（keystore 或開發用的明文私鑰）、政策檔、代理的建立。
// 任何錯誤訊息都不含金鑰、密碼或完整的 RPC 網址（只顯示主機名）。

"use strict";

const fs = require("fs");
const { ethers } = require("ethers");
const { Agent } = require("../../sdk/agent");
const { parsePolicyText, toSdkPolicy, describeErrors } = require("./policy");
const { defaultStateDir } = require("./state");

/** 等待入帳與 MCP 客戶端的逾時：工具呼叫要在客戶端放棄之前回應（SDK 預設 180 秒，對 MCP 客戶端太長） */
const WAIT_TIMEOUT_MS = 45_000;

class ConfigError extends Error {}

/** 網址只留主機名（RPC 網址常含 API key） */
function hostOf(url) {
  try {
    return new URL(url).host || "(unknown host)";
  } catch {
    return "(invalid url)";
  }
}

function requireEnv(env, names) {
  const missing = names.filter((k) => !env[k]);
  if (missing.length) throw new ConfigError(`missing environment variables: ${missing.join(", ")}`);
}

function address(env, name) {
  if (!env[name] || !/^0x[0-9a-fA-F]{40}$/.test(env[name]) || !ethers.isAddress(env[name])) throw new ConfigError(`${name} must be an address (valid checksum)`);
  return ethers.getAddress(env[name]);
}

function httpUrl(env, name) {
  let u;
  try {
    u = new URL(env[name]);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(`${name} must be an http(s) URL`);
  return env[name];
}

/**
 * 環境變數 → 設定。只檢查格式，不連線。
 * @param {object} env
 * @param {{gateway?: boolean, policy?: boolean, key?: boolean, password?: boolean}} [need]
 *   gateway：要有 GATEWAY_URL（預設要；init 與 profile 只需要 RPC 與 Vault）
 *   policy：要有 AGENT_POLICY；key：要有金鑰（keystore 或 AGENT_KEY）；password：keystore 要有密碼（只讀地址時不需要）
 */
function loadConfig(env, need = {}) {
  requireEnv(env, ["RPC_URL", "VAULT", ...(need.gateway === false ? [] : ["GATEWAY_URL"])]);
  const cfg = {
    gatewayUrl: need.gateway === false ? null : httpUrl(env, "GATEWAY_URL").replace(/\/$/, ""),
    rpcUrl: httpUrl(env, "RPC_URL"),
    vault: address(env, "VAULT"),
    registry: env.REGISTRY ? address(env, "REGISTRY") : null,
    depositRouter: env.DEPOSIT_ROUTER ? address(env, "DEPOSIT_ROUTER") : null,
    rpcBatchMaxCount: Number(env.RPC_BATCH_MAX_COUNT || 1),
    production: env.NODE_ENV === "production",
    stateDir: env.AGENT_STATE_DIR || null,
    policyPath: env.AGENT_POLICY || null,
    keystorePath: env.AGENT_KEYSTORE || null,
    keystorePassword: env.AGENT_KEYSTORE_PASSWORD || null,
    plainKey: env.AGENT_KEY || null,
    source: null,
  };
  if (!Number.isInteger(cfg.rpcBatchMaxCount) || cfg.rpcBatchMaxCount < 1) throw new ConfigError("RPC_BATCH_MAX_COUNT must be a positive integer");

  if (need.policy) {
    if (!cfg.registry) throw new ConfigError("missing environment variables: REGISTRY");
    if (!cfg.policyPath) throw new ConfigError("missing environment variables: AGENT_POLICY");
  }
  if (need.key) {
    if (cfg.keystorePath && cfg.plainKey) throw new ConfigError("set either AGENT_KEYSTORE or AGENT_KEY, not both");
    if (!cfg.keystorePath && !cfg.plainKey) throw new ConfigError("missing key: set AGENT_KEYSTORE (recommended) with AGENT_KEYSTORE_PASSWORD, or AGENT_KEY for local development");
    if (cfg.plainKey && cfg.production) throw new ConfigError("AGENT_KEY (plaintext private key) is refused when NODE_ENV=production; use AGENT_KEYSTORE");
    if (cfg.keystorePath && need.password !== false && !cfg.keystorePassword) throw new ConfigError("missing environment variables: AGENT_KEYSTORE_PASSWORD");
  }
  return cfg;
}

/** gasless-burn 需要來源鏈的設定（欄位對應 SDK 的 deployment.source） */
function loadSourceConfig(env) {
  requireEnv(env, ["SOURCE_CHAIN_ID", "SOURCE_RPC_URL", "SOURCE_ROUTER", "SOURCE_USDC"]);
  const chainId = Number(env.SOURCE_CHAIN_ID);
  if (!Number.isInteger(chainId) || chainId <= 0) throw new ConfigError("SOURCE_CHAIN_ID must be a positive integer");
  return { chainId, rpcUrl: httpUrl(env, "SOURCE_RPC_URL"), router: address(env, "SOURCE_ROUTER"), usdc: address(env, "SOURCE_USDC") };
}

/** 來源鏈 USDC 的 EIP-712 domain：讀來源鏈自己的合約重建，並與 DOMAIN_SEPARATOR 核對（與 SDK 對目標鏈做的相同） */
async function resolveSourceDomain(src) {
  const rpc = new ethers.JsonRpcProvider(src.rpcUrl, undefined, { batchMaxCount: 1 });
  try {
    const net = await rpc.getNetwork().catch(() => {
      throw new ConfigError(`cannot reach the source chain RPC host ${hostOf(src.rpcUrl)}`);
    });
    if (Number(net.chainId) !== src.chainId) throw new ConfigError(`SOURCE_RPC_URL is chain ${net.chainId}, SOURCE_CHAIN_ID is ${src.chainId}`);
    const c = new ethers.Contract(src.usdc, ["function name() view returns (string)", "function version() view returns (string)", "function DOMAIN_SEPARATOR() view returns (bytes32)"], rpc);
    const [name, version, separator] = await Promise.all([c.name(), c.version(), c.DOMAIN_SEPARATOR()]);
    const domain = { name, version, chainId: src.chainId, verifyingContract: ethers.getAddress(src.usdc) };
    if (ethers.TypedDataEncoder.hashDomain(domain) !== separator) throw new ConfigError("cannot rebuild the source chain USDC EIP-712 domain");
    return { name, version };
  } finally {
    rpc.destroy();
  }
}

/** 只讀地址（keystore 的 JSON 內有明文的地址欄位，不需要密碼） */
async function readAddress(cfg) {
  if (cfg.keystorePath) {
    let json;
    try {
      json = JSON.parse(fs.readFileSync(cfg.keystorePath, "utf8"));
    } catch {
      throw new ConfigError("cannot read the keystore file");
    }
    if (!json || typeof json.address !== "string") throw new ConfigError("the keystore file has no address");
    return ethers.getAddress(json.address.startsWith("0x") ? json.address : `0x${json.address}`);
  }
  try {
    return new ethers.Wallet(cfg.plainKey).address;
  } catch {
    throw new ConfigError("AGENT_KEY is not a valid private key");
  }
}

/** 載入金鑰。回傳的錢包尚未連上 RPC */
async function loadWallet(cfg, { warn = () => {} } = {}) {
  if (cfg.keystorePath) {
    let json;
    try {
      json = fs.readFileSync(cfg.keystorePath, "utf8");
    } catch {
      throw new ConfigError("cannot read the keystore file");
    }
    try {
      return await ethers.Wallet.fromEncryptedJson(json, cfg.keystorePassword);
    } catch {
      throw new ConfigError("cannot decrypt the keystore (wrong password or damaged file)");
    }
  }
  warn("AGENT_KEY holds a plaintext private key: for local development only; use AGENT_KEYSTORE for anything else");
  try {
    return new ethers.Wallet(cfg.plainKey);
  } catch {
    throw new ConfigError("AGENT_KEY is not a valid private key");
  }
}

/** 政策檔：存在、合法，且 deployment.vault 與設定的 Vault 相同（鏈在連上 RPC 後再核對） */
function loadPolicyFile(cfg) {
  let text;
  try {
    text = fs.readFileSync(cfg.policyPath, "utf8");
  } catch {
    throw new ConfigError("cannot read the policy file (AGENT_POLICY)");
  }
  const r = parsePolicyText(text);
  if (!r.ok) throw new ConfigError(`invalid policy file: ${describeErrors(r.errors)}`);
  if (r.policy.deployment.vault !== cfg.vault) throw new ConfigError("the policy file was written for a different Vault (deployment.vault does not match VAULT)");
  return r.policy;
}

/**
 * 補充餘額的方式需要的部署資訊（依政策的 topUp.mode）；缺少時拒絕啟動。
 * gasless-burn 會連上來源鏈讀 USDC 的 domain。回傳 usdcDomain（其他方式為 null）並把來源鏈設定放進 cfg.source
 */
async function prepareTopUp(env, cfg, policy) {
  const mode = policy.topUp.mode;
  if ((mode === "gasless-deposit" || mode === "zap-deposit") && !cfg.depositRouter) throw new ConfigError(`DEPOSIT_ROUTER is required when topUp.mode is ${mode}`);
  if (mode !== "gasless-burn") return null;
  cfg.source = loadSourceConfig(env);
  return resolveSourceDomain(cfg.source);
}

function connect(cfg) {
  // cacheTimeout: -1：連續送出的兩筆交易（USDC 與 ETH）不能共用被快取的 nonce
  return new ethers.JsonRpcProvider(cfg.rpcUrl, undefined, { batchMaxCount: cfg.rpcBatchMaxCount, cacheTimeout: -1 });
}

/** 連上 RPC 並確認鏈；回傳 chainId */
async function chainIdOf(provider, cfg) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), 20_000);
    });
    return Number((await Promise.race([provider.getNetwork(), timeout])).chainId);
  } catch {
    throw new ConfigError(`cannot reach the RPC host ${hostOf(cfg.rpcUrl)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 依政策與設定建立 SDK 的 Agent（SDK 負責付款、授權核對、票根核對與補充餘額） */
async function buildAgent({ cfg, wallet, policy, sourceDomain, onEvent }) {
  const deployment = { vault: cfg.vault, registry: cfg.registry };
  if (cfg.depositRouter) deployment.depositRouter = cfg.depositRouter;
  if (cfg.source) deployment.source = { chainId: cfg.source.chainId, router: cfg.source.router, usdc: cfg.source.usdc, usdcDomain: sourceDomain };
  return new Agent({
    wallet,
    gatewayUrl: cfg.gatewayUrl,
    deployment,
    policy: { ...toSdkPolicy(policy), timeoutMs: WAIT_TIMEOUT_MS },
    onEvent,
  });
}

function stateDirFor(cfg, { chainId, address }) {
  return cfg.stateDir || defaultStateDir({ chainId, vault: cfg.vault, address });
}

module.exports = { ConfigError, WAIT_TIMEOUT_MS, hostOf, loadConfig, loadSourceConfig, resolveSourceDomain, readAddress, loadWallet, loadPolicyFile, prepareTopUp, connect, chainIdOf, buildAgent, stateDirFor };
