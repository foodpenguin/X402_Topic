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
  return {
    pool,
    broadcasts,
    market,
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
  config.settlement.feeBumpAfterMs = 3_600_000;
  node.broadcasts.length = 0;
  await poster.reconcileTx(prisma, { ...row });
  assert.ok(node.broadcasts.length >= 1);
  assert.ok(node.broadcasts.every((b) => b.hash === v1.txHash), show(node.broadcasts));
});
