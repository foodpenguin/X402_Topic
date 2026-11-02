// test/unit/io-error-alerts.test.js
// 簽名或保存在途紀錄失敗時要有告警（第五輪審查 V-9）。第四輪審查 U-7 之後 txrunner 不再拋出這類錯誤，改為回傳 ioErrors；
// Gasless 代送原本沒有讀取它，PostgreSQL 寫入失敗時沒有任何訊號。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const txpool = require("../../sdk/common/txpool");
const { _test } = require("../../src/workers/gaslessRelayer");

const G = 1_000_000_000n;

test("V-9 Gasless 代送：寫回 RelayRequest 失敗（EIO）時發出告警並附原因，交易保持在途", async () => {
  const relayer = ethers.Wallet.createRandom();
  const raw = await relayer.signTransaction({ to: ethers.ZeroAddress, data: "0x", nonce: 7, gasLimit: 100000n, chainId: 84532, type: 2, maxFeePerGas: G, maxPriorityFeePerGas: G / 10n });
  const hash = ethers.keccak256(raw);
  const r = {
    id: "relay-1",
    kind: "DEPOSIT",
    status: "SENT",
    txHash: hash,
    rawTx: raw,
    txNonce: 7,
    txRev: 0,
    validBefore: 2_000_000_000n,
    sentAt: new Date(1_000),
    createdAt: new Date(1_000),
    txState: txpool.newRecord({ nonce: 7, hash, raw, fees: { type: 2, maxFeePerGas: G, maxPriorityFeePerGas: G / 10n }, signedAt: 1_000, settleBy: 2_000_000_000 }),
  };
  const prisma = {
    relayRequest: {
      updateMany: async () => {
        throw Object.assign(new Error("EIO: could not write to the database"), { code: "EIO" });
      },
      findUnique: async () => r,
    },
  };
  const provider = {
    getTransactionCount: async () => 7,
    getTransactionReceipt: async () => null,
    getTransaction: async () => null,
    broadcastTransaction: async () => ({}),
  };
  const lines = [];
  const orig = console.error;
  console.error = (l) => lines.push(String(l));
  let res;
  try {
    res = await _test.judgeSent(prisma, r, provider, relayer.address, { head: { timestamp: 1_900_000_000 } });
  } finally {
    console.error = orig;
  }
  assert.equal(res.outcome, "pending");
  assert.equal(res.reason, "save-failed");
  assert.ok(res.ioErrors >= 1);
  const alert = lines.map((l) => JSON.parse(l)).find((e) => e.level === "alert" && /could not sign or save/.test(e.msg));
  assert.ok(alert, lines.join("\n"));
  assert.equal(alert.reason, "save-failed");
  assert.match(alert.error, /EIO/);
  assert.equal(alert.id, "relay-1");
});
