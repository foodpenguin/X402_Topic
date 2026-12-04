// test/pay-repo-contract.test.js
// 付款層 repository 契約：記憶體實作一定執行；Prisma 實作需要真的 PostgreSQL（已套用全部 migration，含 0005_mandates），
// 設定 AGENT_TEST_DATABASE_URL 才會執行，沒有設定就跳過（單元測試不連任何資料庫）。
// 注意：Prisma 版會對該資料庫寫入測試資料（隨機 id，不清空資料表），請指向專用的測試資料庫。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryPayRepo } = require("../src/repo/payMemory");
const { createPrismaPayRepo } = require("../src/repo/payPrisma");
const { defineRepoContract } = require("./pay-repo-contract-suite");

defineRepoContract("memory", async () => createMemoryPayRepo());

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
if (dbUrl) {
  defineRepoContract("prisma", async () => createPrismaPayRepo({ databaseUrl: dbUrl }));

  test("[prisma] Json 欄位設成 null 寫入的是資料庫的 NULL（Prisma.DbNull），不是 JSON null（Prisma 7.8 對裸 null 不報錯，但會存成 JSON null）", async () => {
    const crypto = require("node:crypto");
    const { createPrisma } = require("../src/db/pool");
    const prisma = createPrisma(dbUrl);
    const repo = createPrismaPayRepo({ prisma });
    try {
      const d = new Date();
      const id = "dbnull-" + crypto.randomBytes(6).toString("hex");
      const limits = { now: d, maxActivePerFamily: 100, maxActivePerOwner: 100, maxCreatedPerFamilyPerHour: 100, maxCreatedPerOwnerPerHour: 100 };
      const rec = { id, ownerAddress: "0x" + crypto.randomBytes(20).toString("hex"), familyId: "fam-" + id, clientId: "c", kind: "exact", status: "PENDING", endpointUrl: "u", endpointHost: "h", method: "GET", path: "/", pricePerCall: 1n, suggestedCap: 1n, strict: true, requestHash: id, createdAt: d, expiresAt: d };
      await repo.insertPendingRequest(rec, limits);
      const a = await repo.casPendingRequest(id, 0, { exactJson: { x: 1 }, resultMeta: { y: 2 }, updatedAt: d });
      await repo.casPendingRequest(id, a.version, { exactJson: null, resultMeta: null, updatedAt: d });
      const [row] = await prisma.$queryRaw`SELECT "exactJson" IS NULL AS e, "resultMeta" IS NULL AS r FROM "PendingRequest" WHERE id = ${id}`;
      assert.deepEqual(row, { e: true, r: true });
      await prisma.pendingRequest.deleteMany({ where: { id } });
    } finally {
      await prisma.$disconnect();
    }
  });
} else {
  test("[prisma] 付款層契約測試需要 AGENT_TEST_DATABASE_URL（未設定，跳過）", { skip: "AGENT_TEST_DATABASE_URL 未設定" }, () => {});
}

test("兩個實作的方法集合完全相同（介面不漂移）", () => {
  const mem = createMemoryPayRepo();
  // 不連線：PrismaClient 只建立、不查詢
  const pr = createPrismaPayRepo({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
  assert.deepEqual(Object.keys(pr).sort(), Object.keys(mem).sort());
  for (const k of Object.keys(mem)) assert.equal(typeof pr[k], typeof mem[k], k);
});

test("Prisma 實作的每個查詢都通過 Prisma client 的參數驗證（連到不可達的埠：只會得到連線錯誤，不會是 ValidationError）", async () => {
  const repo = createPrismaPayRepo({ databaseUrl: "postgresql://u:p@127.0.0.1:1/none" });
  const d = new Date();
  const limits = { now: d, maxActivePerFamily: 1, maxActivePerOwner: 1, maxCreatedPerFamilyPerHour: 1, maxCreatedPerOwnerPerHour: 1 };
  const req = { id: "r", ownerAddress: "0xo", familyId: "f", clientId: "c", kind: "settle402", status: "PENDING", providerAddress: "0xp", endpointUrl: "u", endpointHost: "h", method: "POST", path: "/", pricePerCall: 1n, suggestedCap: 1n, strict: true, requestHash: "h", createdAt: d, expiresAt: d };
  const sess = { macaroonId: "0xm", uuid: "u", ownerAddress: "0xo", familyId: "f", providerAddress: "0xp", maxCap: 1n, price: 1n, expiresAt: d, calls: 0, cumulative: 0n, broken: null, blobCipher: Buffer.from("x"), now: d };
  const calls = {
    getOwnerDataKey: ["0xo"],
    insertOwnerDataKeyIfAbsent: ["0xo", Buffer.from("w"), d],
    insertPendingRequest: [req, limits],
    getPendingRequest: ["r"],
    casPendingRequest: ["r", 0, { status: "DONE", resultCipher: Buffer.from("x"), resultMeta: { a: 1 }, previousMacaroonIds: ["a"], updatedAt: d }],
    listPendingRequests: [{ ownerAddress: "0xo", familyId: "f", statuses: ["PENDING"], kinds: ["exact"], limit: 5, createdSince: d, before: { createdAt: d, id: "r" }, macaroonId: "0xabc" }],
    listRequestsExpiringBefore: [["PENDING"], d],
    listRequestsWithStaleResult: [d],
    deleteTerminalRequests: [d],
    upsertSession: [sess],
    getSession: ["0xm"],
    findSession: ["u"],
    listSessions: [{ ownerAddress: "0xo", familyId: "f", providerAddress: "0xp", limit: 5 }],
    listSessionsByRequestIds: [{ ownerAddress: "0xo", requestIds: ["r1", "r2"] }],
    updateSessionMeta: ["0xm", { requestId: "r", strict: true }],
    deactivateSession: ["0xm", "why", d],
    deactivateFamilySessions: ["f", "why", d],
    destroySessionKey: ["0xm", d],
    listSessionsDueForKeyDestroy: [{ expiredBefore: d }],
    listFamiliesWithLiveKeys: [],
    getCurrent: ["f", "0xp"],
    setCurrent: ["f", "0xp", "0xm", d],
    clearCurrent: ["f", "0xp", "0xm"],
    clearCurrentById: ["0xm"],
    listCurrent: ["f"],
    markInFlight: ["0xm", 1, d],
    clearInFlight: ["0xm"],
    getInFlight: ["0xm"],
    listInFlight: [],
    appendEvidence: ["0xm", { kind: "event", event: "x" }, d],
    getEvidence: ["0xm"],
    deactivateMandateSessions: ["0xmandate", "why", d],
    insertDelegateKey: [{ mandateHash: "0xmandate", ownerAddress: "0xo", delegateAddress: "0xd", mandate: { owner: "0xo" }, delegateSignature: "0xsig", registerBy: d, expiresAt: d, keyCipher: Buffer.from("k"), createdAt: d }, { now: d, maxPrepared: 3 }],
    getDelegateKey: ["0xmandate"],
    listDelegateKeys: [{ ownerAddress: "0xo", statuses: ["ACTIVE"], limit: 5 }],
    activateDelegateKey: ["0xmandate", d],
    retireDelegateKey: ["0xmandate", "why", d],
    setClientAutonomous: ["0xo", "c", true, d],
    getClientAutonomous: ["0xo", "c"],
    listAutonomousClients: ["0xo"],
    clearClientAutonomous: ["0xo", "c"],
    bumpMandateCalls: ["0xmandate", "2026-12-03", 5],
    releaseMandateCalls: ["0xmandate", "2026-12-03"],
    getMandateCalls: ["0xmandate", "2026-12-03"],
  };
  const memoryKeys = Object.keys(createMemoryPayRepo()).filter((k) => !["kind", "close"].includes(k));
  assert.deepEqual(Object.keys(calls).sort(), memoryKeys.sort(), "這張表要涵蓋 repository 的每個方法");
  for (const [name, args] of Object.entries(calls)) {
    await assert.rejects(repo[name](...args), (e) => e.name !== "PrismaClientValidationError" && /PrismaClient/.test(e.name), `${name} 應該只因連不上資料庫而失敗：${"x"}`);
  }
  await repo.close();
});
