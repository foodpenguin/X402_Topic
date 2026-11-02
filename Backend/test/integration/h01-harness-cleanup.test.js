// H01：整合測試環境本身的回歸測試（第四輪審查 U-1；第五輪審查 V-2、V-3）。Linux 與 Windows 都要通過（CI 兩種都跑）。
//
// 測試檔卡住或失敗時：
//   - 建立環境失敗：幾秒內以原本的錯誤結束，不等到檔案逾時，也不留下 anvil（舊程式：開著的伺服器讓行程結束不了，等到逾時並留下 anvil）
//   - 被測試執行器以逾時結束、或被強制結束（SIGKILL；Windows 的 TerminateProcess）：自己啟動的 anvil 一併結束
//     （舊程式：留下 anvil；Windows 上沒有看守，強制結束的情境原本被略過）
//   - 外部命令有上限，逾時的錯誤說明是哪一步；逾時時結束整個行程樹（Windows 上原本只結束 cmd.exe，execFileSync 不會返回）
//   - 參數原樣傳給子行程、不經過 shell（Windows 上原本經過 cmd.exe，> 被當成重新導向，在 repo 內產生空檔 Backend/{}）
//   - 建立環境途中結束（Ctrl-C）：已建立的資料庫被刪除（審查第五輪後的第 10 項；以觸發檔代替訊號，Windows 也能執行）
// 測試對象在 test/integration/fixtures/（不符合 test:int 的檔名樣式，不會被單獨執行）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const harness = require("./harness");

const FIXTURES = path.join(__dirname, "fixtures");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** harness 的追蹤訊息中啟動過的 anvil 埠 */
const anvilPorts = (text) => [...text.matchAll(/anvil \d+ on (\d+) \(pid \d+\)/g)].map((m) => Number(m[1]));

async function anvilAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: AbortSignal.timeout(2_000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function assertAllStopped(ports, ms = 5_000) {
  const end = Date.now() + ms;
  let alive = ports;
  while (alive.length && Date.now() < end) {
    alive = (await Promise.all(ports.map(async (p) => ((await anvilAlive(p)) ? p : null)))).filter((p) => p !== null);
    if (alive.length) await sleep(200);
  }
  assert.deepEqual(alive, [], `anvil still running on ${alive.join(", ")}`);
}

/** 執行一個子行程直到結束（有上限），回傳結束碼、輸出與耗時 */
function run(args, { timeoutMs = 120_000, onOutput = null, env: extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // 外層的測試執行器設定的 NODE_TEST_CONTEXT 會讓裡面的 node --test 拒絕執行檔案：子行程不帶它
    const env = { ...process.env, ...extraEnv };
    delete env.NODE_TEST_CONTEXT;
    const p = spawn(process.execPath, args, { cwd: path.join(__dirname, "..", ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const add = (d) => {
      out += d;
      if (onOutput) onOutput(out, p);
    };
    p.stdout.on("data", add);
    p.stderr.on("data", add);
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, ms: Date.now() - t0 });
    });
  });
}

test("H01 建立環境失敗：測試檔在幾秒內以原本的錯誤結束（不等到檔案逾時），不留下 anvil", { timeout: 180_000 }, async () => {
  const r = await run(["--test", "--test-concurrency=1", "--test-timeout=120000", path.join(FIXTURES, "harness-setup-fails.js")]);
  assert.match(r.out, /CROSSCHAIN_MANIFEST/, r.out.slice(-2000));
  assert.doesNotMatch(r.out, /timed out after/, "the file failed with the setup error, not with the file timeout");
  assert.ok(r.ms < 60_000, `the file ended in ${r.ms} ms`);
  const ports = anvilPorts(r.out);
  assert.equal(ports.length, 2, r.out.slice(-2000));
  await assertAllStopped(ports);
});

test("H01 測試執行器因逾時結束測試檔：它啟動的 anvil 一併結束", { timeout: 120_000 }, async () => {
  const r = await run(["--test", "--test-concurrency=1", "--test-timeout=5000", path.join(FIXTURES, "harness-hangs.js")]);
  assert.match(r.out, /timed out after 5000ms/, r.out.slice(-2000));
  const ports = anvilPorts(r.out);
  assert.equal(ports.length, 2, r.out.slice(-2000));
  await assertAllStopped(ports);
});

test("H01 測試行程被強制結束（SIGKILL；Windows 的 TerminateProcess，沒有任何 hook 會執行）：看守在數秒內結束 anvil", { timeout: 120_000 }, async () => {
  let ports = [];
  const r = await run([path.join(FIXTURES, "harness-hangs.js")], {
    timeoutMs: 60_000,
    onOutput: (out, p) => {
      if (ports.length === 0 && anvilPorts(out).length === 2) {
        ports = anvilPorts(out);
        p.kill("SIGKILL");
      }
    },
  });
  assert.equal(r.signal, "SIGKILL");
  assert.equal(ports.length, 2, r.out.slice(-2000));
  await assertAllStopped(ports);
});

/** 目錄的檔案清單（比較執行前後是否多了檔案） */
const listing = (dir) => fs.readdirSync(dir).sort();

test("H01 每一步有上限：外部命令逾時時以「等待 <步驟> 超過 N 秒」失敗，並結束整個行程樹", { timeout: 60_000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "x402-h01-"));
  const before = listing(path.join(__dirname, "..", ".."));
  try {
    // 子行程再啟動一個孫行程，兩者都佔著輸出管道；逾時時兩個都要結束，呼叫才會返回
    const tree = "const { spawn } = require('child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000);";
    const t0 = Date.now();
    await assert.rejects(harness.run("sleeper", process.execPath, ["-e", tree], { cwd }, 1_000), /等待 sleeper 超過 1 秒/);
    assert.ok(Date.now() - t0 < 15_000, `returned after ${Date.now() - t0} ms`);
    assert.deepEqual(listing(cwd), [], "no file was created in the working directory");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  assert.deepEqual(listing(path.join(__dirname, "..", "..")), before, "no file was created in Backend/");
});

test("H01 參數含 > & | ^ \" 時原樣傳給子行程（不經過 shell），而且沒有產生任何檔案", { timeout: 60_000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "x402-h01-"));
  const before = listing(path.join(__dirname, "..", ".."));
  const args = ["a>b", "c&d", "e|f", "g^h", 'i"j', "k > {}", "() => {}", "%PATH%", "$HOME"];
  try {
    const out = await harness.run("echo arguments", process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args], { cwd }, 30_000);
    assert.deepEqual(JSON.parse(out), args);
    assert.deepEqual(listing(cwd), [], "no file was created in the working directory");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  assert.deepEqual(listing(path.join(__dirname, "..", "..")), before, "no file was created in Backend/");
});

test("H01（後續第 10 項）：建立環境途中結束（與收到 Ctrl-C 相同的路徑）：已建立的資料庫被刪除、anvil 結束", { timeout: 300_000 }, async () => {
  const databases = () => harness.withAdmin(async (c) => (await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'x402_it\\_%' AND datname NOT LIKE 'x402_it_tpl_%'")).rows.map((r) => r.datname));
  const before = new Set(await databases());
  // 資料庫建立之後、環境還沒建立完成時結束
  const r = await run([path.join(FIXTURES, "harness-shutdown-during-setup.js")], { timeoutMs: 240_000, env: { HARNESS_SHUTDOWN_AFTER_STEP: "create test database" } });
  assert.match(r.out, /create test database done/, r.out.slice(-2000));
  assert.doesNotMatch(r.out, /setup finished before the trigger/, "the shutdown happened during setup");
  assert.equal(r.code, 130, r.out.slice(-2000));
  const left = (await databases()).filter((d) => !before.has(d));
  assert.deepEqual(left, [], "the database created during setup was dropped");
  await assertAllStopped(anvilPorts(r.out));
});

test("H01（審查後）：建立資料庫的那一步還在進行時就結束：清理先等這一步完成、再刪除資料庫，不留下資料庫（防護；這個觸發點在舊程式上碰不到資料庫已建立、清理已跑完的時間窗）", { timeout: 300_000 }, async () => {
  const databases = () => harness.withAdmin(async (c) => (await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'x402_it\\_%' AND datname NOT LIKE 'x402_it_tpl_%'")).rows.map((r) => r.datname));
  const before = new Set(await databases());
  const r = await run([path.join(FIXTURES, "harness-shutdown-during-setup.js")], { timeoutMs: 240_000, env: { HARNESS_SHUTDOWN_DURING_STEP: "create test database" } });
  assert.match(r.out, /create test database/, r.out.slice(-2000));
  assert.doesNotMatch(r.out, /setup finished before the trigger/, "the shutdown happened during setup");
  assert.equal(r.code, 130, r.out.slice(-2000));
  const left = (await databases()).filter((d) => !before.has(d));
  assert.deepEqual(left, [], "the database being created was dropped after the step finished");
  await assertAllStopped(anvilPorts(r.out));
});
