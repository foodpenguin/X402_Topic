// test/oauth-flow.test.js
// OAuth 2.1 授權碼流程：註冊 → /oauth/authorize 轉址到主控台 → 主控台同意 → /oauth/token。
// 正例之外涵蓋：PKCE 失敗、授權碼重用、redirect 不符、resource 不符、拒絕授權、refresh 輪替與重用偵測、撤銷、客戶端清單。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sha256Hex } = require("../src/util/crypto");
const {
  CLAUDE_REDIRECT,
  startApp,
  siweLogin,
  authHeader,
  getJson,
  postJson,
  postForm,
  registerClient,
  authorize,
  pkcePair,
  fullFlow,
  exchangeCode,
  refreshWith,
  obtainTokens,
} = require("./helpers");

const RESOURCE = "https://agent.example.com/mcp";

// ---------------------------------------------------------------------------
// /oauth/authorize
// ---------------------------------------------------------------------------

test("authorize：參數正確就 302 轉址到主控台的授權頁（帶 request），state 不外洩給主控台以外的地方", async () => {
  const app = await startApp();
  try {
    const reg = await registerClient(app);
    const { challenge } = pkcePair();
    const a = await authorize(app, { clientId: reg.body.client_id, challenge, resource: RESOURCE });
    assert.equal(a.status, 302);
    const loc = new URL(a.location);
    assert.equal(loc.origin + loc.pathname, "https://console.example.com/agents/authorize");
    const id = loc.searchParams.get("request");
    assert.ok(id && id.length >= 20);
    assert.equal(loc.searchParams.get("state"), null, "state 留在伺服器端，不放進主控台網址");
    const rec = await app.repo.getAuthRequest(id);
    assert.equal(rec.state, "st-1");
    assert.equal(rec.resource, RESOURCE);
  } finally {
    await app.close();
  }
});

test("authorize：PKCE 只接受 S256（plain 或缺少都拒絕）", async () => {
  const app = await startApp();
  try {
    const reg = await registerClient(app);
    const { challenge } = pkcePair();
    const plain = await authorize(app, { clientId: reg.body.client_id, challenge, method: "plain" });
    assert.equal(plain.status, 302);
    const loc = new URL(plain.location);
    assert.equal(loc.origin + loc.pathname, CLAUDE_REDIRECT, "錯誤轉址回客戶端的 redirect_uri");
    assert.equal(loc.searchParams.get("error"), "invalid_request");
    assert.equal(loc.searchParams.get("state"), "st-1");

    const q = new URLSearchParams({ response_type: "code", client_id: reg.body.client_id, redirect_uri: CLAUDE_REDIRECT });
    const none = await fetch(`${app.base}/oauth/authorize?${q}`, { redirect: "manual" });
    assert.equal(new URL(none.headers.get("location")).searchParams.get("error"), "invalid_request");

    const shortChallenge = await authorize(app, { clientId: reg.body.client_id, challenge: "abc" });
    assert.equal(new URL(shortChallenge.location).searchParams.get("error"), "invalid_request");
    assert.equal(app.repo.kind, "memory");
  } finally {
    await app.close();
  }
});

test("authorize：redirect_uri 未註冊／client_id 未知 → 直接 400，不轉址", async () => {
  const app = await startApp();
  try {
    const reg = await registerClient(app);
    const { challenge } = pkcePair();
    const bad = await authorize(app, { clientId: reg.body.client_id, redirectUri: "https://evil.example.com/cb", challenge });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "invalid_request");
    const unknown = await authorize(app, { clientId: "no-such-client", challenge });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, "invalid_client");
  } finally {
    await app.close();
  }
});

test("authorize：loopback 客戶端可以用不同的埠（RFC 8252），路徑必須相符", async () => {
  const app = await startApp();
  try {
    const reg = await registerClient(app, { redirectUris: ["http://localhost:1111/callback"] });
    const { challenge } = pkcePair();
    const okPort = await authorize(app, { clientId: reg.body.client_id, redirectUri: "http://localhost:2222/callback", challenge });
    assert.equal(okPort.status, 302);
    assert.equal(new URL(okPort.location).origin, "https://console.example.com");
    const badPath = await authorize(app, { clientId: reg.body.client_id, redirectUri: "http://localhost:2222/other", challenge });
    assert.equal(badPath.status, 400);
    const badHost = await authorize(app, { clientId: reg.body.client_id, redirectUri: "http://127.0.0.1:2222/callback", challenge });
    assert.equal(badHost.status, 400);
  } finally {
    await app.close();
  }
});

test("authorize：resource 若有帶，必須完全等於 MCP_RESOURCE_URL（invalid_target）；沒帶不算錯", async () => {
  const app = await startApp();
  try {
    const reg = await registerClient(app);
    const { challenge } = pkcePair();
    for (const bad of ["https://agent.example.com/other", "https://evil.example.com/mcp", "https://agent.example.com/mcp/x", "https://agent.example.com"]) {
      const a = await authorize(app, { clientId: reg.body.client_id, challenge, resource: bad });
      assert.equal(a.status, 302);
      const loc = new URL(a.location);
      assert.equal(loc.origin + loc.pathname, CLAUDE_REDIRECT, `${bad} 應被拒絕`);
      assert.equal(loc.searchParams.get("error"), "invalid_target");
    }
    const ok = await authorize(app, { clientId: reg.body.client_id, challenge, resource: RESOURCE });
    assert.equal(new URL(ok.location).origin, "https://console.example.com");
    const noResource = await authorize(app, { clientId: reg.body.client_id, challenge });
    assert.equal(new URL(noResource.location).origin, "https://console.example.com");
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 主控台同意
// ---------------------------------------------------------------------------

test("主控台同意：需要登入；請求內容可讀；同意回傳含 code 與 state 的網址；請求只能用一次", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const reg = await registerClient(app, { clientName: "Totally Claude" });
    const { challenge } = pkcePair();
    const a = await authorize(app, { clientId: reg.body.client_id, challenge, resource: RESOURCE });
    const requestId = new URL(a.location).searchParams.get("request");

    assert.equal((await getJson(`${app.base}/console/oauth/request/${requestId}`)).status, 401);
    assert.equal((await postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve: true })).status, 401);

    const view = await getJson(`${app.base}/console/oauth/request/${requestId}`, { headers: authHeader(login.token) });
    assert.equal(view.status, 200);
    assert.equal(view.body.client.name, "Totally Claude");
    assert.equal(view.body.client.nameTrusted, false);
    assert.equal(view.body.client.redirectHost, "claude.ai");
    assert.equal(view.body.resource, RESOURCE);

    const bad = await postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve: "yes" }, authHeader(login.token));
    assert.equal(bad.status, 400);

    const ok = await postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve: true }, authHeader(login.token));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const back = new URL(ok.body.redirect_url);
    assert.equal(back.origin + back.pathname, CLAUDE_REDIRECT);
    assert.match(back.searchParams.get("code"), /^x402code_/);
    assert.equal(back.searchParams.get("state"), "st-1");

    const again = await postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve: true }, authHeader(login.token));
    assert.equal(again.status, 400);
    assert.equal((await getJson(`${app.base}/console/oauth/request/${requestId}`, { headers: authHeader(login.token) })).status, 404);

    // 授權碼只存雜湊
    assert.equal((await app.repo.consumeAuthCode(back.searchParams.get("code"), app.clock.now())).status, "not_found");
  } finally {
    await app.close();
  }
});

test("主控台拒絕：轉址帶 error=access_denied 與 state；之後同一個請求不能再同意", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token, approve: false });
    assert.equal(flow.consent.status, 200);
    assert.equal(flow.consent.body.approved, false);
    assert.equal(flow.back.searchParams.get("error"), "access_denied");
    assert.equal(flow.back.searchParams.get("state"), "st-1");
    assert.equal(flow.back.searchParams.get("code"), null);
    const retry = await postJson(`${app.base}/console/oauth/consent`, { request_id: flow.requestId, approve: true }, authHeader(login.token));
    assert.equal(retry.status, 400);
  } finally {
    await app.close();
  }
});

test("主控台同意：請求過期後不能同意", async () => {
  const app = await startApp({ env: { AUTH_REQUEST_TTL_SECONDS: "60" } });
  try {
    const login = await siweLogin(app);
    const reg = await registerClient(app);
    const { challenge } = pkcePair();
    const a = await authorize(app, { clientId: reg.body.client_id, challenge });
    const requestId = new URL(a.location).searchParams.get("request");
    app.clock.advance(61_000);
    const r = await postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve: true }, authHeader(login.token));
    assert.equal(r.status, 400);
    assert.equal((await getJson(`${app.base}/console/oauth/request/${requestId}`, { headers: authHeader(login.token) })).status, 404);
  } finally {
    await app.close();
  }
});

test("主控台同意：並行同意同一個請求，只有一個拿到授權碼", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const reg = await registerClient(app);
    const { challenge } = pkcePair();
    const a = await authorize(app, { clientId: reg.body.client_id, challenge });
    const requestId = new URL(a.location).searchParams.get("request");
    const rs = await Promise.all([1, 2, 3, 4].map(() => postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve: true }, authHeader(login.token))));
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// /oauth/token：authorization_code
// ---------------------------------------------------------------------------

test("完整流程：換到不透明的 access／refresh token；回應含 expires_in；資料庫只存雜湊", async () => {
  const app = await startApp();
  try {
    const { tok, login, flow } = await obtainTokens(app, { resource: RESOURCE });
    assert.equal(tok.status, 200, JSON.stringify(tok.body));
    assert.equal(tok.body.token_type, "Bearer");
    assert.equal(tok.body.expires_in, 3600);
    assert.match(tok.body.access_token, /^x402a_[A-Za-z0-9_-]{43}$/);
    assert.match(tok.body.refresh_token, /^x402r_[A-Za-z0-9_-]{43}$/);
    assert.equal(tok.headers.get("cache-control"), "no-store");

    const accessRec = await app.repo.getAccessTokenByHash(sha256Hex(tok.body.access_token));
    assert.equal(accessRec.ownerAddress, login.address.toLowerCase());
    assert.equal(accessRec.clientId, flow.clientId);
    assert.equal(accessRec.expiresAt.getTime(), app.clock.ms() + 3600_000);
    assert.equal(await app.repo.getAccessTokenByHash(tok.body.access_token), null, "明文不在資料庫");
    const refreshRec = await app.repo.getRefreshTokenByHash(sha256Hex(tok.body.refresh_token));
    assert.equal(refreshRec.familyId, accessRec.familyId);
  } finally {
    await app.close();
  }
});

test("token：PKCE 驗證失敗 → invalid_grant，而且授權碼被燒掉（正確的 verifier 也不能再用）", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const wrong = await exchangeCode(app, { ...flow, verifier: pkcePair().verifier });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, "invalid_grant");
    const right = await exchangeCode(app, flow);
    assert.equal(right.status, 400);
    assert.equal(right.body.error, "invalid_grant");
  } finally {
    await app.close();
  }
});

test("token：code_verifier 缺少或格式不合 → 失敗", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const noVerifier = await postForm(`${app.base}/oauth/token`, { grant_type: "authorization_code", client_id: flow.clientId, code: flow.code, redirect_uri: CLAUDE_REDIRECT });
    assert.equal(noVerifier.status, 400);
    const flow2 = await fullFlow(app, { consoleToken: login.token });
    const shortVerifier = await exchangeCode(app, { ...flow2, verifier: "short" });
    assert.equal(shortVerifier.status, 400);
    assert.equal(shortVerifier.body.error, "invalid_grant");
  } finally {
    await app.close();
  }
});

test("token：授權碼重用 → 第二次失敗，並撤銷第一次換出的權杖", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const first = await exchangeCode(app, flow);
    assert.equal(first.status, 200);
    const second = await exchangeCode(app, flow);
    assert.equal(second.status, 400);
    assert.equal(second.body.error, "invalid_grant");

    // 第一次換到的 refresh 與 access 都被撤銷
    const r = await refreshWith(app, { clientId: flow.clientId, refreshToken: first.body.refresh_token });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_grant");
    await assert.rejects(app.oauth.verifyAccessToken(first.body.access_token), /revoked/);
  } finally {
    await app.close();
  }
});

test("token：授權碼過期 → invalid_grant", async () => {
  const app = await startApp({ env: { AUTH_CODE_TTL_SECONDS: "60" } });
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    app.clock.advance(61_000);
    const r = await exchangeCode(app, flow);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_grant");
  } finally {
    await app.close();
  }
});

test("token：redirect_uri 與授權請求不符 → invalid_grant（授權碼同時作廢）", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token, redirectUri: "http://localhost:1111/callback" });
    const r = await exchangeCode(app, { ...flow, redirectUri: "http://localhost:2222/callback" });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_grant");
    const again = await exchangeCode(app, flow);
    assert.equal(again.status, 400);
  } finally {
    await app.close();
  }
});

test("token：授權碼只能由原本的客戶端兌換", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const other = await registerClient(app);
    const r = await exchangeCode(app, { ...flow, clientId: other.body.client_id });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_grant");
  } finally {
    await app.close();
  }
});

test("token：resource 不符 → invalid_target；相符或沒帶都成功", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token, resource: RESOURCE });
    const bad = await exchangeCode(app, { ...flow, resource: "https://agent.example.com/other" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "invalid_target");

    const flow2 = await fullFlow(app, { consoleToken: login.token, resource: RESOURCE });
    assert.equal((await exchangeCode(app, { ...flow2, resource: RESOURCE })).status, 200);
    const flow3 = await fullFlow(app, { consoleToken: login.token });
    assert.equal((await exchangeCode(app, flow3)).status, 200);
  } finally {
    await app.close();
  }
});

test("token：不支援的 grant_type、未知的 client、亂碼授權碼", async () => {
  const app = await startApp();
  try {
    const reg = await registerClient(app);
    const cc = await postForm(`${app.base}/oauth/token`, { grant_type: "client_credentials", client_id: reg.body.client_id });
    assert.equal(cc.status, 400);
    assert.equal(cc.body.error, "unsupported_grant_type");
    const unknown = await postForm(`${app.base}/oauth/token`, { grant_type: "authorization_code", client_id: "nope", code: "x", code_verifier: "y" });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, "invalid_client");
    const junk = await exchangeCode(app, { clientId: reg.body.client_id, code: "x402code_junk", verifier: pkcePair().verifier });
    assert.equal(junk.status, 400);
    assert.equal(junk.body.error, "invalid_grant");
    const get = await fetch(`${app.base}/oauth/token`);
    assert.equal(get.status, 405);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// refresh token
// ---------------------------------------------------------------------------

test("refresh：每次都輪替；新的 access token 可用，舊的 refresh token 不能再用", async () => {
  const app = await startApp();
  try {
    const { clientId, refresh, tok } = await obtainTokens(app);
    const r1 = await refreshWith(app, { clientId, refreshToken: refresh, resource: RESOURCE });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.notEqual(r1.body.refresh_token, refresh);
    assert.notEqual(r1.body.access_token, tok.body.access_token);
    assert.equal(r1.body.expires_in, 3600);
    const info = await app.oauth.verifyAccessToken(r1.body.access_token);
    const info0 = await app.oauth.verifyAccessToken(tok.body.access_token);
    assert.equal(info.extra.familyId, info0.extra.familyId, "同一個授權家族");
    assert.notEqual(info.extra.tokenId, info0.extra.tokenId);

    const r2 = await refreshWith(app, { clientId, refreshToken: r1.body.refresh_token });
    assert.equal(r2.status, 200);
  } finally {
    await app.close();
  }
});

test("refresh 重用偵測：舊的 refresh token 被重用 → 失敗並撤銷整個家族（包含最新的 refresh 與 access）", async () => {
  const app = await startApp();
  try {
    const { clientId, refresh } = await obtainTokens(app);
    const r1 = await refreshWith(app, { clientId, refreshToken: refresh });
    assert.equal(r1.status, 200);

    const replay = await refreshWith(app, { clientId, refreshToken: refresh });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");

    const latest = await refreshWith(app, { clientId, refreshToken: r1.body.refresh_token });
    assert.equal(latest.status, 400, "家族已撤銷，最新的 refresh token 也不能用");
    await assert.rejects(app.oauth.verifyAccessToken(r1.body.access_token), /revoked/);
  } finally {
    await app.close();
  }
});

test("refresh：並行送同一個 refresh token，最多一個成功，其餘觸發重用偵測", async () => {
  const app = await startApp();
  try {
    const { clientId, refresh } = await obtainTokens(app);
    const rs = await Promise.all([1, 2, 3].map(() => refreshWith(app, { clientId, refreshToken: refresh })));
    assert.ok(rs.filter((r) => r.status === 200).length <= 1);
    assert.ok(rs.filter((r) => r.status === 400).length >= 2);
  } finally {
    await app.close();
  }
});

test("refresh：過期、別的客戶端、resource 不符、亂碼", async () => {
  const app = await startApp({ env: { REFRESH_TOKEN_TTL_SECONDS: "120" } });
  try {
    const a = await obtainTokens(app);
    const b = await registerClient(app);
    const wrongClient = await refreshWith(app, { clientId: b.body.client_id, refreshToken: a.refresh });
    assert.equal(wrongClient.status, 400);
    assert.equal(wrongClient.body.error, "invalid_grant");
    const wrongResource = await refreshWith(app, { clientId: a.clientId, refreshToken: a.refresh, resource: "https://agent.example.com/other" });
    assert.equal(wrongResource.body.error, "invalid_target");
    assert.equal((await refreshWith(app, { clientId: a.clientId, refreshToken: "x402r_junk" })).status, 400);
    app.clock.advance(121_000);
    const expired = await refreshWith(app, { clientId: a.clientId, refreshToken: a.refresh });
    assert.equal(expired.status, 400);
    assert.equal(expired.body.error, "invalid_grant");
  } finally {
    await app.close();
  }
});

test("access token 到期後無效；refresh 之後換到新的", async () => {
  const app = await startApp({ env: { ACCESS_TOKEN_TTL_SECONDS: "60" } });
  try {
    const { access, refresh, clientId } = await obtainTokens(app);
    await app.oauth.verifyAccessToken(access);
    app.clock.advance(61_000);
    await assert.rejects(app.oauth.verifyAccessToken(access), /expired/);
    const r = await refreshWith(app, { clientId, refreshToken: refresh });
    assert.equal(r.status, 200);
    await app.oauth.verifyAccessToken(r.body.access_token);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 撤銷
// ---------------------------------------------------------------------------

test("/oauth/revoke（RFC 7009）：撤銷 refresh 或 access 都停用整個家族；不存在的權杖照樣回 200", async () => {
  const app = await startApp();
  try {
    const t = await obtainTokens(app);
    const bogus = await postForm(`${app.base}/oauth/revoke`, { client_id: t.clientId, token: "x402r_nope" });
    assert.equal(bogus.status, 200);

    const rev = await postForm(`${app.base}/oauth/revoke`, { client_id: t.clientId, token: t.refresh, token_type_hint: "refresh_token" });
    assert.equal(rev.status, 200);
    await assert.rejects(app.oauth.verifyAccessToken(t.access), /revoked/);
    assert.equal((await refreshWith(app, { clientId: t.clientId, refreshToken: t.refresh })).status, 400);

    const t2 = await obtainTokens(app);
    assert.equal((await postForm(`${app.base}/oauth/revoke`, { client_id: t2.clientId, token: t2.access })).status, 200);
    await assert.rejects(app.oauth.verifyAccessToken(t2.access), /revoked/);
    assert.equal((await refreshWith(app, { clientId: t2.clientId, refreshToken: t2.refresh })).status, 400);
  } finally {
    await app.close();
  }
});

test("/oauth/revoke：別的客戶端不能撤銷我的權杖（回 200 但沒有效果）", async () => {
  const app = await startApp();
  try {
    const t = await obtainTokens(app);
    const other = await registerClient(app);
    const r = await postForm(`${app.base}/oauth/revoke`, { client_id: other.body.client_id, token: t.access });
    assert.equal(r.status, 200);
    await app.oauth.verifyAccessToken(t.access);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 客戶端清單與撤銷（主控台）
// ---------------------------------------------------------------------------

test("主控台客戶端清單：只列自己授權過的客戶端；依主機與建立時間辨識；name 標示不可信", async () => {
  const app = await startApp();
  try {
    const mine = await siweLogin(app);
    const a = await obtainTokens(app, { login: mine });
    app.clock.advance(5000);
    const b = await obtainTokens(app, { login: mine, redirectUri: "http://localhost:3333/callback" });
    const stranger = await siweLogin(app);
    await obtainTokens(app, { login: stranger });
    // 只註冊、沒授權過的客戶端不會出現
    await registerClient(app);

    const list = await getJson(`${app.base}/console/clients`, { headers: authHeader(mine.token) });
    assert.equal(list.status, 200);
    assert.equal(list.body.clients.length, 2);
    assert.equal(list.body.clients[0].id, b.clientId, "新的在前");
    assert.equal(list.body.clients[0].redirectHost, "localhost");
    assert.equal(list.body.clients[1].redirectHost, "claude.ai");
    for (const c of list.body.clients) {
      assert.equal(c.nameTrusted, false);
      assert.equal(c.status, "active");
      assert.equal(c.activeAuthorizations, 1);
      assert.ok(c.createdAt && c.lastUsedAt && c.firstAuthorizedAt);
    }
    assert.ok(a.clientId);
    assert.equal((await getJson(`${app.base}/console/clients`)).status, 401);
  } finally {
    await app.close();
  }
});

test("主控台撤銷客戶端：全部權杖立即失效；別人的客戶端不能撤銷；撤銷後清單顯示 revoked", async () => {
  const app = await startApp();
  try {
    const mine = await siweLogin(app);
    const t = await obtainTokens(app, { login: mine });
    const stranger = await siweLogin(app);

    const denied = await postJson(`${app.base}/console/clients/${t.clientId}/revoke`, {}, authHeader(stranger.token));
    assert.equal(denied.status, 404);
    await app.oauth.verifyAccessToken(t.access);

    const r = await postJson(`${app.base}/console/clients/${t.clientId}/revoke`, {}, authHeader(mine.token));
    assert.equal(r.status, 200);
    assert.ok(r.body.revoked >= 2);
    await assert.rejects(app.oauth.verifyAccessToken(t.access), /revoked/);
    assert.equal((await refreshWith(app, { clientId: t.clientId, refreshToken: t.refresh })).status, 400);

    const list = await getJson(`${app.base}/console/clients`, { headers: authHeader(mine.token) });
    assert.equal(list.body.clients[0].status, "revoked");
    assert.equal((await postJson(`${app.base}/console/clients/nope/revoke`, {}, authHeader(mine.token))).status, 404);
  } finally {
    await app.close();
  }
});

test("同一個客戶端被不同擁有者授權：撤銷只影響自己的權杖", async () => {
  const app = await startApp();
  try {
    const owner1 = await siweLogin(app);
    const owner2 = await siweLogin(app);
    const reg = await registerClient(app);
    const clientId = reg.body.client_id;
    const grant = async (login) => {
      const { verifier, challenge } = pkcePair();
      const a = await authorize(app, { clientId, challenge });
      const rid = new URL(a.location).searchParams.get("request");
      const c = await postJson(`${app.base}/console/oauth/consent`, { request_id: rid, approve: true }, authHeader(login.token));
      const code = new URL(c.body.redirect_url).searchParams.get("code");
      return (await exchangeCode(app, { clientId, code, verifier })).body;
    };
    const t1 = await grant(owner1);
    const t2 = await grant(owner2);
    await postJson(`${app.base}/console/clients/${clientId}/revoke`, {}, authHeader(owner1.token));
    await assert.rejects(app.oauth.verifyAccessToken(t1.access_token), /revoked/);
    const info = await app.oauth.verifyAccessToken(t2.access_token);
    assert.equal(info.extra.ownerAddress, owner2.address.toLowerCase());
  } finally {
    await app.close();
  }
});

test("清理：到期紀錄與閒置的客戶端被刪除；有未到期 refresh token 的客戶端保留", async () => {
  const app = await startApp({ env: { REFRESH_TOKEN_TTL_SECONDS: "86400" } });
  try {
    const kept = await obtainTokens(app);
    const idle = await registerClient(app);
    app.clock.advance(8 * 24 * 3600_000 - 1000);
    // kept 的 refresh token 已過期（TTL 1 天）→ 8 天後也會被清掉；先刷新一個新的讓它有效
    const fresh = await obtainTokens(app);
    const res = await app.oauth.cleanup();
    assert.ok(res.expired >= 1);
    assert.equal(await app.repo.getClient(idle.body.client_id), null, "閒置超過 7 天且沒有授權的客戶端被清掉");
    assert.equal(await app.repo.getClient(kept.clientId), null, "授權已全部到期的也清掉");
    assert.ok(await app.repo.getClient(fresh.clientId), "仍在有效期內的客戶端保留");
    await app.oauth.verifyAccessToken(fresh.access);
  } finally {
    await app.close();
  }
});

test("同一個 owner 的不同授權（不同客戶端）互不影響：撤銷 A 不影響 B", async () => {
  const app = await startApp();
  try {
    const login = await siweLogin(app);
    const a = await obtainTokens(app, { login });
    const b = await obtainTokens(app, { login });
    await postJson(`${app.base}/console/clients/${a.clientId}/revoke`, {}, authHeader(login.token));
    await assert.rejects(app.oauth.verifyAccessToken(a.access));
    await app.oauth.verifyAccessToken(b.access);
  } finally {
    await app.close();
  }
});
