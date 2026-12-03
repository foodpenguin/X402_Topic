// test/rate-limit.test.js
// IP 限流：記憶體限流器本身、用戶端 IP 的判定，以及 OAuth 註冊與 token 端點、SIWE 端點真的被限流。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryRateLimiter, clientIp, rateLimitKeyForIp } = require("../src/http/rateLimit");
const { startApp, registerClient, postForm, getJson } = require("./helpers");

test("固定視窗：超過上限被拒、回報剩餘秒數；視窗過後重新計算；各 key 獨立", () => {
  let now = 1_000_000;
  const l = createMemoryRateLimiter({ windowMs: 10_000, max: 3, now: () => now });
  for (let i = 0; i < 3; i++) assert.equal(l.check("a").allowed, true);
  const denied = l.check("a");
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterSeconds, 10);
  assert.equal(l.check("b").allowed, true, "別的 key 不受影響");
  now += 4_000;
  assert.equal(l.check("a").retryAfterSeconds, 6);
  now += 6_000;
  assert.equal(l.check("a").allowed, true, "視窗過後重新計算");
});

test("key 數量達上限時：記憶體不再成長，新的 key 照常放行（淘汰最舊的），不會把所有新來源擋在門外", () => {
  const now = 1_000_000;
  const l = createMemoryRateLimiter({ windowMs: 10_000, max: 5, now: () => now, maxKeys: 3 });
  for (const k of ["a", "b", "c"]) assert.equal(l.check(k).allowed, true);
  assert.equal(l.check("d").allowed, true, "新來源不被拒絕（舊行為：額滿後所有新 IP 一律 429，而且每次都整表掃描）");
  assert.equal(l.size(), 3, "追蹤的 key 數不超過上限");
  assert.equal(l.check("c").allowed, true, "較新的 key 仍在");
});

test("key 額滿時優先淘汰最舊的；重置的 key 移到最後，不會被誤當成最舊的", () => {
  let now = 1_000_000;
  const l = createMemoryRateLimiter({ windowMs: 10_000, max: 1, now: () => now, maxKeys: 2 });
  l.check("old");
  now += 1;
  l.check("mid");
  now += 1;
  l.check("new"); // 擠掉 old
  assert.equal(l.size(), 2);
  assert.equal(l.check("mid").allowed, false, "mid 還在、而且已用掉額度");
  assert.equal(l.check("old").allowed, true, "old 被淘汰，視為新來源");
  now += 20_000;
  assert.equal(l.check("mid").allowed, true); // 視窗過了，重置並移到最後
  assert.equal(l.size(), 2);
});

test("以 /64 分桶：IPv4 原樣、IPv4-mapped IPv6 還原成 IPv4、同一個 /64 內的位址同一桶、不同 /64 不同桶", () => {
  assert.equal(rateLimitKeyForIp("203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKeyForIp("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKeyForIp("::ffff:cb00:7109"), "203.0.113.9");
  assert.equal(rateLimitKeyForIp("2001:db8:1:2:3:4:5:6"), rateLimitKeyForIp("2001:DB8:1:2:ffff::1"));
  assert.equal(rateLimitKeyForIp("2001:db8:1:2::9"), rateLimitKeyForIp("2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd"));
  assert.notEqual(rateLimitKeyForIp("2001:db8:1:2::9"), rateLimitKeyForIp("2001:db8:1:3::9"));
  assert.equal(rateLimitKeyForIp("fe80::1%eth0"), rateLimitKeyForIp("fe80::2"));
  assert.equal(rateLimitKeyForIp("2001:db8::10.0.0.1"), rateLimitKeyForIp("2001:db8::1"));
});

test("clientIp：標頭不是合法的 IP 時退回對端位址（不讓任意字串當限流鍵）", () => {
  const req = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });
  assert.equal(clientIp(req("127.0.0.1", { "cf-connecting-ip": "not-an-ip" }), { clientIpHeader: "cf-connecting-ip" }), "127.0.0.1");
  assert.equal(clientIp(req("127.0.0.1", { "cf-connecting-ip": "2001:db8::1" }), { clientIpHeader: "cf-connecting-ip" }), "2001:db8::1");
});

test("同一個 IPv6 /64 內換位址不能繞過限流；別的 /64 與 IPv4 各自計算", async () => {
  const app = await startApp({ limiters: "config", env: { RATE_LIMIT_REGISTER_MAX: "2", CLIENT_IP_HEADER: "x-real-ip" } });
  try {
    const reg = (ip) =>
      fetch(`${app.base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": ip },
        body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" }),
      }).then((r) => r.status);
    assert.equal(await reg("2001:db8:aa:bb::1"), 201);
    assert.equal(await reg("2001:db8:aa:bb:1:2:3:4"), 201);
    assert.equal(await reg("2001:db8:aa:bb:dead:beef:0:1"), 429, "同一個 /64 共用額度");
    assert.equal(await reg("2001:db8:aa:bc::1"), 201, "別的 /64");
    assert.equal(await reg("198.51.100.7"), 201, "IPv4");
    assert.equal(await reg("::ffff:198.51.100.7"), 201, "IPv4-mapped 與 IPv4 共用額度（第 2 次）");
    assert.equal(await reg("198.51.100.7"), 429);
  } finally {
    await app.close();
  }
});

test("clientIp：預設用連線的對端位址；只有設定了標頭且連線來自本機時才採用標頭", () => {
  const req = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });
  assert.equal(clientIp(req("203.0.113.9", { "cf-connecting-ip": "1.2.3.4" }), { clientIpHeader: "cf-connecting-ip" }), "203.0.113.9", "非本機連線不信任標頭");
  assert.equal(clientIp(req("127.0.0.1", { "cf-connecting-ip": "1.2.3.4" }), { clientIpHeader: "" }), "127.0.0.1", "沒設定標頭名稱就不採用");
  assert.equal(clientIp(req("127.0.0.1", { "cf-connecting-ip": "1.2.3.4" }), { clientIpHeader: "cf-connecting-ip" }), "1.2.3.4");
  assert.equal(clientIp(req("::ffff:127.0.0.1", { "cf-connecting-ip": "1.2.3.4, 5.6.7.8" }), { clientIpHeader: "cf-connecting-ip" }), "1.2.3.4");
  assert.equal(clientIp(req("127.0.0.1", {}), { clientIpHeader: "cf-connecting-ip" }), "127.0.0.1", "標頭不存在時退回對端位址");
});

test("DCR 與 token 端點以 IP 限流：超過上限回 429 與 Retry-After", async () => {
  const app = await startApp({ limiters: "config", env: { RATE_LIMIT_REGISTER_MAX: "3", RATE_LIMIT_TOKEN_MAX: "2" } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await registerClient(app)).status, 201);
    const blocked = await registerClient(app);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, "too_many_requests");
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

    const tok = () => postForm(`${app.base}/oauth/token`, { grant_type: "authorization_code", client_id: "x", code: "y", code_verifier: "z" });
    assert.equal((await tok()).status, 400);
    assert.equal((await tok()).status, 400);
    assert.equal((await tok()).status, 429);
  } finally {
    await app.close();
  }
});

test("不同的來源 IP 各自計算（CLIENT_IP_HEADER）", async () => {
  const app = await startApp({ limiters: "config", env: { RATE_LIMIT_REGISTER_MAX: "1", CLIENT_IP_HEADER: "x-real-ip" } });
  try {
    const reg = (ip) =>
      fetch(`${app.base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": ip },
        body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" }),
      }).then((r) => r.status);
    assert.equal(await reg("198.51.100.1"), 201);
    assert.equal(await reg("198.51.100.1"), 429);
    assert.equal(await reg("198.51.100.2"), 201);
  } finally {
    await app.close();
  }
});

test("SIWE 的 nonce 與 verify 端點限流", async () => {
  const app = await startApp({ limiters: "config", env: { RATE_LIMIT_SIWE_MAX: "2" } });
  try {
    assert.equal((await getJson(`${app.base}/console/siwe/nonce`)).status, 200);
    assert.equal((await getJson(`${app.base}/console/siwe/nonce`)).status, 200);
    const third = await getJson(`${app.base}/console/siwe/nonce`);
    assert.equal(third.status, 429);
  } finally {
    await app.close();
  }
});
