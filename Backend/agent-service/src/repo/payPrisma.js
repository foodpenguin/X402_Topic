// src/repo/payPrisma.js
// 付款層 repository 的 Prisma 實作（PostgreSQL）。介面與語意與 payMemory.js 一致，由 test/pay-repo-contract-suite.js 驗證。
//
// 原子性的來源：
//   - 待簽請求的狀態轉移：casPendingRequest 以「id 與 version」為條件的單一 UPDATE（Prisma 的 update 帶非唯一欄位的 where），
//     沒有比對到就回 null，不先讀後寫。
//   - 建立請求時的限額與去重：同一個交易內以 pg_advisory_xact_lock（以擁有者為鍵）序列化，再計數與寫入。
//     這個交易很短（幾個查詢），遠低於 Prisma 的互動式交易逾時；與「對供應商呼叫」用的鎖無關（那一種見 payments/locks.js）。
//   - 會話金鑰銷毀後不得被寫回：upsertSession 的更新帶 keyDestroyedAt IS NULL 的條件。

"use strict";

const { createPrisma } = require("../db/pool");
const { UniqueViolation, ACTIVE_STATUSES, TERMINAL_STATUSES } = require("./payErrors");

const lower = (s) => String(s).toLowerCase();

/** Prisma 7 把 Bytes 欄位讀成 Uint8Array；上層（與記憶體實作）一律用 Buffer */
const BYTES_FIELDS = ["wrapped", "sessionKeyCipher", "requestCipher", "resultCipher", "blobCipher", "keyCipher"];
function fix(row) {
  if (!row) return row;
  for (const f of BYTES_FIELDS) if (row[f] && !Buffer.isBuffer(row[f])) row[f] = Buffer.from(row[f].buffer, row[f].byteOffset, row[f].byteLength);
  return row;
}
const fixAll = (rows) => rows.map(fix);

/**
 * 可為 null 的 Json 欄位：Prisma 不接受 JS 的 null，要寫成資料庫的 NULL 必須用 Prisma.DbNull
 * （上層與記憶體實作一律用 null 表示「沒有」，轉換只在這裡做）。延遲載入 Prisma，只用記憶體實作的測試不需要產生過的 client
 */
const JSON_FIELDS = ["exactJson", "resultMeta"];
function jsonNulls(data) {
  let out = data;
  for (const f of JSON_FIELDS) {
    if (data[f] === null) {
      if (out === data) out = { ...data };
      out[f] = require("@prisma/client").Prisma.DbNull;
    }
  }
  return out;
}

/**
 * 衝突的欄位名稱。Prisma 7 搭配 driver adapter 時，meta.target 不存在，欄位在 meta.driverAdapterError.cause.constraint.fields
 * （舊版與原生引擎是 meta.target）。
 */
function uniqueFields(e) {
  const m = (e && e.meta) || {};
  const t = m.target || (m.driverAdapterError && m.driverAdapterError.cause && m.driverAdapterError.cause.constraint && m.driverAdapterError.cause.constraint.fields);
  return Array.isArray(t) ? t.join(",") : String(t || "unique");
}

/** Prisma 的唯一鍵衝突（P2002）轉成共用的 UniqueViolation */
function mapUnique(e) {
  return e && e.code === "P2002" ? new UniqueViolation(uniqueFields(e)) : e;
}

/** @param {{ prisma?: any, databaseUrl?: string }} opts */
function createPrismaPayRepo({ prisma, databaseUrl } = {}) {
  const db = prisma || createPrisma(databaseUrl);

  return {
    kind: "prisma",

    // ---- 資料金鑰 ----
    async getOwnerDataKey(owner) {
      return fix(await db.ownerDataKey.findUnique({ where: { ownerAddress: lower(owner) } }));
    },
    async insertOwnerDataKeyIfAbsent(owner, wrapped, now) {
      const ownerAddress = lower(owner);
      await db.ownerDataKey.createMany({ data: [{ ownerAddress, wrapped, createdAt: now }], skipDuplicates: true });
      return fix(await db.ownerDataKey.findUnique({ where: { ownerAddress } }));
    },

    // ---- 待簽請求 ----
    async insertPendingRequest(rec, limits) {
      const now = limits.now;
      try {
        return await db.$transaction(
          async (tx) => {
            // 同一個擁有者的建立請求序列化：計數與寫入之間不會被另一個建立請求插隊
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`x402agent:pending:${rec.ownerAddress}`}, 0))`;
            const liveWhere = { ownerAddress: rec.ownerAddress, status: { in: ACTIVE_STATUSES }, OR: [{ status: "EXECUTING" }, { expiresAt: { gt: now } }] };
            const dup = await tx.pendingRequest.findFirst({ where: { ...liveWhere, familyId: rec.familyId, requestHash: rec.requestHash } });
            if (dup) return { ok: true, request: fix(dup), deduped: true };
            if ((await tx.pendingRequest.count({ where: { ...liveWhere, familyId: rec.familyId } })) >= limits.maxActivePerFamily) return { ok: false, reason: "family_limit" };
            if ((await tx.pendingRequest.count({ where: liveWhere })) >= limits.maxActivePerOwner) return { ok: false, reason: "owner_limit" };
            const since = new Date(now.getTime() - 3600_000);
            if ((await tx.pendingRequest.count({ where: { ownerAddress: rec.ownerAddress, familyId: rec.familyId, createdAt: { gte: since } } })) >= limits.maxCreatedPerFamilyPerHour) return { ok: false, reason: "family_rate" };
            if ((await tx.pendingRequest.count({ where: { ownerAddress: rec.ownerAddress, createdAt: { gte: since } } })) >= limits.maxCreatedPerOwnerPerHour) return { ok: false, reason: "owner_rate" };
            const request = await tx.pendingRequest.create({ data: jsonNulls({ version: 0, previousMacaroonIds: [], updatedAt: rec.createdAt, ...rec }) });
            return { ok: true, request: fix(request), deduped: false };
          },
          { timeout: 10_000, maxWait: 10_000 },
        );
      } catch (e) {
        throw mapUnique(e);
      }
    },
    async getPendingRequest(id) {
      return fix(await db.pendingRequest.findUnique({ where: { id } }));
    },
    async casPendingRequest(id, expectedVersion, patch) {
      try {
        return fix(await db.pendingRequest.update({ where: { id, version: expectedVersion }, data: { ...jsonNulls(patch), version: { increment: 1 } } }));
      } catch (e) {
        if (e && e.code === "P2025") return null; // 沒有比對到（version 已變或請求不存在）
        throw mapUnique(e);
      }
    },
    async listPendingRequests({ ownerAddress, familyId, statuses, kinds, limit = 100, createdSince, before, macaroonId } = {}) {
      const where = {};
      const and = [];
      // 分頁游標：排序是 createdAt、id 由新到舊，取排序上在游標之後（更舊）的列
      if (before) and.push({ OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] });
      // 憑證的 UUID 或 bytes32 雜湊：目前綁定的，或鎖定逾時前已取消的
      if (macaroonId) {
        const m = lower(macaroonId);
        and.push({ OR: [{ macaroonId: m }, { macaroonIdHash: m }, { previousMacaroonIds: { has: m } }] });
      }
      if (and.length) where.AND = and;
      if (ownerAddress) where.ownerAddress = ownerAddress;
      if (familyId) where.familyId = familyId;
      if (statuses) where.status = { in: statuses };
      if (kinds) where.kind = { in: kinds };
      if (createdSince) where.createdAt = { gte: createdSince };
      return fixAll(await db.pendingRequest.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit }));
    },
    async listRequestsExpiringBefore(statuses, before, limit = 500) {
      return fixAll(await db.pendingRequest.findMany({ where: { status: { in: statuses }, expiresAt: { lte: before } }, take: limit }));
    },
    async listRequestsWithStaleResult(before, limit = 500) {
      return fixAll(await db.pendingRequest.findMany({ where: { resultCipher: { not: null }, resultExpiresAt: { lte: before } }, take: limit }));
    },
    async deleteTerminalRequests(before) {
      const r = await db.pendingRequest.deleteMany({ where: { status: { in: TERMINAL_STATUSES }, updatedAt: { lt: before } } });
      return r.count;
    },

    // ---- 會話 ----
    async upsertSession(row) {
      const id = lower(row.macaroonId);
      const meta = {};
      for (const k of ["providerAddress", "maxCap", "price", "expiresAt", "calls", "cumulative", "broken"]) if (row[k] !== undefined) meta[k] = k === "providerAddress" ? lower(row[k]) : row[k];
      for (let attempt = 0; attempt < 3; attempt++) {
        // 金鑰還在：整列（含密文）更新
        const full = await db.agentSession.updateMany({
          where: { macaroonId: id, keyDestroyedAt: null },
          data: { ...meta, ...(row.blobCipher ? { blobCipher: row.blobCipher } : {}), updatedAt: row.now },
        });
        if (full.count === 1) {
          if (row.uuid) await db.agentSession.updateMany({ where: { macaroonId: id, uuid: null }, data: { uuid: lower(row.uuid) } }).catch((e) => { throw mapUnique(e); });
          return { created: false, keyDestroyed: false };
        }
        // 金鑰已銷毀：只更新中繼資料，密文不寫回
        const metaOnly = await db.agentSession.updateMany({ where: { macaroonId: id }, data: { ...meta, updatedAt: row.now } });
        if (metaOnly.count === 1) return { created: false, keyDestroyed: true };
        try {
          await db.agentSession.create({
            data: {
              macaroonId: id,
              uuid: row.uuid ? lower(row.uuid) : null,
              ownerAddress: row.ownerAddress,
              familyId: row.familyId,
              providerAddress: lower(row.providerAddress),
              requestId: row.requestId ?? null,
              strict: !!row.strict,
              maxCap: row.maxCap,
              price: row.price,
              expiresAt: row.expiresAt,
              calls: row.calls ?? 0,
              cumulative: row.cumulative ?? 0n,
              broken: row.broken ?? null,
              blobCipher: row.blobCipher ?? null,
              createdAt: row.now,
              updatedAt: row.now,
              // 委託模式：只在建立時寫入
              delegated: !!row.delegated,
              signerAddress: row.signerAddress ? lower(row.signerAddress) : null,
              mandateHash: row.mandateHash ? lower(row.mandateHash) : null,
            },
          });
          return { created: true, keyDestroyed: false };
        } catch (e) {
          // 並行的另一個 upsert 搶先建立（macaroonId 的唯一鍵）：回頭走更新
          if (e && e.code === "P2002" && uniqueFields(e).includes("macaroonId") && attempt < 2) continue;
          throw mapUnique(e);
        }
      }
      throw new Error("upsertSession: 重試次數用盡");
    },
    async getSession(id) {
      return fix(await db.agentSession.findUnique({ where: { macaroonId: lower(id) } }));
    },
    async findSession(idOrUuid) {
      const k = lower(idOrUuid);
      return fix((await db.agentSession.findUnique({ where: { macaroonId: k } })) || (await db.agentSession.findUnique({ where: { uuid: k } })));
    },
    async listSessions({ ownerAddress, familyId, providerAddress, limit = 200 } = {}) {
      const where = {};
      if (ownerAddress) where.ownerAddress = ownerAddress;
      if (familyId) where.familyId = familyId;
      if (providerAddress) where.providerAddress = lower(providerAddress);
      return fixAll(await db.agentSession.findMany({ where, orderBy: [{ createdAt: "desc" }, { macaroonId: "desc" }], take: limit }));
    },
    async listSessionsByRequestIds({ ownerAddress, requestIds }) {
      if (!requestIds || !requestIds.length) return [];
      const where = { requestId: { in: requestIds } };
      if (ownerAddress) where.ownerAddress = ownerAddress;
      return fixAll(await db.agentSession.findMany({ where, orderBy: [{ createdAt: "desc" }, { macaroonId: "desc" }] }));
    },
    async updateSessionMeta(id, patch) {
      const data = {};
      for (const k of ["requestId", "strict"]) if (patch[k] !== undefined) data[k] = patch[k];
      const r = await db.agentSession.updateMany({ where: { macaroonId: lower(id) }, data });
      return r.count === 1;
    },
    async deactivateSession(id, reason, now) {
      const r = await db.agentSession.updateMany({ where: { macaroonId: lower(id), deactivatedAt: null }, data: { deactivatedAt: now, deactivatedReason: reason, updatedAt: now } });
      return r.count === 1;
    },
    async deactivateFamilySessions(familyId, reason, now) {
      return db.$transaction(async (tx) => {
        const rows = await tx.agentSession.findMany({ where: { familyId, deactivatedAt: null }, select: { macaroonId: true } });
        const ids = rows.map((r) => r.macaroonId);
        if (ids.length) await tx.agentSession.updateMany({ where: { macaroonId: { in: ids }, deactivatedAt: null }, data: { deactivatedAt: now, deactivatedReason: reason, updatedAt: now } });
        return ids;
      });
    },
    async deactivateMandateSessions(mandateHash, reason, now) {
      return db.$transaction(async (tx) => {
        const rows = await tx.agentSession.findMany({ where: { mandateHash: lower(mandateHash), deactivatedAt: null }, select: { macaroonId: true } });
        const ids = rows.map((r) => r.macaroonId);
        if (ids.length) await tx.agentSession.updateMany({ where: { macaroonId: { in: ids }, deactivatedAt: null }, data: { deactivatedAt: now, deactivatedReason: reason, updatedAt: now } });
        return ids;
      });
    },
    async destroySessionKey(id, now) {
      const r = await db.agentSession.updateMany({ where: { macaroonId: lower(id), keyDestroyedAt: null }, data: { blobCipher: null, keyDestroyedAt: now, updatedAt: now } });
      return r.count === 1;
    },
    async listSessionsDueForKeyDestroy({ expiredBefore, limit = 500 }) {
      return fixAll(
        await db.agentSession.findMany({
          where: { keyDestroyedAt: null, OR: [{ expiresAt: { lte: expiredBefore } }, { deactivatedAt: { not: null } }, { broken: { not: null } }] },
          take: limit,
        }),
      );
    },
    async listFamiliesWithLiveKeys() {
      const rows = await db.agentSession.findMany({ where: { keyDestroyedAt: null }, select: { familyId: true, ownerAddress: true }, distinct: ["familyId"] });
      return rows;
    },

    // ---- 目前使用的憑證索引 ----
    async getCurrent(familyId, provider) {
      const r = await db.agentSessionCurrent.findUnique({ where: { familyId_providerAddress: { familyId, providerAddress: lower(provider) } } });
      return r ? r.macaroonId : null;
    },
    async setCurrent(familyId, provider, macaroonId, now) {
      const providerAddress = lower(provider);
      // 呼叫端（SDK 的 _register）在 open 鎖之內呼叫，同一個 (familyId, provider) 不會並行；這裡仍以交易讀舊值再寫，確保 prev 與寫入同一份快照
      return db.$transaction(async (tx) => {
        const prev = await tx.agentSessionCurrent.findUnique({ where: { familyId_providerAddress: { familyId, providerAddress } } });
        await tx.agentSessionCurrent.upsert({
          where: { familyId_providerAddress: { familyId, providerAddress } },
          create: { familyId, providerAddress, macaroonId: lower(macaroonId), updatedAt: now },
          update: { macaroonId: lower(macaroonId), updatedAt: now },
        });
        return prev ? prev.macaroonId : null;
      });
    },
    async clearCurrent(familyId, provider, macaroonId) {
      const where = { familyId, providerAddress: lower(provider) };
      if (macaroonId !== undefined) where.macaroonId = lower(macaroonId);
      await db.agentSessionCurrent.deleteMany({ where });
    },
    async clearCurrentById(macaroonId) {
      await db.agentSessionCurrent.deleteMany({ where: { macaroonId: lower(macaroonId) } });
    },
    async listCurrent(familyId) {
      const rows = await db.agentSessionCurrent.findMany({ where: { familyId } });
      return rows.map((r) => ({ provider: r.providerAddress, macaroonId: r.macaroonId }));
    },

    // ---- 進行中紀錄 ----
    async markInFlight(id, seq, now) {
      await db.agentSessionInFlight.upsert({ where: { macaroonId: lower(id) }, create: { macaroonId: lower(id), seq: String(seq), at: now }, update: { seq: String(seq), at: now } });
    },
    async clearInFlight(id) {
      await db.agentSessionInFlight.deleteMany({ where: { macaroonId: lower(id) } });
    },
    async getInFlight(id) {
      const r = await db.agentSessionInFlight.findUnique({ where: { macaroonId: lower(id) } });
      return r ? { seq: r.seq, at: r.at } : null;
    },
    async listInFlight() {
      const rows = await db.agentSessionInFlight.findMany({ orderBy: { at: "asc" } });
      return rows.map((r) => ({ macaroonId: r.macaroonId, seq: r.seq, at: r.at }));
    },

    // ---- 證據（只增不減）----
    async appendEvidence(id, entry, now) {
      const body = JSON.parse(JSON.stringify(entry));
      await db.agentEvidence.create({ data: { macaroonId: lower(id), kind: entry.kind, at: BigInt(Math.trunc(Number(entry.at ?? now.getTime()))), body, createdAt: now } });
    },
    async getEvidence(id) {
      const rows = await db.agentEvidence.findMany({ where: { macaroonId: lower(id) }, orderBy: { id: "asc" } });
      return rows.map((r) => r.body);
    },

    // ---- 委派金鑰（支出委託）----
    async insertDelegateKey(rec, { now, maxPrepared }) {
      const owner = lower(rec.ownerAddress);
      try {
        return await db.$transaction(
          async (tx) => {
            // 同一個擁有者的 prepare 序列化：計數與寫入之間不會被另一個 prepare 插隊
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`x402agent:mandate:${owner}`}, 0))`;
            const preparing = await tx.delegateKey.count({ where: { ownerAddress: owner, status: "PREPARED", registerBy: { gt: now } } });
            if (preparing >= maxPrepared) return { ok: false, reason: "too_many_prepared" };
            const row = await tx.delegateKey.create({
              data: {
                mandateHash: lower(rec.mandateHash),
                ownerAddress: owner,
                delegateAddress: lower(rec.delegateAddress),
                mandate: rec.mandate,
                delegateSignature: rec.delegateSignature,
                registerBy: rec.registerBy,
                expiresAt: rec.expiresAt,
                keyCipher: rec.keyCipher,
                status: "PREPARED",
                createdAt: rec.createdAt,
              },
            });
            return { ok: true, row: fix(row) };
          },
          { timeout: 10_000, maxWait: 10_000 },
        );
      } catch (e) {
        throw mapUnique(e);
      }
    },
    async getDelegateKey(mandateHash) {
      return fix(await db.delegateKey.findUnique({ where: { mandateHash: lower(mandateHash) } }));
    },
    async listDelegateKeys({ ownerAddress, statuses, limit = 50 } = {}) {
      const where = {};
      if (ownerAddress) where.ownerAddress = lower(ownerAddress);
      if (statuses) where.status = { in: statuses };
      return fixAll(await db.delegateKey.findMany({ where, orderBy: [{ createdAt: "desc" }, { mandateHash: "asc" }], take: limit }));
    },
    async activateDelegateKey(mandateHash, now) {
      const r = await db.delegateKey.updateMany({ where: { mandateHash: lower(mandateHash), status: "PREPARED" }, data: { status: "ACTIVE", activatedAt: now } });
      return r.count === 1;
    },
    async retireDelegateKey(mandateHash, reason, now) {
      // 狀態、原因、時間與清除密文在同一個 UPDATE：退役後私鑰不可能再被解開；已退役的不動（保留第一次的原因）
      const r = await db.delegateKey.updateMany({
        where: { mandateHash: lower(mandateHash), status: { not: "RETIRED" } },
        data: { status: "RETIRED", retiredReason: reason, retiredAt: now, keyCipher: null },
      });
      return r.count === 1;
    },

    // ---- 客戶端的自主付款旗標 ----
    async setClientAutonomous(ownerAddress, clientId, autonomous, now) {
      const ownerAddr = lower(ownerAddress);
      await db.ownerClientMode.upsert({
        where: { ownerAddress_clientId: { ownerAddress: ownerAddr, clientId } },
        create: { ownerAddress: ownerAddr, clientId, autonomous: !!autonomous, updatedAt: now },
        update: { autonomous: !!autonomous, updatedAt: now },
      });
    },
    async getClientAutonomous(ownerAddress, clientId) {
      const m = await db.ownerClientMode.findUnique({ where: { ownerAddress_clientId: { ownerAddress: lower(ownerAddress), clientId } } });
      return !!(m && m.autonomous);
    },
    async listAutonomousClients(ownerAddress) {
      const rows = await db.ownerClientMode.findMany({ where: { ownerAddress: lower(ownerAddress), autonomous: true }, select: { clientId: true } });
      return rows.map((r) => r.clientId);
    },
    async clearClientAutonomous(ownerAddress, clientId) {
      await db.ownerClientMode.deleteMany({ where: { ownerAddress: lower(ownerAddress), clientId } });
    },

    // ---- 每日呼叫計數 ----
    async bumpMandateCalls(mandateHash, day, limit) {
      // 單一陳述式：不存在就新增為 1，存在而小於上限才加一；沒有回傳列代表已達上限
      const rows = await db.$queryRaw`
        INSERT INTO "MandateDailyCalls" ("mandateHash", "day", "calls", "updatedAt")
        VALUES (${lower(mandateHash)}, ${day}, 1, now())
        ON CONFLICT ("mandateHash", "day") DO UPDATE SET "calls" = "MandateDailyCalls"."calls" + 1, "updatedAt" = now()
        WHERE "MandateDailyCalls"."calls" < ${limit}
        RETURNING "calls"`;
      if (rows.length) return { ok: true, calls: Number(rows[0].calls) };
      return { ok: false, calls: await this.getMandateCalls(mandateHash, day) };
    },
    async releaseMandateCalls(mandateHash, day) {
      // 單一陳述式：計數大於 0 才減一；沒有回傳列代表沒有可退的（不建立列、不成負數）
      const rows = await db.$queryRaw`
        UPDATE "MandateDailyCalls" SET "calls" = "calls" - 1, "updatedAt" = now()
        WHERE "mandateHash" = ${lower(mandateHash)} AND "day" = ${day} AND "calls" > 0
        RETURNING "calls"`;
      if (rows.length) return { ok: true, calls: Number(rows[0].calls) };
      return { ok: false, calls: await this.getMandateCalls(mandateHash, day) };
    },
    async getMandateCalls(mandateHash, day) {
      const r = await db.mandateDailyCalls.findUnique({ where: { mandateHash_day: { mandateHash: lower(mandateHash), day } } });
      return r ? r.calls : 0;
    },

    async close() {
      if (!prisma) await db.$disconnect();
    },
  };
}

module.exports = { createPrismaPayRepo };
