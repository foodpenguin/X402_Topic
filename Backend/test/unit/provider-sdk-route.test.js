// test/unit/provider-sdk-route.test.js
// GET /provider/:address/sdk 的驗證順序與回應（不需要資料庫、Redis 或 RPC）。
// 載入真正的 router，Redis 換成記憶體內的固定窗口計數，「是否已註冊為供應商」換成可控的替身；
// 完整流程（含真的資料庫與鏈）由 test/integration/rev01-hardening.test.js 覆蓋。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/provider-sdk-route";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";
for (const [k, v] of Object.entries({
  VAULT_ADDRESS: "0x0000000000000000000000000000000000000a01",
  REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000a02",
  DISPUTE_ADDRESS: "0x0000000000000000000000000000000000000a03",
  EXIT_MANAGER_ADDRESS: "0x0000000000000000000000000000000000000a04",
  USDC_ADDRESS: "0x0000000000000000000000000000000000000a05",
})) {
  if (!process.env.DEPLOYMENT_MANIFEST && !process.env[k]) process.env[k] = v;
}

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const zlib = require("zlib");
const express = require("express");
const { ethers } = require("ethers");

const store = new Map();
const redisClient = require("../../src/redis/client");
redisClient.getClient = () => ({
  async rateLimit(key, windowSeconds, max) {
    const count = (store.get(key) || 0) + 1;
    store.set(key, count);
    return [count, Number(windowSeconds), count > Number(max) ? 0 : 1];
  },
});

const redis = require("../../src/redis");
const eip712 = require("../../src/core/eip712");
const clock = require("../../src/core/clock");
const { ApiError } = require("../../src/core/errors");
const mw = require("../../src/api/middlewares");
const providerProfileService = require("../../src/api/services/providerProfileService");
const router = require("../../src/api/routes");

let server;
let base;
let registered = true;
let registryDown = false;

before(async () => {
  providerProfileService.assertRegisteredProvider = async () => {
    if (registryDown) throw new ApiError("CHAIN_UNAVAILABLE");
    if (!registered) throw new ApiError("PROVIDER_NOT_FOUND", "The address is not a registered provider on this chain", { error: "provider_not_registered" });
  };
  const app = express();
  app.use(mw.requestId);
  app.use("/v1", router);
  app.use(mw.errorHandler);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  store.clear();
  registered = true;
  registryDown = false;
});

async function headers(wallet, scope, timestamp = clock.nowSec()) {
  const sig = await wallet.signTypedData(eip712.domain(), eip712.AUTH_QUERY_TYPES, { account: wallet.address, macaroonId: scope, timestamp: BigInt(timestamp) });
  return { "X-Auth-Account": wallet.address, "X-Auth-Timestamp": String(timestamp), "X-Auth-Signature": sig };
}

async function get(address, h = {}) {
  const res = await fetch(`${base}/provider/${address}/sdk`, { headers: h });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf };
}

const json = (r) => JSON.parse(r.buf.toString("utf8"));

test("沒有簽名、簽名過期、資源 ID 不是 sdk：401", async () => {
  const w = ethers.Wallet.createRandom();
  assert.equal((await get(w.address)).status, 401);
  assert.equal((await get(w.address, await headers(w, "sdk", clock.nowSec() - 1000))).status, 401);
  assert.equal((await get(w.address, await headers(w, "*"))).status, 401);
});

test("位址格式錯誤：400", async () => {
  assert.equal((await get("0x123")).status, 400);
});

test("簽名者不是路徑上的位址：403（不會先查註冊）", async () => {
  const a = ethers.Wallet.createRandom();
  const b = ethers.Wallet.createRandom();
  registryDown = true; // 若先查註冊會得到 503
  const r = await get(b.address, await headers(a, "sdk"));
  assert.equal(r.status, 403);
});

test("簽名正確但未註冊為供應商：404（40402）；讀不到鏈：503", async () => {
  const w = ethers.Wallet.createRandom();
  registered = false;
  const r = await get(w.address, await headers(w, "sdk"));
  assert.equal(r.status, 404);
  assert.equal(json(r).code, 40402);
  registered = true;
  registryDown = true;
  assert.equal((await get(w.address, await headers(w, "sdk"))).status, 503);
});

test("已註冊的供應商：200、application/gzip、檔名帶版本、可解壓", async () => {
  const w = ethers.Wallet.createRandom();
  const r = await get(w.address.toLowerCase(), await headers(w, "sdk"));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/gzip");
  const version = require("../../package.json").version;
  assert.equal(r.headers.get("content-disposition"), `attachment; filename="settle402-provider-${version}.tgz"`);
  assert.equal(r.headers.get("content-length"), String(r.buf.length));
  const tar = zlib.gunzipSync(r.buf).toString("latin1");
  assert.ok(tar.includes("package/package.json"));
  assert.ok(tar.includes("package/provider/index.js"));
});

test("限流：驗簽前只計 IP 桶；驗簽後以簽名者本人計次", async () => {
  const w = ethers.Wallet.createRandom();
  const cap = redis.rateLimiter.LIMITS.provider_sdk.maxRequests;
  for (let i = 0; i < cap; i++) assert.equal((await get(w.address, await headers(w, "sdk"))).status, 200, `第 ${i + 1} 次`);
  const limited = await get(w.address, await headers(w, "sdk"));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  // 同一 IP 下另一個簽名者不受影響（簽名者桶互相獨立）
  const other = ethers.Wallet.createRandom();
  assert.equal((await get(other.address, await headers(other, "sdk"))).status, 200);
  // 宣稱的位址沒有自己的桶：沒有任何鍵包含路徑上的位址以外的驗簽前桶
  const preAuthKeys = [...store.keys()].filter((k) => k.includes(":provider_sdk:") && !k.includes("verified:"));
  assert.equal(preAuthKeys.length, 1, "驗簽前只有一個 IP 桶：" + preAuthKeys.join(","));
});
