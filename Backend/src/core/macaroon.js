// src/core/macaroon.js
// L402 Macaroon 憑證 — 簽發與本地驗證
//
// 設計文件 §6.1: 供應商必須能**完全本地**驗證憑證（零延遲、不需回呼 Gateway）。
// 這是「純支付介面」定位的關鍵 —— 服務路徑上沒有 Gateway 參與。
//
// 憑證結構: Base64(JSON{ id, caveats[], signature })
//   signature = HMAC-SHA256(rootKey, canonical(id + caveats))
//   caveats 為第一方限制條件，驗證時逐條檢查

"use strict";

const signer = require("../signer");

/**
 * 產生 canonical 字串供 HMAC 簽章
 * 順序固定，避免 JSON 欄位順序造成簽章不一致
 */
function canonicalize(id, caveats) {
  const parts = [id];
  for (const c of caveats) {
    parts.push(`${c.key}=${c.value}`);
  }
  return parts.join("|");
}

/**
 * 簽發 Macaroon
 * @param {object} p
 * @param {string} p.macaroonId  UUID
 * @param {string} p.userAddress
 * @param {string} p.providerAddress
 * @param {bigint} p.maxCapAmount
 * @param {number} p.chainId
 * @param {number} p.expiresAt   Unix timestamp
 * @param {string} [p.serviceId]
 * @param {string} [p.rootKeyId] 金鑰輪換識別
 * @returns {{macaroon:string, caveats:Array}}
 */
function issue({ macaroonId, userAddress, providerAddress, maxCapAmount, chainId, expiresAt, serviceId, rootKeyId }) {
  // §6.1 供應商必須驗證的 caveats
  const caveats = [
    { type: "first-party", key: "expires_at", value: String(expiresAt) },
    { type: "first-party", key: "max_amount", value: String(maxCapAmount) },
    { type: "first-party", key: "provider", value: providerAddress.toLowerCase() },
    { type: "first-party", key: "chain_id", value: String(chainId) },
    { type: "first-party", key: "user", value: userAddress.toLowerCase() },
  ];
  if (serviceId) {
    caveats.push({ type: "first-party", key: "service_id", value: serviceId });
  }

  const signature = signer.signMacaroonHmac(canonicalize(macaroonId, caveats));

  const payload = {
    id: macaroonId,
    caveats,
    signature,
    ...(rootKeyId ? { rootKeyId } : {}),
  };

  return {
    macaroon: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
    caveats,
  };
}

/**
 * 解析並驗證 Macaroon — 供應商端的參考實作（§6.1 第 1 步）
 *
 * @param {string} macaroonB64
 * @param {object} expect  驗證期望值
 * @param {string} [expect.provider]  必須等於自己的地址
 * @param {number} [expect.chainId]
 * @param {bigint} [expect.requiredAmount] 本次預估費用，須 <= max_amount
 * @param {number} [expect.now] Unix timestamp（測試可注入）
 * @returns {{valid:boolean, reason?:string, id?:string, caveats?:object}}
 */
function verify(macaroonB64, expect = {}) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(macaroonB64, "base64").toString("utf8"));
  } catch {
    return { valid: false, reason: "MALFORMED" };
  }

  if (!payload || !payload.id || !Array.isArray(payload.caveats) || !payload.signature) {
    return { valid: false, reason: "MALFORMED" };
  }

  // 1. HMAC 簽章驗證
  if (!signer.verifyMacaroonHmac(canonicalize(payload.id, payload.caveats), payload.signature)) {
    return { valid: false, reason: "BAD_SIGNATURE" };
  }

  // 2. Caveats 逐條檢查
  const cv = {};
  for (const c of payload.caveats) cv[c.key] = c.value;

  const now = expect.now ?? Math.floor(Date.now() / 1000);
  if (!cv.expires_at || Number(cv.expires_at) <= now) {
    return { valid: false, reason: "EXPIRED" };
  }

  if (expect.provider && cv.provider !== expect.provider.toLowerCase()) {
    return { valid: false, reason: "PROVIDER_MISMATCH" };
  }

  if (expect.chainId !== undefined && Number(cv.chain_id) !== Number(expect.chainId)) {
    return { valid: false, reason: "CHAIN_MISMATCH" };
  }

  if (expect.requiredAmount !== undefined && BigInt(cv.max_amount) < BigInt(expect.requiredAmount)) {
    return { valid: false, reason: "AMOUNT_EXCEEDS_CAP" };
  }

  if (expect.serviceId && cv.service_id && cv.service_id !== expect.serviceId) {
    return { valid: false, reason: "SERVICE_MISMATCH" };
  }

  return { valid: true, id: payload.id, caveats: cv };
}

module.exports = { issue, verify, canonicalize };
