// test/integration/proc.js
// 整合測試環境的子行程：啟動、上限、結束（第四輪審查 U-1；第五輪審查 V-2、V-3、V-8）。Linux、macOS 與 Windows 的行為相同：
//
//   - 不經過 shell：直接執行可執行檔。Windows 上 npm 安裝的命令是 .cmd 包裝，改以 node 執行它所指向的 .js 進入點
//    （參數經過 cmd.exe 時 > & | ^ 會被解讀，曾在 repo 內產生空檔）。
//   - 外部命令有上限：逾時時結束整個行程樹（Windows：taskkill /T /F；其他平台：子行程自己的行程群組），不等它的輸出管道。
//   - 測試行程以任何方式結束，都不留下自己啟動的行程：
//       正常結束、未捕捉的例外 → exit hook；SIGTERM／SIGINT／SIGHUP → 先執行登記的清理（onShutdown），再結束子行程；
//       被強制結束（SIGKILL、Windows 的 TerminateProcess，任何 hook 都不會執行）→ anvil 由看守行程（anvil-watchdog.js）啟動，
//       看守定期確認測試行程還在，不在就結束 anvil。
//   - 只有登記的清理都執行完（每一項有上限）才結束行程；harness 不在清理之前呼叫 process.exit（V-8）。

"use strict";

const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const WIN = process.platform === "win32";

/** 建立環境的進度（卡住時從測試輸出看得出停在哪一步） */
function trace(msg) {
  process.stderr.write(`[harness ${new Date().toISOString()}] ${msg}\n`);
}

// ── 子行程的登記與結束 ──────────────────────

const children = new Set();

/** 登記子行程；它結束時自動移除。group：其他平台上它是自己行程群組的首領（detached） */
function register(proc, { group = false } = {}) {
  proc.group = group && !WIN;
  children.add(proc);
  proc.once("exit", () => children.delete(proc));
  return proc;
}

/** 結束子行程（含它啟動的行程）。Windows：taskkill /T /F；其他平台：群組首領對整個群組送信號，其餘只對它送 */
function killTree(proc, signal = "SIGTERM") {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return;
  try {
    if (WIN) execFileSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else if (proc.group) process.kill(-proc.pid, signal);
    else proc.kill(signal);
  } catch {
    /* already gone */
  }
}

function killChildren() {
  for (const proc of children) killTree(proc);
  children.clear();
}

/**
 * 結束子行程並等它結束（最多 3 秒，之後強制結束）。
 * signal：其他平台上先送的信號。預設：群組首領（anvil 的看守）SIGTERM，看守會先結束 anvil 再結束自己；其他子行程 SIGKILL
 */
function stopProc(proc, signal = proc && proc.group ? "SIGTERM" : "SIGKILL") {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      killTree(proc, "SIGKILL");
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    killTree(proc, signal);
    children.delete(proc);
  });
}

// ── 結束時的清理（V-8）───────────────────────

const shutdownHooks = [];
let shuttingDown = null;

/**
 * 登記結束前要做的清理（例如刪除資料庫、關閉 Redis）。收到 SIGTERM／SIGINT／SIGHUP 或呼叫 shutdown() 時依相反順序執行。
 * @returns {() => void} 取消登記（例如建立環境完成後，改由呼叫端自己的清理接手）
 */
function onShutdown(fn) {
  shutdownHooks.push(fn);
  return () => {
    const i = shutdownHooks.indexOf(fn);
    if (i >= 0) shutdownHooks.splice(i, 1);
  };
}

/** 執行登記的清理（每一項最多 15 秒），結束子行程，然後以 code 結束行程 */
function shutdown(code = 0) {
  if (shuttingDown) return shuttingDown;
  shuttingDown = (async () => {
    for (const fn of shutdownHooks.splice(0).reverse()) {
      let timer;
      await Promise.race([
        Promise.resolve()
          .then(fn)
          .catch((e) => trace(`cleanup failed: ${e.message}`)),
        new Promise((r) => (timer = setTimeout(r, 15_000))),
      ]);
      clearTimeout(timer);
    }
    killChildren();
    process.exit(code);
  })();
  return shuttingDown;
}

process.once("exit", killChildren);
for (const [sig, code] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]]) {
  process.on(sig, () => {
    trace(`received ${sig}; ${shutdownHooks.length} cleanup hook(s), ${children.size} child process(es)`);
    shutdown(code);
  });
}

// ── 可執行檔 ─────────────────────────────────

/**
 * 命令名稱 → {file, prefix}：spawn(file, [...prefix, ...args]) 不經過 shell。
 * 可以用 <NAME>_BIN（例如 FORGE_BIN、ANVIL_BIN）指定可執行檔。Windows 上先找 PATH 中的 <name>.exe，
 * 找不到再找 npm 的 <name>.cmd，改以 node 執行它指向的 .js 進入點（例如 @foundry-rs/forge 的 bin.mjs）。
 */
function resolveCommand(name) {
  // 已是路徑（例如 process.execPath、PGBIN 下的 pg_dump）：直接使用；Windows 上沒有副檔名時補 .exe
  if (path.isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    if (WIN && !path.extname(name) && fs.existsSync(`${name}.exe`)) return { file: `${name}.exe`, prefix: [] };
    return { file: name, prefix: [] };
  }
  const override = process.env[`${name.toUpperCase()}_BIN`];
  if (override) return { file: override, prefix: [] };
  if (!WIN) return { file: name, prefix: [] };
  const dirs = (process.env.PATH || process.env.Path || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const exe = path.join(d, `${name}.exe`);
    if (fs.existsSync(exe)) return { file: exe, prefix: [] };
  }
  for (const d of dirs) {
    const cmd = path.join(d, `${name}.cmd`);
    if (!fs.existsSync(cmd)) continue;
    const m = /"%~?dp0%\\?([^"]+?\.(?:mjs|cjs|js))"/i.exec(fs.readFileSync(cmd, "utf8"));
    if (m) return { file: process.execPath, prefix: [path.join(d, m[1])] };
  }
  throw new Error(`找不到 ${name}：Windows 上需要 PATH 中的 ${name}.exe，或 npm 安裝的 ${name}.cmd；也可以設定 ${name.toUpperCase()}_BIN`);
}

/** prisma 的 CLI（不經過 npx：Windows 上 npx 是 .cmd） */
function prismaCommand(backendDir) {
  return { file: process.execPath, prefix: [require.resolve("prisma/build/index.js", { paths: [backendDir] })] };
}

/**
 * 執行外部命令，有上限（第五輪審查 V-3）。
 * @param {string} name                     步驟的名稱（記錄與錯誤訊息用）
 * @param {string|{file, prefix}} cmd       命令名稱（由 resolveCommand 解析）或已解析的命令
 * @param {string[]} args                   參數原樣傳給子行程（不經過 shell）
 * @param {{cwd?, env?}} [opts]
 * @param {number} [ms]                     上限；超過時結束整個行程樹並以「等待 <name> 超過 N 秒」失敗
 * @param {() => Promise<string>} [describeHang]  逾時時補充的狀態（例如 anvil 的交易池），附在錯誤訊息中
 * @returns {Promise<string>} 標準輸出
 */
function run(name, cmd, args, opts = {}, ms = 180_000, describeHang = null) {
  const { file, prefix } = typeof cmd === "string" ? resolveCommand(cmd) : cmd;
  const t0 = Date.now();
  trace(`${name} …`);
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    let settled = false;
    let timer;
    let exitTimer;
    const finish = (e, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      if (e) {
        trace(`${name} failed (${Date.now() - t0} ms): ${e.message.split("\n")[0].slice(0, 200)}`);
        reject(e);
      } else {
        trace(`${name} done (${Date.now() - t0} ms)`);
        resolve(value);
      }
    };
    let proc;
    try {
      proc = register(spawn(file, [...prefix, ...args], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !WIN }), { group: true });
    } catch (e) {
      return finish(e);
    }
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("error", (e) => finish(e));
    const done = (code, signal) => {
      if (code === 0) return finish(null, out);
      const tail = (err || out).slice(-2000);
      finish(Object.assign(new Error(`${name} 失敗（結束碼 ${code}${signal ? `，信號 ${signal}` : ""}）：${tail}`), { status: code, stdout: out, stderr: err }));
    };
    proc.on("close", done);
    // 行程結束後，若它啟動的行程仍佔著輸出管道，close 不會發生：最多再等 5 秒
    proc.on("exit", (code, signal) => {
      exitTimer = setTimeout(() => {
        proc.stdout.destroy();
        proc.stderr.destroy();
        done(code, signal);
      }, 5_000);
    });
    timer = setTimeout(async () => {
      let extra = "";
      if (describeHang) extra = await describeHang().then((s) => `${s}；`, (e) => `(${e.message})；`);
      killTree(proc, "SIGKILL");
      proc.stdout.destroy();
      proc.stderr.destroy();
      finish(new Error(`等待 ${name} 超過 ${ms / 1000} 秒：${extra}${(err || out).slice(-500)}`));
    }, ms);
  });
}

module.exports = { WIN, trace, register, killTree, killChildren, stopProc, onShutdown, shutdown, resolveCommand, prismaCommand, run };
