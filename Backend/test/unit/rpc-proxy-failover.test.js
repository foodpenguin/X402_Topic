// test/unit/rpc-proxy-failover.test.js
// 測試網 soak 以外的情境測試（t01～t06）都經過 test/integration/harness.js 的 RPC 故障注入代理，
// 所以備援端點必須在代理這一層也成立 —— 否則逗號分隔的清單會被當成一個網址，整個備援機制在
// L3 層失效。2026-11-18 的修正（TODO §19）之後補上的回歸測試。
//
// 用兩個假的 JSON-RPC 上游（純 http.Server），不需要 anvil、資料庫或網路。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { startRpcProxy } = require("../../test/integration/harness");

/**
 * 假上游：依 behave 回應。
 *   behave = { status, body }  固定回這個狀態與內容
 *   behave = "ok"             回合法的 JSON-RPC 結果，result 為 label
 */
function fakeUpstream(label, behave) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const call = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      hits.push(call.method);
      if (behave === "ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: call.id, jsonrpc: "2.0", result: label }));
        return;
      }
      res.writeHead(behave.status, { "content-type": "application/json" });
      res.end(behave.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ label, hits, server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const close = (s) => new Promise((r) => s.close(r));

async function rpc(url, method = "eth_blockNumber") {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
  });
  return { status: res.status, text: await res.text() };
}

test("代理：主要上游回 402（額度用盡）時改用備援，請求成功", async () => {
  // 2026-11-18 的實際情形：Infura 三條鏈都回 402 Payment Required
  const dead = await fakeUpstream("infura", { status: 402, body: '{"code":-32005,"message":"Payment Required"}' });
  const alive = await fakeUpstream("publicnode", "ok");
  const proxy = await startRpcProxy([dead.url, alive.url]);
  try {
    const r = await rpc(proxy.url);
    assert.equal(r.status, 200);
    assert.match(r.text, /publicnode/, "應該由備援上游回應");
    assert.equal(dead.hits.length, 1, "主要上游要先被試過一次");
    assert.equal(alive.hits.length, 1, "備援上游接手一次");
  } finally {
    await close(proxy.server);
    await close(dead.server);
    await close(alive.server);
  }
});

test("代理：主要上游回 429（節流）時改用備援", async () => {
  const throttled = await fakeUpstream("throttled", { status: 429, body: '{"code":-32005,"message":"Too Many Requests"}' });
  const alive = await fakeUpstream("backup", "ok");
  const proxy = await startRpcProxy([throttled.url, alive.url]);
  try {
    const r = await rpc(proxy.url);
    assert.equal(r.status, 200);
    assert.match(r.text, /backup/);
  } finally {
    await close(proxy.server);
    await close(throttled.server);
    await close(alive.server);
  }
});

test("代理：逗號分隔的字串與陣列等價（.env 的寫法可直接傳入）", async () => {
  const dead = await fakeUpstream("dead", { status: 402, body: "{}" });
  const alive = await fakeUpstream("alive", "ok");
  const proxy = await startRpcProxy(` ${dead.url} , ${alive.url} `);
  try {
    const r = await rpc(proxy.url);
    assert.equal(r.status, 200);
    assert.match(r.text, /alive/);
  } finally {
    await close(proxy.server);
    await close(dead.server);
    await close(alive.server);
  }
});

test("代理：全部上游都失敗時把上游的狀態碼回給用戶端（ethers 才能依狀態碼退避重試）", async () => {
  const a = await fakeUpstream("a", { status: 429, body: '{"message":"Too Many Requests"}' });
  const b = await fakeUpstream("b", { status: 402, body: '{"message":"Payment Required"}' });
  const proxy = await startRpcProxy([a.url, b.url]);
  try {
    const r = await rpc(proxy.url);
    assert.equal(r.status, 402, "最後一個上游的狀態碼要原樣回傳，不可包成 200");
    assert.equal(a.hits.length, 1);
    assert.equal(b.hits.length, 1);
  } finally {
    await close(proxy.server);
    await close(a.server);
    await close(b.server);
  }
});

test("代理：只有一個上游時行為不變（故障注入的語意不受備援機制影響）", async () => {
  const only = await fakeUpstream("only", { status: 429, body: '{"message":"Too Many Requests"}' });
  const proxy = await startRpcProxy(only.url);
  try {
    const r = await rpc(proxy.url);
    assert.equal(r.status, 429);
    assert.equal(only.hits.length, 1);
  } finally {
    await close(proxy.server);
    await close(only.server);
  }
});

test("代理：故障注入規則優先於轉送（drop 不會因為有備援而變成成功）", async () => {
  const alive1 = await fakeUpstream("one", "ok");
  const alive2 = await fakeUpstream("two", "ok");
  const proxy = await startRpcProxy([alive1.url, alive2.url]);
  proxy.faults.rules.push({ method: "eth_blockNumber", mode: "drop" });
  try {
    await assert.rejects(() => rpc(proxy.url), "drop 規則必須中斷連線，不得改送備援上游");
    assert.equal(alive1.hits.length, 0, "drop 不轉送");
    assert.equal(alive2.hits.length, 0, "drop 也不轉送給備援");
  } finally {
    await close(proxy.server);
    await close(alive1.server);
    await close(alive2.server);
  }
});

test("代理：沒有給任何上游時立刻拒絕（設定寫錯不要變成默默沒有備援）", async () => {
  await assert.rejects(() => startRpcProxy(""), /至少一個上游/);
  await assert.rejects(() => startRpcProxy([]), /至少一個上游/);
  await assert.rejects(() => startRpcProxy(" , , "), /至少一個上游/);
});
