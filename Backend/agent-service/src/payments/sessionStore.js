// src/payments/sessionStore.js
// sdk/agent/store.js 的會話與證據 store 介面，資料庫版本（規劃 §6.4、§6.5）。
//
// 每個託管的 Agent 實例使用一個「綁定」到 (擁有者, 授權家族) 的 store：
//   - 會話只屬於建立它的家族：getSession／findSession／getCurrent／listSessions 對別的家族一律當作不存在。
//     這是「已核准的憑證只限提出請求的客戶端」（決定 5、AC-2）在資料層的保證：SDK 的 clientId 參數傳的就是 familyId。
//   - 沒有綁定的 store（ctx = null）只用於啟動時的恢復程序（recoverInFlight）與維運：不能建立新的會話，只能更新既有的。
//
// 保存方式：
//   - 會話物件（含會話金鑰的私鑰、Voucher 序號、票根）序列化後以擁有者的資料金鑰加密，存在 AgentSession.blobCipher，
//     AAD 綁定 macaroonId。查詢用的欄位（供應商、額度、期限、累計、呼叫數）另存明文，不含秘密。
//   - 「停用」的權威是資料列上的 deactivatedAt／deactivatedReason，不是密文裡的 broken：讀出會話時會把它覆蓋上去。
//     所以撤銷、嚴格模式用完…這些外部停用，不會被一個仍在執行的呼叫之後的 putSession 洗掉。
//   - 銷毀金鑰就是把 blobCipher 設成 null（會話列與證據保留）；之後的 putSession 不會寫回密文（repo 層的條件式更新）。
//   - 證據（Voucher、Receipt、SessionKey 授權、事件）只增不減，存在 AgentEvidence；不含任何私鑰。
//   - withLock 委派給 locks（PostgreSQL advisory lock 或記憶體互斥）；進行中紀錄與目前憑證索引都在資料庫。

"use strict";

const { ethers } = require("ethers");
const { foldEvidence } = require("../../../sdk/agent/store");

const key = (id) => String(id).toLowerCase();

/**
 * 每個核准請求的獨立槽位（SDK 的 clientId）：`${familyId}#req:${requestId}`。
 * 核准的憑證先採用到它自己請求的槽位、以它執行該請求，所以：
 *   - 並行的 paid_call 看不到它（不進家族的「目前憑證」索引）；
 *   - 它不會把這個家族對同一供應商原本仍有額度的會話退役（SDK 的 _register 會退役同一個 clientId 槽位的前一張）；
 *   - 同一個家族、同一個供應商的兩個並行核准各用各的憑證，不會互相取代而讓請求跑在別人簽的憑證上。
 * 嚴格憑證用完即停用，不進家族索引；非嚴格憑證執行完、若仍有額度，才由 service 升為家族的目前憑證（SDK 的 promoteSession）。
 * AgentSession.familyId 仍是真正的家族（撤銷、對帳、列表、證據都以它為準）。
 */
const slotClientId = (familyId, requestId) => `${familyId}#req:${requestId}`;

/** JSON 序列化：bigint 轉成 { $bigint: "…" }，讀回來還原 */
const replacer = (_k, v) => (typeof v === "bigint" ? { $bigint: v.toString() } : v);
const reviver = (_k, v) => (v && typeof v === "object" && typeof v.$bigint === "string" && Object.keys(v).length === 1 ? BigInt(v.$bigint) : v);

/** 會話物件 → 要加密的位元組。sessionWallet 只留私鑰（讀回來重建成 Wallet） */
function serializeSession(s) {
  const { sessionWallet, ...rest } = s;
  if (!sessionWallet || !sessionWallet.privateKey) throw new Error("會話必須帶有會話金鑰（sessionWallet.privateKey）");
  return JSON.stringify({ ...rest, sessionKey: sessionWallet.privateKey }, replacer);
}

function deserializeSession(text) {
  const { sessionKey, ...rest } = JSON.parse(text, reviver);
  return { ...rest, sessionWallet: new ethers.Wallet(sessionKey) };
}

/**
 * @param {{
 *   payRepo: object, keyring: object, locks: { withLock: Function },
 *   ctx?: { ownerAddress: string, familyId: string, requestId?: string, strict?: boolean } | null,
 *     requestId 與 strict：這個 store 為某個待簽請求的執行而建。建立會話時就寫入 requestId 與 strict（沒有「先建立、後補標記」的空窗）；
 *     有 requestId 時所有索引操作都用請求專屬的槽位（slotClientId），不碰家族的目前憑證（不論 strict）。
 *   now?: () => Date,
 * }} deps
 */
function createSessionStore({ payRepo, keyring, locks, ctx = null, now = () => new Date() }) {
  const owner = ctx ? String(ctx.ownerAddress).toLowerCase() : null;
  const family = ctx ? ctx.familyId : null;
  const strict = !!(ctx && ctx.strict && ctx.requestId);
  /** 這個 store 的索引鍵（SDK 的 clientId）：為某個請求而建的是請求專屬的槽位，否則是家族 */
  const client = ctx ? (ctx.requestId ? slotClientId(family, ctx.requestId) : family) : null;

  /** 這列屬於這個 store 的綁定範圍嗎？（沒有綁定就都算） */
  const visible = (row) => !!row && (!ctx || (row.ownerAddress === owner && row.familyId === family));

  /** 資料列 → 會話物件（含解密）。金鑰已銷毀、不在範圍內回 null；外部停用覆蓋 broken */
  async function load(row) {
    if (!visible(row) || !row.blobCipher) return null;
    const text = (await keyring.open(row.ownerAddress, "session", row.macaroonId, row.blobCipher)).toString("utf8");
    const s = deserializeSession(text);
    if (row.deactivatedAt) s.broken = row.deactivatedReason || "deactivated";
    return s;
  }

  const store = {
    kind: "repo",
    ctx,
    /** 這個 store 使用的 clientId（索引鍵）；沒有綁定時 null */
    clientId: client,

    // ── 會話 ──

    async getSession(id) {
      return load(await payRepo.getSession(key(id)));
    },

    async putSession(s) {
      if (!s || !s.macaroonId) throw new Error("a session needs a macaroonId");
      const id = key(s.macaroonId);
      const existing = await payRepo.getSession(id);
      let ownerAddress;
      let familyId;
      if (existing) {
        if (ctx && !visible(existing)) throw new Error("這張憑證屬於另一個授權家族，不能由這個客戶端寫入");
        ownerAddress = existing.ownerAddress;
        familyId = existing.familyId;
      } else {
        if (!ctx) throw new Error("沒有綁定客戶端的 store 不能建立新的會話");
        ownerAddress = owner;
        familyId = family;
      }
      const blobCipher = await keyring.seal(ownerAddress, "session", id, serializeSession(s));
      await payRepo.upsertSession({
        macaroonId: id,
        uuid: s.uuid && String(s.uuid).toLowerCase() !== id ? s.uuid : null,
        ownerAddress,
        familyId,
        providerAddress: s.provider.address,
        // 只在建立時有意義（更新既有列時 repo 忽略）：建立的當下就帶著請求編號與嚴格旗標
        requestId: ctx && ctx.requestId ? ctx.requestId : undefined,
        strict,
        maxCap: BigInt(s.maxCap),
        price: BigInt(s.price),
        expiresAt: new Date(Number(s.expiresAt) * 1000),
        calls: Number(s.seq),
        cumulative: BigInt(s.cumulative),
        broken: s.broken ?? null,
        blobCipher,
        now: now(),
        // 委託模式（委派金鑰簽的憑證）：只在建立時寫入，repo 更新既有列時忽略。SDK 在會話物件上放 delegated、signerAddress、mandateHash
        delegated: !!s.delegated,
        signerAddress: s.delegated && s.signerAddress ? String(s.signerAddress).toLowerCase() : null,
        mandateHash: s.delegated && s.mandateHash ? String(s.mandateHash).toLowerCase() : null,
      });
    },

    /** 刪除會話：金鑰銷毀、進行中紀錄與目前索引清掉；列與證據保留（證據不隨會話刪除） */
    async deleteSession(id) {
      const k = key(id);
      const row = await payRepo.getSession(k);
      if (!visible(row)) return false;
      const t = now();
      await payRepo.deactivateSession(k, "deleted", t);
      await payRepo.destroySessionKey(k, t);
      await payRepo.clearInFlight(k);
      await payRepo.clearCurrentById(k);
      return true;
    },

    async findSession(idOrUuid) {
      return load(await payRepo.findSession(key(idOrUuid)));
    },

    /** 指定 clientId：該家族「目前使用」的會話。不指定：綁定的 store 回自己家族的目前會話；沒有綁定的 store 回全部尚握有金鑰的會話 */
    async listSessions({ clientId } = {}) {
      if (ctx && clientId !== undefined && clientId !== client) return [];
      const fam = ctx ? client : clientId;
      if (fam !== undefined) {
        const out = [];
        for (const c of await payRepo.listCurrent(fam)) {
          const s = await load(await payRepo.getSession(c.macaroonId));
          if (s) out.push(s);
        }
        return out;
      }
      const out = [];
      for (const row of await payRepo.listSessions({})) {
        const s = await load(row);
        if (s) out.push(s);
      }
      return out;
    },

    // ── 索引：以 familyId 為鍵（SDK 的 clientId）──

    async getCurrent(clientId, provider) {
      if (ctx && clientId !== client) return null;
      const id = await payRepo.getCurrent(clientId, provider);
      return id ? load(await payRepo.getSession(id)) : null;
    },
    async setCurrent(clientId, provider, id) {
      if (ctx && clientId !== client) throw new Error("clientId 與這個 store 綁定的授權家族（或嚴格請求槽位）不同");
      return payRepo.setCurrent(clientId, provider, key(id), now());
    },
    async clearCurrent(clientId, provider, id) {
      if (ctx && clientId !== client) return;
      await payRepo.clearCurrent(clientId, provider, id === undefined ? undefined : key(id));
    },

    // ── 鎖 ──

    async withLock(lockKey, fn) {
      return locks.withLock(lockKey, fn);
    },

    // ── 進行中紀錄 ──

    async markInFlight(id, seq) {
      await payRepo.markInFlight(key(id), String(seq), now());
    },
    async clearInFlight(id) {
      await payRepo.clearInFlight(key(id));
    },
    async getInFlight(id) {
      const f = await payRepo.getInFlight(key(id));
      return f ? { seq: f.seq, at: f.at.getTime() } : null;
    },
    async listInFlight() {
      const out = [];
      for (const f of await payRepo.listInFlight()) {
        if (ctx && !visible(await payRepo.getSession(f.macaroonId))) continue;
        out.push({ macaroonId: f.macaroonId, seq: f.seq, at: f.at.getTime() });
      }
      return out;
    },

    // ── 證據 ──

    async appendEvidence(id, entry) {
      await payRepo.appendEvidence(key(id), { at: Date.now(), ...entry }, now());
    },
    /** id 可以是憑證 UUID。不限範圍：SDK 的 adoptSession 用它判斷「這張憑證用過沒有」（別的家族用過的也算用過） */
    async getEvidence(id) {
      const k = key(id);
      let list = await payRepo.getEvidence(k);
      if (list.length === 0) {
        const row = await payRepo.findSession(k);
        if (row && row.macaroonId !== k) list = await payRepo.getEvidence(row.macaroonId);
      }
      return list;
    },
  };

  return store;
}

module.exports = { createSessionStore, slotClientId, serializeSession, deserializeSession, foldEvidence };
