// test/unit/provider-settle-script.test.js
// scripts/provider-settle.js 的重試迴圈（審查 R-7）：每輪之間有間隔（5 秒起、加倍到 60 秒），
// 連續的 RPC 錯誤超過上限就以非零狀態結束，不在等待期間密集呼叫 RPC。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
const { settleUntilDone } = require("../../scripts/provider-settle");

const rpcDown = () => ({ items: [{ macaroonId: "0x01", action: "skip", reason: "rpc unavailable; retry later (connection reset)" }], txs: [], rejected: [], pending: null, posted: 0, applied: 0 });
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
