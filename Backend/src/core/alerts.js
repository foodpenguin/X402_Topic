// src/core/alerts.js
// 告警的送出（FIX_PLAN BP-6）。
//
// 各模組照舊把 level: "alert" 的事件寫成一行 JSON 日誌；這裡另外把它送到 ALERT_WEBHOOK_URL（選填），
// 同一類事件每 ALERT_THROTTLE_SECONDS（預設 300）秒最多送一次，避免同一個問題洗版。未設定時只有日誌。
// 送出失敗不影響呼叫端（告警不能讓資金流程中斷），失敗本身寫一行錯誤日誌。

"use strict";

const { config } = require("./config");
const { redactUrls } = require("../../sdk/common/redact");

const _sentAt = new Map(); // 類別 → 上次送出的時間（行程內節流）

/**
 * @param {string} key   節流的類別（例如 "indexer:reorg handling failed"）
 * @param {object} event 送出的內容（可含 bigint）
 * @returns {Promise<boolean>} 是否送出
 */
async function notify(key, event) {
  const url = config.alerts.webhookUrl;
  if (!url) return false;
  const now = Date.now();
  const last = _sentAt.get(key);
  if (last !== undefined && now - last < config.alerts.throttleSeconds * 1000) return false;
  _sentAt.set(key, now);
  try {
    const body = JSON.stringify({ key, at: new Date(now).toISOString(), deployment: { chainId: config.chain.chainId, vault: config.chain.contracts.vault }, ...event }, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v
    );
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`webhook responded ${res.status}`);
    return true;
  } catch (e) {
    console.error(JSON.stringify({ level: "error", component: "alerts", msg: "alert webhook failed", key, error: redactUrls(e.message) }));
    return false;
  }
}

/** 測試用：清除節流紀錄 */
function _resetThrottle() {
  _sentAt.clear();
}

module.exports = { notify, _resetThrottle };
