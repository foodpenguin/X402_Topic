// test/unit/loop.test.js
// 背景工作的共用迴圈（src/workers/loop.js）：第一輪的時機。

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeLoop } = require("../../src/workers/loop");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 60 * 60 * 1000;

test("背景迴圈：firstDelayMs 讓第一輪在啟動後不久執行，不等滿一個間隔，之後回到原本的間隔", async () => {
  let runs = 0;
  const loop = makeLoop("test", () => HOUR, async () => void runs++);
  await loop.start({ immediate: false, firstDelayMs: 20 });
  assert.equal(runs, 0, "start() does not wait for the first round");
  await sleep(200);
  assert.equal(runs, 1, "the first round ran once; the next one is an interval away");
  await loop.stop();
});

test("背景迴圈：沒有給 firstDelayMs 時第一輪等滿一個間隔；firstDelayMs 不會比間隔長", async () => {
  let slow = 0;
  const a = makeLoop("test", () => HOUR, async () => void slow++);
  await a.start({ immediate: false });
  let fast = 0;
  const b = makeLoop("test", () => 20, async () => void fast++);
  await b.start({ immediate: false, firstDelayMs: HOUR });
  await sleep(200);
  assert.equal(slow, 0);
  assert.ok(fast >= 1, "the interval caps the first delay");
  await a.stop();
  await b.stop();
});

test("背景迴圈：immediate 仍會先跑完第一輪才返回；第一輪出錯不會中止之後的排程", async () => {
  let runs = 0;
  const loop = makeLoop("test", () => 20, async () => {
    runs++;
    if (runs === 1) throw new Error("first round fails");
  });
  const origError = console.error;
  console.error = () => {}; // 迴圈會把錯誤寫進日誌
  try {
    await loop.start({ immediate: false, firstDelayMs: 0 });
    await sleep(200);
  } finally {
    console.error = origError;
  }
  assert.ok(runs >= 2);
  await loop.stop();

  let n = 0;
  const b = makeLoop("test", () => HOUR, async () => void n++);
  await b.start();
  assert.equal(n, 1);
  await b.stop();
});
