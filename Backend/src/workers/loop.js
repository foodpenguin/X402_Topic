// src/workers/loop.js
// 背景工作的共用迴圈：不重疊執行、錯誤不終止行程、可優雅停止。

"use strict";

const { serializeBigInt } = require("../core/db");

function log(level, component, msg, extra = {}) {
  const line = JSON.stringify(serializeBigInt({ level, component, msg, ...extra }));
  if (level === "error" || level === "alert") console.error(line);
  else console.log(line);
}

/**
 * @param {string} name
 * @param {() => number} intervalMs  每輪間隔（函式，讓測試可調整設定）
 * @param {() => Promise<any>} fn    單輪工作；必須可重入安全（多個行程可同時執行）
 */
function makeLoop(name, intervalMs, fn) {
  let timer = null;
  let stopped = true;
  let inFlight = null;

  async function once() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        return await fn();
      } catch (e) {
        log("error", name, "run failed", { error: e.message, stack: e.stack });
        return { error: e.message };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(async () => {
      await once();
      schedule();
    }, intervalMs());
    timer.unref?.();
  }

  return {
    name,
    runOnce: fn,
    async start({ immediate = true } = {}) {
      stopped = false;
      if (immediate) await once();
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (inFlight) await inFlight;
    },
  };
}

// 同一行程內共用送出者金鑰的交易必須依序送出，避免 nonce 互撞
let _chain = Promise.resolve();
function withSender(fn) {
  const next = _chain.then(fn, fn);
  _chain = next.catch(() => {});
  return next;
}

module.exports = { makeLoop, withSender, log };
