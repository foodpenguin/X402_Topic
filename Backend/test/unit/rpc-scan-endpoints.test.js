// test/unit/rpc-scan-endpoints.test.js
// 區塊掃描的端點選擇（2026-11-19，TODO §21 X4-02）。
//
// 修正前，Indexer 與 cctpWatcher 用 ethers.FallbackProvider 掃描：每個請求各自挑節點，主要端點卡住時
// getLogs 可能由落後的備援節點回答，而落後節點對它還沒有的區塊回傳空陣列（不是錯誤），事件就漏了。
// 修正後每一輪固定用同一個端點：範圍上限由同一個節點的 safe／head 決定。這裡驗證選擇規則，
// 以及「一輪內所有讀取都落在同一個節點」。不需要 anvil 或網路。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const { ScanEndpoints } = require("../../src/chain/scanEndpoints");

/** 假節點（物件）：head／safe 與「有哪些區塊的 log」；getLogs 對超過自己 head 的區塊回空陣列，與落後節點的實際行為相同 */
function node(name, { head, safe, logsAt = [] }) {
  const calls = [];
  return {
    name,
    calls,
    async getBlockNumber() {
      calls.push("blockNumber");
      return head;
    },
    async getBlock(tag) {
      calls.push(`block:${tag}`);
      if (tag === "safe") return { number: safe };
      return Number(tag) <= head ? { number: Number(tag), hash: `0x${name}${tag}` } : null;
    },
    async getLogs({ fromBlock, toBlock }) {
      calls.push(`logs:${fromBlock}-${toBlock}`);
      return logsAt.filter((n) => n >= fromBlock && n <= toBlock && n <= head).map((n) => ({ blockNumber: n }));
    },
  };
}

/** 與 Indexer tick() 同樣的讀取順序：finality → getLogs → 區塊標頭，全部用同一個 provider */
async function scanRound(provider, scannedBlock, maxRange = 1000) {
  const head = await provider.getBlockNumber();
  const safe = (await provider.getBlock("safe")).number;
  const from = scannedBlock + 1;
  const to = Math.min(safe, from + maxRange - 1);
  if (to < from) return { idle: true, head, safe };
  const logs = await provider.getLogs({ fromBlock: from, toBlock: to });
  for (const n of new Set([...logs.map((l) => l.blockNumber), to])) {
    if (!(await provider.getBlock(n))) throw new Error(`block ${n} not available`);
  }
  return { from, to, logs };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

test("平常一律用主要端點；出 RPC 錯誤就冷卻，下一輪改用下一個；冷卻結束回到主要端點", () => {
  const c = clock();
  const eps = [{ url: "a", provider: "A" }, { url: "b", provider: "B" }, { url: "c", provider: "C" }];
  const s = new ScanEndpoints(() => eps, { cooldownMs: 60_000, now: c.now });
  const p0 = s.pick();
  assert.equal(p0.index, 0);
  assert.equal(s.pick().index, 0, "沒有失敗就一直是主要端點");
  s.fail(p0);
  const p1 = s.pick();
  assert.equal(p1.index, 1, "主要端點冷卻中改用第二個");
  s.fail(p1);
  assert.equal(s.pick().index, 2);
  c.advance(60_001);
  assert.equal(s.pick().index, 0, "冷卻結束回到主要端點");
});

test("全部端點都在冷卻中時，用最早結束冷卻的那個（不會整個停擺）", () => {
  const c = clock();
  const eps = [{ url: "a", provider: "A" }, { url: "b", provider: "B" }];
  const s = new ScanEndpoints(() => eps, { cooldownMs: 60_000, now: c.now });
  s.fail(s.pick()); // a 冷卻到 +60s
  c.advance(10_000);
  s.fail(s.pick()); // b 冷卻到 +70s
  assert.equal(s.pick().index, 0, "a 比 b 早結束冷卻");
});

test("只有一個端點時不冷卻（沒有替代可換），行為與單一 provider 相同", () => {
  const s = new ScanEndpoints(() => [{ url: "a", provider: "A" }], { cooldownMs: 60_000 });
  const p = s.pick();
  s.fail(p);
  assert.deepEqual(s.cooldowns(), {});
  assert.equal(s.pick().index, 0);
  assert.equal(new ScanEndpoints(() => [], { cooldownMs: 1 }).pick(), null);
});

test("落後的備援節點：範圍上限是它自己的 safe，不會把它沒有的區塊當成「沒有事件」掃過去", async () => {
  // 主要節點已到 200（safe 190），區塊 150 有事件；備援節點落後在 100（safe 90）
  const leader = node("leader", { head: 200, safe: 190, logsAt: [150] });
  const lagging = node("lagging", { head: 100, safe: 90, logsAt: [150] });
  const eps = [{ url: "leader", provider: leader }, { url: "lagging", provider: lagging }];
  const c = clock();
  const s = new ScanEndpoints(() => eps, { cooldownMs: 60_000, now: c.now });

  // 主要端點失敗，這一輪改用落後節點；已掃到 95
  s.fail(s.pick());
  const p = s.pick();
  assert.equal(p.provider, lagging);
  const r = await scanRound(p.provider, 95);
  assert.equal(r.idle, true, "落後節點的 safe（90）低於已掃描的 95：閒置等待，不推進");
  assert.equal(leader.calls.length, 0, "同一輪不會混用另一個節點");

  // 從 80 開始掃：只掃到 90（落後節點自己的 safe），區塊 150 的事件留給之後的輪次
  const r2 = await scanRound(p.provider, 80);
  assert.deepEqual([r2.from, r2.to], [81, 90]);
  assert.equal(r2.logs.length, 0);
  assert.ok(lagging.calls.every((x) => !/^logs:\d+-(1[0-9]{2}|[2-9][0-9]{2})$/.test(x)), "從未對落後節點要求超過它 head 的範圍");

  // 冷卻結束回到主要節點，接著從 90 掃到 190：150 的事件被看到
  c.advance(60_001);
  const back = s.pick();
  assert.equal(back.provider, leader);
  const r3 = await scanRound(back.provider, 90);
  assert.deepEqual([r3.from, r3.to], [91, 190]);
  assert.deepEqual(r3.logs.map((l) => l.blockNumber), [150]);
});

test("對照：逐請求切換節點（修正前的 FallbackProvider 行為）會漏掉事件", async () => {
  // safe 由領先節點回答、getLogs 卻由落後節點回答 —— 這正是修正前可能發生的組合
  const leader = node("leader", { head: 200, safe: 190, logsAt: [150] });
  const lagging = node("lagging", { head: 100, safe: 90, logsAt: [150] });
  const mixed = {
    getBlockNumber: () => leader.getBlockNumber(),
    getBlock: (t) => (t === "safe" ? leader.getBlock(t) : leader.getBlock(t)),
    getLogs: (q) => lagging.getLogs(q),
  };
  const r = await scanRound(mixed, 90);
  assert.deepEqual([r.from, r.to], [91, 190]);
  assert.equal(r.logs.length, 0, "區塊 150 的事件消失了，而 scannedBlock 會被推到 190");
});

// ── 與 src/chain 的整合：設定解析、預設主要端點、失敗後改用備援 ──

function fakeHttpNode(status) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end('{"code":-32005,"message":"Payment Required"}');
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v3/KEY` })));
}

function loadChain(env) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(RPC_|CHAIN_ID|DEPLOYMENT_MANIFEST|CROSSCHAIN_)/.test(k)) delete process.env[k];
  Object.assign(process.env, { X402_ENV_FILE: "none", CHAIN_ID: "84532", RPC_TIMEOUT_MS: "2000" }, env);
  const keys = ["../../src/core/config.js", "../../src/chain/index.js"].map((p) => path.resolve(__dirname, p));
  for (const k of keys) delete require.cache[k];
  try {
    return require("../../src/chain");
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("chain：主要端點回 402 時 getFinalityBlocks 失敗；markScanFailure 後下一輪改用備援端點", async () => {
  const a = await fakeHttpNode(402);
  const b = await fakeHttpNode(402);
  const chain = loadChain({ RPC_URL: a.url, RPC_URL_FALLBACKS: b.url, RPC_SCAN_COOLDOWN_MS: "60000" });
  try {
    const first = chain.pickScanEndpoint();
    assert.equal(first.index, 0);
    await assert.rejects(chain.getFinalityBlocks(first.provider));
    chain.markScanFailure(first);
    const second = chain.pickScanEndpoint();
    assert.equal(second.index, 1);
    assert.equal(second.provider, chain.getEndpoints()[1].provider);
    assert.equal(chain.getProvider(), chain.getEndpoints()[0].provider, "送交易仍固定在主要端點，不受掃描端點冷卻影響");
  } finally {
    chain.resetProvider();
    await new Promise((r) => a.server.close(r));
    await new Promise((r) => b.server.close(r));
  }
});
