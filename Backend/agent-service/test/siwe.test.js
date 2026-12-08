// test/siwe.test.js
// SIWE（EIP-4361）：嚴格解析與主控台登入的正反例。
// 正例：domain、uri、chainId、nonce、時間都正確的訊息登入成功並取得 Bearer。
// 反例：domain 不符、uri 不符、nonce 重用、nonce 未發出、nonce 過期、訊息過期、issued-at 在未來、chainId 不符、
//       簽名者不符、版本不是 1、位址不是校驗和、多餘的行、簽名格式錯誤。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { parseSiweMessage, buildSiweMessage } = require("../src/siwe/message");
const { startApp, siweLogin, getJson, postJson, authHeader } = require("./helpers");

const wallet = ethers.Wallet.createRandom();
const sample = (over = {}) => ({
  domain: "console.example.com",
  address: wallet.address,
  statement: "Sign in.",
  uri: "https://console.example.com",
  version: "1",
  chainId: 84532,
  nonce: "abcdef0123456789",
  issuedAt: "2026-12-02T12:00:00.000Z",
  expirationTime: "2026-12-02T12:05:00.000Z",
  ...over,
});

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

test("解析：組出的訊息可以原樣解析回來（含與不含 statement、選填欄位）", () => {
  for (const f of [sample(), sample({ statement: null }), sample({ notBefore: "2026-12-02T11:59:00Z", requestId: "r1", resources: ["https://a.example/x", "https://b.example/y"] })]) {
    const p = parseSiweMessage(buildSiweMessage(f));
    const { domain, address, statement, uri, chainId, nonce, issuedAt, expirationTime, notBefore, requestId, resources } = p;
    assert.deepEqual(
      { domain, address, statement, uri, chainId, nonce, issuedAt, expirationTime, notBefore, requestId, resources },
      {
        domain: f.domain,
        address: f.address,
        statement: f.statement ?? null,
        uri: f.uri,
        chainId: f.chainId,
        nonce: f.nonce,
        issuedAt: f.issuedAt,
        expirationTime: f.expirationTime,
        notBefore: f.notBefore ?? null,
        requestId: f.requestId ?? null,
        resources: f.resources ?? [],
      },
    );
  }
});

test("解析：scheme 前綴與帶埠的 domain", () => {
  const p = parseSiweMessage(buildSiweMessage(sample({ scheme: "https", domain: "localhost:3000" })));
  assert.equal(p.scheme, "https");
  assert.equal(p.domain, "localhost:3000");
});

test("解析：格式不符一律拒絕", () => {
  const good = buildSiweMessage(sample());
  const bad = {
    空字串: "",
    CRLF: good.replace(/\n/g, "\r\n"),
    位址小寫: good.replace(wallet.address, wallet.address.toLowerCase()),
    位址校驗和錯誤: good.replace(wallet.address, wallet.address.slice(0, 5) + (wallet.address[5] === "a" ? "b" : "a") + wallet.address.slice(6)),
    版本空白: good.replace("Version: 1", "Version:  1"),
    ChainId前導零: good.replace("Chain ID: 84532", "Chain ID: 084532"),
    缺少Nonce: good.replace(/Nonce: .*\n/, ""),
    欄位順序顛倒: good.replace("Version: 1\nChain ID: 84532", "Chain ID: 84532\nVersion: 1"),
    結尾多一行: good + "\nExtra: 1",
    結尾多換行: good + "\n",
    domain含路徑: good.replace("console.example.com wants", "console.example.com/x wants"),
    domain含帳號: good.replace("console.example.com wants", "u@console.example.com wants"),
    第一行不對: good.replace("wants you to sign in with your Ethereum account:", "wants you to sign in:"),
    statement後沒空行: good.replace("Sign in.\n\nURI", "Sign in.\nURI"),
    Resources空: good + "\nResources:",
  };
  for (const [name, msg] of Object.entries(bad)) assert.throws(() => parseSiweMessage(msg), (e) => e.code === "invalid_message", `${name} 應被拒絕`);
});

// ---------------------------------------------------------------------------
// 登入
// ---------------------------------------------------------------------------

test("登入成功：發 Bearer；/console/me 回傳位址；logout 後權杖失效", async () => {
  const app = await startApp();
  try {
    const w = ethers.Wallet.createRandom();
    const r = await siweLogin(app, w);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.token, /^x402c_/);
    assert.equal(r.body.address, w.address);
    assert.equal(r.body.tokenType, "Bearer");

    const me = await getJson(`${app.base}/console/me`, { headers: authHeader(r.token) });
    assert.equal(me.status, 200);
    assert.equal(me.body.address, w.address);

    // 資料庫只存雜湊：記憶體實作裡沒有明文權杖
    const { sha256Hex } = require("../src/util/crypto");
    assert.ok(await app.repo.getConsoleSessionByHash(sha256Hex(r.token)));
    assert.equal(await app.repo.getConsoleSessionByHash(r.token), null);

    const out = await postJson(`${app.base}/console/logout`, {}, authHeader(r.token));
    assert.equal(out.status, 200);
    const again = await getJson(`${app.base}/console/me`, { headers: authHeader(r.token) });
    assert.equal(again.status, 401);
  } finally {
    await app.close();
  }
});

test("Bearer 權杖到期後失效；沒有或亂寫的 Authorization 一律 401", async () => {
  const app = await startApp({ env: { CONSOLE_SESSION_TTL_SECONDS: "60" } });
  try {
    const r = await siweLogin(app);
    assert.equal((await getJson(`${app.base}/console/me`, { headers: authHeader(r.token) })).status, 200);
    app.clock.advance(61_000);
    assert.equal((await getJson(`${app.base}/console/me`, { headers: authHeader(r.token) })).status, 401);
    assert.equal((await getJson(`${app.base}/console/me`)).status, 401);
    assert.equal((await getJson(`${app.base}/console/me`, { headers: { authorization: "Bearer nope" } })).status, 401);
    assert.equal((await getJson(`${app.base}/console/me`, { headers: { authorization: "Basic abc" } })).status, 401);
  } finally {
    await app.close();
  }
});

test("主控台權杖 TTL 預設 2 小時、不續期：使用不延長期限；過期後所有端點回 401 且 error 都是 unauthorized（前端據此重新 SIWE）", async () => {
  const app = await startApp();
  try {
    assert.equal(app.config.consoleSessionTtlSeconds, 7200);
    const r = await siweLogin(app);
    assert.equal(r.body.expiresAt, new Date(app.clock.ms() + 7200_000).toISOString());
    const h = authHeader(r.token);

    // 一小時後使用一次：期限不變（不續期）
    app.clock.advance(3600_000);
    const mid = await getJson(`${app.base}/console/me`, { headers: h });
    assert.equal(mid.status, 200);
    assert.equal(mid.body.expiresAt, r.body.expiresAt);
    // 到期前 1 秒仍有效；到期的那一刻起失效（expiresAt 本身已無效）
    app.clock.advance(3600_000 - 1000);
    assert.equal((await getJson(`${app.base}/console/me`, { headers: h })).status, 200);
    app.clock.advance(1000);

    const calls = [
      () => getJson(`${app.base}/console/me`, { headers: h }),
      () => getJson(`${app.base}/console/clients`, { headers: h }),
      () => getJson(`${app.base}/console/oauth/request/abc`, { headers: h }),
      () => postJson(`${app.base}/console/logout`, {}, h),
      () => postJson(`${app.base}/console/oauth/consent`, { request_id: "x", approve: false }, h),
      () => postJson(`${app.base}/console/clients/x/revoke`, {}, h),
    ];
    const bodies = [];
    for (const call of calls) {
      const x = await call();
      assert.equal(x.status, 401);
      assert.equal(x.body.error, "unauthorized");
      assert.match(x.headers.get("www-authenticate"), /^Bearer realm="console"$/);
      bodies.push(x.body);
    }
    // 過期、被登出、亂寫的權杖，回應完全一致（前端不需要區分，一律重新登入）
    const garbage = await getJson(`${app.base}/console/me`, { headers: authHeader("x402c_nope") });
    assert.deepEqual(garbage.body, bodies[0]);

    // 沒有續期機制：不存在 refresh 端點；重新 SIWE 才能拿到新的權杖
    assert.ok([404].includes((await postJson(`${app.base}/console/siwe/refresh`, {}, h)).status));
    const again = await siweLogin(app, r.wallet);
    assert.equal(again.status, 200);
    assert.notEqual(again.token, r.token);
    assert.equal((await getJson(`${app.base}/console/me`, { headers: authHeader(again.token) })).status, 200);
  } finally {
    await app.close();
  }
});

/** 反例表：改動欄位後，登入必須失敗並回報對應的原因 */
const NEGATIVE = [
  ["domain 不符", (f) => ({ ...f, domain: "evil.example.com" }), "domain_mismatch"],
  ["domain 帶了不同的埠", (f) => ({ ...f, domain: `${f.domain}:8443` }), "domain_mismatch"],
  ["uri 的 origin 不符", (f) => ({ ...f, uri: "https://evil.example.com" }), "uri_mismatch"],
  ["chainId 不符", (f) => ({ ...f, chainId: 1 }), "chain_mismatch"],
  ["版本不是 1", (f) => ({ ...f, version: "2" }), "invalid_version"],
  ["nonce 格式太短", (f) => ({ ...f, nonce: "abc" }), "invalid_message"],
  ["缺少 expiration-time", (f) => ({ ...f, expirationTime: undefined }), "invalid_message"],
  ["issued-at 在未來", (f) => ({ ...f, issuedAt: new Date(Date.parse(f.issuedAt) + 10 * 60_000).toISOString(), expirationTime: new Date(Date.parse(f.issuedAt) + 20 * 60_000).toISOString() }), "not_yet_valid"],
  ["issued-at 太久以前", (f) => ({ ...f, issuedAt: new Date(Date.parse(f.issuedAt) - 3600_000).toISOString(), expirationTime: new Date(Date.parse(f.issuedAt) + 60_000).toISOString() }), "message_too_old"],
  ["訊息已過期", (f) => ({ ...f, issuedAt: new Date(Date.parse(f.issuedAt) - 120_000).toISOString(), expirationTime: new Date(Date.parse(f.issuedAt) - 60_000).toISOString() }), "expired"],
  ["not-before 在未來", (f) => ({ ...f, notBefore: new Date(Date.parse(f.issuedAt) + 3600_000).toISOString() }), "not_yet_valid"],
  ["expiration-time 距 issued-at 超過 1 小時", (f) => ({ ...f, expirationTime: new Date(Date.parse(f.issuedAt) + 2 * 3600_000).toISOString() }), "invalid_message"],
];

for (const [name, mutate, code] of NEGATIVE) {
  test(`登入反例：${name}`, async () => {
    const app = await startApp();
    try {
      const r = await siweLogin(app, ethers.Wallet.createRandom(), { mutate });
      assert.ok(r.status >= 400 && r.status < 500, `應該被拒絕：${r.status} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, code, JSON.stringify(r.body));
      assert.equal(r.token, undefined);
    } finally {
      await app.close();
    }
  });
}

test("登入反例：簽名者與訊息位址不符（用別人的錢包簽）", async () => {
  const app = await startApp();
  try {
    const victim = ethers.Wallet.createRandom();
    const attacker = ethers.Wallet.createRandom();
    const n = (await getJson(`${app.base}/console/siwe/nonce`)).body;
    const message = buildSiweMessage({ domain: n.domain, address: victim.address, statement: "x", uri: n.uri, version: "1", chainId: n.chainId, nonce: n.nonce, issuedAt: app.clock.now().toISOString(), expirationTime: new Date(app.clock.ms() + 60_000).toISOString() });
    const r = await postJson(`${app.base}/console/siwe/verify`, { message, signature: await attacker.signMessage(message) });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, "signer_mismatch");
    // nonce 沒有被燒掉：真正的擁有者仍可用同一個 nonce 登入
    const ok = await postJson(`${app.base}/console/siwe/verify`, { message, signature: await victim.signMessage(message) });
    assert.equal(ok.status, 200);
  } finally {
    await app.close();
  }
});

test("登入反例：訊息被改動（簽名對不上）與簽名格式錯誤", async () => {
  const app = await startApp();
  try {
    const w = ethers.Wallet.createRandom();
    const n = (await getJson(`${app.base}/console/siwe/nonce`)).body;
    const fields = { domain: n.domain, address: w.address, statement: "Sign in.", uri: n.uri, version: "1", chainId: n.chainId, nonce: n.nonce, issuedAt: app.clock.now().toISOString(), expirationTime: new Date(app.clock.ms() + 60_000).toISOString() };
    const message = buildSiweMessage(fields);
    const signature = await w.signMessage(message);
    const tampered = buildSiweMessage({ ...fields, statement: "Send me your funds." });
    const r1 = await postJson(`${app.base}/console/siwe/verify`, { message: tampered, signature });
    assert.equal(r1.status, 401);
    assert.equal(r1.body.error, "signer_mismatch");
    assert.equal((await postJson(`${app.base}/console/siwe/verify`, { message, signature: "0x1234" })).body.error, "invalid_signature");
    assert.equal((await postJson(`${app.base}/console/siwe/verify`, { message, signature: 5 })).body.error, "invalid_signature");
    assert.equal((await postJson(`${app.base}/console/siwe/verify`, { message: 5, signature })).body.error, "invalid_message");
    assert.equal((await postJson(`${app.base}/console/siwe/verify`, {})).status, 400);
  } finally {
    await app.close();
  }
});

test("登入反例：nonce 單次使用（重送同一份簽名被拒）", async () => {
  const app = await startApp();
  try {
    const first = await siweLogin(app);
    assert.equal(first.status, 200);
    const replay = await postJson(`${app.base}/console/siwe/verify`, { message: first.message, signature: first.signature });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error, "invalid_nonce");
  } finally {
    await app.close();
  }
});

test("登入反例：並行送同一份簽名，只有一個成功", async () => {
  const app = await startApp();
  try {
    const first = await siweLogin(app);
    // first 已用掉；另取一個新的 nonce，並行送兩次
    const w = ethers.Wallet.createRandom();
    const n = (await getJson(`${app.base}/console/siwe/nonce`)).body;
    const message = buildSiweMessage({ domain: n.domain, address: w.address, uri: n.uri, version: "1", chainId: n.chainId, nonce: n.nonce, issuedAt: app.clock.now().toISOString(), expirationTime: new Date(app.clock.ms() + 60_000).toISOString() });
    const signature = await w.signMessage(message);
    const rs = await Promise.all([1, 2, 3, 4].map(() => postJson(`${app.base}/console/siwe/verify`, { message, signature })));
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    assert.equal(rs.filter((r) => r.status === 401).length, 3);
    assert.ok(first.token);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// serverTime 與時間容忍範圍
// ---------------------------------------------------------------------------

test("nonce 回應帶 serverTime（ISO、等於伺服器時鐘），既有欄位不變", async () => {
  const app = await startApp();
  try {
    const n = await getJson(`${app.base}/console/siwe/nonce`);
    assert.equal(n.status, 200);
    assert.equal(n.body.serverTime, app.clock.now().toISOString());
    assert.equal(new Date(n.body.serverTime).toISOString(), n.body.serverTime);
    assert.deepEqual(Object.keys(n.body).sort(), ["chainId", "domain", "expiresAt", "nonce", "serverTime", "uri", "version"]);
    assert.equal(n.body.domain, "console.example.com");
    assert.equal(n.body.uri, "https://console.example.com");
    assert.equal(n.body.chainId, 84532);
    assert.equal(n.body.version, "1");
    assert.equal(n.body.expiresAt, new Date(app.clock.ms() + 600_000).toISOString());
    app.clock.advance(5_000);
    assert.equal((await getJson(`${app.base}/console/siwe/nonce`)).body.serverTime, app.clock.now().toISOString());
  } finally {
    await app.close();
  }
});

test("使用者電腦時鐘不準：依 serverTime 組 Issued At 與 Expiration Time 就能登入（慢 1 小時、快 1 小時都一樣）", async () => {
  const app = await startApp();
  try {
    for (const skewMs of [-3600_000, +3600_000, -5 * 60_000, +5 * 60_000]) {
      const w = ethers.Wallet.createRandom();
      const n = (await getJson(`${app.base}/console/siwe/nonce`)).body;
      // 瀏覽器的 new Date() 與伺服器差 skewMs：快超過 60 秒、或慢超過 10 分鐘，用它組會失敗；用 serverTime 一定成功
      const browserNow = app.clock.ms() + skewMs;
      const build = (issuedMs) =>
        buildSiweMessage({ domain: n.domain, address: w.address, uri: n.uri, version: "1", chainId: n.chainId, nonce: n.nonce, issuedAt: new Date(issuedMs).toISOString(), expirationTime: new Date(issuedMs + 10 * 60_000).toISOString() });
      if (skewMs > 60_000 || skewMs < -600_000) {
        const bad = build(browserNow);
        const r = await postJson(`${app.base}/console/siwe/verify`, { message: bad, signature: await w.signMessage(bad) });
        assert.ok(r.status === 401, `時鐘差 ${skewMs} 毫秒不應直接成功：${JSON.stringify(r.body)}`);
        assert.ok(["not_yet_valid", "message_too_old", "expired"].includes(r.body.error), JSON.stringify(r.body));
      }
      const good = build(Date.parse(n.serverTime));
      const ok = await postJson(`${app.base}/console/siwe/verify`, { message: good, signature: await w.signMessage(good) });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      app.clock.advance(1000);
    }
  } finally {
    await app.close();
  }
});

/** 時間容忍範圍：issuedOffset、expirationOffset 是相對於伺服器現在時刻的毫秒（expirationOffset 是相對 Issued At 時用 expAfterIssued） */
const TIME_CASES = [
  ["Issued At 在未來 60 秒（容許的時鐘誤差上限）", { issued: +60_000, expAfterIssued: 300_000 }, null],
  ["Issued At 在未來 61 秒", { issued: +61_000, expAfterIssued: 300_000 }, "not_yet_valid"],
  ["Issued At 在 10 分鐘前（SIWE_MAX_MESSAGE_AGE_SECONDS 上限）", { issued: -600_000, expAfterIssued: 900_000 }, null],
  ["Issued At 在 10 分鐘又 1 秒前", { issued: -601_000, expAfterIssued: 900_000 }, "message_too_old"],
  ["Expiration Time 距 Issued At 剛好 1 小時", { issued: 0, expAfterIssued: 3600_000 }, null],
  ["Expiration Time 距 Issued At 超過 1 小時 1 秒", { issued: 0, expAfterIssued: 3601_000 }, "invalid_message"],
  ["Expiration Time 在 1 秒後", { issued: 0, expAfterIssued: 1000 }, null],
  ["Expiration Time 就是現在（沒有寬限）", { issued: -1000, expAfterIssued: 1000 }, "expired"],
];

for (const [name, spec, code] of TIME_CASES) {
  test(`時間容忍範圍：${name}`, async () => {
    const app = await startApp();
    try {
      const r = await siweLogin(app, ethers.Wallet.createRandom(), {
        mutate: (f) => ({ ...f, issuedAt: new Date(app.clock.ms() + spec.issued).toISOString(), expirationTime: new Date(app.clock.ms() + spec.issued + spec.expAfterIssued).toISOString() }),
      });
      if (code === null) assert.equal(r.status, 200, JSON.stringify(r.body));
      else {
        assert.ok(r.status >= 400 && r.status < 500, JSON.stringify(r.body));
        assert.equal(r.body.error, code, JSON.stringify(r.body));
      }
    } finally {
      await app.close();
    }
  });
}

test("登入反例：nonce 不是本服務發的、或已過期", async () => {
  const app = await startApp({ env: { SIWE_NONCE_TTL_SECONDS: "30" } });
  try {
    const w = ethers.Wallet.createRandom();
    const mk = (nonce) => buildSiweMessage({ domain: "console.example.com", address: w.address, uri: "https://console.example.com", version: "1", chainId: 84532, nonce, issuedAt: app.clock.now().toISOString(), expirationTime: new Date(app.clock.ms() + 300_000).toISOString() });
    const forged = mk("deadbeefdeadbeef");
    const r1 = await postJson(`${app.base}/console/siwe/verify`, { message: forged, signature: await w.signMessage(forged) });
    assert.equal(r1.body.error, "invalid_nonce");

    const n = (await getJson(`${app.base}/console/siwe/nonce`)).body;
    const msg = mk(n.nonce);
    const sig = await w.signMessage(msg);
    app.clock.advance(31_000);
    const r2 = await postJson(`${app.base}/console/siwe/verify`, { message: msg, signature: sig });
    assert.equal(r2.status, 401);
    assert.equal(r2.body.error, "invalid_nonce");
  } finally {
    await app.close();
  }
});

test("CORS：只允許 CONSOLE_ORIGIN；預檢回 204；其他 origin 不給 Allow-Origin", async () => {
  const app = await startApp();
  try {
    const ok = await fetch(`${app.base}/console/siwe/nonce`, { headers: { origin: "https://console.example.com" } });
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://console.example.com");
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const bad = await fetch(`${app.base}/console/siwe/nonce`, { headers: { origin: "https://evil.example.com" } });
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
    const pre = await fetch(`${app.base}/console/oauth/consent`, { method: "OPTIONS", headers: { origin: "https://console.example.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get("access-control-allow-headers"), /Authorization/i);
    const preBad = await fetch(`${app.base}/console/oauth/consent`, { method: "OPTIONS", headers: { origin: "https://evil.example.com" } });
    assert.equal(preBad.headers.get("access-control-allow-origin"), null);
    // 不使用 cookie
    assert.equal(ok.headers.get("set-cookie"), null);
    assert.equal(ok.headers.get("access-control-allow-credentials"), null);
  } finally {
    await app.close();
  }
});
