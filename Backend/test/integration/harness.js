// test/integration/harness.js
// 真實整合測試環境：anvil（本機鏈）＋ PostgreSQL ＋ Redis，全部為本專案專用的測試資源。
//
//   - PostgreSQL／Redis：docker-compose.test.yml（project x402-mvp-test，只綁 127.0.0.1）。
//     每個測試檔建立自己的資料庫（由已套用全部 migration 的範本資料庫複製），不碰其他資料庫。
//   - anvil：每個測試檔啟動自己的行程與埠，以 foundry/script/Deploy.s.sol 部署 v3 合約。
//   - Gateway：在測試行程內載入真實的服務、Indexer 與 workers（沒有 mock）；HTTP 經真實的 Express 伺服器。
//
// 金鑰全部是 anvil 公開的預設測試金鑰，沒有任何價值。

"use strict";

const { spawn, execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { Client } = require("pg");
const { ethers } = require("ethers");

const BACKEND = path.resolve(__dirname, "..", "..");
const FOUNDRY = path.resolve(BACKEND, "..", "foundry");
const TMP = path.join(__dirname, ".tmp");

const PG_ADMIN_URL = process.env.TEST_PG_ADMIN_URL || "postgresql://x402_test:x402_test_local_only@127.0.0.1:15432/x402_test";
const REDIS_URL_BASE = process.env.TEST_REDIS_URL || "redis://127.0.0.1:16379";

// anvil 預設助記詞的前 10 把金鑰（公開測試金鑰）
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
];
const ROLE = { owner: 0, withdrawSigner: 1, attestationSigner: 2, sender: 3, user: 4, provider: 5, user2: 6, provider2: 7, other: 8, arbiter: 9 };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 100, what = "condition" } = {}) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? `: ${lastErr.message}` : ""}`);
}

// ── 子行程與每一步的上限（第四輪審查 U-1；第五輪審查 V-2、V-3、V-8）──────
// 子行程的啟動、上限與結束見 ./proc.js（跨平台；不經過 shell；逾時結束整個行程樹；結束前執行登記的清理）。

const proc = require("./proc");
const { trace, stopProc, onShutdown, run } = proc;

/**
 * 建立環境的一步：記錄開始與結果，超過上限時以「等待 <name> 超過 N 秒」失敗。
 * 外部命令（forge、prisma）另有自己的上限，見 proc.run。
 */
/** 進行中的建立步驟（建立途中收到結束訊號時，清理先等它結束） */
let inFlightStep = Promise.resolve();
const sleepUnref = (ms) => new Promise((r) => setTimeout(r, ms).unref());

async function step(name, fn, ms = 60_000) {
  const t0 = Date.now();
  trace(`${name} …`);
  let timer;
  try {
    const running = Promise.resolve().then(fn);
    inFlightStep = running;
    // 測試用：在指定的步驟進行中走結束流程（清理要等這一步結束，H01）
    if (process.env.HARNESS_SHUTDOWN_DURING_STEP === name) proc.shutdown(130);
    const v = await Promise.race([
      running,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`等待 ${name} 超過 ${ms / 1000} 秒`)), ms);
      }),
    ]);
    trace(`${name} done (${Date.now() - t0} ms)`);
    // 測試用：在指定的步驟完成後走結束流程（與收到 SIGINT 相同），驗證建立途中的清理（H01；Windows 無法對其他行程送 SIGINT）
    if (process.env.HARNESS_SHUTDOWN_AFTER_STEP === name) await proc.shutdown(130);
    return v;
  } catch (e) {
    trace(`${name} failed (${Date.now() - t0} ms): ${String(e.message).split("\n")[0].slice(0, 200)}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 關閉 HTTP 伺服器（含閒置的連線） */
function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/**
 * 建立環境失敗時，依相反順序收掉已經啟動的資源（每一項最多等 5 秒）再拋出原本的錯誤。
 * 否則開著的伺服器與連線讓測試行程結束不了：檔案失敗後還要等到測試執行器的逾時（第四輪審查 U-1）。
 */
async function undoAll(undo) {
  for (const f of undo.splice(0).reverse()) { // 取出後清空：建立途中的訊號清理與失敗時的清理不會各做一次
    let timer;
    await Promise.race([Promise.resolve().then(f).catch(() => {}), new Promise((r) => (timer = setTimeout(r, 5_000)))]);
    clearTimeout(timer);
  }
}

/** anvil 的交易池狀態（給 forge 逾時的錯誤訊息用）：交易留在 queued 時可以直接看出來 */
async function poolStatus(rpcUrl) {
  try {
    const r = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "txpool_status", params: [] }),
      signal: AbortSignal.timeout(5_000),
    });
    return `anvil ${rpcUrl} txpool_status ${await r.text()}`;
  } catch (e) {
    return `anvil ${rpcUrl} txpool_status unavailable (${e.message})`;
  }
}

// ── anvil ───────────────────────────────────

const WATCHDOG = path.join(__dirname, "anvil-watchdog.js");

/**
 * 啟動 anvil（經由看守行程：測試行程被強制結束時，看守結束 anvil；見 anvil-watchdog.js）。
 * @param {string[]} [extraArgs] 額外的 anvil 參數（例如實驗用的 --block-time）
 */
async function startAnvil(chainId = 31337, extraArgs = []) {
  const port = await freePort();
  // --slots-in-an-epoch 1：讓 anvil 提供 safe／finalized 區塊標籤（safe = head − 1）
  const args = ["--host", "127.0.0.1", "--port", String(port), "--chain-id", String(chainId), "--slots-in-an-epoch", "1", "--silent", ...extraArgs];
  const { file, prefix } = proc.resolveCommand("anvil");
  const watchdog = proc.register(
    spawn(process.execPath, [WATCHDOG, String(process.pid), file, JSON.stringify(prefix), ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      detached: !proc.WIN,
      windowsHide: true,
    }),
    { group: true }
  );
  let stderr = "";
  watchdog.stderr.on("data", (d) => (stderr += d));
  const rpcUrl = `http://127.0.0.1:${port}`;
  const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, cacheTimeout: -1 });
  await waitFor(() => provider.getBlockNumber().then(() => true), { what: `anvil on ${port} (pid ${watchdog.pid}; ${stderr})` });
  trace(`anvil ${chainId} on ${port} (pid ${watchdog.pid})`);
  return { proc: watchdog, port, rpcUrl, provider };
}

/**
 * forge script 一律加 --slow：每一筆交易上鏈後才送下一筆。沒有 --slow 時 forge 同時送出同一個帳戶的多筆交易，
 * 到達 anvil 的順序不定；anvil 1.7.1 在這種情況下偶爾把已補齊 nonce 的交易永遠留在 queued，forge 就一直等收據
 *（第四輪審查 U-1 的根因；測試網的部署腳本本來就加了 --slow）。
 */
async function deployContracts(rpcUrl, { challengePeriod, feeBps, evidencePeriod } = {}) {
  const w = (i) => new ethers.Wallet(KEYS[i]).address;
  const env = {
    ...process.env,
    WITHDRAW_SIGNER: w(ROLE.withdrawSigner),
    ATTESTATION_SIGNER: w(ROLE.attestationSigner),
    ABI_VERSION: require("../../src/chain/abis").ABI_VERSION,
    FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
  };
  if (challengePeriod) env.CHALLENGE_PERIOD = String(challengePeriod);
  if (feeBps !== undefined) env.SETTLEMENT_FEE_BPS = String(feeBps);
  if (evidencePeriod) env.EVIDENCE_PERIOD = String(evidencePeriod);
  await run(
    "forge script Deploy.s.sol",
    "forge",
    ["script", "script/Deploy.s.sol", "--rpc-url", rpcUrl, "--broadcast", "--slow", "--private-key", KEYS[ROLE.owner], "--silent"],
    { cwd: FOUNDRY, env },
    180_000,
    () => poolStatus(rpcUrl)
  );
  // Deploy.s.sol 寫入 foundry/deployments/31337.json；複製為本次測試專用的 manifest
  const manifest = JSON.parse(fs.readFileSync(path.join(FOUNDRY, "deployments", "31337.json"), "utf8"));
  fs.mkdirSync(TMP, { recursive: true });
  const file = path.join(TMP, `manifest-${crypto.randomBytes(4).toString("hex")}.json`);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return { manifest, file };
}

// ── RPC 故障注入代理 ─────────────────────────
// Gateway 經此代理連到 anvil；測試可在網路層注入故障（連線中斷、回應遺失、特定方法回錯），
// 不需修改或 mock 任何產品程式。測試角色（使用者、供應商）直接連 anvil，不受影響。
//
// 規則：{ method, match?(params) , mode, times? }
//   mode = "drop"               不轉送，直接中斷連線（請求未送達）
//          "forward-then-drop"  轉送給 anvil 執行後中斷連線（已執行但回應遺失）
//          "error"              不轉送，回傳 JSON-RPC 錯誤（rule.code、rule.message；真實節點的字串見 test/fixtures/node-errors.js）
//          "null"               不轉送，回傳 result: null（例如節點不支援某區塊標籤）
//          "result"             不轉送，回傳 rule.result（值，或以 params 計算的函式）：模擬節點回傳特定的鏈上狀態
/**
 * @param {string|string[]} targetUrl 上游端點。可給陣列或逗號分隔的字串（主要的在前）：
 *   前面的端點被節流（429）或逾時時依序改用後面的，與產品端 RPC_URL 的多端點規則一致。
 *   測試網 soak 走這個代理，所以備援端點必須在這裡也成立，否則整個清單會被當成一個網址。
 */
async function startRpcProxy(targetUrl) {
  const targets = (Array.isArray(targetUrl) ? targetUrl : String(targetUrl).split(","))
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (targets.length === 0) throw new Error("startRpcProxy 需要至少一個上游端點");
  const faults = { down: false, rules: [], log: [] };
  // 上游回應非 200（公開 RPC 節流時的 429 等）時拋出，由外層把同樣的狀態碼回給用戶端：
  // ethers 依 HTTP 狀態碼退避重試；若包成 200 的 JSON-RPC 回應，用戶端只會看到格式不符而直接失敗。
  const forwardTo = async (url, payload) => {
    // 有上限：anvil 沒有回應時中斷連線（與 drop 相同），不讓 Gateway 的請求無限等待
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000) });
    if (r.status !== 200) throw Object.assign(new Error("upstream status " + r.status), { upstreamStatus: r.status, upstreamBody: await r.text() });
    return r.json();
  };
  const forward = async (payload) => {
    let last = null;
    for (const url of targets) {
      try {
        return await forwardTo(url, payload);
      } catch (e) {
        // 最後一個也失敗時把原錯誤往外拋，保留 upstreamStatus，故障注入測試的語意不變
        last = e;
      }
    }
    throw last;
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        if (faults.down) return req.socket.destroy();
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const calls = Array.isArray(body) ? body : [body];
        const out = [];
        let drop = false;
        for (const call of calls) {
          const rule = faults.rules.find((r) => r.method === call.method && (!r.match || r.match(call.params || [])) && (r.times === undefined || r.times > 0));
          if (!rule) {
            out.push(await forward(call));
            continue;
          }
          if (rule.times !== undefined) rule.times--;
          faults.log.push({ method: call.method, mode: rule.mode });
          if (rule.mode === "drop") drop = true;
          else if (rule.mode === "forward-then-drop") {
            await forward(call);
            drop = true;
          } else if (rule.mode === "error") out.push({ jsonrpc: "2.0", id: call.id, error: { code: rule.code ?? -32000, message: rule.message || "injected failure" } });
          else if (rule.mode === "null") out.push({ jsonrpc: "2.0", id: call.id, result: null });
          else if (rule.mode === "result") out.push({ jsonrpc: "2.0", id: call.id, result: typeof rule.result === "function" ? rule.result(call.params || []) : rule.result });
        }
        if (drop) return req.socket.destroy();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Array.isArray(body) ? out : out[0]));
      } catch (e) {
        if (e.upstreamStatus) {
          res.writeHead(e.upstreamStatus, { "content-type": "application/json" });
          return res.end(e.upstreamBody);
        }
        req.socket.destroy();
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, faults };
}

// ── PostgreSQL ──────────────────────────────

function migrationsFingerprint() {
  const dir = path.join(BACKEND, "prisma", "migrations");
  const h = crypto.createHash("sha256");
  for (const d of fs.readdirSync(dir).sort()) {
    const f = path.join(dir, d, "migration.sql");
    if (fs.existsSync(f)) h.update(d).update(fs.readFileSync(f));
  }
  return h.digest("hex").slice(0, 12);
}

function dbUrl(name) {
  const u = new URL(PG_ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

async function withAdmin(fn) {
  const c = new Client({ connectionString: PG_ADMIN_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** 取得 advisory lock，等待有上限；逾時時列出持有者，方便找出卡住的行程 */
async function advisoryLock(c, key, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const { rows } = await c.query("SELECT pg_try_advisory_lock($1) AS ok", [key]);
    if (rows[0].ok) return;
    if (Date.now() > end) {
      const holders = await c.query("SELECT a.pid, a.application_name, a.state, a.query_start FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND l.objid = $1", [key]);
      throw new Error(`等待 PostgreSQL advisory lock ${key} 超過 ${ms / 1000} 秒；持有者：${JSON.stringify(holders.rows)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 建立（或重用）已套用全部 migration 的範本資料庫，再複製出本次測試專用的資料庫 */
async function createDatabase() {
  const tpl = `x402_it_tpl_${migrationsFingerprint()}`;
  const name = `x402_it_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  await withAdmin(async (c) => {
    // 同時執行的測試檔以 advisory lock 排隊建立範本；等待有上限（拿不到時說明是誰持有）
    await advisoryLock(c, 402001, 120_000);
    try {
      const exists = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [tpl]);
      if (exists.rowCount === 0) {
        await c.query(`CREATE DATABASE "${tpl}"`);
        try {
          await run("prisma migrate deploy (template)", proc.prismaCommand(BACKEND), ["migrate", "deploy"], {
            cwd: BACKEND,
            env: { ...process.env, DATABASE_URL: dbUrl(tpl) },
          });
        } catch (e) {
          await c.query(`DROP DATABASE IF EXISTS "${tpl}"`);
          throw new Error(`prisma migrate deploy failed: ${e.stderr || e.message}`);
        }
      }
      // 範本被其他連線使用時 PostgreSQL 會等待後失敗；整個語句另有上限
      await c.query("SET statement_timeout = 60000");
      await c.query(`CREATE DATABASE "${name}" TEMPLATE "${tpl}"`);
    } finally {
      await c.query("SELECT pg_advisory_unlock(402001)");
    }
  });
  return { name, url: dbUrl(name) };
}

/** 建立只套用指定 SQL 檔的資料庫（模擬既有的舊版資料庫；沒有 Prisma migration 歷史） */
async function createDatabaseFromSql(files) {
  const name = `x402_it_legacy_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  await withAdmin((c) => c.query(`CREATE DATABASE "${name}"`));
  const c = new Client({ connectionString: dbUrl(name) });
  await c.connect();
  try {
    for (const f of files) await c.query(fs.readFileSync(f, "utf8"));
  } finally {
    await c.end();
  }
  return { name, url: dbUrl(name) };
}

/** 刪除本次測試建立的資料庫（只會刪除 x402_it_ 開頭、由本 harness 建立者） */
// ── 備份與還原（E7）──────────────────────────
// 預設以 docker exec 在測試容器內執行 pg_dump／pg_restore；設定 TEST_PG_BIN（PostgreSQL 的 bin 目錄）時改用本機的工具
//（例如 Windows 的 CI 沒有 Linux 容器，使用執行環境內建的 PostgreSQL；第五輪審查 V-1）。
const PG_CONTAINER = process.env.TEST_PG_CONTAINER || "x402-mvp-test-postgres-1";

/** @returns {Promise<{file: string, native: boolean}>} 備份檔（容器內或本機的暫存檔） */
async function pgDump(dbName) {
  const tag = crypto.randomBytes(4).toString("hex");
  if (process.env.TEST_PG_BIN) {
    const file = path.join(require("os").tmpdir(), `x402_it_${tag}.dump`);
    await run("pg_dump", path.join(process.env.TEST_PG_BIN, "pg_dump"), [`--dbname=${dbUrl(dbName)}`, "-Fc", "-f", file], {}, 120_000);
    return { file, native: true };
  }
  const file = `/tmp/x402_it_${tag}.dump`;
  const u = new URL(PG_ADMIN_URL);
  await run("pg_dump (docker)", "docker", ["exec", PG_CONTAINER, "pg_dump", "-U", decodeURIComponent(u.username), "-d", dbName, "-Fc", "-f", file], {}, 120_000);
  return { file, native: false };
}

/** 把備份還原到已建立的資料庫，然後刪除備份檔 */
async function pgRestore(dump, dbName) {
  if (dump.native) {
    try {
      await run("pg_restore", path.join(process.env.TEST_PG_BIN, "pg_restore"), [`--dbname=${dbUrl(dbName)}`, "--no-owner", dump.file], {}, 120_000);
    } finally {
      fs.rmSync(dump.file, { force: true });
    }
    return;
  }
  const u = new URL(PG_ADMIN_URL);
  try {
    await run("pg_restore (docker)", "docker", ["exec", PG_CONTAINER, "pg_restore", "-U", decodeURIComponent(u.username), "-d", dbName, "--no-owner", dump.file], {}, 120_000);
  } finally {
    await run("rm dump (docker)", "docker", ["exec", PG_CONTAINER, "rm", "-f", dump.file], {}, 30_000).catch(() => {});
  }
}

async function dropDatabase(name) {
  if (!/^x402_it_[a-z0-9_]+$/.test(name) || name.startsWith("x402_it_tpl_")) throw new Error(`refusing to drop ${name}`);
  await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
}

// ── 環境 ────────────────────────────────────

/**
 * 建立完整環境並載入 Gateway 模組。
 * 必須在 require 任何 src/ 模組之前呼叫（設定於載入時讀取環境變數）。
 */
async function setup(opts = {}) {
  const undo = [];
  // 建立環境途中收到 SIGINT／SIGTERM（例如 dev-stack 還在部署時按 Ctrl-C）：依相反順序收掉已建立的資源（資料庫、anvil…）。
  // 呼叫端自己的清理要等 setup 完成才登記，這段時間沒有任何清理（審查第五輪後的第 10 項）。
  // 先等進行中的那一步結束（最多 10 秒）：例如 CREATE DATABASE 已送出、還沒回來時，等它完成並登記刪除，再一起收掉
  const unhook = onShutdown(async () => {
    await Promise.race([inFlightStep.catch(() => {}), sleepUnref(10_000)]);
    await undoAll(undo);
  });
  try {
    return await _setup(opts, undo);
  } catch (e) {
    trace(`setup failed: ${e.message}; stopping what was started`);
    unhook();
    await undoAll(undo);
    throw e;
  } finally {
    unhook();
  }
}

async function _setup(opts, undo) {
  const anvil = await step("start anvil", () => startAnvil(), 30_000);
  undo.push(() => stopProc(anvil.proc));
  const { manifest, file } = await deployContracts(anvil.rpcUrl, opts.deploy);
  undo.push(() => fs.unlinkSync(file));
  // 核心合約部署後、Gateway 載入設定前的掛鉤（例如部署跨鏈模組並寫出其 manifest）
  if (opts.afterDeploy) await step("afterDeploy hook", () => opts.afterDeploy({ anvil, manifest }), 600_000);
  // 刪除資料庫的清理在建立的同一步登記（建立途中收到結束訊號時，清理會先等這一步結束，見 setup）
  const db =
    opts.database ||
    (await step(
      "create test database",
      async () => {
        const d = await createDatabase();
        undo.push(() => dropDatabase(d.name));
        return d;
      },
      300_000
    ));
  const proxy = await step("start rpc proxy", () => startRpcProxy(anvil.rpcUrl), 10_000);
  undo.push(() => closeServer(proxy.server));
  const redisDb = 1 + (process.pid % 14);

  Object.assign(process.env, {
    X402_ENV_FILE: "none", // 不載入本機 .env（那是測試網／開發用設定）
    NODE_ENV: "test",
    DATABASE_URL: db.url,
    REDIS_URL: `${REDIS_URL_BASE}/${redisDb}`,
    RPC_URL: proxy.url,
    RPC_CACHE_MS: "-1", // 測試會在毫秒內推進鏈上時間，不能讀到快取的舊區塊
    DEPLOYMENT_MANIFEST: file,
    WITHDRAW_SIGNER_KEY: KEYS[ROLE.withdrawSigner],
    ATTESTATION_SIGNER_KEY: KEYS[ROLE.attestationSigner],
    SETTLEMENT_POSTER_KEY: KEYS[ROLE.sender],
    ADMIN_API_KEY: "test-admin-key",
    CORS_ORIGINS: "http://localhost:3000",
    INDEXER_FINALITY: opts.finality || "safe",
    SETTLEMENT_TX_TIMEOUT_MS: "15000",
    WITHDRAW_RECLAIM_MARGIN: "60",
    RATE_LIMIT_MULTIPLIER: "1000", // 限流本身另有專門測試（rev01-hardening）
    INDEXER_STALE_MS: "3600000", // 測試以手動 tick 驅動 Indexer；停滯保護另有專門測試（rev01-hardening）
    ...(opts.env || {}),
  });
  delete process.env.CHAIN_ID;
  // 備援 RPC 端點：整合測試只能連 anvil 與故障注入代理。殘留在環境裡的備援端點會把測試送到真實網路，
  // 故障注入也會被繞過（代理回 429 時改打真的節點），所以明確清掉。
  delete process.env.RPC_URL_FALLBACKS;
  for (const k of Object.keys(process.env)) {
    if (/^CROSSCHAIN_SOURCE_.*_RPC_URL_FALLBACKS$/.test(k)) delete process.env[k];
  }

  const { config, validate } = require("../../src/core/config");
  validate("api");
  validate("worker");
  validate("indexer");
  const server = require("../../src/api/server");
  const redis = require("../../src/redis");
  undo.push(async () => {
    require("../../src/chain").resetProvider();
    await require("../../src/core/db").disconnect();
    await redis.close();
  });
  await step("Gateway init (redis, chain, ledger)", () => server.init(), 120_000);
  await step("redis flushdb", () => redis.getClient().flushdb(), 30_000); // 本測試專用的 Redis DB

  const app = server.createApp();
  const http = await step("start Gateway http server", () => new Promise((resolve, reject) => {
    const s = app.listen(opts.port || 0, "127.0.0.1", () => resolve(s)).once("error", reject);
  }), 10_000);
  undo.push(() => closeServer(http));
  const baseUrl = `http://127.0.0.1:${http.address().port}/v1`;

  const wallets = {};
  for (const [name, i] of Object.entries(ROLE)) wallets[name] = new ethers.Wallet(KEYS[i], anvil.provider); // 不用 NonceManager：失敗的交易會讓它的本地 nonce 超前
  const address = (name) => new ethers.Wallet(KEYS[ROLE[name]]).address;

  const abis = require("../../src/chain/abis");
  const c = manifest.contracts;
  const contracts = (runner) => ({
    vault: new ethers.Contract(c.vault, abis.VAULT_ABI, runner),
    registry: new ethers.Contract(c.registry, abis.REGISTRY_ABI, runner),
    dispute: new ethers.Contract(c.dispute, abis.DISPUTE_ABI, runner),
    exitManager: new ethers.Contract(c.exitManager, abis.EXIT_MANAGER_ABI, runner),
    usdc: new ethers.Contract(c.usdc, abis.ERC20_ABI, runner),
  });

  const env = {
    anvil,
    proxy,
    faults: proxy.faults,
    provider: anvil.provider,
    manifest,
    db,
    config,
    baseUrl,
    http,
    wallets,
    address,
    keys: KEYS,
    ROLE,
    contracts,
    read: contracts(anvil.provider),
    prisma: require("../../src/core/db").getPrisma(),
    redis,
    chain: require("../../src/chain"),
    clock: require("../../src/core/clock"),
    eip712: require("../../src/core/eip712"),
    ledger: require("../../src/core/ledger"),
    indexer: require("../../src/indexer"),
    indexerStatus: require("../../src/indexer/status"),
    workers: {
      outbox: require("../../src/workers/outboxWorker"),
      expiry: require("../../src/workers/expiryCron"),
      reclaim: require("../../src/workers/reclaimCron"),
      settlement: require("../../src/workers/settlementPoster"),
      exitChallenger: require("../../src/workers/exitChallenger"),
      reconciliation: require("../../src/workers/reconciliation"),
    },
  };
  return Object.assign(env, helpers(env));
}

async function teardown(env, { keepDb = false } = {}) {
  if (!env) return;
  env.http.closeAllConnections?.();
  await new Promise((r) => env.http.close(r));
  await require("../../src/core/db").disconnect();
  try {
    await env.redis.getClient().flushdb();
    await env.redis.close();
  } catch {
    /* ignore */
  }
  env.chain.resetProvider();
  env.proxy.server.closeAllConnections?.();
  await new Promise((r) => env.proxy.server.close(r));
  env.provider.destroy();
  await stopProc(env.anvil.proc);
  if (!keepDb) {
    await dropDatabase(env.db.name);
    for (const n of env.extraDbs || []) await dropDatabase(n);
  }
  try {
    fs.unlinkSync(process.env.DEPLOYMENT_MANIFEST);
  } catch {
    /* ignore */
  }
}

// ── 操作輔助 ────────────────────────────────

function helpers(env) {
  const { provider, eip712 } = env;
  // env.keyOf：測試網模式由外部提供各角色的金鑰；本機模式使用 anvil 預設金鑰
  const rawWallet = (name) => new ethers.Wallet(env.keyOf ? env.keyOf(name) : KEYS[ROLE[name]]);
  const send = async (txPromise) => {
    const tx = await txPromise;
    const ms = env.txWaitMs || 120_000;
    const r = await tx.wait(env.confirmations || 1, ms).catch((e) => {
      throw e.code === "TIMEOUT" ? new Error(`等待交易 ${tx.hash} 上鏈超過 ${ms / 1000} 秒`) : e;
    });
    if (r.status !== 1) throw new Error(`tx failed: ${tx.hash}`);
    return r;
  };

  const h = {
    send,
    rawWallet,

    async api(method, pathname, body, headers = {}) {
      const res = await fetch(`${env.baseUrl}${pathname}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, body: json, headers: res.headers };
    },

    async mine(n = 1) {
      await provider.send("anvil_mine", [ethers.toQuantity(n)]);
    },

    /**
     * 模擬重組：回到快照，新分支再長過原本的高度（真實的鏈在重組後繼續長高）。
     * 只回到較短的高度時，RPC 對已索引的高度回傳 null；Indexer 把它當成「不知道」而等待，不會撤銷（FIX_PLAN B-3）。
     */
    async reorg(snapshot) {
      const tip = await provider.getBlockNumber();
      await provider.send("evm_revert", [snapshot]);
      const now = await provider.getBlockNumber();
      if (tip >= now) await provider.send("anvil_mine", [ethers.toQuantity(tip - now + 1)]);
    },

    /** 同時推進鏈上時間與 Gateway 時鐘 */
    async warp(seconds) {
      await provider.send("evm_increaseTime", [seconds]);
      await provider.send("anvil_mine", ["0x1"]);
      env.clock.setOffsetSeconds(env.clock.getOffsetSeconds() + seconds);
    },

    /** 讓 finality 區塊追上目前的 head，並把 Indexer 與 Outbox 跑到沒有待辦 */
    async sync() {
      await h.mine(2);
      for (let i = 0; i < 50; i++) {
        const r = await env.indexer.tick();
        if (r.error) throw new Error(`indexer tick error: ${r.error}`);
        if (r.idle) break;
      }
      await env.workers.outbox.drain();
    },

    async mintAndDeposit(name, amount) {
      const w = env.wallets[name];
      const c = env.contracts(w);
      await send(env.contracts(env.wallets.owner).usdc.mint(env.address(name), amount));
      await send(c.usdc.approve(env.manifest.contracts.vault, amount));
      return send(c.vault.deposit(amount));
    },

    /** 錢包內的 USDC（不存入 Vault）並授權 Vault：爭議保證金由錢包支付 */
    async fundWallet(name, amount) {
      await send(env.contracts(env.wallets.owner).usdc.mint(env.address(name), amount));
      await send(env.contracts(env.wallets[name]).usdc.approve(env.manifest.contracts.vault, ethers.MaxUint256));
    },

    async walletBalance(name) {
      return env.read.usdc.balanceOf(env.address(name));
    },

    async registerProvider(name, stake = 100_000000n, endpoint = "https://provider.example/api") {
      const w = env.wallets[name];
      const c = env.contracts(w);
      await send(env.contracts(env.wallets.owner).usdc.mint(env.address(name), stake));
      await send(c.usdc.approve(env.manifest.contracts.registry, stake));
      return send(c.registry.registerProvider(endpoint, "0x", "", stake));
    },

    /** prepare → 使用者簽名 → issue */
    async issue(userName, providerName, maxCap, ttlSeconds = 600) {
      const prep = await h.api("POST", "/auth/macaroon/prepare", {
        userAddress: env.address(userName),
        providerAddress: env.address(providerName),
        maxCapAmount: String(maxCap),
        ttlSeconds,
      });
      if (prep.status !== 200) return { prep, res: prep };
      const td = prep.body.typedData;
      const sig = await rawWallet(userName).signTypedData(td.domain, td.types, td.message);
      const res = await h.api("POST", "/auth/macaroon", { lockAuthorization: prep.body.lockAuthorization, userSignature: sig });
      return { prep, res, sig, auth: prep.body.lockAuthorization, uuid: prep.body.macaroonUuid };
    },

    async signReport(providerName, macaroonIdHash, actualAmount, reportedAt = env.clock.nowSec()) {
      const report = { macaroonId: macaroonIdHash, actualAmount: BigInt(actualAmount), reportedAt: BigInt(reportedAt) };
      const sig = await rawWallet(providerName).signTypedData(eip712.domain(), eip712.USAGE_REPORT_TYPES, report);
      return { report, sig, reportedAt };
    },

    async report(providerName, macaroonId, macaroonIdHash, actualAmount, reportedAt) {
      const s = await h.signReport(providerName, macaroonIdHash, actualAmount, reportedAt);
      return h.api("POST", "/provider/report", {
        macaroonId,
        actualAmount: String(actualAmount),
        reportedAt: s.reportedAt,
        providerSignature: s.sig,
      });
    },

    /** 出金請求（帳戶簽 WithdrawRequest）；extra 附在請求內容（例如 relay） */
    async requestWithdraw(name, role, amount, timestamp = env.clock.nowSec(), extra = {}) {
      const account = env.address(name);
      const sig = await rawWallet(name).signTypedData(eip712.domain(), eip712.WITHDRAW_REQUEST_TYPES, {
        account,
        amount: BigInt(amount),
        timestamp: BigInt(timestamp),
      });
      return h.api("POST", `/${role}/${account}/withdraw`, { amount: String(amount), timestamp, signature: sig, ...extra });
    },

    /**
     * 以供應商的立場執行 scripts/ 下的腳本：乾淨的環境，只有 RPC 與私鑰。
     * 非零結束時拋錯；expectFail 時改為回傳 {code, out, err}
     */
    providerRun(script, args, { expectFail = false } = {}) {
      const cleanEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PROVIDER_KEY: env.keys[env.ROLE.provider] };
      try {
        const out = execFileSync(process.execPath, [path.join(BACKEND, "scripts", script), "--rpc", env.anvil.rpcUrl, ...args], { env: cleanEnv, encoding: "utf8", stdio: "pipe" });
        return { code: 0, out: JSON.parse(out) };
      } catch (e) {
        if (!expectFail) throw new Error(script + " failed: " + (e.stdout || "") + (e.stderr || ""));
        return { code: e.status, out: e.stdout ? JSON.parse(e.stdout) : null, err: e.stderr };
      }
    },

    /** 以 proof 在鏈上出金 */
    async executeWithdraw(name, proof) {
      const v = env.contracts(env.wallets[name]).vault;
      return send(v[proof.method](proof.amount, proof.deadline, proof.nonce, proof.signature));
    },

    async authHeaders(name, macaroonId) {
      const timestamp = env.clock.nowSec();
      const account = env.address(name);
      const sig = await rawWallet(name).signTypedData(eip712.domain(), eip712.AUTH_QUERY_TYPES, {
        account,
        macaroonId,
        timestamp: BigInt(timestamp),
      });
      return { "X-Auth-Account": account, "X-Auth-Timestamp": String(timestamp), "X-Auth-Signature": sig };
    },

    /** 切換 Gateway 使用的資料庫（還原演練） */
    async switchDatabase(url, name) {
      const db = require("../../src/core/db");
      await db.disconnect();
      process.env.DATABASE_URL = url;
      env.prisma = db.getPrisma();
      if (name) env.extraDbs = [...(env.extraDbs || []), name];
    },

    async account(name) {
      return env.ledger.getAccount(env.prisma, env.address(name));
    },

    async ticket(uuid) {
      return env.prisma.macaroonTicket.findUnique({ where: { macaroonId: uuid } });
    },

    async chainBalance(name) {
      return env.read.vault.getUserBalance(env.address(name));
    },

    /** 三方對帳必須一致：鏈上 = PG 帳本；Redis = PG */
    async assertReconciled(assert) {
      await h.sync();
      const r = await env.workers.reconciliation.runOnce();
      assert.deepEqual(r.chainMismatches, [], "ledger must match on-chain balances");
      assert.equal(r.chainUnknown, 0, "chain balances must be readable");
      const again = await env.workers.reconciliation.runOnce({ repairRedis: false });
      assert.equal(again.redisMismatches, 0, "redis projection must match PostgreSQL");
      return r;
    },
  };
  return h;
}

/** 可序列化 BigInt 的 JSON（斷言訊息用） */
function j(o) {
  return JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

module.exports = { pgDump, pgRestore, step, run, onShutdown, shutdown: proc.shutdown, poolStatus, trace, closeServer, undoAll, helpers, startRpcProxy, migrationsFingerprint, createDatabaseFromSql, PG_ADMIN_URL, withAdmin, j, setup, teardown, waitFor, KEYS, ROLE, startAnvil, stopProc, createDatabase, dropDatabase, dbUrl, BACKEND, FOUNDRY };
