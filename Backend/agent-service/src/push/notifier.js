// src/push/notifier.js
// Notifier：付款流程在「有新的待簽請求」時呼叫 notifyPending(ownerAddress, summary)。
//
//   - 推播沒有內容（空 body），summary 不會送出；日誌只記錄 summary 的請求編號（requestId 或 id），
//     不記錄金額、供應商或請求本文（規劃 §2.2 第 5 點、§6.6：通知與日誌不含請求本文）。
//   - notifyPending 永遠不拋錯，也不讓推播失敗影響付款流程：回傳統計，錯誤只寫日誌。
//   - 推播服務回 404／410：刪除訂閱；其他失敗累加 failureCount（成功時歸零）。
//     被推播服務明確拒絕（其他 4xx、端點不符規則）連續達 maxRejectedFailures 次也會刪除；
//     暫時性失敗（429、5xx、逾時）不會導致刪除，避免推播服務故障時把所有訂閱清光。

"use strict";

const DEFAULT_MAX_REJECTED_FAILURES = 5;

/** 日誌只取請求編號：限制長度與字元，不接受任意內容 */
function safeRequestId(summary) {
  const v = summary && (summary.requestId ?? summary.id);
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined;
}

/**
 * @param {{
 *   store: object,
 *   sender: { send: (sub: object) => Promise<object> },
 *   logger?: { info: Function, warn: Function },
 *   now?: () => Date,
 *   maxRejectedFailures?: number,
 * }} opts
 */
function createNotifier({ store, sender, logger = console, now = () => new Date(), maxRejectedFailures = DEFAULT_MAX_REJECTED_FAILURES } = {}) {
  if (!store || !sender) throw new Error("createNotifier 需要 store 與 sender");

  async function sendOne(sub) {
    let result;
    try {
      result = await sender.send(sub);
    } catch {
      result = { outcome: "retryable", code: "sender_error" };
    }
    switch (result.outcome) {
      case "delivered":
        await store.markSuccess(sub.id, now());
        return "delivered";
      case "gone":
        await store.remove(sub.id);
        return "removed";
      default: {
        const count = await store.markFailure(sub.id);
        if (result.outcome === "rejected" && count !== null && count >= maxRejectedFailures) {
          await store.remove(sub.id);
          return "removed";
        }
        return "failed";
      }
    }
  }

  /**
   * @param {string} ownerAddress
   * @param {{ requestId?: string, [k: string]: unknown }} [summary] 只用於記錄，不送出
   * @returns {Promise<{ attempted: number, delivered: number, removed: number, failed: number }>}
   */
  async function notifyPending(ownerAddress, summary) {
    const out = { attempted: 0, delivered: 0, removed: 0, failed: 0 };
    try {
      const subs = await store.listByOwner(ownerAddress);
      out.attempted = subs.length;
      const results = await Promise.all(
        subs.map((s) =>
          sendOne(s).catch((e) => {
            logger.warn("[push] 更新訂閱狀態失敗：", e && e.message);
            return "failed";
          })
        )
      );
      for (const r of results) out[r === "delivered" ? "delivered" : r === "removed" ? "removed" : "failed"]++;
      logger.info(`[push] notifyPending request=${safeRequestId(summary) ?? "-"} attempted=${out.attempted} delivered=${out.delivered} removed=${out.removed} failed=${out.failed}`);
    } catch (e) {
      logger.warn("[push] notifyPending 失敗：", e && e.message);
    }
    return out;
  }

  return { notifyPending };
}

/** 沒有設定 VAPID 時使用：不做任何事 */
function createNoopNotifier() {
  return { notifyPending: async () => ({ attempted: 0, delivered: 0, removed: 0, failed: 0 }) };
}

module.exports = { createNotifier, createNoopNotifier, DEFAULT_MAX_REJECTED_FAILURES };
