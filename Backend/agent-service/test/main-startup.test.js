// test/main-startup.test.js
// main() 的接線（需要 AGENT_TEST_DATABASE_URL，沒有設定就跳過）：用真的 Prisma、PostgreSQL advisory lock、
// 本機假的 JSON-RPC（只回 eth_chainId）啟動整個服務。
//   - 啟動成功、/healthz、付款層的主控台 API 已掛上
//   - 同一個資料庫只允許一個服務行程（singleton 鎖）；關閉後另一個可以啟動
//   - 沒有主金鑰、RPC 的鏈 ID 與設定不符：拒絕啟動，而且不留下占著資料庫的資源（singleton 鎖已釋放）

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { baseEnv } = require("./helpers");

/** config 要求埠在作業系統臨時埠範圍（49152 起）之外：在 30000–39999 之間找一個空的 */
async function lowPort() {
  for (let i = 0; i < 50; i++) {
    const p = 30000 + Math.floor(Math.random() * 10000);
    const ok = await new Promise((r) => {
      const srv = net.createServer();
      srv.once("error", () => r(false));
      srv.listen(p, "127.0.0.1", () => srv.close(() => r(true)));
    });
    if (ok) return p;
  }
  throw new Error("找不到空的埠");
}

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;

function startRpc(chainId) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      const answer = (m) => ({ jsonrpc: "2.0", id: m.id, result: m.method === "eth_chainId" ? "0x" + chainId.toString(16) : m.method === "net_version" ? String(chainId) : null });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(msg) ? msg.map(answer) : answer(msg)));
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

if (!dbUrl) {
  test("main() 啟動測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
} else {
  test("main()：啟動、單例鎖、拒絕啟動時釋放資源", async () => {
    // 這個測試用一把新的主金鑰啟動，而啟動時的恢復程序會掃整個資料庫。其他測試檔（各自用隨機主金鑰）留下的
    // 進行中紀錄解不開，main() 會照設計拒絕啟動（wrong_master_key）。所以先清掉付款層的資料表：
    // AGENT_TEST_DATABASE_URL 必須是專用的測試資料庫，測試檔以 --test-concurrency=1 依序執行。
    {
      const { Client } = require("pg");
      const c = new Client({ connectionString: dbUrl });
      await c.connect();
      try {
        await c.query('TRUNCATE "AgentSessionInFlight", "AgentSessionCurrent", "AgentEvidence", "AgentSession", "PendingRequest", "OwnerDataKey"');
      } finally {
        await c.end();
      }
    }
    const { main } = require("../src/server");
    const rpc = await startRpc(84532);
    const wrongRpc = await startRpc(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-main-"));
    const keyFile = path.join(dir, "master.key");
    fs.writeFileSync(keyFile, crypto.randomBytes(32).toString("base64"));
    const mkEnv = async (o = {}) =>
      baseEnv({
        DATABASE_URL: dbUrl,
        GATEWAY_URL: "http://127.0.0.1:1/v1",
        RPC_URL: rpc.url,
        VAULT_ADDRESS: "0x" + "a".repeat(40),
        REGISTRY_ADDRESS: "0x" + "b".repeat(40),
        MASTER_KEY_FILE: keyFile,
        PORT: String(await lowPort()),
        ...o,
      });
    const quiet = (fn) => async (...a) => {
      const { log, warn } = console;
      console.log = console.warn = () => {};
      try {
        return await fn(...a);
      } finally {
        console.log = log;
        console.warn = warn;
      }
    };
    const start = quiet(main);
    try {
      // 沒有主金鑰
      await assert.rejects(start(await mkEnv({ MASTER_KEY_FILE: path.join(dir, "missing.key") })), (e) => e.code === "no_master_key");

      // RPC 是別的鏈：拒絕啟動，且 singleton 鎖已釋放（下一個可以啟動）
      await assert.rejects(start(await mkEnv({ RPC_URL: wrongRpc.url })), /RPC_URL 是鏈 1/);

      const a = await start(await mkEnv());
      try {
        const res = await fetch(`http://127.0.0.1:${a.listener.port}/healthz`);
        assert.equal(res.status, 200);
        // 付款層的 API 已掛上（沒有 Bearer → 401，不是 404）
        assert.equal((await fetch(`http://127.0.0.1:${a.listener.port}/console/approvals`)).status, 401);
        assert.equal((await fetch(`http://127.0.0.1:${a.listener.port}/console/credentials`)).status, 401);
        // 推播路由已掛上（沒有 VAPID_KEY_FILE 也一樣：要先登入才會看到 push_disabled）
        assert.equal((await fetch(`http://127.0.0.1:${a.listener.port}/console/push/vapid-public-key`)).status, 401);
        // 第二個行程：同一個資料庫已有服務行程
        await assert.rejects(start(await mkEnv()), /另一個 agent-service 行程/);
      } finally {
        await a.close();
      }
      // 關閉之後，另一個可以啟動
      const b = await start(await mkEnv());
      await b.close();
    } finally {
      rpc.server.close();
      wrongRpc.server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
