// test/unit/mandate-quota.test.js
// 支出委託的額度（AGENT_MANDATE_PLAN 第 5.1 節）：used／open／remaining 的算法與簽發條件。
// 純函式與 SQL 的參數／結果轉換；SQL 本身的語意（哪些憑證狀態計入 open）由 test/integration/mandate-gateway.test.js 以真實 PostgreSQL 驗證。

"use strict";

process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://unused/unit";
process.env.REDIS_URL = process.env.REDIS_URL || "redis://unused";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const q = require("../../src/api/services/mandateQuota");

const USDC = (n) => BigInt(Math.round(n * 1e6));

test("remaining = totalCap − used − open；可以是負值，不截斷成 0", () => {
  assert.equal(q.computeQuota({ totalCap: USDC(100), used: USDC(30), open: USDC(20) }).remaining, USDC(50));
  // 鏈上讀值大於鏡像、鏡像尚未追上時 used + open 會超過 totalCap：負值要保留（截成 0 會掩蓋帳務不一致）
  assert.equal(q.computeQuota({ totalCap: USDC(100), used: USDC(90), open: USDC(25) }).remaining, -USDC(15));
  assert.equal(q.computeQuota({ totalCap: USDC(100), used: 0n, open: 0n }).remaining, USDC(100));
  // 未登記的委託沒有 totalCap
  assert.equal(q.computeQuota({ totalCap: null, used: 0n, open: 0n }).remaining, null);
});

test("簽發條件：used + open + maxCap ≤ totalCap（等號可以、差 1 不行）", () => {
  const base = { totalCap: USDC(100), used: USDC(40), open: USDC(30) };
  assert.equal(q.canIssue({ ...base, maxCap: USDC(30) }), true, "剛好用完");
  assert.equal(q.canIssue({ ...base, maxCap: USDC(30) + 1n }), false, "多 1 個最小單位");
  assert.equal(q.canIssue({ ...base, maxCap: 1n }), true);
  // 已經是負的剩餘額度：任何正的 maxCap 都不能簽發
  assert.equal(q.canIssue({ totalCap: USDC(100), used: USDC(90), open: USDC(25), maxCap: 1n }), false);
});

test("大數：uint96 上限附近沒有溢位或精度損失（全部 BigInt）", () => {
  const max = (1n << 96n) - 1n;
  assert.equal(q.canIssue({ totalCap: max, used: max - 5n, open: 3n, maxCap: 2n }), true);
  assert.equal(q.canIssue({ totalCap: max, used: max - 5n, open: 3n, maxCap: 3n }), false);
  assert.equal(q.computeQuota({ totalCap: max, used: 1n, open: 1n }).remaining, max - 2n);
});

test("toBig：Prisma Decimal（toFixed）、字串、number、bigint；大數不使用指數表示", () => {
  const dec = { toFixed: () => "79228162514264337593543950335", toString: () => "7.9228162514264337593543950335e+28" };
  assert.equal(q.toBig(dec), 79228162514264337593543950335n);
  assert.equal(q.toBig("123"), 123n);
  assert.equal(q.toBig(7), 7n);
  assert.equal(q.toBig(9n), 9n);
  assert.equal(q.toBig(null), null);
});

test("零回報占用比例：openZeroReport / totalCap 超過門檻才告警（整數比較）", () => {
  const f = (zero, cap, ratio) => q.zeroReportExceeds({ totalCap: cap, openZeroReport: zero, ratio });
  assert.equal(f(USDC(51), USDC(100), 0.5), true);
  assert.equal(f(USDC(50), USDC(100), 0.5), false, "剛好等於門檻不告警（嚴格大於）");
  assert.equal(f(0n, USDC(100), 0.5), false);
  assert.equal(f(USDC(1), USDC(100), 0), true, "門檻 0：任何占用都告警");
  assert.equal(f(USDC(1), null, 0.5), false, "沒有 totalCap");
});

test("loadOpenMany：把每份委託的 open／openZeroReport 轉成 BigInt；沒有占用者不在 Map 內；空清單不查詢", async () => {
  let calls = 0;
  const client = {
    async $queryRawUnsafe(sql, hashes, exclude) {
      calls++;
      assert.match(sql, /"status" = 'LOCKED'/);
      assert.match(sql, /"onChainStatus" <> 'POSTED'/);
      assert.match(sql, /"mandateReleasedAt" IS NULL/);
      assert.ok(hashes.includes("0xb"));
      assert.equal(exclude, null);
      return [{ mandateHash: "0xa", open: "30000000", zero: "10000000" }];
    },
  };
  const m = await q.loadOpenMany(client, ["0xa", "0xb"]);
  assert.deepEqual(m.get("0xa"), { open: 30000000n, openZeroReport: 10000000n });
  assert.equal(m.has("0xb"), false);
  assert.deepEqual(await q.loadOpen(client, "0xb"), { open: 0n, openZeroReport: 0n });
  assert.equal(calls, 2);
  const none = await q.loadOpenMany({ $queryRawUnsafe: () => assert.fail("不該查詢") }, []);
  assert.equal(none.size, 0);
});

test("loadOpen 可排除正在簽發的那一張（excludeMacaroonId 傳給 SQL）", async () => {
  let seen;
  await q.loadOpen({ $queryRawUnsafe: async (_sql, _h, ex) => ((seen = ex), []) }, "0xa", { excludeMacaroonId: "uuid-1" });
  assert.equal(seen, "uuid-1");
});
