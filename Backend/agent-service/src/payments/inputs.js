// src/payments/inputs.js
// 工具輸入的檢查與外部內容的處理。檢查不通過一律是 BAD_INPUT；通過的值已正規化（checksum 位址、大寫 method）。
// （代理服務不能引用 examples 或 src，所以這份檢查獨立存在於此。）

"use strict";

const crypto = require("node:crypto");
const { ethers } = require("ethers");

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 2048;
const MAX_URL_LENGTH = 2048;
const MAX_REASON = 200;

class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
    this.code = "BAD_INPUT";
  }
}
const bad = (m) => new InputError(m);

// 控制字元與 Unicode 的行、段分隔符（用建構式組出，避免 regex 常值裡的分隔符被當成換行）
const CONTROL = new RegExp("[\\x00-\\x1f\\x7f-\\x9f" + String.fromCharCode(0x2028, 0x2029) + "]+", "g");

/** 外部（Claude 或供應商）寫的文字：去掉控制字元與換行、限制長度。回傳 null 表示沒有 */
function cleanText(s, max) {
  if (s === undefined || s === null) return null;
  const t = String(s).replace(CONTROL, " ").trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

const cleanReason = (s) => cleanText(s, MAX_REASON);

function parseProvider(v) {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v) || !ethers.isAddress(v)) throw bad("provider must be an address (0x + 40 hex digits, valid checksum)");
  return ethers.getAddress(v);
}

/**
 * path 必須以 / 開頭，只能是供應商端點底下的路徑：不得含 scheme、主機（含 // 開頭）、.. 、反斜線、井號、控制字元或換行。
 * 百分比編碼的 .. 與斜線也視同路徑穿越。
 */
function parsePath(v) {
  if (typeof v !== "string" || v.length === 0) throw bad("path is required");
  if (v.length > MAX_PATH_LENGTH) throw bad(`path is longer than ${MAX_PATH_LENGTH} characters`);
  if (!v.startsWith("/")) throw bad("path must start with /");
  if (v.startsWith("//")) throw bad("path must not start with // (that would name a host)");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(v)) throw bad("path must not contain whitespace, control characters or line breaks");
  if (v.includes("\\") || v.includes("#")) throw bad("path must not contain backslashes or fragments");
  if (v.includes("://")) throw bad("path must not contain a scheme or host");
  let decoded;
  try {
    decoded = decodeURIComponent(v.split("?")[0]);
  } catch {
    throw bad("path contains an invalid percent-encoding");
  }
  // eslint-disable-next-line no-control-regex
  if (decoded.split("/").includes("..") || decoded.includes("\\") || /[\u0000-\u001f\u007f]/.test(decoded)) throw bad("path must not contain .. segments");
  return v;
}

function parseMethod(v, fallback = "POST") {
  const m = String(v === undefined || v === null ? fallback : v).toUpperCase();
  if (!METHODS.includes(m)) throw bad(`method must be one of ${METHODS.join(", ")}`);
  return m;
}

/** GET 不得帶 body；body 序列化後不得超過 64 KiB。回傳 { body, text, bytes }（沒有 body 時 body 與 text 為 undefined） */
function parseBody(method, body) {
  if (body === undefined || body === null) return { body: undefined, text: undefined, bytes: 0 };
  if (method === "GET") throw bad("a GET request cannot carry a body");
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    throw bad("body must be JSON-serializable");
  }
  if (text === undefined) throw bad("body must be JSON-serializable");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_BODY_BYTES) throw bad(`body is ${bytes} bytes; the limit is ${MAX_BODY_BYTES}`);
  return { body, text, bytes };
}

/** 金額：十進位整數字串，或安全整數（USDC 最小單位）。回傳 BigInt */
function parseAmount(v, name, { allowZero = false } = {}) {
  let n;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw bad(`${name} must be a non-negative integer (USDC minimal units)`);
    n = BigInt(v);
  } else if (typeof v === "string" && /^(0|[1-9][0-9]{0,29})$/.test(v)) n = BigInt(v);
  else throw bad(`${name} must be an integer in USDC minimal units (6 decimals), as a string of digits`);
  if (n === 0n && !allowZero) throw bad(`${name} must be greater than zero`);
  return n;
}

function parseLimit(v, { min = 1, max = 50, fallback = 20 } = {}) {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(`limit must be an integer between ${min} and ${max}`);
  return v;
}

const MAX_PROVIDER_QUERY = 60;

/** 供應商名稱的搜尋字串：修剪前後空白；空白視為沒有（undefined）；最多 60 個字元（以 code point 計），不得含控制字元（與 Gateway 的 q 規則一致） */
function parseProviderQuery(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw bad("query must be a string");
  if (new RegExp(CONTROL.source).test(v)) throw bad("query must not contain control characters");
  const s = v.trim();
  if (!s) return undefined;
  if ([...s].length > MAX_PROVIDER_QUERY) throw bad(`query must be at most ${MAX_PROVIDER_QUERY} characters`);
  return s;
}

/** 憑證 ID：UUID 或 bytes32 雜湊 */
function parseMacaroonId(v) {
  if (typeof v !== "string") throw bad("macaroonId must be a credential UUID or a 0x-prefixed bytes32 hash");
  if (/^0x[0-9a-fA-F]{64}$/.test(v) || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v)) return v.toLowerCase();
  throw bad("macaroonId must be a credential UUID or a 0x-prefixed bytes32 hash");
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 待簽請求的編號：服務自己產生的隨機字串（base64url，22 字元） */
function parseRequestId(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(v)) throw bad("request_id is not valid");
  return v;
}

/** 裝置識別：主控台自己產生的隨機字串 */
function parseDeviceId(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) throw bad("deviceId must be 8 to 64 characters of letters, digits, _ or -");
  return v;
}

/** exact 的目標網址：http(s)，不含帳密與 fragment。能不能連、連到哪由 safeFetch 在連線時決定 */
function parseExactUrl(v) {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_URL_LENGTH) throw bad(`url is required (at most ${MAX_URL_LENGTH} characters)`);
  let u;
  try {
    u = new URL(v);
  } catch {
    throw bad("url is not a valid URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw bad("url must be http or https");
  if (u.username || u.password) throw bad("url must not contain credentials");
  if (u.hash) throw bad("url must not contain a fragment");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(v)) throw bad("url must not contain whitespace or control characters");
  return u;
}

/** 請求內容的雜湊（去重用）：正規化後的 JSON 字串取 sha256；不保存任何明文 */
function requestHashOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

module.exports = {
  InputError,
  METHODS,
  MAX_BODY_BYTES,
  UUID_RE,
  cleanText,
  cleanReason,
  parseProvider,
  parsePath,
  parseMethod,
  parseBody,
  parseAmount,
  parseLimit,
  parseProviderQuery,
  MAX_PROVIDER_QUERY,
  parseMacaroonId,
  parseRequestId,
  parseDeviceId,
  parseExactUrl,
  requestHashOf,
};
