// sdk/common/jcs.js
// RFC 8785（JCS）序列化與雜湊，供 sdk/common 內需要「前後端、各服務算出同一個雜湊」的文件使用（例如 agentPolicy.js）。
//
// 與 agent-service/src/payments/evidenceBundle.js 的 jcs() 行為相同（SDK 不能引用 agent-service，所以在這裡有一份；
// 兩份都以固定向量對照）。最小實作，只處理 JSON 資料模型：
//   - 物件的成員依鍵名排序（UTF-16 code unit 順序，即 JS 預設的字串排序），不含空白；
//   - 字串的跳脫與 JSON.stringify 相同（well-formed：孤立的 surrogate 輸出成 \udXXX），與 RFC 8785 §3.2.2.2 一致；
//   - 數字依 ECMAScript Number::toString（RFC 8785 §3.2.2.3）；NaN 與 Infinity 拒絕。本專案的政策文件只用整數，金額一律是字串；
//   - bigint 先轉十進位字串再當字串輸出；
//   - undefined 的物件成員略過、陣列中的 undefined 輸出 null；
//   - Date、Map、Set、函式、symbol、類別實例一律拒絕，避免兩端靜默地序列化成不同的位元組。

"use strict";

const { ethers } = require("ethers");

function isPlainObject(v) {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** RFC 8785 序列化，回傳字串 */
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
        .sort();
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

module.exports = { jcs, jcsBytes, jcsHash };
