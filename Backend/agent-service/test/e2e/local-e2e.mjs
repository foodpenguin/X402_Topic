// test/e2e/local-e2e.mjs
// 手動執行的本機端對端驗證：代管代理付款流程（不被 npm test／npm run test:int 的 glob 撿到，見 README「本機端對端」）。
//
// 真實元件：anvil（鏈 31337）＋已部署的合約＋Gateway（API、Indexer、workers，來自 Backend/test/integration/harness.js）、
// 代理服務（Backend/agent-service 的真實模組＋真實 Prisma／PostgreSQL＋advisory lock）、MCP client（SDK 的 OAuth：
// 探索、DCR、PKCE、授權碼；扮演 Claude）、供應商（examples/provider-server → sdk/provider）、以及前端的真實核准邏輯
// （libs/agent-approval-flow.ts 的 ApprovalFlow、libs/agent-approvals.ts／agent-service.ts／api/credential-issue.ts 的 HTTP client、
// hooks/useAgentApprovals.ts 的讀鏈函式、guardTypedData）。只有 React 畫面與 Privy 被換掉：擁有者的錢包是 anvil 公開的測試金鑰。
//
// 與 src/server.js main() 不同之處（用同樣的真實模組組裝，見 composeAgentService）：
//   - providerFetch：供應商在 127.0.0.1，正式的 SSRF 防護會擋下它。這裡仍用同一個 createSafeFetch，只傳入它既有的
//     testOnlyAllow（loopback 位址）與 allowedPorts（供應商的埠）——與 test/pay-helpers.js 相同；NODE_ENV=production 時它會拋錯。
//     沒有改動產品程式或新增任何設定。
//   - 沒有 process.env／signal handler／setInterval 維護工作（oauth.cleanup、runMaintenance）／process.exit；改由本檔關閉資源。
//   - 設定直接傳給 loadConfig（不讀行程環境變數）；主金鑰檔是這次執行產生的暫存檔。
//
// 用法（從 repo 根目錄）：
//   前提：cd Backend && npm run test:env:up；anvil、forge 在 PATH 上；Backend 與 Backend/agent-service 都已 npm install；frontend 已 npm install。
//   node --experimental-strip-types --import ./frontend/libs/__tests__/register.mjs Backend/agent-service/test/e2e/local-e2e.mjs
// 結束碼 0＝全部情境通過。結束時一律停止 anvil、關閉伺服器、刪除自己建立的資料庫（x402_it_*、x402_agent_e2e_*）。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.resolve(here, "..", "..");
const BACKEND = path.resolve(AGENT, "..");
const FRONT = path.resolve(BACKEND, "..", "frontend");
const require = createRequire(import.meta.url);
const reqAgent = createRequire(path.join(AGENT, "package.json"));
const reqFront = createRequire(path.join(FRONT, "package.json"));
const frontModule = (rel) => import(pathToFileURL(path.join(FRONT, rel)).href);

const T0 = Date.now();
const log = (...a) => console.log(`[e2e +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);
const sh = (h) => (typeof h === "string" && h.length > 14 ? `${h.slice(0, 10)}…${h.slice(-4)}` : h);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USDC = (n) => BigInt(Math.round(n * 1e6));
const j = (o) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

// ── 結果記錄 ────────────────────────────────────────────────────────────────

const results = [];
async function scenario(id, title, fn) {
  const t = Date.now();
  const rec = { id, title, ok: false, notes: [], error: null };
  results.push(rec);
  const note = (s) => {
    rec.notes.push(s);
    log(`  ${id}: ${s}`);
  };
  log(`== 情境 ${id}：${title}`);
  try {
    await fn(note);
    rec.ok = true;
    log(`== ${id} PASS (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  } catch (e) {
    rec.error = String((e && e.stack) || e).split("\n").slice(0, 12).join("\n");
    log(`== ${id} FAIL (${((Date.now() - t) / 1000).toFixed(1)}s): ${String((e && e.message) || e).slice(0, 800)}`);
    log(`   ${rec.error.split("\n").filter((l) => l.includes("local-e2e.mjs")).slice(0, 2).join("\n   ")}`);
  }
}

// ── 清理 ────────────────────────────────────────────────────────────────────

const cleanups = [];
const onCleanup = (name, fn) => cleanups.push({ name, fn });
let cleaned = false;
async function cleanupAll() {
  if (cleaned) return;
  cleaned = true;
  for (const { name, fn } of cleanups.splice(0).reverse()) {
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        sleep(20_000).then(() => {
          throw new Error("清理逾時");
        }),
      ]);
      log(`清理：${name} 完成`);
    } catch (e) {
      log(`清理：${name} 失敗：${e && e.message}`);
    }
  }
}

function pickPort(from, to) {
  // 代理服務的埠必須 ≤ 49151（config.js）；從固定範圍找一個目前空閒的
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      if (p > to) return reject(new Error("找不到空閒的埠"));
      const s = net.createServer();
      s.once("error", () => tryPort(p + 1));
      s.listen(p, "127.0.0.1", () => s.close(() => resolve(p)));
    };
    tryPort(from);
  });
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

async function main() {
  const harness = require(path.join(BACKEND, "test", "integration", "harness"));
  const proc = require(path.join(BACKEND, "test", "integration", "proc"));
  const { ethers } = require("ethers");
  const { KEYS, ROLE } = harness;
  const { createApp: createProviderApp } = require(path.join(BACKEND, "examples", "provider-server"));
  const { FileStore } = require(path.join(BACKEND, "sdk", "provider"));
  harness.onShutdown(cleanupAll);

  // 1. 鏈、合約、Gateway（harness）
  const env = await harness.setup({ env: { X402_EXACT_ENABLED: "true", X402_EXACT_SETTLE_WAIT_MS: "20000", GASLESS_POLL_MS: "500" } });
  onCleanup("Gateway、anvil、harness 資料庫（harness.teardown）", () => harness.teardown(env));
  log(`harness 就緒：Gateway ${env.baseUrl}，anvil ${env.anvil.rpcUrl}（pid ${env.anvil.proc.pid}），資料庫 ${env.db.name}`);
  const c = env.manifest.contracts;
  const usdcAddr = ethers.getAddress(c.usdc);
  const vaultAddr = ethers.getAddress(c.vault);

  // exact 的代送 worker（正式環境由 workers 行程執行）
  const relayer = require(path.join(BACKEND, "src", "workers", "gaslessRelayer"));
  let stopRelay = false;
  const relayLoop = (async () => {
    while (!stopRelay) {
      await relayer.runOnce().catch((e) => log("relayer:", e.message));
      await sleep(300);
    }
  })();
  onCleanup("gasless relayer 迴圈", async () => {
    stopRelay = true;
    await relayLoop;
  });

  // 2. 供應商：真實的 sdk/provider（settle402-batch ＋ exact，facilitator 是這個 Gateway），並在鏈上質押註冊
  const PRICE = 50_000n;
  const providerWallet = new ethers.Wallet(KEYS[ROLE.provider]);
  const providerStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-e2e-provider-"));
  onCleanup("供應商暫存目錄", () => fs.rmSync(providerStoreDir, { recursive: true, force: true }));
  const made = createProviderApp({
    wallet: providerWallet,
    chainId: 31337,
    vault: vaultAddr,
    usdc: usdcAddr,
    rpc: env.provider,
    gatewayUrl: env.baseUrl,
    price: PRICE,
    store: new FileStore(providerStoreDir),
    now: () => env.clock.nowSec(),
    exact: { facilitatorUrl: `${env.baseUrl}/x402` },
  });
  const provider = made.provider;
  const providerServer = await new Promise((resolve) => {
    const s = made.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  onCleanup("供應商 HTTP 伺服器", () => harness.closeServer(providerServer));
  const providerPort = providerServer.address().port;
  const providerUrl = `http://127.0.0.1:${providerPort}`;
  const PATH = "/v1/images/generate";
  await env.registerProvider("provider", USDC(100), providerUrl); // 100 USDC 質押，端點 = 本機供應商
  await env.sync();
  log(`供應商 ${providerWallet.address} 已在 Registry 質押註冊，端點 ${providerUrl}`);

  // 3. 擁有者：anvil 預設測試金鑰（ROLE.user）；Vault 入金（settle402）＋錢包 USDC（exact）
  const ownerKey = KEYS[ROLE.user];
  const owner = ethers.getAddress(env.address("user"));
  const DEPOSIT = USDC(10);
  const WALLET_USDC = USDC(2);
  await env.mintAndDeposit("user", DEPOSIT);
  await env.send(env.contracts(env.wallets.owner).usdc.mint(owner, WALLET_USDC));
  await env.sync();
  const ledger0 = await env.account("user");
  assert.equal(ledger0.available, DEPOSIT, "Vault 入金已入帳");
  log(`擁有者 ${owner}：帳本可用 ${ledger0.available}，錢包 USDC ${await env.read.usdc.balanceOf(owner)}`);

  // 4. 代理服務專用資料庫（自己建立、結束時刪除）＋ Prisma migration
  const agentDbName = `x402_agent_e2e_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  await harness.withAdmin((cl) => cl.query(`CREATE DATABASE "${agentDbName}"`));
  onCleanup(`代理服務資料庫 ${agentDbName}`, () => harness.withAdmin((cl) => cl.query(`DROP DATABASE IF EXISTS "${agentDbName}" WITH (FORCE)`)));
  const agentDbUrl = harness.dbUrl(agentDbName);
  await harness.run("agent-service prisma migrate deploy", proc.prismaCommand(AGENT), ["migrate", "deploy"], { cwd: AGENT, env: { ...process.env, DATABASE_URL: agentDbUrl } }, 120_000);

  // 5. 組裝代理服務（真實模組，同 src/server.js main()）
  const agentPort = await pickPort(4300, 4399);
  const baseUrl = `http://127.0.0.1:${agentPort}`;
  const masterKeyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "x402-e2e-key-")), "master.key");
  reqAgent("./src/crypto/genMasterKey").generate(masterKeyFile);
  onCleanup("主金鑰暫存檔", () => fs.rmSync(path.dirname(masterKeyFile), { recursive: true, force: true }));
  const svcEnv = {
    PUBLIC_BASE_URL: baseUrl,
    CONSOLE_ORIGIN: "http://localhost:3000",
    CONSOLE_AUTHORIZE_URL: "http://localhost:3000/agent/authorize",
    DATABASE_URL: agentDbUrl,
    CHAIN_ID: "31337",
    PORT: String(agentPort),
    GATEWAY_URL: env.baseUrl,
    RPC_URL: env.anvil.rpcUrl,
    VAULT_ADDRESS: vaultAddr,
    REGISTRY_ADDRESS: ethers.getAddress(c.registry),
    MASTER_KEY_FILE: masterKeyFile,
    ALLOW_HTTP_PROVIDERS: "true",
    APPROVAL_WAIT_SECONDS: "10",
    SSE_KEEPALIVE_SECONDS: "5",
  };
  const svc = await composeAgentService(svcEnv, { providerPort, ethers, onCleanup });
  log(`代理服務監聽 ${baseUrl}（資料庫 ${agentDbName}）`);

  // 6. 前端真實模組（先設好它讀的 NEXT_PUBLIC_* 設定）
  Object.assign(process.env, {
    NEXT_PUBLIC_API_BASE_URL: env.baseUrl,
    NEXT_PUBLIC_CHAIN_ID: "31337",
    NEXT_PUBLIC_AGENT_SERVICE_URL: baseUrl,
    NEXT_PUBLIC_DEPLOYMENT: JSON.stringify({ chainId: 31337, vault: vaultAddr, exitManager: ethers.getAddress(c.exitManager), registry: ethers.getAddress(c.registry), dispute: ethers.getAddress(c.dispute) }),
  });
  const fe = await loadFrontend(env, svcEnv, ownerKey);

  // 共用的情境上下文
  const ctx = { env, harness, ethers, owner, provider, providerWallet, providerUrl, providerPort, PATH, PRICE, DEPOSIT, svc, fe, baseUrl, usdcAddr, vaultAddr, notes: {} };

  // ── 情境 ──────────────────────────────────────────────────────────────────
  await scenario("S1", "Claude 連線：DCR → authorize → 主控台 SIWE 登入 → 同意 → token → MCP initialize／tools/list", (note) => s1(ctx, note));
  await scenario("S2", "settle402 非嚴格：approval_required → ApprovalFlow → 結果；第二次沿用憑證；Gateway／Vault 狀態與結算", (note) => s2(ctx, note));
  await scenario("S3", "settle402 嚴格（圈存上限 = 單價）：一次，憑證不再沿用", (note) => s3(ctx, note));
  await scenario("S4", "exact：pay_x402 → 核准 → EIP-3009 → Gateway facilitator 代送 → 款項只轉一次", (note) => s4(ctx, note));
  await scenario("S5", "證據包：端點回傳、bundleHash 由前端與後端兩套實作重算", (note) => s5(ctx, note));
  await scenario("S6a", "反向：擁有者拒絕待簽請求，Claude 看到 rejected", (note) => s6a(ctx, note));
  await scenario("S6b", "反向：主控台撤銷 OAuth 客戶端 → MCP 401，家族的會話全部停用", (note) => s6b(ctx, note));

  // 摘要
  const failed = results.filter((r) => !r.ok);
  log("────────── 摘要 ──────────");
  for (const r of results) log(`${r.ok ? "PASS" : "FAIL"}  ${r.id}  ${r.title}`);
  log(`總計 ${results.length - failed.length}/${results.length} 通過`);
  return failed.length === 0 ? 0 : 1;
}

// ── 代理服務組裝（同 src/server.js 的 main()，略過行程層面的部分）───────────────────

async function composeAgentService(svcEnv, { providerPort, ethers, onCleanup }) {
  const { loadConfig } = reqAgent("./src/config");
  const { createApp, listen } = reqAgent("./src/server");
  const { createPrisma } = reqAgent("./src/db/pool");
  const { createPrismaRepo } = reqAgent("./src/repo/prisma");
  const { createPrismaPayRepo } = reqAgent("./src/repo/payPrisma");
  const { loadMasterKey, createKeyRing } = reqAgent("./src/crypto/envelope");
  const { createPgLocks } = reqAgent("./src/payments/locks");
  const { createPayments } = reqAgent("./src/payments");
  const { createSafeFetch } = reqAgent("./src/net/safeFetch");
  const { createPush, createPrismaPushStore } = reqAgent("./src/push");
  const { createSiweService } = reqAgent("./src/siwe/service");

  const config = loadConfig(svcEnv, { requireDatabase: true, requirePayments: true });
  const pc = config.payments;
  const masterKey = loadMasterKey(config.masterKeyFile);
  const prisma = createPrisma(config.databaseUrl);
  onCleanup("代理服務 Prisma 連線", () => prisma.$disconnect());
  const repo = createPrismaRepo({ prisma });
  const payRepo = createPrismaPayRepo({ prisma });
  const keyring = createKeyRing({ masterKey, payRepo });
  const locks = createPgLocks({ connectionString: config.databaseUrl, max: pc.lockPoolMax });
  onCleanup("代理服務 advisory lock 連線池", () => locks.close());
  const singleton = await locks.acquireSingleton();
  onCleanup("代理服務 singleton 鎖", () => singleton.release());
  const probe = new ethers.JsonRpcProvider(config.rpcUrl);
  let net;
  try {
    net = await probe.getNetwork();
  } finally {
    probe.destroy();
  }
  if (Number(net.chainId) !== config.chainId) throw new Error(`RPC_URL 是鏈 ${net.chainId}，CHAIN_ID 設定是 ${config.chainId}`);
  const rpc = new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });
  onCleanup("代理服務 RPC provider", () => rpc.destroy());

  // 與 main() 的差別：同一個 createSafeFetch，只多傳它既有的測試用選項（讓連線可以到 loopback 的供應商）
  const providerFetch = createSafeFetch({ allowHttp: pc.allowHttpProviders, timeoutMs: pc.callTimeoutMs + 5000, allowedPorts: [providerPort, 80, 443], testOnlyAllow: { addresses: ["127.0.0.1"] } });

  const siwe = createSiweService({ config, repo });
  const push = createPush({ env: svcEnv, config, siwe, store: createPrismaPushStore({ prisma }) });
  const payments = createPayments({
    config,
    repo,
    payRepo,
    keyring,
    locks,
    providerFetch,
    rpc,
    notifier: push.notifier,
    log: (level, msg, extra) => (level === "error" ? console.error(`[payments] ${msg}`, extra ? JSON.stringify(extra) : "") : undefined),
  });
  const recovered = await payments.service.recoverOnStartup();
  const { app, oauth } = createApp({ config, repo, payments, siwe, push });
  const listener = await listen(app, { host: config.host, port: config.port });
  onCleanup("代理服務 HTTP 與背景執行", async () => {
    await listener.close();
    await Promise.race([payments.service.idle(), sleep(pc.callTimeoutMs + 5000)]);
    keyring.forgetAll();
  });
  return { config, repo, payRepo, payments, oauth, listener, recovered, keyring, prisma };
}

// ── 前端真實模組 ────────────────────────────────────────────────────────────

async function loadFrontend(env, svcEnv, ownerKey) {
  const { privateKeyToAccount } = reqFront("viem/accounts");
  const account = privateKeyToAccount(ownerKey);
  const agentService = await frontModule("libs/agent-service.ts");
  const approvals = await frontModule("libs/agent-approvals.ts");
  const flowMod = await frontModule("libs/agent-approval-flow.ts");
  const issue = await frontModule("libs/api/credential-issue.ts");
  const hook = await frontModule("libs/hooks/useAgentApprovals.ts"); // 真實的 readOnchainProvider／readOnchainUsdc（只載入模組，不渲染 React）
  const guard = await frontModule("libs/typed-data-guard.ts");
  const evidence = await frontModule("libs/agent-evidence-hash.ts");
  const lists = await frontModule("libs/agent-local-lists.ts");
  const config = await frontModule("libs/config.ts");
  const chains = await frontModule("libs/chains.ts");

  // 讀鏈：前端的 readClient(31337) 用 viem 內建的 anvil 鏈設定（http://127.0.0.1:8545）。本機測試的 anvil 是隨機埠，
  // 所以只把這條鏈的 RPC 網址換成這次的 anvil；讀鏈函式（readOnchainProvider、readOnchainUsdc）本身原封不動。
  const chain = chains.getKnownChain(31337);
  assert.ok(chain, "前端沒有 31337 的鏈設定");
  chain.rpcUrls.default.http = [env.anvil.rpcUrl];

  const pin = config.appConfig.deployment;
  assert.ok(pin, "NEXT_PUBLIC_DEPLOYMENT 釘選未被解析：" + j(config.appConfig.issues));
  assert.equal(config.appConfig.agentServiceUrl, new URL(svcEnv.PUBLIC_BASE_URL).origin);

  const store = new agentService.AgentSessionStore();
  const client = agentService.createAgentServiceClient({ baseUrl: svcEnv.PUBLIC_BASE_URL, store });
  const api = approvals.createApprovalsClient({ baseUrl: svcEnv.PUBLIC_BASE_URL, store });
  const deviceId = approvals.generateDeviceId();
  const expected = { host: new URL(svcEnv.CONSOLE_ORIGIN).host, origin: svcEnv.CONSOLE_ORIGIN, chainId: config.appConfig.expectedChainId };

  // 同 hooks/useAgentApprovals.ts 的 gatewayApi（該常數沒有匯出）
  const gatewayApi = {
    prepare: (args) => issue.prepareLockAuthorization(args),
    issue: (args) => issue.issueCredential(args),
    serverNowSec: () => issue.fetchServerNowSec(),
    availableBalance: (owner) => issue.fetchAvailableBalance(owner),
  };
  const signLog = [];
  const makeFlow = (view, { localLists, afterSigningLog } = {}) => {
    const deps = {
      service: api,
      gateway: gatewayApi,
      chain: { readProvider: (address) => hook.readOnchainProvider(pin, address), readUsdc: () => hook.readOnchainUsdc(pin) },
      // 同 hook 的 getSigner：簽名前再過一次 guardTypedData（白名單、欄位、domain 的鏈與 Vault）；錢包是 anvil 測試金鑰
      getSigner: async () => ({
        account: account.address,
        signTypedData: async (typed) => {
          const guarded = guard.guardTypedData(typed);
          signLog.push(guarded.primaryType);
          return account.signTypedData({ ...guarded });
        },
      }),
      owner: account.address,
      deviceId,
      pin,
      getLists: () => localLists ?? lists.EMPTY_LISTS,
      afterSigning: async () => {
        if (afterSigningLog) afterSigningLog.push("afterSigning");
      },
    };
    return new flowMod.ApprovalFlow(deps, view);
  };
  return { account, agentService, approvals, flowMod, issue, hook, guard, evidence, lists, config, client, api, store, deviceId, expected, makeFlow, signLog, pin };
}

// ── Claude（MCP client，走 SDK 的 OAuth）──────────────────────────────────

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

class ClaudeOAuthProvider {
  constructor() {
    this.authUrl = null;
    this._info = undefined;
    this._tokens = undefined;
    this._verifier = undefined;
  }
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata() {
    return { client_name: "Claude (local e2e)", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() {
    return this._info;
  }
  saveClientInformation(i) {
    this._info = i;
  }
  tokens() {
    return this._tokens;
  }
  saveTokens(t) {
    this._tokens = t;
  }
  redirectToAuthorization(url) {
    this.authUrl = url;
  }
  saveCodeVerifier(v) {
    this._verifier = v;
  }
  codeVerifier() {
    return this._verifier;
  }
}

async function mcpSession(authProvider, baseUrl) {
  const { Client } = reqAgent("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = reqAgent("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { authProvider });
  const client = new Client({ name: "claude-local-e2e", version: "1" });
  return { transport, client };
}

function wrapClient(client) {
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    const text = r.content && r.content[0] && r.content[0].text;
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { isError: !!r.isError, body, raw: r };
  };
  return { client, call };
}

// ── S1 ──────────────────────────────────────────────────────────────────────

async function s1(ctx, note) {
  const { fe, baseUrl, owner } = ctx;
  const { UnauthorizedError } = reqAgent("@modelcontextprotocol/sdk/client/auth.js");
  // 0. 沒有權杖：401 加 WWW-Authenticate（resource_metadata）
  const bare = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  assert.equal(bare.status, 401);
  assert.match(bare.headers.get("www-authenticate") || "", /resource_metadata=/);
  note("未授權的 POST /mcp → 401，WWW-Authenticate 帶 resource_metadata");

  // 1. SDK client 連線 → 401 → 探索 → DCR → PKCE → redirectToAuthorization
  const oauth = new ClaudeOAuthProvider();
  let { transport, client } = await mcpSession(oauth, baseUrl);
  let threw = null;
  try {
    await client.connect(transport);
  } catch (e) {
    threw = e;
  }
  assert.ok(threw instanceof UnauthorizedError, `第一次連線應該要求授權，實際：${threw && threw.message}`);
  assert.ok(oauth.authUrl, "SDK 沒有呼叫 redirectToAuthorization");
  const clientId = oauth._info.client_id;
  const authUrl = new URL(oauth.authUrl.toString());
  assert.equal(authUrl.pathname, "/oauth/authorize");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  note(`DCR 完成 client_id=${sh(clientId)}；authorize 網址帶 PKCE S256 與 resource=${authUrl.searchParams.get("resource")}`);

  // 2. /oauth/authorize → 302 轉到主控台授權頁（不跟隨）
  const authRes = await fetch(authUrl, { redirect: "manual" });
  assert.equal(authRes.status, 302);
  const loc = new URL(authRes.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, "http://localhost:3000/agent/authorize");
  const requestId = loc.searchParams.get("request");
  assert.ok(requestId);

  // 3. 主控台（前端 client）：SIWE 登入 → 取得授權請求 → 同意
  const session = await fe.client.signIn({ address: fe.account.address, expected: fe.expected, signMessage: (message) => fe.account.signMessage({ message }) });
  assert.equal(session.address, owner);
  note(`主控台 SIWE 登入成功（前端 agent-service.ts 的 signIn），位址 ${owner}`);
  const req = await fe.client.getOAuthRequest(requestId);
  assert.equal(req.client.id, clientId);
  assert.equal(req.redirectUri, REDIRECT);
  const consent = await fe.client.consent(req, true);
  assert.equal(consent.approved, true);
  const code = new URL(consent.redirectUrl).searchParams.get("code");
  assert.ok(code);
  note(`consent 通過前端對 redirect 的白名單檢查，授權碼已取得（redirect 主機 ${req.client.redirectHost}）`);

  // 4. 換權杖、重新連線
  await transport.finishAuth(code);
  ({ transport, client } = await mcpSession(oauth, baseUrl));
  await client.connect(transport);
  assert.ok(oauth._tokens && oauth._tokens.access_token && oauth._tokens.refresh_token);
  const wrapped = wrapClient(client);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  const expectedTools = ["wallet_status", "list_providers", "get_provider", "quote_call", "list_sessions", "get_receipts", "spending_history", "payment_settings", "owner_history", "paid_call", "pay_x402", "approval_status", "resume_payment"].sort();
  assert.deepEqual(tools, expectedTools);
  note(`tools/list = ${tools.length} 個：${tools.join(", ")}`);
  const ws = await wrapped.call("wallet_status");
  assert.equal(ws.isError, false, j(ws.body));
  assert.equal(ws.body.owner_address, owner);
  note(`wallet_status：owner=${ws.body.owner_address}，帳本可用=${ws.body.balance && ws.body.balance.available}`);
  // list_providers 讀 Gateway 的索引（Indexer 套用鏈上登記要一點時間）：等到本機供應商出現
  let lp;
  for (let i = 0; i < 60; i++) {
    lp = await wrapped.call("list_providers");
    if (!lp.isError && lp.body.providers.some((p) => p.address === ctx.providerWallet.address)) break;
    await sleep(1000);
  }
  const listed = lp.body && lp.body.providers && lp.body.providers.find((p) => p.address === ctx.providerWallet.address);
  assert.ok(listed && listed.untrusted.endpoint_url === ctx.providerUrl, `list_providers 應列出本機供應商：${j(lp.body)}`);
  assert.equal(lp.body.profile_verified, false);
  note(`list_providers（Gateway 索引）列出供應商 ${ctx.providerWallet.address}（質押 ${listed.stake}，商家資料 ${listed.profile_status}）`);
  const gp = await wrapped.call("get_provider", { provider: ctx.providerWallet.address });
  assert.equal(gp.isError, false, j(gp.body));
  assert.equal(gp.body.address, ctx.providerWallet.address);
  assert.equal(gp.body.profile_status, "missing");
  const settings = await wrapped.call("payment_settings");
  assert.equal(settings.isError, false, j(settings.body));
  assert.equal(settings.body.connection.client_id, clientId);
  const hist = await wrapped.call("owner_history");
  assert.equal(hist.isError, false, j(hist.body));
  assert.equal(ws.body.wallet_usdc.known, true, `wallet_usdc 應讀得到：${j(ws.body.wallet_usdc)}`);
  note(`get_provider、payment_settings、owner_history 可用；wallet_usdc=${ws.body.wallet_usdc.amount}，vault_available=${ws.body.vault_available.amount}`);
  Object.assign(ctx.notes, { oauth, claude: wrapped, clientId, accessToken: oauth._tokens.access_token });
}

// ── 共用：擁有者在主控台核准一個請求 ───────────────────────────────────────

async function ownerApprove(ctx, requestId, { localLists, ackAll = true, expect } = {}) {
  const { fe } = ctx;
  const afterSigningLog = [];
  const view = await fe.api.get(requestId, fe.deviceId);
  const flow = fe.makeFlow(view, { localLists, afterSigningLog });
  await flow.begin();
  let st = flow.getState();
  assert.equal(st.phase, "review", `begin 後應在 review，實際 ${st.phase}：${j(st.failure)}`);
  const review = st.review;
  const info = {
    kind: review.kind,
    findings: [...(review.provider ? review.provider.findings : []), ...(review.payee ? [review.payee.finding] : [])].map((f) => f.code),
    requiredAcks: review.requiredAcks,
    cap: { strict: review.cap.strict, min: review.cap.min, max: review.cap.max, chosen: review.cap.chosen },
    balance: review.balance,
    changes: review.hasChanges,
    blockers: review.blockers.map((b) => b.code),
  };
  if (expect) expect(info, flow);
  if (ackAll) for (const k of review.requiredAcks) flow.setAck(k, true);
  await flow.approve();
  st = flow.getState();
  info.final = st.phase;
  info.steps = st.steps.map((s) => `${s.key}:${s.state}`).join(" ");
  info.failure = st.failure;
  info.afterSigning = afterSigningLog.length;
  info.view = st.view;
  return { flow, info, state: st };
}

async function pollPending(ctx, ms = 20_000, pred = () => true) {
  const end = Date.now() + ms;
  for (;;) {
    const list = await ctx.fe.api.list("open");
    const hit = list.find(pred);
    if (hit) return hit;
    if (Date.now() > end) throw new Error("等不到待簽請求");
    await sleep(100);
  }
}

// ── S2 ──────────────────────────────────────────────────────────────────────

async function s2(ctx, note) {
  const { env, fe, owner, PRICE, DEPOSIT, provider, providerWallet, PATH } = ctx;
  const claude = ctx.notes.claude;
  assert.ok(claude, "S1 沒有完成，沒有 Claude 連線");
  const pa = providerWallet.address;

  const q = await claude.call("quote_call", { provider: pa, path: PATH, method: "POST" });
  assert.equal(q.isError, false, j(q.body));
  assert.equal(q.body.price_per_call, String(PRICE));
  assert.equal(q.body.approval_required, true);
  note(`quote_call：單價 ${q.body.price_per_call}，需要擁有者核准`);

  const accountBefore = await env.account("user");
  const first = await claude.call("paid_call", { provider: pa, path: PATH, method: "POST", body: { prompt: "penguin one" }, strict: false, expected_calls: 3, reason: "local e2e" });
  assert.equal(first.isError, false, j(first.body));
  assert.equal(first.body.status, "approval_required", j(first.body));
  const requestId = first.body.request_id;
  assert.ok(requestId && first.body.approval_url, "approval_required 要帶 request_id 與 approval_url");
  assert.equal(first.body.strict, false);
  assert.equal(first.body.max_lock, String(PRICE * 3n));
  note(`paid_call → approval_required：request ${sh(requestId)}，單價 ${first.body.price_per_call}，max_lock ${first.body.max_lock}，approval_url=${first.body.approval_url.replace(/\?.*/, "?id=…")}`);

  // 擁有者的主控台看得到它
  const open = await fe.api.list("open");
  assert.ok(open.some((r) => r.id === requestId && r.status === "PENDING"));

  // ApprovalFlow：begin（lock → reprobe → 讀鏈核對）→ review → approve
  const ap = await ownerApprove(ctx, requestId, {
    localLists: fe.lists.addProvider(fe.lists.EMPTY_LISTS, { address: pa, label: "e2e provider" }, Date.now()).lists,
    expect: (info) => {
      assert.equal(info.kind, "settle402");
      assert.equal(info.cap.strict, false);
      assert.equal(info.cap.min, PRICE);
      assert.equal(info.cap.max, PRICE * 3n);
      assert.deepEqual(info.blockers, []);
      assert.equal(info.balance, DEPOSIT, "review 讀到的可動用餘額 = 入金");
    },
  });
  note(`ApprovalFlow review：findings=[${ap.info.findings.join(",")}]，requiredAcks=[${ap.info.requiredAcks.join(",")}]，cap=${ap.info.cap.chosen}，餘額=${ap.info.balance}`);
  note(`ApprovalFlow 結束：phase=${ap.info.final}；步驟 ${ap.info.steps}；簽名 ${fe.signLog.join(" + ")}；afterSigning×${ap.info.afterSigning}`);
  assert.equal(ap.info.final, "finished", `流程未完成：${j(ap.info.failure)}`);
  const view = ap.info.view;
  assert.equal(view.status, "DONE");
  const macaroonId = view.macaroonId;
  const macaroonHash = view.macaroonIdHash;
  assert.ok(macaroonId && macaroonHash);

  // Claude 取得結果
  const st = await claude.call("approval_status", { request_id: requestId });
  assert.equal(st.body.status, "DONE", j(st.body));
  const res = await claude.call("resume_payment", { request_id: requestId, wait_seconds: 5 });
  assert.equal(res.body.status, "completed", j(res.body));
  assert.equal(res.body.http_status, 200);
  const content = JSON.parse(res.body.untrusted_content.content);
  assert.equal(content.prompt, "penguin one");
  assert.equal(content.billed.payer, owner);
  assert.deepEqual([content.billed.seq, content.billed.cumulativeAmount], [1, String(PRICE)]);
  assert.ok(res.body.receipt, "要有供應商簽的票根");
  note(`resume_payment → completed：HTTP ${res.body.http_status}，billed seq=${content.billed.seq} cumulative=${content.billed.cumulativeAmount}，receipt 有簽名`);

  // Gateway／Vault：憑證 LOCKED，圈存 = 150000；可用餘額減少同額
  const ticket = await env.ticket(macaroonId);
  assert.equal(ticket.status, "LOCKED");
  assert.equal(ticket.maxCapAmount, PRICE * 3n);
  const acct = await env.account("user");
  assert.equal(acct.locked - accountBefore.locked, PRICE * 3n);
  assert.equal(accountBefore.available - acct.available, PRICE * 3n);
  note(`Gateway：憑證 ${sh(macaroonId)} status=LOCKED maxCap=${ticket.maxCapAmount}；帳本 locked=${acct.locked}，available=${acct.available}（入金 ${DEPOSIT}）`);

  // 第二次 paid_call：沿用憑證，不需要新的核准
  const reqCountBefore = (await ctx.svc.payRepo.listPendingRequests({ ownerAddress: owner.toLowerCase(), limit: 100 })).length;
  const second = await claude.call("paid_call", { provider: pa, path: PATH, method: "POST", body: { prompt: "penguin two" }, strict: false });
  assert.equal(second.isError, false, j(second.body));
  assert.equal(second.body.status, "completed", j(second.body));
  const c2 = JSON.parse(second.body.untrusted_content.content);
  assert.deepEqual([c2.billed.seq, c2.billed.cumulativeAmount], [2, String(PRICE * 2n)]);
  assert.equal(second.body.session.macaroon_id.toLowerCase(), macaroonId.toLowerCase());
  const reqCountAfter = (await ctx.svc.payRepo.listPendingRequests({ ownerAddress: owner.toLowerCase(), limit: 100 })).length;
  assert.equal(reqCountAfter, reqCountBefore, "第二次呼叫不得建立新的待簽請求");
  assert.equal((await fe.api.list("open")).length, 0);
  note(`第二次 paid_call：直接 completed（seq=${c2.billed.seq}，cumulative=${c2.billed.cumulativeAmount}），沿用同一張憑證，沒有新的待簽請求`);

  // 收據、花費紀錄、憑證清單
  const ls = await claude.call("list_sessions");
  const mine = ls.body.find((s) => s.macaroon_id_hash.toLowerCase() === macaroonHash.toLowerCase());
  assert.ok(mine && mine.state === "active" && mine.calls === 2 && mine.spent === String(PRICE * 2n) && mine.strict === false, j(ls.body));
  const rc = await claude.call("get_receipts", { macaroon_id: macaroonId });
  assert.equal(rc.body.receipts.length, 2, j(rc.body));
  const sp = await claude.call("spending_history");
  assert.equal(sp.body.totals.credential_spent, String(PRICE * 2n));
  assert.equal(sp.body.totals.live_credentials_worst_case_loss, String(PRICE * 3n));
  note(`list_sessions：active calls=2 spent=${mine.spent}；get_receipts：${rc.body.receipts.length} 張票根；spending_history：credential_spent=${sp.body.totals.credential_spent}，live worst case=${sp.body.totals.live_credentials_worst_case_loss}`);

  // 供應商回報 → Gateway 結算 → 上鏈
  const used = PRICE * 2n;
  const providerBefore = await env.chainBalance("provider");
  const closed = await provider.close(macaroonHash);
  assert.equal(closed.status, "REPORTED", j(closed.lastReportError));
  assert.equal(closed.signedReport.report.actualAmount, used.toString());
  let t2 = await env.ticket(macaroonId);
  assert.deepEqual([t2.status, t2.actualAmount], ["SETTLED", used]);
  const mid = await env.account("user");
  assert.equal(mid.locked, accountBefore.locked, "圈存全部釋放");
  assert.equal(accountBefore.available - mid.available, used, "可用餘額只少了實際用量");
  await env.workers.settlement.runOnce();
  await env.sync();
  t2 = await env.ticket(macaroonId);
  assert.equal(t2.onChainStatus, "POSTED");
  assert.equal(await env.read.vault.isSettled(macaroonHash), true);
  const earned = (await env.chainBalance("provider")) - providerBefore;
  assert.equal(earned, used - t2.feeAmount);
  const finalAcct = await env.account("user");
  assert.equal(DEPOSIT - finalAcct.available, used);
  await env.assertReconciled(assert);
  note(`結算：供應商回報 actual=${used}（用量 2×${PRICE}）；ticket SETTLED→POSTED，isSettled=true；擁有者 available ${DEPOSIT}→${finalAcct.available}（少 ${used}）；供應商鏈上入帳 ${earned}（= 用量 ${used} − 手續費 ${t2.feeAmount}）；三方對帳一致`);
  Object.assign(ctx.notes, { s2: { requestId, macaroonId, macaroonHash, used, earned } });
}

// ── S3 ──────────────────────────────────────────────────────────────────────

async function s3(ctx, note) {
  const { env, fe, owner, PRICE, providerWallet, PATH, provider } = ctx;
  const claude = ctx.notes.claude;
  assert.ok(claude, "S1 沒有完成");
  const pa = providerWallet.address;
  const acctBefore = await env.account("user");

  // 這次在同一個 POST 的等待窗口內核准：paid_call 直接回結果
  const callP = claude.call("paid_call", { provider: pa, path: PATH, method: "POST", body: { prompt: "strict once" }, reason: "strict e2e" }); // strict 預設 true
  const pending = await pollPending(ctx, 20_000, (r) => r.strict === true && r.kind === "settle402");
  assert.equal(pending.pricePerCall, String(PRICE));
  assert.equal(pending.suggestedCap, String(PRICE), "嚴格模式的圈存上限 = 單價");
  const ap = await ownerApprove(ctx, pending.id, {
    localLists: fe.lists.addProvider(fe.lists.EMPTY_LISTS, { address: pa, label: "e2e provider" }, Date.now()).lists,
    expect: (info, flow) => {
      assert.equal(info.cap.strict, true);
      assert.equal(info.cap.min, info.cap.max);
      assert.equal(flow.setCap(PRICE * 2n), false, "嚴格模式不得調高圈存上限");
    },
  });
  assert.equal(ap.info.final, "finished", j(ap.info.failure));
  const macaroonId = ap.info.view.macaroonId;
  const hash = ap.info.view.macaroonIdHash;
  const first = await callP;
  note(`paid_call 在等待窗口內拿到結果：status=${first.body.status}；review cap=${ap.info.cap.chosen}（嚴格，不可調高）；setCap(2×價)=拒絕`);
  assert.equal(first.body.status, "completed", j(first.body));
  const c1 = JSON.parse(first.body.untrusted_content.content);
  assert.deepEqual([c1.prompt, c1.billed.seq], ["strict once", 1]);

  const t = await env.ticket(macaroonId);
  assert.equal(t.maxCapAmount, PRICE, "Gateway 圈存 = 單價");
  const acct = await env.account("user");
  assert.equal(acct.locked - acctBefore.locked, PRICE);
  note(`Gateway：憑證 ${sh(macaroonId)} maxCap=${t.maxCapAmount}（= 單價），帳本 locked +${acct.locked - acctBefore.locked}`);

  // 憑證不再沿用：第二次 paid_call 要重新核准（不會直接 completed）
  const reqIdsBefore = (await ctx.svc.payRepo.listPendingRequests({ ownerAddress: owner.toLowerCase(), limit: 100 })).map((r) => r.id);
  const again = await claude.call("paid_call", { provider: pa, path: PATH, method: "POST", body: { prompt: "strict twice" } });
  assert.equal(again.body.status, "approval_required", j(again.body));
  assert.ok(!reqIdsBefore.includes(again.body.request_id), "必須是新的請求");
  const ls = await claude.call("list_sessions");
  const mine = ls.body.find((s) => s.macaroon_id_hash.toLowerCase() === hash.toLowerCase());
  assert.ok(mine.strict === true && mine.calls === 1, j(mine));
  assert.notEqual(mine.state, "active", "嚴格憑證用過一次就不再是 active");
  const providerSeq = (await provider.store.get(hash.toLowerCase())).seq;
  assert.equal(String(providerSeq), "1", "供應商端這張憑證只服務過一次");
  note(`第二次 paid_call → approval_required（新請求 ${sh(again.body.request_id)}）；嚴格憑證 state=${mine.state}（reason=${mine.reason}），calls=${mine.calls}，供應商端 seq=${providerSeq}`);
  Object.assign(ctx.notes, { s3: { macaroonId, hash, pendingSecond: again.body.request_id } });

  // 結算這張嚴格憑證：用量 = 單價，圈存全數轉為用量
  const closed = await provider.close(hash);
  assert.equal(closed.status, "REPORTED", j(closed.lastReportError));
  const t2 = await env.ticket(macaroonId);
  assert.deepEqual([t2.status, t2.actualAmount], ["SETTLED", PRICE]);
  await env.workers.settlement.runOnce();
  await env.sync();
  assert.equal(await env.read.vault.isSettled(hash), true);
  await env.assertReconciled(assert);
  note(`結算：actual=${PRICE}，ticket SETTLED，鏈上 isSettled=true，對帳一致`);
}

// ── S4 exact ───────────────────────────────────────────────────────────────

async function s4(ctx, note) {
  const { env, fe, owner, PRICE, providerWallet, PATH, providerPort, vaultAddr, ethers } = ctx;
  const claude = ctx.notes.claude;
  assert.ok(claude, "S1 沒有完成");
  const url = `http://127.0.0.1:${providerPort}${PATH}`;
  const usdc = env.read.usdc;
  const before = { owner: await usdc.balanceOf(owner), payee: await usdc.balanceOf(providerWallet.address), vault: await usdc.balanceOf(vaultAddr), acct: await env.account("user") };
  const relayRowsBefore = await env.prisma.relayRequest.count({ where: { kind: "EXACT", account: owner } });

  const first = await claude.call("pay_x402", { url, method: "POST", body: { prompt: "exact pay" }, reason: "exact e2e" });
  assert.equal(first.isError, false, j(first.body));
  assert.equal(first.body.status, "approval_required", j(first.body));
  assert.equal(first.body.kind, "exact");
  assert.equal(first.body.pay_to.toLowerCase(), providerWallet.address.toLowerCase());
  assert.equal(first.body.price_per_call, String(PRICE));
  const requestId = first.body.request_id;
  note(`pay_x402 → approval_required：request ${sh(requestId)}，payTo=${first.body.pay_to}，金額 ${first.body.price_per_call}`);

  const payees = fe.lists.addPayee(fe.lists.EMPTY_LISTS, { host: `127.0.0.1:${providerPort}`, address: providerWallet.address, label: "e2e payee" }, Date.now());
  assert.ok(payees.ok);
  const ap = await ownerApprove(ctx, requestId, {
    localLists: payees.lists,
    expect: (info) => {
      assert.equal(info.kind, "exact");
      assert.deepEqual(info.findings, ["payee_match"], "收款方與本機表相符");
      assert.deepEqual(info.requiredAcks, []);
    },
  });
  assert.equal(ap.info.final, "finished", j(ap.info.failure));
  note(`ApprovalFlow（exact）：findings=[${ap.info.findings}]；步驟 ${ap.info.steps}；簽名 ${fe.signLog.slice(-1)}；afterSigning×${ap.info.afterSigning}`);
  const st = await claude.call("approval_status", { request_id: requestId });
  assert.equal(st.body.status, "DONE", j(st.body));
  const res = await claude.call("resume_payment", { request_id: requestId, wait_seconds: 5 });
  assert.equal(res.body.status, "completed", j(res.body));
  const content = JSON.parse(res.body.untrusted_content.content);
  assert.deepEqual([content.prompt, content.billed.scheme, content.billed.amount, content.billed.payer], ["exact pay", "exact", String(PRICE), owner]);
  const view = ap.info.view;
  const tx = view.result && view.result.transaction;
  assert.match(String(tx), /^0x[0-9a-f]{64}$/);
  note(`Claude 取得結果：HTTP ${res.body.http_status}，billed.scheme=exact amount=${content.billed.amount}；交易 ${sh(tx)}`);

  // 鏈上：款項只轉一次
  const after = { owner: await usdc.balanceOf(owner), payee: await usdc.balanceOf(providerWallet.address), vault: await usdc.balanceOf(vaultAddr), acct: await env.account("user") };
  assert.equal(before.owner - after.owner, PRICE, "擁有者錢包少了單價");
  assert.equal(after.payee - before.payee, PRICE, "收款方多了單價");
  assert.equal(after.vault, before.vault, "Vault 不受影響");
  assert.equal(after.acct.available, before.acct.available, "帳本不受影響");
  const receipt = await env.provider.getTransactionReceipt(tx);
  assert.equal(receipt.status, 1);
  assert.equal(ethers.getAddress(receipt.from), ethers.getAddress(env.address("sender")), "gas 由 Gateway 的代送者支付");
  const transferLogs = receipt.logs.filter((l) => l.address.toLowerCase() === ctx.usdcAddr.toLowerCase() && l.topics[0] === ethers.id("Transfer(address,address,uint256)"));
  assert.equal(transferLogs.length, 1, "該交易只有一筆 USDC Transfer");
  const relayRows = await env.prisma.relayRequest.count({ where: { kind: "EXACT", account: owner } });
  assert.equal(relayRows - relayRowsBefore, 1, "Gateway 只建立一筆代送請求");
  // 已完成的請求不能再取得新的 EIP-3009（同一份授權只換一次交付；要再付必須是新的請求）
  await assert.rejects(() => fe.api.exactTypedData(requestId, fe.deviceId), (e) => e && e.status === 409);
  assert.equal(await usdc.balanceOf(owner), after.owner, "重試沒有造成第二次轉帳");
  const sp = await claude.call("spending_history");
  const ex = sp.body.exact_payments.find((x) => x.request_id === requestId);
  assert.ok(ex && ex.status === "DONE" && ex.amount === String(PRICE) && ex.transaction === tx, j(sp.body.exact_payments));
  note(`鏈上：擁有者錢包 ${before.owner}→${after.owner}（−${before.owner - after.owner}），收款方 +${after.payee - before.payee}，Vault 不變，帳本 available 不變；代送者付 gas；1 筆 USDC Transfer；spending_history.exact_spent=${sp.body.totals.exact_spent}`);
}

// ── S5 evidence ────────────────────────────────────────────────────────────

async function s5(ctx, note) {
  const { fe, owner, PRICE } = ctx;
  const s2n = ctx.notes.s2;
  assert.ok(s2n, "S2 沒有產生憑證");
  const backend = reqAgent("./src/payments/evidenceBundle");
  const checkOne = async (label, id, expectCalls, expectCap) => {
    const bundle = await fe.client.getCredentialEvidence(id);
    assert.equal(bundle.version, backend.BUNDLE_VERSION);
    assert.equal(bundle.owner.toLowerCase(), owner.toLowerCase());
    assert.equal(bundle.macaroonIdHash.toLowerCase(), (await ctx.svc.payRepo.findSession(id)).macaroonId.toLowerCase());
    assert.equal(bundle.maxCap, String(expectCap));
    assert.equal(bundle.receipts.length, expectCalls, "receipt 數量 = 成功的呼叫數");
    assert.ok(bundle.vouchers.length >= bundle.receipts.length, "每張票根都有對應的 Voucher");
    const evKinds = (bundle.events || []).map((e) => `${e.event || e.step || e.kind || e.type || "?"}${e.reason ? `(${e.reason})` : ""}`);
    if (process.env.E2E_DEBUG) console.log(j(bundle.events), j((bundle.vouchers || []).map((v) => v.voucher || v)));
    assert.ok(bundle.credential && bundle.sessionKeyGrant && bundle.sessionKey, "含憑證、SessionKey 授權與會話金鑰地址");
    assert.ok(!/privateKey|"secret"|mnemonic/i.test(JSON.stringify(bundle)), "不含任何私鑰");
    const frontOk = fe.evidence.verifyEvidenceBundleHash(bundle);
    const frontHash = fe.evidence.evidenceBundleHash(bundle);
    const backHash = backend.evidenceBundleHash(bundle);
    assert.equal(frontOk, true, "前端 verifyEvidenceBundleHash");
    assert.equal(frontHash.toLowerCase(), String(bundle.bundleHash).toLowerCase());
    assert.equal(backHash.toLowerCase(), String(bundle.bundleHash).toLowerCase(), "後端 evidenceBundle.js 重算");
    // 竄改一個欄位 → 前後端都驗證失敗
    const tampered = { ...bundle, maxCap: String(BigInt(bundle.maxCap) + 1n) };
    assert.equal(fe.evidence.verifyEvidenceBundleHash(tampered), false);
    assert.notEqual(backend.evidenceBundleHash(tampered).toLowerCase(), String(bundle.bundleHash).toLowerCase());
    // 不參與雜湊的欄位（generatedAt）改動不影響
    assert.equal(fe.evidence.verifyEvidenceBundleHash({ ...bundle, generatedAt: "2000-01-01T00:00:00.000Z" }), true);
    note(`${label}：bundleHash ${sh(bundle.bundleHash)}；vouchers=${bundle.vouchers.length} receipts=${bundle.receipts.length} invalidReceipts=${(bundle.invalidReceipts || []).length} events=[${evKinds.join(",")}] maxCap=${bundle.maxCap}；前端 agent-evidence-hash.ts 與後端 evidenceBundle.js 重算相同；竄改 maxCap → 不符`);
    return bundle;
  };
  await checkOne("非嚴格憑證（S2）", s2n.macaroonId, 2, PRICE * 3n);
  if (ctx.notes.s3) await checkOne("嚴格憑證（S3）", ctx.notes.s3.macaroonId, 1, PRICE);
  // 用 hash 也查得到；不存在的憑證 404
  const byHash = await fe.client.getCredentialEvidence(s2n.macaroonHash);
  assert.equal(byHash.macaroonIdHash.toLowerCase(), s2n.macaroonHash.toLowerCase());
  await assert.rejects(() => fe.client.getCredentialEvidence("00000000-0000-4000-8000-000000000000"), (e) => e && e.status === 404);
  const creds = await fe.client.listCredentials();
  assert.ok(creds.length >= 2);
  note(`listCredentials（前端 client）：${creds.length} 張憑證；以 UUID／bytes32 都能取證據；不存在的憑證 404`);
}

// ── S6a reject ──────────────────────────────────────────────────────────────

async function s6a(ctx, note) {
  const { fe } = ctx;
  const claude = ctx.notes.claude;
  const id = ctx.notes.s3 && ctx.notes.s3.pendingSecond;
  assert.ok(claude && id, "需要 S3 留下的待簽請求");
  const view = await fe.api.get(id, fe.deviceId);
  assert.equal(view.status, "PENDING");
  const flow = fe.makeFlow(view);
  await flow.begin();
  assert.equal(flow.getState().phase, "review");
  const sigBefore = fe.signLog.length;
  await flow.reject();
  const after = await fe.api.get(id, fe.deviceId);
  assert.equal(after.status, "REJECTED");
  const st = await claude.call("approval_status", { request_id: id });
  assert.equal(st.body.status, "REJECTED", j(st.body));
  const res = await claude.call("resume_payment", { request_id: id, wait_seconds: 0 });
  assert.equal(res.body.status, "rejected", j(res.body));
  assert.equal(fe.signLog.length, sigBefore, "拒絕不簽任何東西");
  // 拒絕後的請求不能再被核准
  const lateFlow = fe.makeFlow(after);
  await lateFlow.begin();
  assert.notEqual(lateFlow.getState().phase, "review", "已拒絕的請求不得再進入 review");
  note(`flow.reject() → 伺服器 REJECTED；Claude approval_status=${st.body.status}，resume_payment.status=${res.body.status}；沒有任何簽名；已拒絕請求再 begin → phase=${lateFlow.getState().phase}`);
}

// ── S6b revoke ──────────────────────────────────────────────────────────────

async function s6b(ctx, note) {
  const { fe, owner, svc, env, PRICE, providerWallet, PATH } = ctx;
  const { clientId, accessToken, oauth, claude } = ctx.notes;
  assert.ok(clientId && accessToken, "需要 S1 的連線");
  const pa = providerWallet.address;
  const favorite = fe.lists.addProvider(fe.lists.EMPTY_LISTS, { address: pa, label: "e2e provider" }, Date.now()).lists;

  // 撤銷前先準備兩樣東西：一張仍可使用的非嚴格憑證（新核准），和一個還在等待簽名的請求
  const callP = claude.call("paid_call", { provider: pa, path: PATH, method: "POST", body: { prompt: "before revoke" }, strict: false, expected_calls: 2 });
  const pending = await pollPending(ctx, 20_000, (r) => r.strict === false && r.kind === "settle402");
  const ap = await ownerApprove(ctx, pending.id, { localLists: favorite });
  assert.equal(ap.info.final, "finished", j(ap.info.failure));
  const live = await callP;
  assert.equal(live.body.status, "completed", j(live.body));
  const liveUuid = ap.info.view.macaroonId;
  const liveHash = ap.info.view.macaroonIdHash;
  const waiting = await claude.call("pay_x402", { url: `http://127.0.0.1:${ctx.providerPort}${PATH}`, method: "POST", body: { prompt: "never approved" } });
  assert.equal(waiting.body.status, "approval_required", j(waiting.body));
  const waitingId = waiting.body.request_id;
  const lsBefore = await claude.call("list_sessions");
  const liveRow = lsBefore.body.find((x) => x.macaroon_id_hash.toLowerCase() === liveHash.toLowerCase());
  assert.equal(liveRow.state, "active");
  const ticketBefore = await env.ticket(liveUuid);
  note(`撤銷前：新核准的非嚴格憑證 ${sh(liveUuid)} state=active（calls=${liveRow.calls}）；另有等待簽名的 exact 請求 ${sh(waitingId)}；Gateway ticket=${ticketBefore.status}`);

  const clients = await fe.client.listClients();
  const mine = clients.find((c) => c.id === clientId);
  assert.ok(mine, `主控台客戶端清單應包含這個 Claude 客戶端：${j(clients)}`);
  await fe.client.revokeClient(clientId);

  // 之後的 MCP 呼叫：401 加 WWW-Authenticate
  const res = await fetch(`${ctx.baseUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${accessToken}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") || "", /Bearer/);
  // refresh token 也不能再換
  const rt = await fetch(`${ctx.baseUrl}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: oauth._tokens.refresh_token }).toString() });
  assert.equal(rt.status, 400);
  // 真正的 SDK client 再呼叫也失敗（它會嘗試 refresh，失敗後要求重新授權）
  let sdkErr = null;
  try {
    await claude.call("list_sessions");
  } catch (e) {
    sdkErr = e;
  }
  assert.ok(sdkErr, "撤銷後 SDK client 的工具呼叫應該失敗");
  note(`撤銷後：POST /mcp → 401（WWW-Authenticate 有帶）；refresh grant → ${rt.status}；SDK client 工具呼叫失敗：${String(sdkErr.message).slice(0, 80)}`);

  // 家族的會話：全部停用、金鑰銷毀；等待簽名的請求被取消
  const sessionsAfter = await svc.payRepo.listSessions({ ownerAddress: owner.toLowerCase(), limit: 100 });
  const stillLive = sessionsAfter.filter((x) => !x.deactivatedAt);
  assert.equal(stillLive.length, 0, `撤銷後所有會話都應停用：${stillLive.map((x) => x.macaroonId.slice(0, 10)).join(",")}`);
  const liveAfter = sessionsAfter.find((x) => x.macaroonId.toLowerCase() === liveHash.toLowerCase());
  assert.equal(liveAfter.deactivatedReason, "family_revoked");
  assert.ok(liveAfter.keyDestroyedAt, "會話金鑰已銷毀");
  const waitingAfter = await fe.api.get(waitingId, fe.deviceId);
  assert.ok(["REJECTED", "EXPIRED", "FAILED"].includes(waitingAfter.status), `等待中的請求應被取消，實際 ${waitingAfter.status}`);
  assert.equal((await fe.api.list("open")).length, 0);
  // 撤銷不會動 Gateway 的圈存：憑證仍鎖定到期限（最壞損失 = 圈存上限），供應商仍可回報
  const ticketAfter = await env.ticket(liveUuid);
  assert.equal(ticketAfter.status, "LOCKED");
  note(`撤銷後：${sessionsAfter.length} 張憑證全部 deactivated；新憑證 reason=${liveAfter.deactivatedReason}、會話金鑰已銷毀；等待簽名的請求 → ${waitingAfter.status}（${waitingAfter.failure && waitingAfter.failure.code}）；主控台 open 請求 0 筆；Gateway ticket 仍 ${ticketAfter.status}（圈存 ${ticketAfter.maxCapAmount} 鎖到期限，與最壞損失 = 圈存上限一致）`);
}

// ── 入口 ────────────────────────────────────────────────────────────────────

let code = 1;
try {
  code = await main();
} catch (e) {
  log("致命錯誤：", (e && e.stack) || e);
  code = 1;
} finally {
  await cleanupAll();
  log(`結束碼 ${code}，總耗時 ${((Date.now() - T0) / 1000).toFixed(1)}s`);
}
process.exit(code);
