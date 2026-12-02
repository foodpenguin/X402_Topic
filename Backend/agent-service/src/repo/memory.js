// src/repo/memory.js
// 記憶體實作的 repository：單元測試用。介面與語意（特別是「原子的單次使用」）必須與 prisma.js 一致，
// 兩者由 test/repo-contract.js 的同一組測試驗證。
//
// 所有時間都由呼叫端傳入（Date），repository 不自己讀時鐘。回傳的物件都是複本，改動不會影響內部狀態。

"use strict";

const clone = (v) => (v === null || v === undefined ? v : structuredClone(v));

function createMemoryRepo() {
  const owners = new Map();
  const clients = new Map();
  const authRequests = new Map();
  const authCodes = new Map();
  const accessTokens = new Map(); // id -> rec
  const accessByHash = new Map();
  const refreshTokens = new Map();
  const refreshByHash = new Map();
  const revokedFamilies = new Map(); // familyId -> revokedAt
  const nonces = new Map();
  const sessions = new Map();
  const sessionByHash = new Map();

  /** 標記這些家族的所有權杖列為已撤銷，回傳新撤銷的筆數 */
  function markFamilies(families, now) {
    const set = new Set(families);
    let n = 0;
    for (const t of [...accessTokens.values(), ...refreshTokens.values()]) {
      if (set.has(t.familyId) && !t.revokedAt) { t.revokedAt = now; n++; }
    }
    return n;
  }
  function familiesOf(clientId, ownerAddress) {
    const out = new Set();
    for (const t of [...accessTokens.values(), ...refreshTokens.values(), ...authCodes.values()]) {
      if (t.clientId === clientId && t.ownerAddress === ownerAddress) out.add(t.familyId);
    }
    return [...out];
  }

  return {
    kind: "memory",

    // ---- 擁有者 ----
    async upsertOwner(address, now) {
      const cur = owners.get(address);
      if (cur) cur.lastLoginAt = now;
      else owners.set(address, { address, createdAt: now, lastLoginAt: now });
      return clone(owners.get(address));
    },

    // ---- OAuth 客戶端 ----
    async createClient(rec) {
      if (clients.has(rec.id)) throw new Error("client 已存在");
      clients.set(rec.id, { clientName: null, lastUsedAt: null, ...clone(rec) });
      return clone(clients.get(rec.id));
    },
    async getClient(id) {
      return clone(clients.get(id) || null);
    },
    async touchClient(id, now) {
      const c = clients.get(id);
      if (c) c.lastUsedAt = now;
    },
    async countClients() {
      return clients.size;
    },
    /**
     * 清掉沒在用的客戶端（都要求沒有尚未到期的 refresh token）：
     *   - 最後使用（沒有就是建立）時間早於 before；
     *   - 或「從沒完成過授權碼兌換」（lastUsedAt 為空）而且建立時間早於 unusedBefore（沒給就不套用這條）。
     * lastUsedAt 只在成功兌換授權碼或 refresh 時更新，未登入的 /oauth/authorize 不會讓客戶端「看起來有在用」。
     */
    async deleteStaleClients(before, now, unusedBefore = null) {
      let n = 0;
      for (const [id, c] of [...clients]) {
        const idle = (c.lastUsedAt || c.createdAt) < before;
        const neverUsed = unusedBefore !== null && !c.lastUsedAt && c.createdAt < unusedBefore;
        if (!idle && !neverUsed) continue;
        const live = [...refreshTokens.values()].some((t) => t.clientId === id && t.expiresAt > now && !t.revokedAt);
        if (live) continue;
        clients.delete(id);
        for (const [k, r] of authRequests) if (r.clientId === id) authRequests.delete(k);
        for (const [k, r] of authCodes) if (r.clientId === id) authCodes.delete(k);
        for (const [k, t] of accessTokens) if (t.clientId === id) { accessTokens.delete(k); accessByHash.delete(t.tokenHash); }
        for (const [k, t] of refreshTokens) if (t.clientId === id) { refreshTokens.delete(k); refreshByHash.delete(t.tokenHash); }
        n++;
      }
      return n;
    },

    // ---- 待同意的授權請求 ----
    async createAuthRequest(rec) {
      authRequests.set(rec.id, { state: null, scope: null, consumedAt: null, ...clone(rec) });
    },
    async getAuthRequest(id) {
      return clone(authRequests.get(id) || null);
    },
    /** 原子：未使用且未到期才標記並回傳；否則 null */
    async consumeAuthRequest(id, now) {
      const r = authRequests.get(id);
      if (!r || r.consumedAt || r.expiresAt <= now) return null;
      const before = clone(r);
      r.consumedAt = now;
      return before;
    },

    // ---- 授權碼 ----
    async createAuthCode(rec) {
      authCodes.set(rec.codeHash, { usedAt: null, ...clone(rec) });
    },
    /** 原子的單次使用。{ status: ok | not_found | reused | expired, code } */
    async consumeAuthCode(codeHash, now) {
      const c = authCodes.get(codeHash);
      if (!c) return { status: "not_found", code: null };
      if (c.usedAt) return { status: "reused", code: clone(c) };
      c.usedAt = now;
      if (c.expiresAt <= now) return { status: "expired", code: clone(c) };
      return { status: "ok", code: clone(c) };
    },

    // ---- 權杖 ----
    async createAccessToken(rec) {
      const r = { revokedAt: null, ...clone(rec) };
      accessTokens.set(r.id, r);
      accessByHash.set(r.tokenHash, r.id);
    },
    async createRefreshToken(rec) {
      const r = { usedAt: null, revokedAt: null, ...clone(rec) };
      refreshTokens.set(r.id, r);
      refreshByHash.set(r.tokenHash, r.id);
    },
    async getAccessTokenByHash(hash) {
      return clone(accessTokens.get(accessByHash.get(hash)) || null);
    },
    async getRefreshTokenByHash(hash) {
      return clone(refreshTokens.get(refreshByHash.get(hash)) || null);
    },
    /** 原子：尚未使用且未撤銷才標記為已使用，回傳是否成功（false 表示已被用過或被撤銷） */
    async markRefreshUsed(id, now) {
      const t = refreshTokens.get(id);
      if (!t || t.usedAt || t.revokedAt) return false;
      t.usedAt = now;
      return true;
    },
    /**
     * 撤銷一個授權家族：先持久記錄「家族已撤銷」，再標記既有權杖列（順序不可對調，見 provider.js 的簽發後複查）。
     * 已撤銷的保留原時間。回傳這次新撤銷的權杖筆數
     */
    async revokeFamily(familyId, now) {
      if (!revokedFamilies.has(familyId)) revokedFamilies.set(familyId, now);
      return markFamilies([familyId], now);
    },
    /**
     * 撤銷某擁有者在某客戶端的全部授權：涵蓋權杖的家族，以及還在兌換中的授權碼的家族（授權碼已帶 familyId）。
     * 回傳這次新撤銷的權杖筆數
     */
    async revokeClientOwnerTokens(clientId, ownerAddress, now) {
      const families = familiesOf(clientId, ownerAddress);
      for (const f of families) if (!revokedFamilies.has(f)) revokedFamilies.set(f, now);
      return markFamilies(families, now);
    },
    /** 這個擁有者在某客戶端的授權家族（來自權杖與授權碼） */
    async listFamiliesForClientOwner(clientId, ownerAddress) {
      return familiesOf(clientId, ownerAddress);
    },
    async isFamilyRevoked(familyId) {
      return revokedFamilies.has(familyId);
    },
    /** 清掉撤銷時間早於 before 的家族記錄（呼叫端保證在那之後這個家族不可能再有有效權杖） */
    async deleteRevokedFamilies(before) {
      let n = 0;
      for (const [k, at] of revokedFamilies) if (at < before) { revokedFamilies.delete(k); n++; }
      return n;
    },
    async listRefreshTokensByOwner(ownerAddress) {
      return [...refreshTokens.values()].filter((t) => t.ownerAddress === ownerAddress).map(clone);
    },
    /**
     * 授權家族的狀態：revoked＝家族已被記錄為撤銷，或任何一枚權杖被撤銷；
     * live＝沒被撤銷、而且還有未撤銷、未到期的 refresh token
     * （家族「活著」才能繼續使用它核准的憑證與會話；付款層以此對帳）
     */
    async familyStatus(familyId, now) {
      const toks = [...accessTokens.values(), ...refreshTokens.values()].filter((t) => t.familyId === familyId);
      const revoked = revokedFamilies.has(familyId) || toks.some((t) => !!t.revokedAt);
      return {
        exists: toks.length > 0,
        revoked,
        live: !revoked && [...refreshTokens.values()].some((t) => t.familyId === familyId && !t.revokedAt && t.expiresAt > now),
      };
    },

    // ---- SIWE nonce ----
    async createNonce(rec) {
      nonces.set(rec.nonce, { usedAt: null, ...clone(rec) });
    },
    /** 原子的單次使用：存在、未使用、未到期才回 true */
    async consumeNonce(nonce, now) {
      const n = nonces.get(nonce);
      if (!n || n.usedAt || n.expiresAt <= now) return false;
      n.usedAt = now;
      return true;
    },

    // ---- 主控台工作階段 ----
    async createConsoleSession(rec) {
      const r = { revokedAt: null, ...clone(rec) };
      sessions.set(r.id, r);
      sessionByHash.set(r.tokenHash, r.id);
    },
    async getConsoleSessionByHash(hash) {
      return clone(sessions.get(sessionByHash.get(hash)) || null);
    },
    async revokeConsoleSession(id, now) {
      const s = sessions.get(id);
      if (s && !s.revokedAt) s.revokedAt = now;
    },

    // ---- 清理 ----
    /** 刪除早於 before 到期的紀錄（refresh token 要留到它自己到期，之後重用偵測才有意義） */
    async deleteExpired(before) {
      let n = 0;
      for (const [k, v] of authRequests) if (v.expiresAt < before) { authRequests.delete(k); n++; }
      for (const [k, v] of authCodes) if (v.expiresAt < before) { authCodes.delete(k); n++; }
      for (const [k, v] of nonces) if (v.expiresAt < before) { nonces.delete(k); n++; }
      for (const [k, v] of accessTokens) if (v.expiresAt < before) { accessTokens.delete(k); accessByHash.delete(v.tokenHash); n++; }
      for (const [k, v] of refreshTokens) if (v.expiresAt < before) { refreshTokens.delete(k); refreshByHash.delete(v.tokenHash); n++; }
      for (const [k, v] of sessions) if (v.expiresAt < before) { sessions.delete(k); sessionByHash.delete(v.tokenHash); n++; }
      return n;
    },

    async close() {},
  };
}

module.exports = { createMemoryRepo };
