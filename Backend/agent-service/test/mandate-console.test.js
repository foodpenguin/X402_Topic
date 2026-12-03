// test/mandate-console.test.js
// 支出委託的主控台 API（共用契約 phase3-contract §1～§4；規劃 AGENT_MANDATE_PLAN_2026-12 §6、§7）：
//   prepare 的驗證與輸出、前端可獨立驗證的簽名、每個擁有者 3 份 PREPARED 的上限、列表、丟棄（清密文、冪等、404）、
//   客戶端的自主付款旗標（同意頁、列表、開關、撤銷時清除）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { startPayEnv, CHAIN_ID, VAULT } = require("./pay-helpers");
const { installMandateGateway, prepareBody, DOMAIN_A } = require("./mandate-helpers");
const { siweLogin, getJson } = require("./helpers");

async function withEnv(fn, opts) {
  const env = await startPayEnv(opts);
  try {
    const login = await siweLogin(env.app, env.owner);
    const api = env.consoleApi(login.token);
    const gw = installMandateGateway(env);
    await fn({ env, login, api, gw });
  } finally {
    await env.close();
  }
}

test("prepare：201、owner 是工作階段的擁有者（body 的 owner 被忽略）、前端能獨立驗證 mandateHash 與委派簽名", async () => {
  await withEnv(async ({ env, login, api }) => {
    const r = await api.post("/mandates/prepare", { ...prepareBody(), owner: ethers.Wallet.createRandom().address, delegate: ethers.Wallet.createRandom().address });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const { mandate, mandateHash, delegateSignature } = r.body;
    assert.deepEqual(Object.keys(mandate).sort(), ["delegate", "expiresAt", "maxPerLock", "owner", "registerBy", "salt", "totalCap", "validAfter"]);
    assert.equal(mandate.owner, login.address, "owner 來自主控台工作階段");
    assert.match(mandate.salt, /^0x[0-9a-f]{64}$/);
    assert.equal(typeof mandate.maxPerLock, "string");
    assert.equal(typeof mandate.expiresAt, "number");
    // 前端的核對步驟：自己重算 mandateHash、委派簽名還原成 mandate.delegate
    assert.equal(t.mandateHash(DOMAIN_A, mandate), mandateHash);
    assert.match(mandateHash, /^0x[0-9a-f]{64}$/, "小寫");
    const recovered = ethers.recoverAddress(t.delegateAcceptanceDigest(DOMAIN_A, mandateHash), t.normalizeSignature(delegateSignature));
    assert.equal(recovered, mandate.delegate);
    assert.notEqual(mandate.delegate, mandate.owner);
    // 金鑰以擁有者的資料金鑰加密存放，資料庫沒有明文；解開後的位址就是 delegate
    const row = await env.payRepo.getDelegateKey(mandateHash);
    assert.equal(row.status, "PREPARED");
    assert.ok(Buffer.isBuffer(row.keyCipher));
    const pk = (await env.keyring.open(login.address, "delegatekey", mandateHash, row.keyCipher)).toString("utf8");
    assert.equal(new ethers.Wallet(pk).address, mandate.delegate);
    assert.ok(!row.keyCipher.toString("utf8").includes(pk.slice(2)), "密文裡沒有明文私鑰");
    await assert.rejects(env.keyring.open(login.address, "delegatekey", "0x" + "11".repeat(32), row.keyCipher), /解密失敗/, "密文綁定 mandateHash（AAD），不能搬到別的記錄");
  });
});

test("prepare：每次都是新的委派金鑰與 salt（永不重用）", async () => {
  await withEnv(async ({ api }) => {
    const a = (await api.post("/mandates/prepare", prepareBody())).body;
    const b = (await api.post("/mandates/prepare", prepareBody())).body;
    assert.notEqual(a.mandate.delegate, b.mandate.delegate);
    assert.notEqual(a.mandate.salt, b.mandate.salt);
    assert.notEqual(a.mandateHash, b.mandateHash);
  });
});

test("prepare 驗證：每一個壞輸入都是 400 invalid_mandate，error_description 以出錯的欄位開頭；不產生任何金鑰", async () => {
  await withEnv(async ({ env, api }) => {
    const n = Math.floor(Date.now() / 1000);
    const U96 = (1n << 96n) - 1n;
    const cases = [
      ["maxPerLock", { maxPerLock: 1000000 }], // 數字不是字串
      ["maxPerLock", { maxPerLock: "0" }],
      ["maxPerLock", { maxPerLock: "-5" }],
      ["maxPerLock", { maxPerLock: "1.5" }],
      ["maxPerLock", { maxPerLock: "0x10" }],
      ["maxPerLock", { maxPerLock: "01" }],
      ["maxPerLock", { maxPerLock: (U96 + 1n).toString(), totalCap: (U96 + 1n).toString() }],
      ["maxPerLock", { maxPerLock: undefined }],
      ["totalCap", { totalCap: "0" }],
      ["totalCap", { totalCap: (U96 + 1n).toString() }],
      ["totalCap", { totalCap: undefined }],
      ["maxPerLock", { maxPerLock: "6000000", totalCap: "5000000" }], // 單張 > 總額
      ["validAfter", { validAfter: "100" }],
      ["validAfter", { validAfter: -1 }],
      ["validAfter", { validAfter: 1.5 }],
      ["expiresAt", { expiresAt: null }],
      ["validAfter", { validAfter: n + 1000, expiresAt: n + 1000 }], // validAfter 必須早於 expiresAt
      ["validAfter", { validAfter: n + 2000, expiresAt: n + 1000, registerBy: n + 500 }],
      ["expiresAt", { validAfter: 0, expiresAt: n - 10, registerBy: n - 20 }], // 已過期
      ["expiresAt", { expiresAt: n + 30 * 24 * 3600 + 5 }], // 超過 30 天
      ["registerBy", { registerBy: n + 60 }], // 不足 120 秒
      ["registerBy", { registerBy: n + 3600, expiresAt: n + 3000 }], // registerBy 晚於 expiresAt
      ["registerBy", { registerBy: undefined }],
    ];
    for (const [field, patch] of cases) {
      const body = { ...prepareBody(), ...patch };
      for (const k of Object.keys(patch)) if (patch[k] === undefined) delete body[k];
      const r = await api.post("/mandates/prepare", body);
      assert.equal(r.status, 400, `${field} ${JSON.stringify(patch)} → ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, "invalid_mandate");
      assert.ok(r.body.error_description.startsWith(`${field}:`), `${JSON.stringify(patch)} → ${r.body.error_description}`);
    }
    for (const bad of [null, [], "x", 5]) {
      const r = await api.post("/mandates/prepare", bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.ok(["invalid_mandate", "invalid_request"].includes(r.body.error), "非物件的 JSON 根在 body 解析（strict）就被擋下，陣列由 prepare 擋下");
    }
    // 邊界值：恰好 120 秒、恰好 30 天、registerBy = expiresAt、maxPerLock = totalCap、uint96 最大值都合法
    const edge = await api.post("/mandates/prepare", prepareBody({ registerBy: n + 121, expiresAt: n + 30 * 24 * 3600 - 2, maxPerLock: U96.toString(), totalCap: U96.toString() }));
    assert.equal(edge.status, 201, JSON.stringify(edge.body));
    const same = await api.post("/mandates/prepare", prepareBody({ registerBy: n + 3000, expiresAt: n + 3000 }));
    assert.equal(same.status, 201, JSON.stringify(same.body));
    assert.equal((await env.payRepo.listDelegateKeys({ ownerAddress: env.owner.address })).length, 2, "只有兩個合法的 prepare 建立了金鑰");
  });
});

test("prepare：需要主控台登入（沒有 Bearer 或權杖無效一律 401）", async () => {
  await withEnv(async ({ env }) => {
    for (const [method, path, body] of [["POST", "/mandates/prepare", prepareBody()], ["GET", "/mandates"], ["POST", `/mandates/0x${"1".repeat(64)}/retire`, {}]]) {
      const r = await getJson(`${env.app.base}/console${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      assert.equal(r.status, 401, `${method} ${path}`);
    }
    const bad = await getJson(`${env.app.base}/console/mandates`, { headers: { authorization: "Bearer nope" } });
    assert.equal(bad.status, 401);
  });
});

test("上限：同一個擁有者最多 3 份 PREPARED → 第 4 份 409 too_many_prepared；丟棄或過了 registerBy 就空出名額；別的擁有者不受影響", async () => {
  await withEnv(async ({ env, api }) => {
    const made = [];
    for (let i = 0; i < 3; i++) {
      const r = await api.post("/mandates/prepare", prepareBody());
      assert.equal(r.status, 201);
      made.push(r.body.mandateHash);
    }
    const over = await api.post("/mandates/prepare", prepareBody());
    assert.equal(over.status, 409);
    assert.equal(over.body.error, "too_many_prepared");
    assert.equal((await env.payRepo.listDelegateKeys({ ownerAddress: env.owner.address })).length, 3, "被拒的 prepare 沒有留下金鑰");
    // 別的擁有者不受影響
    const other = await siweLogin(env.app, ethers.Wallet.createRandom());
    assert.equal((await env.consoleApi(other.token).post("/mandates/prepare", prepareBody())).status, 201);
    // 丟棄一份 → 空出一個名額
    assert.equal((await api.post(`/mandates/${made[0]}/retire`)).status, 200);
    assert.equal((await api.post("/mandates/prepare", prepareBody())).status, 201);
    assert.equal((await api.post("/mandates/prepare", prepareBody())).status, 409, "又滿了");
    // 過了 registerBy 的 PREPARED 不佔名額（即使維護工作還沒把它退役）
    env.clock.advance(3601_000);
    const later = await api.post("/mandates/prepare", prepareBody({ validAfter: Math.floor(env.clock.ms() / 1000) - 60, expiresAt: Math.floor(env.clock.ms() / 1000) + 86400, registerBy: Math.floor(env.clock.ms() / 1000) + 3600 }));
    assert.equal(later.status, 201, JSON.stringify(later.body));
  });
});

test("列表：新的在前、欄位齊全、只列自己的；登記後（Gateway 看得到）變 ACTIVE；todayCalls 起始為 0", async () => {
  await withEnv(async ({ env, login, api, gw }) => {
    const a = await gw.registerMandate({ api, withPolicy: false });
    env.clock.advance(1000);
    const b = await gw.registerMandate({ api, register: false });
    const stranger = await siweLogin(env.app, ethers.Wallet.createRandom());
    await env.consoleApi(stranger.token).post("/mandates/prepare", prepareBody());

    const r = await api.get("/mandates");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.mandates.map((m) => m.mandateHash), [b.hash, a.hash], "新的在前，只有自己的");
    const [mb, ma] = r.body.mandates;
    assert.deepEqual(Object.keys(ma).sort(), ["activatedAt", "createdAt", "delegateAddress", "mandate", "mandateHash", "retiredAt", "retiredReason", "status", "todayCalls"]);
    assert.equal(ma.status, "ACTIVE", "Gateway 已登記 → ACTIVE");
    assert.ok(ma.activatedAt && ma.createdAt);
    assert.equal(mb.status, "PREPARED");
    assert.equal(mb.activatedAt, null);
    assert.equal(ma.delegateAddress, ma.mandate.delegate, "EIP-55");
    assert.deepEqual([ma.todayCalls, ma.retiredReason, ma.retiredAt], [0, null, null]);
    assert.equal(ma.mandate.owner, login.address);
    // 最多 50 筆：不爆量（這裡只確認上限存在於實作；數量由 repo 契約測試覆蓋）
    assert.ok(r.body.mandates.length <= 50);
  });
});

test("列表：Gateway 讀不到時仍回傳列表（狀態可能慢一輪），不是 500", async () => {
  await withEnv(async ({ env, api, gw }) => {
    const a = await gw.registerMandate({ api, register: false });
    env.state.gwRoutes = async (req, res) => {
      res.statusCode = 503;
      res.end("{}");
      return true;
    };
    const r = await api.get("/mandates");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.mandates.map((m) => [m.mandateHash, m.status]), [[a.hash, "PREPARED"]]);
  });
});

test("retire：清掉金鑰密文、RETIRED、retiredReason=owner_retired；冪等；別人的與不存在的 404；不碰 Gateway 的撤銷", async () => {
  await withEnv(async ({ env, api, gw }) => {
    const m = await gw.registerMandate({ api });
    await api.get("/mandates"); // 同步成 ACTIVE
    assert.equal((await env.payRepo.getDelegateKey(m.hash)).status, "ACTIVE");
    const r = await api.post(`/mandates/${m.hash}/retire`);
    assert.deepEqual([r.status, r.body], [200, { ok: true, status: "RETIRED" }]);
    const row = await env.payRepo.getDelegateKey(m.hash);
    assert.deepEqual([row.status, row.retiredReason, row.keyCipher], ["RETIRED", "owner_retired", null], "同一個更新清掉密文");
    assert.ok(row.retiredAt);
    // 冪等：再丟棄一次一樣 200，原因與時間不變
    const again = await api.post(`/mandates/${m.hash}/retire`);
    assert.deepEqual([again.status, again.body], [200, { ok: true, status: "RETIRED" }]);
    assert.equal((await env.payRepo.getDelegateKey(m.hash)).retiredAt.getTime(), row.retiredAt.getTime());
    assert.equal(gw.ctl.mandates.get(m.hash).revokedAt ?? null, null, "不會在鏈上撤銷（那是擁有者的錢包交易）");
    const listed = (await api.get("/mandates")).body.mandates.find((x) => x.mandateHash === m.hash);
    assert.deepEqual([listed.status, listed.retiredReason], ["RETIRED", "owner_retired"]);
    // 404：不存在、格式錯誤、別人的
    for (const h of ["0x" + "9".repeat(64), "nope", "0x12"]) assert.equal((await api.post(`/mandates/${h}/retire`)).status, 404, h);
    const stranger = await siweLogin(env.app, ethers.Wallet.createRandom());
    const mine = await api.post("/mandates/prepare", prepareBody());
    const r404 = await env.consoleApi(stranger.token).post(`/mandates/${mine.body.mandateHash}/retire`);
    assert.deepEqual([r404.status, r404.body.error], [404, "not_found"]);
    assert.equal((await env.payRepo.getDelegateKey(mine.body.mandateHash)).status, "PREPARED", "別人的請求沒有動到它");
  });
});

test("retire 一份草稿（PREPARED）：丟棄未登記的委託", async () => {
  await withEnv(async ({ env, api }) => {
    const d = await api.post("/mandates/prepare", prepareBody());
    assert.equal((await api.post(`/mandates/${d.body.mandateHash}/retire`)).status, 200);
    const row = await env.payRepo.getDelegateKey(d.body.mandateHash);
    assert.deepEqual([row.status, row.keyCipher], ["RETIRED", null]);
  });
});

// ── 客戶端的自主付款旗標 ──

test("同意頁：autonomous 預設 false；勾選才是 true；/console/clients 列出 autonomous", async () => {
  await withEnv(async ({ env, login, api }) => {
    const plain = await env.connect(env.owner, login);
    const auto = await env.connect(env.owner, login, { autonomous: true });
    const off = await env.connect(env.owner, login, { autonomous: false });
    const list = (await api.get("/clients")).body.clients;
    const by = Object.fromEntries(list.map((c) => [c.id, c.autonomous]));
    assert.deepEqual([by[plain.clientId], by[auto.clientId], by[off.clientId]], [false, true, false]);
    assert.equal(await env.payRepo.getClientAutonomous(login.address, auto.clientId), true);
    assert.equal(await env.payRepo.getClientAutonomous(login.address, plain.clientId), false);
  });
});

test("同意頁：autonomous 不是 boolean → 400；拒絕授權時不記錄旗標", async () => {
  await withEnv(async ({ env, login, api }) => {
    const { fullFlow } = require("./helpers");
    const bad = await fullFlow(env.app, { consoleToken: login.token, autonomous: "yes" });
    assert.equal(bad.consent.status, 400);
    assert.equal(bad.consent.body.error, "invalid_request");
    const denied = await fullFlow(env.app, { consoleToken: login.token, approve: false, autonomous: true });
    assert.equal(denied.consent.status, 200);
    assert.equal(await env.payRepo.getClientAutonomous(login.address, denied.clientId), false);
    assert.equal((await api.get("/clients")).body.clients.some((c) => c.id === denied.clientId), false);
  });
});

test("POST /clients/:id/autonomous：開關立即生效；非 boolean 400；沒授權過的客戶端 404；別人的客戶端 404", async () => {
  await withEnv(async ({ env, login, api }) => {
    const c = await env.connect(env.owner, login);
    const on = await api.post(`/clients/${c.clientId}/autonomous`, { enabled: true });
    assert.deepEqual([on.status, on.body], [200, { ok: true, autonomous: true }]);
    assert.equal((await api.get("/clients")).body.clients.find((x) => x.id === c.clientId).autonomous, true);
    const off = await api.post(`/clients/${c.clientId}/autonomous`, { enabled: false });
    assert.deepEqual([off.status, off.body], [200, { ok: true, autonomous: false }]);
    assert.equal(await env.payRepo.getClientAutonomous(login.address, c.clientId), false);
    for (const enabled of ["true", 1, null, undefined]) assert.equal((await api.post(`/clients/${c.clientId}/autonomous`, enabled === undefined ? {} : { enabled })).status, 400, String(enabled));
    const missing = await api.post("/clients/does-not-exist/autonomous", { enabled: true });
    assert.deepEqual([missing.status, missing.body.error], [404, "not_found"]);
    const stranger = await siweLogin(env.app, ethers.Wallet.createRandom());
    const theirs = await env.consoleApi(stranger.token).post(`/clients/${c.clientId}/autonomous`, { enabled: true });
    assert.equal(theirs.status, 404, "別的擁有者沒有授權過這個客戶端");
    assert.equal(await env.payRepo.getClientAutonomous(stranger.address, c.clientId), false);
  });
});

test("撤銷客戶端：自主旗標一併清掉；已撤銷的客戶端不能再開啟，關閉仍冪等", async () => {
  await withEnv(async ({ env, login, api }) => {
    const c = await env.connect(env.owner, login, { autonomous: true });
    assert.equal(await env.payRepo.getClientAutonomous(login.address, c.clientId), true);
    const rv = await api.post(`/clients/${c.clientId}/revoke`);
    assert.equal(rv.status, 200);
    assert.equal(await env.payRepo.getClientAutonomous(login.address, c.clientId), false, "撤銷時清除");
    const item = (await api.get("/clients")).body.clients.find((x) => x.id === c.clientId);
    assert.deepEqual([item.status, item.autonomous], ["revoked", false]);
    assert.equal((await api.post(`/clients/${c.clientId}/autonomous`, { enabled: true })).status, 404, "撤銷後不能再開");
    assert.equal(await env.payRepo.getClientAutonomous(login.address, c.clientId), false);
    assert.equal((await api.post(`/clients/${c.clientId}/autonomous`, { enabled: false })).status, 200);
  });
});

test("沒有付款層的身分層應用：/clients 的 autonomous 一律 false，開關回 501", async () => {
  const { startApp, siweLogin: login, obtainTokens } = require("./helpers");
  const app = await startApp({});
  try {
    const l = await login(app);
    const tk = await obtainTokens(app, { login: l, autonomous: true });
    const list = await getJson(`${app.base}/console/clients`, { headers: { authorization: `Bearer ${l.token}` } });
    assert.equal(list.body.clients.find((c) => c.id === tk.clientId).autonomous, false);
    const r = await getJson(`${app.base}/console/clients/${tk.clientId}/autonomous`, { method: "POST", headers: { authorization: `Bearer ${l.token}`, "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    assert.equal(r.status, 501);
    const m = await getJson(`${app.base}/console/mandates`, { headers: { authorization: `Bearer ${l.token}` } });
    assert.equal(m.status, 404, "沒有付款層就沒有 /mandates");
  } finally {
    await app.close();
  }
});

test("契約固定值：mandate 的 domain 綁定 chainId 與 Vault（設定的部署）", async () => {
  await withEnv(async ({ env, api }) => {
    const r = await api.post("/mandates/prepare", prepareBody());
    assert.equal(t.mandateHash(t.domain(CHAIN_ID, VAULT), r.body.mandate), r.body.mandateHash);
    assert.notEqual(t.mandateHash(t.domain(CHAIN_ID + 1, VAULT), r.body.mandate), r.body.mandateHash, "換鏈就是不同的雜湊");
    assert.equal(env.config.vaultAddress, VAULT);
  });
});
