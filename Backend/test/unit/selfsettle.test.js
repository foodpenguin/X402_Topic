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
 */
function fakeChain({ now = 1_800_000_000n, maxItems = 10, mine = true, minFee = 0n } = {}) {
  const settled = new Set();
  const receipts = new Map();
  const pool = new Map(); // nonce → tx
  const broadcasts = [];
  let confirmed = 0; // 已上鏈的 nonce 數
  let feeNow = 1_000_000_000n;
  const chain = {
    settled,
    broadcasts,
    pool,
    setFee(v) {
      feeNow = v;
    },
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
      broadcasts.push({ hash: tx.hash, nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, bytes: (tx.data.length - 2) / 2, items: IFACE.decodeFunctionData("postSettlement", tx.data)[0].length });
      if (tx.nonce < confirmed) throw Object.assign(new Error("nonce too low"), { code: "NONCE_EXPIRED" });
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

  // 第二次（還沒到提高手續費的時間）：只查收據、不重簽，也不送新的批次
  const r2 = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs, sleep, limits });
  assert.ok(r2.pending);
  assert.equal(chain.broadcasts.length, 1);

  // 時間過了 bumpAfterSeconds：以同一個 nonce、至少 +20% 的手續費重簽；行情 2 gwei 以上 → 上鏈
  clock += 120_000;
  chain.setFee(2_000_000_000n);
  const r3 = await selfSettle({ wallet: chain.wallet, evidences: evs, pendingTx, nowMs, sleep, limits });
  assert.equal(r3.pending, null, JSON.stringify(r3.pending));
  const [first, bump] = chain.broadcasts;
  assert.equal(bump.nonce, first.nonce, "the replacement uses the same nonce");
  assert.ok(bump.maxFeePerGas >= (first.maxFeePerGas * 120n) / 100n, "at least +20%");
  assert.equal(chain.settled.size, 8, "the bumped batch and then the second batch were mined");
  assert.equal(r3.applied, 8);
  assert.equal(chain.broadcasts.length, 3, "first, its replacement, then the second batch; nothing sent twice");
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
