#!/usr/bin/env node
// test/testnet/soak.js
// 長時間運轉驗證（Base Sepolia／Ethereum Sepolia）：以**真正的進入點**啟動 Gateway 的三個常駐行程
// （API、Indexer、workers，使用各自的實際排程），再由一個驅動程式持續產生少量真實的流量並定時記錄健康狀態。
// 與其他驗收腳本不同：這裡沒有任何「逐輪手動驅動 worker」；每小時結算、代送者、Indexer 都依自己的迴圈運轉。
//
//   node test/testnet/soak.js start     啟動 api、indexer、workers、示範供應商與驅動程式（各自獨立的背景行程），PID 記在 Backend/.soak/
//   node test/testnet/soak.js start --no-driver   只啟動 Gateway 與供應商、不產生流量：stop 之後用來把還沒結清的憑證處理完
//   node test/testnet/soak.js status    各行程是否存活、最近的監測紀錄與動作統計
//   node test/testnet/soak.js stop      依記錄的 PID 逐一結束（只結束自己啟動的行程）
//   node test/testnet/soak.js report [--from <目錄>]   由紀錄檔整理出摘要（JSON）；--from 指向保存的紀錄副本（例如 test/testnet/evidence/soak）
//   node test/testnet/soak.js drive     驅動程式本體（由 start 啟動，不需手動執行）
//
// **會送出兩條測試網的真實交易**（金額很小）。金鑰由 scripts/testnet/lib 讀取後只放進子行程的環境變數，不輸出。
// 紀錄：Backend/.soak/soak-actions.jsonl（每個動作的結果與耗時）、soak-monitor.jsonl（每 5 分鐘的健康狀態）、各行程的 *.log。
//
// 流量（每 10 分鐘一輪）：
//   每輪       無頭代理對示範供應商做 3 次 E2EE 呼叫（會話約 25 分鐘換一次 → 供應商回報 → 每小時的批次結算上鏈）
//   每 1 小時   Gasless 入金 0.2 USDC
//   每 3 小時   跨鏈入金 0.2 USDC（輪流使用 Solver 已登記的來源鏈燒毀 → Solver 墊付 → CCTP 報銷）
//   每 6 小時   代送出金 1 USDC
// 公開 RPC 有流量與每日額度的限制：常駐行程以較長的輪詢間隔啟動（見 SOAK_ENV）。

"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const dotenv = require("dotenv");
const { ethers } = require("ethers");
const lib = require("../../scripts/testnet/lib");
const { shortMessage, redactUrls } = require("../../sdk/common/redact");

const BACKEND = lib.BACKEND;
const DIR = path.join(BACKEND, ".soak");
const PIDS = path.join(DIR, "pids.json");
const ACTIONS = path.join(DIR, "soak-actions.jsonl");
const MONITOR = path.join(DIR, "soak-monitor.jsonl");
const ENV_FILE = path.join(BACKEND, ".env");
const PROVIDER_PORT = 4021;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USDC = (n) => BigInt(Math.round(n * 1e6));
const ser = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

// 常駐行程的輪詢間隔：比預設長，降低對公開 RPC 的請求量（Indexer 仍以 safe 區塊為準，不影響正確性，只影響反應時間）
const SOAK_ENV = {
  INDEXER_POLL_MS: "15000",
  CROSSCHAIN_WATCHER_POLL_MS: "30000",
  CROSSCHAIN_BOT_POLL_MS: "15000",
  CROSSCHAIN_RELAYER_POLL_MS: "30000",
  GASLESS_POLL_MS: "10000",
  RECLAIM_CRON_MS: "300000",
  EXIT_CHALLENGER_MS: "120000",
  EXPIRY_CRON_MS: "120000",
  INDEXER_STALE_MS: "300000",
};

function append(file, obj) {
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...obj }, ser) + "\n");
}
const readJsonl = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const loadPids = () => (fs.existsSync(PIDS) ? JSON.parse(fs.readFileSync(PIDS, "utf8")) : {});

/** 行程是否存活，以及它的記憶體用量（MB）。Windows 用 tasklist，其他平台用 ps */
function procInfo(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
      const m = /"node\.exe","(\d+)",[^,]*,[^,]*,"([\d,.]+) K"/i.exec(out);
      return m ? { alive: true, rssMb: Math.round(Number(m[2].replace(/[,.]/g, "")) / 1024) } : { alive: false };
    }
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return out ? { alive: true, rssMb: Math.round(Number(out) / 1024) } : { alive: false };
  } catch {
    return { alive: false };
  }
}

// 各行程啟動時的進入點；停止前用來確認該 PID 仍是當初啟動的那個行程
const ENTRY = { indexer: "src/indexer", api: "src/api/server.js", workers: "src/workers", provider: "examples/provider-server.js", driver: "soak.js" };

/**
 * 該 PID 是否仍是本工具啟動的行程。行程被外力結束後 PID 會被系統重複使用（機器上還有其他 node 行程），
 * 只比對映像檔名稱不夠：以命令列是否含有當初的進入點判定。無法判定時視為不是，不結束它。
 */
function isOurs(name, pid) {
  if (!procInfo(pid).alive) return false;
  try {
    const cmdline =
      process.platform === "win32"
        ? execFileSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { encoding: "utf8" })
        : execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
    return cmdline.replace(/\\/g, "/").includes(ENTRY[name]);
  } catch {
    return false;
  }
}

function spawnDetached(name, args, env) {
  const out = fs.openSync(path.join(DIR, `${name}.log`), "a");
  const child = spawn(process.execPath, args, { cwd: BACKEND, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", out, out], windowsHide: true });
  child.unref();
  return child.pid;
}

async function start() {
  fs.mkdirSync(DIR, { recursive: true });
  const existing = loadPids();
  for (const [name, pid] of Object.entries(existing)) {
    if (isOurs(name, pid)) throw new Error(`${name}（PID ${pid}）仍在執行；先執行 soak.js stop`);
  }
  const fileEnv = dotenv.parse(fs.readFileSync(ENV_FILE));
  if (fileEnv.X402_TESTNET_ENV !== "1") throw new Error("Backend/.env 不是測試網設定");
  const keys = lib.loadRoleKeys();
  const manifest = JSON.parse(fs.readFileSync(lib.manifestPath(84532), "utf8"));
  const e2ee = JSON.parse(fs.readFileSync(path.join(__dirname, ".state", "t06-provider-e2ee.json"), "utf8"));
  const port = Number(fileEnv.PORT || 3001);
  const gatewayUrl = `http://127.0.0.1:${port}/v1`;

  const pids = {};
  // Gateway：真正的進入點，各自一個行程；設定來自 Backend/.env
  pids.indexer = spawnDetached("indexer", ["src/indexer"], SOAK_ENV);
  pids.api = spawnDetached("api", ["src/api/server.js"], SOAK_ENV);
  pids.workers = spawnDetached("workers", ["src/workers"], SOAK_ENV);
  // 示範供應商（sdk/provider）：獨立的服務，不使用 Gateway 的程式；金鑰只經環境變數交給它
  pids.provider = spawnDetached("provider", ["examples/provider-server.js"], {
    PROVIDER_KEY: keys.user2,
    RPC_URL: fileEnv.RPC_URL,
    GATEWAY_URL: gatewayUrl,
    VAULT: manifest.contracts.vault,
    PORT: String(PROVIDER_PORT),
    PRICE: "1000",
    STORE_DIR: path.join(DIR, "provider-store"),
    E2EE_PRIVATE_KEY: e2ee.privateKey,
    RPC_BATCH_MAX_COUNT: "1", // 公開 RPC 節流時逐筆送出才能依 429 重試
  });
  fs.writeFileSync(PIDS, JSON.stringify(pids, null, 2));

  // 等 API 起來再啟動驅動程式
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await sleep(3000);
    up = await fetch(`${gatewayUrl}/health`).then((r) => r.status < 600).catch(() => false);
  }
  if (!up) throw new Error("API 沒有在 3 分鐘內啟動；查看 Backend/.soak/api.log");
  // --no-driver：不產生新的流量，只讓 Gateway 與供應商把停止當下還沒結清的憑證處理完（回報、結算上鏈、到期釋放）
  const drain = process.argv.includes("--no-driver");
  if (!drain) pids.driver = spawnDetached("driver", ["test/testnet/soak.js", "drive"], {});
  fs.writeFileSync(PIDS, JSON.stringify(pids, null, 2));
  append(ACTIONS, { action: drain ? "soak_drain_started" : "soak_started", ok: true, pids, env: SOAK_ENV });
  console.log(JSON.stringify({ started: true, pids, gatewayUrl, logs: ".soak/*.log" }, null, 2));
}

function stop() {
  const pids = loadPids();
  const out = {};
  // 先停驅動程式，再停 Gateway
  for (const name of ["driver", "provider", "workers", "api", "indexer"]) {
    const pid = pids[name];
    if (!pid) continue;
    if (!isOurs(name, pid)) {
      out[name] = "not running";
      continue;
    }
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(pid, "SIGTERM");
      out[name] = `stopped (PID ${pid})`;
    } catch (e) {
      out[name] = redactUrls(`failed to stop PID ${pid}: ${e.message}`);
    }
  }
  if (fs.existsSync(ACTIONS)) append(ACTIONS, { action: "soak_stopped", ok: true, result: out });
  console.log(JSON.stringify(out, null, 2));
}

/** @param {string} [dir] 紀錄檔所在的目錄；省略時為 Backend/.soak（--from 可指向保存在 evidence/ 的副本，用來重現摘要） */
function summarize(dir = DIR) {
  const actions = readJsonl(path.join(dir, "soak-actions.jsonl"));
  const monitor = readJsonl(path.join(dir, "soak-monitor.jsonl"));
  const started = actions.find((a) => a.action === "soak_started");
  const byAction = {};
  for (const a of actions) {
    if (a.action.startsWith("soak_")) continue;
    const s = (byAction[a.action] = byAction[a.action] || { ok: 0, failed: 0, ms: [] });
    if (a.ok) {
      s.ok++;
      if (typeof a.ms === "number") s.ms.push(a.ms);
    } else s.failed++;
  }
  for (const s of Object.values(byAction)) {
    s.ms.sort((x, y) => x - y);
    s.medianMs = s.ms.length ? s.ms[Math.floor(s.ms.length / 2)] : null;
    s.maxMs = s.ms.length ? s.ms[s.ms.length - 1] : null;
    delete s.ms;
  }
  const failures = actions.filter((a) => !a.ok && !a.action.startsWith("soak_")).slice(-8).map((a) => ({ at: a.at, action: a.action, error: a.error }));
  const last = monitor[monitor.length - 1] || null;
  const rss = {};
  for (const m of monitor) for (const [k, v] of Object.entries(m.procs || {})) if (v.rssMb) (rss[k] = rss[k] || []).push(v.rssMb);
  const memory = Object.fromEntries(Object.entries(rss).map(([k, a]) => [k, { firstMb: a[0], lastMb: a[a.length - 1], maxMb: Math.max(...a) }]));

  // 實際運轉的時段：監測每 5 分鐘一筆，兩筆之間超過 15 分鐘視為中斷（行程被外力結束時不會留下任何紀錄）
  const segments = [];
  for (const m of monitor) {
    const t = new Date(m.at).getTime();
    const cur = segments[segments.length - 1];
    if (cur && t - cur.toMs <= 15 * 60000) {
      cur.toMs = t;
      cur.samples++;
    } else segments.push({ fromMs: t, toMs: t, samples: 1 });
  }
  const hrs = (ms) => Math.round((ms / 3600000) * 100) / 100;
  const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : null);
  const stats = (a) => {
    a.sort((x, y) => x - y);
    return { n: a.length, medianMs: pct(a, 0.5), p95Ms: pct(a, 0.95), maxMs: a.length ? a[a.length - 1] : null };
  };
  const okActions = (name) => actions.filter((a) => a.action === name && a.ok);
  // 會話的第一次呼叫包含取得憑證與建立會話，與之後的呼叫分開統計
  const first = [];
  const later = [];
  for (const a of okActions("agent_calls")) (a.callMs || []).forEach((ms, i) => (a.newSession && i === 0 ? first : later).push(ms));
  const latency = {
    agentCallInSession: stats(later),
    agentCallNewSession: stats(first),
    gaslessDepositConfirm: stats(okActions("gasless_deposit").map((a) => a.confirmMs)),
    gaslessDepositLedger: stats(okActions("gasless_deposit").map((a) => a.ledgerMs)),
    crossChainCredit: stats(okActions("crosschain_deposit").map((a) => a.creditMs)),
    relayedWithdrawConfirm: stats(okActions("relayed_withdraw").map((a) => a.confirmMs)),
  };
  const eth = monitor.filter((m) => m.relayerEth);
  return {
    startedAt: started ? started.at : null,
    runningHours: hrs(segments.reduce((n, s) => n + (s.toMs - s.fromMs), 0)),
    segments: segments.map((s) => ({ from: new Date(s.fromMs).toISOString(), to: new Date(s.toMs).toISOString(), hours: hrs(s.toMs - s.fromMs), samples: s.samples })),
    events: actions.filter((a) => a.action.startsWith("soak_") || a.action === "outage_self_settle").map((a) => ({ at: a.at, action: a.action, ok: a.ok, cause: a.cause, tx: a.tx, reconcile: a.reconcile || a.reconcileAfter })),
    actions: byAction,
    latency,
    relayerEth: eth.length ? { first: eth[0].relayerEth, last: eth[eth.length - 1].relayerEth } : null,
    recentFailures: failures,
    monitorSamples: monitor.length,
    unhealthySamples: monitor.filter((m) => m.health !== "healthy").length,
    unhealthy: monitor.filter((m) => m.health !== "healthy").map((m) => ({ at: m.at, health: m.health, error: m.error, notAlive: Object.entries(m.procs || {}).filter(([, v]) => !v.alive).map(([k]) => k) })),
    notSyncedSamples: monitor.filter((m) => m.indexer && m.indexer.status !== "synced").length,
    reconciliations: monitor.filter((m) => m.reconcile).length,
    reconcileMismatches: monitor.filter((m) => m.reconcile && (m.reconcile.chainMismatches > 0 || m.reconcile.redisMismatches > 0)).length,
    memory,
    last,
  };
}

function status() {
  const pids = loadPids();
  const procs = Object.fromEntries(Object.entries(pids).map(([k, pid]) => [k, isOurs(k, pid) ? { pid, ...procInfo(pid) } : { pid, alive: false }]));
  const s = summarize();
  // 最後一筆監測紀錄的時間：行程全部被外力結束時不會留下任何紀錄，只能由紀錄中斷看出來
  const lastSampleMinutesAgo = s.last ? Math.round((Date.now() - new Date(s.last.at).getTime()) / 60000) : null;
  console.log(JSON.stringify({ procs, running: Object.values(procs).every((p) => p.alive), lastSampleMinutesAgo, ...s }, null, 2));
}

// ── 驅動程式 ────────────────────────────────

async function drive() {
  const fileEnv = dotenv.parse(fs.readFileSync(ENV_FILE));
  process.env.DATABASE_URL = fileEnv.DATABASE_URL; // 只用來讀取統計；不寫入任何資料表
  const { PrismaClient } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: fileEnv.DATABASE_URL }) });
  const { Agent } = require("../../sdk/agent");
  const cctp = { abi: ["function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)"] };

  const keys = lib.loadRoleKeys();
  const manifest = JSON.parse(fs.readFileSync(lib.manifestPath(84532), "utf8"));
  const xManifest = JSON.parse(fs.readFileSync(path.join(lib.FOUNDRY, "deployments", "84532.crosschain.json"), "utf8"));
  const depositRouter = JSON.parse(fs.readFileSync(path.join(lib.FOUNDRY, "deployments", "84532.deposit-router.json"), "utf8")).depositRouter;
  const base = lib.provider("baseSepolia");
  const sepolia = lib.provider("ethereumSepolia");
  const gatewayUrl = `http://127.0.0.1:${Number(fileEnv.PORT || 3001)}/v1`;
  const adminKey = fileEnv.ADMIN_API_KEY;
  const user = new ethers.Wallet(keys.user, base);
  const agentKey = JSON.parse(fs.readFileSync(path.join(__dirname, ".state", "t06-agent-key.json"), "utf8")).privateKey;
  const agentWallet = new ethers.Wallet(agentKey, base);
  const providerAddress = new ethers.Wallet(keys.user2).address;
  const usdc = new ethers.Contract(manifest.contracts.usdc, ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"], user);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const pids = loadPids();

  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(`${gatewayUrl}${p}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body, ser), signal: AbortSignal.timeout(60000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { status: res.status, body: json };
  };
  /** 執行一個動作並記錄結果與耗時；失敗只記錄，不中斷整個驅動程式 */
  const act = async (action, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      append(ACTIONS, { action, ok: true, ms: Date.now() - t0, ...(detail || {}) });
      return detail;
    } catch (e) {
      append(ACTIONS, { action, ok: false, ms: Date.now() - t0, error: shortMessage(e).slice(0, 300), code: e.code });
      return null;
    }
  };
  const until = async (what, fn, timeoutMs, everyMs = 10000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await sleep(everyMs);
    }
  };

  // 代理：沒有 ETH 的帳戶，餘額不足時以 Gasless 入金補充（常駐的代送者會處理）
  const agent = new Agent({
    wallet: agentWallet,
    gatewayUrl,
    deployment: { vault: manifest.contracts.vault, registry: manifest.contracts.registry, depositRouter },
    policy: { maxPricePerCall: USDC(0.01), callsPerSession: 12, ttlSeconds: 1500, topUp: { mode: "gasless-deposit", amount: USDC(0.5), maxAmount: USDC(2) }, pollMs: 10000, timeoutMs: 20 * 60 * 1000 },
  });
  let provider = null;

  const agentCalls = () =>
    act("agent_calls", async () => {
      // 代理錢包的 USDC 不足以補充時，由 user 帳戶轉一些過去（這是 user 的交易）
      if ((await usdc.balanceOf(agentWallet.address)) < USDC(0.6) && (await agent.balance().catch(() => 0n)) < USDC(0.05)) {
        await (await usdc.transfer(agentWallet.address, USDC(2))).wait(2);
      }
      if (!provider) provider = await agent.resolveProvider(providerAddress);
      const lat = [];
      let newSession = false;
      for (let i = 0; i < 3; i++) {
        const r = await agent.call(provider, "/v1/images/generate", { body: { prompt: `soak ${new Date().toISOString()} #${i}` }, e2ee: true });
        if (r.status !== 200) throw new Error(`provider answered ${r.status}`);
        lat.push(r.elapsedMs);
        newSession = newSession || r.newSession;
      }
      return { calls: 3, callMs: lat, newSession, seq: agent.summary().slice(-1)[0]?.calls };
    });

  const gaslessDeposit = () =>
    act("gasless_deposit", async () => {
      const cfg = (await api("GET", "/gasless/config")).body.deposit;
      const amount = USDC(0.2);
      const fee = BigInt(cfg.minFee);
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const validBefore = (await base.getBlock("latest")).timestamp + 3600;
      const nonce = ethers.keccak256(coder.encode(cfg.nonce.types, [cfg.nonce.tag, cfg.chainId, depositRouter, user.address, fee, cfg.feeRecipient, salt]));
      const types = { ReceiveWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
      const signature = await user.signTypedData(cfg.usdcDomain, types, { from: user.address, to: depositRouter, value: amount, validAfter: 0, validBefore, nonce });
      const res = await api("POST", "/gasless/deposit", { from: user.address, beneficiary: user.address, amount, fee, validAfter: 0, validBefore, salt, signature });
      if (res.status !== 200) throw new Error(`submit ${res.status}: ${JSON.stringify(res.body)}`);
      const t0 = Date.now();
      const done = await until("relay", async () => {
        const r = (await api("GET", `/gasless/requests/${res.body.id}`)).body;
        if (["FAILED", "EXPIRED", "CANCELLED"].includes(r.status)) throw new Error(`relay ${r.status}: ${r.lastError}`);
        return r.status === "CONFIRMED" ? r : null;
      }, 15 * 60 * 1000);
      const confirmMs = Date.now() - t0;
      const applied = await until("ledger", async () => ((await api("GET", `/gasless/requests/${res.body.id}`)).body.credit.ledgerApplied ? true : null), 30 * 60 * 1000, 20000);
      return { id: res.body.id, tx: done.txHash, confirmMs, ledgerMs: Date.now() - t0, applied };
    });

  const relayedWithdraw = () =>
    act("relayed_withdraw", async () => {
      const domain = { name: "X402", version: "1", chainId: 84532, verifyingContract: manifest.contracts.vault };
      const types = { WithdrawRequest: [{ name: "account", type: "address" }, { name: "amount", type: "uint256" }, { name: "timestamp", type: "uint256" }] };
      const timestamp = Math.floor(Date.now() / 1000);
      const amount = USDC(1);
      const signature = await user.signTypedData(domain, types, { account: user.address, amount, timestamp });
      const res = await api("POST", `/user/${user.address}/withdraw`, { amount: amount.toString(), timestamp, signature, relay: true });
      if (res.status !== 200) throw new Error(`withdraw ${res.status}: ${JSON.stringify(res.body)}`);
      const t0 = Date.now();
      const done = await until("relay", async () => {
        const r = (await api("GET", `/gasless/requests/${res.body.relay.requestId}`)).body;
        if (["FAILED", "EXPIRED"].includes(r.status)) throw new Error(`relay ${r.status}: ${r.lastError}`);
        return r.status === "CONFIRMED" ? r : null;
      }, 15 * 60 * 1000);
      return { id: res.body.relay.requestId, tx: done.txHash, confirmMs: Date.now() - t0 };
    });

  // 跨鏈入金輪流使用 Solver 已登記、且 foundry/.env 有 RPC 的來源鏈（規格 §12.10）
  const crossSources = (xManifest.sources || [{ chainId: 11155111, tokenMessenger: xManifest.source.tokenMessenger }])
    .map((s) => ({ ...s, name: Object.keys(lib.CHAINS).find((n) => lib.CHAINS[n].chainId === Number(s.chainId)) }))
    .filter((s) => s.name && lib.loadFoundryEnv()[lib.CHAINS[s.name].rpcVar]);
  const sourceProviders = Object.fromEntries(crossSources.map((s) => [s.name, s.name === "ethereumSepolia" ? sepolia : lib.provider(s.name)]));
  let crossRound = 0;
  const crossChain = () =>
    act("crosschain_deposit", async () => {
      const src = crossSources[crossRound++ % crossSources.length];
      const w = new ethers.Wallet(keys.user, sourceProviders[src.name]);
      const solver32 = ethers.zeroPadValue(xManifest.contracts.solver, 32);
      const messenger = new ethers.Contract(src.tokenMessenger, cctp.abi, w);
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const tx = await messenger.depositForBurnWithHook(USDC(0.2), xManifest.localDomain, solver32, lib.CHAINS[src.name].usdc, solver32, 0, 2000, coder.encode(["address", "bytes32"], [w.address, salt]));
      const receipt = await tx.wait(1);
      const t0 = Date.now();
      const reg = await api("POST", "/crosschain/deposits", { sourceChainId: Number(src.chainId), txHash: receipt.hash });
      const id = reg.body && reg.body.data && reg.body.data[0] && reg.body.data[0].id;
      if (!id) throw new Error(`register failed: ${reg.status}`);
      const credited = await until("vault credit", async () => {
        const v = (await api("GET", `/crosschain/deposits/${id}`)).body;
        return v.credit && v.credit.onChain ? v : null;
      }, 40 * 60 * 1000);
      return { id, sourceChainId: Number(src.chainId), burnTx: receipt.hash, path: credited.path, creditMs: Date.now() - t0 };
    });

  const monitor = async (withReconcile) => {
    const m = { procs: Object.fromEntries(Object.entries(pids).map(([k, pid]) => [k, procInfo(pid)])) };
    try {
      const h = await api("GET", "/health");
      m.health = h.body && h.body.status;
      m.healthHttp = h.status;
      const meta = (await api("GET", "/meta")).body;
      m.indexer = meta && meta.indexer ? { status: meta.indexer.status, reason: meta.indexer.reason ?? null, lagBlocks: meta.indexer.lagBlocks, gaps: meta.indexer.gaps ? meta.indexer.gaps.count : null, appliedBlock: meta.indexer.appliedBlock } : null;
      m.watcher = meta && meta.crosschain && meta.crosschain.watcher ? { lastError: meta.crosschain.watcher.lastError } : null;
    } catch (e) {
      m.health = "unreachable";
      m.error = shortMessage(e);
    }
    try {
      const old = (min) => new Date(Date.now() - min * 60000);
      m.db = {
        deadEvents: await prisma.processedEvent.count({ where: { status: "DEAD" } }),
        relayOpenOver15m: await prisma.relayRequest.count({ where: { status: { in: ["QUEUED", "SENT"] }, createdAt: { lt: old(15) } } }),
        relayFailed: await prisma.relayRequest.count({ where: { status: "FAILED" } }),
        settlementTxOpenOver15m: await prisma.settlementTx.count({ where: { status: { in: ["PENDING", "SENDING"] }, createdAt: { lt: old(15) } } }).catch(() => null),
        ticketsUnpostedOver2h: await prisma.macaroonTicket.count({ where: { status: "SETTLED", onChainStatus: { in: ["QUEUED", "SENDING"] }, settledAt: { lt: old(120) } } }),
        ticketsPosted: await prisma.macaroonTicket.count({ where: { onChainStatus: "POSTED" } }),
        crossChainOpenOver45m: await prisma.crossChainDeposit.count({ where: { status: { in: ["DETECTED", "FRONTED"] }, createdAt: { lt: old(45) } } }),
      };
    } catch (e) {
      m.dbError = redactUrls(e.message).slice(0, 200);
    }
    if (withReconcile) {
      try {
        const r = await api("POST", "/admin/reconcile", {}, { "X-Admin-Api-Key": adminKey });
        m.reconcile = r.body ? { chainMismatches: (r.body.chainMismatches || []).length, chainUnknown: r.body.chainUnknown, redisMismatches: r.body.redisMismatches, accounts: r.body.accounts } : { http: r.status };
        const sender = new ethers.Wallet(keys.sender).address;
        m.relayerEth = { base: ethers.formatEther(await base.getBalance(sender)), sepolia: ethers.formatEther(await sepolia.getBalance(sender)) };
      } catch (e) {
        m.reconcileError = redactUrls(e.message).slice(0, 200);
      }
    }
    append(MONITOR, m);
  };

  append(ACTIONS, { action: "driver_started", ok: true, agent: agentWallet.address, provider: providerAddress });
  const CYCLE_MS = 10 * 60 * 1000;
  let lastMonitor = 0;
  let monitors = 0;
  // 監測獨立於流量：每 5 分鐘一次，每 30 分鐘做一次三方對帳
  const monitorLoop = (async () => {
    for (;;) {
      await monitor(monitors % 6 === 0).catch(() => {});
      monitors++;
      lastMonitor = Date.now();
      await sleep(5 * 60 * 1000);
    }
  })();
  for (let cycle = 0; ; cycle++) {
    const t0 = Date.now();
    await agentCalls();
    if (cycle % 6 === 1) await gaslessDeposit();
    if (cycle % 18 === 2) await crossChain();
    if (cycle % 36 === 4) await relayedWithdraw();
    await sleep(Math.max(30000, CYCLE_MS - (Date.now() - t0)));
  }
  // eslint-disable-next-line no-unreachable
  await monitorLoop;
  void lastMonitor;
}

const cmd = process.argv[2];
const report = async () => {
  const i = process.argv.indexOf("--from");
  console.log(JSON.stringify(summarize(i > 0 ? path.resolve(process.argv[i + 1]) : DIR), null, 2));
};
const run = { start, stop: async () => stop(), status: async () => status(), report, drive }[cmd];
if (!run) {
  console.error("usage: soak.js start | status | stop | report");
  process.exit(2);
}
run().catch((e) => {
  if (cmd === "drive") append(ACTIONS, { action: "driver_crashed", ok: false, error: shortMessage(e) });
  console.error(JSON.stringify({ error: shortMessage(e) }));
  process.exit(1);
});
