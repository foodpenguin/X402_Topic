// src/workers/revertTracker.js
// 結算批次上鏈後執行失敗（status 0）的追蹤：哪些憑證可疑、下一次要多大的批次、哪一筆要暫停自動重送。
// 純邏輯、沒有 I/O（時間由呼叫端傳入），狀態只存在這個行程：重啟後重新累計，最多多送一次會失敗的交易。
//
// 規則（審查第五輪後的第 3、4、6 項）：
//   - 同一張憑證在 windowMs 內第二次出現在執行失敗的批次中，就是「可疑」。以時間判定、不以輪次：
//     Exit 觸發的緊急結算（urgentOnly）不會打斷連續的計數。
//   - 可疑的憑證不和其他憑證一起送；一輪的正常批次送完後，再以「上次批次的一半」（至少 1 筆）送出。
//     每筆批次的大小各自記錄（同一輪有兩筆失敗交易時，不會把兩者的筆數加在一起）。
//   - 已經可疑（時間窗內第二次以上）或曾被暫停過的憑證，單獨送出（批次只有 1 筆）仍執行失敗：就是這一筆造成的。
//     暫停自動重送 holdMs 並告警，交給人工判斷；期滿後再試，再失敗時暫停的時間加倍（最多 maxHoldMs）。暫停期間其他憑證照常送出。
//     第一次失敗、批次剛好只有 1 筆時不暫停：佇列裡只有一張憑證時，失敗多半是系統性的原因（例如 gas 估計不足），不是這一筆的問題。
//   - 一起上鏈成功的憑證清除紀錄。

"use strict";

class RevertTracker {
  /**
   * @param {object} p
   * @param {()=>number} p.windowMs   連續失敗的時間窗
   * @param {()=>number} p.holdMs     單獨送出仍失敗時，第一次暫停的時間
   * @param {()=>number} [p.maxHoldMs] 暫停時間的上限；省略時為 holdMs 的 8 倍
   */
  constructor({ windowMs, holdMs, maxHoldMs }) {
    this.windowMs = windowMs;
    this.holdMs = holdMs;
    this.maxHoldMs = maxHoldMs || (() => holdMs() * 8);
    this.entries = new Map(); // macaroonId → { at, count, size, holds, heldUntil }
  }

  /**
   * 一筆交易執行失敗。
   * @param {string[]} ids   這筆交易所含的憑證
   * @param {number} now     毫秒
   * @returns {string[]} 這次因單獨送出仍失敗而開始暫停的憑證
   */
  reverted(ids, now) {
    const size = ids.length;
    const newlyHeld = [];
    for (const id of ids) {
      const prev = this.entries.get(id);
      const count = prev && now - prev.at <= this.windowMs() ? prev.count + 1 : 1;
      const e = { at: now, count, size, holds: prev ? prev.holds : 0, heldUntil: prev ? prev.heldUntil : 0 };
      if (size === 1 && (count >= 2 || e.holds > 0)) {
        const hold = Math.min(this.holdMs() * 2 ** e.holds, this.maxHoldMs());
        e.holds += 1;
        e.heldUntil = now + hold;
        newlyHeld.push(id);
      }
      this.entries.set(id, e);
    }
    return newlyHeld;
  }

  /** 這些憑證上鏈成功：清除紀錄 */
  mined(ids) {
    for (const id of ids) this.entries.delete(id);
  }

  /** 暫停中的憑證（這一輪不送） */
  held(now) {
    const out = [];
    for (const [id, e] of this.entries) if (e.heldUntil > now) out.push(id);
    return out;
  }

  /**
   * 可疑、沒有暫停中的憑證：時間窗內至少兩次出現在執行失敗的批次中，或曾被暫停過。
   * 曾被暫停過的不受時間窗限制：暫停的時間會加倍到超過時間窗，期滿後若因此回到一般批次，整批又會失敗、對半切分從頭來過。
   */
  suspects(now) {
    const out = [];
    for (const [id, e] of this.entries) {
      if (e.heldUntil > now) continue;
      if (e.holds > 0 || (e.count >= 2 && now - e.at <= this.windowMs())) out.push(id);
    }
    return out;
  }

  /** 不再需要追蹤的憑證（已不在佇列：由供應商自行結算、逾期、到期釋放等） */
  forget(ids) {
    for (const id of ids) this.entries.delete(id);
  }

  /** 清除過期的紀錄：沒有被暫停過、超過時間窗的（不會再被判為可疑） */
  prune(now) {
    for (const [id, e] of this.entries) if (e.holds === 0 && now - e.at > this.windowMs()) this.entries.delete(id);
  }

  /** 可疑憑證下一批的大小：其中最小的「上次批次大小」的一半，至少 1 筆 */
  nextSize(ids) {
    const sizes = ids.map((id) => this.entries.get(id)).filter(Boolean).map((e) => e.size);
    if (sizes.length === 0) return 1;
    return Math.max(1, Math.floor(Math.min(...sizes) / 2));
  }

  /** 診斷用：某張憑證目前的紀錄 */
  get(id) {
    return this.entries.get(id) || null;
  }
}

module.exports = { RevertTracker };
