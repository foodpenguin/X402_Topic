// test/unit/selfsettle.test.js
// 供應商自行結算（sdk/provider/settle.js）與證據檔（sdk/provider/evidence.js）。單元測試：鏈以替身代替。
//
//   - FIX_PLAN B-1：單筆交易超過 gas 上限時切成多批、每批不超過上限、期限早的先送、全部送完
//   - FIX_PLAN B-4：先保存原始交易再廣播；等待逾時保留在途紀錄；之後以同一個 nonce 提高手續費，任何一版上鏈即結案
//   - FIX_PLAN FP-1：前端整批匯出的檔案可直接交給自行結算（與 frontend/libs/__tests__/evidence-export.test.mjs 共用 fixture）

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { selfSettle, memoryPendingTx, SKIP } = require("../../sdk/provider/settle");
const { parseEvidenceFile, loadEvidenceFile } = require("../../sdk/provider/evidence");

const CHAIN_ID = 84532;
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1");
const GRACE = 7200n;
const WINDOW = 7200n;
const user = ethers.Wallet.createRandom();
const provider = ethers.Wallet.createRandom();
const gateway = ethers.Wallet.createRandom();
const gas = ethers.Wallet.createRandom();
const IFACE = new ethers.Interface([
  "function SETTLEMENT_GRACE() view returns (uint256)",
  "function SELF_SETTLE_WINDOW() view returns (uint256)",
  "function isSettled(bytes32) view returns (bool)",
  "function postSettlement(tuple(tuple(address user, address provider, bytes32 macaroonId, uint256 maxCap, uint256 chainId, uint256 expiresAt, uint256 nonce) auth, bytes userSig, bytes lockAttestation, tuple(bytes32 macaroonId, uint256 actualAmount, uint256 reportedAt) report, bytes providerSig, bytes settlementAttestation)[] items) returns (uint256 applied, uint256 rejected)",
  "event SettlementItemApplied(bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee)",
  "event SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason)",
]);

/**
 * 鏈的替身：記住已結算的 macaroonId；estimateGas 超過 maxItems 筆就以節點的錯誤訊息拒絕（模擬單筆交易的 gas 上限）。
 * mine：廣播後是否立即上鏈（false = 留在交易池，直到 mineAll() 或手續費高於 minFee）
 * strict：以節點的交易池規則回應——同一筆已在池中回 "already known"；同一個 nonce 的替換交易
 *         maxFee 與 tip 都必須至少高 replacePct%（geth／op-geth 為 10%），否則回 REPLACEMENT_UNDERPRICED
 */
function fakeChain({ now = 1_800_000_000n, maxItems = 10, mine = true, minFee = 0n, strict = false, replacePct = 10n } = {}) {
  const settled = new Set();
  const receipts = new Map();
  const pool = new Map(); // nonce → tx
  const broadcasts = [];
  let confirmed = 0; // 已上鏈的 nonce 數
  let feeNow = 1_000_000_000n;
  let failNext = 0;
  let reject = null; // { left, message, code }：節點明確拒絕（不是連線問題）
  const failHashes = new Map(); // hash → 剩餘的連線錯誤次數
  const chain = {
    settled,
    broadcasts,
    pool,
    setFee(v) {
      feeNow = v;
    },
    setMinFee(v) {
      minFee = v;
    },
    /** 節點把交易移出交易池（重啟、池滿、手續費過低被淘汰） */
    evict() {
      pool.clear();
    },
    /** 接下來 n 次廣播以連線錯誤失敗（請求沒有送達節點） */
    failBroadcasts(n) {
      failNext = n;
    },
    /** 接下來 n 次廣播被節點明確拒絕（例如付 gas 的帳戶餘額不足）；n = 0 取消 */
    rejectBroadcasts(n, message = "insufficient funds for gas * price + value", code = "INSUFFICIENT_FUNDS") {
      reject = n > 0 ? { left: n, message, code } : null;
    },
    /** 這筆交易接下來 n 次廣播以連線錯誤失敗 */
    failHash(hash, n) {
      failHashes.set(hash, n);
    },
    rejectedCount: 0,
    mineAll() {
      for (const [n, tx] of [...pool.entries()].sort((a, b) => a[0] - b[0])) {
        if (n === confirmed) _mine(tx);
      }
    },
  };
  function _mine(tx) {
    const items = IFACE.decodeFunctionData("postSettlement", tx.data)[0];
    const logs = [];
    for (const it of items) {
      const id = it.auth.macaroonId.toLowerCase();
      if (settled.has(id)) {
        logs.push(IFACE.encodeEventLog("SettlementItemRejected", [id, it.auth.user, 1]));
      } else {
        settled.add(id);
        logs.push(IFACE.encodeEventLog("SettlementItemApplied", [id, it.auth.user, it.auth.provider, it.report.actualAmount, 0n]));
      }
    }
    receipts.set(tx.hash, { hash: tx.hash, status: 1, logs: logs.map((l) => ({ topics: l.topics, data: l.data, address: VAULT })) });
    pool.delete(tx.nonce);
    confirmed = tx.nonce + 1;
  }
  const rpc = {
    async getNetwork() {
      return { chainId: BigInt(CHAIN_ID) };
    },
    async getBlock() {
      return { timestamp: Number(now) };
    },
    async getFeeData() {
      return { maxFeePerGas: feeNow, maxPriorityFeePerGas: feeNow / 10n, gasPrice: feeNow };
    },
    async getTransactionCount(_addr, tag) {
      return tag === "pending" ? Math.max(confirmed, ...[...pool.keys()].map((n) => n + 1)) : confirmed;
    },
    async broadcastTransaction(raw) {
      const tx = ethers.Transaction.from(raw);
      if (failNext > 0) {
        failNext--;
        throw Object.assign(new Error("connection reset"), { code: "NETWORK_ERROR" });
      }
      if ((failHashes.get(tx.hash) || 0) > 0) {
        failHashes.set(tx.hash, failHashes.get(tx.hash) - 1);
        throw Object.assign(new Error("request timeout"), { code: "TIMEOUT" });
      }
      if (reject && reject.left > 0) {
        reject.left--;
        chain.rejectedCount++;
        throw Object.assign(new Error(reject.message), { code: reject.code });
      }
      const entry = { hash: tx.hash, nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, tip: tx.maxPriorityFeePerGas, bytes: (tx.data.length - 2) / 2, items: IFACE.decodeFunctionData("postSettlement", tx.data)[0].length };
      broadcasts.push(entry);
      if (tx.nonce < confirmed) throw Object.assign(new Error("nonce too low"), { code: "NONCE_EXPIRED" });
      const old = pool.get(tx.nonce);
      if (strict && old && old.hash === tx.hash) {
        entry.result = "already known";
        throw new Error("already known");
      }
      if (strict && old) {
        const min = (v) => (BigInt(v) * (100n + replacePct) + 99n) / 100n;
        if (tx.maxFeePerGas < min(old.maxFeePerGas) || tx.maxPriorityFeePerGas < min(old.maxPriorityFeePerGas)) {
          entry.result = "underpriced";
          throw Object.assign(new Error("replacement transaction underpriced"), { code: "REPLACEMENT_UNDERPRICED" });
        }
      }
      entry.result = "accepted";
      pool.set(tx.nonce, tx); // 同一個 nonce 的新版本取代舊版本
      if (mine || tx.maxFeePerGas >= minFee) chain.mineAll();
      return { hash: tx.hash };
    },
    async getTransactionReceipt(hash) {
      return receipts.get(hash) || null;
    },
  };
  // 付 gas 的帳戶：真的簽名，讀取與估算交給替身
  const wallet = {
    provider: rpc,
    getAddress: async () => gas.address,
    signTransaction: (tx) => gas.signTransaction(tx),
    async call(tx) {
      const p = IFACE.parseTransaction({ data: tx.data });
      if (p.name === "SETTLEMENT_GRACE") return IFACE.encodeFunctionResult(p.name, [GRACE]);
      if (p.name === "SELF_SETTLE_WINDOW") return IFACE.encodeFunctionResult(p.name, [WINDOW]);
      if (p.name === "isSettled") return IFACE.encodeFunctionResult(p.name, [settled.has(p.args[0].toLowerCase())]);
      if (p.name === "postSettlement") {
        const n = p.args[0].filter((it) => !settled.has(it.auth.macaroonId.toLowerCase())).length;
        return IFACE.encodeFunctionResult(p.name, [n, p.args[0].length - n]);
      }
      throw new Error("unexpected call " + p.name);
    },
    async estimateGas(tx) {
      const n = IFACE.decodeFunctionData("postSettlement", tx.data)[0].length;
      if (n > maxItems) throw Object.assign(new Error("execution reverted"), { info: { error: { message: `gas required exceeds allowance (${maxItems * 100000})` } } });
      return BigInt(21000 + n * 100000);
    },
  };
  chain.wallet = wallet;
  chain.now = now;
  return chain;
}

/** n 份已回報、在階段二的證據（不需要結算附署）；expiresAt 由 offsets 決定，越小越早到期 */
async function evidences(n, now, offsets = null) {
  const dom = t.domain(CHAIN_ID, VAULT);
  const out = [];
  for (let i = 0; i < n; i++) {
    const macaroonId = ethers.id(`self-settle-${i}`);
    // 都在階段二：expiresAt + GRACE < now ≤ expiresAt + GRACE + WINDOW
    const expiresAt = now - GRACE - 60n - BigInt(offsets ? offsets[i] : 0);
    const auth = { user: user.address, provider: provider.address, macaroonId, maxCap: 1000000n, chainId: BigInt(CHAIN_ID), expiresAt, nonce: 1n };
    const report = { macaroonId, actualAmount: 1000n + BigInt(i), reportedAt: expiresAt - 10n };
    out.push({
      version: t.EVIDENCE_VERSION,
      chainId: CHAIN_ID,
      vault: VAULT,
      macaroonId,
      authorization: { ...auth, maxCap: auth.maxCap.toString(), chainId: String(CHAIN_ID), expiresAt: expiresAt.toString(), nonce: "1" },
      userSignature: await user.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, auth),
      lockAttestation: await gateway.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, auth),
      report: { macaroonId, actualAmount: report.actualAmount.toString(), reportedAt: report.reportedAt.toString() },
      providerSignature: await provider.signTypedData(dom, t.USAGE_REPORT_TYPES, report),
      settlementAttestation: null,
    });
  }
  return out;
}

const noSleep = async () => {};

test("自行結算：單筆交易的 gas 上限擋住整批時切成多批，每批不超過上限，期限早的先送，全部上鏈", async () => {
  const chain = fakeChain({ maxItems: 7 });
  // 打亂到期順序：offset 越大越早到期
  const offsets = Array.from({ length: 30 }, (_, i) => (i * 37) % 30);
  const evs = await evidences(30, chain.now, offsets);
  const out = await selfSettle({ wallet: chain.wallet, evidences: evs, sleep: noSleep });

  assert.equal(out.pending, null);
  assert.equal(out.applied, 30, JSON.stringify(out.items.filter((i) => !i.applied)));
  assert.equal(out.posted, 30);
  assert.ok(out.txs.length >= 5, `expected several transactions, got ${out.txs.length}`);
  assert.ok(chain.broadcasts.every((b) => b.items <= 7), "no batch exceeds the per-transaction limit");
  assert.equal(chain.settled.size, 30);
  assert.ok(out.items.every((i) => i.applied === true && i.tx));
  // 期限早的先送：每一批的到期時間都不晚於下一批
  const expiry = new Map(evs.map((e) => [e.macaroonId.toLowerCase(), BigInt(e.authorization.expiresAt)]));
  const order = out.txs.map((x) => x.items.map((id) => expiry.get(id.toLowerCase())));
  for (let i = 1; i < order.length; i++) {
    const prevMax = order[i - 1].reduce((a, b) => (b > a ? b : a));
    const curMin = order[i].reduce((a, b) => (b < a ? b : a));
    assert.ok(prevMax <= curMin, "earlier deadlines are sent first");
  }
});

test("自行結算：依 calldata 位元組上限切批（實際的 ABI 編碼長度）", async () => {
  const chain = fakeChain({ maxItems: 1000 });
  const evs = await evidences(12, chain.now);
  const out = await selfSettle({ wallet: chain.wallet, evidences: evs, sleep: noSleep, limits: { maxTxBytes: 5000 } });
  assert.equal(out.applied, 12);
  assert.ok(chain.broadcasts.length > 1, "split into several transactions");
  assert.ok(chain.broadcasts.every((b) => b.bytes <= 5000), JSON.stringify(chain.broadcasts.map((b) => b.bytes)));
});

test("自行結算：等待逾時保留在途紀錄、不送下一批；之後以同一個 nonce 提高手續費，任何一版上鏈即結案、不重送", async () => {
  // 手續費低於 2 gwei 的交易不會被打包
  const chain = fakeChain({ maxItems: 5, mine: false, minFee: 2_000_000_000n });
  const evs = await evidences(8, chain.now);
  const pendingTx = memoryPendingTx();
  let clock = 1_000_000;
  const nowMs = () => clock;
  const sleep = async (ms) => {
    clock += ms;
  };
  const limits = { waitTimeoutMs: 30_000, bumpAfterSeconds: 120 };

  // 第一次：8 筆超過 gas 上限（5 筆）→ 對半切成 4＋4；送出第一批後等不到收據 → pending，第二批不送
  const r1 = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs, sleep, limits });
  assert.ok(r1.pending, "the first batch is still in flight");
  assert.equal(r1.pending.items.length, 4);
  assert.equal(chain.broadcasts.length, 1, "only one batch in flight at a time");
  assert.equal(r1.items.filter((i) => i.action === "pending").length, 4);
  assert.ok(r1.items.filter((i) => i.action === "skip").every((i) => /waiting for the previous batch/.test(i.reason)));
  const saved = await pendingTx.load();
  assert.equal(saved.versions.length, 1, "the raw transaction was saved before broadcasting");
  assert.equal(saved.versions[0].hash, chain.broadcasts[0].hash);

  // 第二次（還沒到提高手續費的時間）：只查收據並重送同一筆（R-1），不重簽，也不送新的批次
  const r2 = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs, sleep, limits });
  assert.ok(r2.pending);
  const hashes = () => [...new Set(chain.broadcasts.map((b) => b.hash))];
  assert.deepEqual(hashes(), [saved.versions[0].hash], "only the same signed transaction was (re)broadcast");

  // 時間過了 bumpAfterSeconds：以同一個 nonce、至少 +20% 的手續費重簽；行情 2 gwei 以上 → 上鏈
  clock += 120_000;
  chain.setFee(2_000_000_000n);
  const r3 = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs, sleep, limits });
  assert.equal(r3.pending, null, JSON.stringify(r3.pending));
  const distinct = hashes().map((h) => chain.broadcasts.find((b) => b.hash === h));
  const [first, bump] = distinct;
  assert.equal(bump.nonce, first.nonce, "the replacement uses the same nonce");
  assert.ok(bump.maxFeePerGas >= (first.maxFeePerGas * 120n) / 100n, "at least +20%");
  assert.equal(chain.settled.size, 8, "the bumped batch and then the second batch were mined");
  assert.equal(r3.applied, 8);
  assert.equal(distinct.length, 3, "first, its replacement, then the second batch; no other transaction was signed");
  assert.equal(await pendingTx.load(), null);
});

test("自行結算：預檢時的 RPC 錯誤只讓該筆延到下一輪，不讓整次呼叫失敗", async () => {
  const chain = fakeChain();
  const evs = await evidences(3, chain.now);
  const bad = evs[1].macaroonId;
  const call = chain.wallet.call;
  chain.wallet.call = async (tx) => {
    const p = IFACE.parseTransaction({ data: tx.data });
    if (p.name === "isSettled" && p.args[0] === bad) throw new Error("connection reset (requestUrl=https://rpc.example/key)");
    return call(tx);
  };
  const out = await selfSettle({ wallet: chain.wallet, evidences: evs, sleep: noSleep });
  assert.equal(out.applied, 2);
  const row = out.items.find((i) => i.macaroonId === bad);
  assert.equal(row.action, "skip");
  assert.match(row.reason, /retry later/);
  assert.doesNotMatch(row.reason, /https?:|key/, "the RPC URL is not echoed");
});

test("自行結算：已結算與逾期的項目不送，原因可供 store 標記終態", async () => {
  const chain = fakeChain();
  const evs = await evidences(3, chain.now, [0, 0, Number(WINDOW) + 100]);
  chain.settled.add(evs[0].macaroonId.toLowerCase());
  const out = await selfSettle({ wallet: chain.wallet, evidences: evs, sleep: noSleep });
  const by = Object.fromEntries(out.items.map((i) => [i.macaroonId, i]));
  assert.equal(by[evs[0].macaroonId].reason, SKIP.ALREADY_SETTLED);
  assert.equal(by[evs[2].macaroonId].reason, SKIP.DEADLINE_PASSED);
  assert.equal(by[evs[1].macaroonId].applied, true);
  assert.equal(chain.broadcasts.length, 1);
});

// ── 審查後修正 R-1、R-3、R-10 ──────────────────────────────

function testClock() {
  let clock = 1_000_000;
  return {
    nowMs: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    advance: (ms) => {
      clock += ms;
    },
  };
}

test("R-1：第一次廣播失敗（請求沒送達節點）時保留簽好的交易，之後重送同一筆並結案，不另簽新交易", async () => {
  const chain = fakeChain({ strict: true });
  const evs = await evidences(3, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  chain.failBroadcasts(1);
  let total = 0;
  let saved = null;
  for (let round = 0; round < 2 && total < 3; round++) {
    const r = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep });
    total += r.applied;
    saved = saved || (await pendingTx.load());
  }
  assert.equal(total, 3, "settled after the broadcast was retried");
  assert.equal(chain.settled.size, 3);
  assert.ok(chain.broadcasts.length >= 1);
  assert.equal(new Set(chain.broadcasts.map((b) => b.hash)).size, 1, "the saved transaction itself was rebroadcast; nothing new was signed");
  assert.equal(await pendingTx.load(), null);
});

test("R-1：手續費已到上限、交易被移出交易池：每一輪重送最後被節點接受的版本，重新進入交易池後結案", async () => {
  const chain = fakeChain({ strict: true, mine: false, minFee: 10n ** 18n });
  const evs = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 5_000, bumpAfterSeconds: 60, maxFeeMultiplier: 2n };
  const run = () => selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
  await run();
  for (let i = 0; i < 6; i++) {
    c.advance(60_000);
    await run();
  }
  const rec = await pendingTx.load();
  const last = rec.versions[rec.versions.length - 1];
  assert.equal(BigInt(last.maxFeePerGas), BigInt(rec.versions[0].maxFeePerGas) * 2n, "at the fee cap");

  // 節點把交易丟出交易池；行情回落，重新進池的交易可以被打包
  chain.evict();
  chain.setMinFee(0n);
  c.advance(60_000);
  const r = await run();
  assert.equal(r.pending, null, JSON.stringify(r.pending));
  assert.equal(r.applied, 2);
  assert.equal(chain.broadcasts[chain.broadcasts.length - 1].hash, last.hash, "the last accepted version was rebroadcast; no new version");
  assert.equal(await pendingTx.load(), null);
});

test("R-3：接近上限時，新版本的 maxFee 或 tip 不到前一版 +10% 就不建立（節點會拒絕），發出警示並重送前一版", async () => {
  const chain = fakeChain({ strict: true, mine: false, minFee: 10n ** 18n });
  const evs = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 5_000, bumpAfterSeconds: 60, maxFeeMultiplier: 2n };
  const run = () => selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
  await run(); // 第一版：1 gwei
  chain.setFee(1_850_000_000n); // 行情漲到 1.85 gwei
  c.advance(60_000);
  await run(); // 第二版跟上行情：1.85 gwei
  c.advance(60_000);
  const r = await run(); // +20% = 2.22 gwei 被截到上限 2 gwei，只比前一版高 8.1%
  const rec = await pendingTx.load();
  assert.equal(rec.versions.length, 2, "no replacement below +10% was created");
  assert.ok(chain.broadcasts.every((b) => b.result !== "underpriced"), "never broadcast a replacement the node rejects");
  assert.ok((r.alerts || []).some((a) => a.type === "fee_cap_reached"), JSON.stringify(r.alerts));
  assert.equal(chain.broadcasts[chain.broadcasts.length - 1].hash, rec.versions[1].hash, "the round rebroadcast the last accepted version");
});

test("R-3：節點以 REPLACEMENT_UNDERPRICED 拒絕替換時，該版本標為被拒並警示，重送改用前一個被接受的版本", async () => {
  // 這個節點要求替換交易至少 +25%（高於 SDK 每次提高的 20%）
  const chain = fakeChain({ strict: true, mine: false, minFee: 10n ** 18n, replacePct: 25n });
  const evs = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 5_000, bumpAfterSeconds: 60 };
  const run = () => selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
  await run();
  c.advance(60_000);
  const r = await run();
  const rec = await pendingTx.load();
  assert.equal(rec.versions.length, 2);
  assert.equal(rec.versions[0].status, "accepted");
  assert.equal(rec.versions[1].status, "underpriced");
  assert.ok((r.alerts || []).some((a) => a.type === "replacement_underpriced"), JSON.stringify(r.alerts));

  // 下一輪（還沒到再提高的時間）：重送跳過被拒的版本，改送先前被接受的那一版
  c.advance(30_000);
  const before = chain.broadcasts.length;
  await run();
  const resent = chain.broadcasts.slice(before).map((b) => b.hash);
  assert.ok(resent.length >= 1);
  assert.ok(resent.every((h) => h === rec.versions[0].hash), "the rejected version is not rebroadcast");

  // 被拒的版本不作為下一次提高的基準（第二輪審查 S-5，與 Gateway 相同）：行情漲到 1.3 gwei 後，新版本跟上行情（≥ 先前被接受版本的 +25%），
  // 這次節點接受；行情允許後上鏈。計時也以被接受的版本為準，不必再等一個 bumpAfterSeconds
  chain.setFee(1_300_000_000n);
  chain.setMinFee(0n);
  const r2 = await run();
  assert.equal(r2.applied, 2, JSON.stringify(r2.items));
  assert.equal(await pendingTx.load(), null);
});

test("R-10：依位元組上限切批時每筆只編碼一次（累加長度），結果與整批編碼的長度相同", async () => {
  let encodedItems = 0;
  class CountingInterface extends ethers.Interface {
    encodeFunctionData(fragment, values) {
      const name = typeof fragment === "string" ? fragment : fragment.name;
      if (name === "postSettlement" || name.startsWith("postSettlement(")) encodedItems += values[0].length;
      return super.encodeFunctionData(fragment, values);
    }
  }
  const chain = fakeChain({ maxItems: 1000 });
  const n = 60;
  const evs = await evidences(n, chain.now);
  const out = await selfSettle({ wallet: chain.wallet, evidences: evs, sleep: noSleep, vaultAbi: new CountingInterface(IFACE.fragments), limits: { maxTxBytes: 20_000 } });
  assert.equal(out.applied, n);
  assert.ok(chain.broadcasts.length > 1, "split by size");
  assert.ok(chain.broadcasts.every((b) => b.bytes <= 20_000), JSON.stringify(chain.broadcasts.map((b) => b.bytes)));
  // 預檢模擬（每筆 1 次）、切批（每筆 1 次）、估算與簽名（每批 2 次）：總共約 4n；逐筆重編整批是 n²/2
  assert.ok(encodedItems <= 5 * n, `encoded ${encodedItems} items for ${n} credentials`);
});

// ── 第二輪審查 S-1、S-4 ─────────────────────────────────────

test("S-1：節點一直明確拒絕這筆交易（付 gas 的帳戶沒有餘額）：達到門檻且 nonce 未被用掉時放棄在途紀錄並警示；補足後下一輪重新組批送出", async () => {
  const chain = fakeChain({ strict: true });
  const evs = await evidences(3, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 2_000, maxRejections: 3 };
  const run = () => selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
  chain.rejectBroadcasts(1000);
  const alerts = [];
  for (let round = 0; round < 3 && (round === 0 || (await pendingTx.load())); round++) {
    const r = await run();
    alerts.push(...r.alerts);
    c.advance(10_000);
  }
  assert.equal(await pendingTx.load(), null, "the in-flight record was abandoned");
  assert.ok(chain.rejectedCount >= 3);
  const abandoned = alerts.find((a) => a.type === "inflight_abandoned");
  assert.ok(abandoned, JSON.stringify(alerts));
  assert.match(abandoned.reason, /rejected 3 times/);
  const funds = alerts.find((a) => a.type === "insufficient_funds");
  assert.ok(funds, "an explicit alert for the gas account");
  assert.match(funds.reason, /insufficient funds/i);

  // 帳戶補足 gas：下一輪重新預檢、重新組批並送出
  chain.rejectBroadcasts(0);
  const r = await run();
  assert.equal(r.applied, 3, JSON.stringify(r.items));
  assert.equal(await pendingTx.load(), null);
});

test("S-1：連線錯誤（沒有得到節點的判斷）不會觸發放棄", async () => {
  const chain = fakeChain({ strict: true });
  const evs = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 2_000, maxRejections: 2 };
  chain.failBroadcasts(1000);
  const alerts = [];
  for (let round = 0; round < 6; round++) {
    const r = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
    alerts.push(...r.alerts);
    c.advance(10_000);
  }
  assert.ok(await pendingTx.load(), "still in flight");
  assert.ok(!alerts.some((a) => a.type === "inflight_abandoned"), JSON.stringify(alerts));
});

test("S-1：被明確拒絕、且批次中最早的結算期限只剩不到安全邊際時立即放棄（不等滿門檻），讓各筆重新預檢", async () => {
  const chain = fakeChain({ strict: true });
  // 結算期限只剩 7140 − 4000 = 3140 秒，安全邊際設為 3600 秒
  const evs = await evidences(2, chain.now, [4000, 4000]);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  chain.rejectBroadcasts(1000, "invalid transaction: exceeds the configured cap", "UNKNOWN_ERROR");
  const r = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { waitTimeoutMs: 2_000, maxRejections: 100, abandonMarginSeconds: 3600 } });
  assert.equal(await pendingTx.load(), null);
  const a = (r.alerts || []).find((x) => x.type === "inflight_abandoned");
  assert.ok(a, JSON.stringify(r.alerts));
  assert.match(a.reason, /deadline/);
  assert.ok(r.items.every((i) => /abandoned/.test(i.reason || "")), JSON.stringify(r.items));
});

test("S-1：同一輪的批次被放棄後，後面的批次這一輪不再送（同樣會被拒），留到下一輪重新預檢", async () => {
  const chain = fakeChain({ strict: true, maxItems: 2 });
  const evs = await evidences(6, chain.now, [4000, 4000, 4000, 4000, 4000, 4000]); // 三批，期限都在安全邊際內
  const pendingTx = memoryPendingTx();
  const c = testClock();
  chain.rejectBroadcasts(1000, "insufficient funds for gas * price + value", "INSUFFICIENT_FUNDS");
  const r = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { waitTimeoutMs: 2_000, abandonMarginSeconds: 3600 } });
  assert.equal(r.alerts.filter((x) => x.type === "inflight_abandoned").length, 1, "only the first batch was signed and abandoned");
  assert.equal(r.items.filter((i) => /not sent this round \(the node rejected/.test(i.reason || "")).length, 4);
  assert.equal(await pendingTx.load(), null);
});

test("S-4：池中已有 v2、v2 的重送暫時失敗時不退回去送 v1；v1 不會因 underpriced 被永久排除，下一輪仍重送 v2", async () => {
  const chain = fakeChain({ strict: true, mine: false, minFee: 10n ** 18n });
  const evs = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 2_000, bumpAfterSeconds: 60 };
  const run = () => selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
  await run(); // v1
  c.advance(60_000);
  await run(); // v2（+20%，進入交易池）
  let rec = await pendingTx.load();
  assert.equal(rec.versions.length, 2);
  const [v1, v2] = rec.versions;

  // 還沒到再提高的時間；這一輪 v2 的重送遇到逾時
  chain.failHash(v2.hash, 1);
  c.advance(10_000);
  const before = chain.broadcasts.length;
  const r = await run();
  rec = await pendingTx.load();
  assert.notEqual(rec.versions[0].status, "underpriced", "v1 is not permanently excluded");
  assert.ok(chain.broadcasts.slice(before).every((b) => b.hash !== v1.hash), "did not fall back to the lower-fee version");
  assert.equal(r.pending.hash, v2.hash, "pending points at the highest live version");

  // 下一輪：仍重送 v2
  c.advance(10_000);
  const before2 = chain.broadcasts.length;
  await run();
  assert.equal(chain.broadcasts[before2].hash, v2.hash);
});

// ── 證據檔（FP-1）──────────────────────────────────────────

const FIXTURES = path.join(__dirname, "..", "fixtures");

test("證據檔：前端整批匯出的檔案（items）可直接讀取；檔頭與每筆的 chainId、vault 一致", () => {
  const file = path.join(FIXTURES, "evidence-export-v1.json");
  const evs = loadEvidenceFile(file);
  const exp = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(exp.format, "settle402-evidence-export-v1");
  assert.equal(evs.length, exp.items.length);
  assert.ok(evs.every((e) => e.version === t.EVIDENCE_VERSION && e.authorization && e.authorization.expiresAt));
  // 與 Gateway 的回應（data）讀出的內容相同
  const page = JSON.parse(fs.readFileSync(path.join(FIXTURES, "evidence-page-v3.json"), "utf8"));
  assert.deepEqual(evs, parseEvidenceFile(page));
  // 檔頭與內容不符：拒絕
  assert.throws(() => parseEvidenceFile({ ...exp, chainId: 1 }), /different chain/);
  assert.throws(() => parseEvidenceFile({ ...exp, vault: ethers.ZeroAddress }), /different vault/);
  assert.throws(() => parseEvidenceFile({ ...exp, format: "something-else" }), /unknown export format/);
});

test("證據檔：各種形狀都讀得出來；缺 authorization 時給出明確的錯誤，而不是之後的 TypeError", () => {
  const page = JSON.parse(fs.readFileSync(path.join(FIXTURES, "evidence-page-v3.json"), "utf8"));
  const e = page.data[0].evidence;
  assert.deepEqual(parseEvidenceFile(e), [e]);
  assert.deepEqual(parseEvidenceFile([e]), [e]);
  assert.deepEqual(parseEvidenceFile([{ evidence: e }]), [e]);
  assert.deepEqual(parseEvidenceFile({ ticket: {}, evidence: e }), [e]);
  const { authorization: _a, ...noAuth } = e;
  assert.throws(() => parseEvidenceFile({ items: [{ evidence: noAuth }] }), /has no authorization/);
  assert.throws(() => parseEvidenceFile({ format: "settle402-evidence-export-v1" }), /no evidence found/);
  assert.throws(() => parseEvidenceFile([{ ...e, version: "v2" }]), /expected x402-evidence-v3/);
});

test("證據檔：整批匯出的檔案以替身 RPC 跑到判斷階段（dry-run）：已回報者可送、圈存中者略過", async () => {
  const evs = loadEvidenceFile(path.join(FIXTURES, "evidence-export-v1.json"));
  // fixture 的到期時間是 1793000000 起；讓 now 落在階段一（有結算附署者可送）
  const chain = fakeChain({ now: 1793000000n + 600n });
  const out = await selfSettle({ wallet: chain.wallet, evidences: evs, dryRun: true, sleep: noSleep });
  const reported = evs.filter((e) => e.report);
  assert.equal(out.posted, reported.length);
  assert.ok(out.items.filter((i) => i.action === "skip").every((i) => /zero or missing report/.test(i.reason)));
  assert.equal(chain.broadcasts.length, 0, "dry-run sends nothing");
});
