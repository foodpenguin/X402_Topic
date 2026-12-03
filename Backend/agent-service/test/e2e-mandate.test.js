// test/e2e-mandate.test.js
// 「支出委託與自主付款」的真實端對端驗收（AGENT_MANDATE_PLAN_2026-12 §5～§7、§9）。
//
// 預設跳過（npm test 保持快速、離線）。要執行：
//   cd Backend/agent-service && MANDATE_E2E=1 node --test --test-concurrency=1 test/e2e-mandate.test.js
// 前提：Backend 的測試容器（x402-mvp-test-postgres-1／redis-1，127.0.0.1:15432／16379）已啟動；anvil、forge 在 PATH 上；
// Backend 與 Backend/agent-service 都已 npm install。只連本機（anvil 鏈 31337、loopback 埠、本測試自己建立並在結束時刪除的資料庫）。
//
// 真實元件，沒有任何 fake：
//   - anvil＋已部署的合約（Vault 含委託）＋Gateway（API、Indexer、gaslessRelayer、settlementPoster；Backend/test/integration/harness.js）
//   - 供應商：examples/provider-server → Backend/sdk/provider（一個宣告 delegatedSigners，一個沒有），在 Registry 質押註冊，鏈上核對是真的
//   - 代理服務：真實模組＋真實 Prisma／PostgreSQL（自己的資料庫、migrate deploy）＋advisory lock＋真實信封金鑰環＋真實 RPC，
//     對的是真實 Gateway（不是 test/mandate-helpers.js 的假 Gateway）
//   - MCP client（Streamable HTTP＋Bearer）扮演 Claude；擁有者的錢包是 anvil 公開的測試金鑰（外部錢包的角色）
// 例外（只有兩處，且都不是被驗證的付款邏輯）：
//   - providerFetch 用同一個 createSafeFetch，只傳它既有的 testOnlyAllow／allowedPorts 讓連線可以到 loopback（同 test/e2e/local-e2e.mjs）；
//   - AC-16 的「exact 付款」用 pay-helpers 的最小 402 伺服器當 payExact 的目標（只用來證明它在簽名之前就拋 signer_required）。
//
// 步驟編號對應派工單的 1～12。與派工單順序不同的一點：6 的「驅動 Gateway 結算」（6b）放在 10（緊急停用）之後。
// 原因：供應商 close 之後那張會話在供應商端就結束了，若先結算再做 10，緊急停用就是對一張已結束的會話測試，
// 只驗證到政策檢查、沒有驗證到「進行中的會話被擋下」。
//
// 測試本身讀取委派金鑰（keyring.open）只用於 (a) 證明證據包不含私鑰、(b) 撤銷後以「持有金鑰的攻擊者」立場直接打 Gateway，
// 驗證 Gateway 拒絕簽發；不是產品路徑。

"use strict";

const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const AGENT = path.resolve(__dirname, "..");
const BACKEND = path.resolve(AGENT, "..");
const E2E = process.env.MANDATE_E2E === "1";

if (!E2E) {
  test("支出委託真實端對端驗收（設定 MANDATE_E2E=1 才執行）", { skip: "MANDATE_E2E 不是 1" }, () => {});
} else {
  suite();
}

function suite() {
  const { ethers } = require("ethers");
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const harness = require(path.join(BACKEND, "test", "integration", "harness"));
  const proc = require(path.join(BACKEND, "test", "integration", "proc"));
  const { createApp: createProviderApp } = require(path.join(BACKEND, "examples", "provider-server"));
  const { FileStore } = require(path.join(BACKEND, "sdk", "provider"));
  const t = require(path.join(BACKEND, "sdk", "common", "types"));
  const agentPolicy = require(path.join(BACKEND, "sdk", "common", "agentPolicy"));
  const { KEYS, ROLE } = harness;
  const { siweLogin, obtainTokens, authHeader, getJson, postJson, looseLimiters } = require("./helpers");
  const { startExactServer } = require("./pay-helpers");
  const { jcs, pickBundle, evidenceBundleHash, BUNDLE_FIELDS, BUNDLE_FIELDS_V2, BUNDLE_VERSION_V2 } = require("../src/payments/evidenceBundle");
  const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "agent-evidence-v2-vectors.json"), "utf8"));

  const USDC = (n) => BigInt(Math.round(n * 1e6));
  const PRICE = 50_000n;
  const PATH = "/v1/images/generate";
  const CHAIN_ID = 31337;
  const j = (o) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const lower = (s) => String(s).toLowerCase();
  const nowSec = () => Math.floor(Date.now() / 1000);
  const hashOfText = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));
  /** 獨立於 jcs() 的算法：遞迴排鍵後交給 JSON.stringify（同 mandate-evidence.test.js） */
  const independentCanonical = (value) => {
    const sort = (v) => {
      if (Array.isArray(v)) return v.map(sort);
      if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
      return v;
    };
    return JSON.stringify(sort(value));
  };

  // 整個檔案共用的狀態（測試依序執行，後面的步驟依賴前面的結果）
  const S = {};

  // ── 清理 ──────────────────────────────────────────────────────────────────
  const cleanups = [];
  const onCleanup = (name, fn) => cleanups.push({ name, fn });
  let cleaned = false;
  async function cleanupAll() {
    if (cleaned) return;
    cleaned = true;
    for (const { name, fn } of cleanups.splice(0).reverse()) {
      try {
        await Promise.race([Promise.resolve().then(fn), sleep(20_000).then(() => { throw new Error("清理逾時"); })]);
      } catch (e) {
        console.error(`# 清理失敗：${name}：${e && e.message}`);
      }
    }
  }

  // ── 輔助 ──────────────────────────────────────────────────────────────────

  /** 一個真實的供應商（examples/provider-server → sdk/provider）：包一層只用來記錄到達的請求（帶付款標頭的標 PAID） */
  async function startProvider(env, { role, delegatedSigners }) {
    const wallet = new ethers.Wallet(KEYS[ROLE[role]]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `x402-mandate-e2e-${role}-`));
    onCleanup(`${role} 的暫存目錄`, () => fs.rmSync(dir, { recursive: true, force: true }));
    const made = createProviderApp({
      wallet,
      chainId: CHAIN_ID,
      vault: ethers.getAddress(env.manifest.contracts.vault),
      usdc: ethers.getAddress(env.manifest.contracts.usdc),
      rpc: env.provider,
      gatewayUrl: env.baseUrl,
      price: PRICE,
      store: new FileStore(dir),
      now: () => env.clock.nowSec(),
      delegatedSigners,
    });
    const hits = [];
    const server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url} ${req.headers[t.HEADERS.PAYMENT_SIGNATURE.toLowerCase()] ? "PAID" : "PROBE"}`);
      made.app(req, res);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    onCleanup(`${role} 的 HTTP 伺服器`, () => harness.closeServer(server));
    const port = server.address().port;
    return { wallet, address: wallet.address, provider: made.provider, hits, port, url: `http://127.0.0.1:${port}`, paid: () => hits.filter((h) => h.endsWith("PAID")).length };
  }

  /** 組裝代理服務（真實模組，同 src/server.js 的 main()，略過行程層面的部分；同 test/e2e/local-e2e.mjs 的 composeAgentService） */
  async function composeAgentService(svcEnv, { allowedPorts }) {
    const reqAgent = (m) => require(path.join(AGENT, m));
    const { loadConfig } = reqAgent("src/config");
    const { createApp, listen } = reqAgent("src/server");
    const { createPrisma } = reqAgent("src/db/pool");
    const { createPrismaRepo } = reqAgent("src/repo/prisma");
    const { createPrismaPayRepo } = reqAgent("src/repo/payPrisma");
    const { loadMasterKey, createKeyRing } = reqAgent("src/crypto/envelope");
    const { createPgLocks } = reqAgent("src/payments/locks");
    const { createPayments } = reqAgent("src/payments");
    const { createSafeFetch } = reqAgent("src/net/safeFetch");
    const { createSiweService } = reqAgent("src/siwe/service");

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
    assert.equal(Number(net.chainId), config.chainId, "RPC 的鏈 ID 與 CHAIN_ID 一致");
    const rpc = new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });
    onCleanup("代理服務 RPC provider", () => rpc.destroy());
    // 供應商在 127.0.0.1：同一個 createSafeFetch，只多傳它既有的測試用選項（NODE_ENV=production 時它會拒絕）
    const providerFetch = createSafeFetch({ allowHttp: pc.allowHttpProviders, timeoutMs: pc.callTimeoutMs + 5000, allowedPorts: [...allowedPorts, 80, 443], testOnlyAllow: { addresses: ["127.0.0.1"] } });
    const siwe = createSiweService({ config, repo });
    const payments = createPayments({
      config,
      repo,
      payRepo,
      keyring,
      locks,
      providerFetch,
      rpc,
      log: (level, msg, extra) => (level === "error" ? console.error(`# [payments] ${msg}`, extra ? JSON.stringify(extra) : "") : undefined),
    });
    await payments.service.recoverOnStartup();
    const { app } = createApp({ config, repo, payments, siwe, limiters: looseLimiters() });
    const listener = await listen(app, { host: config.host, port: config.port });
    onCleanup("代理服務 HTTP 與背景執行", async () => {
      await listener.close();
      await Promise.race([payments.service.idle(), sleep(pc.callTimeoutMs + 5000)]);
      keyring.forgetAll();
    });
    return { config, repo, payRepo, payments, keyring, prisma, base: `http://127.0.0.1:${config.port}` };
  }

  /** MCP client（Streamable HTTP＋Bearer）：扮演 Claude */
  async function mcpFor(base, access) {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: authHeader(access) } });
    const client = new Client({ name: "mandate-e2e", version: "1" });
    await client.connect(transport);
    onCleanup("MCP client", () => client.close());
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
      const text = r.content && r.content[0] && r.content[0].text;
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { isError: !!r.isError, body };
    };
    return { call };
  }

  const gw = (method, p, body) => S.env.api(method, p, body);
  const consoleApi = () => ({
    get: (p) => getJson(`${S.svc.base}/console${p}`, { headers: authHeader(S.login.token) }),
    post: (p, body = {}) => postJson(`${S.svc.base}/console${p}`, body, authHeader(S.login.token)),
  });

  /** 讓 gaslessRelayer 處理到該請求結案（CONFIRMED） */
  async function relayDone(relayId) {
    let last;
    for (let i = 0; i < 30; i++) {
      await S.relayer.runOnce();
      last = (await gw("GET", `/gasless/requests/${relayId}`)).body;
      if (last.status === "CONFIRMED") return last;
      if (["FAILED", "EXPIRED", "CANCELLED"].includes(last.status)) throw new Error(`relay ${relayId} ended as ${last.status}: ${last.lastError}`);
      await sleep(100);
    }
    throw new Error(`relay ${relayId} did not confirm: ${j(last)}`);
  }

  const mandateView = async () => (await gw("GET", `/mandates/${S.mandateHash}`)).body;
  const sessions = () => S.svc.payRepo.listSessions({ ownerAddress: lower(S.owner.address) });
  const pendingRequests = () => S.svc.payRepo.listPendingRequests({ ownerAddress: lower(S.owner.address), limit: 100 });
  const ticketsOfMandate = () => S.env.prisma.macaroonTicket.findMany({ where: { mandateHash: S.mandateHash }, orderBy: { expiresAt: "asc" } });
  const paidCall = (client, provider, prompt) => client.call("paid_call", { provider: provider.address, path: PATH, method: "POST", body: { prompt } });
  /** 等 Gateway 讀取快取（MANDATE_CACHE_TTL_MS）過期 */
  const waitCacheTtl = () => sleep(S.cacheTtlMs + 300);

  // ── 環境 ──────────────────────────────────────────────────────────────────

  before(
    async () => {
      harness.onShutdown(cleanupAll);

      // 1. anvil＋合約＋Gateway（in-process API、Indexer；gaslessRelayer 與 settlementPoster 由測試手動驅動）
      const env = await harness.setup({ env: { GASLESS_POLL_MS: "500" } });
      S.env = env;
      onCleanup("Gateway、anvil、harness 資料庫（harness.teardown）", () => harness.teardown(env));
      S.relayer = require(path.join(BACKEND, "src", "workers", "gaslessRelayer"));
      S.vaultAddr = ethers.getAddress(env.manifest.contracts.vault);
      S.usdcAddr = ethers.getAddress(env.manifest.contracts.usdc);
      S.domainA = t.domain(CHAIN_ID, S.vaultAddr);
      S.policyDomain = { chainId: CHAIN_ID, vault: S.vaultAddr };

      // 擁有者：anvil 的測試金鑰（外部錢包的角色）；Vault 入金 20 USDC
      S.owner = new ethers.Wallet(KEYS[ROLE.user]);
      await env.mintAndDeposit("user", USDC(20));
      await env.sync();

      // 2. 兩個真實供應商，並在鏈上質押註冊（端點 = 本機網址）
      S.p1 = await startProvider(env, { role: "provider", delegatedSigners: true });
      S.p2 = await startProvider(env, { role: "provider2", delegatedSigners: false });
      S.exact = await startExactServer({ payTo: S.p1.address });
      onCleanup("AC-16 的 exact 伺服器", () => S.exact.close());
      await env.registerProvider("provider", USDC(100), S.p1.url);
      await env.registerProvider("provider2", USDC(100), S.p2.url);
      await env.sync();

      // 3. 代理服務：自己的資料庫（migrate deploy）、真實信封金鑰環、對的是真實 Gateway 與 anvil
      const dbName = `x402_agent_e2e_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      await harness.withAdmin((cl) => cl.query(`CREATE DATABASE "${dbName}"`));
      onCleanup(`代理服務資料庫 ${dbName}`, () => harness.withAdmin((cl) => cl.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)));
      const dbUrl = harness.dbUrl(dbName);
      await harness.run("agent-service prisma migrate deploy", proc.prismaCommand(AGENT), ["migrate", "deploy"], { cwd: AGENT, env: { ...process.env, DATABASE_URL: dbUrl } }, 120_000);

      const port = await freePort();
      const masterKeyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "x402-mandate-e2e-key-")), "master.key");
      require(path.join(AGENT, "src", "crypto", "genMasterKey")).generate(masterKeyFile);
      onCleanup("主金鑰暫存檔", () => fs.rmSync(path.dirname(masterKeyFile), { recursive: true, force: true }));
      S.cacheTtlMs = 1000;
      const svcEnv = {
        PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
        CONSOLE_ORIGIN: "http://localhost:3000",
        CONSOLE_AUTHORIZE_URL: "http://localhost:3000/agent/authorize",
        DATABASE_URL: dbUrl,
        CHAIN_ID: String(CHAIN_ID),
        PORT: String(port),
        GATEWAY_URL: env.baseUrl,
        RPC_URL: env.anvil.rpcUrl,
        VAULT_ADDRESS: S.vaultAddr,
        REGISTRY_ADDRESS: ethers.getAddress(env.manifest.contracts.registry),
        MASTER_KEY_FILE: masterKeyFile,
        ALLOW_HTTP_PROVIDERS: "true",
        APPROVAL_WAIT_SECONDS: "1", // 退回每張確認時，paid_call 只等 1 秒就回 approval_required
        SSE_KEEPALIVE_SECONDS: "5",
        MANDATE_CACHE_TTL_MS: String(S.cacheTtlMs),
        MAX_PENDING_PER_FAMILY: "10",
        MAX_PENDING_PER_OWNER: "20",
      };
      S.svc = await composeAgentService(svcEnv, { allowedPorts: [S.p1.port, S.p2.port, S.exact.port] });
      S.appLike = { base: S.svc.base, clock: { now: () => new Date(), ms: () => Date.now() } };
    },
    { timeout: 420_000 },
  );

  after(async () => cleanupAll(), { timeout: 120_000 });

  /** 代理服務的埠必須 ≤ 49151（config.js）；從固定範圍找一個目前空閒的 */
  function freePort() {
    return new Promise((resolve, reject) => {
      const tryPort = (p) => {
        if (p > 4999) return reject(new Error("找不到空閒的埠"));
        const s = require("node:net").createServer();
        s.once("error", () => tryPort(p + 1));
        s.listen(p, "127.0.0.1", () => s.close(() => resolve(p)));
      };
      tryPort(4300);
    });
  }

  // ── 步驟 1～3：環境就緒 ──────────────────────────────────────────────────

  describe("支出委託與自主付款：真實端對端", () => {
    test("步驟 1：anvil＋合約＋Gateway 就緒，擁有者 Vault 帳本 20 USDC，鏈上與帳本一致", async () => {
      const env = S.env;
      const acct = await env.account("user");
      assert.equal(acct.available, USDC(20));
      assert.equal(await env.chainBalance("user"), USDC(20), "鏈上 Vault 餘額 = 帳本");
      const meta = (await gw("GET", "/meta")).body;
      assert.equal(Number(meta.chainId), CHAIN_ID);
      // Vault 的 USDC 與部署 manifest 一致（供應商 SDK 與代理服務都以鏈上 Vault 為準）
      assert.equal(ethers.getAddress(await env.read.vault.getUSDCAddress()), S.usdcAddr);
    });

    test("步驟 2：兩個真實供應商都在 Registry 質押註冊；只有第一個在 402 的 extra 宣告 delegatedSigners", async () => {
      const env = S.env;
      for (const p of [S.p1, S.p2]) {
        const rec = await env.read.registry.getProvider(p.address);
        assert.equal(rec.endpointUrl ?? rec[0], p.url, "鏈上登記的端點是本機供應商");
        assert.equal(rec.isActive ?? rec[3], true);
      }
      const declared = async (p) => {
        const r = await fetch(`${p.url}${PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "probe" }) });
        assert.equal(r.status, 402);
        const reqs = t.decodeHeader(r.headers.get(t.HEADERS.PAYMENT_REQUIRED));
        const batch = reqs.accepts.find((a) => t.isSettleScheme(a.scheme));
        assert.ok(batch, "402 提供 settle402-batch");
        return batch.extra.delegatedSigners === true;
      };
      assert.equal(await declared(S.p1), true, "供應商 1 宣告 delegatedSigners");
      assert.equal(await declared(S.p2), false, "供應商 2 沒有宣告");
    });

    test("步驟 3：代理服務（真實 Prisma、信封金鑰環）起來了，擁有者以 SIWE 登入主控台", async () => {
      S.login = await siweLogin(S.appLike, S.owner);
      assert.equal(S.login.status, 200, j(S.login.body));
      assert.ok(S.login.token);
      const me = await consoleApi().get("/me");
      assert.equal(me.status, 200, j(me.body));
      assert.equal(ethers.getAddress(me.body.address ?? me.body.ownerAddress ?? me.body.owner), S.owner.address);
      // 代理服務確實設定成對著真實 Gateway 與 anvil
      assert.equal(S.svc.config.gatewayUrl, S.env.baseUrl);
      assert.equal(S.svc.config.rpcUrl, S.env.anvil.rpcUrl);
    });

    // ── 步驟 4：委託、登記、政策 ──────────────────────────────────────────

    test("步驟 4a：prepare → 自己重算 mandateHash 與驗證委派簽名 → 擁有者簽 SpendingMandate → Gateway 代送登記 → Indexer 鏡像 registered → 主控台 ACTIVE", async () => {
      const env = S.env;
      const n = nowSec();
      const r = await consoleApi().post("/mandates/prepare", { maxPerLock: "1000000", totalCap: "5000000", validAfter: n - 60, expiresAt: n + 7 * 86400, registerBy: n + 3600 });
      assert.equal(r.status, 201, j(r.body));
      const { mandate, mandateHash, delegateSignature } = r.body;
      S.mandate = mandate;
      S.mandateHash = mandateHash;
      S.delegateAddr = ethers.getAddress(mandate.delegate);

      // 前端該做的檢查：owner 是已連線的錢包；mandateHash 由 mandate 自己重算（共用 SDK 與 Gateway 的獨立實作都要一致）；委派簽名還原成 delegate
      assert.equal(ethers.getAddress(mandate.owner), S.owner.address);
      assert.equal(lower(t.mandateHash(S.domainA, mandate)), mandateHash);
      assert.equal(lower(env.eip712.mandateHash({ ...mandate, maxPerLock: BigInt(mandate.maxPerLock), totalCap: BigInt(mandate.totalCap) })), mandateHash, "Gateway 的獨立實作算出同一個雜湊");
      const da = t.buildDelegateAcceptanceTypedData(S.domainA, mandateHash);
      assert.equal(ethers.verifyTypedData(da.domain, da.types, da.message, delegateSignature), S.delegateAddr, "委派簽名還原成 mandate.delegate");
      assert.notEqual(S.delegateAddr, S.owner.address);
      // 委派金鑰只存在代理服務的資料庫、信封加密（不是明文）
      const keyRow = await S.svc.payRepo.getDelegateKey(mandateHash);
      assert.equal(keyRow.status, "PREPARED");
      assert.ok(keyRow.keyCipher && !JSON.stringify(keyRow.keyCipher).includes("0x"), "密文，不含 0x 開頭的明文私鑰");

      // 擁有者簽 SpendingMandate（domain A），Gateway 代送
      const sm = t.buildSpendingMandateTypedData(S.domainA, mandate);
      const ownerSignature = t.normalizeSignature(await S.owner.signTypedData(sm.domain, sm.types, sm.message));
      const reg = await gw("POST", "/mandates/register", { mandate, ownerSignature, delegateSignature });
      assert.equal(reg.status, 202, j(reg.body));
      assert.equal(lower(reg.body.mandateHash), mandateHash);
      const done = await relayDone(reg.body.relayId);
      assert.equal(done.kind, "MANDATE_REGISTER");
      assert.equal(lower(await env.read.vault.getDelegateMandate(S.delegateAddr)), mandateHash, "鏈上已登記");
      await env.sync();
      const v = await mandateView();
      assert.equal(v.registered, true);
      assert.equal(v.owner, S.owner.address);
      assert.equal(v.delegate, S.delegateAddr);
      assert.deepEqual([v.totalCap, v.maxPerLock, v.used, v.open, v.remaining], ["5000000", "1000000", "0", "0", "5000000"]);
      assert.equal(v.revokedAt, null);
      assert.equal(v.policy, null);
      assert.equal(v.registerTxHash, done.txHash);

      // 主控台：列表時與 Gateway 同步，PREPARED → ACTIVE
      const list = await consoleApi().get("/mandates");
      assert.equal(list.status, 200, j(list.body));
      const item = list.body.mandates.find((x) => x.mandateHash === mandateHash);
      assert.ok(item, "列表有這份委託");
      assert.deepEqual([item.status, item.retiredReason, item.todayCalls], ["ACTIVE", null, 0]);
      assert.equal(item.delegateAddress, S.delegateAddr);
      assert.ok(item.activatedAt);
    });

    test("步驟 4b：擁有者簽 AgentPolicy（只允許供應商 1）→ POST /v1/policies → 讀回 policyHash 與簽名者", async () => {
      const policy = { owner: S.owner.address, mandateHash: S.mandateHash, version: 1, issuedAt: S.env.clock.nowSec(), allowedProviders: [S.p1.address], maxIssuedPerHour: 50, maxIssuedPerProviderPerHour: 50 };
      S.policy = policy;
      const td = agentPolicy.buildPolicyTypedData(S.policyDomain, policy);
      const signature = await S.owner.signTypedData(td.domain, td.types, td.message);
      const up = await gw("POST", "/policies", { policy, signature });
      assert.equal(up.status, 201, j(up.body));
      assert.equal(up.body.version, 1);
      S.policyHash1 = up.body.policyHash;
      const got = await gw("GET", `/policies/${S.mandateHash}`);
      assert.equal(got.status, 200);
      assert.equal(got.body.policyHash, up.body.policyHash);
      assert.equal(got.body.policyHash, td.message.policyHash, "本地以共用 schema 算出的 policyHash 與 Gateway 一致");
      assert.equal(ethers.verifyTypedData(got.body.typedData.domain, got.body.typedData.types, got.body.typedData.message, got.body.signature), S.owner.address);
      assert.equal((await mandateView()).policy.version, 1);
    });

    // ── 步驟 5：OAuth 客戶端 ──────────────────────────────────────────────

    test("步驟 5：兩個 OAuth 客戶端（DCR → authorize → 同意 → token）；A 以 POST /console/clients/:id/autonomous 開啟自主，B 維持非自主", async () => {
      const a = await obtainTokens(S.appLike, { login: S.login });
      const b = await obtainTokens(S.appLike, { login: S.login });
      assert.ok(a.access && b.access && a.clientId !== b.clientId);
      S.A = { access: a.access, clientId: a.clientId };
      S.B = { access: b.access, clientId: b.clientId };
      const api = consoleApi();
      let list = (await api.get("/clients")).body.clients;
      assert.deepEqual([list.find((c) => c.id === a.clientId).autonomous, list.find((c) => c.id === b.clientId).autonomous], [false, false], "預設都不是自主");
      const on = await api.post(`/clients/${a.clientId}/autonomous`, { enabled: true });
      assert.deepEqual([on.status, on.body], [200, { ok: true, autonomous: true }]);
      const miss = await api.post(`/clients/${crypto.randomUUID()}/autonomous`, { enabled: true });
      assert.deepEqual([miss.status, miss.body.error], [404, "not_found"]);
      list = (await api.get("/clients")).body.clients;
      assert.deepEqual([list.find((c) => c.id === a.clientId).autonomous, list.find((c) => c.id === b.clientId).autonomous], [true, false]);
      S.mcpA = await mcpFor(S.svc.base, a.access);
      S.mcpB = await mcpFor(S.svc.base, b.access);
      const ws = await S.mcpA.call("wallet_status");
      assert.equal(ws.isError, false, j(ws.body));
      assert.equal(ws.body.autonomous, true);
      const wsB = (await S.mcpB.call("wallet_status")).body;
      assert.equal(wsB.autonomous, false);
      assert.equal("mandates" in wsB, false, "非自主的連線不顯示委託");
    });

    // ── 步驟 6a：自主付款 ─────────────────────────────────────────────────

    test("步驟 6a：paid_call 給供應商 1 → 自主付款、沒有待簽請求、憑證由委派金鑰簽；第二次呼叫沿用同一張憑證", async () => {
      const env = S.env;
      const reqsBefore = (await pendingRequests()).length;
      const first = await paidCall(S.mcpA, S.p1, "autonomous one");
      assert.equal(first.isError, false, j(first.body));
      assert.equal(first.body.status, "completed", j(first.body));
      assert.equal(first.body.autonomous, true);
      assert.equal(first.body.autonomous_skipped, undefined);
      assert.equal(first.body.mandate, `${S.mandateHash.slice(0, 8)}…${S.mandateHash.slice(-4)}`);
      assert.equal(first.body.mandate_remaining, (5_000_000n - PRICE * 10n).toString(), "剩餘額度 = 總額 − 這張憑證的圈存上限（單價 × 10）");
      const c1 = JSON.parse(first.body.untrusted_content.content);
      assert.equal(c1.prompt, "autonomous one");
      assert.deepEqual([c1.billed.payer, c1.billed.seq, c1.billed.cumulativeAmount], [S.owner.address, 1, String(PRICE)], "供應商看到的付款人是擁有者");
      assert.equal(S.p1.paid(), 1);
      assert.equal((await pendingRequests()).length, reqsBefore, "沒有待簽請求");

      // Gateway：LOCKED、簽名者是委派金鑰、user = 擁有者；鏈上的 Vault 圈存 = maxCap
      const tickets = await ticketsOfMandate();
      assert.equal(tickets.length, 1);
      const tk = tickets[0];
      assert.deepEqual([tk.status, tk.userAddress, tk.providerAddress, tk.maxCapAmount], ["LOCKED", S.owner.address, S.p1.address, PRICE * 10n]);
      assert.equal(tk.signerAddress, S.delegateAddr, "Gateway 記錄的簽名者是委派金鑰");
      assert.equal(tk.mandateHash, S.mandateHash);
      const audit = await env.prisma.auditLog.findFirst({ where: { targetId: tk.macaroonId, action: "LOCK_AUTH_ISSUED" } });
      assert.equal(audit.details.delegated, true);
      assert.equal(audit.details.signer, S.delegateAddr);
      const acct = await env.account("user");
      assert.equal(acct.locked, PRICE * 10n, "帳本圈存 = maxCap");
      // 憑證的簽名鏈：LockAuthorization 由委派金鑰簽（user = 擁有者），附署由 Gateway 的 attestation 金鑰簽
      const [row] = await sessions();
      S.session1 = row;
      assert.deepEqual([row.delegated, row.signerAddress, row.mandateHash, row.strict], [true, lower(S.delegateAddr), S.mandateHash, false]);
      assert.equal(row.maxCap, PRICE * 10n);

      // 第二次呼叫：沿用同一張憑證（Gateway 沒有再簽發）、沒有待簽請求
      const second = await paidCall(S.mcpA, S.p1, "autonomous two");
      assert.equal(second.body.status, "completed", j(second.body));
      assert.equal(second.body.autonomous, true);
      const c2 = JSON.parse(second.body.untrusted_content.content);
      assert.deepEqual([c2.billed.seq, c2.billed.cumulativeAmount], [2, String(PRICE * 2n)]);
      assert.equal((await ticketsOfMandate()).length, 1, "沿用憑證，Gateway 沒有再簽發");
      assert.equal(S.p1.paid(), 2);
      assert.equal((await pendingRequests()).length, reqsBefore);
      const sess = await sessions();
      assert.equal(sess.length, 1);
      assert.equal(sess[0].calls, 2);
      assert.equal(sess[0].macaroonId, row.macaroonId);

      // 主控台：憑證清單標示 delegated、mandateHash、signer；委託的今日次數 = 2
      const cr = (await consoleApi().get("/credentials")).body.credentials;
      assert.equal(cr.length, 1);
      assert.deepEqual([cr[0].delegated, cr[0].mandateHash, cr[0].signer], [true, S.mandateHash, S.delegateAddr]);
      const m = (await consoleApi().get("/mandates")).body.mandates.find((x) => x.mandateHash === S.mandateHash);
      assert.equal(m.todayCalls, 2);
      // Gateway 的額度：open = 圈存上限、used 還是 0
      const v = await mandateView();
      assert.deepEqual([v.used, v.open, v.remaining], ["0", (PRICE * 10n).toString(), (5_000_000n - PRICE * 10n).toString()]);
    });

    // ── 步驟 7、8：退回每張確認 ───────────────────────────────────────────

    test("步驟 7：自主客戶端呼叫沒有宣告 delegatedSigners 的供應商 2 → 退回每張確認（待簽請求、autonomous_skipped），沒有付款", async () => {
      const tickets0 = (await ticketsOfMandate()).length;
      const issued0 = await S.env.prisma.macaroonTicket.count();
      const reqs0 = (await pendingRequests()).length;
      const r = await paidCall(S.mcpA, S.p2, "to provider two");
      assert.equal(r.isError, false, j(r.body));
      assert.equal(r.body.status, "approval_required", j(r.body));
      assert.equal(r.body.autonomous_skipped, "provider_no_delegation");
      assert.equal("autonomous" in r.body, false);
      assert.ok(r.body.request_id && r.body.approval_url);
      const pend = await pendingRequests();
      assert.equal(pend.length, reqs0 + 1, "建立了待簽請求");
      assert.equal(lower(pend.find((p) => p.id === r.body.request_id).providerAddress), lower(S.p2.address));
      assert.equal(S.p2.paid(), 0, "供應商 2 沒有收到任何付款");
      assert.equal((await ticketsOfMandate()).length, tickets0, "Gateway 沒有為委託簽發新憑證");
      assert.equal(await S.env.prisma.macaroonTicket.count(), issued0, "任何人都沒有新憑證");
    });

    test("步驟 8：非自主的客戶端呼叫供應商 1 → 每張確認（待簽請求），沒有 autonomous_skipped，沒有自主付款", async () => {
      const paid0 = S.p1.paid();
      const tickets0 = (await ticketsOfMandate()).length;
      const issued0 = await S.env.prisma.macaroonTicket.count();
      const reqs0 = (await pendingRequests()).length;
      const r = await paidCall(S.mcpB, S.p1, "from non-autonomous client");
      assert.equal(r.isError, false, j(r.body));
      assert.equal(r.body.status, "approval_required", j(r.body));
      assert.equal("autonomous_skipped" in r.body, false, "非自主的客戶端不顯示這個欄位");
      assert.equal("autonomous" in r.body, false);
      assert.equal((await pendingRequests()).length, reqs0 + 1);
      assert.equal(S.p1.paid(), paid0, "供應商 1 沒有收到新的付款");
      assert.equal((await ticketsOfMandate()).length, tickets0);
      assert.equal(await S.env.prisma.macaroonTicket.count(), issued0);
      // 非自主客戶端看不到那張委託憑證的沿用：它的家族沒有會話
      const bFamilies = (await sessions()).filter((s) => s.delegated);
      assert.equal(bFamilies.length, 1, "委託憑證仍只有 A 開的那一張");
    });

    // ── 步驟 9：證據包 v2 ─────────────────────────────────────────────────

    test("步驟 9：委派憑證的證據包是 v2；bundleHash 依向量檔的規則（JCS＋keccak256）可獨立重算；簽名鏈與鏈上登記資料吻合；不含私鑰", async () => {
      const env = S.env;
      const row = S.session1;
      const r = await consoleApi().get(`/credentials/${row.macaroonId}/evidence`);
      assert.equal(r.status, 200, j(r.body));
      const b = r.body;
      S.evidence = b;
      assert.equal(b.version, BUNDLE_VERSION_V2);
      assert.equal(b.version, VECTORS.version);
      for (const k of BUNDLE_FIELDS_V2) assert.ok(k in b, `缺少欄位 ${k}`);
      assert.deepEqual([...BUNDLE_FIELDS_V2], VECTORS.hashedFields, "欄位表與向量檔一致");
      assert.equal(BUNDLE_FIELDS_V2.length, 18);
      assert.deepEqual(BUNDLE_FIELDS_V2.slice(0, BUNDLE_FIELDS.length), [...BUNDLE_FIELDS], "v2 = v1 的欄位加 mandate 與 signer");
      assert.equal(b.owner, lower(S.owner.address));
      assert.equal(b.provider, lower(S.p1.address));
      assert.equal(b.signer, lower(S.delegateAddr), "signer 是委派金鑰（小寫）");
      assert.equal(b.vouchers.length, 2);
      assert.equal(b.receipts.length, 2);

      // 與向量檔同一套規則：先確認這份向量在目前實作下仍成立（規則沒被改動），再用同一套規則重算這份真實證據包
      for (const vb of VECTORS.bundles) {
        assert.equal(jcs(pickBundle(vb.response)), vb.canonical, vb.name);
        assert.equal(hashOfText(vb.canonical), vb.bundleHash, vb.name);
      }
      const picked = Object.fromEntries(BUNDLE_FIELDS_V2.map((k) => [k, b[k]]));
      const canonical = independentCanonical(picked);
      assert.equal(jcs(pickBundle(b)), canonical, "實作的 JCS 與獨立算法一致");
      assert.equal(hashOfText(canonical), b.bundleHash, "keccak256(JCS) = 回應的 bundleHash");
      assert.equal(evidenceBundleHash(b), b.bundleHash);
      assert.equal((await consoleApi().get(`/credentials/${row.macaroonId}/evidence`)).body.bundleHash, b.bundleHash, "內容沒變，雜湊相同");
      // 型別規則（向量檔的格式）：金額字串、時間是 JSON 數字、salt 小寫
      const m = b.mandate;
      assert.deepEqual(Object.keys(m).sort(), ["delegate", "delegateSignature", "expiresAt", "maxPerLock", "owner", "ownerSignature", "registerBlock", "registerBy", "registerTxHash", "salt", "totalCap", "validAfter"]);
      for (const k of ["maxPerLock", "totalCap"]) assert.equal(typeof m[k], "string");
      for (const k of ["validAfter", "expiresAt", "registerBy", "registerBlock"]) assert.equal(typeof m[k], "number", k);
      assert.match(m.salt, /^0x[0-9a-f]{64}$/);

      // 第三方可獨立驗證整條簽名鏈
      assert.equal(lower(t.mandateHash(S.domainA, m)), S.mandateHash);
      const sm = t.buildSpendingMandateTypedData(S.domainA, m);
      assert.equal(ethers.verifyTypedData(sm.domain, sm.types, sm.message, m.ownerSignature), S.owner.address);
      const da = t.buildDelegateAcceptanceTypedData(S.domainA, S.mandateHash);
      assert.equal(ethers.verifyTypedData(da.domain, da.types, da.message, m.delegateSignature), S.delegateAddr);
      const auth = t.normalizeLockAuth(b.credential.payload.authorization);
      assert.equal(auth.user, S.owner.address);
      assert.equal(ethers.verifyTypedData(S.domainA, t.LOCK_AUTHORIZATION_TYPES, auth, t.normalizeSignature(b.credential.payload.signature)), S.delegateAddr, "憑證由委派金鑰簽");
      assert.equal(ethers.verifyTypedData(S.domainA, t.LOCK_AUTHORIZATION_TYPES, auth, t.normalizeSignature(b.credential.payload.gatewayAttestation)), env.address("attestationSigner"), "附署是 Gateway 的 attestation 金鑰");
      const g = b.sessionKeyGrant;
      assert.equal(ethers.verifyTypedData(S.domainA, t.SESSION_KEY_TYPES, { macaroonId: g.grant.macaroonId, sessionKey: g.grant.sessionKey, expiresAt: BigInt(g.grant.expiresAt) }, g.signature), S.delegateAddr, "SessionKey 由同一把委派金鑰簽");
      for (const rc of b.receipts) assert.equal(ethers.verifyTypedData(S.domainA, t.RECEIPT_TYPES, { ...rc.receipt, seq: BigInt(rc.receipt.seq), cumulativeAmount: BigInt(rc.receipt.cumulativeAmount) }, rc.signature), S.p1.address, "票根由供應商簽");
      // 登記資料是真實的鏈上資料：交易存在、區塊號一致、事件在該交易裡
      const rcpt = await env.provider.getTransactionReceipt(m.registerTxHash);
      assert.ok(rcpt && rcpt.status === 1, "registerTxHash 是鏈上成功的交易");
      assert.equal(rcpt.blockNumber, m.registerBlock);
      assert.equal(ethers.getAddress(rcpt.to), S.vaultAddr);
      // 不含私鑰
      const key = await S.svc.keyring.open(S.owner.address, "delegatekey", S.mandateHash, (await S.svc.payRepo.getDelegateKey(S.mandateHash)).keyCipher);
      assert.ok(!JSON.stringify(b).includes(key.toString("utf8").slice(2)), "證據包不含委派金鑰的私鑰");
      // 非自主客戶端與其他擁有者的存取：別的擁有者看不到（404）
      const other = await siweLogin(S.appLike, ethers.Wallet.createRandom());
      const x = await getJson(`${S.svc.base}/console/credentials/${row.macaroonId}/evidence`, { headers: authHeader(other.token) });
      assert.equal(x.status, 404);
    });

    // ── 步驟 12（先做，需要 ACTIVE 且資格全過的委託）：AC-16 ────────────────

    test("步驟 12（AC-16）：委託模式的 Agent 仍沒有付款人的 signer；payExact 與補充餘額（Gasless、Zap）都拋 signer_required；forMandate 沒有資格憑據就不解密", async () => {
      const f = S.svc.payments.agentFactory;
      const ctx = { ownerAddress: S.owner.address, familyId: S.session1.familyId, clientId: S.A.clientId };
      // 一般路徑：沒有 signer、沒有 delegate
      const plain = await f.forContext(ctx);
      assert.equal(plain.signer, null);
      assert.equal(plain.delegate, null);
      await assert.rejects(plain._requireSessionSigner("opening a new session"), (e) => e.code === "signer_required");

      // 委託模式：沒有資格憑據不給金鑰（自己湊的憑據也不行）
      const keyRow = await S.svc.payRepo.getDelegateKey(S.mandateHash);
      const fam = { ownerAddress: S.owner.address, familyId: ctx.familyId };
      await assert.rejects(f.forMandate(fam, keyRow, undefined), /資格憑據/);
      await assert.rejects(f.forMandate(fam, keyRow, Object.freeze({ mandateHash: S.mandateHash, capLimit: 1_000_000n, maxPricePerCall: 1_000_000n, callsPerSession: 10, ttlSeconds: 600 })), /資格憑據/);

      // mandates.evaluate 全部資格通過 → 發出憑據 → forMandate 的 Agent
      const ev = await S.svc.payments.mandates.evaluate(ctx, { provider: S.p1.address, price: PRICE, callsPerSession: 10 });
      assert.equal(ev.ok, true, j(ev));
      const agent = await f.forMandate(fam, keyRow, ev.token);
      assert.equal(agent.signer, null, "沒有付款人的 signer");
      assert.equal(agent.delegate.mandateHash, S.mandateHash);
      assert.equal(ethers.getAddress(agent.delegate.signer.address ?? (await agent._requireSessionSigner("check")).signer.address), S.delegateAddr);
      await assert.rejects(agent.payExact(`${S.exact.base}/pay`, { method: "GET" }), (e) => e.code === "EXACT_DISABLED");
      agent.policy.exact.enabled = true; // 即使被誤開：委派金鑰不會被 exact 取用
      await assert.rejects(agent.payExact(`${S.exact.base}/pay`, { method: "GET" }), (e) => e.code === "signer_required");
      assert.equal(S.exact.seen.filter((x) => x.startsWith("paid:")).length, 0, "exact 服務沒有收到任何付款");
      agent.policy.topUp = { ...agent.policy.topUp, mode: "gasless-deposit", amount: 1_000_000n, maxAmount: 9_000_000n };
      await assert.rejects(agent._topUpGasless("deposit", 1_000_000n), (e) => e.code === "signer_required");
      agent.policy.topUp = { ...agent.policy.topUp, mode: "zap-deposit", ethAmount: 1n, minUsdcOut: 1n };
      await assert.rejects(agent._topUpZap(), (e) => e.code === "signer_required");
      // 委派簽名者只簽 LockAuthorization（user = 付款人）與 SessionKey
      const { signer } = await agent._requireSessionSigner("test");
      await assert.rejects(signer.signTypedData({ name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: S.usdcAddr }, { ReceiveWithAuthorization: [{ name: "from", type: "address" }] }, { from: S.owner.address }), (e) => e.code === "DELEGATE_SCOPE");
      await assert.rejects(
        signer.signTypedData(S.domainA, t.LOCK_AUTHORIZATION_TYPES, t.normalizeLockAuth({ user: ethers.Wallet.createRandom().address, provider: S.p1.address, macaroonId: "0x" + "11".repeat(32), maxCap: "1", chainId: String(CHAIN_ID), expiresAt: "9999999999", nonce: "1" })),
        (e) => e.code === "DELEGATE_SCOPE",
        "LockAuthorization.user 必須是付款人",
      );
      // 擁有者的帳本沒有因為這些嘗試而改變：只有步驟 6a 的圈存
      assert.equal((await S.env.account("user")).locked, PRICE * 10n);
    });

    // ── 步驟 10：緊急停用 ─────────────────────────────────────────────────

    test("步驟 10：擁有者上傳 version 2、allowedProviders: []（緊急停用）→ 一個快取 TTL 內，下一次 paid_call 不再自主付款；進行中的會話被停用；Gateway 也拒絕新憑證", async (tc) => {
      const paid0 = S.p1.paid();
      const tickets0 = (await ticketsOfMandate()).length;
      // 版本 = 現行 + 1，不需要任何鏈上交易
      const policy2 = { ...S.policy, version: 2, issuedAt: S.env.clock.nowSec(), allowedProviders: [] };
      const td = agentPolicy.buildPolicyTypedData(S.policyDomain, policy2);
      const up = await gw("POST", "/policies", { policy: policy2, signature: await S.owner.signTypedData(td.domain, td.types, td.message) });
      assert.equal(up.status, 201, j(up.body));
      assert.equal(up.body.version, 2);
      assert.notEqual(up.body.policyHash, S.policyHash1);
      await waitCacheTtl();

      const r = await paidCall(S.mcpA, S.p1, "after emergency stop");
      assert.equal(r.isError, false, j(r.body));
      assert.notEqual(r.body.autonomous, true, "緊急停用後不得再自主付款：" + j(r.body));
      assert.equal(r.body.status, "approval_required", j(r.body));
      assert.ok(typeof r.body.autonomous_skipped === "string" && r.body.autonomous_skipped.length > 0, "退回每張確認並標出原因：" + j(r.body));
      S.stopReason = r.body.autonomous_skipped;
      assert.equal(S.p1.paid(), paid0, "供應商 1 沒有收到新的付款");
      assert.equal((await ticketsOfMandate()).length, tickets0);
      const [row] = (await sessions()).filter((s) => s.macaroonId === S.session1.macaroonId);
      assert.ok(row.deactivatedAt, "進行中的委託會話已停用");
      assert.equal(row.blobCipher, null, "會話金鑰已銷毀");
      assert.ok(row.deactivatedReason, "停用原因已記錄：" + row.deactivatedReason);
      S.stopSessionReason = row.deactivatedReason;
      tc.diagnostic(`緊急停用：autonomous_skipped=${S.stopReason}；會話停用原因=${S.stopSessionReason}`);

      // 持有委派金鑰的攻擊者直接打 Gateway 也開不出新憑證（Gateway 立即執行新政策）
      S.delegateKey = (await S.svc.keyring.open(S.owner.address, "delegatekey", S.mandateHash, (await S.svc.payRepo.getDelegateKey(S.mandateHash)).keyCipher)).toString("utf8");
      const attack = await issueWithDelegate(S.delegateKey, S.p1.address, 100_000n);
      assert.equal(attack.status, 403, j(attack.body));
      assert.equal(attack.body.error, "provider_not_allowed");
      assert.equal((await ticketsOfMandate()).length, tickets0);

      // 擁有者恢復（version 3，允許供應商 1）→ 下一次呼叫自動開新憑證、自主付款
      const policy3 = { ...S.policy, version: 3, issuedAt: S.env.clock.nowSec() };
      const td3 = agentPolicy.buildPolicyTypedData(S.policyDomain, policy3);
      const up3 = await gw("POST", "/policies", { policy: policy3, signature: await S.owner.signTypedData(td3.domain, td3.types, td3.message) });
      assert.equal(up3.status, 201, j(up3.body));
      await waitCacheTtl();
      const again = await paidCall(S.mcpA, S.p1, "after policy restored");
      assert.equal(again.body.status, "completed", j(again.body));
      assert.equal(again.body.autonomous, true);
      assert.equal((await ticketsOfMandate()).length, tickets0 + 1, "新的委託憑證");
      assert.equal(S.p1.paid(), paid0 + 1);
      const live = (await sessions()).filter((s) => s.delegated && !s.deactivatedAt);
      assert.equal(live.length, 1);
      S.session2 = live[0];
      assert.notEqual(S.session2.macaroonId, S.session1.macaroonId);
    });

    // ── 步驟 6b：驅動 Gateway 結算，鏈上與 Gateway 鏡像對帳 ───────────────

    test("步驟 6b：供應商回報用量 → settlementPoster 上鏈 → 鏈上 getMandateSpent 與 Gateway 鏡像 used 一致，remaining 下降", async (tc) => {
      const env = S.env;
      const used = PRICE * 2n; // 第一張憑證：兩次呼叫
      const before = await mandateView();
      assert.deepEqual([before.used, before.open], ["0", (PRICE * 20n).toString()], "兩張憑證各占 maxCap，還沒結算");
      const providerBefore = await env.chainBalance("provider");

      const closed = await S.p1.provider.close(S.session1.macaroonId);
      assert.equal(closed.status, "REPORTED", j(closed.lastReportError));
      assert.equal(closed.signedReport.report.actualAmount, used.toString());
      let tk = await env.ticket(S.session1.uuid);
      assert.deepEqual([tk.status, tk.actualAmount], ["SETTLED", used]);
      await env.workers.settlement.runOnce();
      await env.sync();
      tk = await env.ticket(S.session1.uuid);
      assert.equal(tk.onChainStatus, "POSTED");
      assert.equal(await env.read.vault.isSettled(S.session1.macaroonId), true);

      const spent = await env.read.vault.getMandateSpent(S.mandateHash);
      assert.equal(spent, used, "鏈上已用額度 = 實際用量");
      const v = await mandateView();
      assert.equal(v.used, spent.toString(), "Gateway 鏡像 used = 鏈上 mandateSpent");
      tc.diagnostic(`結算：鏈上 mandateSpent=${spent}，Gateway used=${v.used} open=${v.open} remaining=${v.remaining}（結算前 remaining=${before.remaining}）`);
      assert.equal(v.open, (PRICE * 10n).toString(), "只剩第二張憑證占用");
      assert.equal(v.remaining, (5_000_000n - spent - PRICE * 10n).toString());
      assert.ok(BigInt(v.remaining) < BigInt(v.totalCap), "remaining 比委託總額少（已用 + 占用）");
      assert.ok(BigInt(v.remaining) < 5_000_000n - spent + 1n && BigInt(v.used) > 0n, "已用額度增加，remaining 相對於未使用時下降");
      assert.equal(BigInt(v.used) + BigInt(v.open) <= BigInt(v.totalCap), true);
      // 付款去向：供應商拿到用量扣手續費；擁有者可用餘額只少了實際用量（圈存的未用部分已釋放）
      assert.equal((await env.chainBalance("provider")) - providerBefore, used - tk.feeAmount);
      const acct = await env.account("user");
      assert.equal(USDC(20) - acct.available - acct.locked, used, "擁有者實際付出 = 用量");
      assert.equal(acct.locked, PRICE * 10n, "只剩第二張憑證的圈存");
      await env.assertReconciled(assert);
      // 主控台列出的剩餘額度與 Gateway 一致
      const m = (await consoleApi().get("/mandates")).body.mandates.find((x) => x.mandateHash === S.mandateHash);
      assert.equal(m.status, "ACTIVE");
    });

    // ── 步驟 11：撤銷 ─────────────────────────────────────────────────────

    test("步驟 11：擁有者簽 RevokeMandate → POST /v1/mandates/revoke → Indexer 同步 → 維護退役金鑰（密文 NULL）並停用這份委託的會話；新的委派簽發被 Gateway 拒絕", async () => {
      const env = S.env;
      assert.ok(S.session2 && !S.session2.deactivatedAt, "撤銷時有一張進行中的委託會話");
      const rd = t.buildRevokeMandateTypedData(S.domainA, S.mandate);
      const ownerSignature = t.normalizeSignature(await S.owner.signTypedData(rd.domain, rd.types, rd.message));
      const rv = await gw("POST", "/mandates/revoke", { mandate: S.mandate, ownerSignature });
      assert.equal(rv.status, 202, j(rv.body));
      const done = await relayDone(rv.body.relayId);
      assert.equal(done.kind, "MANDATE_REVOKE");
      assert.ok((await env.read.vault.getMandateRevokedAt(S.mandateHash)) > 0n, "鏈上已撤銷");

      // Gateway 簽發前讀鏈上 latest：Indexer 還沒追上也立即拒絕（AC-2），即使攻擊者持有委派金鑰
      const attack = await issueWithDelegate(S.delegateKey, S.p1.address, 100_000n);
      assert.equal(attack.status, 409, j(attack.body));
      assert.equal(attack.body.error, "mandate_revoked");
      assert.equal((await ticketsOfMandate()).length, 2, "被拒的簽發沒有建立憑證");

      // Indexer 同步後鏡像有 revokedAt；代理服務維護：退役金鑰、停用會話
      await env.sync();
      assert.ok((await mandateView()).revokedAt > 0);
      S.svc.payments.gatewayReader.clearCache();
      const out = await S.svc.payments.service.runMaintenance();
      assert.ok(out.mandates.retired >= 1, j(out.mandates));
      const key = await S.svc.payRepo.getDelegateKey(S.mandateHash);
      assert.deepEqual([key.status, key.retiredReason, key.keyCipher], ["RETIRED", "revoked", null], "金鑰已退役、密文 NULL");
      const rows = (await sessions()).filter((s) => s.mandateHash === S.mandateHash);
      assert.equal(rows.length, 2);
      for (const s of rows) {
        assert.ok(s.deactivatedAt, `會話 ${s.macaroonId.slice(0, 10)} 已停用`);
        assert.equal(s.blobCipher, null, "會話金鑰已銷毀");
      }
      const s2 = rows.find((s) => s.macaroonId === S.session2.macaroonId);
      assert.equal(s2.deactivatedReason, "revoked");
      // 證據保留，並追加停用事件
      const ev = await S.svc.payRepo.getEvidence(s2.macaroonId);
      assert.ok(ev.some((e) => e.kind === "voucher") && ev.some((e) => e.event === "retired"));
      // 主控台列表
      const list = (await consoleApi().get("/mandates")).body.mandates.find((x) => x.mandateHash === S.mandateHash);
      assert.deepEqual([list.status, list.retiredReason], ["RETIRED", "revoked"]);
      // 之後 paid_call：沒有可用的委託，退回每張確認、沒有付款
      const paid0 = S.p1.paid();
      const r = await paidCall(S.mcpA, S.p1, "after revoke");
      assert.equal(r.body.status, "approval_required", j(r.body));
      assert.equal(r.body.autonomous_skipped, "no_active_mandate");
      assert.equal(S.p1.paid(), paid0);
      assert.equal((await ticketsOfMandate()).length, 2);
      // 新的委派簽發仍被 Gateway 拒絕（金鑰雖已清除，攻擊者手上的副本仍不能用）
      const attack2 = await issueWithDelegate(S.delegateKey, S.p1.address, 100_000n);
      assert.equal(attack2.status, 409, j(attack2.body));
      assert.equal(attack2.body.error, "mandate_revoked");
    });
  });

  /** 持有委派金鑰的一方直接向 Gateway 要求簽發（user = 擁有者）：prepare → 委派金鑰簽 → issue */
  async function issueWithDelegate(delegateKey, providerAddr, maxCap) {
    const delegate = new ethers.Wallet(delegateKey);
    const prep = await gw("POST", "/auth/macaroon/prepare", { userAddress: S.owner.address, providerAddress: providerAddr, maxCapAmount: String(maxCap), ttlSeconds: 600 });
    if (prep.status !== 200) return prep;
    const td = prep.body.typedData;
    const sig = await delegate.signTypedData(td.domain, td.types, td.message);
    return gw("POST", "/auth/macaroon", { lockAuthorization: prep.body.lockAuthorization, userSignature: sig });
  }
}
