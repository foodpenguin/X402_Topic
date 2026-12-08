// test/console-approvals-page.test.js
// 主控台 GET /console/approvals 的分頁（limit、before 游標、nextCursor）與 macaroonId 篩選。
// 沒帶新參數時的行為不變（scope=open 預設、回應仍有 requests）；只看登入擁有者自己的資料。

"use strict";

const crypto = require("node:crypto");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { startPayEnv } = require("./pay-helpers");
const { siweLogin, getJson } = require("./helpers");

const lower = (s) => s.toLowerCase();

async function insertRequest(env, c, over = {}) {
  const created = over.createdAt || env.clock.now();
  const id = crypto.randomBytes(16).toString("base64url");
  const rec = {
    id,
    ownerAddress: lower(c.login.address),
    familyId: c.familyId,
    clientId: c.clientId,
    kind: "settle402",
    status: "PENDING",
    providerAddress: lower(env.providerAddress),
    endpointUrl: "https://p.example/api",
    endpointHost: "p.example",
    method: "POST",
    path: "/v1/work",
    pricePerCall: 50000n,
    suggestedCap: 50000n,
    strict: true,
    requestHash: id,
    createdAt: created,
    expiresAt: new Date(created.getTime() + 3600_000),
    requestCipher: Buffer.from("x"),
    ...over,
  };
  const r = await env.payRepo.insertPendingRequest(rec, { now: created, maxActivePerFamily: 1000, maxActivePerOwner: 1000, maxCreatedPerFamilyPerHour: 100000, maxCreatedPerOwnerPerHour: 100000 });
  assert.ok(r.ok);
  return rec;
}

async function setup() {
  const env = await startPayEnv();
  const login = await siweLogin(env.app, env.owner);
  const c = await env.connect(env.owner, login);
  const o = await env.connect(ethers.Wallet.createRandom());
  return { env, login, c, o, api: env.consoleApi(login.token), oApi: env.consoleApi(o.login.token) };
}

test("沒帶新參數：行為不變（scope=open 預設只含進行中的，回應有 requests；多一個 nextCursor: null）", async () => {
  const s = await setup();
  try {
    const t0 = s.env.clock.ms();
    const open = await insertRequest(s.env, s.c, { createdAt: new Date(t0 - 2000) });
    await insertRequest(s.env, s.c, { createdAt: new Date(t0 - 1000), status: "DONE" });
    const r = await s.api.get("/approvals");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.requests.map((x) => x.id), [open.id]);
    assert.equal(r.body.nextCursor, null);
    const all = await s.api.get("/approvals?scope=all");
    assert.equal(all.body.requests.length, 2);
    assert.equal(all.body.requests[0].status, "DONE", "新的在前");
    // 未知的 scope 值與以前一樣視為 open
    assert.equal((await s.api.get("/approvals?scope=whatever")).body.requests.length, 1);
    // 舊的檢視欄位都還在
    for (const k of ["id", "kind", "status", "clientId", "provider", "pricePerCall", "createdAt", "expiresAt", "macaroonId", "failure", "result"]) assert.ok(k in all.body.requests[0], k);
  } finally {
    await s.env.close();
  }
});

test("分頁：limit 與 before 游標串起來等於完整列表（含同一毫秒建立的列），最後一頁的 nextCursor 是 null", async () => {
  const s = await setup();
  try {
    const t0 = s.env.clock.ms();
    const made = [];
    for (const ms of [9000, 8000, 7000, 7000, 7000, 5000, 4000, 4000, 1000]) made.push(await insertRequest(s.env, s.c, { createdAt: new Date(t0 - ms), status: "DONE", completedAt: new Date(t0 - ms) }));
    const full = (await s.api.get("/approvals?scope=all&limit=100")).body;
    assert.equal(full.requests.length, 9);
    assert.equal(full.nextCursor, null);
    const expected = full.requests.map((x) => x.id);

    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const r = await s.api.get(`/approvals?scope=all&limit=4${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.requests.length <= 4);
      seen.push(...r.body.requests.map((x) => x.id));
      cursor = r.body.nextCursor;
      pages++;
      assert.ok(pages <= 5);
    } while (cursor);
    assert.deepEqual(seen, expected, "不重不漏");
    assert.equal(pages, 3, "9 筆、每頁 4 筆 → 3 頁");
    assert.equal(new Set(seen).size, 9);
    assert.equal(expected[0], made[8].id, "最新的在最前面");

    // 剛好整頁：limit 等於總數時沒有下一頁
    assert.equal((await s.api.get("/approvals?scope=all&limit=9")).body.nextCursor, null);
    assert.notEqual((await s.api.get("/approvals?scope=all&limit=8")).body.nextCursor, null);
  } finally {
    await s.env.close();
  }
});

test("分頁：scope=open 的頁面只含進行中的請求；逾期的被標成 EXPIRED 並濾掉，nextCursor 仍以原始列為準", async () => {
  const s = await setup();
  try {
    const t0 = s.env.clock.ms();
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await insertRequest(s.env, s.c, { createdAt: new Date(t0 - (6 - i) * 1000), expiresAt: new Date(t0 + (i === 3 ? -1 : 600_000)) })).id);
    await insertRequest(s.env, s.c, { createdAt: new Date(t0 - 7000), status: "REJECTED" });
    const p1 = (await s.api.get("/approvals?limit=3")).body;
    assert.deepEqual(p1.requests.map((x) => x.id), [ids[5], ids[4]], "第 4 筆（ids[3]）已逾期，被濾掉；頁面比 limit 短");
    assert.ok(p1.nextCursor);
    const p2 = (await s.api.get(`/approvals?limit=3&before=${encodeURIComponent(p1.nextCursor)}`)).body;
    assert.deepEqual(p2.requests.map((x) => x.id), [ids[2], ids[1], ids[0]]);
    assert.equal(p2.nextCursor, null, "REJECTED 那一筆不在 open 範圍");
    // 逾期的請求在列表時被延遲式地標成 EXPIRED
    assert.equal((await s.env.payRepo.getPendingRequest(ids[3])).status, "EXPIRED");
  } finally {
    await s.env.close();
  }
});

test("macaroonId 篩選：UUID（大小寫不拘）、bytes32 雜湊、先前綁定的憑證都找得到對應的請求；其他的不會出現", async () => {
  const s = await setup();
  try {
    const uuid = crypto.randomUUID();
    const prev = crypto.randomUUID();
    const hash = "0x" + crypto.randomBytes(32).toString("hex");
    const t0 = s.env.clock.ms();
    const target = await insertRequest(s.env, s.c, { createdAt: new Date(t0 - 3000), status: "DONE", macaroonId: uuid, macaroonIdHash: hash, previousMacaroonIds: [prev] });
    await insertRequest(s.env, s.c, { createdAt: new Date(t0 - 2000), status: "DONE", macaroonId: crypto.randomUUID(), macaroonIdHash: "0x" + crypto.randomBytes(32).toString("hex") });
    await insertRequest(s.env, s.c, { createdAt: new Date(t0 - 1000), status: "DONE" });
    // 預設 scope=open 看不到已結束的；憑證頁要用 scope=all
    assert.equal((await s.api.get(`/approvals?macaroonId=${uuid}`)).body.requests.length, 0, "scope=open 時已結束的不在");
    for (const key of [uuid, uuid.toUpperCase(), hash, prev]) {
      const r = await s.api.get(`/approvals?scope=all&macaroonId=${key}`);
      assert.equal(r.status, 200, key);
      assert.deepEqual(r.body.requests.map((x) => x.id), [target.id], key);
      assert.equal(r.body.nextCursor, null);
    }
    assert.deepEqual((await s.api.get(`/approvals?scope=all&macaroonId=${crypto.randomUUID()}`)).body, { requests: [], nextCursor: null });
    // 與 limit、before 並用
    const r = await s.api.get(`/approvals?scope=all&macaroonId=${uuid}&limit=1`);
    assert.equal(r.body.requests.length, 1);
    assert.equal(r.body.nextCursor, null);
  } finally {
    await s.env.close();
  }
});

test("只看登入擁有者自己的資料：別人的請求不論用 macaroonId、游標或 scope 都看不到", async () => {
  const s = await setup();
  try {
    const uuid = crypto.randomUUID();
    const theirs = await insertRequest(s.env, s.o, { status: "DONE", macaroonId: uuid, macaroonIdHash: "0x" + crypto.randomBytes(32).toString("hex") });
    const mine = await insertRequest(s.env, s.c, { status: "DONE", createdAt: new Date(s.env.clock.ms() - 5000) });
    assert.deepEqual((await s.api.get(`/approvals?scope=all&macaroonId=${uuid}`)).body, { requests: [], nextCursor: null });
    assert.deepEqual((await s.api.get("/approvals?scope=all")).body.requests.map((x) => x.id), [mine.id]);
    assert.deepEqual((await s.oApi.get("/approvals?scope=all")).body.requests.map((x) => x.id), [theirs.id]);
    assert.equal((await s.oApi.get(`/approvals?scope=all&macaroonId=${uuid}`)).body.requests.length, 1);
    // 別人的游標只是一個位置，不會洩漏任何資料
    const cursor = Buffer.from(JSON.stringify([theirs.createdAt.getTime() + 1, theirs.id])).toString("base64url");
    const viaCursor = await s.api.get(`/approvals?scope=all&before=${cursor}`);
    assert.equal(viaCursor.status, 200);
    assert.ok(!JSON.stringify(viaCursor.body).includes(theirs.id));
    // 單一請求的讀取仍然對別人是 404（既有行為）
    assert.equal((await s.api.get(`/approvals/${theirs.id}`)).status, 404);
  } finally {
    await s.env.close();
  }
});

test("不合法的參數回 400（limit、before、macaroonId、重複的參數）；沒有登入回 401", async () => {
  const s = await setup();
  try {
    await insertRequest(s.env, s.c, { status: "DONE" });
    const bad = [
      "limit=0",
      "limit=101",
      "limit=-1",
      "limit=abc",
      "limit=1.5",
      "limit=1&limit=2",
      "before=not-a-cursor",
      "before=",
      `before=${Buffer.from("[1,2]").toString("base64url")}`,
      `before=${Buffer.from(JSON.stringify([-1, "abcdefghijklmnop"])).toString("base64url")}`,
      `before=${Buffer.from(JSON.stringify([1e20, "abcdefghijklmnop"])).toString("base64url")}`,
      `before=${"A".repeat(300)}`,
      "macaroonId=nope",
      "macaroonId=",
      `macaroonId=${crypto.randomUUID()}&macaroonId=${crypto.randomUUID()}`,
    ];
    for (const q of bad) {
      const r = await s.api.get(`/approvals?scope=all&${q}`);
      assert.equal(r.status, 400, `${q} → ${r.status} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, "BAD_INPUT");
    }
    const noAuth = await getJson(`${s.env.app.base}/console/approvals?scope=all`);
    assert.equal(noAuth.status, 401);
    // 邊界值是合法的
    assert.equal((await s.api.get("/approvals?scope=all&limit=1")).status, 200);
    assert.equal((await s.api.get("/approvals?scope=all&limit=100")).status, 200);
  } finally {
    await s.env.close();
  }
});
