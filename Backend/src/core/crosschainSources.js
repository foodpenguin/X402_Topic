// src/core/crosschainSources.js
// 跨鏈入金的來源鏈清單（規格 v3 §12.10）。純函式：輸入環境變數與 manifest，輸出設定或拋錯；不連 RPC。
//
// 兩種格式（不可混用；混用時啟動即失敗，避免同一條鏈有兩份互相矛盾的設定）：
//
//   新格式（多條來源鏈）：
//     CROSSCHAIN_SOURCES=11155111,421614            順序即 API 列出的順序；第一條是只有一條時的預設
//     CROSSCHAIN_SOURCE_<chainId>_RPC_URL           必填
//     CROSSCHAIN_SOURCE_<chainId>_USDC              必填
//     CROSSCHAIN_SOURCE_<chainId>_START_BLOCK       worker 必填（不會自動從最新區塊開始）
//     CROSSCHAIN_SOURCE_<chainId>_CONFIRMATIONS     預設 2
//     CROSSCHAIN_SOURCE_<chainId>_MAX_RANGE         預設 2000（getLogs 的區塊範圍）
//     CROSSCHAIN_SOURCE_<chainId>_NAME              預設依 chainId（已知鏈）或 "Chain <id>"
//     CROSSCHAIN_SOURCE_<chainId>_EXPLORER          預設依 chainId（已知鏈）
//     CROSSCHAIN_SOURCE_<chainId>_BLOCK_SECONDS     報價估計時間用；預設依 chainId，否則 12
//     CROSSCHAIN_SOURCE_<chainId>_DOMAIN            CCTP domain；省略時依跨鏈 manifest 的 sources[]，再依已知鏈
//     CROSSCHAIN_SOURCE_<chainId>_TOKEN_MESSENGER   省略時依跨鏈 manifest 的 sources[]，再用 manifest 的 source.tokenMessenger
//                                                   （Circle 的 TokenMessengerV2 在各 EVM 鏈同一個位址；啟動時以鏈上讀取核對）
//     CROSSCHAIN_SOURCE_<chainId>_ROUTER_MANIFEST   選填：該鏈的 SourceRouter manifest（代送燒毀、跨鏈 Zap）
//     CROSSCHAIN_SOURCE_<chainId>_MAX_GAS_PRICE_GWEI 選填：代送燒毀的 gas 價格上限；預設 GASLESS_SOURCE_MAX_GAS_PRICE_GWEI
//
//   舊格式（單一來源鏈；未設定 CROSSCHAIN_SOURCES 時使用，等同只有一條的清單）：
//     CROSSCHAIN_SOURCE_CHAIN_ID（預設 11155111）、CROSSCHAIN_SOURCE_NAME、_RPC_URL、_USDC、_START_BLOCK、_CONFIRMATIONS、
//     _MAX_RANGE、_EXPLORER、_BLOCK_SECONDS、SOURCE_ROUTER_MANIFEST、GASLESS_SOURCE_MAX_GAS_PRICE_GWEI；
//     domain 與 TokenMessenger 取自跨鏈 manifest 的 source。
//
// 這裡拒絕的設定錯誤（啟動即失敗）：chainId 重複、等於目標鏈；domain 重複、等於目標鏈的 domain；
// SourceRouter manifest 與該來源鏈或本部署不一致。Solver 合約上沒有登記該 domain 的檢查需要讀鏈，在 crosschain.verifyDeployment。

"use strict";

const fs = require("fs");
const path = require("path");

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const sameAddr = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// 來源鏈的 RPC 端點，依序嘗試：_RPC_URL 是主要端點，_RPC_URL_FALLBACKS 是逗號分隔的備援。
// 與目標鏈的 RPC_URL／RPC_URL_FALLBACKS 同一個規則；少了備援端點，單一供應商的額度就是跨鏈監看的單點故障。
const urlList = (primary, fallbacks) => [
  ...new Set(
    [primary, ...String(fallbacks || "").split(",")]
      .map((s) => String(s || "").trim())
      .filter(Boolean)
  ),
];

// 已知鏈的預設值。domain 取自 Circle 文件，啟動時另以來源鏈 MessageTransmitter.localDomain() 核對
const KNOWN = {
  1: { name: "Ethereum", domain: 0, explorer: "https://etherscan.io", blockSeconds: 12 },
  11155111: { name: "Ethereum Sepolia", domain: 0, explorer: "https://sepolia.etherscan.io", blockSeconds: 12 },
  42161: { name: "Arbitrum One", domain: 3, explorer: "https://arbiscan.io", blockSeconds: 0.25 },
  421614: { name: "Arbitrum Sepolia", domain: 3, explorer: "https://sepolia.arbiscan.io", blockSeconds: 0.25 },
};

const LEGACY_VARS = [
  "CROSSCHAIN_SOURCE_CHAIN_ID",
  "CROSSCHAIN_SOURCE_NAME",
  "CROSSCHAIN_SOURCE_RPC_URL",
  "CROSSCHAIN_SOURCE_RPC_URL_FALLBACKS",
  "CROSSCHAIN_SOURCE_USDC",
  "CROSSCHAIN_SOURCE_START_BLOCK",
  "CROSSCHAIN_SOURCE_CONFIRMATIONS",
  "CROSSCHAIN_SOURCE_MAX_RANGE",
  "CROSSCHAIN_SOURCE_EXPLORER",
  "CROSSCHAIN_SOURCE_BLOCK_SECONDS",
  "SOURCE_ROUTER_MANIFEST",
];

function reader(env) {
  const get = (name, fallback) => {
    const v = env[name];
    return v === undefined || v === "" ? fallback : v;
  };
  const int = (name, fallback) => {
    const v = env[name];
    if (v === undefined || v === "") return fallback;
    if (!/^-?[0-9]+$/.test(String(v).trim())) throw new Error(`環境變數 ${name} 必須為整數: ${v}`);
    return Number.parseInt(v, 10);
  };
  const num = (name, fallback) => {
    const v = env[name];
    if (v === undefined || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`環境變數 ${name} 必須為數字: ${v}`);
    return n;
  };
  return { get, int, num };
}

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

function defaultReadJson(p) {
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw new Error(`檔案不存在: ${abs}`);
  return JSON.parse(fs.readFileSync(abs, "utf8"));
}

/** SourceRouter manifest → 設定；與該來源鏈及本部署不一致時拋錯 */
function loadRouter(varName, file, readJson, src, xManifest) {
  let m;
  try {
    m = readJson(file);
  } catch (e) {
    throw new Error(`${varName} 無法讀取: ${e.message}`);
  }
  for (const k of ["chainId", "deployBlock", "sourceRouter", "usdc", "tokenMessenger", "destinationDomain", "destinationSolver"]) {
    if (m[k] === undefined) throw new Error(`${varName} 缺少欄位: ${k}`);
  }
  if (Number(m.chainId) !== src.chainId) throw new Error(`${varName} 的 chainId (${m.chainId}) 與來源鏈 ${src.chainId} 不一致`);
  if (!sameAddr(m.destinationSolver, xManifest.contracts.solver)) {
    throw new Error(`${varName} 的 destinationSolver 不是跨鏈 manifest 的 Solver 合約：該 Router 屬於另一個部署`);
  }
  if (Number(m.destinationDomain) !== Number(xManifest.localDomain)) throw new Error(`${varName} 的 destinationDomain 與跨鏈 manifest 的 localDomain 不同`);
  if (!sameAddr(m.tokenMessenger, src.tokenMessenger)) throw new Error(`${varName} 的 TokenMessenger 與來源鏈 ${src.chainId} 的 TokenMessenger 不同`);
  if (src.usdc && !sameAddr(m.usdc, src.usdc)) throw new Error(`${varName} 的 USDC 與來源鏈 ${src.chainId} 設定的 USDC 不同`);
  return {
    address: m.sourceRouter,
    chainId: Number(m.chainId),
    usdc: m.usdc,
    deployBlock: Number(m.deployBlock),
    dex: dexOf(m),
    manifestFile: file,
  };
}

/** 跨鏈 manifest 中某條來源鏈的紀錄（sources[]，由 deploy-solver.js --add-source 寫入）；沒有時為 null */
function manifestEntry(xManifest, chainId) {
  const list = Array.isArray(xManifest.sources) ? xManifest.sources : [];
  return list.find((s) => Number(s.chainId) === chainId) || null;
}

/**
 * 解析來源鏈清單。
 * @param {object} o
 * @param {Record<string,string|undefined>} o.env
 * @param {object|null} o.xManifest       跨鏈 manifest（未啟用跨鏈時為 null）
 * @param {number} o.destinationChainId
 * @param {(file:string)=>object} [o.readJson]
 * @returns {{ sources: object[], legacy: boolean }}
 */
function parseSources({ env, xManifest, destinationChainId, readJson = defaultReadJson }) {
  const r = reader(env);
  const listVar = r.get("CROSSCHAIN_SOURCES", "");
  const legacySet = LEGACY_VARS.filter((k) => env[k] !== undefined && env[k] !== "");

  if (!xManifest) {
    if (listVar) throw new Error("CROSSCHAIN_SOURCES 需要同時設定 CROSSCHAIN_MANIFEST");
    if (r.get("SOURCE_ROUTER_MANIFEST", "")) throw new Error("SOURCE_ROUTER_MANIFEST 需要同時設定 CROSSCHAIN_MANIFEST");
    return { sources: [], legacy: !listVar };
  }
  const localDomain = Number(xManifest.localDomain);
  const sourceGasDefault = r.num("GASLESS_SOURCE_MAX_GAS_PRICE_GWEI", 0);
  const sources = [];

  if (!listVar) {
    // 舊格式：單一來源鏈
    const chainId = r.int("CROSSCHAIN_SOURCE_CHAIN_ID", 11155111);
    const known = KNOWN[chainId] || {};
    if (!xManifest.source) throw new Error("跨鏈 manifest 缺少欄位: source");
    const src = {
      chainId,
      name: r.get("CROSSCHAIN_SOURCE_NAME", "Ethereum Sepolia"),
      domain: Number(xManifest.source.domain),
      tokenMessenger: xManifest.source.tokenMessenger,
      usdc: r.get("CROSSCHAIN_SOURCE_USDC", ""),
      rpcUrl: r.get("CROSSCHAIN_SOURCE_RPC_URL", ""), // 主要端點
      rpcUrls: urlList(r.get("CROSSCHAIN_SOURCE_RPC_URL", ""), r.get("CROSSCHAIN_SOURCE_RPC_URL_FALLBACKS", "")), // 連線用
      confirmations: r.int("CROSSCHAIN_SOURCE_CONFIRMATIONS", 2),
      startBlock: r.get("CROSSCHAIN_SOURCE_START_BLOCK", "") === "" ? null : r.int("CROSSCHAIN_SOURCE_START_BLOCK", 0),
      maxRange: r.int("CROSSCHAIN_SOURCE_MAX_RANGE", 2000),
      explorerUrl: r.get("CROSSCHAIN_SOURCE_EXPLORER", "https://sepolia.etherscan.io"),
      blockSeconds: r.num("CROSSCHAIN_SOURCE_BLOCK_SECONDS", known.blockSeconds || 12),
      maxGasPriceGwei: sourceGasDefault,
      router: null,
      envPrefix: "CROSSCHAIN_SOURCE_",
    };
    const routerFile = r.get("SOURCE_ROUTER_MANIFEST", "");
    if (routerFile) src.router = loadRouter("SOURCE_ROUTER_MANIFEST", routerFile, readJson, src, xManifest);
    sources.push(src);
  } else {
    if (legacySet.length > 0) {
      throw new Error(`CROSSCHAIN_SOURCES 與舊的單一來源設定不可同時使用（${legacySet.join(", ")}）；請改用 CROSSCHAIN_SOURCE_<chainId>_* 或移除 CROSSCHAIN_SOURCES`);
    }
    const ids = listVar.split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) throw new Error("CROSSCHAIN_SOURCES 至少要列出一條來源鏈");
    const seen = new Set();
    for (const raw of ids) {
      if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0) throw new Error(`CROSSCHAIN_SOURCES 的項目必須是正整數 chainId: ${raw}`);
      const chainId = Number(raw);
      if (seen.has(chainId)) throw new Error(`CROSSCHAIN_SOURCES 的 chainId 重複: ${chainId}`);
      seen.add(chainId);
      const p = `CROSSCHAIN_SOURCE_${chainId}_`;
      const known = KNOWN[chainId] || {};
      const entry = manifestEntry(xManifest, chainId);
      const domainVar = r.get(`${p}DOMAIN`, "");
      let domain;
      if (domainVar !== "") domain = r.int(`${p}DOMAIN`, 0);
      else if (entry && entry.domain !== undefined) domain = Number(entry.domain);
      else if (known.domain !== undefined) domain = known.domain;
      else throw new Error(`來源鏈 ${chainId} 的 CCTP domain 未知：請設定 ${p}DOMAIN`);
      const tokenMessenger =
        r.get(`${p}TOKEN_MESSENGER`, "") || (entry && entry.tokenMessenger) || (xManifest.source && xManifest.source.tokenMessenger) || "";
      if (!tokenMessenger) throw new Error(`來源鏈 ${chainId} 的 TokenMessenger 未知：請設定 ${p}TOKEN_MESSENGER`);
      const src = {
        chainId,
        name: r.get(`${p}NAME`, known.name || `Chain ${chainId}`),
        domain,
        tokenMessenger,
        usdc: r.get(`${p}USDC`, ""),
        rpcUrl: r.get(`${p}RPC_URL`, ""), // 主要端點
        rpcUrls: urlList(r.get(`${p}RPC_URL`, ""), r.get(`${p}RPC_URL_FALLBACKS`, "")), // 連線用
        confirmations: r.int(`${p}CONFIRMATIONS`, 2),
        startBlock: r.get(`${p}START_BLOCK`, "") === "" ? null : r.int(`${p}START_BLOCK`, 0),
        maxRange: r.int(`${p}MAX_RANGE`, 2000),
        explorerUrl: r.get(`${p}EXPLORER`, known.explorer || ""),
        blockSeconds: r.num(`${p}BLOCK_SECONDS`, known.blockSeconds || 12),
        maxGasPriceGwei: r.num(`${p}MAX_GAS_PRICE_GWEI`, sourceGasDefault),
        router: null,
        envPrefix: p,
      };
      const routerFile = r.get(`${p}ROUTER_MANIFEST`, "");
      if (routerFile) src.router = loadRouter(`${p}ROUTER_MANIFEST`, routerFile, readJson, src, xManifest);
      sources.push(src);
    }
  }

  // 清單層級的一致性
  const domains = new Map();
  for (const s of sources) {
    const label = `${s.envPrefix}*（chainId ${s.chainId}）`;
    if (s.chainId === Number(destinationChainId)) throw new Error(`${label}：來源鏈不得與目標鏈相同`);
    if (!Number.isInteger(s.domain) || s.domain < 0) throw new Error(`${label}：CCTP domain 必須是非負整數`);
    if (s.domain === localDomain) throw new Error(`${label}：來源 domain (${s.domain}) 與目標鏈的 domain 相同`);
    if (domains.has(s.domain)) throw new Error(`${label}：CCTP domain ${s.domain} 與來源鏈 ${domains.get(s.domain)} 重複`);
    domains.set(s.domain, s.chainId);
    if (!(s.confirmations >= 1)) throw new Error(`${label}：確認數至少為 1`);
    if (!(s.maxRange >= 1)) throw new Error(`${label}：MAX_RANGE 至少為 1`);
    if (s.startBlock !== null && s.startBlock < 0) throw new Error(`${label}：START_BLOCK 不得為負`);
    if (!(s.maxGasPriceGwei >= 0)) throw new Error(`${label}：MAX_GAS_PRICE_GWEI 必須為非負數`);
    if (!(s.blockSeconds > 0)) throw new Error(`${label}：BLOCK_SECONDS 必須為正數`);
  }
  return { sources, legacy: !listVar };
}

/**
 * 依進程角色檢查每條來源鏈的必填設定。
 * @returns {string[]} 缺少的環境變數名稱
 */
function missingFor(sources, role) {
  const out = [];
  for (const s of sources) {
    const p = s.envPrefix;
    if (!s.rpcUrl) out.push(`${p}RPC_URL`);
    if (!s.usdc) out.push(`${p}USDC`);
    if (role === "worker" && s.startBlock === null) out.push(`${p}START_BLOCK（不會自動從最新區塊開始）`);
  }
  return out;
}

module.exports = { parseSources, missingFor, dexOf, KNOWN, LEGACY_VARS };
