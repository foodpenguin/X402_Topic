// src/siwe/message.js
// EIP-4361（Sign-In with Ethereum）訊息的嚴格解析與組裝。不使用 siwe 套件。
//
// 嚴格的意思：只接受 EIP-4361 的 ABNF 規定的格式（換行只能是 LF、欄位順序固定、版本是 "1"、位址是 EIP-55 校驗和），
// 任何多餘或缺少的行、多餘的空白一律拒絕，使「簽的是什麼」只有一種讀法。
//
//   [scheme "://"] domain " wants you to sign in with your Ethereum account:"
//   address
//
//   [statement]
//
//   URI: uri
//   Version: 1
//   Chain ID: chain-id
//   Nonce: nonce
//   Issued At: issued-at
//   [Expiration Time: ...]
//   [Not Before: ...]
//   [Request ID: ...]
//   [Resources:
//   - uri ...]

"use strict";

const { ethers } = require("ethers");

const HEADER_SUFFIX = " wants you to sign in with your Ethereum account:";
// RFC 3339 的 date-time（EIP-4361 的 issued-at 等欄位）
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const NONCE_RE = /^[a-zA-Z0-9]{8,}$/;
const MAX_MESSAGE_LENGTH = 4096;

class SiweError extends Error {
  /** @param {string} code 機器可讀的失敗原因 */
  constructor(code, message) {
    super(message || code);
    this.name = "SiweError";
    this.code = code;
  }
}

function parseTime(field, value) {
  if (!RFC3339.test(value)) throw new SiweError("invalid_message", `${field} 不是 RFC 3339 時間：${value}`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new SiweError("invalid_message", `${field} 無法解析：${value}`);
  return ms;
}

/**
 * 解析 EIP-4361 訊息。失敗拋 SiweError('invalid_message')。
 * @returns {{ scheme: string|null, domain: string, address: string, statement: string|null, uri: string, version: string,
 *   chainId: number, nonce: string, issuedAt: string, expirationTime: string|null, notBefore: string|null,
 *   requestId: string|null, resources: string[] }}
 */
function parseSiweMessage(message) {
  if (typeof message !== "string" || message.length === 0 || message.length > MAX_MESSAGE_LENGTH) {
    throw new SiweError("invalid_message", "訊息缺少或長度不合");
  }
  if (message.includes("\r")) throw new SiweError("invalid_message", "只接受 LF 換行");
  const lines = message.split("\n");
  let i = 0;
  const next = () => {
    if (i >= lines.length) throw new SiweError("invalid_message", "訊息提早結束");
    return lines[i++];
  };

  // 第一行：[scheme "://"] domain " wants you to sign in with your Ethereum account:"
  const first = next();
  if (!first.endsWith(HEADER_SUFFIX)) throw new SiweError("invalid_message", "第一行格式錯誤");
  let authority = first.slice(0, -HEADER_SUFFIX.length);
  let scheme = null;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(authority);
  if (m) {
    scheme = m[1];
    authority = m[2];
  }
  // domain 是 RFC 3986 的 authority：不允許空白、斜線、@（帳號）、問號與井號
  if (!authority || /[\s/@?#]/.test(authority)) throw new SiweError("invalid_message", "domain 格式錯誤");
  const domain = authority;

  const address = next();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new SiweError("invalid_message", "位址格式錯誤");
  let checksummed;
  try {
    checksummed = ethers.getAddress(address);
  } catch {
    throw new SiweError("invalid_message", "位址校驗和錯誤");
  }
  if (checksummed !== address) throw new SiweError("invalid_message", "位址必須是 EIP-55 校驗和格式");

  if (next() !== "") throw new SiweError("invalid_message", "位址後面必須是空行");

  // [statement LF] LF
  let statement = null;
  let line = next();
  if (line !== "") {
    statement = line;
    if (next() !== "") throw new SiweError("invalid_message", "statement 後面必須是空行");
    line = next();
  } else {
    // 沒有 statement：兩個連續的空行，第二個空行是 URI 之前的那一行
    line = next();
  }
  // 此時 line 應該是 "URI: ..."
  const field = (label, value) => {
    const prefix = `${label}: `;
    if (!value.startsWith(prefix)) throw new SiweError("invalid_message", `預期 "${label}:" 欄位`);
    const v = value.slice(prefix.length);
    if (v === "" || /^\s|\s$/.test(v)) throw new SiweError("invalid_message", `${label} 的值格式錯誤`);
    return v;
  };

  const uri = field("URI", line);
  const version = field("Version", next());
  const chainIdText = field("Chain ID", next());
  if (!/^[1-9]\d{0,15}$/.test(chainIdText)) throw new SiweError("invalid_message", "Chain ID 格式錯誤");
  const chainId = Number(chainIdText);
  if (!Number.isSafeInteger(chainId)) throw new SiweError("invalid_message", "Chain ID 過大");
  const nonce = field("Nonce", next());
  const issuedAt = field("Issued At", next());

  let expirationTime = null;
  let notBefore = null;
  let requestId = null;
  const resources = [];
  // 選填欄位依固定順序出現
  let peek = i < lines.length ? lines[i] : null;
  if (peek !== null && peek.startsWith("Expiration Time: ")) {
    expirationTime = field("Expiration Time", next());
    peek = i < lines.length ? lines[i] : null;
  }
  if (peek !== null && peek.startsWith("Not Before: ")) {
    notBefore = field("Not Before", next());
    peek = i < lines.length ? lines[i] : null;
  }
  if (peek !== null && peek.startsWith("Request ID: ")) {
    requestId = field("Request ID", next());
    peek = i < lines.length ? lines[i] : null;
  }
  if (peek !== null && peek === "Resources:") {
    next();
    while (i < lines.length) {
      const r = lines[i];
      if (!r.startsWith("- ") || r.length <= 2 || /\s/.test(r.slice(2))) throw new SiweError("invalid_message", "Resources 格式錯誤");
      resources.push(r.slice(2));
      i++;
    }
    if (resources.length === 0) throw new SiweError("invalid_message", "Resources 不可為空");
  }
  if (i !== lines.length) throw new SiweError("invalid_message", "訊息結尾有多餘內容");

  return { scheme, domain, address, statement, uri, version, chainId, nonce, issuedAt, expirationTime, notBefore, requestId, resources };
}

/**
 * 組裝 EIP-4361 訊息（主控台與測試使用；服務端只驗證、不組裝給別人簽）。
 * 參數的名稱與 parseSiweMessage 的回傳相同。
 */
function buildSiweMessage({ scheme, domain, address, statement, uri, version = "1", chainId, nonce, issuedAt, expirationTime, notBefore, requestId, resources }) {
  const head = `${scheme ? `${scheme}://` : ""}${domain}${HEADER_SUFFIX}`;
  const lines = [head, address, "", ...(statement ? [statement, ""] : [""]), `URI: ${uri}`, `Version: ${version}`, `Chain ID: ${chainId}`, `Nonce: ${nonce}`, `Issued At: ${issuedAt}`];
  if (expirationTime) lines.push(`Expiration Time: ${expirationTime}`);
  if (notBefore) lines.push(`Not Before: ${notBefore}`);
  if (requestId) lines.push(`Request ID: ${requestId}`);
  if (resources && resources.length) lines.push("Resources:", ...resources.map((r) => `- ${r}`));
  return lines.join("\n");
}

module.exports = { parseSiweMessage, buildSiweMessage, parseTime, SiweError, NONCE_RE, RFC3339 };
