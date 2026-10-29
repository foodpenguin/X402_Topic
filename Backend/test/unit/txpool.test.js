// test/unit/txpool.test.js
// 廣播結果的分類與替換交易的規則（sdk/common/txpool.js）：Gateway 的結算代送與供應商 SDK 共用同一份（第二輪審查 S-9）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const txpool = require("../../sdk/common/txpool");

const err = (message, code, rpcMessage) => Object.assign(new Error(message), code ? { code } : {}, rpcMessage ? { info: { error: { message: rpcMessage } } } : {});

test("S-9：節點的回應分類——可重試（沒有得到判斷）與明確拒絕分開；餘額不足單獨一類", () => {
  const c = txpool.classifyBroadcastError;
  assert.equal(c(err("replacement transaction underpriced", "REPLACEMENT_UNDERPRICED")), "underpriced");
  assert.equal(c(err("could not coalesce error", "UNKNOWN_ERROR", "already known")), "known");
  assert.equal(c(err("nonce has already been used", "NONCE_EXPIRED")), "nonce-used");
  assert.equal(c(err("insufficient funds for intrinsic transaction cost", "INSUFFICIENT_FUNDS")), "insufficient-funds");
  for (const e of [
    err("connection reset", "NETWORK_ERROR"),
    err("request timeout", "TIMEOUT"),
    err("server response 429 Too Many Requests", "SERVER_ERROR"),
    err("connect ECONNREFUSED 127.0.0.1:8545"),
    err("could not coalesce error", "UNKNOWN_ERROR", "rate limit exceeded"),
  ]) {
    assert.equal(c(e), "retryable", e.message);
  }
  assert.equal(c(err("could not coalesce error", "UNKNOWN_ERROR", "invalid sender")), "rejected");
  assert.equal(c(err("transaction type not supported")), "rejected");
});

test("S-9：broadcast 的回傳與拋出；替換交易兩個手續費都要至少 +10%", async () => {
  const ok = { broadcastTransaction: async () => ({}) };
  assert.equal(await txpool.broadcast(ok, "0x"), "accepted");
  const known = { broadcastTransaction: async () => Promise.reject(err("already known")) };
  assert.equal(await txpool.broadcast(known, "0x"), "accepted");
  const funds = { broadcastTransaction: async () => Promise.reject(err("insufficient funds", "INSUFFICIENT_FUNDS")) };
  await assert.rejects(() => txpool.broadcast(funds, "0x"), (e) => e.txpool === "insufficient-funds");

  const base = { type: 2, maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n };
  assert.deepEqual(txpool.replacementFees(base, {}, { bumpPct: 20, cap: 5000n }), { type: 2, maxFeePerGas: 1200n, maxPriorityFeePerGas: 120n });
  assert.equal(txpool.replacementFees(base, {}, { bumpPct: 20, cap: 1050n }), null, "capped below +10%");
  assert.equal(txpool.minReplacement(1000n), 1100n);
  // 被拒的版本不作為基準
  const vs = [{ id: 1 }, { id: 2, rejected: true }];
  assert.equal(txpool.liveVersion(vs, (v) => !!v.rejected).id, 1);
});

test("S-9：Gateway 與 SDK 都使用共用的規則，沒有各自的一份", () => {
  const root = path.join(__dirname, "..", "..");
  const poster = fs.readFileSync(path.join(root, "src", "workers", "settlementPoster.js"), "utf8");
  const settle = fs.readFileSync(path.join(root, "sdk", "provider", "settle.js"), "utf8");
  for (const [name, src] of [["settlementPoster.js", poster], ["settle.js", settle]]) {
    assert.match(src, /require\("\.\.\/\.\.\/sdk\/common\/txpool"\)|require\("\.\.\/common\/txpool"\)/, `${name} uses sdk/common/txpool`);
    assert.doesNotMatch(src, /replacement transaction underpriced|MIN_REPLACEMENT_PCT\s*=/, `${name} has no rule of its own`);
  }
});
