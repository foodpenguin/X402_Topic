// test/unit/provider-payment-info.test.js
// 供應商是否接受支出委託的標示（src/api/services/providerPaymentInfo.js、src/workers/providerProbe.js）
// 與 sdk/provider 的公開付款設定（paymentInfo）。不需要資料庫、Redis 或鏈：Redis 換成記憶體，資料庫換成替身，
// 供應商是本機的真實 HTTP 伺服器（讀取時開 allowPrivate；另外驗證預設會拒絕本機位址）。
//
//   - paymentInfo：回傳 provider、delegatedSigners、schemes；只接受 GET／HEAD
//   - probeUrls：只允許 https（allowPrivate 才允許 http）；端點帶路徑時先路徑底下、再網域根目錄；路徑以 // 開頭也不換主機
//   - fetchPaymentInfo 的兩個位置：路徑底下優先；路徑底下 404 或是別人的設定時改讀根目錄；都失敗時回報不是 404 的原因
//   - isPublicAddress：本機、內網、保留位址都不是公開位址（含 IPv4-mapped IPv6）
//   - fetchPaymentInfo：宣告／沒宣告、非 200、非 JSON、provider 不符、回應過大、逾時、預設拒絕本機位址
//   - view：付款設定優先；讀不到時依實際紀錄；兩者都沒有為 unknown
//   - providerProbe.runOnce：成功與失敗都寫入結果（含實際紀錄）；delegationFor 只讀快取；紀錄查詢失敗時照樣保存付款設定

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/provider-payment-info";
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
const express = require("express");
const { ethers } = require("ethers");

// Redis：記憶體內的 set（含 EX）與 mget
const kv = new Map();
const redisClient = require("../../src/redis/client");
redisClient.getClient = () => ({
  async set(key, value, ex, ttl) {
    assert.equal(ex, "EX");
    assert.ok(Number(ttl) >= 60);
    kv.set(key, value);
    return "OK";
  },
  async mget(...keys) {
    return keys.map((k) => kv.get(k) ?? null);
  },
});

const info = require("../../src/api/services/providerPaymentInfo");
const probe = require("../../src/workers/providerProbe");
const { createProvider, PAYMENT_INFO_PATH } = require("../../sdk/provider");

const wallet = ethers.Wallet.createRandom();
const other = ethers.Wallet.createRandom();

function mkProvider(o = {}) {
  return createProvider({
    wallet,
    chainId: 84532,
    vault: "0x0000000000000000000000000000000000000a01",
    usdc: "0x0000000000000000000000000000000000000a05",
    rpc: "http://127.0.0.1:1",
    price: 1000n,
    allowMemoryStore: true,
    ...o,
  });
}

let server;
let base;
let routes = {};
let rootDecl;
let rootOther;
before(async () => {
  const app = express();
  const decl = mkProvider({ delegatedSigners: true });
  const plain = mkProvider();
  app.get(`/decl${PAYMENT_INFO_PATH}`, decl.paymentInfo);
  app.post(`/decl${PAYMENT_INFO_PATH}`, decl.paymentInfo);
  app.get(`/plain${PAYMENT_INFO_PATH}`, plain.paymentInfo);
  app.get(`/custom${PAYMENT_INFO_PATH}`, (req, res) => routes.custom(req, res));
  // 網域根目錄：預設沒有掛（404），個別測試以 routes.root 掛上
  app.get(PAYMENT_INFO_PATH, (req, res) => (routes.root ? routes.root(req, res) : res.sendStatus(404)));
  rootDecl = decl;
  rootOther = mkProvider({ wallet: other, delegatedSigners: true });
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  kv.clear();
  routes = {};
});

const fetchOpts = { allowPrivate: true, timeoutMs: 2000 };
const reason = (p) => p.then(() => "resolved", (e) => (e instanceof info.ProbeError ? e.reason : `other:${e.message}`));

test("paymentInfo：回傳 provider、delegatedSigners 與付款方式；不是 GET／HEAD 回 405", async () => {
  const r = await fetch(`${base}/decl${PAYMENT_INFO_PATH}`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.provider, wallet.address);
  assert.equal(body.delegatedSigners, true);
  assert.deepEqual(body.schemes, ["settle402-batch"]);
  assert.equal(body.network, "eip155:84532");
  assert.equal(body.price, undefined, "不含價格（價格依路徑，以 402 為準）");
  const plain = await (await fetch(`${base}/plain${PAYMENT_INFO_PATH}`)).json();
  assert.equal(plain.delegatedSigners, false);
  const post = await fetch(`${base}/decl${PAYMENT_INFO_PATH}`, { method: "POST" });
  assert.equal(post.status, 405);
});

test("probeUrls：https 才可以（allowPrivate 才允許 http）；端點帶路徑時先路徑底下再根目錄；去掉查詢與帳密", () => {
  const hrefs = (...a) => info.probeUrls(...a).map((u) => u.href);
  assert.deepEqual(hrefs("https://api.example.com"), ["https://api.example.com/.well-known/settle402"]);
  assert.deepEqual(hrefs("https://api.example.com/"), ["https://api.example.com/.well-known/settle402"]);
  assert.deepEqual(hrefs("https://api.example.com/v1/?x=1#h"), ["https://api.example.com/v1/.well-known/settle402", "https://api.example.com/.well-known/settle402"]);
  assert.deepEqual(hrefs("https://api.example.com//evil.example/x"), ["https://api.example.com//evil.example/x/.well-known/settle402", "https://api.example.com/.well-known/settle402"], "不換主機");
  assert.deepEqual(hrefs("http://api.example.com"), []);
  assert.deepEqual(hrefs("http://127.0.0.1:4021", { allowPrivate: true }), ["http://127.0.0.1:4021/.well-known/settle402"]);
  assert.deepEqual(hrefs("https://user:pw@api.example.com"), []);
  assert.deepEqual(hrefs("ftp://api.example.com"), []);
  assert.deepEqual(hrefs("not a url"), []);
});

test("isPublicAddress：本機、內網、鏈路本地與保留位址都不是公開位址", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) {
    assert.equal(info.isPublicAddress(a), false, a);
  }
  for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(info.isPublicAddress(a), true, a);
  assert.equal(info.isPublicAddress("example.com"), false);
});

test("fetchPaymentInfo：讀到宣告與沒宣告", async () => {
  assert.deepEqual(await info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/decl` }, fetchOpts), { declared: true });
  assert.deepEqual(await info.fetchPaymentInfo({ address: wallet.address.toLowerCase(), endpointUrl: `${base}/plain/` }, fetchOpts), { declared: false });
});

test("fetchPaymentInfo：掛在網域根目錄也讀得到（端點帶路徑）；路徑底下優先；路徑底下是別人的設定時改讀根目錄", async () => {
  routes.root = rootDecl.paymentInfo;
  assert.deepEqual(await info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/v1` }, fetchOpts), { declared: true });
  // 路徑底下（沒宣告）優先於根目錄（宣告）：付費呼叫走的是登記的端點路徑
  assert.deepEqual(await info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/plain` }, fetchOpts), { declared: false });
  // 路徑底下是別的供應商：改讀根目錄
  routes.custom = (req, res) => res.json({ provider: other.address, delegatedSigners: false });
  assert.deepEqual(await info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/custom` }, fetchOpts), { declared: true });
  routes.root = rootOther.paymentInfo;
  // 兩處都失敗：回報不是 404 的原因
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/missing` }, fetchOpts)), "provider_mismatch");
});

test("fetchPaymentInfo：回應是別的供應商、非 200、非 JSON、過大、逾時都失敗", async () => {
  assert.equal(await reason(info.fetchPaymentInfo({ address: other.address, endpointUrl: `${base}/decl` }, fetchOpts)), "provider_mismatch");
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/missing` }, fetchOpts)), "http_404");
  routes.custom = (req, res) => res.type("text").send("<html>");
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/custom` }, fetchOpts)), "invalid_json");
  routes.custom = (req, res) => res.json([wallet.address]);
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/custom` }, fetchOpts)), "invalid_json");
  routes.custom = (req, res) => res.json({ provider: wallet.address, delegatedSigners: true, pad: "x".repeat(info.MAX_BODY_BYTES) });
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/custom` }, fetchOpts)), "too_large");
  routes.custom = (req, res) => setTimeout(() => res.json({ provider: wallet.address }), 1000);
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/custom` }, { allowPrivate: true, timeoutMs: 100 })), "timeout");
  // 宣告欄位不是 true（例如字串）視為沒有宣告
  routes.custom = (req, res) => res.json({ provider: wallet.address, delegatedSigners: "true" });
  assert.deepEqual(await info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/custom` }, fetchOpts), { declared: false });
});

test("fetchPaymentInfo：預設拒絕本機與內網位址（直接寫 IP 與網域名稱都一樣），也拒絕 http", async () => {
  const httpsLocal = base.replace("http://", "https://");
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${httpsLocal}/decl` }, { allowPrivate: false, timeoutMs: 2000 })), "blocked_address");
  const port = server.address().port;
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `https://localhost:${port}/decl` }, { allowPrivate: false, timeoutMs: 2000 })), "blocked_address");
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `https://[::1]:${port}/decl` }, { allowPrivate: false, timeoutMs: 2000 })), "blocked_address");
  assert.equal(await reason(info.fetchPaymentInfo({ address: wallet.address, endpointUrl: `${base}/decl` }, { allowPrivate: false, timeoutMs: 2000 })), "invalid_endpoint");
});

test("view：付款設定優先，讀不到時依實際紀錄，兩者都沒有為 unknown", () => {
  assert.deepEqual(info.view({ declared: true, checkedAt: 10, lastDelegatedPaymentAt: null }), { status: "supported", declared: true, checkedAt: 10, lastDelegatedPaymentAt: null });
  assert.deepEqual(info.view({ declared: false, checkedAt: 10, lastDelegatedPaymentAt: 5 }), { status: "unsupported", declared: false, checkedAt: 10, lastDelegatedPaymentAt: 5 });
  assert.deepEqual(info.view({ declared: null, checkedAt: 10, lastDelegatedPaymentAt: 5 }), { status: "supported", declared: null, checkedAt: 10, lastDelegatedPaymentAt: 5 });
  assert.deepEqual(info.view({ declared: null, checkedAt: 10, lastDelegatedPaymentAt: null }), { status: "unknown", declared: null, checkedAt: 10, lastDelegatedPaymentAt: null });
  assert.deepEqual(info.view(undefined), { status: "unknown", declared: null, checkedAt: null, lastDelegatedPaymentAt: null });
});

test("providerProbe.runOnce：成功與失敗都寫入；delegationFor 合併實際紀錄", async () => {
  const a = wallet.address;
  const b = other.address;
  const c = ethers.Wallet.createRandom().address;
  const prisma = {
    provider: {
      async findMany(q) {
        assert.equal(q.where.isActive, true);
        return [
          { address: a, endpointUrl: `${base}/decl` },
          { address: b, endpointUrl: `${base}/decl` }, // 回應的 provider 不是 b
          { address: c, endpointUrl: "http://example.invalid" },
        ];
      },
    },
    macaroonTicket: {
      async groupBy(q) {
        assert.deepEqual(q.where.mandateHash, { not: null });
        assert.equal(q.where.status, "SETTLED");
        return [{ providerAddress: b, _max: { settledAt: new Date(7000 * 1000) } }];
      },
    },
  };
  const out = await probe.runOnce({ prisma, fetchPaymentInfo: (p) => info.fetchPaymentInfo(p, fetchOpts) });
  assert.deepEqual(out, { providers: 3, supported: 1, unsupported: 0, failed: 2 });
  assert.equal(kv.size, 3);

  const got = await info.delegationFor([a, b, c]);
  assert.equal(got.get(a.toLowerCase()).status, "supported");
  assert.equal(got.get(a.toLowerCase()).declared, true);
  assert.ok(Number.isInteger(got.get(a.toLowerCase()).checkedAt));
  // b 的付款設定讀不到（回應是別人的），但有委託收款紀錄
  assert.deepEqual({ ...got.get(b.toLowerCase()), checkedAt: null }, { status: "supported", declared: null, checkedAt: null, lastDelegatedPaymentAt: 7000 });
  assert.equal(got.get(c.toLowerCase()).status, "unknown");
  // 沒有被讀過的供應商（快取裡沒有）為 unknown
  const d = ethers.Wallet.createRandom().address;
  assert.equal((await info.delegationFor([d])).get(d.toLowerCase()).status, "unknown");
});

test("providerProbe.runOnce：實際紀錄查詢失敗時照樣保存付款設定", async () => {
  const prisma = {
    provider: { findMany: async () => [{ address: wallet.address, endpointUrl: `${base}/plain` }] },
    macaroonTicket: { groupBy: async () => { throw new Error("db down"); } },
  };
  const out = await probe.runOnce({ prisma, fetchPaymentInfo: (p) => info.fetchPaymentInfo(p, fetchOpts) });
  assert.deepEqual(out, { providers: 1, supported: 0, unsupported: 1, failed: 0 });
  const got = (await info.delegationFor([wallet.address])).get(wallet.address.toLowerCase());
  assert.deepEqual({ ...got, checkedAt: null }, { status: "unsupported", declared: false, checkedAt: null, lastDelegatedPaymentAt: null });
});

test("delegationFor：Redis 出錯時退回沒有資料，不拋錯", async () => {
  const saved = redisClient.getClient;
  redisClient.getClient = () => ({
    async mget() {
      throw new Error("redis down");
    },
  });
  try {
    const got = await info.delegationFor([wallet.address]);
    assert.equal(got.get(wallet.address.toLowerCase()).status, "unknown");
  } finally {
    redisClient.getClient = saved;
  }
});
