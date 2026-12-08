// src/repo/payMemory.js
// 付款層 repository 的記憶體實作：單元測試用。介面與語意必須與 payPrisma.js 一致，兩者由 test/pay-repo-contract-suite.js 的同一組測試驗證。
//
// 所有時間都由呼叫端傳入（Date），repository 不自己讀時鐘。回傳的物件都是複本。

"use strict";

const { UniqueViolation, ACTIVE_STATUSES, TERMINAL_STATUSES } = require("./payErrors");

const ACTIVE = new Set(ACTIVE_STATUSES);
const TERMINAL = new Set(TERMINAL_STATUSES);

/** 深層複製：保留 Buffer、Date、bigint（structuredClone 會把 Buffer 變成 Uint8Array） */
function clone(v) {
  if (v === null || v === undefined) return v;
  if (Buffer.isBuffer(v)) return Buffer.from(v);
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}

const lower = (s) => String(s).toLowerCase();

function createMemoryPayRepo() {
  const dataKeys = new Map();
  const requests = new Map();
  const sessions = new Map();
  const uuidIndex = new Map(); // uuid（小寫）→ macaroonId
  const currents = new Map(); // `${familyId}|${provider}` → { macaroonId }
  const inflight = new Map();
  const evidence = [];
  let evidenceSeq = 0n;
  const delegateKeys = new Map(); // mandateHash（小寫）→ 列
  const clientModes = new Map(); // `${owner}|${clientId}` → { ownerAddress, clientId, autonomous, updatedAt }
  const dailyCalls = new Map(); // `${mandateHash}|${day}` → calls

  const cur = (familyId, provider) => `${familyId}|${lower(provider)}`;

  return {
    kind: "memory",

    // ---- 資料金鑰 ----
    async getOwnerDataKey(owner) {
      return clone(dataKeys.get(lower(owner)) || null);
    },
    /** 已有就不覆蓋，回傳資料庫裡的那一筆（並行建立時所有人拿到同一把） */
    async insertOwnerDataKeyIfAbsent(owner, wrapped, now) {
      const k = lower(owner);
      if (!dataKeys.has(k)) dataKeys.set(k, { ownerAddress: k, wrapped: Buffer.from(wrapped), createdAt: now });
      return clone(dataKeys.get(k));
    },

    // ---- 待簽請求 ----
    /**
     * 原子地檢查限額與去重後建立。回傳 { ok: true, request, deduped } 或 { ok: false, reason }。
     * reason：family_limit（這個家族的進行中請求過多）、owner_limit（這個擁有者的）、family_rate／owner_rate（每小時建立數）。
     * 去重：同一個家族有相同 requestHash 的進行中請求，直接回傳它（Claude 重送同一個呼叫不會再開一個）。
     */
    async insertPendingRequest(rec, limits) {
      const now = limits.now;
      const live = (r) => ACTIVE.has(r.status) && (r.status === "EXECUTING" || r.expiresAt > now);
      const mine = [...requests.values()].filter((r) => r.ownerAddress === rec.ownerAddress);
      const dup = mine.find((r) => r.familyId === rec.familyId && r.requestHash === rec.requestHash && live(r));
      if (dup) return { ok: true, request: clone(dup), deduped: true };
      const famActive = mine.filter((r) => r.familyId === rec.familyId && live(r)).length;
      if (famActive >= limits.maxActivePerFamily) return { ok: false, reason: "family_limit" };
      if (mine.filter(live).length >= limits.maxActivePerOwner) return { ok: false, reason: "owner_limit" };
      const since = new Date(now.getTime() - 3600_000);
      if (mine.filter((r) => r.familyId === rec.familyId && r.createdAt >= since).length >= limits.maxCreatedPerFamilyPerHour) return { ok: false, reason: "family_rate" };
      if (mine.filter((r) => r.createdAt >= since).length >= limits.maxCreatedPerOwnerPerHour) return { ok: false, reason: "owner_rate" };
      if (rec.macaroonId && [...requests.values()].some((r) => r.macaroonId === rec.macaroonId)) throw new UniqueViolation("macaroonId");
      const row = {
        version: 0,
        providerAddress: null,
        payTo: null,
        reason: null,
        lockedBy: null,
        lockExpiresAt: null,
        macaroonId: null,
        macaroonIdHash: null,
        previousMacaroonIds: [],
        sessionKeyAddress: null,
        sessionKeyCipher: null,
        exactJson: null,
        requestCipher: null,
        resultCipher: null,
        resultMeta: null,
        resultExpiresAt: null,
        failureCode: null,
        failureReason: null,
        executingAt: null,
        completedAt: null,
        updatedAt: rec.createdAt,
        ...clone(rec),
      };
      requests.set(row.id, row);
      return { ok: true, request: clone(row), deduped: false };
    },
    async getPendingRequest(id) {
      return clone(requests.get(id) || null);
    },
    /** compare-and-set：version 相符才套用 patch 並把 version 加一；回傳更新後的列，不符回 null */
    async casPendingRequest(id, expectedVersion, patch) {
      const r = requests.get(id);
      if (!r || r.version !== expectedVersion) return null;
      if (patch.macaroonId && [...requests.values()].some((x) => x.id !== id && x.macaroonId === patch.macaroonId)) throw new UniqueViolation("macaroonId");
      Object.assign(r, clone(patch));
      r.version += 1;
      return clone(r);
    },
    /**
     * before：分頁游標 { createdAt: Date, id }，只回「排序上在它之後」（更舊）的列；排序是 createdAt 與 id 由新到舊。
     * macaroonId：憑證的 UUID 或 bytes32 雜湊（小寫），找綁定過這張憑證的請求（目前的或鎖定逾時前取消的）。
     */
    async listPendingRequests({ ownerAddress, familyId, statuses, kinds, limit = 100, createdSince, before, macaroonId } = {}) {
      let list = [...requests.values()];
      if (before) list = list.filter((r) => r.createdAt < before.createdAt || (r.createdAt.getTime() === before.createdAt.getTime() && r.id < before.id));
      if (macaroonId) {
        const m = lower(macaroonId);
        list = list.filter((r) => r.macaroonId === m || r.macaroonIdHash === m || (r.previousMacaroonIds || []).includes(m));
      }
      if (ownerAddress) list = list.filter((r) => r.ownerAddress === ownerAddress);
      if (familyId) list = list.filter((r) => r.familyId === familyId);
      if (statuses) list = list.filter((r) => statuses.includes(r.status));
      if (kinds) list = list.filter((r) => kinds.includes(r.kind));
      if (createdSince) list = list.filter((r) => r.createdAt >= createdSince);
      list.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
      return list.slice(0, limit).map(clone);
    },
    /** 維護工作用：指定狀態、到期時間早於（含）before 的請求 */
    async listRequestsExpiringBefore(statuses, before, limit = 500) {
      return [...requests.values()].filter((r) => statuses.includes(r.status) && r.expiresAt <= before).slice(0, limit).map(clone);
    },
    /** 結果內容已過保存期限、但密文還在的請求 */
    async listRequestsWithStaleResult(before, limit = 500) {
      return [...requests.values()].filter((r) => r.resultCipher && r.resultExpiresAt && r.resultExpiresAt <= before).slice(0, limit).map(clone);
    },
    /** 已結束、最後更新早於 before 的請求整列刪除（結果與請求原文早就清掉了；憑證與證據在會話與證據表，不受影響） */
    async deleteTerminalRequests(before) {
      let n = 0;
      for (const [id, r] of requests) {
        if (TERMINAL.has(r.status) && r.updatedAt < before) {
          requests.delete(id);
          n++;
        }
      }
      return n;
    },

    // ---- 會話 ----
    /**
     * 新增或更新一張憑證的會話。已存在時不改 owner／family；blobCipher 只有在金鑰尚未銷毀時才寫入
     * （銷毀之後，仍在執行的呼叫之後的 putSession 不能把金鑰寫回去）。回傳 { created, keyDestroyed }
     */
    async upsertSession(row) {
      const id = lower(row.macaroonId);
      const ex = sessions.get(id);
      if (ex) {
        // 補上 uuid 之前先檢查：這個 uuid 已被另一張會話使用就拋 UniqueViolation（與 Prisma 的唯一鍵一致，不默默改指向）。
        // 要在改任何欄位之前檢查，失敗時不留下半套更新
        if (row.uuid && !ex.uuid) {
          const u = lower(row.uuid);
          if (uuidIndex.has(u) && uuidIndex.get(u) !== id) throw new UniqueViolation("uuid");
        }
        for (const k of ["providerAddress", "maxCap", "price", "expiresAt", "calls", "cumulative", "broken"]) if (row[k] !== undefined) ex[k] = k === "providerAddress" ? lower(row[k]) : clone(row[k]);
        if (row.uuid && !ex.uuid) {
          ex.uuid = lower(row.uuid);
          uuidIndex.set(ex.uuid, id);
        }
        if (!ex.keyDestroyedAt && row.blobCipher) ex.blobCipher = Buffer.from(row.blobCipher);
        ex.updatedAt = row.now;
        return { created: false, keyDestroyed: !!ex.keyDestroyedAt };
      }
      const uuid = row.uuid ? lower(row.uuid) : null;
      if (uuid && uuidIndex.has(uuid)) throw new UniqueViolation("uuid");
      sessions.set(id, {
        macaroonId: id,
        uuid,
        ownerAddress: row.ownerAddress,
        familyId: row.familyId,
        providerAddress: lower(row.providerAddress),
        requestId: row.requestId ?? null,
        strict: !!row.strict,
        maxCap: row.maxCap,
        price: row.price,
        expiresAt: clone(row.expiresAt),
        calls: row.calls ?? 0,
        cumulative: row.cumulative ?? 0n,
        broken: row.broken ?? null,
        blobCipher: row.blobCipher ? Buffer.from(row.blobCipher) : null,
        deactivatedAt: null,
        deactivatedReason: null,
        keyDestroyedAt: null,
        createdAt: row.now,
        updatedAt: row.now,
        // 委託模式：只在建立時寫入（更新既有列時忽略）
        delegated: !!row.delegated,
        signerAddress: row.signerAddress ? lower(row.signerAddress) : null,
        mandateHash: row.mandateHash ? lower(row.mandateHash) : null,
      });
      if (uuid) uuidIndex.set(uuid, id);
      return { created: true, keyDestroyed: false };
    },
    async getSession(id) {
      return clone(sessions.get(lower(id)) || null);
    },
    /** 以 macaroonId 或憑證 UUID 找 */
    async findSession(idOrUuid) {
      const k = lower(idOrUuid);
      return clone(sessions.get(k) || sessions.get(uuidIndex.get(k)) || null);
    },
    async listSessions({ ownerAddress, familyId, providerAddress, limit = 200 } = {}) {
      let list = [...sessions.values()];
      if (ownerAddress) list = list.filter((s) => s.ownerAddress === ownerAddress);
      if (familyId) list = list.filter((s) => s.familyId === familyId);
      if (providerAddress) list = list.filter((s) => s.providerAddress === lower(providerAddress));
      list.sort((a, b) => b.createdAt - a.createdAt || (a.macaroonId < b.macaroonId ? 1 : -1));
      return list.slice(0, limit).map(clone);
    },
    /** 依請求 id 批次找憑證（不受 listSessions 筆數上限影響）。同一個請求有多張時新的在前 */
    async listSessionsByRequestIds({ ownerAddress, requestIds }) {
      const wanted = new Set(requestIds || []);
      if (!wanted.size) return [];
      let list = [...sessions.values()].filter((s) => s.requestId && wanted.has(s.requestId));
      if (ownerAddress) list = list.filter((s) => s.ownerAddress === ownerAddress);
      list.sort((x, y) => y.createdAt - x.createdAt || (x.macaroonId < y.macaroonId ? 1 : -1));
      return list.map(clone);
    },
    async updateSessionMeta(id, patch) {
      const s = sessions.get(lower(id));
      if (!s) return false;
      for (const k of ["requestId", "strict"]) if (patch[k] !== undefined) s[k] = patch[k];
      return true;
    },
    /** 停用（保留第一次的原因）。回傳這次是否新停用 */
    async deactivateSession(id, reason, now) {
      const s = sessions.get(lower(id));
      if (!s || s.deactivatedAt) return false;
      s.deactivatedAt = now;
      s.deactivatedReason = reason;
      s.updatedAt = now;
      return true;
    },
    /** 停用某家族尚未停用的全部會話，回傳這次新停用的 macaroonId */
    async deactivateFamilySessions(familyId, reason, now) {
      const out = [];
      for (const s of sessions.values()) {
        if (s.familyId === familyId && !s.deactivatedAt) {
          s.deactivatedAt = now;
          s.deactivatedReason = reason;
          s.updatedAt = now;
          out.push(s.macaroonId);
        }
      }
      return out;
    },
    /** 停用某份委託尚未停用的全部會話（委託撤銷、到期、退役），回傳這次新停用的 macaroonId */
    async deactivateMandateSessions(mandateHash, reason, now) {
      const out = [];
      for (const s of sessions.values()) {
        if (s.mandateHash === lower(mandateHash) && !s.deactivatedAt) {
          s.deactivatedAt = now;
          s.deactivatedReason = reason;
          s.updatedAt = now;
          out.push(s.macaroonId);
        }
      }
      return out;
    },
    /** 銷毀會話金鑰（密文設成 null；記錄與證據保留）。回傳這次是否新銷毀 */
    async destroySessionKey(id, now) {
      const s = sessions.get(lower(id));
      if (!s || s.keyDestroyedAt) return false;
      s.blobCipher = null;
      s.keyDestroyedAt = now;
      s.updatedAt = now;
      return true;
    },
    /** 金鑰還在、而且（已過期超過寬限、或已停用、或已標記壞掉）的會話 */
    async listSessionsDueForKeyDestroy({ expiredBefore, limit = 500 }) {
      return [...sessions.values()]
        .filter((s) => !s.keyDestroyedAt && (s.expiresAt <= expiredBefore || s.deactivatedAt || s.broken))
        .slice(0, limit)
        .map(clone);
    },
    /** 還握有金鑰的會話所屬的家族（撤銷對帳用） */
    async listFamiliesWithLiveKeys() {
      const seen = new Map();
      for (const s of sessions.values()) if (!s.keyDestroyedAt) seen.set(s.familyId, { familyId: s.familyId, ownerAddress: s.ownerAddress });
      return [...seen.values()];
    },

    // ---- 目前使用的憑證索引 ----
    async getCurrent(familyId, provider) {
      const c = currents.get(cur(familyId, provider));
      return c ? c.macaroonId : null;
    },
    /** 指到這張憑證；回傳先前指向的 macaroonId（沒有則 null） */
    async setCurrent(familyId, provider, macaroonId, now) {
      const k = cur(familyId, provider);
      const prev = currents.get(k);
      currents.set(k, { macaroonId: lower(macaroonId), updatedAt: now });
      return prev ? prev.macaroonId : null;
    },
    async clearCurrent(familyId, provider, macaroonId) {
      const k = cur(familyId, provider);
      const c = currents.get(k);
      if (c && (macaroonId === undefined || c.macaroonId === lower(macaroonId))) currents.delete(k);
    },
    /** 這個 id 若是某處的目前憑證，全部清掉（刪除會話時用） */
    async clearCurrentById(macaroonId) {
      for (const [k, c] of currents) if (c.macaroonId === lower(macaroonId)) currents.delete(k);
    },
    async listCurrent(familyId) {
      return [...currents.entries()].filter(([k]) => k.startsWith(`${familyId}|`)).map(([k, c]) => ({ provider: k.slice(familyId.length + 1), macaroonId: c.macaroonId }));
    },

    // ---- 進行中紀錄 ----
    async markInFlight(id, seq, now) {
      inflight.set(lower(id), { seq: String(seq), at: now });
    },
    async clearInFlight(id) {
      inflight.delete(lower(id));
    },
    async getInFlight(id) {
      return clone(inflight.get(lower(id)) || null);
    },
    async listInFlight() {
      return [...inflight.entries()].map(([macaroonId, v]) => ({ macaroonId, ...clone(v) }));
    },

    // ---- 證據（只增不減）----
    async appendEvidence(id, entry, now) {
      evidenceSeq += 1n;
      evidence.push({ id: evidenceSeq, macaroonId: lower(id), kind: entry.kind, at: Number(entry.at ?? now.getTime()), body: JSON.parse(JSON.stringify(entry)), createdAt: now });
    },
    /** 依寫入順序；回傳的是整份紀錄（body） */
    async getEvidence(id) {
      return evidence.filter((e) => e.macaroonId === lower(id)).map((e) => JSON.parse(JSON.stringify(e.body)));
    },

    // ---- 委派金鑰（支出委託）----
    /**
     * 原子地檢查「同一擁有者尚在登記期限內的 PREPARED 不超過 maxPrepared」後建立（status PREPARED）。
     * 回傳 { ok: true, row } 或 { ok: false, reason: "too_many_prepared" }；mandateHash 或 delegateAddress 已存在拋 UniqueViolation
     */
    async insertDelegateKey(rec, { now, maxPrepared }) {
      const hash = lower(rec.mandateHash);
      const owner = lower(rec.ownerAddress);
      const delegate = lower(rec.delegateAddress);
      if (delegateKeys.has(hash)) throw new UniqueViolation("mandateHash");
      for (const r of delegateKeys.values()) if (r.delegateAddress === delegate) throw new UniqueViolation("delegateAddress");
      const preparing = [...delegateKeys.values()].filter((r) => r.ownerAddress === owner && r.status === "PREPARED" && r.registerBy > now).length;
      if (preparing >= maxPrepared) return { ok: false, reason: "too_many_prepared" };
      const row = {
        mandateHash: hash,
        ownerAddress: owner,
        delegateAddress: delegate,
        mandate: clone(rec.mandate),
        delegateSignature: rec.delegateSignature,
        registerBy: clone(rec.registerBy),
        expiresAt: clone(rec.expiresAt),
        keyCipher: Buffer.from(rec.keyCipher),
        status: "PREPARED",
        retiredReason: null,
        createdAt: rec.createdAt,
        activatedAt: null,
        retiredAt: null,
      };
      delegateKeys.set(hash, row);
      return { ok: true, row: clone(row) };
    },
    async getDelegateKey(mandateHash) {
      return clone(delegateKeys.get(lower(mandateHash)) || null);
    },
    /** 新的在前；statuses 省略就是全部 */
    async listDelegateKeys({ ownerAddress, statuses, limit = 50 } = {}) {
      let list = [...delegateKeys.values()];
      if (ownerAddress) list = list.filter((r) => r.ownerAddress === lower(ownerAddress));
      if (statuses) list = list.filter((r) => statuses.includes(r.status));
      list.sort((a, b) => b.createdAt - a.createdAt || (a.mandateHash < b.mandateHash ? -1 : 1));
      return list.slice(0, limit).map(clone);
    },
    /** PREPARED → ACTIVE（compare-and-set）。回傳這次是否轉換 */
    async activateDelegateKey(mandateHash, now) {
      const r = delegateKeys.get(lower(mandateHash));
      if (!r || r.status !== "PREPARED") return false;
      r.status = "ACTIVE";
      r.activatedAt = now;
      return true;
    },
    /** 退役：狀態、原因、時間與清除密文在同一次更新。已退役的不動（保留第一次的原因）。回傳這次是否新退役 */
    async retireDelegateKey(mandateHash, reason, now) {
      const r = delegateKeys.get(lower(mandateHash));
      if (!r || r.status === "RETIRED") return false;
      r.status = "RETIRED";
      r.retiredReason = reason;
      r.retiredAt = now;
      r.keyCipher = null;
      return true;
    },

    // ---- 客戶端的自主付款旗標 ----
    async setClientAutonomous(ownerAddress, clientId, autonomous, now) {
      clientModes.set(`${lower(ownerAddress)}|${clientId}`, { ownerAddress: lower(ownerAddress), clientId, autonomous: !!autonomous, updatedAt: now });
    },
    async getClientAutonomous(ownerAddress, clientId) {
      const m = clientModes.get(`${lower(ownerAddress)}|${clientId}`);
      return !!(m && m.autonomous);
    },
    /** 這個擁有者設為自主的客戶端 id 清單 */
    async listAutonomousClients(ownerAddress) {
      return [...clientModes.values()].filter((m) => m.ownerAddress === lower(ownerAddress) && m.autonomous).map((m) => m.clientId);
    },
    async clearClientAutonomous(ownerAddress, clientId) {
      clientModes.delete(`${lower(ownerAddress)}|${clientId}`);
    },

    // ---- 每日呼叫計數 ----
    /** 這一天的次數小於 limit 才加一。回傳 { ok, calls }（ok 為 false 時 calls 是目前的次數，沒有增加） */
    async bumpMandateCalls(mandateHash, day, limit) {
      const k = `${lower(mandateHash)}|${day}`;
      const cur = dailyCalls.get(k) || 0;
      if (cur >= limit) return { ok: false, calls: cur };
      dailyCalls.set(k, cur + 1);
      return { ok: true, calls: cur + 1 };
    },
    /** 退還一次先前 bumpMandateCalls 保留的名額：計數大於 0 才減一（不會成負數、不建立列）。回傳 { ok, calls }（ok 為 false 時沒有可退的） */
    async releaseMandateCalls(mandateHash, day) {
      const k = `${lower(mandateHash)}|${day}`;
      const cur = dailyCalls.get(k) || 0;
      if (cur <= 0) return { ok: false, calls: cur };
      dailyCalls.set(k, cur - 1);
      return { ok: true, calls: cur - 1 };
    },
    async getMandateCalls(mandateHash, day) {
      return dailyCalls.get(`${lower(mandateHash)}|${day}`) || 0;
    },

    async close() {},
  };
}

module.exports = { createMemoryPayRepo, clone };
