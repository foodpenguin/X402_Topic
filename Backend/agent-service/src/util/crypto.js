// src/util/crypto.js
// 權杖與雜湊的小工具。權杖是不透明的隨機字串（不是 JWT），資料庫只存 sha256。

"use strict";

const crypto = require("node:crypto");

/** sha256 的十六進位字串 */
function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

/** 隨機的不透明權杖：32 位元組（256 位元）的 base64url，加上可辨識用途的前綴 */
function randomToken(prefix = "") {
  return prefix + crypto.randomBytes(32).toString("base64url");
}

/** 較短的隨機識別碼（128 位元），用於 id、nonce */
function randomId() {
  return crypto.randomBytes(16).toString("base64url");
}

/** SIWE nonce：EIP-4361 要求至少 8 個英數字元；這裡用 16 個位元組的十六進位（32 字元） */
function randomNonce() {
  return crypto.randomBytes(16).toString("hex");
}

/** PKCE（RFC 7636）：BASE64URL(SHA256(verifier)) */
function pkceS256(verifier) {
  return crypto.createHash("sha256").update(String(verifier), "ascii").digest("base64url");
}

/** 固定時間比較（長度不同直接 false） */
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { sha256Hex, randomToken, randomId, randomNonce, pkceS256, safeEqual, randomUUID: crypto.randomUUID };
