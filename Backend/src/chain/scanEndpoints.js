// src/chain/scanEndpoints.js
// 區塊掃描的端點選擇（2026-11-19，取代 ethers.FallbackProvider；見 TODO §21 X4-02）
//
// 為什麼不用 FallbackProvider：它是「每個請求」各自挑節點。主要端點卡住超過 stallTimeout 時，
// 同一輪掃描的 getLogs 可能由落後的備援節點回答；落後節點對它還沒有的區塊回傳空陣列（不是錯誤），
// 而 blockHash 核對只檢查「有 log 的區塊」，空結果無從核對 —— scannedBlock 被推過去，事件就漏了。
//
// 這裡改成「每一輪掃描固定用同一個節點」：
//   - 一輪內的 finality（safe）、重組檢查、getLogs、區塊標頭都問同一個節點，
//     所以掃描上限 `to` 不會超過該節點自己回報的 safe／head，節點不會被要求回答它還沒有的區塊；
//   - 某個端點在一輪中出現 RPC 錯誤時，呼叫端以 fail() 讓它冷卻一段時間，下一輪改用下一個端點；
//   - 平常一律用主要端點（設定順序的第一個），冷卻結束就回到主要端點。
// 殘餘風險：節點宣稱已有某區塊、卻回傳不完整的 logs（節點本身的錯誤），不在此處的處理範圍。

"use strict";

class ScanEndpoints {
  /**
   * @param {() => {url:string, provider:object}[]} getEndpoints 設定順序的端點（第一個是主要端點）
   * @param {{cooldownMs:number, now?:() => number}} opts
   */
  constructor(getEndpoints, opts) {
    this._getEndpoints = getEndpoints;
    this._cooldownMs = opts.cooldownMs;
    this._now = opts.now || (() => Date.now());
    this._until = new Map(); // 端點序號 → 冷卻結束時間（毫秒）
  }

  /**
   * 這一輪要用的端點：第一個不在冷卻中的；全部都在冷卻中時，用最早結束冷卻的那個。
   * @returns {{index:number, provider:object, url:string}|null} 沒有任何端點時為 null
   */
  pick() {
    const eps = this._getEndpoints();
    if (eps.length === 0) return null;
    const t = this._now();
    let soonest = 0;
    for (let i = 0; i < eps.length; i++) {
      const until = this._until.get(i) || 0;
      if (until <= t) return { index: i, provider: eps[i].provider, url: eps[i].url };
      if (until < (this._until.get(soonest) || 0)) soonest = i;
    }
    return { index: soonest, provider: eps[soonest].provider, url: eps[soonest].url };
  }

  /** 這一輪用的端點出了 RPC 錯誤：讓它冷卻。只有一個端點時沒有替代，不必冷卻。 */
  fail(picked) {
    if (!picked || this._getEndpoints().length <= 1) return;
    this._until.set(picked.index, this._now() + this._cooldownMs);
  }

  /** 目前各端點的冷卻狀態（序號 → 剩餘毫秒），供狀態查詢與測試 */
  cooldowns() {
    const t = this._now();
    const out = {};
    for (const [i, until] of this._until) if (until > t) out[i] = until - t;
    return out;
  }

  reset() {
    this._until.clear();
  }
}

module.exports = { ScanEndpoints };
