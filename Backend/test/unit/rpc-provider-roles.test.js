// test/unit/rpc-provider-roles.test.js
// 2026-11-18 第二輪修正的回歸測試（TODO §19.6）。
//
// 第一輪把 ethers.FallbackProvider 當成全系統共用的 provider，造成兩個問題：
//   1. 啟動即崩潰：verifyDeployment 以 provider.send("eth_chainId") 核對節點的鏈，而 FallbackProvider
//      沒有 send()。Gateway 三個行程（api、indexer、workers）在 soak 重啟時全部 fatal 退出。
//      單元與整合測試都只給單一端點，所以沒有測到。
//   2. 設計缺陷：送交易的路徑（txpool 的 nonce、收據、交易池、廣播）依「同一個節點的一致視角」設計，
//      FallbackProvider 每次呼叫會在多個節點間切換或同時送出，交易池是節點各自的。
//
// 修正後的分工：getProvider() 固定是主要端點的單一 JsonRpcProvider；區塊掃描以 pickScanEndpoint() 每輪挑一個端點
// （2026-11-19 起不再用 FallbackProvider，見 src/chain/scanEndpoints.js 與 test/unit/rpc-scan-endpoints.test.js）。
// 這裡用本機的假 JSON-RPC 伺服器驗證，不需要 anvil 或網路。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const { ethers } = require("ethers");

/** 假節點：eth_chainId 回 chainIdHex；status 非 200 時一律回該狀態（模擬額度用盡等） */
function fakeNode({ chainIdHex = "0x14a34", status = 200 } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const list = Array.isArray(body) ? body : [body];
      for (const c of list) calls.push(c.method);
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end('{"code":-32005,"message":"Payment Required"}');
        return;
      }
      const answer = (c) => ({ id: c.id, jsonrpc: "2.0", result: c.method === "eth_chainId" ? chainIdHex : "0x1" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(body) ? list.map(answer) : answer(body)));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/v3/SECRETKEY0123456789` })));
}
const close = (s) => new Promise((r) => s.close(r));

/** 以隔離的環境變數重新載入 config 與 chain（兩者都在 require 時讀設定） */
function loadChain(env) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(RPC_URL|RPC_URL_FALLBACKS|CHAIN_ID|DEPLOYMENT_MANIFEST|CROSSCHAIN_)/.test(k)) delete process.env[k];
  Object.assign(process.env, { X402_ENV_FILE: "none", CHAIN_ID: "84532" }, env);
  const keys = ["../../src/core/config.js", "../../src/chain/index.js"].map((p) => path.resolve(__dirname, p));
  for (const k of keys) delete require.cache[k];
  try {
    return require("../../src/chain");
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("有備援端點時，共用的 getProvider() 仍是單一 JsonRpcProvider（有 send()，送交易固定在主要端點）", async () => {
  const a = await fakeNode();
  const b = await fakeNode();
  const chain = loadChain({ RPC_URL: a.url, RPC_URL_FALLBACKS: b.url });
  try {
    const p = chain.getProvider();
    assert.ok(p instanceof ethers.JsonRpcProvider, "getProvider() 必須是 JsonRpcProvider，不是 FallbackProvider");
    assert.equal(typeof p.send, "function", "verifyDeployment 與其他原始 RPC 呼叫需要 send()");
    assert.equal(p, chain.getEndpoints()[0].provider, "getProvider() 就是主要端點自己的 provider");
    // 實際送一個請求：只打到主要端點
    await p.send("eth_chainId", []);
    assert.equal(a.calls.length, 1);
    assert.equal(b.calls.length, 0, "主要端點正常時不應該碰到備援");
  } finally {
    chain.resetProvider();
    await close(a.server);
    await close(b.server);
  }
});

test("有備援端點時，區塊掃描每輪挑一個端點自己的 JsonRpcProvider；平常是主要端點，只有一個端點時就是 getProvider()", async () => {
  const a = await fakeNode();
  const b = await fakeNode();
  const multi = loadChain({ RPC_URL: a.url, RPC_URL_FALLBACKS: b.url });
  try {
    const picked = multi.pickScanEndpoint();
    assert.equal(picked.index, 0);
    assert.equal(picked.provider, multi.getEndpoints()[0].provider, "掃描用的是端點自己的 provider，不是會逐請求切換節點的 FallbackProvider");
    assert.ok(!(picked.provider instanceof ethers.FallbackProvider));
  } finally {
    multi.resetProvider();
  }
  const single = loadChain({ RPC_URL: a.url });
  try {
    assert.equal(single.pickScanEndpoint().provider, single.getProvider(), "單一端點時掃描與送交易用同一個物件，行為與修改前完全相同");
  } finally {
    single.resetProvider();
    await close(a.server);
    await close(b.server);
  }
});

test("checkEndpointChainIds：逐一問每個節點、依輸入順序回傳，主要端點是 results[0]", async () => {
  const good = await fakeNode({ chainIdHex: "0x14a34" }); // 84532
  const wrong = await fakeNode({ chainIdHex: "0x1" }); // 主網
  const dead = await fakeNode({ status: 402 });
  const chain = loadChain({ RPC_URL: good.url });
  try {
    const mk = (url) => ({ url, provider: new ethers.JsonRpcProvider(url, 84532, { staticNetwork: true }) });
    const eps = [mk(good.url), mk(wrong.url), mk(dead.url)];
    const r = await chain.checkEndpointChainIds(eps, 84532);
    assert.deepEqual(
      r.results.map((x) => x.status),
      ["ok", "wrong", "unreachable"],
      "結果要與輸入同順序，才能可靠地認出主要端點"
    );
    assert.equal(r.results[1].chainId, 1);
    assert.equal(good.calls.filter((m) => m === "eth_chainId").length, 1, "必須真的問節點（staticNetwork 下 getNetwork() 不會問）");
    for (const x of r.results) {
      assert.ok(!JSON.stringify(x).includes("SECRETKEY"), "結果不得含網址裡的金鑰");
      assert.ok(!/https?:\/\//.test(x.label), "label 只有主機名");
    }
    for (const e of eps) e.provider.destroy();
  } finally {
    chain.resetProvider();
    await close(good.server);
    await close(wrong.server);
    await close(dead.server);
  }
});

test("同一主機的兩個端點不會被混淆（用順序而不是主機名認出主要端點）", async () => {
  // 兩把不同金鑰的 lb.drpc.live 就是這種情形：主機名相同、路徑不同
  const dead = await fakeNode({ status: 402 });
  const good = await fakeNode();
  const chain = loadChain({ RPC_URL: good.url });
  try {
    const host = "127.0.0.1";
    const mk = (url) => ({ url, provider: new ethers.JsonRpcProvider(url, 84532, { staticNetwork: true }) });
    const eps = [mk(dead.url), mk(good.url)];
    const r = await chain.checkEndpointChainIds(eps, 84532);
    assert.ok(r.results[0].label.startsWith(host) && r.results[1].label.startsWith(host));
    assert.equal(r.results[0].status, "unreachable", "主要端點是第一個，即使它與第二個同主機");
    assert.equal(r.results[1].status, "ok");
    for (const e of eps) e.provider.destroy();
  } finally {
    chain.resetProvider();
    await close(dead.server);
    await close(good.server);
  }
});
