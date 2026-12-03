// src/allowlist/store.js
// AllowlistStore：收款對象白名單的儲存介面與記憶體實作。Prisma 實作在 prismaStore.js，兩者共用 test/allowlist-store.test.js 的契約測試。
//
// 介面（全部 async）：
//   list(ownerAddress) -> Entry[]                           依 createdAt 由舊到新，同時間再依 id
//   upsert({ ownerAddress, kind, value, label }, { maxPerOwner, now }) -> { status: "created" | "updated" | "limit", entry? }
//       以 (owner, kind, value) 為鍵：已存在就只更新 label（回 "updated"）；
//       新的鍵且該擁有者已達 maxPerOwner 則回 "limit"（不寫入）。
//   remove(ownerAddress, id) -> boolean                     只刪這個擁有者自己的；不存在或是別人的回 false
//
// Entry = { id, ownerAddress, kind, value, label, createdAt: Date }
// ownerAddress 一律小寫（與主控台 session 的 ownerAddress 一致）。kind／value 由呼叫端先以 normalize.js 正規化，這裡不再驗證。

"use strict";

const crypto = require("node:crypto");

const normalizeOwner = (addr) => String(addr).toLowerCase();
const newId = () => crypto.randomBytes(16).toString("base64url");
const byCreatedThenId = (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function createMemoryAllowlistStore() {
  /** @type {Map<string, any>} `${owner}|${kind}|${value}` -> entry */
  const byKey = new Map();
  const keyOf = (owner, kind, value) => `${owner}|${kind}|${value}`;
  const copy = (e) => ({ ...e });
  const ownerList = (owner) => [...byKey.values()].filter((e) => e.ownerAddress === owner);

  return {
    kind: "memory",

    async list(ownerAddress) {
      return ownerList(normalizeOwner(ownerAddress)).sort(byCreatedThenId).map(copy);
    },

    async upsert({ ownerAddress, kind, value, label }, { maxPerOwner, now = new Date() } = {}) {
      const owner = normalizeOwner(ownerAddress);
      const key = keyOf(owner, kind, value);
      const existing = byKey.get(key);
      if (existing) {
        existing.label = label;
        return { status: "updated", entry: copy(existing) };
      }
      if (maxPerOwner !== undefined && ownerList(owner).length >= maxPerOwner) return { status: "limit" };
      const entry = { id: newId(), ownerAddress: owner, kind, value, label, createdAt: now };
      byKey.set(key, entry);
      return { status: "created", entry: copy(entry) };
    },

    async remove(ownerAddress, id) {
      const owner = normalizeOwner(ownerAddress);
      for (const [key, e] of byKey) {
        if (e.id === id && e.ownerAddress === owner) return byKey.delete(key);
      }
      return false;
    },
  };
}

module.exports = { createMemoryAllowlistStore, normalizeOwner, newId };
