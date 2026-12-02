// src/push/prismaStore.js
// PushStore 的 Prisma（PostgreSQL）實作，介面與 store.js 的記憶體實作一致。
//
// 使用 model `PushSubscription`（欄位：id、ownerAddress、endpoint unique、p256dh、auth、createdAt、lastSuccessAt、failureCount）。
// schema 與 migration 由 prisma/schema.prisma 與 migration 0002 負責，本檔不改它們；
// 這裡假設 id 是字串（由本檔產生 base64url 隨機 id）。Prisma client 要在 schema 加上這個 model 並 `prisma generate` 之後才有
// `pushSubscription`；沒有時第一次呼叫會得到明確的錯誤，而不是模糊的 undefined。
//
// 每個擁有者的訂閱數上限在 add() 以「先數再寫」檢查，並行的兩個新 endpoint 可能讓上限多 1～2 筆；
// 這是軟上限（防濫用，不是帳務），所以不為它加交易鎖。

"use strict";

const { createPrisma } = require("../db/pool");
const { normalizeOwner, newId } = require("./store");

/** @param {{ prisma?: any, databaseUrl?: string }} opts */
function createPrismaPushStore({ prisma, databaseUrl } = {}) {
  const db = prisma || createPrisma(databaseUrl);
  const model = () => {
    if (!db.pushSubscription) throw new Error("Prisma client 沒有 PushSubscription model：請先套用 migration 0002 並執行 prisma generate");
    return db.pushSubscription;
  };

  return {
    kind: "prisma",

    async add({ ownerAddress, endpoint, p256dh, auth }, { maxPerOwner, now = new Date() } = {}) {
      const owner = normalizeOwner(ownerAddress);
      const m = model();
      const update = async () => {
        // 已存在：改成目前登入的擁有者（同一台裝置換帳號），金鑰更新，失敗計數歸零
        const sub = await m.update({ where: { endpoint }, data: { ownerAddress: owner, p256dh, auth, failureCount: 0 } });
        return { status: "updated", subscription: sub };
      };
      const existing = await m.findUnique({ where: { endpoint } });
      if (existing) return update();
      if (maxPerOwner !== undefined && (await m.count({ where: { ownerAddress: owner } })) >= maxPerOwner) return { status: "limit" };
      try {
        const sub = await m.create({ data: { id: newId(), ownerAddress: owner, endpoint, p256dh, auth, createdAt: now, lastSuccessAt: null, failureCount: 0 } });
        return { status: "created", subscription: sub };
      } catch (e) {
        if (e && e.code === "P2002") return update(); // 並行的同一個 endpoint：另一個請求先建立了
        throw e;
      }
    },

    async listByOwner(ownerAddress) {
      return model().findMany({ where: { ownerAddress: normalizeOwner(ownerAddress) }, orderBy: { createdAt: "asc" } });
    },

    async countByOwner(ownerAddress) {
      return model().count({ where: { ownerAddress: normalizeOwner(ownerAddress) } });
    },

    async removeByEndpoint(ownerAddress, endpoint) {
      const res = await model().deleteMany({ where: { ownerAddress: normalizeOwner(ownerAddress), endpoint } });
      return res.count > 0;
    },

    async remove(id) {
      const res = await model().deleteMany({ where: { id } });
      return res.count > 0;
    },

    async markSuccess(id, now = new Date()) {
      await model().updateMany({ where: { id }, data: { lastSuccessAt: now, failureCount: 0 } });
    },

    async markFailure(id) {
      try {
        const s = await model().update({ where: { id }, data: { failureCount: { increment: 1 } } });
        return s.failureCount;
      } catch (e) {
        if (e && e.code === "P2025") return null; // 已被刪除
        throw e;
      }
    },

    async close() {
      if (!prisma && typeof db.$disconnect === "function") await db.$disconnect();
    },
  };
}

module.exports = { createPrismaPushStore };
