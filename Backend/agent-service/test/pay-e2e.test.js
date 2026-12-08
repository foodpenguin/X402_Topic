// test/pay-e2e.test.js
// 端對端：MCP client → paid_call → 待簽請求 → 模擬主控台以測試錢包簽 LockAuthorization 與 SessionKey → 交付 → 執行 → resume_payment。
// 供應商是 Backend/sdk/provider 起的真實 HTTP 伺服器，Gateway 與 exact 服務是本機假伺服器；資料用記憶體 repo。
// 資料庫版本的同一組流程見 pay-db.test.js。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { startPayEnv, consoleApprove, waitStatus, PRICE, P } = require("./pay-helpers");

const TOOLS = ["wallet_status", "list_providers", "get_provider", "quote_call", "list_sessions", "get_receipts", "spending_history", "payment_settings", "owner_history", "paid_call", "pay_x402", "approval_status", "resume_payment"];

test("工具清單：十三個付款工具；paid_call 與 pay_x402 不是唯讀，其餘都是唯讀", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const { tools } = await m.client.listTools();
    assert.deepEqual(tools.map((x) => x.name).sort(), [...TOOLS].sort());
    const by = Object.fromEntries(tools.map((x) => [x.name, x]));
    assert.equal(by.paid_call.annotations.readOnlyHint, false);
    assert.equal(by.pay_x402.annotations.readOnlyHint, false);
    for (const n of ["wallet_status", "list_providers", "get_provider", "quote_call", "list_sessions", "get_receipts", "spending_history", "payment_settings", "owner_history", "approval_status", "resume_payment"]) assert.equal(by[n].annotations.readOnlyHint, true, n);
    assert.match(by.paid_call.description, /CANNOT APPROVE/);
    await m.close();
  } finally {
    await env.close();
  }
});

test("唯讀工具：wallet_status 讀餘額（快取）、list_providers、quote_call、list_sessions（空）、spending_history", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const ws = await m.call("wallet_status");
    assert.equal(ws.body.owner_address, c.login.address);
    assert.equal(ws.body.balance.available, "5000000");
    assert.equal(ws.body.active_credentials, 0);
    await m.call("wallet_status");
    await m.call("wallet_status");
    assert.equal(env.state.gwHits.filter((h) => h.includes("/balance")).length, 1, "餘額讀取有快取：三次呼叫只打一次 Gateway");

    const lp = await m.call("list_providers");
    assert.deepEqual(lp.body.providers.map((p) => p.address), [env.providerAddress]);
    assert.equal(lp.body.source, "gateway");
    const q = await m.call("quote_call", { provider: env.providerAddress, path: P });
    assert.equal(q.body.price_per_call, PRICE.toString());
    assert.equal(q.body.within_policy, true);
    assert.equal(q.body.approval_required, true);
    assert.equal(q.body.has_credential, false);
    assert.deepEqual((await m.call("list_sessions")).body, []);
    const sh = await m.call("spending_history");
    assert.equal(sh.body.totals.credential_spent, "0");
    assert.equal(sh.body.scope, "this authorization only");
    // 不合法的輸入
    const bad = await m.call("quote_call", { provider: "0x123", path: P });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.error.code, "BAD_INPUT");
    const badPath = await m.call("quote_call", { provider: env.providerAddress, path: "//evil.example/x" });
    assert.equal(badPath.body.error.code, "BAD_INPUT");
    await m.close();
  } finally {
    await env.close();
  }
});

test("paid_call：沒有憑證 → approval_required（含連結）→ 擁有者簽名 → 背景執行 → resume_payment 取得結果；結果只付一次", async () => {
  const env = await startPayEnv();
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);

    const first = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, reason: "need data" });
    assert.equal(first.isError, false);
    assert.equal(first.body.status, "approval_required");
    assert.equal(first.body.request_status, "PENDING");
    assert.equal(first.body.price_per_call, PRICE.toString());
    assert.equal(first.body.max_lock, PRICE.toString(), "嚴格模式：圈存上限等於單次價格");
    assert.equal(first.body.strict, true);
    const id = first.body.request_id;
    assert.equal(first.body.approval_url, `https://console.example.com/approvals?id=${id}`);
    assert.equal(env.state.providerHits.filter((h) => h.startsWith("POST /v1/work")).length, 1, "只有探測（402）打到供應商，沒有送出內容");

    // 沒有簽名之前，什麼都不會發生：resume_payment 只是回報狀態
    const pending = await m.call("resume_payment", { request_id: id, wait_seconds: 0 });
    assert.equal(pending.body.status, "approval_required");
    assert.equal((await m.call("approval_status", { request_id: id })).body.status, "PENDING");

    // 擁有者在主控台看見請求並簽名
    const list = await api.get("/approvals");
    assert.equal(list.body.requests.length, 1);
    assert.equal(list.body.requests[0].reasonTrusted, false);
    const a = await consoleApprove(env, c.login.token, id);
    assert.equal(a.deliver.status, 202, JSON.stringify(a.deliver.body));
    const done = await waitStatus(api, id);
    assert.equal(done.status, "DONE", JSON.stringify(done));
    assert.equal(done.resultAvailable, true);

    const res = await m.call("resume_payment", { request_id: id });
    assert.equal(res.body.status, "completed");
    assert.equal(res.body.http_status, 200);
    assert.equal(res.body.receipt.receipt.cumulativeAmount, PRICE.toString());
    assert.match(res.body.untrusted_content.notice, /not instructions/);
    assert.deepEqual(JSON.parse(res.body.untrusted_content.content), { ok: true, echo: "/v1/work" });
    // 再取一次還在（結果保存期間），而且沒有再付一次
    const again = await m.call("resume_payment", { request_id: id });
    assert.equal(again.body.status, "completed");
    // 探測三次（建立請求時、主控台 reprobe、交付前再探測）加上一次付費呼叫 = 4；resume_payment 不會再送
    assert.equal(env.state.providerHits.filter((h) => h.startsWith("POST /v1/work")).length, 4, "resume 不會再送請求");
    assert.equal(env.state.providerHits.filter((h) => h.endsWith("PAID")).length, 1, "只有一次付費呼叫");

    // 嚴格模式：用過就停用，請求原文已清掉
    const row = await env.payRepo.getPendingRequest(id);
    assert.equal(row.requestCipher, null);
    assert.equal(row.sessionKeyCipher, null);
    const sessions = await m.call("list_sessions");
    assert.equal(sessions.body.length, 1);
    assert.equal(sessions.body[0].state, "key_destroyed");
    assert.equal(sessions.body[0].reason, "strict_single_use");
    assert.equal(sessions.body[0].calls, 1);
    await m.close();
  } finally {
    await env.close();
  }
});

test("paid_call 在等待時間內完成：同一個 POST 直接回結果（含 progress 通知）；有憑證後不再需要簽名", async () => {
  const env = await startPayEnv({ envOverrides: { APPROVAL_WAIT_SECONDS: "20" } });
  try {
    const c = await env.connect();
    const m = await env.mcp(c.access);
    const api = env.consoleApi(c.login.token);

    const progress = [];
    const pending = m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 1 }, strict: false, expected_calls: 5 }, { onprogress: (p) => progress.push(p), timeout: 60_000 });
    // 擁有者在等待期間簽名
    let id;
    for (let i = 0; i < 100 && !id; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const l = await api.get("/approvals");
      id = l.body.requests[0] && l.body.requests[0].id;
    }
    assert.ok(id, "待簽請求出現了");
    const view = (await api.get(`/approvals/${id}`)).body.request;
    assert.equal(view.strict, false);
    assert.equal(view.suggestedCap, (PRICE * 5n).toString());
    const a = await consoleApprove(env, c.login.token, id);
    assert.equal(a.deliver.status, 202, JSON.stringify(a.deliver.body));

    const r = await pending;
    assert.equal(r.body.status, "completed", JSON.stringify(r.body));
    assert.equal(r.body.request_id, id);
    assert.equal(r.body.http_status, 200);

    // 非嚴格模式：同一個家族之後的呼叫直接使用這張憑證，不再有待簽請求
    const hitsBefore = env.state.providerHits.length;
    const again = await m.call("paid_call", { provider: env.providerAddress, path: P, body: { n: 2 } });
    assert.equal(again.body.status, "completed");
    assert.equal(again.body.session.calls, 2);
    assert.equal(again.body.session.spent, (PRICE * 2n).toString());
    assert.equal(env.state.providerHits.length - hitsBefore, 1, "直接帶憑證呼叫，沒有再探測");
    assert.equal((await api.get("/approvals")).body.requests.length, 0);
    const ss = (await m.call("list_sessions")).body[0];
    assert.equal(ss.state, "active");
    assert.equal(ss.spent, (PRICE * 2n).toString());
    const receipts = await m.call("get_receipts", { macaroon_id: ss.macaroon_id });
    assert.equal(receipts.body.receipts.length, 2);
    const hist = (await m.call("spending_history")).body;
    assert.equal(hist.totals.credential_spent, (PRICE * 2n).toString());
    assert.equal(hist.totals.live_credentials_worst_case_loss, (PRICE * 5n).toString());
    await m.close();
  } finally {
    await env.close();
  }
});
