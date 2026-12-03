// test/oauth-revocation.test.js
// 撤銷不可被進行中的換發權杖復活、註冊額度不可被未登入的請求占滿、主控台的壞 body 回 4xx。
//
// 交錯用「包裝 repository」重現：在 markRefreshUsed／consumeAuthCode／createRefreshToken 前後插入一次撤銷，
// 等於讓撤銷剛好落在換發流程的各個縫隙。每個案例在修正之前（撤銷只是對既有權杖列的一次性 UPDATE）都會留下有效權杖。
//
// 預設跑記憶體 repository；設定 AGENT_TEST_DATABASE_URL 時，同一組案例也對 Prisma repository 再跑一次。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryRepo } = require("../src/repo/memory");
const { createPrismaRepo } = require("../src/repo/prisma");
const { sha256Hex, randomToken } = require("../src/util/crypto");
const {
  startApp,
  siweLogin,
  authHeader,
  postJson,
  postForm,
  registerClient,
  authorize,
  pkcePair,
  fullFlow,
  exchangeCode,
  refreshWith,
  obtainTokens,
} = require("./helpers");

const dbUrl = process.env.AGENT_TEST_DATABASE_URL;
const backends = [["memory", () => createMemoryRepo()]];
if (dbUrl) backends.push(["prisma", () => createPrismaRepo({ databaseUrl: dbUrl })]);

/** 包裝 repository：after.<method>／before.<method> 是各方法前後要執行的非同步動作（可在測試中途指定） */
function hooked(base) {
  const hooks = { before: {}, after: {} };
  const repo = new Proxy(base, {
    get(target, prop) {
      const fn = target[prop];
      if (typeof fn !== "function") return fn;
      return async (...args) => {
        if (hooks.before[prop]) await hooks.before[prop](...args);
        const out = await fn.apply(target, args);
        if (hooks.after[prop]) await hooks.after[prop](...args);
        return out;
      };
    },
  });
  return { repo, hooks };
}

/** 這個家族在資料庫裡的所有權杖列都已撤銷（沒有任何有效的列） */
async function allRowsRevoked(repo, owner, familyId) {
  const refresh = (await repo.listRefreshTokensByOwner(owner)).filter((t) => t.familyId === familyId);
  return refresh.every((t) => !!t.revokedAt);
}

for (const [label, makeRepo] of backends) {
  const t = (name, fn) =>
    test(`[${label}] ${name}`, async () => {
      const { repo, hooks } = hooked(makeRepo());
      const app = await startApp({ repo });
      try {
        await fn({ app, repo, hooks });
      } finally {
        await app.close();
        await repo.close();
      }
    });

  t("verifyAccessToken：撤銷之後才插入的 access token（權杖列本身沒被標記）也是已撤銷", async ({ app, repo }) => {
    const base = await obtainTokens(app);
    const info = await app.oauth.verifyAccessToken(base.access);
    await repo.revokeFamily(info.extra.familyId, app.clock.now());
    // 模擬「撤銷落在簽發之前、而簽發沒有檢查」：撤銷記錄已在，之後才插入新的權杖列
    const late = randomToken("x402a_");
    await repo.createAccessToken({ id: "late-" + Math.random(), tokenHash: sha256Hex(late), familyId: info.extra.familyId, clientId: base.clientId, ownerAddress: info.extra.ownerAddress, createdAt: app.clock.now(), expiresAt: new Date(app.clock.ms() + 3600_000) });
    await assert.rejects(app.oauth.verifyAccessToken(late), /revoked/);
    const st = await repo.familyStatus(info.extra.familyId, app.clock.now());
    assert.equal(st.revoked, true);
    assert.equal(st.live, false);
  });

  t("refresh：撤銷落在 markRefreshUsed 與簽發之間 → invalid_grant，家族不會復活", async ({ app, repo, hooks }) => {
    const first = await obtainTokens(app);
    const fam = (await app.oauth.verifyAccessToken(first.access)).extra.familyId;
    const owner = (await app.oauth.verifyAccessToken(first.access)).extra.ownerAddress;
    hooks.after.markRefreshUsed = async () => {
      hooks.after.markRefreshUsed = null;
      await repo.revokeFamily(fam, app.clock.now());
    };
    const res = await refreshWith(app, { clientId: first.clientId, refreshToken: first.refresh });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_grant");
    const st = await repo.familyStatus(fam, app.clock.now());
    assert.deepEqual({ revoked: st.revoked, live: st.live }, { revoked: true, live: false });
    assert.ok(await allRowsRevoked(repo, owner, fam));
    await assert.rejects(app.oauth.verifyAccessToken(first.access), /revoked/);
  });

  t("refresh：撤銷落在新權杖插入之後、複查之前 → 剛插入的列也被撤銷，回 invalid_grant", async ({ app, repo, hooks }) => {
    const first = await obtainTokens(app);
    const { extra } = await app.oauth.verifyAccessToken(first.access);
    hooks.after.createRefreshToken = async () => {
      hooks.after.createRefreshToken = null;
      await repo.revokeFamily(extra.familyId, app.clock.now()); // 簽發的兩個 insert 都已完成，撤銷落在複查之前
    };
    const res = await refreshWith(app, { clientId: first.clientId, refreshToken: first.refresh });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_grant");
    assert.ok(await allRowsRevoked(repo, extra.ownerAddress, extra.familyId), "沒有留下任何有效的 refresh token");
    assert.equal((await repo.familyStatus(extra.familyId, app.clock.now())).live, false);
  });

  t("refresh：撤銷的『記錄』晚於我們的簽發複查，但標記權杖列的動作晚於插入 → 新列被撤銷（撤銷端的順序：先記錄、再標記）", async ({ app, repo, hooks }) => {
    const first = await obtainTokens(app);
    const { extra } = await app.oauth.verifyAccessToken(first.access);
    // 在簽發的最後一次複查「之後」才執行完整的撤銷：複查看不到，但撤銷端的標記會涵蓋新插入的列
    let revokeNow = null;
    hooks.after.createRefreshToken = async () => {
      hooks.after.createRefreshToken = null;
      let n = 0;
      hooks.after.isFamilyRevoked = async () => {
        if (++n === 1) {
          // 第二次 isFamilyRevoked（複查）剛回傳 false 的當下，撤銷才開始
          hooks.after.isFamilyRevoked = null;
          revokeNow = repo.revokeFamily(extra.familyId, app.clock.now());
        }
      };
    };
    const res = await refreshWith(app, { clientId: first.clientId, refreshToken: first.refresh });
    await revokeNow;
    assert.equal(res.status, 200, "複查當下確實還沒被撤銷，所以這次簽發成功");
    assert.ok(await allRowsRevoked(repo, extra.ownerAddress, extra.familyId), "但撤銷隨後標記了全部的列，包含剛簽發的");
    await assert.rejects(app.oauth.verifyAccessToken(res.body.access_token), /revoked/);
    assert.equal((await repo.familyStatus(extra.familyId, app.clock.now())).live, false);
  });

  t("refresh：RFC 7009 /oauth/revoke 落在換發之間 → 換發失敗，家族不 live", async ({ app, repo, hooks }) => {
    const first = await obtainTokens(app);
    const { extra } = await app.oauth.verifyAccessToken(first.access);
    hooks.after.markRefreshUsed = async () => {
      hooks.after.markRefreshUsed = null;
      const r = await postForm(`${app.base}/oauth/revoke`, { client_id: first.clientId, token: first.refresh });
      assert.equal(r.status, 200);
    };
    const res = await refreshWith(app, { clientId: first.clientId, refreshToken: first.refresh });
    assert.equal(res.status, 400);
    assert.equal((await repo.familyStatus(extra.familyId, app.clock.now())).live, false);
    assert.ok(await allRowsRevoked(repo, extra.ownerAddress, extra.familyId));
  });

  t("授權碼兌換進行中，主控台撤銷這個客戶端 → 兌換失敗，沒有有效權杖；撤銷本身成功（不是 404）", async ({ app, repo, hooks }) => {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const owner = login.address.toLowerCase();
    let revokeStatus = null;
    hooks.after.consumeAuthCode = async () => {
      hooks.after.consumeAuthCode = null;
      // 此時授權碼已被消耗、還沒有任何權杖：只有授權碼帶著 familyId
      const r = await postJson(`${app.base}/console/clients/${flow.clientId}/revoke`, {}, authHeader(login.token));
      revokeStatus = r.status;
    };
    const res = await exchangeCode(app, flow);
    assert.equal(revokeStatus, 200, "只有授權碼的授權也要能被撤銷");
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_grant");
    assert.deepEqual(await repo.listRefreshTokensByOwner(owner), [], "沒有簽發任何 refresh token");
  });

  t("授權碼兌換的簽發進行中，主控台撤銷 → 剛插入的權杖被撤銷，兌換失敗", async ({ app, repo, hooks }) => {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const owner = login.address.toLowerCase();
    hooks.after.createRefreshToken = async () => {
      hooks.after.createRefreshToken = null;
      const r = await postJson(`${app.base}/console/clients/${flow.clientId}/revoke`, {}, authHeader(login.token));
      assert.equal(r.status, 200);
    };
    const res = await exchangeCode(app, flow);
    assert.equal(res.status, 400);
    const rows = await repo.listRefreshTokensByOwner(owner);
    assert.ok(rows.length > 0 && rows.every((x) => x.revokedAt), "插入的 refresh token 全部是已撤銷");
    assert.equal((await repo.familyStatus(rows[0].familyId, app.clock.now())).live, false);
  });

  t("授權碼被重用時（RFC 6749 §4.1.2），第一次兌換還在簽發 → 它發出的權杖也被撤銷", async ({ app, repo, hooks }) => {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const owner = login.address.toLowerCase();
    let second = null;
    hooks.after.createRefreshToken = async () => {
      hooks.after.createRefreshToken = null;
      second = await exchangeCode(app, flow); // 同一個授權碼再來一次：重用 → 撤銷整個家族
    };
    const first = await exchangeCode(app, flow);
    assert.equal(second.status, 400);
    assert.equal(first.status, 400, "第一次兌換簽發完才發現家族被撤銷，不把權杖交出去");
    const rows = await repo.listRefreshTokensByOwner(owner);
    assert.ok(rows.length > 0 && rows.every((x) => x.revokedAt));
  });

  t("授權碼在撤銷之後才兌換 → invalid_grant，不簽發任何權杖", async ({ app, repo }) => {
    const login = await siweLogin(app);
    const flow = await fullFlow(app, { consoleToken: login.token });
    const r = await postJson(`${app.base}/console/clients/${flow.clientId}/revoke`, {}, authHeader(login.token));
    assert.equal(r.status, 200);
    const res = await exchangeCode(app, flow);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_grant");
    assert.deepEqual(await repo.listRefreshTokensByOwner(login.address.toLowerCase()), []);
    // 沒有授權過的客戶端與擁有者組合仍是 404
    assert.equal((await postJson(`${app.base}/console/clients/${flow.clientId}/revoke`, {}, authHeader((await siweLogin(app)).token))).status, 404);
  });

  // -------------------------------------------------------------------------
  // 未登入的註冊與授權不能占住額度
  // -------------------------------------------------------------------------

  t("/oauth/authorize 與主控台同意都不更新 lastUsedAt；成功兌換才更新", async ({ app, repo }) => {
    const login = await siweLogin(app);
    const reg = await registerClient(app);
    const clientId = reg.body.client_id;
    const { verifier, challenge } = pkcePair();
    app.clock.advance(1000);
    const a = await authorize(app, { clientId, challenge });
    assert.equal(a.status, 302);
    assert.equal((await repo.getClient(clientId)).lastUsedAt, null, "未登入的 authorize 不算使用");
    const rid = new URL(a.location).searchParams.get("request");
    const c = await postJson(`${app.base}/console/oauth/consent`, { request_id: rid, approve: true }, authHeader(login.token));
    assert.equal((await repo.getClient(clientId)).lastUsedAt, null, "同意也不算");
    const code = new URL(c.body.redirect_url).searchParams.get("code");
    assert.equal((await exchangeCode(app, { clientId, code, verifier })).status, 200);
    assert.ok((await repo.getClient(clientId)).lastUsedAt, "成功兌換才算");
  });

  t("從沒兌換過的客戶端：即使一直打 /oauth/authorize，超過 UNUSED_CLIENT_TTL_SECONDS 後仍被 cleanup 刪掉；用過的保留", async ({ app, repo }) => {
    const abuser = (await registerClient(app)).body.client_id;
    const used = await obtainTokens(app);
    const { challenge } = pkcePair();
    for (let i = 0; i < 5; i++) {
      app.clock.advance(5 * 3600_000);
      assert.equal((await authorize(app, { clientId: abuser, challenge })).status, 302);
    }
    // 25 小時過去，abuser 每隔幾小時就被打一次 authorize（舊行為會因此一直看起來「在用」）
    const res = await app.oauth.cleanup();
    assert.ok(res.clients >= 1);
    assert.equal(await repo.getClient(abuser), null);
    assert.ok(await repo.getClient(used.clientId), "有未到期 refresh token 的客戶端保留");
  });

  t("UNUSED_CLIENT_TTL_SECONDS 之內的新客戶端不會被清掉", async ({ app, repo }) => {
    const fresh = (await registerClient(app)).body.client_id;
    app.clock.advance(23 * 3600_000);
    await app.oauth.cleanup();
    assert.ok(await repo.getClient(fresh));
    app.clock.advance(2 * 3600_000);
    await app.oauth.cleanup();
    assert.equal(await repo.getClient(fresh), null);
  });

  t("cleanup 清掉過了保留期的撤銷記錄（refresh TTL 加 1 天之後），之前的保留", async ({ app, repo }) => {
    const first = await obtainTokens(app);
    const { extra } = await app.oauth.verifyAccessToken(first.access);
    await repo.revokeFamily(extra.familyId, app.clock.now());
    app.clock.advance(30 * 24 * 3600_000); // refresh TTL
    await app.oauth.cleanup();
    assert.equal(await repo.isFamilyRevoked(extra.familyId), true, "保留期內不刪");
    app.clock.advance(25 * 3600_000);
    await app.oauth.cleanup();
    assert.equal(await repo.isFamilyRevoked(extra.familyId), false);
  });
}

test("註冊額度額滿：回收從沒兌換過且註冊超過 1 小時的客戶端；用過的與新註冊的不動", async () => {
  const app = await startApp({ env: { MAX_CLIENTS: "3" } });
  try {
    const stale = (await registerClient(app)).body.client_id; // 從沒兌換
    const used = await obtainTokens(app); // 用過
    app.clock.advance(2 * 3600_000);
    const fresh = (await registerClient(app)).body.client_id; // 額度剛好滿（3 個），新的不被回收
    assert.equal(await app.repo.countClients(), 3);
    // 再註冊一個：回收 stale（從沒兌換、超過 1 小時），fresh 與 used 不動
    const again = await registerClient(app);
    assert.equal(again.status, 201);
    assert.equal(await app.repo.getClient(stale), null);
    assert.ok(await app.repo.getClient(fresh));
    assert.ok(await app.repo.getClient(used.clientId));
    // 現在沒有可回收的（fresh 與 again 都不到 1 小時）：額滿，被拒絕（SDK 把 temporarily_unavailable 映射成 400，與 oauth-dcr 的上限測試一致）
    const full = await registerClient(app);
    assert.equal(full.body.error, "temporarily_unavailable");
    assert.equal(await app.repo.countClients(), 3);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 請求本文的解析錯誤：4xx，不是 500
// ---------------------------------------------------------------------------

test("主控台：壞掉的 JSON → 400 invalid_request；超過 16kb → 413 payload_too_large；不記成伺服器錯誤", async () => {
  const app = await startApp();
  const origError = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(" "));
  try {
    const bad = await fetch(`${app.base}/console/siwe/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.error, "invalid_request");
    assert.ok(!JSON.stringify(badBody).includes("Unexpected"), "不洩漏解析器的訊息");

    const big = await fetch(`${app.base}/console/siwe/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "x".repeat(20_000) }) });
    assert.equal(big.status, 413);
    assert.equal((await big.json()).error, "payload_too_large");

    // 已登入的端點同樣
    const login = await siweLogin(app);
    const bad2 = await fetch(`${app.base}/console/oauth/consent`, { method: "POST", headers: { "content-type": "application/json", ...authHeader(login.token) }, body: "{" });
    assert.equal(bad2.status, 400);
    assert.deepEqual(logged.filter((l) => l.includes("未處理的錯誤")), []);
  } finally {
    console.error = origError;
    await app.close();
  }
});

test("app 層的錯誤處理：OAuth 端點的壞 JSON 也是 400（不是 500）", async () => {
  const app = await startApp();
  const origError = console.error;
  console.error = () => {};
  try {
    const r = await fetch(`${app.base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    assert.ok(r.status === 400 || r.status === 413, `回應 ${r.status}`);
    assert.notEqual(r.status, 500);
    const body = await r.json();
    assert.ok(body.error);
  } finally {
    console.error = origError;
    await app.close();
  }
});
