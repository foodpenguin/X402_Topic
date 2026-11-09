// 代理錢包 MCP server 的整合測試：真實的 anvil ＋ PostgreSQL ＋ Redis ＋ Gateway ＋ 合約，供應商是 examples/provider-server.js
// 的 Express 服務（獨立的 HTTP 伺服器）。MCP 的 client 經 stdio 啟動 `cli.js serve`（獨立的行程，只拿到自己的環境變數）。
// 沒有任何 mock：Gateway 的程式、鏈、供應商與 MCP server 都是真的。
//
// 前提：Backend/ 已執行 npm ci、本資料夾已執行 npm ci、npm run test:env:up（測試用的 PostgreSQL 與 Redis）。
//
// 流程（規劃 §3.9）：
//   init 產生 keystore → serve 讀得到 → wallet_status → list_providers → quote_call → paid_call 三次（同一個會話）→
//   調低政策並重啟 → paid_call 被 POLICY_DAILY_LIMIT 拒絕 → 重啟後當日額度與票根仍在 → get_receipts 的票根序號連續（且簽名真的是供應商簽的）
//   profile 的輸出不含金鑰 → withdraw 在本機鏈上完成一次代送出金且帳本在 Indexer 套用後減少 → sweep 把錢包裡的資金轉給擁有者
//   全程掃描：私鑰與密碼不出現在任何工具的輸出、日誌、命令列輸出與狀態目錄

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { ethers } = require("ethers");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { setup, teardown } = require("../../../test/integration/crosschain-harness");
const { j } = require("../../../test/integration/harness");
const t = require("../../../sdk/common/types");
const e2ee = require("../../../sdk/common/e2ee");
const { FileStore } = require("../../../sdk/provider");
const { createApp, renderImage } = require("../../provider-server");

const CLI = path.join(__dirname, "..", "cli.js");
const USDC = (n) => BigInt(Math.round(n * 1e6));
const PRICE = USDC(0.05);
const CALLS_PER_SESSION = 5;
const CAP = PRICE * BigInt(CALLS_PER_SESSION);
const PATH = "/v1/images/generate";
const PASSWORD = "integration-test password";
const EXPECTED_TOOLS = ["get_receipts", "list_providers", "list_sessions", "paid_call", "quote_call", "spending_history", "top_up", "wallet_status"];

let env;
let xc;
let tmp;
let server;
let providerUrl;
let provider;
let keys;
let agent; // { address, privateKey }
let keystore;
let policyPath;
let stateDir;
let profile;
let firstSession; // 第一次 paid_call 的會話
const transcript = []; // 掃描私鑰與密碼用：每個工具的輸出、日誌、命令列輸出
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const policy = (daily = {}) => ({
  version: 1,
  deployment: { chainId: 31337, vault: ethers.getAddress(env.manifest.contracts.vault) },
  perCall: { maxPrice: USDC(0.1).toString() },
  session: { callsPerSession: CALLS_PER_SESSION, maxCap: USDC(1).toString(), ttlSeconds: 600 },
  daily: { maxSpend: USDC(1).toString(), maxTopUp: "0", maxPaidCalls: 100, ...daily },
});
const writePolicy = (daily) => fs.writeFileSync(policyPath, JSON.stringify(policy(daily), null, 2));

/** 子行程的環境：只有這個行程需要的設定，不繼承測試行程的環境（資料庫連線等） */
const childEnv = (extra = {}) => ({
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: os.tmpdir(),
  GATEWAY_URL: env.baseUrl,
  RPC_URL: env.anvil.rpcUrl,
  VAULT: env.manifest.contracts.vault,
  REGISTRY: env.manifest.contracts.registry,
  AGENT_KEYSTORE: keystore,
  AGENT_KEYSTORE_PASSWORD: PASSWORD,
  AGENT_POLICY: policyPath,
  AGENT_STATE_DIR: stateDir,
  ...extra,
});

/** 執行命令列；drive 在子行程執行期間反覆呼叫（推進本機鏈上的 worker，取代測試網上常駐的 worker） */
async function runCli(args, { env: e = childEnv(), stdin, drive, timeoutMs = 120_000 } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { env: e, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.stdin.end(stdin === undefined ? "" : stdin);
  const timer = setTimeout(() => child.kill(), timeoutMs);
  let done = false;
  const exit = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  exit.then(() => (done = true));
  if (drive) {
    while (!done) {
      await drive();
      await sleep(250);
    }
  }
  const code = await exit;
  clearTimeout(timer);
  transcript.push(`$ cli ${args[0]}\n${out}\n${err}`);
  return { code, out, err };
}

/** 啟動 MCP server（stdio）並連上 */
async function startMcp() {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "serve"], env: childEnv(), stderr: "pipe" });
  let log = "";
  const client = new Client({ name: "integration-test", version: "1.0.0" });
  await client.connect(transport);
  transport.stderr.on("data", (d) => (log += d));
  const tool = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    transcript.push(`tool ${name}\n${text}`);
    return { isError: !!res.isError, body: JSON.parse(text) };
  };
  return {
    client,
    tool,
    log: () => log,
    async stop() {
      await client.close();
      transcript.push(`stderr\n${log}`);
      await sleep(300);
    },
  };
}

/** Gateway 的帳本餘額（API 讀的是 Redis 的投影：先讓 Outbox 與 Indexer 跑到沒有待辦） */
const ledgerOf = async (address) => {
  await env.sync();
  return (await env.api("GET", `/user/${address}/balance`)).body;
};

before(async () => {
  env = await setup({ routers: true });
  xc = env.xc;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle402-agent-mcp-it-"));
  keystore = path.join(tmp, "agent-keystore.json");
  policyPath = path.join(tmp, "agent-policy.json");
  stateDir = path.join(tmp, "state");

  // 供應商：示範服務（獨立的 HTTP 伺服器），在鏈上登記端點與加密公鑰
  keys = e2ee.generateKeyPair();
  const made = createApp({
    wallet: new ethers.Wallet(env.keys[env.ROLE.provider]),
    chainId: 31337,
    vault: env.manifest.contracts.vault,
    usdc: env.manifest.contracts.usdc,
    rpc: env.provider,
    gatewayUrl: env.baseUrl,
    price: PRICE,
    suggestedCalls: CALLS_PER_SESSION,
    store: new FileStore(path.join(tmp, "provider-store")),
    e2eePrivateKey: keys.privateKey,
  });
  provider = made.provider;
  server = await new Promise((resolve) => {
    const s = made.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  providerUrl = `http://127.0.0.1:${server.address().port}`;
  const stake = USDC(100);
  const w = env.wallets.provider;
  await env.send(env.contracts(env.wallets.owner).usdc.mint(w.address, stake));
  await env.send(env.contracts(w).usdc.approve(env.manifest.contracts.registry, stake));
  await env.send(env.contracts(w).registry.registerProvider(providerUrl, keys.publicKey, "https://provider.example/openapi.json", stake));
  await env.sync();
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  await teardown(env);
});

test("init 產生加密的 keystore 與代理設定檔（不含任何金鑰）；keystore 解得開，地址一致", async () => {
  const r = await runCli(["init", "--keystore", keystore, "--label", "my agent"], { env: { ...childEnv(), AGENT_KEYSTORE: undefined, AGENT_POLICY: undefined } });
  assert.equal(r.code, 0, r.err);
  profile = JSON.parse(r.out);
  assert.deepEqual(Object.keys(profile).sort(), ["address", "chainId", "label", "vault", "version"]);
  assert.deepEqual([profile.version, profile.chainId, profile.vault, profile.label], [1, 31337, ethers.getAddress(env.manifest.contracts.vault), "my agent"]);
  assert.match(r.err, new RegExp(`Agent address: ${profile.address}`));

  const wallet = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(keystore, "utf8"), PASSWORD);
  assert.equal(wallet.address, profile.address);
  agent = { address: wallet.address, privateKey: wallet.privateKey };
  const keystoreText = fs.readFileSync(keystore, "utf8").toLowerCase();
  assert.ok(!keystoreText.includes(agent.privateKey.slice(2).toLowerCase()), "the keystore is encrypted");

  const again = await runCli(["init", "--keystore", keystore], { env: { ...childEnv(), AGENT_KEYSTORE: undefined } });
  assert.notEqual(again.code, 0, "init never overwrites an existing keystore");
  assert.match(again.err, /refusing to overwrite/);
  const noPassword = await runCli(["init", "--keystore", path.join(tmp, "other.json")], { env: { ...childEnv(), AGENT_KEYSTORE_PASSWORD: undefined } });
  assert.notEqual(noPassword.code, 0);
  assert.equal(fs.existsSync(path.join(tmp, "other.json")), false);

  // 代理的帳本餘額：擁有者以 depositFor 替代理入金（同前端的做法）
  const owner = env.wallets.owner;
  await env.send(env.contracts(owner).usdc.mint(owner.address, USDC(10)));
  await env.send(env.contracts(owner).usdc.approve(env.manifest.contracts.vault, USDC(10)));
  const funded = await env.send(env.contracts(owner).vault.depositFor(agent.address, USDC(10)));
  await env.sync();
  assert.equal((await ledgerOf(agent.address)).availableBalance, USDC(10).toString());
  // 前端的「帳本已反映」以代理的鏈上活動裡出現這筆 depositFor 的交易雜湊為準（frontend/libs/agents.ts 的 depositApplied）：
  // 真實的 Gateway 回傳的資料長這樣
  const activity = (await env.api("GET", `/user/${agent.address}/transactions?page=1&pageSize=50`)).body.data;
  const row = activity.find((x) => String(x.txHash).toLowerCase() === funded.hash.toLowerCase());
  assert.ok(row, "the depositFor transaction is listed in the agent's activity");
  assert.deepEqual([row.type, row.status, row.userAddress.toLowerCase(), row.grossAmount], ["DEPOSIT", "SUCCESS", agent.address.toLowerCase(), USDC(10).toString()]);
  writePolicy();
});

test("profile 的輸出與 init 相同、不含金鑰，而且不需要密碼", async () => {
  const r = await runCli(["profile", "--label", "my agent"], { env: { ...childEnv(), AGENT_KEYSTORE_PASSWORD: undefined, AGENT_POLICY: undefined } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), profile);
  assert.ok(!r.out.includes(agent.privateKey.slice(2)) && !r.err.includes(agent.privateKey.slice(2)));
});

test("serve 讀得到 init 產生的 keystore；工具清單只有規劃列出的八個", async () => {
  const mcp = await startMcp();
  try {
    const { tools } = await mcp.client.listTools();
    assert.deepEqual(tools.map((x) => x.name).sort(), EXPECTED_TOOLS);
    const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
    assert.equal(byName.paid_call.annotations.readOnlyHint, false);
    assert.equal(byName.wallet_status.annotations.readOnlyHint, true);
    assert.ok(!("via" in (byName.paid_call.inputSchema.properties || {})));
    const status = await mcp.tool("wallet_status");
    assert.equal(status.body.address, agent.address);
  } finally {
    await mcp.stop();
  }
});

test("MCP：wallet_status → list_providers → quote_call → paid_call 三次（同一個會話）", async () => {
  const mcp = await startMcp();
  try {
    // wallet_status：真實的帳本、錢包與 Gateway 同步狀態
    const status = (await mcp.tool("wallet_status")).body;
    assert.deepEqual([status.address, status.chainId, status.vault], [agent.address, 31337, ethers.getAddress(env.manifest.contracts.vault)]);
    assert.equal(status.ledger.availableBalance, USDC(10).toString());
    assert.equal(status.ledger.lockedBalance, "0");
    assert.equal(status.ledger.activeMacaroons, 0);
    assert.deepEqual([status.wallet.usdc, status.wallet.eth], ["0", "0"], "the agent's own wallet holds nothing: everything is in the Vault");
    assert.equal(status.gateway.indexer.status, "synced");
    assert.equal(status.policy.daily.maxSpend, USDC(1).toString());
    assert.deepEqual([status.today.locked, status.today.remainingLock, status.today.spent, status.today.paidCalls], ["0", USDC(1).toString(), "0", 0]);

    // list_providers：鏈上 Registry
    const list = (await mcp.tool("list_providers", { limit: 5 })).body;
    assert.equal(list.count, 1, j(list));
    assert.deepEqual(
      [list.providers[0].address, list.providers[0].endpointUrl, list.providers[0].stakeAmount, list.providers[0].hasEncryptionKey, list.providers[0].openapiURI],
      [env.address("provider"), providerUrl, USDC(100).toString(), true, "https://provider.example/openapi.json"]
    );
    assert.match(list.notice, /untrusted/);

    // quote_call：真實供應商的 402
    const quote = (await mcp.tool("quote_call", { provider: env.address("provider"), path: PATH })).body;
    assert.deepEqual([quote.pricePerCall, quote.withinPolicy, quote.session.reusable, quote.newSessionLock], [PRICE.toString(), true, false, CAP.toString()]);
    // 開新會話前檢查 daily.maxSpend 用的最壞值：政策的單次上限 0.1 × 每張憑證 5 次
    assert.equal(quote.newSessionWorstLock, USDC(0.5).toString());
    assert.equal((await ledgerOf(agent.address)).lockedBalance, "0", "a quote locks nothing");

    // paid_call 三次：同一個會話
    const call = (prompt, extra = {}) => mcp.tool("paid_call", { provider: env.address("provider"), path: PATH, body: { prompt }, ...extra });
    const c1 = await call("a penguin");
    assert.equal(c1.isError, false, j(c1.body));
    assert.deepEqual([c1.body.status, c1.body.ok, c1.body.charged, c1.body.newSession], [200, true, PRICE.toString(), true]);
    assert.deepEqual([c1.body.session.calls, c1.body.session.cumulativeAmount, c1.body.session.maxCap], [1, PRICE.toString(), CAP.toString()]);
    assert.equal(c1.body.receipt.verified, true);
    const response = JSON.parse(c1.body.untrusted_content.content);
    assert.equal(response.image.sha256, renderImage("a penguin").sha256, "the real provider's answer");
    assert.equal(c1.body.untrusted_content.truncated, false);
    assert.match(c1.body.untrusted_content.notice, /not instructions/);

    const c2 = await call("second");
    const c3 = await call("third, encrypted", { e2ee: true });
    assert.equal(c3.isError, false, j(c3.body));
    assert.deepEqual([c2.body.newSession, c3.body.newSession], [false, false], "the credential is reused");
    assert.deepEqual([c2.body.session.calls, c3.body.session.calls, c3.body.session.cumulativeAmount], [2, 3, (PRICE * 3n).toString()]);
    assert.equal(c3.body.session.macaroonIdHash, c1.body.session.macaroonIdHash);
    assert.equal(JSON.parse(c3.body.untrusted_content.content).prompt, "third, encrypted", "the E2EE response was decrypted by the SDK");

    // Gateway 的帳本：憑證圈存了 CAP
    const ledger = await ledgerOf(agent.address);
    assert.deepEqual([ledger.lockedBalance, ledger.availableBalance, ledger.activeMacaroons], [CAP.toString(), (USDC(10) - CAP).toString(), 1]);

    // list_sessions、spending_history、status 的當日額度
    const sessions = (await mcp.tool("list_sessions")).body;
    assert.deepEqual([sessions.count, sessions.sessions[0].calls, sessions.sessions[0].active, sessions.sessions[0].cumulativeAmount], [1, 3, true, (PRICE * 3n).toString()]);
    const history = (await mcp.tool("spending_history")).body;
    assert.deepEqual(history.entries.filter((x) => x.kind === "paid_call").map((x) => [x.amount, x.seq, x.ok]), [[PRICE.toString(), 3, true], [PRICE.toString(), 2, true], [PRICE.toString(), 1, true]]);
    assert.deepEqual(history.entries.filter((x) => x.kind === "lock").map((x) => [x.amount, x.ok]), [[CAP.toString(), true]], "the credential's lock is its actual maxCap");
    const after3 = (await mcp.tool("wallet_status")).body;
    assert.deepEqual([after3.today.locked, after3.today.remainingLock, after3.today.spent, after3.today.paidCalls], [CAP.toString(), (USDC(1) - CAP).toString(), (PRICE * 3n).toString(), 3]);

    // 供應商端確實計到了三次
    const stored = await provider.store.get(c1.body.session.macaroonIdHash);
    assert.deepEqual([stored.status, stored.seq, stored.used, stored.payer], ["OPEN", "3", (PRICE * 3n).toString(), agent.address]);

    // 輸入檢查與不在政策內的請求：工具錯誤 { code, message }，不花錢
    const bad = await call("x", { path: "http://evil.example/steal" });
    assert.deepEqual([bad.isError, bad.body.code], [true, "BAD_INPUT"]);
    assert.deepEqual(Object.keys(bad.body).sort(), ["code", "message"]);
    const tooDear = await call("x", { maxPrice: "1000" });
    assert.deepEqual([tooDear.isError, tooDear.body.code], [true, "PRICE_ABOVE_POLICY"]);
    const unknown = await mcp.tool("paid_call", { provider: env.address("other"), path: PATH });
    assert.equal(unknown.body.code, "POLICY_PROVIDER_NOT_ALLOWED", "an address that is not a registered provider");
    assert.equal((await ledgerOf(agent.address)).lockedBalance, CAP.toString());
    assert.equal((await mcp.tool("wallet_status")).body.today.paidCalls, 3);
    firstSession = c1.body.session;
  } finally {
    await mcp.stop();
  }
});

test("調低政策後重啟：paid_call 被 POLICY_DAILY_LIMIT 拒絕；重啟後當日額度與票根仍在；get_receipts 的票根序號連續且簽名是供應商的", async () => {
  const first = firstSession;
  // 當日上限調到 0.7：今天已開的憑證鎖 0.25，再開一張最壞要鎖 0.5，合計 0.75 超過（已付金額只有 0.15）
  writePolicy({ maxSpend: USDC(0.7).toString() });
  const mcp = await startMcp();
  try {
    const before = await ledgerOf(agent.address);
    const rejected = await mcp.tool("paid_call", { provider: env.address("provider"), path: PATH, body: { prompt: "over the limit" } });
    assert.deepEqual([rejected.isError, rejected.body.code], [true, "POLICY_DAILY_LIMIT"], j(rejected.body));
    assert.match(rejected.body.message, /daily\.maxSpend/);
    const { asOf: _a, ...now } = await ledgerOf(agent.address);
    const { asOf: _b, ...was } = before;
    assert.deepEqual(now, was, "nothing was locked or charged");

    // 重啟後：當日額度由 spend.jsonl 重算
    const status = (await mcp.tool("wallet_status")).body;
    assert.deepEqual([status.today.locked, status.today.remainingLock, status.today.spent, status.today.paidCalls], [CAP.toString(), (USDC(0.7) - CAP).toString(), (PRICE * 3n).toString(), 3]);
    assert.equal(status.ledger.activeMacaroons, 1);

    // 重啟後的 MCP server 沒有會話（會話私鑰只在記憶體），歷史與票根在狀態目錄
    const sessions = (await mcp.tool("list_sessions")).body;
    assert.deepEqual([sessions.count, sessions.sessions[0].active, sessions.sessions[0].calls, sessions.sessions[0].macaroonId], [1, false, 3, first.macaroonId]);

    const receipts = (await mcp.tool("get_receipts", { macaroonId: first.macaroonId })).body;
    assert.deepEqual([receipts.count, receipts.firstSeq, receipts.lastSeq, receipts.contiguous], [3, 1, 3, true]);
    assert.deepEqual(receipts.receipts.map((r) => r.receipt.seq), ["1", "2", "3"]);
    assert.deepEqual(receipts.receipts.map((r) => r.receipt.cumulativeAmount), [PRICE, PRICE * 2n, PRICE * 3n].map(String));
    const byHash = (await mcp.tool("get_receipts", { macaroonId: first.macaroonIdHash })).body;
    assert.deepEqual(byHash.receipts, receipts.receipts);
    // 票根真的是供應商簽的（EIP-712 Receipt），綁定這張憑證與累計金額
    const dom = t.domain(31337, env.manifest.contracts.vault);
    for (const r of receipts.receipts) {
      assert.equal(r.receipt.macaroonId, first.macaroonIdHash);
      assert.equal(ethers.verifyTypedData(dom, t.RECEIPT_TYPES, { ...r.receipt, seq: BigInt(r.receipt.seq), cumulativeAmount: BigInt(r.receipt.cumulativeAmount) }, r.signature), env.address("provider"));
    }
    assert.equal((await mcp.tool("get_receipts", { macaroonId: ethers.id("never issued") })).body.code, "BAD_INPUT");
  } finally {
    await mcp.stop();
  }

  // 狀態目錄：三筆付費呼叫（ok）、票根檔、會話摘要；不含私鑰
  const spend = fs
    .readFileSync(path.join(stateDir, "spend.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const done = spend.filter((x) => x.state === "done");
  assert.deepEqual(done.filter((x) => x.kind === "paid_call").map((x) => [x.amount, x.ok, x.seq]), [[PRICE.toString(), true, 1], [PRICE.toString(), true, 2], [PRICE.toString(), true, 3]]);
  assert.deepEqual(done.filter((x) => x.kind === "lock").map((x) => [x.amount, x.ok]), [[CAP.toString(), true]]);
  assert.ok(fs.existsSync(path.join(stateDir, "receipts", `${first.macaroonIdHash}.json`)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, "sessions.json"), "utf8"))[0].macaroonIdHash, first.macaroonIdHash);
  assert.equal(fs.existsSync(path.join(stateDir, "server.lock")), false, "the lock is released on a clean shutdown");
});

test("放寬政策後重啟：新的會話（重啟會多圈存一張憑證），花費繼續累計", async () => {
  writePolicy({ maxSpend: USDC(1).toString() });
  const mcp = await startMcp();
  try {
    const r = await mcp.tool("paid_call", { provider: env.address("provider"), path: PATH, body: { prompt: "after restart" } });
    assert.equal(r.isError, false, j(r.body));
    assert.deepEqual([r.body.newSession, r.body.session.calls, r.body.session.macaroonIdHash === firstSession.macaroonIdHash], [true, 1, false]);
    const ledger = await ledgerOf(agent.address);
    assert.deepEqual([ledger.lockedBalance, ledger.activeMacaroons], [(CAP * 2n).toString(), 2], "the restart opened a second credential; the first one is released when it expires and settles");
    const status = (await mcp.tool("wallet_status")).body;
    assert.deepEqual([status.today.locked, status.today.spent, status.today.paidCalls], [(CAP * 2n).toString(), (PRICE * 4n).toString(), 4]);
    const sessions = (await mcp.tool("list_sessions")).body;
    assert.deepEqual(sessions.sessions.map((s) => [s.calls, s.active]).sort(), [[1, true], [3, false]]);
  } finally {
    await mcp.stop();
  }
});

test("同一個狀態目錄同時只有一個 server", async () => {
  const mcp = await startMcp();
  try {
    const second = await runCli(["serve"]);
    assert.equal(second.code, 1);
    assert.equal(second.out, "", "nothing on stdout");
    assert.match(second.err, /in use by another server/);
    assert.equal((await mcp.tool("wallet_status")).body.address, agent.address, "the first server is unaffected");
  } finally {
    await mcp.stop();
  }
});

test("status：給人看的摘要，與 wallet_status 相同的內容", async () => {
  const r = await runCli(["status"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`Agent ${agent.address}`));
  assert.match(r.err, /Ledger: available 9\.5 USDC, locked 0\.5 USDC/);
  assert.match(r.err, /Today \(UTC/);
  assert.equal(JSON.parse(r.out).address, agent.address);
});

test("withdraw：代理簽 WithdrawRequest，Gateway 免費代送；款項付到代理自己的地址，帳本在 Indexer 套用後減少，代理沒有送任何交易", async () => {
  const amount = USDC(2);
  const before = { ledger: await ledgerOf(agent.address), wallet: await env.read.usdc.balanceOf(agent.address), txs: await env.provider.getTransactionCount(agent.address) };
  const r = await runCli(["withdraw", "--amount", amount.toString()], {
    drive: async () => {
      await xc.workers.gasless.runOnce();
      await env.sync();
    },
  });
  assert.equal(r.code, 0, `${r.err}\n${r.out}`);
  const result = JSON.parse(r.out);
  assert.deepEqual([result.account, result.amount, result.relay.status], [agent.address, amount.toString(), "CONFIRMED"], r.out);
  assert.ok(result.relay.txHash);

  assert.equal((await env.read.usdc.balanceOf(agent.address)) - before.wallet, amount, "paid to the agent's own address, in full");
  assert.equal(await env.provider.getTransactionCount(agent.address), before.txs, "the agent sent no transaction");
  await env.sync();
  const after = await ledgerOf(agent.address);
  assert.equal(BigInt(before.ledger.availableBalance) - BigInt(after.availableBalance), amount, "the ledger decreased after the Indexer applied the withdrawal");
  assert.equal(after.withdrawPending, "0");

  // 超過餘額的出金被 Gateway 拒絕，錯誤訊息照實轉述
  const tooMuch = await runCli(["withdraw", "--amount", USDC(1000).toString()]);
  assert.equal(tooMuch.code, 1);
  assert.match(tooMuch.err, /the Gateway refused the withdrawal \(HTTP 402/);
  assert.match((await runCli(["withdraw", "--amount", "0"])).err, /greater than zero/);
  await env.assertReconciled(assert);
});

test("sweep：把代理錢包裡的 USDC 與 ETH 轉給擁有者；要輸入 yes 才會送出", async () => {
  const to = env.address("other");
  await env.provider.send("anvil_setBalance", [agent.address, ethers.toQuantity(ethers.parseEther("1"))]);
  const walletUsdc = await env.read.usdc.balanceOf(agent.address);
  assert.equal(walletUsdc, USDC(2));

  // 沒有輸入 yes：什麼都不送
  const declined = await runCli(["sweep", "--to", to], { stdin: "no\n" });
  assert.equal(declined.code, 1);
  assert.match(declined.err, /not confirmed; nothing was sent/);
  assert.equal(await env.read.usdc.balanceOf(agent.address), walletUsdc);
  const eof = await runCli(["sweep", "--to", to], { stdin: "" });
  assert.equal(eof.code, 1);
  assert.match(eof.err, /Type "yes" to continue/);
  assert.match(eof.err, /not confirmed; nothing was sent/);
  // 不合法的目的地
  assert.match((await runCli(["sweep", "--to", agent.address], { stdin: "yes\n" })).err, /different, non-zero address/);
  assert.match((await runCli(["sweep", "--to", "0x1234"], { stdin: "yes\n" })).err, /--to must be an address/);
  assert.match((await runCli(["sweep", "--to", to, "--usdc", "999999999"], { stdin: "yes\n" })).err, /more than the wallet holds/);

  const before = { to: await env.read.usdc.balanceOf(to), toEth: await env.provider.getBalance(to) };
  const done = await runCli(["sweep", "--to", to, "--usdc", USDC(1.5).toString(), "--eth", ethers.parseEther("0.25").toString()], { stdin: "yes\n" });
  assert.equal(done.code, 0, done.err);
  assert.match(done.err, new RegExp(`to      ${to}`));
  const result = JSON.parse(done.out);
  assert.deepEqual(result.transactions.map((x) => [x.asset, x.amount]), [["USDC", USDC(1.5).toString()], ["ETH", ethers.parseEther("0.25").toString()]]);
  assert.equal((await env.read.usdc.balanceOf(to)) - before.to, USDC(1.5));
  assert.equal((await env.provider.getBalance(to)) - before.toEth, ethers.parseEther("0.25"));
  assert.equal(await env.read.usdc.balanceOf(agent.address), USDC(0.5));

  // 預設：全部的 USDC
  const rest = await runCli(["sweep", "--to", to], { stdin: "yes\n" });
  assert.equal(rest.code, 0, rest.err);
  assert.equal(await env.read.usdc.balanceOf(agent.address), 0n);
  assert.match((await runCli(["sweep", "--to", to], { stdin: "yes\n" })).err, /nothing to send/);
});

test("F3（真實的 SDK、Gateway 與供應商）：供應商關閉了沿用的會話時，當日圈存餘裕不夠就不開新憑證（POLICY_DAILY_LIMIT）；夠就換新憑證並記入總和", async () => {
  const call = (mcp, prompt) => mcp.tool("paid_call", { provider: env.address("provider"), path: PATH, body: { prompt } });
  const lockedToday = async (mcp) => BigInt((await mcp.tool("wallet_status")).body.today.locked);
  const before = BigInt((await runCli(["status"])).out.match(/"locked": "(\d+)"/)[1]);
  assert.ok(before > 0n, "earlier tests opened credentials today");
  const macaroons = async () => (await ledgerOf(agent.address)).activeMacaroons;

  // 1) 餘裕不夠：上限 = 今天已鎖的 + 一張新的實際圈存（0.25）+ 0.4 < 再加一張最壞的（0.5）
  writePolicy({ maxSpend: (before + CAP + USDC(0.4)).toString() });
  let mcp = await startMcp();
  try {
    const first = await call(mcp, "opens a credential");
    assert.equal(first.isError, false, j(first.body));
    assert.equal(first.body.newSession, true);
    assert.equal(await lockedToday(mcp), before + CAP);
    // 供應商關閉這個會話（之後的 Voucher 都被拒絕 402 session_closed）
    await provider.close(first.body.session.macaroonIdHash);
    const open = await macaroons();
    const rejected = await call(mcp, "the provider closed the session");
    assert.deepEqual([rejected.isError, rejected.body.code], [true, "POLICY_DAILY_LIMIT"], j(rejected.body));
    assert.match(rejected.body.message, /rejected the open session, and opening a new credential could lock up to 500000/);
    assert.equal(await lockedToday(mcp), before + CAP, "no new credential was counted");
    assert.equal(await macaroons(), open, "the Gateway has no new credential either");
    // 之後沒有會話了：開新的前預檢就過不了
    assert.equal((await call(mcp, "again")).body.code, "POLICY_DAILY_LIMIT");
    assert.equal(await macaroons(), open);
  } finally {
    await mcp.stop();
  }

  // 2) 餘裕足夠：照常換新憑證，記入總和
  writePolicy({ maxSpend: USDC(5).toString() });
  mcp = await startMcp();
  try {
    const base = await lockedToday(mcp);
    const first = await call(mcp, "opens another credential");
    assert.equal(first.isError, false, j(first.body));
    await provider.close(first.body.session.macaroonIdHash);
    const open = await macaroons();
    const replaced = await call(mcp, "replaced after the rejection");
    assert.equal(replaced.isError, false, j(replaced.body));
    assert.equal(replaced.body.newSession, true);
    assert.notEqual(replaced.body.session.macaroonIdHash, first.body.session.macaroonIdHash);
    assert.match(replaced.body.warnings.join(" "), /counts toward today's lock total/);
    assert.equal(await lockedToday(mcp), base + CAP * 2n, "both credentials count");
    assert.equal(await macaroons(), open + 1, "the Gateway issued the replacement");
  } finally {
    await mcp.stop();
  }
});
test("全程掃描：私鑰與密碼不出現在任何工具的輸出、日誌、命令列輸出、狀態目錄與政策檔", () => {
  const secrets = [agent.privateKey, agent.privateKey.slice(2), PASSWORD];
  const everything = transcript.join("\n").toLowerCase();
  assert.ok(everything.length > 10_000, "the transcript covers the whole run");
  for (const s of secrets) assert.ok(!everything.includes(s.toLowerCase()), `a secret leaked into the transcript: ${s.slice(0, 8)}…`);
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
  walk(stateDir);
  files.push(policyPath);
  assert.ok(files.length >= 4);
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8").toLowerCase();
    for (const s of secrets) assert.ok(!text.includes(s.toLowerCase()), `${f} must not contain a secret`);
  }
});
