// test/push-vapid.test.js
// VAPID：JWT 的格式與簽名可驗證、Authorization 標頭、金鑰檔（PEM／JWK）、gen-vapid 腳本不印私鑰。全部離線。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { createVapid, generateVapidKeyPair, loadVapidKeyFile, parsePrivateKey, parseAuthorizationHeader, verifyVapidJwt, validateSubject } = require("../src/push/vapid");

const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const AUD = "https://fcm.googleapis.com";
const SUB = "mailto:ops@example.com";
const b64uJson = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vapid-test-"));
}

test("公鑰是 65 位元組、以 0x04 開頭的未壓縮 P-256 點", () => {
  const { publicKey } = generateVapidKeyPair();
  const raw = Buffer.from(publicKey, "base64url");
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 0x04);
  assert.doesNotMatch(publicKey, /[+/=]/);
});

test("JWT：標頭、聲明、64 位元組的 r||s 簽名，可用公鑰驗證", () => {
  const { privateKey, publicKey } = generateVapidKeyPair();
  const vapid = createVapid({ privateKey, subject: SUB, now: () => new Date(T0) });
  assert.equal(vapid.publicKey, publicKey);
  const jwt = vapid.jwtFor(AUD);
  const [h, p, s] = jwt.split(".");
  assert.deepEqual(b64uJson(h), { typ: "JWT", alg: "ES256" });
  const payload = b64uJson(p);
  assert.equal(payload.aud, AUD);
  assert.equal(payload.sub, SUB);
  assert.ok(payload.exp > T0 / 1000 && payload.exp - T0 / 1000 <= 24 * 3600, "exp 在未來 24 小時內");
  assert.equal(Buffer.from(s, "base64url").length, 64);
  const verified = verifyVapidJwt(jwt, publicKey, { audience: AUD, now: () => new Date(T0) });
  assert.equal(verified.payload.aud, AUD);
});

test("JWT：竄改聲明、換金鑰、aud 不符、過期都會被驗證函式拒絕", () => {
  const a = generateVapidKeyPair();
  const b = generateVapidKeyPair();
  const vapid = createVapid({ privateKey: a.privateKey, subject: SUB, now: () => new Date(T0) });
  const jwt = vapid.jwtFor(AUD);
  const [h, p, s] = jwt.split(".");
  const evilPayload = Buffer.from(JSON.stringify({ ...b64uJson(p), aud: "https://evil.example" })).toString("base64url");
  assert.throws(() => verifyVapidJwt(`${h}.${evilPayload}.${s}`, a.publicKey, { now: () => new Date(T0) }), /簽名不符/);
  assert.throws(() => verifyVapidJwt(jwt, b.publicKey, { now: () => new Date(T0) }), /簽名不符/);
  assert.throws(() => verifyVapidJwt(jwt, a.publicKey, { audience: "https://web.push.apple.com", now: () => new Date(T0) }), /aud 不符/);
  assert.throws(() => verifyVapidJwt(jwt, a.publicKey, { audience: AUD, now: () => new Date(T0 + 13 * 3600_000) }), /過期/);
  // DER 編碼的簽名（長度不是 64）不是 JWS 要的格式
  const der = crypto.sign("sha256", Buffer.from(`${h}.${p}`), a.privateKey);
  assert.throws(() => verifyVapidJwt(`${h}.${p}.${der.toString("base64url")}`, a.publicKey, { now: () => new Date(T0) }), /64 位元組/);
});

test("Authorization 標頭：vapid t=<jwt>, k=<公鑰>，可被解析回來", () => {
  const { privateKey, publicKey } = generateVapidKeyPair();
  const vapid = createVapid({ privateKey, subject: SUB, now: () => new Date(T0) });
  const header = vapid.authorizationHeader(AUD);
  assert.match(header, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  const parsed = parseAuthorizationHeader(header);
  assert.equal(parsed.publicKey, publicKey);
  verifyVapidJwt(parsed.jwt, parsed.publicKey, { audience: AUD, now: () => new Date(T0) });
  assert.equal(parseAuthorizationHeader("WebPush abc"), null);
});

test("JWT 依 aud 快取：同一個 aud 在有效期內不重簽，剩餘不足 2 小時才重簽，不同 aud 各自簽", () => {
  const { privateKey } = generateVapidKeyPair();
  let t = T0;
  const vapid = createVapid({ privateKey, subject: SUB, now: () => new Date(t) });
  const j1 = vapid.jwtFor(AUD);
  t += 9 * 3600_000; // 剩 3 小時
  assert.equal(vapid.jwtFor(AUD), j1);
  t += 1.5 * 3600_000; // 剩 1.5 小時 < 2 小時
  const j2 = vapid.jwtFor(AUD);
  assert.notEqual(j2, j1);
  assert.notEqual(vapid.jwtFor("https://web.push.apple.com"), j2);
});

test("sub：只接受 mailto: 與 https:，其他（http、純文字、localhost 風格）拒絕", () => {
  assert.equal(validateSubject("mailto:a@b.co"), "mailto:a@b.co");
  assert.equal(validateSubject("https://example.com/contact"), "https://example.com/contact");
  for (const bad of ["", "http://example.com", "ops@example.com", "mailto:nope", "https://localhost", "https://u:p@example.com", undefined]) {
    assert.throws(() => validateSubject(bad), /VAPID_SUBJECT/, String(bad));
  }
  const { privateKey } = generateVapidKeyPair();
  assert.throws(() => createVapid({ privateKey, subject: "x" }), /VAPID_SUBJECT/);
});

test("金鑰檔：PEM 與 JWK 讀到同一把金鑰；非 P-256 與垃圾內容被拒絕，錯誤訊息不含檔案內容", () => {
  const dir = tmpDir();
  const { privateKey, publicKey } = generateVapidKeyPair();
  const pem = path.join(dir, "k.pem");
  const jwk = path.join(dir, "k.json");
  fs.writeFileSync(pem, privateKey.export({ type: "pkcs8", format: "pem" }));
  fs.writeFileSync(jwk, JSON.stringify(privateKey.export({ format: "jwk" })));
  for (const f of [pem, jwk]) {
    const v = createVapid({ privateKey: loadVapidKeyFile(f), subject: SUB });
    assert.equal(v.publicKey, publicKey, f);
  }
  // SEC1 格式的 EC PEM 也能讀
  const sec1 = privateKey.export({ type: "sec1", format: "pem" });
  assert.equal(createVapid({ privateKey: parsePrivateKey(sec1), subject: SUB }).publicKey, publicKey);

  const k1 = crypto.generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => parsePrivateKey(k1), /P-256/);
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => parsePrivateKey(rsa), /P-256/);
  assert.throws(() => parsePrivateKey("secret-garbage-content"), (e) => /無法解析/.test(e.message) && !e.message.includes("secret-garbage-content"));
  assert.throws(() => loadVapidKeyFile(path.join(dir, "nope.pem")), /讀不到/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("gen-vapid 腳本：寫檔、不印私鑰、不覆寫既有檔（除非 --force）、兩種格式都能被服務讀取", () => {
  const dir = tmpDir();
  const script = path.join(__dirname, "..", "scripts", "gen-vapid.js");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  const pemFile = path.join(dir, "vapid.pem");
  const r1 = run(pemFile);
  assert.equal(r1.status, 0, r1.stderr);
  const pemText = fs.readFileSync(pemFile, "utf8");
  assert.match(pemText, /BEGIN PRIVATE KEY/);
  const pubFromFile = createVapid({ privateKey: loadVapidKeyFile(pemFile), subject: SUB }).publicKey;
  assert.ok(r1.stdout.includes(pubFromFile), "要印出公鑰");
  assert.ok(!r1.stdout.includes("PRIVATE KEY") && !r1.stderr.includes("PRIVATE KEY"));
  // PEM 的 base64 本文也不得出現在輸出
  const body = pemText.replace(/-----[^-]+-----|\s/g, "");
  assert.ok(!r1.stdout.includes(body.slice(0, 40)) && !r1.stderr.includes(body.slice(0, 40)));

  const r2 = run(pemFile);
  assert.equal(r2.status, 1, "已存在就拒絕");
  assert.equal(fs.readFileSync(pemFile, "utf8"), pemText, "既有的檔案沒有被改動");
  const r3 = run(pemFile, "--force");
  assert.equal(r3.status, 0, r3.stderr);
  assert.notEqual(fs.readFileSync(pemFile, "utf8"), pemText);

  const jwkFile = path.join(dir, "vapid.json");
  const r4 = run(jwkFile, "--format", "jwk");
  assert.equal(r4.status, 0, r4.stderr);
  const jwkObj = JSON.parse(fs.readFileSync(jwkFile, "utf8"));
  assert.equal(jwkObj.crv, "P-256");
  assert.ok(!r4.stdout.includes(jwkObj.d), "輸出不得含私鑰分量 d");
  loadVapidKeyFile(jwkFile);

  assert.equal(run().status, 2, "缺少輸出檔參數");
  assert.equal(run(path.join(dir, "x"), "--format", "der").status, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
