// test/unit/indexer-handlers.test.js
// Indexer 的事件處理表必須涵蓋所監看合約 ABI 中的每一個事件。
// 沒有處理方式的事件會被當成永久錯誤寫入死信，並以帳戶 '*' 標示缺口，讓所有帳戶的資金操作停止。
// 合約新增事件（例如 FIX_PLAN C-1／C-3 的 ExitChallengeRecorded、ChallengeReleased、EquivocationCompensated）時，
// 這個測試會在重新產生 ABI 後失敗，提醒同時補上處理方式。

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
const abis = require("../../src/chain/abis");
const { _handlerTable } = require("../../src/indexer/handlers");

const WATCHED = {
  vault: abis.VAULT_ABI,
  registry: abis.REGISTRY_ABI,
  dispute: abis.DISPUTE_ABI,
  exitManager: abis.EXIT_MANAGER_ABI,
  solver: abis.SOLVER_ABI,
};

test("Indexer：每個監看合約的每個事件都有處理方式（或明確列為不需處理）", () => {
  const { HANDLERS, COMMON, IGNORED } = _handlerTable;
  const missing = [];
  for (const [contract, abi] of Object.entries(WATCHED)) {
    for (const e of abi.filter((x) => x.type === "event")) {
      const handled = typeof HANDLERS[contract]?.[e.name] === "function" || typeof COMMON[e.name] === "function" || IGNORED.has(e.name);
      if (!handled) missing.push(`${contract}.${e.name}`);
    }
  }
  assert.deepEqual(missing, [], `events without a handler: ${missing.join(", ")}`);
});

test("Indexer：FIX_PLAN 階段 3 新增的事件都有處理方式", () => {
  const { HANDLERS } = _handlerTable;
  assert.equal(typeof HANDLERS.exitManager.ExitChallengeRecorded, "function");
  assert.equal(typeof HANDLERS.exitManager.ChallengeReleased, "function");
  assert.equal(typeof HANDLERS.dispute.EquivocationCompensated, "function");
});
