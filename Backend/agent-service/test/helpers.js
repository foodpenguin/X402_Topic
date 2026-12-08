// test/helpers.js
// 測試共用：設定、可控時鐘、起一個監聽 127.0.0.1 隨機埠的應用、SIWE 登入、OAuth 授權流程。
// 這個檔案不符合 test/*.test.js，不會被當成測試執行。

"use strict";

const net = require("node:net");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { loadConfig } = require("../src/config");
const { createApp, listen } = require("../src/server");
const { createMemoryRepo } = require("../src/repo/memory");
const { buildSiweMessage } = require("../src/siwe/message");
const { createMemoryRateLimiter } = require("../src/http/rateLimit");

const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function baseEnv(overrides = {}) {
  return {
    PUBLIC_BASE_URL: "https://agent.example.com",
    CONSOLE_ORIGIN: "https://console.example.com",
    CONSOLE_AUTHORIZE_URL: "https://console.example.com/agents/authorize",
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return loadConfig(baseEnv(overrides));
}

/**
 * 可控的時鐘（毫秒）。預設從「現在」開始：MCP SDK 的 bearerAuth 用真實時間檢查權杖到期，
 * 固定起點（原本是 2026-12-02 12:00 UTC）會讓權杖在真實時間過了起點加 TTL 之後被當成過期，測試隨一天中的時間失敗。
 */
function makeClock(startMs = Date.now()) {
  let t = startMs;
  return { now: () => new Date(t), ms: () => t, advance: (ms) => (t += ms) };
}

/** 找一個目前空閒的埠（只用於需要事先知道埠的端對端測試；有極小的競態，可接受） */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * 起一個應用。預設 config 的對外網址是假的（https://agent.example.com），請求仍然打到 127.0.0.1:隨機埠。
 * 傳 { realBase: true } 時，PUBLIC_BASE_URL 設成實際的 http://127.0.0.1:埠（給 MCP SDK 的 client 用）。
 */
async function startApp({ env = {}, repo = createMemoryRepo(), clock = makeClock(), limiters, registerTools, realBase = false, payments, pushEnv, allowlistStore, allowlistMaxPerOwner } = {}) {
  let port = 0;
  let envFinal = env;
  if (realBase) {
    port = await freePort();
    envFinal = { PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, ...env };
  }
  const config = makeConfig(envFinal);
  // 預設用寬鬆的限流器；傳 limiters: "config" 則使用 config 內的真實上限
  const lim = limiters === "config" ? undefined : limiters || looseLimiters();
  // pushEnv：同 main() 的接法，先建立 siwe，讓推播路由與主控台共用（傳 {} 就是「推播未啟用」）
  let siwe;
  let push;
  if (pushEnv) {
    siwe = require("../src/siwe/service").createSiweService({ config, repo, now: clock.now });
    push = require("../src/push").createPush({ env: pushEnv, config, siwe, now: clock.now, logger: { info() {}, warn() {}, error() {} } });
  }
  const built = createApp({ config, repo, now: clock.now, limiters: lim, registerTools, payments, siwe, push, allowlistStore, allowlistMaxPerOwner });
  const l = await listen(built.app, { port });
  const base = `http://127.0.0.1:${l.port}`;
  return { ...built, config, repo, clock, base, port: l.port, close: l.close };
}

/** 一組不會被打到的寬鬆限流器（測試用，避免單元測試互相干擾） */
function looseLimiters() {
  const mk = () => createMemoryRateLimiter({ windowMs: 60_000, max: 1_000_000 });
  return { register: mk(), authorize: mk(), token: mk(), revoke: mk(), siwe: mk(), approvals: mk() };
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

const postJson = (url, payload, headers = {}) =>
  getJson(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) });
const postForm = (url, payload) =>
  getJson(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(payload).toString() });

/** SIWE：取 nonce、組訊息、簽名、送 verify。回傳 { token, address, wallet } */
async function siweLogin(app, wallet = ethers.Wallet.createRandom(), { mutate } = {}) {
  const n = await getJson(`${app.base}/console/siwe/nonce`);
  if (n.status !== 200) throw new Error(`nonce 失敗：${JSON.stringify(n.body)}`);
  const issuedAt = app.clock.now().toISOString();
  const fields = {
    domain: n.body.domain,
    address: wallet.address,
    statement: "Sign in to Settle402 agent console.",
    uri: n.body.uri,
    version: "1",
    chainId: n.body.chainId,
    nonce: n.body.nonce,
    issuedAt,
    expirationTime: new Date(app.clock.ms() + 5 * 60_000).toISOString(),
  };
  const message = buildSiweMessage(mutate ? mutate(fields) : fields);
  const signature = await wallet.signMessage(message);
  const v = await postJson(`${app.base}/console/siwe/verify`, { message, signature });
  return { ...v, token: v.body && v.body.token, address: wallet.address, wallet, message, signature };
}

const authHeader = (token) => ({ authorization: `Bearer ${token}` });

function pkcePair() {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** DCR 註冊一個公開客戶端 */
async function registerClient(app, { redirectUris = [CLAUDE_REDIRECT], clientName = "Claude", extra = {} } = {}) {
  return postJson(`${app.base}/oauth/register`, {
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    client_name: clientName,
    ...extra,
  });
}

/** 打 /oauth/authorize（不跟隨轉址），回傳 { status, location } */
async function authorize(app, { clientId, redirectUri = CLAUDE_REDIRECT, challenge, state = "st-1", resource, method = "S256", extra = {} }) {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: method, state, ...extra });
  if (resource) q.set("resource", resource);
  const res = await fetch(`${app.base}/oauth/authorize?${q}`, { redirect: "manual" });
  const body = res.status === 302 ? null : await res.json().catch(() => null);
  return { status: res.status, location: res.headers.get("location"), body };
}

/** 完整授權流程：註冊 → authorize → 主控台同意 → 換 token。回傳各步驟的結果 */
async function fullFlow(app, { consoleToken, redirectUri = CLAUDE_REDIRECT, resource, approve = true, autonomous, clientName } = {}) {
  const reg = await registerClient(app, { redirectUris: [redirectUri], ...(clientName === undefined ? {} : { clientName }) });
  const clientId = reg.body.client_id;
  const { verifier, challenge } = pkcePair();
  const auth = await authorize(app, { clientId, redirectUri, challenge, resource });
  const requestId = new URL(auth.location).searchParams.get("request");
  const consent = await postJson(`${app.base}/console/oauth/consent`, { request_id: requestId, approve, ...(autonomous === undefined ? {} : { autonomous }) }, authHeader(consoleToken));
  const back = consent.body && consent.body.redirect_url ? new URL(consent.body.redirect_url) : null;
  const code = back && back.searchParams.get("code");
  return { clientId, verifier, challenge, auth, requestId, consent, back, code, redirectUri };
}

async function exchangeCode(app, { clientId, code, verifier, redirectUri = CLAUDE_REDIRECT, resource }) {
  const payload = { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri };
  if (resource) payload.resource = resource;
  return postForm(`${app.base}/oauth/token`, payload);
}

const refreshWith = (app, { clientId, refreshToken, resource }) =>
  postForm(`${app.base}/oauth/token`, { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, ...(resource ? { resource } : {}) });

/** 取得一組完整可用的權杖 */
async function obtainTokens(app, opts = {}) {
  const login = opts.login || (await siweLogin(app));
  const flow = await fullFlow(app, { consoleToken: login.token, ...opts });
  const tok = await exchangeCode(app, flow);
  return { login, flow, tok, clientId: flow.clientId, access: tok.body.access_token, refresh: tok.body.refresh_token };
}

module.exports = {
  CLAUDE_REDIRECT,
  baseEnv,
  makeConfig,
  makeClock,
  freePort,
  startApp,
  looseLimiters,
  getJson,
  postJson,
  postForm,
  siweLogin,
  authHeader,
  pkcePair,
  registerClient,
  authorize,
  fullFlow,
  exchangeCode,
  refreshWith,
  obtainTokens,
};
