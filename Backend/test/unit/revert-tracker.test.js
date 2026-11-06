// test/unit/revert-tracker.test.js
// 結算批次上鏈後執行失敗的追蹤（src/workers/revertTracker.js；審查第五輪後的第 3、4、6 項）

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { RevertTracker } = require("../../src/workers/revertTracker");

const H = 60 * 60 * 1000;
const make = () => new RevertTracker({ windowMs: () => 3 * H, holdMs: () => 2 * H });

test("第 3 項：連續失敗以時間窗判定，中間插進幾輪沒送這些憑證的執行（例如 Exit 的緊急結算）也不會中斷計數", () => {
  const t = make();
  t.reverted(["a", "b"], 0);
  assert.deepEqual(t.suspects(1), [], "one failure is not enough");
  // 一小時後同一批再失敗；中間有多少輪別的執行都沒關係
  t.reverted(["a", "b"], 1 * H);
  assert.deepEqual(t.suspects(1 * H + 1).sort(), ["a", "b"]);
  // 超過時間窗才再失敗：重新計數
  const u = make();
  u.reverted(["a"], 0);
  u.reverted(["a"], 4 * H);
  assert.deepEqual(u.suspects(4 * H + 1), []);
});

test("第 6 項：每筆交易的批次大小分開記錄；下一批是其中最小的一半，至少 1 筆", () => {
  const t = make();
  // 同一輪有兩筆失敗的交易，各 10 筆：大小記 10，不是 20
  const first = Array.from({ length: 10 }, (_, i) => `x${i}`);
  const second = Array.from({ length: 10 }, (_, i) => `y${i}`);
  t.reverted(first, 0);
  t.reverted(second, 0);
  t.reverted(first, H);
  t.reverted(second, H);
  assert.equal(t.nextSize(t.suspects(H + 1)), 5);
  const v = make();
  v.reverted(["a", "b", "c"], 0);
  v.reverted(["a"], H);
  assert.equal(v.nextSize(["a", "b"]), 1, "the smallest is 1: half of 1 is still 1");
});

test("第 4 項：單獨送出仍失敗時暫停自動重送；期滿後再試，再失敗時暫停時間加倍，有上限；暫停中的不算可疑", () => {
  const t = make();
  t.reverted(["a", "b"], 0);
  t.reverted(["a", "b"], H);
  const held = t.reverted(["a"], H + 1); // 只送 a 一筆，仍失敗
  assert.deepEqual(held, ["a"]);
  assert.deepEqual(t.held(H + 2), ["a"]);
  assert.deepEqual(t.suspects(H + 2), ["b"], "the held one is not resent; the others still are");
  assert.equal(t.get("a").heldUntil, H + 1 + 2 * H);
  // 期滿後再試又失敗：4 小時
  const again = 3 * H + 2;
  assert.deepEqual(t.held(again), []);
  t.reverted(["a"], again);
  assert.equal(t.get("a").heldUntil, again + 4 * H);
  // 上限：2 小時的 8 倍
  let at = again;
  for (let i = 0; i < 6; i++) {
    at = t.get("a").heldUntil + 1;
    t.reverted(["a"], at);
  }
  assert.equal(t.get("a").heldUntil - at, 16 * H);
});

test("第 4 項：批次本來就只有 1 筆、第一次失敗時不暫停（佇列裡只有一張時，失敗多半是系統性的原因）；同一筆單獨再失敗才暫停", () => {
  const t = make();
  assert.deepEqual(t.reverted(["a"], 0), []);
  assert.deepEqual(t.held(1), []);
  assert.deepEqual(t.reverted(["a"], H), ["a"]);
  assert.deepEqual(t.held(H + 1), ["a"]);
});

test("曾被暫停過的憑證期滿後仍是可疑的，即使暫停的時間已超過時間窗（不回到一般批次）", () => {
  const t = make();
  t.reverted(["a", "b"], 0);
  t.reverted(["a", "b"], H);
  t.reverted(["a"], H + 1); // 暫停 2 小時
  const at = t.get("a").heldUntil + 1;
  t.reverted(["a"], at); // 再暫停 4 小時，超過 3 小時的時間窗
  const after = t.get("a").heldUntil + 1;
  assert.deepEqual(t.held(after), []);
  assert.ok(t.suspects(after).includes("a"), "still sent alone, not in a full batch");
});

test("prune 只清除沒有被暫停過、超過時間窗的紀錄；forget 清除指定的", () => {
  const t = make();
  t.reverted(["a", "b"], 0);
  t.reverted(["c"], 0);
  t.reverted(["c"], H); // c 被暫停
  t.prune(5 * H);
  assert.equal(t.get("a"), null);
  assert.ok(t.get("c"), "a held item is kept");
  t.forget(["c"]);
  assert.equal(t.get("c"), null);
});

test("上鏈成功的憑證清除紀錄", () => {
  const t = make();
  t.reverted(["a", "b"], 0);
  t.reverted(["a", "b"], H);
  t.mined(["a"]);
  assert.equal(t.get("a"), null);
  assert.deepEqual(t.suspects(H + 1), ["b"]);
});
