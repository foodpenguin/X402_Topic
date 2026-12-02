// test/push-routes.test.js
// /console/push：Bearer 驗證、訂閱內容驗證、擁有者綁定、數量上限、CORS、限流、未啟用時的 503。全部離線，記憶體 repository。

"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const { ethers } = require("ethers");

const { startApp, siweLogin, getJson, postJson, authHeader } = require("./helpers");
const { createPush } = require("../src/push");
const { createMemoryPushStore } = require("../src/push/store");
const { createMemoryRateLimiter } = require("../src/http/rateLimit");
const { generateVapidKeyPair } = require("../src/push/vapid");

const closers = [];
after(async () => {
  for (const c of closers) await c();
});

const keys = () => {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
};
const subBody = (tag = crypto.randomBytes(6).toString("hex"), host = "fcm.googleapis.com") => ({ endpoint: `https://${host}/fcm/send/${tag}`, keys: keys() });

/** 起 agent-service 的 app（取 siwe 與登入）加一個只掛 push router 的 express */
async function setup({ env, limiter, maxPerOwner } = {}) {
  const main = await startApp();
  closers.push(main.close);
  // 以 createPush 的真實路徑組裝：VAPID 金鑰從環境變數指定的檔案讀（這裡用記憶體金鑰檔）
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-routes-"));
  const keyFile = path.join(dir, "vapid.pem");
  fs.writeFileSync(keyFile, generateVapidKeyPair().privateKey.export({ type: "pkcs8", format: "pem" }));
  const store = createMemoryPushStore();
  const push = createPush({
    env: { VAPID_KEY_FILE: keyFile, VAPID_SUBJECT: "mailto:ops@example.com", ...(maxPerOwner ? { PUSH_MAX_SUBSCRIPTIONS_PER_OWNER: String(maxPerOwner) } : {}), ...env },
    config: main.config,
    siwe: main.siwe,
    store,
    limiter,
    logger: { info() {}, warn() {} },
  });
  const app = express();
  app.use("/console/push", push.router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  closers.push(() => new Promise((r) => server.close(r)));
  fs.rmSync(dir, { recursive: true, force: true });
  const base = `http://127.0.0.1:${server.address().port}/console/push`;
  return { main, push, store, base };
}

const login = async (main, wallet) => (await siweLogin(main, wallet)).token;

test("沒有或無效的 Bearer：三個端點都回 401", async () => {
  const { base } = await setup();
  for (const [method, path] of [["GET", "/vapid-public-key"], ["POST", "/subscribe"], ["POST", "/unsubscribe"]]) {
    for (const headers of [{}, { authorization: "Bearer x402s_notatoken" }, { authorization: "Basic abc" }]) {
      const res = await getJson(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "POST" ? { body: "{}" } : {}) });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.match(res.headers.get("www-authenticate") || "", /^Bearer/);
    }
  }
});

test("登出後的 Bearer 立即失效", async () => {
  const { main, base } = await setup();
  const token = await login(main);
  assert.equal((await getJson(`${base}/vapid-public-key`, { headers: authHeader(token) })).status, 200);
  await postJson(`${main.base}/console/logout`, {}, authHeader(token));
  assert.equal((await getJson(`${base}/vapid-public-key`, { headers: authHeader(token) })).status, 401);
});

test("GET /vapid-public-key：回傳 65 位元組的 base64url 公鑰，與 notifier 使用的是同一把", async () => {
  const { main, push, base } = await setup();
  const token = await login(main);
  const res = await getJson(`${base}/vapid-public-key`, { headers: authHeader(token) });
  assert.equal(res.status, 200);
  assert.equal(res.body.publicKey, push.vapidPublicKey);
  assert.equal(Buffer.from(res.body.publicKey, "base64url").length, 65);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("subscribe：訂閱綁在 Bearer 的擁有者（位址小寫儲存）；重複為更新；body 不能指定擁有者", async () => {
  const { main, store, base } = await setup();
  const wallet = ethers.Wallet.createRandom();
  const token = await login(main, wallet);
  const body = subBody();
  const r1 = await postJson(`${base}/subscribe`, { ...body, ownerAddress: "0x0000000000000000000000000000000000000bad" }, authHeader(token));
  assert.equal(r1.status, 201);
  assert.deepEqual(r1.body, { ok: true, created: true });
  const mine = await store.listByOwner(wallet.address);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].ownerAddress, wallet.address.toLowerCase());
  assert.equal(mine[0].endpoint, body.endpoint);
  assert.equal(mine[0].p256dh, body.keys.p256dh);
  assert.equal((await store.listByOwner("0x0000000000000000000000000000000000000bad")).length, 0);
  const r2 = await postJson(`${base}/subscribe`, body, authHeader(token));
  assert.equal(r2.status, 200);
  assert.equal(r2.body.created, false);
  assert.equal(await store.countByOwner(wallet.address), 1);
});

test("subscribe：拒絕 http、非白名單主機、解析到內網的字面 IP、帳密、壞的金鑰與缺欄位", async () => {
  const { main, store, base } = await setup();
  const wallet = ethers.Wallet.createRandom();
  const token = await login(main, wallet);
  const good = subBody();
  const cases = [
    { ...good, endpoint: "http://fcm.googleapis.com/fcm/send/x" },
    { ...good, endpoint: "https://evil.example.com/fcm/send/x" },
    { ...good, endpoint: "https://127.0.0.1/x" },
    { ...good, endpoint: "https://169.254.169.254/latest" },
    { ...good, endpoint: "https://u:p@fcm.googleapis.com/x" },
    { ...good, endpoint: "https://fcm.googleapis.com:8443/x" },
    { ...good, endpoint: 42 },
    { endpoint: good.endpoint },
    { endpoint: good.endpoint, keys: { p256dh: good.keys.p256dh } },
    { endpoint: good.endpoint, keys: { ...good.keys, p256dh: "short" } },
    { endpoint: good.endpoint, keys: { ...good.keys, p256dh: Buffer.alloc(65, 1).toString("base64url") } }, // 不是 0x04 開頭
    { endpoint: good.endpoint, keys: { ...good.keys, auth: "x" } },
    { endpoint: good.endpoint, keys: { ...good.keys, auth: "!!!!" } },
    null,
    "string",
  ];
  for (const body of cases) {
    const res = await postJson(`${base}/subscribe`, body, authHeader(token));
    assert.equal(res.status, 400, JSON.stringify(body)?.slice(0, 80));
    assert.ok(["invalid_subscription", "invalid_request"].includes(res.body.error), res.body.error); // null 與純字串被 JSON 解析器（strict）擋下
  }
  assert.equal(await store.countByOwner(wallet.address), 0);
});

test("subscribe：每個擁有者的訂閱數有上限（409），已存在的可更新，另一個擁有者不受影響", async () => {
  const { main, base } = await setup({ maxPerOwner: 2 });
  const t1 = await login(main);
  const t2 = await login(main);
  const first = subBody();
  assert.equal((await postJson(`${base}/subscribe`, first, authHeader(t1))).status, 201);
  assert.equal((await postJson(`${base}/subscribe`, subBody(), authHeader(t1))).status, 201);
  const over = await postJson(`${base}/subscribe`, subBody(), authHeader(t1));
  assert.equal(over.status, 409);
  assert.equal(over.body.error, "subscription_limit");
  assert.equal((await postJson(`${base}/subscribe`, first, authHeader(t1))).status, 200);
  assert.equal((await postJson(`${base}/subscribe`, subBody(), authHeader(t2))).status, 201);
});

test("unsubscribe：只刪自己的訂閱；別人的 endpoint 回 removed:false 且不動；同一裝置換帳號訂閱會轉給新的擁有者", async () => {
  const { main, store, base } = await setup();
  const wa = ethers.Wallet.createRandom();
  const wb = ethers.Wallet.createRandom();
  const ta = await login(main, wa);
  const tb = await login(main, wb);
  const body = subBody();
  await postJson(`${base}/subscribe`, body, authHeader(ta));

  const attack = await postJson(`${base}/unsubscribe`, { endpoint: body.endpoint }, authHeader(tb));
  assert.deepEqual(attack.body, { ok: true, removed: false });
  assert.equal(await store.countByOwner(wa.address), 1, "A 的訂閱還在");

  const mine = await postJson(`${base}/unsubscribe`, { endpoint: body.endpoint }, authHeader(ta));
  assert.deepEqual(mine.body, { ok: true, removed: true });
  assert.equal(await store.countByOwner(wa.address), 0);
  assert.deepEqual((await postJson(`${base}/unsubscribe`, { endpoint: body.endpoint }, authHeader(ta))).body, { ok: true, removed: false });

  // 同一個 endpoint 先給 A 再給 B（同一台裝置換帳號）：轉給 B
  await postJson(`${base}/subscribe`, body, authHeader(ta));
  await postJson(`${base}/subscribe`, body, authHeader(tb));
  assert.equal(await store.countByOwner(wa.address), 0);
  assert.equal(await store.countByOwner(wb.address), 1);

  assert.equal((await postJson(`${base}/unsubscribe`, {}, authHeader(tb))).status, 400);
  assert.equal((await postJson(`${base}/unsubscribe`, { endpoint: "x".repeat(3000) }, authHeader(tb))).status, 400);
});

test("CORS：只對 CONSOLE_ORIGIN 回 Access-Control-Allow-Origin，預檢回 204", async () => {
  const { main, base } = await setup();
  const origin = main.config.consoleOrigin;
  const ok = await fetch(`${base}/subscribe`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), origin);
  assert.match(ok.headers.get("access-control-allow-headers"), /Authorization/i);
  const other = await fetch(`${base}/subscribe`, { method: "OPTIONS", headers: { origin: "https://evil.example.com" } });
  assert.equal(other.status, 204);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("寫入限流：每個擁有者超過上限回 429 與 Retry-After", async () => {
  const limiter = createMemoryRateLimiter({ windowMs: 60_000, max: 3 });
  const { main, base } = await setup({ limiter, maxPerOwner: 50 });
  const token = await login(main);
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await postJson(`${base}/subscribe`, subBody(), authHeader(token))).status);
  assert.deepEqual(statuses, [201, 201, 201, 429, 429]);
  const res = await postJson(`${base}/subscribe`, subBody(), authHeader(token));
  assert.ok(Number(res.headers.get("retry-after")) >= 1);
  // 其他擁有者的額度獨立
  const t2 = await login(main);
  assert.equal((await postJson(`${base}/subscribe`, subBody(), authHeader(t2))).status, 201);
});

test("未設定 VAPID_KEY_FILE：推播停用，路由回 503，notifier 不做事；未登入仍是 401", async () => {
  const main = await startApp();
  closers.push(main.close);
  const push = createPush({ env: {}, config: main.config, siwe: main.siwe, logger: { info() {}, warn() {} } });
  assert.equal(push.enabled, false);
  assert.equal(push.vapidPublicKey, null);
  assert.deepEqual(await push.notifier.notifyPending("0xabc", { requestId: "r" }), { attempted: 0, delivered: 0, removed: 0, failed: 0 });
  const app = express();
  app.use("/console/push", push.router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  closers.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/console/push`;
  const token = await login(main);
  for (const [method, path, body] of [["GET", "/vapid-public-key"], ["POST", "/subscribe", subBody()], ["POST", "/unsubscribe", { endpoint: "x" }]]) {
    const res = await getJson(`${base}${path}`, { method, headers: { ...authHeader(token), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(res.status, 503, path);
    assert.equal(res.body.error, "push_disabled");
  }
  assert.equal((await getJson(`${base}/vapid-public-key`)).status, 401);
});

test("設定檢查：設了 VAPID_KEY_FILE 沒有 VAPID_SUBJECT、數字或主機樣式不合法都直接拋錯", () => {
  const { loadPushConfig } = require("../src/push");
  assert.throws(() => loadPushConfig({ VAPID_KEY_FILE: "/x" }), /VAPID_SUBJECT/);
  assert.throws(() => loadPushConfig({ PUSH_TTL_SECONDS: "0" }), /PUSH_TTL_SECONDS/);
  assert.throws(() => loadPushConfig({ PUSH_MAX_SUBSCRIPTIONS_PER_OWNER: "abc" }), /整數/);
  assert.throws(() => loadPushConfig({ PUSH_EXTRA_HOSTS: "http://x.com" }), /主機樣式/);
  const c = loadPushConfig({ VAPID_KEY_FILE: "/x", VAPID_SUBJECT: "mailto:a@b.co", PUSH_EXTRA_HOSTS: " *.push.example.net , push2.example.org " });
  assert.deepEqual([...c.extraAllowedHosts], ["*.push.example.net", "push2.example.org"]);
  assert.equal(c.ttlSeconds, 900);
  assert.equal(c.maxSubscriptionsPerOwner, 10);
  assert.equal(loadPushConfig({}).enabled, false);
});
