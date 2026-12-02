// test/pay-keepalive.test.js
// paid_call 在同一個 POST 內等待擁有者簽名時的回應串流（規劃 §3.2 第 1 步、§10 實測：Cloudflare 125 秒沒有任何輸出就 524）。
//
// 研究結論（MCP SDK 1.32.2，無狀態 Streamable HTTP）：
//   1. POST 的回應是 SSE 串流，標頭在請求一進來就送出（Response 先交給 hono 的 node adapter，工具之後才執行）。
//   2. SDK 的 WebStandardStreamableHTTPServerTransport 內建保活：每 keepAliveMs（預設 15000）寫一行 SSE 註解 `: keepalive`，
//      與客戶端有沒有帶 progressToken 無關，無狀態模式下也有。我們以 SSE_KEEPALIVE_SECONDS（預設 20）設定。
//   3. 客戶端有帶 _meta.progressToken 時，工具另外送 notifications/progress（約每 10 秒一次），讓有「逾時以進度重置」行為的客戶端也不會逾時。
//   所以沒有 progressToken 時照樣不會因為沒有輸出而被切斷。以下直接讀原始的 SSE 位元組驗證。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { startPayEnv, P } = require("./pay-helpers");
const { authHeader } = require("./helpers");

/** 送 tools/call 並讀完整個 SSE 串流，記下每一塊到達的時間 */
async function rawCall(env, access, params) {
  const res = await fetch(`${env.app.base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...authHeader(access) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params }),
  });
  const t0 = Date.now();
  const chunks = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push({ ms: Date.now() - t0, text: dec.decode(value) });
  }
  return { status: res.status, type: res.headers.get("content-type"), chunks, text: chunks.map((c) => c.text).join("") };
}

const events = (text) =>
  text
    .split("\n\n")
    .map((b) => b.trim())
    .filter((b) => b.startsWith("event:") || b.startsWith("data:") || b.startsWith(":"));

test("等待簽名期間，回應串流持續有輸出（SSE 註解保活），客戶端沒有 progressToken 也一樣；最後回 approval_required", async () => {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "3", SSE_KEEPALIVE_SECONDS: "1" } });
  try {
    const c = await env.connect();
    const r = await rawCall(env, c.access, { name: "paid_call", arguments: { provider: env.providerAddress, path: P, body: { n: 1 } } });
    assert.equal(r.status, 200);
    assert.match(r.type, /text\/event-stream/);
    const keepalives = r.chunks.filter((x) => x.text.includes(": keepalive"));
    assert.ok(keepalives.length >= 2, `至少兩次保活，實際 ${keepalives.length}：${JSON.stringify(r.chunks.map((x) => x.ms))}`);
    // 保活之間的間隔不超過設定值的兩倍（遠低於 Cloudflare 的 125 秒）
    const times = r.chunks.map((x) => x.ms);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] < 2500, `輸出間隔過長：${times[i] - times[i - 1]} ms`);
    assert.ok(!r.text.includes("notifications/progress"), "沒有 progressToken 就不送 progress");
    // 最後一個事件是工具結果
    const msg = r.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
    const last = msg[msg.length - 1];
    assert.equal(last.id, 7);
    const body = JSON.parse(last.result.content[0].text);
    assert.equal(body.status, "approval_required");
    assert.ok(body.approval_url.startsWith("https://console.example.com/approvals?id="));
    assert.ok(r.chunks[r.chunks.length - 1].ms >= 2500, "確實等了約 3 秒才回應");
  } finally {
    await env.close();
  }
});

test("客戶端帶 progressToken：另外收到 notifications/progress（progress 遞增、帶 total 與說明）", async () => {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "3", SSE_KEEPALIVE_SECONDS: "1" } });
  try {
    const c = await env.connect();
    const r = await rawCall(env, c.access, { name: "paid_call", arguments: { provider: env.providerAddress, path: P, body: { n: 1 } }, _meta: { progressToken: "tok-1" } });
    const msgs = r.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
    const progress = msgs.filter((m) => m.method === "notifications/progress");
    assert.ok(progress.length >= 1, "至少一次 progress 通知");
    assert.equal(progress[0].params.progressToken, "tok-1");
    assert.equal(progress[0].params.total, 3);
    assert.match(progress[0].params.message, /approve/i);
    assert.ok(r.text.includes(": keepalive"), "保活註解行照樣送");
    assert.equal(JSON.parse(msgs[msgs.length - 1].result.content[0].text).status, "approval_required");
  } finally {
    await env.close();
  }
});

test("客戶端中途斷線：等待停止，但請求本身還在，之後可以用 approval_status 查", async () => {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "30", SSE_KEEPALIVE_SECONDS: "1" } });
  try {
    const c = await env.connect();
    const ac = new AbortController();
    const p = fetch(`${env.app.base}/mcp`, {
      method: "POST",
      signal: ac.signal,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...authHeader(c.access) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "paid_call", arguments: { provider: env.providerAddress, path: P } } }),
    }).then((res) => res.arrayBuffer()).catch(() => null);
    const api = env.consoleApi(c.login.token);
    let id;
    for (let i = 0; i < 100 && !id; i++) {
      await new Promise((r) => setTimeout(r, 50));
      id = (await api.get("/approvals")).body.requests[0]?.id;
    }
    assert.ok(id);
    ac.abort();
    await p;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await api.get(`/approvals/${id}`)).body.request.status, "PENDING", "請求沒有因為客戶端斷線而消失");
    const m = await env.mcp(c.access);
    assert.equal((await m.call("approval_status", { request_id: id })).body.status, "PENDING");
    await m.close();
  } finally {
    await env.close();
  }
});
