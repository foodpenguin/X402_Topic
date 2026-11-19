// sdk/common/types.js
// x402 支付憑證的共用定義（規格 v3 §4、§15）。供應商與代理端的參考實作共用這一份。
//
// 本目錄（sdk/）是**獨立的參考實作**：只依賴 ethers 與 Node 內建模組，不引用 Gateway 的任何程式（src/），
// 也不需要 Gateway 的任何秘密。供應商可以原樣使用，或依此在自己的系統內實作。
//
// EIP-712 型別必須與 foundry/src/lib/X402Types.sol 及 src/core/eip712.js 完全一致
// （一致性由 test/unit/sdk.test.js 比對）。Domain 以 **Vault 位址**為 verifyingContract。

"use strict";

const { ethers } = require("ethers");

// x402 scheme 名稱（D23）：2026-11-19 以前叫 "batch-settlement"，與官方 x402 同名綁定撞名而改名。
// 舊名在過渡期仍接受讀取；新產生的一律用新名。名稱不在任何簽名內。
const SCHEME = "settle402-batch";
const LEGACY_SCHEMES = Object.freeze(["batch-settlement"]);
// 官方 x402 的 exact scheme（EVM 上預設以 EIP-3009 transferWithAuthorization 付款，見 ./eip3009.js）
const EXACT_SCHEME = "exact";

/** 這個 scheme 名稱是否代表本專案的批次結算（含過渡期的舊名） */
function isSettleScheme(name) {
  return name === SCHEME || LEGACY_SCHEMES.includes(name);
}
const X402_VERSION = 2;
const EVIDENCE_VERSION = "x402-evidence-v3";

// x402 v2 的 HTTP 標頭（base64 編碼的 JSON；對照 coinbase/x402 specs/transports-v2/http.md，2026-10 查閱）
const HEADERS = {
  PAYMENT_REQUIRED: "PAYMENT-REQUIRED", // 402 回應：付款條件
  PAYMENT_SIGNATURE: "PAYMENT-SIGNATURE", // 請求：付款憑證（PaymentPayload）
  PAYMENT_RESPONSE: "PAYMENT-RESPONSE", // 回應：付款處理結果
  // 以下為本專案的會話協議（規格 v3 §15），不屬於 x402 標準
  SESSION: "X402-SESSION", // 請求：使用者對會話金鑰的授權
  VOUCHER: "X402-VOUCHER", // 請求：會話金鑰對本次呼叫與累計金額的簽名
  RECEIPT: "X402-RECEIPT", // 回應：供應商對累計金額與回應內容的簽名
};

const E2EE_CONTENT_TYPE = "application/x402-e2ee+json";

function domain(chainId, vault) {
  return { name: "X402", version: "1", chainId: Number(chainId), verifyingContract: ethers.getAddress(vault) };
}

// ── 鏈上會驗證的型別（欄位順序必須與 Solidity struct 相同）──

const LOCK_AUTHORIZATION_TYPES = {
  LockAuthorization: [
    { name: "user", type: "address" },
    { name: "provider", type: "address" },
    { name: "macaroonId", type: "bytes32" },
    { name: "maxCap", type: "uint256" },
    { name: "chainId", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

const USAGE_REPORT_TYPES = {
  UsageReport: [
    { name: "macaroonId", type: "bytes32" },
    { name: "actualAmount", type: "uint256" },
    { name: "reportedAt", type: "uint256" },
  ],
};

// ── 會話協議的型別（只在鏈下、點對點使用；合約與 Gateway 都不驗證）──
// 與上面的型別共用 domain（綁定鏈與 Vault 部署），型別名稱不同，簽名不能互相冒用。

const SESSION_KEY_TYPES = {
  SessionKey: [
    { name: "macaroonId", type: "bytes32" },
    { name: "sessionKey", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
};

const VOUCHER_TYPES = {
  Voucher: [
    { name: "macaroonId", type: "bytes32" },
    { name: "seq", type: "uint256" },
    { name: "cumulativeAmount", type: "uint256" },
    { name: "requestHash", type: "bytes32" },
  ],
};

const RECEIPT_TYPES = {
  Receipt: [
    { name: "macaroonId", type: "bytes32" },
    { name: "seq", type: "uint256" },
    { name: "cumulativeAmount", type: "uint256" },
    { name: "responseHash", type: "bytes32" },
  ],
};

// PostgreSQL UUID ↔ bytes32 = keccak256(utf8(uuid 小寫字串))
function macaroonIdToBytes32(uuid) {
  return ethers.keccak256(ethers.toUtf8Bytes(String(uuid).toLowerCase()));
}

function isBytes32(v) {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

/** 轉成鏈上可驗證的標準簽名：65 bytes、low-s、v ∈ {27, 28}；拒絕 high-s 與無法解析者 */
function normalizeSignature(sig) {
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) throw new Error("signature must be a hex string");
  const len = (sig.length - 2) / 2;
  if (len !== 64 && len !== 65) throw new Error(`invalid signature length: ${len}`);
  return ethers.Signature.from(sig).serialized.toLowerCase();
}

function normalizeLockAuth(a) {
  if (!isBytes32(a.macaroonId)) throw new Error("macaroonId must be bytes32 hex");
  return {
    user: ethers.getAddress(a.user),
    provider: ethers.getAddress(a.provider),
    macaroonId: a.macaroonId.toLowerCase(),
    maxCap: BigInt(a.maxCap),
    chainId: BigInt(a.chainId),
    expiresAt: BigInt(a.expiresAt),
    nonce: BigInt(a.nonce),
  };
}

// ── 標頭編碼 ────────────────────────────────

const _replacer = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

function encodeHeader(obj) {
  return Buffer.from(JSON.stringify(obj, _replacer), "utf8").toString("base64");
}

/** 解不出來時回傳 null（呼叫端視為格式錯誤） */
function decodeHeader(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 16384) return null;
  try {
    const obj = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

module.exports = {
  SCHEME,
  LEGACY_SCHEMES,
  EXACT_SCHEME,
  isSettleScheme,
  X402_VERSION,
  EVIDENCE_VERSION,
  HEADERS,
  E2EE_CONTENT_TYPE,
  domain,
  LOCK_AUTHORIZATION_TYPES,
  USAGE_REPORT_TYPES,
  SESSION_KEY_TYPES,
  VOUCHER_TYPES,
  RECEIPT_TYPES,
  macaroonIdToBytes32,
  isBytes32,
  normalizeSignature,
  normalizeLockAuth,
  encodeHeader,
  decodeHeader,
};
