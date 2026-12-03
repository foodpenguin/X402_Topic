// test/unit/mandate-classify.test.js
// classifyDelegated（AGENT_MANDATE_PLAN_2026-12 第 4.2、5.6 節）：委託憑證被拒時的原因歸類，順序必須與鏈上 _trySettle 相同。
// 單元測試：純函式，不需要資料庫、Redis 或鏈。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const m = require("../../sdk/common/mandate");

const OWNER = "0x00000000000000000000000000000000000000B2";

// 一個完全合格的情境：委託 [1000, 1000 + 7 天]，憑證在其中，額度充足，未撤銷，區塊時間在期間內
const MANDATE = { owner: OWNER, validAfter: 1000n, expiresAt: 1000n + 604800n, maxPerLock: 5_000_000n, totalCap: 50_000_000n };
const base = () => ({
  auth: { user: OWNER, maxCap: 1_000_000n, expiresAt: 5000n },
  amount: 1_000_000n,
  mandate: { ...MANDATE },
  spent: 0n,
  revokedAt: 0n,
  blockTimestamp: 2000n,
  maxMacaroonTtl: 3600n,
  revokeGrace: 600n,
});
const reason = (patch = {}) => m.classifyDelegated({ ...base(), ...patch }).reason;

test("常數與名稱：11～16，13 是唯一的暫時原因", () => {
  assert.deepEqual(
    [m.MANDATE_OWNER_MISMATCH, m.MANDATE_CAP_PER_LOCK, m.MANDATE_NOT_YET_VALID, m.MANDATE_REVOKED_BOUND, m.MANDATE_TOTAL_EXCEEDED, m.MANDATE_TIME_BOUND],
    [11, 12, 13, 14, 15, 16]
  );
  assert.equal(m.R_INVALID_USER_SIG, 5);
  assert.equal(m.MAX_MACAROON_TTL, 3600n);
  assert.equal(m.REVOKE_GRACE, 600n);
  for (const [name, code] of Object.entries(m.MANDATE_REASONS)) assert.equal(m.MANDATE_REASON_NAMES[code], name);
  for (const c of [11, 12, 14, 15, 16]) assert.equal(m.isPermanentMandateReason(c), true, `code ${c}`);
  for (const c of [13, 0, 1, 5, 8, 10, 17, -1, 11.5, "11", null, undefined]) assert.equal(m.isPermanentMandateReason(c), false, `code ${String(c)}`);
  for (const c of [11, 12, 13, 14, 15, 16]) assert.equal(m.isMandateReason(c), true);
  for (const c of [0, 5, 10, 17]) assert.equal(m.isMandateReason(c), false);
});

test("沒有任何問題：0", () => {
  assert.deepEqual(m.classifyDelegated(base()), { reason: 0 });
});

test("查不到委託：5（R_INVALID_USER_SIG，與沒有委託的語意相同）", () => {
  assert.equal(reason({ mandate: null }), 5);
  // 其他欄位再怎麼不對，都以「沒有委託」為準
  assert.equal(reason({ mandate: null, amount: 10n ** 30n, blockTimestamp: 0n }), 5);
});

test("11 MANDATE_OWNER_MISMATCH：委託的 owner 不是 auth.user（位址大小寫不敏感）", () => {
  assert.equal(reason({ auth: { ...base().auth, user: "0x00000000000000000000000000000000000000C3" } }), 11);
  assert.equal(reason({ auth: { ...base().auth, user: OWNER.toLowerCase() } }), 0);
});

test("12 MANDATE_CAP_PER_LOCK：auth.maxCap > maxPerLock（等於仍可）", () => {
  assert.equal(reason({ auth: { ...base().auth, maxCap: 5_000_000n } }), 0);
  assert.equal(reason({ auth: { ...base().auth, maxCap: 5_000_001n }, amount: 1n }), 12);
});

test("16 MANDATE_TIME_BOUND：憑證有效期落在委託期間之外", () => {
  // auth.expiresAt > validAfter（嚴格）
  assert.equal(reason({ auth: { ...base().auth, expiresAt: 1000n } }), 16);
  assert.equal(reason({ auth: { ...base().auth, expiresAt: 1001n } }), 0);
  // auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL（含）
  const upper = MANDATE.expiresAt + 3600n;
  assert.equal(reason({ auth: { ...base().auth, expiresAt: upper } }), 0);
  assert.equal(reason({ auth: { ...base().auth, expiresAt: upper + 1n } }), 16);
  // maxMacaroonTtl 參數會被採用
  assert.equal(reason({ auth: { ...base().auth, expiresAt: upper + 1n }, maxMacaroonTtl: 3601n }), 0);
});

test("14 MANDATE_REVOKED_BOUND：已撤銷且 auth.expiresAt > revokedAt + TTL + REVOKE_GRACE", () => {
  const revokedAt = 3000n;
  const bound = revokedAt + 3600n + 600n; // 7200
  assert.equal(reason({ revokedAt, auth: { ...base().auth, expiresAt: bound } }), 0); // 含界線
  assert.equal(reason({ revokedAt, auth: { ...base().auth, expiresAt: bound + 1n } }), 14);
  // 未撤銷（0）不受這條影響，即使 expiresAt 很大
  assert.equal(reason({ revokedAt: 0n, auth: { ...base().auth, expiresAt: bound + 1n } }), 0);
  // 撤銷的寬限由參數決定
  assert.equal(reason({ revokedAt, auth: { ...base().auth, expiresAt: bound + 1n }, revokeGrace: 601n }), 0);
});

test("15 MANDATE_TOTAL_EXCEEDED：amount > totalCap − spent（剛好用完仍可）", () => {
  assert.equal(reason({ spent: 49_000_000n, amount: 1_000_000n }), 0);
  assert.equal(reason({ spent: 49_000_000n, amount: 1_000_001n, auth: { ...base().auth, maxCap: 1_000_001n } }), 15);
  assert.equal(reason({ spent: 50_000_000n, amount: 1n }), 15);
  // spent 超過 totalCap（不應發生）時不下溢、不截斷成 0：任何正的金額都被拒
  assert.equal(reason({ spent: 50_000_001n, amount: 1n }), 15);
  // 字串與 number 的輸入
  assert.equal(reason({ spent: "49000000", amount: "1000001", auth: { ...base().auth, maxCap: "1000001" } }), 15);
});

test("13 MANDATE_NOT_YET_VALID：區塊時間早於 validAfter（暫時）", () => {
  // 憑證的 expiresAt 必須 > validAfter（否則先被 16 攔下），所以把 validAfter 設在未來
  const future = { ...MANDATE, validAfter: 3000n };
  assert.equal(reason({ mandate: future, blockTimestamp: 2999n }), 13);
  assert.equal(reason({ mandate: future, blockTimestamp: 3000n }), 0);
  assert.equal(m.isPermanentMandateReason(13), false);
});

test("優先順序：永久原因在暫時原因之前", () => {
  const future = { ...MANDATE, validAfter: 3000n };
  // 15 與 13 同時成立 → 15
  assert.equal(reason({ mandate: future, blockTimestamp: 2000n, spent: 50_000_000n }), 15);
  // 16 與 14 同時成立 → 16（時間界線先於撤銷）
  assert.equal(reason({ revokedAt: 100n, auth: { ...base().auth, expiresAt: MANDATE.expiresAt + 3601n } }), 16);
  // 11 與 12 同時成立 → 11；12 與 16 同時成立 → 12
  assert.equal(reason({ auth: { user: "0x00000000000000000000000000000000000000C3", maxCap: 9_000_000n, expiresAt: 5000n } }), 11);
  assert.equal(reason({ auth: { ...base().auth, maxCap: 9_000_000n, expiresAt: 1000n } }), 12);
  // 14 與 15 同時成立 → 14；14 與 13 → 14
  assert.equal(reason({ revokedAt: 100n, auth: { ...base().auth, expiresAt: 5000n }, spent: 50_000_000n }), 14);
  assert.equal(reason({ mandate: future, revokedAt: 100n, auth: { ...base().auth, expiresAt: 5000n }, blockTimestamp: 2000n }), 14);
  // 全部同時成立 → 最前面的 11
  assert.equal(
    reason({
      mandate: future,
      revokedAt: 100n,
      spent: 50_000_000n,
      blockTimestamp: 1n,
      auth: { user: "0x00000000000000000000000000000000000000C3", maxCap: 9_000_000n, expiresAt: 1n },
    }),
    11
  );
});

test("預設的 TTL 與撤銷寬限是 3600 與 600 秒；不改動輸入", () => {
  const input = base();
  delete input.maxMacaroonTtl;
  delete input.revokeGrace;
  const frozen = JSON.stringify(input, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.equal(m.classifyDelegated({ ...input, revokedAt: 3000n, auth: { ...input.auth, expiresAt: 7200n } }).reason, 0);
  assert.equal(m.classifyDelegated({ ...input, revokedAt: 3000n, auth: { ...input.auth, expiresAt: 7201n } }).reason, 14);
  assert.equal(JSON.stringify(input, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), frozen);
});
