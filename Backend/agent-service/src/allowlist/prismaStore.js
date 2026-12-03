// src/allowlist/prismaStore.js
// AllowlistStore 的 Prisma（PostgreSQL）實作，介面與 store.js 的記憶體實作一致。
//
// 使用 model `AllowlistEntry`（migration 0004_allowlist）：id、ownerAddress、kind、value、label、createdAt；
// (ownerAddress, kind, value) 唯一。
//
// 並行與上限：
//   - 同一個 (owner, kind, value) 的並行新增由唯一約束保證只會有一列；輸家收到 P2002，改走「更新 label」。
//   - 每個擁有者的筆數上限以「先數再寫」檢查，並行的多個新鍵可能讓上限多出一兩筆。
//     這是軟上限（防濫用，不是帳務；白名單也不參與任何付款判斷），所以不為它加交易鎖，與推播訂閱的作法一致。

"use strict";

const { createPrisma } = require("../db/pool");
const { normalizeOwner, newId } = require("./store");

/** @param {{ prisma?: any, databaseUrl?: string }} opts */
function createPrismaAllowlistStore({ prisma, databaseUrl } = {}) {
  const db = prisma || createPrisma(databaseUrl);
  const model = () => {
    if (!db.allowlistEntry) throw new Error("Prisma client 沒有 AllowlistEntry model：請先套用 migration 0004 並執行 prisma generate");
    return db.allowlistEntry;
  };

  return {
    kind: "prisma",

    async list(ownerAddress) {
      return model().findMany({ where: { ownerAddress: normalizeOwner(ownerAddress) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    },

    async upsert({ ownerAddress, kind, value, label }, { maxPerOwner, now = new Date() } = {}) {
      const owner = normalizeOwner(ownerAddress);
      const m = model();
      const where = { ownerAddress_kind_value: { ownerAddress: owner, kind, value } };
      const update = async () => {
        const entry = await m.update({ where, data: { label } });
        return { status: "updated", entry };
      };
      if (await m.findUnique({ where })) return update();
      if (maxPerOwner !== undefined && (await m.count({ where: { ownerAddress: owner } })) >= maxPerOwner) return { status: "limit" };
      try {
        const entry = await m.create({ data: { id: newId(), ownerAddress: owner, kind, value, label, createdAt: now } });
        return { status: "created", entry };
      } catch (e) {
        if (e && e.code === "P2002") return update(); // 並行的同一個鍵：另一個請求先建立了
        throw e;
      }
    },

    async remove(ownerAddress, id) {
      const res = await model().deleteMany({ where: { ownerAddress: normalizeOwner(ownerAddress), id } });
      return res.count > 0;
    },

    async close() {
      if (!prisma && typeof db.$disconnect === "function") await db.$disconnect();
    },
  };
}

module.exports = { createPrismaAllowlistStore };
