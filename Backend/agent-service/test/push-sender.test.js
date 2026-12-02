// test/push-sender.test.js
// 推播端點白名單、空 body 的請求格式、狀態碼分類、SSRF 防線。全部離線：
// 只連本機 127.0.0.1 的假推播伺服器（經 testOnly 放行），白名單仍用真實的主機名稱（fcm.googleapis.com 等，DNS 以假的 lookup 指到本機）。

"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { createVapid, generateVapidKeyPair, parseAuthorizationHeader, verifyVapidJwt } = require("../src/push/vapid");
const { createPushSender } = require("../src/push/sender");
const { DEFAULT_ALLOWED_HOSTS, EndpointError, hostMatches, validatePushEndpoint } = require("../src/push/endpoint");

// ── 端點白名單 ──────────────────────────────────────────────

test("白名單：已知推播服務的端點可通過", () => {
  const ok = [
    "https://fcm.googleapis.com/fcm/send/abc:def-ghi_JKL",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://web.push.apple.com/QGwxyz",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
    "https://FCM.GoogleAPIs.com./fcm/send/x",
  ];
  for (const e of ok) assert.doesNotThrow(() => validatePushEndpoint(e), e);
});

test("白名單：拒絕 http、非白名單主機、帳密、非 443 埠、fragment、過長與非字串", () => {
  const bad = [
    ["http://fcm.googleapis.com/fcm/send/x", "protocol_not_allowed"],
    ["ftp://fcm.googleapis.com/x", "protocol_not_allowed"],
    ["https://evil.example.com/fcm/send/x", "host_not_allowed"],
    ["https://fcm.googleapis.com.evil.com/x", "host_not_allowed"],
    ["https://evilfcm.googleapis.com/x", "host_not_allowed"],
    ["https://push.apple.com/x", "host_not_allowed"], // *.push.apple.com 不含 suffix 本身
    ["https://notpush.apple.com/x", "host_not_allowed"],
    ["https://web.push.apple.com.attacker.net/x", "host_not_allowed"],
    ["https://notify.windows.com/x", "host_not_allowed"],
    ["https://127.0.0.1/x", "host_not_allowed"],
    ["https://localhost/x", "host_not_allowed"],
    ["https://[::1]/x", "host_not_allowed"],
    ["https://169.254.169.254/latest/meta-data", "host_not_allowed"],
    ["https://user:pw@fcm.googleapis.com/x", "credentials_not_allowed"],
    ["https://fcm.googleapis.com@evil.com/x", "credentials_not_allowed"],
    ["https://fcm.googleapis.com:8443/x", "port_not_allowed"],
    ["https://fcm.googleapis.com/x#frag", "invalid_url"],
    ["not a url", "invalid_url"],
    [`https://fcm.googleapis.com/${"a".repeat(2100)}`, "invalid_url"],
    ["", "invalid_url"],
    [undefined, "invalid_url"],
    [123, "invalid_url"],
  ];
  for (const [e, code] of bad) {
    assert.throws(() => validatePushEndpoint(e), (err) => err instanceof EndpointError && err.code === code, `${String(e).slice(0, 60)} → ${code}`);
  }
});

test("白名單樣式：*.suffix 需要至少一個前置標籤；追加的主機只在明確設定時生效", () => {
  assert.equal(hostMatches("a.push.apple.com", ["*.push.apple.com"]), true);
  assert.equal(hostMatches("push.apple.com", ["*.push.apple.com"]), false);
  assert.equal(hostMatches("x.y.push.apple.com", ["*.push.apple.com"]), true);
  assert.throws(() => validatePushEndpoint("https://push.example-extra.net/x"));
  assert.doesNotThrow(() => validatePushEndpoint("https://push.example-extra.net/x", { allowedHosts: [...DEFAULT_ALLOWED_HOSTS, "push.example-extra.net"] }));
  assert.ok(!DEFAULT_ALLOWED_HOSTS.includes("android.googleapis.com"), "舊版 GCM 端點不在預設白名單");
});

// ── 假推播伺服器 ────────────────────────────────────────────

const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    const m = /^\/status\/(\d+)/.exec(req.url);
    if (req.url.startsWith("/redirect")) {
      res.writeHead(302, { location: "http://127.0.0.1:1/" });
      return res.end();
    }
    const status = m ? Number(m[1]) : 201;
    res.writeHead(status, status === 429 ? { "retry-after": "30" } : {});
    res.end(status >= 400 ? JSON.stringify({ reason: "test" }) : undefined);
  });
});
let port = 0;
const ready = new Promise((resolve) =>
  server.listen(0, "127.0.0.1", () => {
    port = server.address().port;
    resolve();
  })
);
after(() => new Promise((r) => server.close(r)));

const loopbackLookup = async () => [{ address: "127.0.0.1", family: 4 }];

async function makeSender(extra = {}) {
  await ready;
  const { privateKey, publicKey } = generateVapidKeyPair();
  const vapid = createVapid({ privateKey, subject: "mailto:ops@example.com" });
  const sender = createPushSender({
    vapid,
    ttlSeconds: 900,
    testOnly: { allowHttp: true, allowedPorts: [port], lookup: loopbackLookup, allowAddresses: ["127.0.0.1"] },
    ...extra,
  });
  return { sender, publicKey };
}
const ep = (host, p = "/fcm/send/abc") => `http://${host}:${port}${p}`;

test("空 body 的請求：POST、TTL、Urgency、Topic、VAPID Authorization，沒有 body 也沒有 Content-Encoding", async () => {
  const { sender, publicKey } = await makeSender();
  received.length = 0;
  const r = await sender.send({ endpoint: ep("fcm.googleapis.com") });
  assert.deepEqual(r, { outcome: "delivered", status: 201 });
  assert.equal(received.length, 1);
  const q = received[0];
  assert.equal(q.method, "POST");
  assert.equal(q.url, "/fcm/send/abc");
  assert.equal(q.body.length, 0, "沒有 payload");
  assert.equal(q.headers["content-length"], "0");
  assert.equal(q.headers["content-encoding"], undefined);
  assert.equal(q.headers["content-type"], undefined);
  assert.equal(q.headers.ttl, "900");
  assert.equal(q.headers.urgency, "high");
  assert.equal(q.headers.topic, "pending");
  assert.equal(q.headers.host, `fcm.googleapis.com:${port}`);
  const auth = parseAuthorizationHeader(q.headers.authorization);
  assert.ok(auth, "Authorization 要是 vapid t=..., k=...");
  assert.equal(auth.publicKey, publicKey);
  const { payload } = verifyVapidJwt(auth.jwt, auth.publicKey, { audience: `http://fcm.googleapis.com:${port}` });
  assert.equal(payload.sub, "mailto:ops@example.com");
  assert.ok(payload.exp - Date.now() / 1000 <= 24 * 3600);
});

test("狀態碼分類：2xx 成功；404／410 失效；429／5xx 暫時性；其他 4xx 被拒絕", async () => {
  const { sender } = await makeSender();
  const cases = [
    [201, { outcome: "delivered", status: 201 }],
    [200, { outcome: "delivered", status: 200 }],
    [404, { outcome: "gone", status: 404 }],
    [410, { outcome: "gone", status: 410 }],
    [429, { outcome: "retryable", status: 429, retryAfterSeconds: 30 }],
    [500, { outcome: "retryable", status: 500 }],
    [503, { outcome: "retryable", status: 503 }],
    [400, { outcome: "rejected", status: 400 }],
    [403, { outcome: "rejected", status: 403 }],
    [413, { outcome: "rejected", status: 413 }],
  ];
  for (const [status, expected] of cases) {
    assert.deepEqual(await sender.send({ endpoint: ep("updates.push.services.mozilla.com", `/status/${status}`) }), expected, String(status));
  }
});

test("非白名單主機：不連線（假伺服器沒收到任何請求）", async () => {
  const { sender } = await makeSender();
  received.length = 0;
  for (const host of ["evil.example.com", "fcm.googleapis.com.evil.com", "127.0.0.1", "localhost"]) {
    const r = await sender.send({ endpoint: ep(host) });
    assert.deepEqual(r, { outcome: "rejected", code: "host_not_allowed" }, host);
  }
  assert.equal(received.length, 0);
});

test("http 在正式設定下被拒絕（沒有 testOnly 時只收 https）", async () => {
  const { privateKey } = generateVapidKeyPair();
  let called = 0;
  const sender = createPushSender({ vapid: createVapid({ privateKey, subject: "mailto:ops@example.com" }), fetch: async () => (called++, new Response(null, { status: 201 })) });
  assert.deepEqual(await sender.send({ endpoint: "http://fcm.googleapis.com/fcm/send/x" }), { outcome: "rejected", code: "protocol_not_allowed" });
  assert.deepEqual(await sender.send({ endpoint: "https://evil.example.com/x" }), { outcome: "rejected", code: "host_not_allowed" });
  assert.equal(called, 0);
  // https 的白名單主機會走到 fetch（這裡用假的 fetch 確認不帶 body）
  let seen;
  const s2 = createPushSender({
    vapid: createVapid({ privateKey, subject: "mailto:ops@example.com" }),
    fetch: async (url, init) => ((seen = { url, init }), new Response(null, { status: 201 })),
  });
  assert.equal((await s2.send({ endpoint: "https://web.push.apple.com/abc" })).outcome, "delivered");
  assert.equal(seen.init.body, undefined);
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.redirect, "error");
  const jwt = parseAuthorizationHeader(seen.init.headers.Authorization).jwt;
  assert.equal(JSON.parse(Buffer.from(jwt.split(".")[1], "base64url")).aud, "https://web.push.apple.com", "aud 是推播服務的 origin");
});

test("白名單主機但解析到私有或 loopback 位址：被 SSRF 防線擋下，不連線", async () => {
  await ready;
  const { privateKey } = generateVapidKeyPair();
  const vapid = createVapid({ privateKey, subject: "mailto:ops@example.com" });
  received.length = 0;
  // 沒有 allowAddresses：127.0.0.1 不被放行
  for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "::1", "::ffff:127.0.0.1"]) {
    const sender = createPushSender({
      vapid,
      testOnly: { allowHttp: true, allowedPorts: [port], lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] },
    });
    assert.deepEqual(await sender.send({ endpoint: ep("fcm.googleapis.com") }), { outcome: "rejected", code: "ssrf_blocked" }, address);
  }
  // 答案中只要有一個位址是私有的就整個拒絕
  const mixed = createPushSender({
    vapid,
    testOnly: {
      allowHttp: true,
      allowedPorts: [port],
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.1.2.3", family: 4 },
      ],
    },
  });
  assert.equal((await mixed.send({ endpoint: ep("fcm.googleapis.com") })).code, "ssrf_blocked");
  assert.equal(received.length, 0);
});

test("重新導向不被跟隨（視為被拒絕）；連不上是暫時性失敗", async () => {
  const { sender } = await makeSender();
  assert.deepEqual(await sender.send({ endpoint: ep("fcm.googleapis.com", "/redirect") }), { outcome: "rejected", code: "redirect_blocked" });
  // 另一個沒有人在聽的埠
  const closed = await new Promise((resolve) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const { privateKey } = generateVapidKeyPair();
  const s2 = createPushSender({
    vapid: createVapid({ privateKey, subject: "mailto:ops@example.com" }),
    testOnly: { allowHttp: true, allowedPorts: [closed], lookup: loopbackLookup, allowAddresses: ["127.0.0.1"] },
  });
  const r = await s2.send({ endpoint: `http://fcm.googleapis.com:${closed}/x` });
  assert.equal(r.outcome, "retryable");
  assert.equal(r.code, "connection_failed");
});

test("testOnly 在 NODE_ENV=production 時拒絕設定", () => {
  const { privateKey } = generateVapidKeyPair();
  const vapid = createVapid({ privateKey, subject: "mailto:ops@example.com" });
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => createPushSender({ vapid, testOnly: { allowHttp: true } }), /production/);
    assert.doesNotThrow(() => createPushSender({ vapid }));
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prev;
  }
});
