// test/mandate-gateway-client.test.js
// Gateway 讀取委託與政策（src/payments/gateway.js 的 createGatewayReader：getMandates、getMandate、getPolicy）：
// 短快取（上限 30 秒）、只快取 200（錯誤與 404 不快取）、同一個網址並行只送一次、fresh 略過快取、URL 組法。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createGatewayReader } = require("../src/payments/gateway");

const H = "0x" + "ab".repeat(32);
const OWNER = "0x" + "12".repeat(20);

/** 可控的假 fetch：依序回應；記下每次請求的網址 */
function fakeFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const f = async (url) => {
    calls.push(String(url));
    const r = queue.length > 1 ? queue.shift() : queue[0];
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  };
  f.calls = calls;
  return f;
}
const clock = (start = 1_000_000) => {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
};

test("getMandates／getMandate／getPolicy 的網址與回傳；404 回 null", async () => {
  const f = fakeFetch([{ body: { mandates: [{ mandateHash: H }] } }]);
  const r = createGatewayReader({ gatewayUrl: "http://gw.local/v1/", fetch: f, cacheTtlMs: 0 });
  assert.deepEqual(await r.getMandates(OWNER), [{ mandateHash: H }]);
  assert.equal(f.calls[0], `http://gw.local/v1/mandates?owner=${OWNER}`);
  const g = fakeFetch([{ body: { mandateHash: H, registered: true } }]);
  const r2 = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: g, cacheTtlMs: 0 });
  assert.equal((await r2.getMandate(H.toUpperCase().replace("0X", "0x"))).registered, true);
  assert.equal(g.calls[0], `http://gw.local/v1/mandates/${H}`, "雜湊轉小寫");
  assert.equal((await r2.getPolicy(H)).registered, true);
  assert.equal(g.calls[1], `http://gw.local/v1/policies/${H}`);
  const nf = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: fakeFetch([{ status: 404, body: { error: "not_found" } }]), cacheTtlMs: 0 });
  assert.equal(await nf.getMandate(H), null);
  assert.equal(await nf.getPolicy(H), null);
  const empty = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: fakeFetch([{ body: {} }]), cacheTtlMs: 0 });
  assert.deepEqual(await empty.getMandates(OWNER), []);
});

test("快取：TTL 內只讀一次、過了 TTL 重讀；不同網址各自快取；fresh 略過快取；clearCache 清空", async () => {
  const c = clock();
  const f = fakeFetch([{ body: { mandates: [1] } }, { body: { mandates: [2] } }, { body: { mandates: [3] } }, { body: { mandates: [4] } }]);
  const r = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: f, cacheTtlMs: 5000, now: c.now });
  assert.deepEqual(await r.getMandates(OWNER), [1]);
  c.advance(4999);
  assert.deepEqual(await r.getMandates(OWNER), [1], "TTL 內：快取");
  assert.equal(f.calls.length, 1);
  c.advance(1);
  assert.deepEqual(await r.getMandates(OWNER), [2], "到期：重讀");
  assert.deepEqual(await r.getMandates(OWNER, { fresh: true }), [3], "fresh：略過快取");
  assert.deepEqual(await r.getMandates(OWNER), [3], "fresh 的結果也更新了快取");
  r.clearCache();
  assert.deepEqual(await r.getMandates(OWNER), [4]);
  assert.equal(f.calls.length, 4);
});

test("快取上限 30 秒：設定更大也夾到 30 秒；0 表示不快取", async () => {
  const c = clock();
  const f = fakeFetch([{ body: { mandates: [1] } }, { body: { mandates: [2] } }]);
  const r = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: f, cacheTtlMs: 600_000, now: c.now });
  await r.getMandates(OWNER);
  c.advance(29_999);
  await r.getMandates(OWNER);
  assert.equal(f.calls.length, 1);
  c.advance(1);
  assert.deepEqual(await r.getMandates(OWNER), [2], "30 秒就過期");
  const g = fakeFetch([{ body: { mandates: [1] } }, { body: { mandates: [2] } }]);
  const none = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: g, cacheTtlMs: 0, now: c.now });
  await none.getMandates(OWNER);
  await none.getMandates(OWNER);
  assert.equal(g.calls.length, 2);
});

test("錯誤不快取：5xx、網路錯誤、404 之後的下一次讀取重新打 Gateway；錯誤帶 status 與 Gateway 的 error", async () => {
  const c = clock();
  const f = fakeFetch([{ status: 503, body: { error: "chain_unavailable" } }, new Error("fetch failed"), { status: 404, body: { error: "not_found" } }, { body: { mandateHash: H, registered: true } }]);
  const r = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: f, cacheTtlMs: 30_000, now: c.now });
  await assert.rejects(r.getMandate(H), (e) => e.code === "gateway_error" && e.status === 503 && e.gatewayError === "chain_unavailable");
  await assert.rejects(r.getMandate(H), /fetch failed/);
  assert.equal(await r.getMandate(H), null, "404 → null");
  assert.equal((await r.getMandate(H)).registered, true, "404 沒有被快取：之後 Gateway 有了就讀得到");
  assert.equal((await r.getMandate(H)).registered, true);
  assert.equal(f.calls.length, 4, "成功的那次之後才快取");
});

test("同一個網址同時多個請求只送一次（single-flight）；不同網址各送各的", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const calls = [];
  const f = async (url) => {
    calls.push(String(url));
    await gate;
    return new Response(JSON.stringify({ mandates: [] }), { status: 200 });
  };
  const r = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: f, cacheTtlMs: 0 });
  const a = [r.getMandates(OWNER), r.getMandates(OWNER), r.getMandates(OWNER), r.getMandates("0x" + "34".repeat(20))];
  await new Promise((x) => setTimeout(x, 20));
  release();
  await Promise.all(a);
  assert.equal(calls.length, 2);
});

test("findTicketStatus 仍可用（既有行為不變）", async () => {
  const f = fakeFetch([{ body: { data: [{ macaroonId: "u-1", macaroonIdHash: "0x1" }], pagination: { totalPages: 1 } } }]);
  const r = createGatewayReader({ gatewayUrl: "http://gw.local/v1", fetch: f });
  assert.equal(await r.findTicketStatus(OWNER, "u-1", ["CANCELLED"]), "CANCELLED");
  assert.equal(await r.findTicketStatus(OWNER, "u-2", ["CANCELLED"]), null);
});
