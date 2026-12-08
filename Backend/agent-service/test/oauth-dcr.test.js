// test/oauth-dcr.test.js
// DCR（RFC 7591）：redirect_uri 白名單與公開客戶端的限制；authorization server 的 metadata。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkRedirectUri, CLAUDE_CALLBACK: CLAUDE_REDIRECT } = require("../src/oauth/redirect");
const { startApp, getJson, postJson, registerClient } = require("./helpers");

test("redirect_uri 白名單（純函式）：只有 claude.ai 的 callback 與 loopback 的 http", () => {
  const ok = [
    CLAUDE_REDIRECT,
    "http://localhost:8123/callback",
    "http://localhost/callback",
    "http://127.0.0.1:54321/oauth/callback",
    "http://127.0.0.1:1/",
    "http://localhost:8123/cb?x=1",
  ];
  for (const u of ok) assert.equal(checkRedirectUri(u).ok, true, `${u} 應該通過`);

  const bad = [
    "https://claude.ai/api/mcp/auth_callback/",
    "https://claude.ai/api/mcp/auth_callback?x=1",
    "https://claude.ai/other",
    "https://claude.com/api/mcp/auth_callback",
    "https://evil.example.com/cb",
    "http://claude.ai/api/mcp/auth_callback",
    "https://localhost:8123/cb",
    "http://localhost.evil.com/cb",
    "http://127.0.0.1.evil.com/cb",
    "http://evil.com/?h=localhost",
    "http://user:pw@localhost:8123/cb",
    "http://localhost:8123/cb#frag",
    "http://[::1]:8123/cb",
    "http://0.0.0.0:8123/cb",
    "http://192.168.1.5:8123/cb",
    "myapp://callback",
    "javascript:alert(1)",
    "data:text/html,x",
    "not a url",
    "",
    undefined,
    null,
    42,
  ];
  for (const u of bad) assert.equal(checkRedirectUri(u).ok, false, `${String(u)} 應該被拒絕`);
});

test("DCR：白名單內的 redirect_uri 註冊成功，回傳公開客戶端（沒有 client_secret）", async () => {
  const app = await startApp();
  try {
    const r = await registerClient(app);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.client_id, /^[0-9a-f-]{36}$/);
    assert.equal(r.body.token_endpoint_auth_method, "none");
    assert.equal(r.body.client_secret, undefined, "公開客戶端不發 client secret");
    assert.deepEqual(r.body.redirect_uris, [CLAUDE_REDIRECT]);
    assert.equal(r.headers.get("cache-control"), "no-store");

    const rec = await app.repo.getClient(r.body.client_id);
    assert.equal(rec.redirectHost, "claude.ai");
    assert.equal(rec.clientName, "Claude");

    const loop = await registerClient(app, { redirectUris: ["http://localhost:51234/callback", "http://127.0.0.1:51234/callback"] });
    assert.equal(loop.status, 201);
    assert.equal((await app.repo.getClient(loop.body.client_id)).redirectHost, "127.0.0.1");
  } finally {
    await app.close();
  }
});

test("DCR：沒寫 token_endpoint_auth_method 也一律當公開客戶端（SDK 預設會發 secret，這裡不採用）", async () => {
  const app = await startApp();
  try {
    const r = await postJson(`${app.base}/oauth/register`, { redirect_uris: [CLAUDE_REDIRECT] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.client_secret, undefined);
    assert.equal(r.body.token_endpoint_auth_method, "none");
  } finally {
    await app.close();
  }
});

test("DCR：白名單外的 redirect_uri、需要 secret 的客戶端、不支援的 grant 一律拒絕", async () => {
  const app = await startApp();
  try {
    for (const uri of ["https://evil.example.com/cb", "http://localhost.evil.com/cb", "myapp://cb", "https://claude.ai/api/mcp/auth_callback/x"]) {
      const r = await registerClient(app, { redirectUris: [uri] });
      assert.equal(r.status, 400, `${uri}：${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, "invalid_redirect_uri");
    }
    // 只要有一個不合格，整筆拒絕
    const mixed = await registerClient(app, { redirectUris: [CLAUDE_REDIRECT, "https://evil.example.com/cb"] });
    assert.equal(mixed.status, 400);
    // claude.ai 與 loopback 不可混用
    const both = await registerClient(app, { redirectUris: [CLAUDE_REDIRECT, "http://localhost:1/cb"] });
    assert.equal(both.status, 400);
    // 沒有 redirect_uris、太多筆
    assert.equal((await postJson(`${app.base}/oauth/register`, {})).status, 400);
    const many = await registerClient(app, { redirectUris: Array.from({ length: 6 }, (_, i) => `http://localhost:${3000 + i}/cb`) });
    assert.equal(many.status, 400);

    const secretClient = await registerClient(app, { extra: { token_endpoint_auth_method: "client_secret_post" } });
    assert.equal(secretClient.status, 400);
    assert.equal(secretClient.body.error, "invalid_client_metadata");
    const badGrant = await registerClient(app, { extra: { grant_types: ["client_credentials"] } });
    assert.equal(badGrant.status, 400);
    const badResp = await registerClient(app, { extra: { response_types: ["token"] } });
    assert.equal(badResp.status, 400);

    assert.equal(await app.repo.countClients(), 0, "被拒絕的註冊不留下任何紀錄");
  } finally {
    await app.close();
  }
});

test("DCR：client_name 不可信，會去掉控制字元並截短；總數有上限", async () => {
  const app = await startApp({ env: { MAX_CLIENTS: "2" } });
  try {
    const r = await registerClient(app, { clientName: "Claude\u0007\nAdmin " + "x".repeat(300) });
    assert.equal(r.status, 201);
    const rec = await app.repo.getClient(r.body.client_id);
    assert.ok(rec.clientName.length <= 100);
    assert.ok(!/[\u0000-\u001f]/.test(rec.clientName));
    assert.equal((await registerClient(app)).status, 201);
    const third = await registerClient(app);
    assert.equal(third.status, 400, JSON.stringify(third.body));
    assert.equal(third.body.error, "temporarily_unavailable");
  } finally {
    await app.close();
  }
});

test("RFC 8414 metadata：只宣告 S256、公開客戶端、授權碼與 refresh；端點都在 PUBLIC_BASE_URL 下", async () => {
  const app = await startApp();
  try {
    const m = await getJson(`${app.base}/.well-known/oauth-authorization-server`);
    assert.equal(m.status, 200);
    const { issuer, authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint } = m.body;
    assert.deepEqual(
      { issuer, authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint },
      {
        issuer: "https://agent.example.com",
        authorization_endpoint: "https://agent.example.com/oauth/authorize",
        token_endpoint: "https://agent.example.com/oauth/token",
        registration_endpoint: "https://agent.example.com/oauth/register",
        revocation_endpoint: "https://agent.example.com/oauth/revoke",
      },
    );
    assert.deepEqual(m.body.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(m.body.token_endpoint_auth_methods_supported, ["none"]);
    assert.deepEqual(m.body.response_types_supported, ["code"]);
    assert.deepEqual(m.body.grant_types_supported, ["authorization_code", "refresh_token"]);
  } finally {
    await app.close();
  }
});
