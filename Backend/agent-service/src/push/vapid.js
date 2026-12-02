// src/push/vapid.js
// VAPID（RFC 8292）：以 ES256（P-256 加 SHA-256）簽 JWT，組出 Authorization 標頭。
//
//   Authorization: vapid t=<jwt>, k=<應用伺服器公鑰（未壓縮 65 位元組的 base64url）>
//
// 私鑰從檔案讀取（PEM 或 JWK），本檔不印、不記錄、不回傳私鑰。只用 node:crypto。
// 推播服務的 VAPID 要求（Apple 的文件最嚴）：
//   - aud 必須是「推播服務的 origin」（不是我們的網站）；
//   - exp 不得超過未來 24 小時；
//   - sub 必須是 mailto: 或 https: 網址；
//   - 同一個 JWT 不要太頻繁重簽（Apple：不要比每小時一次更頻繁），所以這裡依 aud 快取。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (s) => Buffer.from(String(s), "base64url");

/** JWT 有效期：12 小時（上限 24 小時，留餘裕給時鐘誤差） */
const JWT_LIFETIME_SECONDS = 12 * 3600;
/** 快取的 JWT 剩餘不足這個時間就重簽（所以同一個 aud 約每 10 小時才重簽一次） */
const JWT_REFRESH_BEFORE_SECONDS = 2 * 3600;

/** sub：只接受 mailto: 或 https: 網址 */
function validateSubject(sub) {
  const s = String(sub || "");
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === "https:" && u.hostname.includes(".") && !u.username && !u.password) return s;
  } catch {
    /* 落到下面的錯誤 */
  }
  throw new Error("VAPID_SUBJECT 必須是 mailto:<email> 或 https:// 網址（Apple 的推播服務會拒絕其他格式）");
}

/** P-256 私鑰 KeyObject → 未壓縮公鑰（04 || X || Y）的 base64url */
function publicKeyB64u(privateKey) {
  const jwk = crypto.createPublicKey(privateKey).export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") throw new Error("VAPID 金鑰必須是 P-256（prime256v1）");
  return b64u(Buffer.concat([Buffer.from([0x04]), fromB64u(jwk.x), fromB64u(jwk.y)]));
}

/** 解析金鑰檔內容（PEM 或 JWK 的 JSON 文字）→ 私鑰 KeyObject；不是 P-256 私鑰就拋錯（訊息不含金鑰內容） */
function parsePrivateKey(text) {
  const s = String(text).trim();
  let key;
  try {
    key = s.startsWith("{") ? crypto.createPrivateKey({ key: JSON.parse(s), format: "jwk" }) : crypto.createPrivateKey(s);
  } catch {
    throw new Error("VAPID 金鑰檔無法解析（需要 P-256 私鑰，PEM 或 JWK）");
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("VAPID 金鑰必須是 P-256（prime256v1）的 EC 私鑰");
  }
  return key;
}

function loadVapidKeyFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`讀不到 VAPID 金鑰檔：${file}（${e.code || "error"}）`);
  }
  return parsePrivateKey(text);
}

/** 產生新的 VAPID 金鑰（P-256）。回傳 { privateKey: KeyObject, publicKey: base64url } */
function generateVapidKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, publicKey: publicKeyB64u(privateKey) };
}

/**
 * @param {{ privateKey: crypto.KeyObject, subject: string, now?: () => Date }} opts
 * @returns {{ publicKey: string, authorizationHeader: (audience: string) => string, jwtFor: (audience: string) => string }}
 */
function createVapid({ privateKey, subject, now = () => new Date() }) {
  if (!privateKey || privateKey.type !== "private") throw new Error("createVapid 需要私鑰");
  const sub = validateSubject(subject);
  const publicKey = publicKeyB64u(privateKey);
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  /** @type {Map<string, { jwt: string, exp: number }>} */
  const cache = new Map();

  function jwtFor(audience) {
    const nowSec = Math.floor(now().getTime() / 1000);
    const hit = cache.get(audience);
    if (hit && hit.exp - nowSec > JWT_REFRESH_BEFORE_SECONDS) return hit.jwt;
    const exp = nowSec + JWT_LIFETIME_SECONDS;
    const signingInput = `${header}.${b64u(JSON.stringify({ aud: audience, exp, sub }))}`;
    // dsaEncoding: ieee-p1363 → 原始的 r||s（64 位元組），JWS 要的就是這個，不是 DER
    const sig = crypto.sign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" });
    const jwt = `${signingInput}.${b64u(sig)}`;
    if (cache.size >= 64) cache.clear(); // aud 只有少數幾個推播服務，這個上限只是防呆
    cache.set(audience, { jwt, exp });
    return jwt;
  }

  return {
    publicKey,
    jwtFor,
    authorizationHeader: (audience) => `vapid t=${jwtFor(audience)}, k=${publicKey}`,
  };
}

/** 解析 `vapid t=..., k=...`；格式不符回 null */
function parseAuthorizationHeader(value) {
  const m = /^vapid\s+t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+),\s*k=([A-Za-z0-9_-]+)$/.exec(String(value || ""));
  return m ? { jwt: m[1], publicKey: m[2] } : null;
}

/**
 * 驗證 VAPID JWT（測試與假推播服務使用；真正的推播服務有自己的實作）。
 * 回傳 { header, payload }；任何不符就拋錯。
 */
function verifyVapidJwt(jwt, publicKeyBase64url, { audience, now = () => new Date() } = {}) {
  const parts = String(jwt).split(".");
  if (parts.length !== 3) throw new Error("JWT 必須有三段");
  const header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
  const payload = JSON.parse(fromB64u(parts[1]).toString("utf8"));
  if (header.alg !== "ES256" || header.typ !== "JWT") throw new Error("JWT 標頭必須是 ES256／JWT");
  const raw = fromB64u(publicKeyBase64url);
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error("公鑰必須是 65 位元組的未壓縮 P-256 點");
  const key = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: "jwk" });
  const sig = fromB64u(parts[2]);
  if (sig.length !== 64) throw new Error("簽名必須是 64 位元組的 r||s");
  const ok = crypto.verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: "ieee-p1363" }, sig);
  if (!ok) throw new Error("簽名不符");
  const nowSec = Math.floor(now().getTime() / 1000);
  if (audience !== undefined && payload.aud !== audience) throw new Error("aud 不符");
  if (!Number.isInteger(payload.exp) || payload.exp <= nowSec) throw new Error("JWT 已過期");
  if (payload.exp - nowSec > 24 * 3600) throw new Error("exp 超過 24 小時");
  validateSubject(payload.sub);
  return { header, payload };
}

module.exports = {
  createVapid,
  generateVapidKeyPair,
  loadVapidKeyFile,
  parsePrivateKey,
  publicKeyB64u,
  validateSubject,
  parseAuthorizationHeader,
  verifyVapidJwt,
  JWT_LIFETIME_SECONDS,
};
