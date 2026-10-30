// H01：整合測試環境本身的回歸測試（第四輪審查 U-1）
//
// 測試檔卡住或失敗時：
//   - 建立環境失敗：幾秒內以原本的錯誤結束，不等到檔案逾時，也不留下 anvil（舊程式：開著的伺服器讓行程結束不了，等到逾時並留下 anvil）
//   - 被測試執行器以逾時結束、或被 SIGKILL：自己啟動的 anvil 一併結束（舊程式：留下 anvil）
//   - 每一步有上限，逾時的錯誤說明是哪一步（舊程式：沒有上限，只看得到 600 秒的檔案逾時）
// 測試對象在 test/integration/fixtures/（不符合 test:int 的檔名樣式，不會被單獨執行）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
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
function run(args, { timeoutMs = 120_000, onOutput = null } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // 外層的測試執行器設定的 NODE_TEST_CONTEXT 會讓裡面的 node --test 拒絕執行檔案：子行程不帶它
    const env = { ...process.env };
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

test("H01 測試行程被 SIGKILL（沒有任何 hook 會執行）：看守在數秒內結束 anvil", { skip: process.platform === "win32", timeout: 120_000 }, async () => {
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

test("H01 每一步有上限：外部命令逾時時以「等待 <步驟> 超過 N 秒」失敗", () => {
  assert.throws(() => harness.runSync("sleeper", process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {}, 1_000), /等待 sleeper 超過 1 秒/);
});
