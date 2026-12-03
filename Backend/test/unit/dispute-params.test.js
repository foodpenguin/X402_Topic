// test/unit/dispute-params.test.js
// GET /settlements/{id} 的 disputeParams：開爭議的上限必須與 Dispute.openDispute 相同，
// 即鏈上結算額扣掉已因雙簽補償的金額（Dispute.getCompensated；規格 v3 §6.1、§6.4）。
// 先前 API 回傳 record.amount，雙簽補償後依它開爭議會被合約以 Dispute__AmountExceedsSettled 拒絕。
// 保證金 = max(0.1 USDC, 爭議額 / 10)（規格 v3 §2）。整合測試 e09 另以真實合約驗證補償後的回應。單元測試：不需要資料庫、Redis 或鏈。

"use strict";

process.env.X402_ENV_FILE = "none"; // 單元測試不依賴本機 .env
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { disputeLimits } = require("../../src/api/services/settlementService");

test("disputeParams：沒有補償時上限是結算額，保證金為 max(0.1 USDC, 上限 / 10)", () => {
  assert.deepEqual(disputeLimits(1_000000n, 0n), { maxDisputableAmount: 1_000000n, bondForFullAmount: 100000n });
  assert.deepEqual(disputeLimits(5_000000n, 0n), { maxDisputableAmount: 5_000000n, bondForFullAmount: 500000n });
  assert.deepEqual(disputeLimits(1_000009n, 0n), { maxDisputableAmount: 1_000009n, bondForFullAmount: 100000n });
  assert.deepEqual(disputeLimits(12_345679n, 0n), { maxDisputableAmount: 12_345679n, bondForFullAmount: 1_234567n });
});

test("disputeParams：雙簽補償後上限扣掉已補償額，保證金依扣除後的上限計算", () => {
  // e09 的情境：結算 3 USDC、已補償 2 USDC → 只能再爭議 1 USDC
  assert.deepEqual(disputeLimits(3_000000n, 2_000000n), { maxDisputableAmount: 1_000000n, bondForFullAmount: 100000n });
  assert.deepEqual(disputeLimits(20_000000n, 5_000000n), { maxDisputableAmount: 15_000000n, bondForFullAmount: 1_500000n });
});

test("disputeParams：已全額補償時上限為 0（合約對任何金額都會拒絕），不出現負值", () => {
  assert.equal(disputeLimits(3_000000n, 3_000000n).maxDisputableAmount, 0n);
  assert.equal(disputeLimits(3_000000n, 4_000000n).maxDisputableAmount, 0n);
});
