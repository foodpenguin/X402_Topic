// src/payments/evidenceBundle.js
// 證據包的 RFC 8785（JCS）序列化與雜湊（規格：Backend/docs/Protocol_Spec_v3.md §15「證據包」；規劃 §6.5、AC-8）。
//
//   bundleHash = keccak256( UTF-8( JCS( 證據包 ) ) )
//
// 這是本專案自己寫的最小 JCS 實作（不新增依賴），只處理 JSON 資料模型：
//   - 物件的成員依鍵名排序（以 UTF-16 code unit 比較，即 JS 預設的字串排序），不含空白；
//   - 字串的跳脫與 JSON.stringify 相同（ES2019 起 well-formed：孤立的 surrogate 輸出成 \udXXX），與 RFC 8785 §3.2.2.2 一致；
//   - 數字依 ECMAScript Number::toString（RFC 8785 §3.2.2.3）：整數與浮點都用 String(n)，-0 輸出 "0"，NaN 與 Infinity 拒絕；
//   - bigint 一律先轉成十進位字串再當字串輸出（證據包的金額是字串，不會有 JSON 數字）；
//   - undefined 的物件成員略過、陣列中的 undefined 輸出 null（與 JSON.stringify 相同）；
//   - Date、Map、Set、函式、symbol、有自訂 toJSON 以外的類別實例一律拒絕，避免兩端靜默地序列化成不同的位元組。
// 前端的對應實作是 frontend/libs/agent-evidence-hash.ts；兩者與 Backend/test/fixtures/agent-evidence-vectors.json 比對。

"use strict";

const { ethers } = require("ethers");

const BUNDLE_VERSION = "settle402-agent-evidence-v1";
/** 委託模式（委派金鑰簽的憑證）：v1 的欄位加上 mandate 與 signer（規格 §15.2）。擁有者本人簽的憑證與舊憑證維持 v1 */
const BUNDLE_VERSION_V2 = "settle402-agent-evidence-v2";

/**
 * 參與雜湊的欄位（允許清單）。回應裡的其他欄位（generatedAt、note、state、calls、cumulative、keyDestroyedAt、
 * requestId、strict、bundleHash）是隨時間或服務內部狀態而變的資訊，不屬於證據包，也不參與雜湊。
 * 欄位的語意見規格 §15。
 */
const BUNDLE_FIELDS = Object.freeze([
  "version",
  "chainId",
  "macaroonId",
  "macaroonIdHash",
  "owner",
  "provider",
  "maxCap",
  "price",
  "expiresAt",
  "credential",
  "sessionKey",
  "sessionKeyGrant",
  "vouchers",
  "receipts",
  "invalidReceipts",
  "events",
]);

/**
 * v2 參與雜湊的欄位：v1 的十六個欄位（version 的值改為 v2）加兩個：
 *   mandate  { owner, delegate, maxPerLock, totalCap, validAfter, expiresAt, registerBy, salt, ownerSignature, delegateSignature, registerTxHash, registerBlock }
 *            來自 Gateway 的 GET /mandates/{hash}（Indexer 的 SpendingMandate 表）。位址 EIP-55；maxPerLock、totalCap 是十進位字串；
 *            validAfter、expiresAt、registerBy（Unix 秒）與 registerBlock 是 JSON 數字（小整數，不超過 2^53）；兩份簽名是 0x 十六進位字串
 *   signer   委派金鑰的地址（小寫，同 owner、provider 的寫法）
 */
const BUNDLE_FIELDS_V2 = Object.freeze([...BUNDLE_FIELDS, "mandate", "signer"]);

function isPlainObject(v) {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** RFC 8785 序列化，回傳字串（要取位元組請用 jcsBytes）。 */
function jcs(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("JCS 不接受 NaN 或 Infinity");
      return JSON.stringify(value); // ES6 Number::toString；-0 → "0"
    case "bigint":
      return JSON.stringify(value.toString());
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : jcs(v))).join(",")}]`;
      if (!isPlainObject(value)) throw new TypeError("JCS 只接受 JSON 資料（純物件、陣列、字串、數字、布林、null、bigint）");
      const keys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort(); // 預設排序即 UTF-16 code unit 順序
      return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(value[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`JCS 不接受 ${typeof value}`);
  }
}

/** JCS 的 UTF-8 位元組 */
function jcsBytes(value) {
  return ethers.toUtf8Bytes(jcs(value));
}

/** keccak256(JCS 的 UTF-8 位元組)，0x 開頭的 32 位元組小寫十六進位 */
function jcsHash(value) {
  return ethers.keccak256(jcsBytes(value));
}

/** 從完整回應（或任何含這些欄位的物件）取出參與雜湊的欄位；缺的欄位不補（缺少與 null 的雜湊不同）。欄位表依 version 決定（v2 多 mandate 與 signer） */
function pickBundle(response) {
  const out = {};
  const fields = response && response.version === BUNDLE_VERSION_V2 ? BUNDLE_FIELDS_V2 : BUNDLE_FIELDS;
  for (const k of fields) if (Object.prototype.hasOwnProperty.call(response, k) && response[k] !== undefined) out[k] = response[k];
  return out;
}

/** 證據包的雜湊：只取 BUNDLE_FIELDS（v2 是 BUNDLE_FIELDS_V2）的欄位 */
function evidenceBundleHash(response) {
  return jcsHash(pickBundle(response));
}

module.exports = { BUNDLE_VERSION, BUNDLE_VERSION_V2, BUNDLE_FIELDS, BUNDLE_FIELDS_V2, jcs, jcsBytes, jcsHash, pickBundle, evidenceBundleHash };
