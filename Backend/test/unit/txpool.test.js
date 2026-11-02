// test/unit/txpool.test.js
// 交易的重送、加價、放棄與「被取代」的共用規則（規格 v3 §17；第三輪審查 T-1～T-10）。
//   - 規則 3：節點回應的分類，逐筆核對 test/fixtures/node-errors.js 中有出處的真實字串（reth、geth、op-geth、nitro、anvil）
//   - 規則 1～7：sdk/common/txpool.js 的狀態機（純函式），以表格逐條驗證
//   - 規則 6：sdk/common/txrunner.js 在比較後寫入失敗時重新讀取、重新判定，保存失敗的新版本不廣播
// 同一套規則以 anvil 的真實交易池驗證於 test/integration/e14-txpool-real-node.test.js。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const txpool = require("../../sdk/common/txpool");
const txrunner = require("../../sdk/common/txrunner");
const { NODE_ERRORS } = require("../fixtures/node-errors");

const { CLASS, step } = txpool;
const G = 1_000_000_000n;
const NOW = 10_000_000;
const show = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

// ── 規則 3：分類 ─────────────────────────────────

/** 節點的 JSON-RPC 錯誤經 ethers v6 包裝後的樣子：shortMessage 是 ethers 的描述，info.error 是節點的原始回應 */
function asEthersError({ message, code }) {
  return Object.assign(new Error("could not coalesce error"), { code: "UNKNOWN_ERROR", shortMessage: "could not coalesce error", info: { error: { code, message } } });
}

test("規則 3：每一筆有出處的真實節點字串都分到規格的類別（直接的訊息與 ethers 包裝後的錯誤都一樣）", () => {
  assert.ok(NODE_ERRORS.length >= 30);
  for (const e of NODE_ERRORS) {
    assert.equal(txpool.classifyBroadcastError(new Error(e.message)), e.class, `${e.client}: ${e.message} (${e.source})`);
    assert.equal(txpool.classifyBroadcastError(asEthersError(e)), e.class, `${e.client} via ethers: ${e.message}`);
    assert.ok(e.source && e.source.length > 10, "every string has a source");
  }
  // 每一個類別都有真實節點的字串，Base 使用的 reth 涵蓋 known、nonce、替換、最低價格、餘額不足、其他拒絕
  for (const cls of [CLASS.KNOWN, CLASS.NONCE_USED, CLASS.REPLACEMENT_UNDERPRICED, CLASS.BELOW_MINIMUM, CLASS.INSUFFICIENT_FUNDS, CLASS.REJECTED]) {
    assert.ok(NODE_ERRORS.some((e) => e.client === "reth" && e.class === cls), `reth has a ${cls} string`);
  }
  assert.ok(NODE_ERRORS.some((e) => e.class === CLASS.RETRYABLE));
});

test("規則 3（T-3）：replacement transaction underpriced 與 transaction underpriced 是不同的類別", () => {
  assert.equal(txpool.classifyBroadcastError(new Error("replacement transaction underpriced")), CLASS.REPLACEMENT_UNDERPRICED);
  assert.equal(txpool.classifyBroadcastError(new Error("transaction underpriced")), CLASS.BELOW_MINIMUM);
  // ethers v6 把替換價格不足改包成 REPLACEMENT_UNDERPRICED（訊息 "replacement fee too low"）
  const wrapped = Object.assign(new Error("replacement fee too low"), { code: "REPLACEMENT_UNDERPRICED", shortMessage: "replacement fee too low", info: { error: { message: "replacement transaction underpriced" } } });
  assert.equal(txpool.classifyBroadcastError(wrapped), CLASS.REPLACEMENT_UNDERPRICED);
  assert.equal(txpool.classifyBroadcastError(Object.assign(new Error("nonce has already been used"), { code: "NONCE_EXPIRED" })), CLASS.NONCE_USED);
  assert.equal(txpool.classifyBroadcastError(Object.assign(new Error("insufficient funds for intrinsic transaction cost"), { code: "INSUFFICIENT_FUNDS" })), CLASS.INSUFFICIENT_FUNDS);
});

test("規則 3：沒有得到節點判斷的錯誤（連線、逾時、HTTP 429／5xx）是 retryable；訊息裡單獨的數字不算；無法辨認的是 rejected", () => {
  const retry = [
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8545"), { code: "NETWORK_ERROR" }),
    Object.assign(new Error("request timeout"), { code: "TIMEOUT" }),
    Object.assign(new Error("server response 429 Too Many Requests"), { code: "SERVER_ERROR" }),
    Object.assign(new Error("server response 503 Service Unavailable"), { code: "SERVER_ERROR" }),
    new Error("socket hang up"),
    new Error("fetch failed"),
  ];
  for (const e of retry) assert.equal(txpool.classifyBroadcastError(e), CLASS.RETRYABLE, e.message);
  assert.equal(txpool.classifyBroadcastError(new Error("tx fee (500 wei) exceeds the configured cap (429 wei)")), CLASS.REJECTED);
  assert.equal(txpool.classifyBroadcastError(new Error("something the node invented")), CLASS.REJECTED);
});

// ── 狀態機的輔助 ─────────────────────────────

const h = (i) => "0x" + String(i).padStart(64, "0");
/** 一個版本；b 是廣播紀錄 [{result, at}] */
function V(i, maxFee, tip, signedAt, b = []) {
  return {
    hash: h(i),
    raw: "0xraw" + i,
    type: 2,
    maxFeePerGas: String(maxFee),
    maxPriorityFeePerGas: String(tip),
    gasPrice: null,
    signedAt,
    broadcasts: b.map((x) => ({ result: x.result, error: x.error ?? null, first: x.at, last: x.at, count: 1 })),
  };
}
const R = (versions, extra = {}) => ({ nonce: 7, versions, rejections: 0, belowMinimum: 0, capAlerted: false, absentSince: null, nonceUsedSince: null, settleBy: null, ...extra });
const O = (extra = {}) => ({ now: NOW, chainNow: null, nonce: 7, receipt: null, receiptsKnown: true, broadcast: null, created: false, ...extra });
const P = { bumpAfterMs: 60_000, bumpPercent: 20, maxFeeMultiplier: 2, maxRejections: 3, abandonMarginSec: 900, replacedGraceMs: 30_000, absentRecheckMs: 30_000, rebroadcastMs: 15_000 };
const sent = (at) => [{ result: CLASS.ACCEPTED, at }];
const refused = (at, result = CLASS.REPLACEMENT_UNDERPRICED) => [{ result, at }];

/** 表格的一列：期望的動作（與欄位）、紀錄的變化、告警 */
function check(c) {
  const out = step(c.rec, c.obs, { ...P, ...(c.policy || {}) });
  assert.equal(out.action.type, c.expect.type, `${c.name}: ${show(out.action)}`);
  for (const [k, v] of Object.entries(c.expect)) {
    if (k === "type") continue;
    const actual = out.action[k];
    if (k === "fees") for (const [fk, fv] of Object.entries(v)) assert.equal(BigInt(actual[fk]), BigInt(fv), `${c.name}: fees.${fk}`);
    else if (v instanceof RegExp) assert.match(String(actual), v, c.name);
    else assert.equal(actual, v, `${c.name}: ${k}`);
  }
  for (const [k, v] of Object.entries(c.record || {})) assert.deepEqual(out.record[k], v, `${c.name}: record.${k}`);
  assert.deepEqual(out.alerts.map((a) => a.type), c.alerts || [], `${c.name}: alerts`);
  if (c.unchangedVersions) assert.deepEqual(out.record.versions, c.rec.versions, `${c.name}: versions are never modified or excluded`);
  return out;
}

const T0 = NOW - 600_000; // 第一版的簽名時間
const mkt = (maxFee, tip) => ({ maxFeePerGas: maxFee, maxPriorityFeePerGas: tip });

// ── 規則 1：加價的基準與上限 ─────────────────

const RULE1 = [
  {
    name: "T-1 基準是簽過的手續費最高的版本（即使被節點拒絕），不是被拒之前的版本",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, (G * 12n) / 100n, NOW - 61_000, refused(NOW - 61_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.REPLACEMENT_UNDERPRICED }, market: mkt(G, G / 10n) }),
    expect: { type: "bump", base: h(2), fees: { maxFeePerGas: (G * 144n) / 100n, maxPriorityFeePerGas: (G * 144n) / 1000n } },
  },
  {
    name: "新版本不低於行情",
    rec: R([V(1, G, G / 10n, T0, sent(T0))]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.KNOWN }, market: mkt(3n * G, G / 2n) }),
    policy: { maxFeeMultiplier: 5 },
    expect: { type: "bump", fees: { maxFeePerGas: 3n * G, maxPriorityFeePerGas: G / 2n } },
  },
  {
    name: "截到上限後仍 ≥ 基準 +10%：以上限建立",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 175n) / 100n, (G * 175n) / 1000n, NOW - 61_000, sent(NOW - 61_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN }, market: mkt(G, G / 10n) }),
    expect: { type: "bump", fees: { maxFeePerGas: 2n * G, maxPriorityFeePerGas: (G * 21n) / 100n } },
  },
  {
    name: "截到上限後不足 +10%：不建立，發一次「已達手續費上限」",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 195n) / 100n, (G * 195n) / 1000n, NOW - 61_000, sent(NOW - 61_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN }, market: mkt(G, G / 10n) }),
    expect: { type: "wait", reason: "fee-cap" },
    record: { capAlerted: true },
    alerts: ["fee_cap_reached"],
  },
  {
    name: "已發過上限告警：同一筆在途紀錄不再發",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 195n) / 100n, (G * 195n) / 1000n, NOW - 61_000, sent(NOW - 61_000))], { capAlerted: true }),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN }, market: mkt(G, G / 10n) }),
    expect: { type: "wait", reason: "fee-cap" },
  },
  {
    name: "tip 也要 +10%：tip 被 maxFee 截住而不足時不建立",
    rec: R([V(1, G, G, T0, sent(T0)), V(2, (G * 19n) / 10n, (G * 19n) / 10n, NOW - 61_000, sent(NOW - 61_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN }, market: mkt(G, G) }),
    expect: { type: "wait", reason: "fee-cap" },
    alerts: ["fee_cap_reached"],
  },
  {
    name: "legacy 交易以 gasPrice 計算",
    rec: R([{ ...V(1, 0n, 0n, T0, sent(T0)), type: 0, maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: String(G) }]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.KNOWN }, market: { gasPrice: G } }),
    expect: { type: "bump", fees: { gasPrice: (G * 12n) / 10n } },
  },
  {
    name: "加價到期但還沒有行情：要求觀察 market",
    rec: R([V(1, G, G / 10n, T0, sent(T0))]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.KNOWN } }),
    expect: { type: "need", need: "market" },
  },
  {
    name: "行情讀不到：等待，不以猜測的手續費建立",
    rec: R([V(1, G, G / 10n, T0, sent(T0))]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.KNOWN }, market: null }),
    expect: { type: "wait", reason: "market-unknown" },
  },
];
for (const c of RULE1) test(`規則 1：${c.name}`, () => check(c));

test("規則 1：新版本的雜湊不會與既有版本重複（T-1 的「重複的交易」）——一直以最高版本為基準，被拒之後仍能往上加", () => {
  let rec = R([V(1, G, G / 10n, T0, sent(T0))]);
  let now = NOW;
  for (let i = 2; i <= 5; i++) {
    const out = step(rec, O({ now, broadcast: { hash: rec.versions[rec.versions.length - 1].hash, result: CLASS.REPLACEMENT_UNDERPRICED }, market: mkt(G, G / 10n) }), { ...P, maxFeeMultiplier: 5 });
    assert.equal(out.action.type, "bump", show(out.action));
    const top = BigInt(rec.versions[rec.versions.length - 1].maxFeePerGas);
    assert.ok(BigInt(out.action.fees.maxFeePerGas) >= (top * 12n) / 10n);
    rec = txpool.recordBroadcast(txpool.addVersion(rec, { hash: h(i), raw: "0xraw" + i, fees: out.action.fees, signedAt: now }), h(i), CLASS.REPLACEMENT_UNDERPRICED, now);
    now += 61_000;
  }
  assert.equal(new Set(rec.versions.map((v) => v.maxFeePerGas)).size, rec.versions.length, "every version has a higher fee than the previous one");
});

// ── 規則 2：重送 ─────────────────────────────

const RULE2 = [
  {
    name: "重送手續費最高的版本（即使它被節點拒絕過），不退回較低的版本",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, (G * 12n) / 100n, NOW - 20_000, refused(NOW - 20_000))]),
    obs: O(),
    expect: { type: "rebroadcast", hash: h(2) },
    unchangedVersions: true,
  },
  {
    name: "同一個版本兩次廣播至少相隔 rebroadcastMs",
    rec: R([V(1, G, G / 10n, NOW - 5_000, sent(NOW - 5_000))]),
    obs: O(),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "replacement transaction underpriced 是正常結果：不標記、不排除、不提早加價",
    rec: R([V(1, G, G / 10n, NOW - 20_000, refused(NOW - 1))]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.REPLACEMENT_UNDERPRICED } }),
    expect: { type: "wait", reason: "in-flight" },
    unchangedVersions: true,
  },
  {
    name: "還沒廣播過的版本（剛保存）立即送出",
    rec: R([V(1, G, G / 10n, NOW)]),
    obs: O(),
    expect: { type: "rebroadcast", hash: h(1) },
  },
  {
    name: "proof 已回收（rebroadcast: false）：不重送",
    rec: R([V(1, G, G / 10n, T0)]),
    obs: O(),
    policy: { rebroadcast: false, bump: false },
    expect: { type: "wait", reason: "in-flight" },
  },
];
for (const c of RULE2) test(`規則 2：${c.name}`, () => check(c));

// ── 規則 4：放棄 ─────────────────────────────

const rejectedRec = (extra = {}) => R([V(1, G, G / 10n, NOW - 20_000, refused(NOW - 20_000, CLASS.REJECTED))], { rejections: 3, ...extra });
const RULE4 = [
  {
    name: "拒絕次數到達上限時才需要觀察交易池",
    rec: rejectedRec(),
    obs: O(),
    expect: { type: "need", need: "pool" },
  },
  {
    name: "T-4 任何一個版本仍在交易池：不放棄、清除第一次檢查，照常處理",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, G / 5n, NOW - 20_000, refused(NOW - 20_000, CLASS.REJECTED))], { rejections: 3, absentSince: NOW - 60_000 }),
    obs: O({ pool: { [h(1)]: true, [h(2)]: false } }),
    expect: { type: "rebroadcast", hash: h(2) },
    record: { absentSince: null },
  },
  {
    name: "全部不在交易池：第一次只記下時間",
    rec: rejectedRec(),
    obs: O({ pool: { [h(1)]: false } }),
    expect: { type: "rebroadcast" },
    record: { absentSince: NOW },
  },
  {
    name: "兩次檢查相隔不到 absentRecheckMs：不放棄",
    rec: rejectedRec({ absentSince: NOW - 10_000 }),
    obs: O({ pool: { [h(1)]: false } }),
    expect: { type: "rebroadcast" },
    record: { absentSince: NOW - 10_000 },
  },
  {
    name: "兩次相隔的檢查都不在交易池、nonce 未用、拒絕達上限：放棄",
    rec: rejectedRec({ absentSince: NOW - 30_000 }),
    obs: O({ pool: { [h(1)]: false } }),
    expect: { type: "abandon", reason: /rejected 3 times/ },
  },
  {
    name: "拒絕次數未達上限，但最早的期限已在安全邊際內：同樣要兩次檢查都不在交易池",
    rec: R([V(1, G, G / 10n, NOW - 20_000)], { rejections: 0, absentSince: NOW - 30_000, settleBy: 2_000_000_500 }),
    obs: O({ chainNow: 2_000_000_000, pool: { [h(1)]: false } }),
    expect: { type: "abandon", reason: /deadline/ },
  },
  {
    name: "nonce 讀不到：不放棄（nonce 必須確定未用）",
    rec: rejectedRec({ absentSince: NOW - 60_000 }),
    obs: O({ nonce: null, pool: { [h(1)]: false } }),
    expect: { type: "rebroadcast" },
  },
  {
    name: "有版本的交易池狀態查不到：不判定，保留第一次檢查的時間",
    rec: R([V(1, G, G / 10n, T0, refused(T0, CLASS.REJECTED)), V(2, (G * 12n) / 10n, G / 5n, NOW - 20_000, refused(NOW - 20_000, CLASS.REJECTED))], { rejections: 3, absentSince: NOW - 60_000 }),
    obs: O({ pool: { [h(1)]: null, [h(2)]: false } }),
    expect: { type: "rebroadcast" },
    record: { absentSince: NOW - 60_000 },
  },
  {
    name: "條件不成立時（例如之前被接受過）清除第一次檢查的時間",
    rec: R([V(1, G, G / 10n, NOW - 20_000)], { rejections: 0, absentSince: NOW - 60_000 }),
    obs: O(),
    expect: { type: "rebroadcast" },
    record: { absentSince: null },
  },
  {
    name: "出金 proof 已回收（abandon: false）：不放棄",
    rec: rejectedRec({ absentSince: NOW - 60_000 }),
    obs: O({ pool: { [h(1)]: false } }),
    policy: { abandon: false, rebroadcast: false, bump: false },
    expect: { type: "wait" },
  },
];
for (const c of RULE4) test(`規則 4：${c.name}`, () => check(c));

// ── 第四輪審查：放棄只對從未被接受的紀錄（U-2）；收據查不到時不判定（U-6）；不沿用廣播前的交易池觀察（U-4）──

const CHAIN = 2_000_000_000;
const everSent = (at) => [{ result: CLASS.ACCEPTED, at: T0 }, { result: CLASS.REJECTED, at }];
const U_ABANDON = [
  {
    name: "U-2 曾被接受、兩次都查不到、期限將至：不放棄（可能仍在別的節點的交易池），照常重送",
    rec: R([V(1, G, G / 10n, T0, sent(NOW - 20_000))], { absentSince: NOW - 30_000, settleBy: CHAIN + 500 }),
    obs: O({ chainNow: CHAIN, pool: { [h(1)]: false } }),
    expect: { type: "rebroadcast", hash: h(1) },
    record: { absentSince: null },
  },
  {
    name: "U-2 曾被接受、之後連續被拒達上限：不放棄",
    rec: R([V(1, G, G / 10n, T0, everSent(NOW - 20_000))], { rejections: 3, absentSince: NOW - 30_000 }),
    obs: O({ pool: { [h(1)]: false } }),
    expect: { type: "rebroadcast", hash: h(1) },
  },
  {
    name: "U-2 從未被接受（廣播都被拒或沒送達）、兩次都查不到、期限將至：放棄",
    rec: R([V(1, G, G / 10n, T0, [{ result: CLASS.RETRYABLE, at: T0 }, { result: CLASS.REJECTED, at: NOW - 20_000 }])], { rejections: 1, absentSince: NOW - 30_000, settleBy: CHAIN + 500 }),
    obs: O({ chainNow: CHAIN, pool: { [h(1)]: false } }),
    expect: { type: "abandon", reason: /deadline is within/ },
  },
  {
    name: "U-2 曾被接受、期限已過、兩次都查不到：放棄（最早的項目已不可能上鏈，由重新預檢依 D22 判定）",
    rec: R([V(1, G, G / 10n, T0, sent(NOW - 20_000))], { absentSince: NOW - 30_000, settleBy: CHAIN - 1 }),
    obs: O({ chainNow: CHAIN, pool: { [h(1)]: false } }),
    expect: { type: "abandon", reason: /deadline has passed/ },
  },
  {
    name: "U-2 曾被接受、期限已過、仍在交易池：不放棄",
    rec: R([V(1, G, G / 10n, T0, sent(NOW - 20_000))], { absentSince: NOW - 30_000, settleBy: CHAIN - 1 }),
    obs: O({ chainNow: CHAIN, pool: { [h(1)]: true } }),
    expect: { type: "rebroadcast" },
    record: { absentSince: null },
  },
  {
    name: "U-6 收據查詢失敗、nonce 落後（看起來未用）：不放棄，保留第一次檢查的時間",
    rec: rejectedRec({ absentSince: NOW - 30_000 }),
    obs: O({ receiptsKnown: false, pool: { [h(1)]: false } }),
    expect: { type: "rebroadcast" },
    record: { absentSince: NOW - 30_000 },
  },
  {
    name: "U-4 這一輪已有廣播結果：不沿用廣播前的交易池觀察，不記下第一次檢查的時間",
    rec: rejectedRec(),
    obs: O({ pool: { [h(1)]: false }, broadcast: { hash: h(1), result: CLASS.REJECTED } }),
    expect: { type: "wait" },
    record: { absentSince: null },
  },
  {
    name: "U-4 這一輪已有廣播結果：即使已相隔 absentRecheckMs，也不依廣播前的觀察放棄",
    rec: rejectedRec({ absentSince: NOW - 30_000 }),
    obs: O({ pool: { [h(1)]: false }, broadcast: { hash: h(1), result: CLASS.REJECTED } }),
    expect: { type: "wait" },
    record: { absentSince: NOW - 30_000 },
  },
  {
    name: "U-9 期限條件需要鏈上時間時才要求觀察（undefined＝還沒觀察）",
    rec: R([V(1, G, G / 10n, NOW - 20_000, refused(NOW - 20_000, CLASS.REJECTED))], { rejections: 1, settleBy: CHAIN + 500 }),
    obs: O({ chainNow: undefined }),
    expect: { type: "need", need: "chainNow" },
  },
  {
    name: "U-9 沒有期限（settleBy 為 null）：不要求鏈上時間",
    rec: R([V(1, G, G / 10n, NOW - 20_000, refused(NOW - 20_000, CLASS.REJECTED))], { rejections: 1 }),
    obs: O({ chainNow: undefined }),
    expect: { type: "rebroadcast" },
  },
];
for (const c of U_ABANDON) test(`規則 4（第四輪）：${c.name}`, () => check(c));

test("規則 3、4：廣播結果的記錄——接受歸零、其他明確拒絕加一、餘額不足與替換價格不足不計、低於最低價格另計；連續相同的結果合併", () => {
  let rec = R([V(1, G, G / 10n, T0)], { rejections: 2, absentSince: NOW - 1 });
  rec = txpool.recordBroadcast(rec, h(1), CLASS.INSUFFICIENT_FUNDS, NOW, "Insufficient funds for gas * price + value");
  rec = txpool.recordBroadcast(rec, h(1), CLASS.REPLACEMENT_UNDERPRICED, NOW + 1, "replacement transaction underpriced");
  rec = txpool.recordBroadcast(rec, h(1), CLASS.RETRYABLE, NOW + 2, "timeout");
  assert.equal(rec.rejections, 2, "insufficient funds, replacement-underpriced and connection errors do not count");
  rec = txpool.recordBroadcast(rec, h(1), CLASS.REJECTED, NOW + 3, "exceeds block gas limit");
  rec = txpool.recordBroadcast(rec, h(1), CLASS.REJECTED, NOW + 4, "exceeds block gas limit");
  assert.equal(rec.rejections, 4);
  const last = rec.versions[0].broadcasts[rec.versions[0].broadcasts.length - 1];
  assert.deepEqual([last.result, last.count, last.first, last.last], [CLASS.REJECTED, 2, NOW + 3, NOW + 4], "same result merged");
  rec = txpool.recordBroadcast(rec, h(1), CLASS.BELOW_MINIMUM, NOW + 5, "transaction underpriced");
  assert.equal(rec.belowMinimum, 1);
  rec = txpool.recordBroadcast(rec, h(1), CLASS.KNOWN, NOW + 6);
  assert.equal(rec.rejections, 0);
  assert.equal(rec.absentSince, null, "accepted into the pool: the absence check starts over");
  assert.equal(rec.versions[0].broadcasts.length, 6, "one entry per result");
  assert.equal(txpool.alertFor(rec, h(1), CLASS.INSUFFICIENT_FUNDS, "x").type, "insufficient_funds");
  assert.equal(txpool.alertFor(rec, h(1), CLASS.BELOW_MINIMUM, "x").type, "below_minimum_price");
  assert.equal(txpool.alertFor(rec, h(1), CLASS.REJECTED, "x"), null);
});

test("U-8 廣播紀錄的大小有上限：KNOWN／RETRYABLE 交替 1000 次，每個版本仍只有兩筆", () => {
  let rec = R([V(1, G, G / 10n, T0)]);
  let size10 = 0;
  for (let i = 0; i < 1000; i++) {
    rec = txpool.recordBroadcast(rec, h(1), i % 2 ? CLASS.RETRYABLE : CLASS.KNOWN, NOW + i, i % 2 ? "timeout" : null);
    if (i === 9) size10 = JSON.stringify(rec).length;
  }
  const b = rec.versions[0].broadcasts;
  assert.equal(b.length, 2, show(b));
  assert.ok(JSON.stringify(rec).length <= size10 + 8, "only the counters and timestamps change");
  assert.deepEqual(
    b.map((x) => [x.result, x.count, x.first, x.last]),
    [
      [CLASS.KNOWN, 500, NOW, NOW + 998],
      [CLASS.RETRYABLE, 500, NOW + 1, NOW + 999],
    ]
  );
  assert.equal(txpool.latestBroadcast(rec.versions[0]).result, CLASS.RETRYABLE, "the latest result is last");
  assert.equal(txpool.firstAcceptedAt(rec), NOW);
});

test("U-8 第四輪之前的紀錄（同一種結果有多筆）在下一次記錄時合併成每種一筆", () => {
  const legacy = { ...V(1, G, G / 10n, T0), broadcasts: [
    { result: CLASS.ACCEPTED, error: null, first: 1, last: 2, count: 2 },
    { result: CLASS.RETRYABLE, error: "timeout", first: 3, last: 3, count: 1 },
    { result: CLASS.ACCEPTED, error: null, first: 4, last: 5, count: 3 },
  ] };
  const rec = txpool.recordBroadcast(R([legacy]), h(1), CLASS.REJECTED, 6, "exceeds block gas limit");
  assert.deepEqual(
    rec.versions[0].broadcasts.map((x) => [x.result, x.count, x.first, x.last]),
    [
      [CLASS.RETRYABLE, 1, 3, 3],
      [CLASS.ACCEPTED, 5, 1, 5],
      [CLASS.REJECTED, 1, 6, 6],
    ]
  );
});

// ── 規則 5：被取代 ───────────────────────────

const RULE5 = [
  {
    name: "任何版本有收據：結案（即使 nonce 已用）",
    rec: R([V(1, G, G / 10n, T0), V(2, 2n * G, G, NOW - 1)]),
    obs: O({ nonce: 8, receipt: { hash: h(1), receipt: { status: 1 } } }),
    expect: { type: "close", hash: h(1) },
  },
  {
    name: "T-5 第一次觀察到 nonce 已用、沒有收據：只記下時間，不判定",
    rec: R([V(1, G, G / 10n, T0)]),
    obs: O({ nonce: 8 }),
    expect: { type: "wait", reason: "replaced-grace" },
    record: { nonceUsedSince: NOW },
  },
  {
    name: "寬限期內：繼續等",
    rec: R([V(1, G, G / 10n, T0)], { nonceUsedSince: NOW - 10_000 }),
    obs: O({ nonce: 8 }),
    expect: { type: "wait", reason: "replaced-grace" },
  },
  {
    name: "寬限期後的一輪仍查不到任何收據：判定被取代",
    rec: R([V(1, G, G / 10n, T0)], { nonceUsedSince: NOW - 30_000 }),
    obs: O({ nonce: 8 }),
    expect: { type: "replaced" },
  },
  {
    name: "收據查詢有錯誤：不判定（不能把查不到當成沒有）",
    rec: R([V(1, G, G / 10n, T0)], { nonceUsedSince: NOW - 60_000 }),
    obs: O({ nonce: 8, receiptsKnown: false }),
    expect: { type: "wait", reason: "receipt-unknown" },
  },
  {
    name: "nonce 又回到未用（重組）：清除寬限起點",
    rec: R([V(1, G, G / 10n, NOW - 5_000, sent(NOW - 1))], { nonceUsedSince: NOW - 10_000 }),
    obs: O({ nonce: 7 }),
    expect: { type: "wait" },
    record: { nonceUsedSince: null },
  },
];
for (const c of RULE5) test(`規則 5：${c.name}`, () => check(c));

// ── 規則 7：每一輪最多一個新版本；計時從最後一個版本起算 ──

const RULE7 = [
  {
    name: "本輪已建立新版本：即使得到低於最低價格也不再建立",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, 2n * G, G, NOW, refused(NOW, CLASS.BELOW_MINIMUM))]),
    obs: O({ created: true, broadcast: { hash: h(2), result: CLASS.BELOW_MINIMUM }, market: mkt(5n * G, G) }),
    policy: { maxFeeMultiplier: 10 },
    expect: { type: "wait" },
  },
  {
    name: "T-6 最後一個版本是被拒的加價版本：即使距離第一版已很久、行情也變了，仍要等滿 bumpAfterMs",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, G / 5n, NOW - 1_000, refused(NOW - 1_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.REPLACEMENT_UNDERPRICED }, market: mkt(3n * G, G) }),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "T-6 被拒的加價版本之後又得到低於最低價格：仍要等滿 bumpAfterMs",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, G / 5n, NOW - 1_000, refused(NOW - 1_000, CLASS.BELOW_MINIMUM))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.BELOW_MINIMUM }, market: mkt(3n * G, G) }),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "低於最低價格、最後一個版本不是被拒的加價版本：不等計時立即加價",
    rec: R([V(1, G, G / 10n, NOW - 1_000, sent(NOW - 1_000))]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.BELOW_MINIMUM }, market: mkt(G, G / 10n) }),
    expect: { type: "bump" },
  },
  {
    name: "計時從最後一個版本的建立時間起算：還沒到",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, G / 5n, NOW - 30_000, sent(NOW - 30_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN }, market: mkt(G, G / 10n) }),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "計時從最後一個版本的建立時間起算：到了",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, G / 5n, NOW - 60_000, sent(NOW - 60_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN }, market: mkt(G, G / 10n) }),
    expect: { type: "bump" },
  },
  {
    name: "Gasless 代送（bump: false）：不加價",
    rec: R([V(1, G, G / 10n, T0, sent(T0))]),
    obs: O({ broadcast: { hash: h(1), result: CLASS.BELOW_MINIMUM } }),
    policy: { bump: false },
    expect: { type: "wait" },
  },
];
for (const c of RULE7) test(`規則 7：${c.name}`, () => check(c));

// ── 第四輪審查 U-5：只得到餘額不足或可重試的結果時不加價；U-9：已到上限時不讀行情 ──

const U_BUMP = [
  {
    name: "U-5 只得到餘額不足：計時到了也不加價（手續費不是原因）",
    rec: R([V(1, G, G / 10n, T0, refused(NOW - 1_000, CLASS.INSUFFICIENT_FUNDS))]),
    obs: O(),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "U-5 只得到可重試的結果（沒有送達）：不加價",
    rec: R([V(1, G, G / 10n, T0, [{ result: CLASS.RETRYABLE, at: NOW - 1_000 }])]),
    obs: O(),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "U-5 被接受過：從第一次被接受的時間起計時（之前餘額不足的時間不算）",
    rec: R([V(1, G, G / 10n, T0, [{ result: CLASS.INSUFFICIENT_FUNDS, at: T0 }, { result: CLASS.ACCEPTED, at: NOW - 30_000 }])]),
    obs: O({ market: mkt(G, G / 10n), broadcast: { hash: h(1), result: CLASS.KNOWN } }),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "U-5 被接受後等滿 bumpAfterMs 仍沒上鏈：加價",
    rec: R([V(1, G, G / 10n, T0, [{ result: CLASS.INSUFFICIENT_FUNDS, at: T0 }, { result: CLASS.ACCEPTED, at: NOW - 60_000 }])]),
    obs: O({ market: mkt(G, G / 10n), broadcast: { hash: h(1), result: CLASS.KNOWN } }),
    expect: { type: "bump" },
  },
  {
    name: "U-5 出現過低於最低價格：計時從最後一個版本的建立時間起算",
    rec: R([V(1, G, G / 10n, T0, refused(NOW - 1_000, CLASS.BELOW_MINIMUM))], { belowMinimum: 1 }),
    obs: O({ market: mkt(G, G / 10n) }),
    expect: { type: "bump" },
  },
  {
    name: "U-9 已到上限：不論行情都建立不了新版本，不要求觀察行情",
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 195n) / 100n, (G * 195n) / 1000n, NOW - 61_000, sent(NOW - 61_000))]),
    obs: O({ broadcast: { hash: h(2), result: CLASS.KNOWN } }),
    expect: { type: "wait", reason: "fee-cap" },
    record: { capAlerted: true },
    alerts: ["fee_cap_reached"],
  },
];
for (const c of U_BUMP) test(`規則 1、7（第四輪）：${c.name}`, () => check(c));

// ── 第五輪審查 V-5：從未被接受、但每次都得到「替換交易出價過低」：池中有另一筆同 nonce 的交易佔住，要加價才能取代 ──

const V_BUMP = [
  {
    name: "V-5 從未被接受、出現過替換交易出價過低、計時到了：加價（才能取代池中佔住 nonce 的交易）",
    rec: R([V(1, G, G / 10n, T0, refused(NOW - 1_000, CLASS.REPLACEMENT_UNDERPRICED))]),
    obs: O(),
    expect: { type: "need", need: "market" },
  },
  {
    name: "V-5 計時從最後一個版本的建立時間起算：還沒到時等待",
    rec: R([V(1, G, G / 10n, NOW - 30_000, refused(NOW - 1_000, CLASS.REPLACEMENT_UNDERPRICED))]),
    obs: O(),
    expect: { type: "wait", reason: "in-flight" },
  },
  {
    name: "V-5 被拒的加價版本（替換交易出價過低）之後仍要等滿計時，再以最高版本為基準加價",
    rec: R([
      V(1, G, G / 10n, T0, refused(T0, CLASS.REPLACEMENT_UNDERPRICED)),
      V(2, (G * 12n) / 10n, (G * 12n) / 100n, NOW - 61_000, refused(NOW - 1_000, CLASS.REPLACEMENT_UNDERPRICED)),
    ]),
    obs: O({ market: mkt(G, G / 10n) }),
    expect: { type: "bump", base: h(2) },
  },
];
for (const c of V_BUMP) test(`規則 1、7（第五輪）：${c.name}`, () => check(c));

test("V-10 廣播紀錄在 normalizeRecord 整理一次；由舊資料推得的那一筆（legacy）在之後的記錄中保留標記", () => {
  const raw = {
    nonce: "7",
    versions: [
      {
        ...V(1, G, G / 10n, T0),
        broadcasts: [
          { result: CLASS.ACCEPTED, error: null, first: 1, last: 1, count: 1, legacy: true },
          { result: CLASS.RETRYABLE, error: "timeout", first: 2, last: 2, count: 1 },
          { result: CLASS.RETRYABLE, error: "timeout", first: 3, last: 3, count: 1 },
        ],
      },
    ],
  };
  const rec = txpool.normalizeRecord(raw);
  assert.deepEqual(
    rec.versions[0].broadcasts.map((b) => [b.result, b.count, b.first, b.last, b.legacy === true]),
    [
      [CLASS.ACCEPTED, 1, 1, 1, true],
      [CLASS.RETRYABLE, 2, 2, 3, false],
    ],
    "summarized once when the record is read"
  );
  const next = txpool.recordBroadcast(rec, h(1), CLASS.ACCEPTED, 10);
  const accepted = next.versions[0].broadcasts.find((b) => b.result === CLASS.ACCEPTED);
  assert.deepEqual([accepted.count, accepted.first, accepted.last, accepted.legacy], [2, 1, 10, true], "the legacy marker survives later broadcasts");
  assert.equal(txpool.latestBroadcast(next.versions[0]).result, CLASS.ACCEPTED);
  assert.equal(txpool.firstAcceptedAt(next), 1);
});

// ── 規則 6：比較後寫入（txrunner）─────────────

/** 記憶體中的紀錄與節點；save 比較版本號。otherWriter：第一次 save 之前，另一個行程先寫入（例如建立了自己的新版本） */
function memIo({ rec, pool = new Set(), otherWriter = null, nonce = 7 }) {
  let stored = { ...rec, _v: 1 };
  const sends = [];
  let first = true;
  return {
    sends,
    stored: () => stored,
    io: {
      async load() {
        return JSON.parse(JSON.stringify(stored));
      },
      async save(r) {
        if (first && otherWriter) {
          first = false;
          stored = { ...otherWriter(stored), _v: stored._v + 1 };
        }
        if (r._v !== stored._v) throw Object.assign(new Error("conflict"), { code: "STORE_CONFLICT" });
        stored = { ...JSON.parse(JSON.stringify(r)), _v: r._v + 1 };
        return { ...r, _v: r._v + 1 };
      },
      nonce: async () => nonce,
      receipt: async () => null,
      inPool: async (hash) => pool.has(hash),
      market: async () => mkt(G, G / 10n),
      send: async (raw) => void sends.push(raw),
      sign: async (fees) => ({ hash: h(900 + sends.length), raw: "0xsigned-" + fees.maxFeePerGas }),
      now: () => NOW,
    },
  };
}

test("規則 6（T-9）：新版本保存失敗（另一個行程剛更新紀錄）就不廣播它；重新讀取後依新的紀錄判定，不再建立版本", async () => {
  const rec = { ...R([V(1, G, G / 10n, T0, sent(T0))]), _v: 1 };
  const other = V(2, (G * 12n) / 10n, G / 5n, NOW, sent(NOW)); // 另一個行程剛建立、剛送出的版本
  const m = memIo({ rec, otherWriter: (s) => ({ ...s, versions: [...s.versions, other] }) });
  const r = await txrunner.runRound(m.io, JSON.parse(JSON.stringify(rec)), { ...P, rebroadcastMs: 60_000 });
  assert.equal(r.outcome, "pending", show(r));
  assert.ok(!m.sends.some((raw) => raw.startsWith("0xsigned-")), `the unsaved version was never broadcast: ${show(m.sends)}`);
  assert.deepEqual(m.stored().versions.map((v) => v.hash), [h(1), h(2)], "no extra version");
});

test("規則 6：結算的寫入衝突用完重試次數時回報 pending（下一輪重新讀取），不依舊的資料結案", async () => {
  const rec = { ...R([V(1, G, G / 10n, NOW - 1, sent(NOW - 20_000))]), _v: 1 };
  let v = 1;
  const io = {
    load: async () => ({ ...JSON.parse(JSON.stringify(rec)), _v: v }),
    save: async () => {
      v++; // 每次都被另一個行程搶先
      throw Object.assign(new Error("conflict"), { code: "STORE_CONFLICT" });
    },
    nonce: async () => 7,
    receipt: async () => null,
    inPool: async () => true,
    market: async () => mkt(G, G / 10n),
    send: async () => {},
    sign: async () => ({ hash: h(5), raw: "0x05" }),
    now: () => NOW,
  };
  const r = await txrunner.runRound(io, null, P);
  assert.equal(r.outcome, "pending");
  assert.equal(r.reason, "conflict");
});

test("執行端：一輪的觀察順序是先 nonce、再收據；需要時才查交易池與行情", async () => {
  const calls = [];
  const rec = { ...R([V(1, G, G / 10n, T0, refused(T0, CLASS.REJECTED))], { rejections: 3 }), _v: 1 };
  const io = {
    load: async () => rec,
    save: async (r) => ({ ...r, _v: r._v + 1 }),
    nonce: async () => (calls.push("nonce"), 7),
    receipt: async () => (calls.push("receipt"), null),
    inPool: async () => (calls.push("pool"), true),
    market: async () => (calls.push("market"), mkt(G, G / 10n)),
    send: async () => void calls.push("send"),
    sign: async () => (calls.push("sign"), { hash: h(9), raw: "0x09" }),
    now: () => NOW,
  };
  const r = await txrunner.runRound(io, rec, P);
  assert.deepEqual(calls.slice(0, 2), ["nonce", "receipt"]);
  assert.ok(calls.includes("pool"), "rejections reached the limit: the pool is checked");
  assert.equal(r.outcome, "pending");
});

// ── 第四輪審查：執行端 ────────────────────────

/** 可程式化的節點與 store：記下每一個呼叫；send 的回應由 node.reply(raw) 決定 */
function fakeChain({ rec, node = {}, store = {} }) {
  const calls = [];
  let stored = { ...JSON.parse(JSON.stringify(rec)), _v: 1 };
  let signed = 0;
  let inflight = 0;
  let maxInflight = 0;
  const io = {
    async load() {
      calls.push("load");
      return JSON.parse(JSON.stringify(stored));
    },
    async save(r) {
      calls.push("save");
      if (store.save) await store.save(r);
      if (r._v !== stored._v) throw Object.assign(new Error("conflict"), { code: "STORE_CONFLICT" });
      stored = { ...JSON.parse(JSON.stringify(r)), _v: r._v + 1 };
      return { ...r, _v: r._v + 1 };
    },
    nonce: async () => (calls.push("nonce"), node.nonce ?? 7),
    async receipt(hash) {
      calls.push("receipt");
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setImmediate(r));
      inflight--;
      if (node.receiptError) throw new Error("timeout");
      return node.mined && node.mined(hash) ? { status: 1, hash } : null;
    },
    inPool: async (hash) => (calls.push("pool"), node.inPool ? node.inPool(hash) : true),
    market: async () => (calls.push("market"), node.market || mkt(G, G / 10n)),
    async send(raw) {
      calls.push("send:" + raw);
      const e = node.reply && node.reply(raw);
      if (e) throw e;
    },
    async sign(fees) {
      calls.push("sign");
      if (node.signError) throw node.signError;
      signed++;
      return { hash: h(800 + signed), raw: "0xv" + (signed + 1) + "-" + fees.maxFeePerGas };
    },
    now: () => node.now ?? NOW,
    chainNow: async () => (calls.push("chainNow"), node.chainNow ?? CHAIN),
  };
  return { io, calls, stored: () => stored, maxInflight: () => maxInflight };
}

test("U-7 簽名逾時：不拋錯，這一輪以 pending（sign-failed）結束；這一輪重送的結果仍寫回，下一輪重試", async () => {
  const rec = R([V(1, G, G / 10n, T0, sent(T0))]);
  const c = fakeChain({ rec, node: { signError: Object.assign(new Error("signer request timed out"), { code: "TIMEOUT" }) } });
  const r = await txrunner.runRound(c.io, { ...JSON.parse(JSON.stringify(rec)), _v: 1 }, P);
  assert.equal(r.outcome, "pending", show(r));
  assert.equal(r.reason, "sign-failed");
  assert.equal(r.ioErrors, 1);
  assert.deepEqual(c.calls.filter((x) => x.startsWith("send:")), ["send:0xraw1"], "the top version was rebroadcast");
  assert.equal(c.stored().versions[0].broadcasts.find((b) => b.result === CLASS.ACCEPTED).count, 2, "the rebroadcast result was saved");
});

test("U-7 保存失敗（EIO）：不拋錯，沒保存成功的新版本不廣播；已保存的版本留在紀錄", async () => {
  const rec = R([V(1, G, G / 10n, T0, sent(T0))]);
  const eio = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
  const c = fakeChain({ rec, store: { save: async () => { throw eio; } } });
  const r = await txrunner.runRound(c.io, { ...JSON.parse(JSON.stringify(rec)), _v: 1 }, P);
  assert.equal(r.outcome, "pending", show(r));
  assert.equal(r.reason, "save-failed");
  assert.equal(r.ioErrors, 1);
  assert.ok(c.calls.includes("sign"), "a new version was signed");
  assert.deepEqual(c.calls.filter((x) => x.startsWith("send:")), ["send:0xraw1"], "only the saved version was broadcast");
  assert.deepEqual(r.record.versions.map((v) => v.hash), [h(1)], "the unsaved version is not in the returned record");
  assert.equal(c.stored().versions.length, 1);
});

test("U-7 只是等待時的保存失敗（EIO）：不拋錯，回報 save-failed", async () => {
  const rec = R([V(1, G, G / 10n, NOW - 1_000, sent(NOW - 20_000))]);
  const c = fakeChain({ rec, store: { save: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); } } });
  const r = await txrunner.runRound(c.io, { ...JSON.parse(JSON.stringify(rec)), _v: 1 }, P);
  assert.deepEqual([r.outcome, r.reason, r.ioErrors], ["pending", "save-failed", 1]);
  assert.equal(r.record.versions[0].broadcasts.find((b) => b.result === CLASS.ACCEPTED).count, 2, "the round's result is kept in memory");
});

test("U-5 餘額不足一段時間後補足：上鏈的是第一版的手續費（不是上限）", async () => {
  let now = NOW;
  let funded = false;
  const first = R([V(1, G, G / 10n, now)], { settleBy: CHAIN + 86_400 });
  let mined = null;
  const c = fakeChain({
    rec: first,
    node: {
      get now() {
        return now;
      },
      reply: (raw) => (funded ? ((mined = mined || raw), null) : Object.assign(new Error("insufficient funds for gas * price + value: have 0 want 1"), { code: "INSUFFICIENT_FUNDS" })),
      mined: () => mined !== null,
      inPool: () => false,
    },
  });
  const policy = { ...P, bumpAfterMs: 60_000, maxFeeMultiplier: 5, rebroadcastMs: 10_000 };
  let rec = { ...JSON.parse(JSON.stringify(first)), _v: 1 };
  let outcome;
  for (let i = 0; i < 120 && outcome !== "mined"; i++) {
    if (i === 60) funded = true; // 10 分鐘之後補足
    const r = await txrunner.runRound(c.io, rec, policy);
    outcome = r.outcome;
    rec = r.record;
    now += 10_000;
  }
  assert.equal(outcome, "mined");
  assert.equal(mined, "0xraw1", `mined the first version, not a bumped one (signed ${c.calls.filter((x) => x === "sign").length})`);
  assert.equal(c.calls.filter((x) => x === "sign").length, 0, "no version was signed while the gas account could not pay");
});

test("U-9 一輪的 RPC 次數：上鏈的一輪不讀鏈上時間；已到上限不讀行情；各版本的收據同時查詢", async () => {
  // 上鏈：nonce＋收據（之前另讀一次鏈上時間）
  const minedRec = R([V(1, G, G / 10n, NOW - 1_000, sent(NOW - 1_000))], { settleBy: CHAIN + 86_400 });
  const a = fakeChain({ rec: minedRec, node: { mined: () => true } });
  assert.equal((await txrunner.runRound(a.io, { ...minedRec, _v: 1 }, P)).outcome, "mined");
  assert.deepEqual(a.calls, ["nonce", "receipt"]);

  // 在途、計時到期、已到上限：nonce＋收據×2＋鏈上時間，不讀行情（之前另讀一次行情）
  const capRec = R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 195n) / 100n, (G * 195n) / 1000n, NOW - 61_000, sent(NOW - 1_000))], { settleBy: CHAIN + 86_400 });
  const b = fakeChain({ rec: capRec });
  const rb = await txrunner.runRound(b.io, { ...capRec, _v: 1 }, P);
  assert.equal(rb.reason, "fee-cap");
  assert.deepEqual(b.calls.filter((x) => x !== "save"), ["nonce", "receipt", "receipt", "chainNow"]);
  assert.equal(b.maxInflight(), 2, "the receipts of the two versions were queried at the same time");
});

// ── 只有一份規則 ─────────────────────────────

test("sdk、Gateway 的結算與 Gasless 代送都只用共用的規則：沒有各自的分類、加價或被取代的判定", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", "..", p), "utf8");
  for (const p of ["sdk/provider/settle.js", "src/workers/settlementPoster.js", "src/workers/gaslessRelayer.js"]) {
    const src = read(p);
    assert.match(src, /require\("(\.\.\/common|\.\.\/\.\.\/sdk\/common)\/txrunner"\)/, `${p} uses the shared runner`);
    assert.doesNotMatch(src, /replacement transaction underpriced|nonce too low|already known/i, `${p} has no error strings of its own`);
    assert.doesNotMatch(src, /getTransactionCount\([^)]*"latest"\)\s*;?\s*\n[^\n]*>\s*[a-z.]*[Nn]once/, `${p} has no replaced check of its own`);
  }
  assert.doesNotMatch(read("sdk/common/txpool.js"), /require\(/, "the state machine has no dependencies (no RPC)");
});
