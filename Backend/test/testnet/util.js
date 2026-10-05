// test/testnet/util.js
// 測試網驗收腳本共用的小工具：可續跑的狀態檔、步驟紀錄、容忍讀取落後的輪詢。

"use strict";

const fs = require("fs");
const path = require("path");
const { log, sleep, j } = require("./env");

const ser = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/**
 * 可續跑的執行紀錄。已送出的交易與當時的讀數記在 test/testnet/.state/<name>.json（被 git 忽略）；
 * 中途失敗後重跑會接續，不會重送已送出的交易。要從頭再跑一輪，先刪除該檔。
 */
function runState(name) {
  const file = path.join(__dirname, ".state", `${name}.json`);
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { steps: [] };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(ser(state), null, 2));
  };
  return {
    state,
    steps: state.steps,
    /** 記錄一個步驟（續跑時不重複） */
    step(title, data = {}) {
      if (state.steps.some((s) => s.name === title)) return;
      state.steps.push(ser({ name: title, at: new Date().toISOString(), ...data }));
      save();
      log(title, data);
    },
    /** 只執行一次並保存結果；續跑時直接取回 */
    async once(key, fn) {
      if (state[key] === undefined) {
        state[key] = ser(await fn());
        save();
      }
      return state[key];
    },
    clear() {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    },
  };
}

/** 輪詢到讀取結果符合條件（公開 RPC 的節點之間有讀取落後） */
async function eventually(read, ok, what, timeoutMs = 120000, intervalMs = 3000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}: last value ${j(v)}`);
    await sleep(intervalMs);
  }
}

const USDC = (n) => BigInt(Math.round(n * 1e6));
const secondsBetween = (a, b) => Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000);

module.exports = { runState, eventually, USDC, secondsBetween, ser };
