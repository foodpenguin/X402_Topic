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
    rec: R([V(1, G, G / 10n, T0, sent(T0)), V(2, (G * 12n) / 10n, G / 5n, NOW - 20_000, refused(NOW - 20_000, CLASS.REJECTED))], { rejections: 3, absentSince: NOW - 60_000 }),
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
  assert.equal(rec.versions[0].broadcasts.length, 6, "every broadcast result is kept (consecutive identical ones merged)");
  assert.equal(txpool.alertFor(rec, h(1), CLASS.INSUFFICIENT_FUNDS, "x").type, "insufficient_funds");
  assert.equal(txpool.alertFor(rec, h(1), CLASS.BELOW_MINIMUM, "x").type, "below_minimum_price");
  assert.equal(txpool.alertFor(rec, h(1), CLASS.REJECTED, "x"), null);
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
  const rec = { ...R([V(1, G, G / 10n, T0, sent(T0))], { rejections: 3 }), _v: 1 };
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
