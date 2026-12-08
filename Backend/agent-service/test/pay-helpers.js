// test/pay-helpers.js
// 付款層測試共用：本機假供應商（Backend/sdk/provider 起的真實 HTTP 伺服器）、假 Gateway、假 exact 服務、
// 完整的付款層（記憶體 repo／Postgres repo）、MCP client，以及「模擬主控台」（用測試錢包簽 LockAuthorization 與 SessionKey）。
// 不符合 test/*.test.js，不會被當成測試執行。safeFetch 的測試允許清單只在這裡使用。

"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const t = require("../../sdk/common/types");
const session = require("../../sdk/common/session");
const eip3009 = require("../../sdk/common/eip3009");
const { createProvider } = require("../../sdk/provider");
const { createMemoryRepo } = require("../src/repo/memory");
const { createMemoryPayRepo } = require("../src/repo/payMemory");
const { createKeyRing } = require("../src/crypto/envelope");
const { createMemoryLocks } = require("../src/payments/locks");
const { createPayments } = require("../src/payments");
const { createSafeFetch } = require("../src/net/safeFetch");
const { makeConfig, makeClock, startApp, siweLogin, obtainTokens, authHeader, getJson, postJson } = require("./helpers");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const REGISTRY = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
const DOMAIN = { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC };
const ctx = { chainId: CHAIN_ID, vault: VAULT };
const PRICE = 50000n;
const P = "/v1/work";
const nowSec = () => Math.floor(Date.now() / 1000);

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const closeServer = (server) =>
  new Promise((r) => {
    server.closeAllConnections?.();
    server.close(() => r());
  });

/** 啟動整個測試環境。回傳的 env 帶有所有需要的控制點，close() 全部關掉 */
/**
 * PAY_BACKEND=prisma（需要 AGENT_TEST_DATABASE_URL）：整組測試改用 PostgreSQL 的 repository 與 advisory lock 執行。
 * 預設是記憶體。傳入 payRepo／repo／locks 可以個別覆蓋。
 */
async function startPayEnv({ strictFetch = false, envOverrides = {}, backend = process.env.PAY_BACKEND || "memory", payRepo: payRepoIn, repo: repoIn, locks: locksIn, notifier, handlerDelayMs = 0, clock = makeClock(Date.now()), limiters } = {}) {
  const cleanups = [];
  let payRepo = payRepoIn;
  let repo = repoIn;
  let locks = locksIn;
  if (backend === "prisma" && !(payRepo && repo && locks)) {
    const url = process.env.AGENT_TEST_DATABASE_URL;
    if (!url) throw new Error("PAY_BACKEND=prisma 需要 AGENT_TEST_DATABASE_URL");
    const { createPrisma } = require("../src/db/pool");
    const { createPrismaRepo } = require("../src/repo/prisma");
    const { createPrismaPayRepo } = require("../src/repo/payPrisma");
    const { createPgLocks } = require("../src/payments/locks");
    const prisma = createPrisma(url);
    repo = repo || createPrismaRepo({ prisma });
    payRepo = payRepo || createPrismaPayRepo({ prisma });
    locks = locks || createPgLocks({ connectionString: url, max: 20 });
    cleanups.push(() => locks.close(), () => prisma.$disconnect());
  }
  payRepo = payRepo || createMemoryPayRepo();
  repo = repo || createMemoryRepo();
  locks = locks || createMemoryLocks();
  const providerWallet = ethers.Wallet.createRandom();
  const gatewayWallet = ethers.Wallet.createRandom();
  const state = {
    price: PRICE,
    handlerDelayMs,
    providerHits: [],
    gwHits: [],
    balance: { availableBalance: "5000000", lockedBalance: "0", withdrawPending: "0", totalBalance: "5000000", deficit: false, asOf: { appliedBlock: 1 } },
    cancelled: new Set(), // Gateway 已 CANCELLED 的憑證 UUID
    locked: new Set(), // Gateway 已 LOCKED 的憑證 UUID
    registry: new Map(), // 供應商位址 → { endpointUrl, stakeAmount, isActive }
    handler: null, // 測試可以換掉供應商的處理函式
    delegatedSigners: false, // 供應商是否宣告接受委派簽名（支出委託；mandate-helpers.js 的測試會開啟）
    gwRoutes: null, // 測試可以接管假 Gateway 的額外路由：async (req, res, url, body) => 已處理就回 true（mandate-helpers.js）
    gwProviders: [], // 假 Gateway 的 GET /providers 回傳的 Provider 列（下面以測試供應商初始化）
    gwProviderDetails: new Map(), // 小寫位址 → GET /providers/{address} 的回應（沒有就 404）
    providersFail: null, // 設成 HTTP 狀態碼（例如 503、429）：供應商相關路由回這個錯誤；"drop"：直接斷線
    walletUsdc: 7_000_000n, // 擁有者錢包的 USDC（readUsdcBalance 的假資料）
    walletUsdcFail: false,
    usdcReads: 0,
  };

  // ---- 供應商 ----
  const makeProv = () =>
    createProvider({ wallet: providerWallet, chainId: CHAIN_ID, vault: VAULT, usdc: USDC, rpc: null, price: () => state.price, allowMemoryStore: true, checkOnChain: async () => ({ ok: true }), delegatedSigners: state.delegatedSigners });
  let prov = makeProv();
  const provServer = http.createServer((req, res) => {
    // 記下每個到達供應商的請求；帶付款標頭的標 PAID（有憑證與 Voucher 的付費呼叫），否則是 PROBE（402 探測）
    state.providerHits.push(`${req.method} ${req.url} ${req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()] ? "PAID" : "PROBE"}`);
    if (state.forceReject && req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()]) {
      // 測試用：有付款標頭的請求一律回 402（例如 invalid_user_signature：供應商不接受委派簽名）
      res.writeHead(402, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: state.forceReject }));
    }
    if (state.dropReceipt) {
      // 測試用：供應商計了費、回了 200，但回應沒有票根（SDK 會拋 INVALID_RECEIPT）
      const orig = res.setHeader.bind(res);
      res.setHeader = (k, v) => (String(k).toLowerCase() === t.HEADERS.RECEIPT.toLowerCase() ? res : orig(k, v));
    }
    prov.middleware(req, res, async () => {
      if (state.handlerDelayMs) await new Promise((r) => setTimeout(r, state.handlerDelayMs));
      if (state.handler) return state.handler(req, res);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, echo: req.url }));
    });
  });
  const provPort = await listen(provServer);
  const provBase = `http://127.0.0.1:${provPort}`;
  state.registry.set(providerWallet.address, { endpointUrl: `${provBase}/api`, stakeAmount: 5000000n, isActive: true });
  state.gwProviders.push({ address: providerWallet.address, endpointUrl: `${provBase}/api`, pubKey: null, openapiURI: null, stakeAmount: "5000000", isActive: true, tags: [], supportedChains: [CHAIN_ID], cooldownEnd: null, profile: null, profileStatus: "missing" });

  // ---- 假 Gateway ----
  const gwServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    state.gwHits.push(`${req.method} ${u.pathname}${u.search}`);
    res.setHeader("content-type", "application/json");
    let m;
    if (state.gwRoutes) {
      let raw = "";
      for await (const c of req) raw += c;
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        /* 非 JSON */
      }
      if (await state.gwRoutes(req, res, u, body)) return;
    }
    if (u.pathname === "/v1/meta") return res.end(JSON.stringify({ chainId: CHAIN_ID }));
    if (u.pathname.startsWith("/v1/providers")) {
      if (state.providersFail === "drop") return req.socket.destroy();
      if (state.providersFail) {
        res.statusCode = state.providersFail;
        return res.end(JSON.stringify({ error: "forced" }));
      }
      if (u.pathname === "/v1/providers") {
        const q = u.searchParams.get("q");
        const size = Number(u.searchParams.get("pageSize") || 24);
        const rows = state.gwProviders.filter((p) => !q || (p.profile && String(p.profile.name).toLowerCase().includes(q.toLowerCase())));
        return res.end(JSON.stringify({ data: rows.slice(0, size), pagination: { page: 1, pageSize: size, totalItems: rows.length, totalPages: 1 } }));
      }
      const addr = u.pathname.slice("/v1/providers/".length).toLowerCase();
      const detail = state.gwProviderDetails.get(addr);
      if (!detail) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: 40402, error: "provider_not_found" }));
      }
      return res.end(JSON.stringify(detail));
    }
    if ((m = /^\/v1\/user\/(0x[0-9a-fA-F]{40})\/balance$/.exec(u.pathname))) return res.end(JSON.stringify({ address: m[1], ...state.balance }));
    if ((m = /^\/v1\/user\/(0x[0-9a-fA-F]{40})\/macaroons$/.exec(u.pathname))) {
      const status = u.searchParams.get("status");
      const set = status === "CANCELLED" ? state.cancelled : status === "LOCKED" ? state.locked : new Set();
      return res.end(JSON.stringify({ data: [...set].map((id) => ({ macaroonId: id, macaroonIdHash: t.macaroonIdToBytes32(id), status })), pagination: { page: 1, pageSize: 100, totalItems: set.size, totalPages: 1 } }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  const gwPort = await listen(gwServer);
  const gwBase = `http://127.0.0.1:${gwPort}/v1`;

  // ---- 付款層 ----
  const env = {
    GATEWAY_URL: gwBase,
    RPC_URL: "http://127.0.0.1:1/rpc",
    VAULT_ADDRESS: VAULT,
    REGISTRY_ADDRESS: REGISTRY,
    MASTER_KEY_FILE: "/not-used-in-tests",
    APPROVAL_WAIT_SECONDS: "2",
    SSE_KEEPALIVE_SECONDS: "1",
    ...envOverrides,
  };
  const config = makeConfig(env);
  const masterKey = crypto.randomBytes(32);
  const keyring = createKeyRing({ masterKey, payRepo });
  const exact = await startExactServer({ payTo: providerWallet.address });
  // strictFetch：不開測試允許清單，safeFetch 照正式環境的規則擋下 127.0.0.1（SSRF 測試用）
  const providerFetch = strictFetch
    ? createSafeFetch({ allowedPorts: [provPort, exact.port, 80, 443], timeoutMs: 20_000 })
    : createSafeFetch({ allowedPorts: [provPort, exact.port, 80, 443], testOnlyAllow: { addresses: ["127.0.0.1"] }, timeoutMs: 20_000 });
  const prepareAgent = async (agent) => {
    agent.meta = { chainId: CHAIN_ID };
    agent.ctx = ctx;
    agent.usdc = USDC;
    agent._domain = DOMAIN;
    agent.registry = {
      getProvider: async (a) => {
        const r = state.registry.get(ethers.getAddress(a));
        if (!r) throw new Error("not registered");
        return { endpointUrl: r.endpointUrl, pubKey: "0x", stakeAmount: r.stakeAmount, isActive: r.isActive };
      },
      getActiveProviders: async () => ({ providers: [...state.registry.keys()], total: state.registry.size }),
    };
  };
  const readUsdcBalance = async () => {
    state.usdcReads++;
    if (state.walletUsdcFail) throw new Error("RPC unreachable");
    return state.walletUsdc;
  };
  const payments = createPayments({ config, repo, payRepo, keyring, locks, providerFetch, prepareAgent, notifier, now: clock.now, limiters, log: () => {}, readUsdcBalance });
  const app = await startApp({ env, repo, clock, payments, limiters: undefined });

  const owner = ethers.Wallet.createRandom();
  const pe = {
    state,
    config,
    app,
    repo,
    payRepo,
    keyring,
    locks,
    payments,
    service: payments.service,
    clock,
    owner,
    backend,
    providerWallet,
    gatewayWallet,
    provBase,
    gwBase,
    exact,
    providerAddress: providerWallet.address,
    resetProvider: () => {
      prov = makeProv();
    },
    /** 供應商是否宣告接受委派簽名（會重建供應商：先前的會話狀態消失） */
    setDelegatedSigners: (on) => {
      state.delegatedSigners = !!on;
      prov = makeProv();
    },
    closeProviderSession: (macaroonId) => prov.close(macaroonId),

    /** 擁有者登入主控台、Claude 完成 OAuth：回傳 { login, access, clientId, familyId } */
    async connect(wallet = owner, login, opts = {}) {
      const l = login || (await siweLogin(app, wallet));
      const tk = await obtainTokens(app, { login: l, ...opts });
      const fam = await repo.getAccessTokenByHash(require("../src/util/crypto").sha256Hex(tk.access));
      return { login: l, access: tk.access, refresh: tk.refresh, clientId: tk.clientId, familyId: fam.familyId, wallet };
    },

    /** MCP client（Bearer 權杖，無狀態） */
    async mcp(access) {
      const transport = new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), { requestInit: { headers: authHeader(access) } });
      const client = new Client({ name: "pay-test", version: "1" });
      await client.connect(transport);
      const call = async (name, args = {}, opts) => {
        const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000, ...(opts || {}) });
        const text = r.content && r.content[0] && r.content[0].text;
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        return { isError: !!r.isError, body, raw: r };
      };
      return { client, call, close: () => client.close() };
    },

    /** 主控台 API */
    consoleApi(token) {
      const h = authHeader(token);
      return {
        get: (path) => getJson(`${app.base}/console${path}`, { headers: h }),
        post: (path, body = {}) => postJson(`${app.base}/console${path}`, body, h),
      };
    },

    async close() {
      await payments.service.idle();
      await app.close();
      await closeServer(provServer);
      await closeServer(gwServer);
      await exact.close();
      for (const fn of cleanups) await fn();
    },
  };
  return pe;
}

let counter = 0;

/**
 * 模擬主控台為一個請求做完整的簽名流程。每一步都可以單獨呼叫或竄改（攻擊測試用）。
 * 回傳各步驟的回應與簽出的內容。
 */
async function consoleApprove(env, token, requestId, o = {}) {
  const wallet = o.wallet || env.owner;
  const api = env.consoleApi(token);
  const deviceId = o.deviceId || "device-" + crypto.randomBytes(6).toString("hex");
  const out = { deviceId };
  const base = `/approvals/${requestId}`;
  out.lock = await api.post(`${base}/lock`, { deviceId });
  if (out.lock.status !== 200) return out;
  if (o.stopAfter === "lock") return out;
  const kind = out.lock.body.request.kind;

  if (kind === "exact") {
    out.typed = await api.post(`${base}/exact/typed-data`, { deviceId });
    if (out.typed.status !== 200 || o.stopAfter === "typed") return out;
    const td = out.typed.body.typedData;
    const msg = o.mutateAuthorization ? o.mutateAuthorization(td.message) : td.message;
    const signature = await wallet.signTypedData(td.domain, td.types, msg);
    out.submit = await api.post(`${base}/exact/submit`, { deviceId, authorization: msg, signature });
    return out;
  }

  out.reprobe = await api.post(`${base}/reprobe`, { deviceId });
  if (out.reprobe.status !== 200) return out;
  const req = out.reprobe.body.request;
  const uuid = o.macaroonUuid || crypto.randomUUID();
  out.uuid = uuid;
  out.prepared = await api.post(`${base}/prepared`, { deviceId, macaroonId: uuid });
  if (out.prepared.status !== 200 || o.stopAfter === "prepared") return out;

  // 簽發憑證（Gateway 的工作）：擁有者簽 LockAuthorization，Gateway 附署
  const hash = t.macaroonIdToBytes32(uuid);
  const expiresAt = o.expiresAt ?? nowSec() + 1200;
  const cap = o.maxCap !== undefined ? BigInt(o.maxCap) : BigInt(req.suggestedCap);
  const auth = { user: wallet.address, provider: o.provider || req.provider, macaroonId: hash, maxCap: cap.toString(), chainId: String(CHAIN_ID), expiresAt: String(expiresAt), nonce: String(++counter) };
  const norm = t.normalizeLockAuth(auth);
  const dom = t.domain(CHAIN_ID, VAULT);
  const paymentPayload = {
    x402Version: 2,
    accepted: { scheme: t.SCHEME, network: `eip155:${CHAIN_ID}`, asset: USDC, payTo: auth.provider, amount: String(req.pricePerCall), extra: { vault: VAULT, pricePerCall: String(req.pricePerCall) } },
    payload: {
      authorization: auth,
      signature: t.normalizeSignature(await wallet.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
      gatewayAttestation: t.normalizeSignature(await env.gatewayWallet.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, norm)),
    },
  };
  out.paymentPayload = paymentPayload;
  env.state.locked.add(uuid);

  out.sessionKey = await api.post(`${base}/session-key`, { deviceId, macaroonId: uuid });
  if (out.sessionKey.status !== 200 || o.stopAfter === "session-key") return out;
  const grant = await session.signSessionKey(o.grantSigner || wallet, ctx, { macaroonId: o.grantMacaroonId || hash, sessionKey: o.grantKey || out.sessionKey.body.sessionKeyAddress, expiresAt: o.grantExpiresAt ?? expiresAt });
  out.grant = grant;
  if (o.stopAfter === "signed") return out;
  out.deliver = await api.post(`${base}/deliver`, { deviceId, macaroonId: uuid, paymentPayload: o.paymentPayload || paymentPayload, grant });
  return out;
}

/** 輪詢到請求結束（背景執行用） */
async function waitStatus(api, requestId, done = ["DONE", "FAILED", "UNKNOWN", "EXPIRED", "REJECTED"], ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await api.get(`/approvals/${requestId}`);
    if (done.includes(r.body.request.status)) return r.body.request;
    if (Date.now() > end) throw new Error(`逾時：${requestId} 停在 ${r.body.request.status}`);
    await new Promise((x) => setTimeout(x, 50));
  }
}

/** 假的 x402 exact 服務（同 sdk-adopt.test.js） */
async function startExactServer({ payTo, amount = PRICE, transaction = "0x" + "ab".repeat(32), onPaid } = {}) {
  const seen = [];
  const state = { payTo, amount };
  const server = http.createServer((req, res) => {
    const h = req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()];
    if (!h) {
      seen.push("probe");
      const reqs = { x402Version: 2, accepts: [{ scheme: "exact", network: `eip155:${CHAIN_ID}`, asset: USDC, payTo: state.payTo, amount: state.amount.toString(), maxTimeoutSeconds: 120, extra: { name: DOMAIN.name, version: DOMAIN.version } }] };
      res.writeHead(402, { "content-type": "application/json", [t.HEADERS.PAYMENT_REQUIRED]: t.encodeHeader(reqs) });
      return res.end(JSON.stringify(reqs));
    }
    const p = t.decodeHeader(h);
    const a = p.payload.authorization;
    const signer = ethers.verifyTypedData(DOMAIN, eip3009.TRANSFER_TYPES, a, p.payload.signature);
    seen.push(`paid:${signer}`);
    if (onPaid) onPaid(a, signer);
    if (state.rejectPaid) {
      // 測試用：付款被 402 拒絕（例如 settlement_pending 帶交易雜湊、或明確的 invalid_signature）
      const { error, transaction = "" } = state.rejectPaid;
      res.writeHead(402, { "content-type": "application/json", [t.HEADERS.PAYMENT_RESPONSE]: t.encodeHeader({ success: false, errorReason: error, transaction, payer: signer }) });
      return res.end(JSON.stringify({ error }));
    }
    res.writeHead(200, { "content-type": "application/json", [t.HEADERS.PAYMENT_RESPONSE]: t.encodeHeader({ success: true, transaction, payer: signer }) });
    res.end(JSON.stringify({ ok: true, paidBy: signer }));
  });
  const port = await listen(server);
  return { seen, state, port, base: `http://127.0.0.1:${port}`, close: () => closeServer(server) };
}

module.exports = {
  CHAIN_ID,
  VAULT,
  REGISTRY,
  USDC,
  DOMAIN,
  PRICE,
  P,
  startPayEnv,
  consoleApprove,
  waitStatus,
  startExactServer,
  nowSec,
};
