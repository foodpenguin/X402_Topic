// src/push/store.js
// PushStore：推播訂閱的儲存介面與記憶體實作。Prisma 實作在 prismaStore.js，兩者共用 test/push-store.test.js 的契約測試。
//
// 介面（全部 async）：
//   add({ ownerAddress, endpoint, p256dh, auth }, { maxPerOwner, now }) -> { status: "created" | "updated" | "limit", subscription? }
//       以 endpoint 為鍵：已存在就更新擁有者與金鑰並把 failureCount 歸零（同一台裝置換帳號登入）；
//       新的 endpoint 且該擁有者已達 maxPerOwner 則回 "limit"（不寫入）。
//   listByOwner(ownerAddress) -> Subscription[]            （依 createdAt 由舊到新）
//   countByOwner(ownerAddress) -> number
//   removeByEndpoint(ownerAddress, endpoint) -> boolean    （只刪這個擁有者自己的）
//   remove(id) -> boolean
//   markSuccess(id, now) -> void                           （lastSuccessAt = now，failureCount = 0）
//   markFailure(id) -> number | null                       （failureCount + 1，回傳新值；訂閱不存在回 null）
//
// Subscription = { id, ownerAddress, endpoint, p256dh, auth, createdAt, lastSuccessAt: Date | null, failureCount }
// ownerAddress 一律小寫（與主控台 session 的 ownerAddress 一致）。

"use strict";

const crypto = require("node:crypto");

const normalizeOwner = (addr) => String(addr).toLowerCase();
const newId = () => crypto.randomBytes(16).toString("base64url");

function createMemoryPushStore() {
  /** @type {Map<string, any>} endpoint -> subscription */
  const byEndpoint = new Map();

  const copy = (s) => ({ ...s });
  const ownerList = (owner) => [...byEndpoint.values()].filter((s) => s.ownerAddress === owner).sort((a, b) => a.createdAt - b.createdAt);

  return {
    kind: "memory",

    async add({ ownerAddress, endpoint, p256dh, auth }, { maxPerOwner, now = new Date() } = {}) {
      const owner = normalizeOwner(ownerAddress);
      const existing = byEndpoint.get(endpoint);
      if (existing) {
        existing.ownerAddress = owner;
        existing.p256dh = p256dh;
        existing.auth = auth;
        existing.failureCount = 0;
        return { status: "updated", subscription: copy(existing) };
      }
      if (maxPerOwner !== undefined && ownerList(owner).length >= maxPerOwner) return { status: "limit" };
      const sub = { id: newId(), ownerAddress: owner, endpoint, p256dh, auth, createdAt: now, lastSuccessAt: null, failureCount: 0 };
      byEndpoint.set(endpoint, sub);
      return { status: "created", subscription: copy(sub) };
    },

    async listByOwner(ownerAddress) {
      return ownerList(normalizeOwner(ownerAddress)).map(copy);
    },

    async countByOwner(ownerAddress) {
      return ownerList(normalizeOwner(ownerAddress)).length;
    },

    async removeByEndpoint(ownerAddress, endpoint) {
      const s = byEndpoint.get(endpoint);
      if (!s || s.ownerAddress !== normalizeOwner(ownerAddress)) return false;
      return byEndpoint.delete(endpoint);
    },

    async remove(id) {
      for (const [ep, s] of byEndpoint) {
        if (s.id === id) {
          byEndpoint.delete(ep);
          return true;
        }
      }
      return false;
    },

    async markSuccess(id, now = new Date()) {
      for (const s of byEndpoint.values()) {
        if (s.id === id) {
          s.lastSuccessAt = now;
          s.failureCount = 0;
        }
      }
    },

    async markFailure(id) {
      for (const s of byEndpoint.values()) {
        if (s.id === id) {
          s.failureCount += 1;
          return s.failureCount;
        }
      }
      return null;
    },
  };
}

module.exports = { createMemoryPushStore, normalizeOwner, newId };
