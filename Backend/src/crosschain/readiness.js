// src/crosschain/readiness.js
// 每條來源鏈的「可否使用」狀態（規格 v3 §12.10）。
//
//   ok          啟動（或之後的重試）核對通過
//   unverified  核對時來源鏈 RPC 無法讀取：不使用該來源鏈，之後每隔 retryMs 重試一次核對
//   disabled    核對發現設定與鏈上不一致（RPC 的 chainId、domain、合約不存在等）：不再使用，直到修正設定並重啟
//
// 啟動時發現不一致會直接拒絕啟動（verifyDeployment 拋錯）；只有「RPC 讀不到」不擋啟動，
// 讓一條來源鏈的節點故障不阻斷其他來源鏈與核心功能。執行期間才發現的不一致改為 disabled 並告警。

"use strict";

/** 核對發現的設定不一致（相對於 RPC 錯誤）：帶有問題清單 */
class SourceMismatch extends Error {
  constructor(problems) {
    super(problems.join("; "));
    this.problems = problems;
  }
}

/**
 * @param {string} name                                      記錄用名稱
 * @param {(chainId:number) => Promise<void>} verify          通過時 resolve；不一致時拋 SourceMismatch；RPC 錯誤時拋其他錯誤
 * @param {() => number} retryMs
 */
function makeReadiness(name, verify, retryMs) {
  const states = new Map(); // chainId → { status, reason, at }
  const inflight = new Map();

  function set(chainId, status, reason = null) {
    const prev = states.get(chainId);
    states.set(chainId, { status, reason, at: Date.now() });
    if (!prev || prev.status !== status) {
      const level = status === "ok" ? "info" : "alert";
      const line = JSON.stringify({ level, component: name, msg: `source chain ${status}`, chainId, reason });
      if (level === "alert") console.error(line);
      else console.log(line);
    }
  }

  /** 執行一次核對；startup=true 時不一致即拋錯（拒絕啟動） */
  async function check(chainId, { startup = false } = {}) {
    try {
      await verify(chainId);
      set(chainId, "ok");
    } catch (e) {
      if (e instanceof SourceMismatch) {
        // 啟動時：拒絕啟動（拋錯），不記狀態（行程本來就會結束；也不讓一次失敗的核對留下停用狀態）
        if (startup) throw e;
        set(chainId, "disabled", e.message.slice(0, 500));
      } else {
        set(chainId, "unverified", `source chain RPC unavailable during verification: ${e.shortMessage || e.message}`.slice(0, 500));
      }
    }
    return states.get(chainId);
  }

  return {
    check,
    state: (chainId) => states.get(chainId) || { status: "unverified", reason: "not verified yet", at: 0 },
    /** 該來源鏈是否可用；unverified 且距上次核對已超過 retryMs 時先重試核對 */
    async ensure(chainId) {
      const s = states.get(chainId);
      if (s && s.status === "ok") return true;
      if (s && s.status === "disabled") return false;
      if (s && Date.now() - s.at < retryMs()) return false;
      if (!inflight.has(chainId)) {
        inflight.set(chainId, check(chainId).finally(() => inflight.delete(chainId)));
      }
      return (await inflight.get(chainId)).status === "ok";
    },
    reset() {
      states.clear();
      inflight.clear();
    },
    _set: set,
  };
}

module.exports = { makeReadiness, SourceMismatch };
