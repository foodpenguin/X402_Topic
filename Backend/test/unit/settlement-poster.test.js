// test/unit/settlement-poster.test.js
// Gateway 結算交易的提高手續費與重送（審查 R-3）。單元測試：節點與資料庫以替身代替。
//   - 新版本的 maxFee 與 tip 都必須至少比前一版高 10%（節點替換交易的最低要求）；被上限截住做不到時不建立新版本並發出 alert
//   - 重送用最後一個被節點接受的版本；節點以 REPLACEMENT_UNDERPRICED 拒絕的版本記錄下來，不再重送它
// R-6（判定為 DROPPED 前再查一次收據）以真的 anvil 與 RPC 代理驗證：test/integration/e04-unknown-broadcast.test.js。

"use strict";

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
const { config } = require("../../src/core/config");
const chain = require("../../src/chain");
const signer = require("../../src/signer");
const poster = require("../../src/workers/settlementPoster");

const GWEI = 1_000_000_000n;
const sender = ethers.Wallet.createRandom();
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "b2");
const show = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** 節點的替身：交易池以 nonce 為鍵；同一筆回 already known；替換交易兩個手續費都要至少 +replacePct% */
function fakeNode({ market = { maxFeePerGas: 1n * GWEI, maxPriorityFeePerGas: GWEI / 10n }, replacePct = 10n } = {}) {
  const pool = new Map();
  const broadcasts = [];
  const failHashes = new Map();
  return {
    pool,
    broadcasts,
    market,
    /** 這筆交易接下來 n 次廣播以逾時失敗（沒有得到節點的判斷） */
    failHash(hash, n) {
      failHashes.set(hash, n);
    },
    async getFeeData() {
      return { ...this.market, gasPrice: this.market.maxFeePerGas };
    },
    async getTransactionReceipt() {
      return null;
    },
    async getTransactionCount() {
      return 7; // 這筆交易的 nonce 尚未被用掉
    },
    async broadcastTransaction(raw) {
      const tx = ethers.Transaction.from(raw);
      const entry = { hash: tx.hash, maxFeePerGas: tx.maxFeePerGas, tip: tx.maxPriorityFeePerGas };
      broadcasts.push(entry);
      if ((failHashes.get(tx.hash) || 0) > 0) {
        failHashes.set(tx.hash, failHashes.get(tx.hash) - 1);
        entry.result = "timeout";
        throw Object.assign(new Error("request timeout"), { code: "TIMEOUT" });
      }
      const old = pool.get(tx.nonce);
      if (old && old.hash === tx.hash) {
        entry.result = "known";
        throw new Error("already known");
      }
      const min = (v) => (BigInt(v) * (100n + replacePct) + 99n) / 100n;
      if (old && (tx.maxFeePerGas < min(old.maxFeePerGas) || tx.maxPriorityFeePerGas < min(old.maxPriorityFeePerGas))) {
        entry.result = "underpriced";
        throw Object.assign(new Error("replacement transaction underpriced"), { code: "REPLACEMENT_UNDERPRICED" });
      }
      entry.result = "accepted";
      pool.set(tx.nonce, tx);
      return { hash: tx.hash };
    },
  };
}

async function signVersion(maxFee, tip) {
  const rawTx = await sender.signTransaction({ type: 2, chainId: config.chain.chainId, nonce: 7, to: VAULT, data: "0x1234", gasLimit: 500000n, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip });
  return { txHash: ethers.keccak256(rawTx), rawTx };
}

/** 資料庫的替身：只有 settlementTx 一列（updatedAt 比較後寫入） */
function fakePrisma(row) {
  const writes = [];
  return {
    writes,
    row,
    settlementTx: {
      async findUnique() {
        return { ...row };
      },
      async update({ data }) {
        Object.assign(row, data, { updatedAt: new Date(row.updatedAt.getTime() + 1) });
        writes.push(data);
        return { ...row };
      },
      async updateMany({ where, data }) {
        if (where.updatedAt && where.updatedAt.getTime() !== row.updatedAt.getTime()) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date(row.updatedAt.getTime() + 1) });
        writes.push(data);
        return { count: 1 };
      },
    },
  };
}

const saved = {};
let logs;
beforeEach(() => {
  saved.getProvider = chain.getProvider;
  saved.getSender = signer.getSender;
  saved.settlement = { ...config.settlement };
  saved.error = console.error;
  saved.log = console.log;
  logs = [];
  console.error = (line) => logs.push(String(line));
  console.log = (line) => logs.push(String(line));
  signer.getSender = () => sender;
  Object.assign(config.settlement, { feeBumpPercent: 20, maxFeeMultiplier: 2, feeBumpAfterMs: 0, txTimeoutMs: 0 });
});
afterEach(() => {
  chain.getProvider = saved.getProvider;
  signer.getSender = saved.getSender;
  Object.assign(config.settlement, saved.settlement);
  console.error = saved.error;
  console.log = saved.log;
});

test("R-3（Gateway）：接近上限時新版本只比前一版高 8% → 不建立新版本、發出 alert，重送前一版", async () => {
  const node = fakeNode();
  chain.getProvider = () => node;
  const v1 = await signVersion(1n * GWEI, GWEI / 10n);
  const v2 = await signVersion(1_850_000_000n, 185_000_000n); // 先前跟上行情的版本
  await node.broadcastTransaction(v1.rawTx);
  await node.broadcastTransaction(v2.rawTx);
  node.broadcasts.length = 0;
  node.market = { maxFeePerGas: 1_850_000_000n, maxPriorityFeePerGas: 185_000_000n };
  const old = new Date(Date.now() - 3_600_000);
  const row = {
    id: 1,
    status: "SENDING",
    txHash: v1.txHash,
    rawTx: v1.rawTx,
    txNonce: 7,
    fromAddress: sender.address,
    createdAt: old,
    sentAt: old,
    updatedAt: old,
    replacements: [{ ...v2, signedAt: old.toISOString(), maxFeePerGas: "1850000000" }],
  };
  const prisma = fakePrisma(row);
  const outcome = await poster.reconcileTx(prisma, { ...row });
  assert.equal(outcome, "pending");
  assert.equal(row.replacements.length, 1, "no version below +10% was created");
  assert.ok(node.broadcasts.every((b) => b.result !== "underpriced"), show(node.broadcasts));
  assert.ok(logs.some((l) => /"level":"alert"/.test(l) && /fee cap/.test(l)), logs.join("\n"));
  assert.equal(node.broadcasts[node.broadcasts.length - 1].hash, v2.txHash, "rebroadcast the last accepted version");
});

test("R-3（Gateway）：節點以 REPLACEMENT_UNDERPRICED 拒絕時記下該版本並發出 alert；之後的重送改用先前被接受的版本", async () => {
  const node = fakeNode({ replacePct: 25n }); // 這個節點要求替換交易至少 +25%
  chain.getProvider = () => node;
  const v1 = await signVersion(1n * GWEI, GWEI / 10n);
  await node.broadcastTransaction(v1.rawTx);
  node.broadcasts.length = 0;
  const old = new Date(Date.now() - 3_600_000);
  const row = { id: 2, status: "SENDING", txHash: v1.txHash, rawTx: v1.rawTx, txNonce: 7, fromAddress: sender.address, createdAt: old, sentAt: old, updatedAt: old, replacements: [] };
  const prisma = fakePrisma(row);

  // 第一輪：提高 20% → 被拒
  await poster.reconcileTx(prisma, { ...row });
  assert.equal(row.replacements.length, 1);
  assert.equal(row.replacements[0].status, "underpriced");
  assert.ok(logs.some((l) => /"level":"alert"/.test(l) && /underpriced/.test(l)), logs.join("\n"));

  // 下一輪（還沒到再提高的時間）：重送跳過被拒的版本，送先前被接受的原始交易
  config.settlement.feeBumpAfterMs = 24 * 3_600_000; // 與一小時前的簽名時間保持明確的距離
  node.broadcasts.length = 0;
  row.sentAt = old; // 過了重送的間隔（SETTLEMENT_TX_TIMEOUT_MS）
  await poster.reconcileTx(prisma, { ...row });
  assert.ok(node.broadcasts.length >= 1);
  assert.ok(node.broadcasts.every((b) => b.hash === v1.txHash), show(node.broadcasts));
});

// ── 第二輪審查 S-4、S-5 ─────────────────────────────────────

test("S-4（Gateway）：池中已有 v2、v2 的重送暫時失敗時不退回去送 v1；v1 不會因 underpriced 被永久排除，下一輪仍重送 v2", async () => {
  const node = fakeNode();
  chain.getProvider = () => node;
  config.settlement.feeBumpAfterMs = 24 * 3_600_000; // 這兩輪不提高手續費，只重送（與一小時前的簽名時間保持明確的距離）
  const v0 = await signVersion(1n * GWEI, GWEI / 10n);
  const v1 = await signVersion(1_200_000_000n, 120_000_000n);
  const v2 = await signVersion(1_440_000_000n, 144_000_000n);
  await node.broadcastTransaction(v0.rawTx);
  await node.broadcastTransaction(v1.rawTx);
  await node.broadcastTransaction(v2.rawTx); // 池中是 v2
  node.broadcasts.length = 0;
  const old = new Date(Date.now() - 3_600_000);
  const row = {
    id: 3,
    status: "SENDING",
    txHash: v0.txHash,
    rawTx: v0.rawTx,
    txNonce: 7,
    fromAddress: sender.address,
    createdAt: old,
    sentAt: old,
    updatedAt: old,
    replacements: [
      { ...v1, signedAt: old.toISOString(), maxFeePerGas: "1200000000" },
      { ...v2, signedAt: old.toISOString(), maxFeePerGas: "1440000000" },
    ],
  };
  const prisma = fakePrisma(row);
  node.failHash(v2.txHash, 1);
  await poster.reconcileTx(prisma, { ...row });
  assert.ok(row.replacements.every((r) => r.status !== "underpriced"), show(row.replacements.map((r) => r.status)));
  assert.ok(node.broadcasts.every((b) => b.hash === v2.txHash), "did not fall back to a lower-fee version: " + show(node.broadcasts));

  node.broadcasts.length = 0;
  row.sentAt = old; // 過了重送的間隔（SETTLEMENT_TX_TIMEOUT_MS）
  await poster.reconcileTx(prisma, { ...row });
  assert.ok(node.broadcasts.length >= 1, "rebroadcast happened");
  assert.equal(node.broadcasts[0].hash, v2.txHash, "the next round rebroadcasts v2");
});

test("S-5（Gateway）：替換被以 underpriced 拒絕時，這一輪實際重送先前被接受的版本；被拒的版本不是下一次提高的基準，也不會讓下一次提高再等一輪", async () => {
  const node = fakeNode({ replacePct: 25n }); // 這個節點要求替換交易至少 +25%
  chain.getProvider = () => node;
  config.settlement.feeBumpAfterMs = 10 * 60_000;
  const v1 = await signVersion(1n * GWEI, GWEI / 10n);
  await node.broadcastTransaction(v1.rawTx);
  node.broadcasts.length = 0;
  const old = new Date(Date.now() - 3_600_000);
  const row = { id: 4, status: "SENDING", txHash: v1.txHash, rawTx: v1.rawTx, txNonce: 7, fromAddress: sender.address, createdAt: old, sentAt: old, updatedAt: old, replacements: [] };
  const prisma = fakePrisma(row);

  // 第一輪：+20% 被拒 → 這一輪仍重送 v1（日誌寫的就是實際做的事）
  await poster.reconcileTx(prisma, { ...row });
  assert.equal(row.replacements.length, 1);
  assert.equal(row.replacements[0].status, "underpriced");
  const afterBump = node.broadcasts.slice(node.broadcasts.findIndex((b) => b.result === "underpriced") + 1);
  assert.ok(afterBump.some((b) => b.hash === v1.txHash), "v1 was rebroadcast in the same round: " + show(node.broadcasts));

  // 緊接著的下一輪：行情漲到 1.3 gwei。計時與基準都以 v1（一小時前簽的）為準，不必再等 10 分鐘；新版本由 v1 計算（1.3，不是 1.2 × 1.2）
  node.market = { maxFeePerGas: 1_300_000_000n, maxPriorityFeePerGas: 130_000_000n };
  await poster.reconcileTx(prisma, { ...row });
  assert.equal(row.replacements.length, 2, "bumped again without waiting another feeBumpAfterMs");
  const v3 = row.replacements[1];
  assert.equal(v3.maxFeePerGas, "1300000000");
  assert.notEqual(v3.status, "underpriced");
  assert.equal(node.pool.get(7).hash, v3.txHash, "the node accepted it");
});

