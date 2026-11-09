// examples/agent-mcp/inputs.js
// 工具輸入的檢查。檢查不通過一律是 BAD_INPUT；通過的值已正規化（checksum 位址、大寫 method、BigInt 金額）。

"use strict";

const { ethers } = require("ethers");
const { ToolError } = require("./errors");

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PATH_LENGTH = 2048;

const bad = (message) => new ToolError("BAD_INPUT", message);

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
  if (decoded.split("/").includes("..") || decoded.includes("\\") || /[\u0000-\u001f\u007f]/.test(decoded)) throw bad("path must not contain .. segments");
  return v;
}

function parseMethod(v) {
  const m = String(v === undefined || v === null ? "POST" : v).toUpperCase();
  if (!METHODS.includes(m)) throw bad(`method must be one of ${METHODS.join(", ")}`);
  return m;
}

/** GET 不得帶 body；body 序列化後不得超過 64 KiB。回傳 { body, bytes }（沒有 body 時 body 為 undefined） */
function parseBody(method, body) {
  if (body === undefined || body === null) return { body: undefined, bytes: 0 };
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
  return { body, bytes };
}

/** 金額：十進位整數字串，或安全整數。回傳 BigInt */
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

/** ISO 時間（有時區或 Z）。回傳毫秒時間戳；undefined 表示不限 */
function parseSince(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(v)) throw bad("since must be an ISO 8601 time, e.g. 2026-11-08T00:00:00Z");
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw bad("since is not a valid time");
  return t;
}

/** 憑證 ID：UUID 或 bytes32 雜湊（檔名只會用雜湊，這裡拒絕其他任何形式） */
function parseMacaroonId(v) {
  if (typeof v !== "string") throw bad("macaroonId must be a credential UUID or a 0x-prefixed bytes32 hash");
  if (/^0x[0-9a-fA-F]{64}$/.test(v) || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v)) return v.toLowerCase();
  throw bad("macaroonId must be a credential UUID or a 0x-prefixed bytes32 hash");
}

module.exports = { parseProvider, parsePath, parseMethod, parseBody, parseAmount, parseLimit, parseSince, parseMacaroonId, METHODS, MAX_BODY_BYTES };
