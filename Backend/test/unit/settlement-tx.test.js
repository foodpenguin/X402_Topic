// test/unit/settlement-tx.test.js
// Gateway 結算代送的在途紀錄：資料列的轉換與比較後寫入的條件（src/workers/settlementTx.js；第四輪審查 U-10）。
// 純函式，不需要資料庫：這些規則原本只在整合測試中被執行到。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const txpool = require("../../sdk/common/txpool");
const { OPEN, isLegacy, recordOf, earliestDeadline, stateOf, saveUpdate, droppedUpdate, minedUpdate } = require("../../src/workers/settlementTx");

const G = 1_000_000_000n;
const sender = ethers.Wallet.createRandom();
const sign = (maxFee, tip) =>
  sender.signTransaction({ type: 2, chainId: 84532, nonce: 7, to: ethers.ZeroAddress, data: "0x", gasLimit: 100000n, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip });

async function legacyRow() {
  const raw1 = await sign(G, G / 10n);
  const raw2 = await sign((G * 12n) / 10n, (G * 12n) / 100n);
  return {
    id: "stx-1",
    txNonce: 7,
    txHash: ethers.keccak256(raw1),
    rawTx: raw1,
    replacements: [{ txHash: ethers.keccak256(raw2), rawTx: raw2, signedAt: "2026-10-01T00:01:00.000Z", status: "underpriced" }],
    txState: null,
    txRev: 3,
    status: "SENDING",
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    sentAt: new Date("2026-10-01T00:00:05.000Z"),
  };
}

test("recordOf：第三輪之前的資料列（沒有 txState）由 rawTx 與 replacements 組出版本；有期限時第一版視為可能已被接受", async () => {
  const row = await legacyRow();
  assert.equal(isLegacy(row), true);
  const rec = recordOf(row, { legacySettleBy: 2_000_000_000 });
  assert.equal(rec.nonce, 7);
  assert.equal(rec._rev, 3, "the compare-and-set version is txRev");
  assert.deepEqual(rec.versions.map((v) => v.hash), [row.txHash, row.replacements[0].txHash]);
  assert.equal(rec.versions[0].maxFeePerGas, String(G));
  assert.equal(rec.versions[1].signedAt, Date.parse("2026-10-01T00:01:00.000Z"));
  assert.deepEqual(rec.versions[0].broadcasts.map((b) => [b.result, b.first, b.legacy]), [[txpool.CLASS.ACCEPTED, row.sentAt.getTime(), true]]);
  assert.deepEqual(rec.versions[1].broadcasts, [], "the old status marker is not used");
  assert.equal(rec.settleBy, 2_000_000_000, "the deadline computed from the items");
  assert.equal(txpool.firstAcceptedAt(rec), row.sentAt.getTime());
});

const legacyObs = (rec, extra = {}) => ({
  now: Date.parse("2026-10-01T01:00:00.000Z"),
  chainNow: 2_000_000_000,
  nonce: 7,
  receipt: null,
  receiptsKnown: true,
  broadcast: null,
  created: false,
  pool: Object.fromEntries(rec.versions.map((v) => [v.hash, false])),
  ...extra,
});

test("V-4 舊資料列：由項目的結算期限算出 settleBy；期限過後、兩次都不在交易池時放棄（原本 settleBy 為 null，永遠不放棄）", async () => {
  const rec = { ...recordOf(await legacyRow(), { legacySettleBy: 1_999_999_000 }), absentSince: 1_000 };
  const out = txpool.step(rec, legacyObs(rec), { absentRecheckMs: 1 });
  assert.equal(out.action.type, "abandon", JSON.stringify(out.action));
  assert.match(out.action.reason, /deadline has passed/);
});

test("V-4 舊資料列：期限算不出來時視為從未被接受，連續被拒達上限、兩次都不在交易池時放棄", async () => {
  const rec = { ...recordOf(await legacyRow(), { legacySettleBy: null }), rejections: 5, absentSince: 1_000 };
  assert.equal(rec.settleBy, null);
  assert.equal(txpool.firstAcceptedAt(rec), null, "not treated as possibly accepted");
  assert.deepEqual(rec.versions[0].broadcasts, []);
  const out = txpool.step(rec, legacyObs(rec, { chainNow: undefined }), { absentRecheckMs: 1, maxRejections: 5 });
  assert.equal(out.action.type, "abandon", JSON.stringify(out.action));
  assert.match(out.action.reason, /rejected 5 times/);
});

test("V-4 earliestDeadline：項目中最早的結算期限（秒）；沒有期限的項目略過，全部沒有時為 null", () => {
  assert.equal(earliestDeadline([new Date(3_000_000), null, new Date(2_000_500)]), 2_000);
  assert.equal(earliestDeadline([null, undefined]), null);
  assert.equal(earliestDeadline([]), null);
});

test("後續第 1 項：被第四輪存回過的舊列（有 versions、沒有 settleBy）也當舊列處理：由項目補上期限，期限過後放棄（原本永遠不放棄）", async () => {
  const row = await legacyRow();
  // 第四輪的程式讀到舊列後存回：txState 有 versions 與「被接受」的紀錄（沒有 legacy 標記），沒有 settleBy
  const v1 = { ...recordOf(row, { legacySettleBy: 1 }).versions[0] };
  v1.broadcasts = v1.broadcasts.map(({ legacy, ...b }) => b);
  const round4 = { ...row, txState: { nonce: 7, versions: [v1], rejections: 0, absentSince: null } };
  assert.equal(isLegacy(round4), true, "no settleBy means the deadline must come from the items");

  const rec = { ...recordOf(round4, { legacySettleBy: 1_999_999_000 }), absentSince: 1_000 };
  assert.equal(rec.settleBy, 1_999_999_000);
  const out = txpool.step(rec, legacyObs(rec), { absentRecheckMs: 1 });
  assert.equal(out.action.type, "abandon", JSON.stringify(out.action));
  assert.match(out.action.reason, /deadline has passed/);
});

test("後續第 1 項：被第四輪存回過的舊列、期限算不出來時，所有「被接受」的紀錄都不採用（沒有 legacy 標記也一樣），連續被拒後放棄", async () => {
  const row = await legacyRow();
  const v1 = { ...recordOf(row, { legacySettleBy: 1 }).versions[0] };
  v1.broadcasts = v1.broadcasts.map(({ legacy, ...b }) => b);
  const round4 = { ...row, txState: { nonce: 7, versions: [v1], rejections: 5, absentSince: 1_000 } };

  const rec = recordOf(round4, { legacySettleBy: null });
  assert.equal(txpool.firstAcceptedAt(rec), null, "not treated as possibly accepted");
  const out = txpool.step(rec, legacyObs(rec, { chainNow: undefined }), { absentRecheckMs: 1, maxRejections: 5 });
  assert.equal(out.action.type, "abandon", JSON.stringify(out.action));
});

test("後續第 1 項：新列（有 settleBy）不是舊列，recordOf 不改動它的廣播紀錄", async () => {
  const row = await legacyRow();
  const state = { ...txpool.newRecord({ nonce: 7, hash: row.txHash, raw: row.rawTx, fees: { type: 2, maxFeePerGas: G, maxPriorityFeePerGas: G / 10n }, signedAt: 1, settleBy: 2_000_000_000 }) };
  state.versions[0].broadcasts = [{ result: txpool.CLASS.ACCEPTED, count: 1, first: 5, last: 5, error: null }];
  const fresh = { ...row, txState: state };
  assert.equal(isLegacy(fresh), false);
  assert.equal(txpool.firstAcceptedAt(recordOf(fresh, { legacySettleBy: null })), 5);
});

test("審查後：期限補不上的舊列只處理一次；寫回後再讀取時，之後記錄的「被接受」照常採用（原本每次讀取都移除，永遠不加價也不放棄）", async () => {
  const row = await legacyRow();
  const first = recordOf(row, { legacySettleBy: null });
  assert.equal(first.legacyChecked, true);
  assert.equal(txpool.firstAcceptedAt(first), null);
  // 之後這一版被節點接受並寫回
  first.versions[0].broadcasts = [{ result: txpool.CLASS.ACCEPTED, count: 1, first: 5_000, last: 5_000, error: null }];
  const saved = { ...row, txState: stateOf(first) };
  assert.equal(isLegacy(saved), false, "already handled: no deadline lookup and no alert on every poll");
  assert.equal(txpool.firstAcceptedAt(recordOf(saved, { legacySettleBy: null })), 5_000, "the later acceptance is kept");
});

test("recordOf：有 txState 時照它組出（不看 txHash／replacements）", async () => {
  const row = await legacyRow();
  const state = { ...txpool.newRecord({ nonce: 7, hash: row.txHash, raw: row.rawTx, fees: { type: 2, maxFeePerGas: G, maxPriorityFeePerGas: G / 10n }, signedAt: 1, settleBy: 2_000_000_000 }), rejections: 2, absentSince: 5 };
  const rec = recordOf({ ...row, txState: state, replacements: [] });
  assert.deepEqual(stateOf(rec), state);
  assert.equal(rec._rev, 3);
});

test("U-2：舊資料列在期限將至、兩次都不在交易池時也不放棄（可能仍在別的節點的交易池）", async () => {
  const rec = { ...recordOf(await legacyRow(), { legacySettleBy: 2_000_000_500 }), absentSince: 1_000 };
  const now = Date.parse("2026-10-01T01:00:00.000Z");
  const out = txpool.step(rec, { now, chainNow: 2_000_000_000, nonce: 7, receipt: null, receiptsKnown: true, broadcast: null, created: false, pool: { [rec.versions[0].hash]: false, [rec.versions[1].hash]: false } }, { absentRecheckMs: 1 });
  assert.notEqual(out.action.type, "abandon", JSON.stringify(out.action));
});

test("saveUpdate：只寫入同一筆、未結案、txRev 等於讀到的版本號的列；廣播過才轉為 SENDING，error 取最高版本最近一次的結果", async () => {
  const row = { ...(await legacyRow()), status: "PENDING", sentAt: null };
  let rec = { ...txpool.newRecord({ nonce: 7, hash: row.txHash, raw: row.rawTx, fees: { type: 2, maxFeePerGas: G, maxPriorityFeePerGas: G / 10n }, signedAt: 1 }), _rev: 3 };
  let u = saveUpdate(row, rec);
  assert.deepEqual(u.where, { id: "stx-1", txRev: 3, status: { in: OPEN } });
  assert.equal(u.data.status, undefined, "not broadcast yet: stays PENDING");
  assert.equal(u.data.error, undefined);
  assert.deepEqual(u.data.txRev, { increment: 1 });

  rec = txpool.recordBroadcast(rec, row.txHash, txpool.CLASS.REJECTED, 2_000, "exceeds block gas limit");
  u = saveUpdate(row, rec);
  assert.equal(u.data.status, "SENDING", "broadcast (whatever the result): outcome unknown");
  assert.equal(u.data.sentAt.getTime(), 2_000);
  assert.equal(u.data.error, "broadcast: exceeds block gas limit");

  rec = txpool.recordBroadcast(rec, row.txHash, txpool.CLASS.KNOWN, 3_000);
  u = saveUpdate(row, rec);
  assert.equal(u.data.error, null, "accepted: the error is cleared");
  assert.equal(u.data.sentAt.getTime(), 2_000, "sentAt is the first broadcast");

  const raw2 = await sign(2n * G, G / 5n);
  rec = txpool.addVersion(rec, { hash: ethers.keccak256(raw2), raw: raw2, fees: { type: 2, maxFeePerGas: 2n * G, maxPriorityFeePerGas: G / 5n }, signedAt: 4_000 });
  u = saveUpdate(row, rec);
  assert.deepEqual(u.data.replacements.map((r) => r.txHash), [ethers.keccak256(raw2)], "replacements mirror the versions after the first");
  assert.equal(u.data.error, undefined, "the highest version has not been broadcast yet");
  assert.equal(u.data.txState._rev, undefined, "the compare-and-set version is not stored in txState");
});

test("droppedUpdate：以判定時讀到的 txRev 比較後寫入（另一個 worker 剛改動時不結案）", async () => {
  const row = await legacyRow();
  const rec = { ...recordOf(row), _rev: 9 };
  const u = droppedUpdate(row, rec, "abandoned: rejected 5 times in a row by the node");
  assert.deepEqual(u.where, { id: "stx-1", txRev: 9, status: { in: OPEN } });
  assert.equal(u.data.status, "DROPPED");
  assert.equal(u.data.error, "abandoned: rejected 5 times in a row by the node");
  assert.deepEqual(u.data.txRev, { increment: 1 });
});

test("minedUpdate：上鏈是事實（不比較 txRev）；上鏈的是重簽的版本時改寫 txHash／rawTx，replacements 是其餘的版本", async () => {
  const row = await legacyRow();
  const rec = recordOf(row);
  const receipt = { status: 1, blockNumber: 42 };
  const minedAt = new Date(0);

  const same = minedUpdate(row, rec, { hash: row.txHash, receipt, applied: 2, skipped: 1, minedAt });
  assert.deepEqual(same.where, { id: "stx-1", status: { in: OPEN } });
  assert.equal(same.data.status, "MINED");
  assert.equal(same.data.blockNumber, 42n);
  assert.deepEqual([same.data.appliedCount, same.data.skippedCount, same.data.error], [2, 1, null]);
  assert.equal(same.data.txHash, undefined, "the first version was mined: txHash is unchanged");

  const v2 = rec.versions[1];
  const other = minedUpdate(row, rec, { hash: v2.hash, receipt: { status: 0, blockNumber: 43 }, applied: 0, skipped: 0, minedAt });
  assert.equal(other.data.txHash, v2.hash);
  assert.equal(other.data.rawTx, v2.raw);
  assert.deepEqual(other.data.replacements.map((r) => r.txHash), [row.txHash]);
  assert.equal(other.data.error, "transaction reverted");
});
