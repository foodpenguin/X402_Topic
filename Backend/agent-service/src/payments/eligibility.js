// src/payments/eligibility.js
// 「資格檢查已通過」的憑據（規劃 AGENT_MANDATE_PLAN_2026-12 §6.2、R4-M-3）。
//
// 委派金鑰只有一條解密的路徑：agentFactory.forMandate。這條路徑要求呼叫端出示 mandates.evaluate 在檢查全部通過之後發出的憑據：
//   - 憑據是凍結的物件，登記在這個模組私有的 WeakSet；任何自己湊出來的物件（即使欄位完全相同）都不在 WeakSet 裡，會被拒絕；
//   - 憑據綁定 mandateHash：拿某份委託的憑據去開另一份委託的金鑰也會被拒絕。
// 這不是密碼學保護（同一行程內的程式碼可以直接呼叫 mandates.evaluate），而是把「先過資格檢查才碰金鑰」變成程式結構，
// 並讓測試可以斷言：沒有憑據就拿不到簽名者（AC-16）。

"use strict";

const passed = new WeakSet();

/** 蓋章：只有 mandates.evaluate 在所有檢查通過之後呼叫 */
function markEligible(token) {
  const frozen = Object.freeze({ ...token });
  passed.add(frozen);
  return frozen;
}

/** 憑據是不是 markEligible 發出的、而且是這份委託的 */
function isEligible(token, mandateHash) {
  return !!token && typeof token === "object" && passed.has(token) && String(token.mandateHash).toLowerCase() === String(mandateHash).toLowerCase();
}

module.exports = { markEligible, isEligible };
