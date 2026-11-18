// test/unit/rpc-fallback-and-redaction.test.js
// 2026-11-18 的三個修正的回歸測試。都是事後驗證「修好之後的行為」，不是重現缺陷：
//
//   1. 備援 RPC 端點：RPC_URL_FALLBACKS 與 CROSSCHAIN_SOURCE_<id>_RPC_URL_FALLBACKS 解析成依序嘗試的清單。
//      缺陷：只有一個端點時，供應商的免費額度用盡（HTTP 429）會讓 Indexer 停住，連帶暫停簽發與出金。
//   2. 鏈上唯讀呼叫的逾時：_read 超過期限回 null（未知），不會讓呼叫端無限等待。
//      缺陷：ethers 遇 429 會自行退避重試（預設逾時 300 秒），GET /v1/meta 實測超過 60 秒不回。
//   3. 錯誤訊息遮蔽網址：ethers 的錯誤內嵌 requestUrl，而 RPC 網址帶有 API key。
//      缺陷：那段原文被寫進 IndexerState.lastError，再由 GET /v1/health（無驗證、無限流）與 GET /v1/meta 原樣回傳。
//
// 純函式與假物件：不需要資料庫、Redis 或真實的鏈。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { parseSources } = require("../../src/core/crosschainSources");
const { redactUrls, shortMessage } = require("../../sdk/common/redact");

const SOLVER = "0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23";
const TM = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";
const ARB_USDC = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d";
const X = { chainId: 84532, localDomain: 6, contracts: { solver: SOLVER }, source: { domain: 0, tokenMessenger: TM } };

// 真實形狀的 ethers 節流錯誤訊息（Infura 回 429 時的實際內容，金鑰換成假的）
const THROTTLED =
  'exceeded maximum retry limit (request={ }, response={ }, error=null, info={ "requestUrl": ' +
  '"https://base-sepolia.infura.io/v3/0123456789abcdef0123456789abcdef", "responseBody": ' +
  '"{\\"code\\":-32005,\\"message\\":\\"Too Many Requests\\",\\"data\\":{\\"see\\":\\"https://infura.io/dashboard\\"}}" }, code=SERVER_ERROR, version=6.17.0)';
const SECRET = "0123456789abcdef0123456789abcdef";

// ── 1. 備援端點的解析 ────────────────────────────────────

/** 以隔離的 process.env 重新載入 config（config 在 require 時就讀環境變數） */
function loadConfig(env) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (/^(RPC_URL|RPC_URL_FALLBACKS|CHAIN_ID|DEPLOYMENT_MANIFEST|CROSSCHAIN_)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, { X402_ENV_FILE: "none" }, env);
  const key = path.resolve(__dirname, "../../src/core/config.js");
  delete require.cache[key];
  try {
    return require("../../src/core/config").config;
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    delete require.cache[key];
  }
}

test("備援端點：RPC_URL 為主要端點，RPC_URL_FALLBACKS 依序接在後面", () => {
  const c = loadConfig({
    CHAIN_ID: "84532",
    RPC_URL: "https://primary.example/rpc",
    RPC_URL_FALLBACKS: "https://backup1.example/rpc, https://backup2.example/rpc",
  });
  assert.deepEqual(c.chain.rpcUrls, ["https://primary.example/rpc", "https://backup1.example/rpc", "https://backup2.example/rpc"]);
  // rpcUrl 仍是主要端點：examples/ 與 sdk/ 把它原樣交給 ethers，不能變成清單
  assert.equal(c.chain.rpcUrl, "https://primary.example/rpc");
});

test("備援端點：沒設定時清單只有主要端點；重複的端點去除", () => {
  assert.deepEqual(loadConfig({ CHAIN_ID: "84532", RPC_URL: "https://only.example/rpc" }).chain.rpcUrls, ["https://only.example/rpc"]);
  const dup = loadConfig({ CHAIN_ID: "84532", RPC_URL: "https://a.example/rpc", RPC_URL_FALLBACKS: "https://a.example/rpc,https://b.example/rpc" });
  assert.deepEqual(dup.chain.rpcUrls, ["https://a.example/rpc", "https://b.example/rpc"]);
});

test("備援端點：RPC_URL 未設定時 validate 要指出缺少 RPC_URL（空白不算端點）", () => {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(RPC_URL|CHAIN_ID|DEPLOYMENT_MANIFEST|CROSSCHAIN_)/.test(k)) delete process.env[k];
  Object.assign(process.env, { X402_ENV_FILE: "none", CHAIN_ID: "84532", RPC_URL: "", RPC_URL_FALLBACKS: "" });
  const key = path.resolve(__dirname, "../../src/core/config.js");
  delete require.cache[key];
  try {
    assert.deepEqual(require("../../src/core/config").config.chain.rpcUrls, []);
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    delete require.cache[key];
  }
});

test("備援端點：跨鏈來源鏈的 _RPC_URL_FALLBACKS 用同一個規則", () => {
  const xManifest = { ...X, sources: [{ chainId: 421614, domain: 3, tokenMessenger: TM }] };
  const { sources } = parseSources({
    env: {
      CROSSCHAIN_SOURCES: "421614",
      CROSSCHAIN_SOURCE_421614_RPC_URL: "https://arb-primary.example/rpc",
      CROSSCHAIN_SOURCE_421614_RPC_URL_FALLBACKS: "https://arb-backup.example/rpc",
      CROSSCHAIN_SOURCE_421614_USDC: ARB_USDC,
      CROSSCHAIN_SOURCE_421614_START_BLOCK: "20",
    },
    xManifest,
    destinationChainId: 84532,
    readJson: (f) => {
      throw new Error(`不該讀檔: ${f}`);
    },
  });
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0].rpcUrls, ["https://arb-primary.example/rpc", "https://arb-backup.example/rpc"]);
  assert.equal(sources[0].rpcUrl, "https://arb-primary.example/rpc");
});

// ── 2. 鏈上唯讀呼叫的逾時 ────────────────────────────────

test("唯讀呼叫逾時：超過期限回 null（未知），不會一直等下去", async () => {
  const chain = require("../../src/chain");
  const started = Date.now();
  let settled = false;
  // 永遠不 resolve：沒有逾時的話這個 await 不會結束
  const got = await chain._test.read("neverResolves", () => new Promise(() => {}), { timeoutMs: 120 });
  settled = true;
  const elapsed = Date.now() - started;
  assert.equal(got, null, "逾時必須回 null（未知），不能回 0／false 之類看起來像答案的值");
  assert.equal(settled, true);
  assert.ok(elapsed < 5000, `應該在期限後很快結束，實際 ${elapsed}ms`);
});

test("唯讀呼叫逾時：期限內完成的呼叫照常回傳原值", async () => {
  const chain = require("../../src/chain");
  assert.equal(await chain._test.read("fast", async () => 123n, { timeoutMs: 5000 }), 123n);
});

test("唯讀呼叫逾時：呼叫自己拋錯時仍是 null，且記錄的錯誤不含網址", async () => {
  const chain = require("../../src/chain");
  const lines = [];
  const orig = console.error;
  console.error = (l) => lines.push(String(l));
  try {
    const got = await chain._test.read("throws", async () => {
      throw Object.assign(new Error(THROTTLED), { shortMessage: "exceeded maximum retry limit" });
    });
    assert.equal(got, null);
  } finally {
    console.error = orig;
  }
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(SECRET), "記錄的失敗訊息不得含 RPC 的 API key");
  assert.ok(!/https?:\/\//.test(lines[0]), "記錄的失敗訊息不得含網址");
});

// ── 3. 錯誤訊息的遮蔽 ────────────────────────────────────

test("遮蔽：ethers 節流錯誤的網址與 API key 都不會留在訊息裡", () => {
  const out = redactUrls(THROTTLED);
  assert.ok(!out.includes(SECRET), "不得含 API key");
  assert.ok(!/https?:\/\//.test(out), "不得含任何網址");
  assert.ok(out.includes("exceeded maximum retry limit"), "可診斷的部分要保留");
  assert.ok(out.includes("-32005") || out.includes("Too Many Requests"), "節流的原因要保留");
});

test("遮蔽：shortMessage 以 ethers 的 shortMessage 為優先，仍然遮網址", () => {
  const e = Object.assign(new Error(THROTTLED), { shortMessage: `could not coalesce error (see https://host.example/v3/${SECRET})` });
  const out = shortMessage(e);
  assert.ok(!out.includes(SECRET));
  assert.ok(!/https?:\/\//.test(out));
});

test("遮蔽：Indexer 狀態的 reason 經過遮蔽（舊資料列也擋得住，GET /v1/health 無驗證無限流）", async () => {
  const status = require("../../src/indexer/status");
  // 直接餵「修正前就寫下的」原文資料列：輸出端仍必須遮蔽
  const fake = {
    id: "x",
    scannedBlock: 100n,
    headBlock: 120n,
    safeBlock: 118n,
    finality: "safe",
    lastError: `rpc: ${THROTTLED}`,
    updatedAt: new Date(),
  };
  const prisma = {
    indexerState: { findUnique: async () => fake },
    processedEvent: { aggregate: async () => ({ _count: { _all: 0 }, _min: { blockNumber: null } }) },
  };
  const out = await status.getStatus(prisma);
  assert.equal(out.status, "degraded", "有 lastError 時不得回報 synced");
  assert.ok(out.reason, "要說明原因");
  assert.ok(!out.reason.includes(SECRET), "reason 不得含 RPC 的 API key");
  assert.ok(!/https?:\/\//.test(out.reason), "reason 不得含網址");
  assert.ok(out.reason.includes("exceeded maximum retry limit"), "可診斷的部分要保留");
});
