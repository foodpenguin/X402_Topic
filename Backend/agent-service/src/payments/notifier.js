// src/payments/notifier.js
// 待簽請求的通知介面。預設什麼都不做；Web Push 由另一位同事實作後，以同一個介面接上（src/push/）：
//
//   notifier.notifyPending(ownerAddress, summary) → Promise<void>
//
// summary 只含「有新的待簽請求」與金額、供應商（或收款地址）、主機、期限與核准頁連結，不含請求本文（規劃 §6.7）：
//   { requestId, kind, provider, payTo, host, pricePerCall, maxLock, strict, expiresAt, approvalUrl }
// 實作丟出的錯誤與超過 3 秒的等待都不影響請求本身（service.js 的 notify()）。

"use strict";

function createNoopNotifier() {
  return {
    async notifyPending() {},
  };
}

module.exports = { createNoopNotifier };
