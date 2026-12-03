// src/repo/prisma.js
// Prisma 實作的 repository（PostgreSQL）。介面與語意與 memory.js 一致，由 test/repo-contract.js 驗證。
// 「單次使用」一律以 updateMany 的條件式更新取得原子性（受影響筆數 = 1 才算搶到），不先讀後寫。

"use strict";

const { createPrisma } = require("../db/pool");

/** @param {{ prisma?: any, databaseUrl?: string }} opts  傳入已建立的 PrismaClient，或資料庫網址（會建立每條連線強制 UTC 的 client） */
function createPrismaRepo({ prisma, databaseUrl } = {}) {
  const db = prisma || createPrisma(databaseUrl);

  /** 標記這些家族的所有權杖列為已撤銷（已撤銷的保留原時間），回傳新撤銷的筆數 */
  async function markFamilies(families, now) {
    if (families.length === 0) return 0;
    const where = { familyId: { in: families }, revokedAt: null };
    const [a, r] = await db.$transaction([
      db.oAuthAccessToken.updateMany({ where, data: { revokedAt: now } }),
      db.oAuthRefreshToken.updateMany({ where, data: { revokedAt: now } }),
    ]);
    return a.count + r.count;
  }
  /** 先持久記錄「家族已撤銷」。這一步必須先提交，之後才標記權杖列（不可放進同一個交易，原因見 provider.js 的簽發後複查） */
  async function recordRevoked(families, now) {
    if (families.length === 0) return;
    await db.oAuthRevokedFamily.createMany({ data: families.map((familyId) => ({ familyId, revokedAt: now })), skipDuplicates: true });
  }
  async function familiesOf(clientId, ownerAddress) {
    const where = { clientId, ownerAddress };
    const sel = { select: { familyId: true }, distinct: ["familyId"], where };
    const lists = await Promise.all([db.oAuthAccessToken.findMany(sel), db.oAuthRefreshToken.findMany(sel), db.oAuthAuthCode.findMany(sel)]);
    return [...new Set(lists.flat().map((x) => x.familyId))];
  }

  return {
    kind: "prisma",

    async upsertOwner(address, now) {
      return db.owner.upsert({
        where: { address },
        create: { address, createdAt: now, lastLoginAt: now },
        update: { lastLoginAt: now },
      });
    },

    async createClient(rec) {
      return db.oAuthClient.create({ data: { clientName: null, lastUsedAt: null, ...rec } });
    },
    async getClient(id) {
      return db.oAuthClient.findUnique({ where: { id } });
    },
    async touchClient(id, now) {
      await db.oAuthClient.updateMany({ where: { id }, data: { lastUsedAt: now } });
    },
    async countClients() {
      return db.oAuthClient.count();
    },
    async deleteStaleClients(before, now, unusedBefore = null) {
      const or = [{ lastUsedAt: { lt: before } }, { lastUsedAt: null, createdAt: { lt: before } }];
      if (unusedBefore !== null) or.push({ lastUsedAt: null, createdAt: { lt: unusedBefore } });
      const res = await db.oAuthClient.deleteMany({
        where: {
          OR: or,
          refreshTokens: { none: { expiresAt: { gt: now }, revokedAt: null } },
        },
      });
      return res.count;
    },

    async createAuthRequest(rec) {
      await db.oAuthAuthRequest.create({ data: { state: null, scope: null, consumedAt: null, ...rec } });
    },
    async getAuthRequest(id) {
      return db.oAuthAuthRequest.findUnique({ where: { id } });
    },
    async consumeAuthRequest(id, now) {
      const rec = await db.oAuthAuthRequest.findUnique({ where: { id } });
      if (!rec) return null;
      const res = await db.oAuthAuthRequest.updateMany({
        where: { id, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      return res.count === 1 ? rec : null;
    },

    async createAuthCode(rec) {
      await db.oAuthAuthCode.create({ data: { usedAt: null, ...rec } });
    },
    async consumeAuthCode(codeHash, now) {
      const code = await db.oAuthAuthCode.findUnique({ where: { codeHash } });
      if (!code) return { status: "not_found", code: null };
      const res = await db.oAuthAuthCode.updateMany({ where: { codeHash, usedAt: null }, data: { usedAt: now } });
      if (res.count !== 1) return { status: "reused", code };
      if (code.expiresAt <= now) return { status: "expired", code };
      return { status: "ok", code };
    },

    async createAccessToken(rec) {
      await db.oAuthAccessToken.create({ data: { revokedAt: null, ...rec } });
    },
    async createRefreshToken(rec) {
      await db.oAuthRefreshToken.create({ data: { usedAt: null, revokedAt: null, ...rec } });
    },
    async getAccessTokenByHash(tokenHash) {
      return db.oAuthAccessToken.findUnique({ where: { tokenHash } });
    },
    async getRefreshTokenByHash(tokenHash) {
      return db.oAuthRefreshToken.findUnique({ where: { tokenHash } });
    },
    async markRefreshUsed(id, now) {
      const res = await db.oAuthRefreshToken.updateMany({ where: { id, usedAt: null, revokedAt: null }, data: { usedAt: now } });
      return res.count === 1;
    },
    async revokeFamily(familyId, now) {
      await recordRevoked([familyId], now);
      return markFamilies([familyId], now);
    },
    async revokeClientOwnerTokens(clientId, ownerAddress, now) {
      const families = await familiesOf(clientId, ownerAddress);
      await recordRevoked(families, now);
      return markFamilies(families, now);
    },
    async listFamiliesForClientOwner(clientId, ownerAddress) {
      return familiesOf(clientId, ownerAddress);
    },
    async isFamilyRevoked(familyId) {
      return (await db.oAuthRevokedFamily.count({ where: { familyId } })) > 0;
    },
    async deleteRevokedFamilies(before) {
      const res = await db.oAuthRevokedFamily.deleteMany({ where: { revokedAt: { lt: before } } });
      return res.count;
    },
    async listRefreshTokensByOwner(ownerAddress) {
      return db.oAuthRefreshToken.findMany({ where: { ownerAddress }, orderBy: { createdAt: "asc" } });
    },
    async familyStatus(familyId, now) {
      const [accessCount, refreshCount, revokedAccess, revokedRefresh, live, familyRevoked] = await Promise.all([
        db.oAuthAccessToken.count({ where: { familyId } }),
        db.oAuthRefreshToken.count({ where: { familyId } }),
        db.oAuthAccessToken.count({ where: { familyId, revokedAt: { not: null } } }),
        db.oAuthRefreshToken.count({ where: { familyId, revokedAt: { not: null } } }),
        db.oAuthRefreshToken.count({ where: { familyId, revokedAt: null, expiresAt: { gt: now } } }),
        db.oAuthRevokedFamily.count({ where: { familyId } }),
      ]);
      const revoked = familyRevoked > 0 || revokedAccess + revokedRefresh > 0;
      return { exists: accessCount + refreshCount > 0, revoked, live: !revoked && live > 0 };
    },

    async createNonce(rec) {
      await db.siweNonce.create({ data: { usedAt: null, ...rec } });
    },
    async consumeNonce(nonce, now) {
      const res = await db.siweNonce.updateMany({ where: { nonce, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
      return res.count === 1;
    },

    async createConsoleSession(rec) {
      await db.consoleSession.create({ data: { revokedAt: null, ...rec } });
    },
    async getConsoleSessionByHash(tokenHash) {
      return db.consoleSession.findUnique({ where: { tokenHash } });
    },
    async revokeConsoleSession(id, now) {
      await db.consoleSession.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now } });
    },

    async deleteExpired(before) {
      const lt = { expiresAt: { lt: before } };
      const res = await db.$transaction([
        db.oAuthAuthRequest.deleteMany({ where: lt }),
        db.oAuthAuthCode.deleteMany({ where: lt }),
        db.siweNonce.deleteMany({ where: lt }),
        db.oAuthAccessToken.deleteMany({ where: lt }),
        db.oAuthRefreshToken.deleteMany({ where: lt }),
        db.consoleSession.deleteMany({ where: lt }),
      ]);
      return res.reduce((s, r) => s + r.count, 0);
    },

    async close() {
      if (!prisma) await db.$disconnect(); // 外部傳入的 client 由外部關閉
    },
  };
}

module.exports = { createPrismaRepo };
