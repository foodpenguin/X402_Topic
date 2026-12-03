// test/repo-contract.test.js
// repository 契約：記憶體實作一定執行；Prisma 實作需要真的 PostgreSQL（已套用 prisma/migrations/0001_init），
// 設定 AGENT_TEST_DATABASE_URL 才會執行，沒有設定就跳過（單元測試不連任何資料庫）。
//
//   AGENT_TEST_DATABASE_URL=postgresql://user:pw@127.0.0.1:15432/agent_test npm test
//
// 注意：Prisma 版會對該資料庫寫入測試資料（隨機 id，不清空資料表），請指向專用的測試資料庫。

"use strict";

const { test } = require("node:test");
const { createMemoryRepo } = require("../src/repo/memory");
const { createPrismaRepo } = require("../src/repo/prisma");
const { defineRepoContract } = require("./repo-contract-suite");

defineRepoContract("memory", async () => createMemoryRepo());

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
if (dbUrl) {
  defineRepoContract("prisma", async () => createPrismaRepo({ databaseUrl: dbUrl }));
} else {
  test("[prisma] 契約測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
}

test("兩個實作的方法集合完全相同（介面不漂移）", () => {
  const assert = require("node:assert/strict");
  const mem = createMemoryRepo();
  // 不連線：PrismaClient 只建立、不查詢
  const pr = createPrismaRepo({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
  assert.deepEqual(Object.keys(pr).sort(), Object.keys(mem).sort());
  for (const k of Object.keys(mem)) assert.equal(typeof pr[k], typeof mem[k], k);
});

test("Prisma 實作的每個查詢都通過 Prisma client 的參數驗證（連到不可達的埠：只會得到連線錯誤，不會是 ValidationError）", async () => {
  const assert = require("node:assert/strict");
  const repo = createPrismaRepo({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
  const d = new Date();
  const base = { tokenHash: "h", familyId: "f", clientId: "i", ownerAddress: "o", createdAt: d, expiresAt: d };
  const calls = {
    upsertOwner: ["0xabc", d],
    createClient: [{ id: "i", redirectUris: ["a"], redirectHost: "h", clientName: null, createdAt: d }],
    getClient: ["i"],
    touchClient: ["i", d],
    countClients: [],
    deleteStaleClients: [d, d, d],
    createAuthRequest: [{ id: "r", clientId: "i", redirectUri: "u", codeChallenge: "c", state: null, resource: "x", createdAt: d, expiresAt: d }],
    getAuthRequest: ["r"],
    consumeAuthRequest: ["r", d],
    createAuthCode: [{ codeHash: "h", clientId: "i", ownerAddress: "o", familyId: "f", redirectUri: "u", codeChallenge: "c", resource: "x", createdAt: d, expiresAt: d }],
    consumeAuthCode: ["h", d],
    createAccessToken: [{ id: "a", ...base }],
    createRefreshToken: [{ id: "a", ...base }],
    getAccessTokenByHash: ["h"],
    getRefreshTokenByHash: ["h"],
    markRefreshUsed: ["a", d],
    revokeFamily: ["f", d],
    revokeClientOwnerTokens: ["i", "o", d],
    listRefreshTokensByOwner: ["o"],
    familyStatus: ["f", d],
    listFamiliesForClientOwner: ["i", "o"],
    isFamilyRevoked: ["f"],
    deleteRevokedFamilies: [d],
    createNonce: [{ nonce: "n", createdAt: d, expiresAt: d }],
    consumeNonce: ["n", d],
    createConsoleSession: [{ id: "s", tokenHash: "h", ownerAddress: "o", createdAt: d, expiresAt: d }],
    getConsoleSessionByHash: ["h"],
    revokeConsoleSession: ["s", d],
    deleteExpired: [d],
  };
  const memoryKeys = Object.keys(createMemoryRepo()).filter((k) => !["kind", "close"].includes(k));
  assert.deepEqual(Object.keys(calls).sort(), memoryKeys.sort(), "這張表要涵蓋 repository 的每個方法");
  for (const [name, args] of Object.entries(calls)) {
    await assert.rejects(repo[name](...args), (e) => e.name !== "PrismaClientValidationError" && /PrismaClient/.test(e.name), `${name} 應該只因連不上資料庫而失敗`);
  }
  await repo.close();
});
