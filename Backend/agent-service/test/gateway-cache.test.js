// test/gateway-cache.test.js
// 代理服務對 Gateway 的讀取（規劃 §5）：快取（以完整網址為鍵，含擁有者位址）、single-flight、不快取錯誤與寫入、
// 並行數上限；以及「憑證是否已被取消」的專用讀取。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createCachedGatewayFetch, createGatewayReader } = require("../src/payments/gateway");

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);

/** 假的底層 fetch：記錄每次呼叫，回應可以控制 */
function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    const r = await handler(String(url), init, calls.length);
    return new Response(r.body === undefined ? "{}" : r.body, { status: r.status || 200, headers: { "content-type": "application/json" } });
  };
  f.calls = calls;
  return f;
}

test("餘額與 /meta 快取：TTL 內不再打 Gateway；不同擁有者各自快取；過期後重讀", async () => {
  let t = 1_000_000;
  const base = fakeFetch((url) => ({ body: JSON.stringify({ url }) }));
  const f = createCachedGatewayFetch({ fetch: base, now: () => t, ttl: { meta: 60_000, balance: 5_000 } });
  const bal = (a) => `http://127.0.0.1:3001/v1/user/${a}/balance`;
  assert.deepEqual(await (await f(bal(A))).json(), { url: bal(A) });
  await f(bal(A));
  await f(bal(A));
  await f(bal(B));
  assert.equal(base.calls.length, 2, "兩個擁有者各讀一次");
  t += 4_999;
  await f(bal(A));
  assert.equal(base.calls.length, 2);
  t += 2;
  await f(bal(A));
  assert.equal(base.calls.length, 3, "超過 5 秒重讀");
  // /meta：60 秒
  await f("http://127.0.0.1:3001/v1/meta");
  t += 30_000;
  await f("http://127.0.0.1:3001/v1/meta");
  assert.equal(base.calls.length, 4);
  t += 31_000;
  await f("http://127.0.0.1:3001/v1/meta");
  assert.equal(base.calls.length, 5);
  assert.deepEqual(f.stats(), { hits: 4, misses: 5, coalesced: 0, upstream: 5, entries: 3 });
});

test("single-flight：同一個網址同時多個請求只送一次；錯誤不快取", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let n = 0;
  const base = fakeFetch(async () => {
    n++;
    if (n === 1) await gate;
    return n === 1 ? { status: 503, body: "{}" } : { body: '{"ok":true}' };
  });
  const f = createCachedGatewayFetch({ fetch: base });
  const url = `http://127.0.0.1:3001/v1/user/${A}/balance`;
  const ps = [f(url), f(url), f(url), f(url)];
  release();
  const rs = await Promise.all(ps);
  assert.equal(base.calls.length, 1);
  assert.ok(rs.every((r) => r.status === 503), "同時進行的共用同一個結果");
  assert.equal(f.stats().coalesced, 3);
  // 503 沒有被快取：下一次重新讀
  const again = await f(url);
  assert.equal(again.status, 200);
  assert.equal(base.calls.length, 2);
  assert.deepEqual(await again.json(), { ok: true });
  // 之後 200 被快取
  await f(url);
  assert.equal(base.calls.length, 2);
});

test("寫入與未列入快取的路徑直接轉送；Response 每次都是新的（可重複讀取內容）", async () => {
  const base = fakeFetch((url, init) => ({ body: JSON.stringify({ m: init.method || "GET" }) }));
  const f = createCachedGatewayFetch({ fetch: base });
  await f("http://g/v1/auth/macaroon", { method: "POST", body: "{}" });
  await f("http://g/v1/auth/macaroon", { method: "POST", body: "{}" });
  await f(`http://g/v1/user/${A}/macaroons?status=CANCELLED`);
  await f(`http://g/v1/user/${A}/macaroons?status=CANCELLED`);
  assert.equal(base.calls.length, 4);
  const a = await f(`http://g/v1/user/${A}/balance`);
  const b = await f(`http://g/v1/user/${A}/balance`);
  assert.deepEqual(await a.json(), await b.json());
  f.invalidate(A);
  await f(`http://g/v1/user/${A}/balance`);
  assert.equal(base.calls.length, 6, "invalidate 之後重讀");
});

test("並行在途的請求有上限；快取筆數有上限（最舊的先丟）", async () => {
  let active = 0;
  let max = 0;
  const base = fakeFetch(async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    return { body: "{}" };
  });
  const f = createCachedGatewayFetch({ fetch: base, maxInFlight: 3, maxEntries: 4 });
  await Promise.all(Array.from({ length: 12 }, (_, i) => f(`http://g/v1/user/0x${String(i).padStart(40, "0")}/balance`)));
  assert.equal(max, 3);
  assert.equal(f.stats().entries, 4);
});

test("GatewayReader.findTicketStatus：在指定狀態的清單裡找憑證（UUID 或雜湊），逐頁讀；Gateway 錯誤會拋出", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const base = fakeFetch((url) => {
    const u = new URL(url);
    const status = u.searchParams.get("status");
    const page = Number(u.searchParams.get("page"));
    if (status === "BOOM") return { status: 500 };
    const rows = status === "CANCELLED" && page === 2 ? [{ macaroonId: id.toUpperCase(), macaroonIdHash: "0xhash" }] : [{ macaroonId: "other", macaroonIdHash: "0xother" }];
    return { body: JSON.stringify({ data: rows, pagination: { page, pageSize: 100, totalItems: 101, totalPages: 2 } }) };
  });
  const r = createGatewayReader({ gatewayUrl: "http://g/v1/", fetch: base });
  assert.equal(await r.findTicketStatus(A, id, ["CANCELLED"]), "CANCELLED", "第二頁才找到、大小寫不影響");
  assert.equal(await r.findTicketStatus(A, id, ["LOCKED"]), null);
  assert.equal(await r.findTicketStatus(A, "0xhash", ["CANCELLED"]), "CANCELLED", "也可以用雜湊找");
  await assert.rejects(r.findTicketStatus(A, id, ["BOOM"]), (e) => e.code === "gateway_error" && e.status === 500);
  assert.ok(base.calls.every((c) => c.url.startsWith(`http://g/v1/user/${A}/macaroons?status=`)));
});
