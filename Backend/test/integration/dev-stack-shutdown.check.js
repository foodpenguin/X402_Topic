#!/usr/bin/env node
// test/integration/dev-stack-shutdown.check.js
// 確認 dev-stack 以 Ctrl-C（SIGINT）結束時清理乾淨（第五輪審查 V-8）：本次建立的資料庫被刪除、Redis 連線被關閉、anvil 結束。
// 原本 harness 的訊號處理先呼叫 process.exit，dev-stack 自己的清理來不及執行，每次 Ctrl-C 都留下 x402_it_* 資料庫。
// 另一個情境：環境還在建立（資料庫已建立、控制端點還沒起來）時按 Ctrl-C，也要刪除資料庫、結束 anvil（審查第五輪後的第 10 項）。
//
// 前提：npm run test:env:up。用法：node test/integration/dev-stack-shutdown.check.js（成功時結束碼 0）
// 注意：Windows 無法對其他行程送 SIGINT（Node 的 kill 會直接結束行程），這個檢查只在其他平台執行；Windows 以 POST /shutdown 結束。

"use strict";

const { spawn } = require("child_process");
const path = require("path");
const { withAdmin } = require("./harness");

const API_PORT = 3301;
const CTRL_PORT = 3399;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const databases = () => withAdmin(async (c) => (await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'x402_it\\_%' AND datname NOT LIKE 'x402_it_tpl_%'")).rows.map((r) => r.datname));

async function anvilUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }), signal: AbortSignal.timeout(2_000) });
    return r.ok;
  } catch {
    return false;
  }
}

function startDevStack() {
  const p = spawn(process.execPath, [path.join(__dirname, "dev-stack.js")], {
    env: { ...process.env, DEV_STACK_PORT: String(API_PORT), DEV_STACK_CTRL_PORT: String(CTRL_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const io = { out: "" };
  p.stdout.on("data", (d) => (io.out += d));
  p.stderr.on("data", (d) => (io.out += d));
  const exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  return { p, io, exited };
}

/** 建立環境途中（資料庫已建立、控制端點還沒起來）收到 SIGINT */
async function duringSetup() {
  const before = new Set(await databases());
  const { p, io, exited } = startDevStack();
  let created = [];
  for (let i = 0; i < 600 && created.length === 0; i++) {
    await sleep(100);
    created = (await databases()).filter((d) => !before.has(d));
  }
  if (created.length === 0) throw new Error(`dev-stack did not create a database:\n${io.out.slice(-3000)}`);
  const stateUp = await fetch(`http://127.0.0.1:${CTRL_PORT}/state`).then((r) => r.ok, () => false);
  const rpcPort = Number((/anvil 31337 on (\d+)/.exec(io.out) || [])[1]);
  p.kill("SIGINT");
  const end = await Promise.race([exited, sleep(60_000).then(() => null)]);
  if (!end) throw new Error("dev-stack did not exit within 60 s after SIGINT during setup");
  const left = (await databases()).filter((d) => created.includes(d));
  const checks = { scenario: "during setup", exit: end, setupWasStillRunning: !stateUp, databaseCreated: created[0], databaseDropped: left.length === 0, anvilStopped: !rpcPort || !(await anvilUp(rpcPort)) };
  console.log(JSON.stringify(checks, null, 2));
  if (!checks.databaseDropped || !checks.anvilStopped) {
    console.error(io.out.slice(-3000));
    process.exitCode = 1;
  }
}

async function main() {
  if (process.platform === "win32") {
    console.log("skip: Windows cannot deliver SIGINT to another process; use POST /shutdown");
    return;
  }
  await duringSetup();
  const before = new Set(await databases());
  const { p, io, exited } = startDevStack();
  let out = "";

  // 等到控制端點可用（環境建立完成）
  let state = null;
  for (let i = 0; i < 240 && !state; i++) {
    await sleep(500);
    state = await fetch(`http://127.0.0.1:${CTRL_PORT}/state`).then((r) => (r.ok ? r.json() : null), () => null);
  }
  if (!state) throw new Error(`dev-stack did not start:\n${io.out.slice(-3000)}`);
  const created = (await databases()).filter((d) => !before.has(d));
  out = io.out;
  const rpcPort = Number((/anvil 31337 on (\d+)/.exec(out) || [])[1]);
  if (created.length !== 1 || !rpcPort) throw new Error(`expected one new database and an anvil port: ${JSON.stringify({ created, rpcPort })}`);

  p.kill("SIGINT");
  const end = await Promise.race([exited, sleep(60_000).then(() => null)]);
  if (!end) throw new Error("dev-stack did not exit within 60 s after SIGINT");

  out = io.out;
  const left = (await databases()).filter((d) => created.includes(d));
  const checks = {
    scenario: "after setup",
    exit: end,
    databaseCreated: created[0],
    databaseDropped: left.length === 0,
    redisClosed: /\[Redis\] 連線已關閉/.test(out),
    cleanupLogged: /\[dev-stack\] stopped/.test(out),
    anvilStopped: !(await anvilUp(rpcPort)),
  };
  console.log(JSON.stringify(checks, null, 2));
  if (!checks.databaseDropped || !checks.redisClosed || !checks.cleanupLogged || !checks.anvilStopped) {
    console.error(io.out.slice(-3000));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
