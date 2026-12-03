// test/mcp.test.js
// /mcp 與 metadata：401 與 WWW-Authenticate 的格式、resource 完全相符、撤銷後 401、權杖上下文，
// 以及用 MCP SDK 的 client 做端對端（含 SDK 自己的 OAuth 探索、DCR、PKCE，模擬 Claude 的連線方式）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { UnauthorizedError } = require("@modelcontextprotocol/sdk/client/auth.js");
const { startApp, siweLogin, authHeader, getJson, postJson, obtainTokens, postForm, refreshWith } = require("./helpers");

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const mcpHeaders = (token) => ({ accept: "application/json, text/event-stream", ...(token ? authHeader(token) : {}) });

// ---------------------------------------------------------------------------
// 401 與 WWW-Authenticate
// ---------------------------------------------------------------------------

test("/mcp 沒有權杖 → 401，WWW-Authenticate 只帶 resource_metadata（RFC 6750 §3.1：沒給憑證不帶 error）", async () => {
  const app = await startApp();
  try {
    const r = await postJson(`${app.base}/mcp`, INIT, mcpHeaders());
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), 'Bearer resource_metadata="https://agent.example.com/.well-known/oauth-protected-resource/mcp"');
    assert.equal(r.body.error, "invalid_token");
  } finally {
    await app.close();
  }
});

test("/mcp 權杖無效、亂寫、撤銷、過期 → 一律 401 並帶 resource_metadata", async () => {
  const app = await startApp({ env: { ACCESS_TOKEN_TTL_SECONDS: "60" } });
  const metadata = 'resource_metadata="https://agent.example.com/.well-known/oauth-protected-resource/mcp"';
  try {
    const cases = {
      亂碼: "Bearer x402a_nope",
      不是Bearer: "Basic abc",
      空的Bearer: "Bearer ",
      主控台權杖不能拿來用: `Bearer ${(await siweLogin(app)).token}`,
    };
    for (const [name, header] of Object.entries(cases)) {
      const r = await postJson(`${app.base}/mcp`, INIT, { accept: "application/json, text/event-stream", authorization: header });
      assert.equal(r.status, 401, name);
      const h = r.headers.get("www-authenticate");
      assert.match(h, /^Bearer error="invalid_token", error_description="[^"]+", resource_metadata="/, `${name}：${h}`);
      assert.ok(h.endsWith(metadata), name);
    }

    const t = await obtainTokens(app);
    const ok = await postJson(`${app.base}/mcp`, INIT, mcpHeaders(t.access));
    assert.equal(ok.status, 200);

    // 撤銷後立即 401（不是等到期）
    await postForm(`${app.base}/oauth/revoke`, { client_id: t.clientId, token: t.refresh });
    const revoked = await postJson(`${app.base}/mcp`, INIT, mcpHeaders(t.access));
    assert.equal(revoked.status, 401);
    assert.match(revoked.headers.get("www-authenticate"), /error_description="Access token has been revoked"/);
    assert.match(revoked.headers.get("www-authenticate"), new RegExp(metadata.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const t2 = await obtainTokens(app);
    app.clock.advance(61_000);
    const expired = await postJson(`${app.base}/mcp`, INIT, mcpHeaders(t2.access));
    assert.equal(expired.status, 401);
    assert.match(expired.headers.get("www-authenticate"), /Access token has expired/);
  } finally {
    await app.close();
  }
});

test("/mcp：主控台撤銷客戶端後，該客戶端的 access token 立即 401", async () => {
  const app = await startApp();
  try {
    const t = await obtainTokens(app);
    assert.equal((await postJson(`${app.base}/mcp`, INIT, mcpHeaders(t.access))).status, 200);
    await postJson(`${app.base}/console/clients/${t.clientId}/revoke`, {}, authHeader(t.login.token));
    assert.equal((await postJson(`${app.base}/mcp`, INIT, mcpHeaders(t.access))).status, 401);
  } finally {
    await app.close();
  }
});

test("/mcp：refresh 輪替後，新的 access token 可用；GET／DELETE 回 405；壞掉的 JSON 回 JSON-RPC 錯誤", async () => {
  const app = await startApp();
  try {
    const t = await obtainTokens(app);
    const r = await refreshWith(app, { clientId: t.clientId, refreshToken: t.refresh });
    assert.equal((await postJson(`${app.base}/mcp`, INIT, mcpHeaders(r.body.access_token))).status, 200);

    const get = await fetch(`${app.base}/mcp`, { headers: mcpHeaders(r.body.access_token) });
    assert.equal(get.status, 405);
    const del = await fetch(`${app.base}/mcp`, { method: "DELETE", headers: mcpHeaders(r.body.access_token) });
    assert.equal(del.status, 405);

    const bad = await fetch(`${app.base}/mcp`, { method: "POST", headers: { ...mcpHeaders(r.body.access_token), "content-type": "application/json" }, body: "{not json" });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, -32700);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// metadata
// ---------------------------------------------------------------------------

test("protected resource metadata：resource 完全等於 MCP_RESOURCE_URL；authorization_servers 只有一個；兩個路徑都有", async () => {
  const app = await startApp();
  try {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const r = await getJson(`${app.base}${path}`);
      assert.equal(r.status, 200, path);
      assert.equal(r.body.resource, "https://agent.example.com/mcp");
      assert.equal(r.body.resource, app.config.mcpResourceUrl);
      assert.deepEqual(r.body.authorization_servers, ["https://agent.example.com"]);
      assert.deepEqual(r.body.bearer_methods_supported, ["header"]);
    }
    // authorization_servers 指到的 issuer，與 authorization server metadata 的 issuer 相同
    const as = await getJson(`${app.base}/.well-known/oauth-authorization-server`);
    assert.equal(as.body.issuer, "https://agent.example.com");
  } finally {
    await app.close();
  }
});

test("自訂 MCP_RESOURCE_URL 路徑：metadata 路徑、WWW-Authenticate 與 /mcp 掛載點一起移動", async () => {
  const app = await startApp({ env: { MCP_RESOURCE_URL: "https://agent.example.com/api/v1/mcp" } });
  try {
    const prm = await getJson(`${app.base}/.well-known/oauth-protected-resource/api/v1/mcp`);
    assert.equal(prm.status, 200);
    assert.equal(prm.body.resource, "https://agent.example.com/api/v1/mcp");
    const r = await postJson(`${app.base}/api/v1/mcp`, INIT, mcpHeaders());
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), 'Bearer resource_metadata="https://agent.example.com/.well-known/oauth-protected-resource/api/v1/mcp"');
    assert.equal((await postJson(`${app.base}/mcp`, INIT, mcpHeaders())).status, 404);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 端對端：MCP SDK 的 client（自己做 OAuth 探索、DCR、PKCE），再呼叫 wallet_status
// ---------------------------------------------------------------------------

function makeAuthProvider(redirectUrl) {
  let info;
  let tokens;
  let verifier;
  const p = {
    captured: null,
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return { redirect_uris: [redirectUrl], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "sdk-test-client" };
    },
    clientInformation: () => info,
    saveClientInformation: (i) => {
      info = i;
    },
    tokens: () => tokens,
    saveTokens: (t) => {
      tokens = t;
    },
    redirectToAuthorization: (url) => {
      p.captured = url;
    },
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    codeVerifier: () => verifier,
  };
  return p;
}

test("端對端：SDK client 經 401 探索 → DCR → 授權 → 換權杖 → 呼叫 wallet_status；撤銷後再連被擋", async () => {
  const app = await startApp({ realBase: true });
  try {
    const mcpUrl = new URL(app.config.mcpResourceUrl);
    const provider = makeAuthProvider("http://localhost:8765/callback");

    // 第一次連線：沒有權杖 → 401 → SDK 做探索與註冊，並要求導向授權頁
    const transport1 = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    const client1 = new Client({ name: "sdk-test", version: "1.0.0" });
    await assert.rejects(client1.connect(transport1), (e) => e instanceof UnauthorizedError);
    assert.ok(provider.captured, "SDK 應該要求導向授權頁");
    assert.equal(provider.captured.origin + provider.captured.pathname, `${app.base}/oauth/authorize`);
    assert.equal(provider.captured.searchParams.get("resource"), app.config.mcpResourceUrl, "SDK 依 RFC 8707 帶上 resource");
    assert.equal(provider.captured.searchParams.get("code_challenge_method"), "S256");
    assert.equal(provider.clientInformation().client_secret, undefined);

    // 瀏覽器走到授權端點 → 轉到主控台 → 擁有者登入並同意 → 回到 redirect_uri
    const res = await fetch(provider.captured, { redirect: "manual" });
    assert.equal(res.status, 302);
    const consoleUrl = new URL(res.headers.get("location"));
    assert.equal(consoleUrl.origin, "https://console.example.com");
    const login = await siweLogin(app);
    const consent = await postJson(`${app.base}/console/oauth/consent`, { request_id: consoleUrl.searchParams.get("request"), approve: true }, authHeader(login.token));
    assert.equal(consent.status, 200, JSON.stringify(consent.body));
    const back = new URL(consent.body.redirect_url);
    assert.equal(back.origin + back.pathname, "http://localhost:8765/callback");
    assert.equal(back.searchParams.get("state"), provider.captured.searchParams.get("state"));

    await transport1.finishAuth(back.searchParams.get("code"));
    assert.ok(provider.tokens(), "SDK 應該已儲存權杖");

    // 帶權杖重新連線，呼叫工具
    const transport2 = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    const client2 = new Client({ name: "sdk-test", version: "1.0.0" });
    await client2.connect(transport2);
    const tools = await client2.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name), ["wallet_status"]);
    assert.equal(tools.tools[0].annotations.readOnlyHint, true);
    const result = await client2.callTool({ name: "wallet_status", arguments: {} });
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.ownerAddress, login.address, "上下文的擁有者來自權杖，不是參數");
    assert.equal(body.clientId, provider.clientInformation().client_id);
    await client2.close();

    // 擁有者在主控台撤銷這個客戶端 → 再連線被擋
    const list = await getJson(`${app.base}/console/clients`, { headers: authHeader(login.token) });
    assert.equal(list.body.clients.length, 1);
    assert.equal(list.body.clients[0].name, "sdk-test-client");
    await postJson(`${app.base}/console/clients/${list.body.clients[0].id}/revoke`, {}, authHeader(login.token));
    const client3 = new Client({ name: "sdk-test", version: "1.0.0" });
    const transport3 = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    // SDK 先試 refresh：伺服器回 invalid_grant（已撤銷），SDK 拋出對應的錯誤，或要求重新授權；兩者都代表連不上
    await assert.rejects(client3.connect(transport3), (e) => e instanceof UnauthorizedError || /invalid_grant|revoked|InvalidGrant/i.test(`${e.name} ${e.message}`));
  } finally {
    await app.close();
  }
});

test("工具的請求上下文只來自權杖：兩個不同擁有者各自看到自己的位址與客戶端", async () => {
  const app = await startApp({ realBase: true });
  try {
    const a = await obtainTokens(app);
    const b = await obtainTokens(app);
    const call = async (access) => {
      const transport = new StreamableHTTPClientTransport(new URL(app.config.mcpResourceUrl), { requestInit: { headers: authHeader(access) } });
      const client = new Client({ name: "t", version: "1" });
      await client.connect(transport);
      const r = await client.callTool({ name: "wallet_status", arguments: { ownerAddress: "0x" + "1".repeat(40) } });
      await client.close();
      return JSON.parse(r.content[0].text);
    };
    const ra = await call(a.access);
    const rb = await call(b.access);
    assert.equal(ra.ownerAddress, a.login.address);
    assert.equal(ra.clientId, a.clientId);
    assert.equal(rb.ownerAddress, b.login.address);
    assert.equal(rb.clientId, b.clientId);
    assert.notEqual(ra.ownerAddress, rb.ownerAddress);
  } finally {
    await app.close();
  }
});

test("registerTools 可替換；工具拿得到 { ownerAddress, clientId, tokenId }", async () => {
  const { contextFromAuthInfo } = require("../src/mcp/tools");
  let seen;
  const app = await startApp({
    realBase: true,
    registerTools: (server) => {
      server.registerTool("whoami", { description: "ctx" }, async (extra) => {
        seen = contextFromAuthInfo(extra.authInfo);
        return { content: [{ type: "text", text: "ok" }] };
      });
    },
  });
  try {
    const t = await obtainTokens(app);
    const transport = new StreamableHTTPClientTransport(new URL(app.config.mcpResourceUrl), { requestInit: { headers: authHeader(t.access) } });
    const client = new Client({ name: "t", version: "1" });
    await client.connect(transport);
    await client.callTool({ name: "whoami", arguments: {} });
    await client.close();
    assert.equal(seen.ownerAddress, t.login.address);
    assert.equal(seen.clientId, t.clientId);
    assert.ok(seen.tokenId && seen.familyId);
    assert.throws(() => contextFromAuthInfo({ clientId: "c", extra: {} }), /缺少已驗證/);
    assert.throws(() => contextFromAuthInfo(undefined), /缺少已驗證/);
  } finally {
    await app.close();
  }
});
