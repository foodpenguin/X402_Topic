// src/allowlist/normalize.js
// 收款對象白名單的輸入驗證與正規化（純函式，不碰儲存層）。
//
// 一筆白名單是「位址」或「網址（只存主機）」之一，另有可選的暱稱：
//   address：0x 加 40 個十六進位字元。全小寫或全大寫都接受；大小寫混用時必須通過 EIP-55 校驗和（ethers.getAddress 會拋錯）。
//            儲存為 EIP-55 校驗和格式。
//   url：     `api.example.com`、`api.example.com:8443`、`https://api.example.com/v1/x?y=1`、`http://...`。
//            沒有 scheme 就補 `https://`；只接受 http／https，不接受帳密、空白與控制字元，長度上限 2048。
//            儲存值是 WHATWG `URL.host`：小寫主機名、IDN 轉 punycode、非預設埠才保留埠號；不去掉結尾的點。
//   label：  選填；去掉控制字元、頭尾空白，清理後最多 32 個字元（超過就拒絕，不截斷）。
//
// 這裡的驗證只決定「能不能存」。伺服器不在付款流程中強制任何東西，白名單只給主控台核准付款時使用。

"use strict";

const { ethers } = require("ethers");

const KINDS = Object.freeze(["address", "url"]);
const MAX_URL_INPUT_LENGTH = 2048;
const MAX_LABEL_LENGTH = 32;

class AllowlistInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "AllowlistInputError";
    this.code = "invalid_request";
  }
}

const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** 位址 → EIP-55 校驗和格式；不合法拋 AllowlistInputError */
function normalizeAddress(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new AllowlistInputError("位址必須是 0x 開頭、40 個十六進位字元");
  try {
    // 十六進位部分全小寫或全大寫時不檢查校驗和；大小寫混用時校驗和錯誤會拋錯
    return ethers.getAddress(value);
  } catch {
    throw new AllowlistInputError("位址的大小寫校驗和（EIP-55）不正確");
  }
}

/** 網址或主機 → URL.host（小寫、punycode、非預設埠才帶埠）；不合法拋 AllowlistInputError */
function normalizeUrlHost(value) {
  if (typeof value !== "string" || value.length === 0) throw new AllowlistInputError("網址不可為空");
  if (value.length > MAX_URL_INPUT_LENGTH) throw new AllowlistInputError(`網址太長（上限 ${MAX_URL_INPUT_LENGTH} 字元）`);
  if (CONTROL_OR_SPACE.test(value)) throw new AllowlistInputError("網址不可含空白或控制字元");
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value);
  const withScheme = hasScheme ? value : `https://${value}`;
  // 帳密（userinfo）：authority（第一個 / ? # \ 之前）出現 @ 一律拒絕，不靠解析後的 username 判斷（`https://@host` 會被解析成空帳密）
  const authority = withScheme.slice(withScheme.indexOf("//") + 2).split(/[/?#\\]/, 1)[0];
  if (authority.includes("@")) throw new AllowlistInputError("網址不可含帳號密碼");
  // 空 authority（`https:///path`）WHATWG 會把後面的路徑當主機，這裡直接拒絕，免得存進與使用者所輸入不同的主機
  if (authority === "") throw new AllowlistInputError("網址缺少主機");
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new AllowlistInputError("網址格式不正確");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new AllowlistInputError("只接受 http 或 https 網址");
  if (url.username || url.password) throw new AllowlistInputError("網址不可含帳號密碼");
  if (!url.hostname) throw new AllowlistInputError("網址缺少主機");
  return url.host;
}

/** 暱稱：undefined／null 視為空字串；清掉控制字元與頭尾空白；超過 32 個字元拒絕 */
function normalizeLabel(label) {
  if (label === undefined || label === null) return "";
  if (typeof label !== "string") throw new AllowlistInputError("暱稱必須是字串");
  const cleaned = label.replace(CONTROL_CHARS, "").trim();
  if (Array.from(cleaned).length > MAX_LABEL_LENGTH) throw new AllowlistInputError(`暱稱最多 ${MAX_LABEL_LENGTH} 個字元`);
  return cleaned;
}

/** 整筆輸入 → { kind, value, label }；任何不合法拋 AllowlistInputError */
function normalizeEntry(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AllowlistInputError("需要 JSON 物件");
  const { kind, value, label } = input;
  if (!KINDS.includes(kind)) throw new AllowlistInputError('kind 必須是 "address" 或 "url"');
  const normalized = kind === "address" ? normalizeAddress(value) : normalizeUrlHost(value);
  return { kind, value: normalized, label: normalizeLabel(label) };
}

module.exports = { KINDS, MAX_LABEL_LENGTH, MAX_URL_INPUT_LENGTH, AllowlistInputError, normalizeAddress, normalizeUrlHost, normalizeLabel, normalizeEntry };
