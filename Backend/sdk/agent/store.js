// sdk/agent/store.js
// 代理端會話與證據的保存介面（規劃 AGENT_APPROVAL_PLAN §6.4、§6.5），風格比照 sdk/provider/store.js。
// 預設是記憶體版本（MemorySessionStore），行為與原本的 `agent.sessions`（providerAddress → session 的 Map）相同；
// 代管模式的代理服務以自己的資料庫實作同一組方法（資料庫版本放在 agent-service，不在 SDK 內）。
//
// 一個會話（session）以 macaroonId（憑證的 bytes32 雜湊，小寫）為鍵。另外維護索引：
//   (clientId, 供應商地址) → 目前使用的 macaroonId
// clientId 由呼叫端傳入；自架模式只有一個客戶端（預設值 DEFAULT_CLIENT）。
// 某個客戶端查不到別的客戶端的會話：呼叫走的是索引，不是 macaroonId。
//
// 會話物件含會話私鑰（sessionWallet）。持久化的實作必須自己加密保存；本檔的記憶體版本保存的是同一個物件參考，
// 所以對會話的修改立即可見，持久化的實作則必須在每次 putSession 時序列化（Agent 在每次狀態改變後都會呼叫 putSession）。
//
// 證據（evidence）是只增不減的紀錄，與會話分開：會話被拒絕、被取代、被銷毀時，證據仍在。內容（kind）：
//   session          { meta, grant }   會話開始時：憑證的摘要與 SessionKey 授權（付款人簽的 {grant, signature}）
//   voucher          { seq, voucher, method, path }   每次送出前：會話金鑰簽的 Voucher（內含請求的雜湊）
//   receipt          { seq, receipt }                 每次收到：供應商簽的 Receipt（內含回應的雜湊）
//   receipt_invalid  { seq, reason, receipt }          收到但驗證失敗的票根（原樣保存）
//   event            { event, reason, seq }           會話的狀態事件：retired、unknown_in_flight、rejected…
// 證據不含任何私鑰。
//
// 介面（全部可以是 async；Agent 一律 await）：
//   getSession(id) / putSession(session) / deleteSession(id) / findSession(idOrUuid) / listSessions({clientId})
//   getCurrent(clientId, provider) / setCurrent(clientId, provider, id) → 先前的 id 或 null / clearCurrent(clientId, provider, id?)
//   withLock(key, fn)                         同一個 key 同一時間只有一個 fn 在執行（行程內互斥；資料庫版本用 advisory lock）
//   markInFlight(id, seq) / clearInFlight(id) / getInFlight(id) / listInFlight()
//   appendEvidence(id, entry) / getEvidence(id) → entry 陣列（複本）
// 記憶體版本另外提供同步的讀取（sessionsView、findSessionSync、evidenceSync），給 `agent.sessions` 與 `receiptsOf` 用；
// 沒有同步讀取的 store，這兩個入口改用 Agent 的 listSessions() 與 evidenceOf()。

"use strict";

const DEFAULT_CLIENT = "default";

const key = (id) => String(id).toLowerCase();
const clone = (v) => JSON.parse(JSON.stringify(v));

/**
 * 把證據紀錄摺成一份：meta、SessionKey 授權、依序號排序且每個序號一份的 Voucher 與 Receipt、狀態事件。
 * @param {object[]} entries getEvidence() 的結果
 */
function foldEvidence(entries) {
  const out = { macaroonId: null, meta: null, grant: null, vouchers: [], receipts: [], invalidReceipts: [], events: [] };
  const vouchers = new Map();
  const receipts = new Map();
  for (const e of entries || []) {
    if (e.kind === "session") {
      out.meta = { ...e.meta };
      out.grant = e.grant;
      out.macaroonId = e.meta && e.meta.macaroonId ? e.meta.macaroonId : out.macaroonId;
    } else if (e.kind === "voucher") vouchers.set(String(e.seq), { seq: String(e.seq), method: e.method, path: e.path, at: e.at, voucher: e.voucher });
    else if (e.kind === "receipt") receipts.set(String(e.seq), e.receipt);
    else if (e.kind === "receipt_invalid") out.invalidReceipts.push({ seq: String(e.seq), reason: e.reason, receipt: e.receipt, at: e.at });
    else if (e.kind === "event") out.events.push({ event: e.event, reason: e.reason ?? null, seq: e.seq === undefined ? null : String(e.seq), at: e.at });
  }
  const bySeq = (a, b) => (BigInt(a[0]) < BigInt(b[0]) ? -1 : BigInt(a[0]) > BigInt(b[0]) ? 1 : 0);
  out.vouchers = [...vouchers.entries()].sort(bySeq).map(([, v]) => v);
  out.receipts = [...receipts.entries()].sort(bySeq).map(([, v]) => v);
  return out;
}

/** 記憶體版本保留多少個已刪除會話的證據（超過就丟最舊的）。長時間執行的代理不能無限累積 */
const DEFAULT_RETAIN_DELETED = 100;

class MemorySessionStore {
  /**
   * @param {{ retainDeletedEvidence?: number }} [o]
   *   retainDeletedEvidence：已刪除（被取代、被拒絕）的會話，保留最近幾個的證據；預設 100。
   *   使用中的會話的證據一律保留。要完整保存證據請用持久化的 store（記憶體版本重啟後本來就全部消失）。
   */
  constructor(o = {}) {
    const n = o.retainDeletedEvidence === undefined ? DEFAULT_RETAIN_DELETED : Number(o.retainDeletedEvidence);
    if (!(n >= 0)) throw new Error("retainDeletedEvidence must be a non-negative number");
    this._retainDeleted = n;
    this._deleted = []; // 已刪除會話的 id，依刪除順序（最舊在前）
    this._sessions = new Map(); // id → session（同一個物件參考）
    this._index = new Map(); // clientId → Map(供應商地址小寫 → id)
    this._inflight = new Map(); // id → { seq, at }
    this._evidence = new Map(); // id → entry[]
    this._alias = new Map(); // 憑證 UUID（小寫）→ id
    this._locks = new Map();
  }

  // ── 同步的核心（`agent.sessions` 的檢視也用它們）──

  _clientIndex(clientId, create = false) {
    let m = this._index.get(clientId);
    if (!m && create) this._index.set(clientId, (m = new Map()));
    return m || null;
  }

  _currentSync(clientId, provider) {
    const m = this._clientIndex(clientId);
    const id = m && m.get(key(provider));
    return id ? this._sessions.get(id) || null : null;
  }

  _putSync(s) {
    if (!s || !s.macaroonId) throw new Error("a session needs a macaroonId");
    this._sessions.set(key(s.macaroonId), s);
    if (s.uuid) this._alias.set(key(s.uuid), key(s.macaroonId));
  }

  _setCurrentSync(clientId, provider, id) {
    const m = this._clientIndex(clientId, true);
    const prev = m.get(key(provider)) || null;
    m.set(key(provider), key(id));
    return prev;
  }

  _appendSync(id, entry) {
    const k = key(id);
    let list = this._evidence.get(k);
    if (!list) this._evidence.set(k, (list = []));
    list.push({ at: entry.at ?? Date.now(), ...clone(entry) });
  }

  /** 刪除會話。證據保留；經由 `agent.sessions` 直接放進來的會話可能沒有證據，這裡補齊（同一個序號只算一份） */
  _deleteSync(id) {
    const k = key(id);
    const s = this._sessions.get(k);
    if (!s) return false;
    const have = foldEvidence(this._evidence.get(k));
    if (!have.grant && s.grant) {
      this._appendSync(k, { kind: "session", meta: { macaroonId: s.macaroonId, uuid: s.uuid ?? null, provider: s.provider && s.provider.address, maxCap: s.maxCap === undefined ? null : String(s.maxCap), expiresAt: s.expiresAt ?? null, price: s.price === undefined ? null : String(s.price) }, grant: s.grant });
    }
    const seen = new Set(have.receipts.map((r) => String(r.receipt.seq)));
    for (const r of s.receipts || []) if (!seen.has(String(r.receipt.seq))) this._appendSync(k, { kind: "receipt", seq: String(r.receipt.seq), receipt: r });
    this._sessions.delete(k);
    this._inflight.delete(k);
    for (const m of this._index.values()) for (const [p, v] of m) if (v === k) m.delete(p);
    this._deleted.push(k);
    while (this._deleted.length > this._retainDeleted) {
      const old = this._deleted.shift();
      if (this._sessions.has(old)) continue; // 刪除後又被放回來（同一張憑證重新放入）：仍在使用，不丟
      this._evidence.delete(old);
      for (const [a, v] of this._alias) if (v === old) this._alias.delete(a);
    }
    return true;
  }

  findSessionSync(idOrUuid) {
    const k = key(idOrUuid);
    return this._sessions.get(k) || this._sessions.get(this._alias.get(k)) || null;
  }

  /** 證據紀錄（複本）；id 可以是 UUID。沒有任何紀錄時回傳 null */
  evidenceSync(idOrUuid) {
    const k = key(idOrUuid);
    const list = this._evidence.get(k) || this._evidence.get(this._alias.get(k));
    return list ? clone(list) : null;
  }

  /** 與舊版 `agent.sessions`（providerAddress → session 的 Map）相同行為的同步檢視；只含這個客戶端的會話 */
  sessionsView(clientId = DEFAULT_CLIENT) {
    return new SessionsView(this, clientId);
  }

  // ── 會話 ──

  async getSession(id) {
    return this._sessions.get(key(id)) || null;
  }
  async putSession(s) {
    this._putSync(s);
  }
  async deleteSession(id) {
    return this._deleteSync(id);
  }
  async findSession(idOrUuid) {
    return this.findSessionSync(idOrUuid);
  }
  async listSessions({ clientId } = {}) {
    if (clientId === undefined) return [...this._sessions.values()];
    const m = this._clientIndex(clientId);
    return m ? [...m.values()].map((id) => this._sessions.get(id)).filter(Boolean) : [];
  }

  // ── 索引 ──

  async getCurrent(clientId, provider) {
    return this._currentSync(clientId, provider);
  }
  /** 把 (clientId, provider) 指到這張憑證；回傳先前指向的 id（沒有則 null）。不刪除先前的會話，由呼叫端決定 */
  async setCurrent(clientId, provider, id) {
    return this._setCurrentSync(clientId, provider, id);
  }
  async clearCurrent(clientId, provider, id) {
    const m = this._clientIndex(clientId);
    if (m && (id === undefined || m.get(key(provider)) === key(id))) m.delete(key(provider));
  }

  // ── 鎖 ──

  /** 同一個 key 的 fn 依序執行（不可重入：fn 裡不要再要同一個 key）。fn 拋錯時鎖照樣釋放 */
  async withLock(lockKey, fn) {
    const prev = this._locks.get(lockKey) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    this._locks.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._locks.get(lockKey) === tail) this._locks.delete(lockKey);
    }
  }

  // ── 進行中紀錄：Voucher 送出前寫入、結果確定後清除。重啟時還留著的，代表結果不明（UNKNOWN）──

  async markInFlight(id, seq) {
    this._inflight.set(key(id), { seq: String(seq), at: Date.now() });
  }
  async clearInFlight(id) {
    this._inflight.delete(key(id));
  }
  async getInFlight(id) {
    const v = this._inflight.get(key(id));
    return v ? { ...v } : null;
  }
  async listInFlight() {
    return [...this._inflight.entries()].map(([macaroonId, v]) => ({ macaroonId, ...v }));
  }

  // ── 證據 ──

  async appendEvidence(id, entry) {
    this._appendSync(id, entry);
  }
  async getEvidence(id) {
    return this.evidenceSync(id) || [];
  }
}

/** Map 風格的同步檢視（鍵是供應商地址）：舊版程式與測試直接操作 `agent.sessions` */
class SessionsView {
  constructor(store, clientId) {
    this._s = store;
    this._c = clientId;
  }
  get size() {
    const m = this._s._clientIndex(this._c);
    return m ? [...m.values()].filter((id) => this._s._sessions.has(id)).length : 0;
  }
  get(provider) {
    return this._s._currentSync(this._c, provider) || undefined;
  }
  has(provider) {
    return !!this._s._currentSync(this._c, provider);
  }
  set(provider, s) {
    this._s._putSync(s);
    const prev = this._s._setCurrentSync(this._c, provider, s.macaroonId);
    if (prev && prev !== key(s.macaroonId)) this._s._deleteSync(prev); // 被取代的會話：金鑰丟棄，證據保留
    return this;
  }
  delete(provider) {
    const s = this._s._currentSync(this._c, provider);
    return s ? this._s._deleteSync(s.macaroonId) : false;
  }
  clear() {
    for (const [p] of [...this.entries()]) this.delete(p);
  }
  *entries() {
    const m = this._s._clientIndex(this._c);
    if (!m) return;
    for (const [p, id] of [...m.entries()]) {
      const s = this._s._sessions.get(id);
      if (s) yield [(s.provider && s.provider.address) || p, s];
    }
  }
  *keys() {
    for (const [p] of this.entries()) yield p;
  }
  *values() {
    for (const [, s] of this.entries()) yield s;
  }
  forEach(fn, thisArg) {
    for (const [p, s] of this.entries()) fn.call(thisArg, s, p, this);
  }
  [Symbol.iterator]() {
    return this.entries();
  }
}

module.exports = { MemorySessionStore, SessionsView, foldEvidence, DEFAULT_CLIENT };
