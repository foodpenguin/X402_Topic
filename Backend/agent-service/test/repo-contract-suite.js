// test/repo-contract-suite.js
// repository 的契約測試：記憶體實作與 Prisma 實作必須通過同一組。
// 重點是「原子的單次使用」（並行下只有一個贏家）、撤銷的範圍、清理的條件，以及時間的來回（含毫秒）。
//
// 用法：defineRepoContract(label, async () => repo)。Prisma 版需要一個已套用 0001_init 的資料庫，
// 由 repo-contract.test.js 在設定了 AGENT_TEST_DATABASE_URL 時執行（此檔案不連資料庫）。
// 每個案例都用隨機的 id／位址，不假設資料表是空的，也不清空資料表。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const uid = () => crypto.randomBytes(8).toString("hex");
const addr = () => "0x" + crypto.randomBytes(20).toString("hex");
const T0 = new Date("2026-12-02T12:00:00.123Z");
const at = (ms) => new Date(T0.getTime() + ms);

function defineRepoContract(label, makeRepo) {
  const t = (name, fn) =>
    test(`[${label}] ${name}`, async () => {
      const repo = await makeRepo();
      try {
        await fn(repo);
      } finally {
        await repo.close();
      }
    });

  /** 建立一個擁有者與客戶端（外鍵需要） */
  async function seed(repo, { clientCount = 1 } = {}) {
    const owner = addr();
    await repo.upsertOwner(owner, T0);
    const clients = [];
    for (let i = 0; i < clientCount; i++) {
      const id = crypto.randomUUID();
      await repo.createClient({ id, redirectUris: ["https://claude.ai/api/mcp/auth_callback"], redirectHost: "claude.ai", clientName: `c${i}`, createdAt: T0 });
      clients.push(id);
    }
    return { owner, clients };
  }

  const access = (o) => ({ id: uid(), tokenHash: uid(), familyId: "f-" + uid(), createdAt: T0, expiresAt: at(3600_000), ...o });

  t("擁有者 upsert：第二次只更新 lastLoginAt", async (repo) => {
    const a = addr();
    const first = await repo.upsertOwner(a, T0);
    assert.equal(first.address, a);
    assert.equal(first.createdAt.getTime(), T0.getTime());
    const second = await repo.upsertOwner(a, at(5000));
    assert.equal(second.createdAt.getTime(), T0.getTime());
    assert.equal(second.lastLoginAt.getTime(), at(5000).getTime());
  });

  t("客戶端：建立、讀取（含陣列與毫秒時間）、touch", async (repo) => {
    const id = crypto.randomUUID();
    await repo.createClient({ id, redirectUris: ["http://localhost:1/cb", "http://127.0.0.1:1/cb"], redirectHost: "127.0.0.1", clientName: null, createdAt: T0 });
    const c = await repo.getClient(id);
    assert.deepEqual(c.redirectUris, ["http://localhost:1/cb", "http://127.0.0.1:1/cb"]);
    assert.equal(c.clientName, null);
    assert.equal(c.lastUsedAt, null);
    assert.equal(c.createdAt.getTime(), T0.getTime(), "時間不因時區而偏移");
    await repo.touchClient(id, at(1234));
    assert.equal((await repo.getClient(id)).lastUsedAt.getTime(), at(1234).getTime());
    assert.equal(await repo.getClient(crypto.randomUUID()), null);
    assert.ok((await repo.countClients()) >= 1);
  });

  t("授權請求：consume 原子（並行只有一個拿到）、過期與已使用回 null", async (repo) => {
    const { clients } = await seed(repo);
    const mk = (over) => ({ id: uid(), clientId: clients[0], redirectUri: "https://claude.ai/api/mcp/auth_callback", codeChallenge: "c".repeat(43), state: "s", resource: "https://a/mcp", createdAt: T0, expiresAt: at(60_000), ...over });
    const r = mk();
    await repo.createAuthRequest(r);
    const got = await Promise.all([1, 2, 3, 4, 5].map(() => repo.consumeAuthRequest(r.id, at(1000))));
    assert.equal(got.filter(Boolean).length, 1);
    assert.equal(got.find(Boolean).state, "s");
    assert.equal(await repo.consumeAuthRequest(r.id, at(2000)), null);

    const e = mk();
    await repo.createAuthRequest(e);
    assert.equal(await repo.consumeAuthRequest(e.id, at(60_000)), null, "到期的時刻起不可用");
    assert.equal(await repo.consumeAuthRequest(uid(), at(0)), null);
    assert.equal((await repo.getAuthRequest(r.id)).consumedAt.getTime(), at(1000).getTime());
  });

  t("授權碼：ok → reused；過期仍被消耗；不存在", async (repo) => {
    const { owner, clients } = await seed(repo);
    const mk = (over) => ({ codeHash: uid(), clientId: clients[0], ownerAddress: owner, familyId: "f-" + uid(), redirectUri: "https://claude.ai/api/mcp/auth_callback", codeChallenge: "c".repeat(43), resource: "https://a/mcp", createdAt: T0, expiresAt: at(60_000), ...over });
    const c = mk();
    await repo.createAuthCode(c);
    const res = await Promise.all([1, 2, 3, 4].map(() => repo.consumeAuthCode(c.codeHash, at(1000))));
    assert.equal(res.filter((r) => r.status === "ok").length, 1, "並行只有一個 ok");
    assert.equal(res.filter((r) => r.status === "reused").length, 3);
    assert.equal(res.find((r) => r.status === "reused").code.familyId, c.familyId);

    const exp = mk();
    await repo.createAuthCode(exp);
    assert.equal((await repo.consumeAuthCode(exp.codeHash, at(60_000))).status, "expired");
    assert.equal((await repo.consumeAuthCode(exp.codeHash, at(1))).status, "reused", "過期的也被消耗了");
    assert.equal((await repo.consumeAuthCode(uid(), at(0))).status, "not_found");
  });

  t("nonce：單次使用、並行只有一個贏家、過期不可用", async (repo) => {
    const n = uid();
    await repo.createNonce({ nonce: n, createdAt: T0, expiresAt: at(60_000) });
    const res = await Promise.all([1, 2, 3, 4, 5].map(() => repo.consumeNonce(n, at(1000))));
    assert.equal(res.filter(Boolean).length, 1);
    const e = uid();
    await repo.createNonce({ nonce: e, createdAt: T0, expiresAt: at(60_000) });
    assert.equal(await repo.consumeNonce(e, at(60_000)), false);
    assert.equal(await repo.consumeNonce(uid(), at(0)), false);
  });

  t("refresh token：markRefreshUsed 並行只有一個 true；已撤銷的不能標記", async (repo) => {
    const { owner, clients } = await seed(repo);
    const r = access({ clientId: clients[0], ownerAddress: owner });
    await repo.createRefreshToken(r);
    const res = await Promise.all([1, 2, 3, 4, 5].map(() => repo.markRefreshUsed(r.id, at(1000))));
    assert.equal(res.filter(Boolean).length, 1);
    const got = await repo.getRefreshTokenByHash(r.tokenHash);
    assert.equal(got.usedAt.getTime(), at(1000).getTime());
    assert.equal(got.revokedAt, null);

    const r2 = access({ clientId: clients[0], ownerAddress: owner });
    await repo.createRefreshToken(r2);
    await repo.revokeFamily(r2.familyId, at(10));
    assert.equal(await repo.markRefreshUsed(r2.id, at(20)), false);
    assert.equal(await repo.getRefreshTokenByHash(uid()), null);
  });

  t("revokeFamily：只撤銷該家族的 access 與 refresh，回傳新撤銷筆數，重複呼叫為 0", async (repo) => {
    const { owner, clients } = await seed(repo);
    const fam = "f-" + uid();
    const other = "f-" + uid();
    const a1 = access({ clientId: clients[0], ownerAddress: owner, familyId: fam });
    const r1 = access({ clientId: clients[0], ownerAddress: owner, familyId: fam });
    const a2 = access({ clientId: clients[0], ownerAddress: owner, familyId: other });
    await repo.createAccessToken(a1);
    await repo.createRefreshToken(r1);
    await repo.createAccessToken(a2);
    assert.equal(await repo.revokeFamily(fam, at(500)), 2);
    assert.equal(await repo.revokeFamily(fam, at(900)), 0);
    assert.equal((await repo.getAccessTokenByHash(a1.tokenHash)).revokedAt.getTime(), at(500).getTime(), "已撤銷的保留第一次的時間");
    assert.equal((await repo.getRefreshTokenByHash(r1.tokenHash)).revokedAt.getTime(), at(500).getTime());
    assert.equal((await repo.getAccessTokenByHash(a2.tokenHash)).revokedAt, null);
  });

  t("familyStatus：live＝有未撤銷且未到期的 refresh token；撤銷或到期後不 live；不存在的家族 exists=false", async (repo) => {
    const { owner, clients } = await seed(repo);
    const fam = "f-" + uid();
    assert.deepEqual(await repo.familyStatus(fam, at(0)), { exists: false, revoked: false, live: false });
    await repo.createAccessToken(access({ clientId: clients[0], ownerAddress: owner, familyId: fam }));
    await repo.createRefreshToken(access({ clientId: clients[0], ownerAddress: owner, familyId: fam }));
    assert.deepEqual(await repo.familyStatus(fam, at(1000)), { exists: true, revoked: false, live: true });
    assert.deepEqual(await repo.familyStatus(fam, at(3600_000 + 1)), { exists: true, revoked: false, live: false }, "refresh token 到期");
    await repo.revokeFamily(fam, at(2000));
    assert.deepEqual(await repo.familyStatus(fam, at(3000)), { exists: true, revoked: true, live: false });
  });

  t("revokeClientOwnerTokens：以（客戶端，擁有者）為範圍", async (repo) => {
    const { owner, clients } = await seed(repo, { clientCount: 2 });
    const stranger = addr();
    await repo.upsertOwner(stranger, T0);
    const mine = access({ clientId: clients[0], ownerAddress: owner });
    const mineOther = access({ clientId: clients[1], ownerAddress: owner });
    const theirs = access({ clientId: clients[0], ownerAddress: stranger });
    for (const x of [mine, mineOther, theirs]) await repo.createAccessToken(x);
    const myRefresh = access({ clientId: clients[0], ownerAddress: owner });
    await repo.createRefreshToken(myRefresh);
    assert.equal(await repo.revokeClientOwnerTokens(clients[0], owner, at(100)), 2);
    assert.ok((await repo.getAccessTokenByHash(mine.tokenHash)).revokedAt);
    assert.equal((await repo.getAccessTokenByHash(mineOther.tokenHash)).revokedAt, null);
    assert.equal((await repo.getAccessTokenByHash(theirs.tokenHash)).revokedAt, null);
    const list = await repo.listRefreshTokensByOwner(owner);
    assert.equal(list.length, 1);
    assert.equal(list[0].tokenHash, myRefresh.tokenHash);
    assert.deepEqual(await repo.listRefreshTokensByOwner(addr()), []);
  });

  t("主控台工作階段：建立、以雜湊查、撤銷", async (repo) => {
    const { owner } = await seed(repo);
    const s = { id: uid(), tokenHash: uid(), ownerAddress: owner, createdAt: T0, expiresAt: at(7200_000) };
    await repo.createConsoleSession(s);
    const got = await repo.getConsoleSessionByHash(s.tokenHash);
    assert.equal(got.ownerAddress, owner);
    assert.equal(got.revokedAt, null);
    await repo.revokeConsoleSession(s.id, at(1000));
    assert.equal((await repo.getConsoleSessionByHash(s.tokenHash)).revokedAt.getTime(), at(1000).getTime());
    assert.equal(await repo.getConsoleSessionByHash(uid()), null);
  });

  t("清理：deleteExpired 只刪早於 before 到期的；deleteStaleClients 保留有未到期 refresh 的客戶端", async (repo) => {
    const { owner, clients } = await seed(repo, { clientCount: 3 });
    const [idle, withRefresh, recent] = clients;
    const oldNonce = uid();
    const newNonce = uid();
    await repo.createNonce({ nonce: oldNonce, createdAt: T0, expiresAt: at(1000) });
    await repo.createNonce({ nonce: newNonce, createdAt: T0, expiresAt: at(10 * 86400_000) });
    const expiredAccess = access({ clientId: idle, ownerAddress: owner, expiresAt: at(1000) });
    await repo.createAccessToken(expiredAccess);
    assert.ok((await repo.deleteExpired(at(5000))) >= 2);
    assert.equal(await repo.consumeNonce(oldNonce, at(0)), false, "已刪除");
    assert.equal(await repo.consumeNonce(newNonce, at(0)), true, "沒到期的保留");
    assert.equal(await repo.getAccessTokenByHash(expiredAccess.tokenHash), null);

    const live = access({ clientId: withRefresh, ownerAddress: owner, expiresAt: at(30 * 86400_000) });
    await repo.createRefreshToken(live);
    await repo.touchClient(recent, at(20 * 86400_000));
    const removed = await repo.deleteStaleClients(at(10 * 86400_000), at(20 * 86400_000));
    assert.ok(removed >= 1);
    assert.equal(await repo.getClient(idle), null, "閒置且沒有 refresh 的被刪");
    assert.ok(await repo.getClient(withRefresh), "有未到期 refresh token 的保留");
    assert.ok(await repo.getClient(recent), "最近用過的保留");
  });

  t("revokeFamily 持久記錄家族：之後才插入的權杖也算已撤銷、不 live；沒有任何權杖的家族也能被撤銷", async (repo) => {
    const { owner, clients } = await seed(repo);
    const fam = "f-" + uid();
    assert.equal(await repo.isFamilyRevoked(fam), false);
    assert.equal(await repo.revokeFamily(fam, at(100)), 0, "還沒有權杖：0 筆，但家族仍被記錄");
    assert.equal(await repo.isFamilyRevoked(fam), true);
    assert.deepEqual(await repo.familyStatus(fam, at(200)), { exists: false, revoked: true, live: false });
    // 撤銷之後才插入的權杖（進行中的換發）：權杖列本身沒被標記，但家族狀態仍是已撤銷、不 live
    await repo.createRefreshToken(access({ clientId: clients[0], ownerAddress: owner, familyId: fam }));
    assert.deepEqual(await repo.familyStatus(fam, at(300)), { exists: true, revoked: true, live: false });
    // 再撤銷一次：標記到剛插入的列（簽發後複查的路徑）
    assert.equal(await repo.revokeFamily(fam, at(400)), 1);
    assert.equal(await repo.revokeFamily(fam, at(500)), 0);
    assert.equal(await repo.isFamilyRevoked("f-" + uid()), false, "別的家族不受影響");
  });

  t("revokeClientOwnerTokens 涵蓋授權碼的家族（兌換還在進行、尚無權杖），也涵蓋權杖的家族；別的擁有者與客戶端不受影響", async (repo) => {
    const { owner, clients } = await seed(repo, { clientCount: 2 });
    const stranger = addr();
    await repo.upsertOwner(stranger, T0);
    const code = (o) => ({ codeHash: uid(), clientId: clients[0], ownerAddress: owner, familyId: "f-" + uid(), redirectUri: "u", codeChallenge: "c", resource: "r", createdAt: T0, expiresAt: at(300_000), ...o });
    const pendingCode = code();
    const otherOwnerCode = code({ ownerAddress: stranger });
    const otherClientCode = code({ clientId: clients[1] });
    for (const c of [pendingCode, otherOwnerCode, otherClientCode]) await repo.createAuthCode(c);
    const withTokens = access({ clientId: clients[0], ownerAddress: owner });
    await repo.createRefreshToken(withTokens);

    assert.deepEqual((await repo.listFamiliesForClientOwner(clients[0], owner)).sort(), [pendingCode.familyId, withTokens.familyId].sort());
    assert.equal(await repo.revokeClientOwnerTokens(clients[0], owner, at(100)), 1);
    assert.equal(await repo.isFamilyRevoked(pendingCode.familyId), true, "授權碼的家族被記錄為撤銷");
    assert.equal(await repo.isFamilyRevoked(withTokens.familyId), true);
    assert.equal(await repo.isFamilyRevoked(otherOwnerCode.familyId), false);
    assert.equal(await repo.isFamilyRevoked(otherClientCode.familyId), false);
    assert.deepEqual(await repo.listFamiliesForClientOwner(clients[0], addr()), []);
  });

  t("deleteRevokedFamilies：只刪撤銷時間早於 before 的記錄", async (repo) => {
    const oldF = "f-" + uid();
    const newF = "f-" + uid();
    await repo.revokeFamily(oldF, at(100));
    await repo.revokeFamily(newF, at(5000));
    assert.ok((await repo.deleteRevokedFamilies(at(1000))) >= 1);
    assert.equal(await repo.isFamilyRevoked(oldF), false);
    assert.equal(await repo.isFamilyRevoked(newF), true);
  });

  t("deleteStaleClients 的 unusedBefore：從沒兌換過（lastUsedAt 為空）而且夠舊的刪；用過的、比較新的保留", async (repo) => {
    const mk = async (createdAt) => {
      const id = crypto.randomUUID();
      await repo.createClient({ id, redirectUris: ["https://claude.ai/api/mcp/auth_callback"], redirectHost: "claude.ai", clientName: null, createdAt });
      return id;
    };
    const neverUsed = await mk(T0);
    const used = await mk(T0);
    await repo.touchClient(used, at(500));
    const newer = await mk(at(2000));
    // before 取得很早：不讓「閒置」這條規則影響結果
    const removed = await repo.deleteStaleClients(at(-30 * 86400_000), at(10_000), at(1000));
    assert.ok(removed >= 1);
    assert.equal(await repo.getClient(neverUsed), null, "從沒兌換過而且早於 unusedBefore 的被刪");
    assert.ok(await repo.getClient(used), "用過的保留");
    assert.ok(await repo.getClient(newer), "晚於 unusedBefore 的保留");
    // 沒給 unusedBefore 就不套用這條規則
    const another = await mk(T0);
    await repo.deleteStaleClients(at(-30 * 86400_000), at(10_000));
    assert.ok(await repo.getClient(another));
  });
}

module.exports = { defineRepoContract };
