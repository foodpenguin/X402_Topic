// test/integration/anvil-watchdog.js
// anvil 的看守（第四輪審查 U-1；第五輪審查 V-2）。測試行程被強制結束時（SIGKILL、Windows 的 TerminateProcess）
// 任何 hook 都不會執行，所以由這個小行程每 500ms 確認測試行程還在，不在就結束 anvil。Linux、macOS 與 Windows 相同。
//
// 用法：node anvil-watchdog.js <測試行程 pid> <anvil 可執行檔> <前置參數 JSON> [anvil 參數…]
// 收到 SIGTERM／SIGINT／SIGHUP 時也先結束 anvil；anvil 結束時看守以同樣的結束碼結束。

"use strict";

const { spawn, execFileSync } = require("child_process");

const [parentArg, file, prefixJson, ...rest] = process.argv.slice(2);
const parentPid = Number(parentArg);

const anvil = spawn(file, [...JSON.parse(prefixJson), ...rest], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });

function killAnvil() {
  if (anvil.exitCode !== null || anvil.signalCode !== null) return;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(anvil.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else anvil.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

/** anvil 已結束後才結束看守（其他平台上由看守收回 anvil，不留下殭屍行程）；最多等 3 秒 */
function stop() {
  killAnvil();
  setTimeout(() => process.exit(0), 3_000).unref();
}

function parentAlive() {
  try {
    process.kill(parentPid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const poll = setInterval(() => {
  if (!parentAlive()) stop();
}, 500);

anvil.on("error", (e) => {
  process.stderr.write(`anvil-watchdog: cannot start ${file}: ${e.message}\n`);
  process.exit(127);
});
anvil.on("exit", (code, signal) => {
  clearInterval(poll);
  process.exit(code ?? (signal ? 1 : 0));
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, stop);
