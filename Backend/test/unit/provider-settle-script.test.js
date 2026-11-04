// test/unit/provider-settle-script.test.js
// scripts/provider-settle.js 的重試迴圈（審查 R-7）：每輪之間有間隔（5 秒起、加倍到 60 秒），
// 連續的 RPC 錯誤超過上限就以非零狀態結束，不在等待期間密集呼叫 RPC。
// 第三輪審查 T-2：只有每張憑證都有最終結果（已在鏈上結算、沒有可結算的金額、期限已過）才以 0 結束；被放棄的在途交易下一輪重新預檢。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
const { settleUntilDone, exitCodeOf } = require("../../scripts/provider-settle");

const rpcDown = () => ({ items: [{ macaroonId: "0x01", action: "skip", reason: "rpc unavailable; retry later (connection reset)" }], txs: [], rejected: [], pending: null, posted: 0, applied: 0, rpcErrors: 1 });
const inFlight = () => ({ items: [{ macaroonId: "0x01", action: "pending", reason: "transaction in flight" }], txs: [], rejected: [], pending: { hash: "0xaa", items: ["0x01"] }, posted: 0, applied: 0 });

test("R-7：每輪之間有間隔，由 5 秒起加倍到 60 秒", async () => {
  let clock = 0;
  const delays = [];
  const r = await settleUntilDone({
    run: async () => inFlight(),
    sleep: async (ms) => {
      delays.push(ms);
      clock += ms;
    },
    nowMs: () => clock,
    maxWaitMs: 5 * 60_000,
  });
  assert.deepEqual(delays.slice(0, 6), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.ok(delays.every((d) => d >= 5_000 && d <= 60_000));
  assert.ok(r.rounds <= 10, `only ${r.rounds} rounds in 5 minutes`);
  assert.equal(r.reason, "timeout");
});

test("R-7：連續的 RPC 錯誤超過上限就停止並回報失敗；有進展時重新計數", async () => {
  let clock = 0;
  let calls = 0;
  const sleep = async (ms) => {
    clock += ms;
  };
  const r = await settleUntilDone({ run: async () => (calls++, rpcDown()), sleep, nowMs: () => clock, maxWaitMs: 30 * 60_000, maxRpcErrors: 4 });
  assert.equal(calls, 4, "stopped after four consecutive rpc errors");
  assert.equal(r.reason, "rpc-errors");
  assert.equal(r.ok, false);

  // selfSettle 本身拋錯（例如 RPC 斷線）也算一次 RPC 錯誤，而不是讓迴圈立刻重試
  calls = 0;
  const r2 = await settleUntilDone({
    run: async () => {
      calls++;
      throw new Error("connect ECONNREFUSED");
    },
    sleep,
    nowMs: () => clock,
    maxWaitMs: 30 * 60_000,
    maxRpcErrors: 3,
  });
  assert.equal(calls, 3);
  assert.equal(r2.reason, "rpc-errors");
});

// ── 第二輪審查 S-6、S-7 ─────────────────────────────────────

const { ethers } = require("ethers");
const { selfSettle, memoryPendingTx } = require("../../sdk/provider/settle");

const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "c3");
const netDown = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8545"), { code: "NETWORK_ERROR" });
/** RPC 完全斷線的錢包：只有已快取的 chainId 讀得到（ethers 的 provider 偵測過網路後會快取） */
function downWallet(chainId = 84532) {
  const signer = ethers.Wallet.createRandom();
  const provider = {
    getNetwork: async () => ({ chainId: BigInt(chainId) }),
    getBlock: async () => Promise.reject(netDown()),
    getFeeData: async () => Promise.reject(netDown()),
    getTransactionCount: async () => Promise.reject(netDown()),
    getTransactionReceipt: async () => Promise.reject(netDown()),
    broadcastTransaction: async () => Promise.reject(netDown()),
  };
  return { provider, getAddress: async () => signer.address, signTransaction: (tx) => signer.signTransaction(tx), call: async () => Promise.reject(netDown()), estimateGas: async () => Promise.reject(netDown()), signer };
}
const evidence = (chainId) => ({ version: "x402-evidence-v3", chainId, vault: VAULT, macaroonId: ethers.id("m"), authorization: { expiresAt: "1800000000" }, report: { actualAmount: "1" } });

test("S-6：證據與設定的錯誤（鏈不符）立即以非零結束並顯示原始訊息，不當成 RPC 錯誤重試", async () => {
  const wallet = downWallet(84532);
  const sleeps = [];
  const r = await settleUntilDone({
    run: () => selfSettle({ wallet, evidences: [evidence(1)] }),
    sleep: async (ms) => void sleeps.push(ms),
    nowMs: () => 0,
    maxWaitMs: 30 * 60_000,
    maxRpcErrors: 5,
  });
  assert.equal(r.rounds, 1, "no retry");
  assert.deepEqual(sleeps, []);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "invalid-evidence");
  assert.match(r.error, /evidence is for chain 1, RPC is chain 84532/);
});

test("S-7：交易在途而 RPC 完全斷線時，selfSettle 回報這一輪的 RPC 錯誤次數，腳本在 --max-rpc-errors 輪內結束", async () => {
  const wallet = downWallet(84532);
  // 上一次留下的在途交易
  const pendingTx = memoryPendingTx();
  const raw = await wallet.signTransaction({ to: VAULT, data: "0x", nonce: 3, gasLimit: 100000n, chainId: 84532, type: 2, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
  await pendingTx.save({ kind: "self-settle-tx", from: await wallet.getAddress(), chainId: 84532, nonce: 3, to: VAULT, data: "0x", gasLimit: "100000", items: [ethers.id("m")], versions: [{ hash: ethers.keccak256(raw), raw, type: 2, maxFeePerGas: "1", maxPriorityFeePerGas: "1", gasPrice: null, sentAt: 0, status: "accepted" }], createdAt: 0 });
  let clock = 0;
  const outs = [];
  const r = await settleUntilDone({
    run: async () => {
      const o = await selfSettle({ wallet, evidences: [evidence(84532)], pendingTx, nowMs: () => clock, sleep: async (ms) => void (clock += ms), limits: { waitTimeoutMs: 1_000 } });
      outs.push(o);
      return o;
    },
    sleep: async (ms) => void (clock += ms),
    nowMs: () => clock,
    maxWaitMs: 30 * 60_000,
    maxRpcErrors: 3,
  });
  assert.ok(outs[0].pending, "the transaction is still in flight");
  assert.ok(outs[0].rpcErrors > 0, "the round reports its rpc errors");
  assert.equal(r.reason, "rpc-errors");
  assert.equal(r.rounds, 3);
  assert.equal(r.ok, false);
});

// ── 第三輪審查 T-2 ─────────────────────────────────────────

const abandonedRound = () => ({
  items: [{ macaroonId: "0x01", action: "skip", reason: "in-flight transaction abandoned (rejected 5 times in a row by the node); will re-check next round", final: false }],
  txs: [],
  rejected: [],
  pending: null,
  posted: 0,
  applied: 0,
  rpcErrors: 0,
  alerts: [{ type: "inflight_abandoned" }],
});
const settledRound = () => ({
  items: [{ macaroonId: "0x01", action: "post", reason: null, applied: true, final: true, tx: "0xbb" }],
  txs: [{ hash: "0xbb", items: ["0x01"], applied: 1, rejected: [], status: 1 }],
  rejected: [],
  pending: null,
  posted: 1,
  applied: 1,
  rpcErrors: 0,
});

test("T-2：在途交易被放棄後不結束：項目下一輪重新預檢，全部都有最終結果才以 0 結束", async () => {
  let clock = 0;
  let calls = 0;
  const r = await settleUntilDone({
    run: async () => (++calls === 1 ? abandonedRound() : settledRound()),
    sleep: async (ms) => void (clock += ms),
    nowMs: () => clock,
    maxWaitMs: 30 * 60_000,
  });
  assert.equal(calls, 2, "the abandoned items were re-checked in the next round");
  assert.equal(r.reason, "done");
  assert.equal(r.ok, true);
  assert.equal(exitCodeOf(r), 0);
  assert.equal(r.all.txs.length, 1);
});

test("T-2：等待超過上限仍有憑證沒有最終結果（被放棄、被取代、等待附署期限…）→ 非零結束（3）", async () => {
  let clock = 0;
  const rounds = [
    abandonedRound,
    () => ({ ...abandonedRound(), items: [{ macaroonId: "0x01", action: "skip", reason: "nonce was used by another transaction; will re-check next round", final: false }] }),
    () => ({ ...abandonedRound(), items: [{ macaroonId: "0x01", action: "skip", reason: "needs Gateway settlement attestation until 1800007200 (now 1800000000); retry after that", final: false }] }),
  ];
  let i = 0;
  const r = await settleUntilDone({ run: async () => rounds[Math.min(i++, rounds.length - 1)](), sleep: async (ms) => void (clock += ms), nowMs: () => clock, maxWaitMs: 2 * 60_000 });
  assert.ok(r.rounds >= 3);
  assert.equal(r.reason, "timeout");
  assert.equal(r.ok, false);
  assert.equal(exitCodeOf(r), 3);
});

test("T-2：結束狀態——全部最終 0；證據或其他錯誤 1；等待超過上限 3；連續 RPC 錯誤 4；--dry-run 0", () => {
  const out = settledRound();
  assert.equal(exitCodeOf({ out, reason: "done" }), 0);
  assert.equal(exitCodeOf({ out: null, reason: "invalid-evidence" }), 1);
  assert.equal(exitCodeOf({ out, reason: "error" }), 1);
  assert.equal(exitCodeOf({ out, reason: "timeout" }), 3);
  assert.equal(exitCodeOf({ out, reason: "rpc-errors" }), 4);
  assert.equal(exitCodeOf({ out, reason: "done" }, { dryRun: true }), 0);
});
