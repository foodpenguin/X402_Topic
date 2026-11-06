// test/unit/selfsettle.test.js
// 供應商自行結算（sdk/provider/settle.js）與證據檔（sdk/provider/evidence.js）。單元測試：鏈以替身代替。
//
//   - FIX_PLAN B-1：單筆交易超過 gas 上限時切成多批、每批不超過上限、期限早的先送、全部送完
//   - FIX_PLAN B-4：先保存原始交易再廣播；等待逾時保留在途紀錄；之後以同一個 nonce 提高手續費，任何一版上鏈即結案
//   - FIX_PLAN FP-1：前端整批匯出的檔案可直接交給自行結算（與 frontend/libs/__tests__/evidence-export.test.mjs 共用 fixture）
//
// 在途交易的重送、加價、放棄與「被取代」的規則（規格 v3 §17）由 test/unit/txpool.test.js 逐條以表格驗證，
// 並在 test/integration/e14-txpool-real-node.test.js 以 anvil 的真實交易池驗證。這裡只驗證 selfSettle 與這些規則的銜接。
// 第三輪審查刪除了與真實節點不符的替身測試（把被拒的版本標記排除、改送較低的版本；餘額不足計入放棄；不檢查交易池就放棄），
// 清單見 TODO.md §16.5。替身節點的錯誤訊息取自 test/fixtures/node-errors.js 中有出處的字串。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { selfSettle, memoryPendingTx, SKIP } = require("../../sdk/provider/settle");
const { parseEvidenceFile, loadEvidenceFile } = require("../../sdk/provider/evidence");
const nodeErrors = require("../fixtures/node-errors");
const { toSettlementItem } = require("../../sdk/common/credential");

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
    /** eth_getTransactionByHash：在交易池或已上鏈時不是 null */
    async getTransaction(hash) {
      if (receipts.has(hash)) return { hash, blockNumber: 1 };
      return [...pool.values()].some((tx) => tx.hash === hash) ? { hash, blockNumber: null } : null;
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
  // 等待期間每 rebroadcastMs 重送同一筆（規則 2）；在途的只有這一筆交易
  assert.equal(new Set(chain.broadcasts.map((b) => b.hash)).size, 1, "only one batch in flight at a time");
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

// ── 第二輪審查 S-1、S-4（第三輪審查依規格 v3 §17 改寫）────────────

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

test("S-1（依 §17 規則 4 改寫）：被明確拒絕、批次中最早的結算期限已在安全邊際內，而且兩次相隔的檢查都不在交易池時才放棄；項目重新預檢", async () => {
  const chain = fakeChain({ strict: true });
  // 結算期限只剩 7140 − 4000 = 3140 秒，安全邊際設為 3600 秒
  const evs = await evidences(2, chain.now, [4000, 4000]);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const cap = nodeErrors.find("geth", "rejected", /exceeds the configured cap/);
  chain.rejectBroadcasts(1000, cap.message, "UNKNOWN_ERROR");
  const limits = { waitTimeoutMs: 2_000, maxRejections: 100, abandonMarginSeconds: 3600, absentRecheckMs: 1_000, rebroadcastMs: 0 };
  const r = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits });
  assert.equal(await pendingTx.load(), null);
  const a = (r.alerts || []).find((x) => x.type === "inflight_abandoned");
  assert.ok(a, JSON.stringify(r.alerts));
  assert.match(a.reason, /deadline/);
  assert.ok(a.lastError.includes(cap.message), a.lastError);
  assert.ok(r.items.every((i) => /abandoned/.test(i.reason || "") && i.final === false), JSON.stringify(r.items));
});

test("S-1（依 §17 規則 4 改寫）：期限已近但版本仍在交易池時不放棄", async () => {
  const chain = fakeChain({ strict: true, mine: false, minFee: 10n ** 18n });
  const evs = await evidences(2, chain.now, [4000, 4000]);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const run = () => selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { waitTimeoutMs: 2_000, abandonMarginSeconds: 3600, absentRecheckMs: 1_000, rebroadcastMs: 0 } });
  await run(); // 進入交易池，但手續費不夠被打包
  const gasLimit = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  chain.rejectBroadcasts(1000, gasLimit.message, "UNKNOWN_ERROR");
  for (let i = 0; i < 3; i++) {
    c.advance(5_000);
    const r = await run();
    assert.ok(!r.alerts.some((x) => x.type === "inflight_abandoned"), JSON.stringify(r.alerts));
  }
  assert.ok(await pendingTx.load(), "still in flight");
});

test("S-1（依 §17 規則 4 改寫）：同一輪的批次被放棄後，後面的批次這一輪不再送，留到下一輪重新預檢", async () => {
  const chain = fakeChain({ strict: true, maxItems: 2 });
  const evs = await evidences(6, chain.now, [4000, 4000, 4000, 4000, 4000, 4000]); // 三批，期限都在安全邊際內
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const gasLimit = nodeErrors.find("reth", "rejected", /^exceeds block gas limit$/);
  chain.rejectBroadcasts(1000, gasLimit.message, "UNKNOWN_ERROR");
  const r = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { waitTimeoutMs: 2_000, abandonMarginSeconds: 3600, absentRecheckMs: 1_000, rebroadcastMs: 0 } });
  assert.equal(r.alerts.filter((x) => x.type === "inflight_abandoned").length, 1, "only the first batch was signed and abandoned");
  assert.equal(r.items.filter((i) => /not sent this round \(the previous in-flight transaction was abandoned/.test(i.reason || "")).length, 4);
  assert.equal(await pendingTx.load(), null);
  assert.ok(r.items.every((i) => i.final === false));
});

test("S-4（依 §17 規則 2 改寫）：池中已有 v2、v2 的重送暫時失敗時不退回去送 v1；下一輪仍重送手續費最高的 v2", async () => {
  const chain = fakeChain({ strict: true, mine: false, minFee: 10n ** 18n });
  const evs = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  const c = testClock();
  const limits = { waitTimeoutMs: 2_000, bumpAfterSeconds: 60, rebroadcastMs: 0 };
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
  assert.ok(chain.broadcasts.slice(before).every((b) => b.hash !== v1.hash), "did not fall back to the lower-fee version");
  assert.equal(r.pending.hash, v2.hash, "pending points at the highest version");
  assert.ok(rec.versions[1].broadcasts.some((b) => b.result === "retryable"), JSON.stringify(rec.versions[1]));

  // 下一輪：仍重送 v2（已在池中：already known 視為接受）
  c.advance(10_000);
  const before2 = chain.broadcasts.length;
  await run();
  assert.ok(chain.broadcasts.length > before2);
  assert.ok(chain.broadcasts.slice(before2).every((b) => b.hash === v2.hash));
});

// ── 證據檔（FP-1）──────────────────────────────────────────

test("U-7：pendingTx store 寫入失敗（EIO）時不拋錯：在途交易留在 store，這次呼叫回報 pending 與 ioErrors，下一次呼叫接續並結案", async () => {
  const chain = fakeChain({ mine: false, minFee: 10n ** 30n }); // 留在交易池，直到 mineAll()
  const evs = await evidences(2, chain.now);
  const inner = memoryPendingTx();
  let saves = 0;
  // 第一次保存（簽名後、廣播前）成功；廣播之後寫回結果的那一次失敗
  const pendingTx = {
    load: () => inner.load(),
    clear: () => inner.clear(),
    async save(r) {
      if (++saves === 2) throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      return inner.save(r);
    },
  };
  const c = testClock();
  const first = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { waitTimeoutMs: 0 } });
  assert.equal(first.ioErrors, 1, JSON.stringify(first.pending));
  assert.ok(first.items.every((i) => i.action === "pending"), JSON.stringify(first.items));
  assert.equal(chain.broadcasts.length, 1, "the saved version was broadcast");
  const stored = await inner.load();
  assert.equal(stored.versions[0].hash, chain.broadcasts[0].hash, "the broadcast transaction is still recorded");

  chain.mineAll();
  c.advance(1_000);
  const second = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { waitTimeoutMs: 0 } });
  assert.equal(second.applied, 2);
  assert.equal(new Set(chain.broadcasts.map((b) => b.hash)).size, 1, "nothing new was signed");
  assert.equal(await inner.load(), null);
});

/** 第三輪審查之前的 SDK 保存的在途紀錄：沒有 settleBy、版本以 status／sentAt 記錄（從未上鏈） */
async function legacyInflight(evidence) {
  const data = IFACE.encodeFunctionData("postSettlement", [[toSettlementItem(evidence)]]);
  const raw = await gas.signTransaction({ to: VAULT, data, nonce: 0, gasLimit: 300000n, chainId: CHAIN_ID, type: 2, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n });
  return {
    kind: "self-settle-tx",
    from: gas.address,
    chainId: CHAIN_ID,
    to: VAULT,
    data,
    gasLimit: "300000",
    items: [evidence.macaroonId],
    createdAt: 1,
    nonce: 0,
    versions: [{ hash: ethers.keccak256(raw), raw, type: 2, maxFeePerGas: "1000000000", maxPriorityFeePerGas: "100000000", sentAt: 1, status: "accepted" }],
  };
}

test("V-4：舊格式的在途紀錄（沒有 settleBy）由證據算出期限；節點一直拒絕重送、期限已過、兩次都不在交易池時放棄，下一次呼叫送出新的批次", async () => {
  const chain = fakeChain();
  const [expired, fresh] = await evidences(2, chain.now, [8000, 0]); // 第一張的結算期限已過
  const pendingTx = memoryPendingTx();
  await pendingTx.load();
  await pendingTx.save(await legacyInflight(expired));
  const c = testClock();
  chain.rejectBroadcasts(1000, "exceeds block gas limit", null);

  const first = await selfSettle({ wallet: chain.wallet, evidences: [expired, fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep });
  assert.equal(await pendingTx.load(), null, `abandoned: ${JSON.stringify(first.pending)}`);
  assert.ok(first.alerts.some((a) => a.type === "inflight_abandoned" && /deadline has passed/.test(a.reason)), JSON.stringify(first.alerts));

  chain.rejectBroadcasts(0);
  c.advance(1_000);
  const second = await selfSettle({ wallet: chain.wallet, evidences: [expired, fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep });
  assert.equal(second.applied, 1, "the new batch was sent and mined");
  assert.ok(chain.settled.has(fresh.macaroonId.toLowerCase()));
  assert.ok(!chain.settled.has(expired.macaroonId.toLowerCase()), "the abandoned legacy transaction was never mined");
  const old = second.items.find((i) => i.macaroonId === expired.macaroonId);
  assert.equal(old.reason, SKIP.DEADLINE_PASSED);
  assert.equal(old.final, true);
});

test("V-4：舊格式的在途紀錄、證據中沒有它的憑證（期限算不出來）：視為從未被接受並告警，連續被拒達上限後放棄", async () => {
  const chain = fakeChain();
  const [other, fresh] = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  await pendingTx.load();
  await pendingTx.save(await legacyInflight(other));
  const c = testClock();
  chain.rejectBroadcasts(1000, "exceeds block gas limit", null);

  // 每一輪都重送（被拒 5 次只要 5 輪），兩次檢查相隔 5 秒
  const out = await selfSettle({ wallet: chain.wallet, evidences: [fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { rebroadcastMs: 0, absentRecheckMs: 5_000 } });
  assert.ok(out.alerts.some((a) => a.type === "legacy_inflight_without_deadline"), JSON.stringify(out.alerts));
  assert.equal(await pendingTx.load(), null, `abandoned: ${JSON.stringify(out.pending)}`);
  assert.ok(out.alerts.some((a) => a.type === "inflight_abandoned" && /rejected \d+ times/.test(a.reason)), JSON.stringify(out.alerts));
});

// ── 審查第五輪後的第 2、9 項：沒有結算期限的舊格式在途紀錄 ──

/** 被第四輪的 SDK 存回過的舊紀錄：versions 已是新格式，但「被接受」的廣播紀錄沒有 legacy 標記，也沒有 settleBy */
async function savedByRound4(evidence, items) {
  const rec = await legacyInflight(evidence);
  const { status, sentAt, ...v } = rec.versions[0];
  return { ...rec, items: items || rec.items, versions: [{ ...v, signedAt: 1, broadcasts: [{ result: "accepted", count: 1, first: 1, last: 1, error: null }] }] };
}

test("後續第 2 項：被第四輪存回過、沒有 legacy 標記的舊紀錄，期限算不出來時也視為從未被接受，連續被拒後放棄（原本永遠不放棄）", async () => {
  const chain = fakeChain();
  const [other, fresh] = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  await pendingTx.load();
  await pendingTx.save(await savedByRound4(other));
  const c = testClock();
  chain.rejectBroadcasts(1000, "exceeds block gas limit", null);

  const out = await selfSettle({ wallet: chain.wallet, evidences: [fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { rebroadcastMs: 0, absentRecheckMs: 5_000 } });
  assert.ok(out.alerts.some((a) => a.type === "legacy_inflight_without_deadline"), JSON.stringify(out.alerts));
  assert.equal(await pendingTx.load(), null, `abandoned: ${JSON.stringify(out.pending)}`);
  assert.ok(out.alerts.some((a) => a.type === "inflight_abandoned" && /rejected \d+ times/.test(a.reason)), JSON.stringify(out.alerts));
});

test("後續第 9 項：舊紀錄中最早到期的憑證不在這次的證據裡時，由 expiresAtOf 補上，期限以它為準（原本只用找得到的、算得偏晚）", async () => {
  const chain = fakeChain();
  const [expired, fresh] = await evidences(2, chain.now, [8000, 0]); // expired 的結算期限已過，fresh 的還很遠
  const pendingTx = memoryPendingTx();
  await pendingTx.load();
  await pendingTx.save({ ...(await legacyInflight(expired)), items: [expired.macaroonId, fresh.macaroonId] });
  const c = testClock();
  chain.rejectBroadcasts(1000, "exceeds block gas limit", null);
  const expiresAtOf = async (id) => (id.toLowerCase() === expired.macaroonId.toLowerCase() ? expired.authorization.expiresAt : null);

  // 這次只帶 fresh 的證據（例如 autoSettle 只認領到它）
  const out = await selfSettle({ wallet: chain.wallet, evidences: [fresh], pendingTx, expiresAtOf, nowMs: c.nowMs, sleep: c.sleep });
  assert.ok(!out.alerts.some((a) => a.type === "legacy_inflight_without_deadline"), "every item's expiry is known");
  assert.equal(await pendingTx.load(), null, `abandoned: ${JSON.stringify(out.pending)}`);
  assert.ok(out.alerts.some((a) => a.type === "inflight_abandoned" && /deadline has passed/.test(a.reason)), JSON.stringify(out.alerts));
});

test("後續第 9 項：舊紀錄中有憑證的到期時間查不到時，不用找得到的那些算期限（可能偏晚），改為視為從未被接受並告警", async () => {
  const chain = fakeChain();
  const [a, fresh] = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  await pendingTx.load();
  await pendingTx.save({ ...(await legacyInflight(a)), items: [a.macaroonId, fresh.macaroonId] });
  const c = testClock();
  chain.rejectBroadcasts(1000, "exceeds block gas limit", null);

  const out = await selfSettle({ wallet: chain.wallet, evidences: [fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { rebroadcastMs: 0, absentRecheckMs: 5_000 } });
  const alert = out.alerts.find((x) => x.type === "legacy_inflight_without_deadline");
  assert.ok(alert, JSON.stringify(out.alerts));
  assert.equal(alert.missing, 1);
  assert.equal(await pendingTx.load(), null, "treated as never accepted: abandoned after repeated rejections");
});

test("後續第 2 項：寫入衝突後重新讀到的舊紀錄同樣補期限或視為從未被接受（原本重新讀取時又回到沒有期限、被接受的狀態）", async () => {
  const chain = fakeChain();
  const [other, fresh] = await evidences(2, chain.now);
  const inner = memoryPendingTx();
  await inner.load();
  await inner.save(await legacyInflight(other));
  // 第一次寫入時，另一個行程剛好改動過紀錄
  let tripped = false;
  const pendingTx = {
    load: () => inner.load(),
    clear: () => inner.clear(),
    async save(r) {
      if (!tripped) {
        tripped = true;
        throw Object.assign(new Error("the in-flight record was modified by another writer"), { code: "STORE_CONFLICT" });
      }
      return inner.save(r);
    },
  };
  const c = testClock();
  chain.rejectBroadcasts(1000, "exceeds block gas limit", null);

  const out = await selfSettle({ wallet: chain.wallet, evidences: [fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { rebroadcastMs: 0, absentRecheckMs: 5_000 } });
  assert.ok(tripped, "the conflict happened");
  assert.equal(await inner.load(), null, `abandoned after the reload: ${JSON.stringify(out.pending)}`);
});

test("審查後：期限補不上的舊紀錄只處理一次；之後被節點接受的紀錄在下一次呼叫仍保留（原本每次讀取都移除）", async () => {
  const chain = fakeChain({ mine: false, minFee: 10n ** 30n }) // 留在交易池、不上鏈;
  const [other, fresh] = await evidences(2, chain.now);
  const pendingTx = memoryPendingTx();
  await pendingTx.load();
  await pendingTx.save(await legacyInflight(other));
  const c = testClock();
  const run = () => selfSettle({ wallet: chain.wallet, evidences: [fresh], pendingTx, nowMs: c.nowMs, sleep: c.sleep, limits: { rebroadcastMs: 0, waitTimeoutMs: 2_000 } });

  const first = await run();
  assert.ok(first.alerts.some((a) => a.type === "legacy_inflight_without_deadline"));
  const afterFirst = await pendingTx.load();
  assert.equal(afterFirst.legacyChecked, true);
  assert.ok(afterFirst.versions.some((v) => (v.broadcasts || []).some((b) => b.result === "accepted" || b.result === "known")), "the rebroadcast was accepted and recorded");

  c.advance(1_000);
  const second = await run();
  assert.ok(!second.alerts.some((a) => a.type === "legacy_inflight_without_deadline"), "not handled again");
  const afterSecond = await pendingTx.load();
  assert.ok(afterSecond.versions.some((v) => (v.broadcasts || []).some((b) => b.result === "accepted" || b.result === "known")), "the acceptance is kept");
});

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
