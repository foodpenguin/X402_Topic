// test/allowlist-routes.test.js
// /console/allowlist：Bearer 驗證、CORS、新增（位址與網址）、列表、更新暱稱、刪除、擁有者隔離、輸入驗證、上限與限流。
// 全部離線，記憶體 repository 與記憶體白名單儲存；沒有付款層（只有身分層也要能用）。

"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

const { startApp, siweLogin, getJson, postJson, authHeader, looseLimiters } = require("./helpers");
const { createMemoryRateLimiter } = require("../src/http/rateLimit");

const closers = [];
after(async () => {
  for (const c of closers) await c();
});

async function setup(opts = {}) {
  const app = await startApp(opts);
  closers.push(app.close);
  const base = `${app.base}/console/allowlist`;
  const login = async (wallet) => {
    const s = await siweLogin(app, wallet);
    assert.equal(s.status, 200);
    const h = authHeader(s.token);
    return { ...s, h, get: () => getJson(base, { headers: h }), add: (body) => postJson(base, body, h), del: (id) => postJson(`${base}/${encodeURIComponent(id)}/delete`, {}, h) };
  };
  return { app, base, login };
}

const CHECKSUM = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";

test("沒有或無效的 Bearer：三個端點都回 401", async () => {
  const { base } = await setup();
  for (const [method, path] of [["GET", ""], ["POST", ""], ["POST", "/someid/delete"]]) {
    for (const headers of [{}, { authorization: "Bearer x402s_notatoken" }, { authorization: "Basic abc" }]) {
      const res = await getJson(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "POST" ? { body: "{}" } : {}) });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal(res.body.error, "unauthorized");
      assert.match(res.headers.get("www-authenticate") || "", /^Bearer/);
    }
  }
});

test("CORS：只允許主控台 origin；預檢 204；回應 no-store", async () => {
  const { app, base, login } = await setup();
  const origin = app.config.consoleOrigin;
  const ok = await fetch(`${base}/x/delete`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), origin);
  assert.equal(ok.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
  const other = await fetch(base, { method: "OPTIONS", headers: { origin: "https://evil.example.com" } });
  assert.equal(other.status, 204);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  const me = await login();
  const res = await fetch(base, { headers: { ...me.h, origin } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("access-control-allow-origin"), origin);
});

test("登入後列表是空的；登出後的 Bearer 立即失效", async () => {
  const { app, login } = await setup();
  const me = await login();
  const res = await me.get();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { entries: [] });
  await postJson(`${app.base}/console/logout`, {}, me.h);
  assert.equal((await me.get()).status, 401);
});

test("新增位址：存成 EIP-55 校驗和；回 201 與 Entry 形狀；重複新增是 200 並更新暱稱", async () => {
  const { app, login } = await setup();
  const me = await login();
  const r1 = await me.add({ kind: "address", value: CHECKSUM.toLowerCase(), label: "  店家 A  " });
  assert.equal(r1.status, 201);
  assert.equal(r1.body.created, true);
  assert.deepEqual(Object.keys(r1.body.entry).sort(), ["createdAt", "id", "kind", "label", "value"]);
  assert.equal(r1.body.entry.kind, "address");
  assert.equal(r1.body.entry.value, CHECKSUM);
  assert.equal(r1.body.entry.label, "店家 A");
  assert.match(r1.body.entry.id, /^[A-Za-z0-9_-]{22}$/, "16 位元組 base64url");
  assert.equal(new Date(r1.body.entry.createdAt).toISOString(), r1.body.entry.createdAt);
  assert.equal(r1.body.entry.createdAt, app.clock.now().toISOString());
  // 同一個位址換大小寫寫法：同一筆，更新暱稱
  const r2 = await me.add({ kind: "address", value: CHECKSUM, label: "改名" });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.created, false);
  assert.equal(r2.body.entry.id, r1.body.entry.id);
  assert.equal(r2.body.entry.label, "改名");
  assert.equal(r2.body.entry.createdAt, r1.body.entry.createdAt);
  // 沒帶 label：暱稱被清成空字串
  const r3 = await me.add({ kind: "address", value: CHECKSUM });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.entry.label, "");
  assert.equal((await me.get()).body.entries.length, 1);
});

test("新增網址：存成 host；不同寫法同一個主機是同一筆；列表依建立時間由舊到新", async () => {
  const { app, login } = await setup();
  const me = await login();
  const inputs = ["https://API.Example.com/v1/x?y=1", "other.example.com:8443", "http://third.example.com"];
  const created = [];
  for (const value of inputs) {
    app.clock.advance(1000);
    const r = await me.add({ kind: "url", value, label: value.length > 32 ? "" : value });
    assert.equal(r.status, 201, value);
    created.push(r.body.entry);
  }
  assert.deepEqual(created.map((e) => e.value), ["api.example.com", "other.example.com:8443", "third.example.com"]);
  const again = await me.add({ kind: "url", value: "api.example.com:443", label: "API" });
  assert.equal(again.status, 200);
  assert.equal(again.body.entry.id, created[0].id);
  const list = (await me.get()).body.entries;
  assert.deepEqual(list.map((e) => e.value), ["api.example.com", "other.example.com:8443", "third.example.com"]);
  assert.equal(list[0].label, "API");
  assert.ok(list[0].createdAt < list[1].createdAt && list[1].createdAt < list[2].createdAt);
});

test("刪除：200 { ok, removed }；再刪一次與不存在的 id 回 404", async () => {
  const { login } = await setup();
  const me = await login();
  const { body } = await me.add({ kind: "url", value: "api.example.com" });
  const del = await me.del(body.entry.id);
  assert.equal(del.status, 200);
  assert.deepEqual(del.body, { ok: true, removed: true });
  assert.deepEqual((await me.get()).body, { entries: [] });
  const again = await me.del(body.entry.id);
  assert.equal(again.status, 404);
  assert.equal(again.body.error, "not_found");
  assert.equal(typeof again.body.error_description, "string");
  assert.equal((await me.del("nope")).status, 404);
});

test("擁有者隔離：看不到、刪不掉別人的；別人的 id 與不存在的 id 回應相同；兩邊可以有相同的值", async () => {
  const { login } = await setup();
  const alice = await login(ethers.Wallet.createRandom());
  const bob = await login(ethers.Wallet.createRandom());
  const a = await alice.add({ kind: "url", value: "shared.example.com", label: "alice" });
  const b = await bob.add({ kind: "url", value: "shared.example.com", label: "bob" });
  assert.equal(b.status, 201, "別人的同一個值不算重複");
  assert.notEqual(a.body.entry.id, b.body.entry.id);
  assert.deepEqual((await alice.get()).body.entries.map((e) => e.label), ["alice"]);
  assert.deepEqual((await bob.get()).body.entries.map((e) => e.label), ["bob"]);
  const steal = await bob.del(a.body.entry.id);
  const missing = await bob.del("missing-id");
  assert.equal(steal.status, 404);
  assert.deepEqual(steal.body, missing.body);
  assert.equal((await alice.get()).body.entries.length, 1, "沒被刪掉");
  // body 不能指定擁有者
  const spoof = await bob.add({ kind: "url", value: "spoof.example.com", ownerAddress: alice.address });
  assert.equal(spoof.status, 201);
  assert.deepEqual((await alice.get()).body.entries.map((e) => e.value), ["shared.example.com"]);
});

test("輸入驗證：不合法一律 400 invalid_request（繁體中文說明），而且沒有寫入", async () => {
  const { login } = await setup();
  const me = await login();
  const flipped = CHECKSUM.replace(/[a-fA-F]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  const cases = [
    {},
    { kind: "address" },
    { kind: "host", value: "api.example.com" },
    { kind: 1, value: "api.example.com" },
    { kind: "address", value: flipped },
    { kind: "address", value: CHECKSUM.slice(0, -1) },
    { kind: "address", value: 42 },
    { kind: "address", value: "api.example.com" },
    { kind: "url", value: "" },
    { kind: "url", value: "ftp://api.example.com" },
    { kind: "url", value: "https://user:pw@api.example.com" },
    { kind: "url", value: "api example.com" },
    { kind: "url", value: "https://" },
    { kind: "url", value: `https://api.example.com/${"a".repeat(2100)}` },
    { kind: "url", value: ["api.example.com"] },
    { kind: "url", value: "api.example.com", label: "x".repeat(33) },
    { kind: "url", value: "api.example.com", label: 42 },
    { kind: "address", value: CHECKSUM, label: "x".repeat(33) },
  ];
  for (const body of cases) {
    const res = await me.add(body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(res.body.error, "invalid_request");
    assert.match(res.body.error_description, /[一-鿿]/);
  }
  assert.deepEqual((await me.get()).body, { entries: [] });
});

test("body 不是 JSON 物件：400；不是合法 JSON：400；太大：413", async () => {
  const { base, login } = await setup();
  const me = await login();
  const post = (body) => getJson(base, { method: "POST", headers: { "content-type": "application/json", ...me.h }, body });
  assert.equal((await post("{bad json")).status, 400);
  assert.equal((await post("[]")).status, 400);
  assert.equal((await post("123")).status, 400);
  assert.equal((await post(JSON.stringify({ kind: "url", value: "a.example.com", pad: "x".repeat(20_000) }))).status, 413);
  // 沒有 body：400（不是 500）
  const noBody = await getJson(base, { method: "POST", headers: me.h });
  assert.equal(noBody.status, 400);
  assert.deepEqual((await me.get()).body, { entries: [] });
});

test("上限：每個擁有者最多 maxPerOwner 筆，新的第 N+1 筆回 409 allowlist_full；更新與刪除後再新增不受影響", async () => {
  const { login } = await setup({ allowlistMaxPerOwner: 3 });
  const me = await login(ethers.Wallet.createRandom());
  const other = await login(ethers.Wallet.createRandom());
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await me.add({ kind: "url", value: `h${i}.example.com` })).body.entry.id);
  const full = await me.add({ kind: "url", value: "h3.example.com" });
  assert.equal(full.status, 409);
  assert.equal(full.body.error, "allowlist_full");
  assert.equal(typeof full.body.error_description, "string");
  assert.equal((await me.get()).body.entries.length, 3);
  assert.equal((await me.add({ kind: "url", value: "h0.example.com", label: "改" })).status, 200, "已存在的只是更新");
  assert.equal((await other.add({ kind: "url", value: "h3.example.com" })).status, 201, "別的擁有者不受影響");
  assert.equal((await me.del(ids[0])).status, 200);
  assert.equal((await me.add({ kind: "url", value: "h3.example.com" })).status, 201);
});

test("預設上限是 200 筆", async () => {
  const { app, login } = await setup();
  const me = await login();
  // 直接寫進儲存，避免打 200 次 HTTP
  for (let i = 0; i < 200; i++) await app.allowlistStore.upsert({ ownerAddress: me.address, kind: "url", value: `h${i}.example.com`, label: "" }, { maxPerOwner: 200 });
  const res = await me.add({ kind: "url", value: "one-more.example.com" });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "allowlist_full");
  assert.equal((await me.add({ kind: "url", value: "h5.example.com", label: "仍可更新" })).status, 200);
  assert.equal((await me.get()).body.entries.length, 200);
});

test("限流：每個擁有者共用 approvals 限流器（鍵 allowlist:<owner>），超過回 429 與 Retry-After；另一個擁有者不受影響", async () => {
  // 登入本身走 siwe 限流器，不計入 approvals
  const limiters = { ...looseLimiters(), approvals: createMemoryRateLimiter({ windowMs: 60_000, max: 3 }) };
  const { base, login } = await setup({ limiters });
  const alice = await login(ethers.Wallet.createRandom());
  const bob = await login(ethers.Wallet.createRandom());
  assert.equal((await alice.get()).status, 200);
  assert.equal((await alice.add({ kind: "url", value: "a.example.com" })).status, 201);
  assert.equal((await alice.get()).status, 200);
  const limited = await alice.get();
  assert.equal(limited.status, 429);
  assert.deepEqual(limited.body, { error: "too_many_requests", error_description: "請求過於頻繁，請稍後再試" });
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal((await alice.del("x")).status, 429);
  assert.equal((await bob.get()).status, 200);
  // 未驗證的請求先被 401 擋下，不消耗額度
  assert.equal((await getJson(base)).status, 401);
});
