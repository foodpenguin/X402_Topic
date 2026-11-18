// src/workers/loop.js
// 背景工作的共用迴圈：不重疊執行、錯誤不終止行程、可優雅停止。

"use strict";

const { serializeBigInt } = require("../core/db");
const alerts = require("../core/alerts");
const { redactUrls } = require("../../sdk/common/redact");

function log(level, component, msg, extra = {}) {
  // 整行遮蔽網址：ethers 的錯誤訊息內嵌 requestUrl，而 RPC 網址帶有 API key。
  // 在這裡做一次就覆蓋所有用這個 logger 的 worker，不必在每個 catch 各自處理。
  const line = redactUrls(JSON.stringify(serializeBigInt({ level, component, msg, ...extra })));
  if (level === "error" || level === "alert") console.error(line);
  else console.log(line);
  // 告警另外送到 ALERT_WEBHOOK_URL（有設定時；同一類節流）；不等待，不影響呼叫端
  if (level === "alert") alerts.notify(`${component}:${msg}`, { level, component, msg, ...extra });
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

  function schedule(delayMs = intervalMs()) {
    if (stopped) return;
    timer = setTimeout(async () => {
      await once();
      schedule();
    }, delayMs);
    timer.unref?.();
  }

  return {
    name,
    runOnce: fn,
    /**
     * @param {object} [o]
     * @param {boolean} [o.immediate=true]  先跑完第一輪才返回
     * @param {number} [o.firstDelayMs]     immediate 為 false 時，第一輪在啟動後多久執行（不等它完成）；省略時等滿一個間隔。
     *   間隔長的工作（每小時的結算）重啟後不應再等一整個間隔：重啟前累積的項目可能已接近期限
     */
    async start({ immediate = true, firstDelayMs } = {}) {
      stopped = false;
      if (immediate) await once();
      schedule(!immediate && firstDelayMs !== undefined ? Math.min(firstDelayMs, intervalMs()) : undefined);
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
