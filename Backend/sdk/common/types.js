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

// ── 支出委託（Spending Mandate；AGENT_MANDATE_PLAN_2026-12 第 3 節）──
// 擁有者簽一份委託，授權一把「委派金鑰」在額度內代為簽發 LockAuthorization。三個型別都用 domain A（同 LockAuthorization），
// 欄位順序必須與 foundry/src/lib/X402Types.sol 完全一致；型別字串一經定案不再修改（新欄位用新的型別名稱）。
// mandateHash 是完整的 EIP-712 digest（含 domain），也就是鏈上的委託編號。

const SPENDING_MANDATE_FIELDS = [
  { name: "owner", type: "address" },
  { name: "delegate", type: "address" },
  { name: "maxPerLock", type: "uint256" },
  { name: "totalCap", type: "uint256" },
  { name: "validAfter", type: "uint64" },
  { name: "expiresAt", type: "uint64" },
  { name: "registerBy", type: "uint64" },
  { name: "salt", type: "bytes32" },
];

// 擁有者簽
const SPENDING_MANDATE_TYPES = { SpendingMandate: SPENDING_MANDATE_FIELDS };

// 委派金鑰簽：proof of possession，證明登記的委派地址確實由持有金鑰者同意
const DELEGATE_ACCEPTANCE_TYPES = { DelegateAcceptance: [{ name: "mandateHash", type: "bytes32" }] };

// 擁有者簽：巢狀結構，錢包會顯示委託內容。ethers 與錢包需要把被引用的 struct 一併列在 types 內
const REVOKE_MANDATE_TYPES = {
  RevokeMandate: [{ name: "mandate", type: "SpendingMandate" }],
  SpendingMandate: SPENDING_MANDATE_FIELDS,
};

// 合約常數的鏡像（foundry Vault：登記時要求）
const MAX_MANDATE_DURATION = 30 * 24 * 3600; // 委託最長期間（秒）
const UINT96_MAX = (1n << 96n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;

/** 欄位正規化：位址轉 EIP-55、數字轉 BigInt、salt 轉小寫；不檢查範圍（見 validateMandateFields） */
function normalizeMandate(m) {
  if (!isBytes32(m.salt)) throw new Error("salt must be bytes32 hex");
  return {
    owner: ethers.getAddress(m.owner),
    delegate: ethers.getAddress(m.delegate),
    maxPerLock: BigInt(m.maxPerLock),
    totalCap: BigInt(m.totalCap),
    validAfter: BigInt(m.validAfter),
    expiresAt: BigInt(m.expiresAt),
    registerBy: BigInt(m.registerBy),
    salt: m.salt.toLowerCase(),
  };
}

/** 給錢包的訊息（數字一律十進位字串，避免 JSON 傳遞時失去精度） */
function _mandateMessage(m) {
  const n = normalizeMandate(m);
  return {
    owner: n.owner,
    delegate: n.delegate,
    maxPerLock: n.maxPerLock.toString(),
    totalCap: n.totalCap.toString(),
    validAfter: n.validAfter.toString(),
    expiresAt: n.expiresAt.toString(),
    registerBy: n.registerBy.toString(),
    salt: n.salt,
  };
}

/** 委託編號 = SpendingMandate 的完整 EIP-712 digest（含 domain）。domain 參數是 domain(chainId, vault) 的回傳值 */
function mandateHash(domain, mandate) {
  return ethers.TypedDataEncoder.hash(domain, SPENDING_MANDATE_TYPES, normalizeMandate(mandate));
}

/** 委派金鑰簽的 DelegateAcceptance 的 digest */
function delegateAcceptanceDigest(domain, hash) {
  if (!isBytes32(hash)) throw new Error("mandateHash must be bytes32 hex");
  return ethers.TypedDataEncoder.hash(domain, DELEGATE_ACCEPTANCE_TYPES, { mandateHash: hash.toLowerCase() });
}

/** 擁有者簽的 RevokeMandate 的 digest */
function revokeMandateDigest(domain, mandate) {
  return ethers.TypedDataEncoder.hash(domain, REVOKE_MANDATE_TYPES, { mandate: normalizeMandate(mandate) });
}

/** 給錢包簽的完整 typed data（owner 簽 SpendingMandate） */
function buildSpendingMandateTypedData(domain, mandate) {
  return { domain, types: SPENDING_MANDATE_TYPES, primaryType: "SpendingMandate", message: _mandateMessage(mandate) };
}

/** 給委派金鑰簽的 typed data（DelegateAcceptance） */
function buildDelegateAcceptanceTypedData(domain, hash) {
  if (!isBytes32(hash)) throw new Error("mandateHash must be bytes32 hex");
  return { domain, types: DELEGATE_ACCEPTANCE_TYPES, primaryType: "DelegateAcceptance", message: { mandateHash: hash.toLowerCase() } };
}

/** 給擁有者簽的 typed data（RevokeMandate，巢狀） */
function buildRevokeMandateTypedData(domain, mandate) {
  return { domain, types: REVOKE_MANDATE_TYPES, primaryType: "RevokeMandate", message: { mandate: _mandateMessage(mandate) } };
}

/** 非負整數（number 必須是安全整數；字串必須是不含前導 0 的十進位）；否則回傳 null */
function _nonNegBigInt(v) {
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string") return /^(0|[1-9][0-9]*)$/.test(v) ? BigInt(v) : null;
  return null;
}

/**
 * 登記時的「欄位」規則（與鏈上 registerMandate 第 4 步相同，不含任何與現在時間有關的檢查；時間見 checkMandateTime）：
 * owner、delegate 非 0 且不同；maxPerLock、totalCap 非 0、不超過 uint96 最大值、maxPerLock ≤ totalCap；validAfter < expiresAt。
 * @returns {{ok: true, mandate: object} | {ok: false, code: string, message: string}} 第一個不符的規則（依鏈上檢查順序）
 */
function validateMandateFields(m) {
  const bad = (code, message) => ({ ok: false, code, message });
  if (!m || typeof m !== "object") return bad("malformed", "mandate must be an object");
  // 數字欄位先嚴格解析：BigInt() 會接受負數、十六進位與前後空白，不能直接用
  const nums = {};
  for (const k of ["maxPerLock", "totalCap", "validAfter", "expiresAt", "registerBy"]) {
    nums[k] = _nonNegBigInt(m[k]);
    if (nums[k] === null) return bad("malformed", `${k} must be a non-negative integer`);
  }
  for (const k of ["validAfter", "expiresAt", "registerBy"]) {
    if (nums[k] > UINT64_MAX) return bad("malformed", `${k} exceeds uint64`);
  }
  let n;
  try {
    n = normalizeMandate({ ...m, ...nums });
  } catch (e) {
    return bad("malformed", e.shortMessage || e.message);
  }
  if (n.owner === ethers.ZeroAddress) return bad("owner_zero", "owner must not be the zero address");
  if (n.delegate === ethers.ZeroAddress) return bad("delegate_zero", "delegate must not be the zero address");
  if (n.delegate === n.owner) return bad("delegate_is_owner", "delegate must differ from owner");
  if (n.maxPerLock === 0n) return bad("max_per_lock_zero", "maxPerLock must be non-zero");
  if (n.totalCap === 0n) return bad("total_cap_zero", "totalCap must be non-zero");
  if (n.maxPerLock > UINT96_MAX) return bad("max_per_lock_too_large", "maxPerLock exceeds uint96");
  if (n.totalCap > UINT96_MAX) return bad("total_cap_too_large", "totalCap exceeds uint96");
  if (n.maxPerLock > n.totalCap) return bad("max_per_lock_above_total_cap", "maxPerLock must not exceed totalCap");
  if (n.validAfter >= n.expiresAt) return bad("valid_window_empty", "validAfter must be earlier than expiresAt");
  return { ok: true, mandate: n };
}

/**
 * 登記時與「現在」有關的規則（與鏈上 registerMandate 第 5 步相同）：
 * now ≤ registerBy；now < expiresAt；expiresAt ≤ now + MAX_MANDATE_DURATION（30 天）。validAfter 不限制過去。
 * @param {object} m 委託（欄位已通過 validateMandateFields）
 * @param {number|bigint} nowSec 以秒為單位的現在時間（鏈上為 block.timestamp）
 * @returns {{ok: true} | {ok: false, code: string, message: string}}
 */
function checkMandateTime(m, nowSec) {
  const bad = (code, message) => ({ ok: false, code, message });
  const now = BigInt(nowSec);
  if (now > BigInt(m.registerBy)) return bad("register_by_passed", "registerBy has passed");
  if (now >= BigInt(m.expiresAt)) return bad("expired", "mandate has already expired");
  if (BigInt(m.expiresAt) > now + BigInt(MAX_MANDATE_DURATION)) return bad("duration_too_long", "expiresAt is more than 30 days away");
  return { ok: true };
}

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
  SPENDING_MANDATE_TYPES,
  DELEGATE_ACCEPTANCE_TYPES,
  REVOKE_MANDATE_TYPES,
  MAX_MANDATE_DURATION,
  UINT96_MAX,
  normalizeMandate,
  mandateHash,
  delegateAcceptanceDigest,
  revokeMandateDigest,
  buildSpendingMandateTypedData,
  buildDelegateAcceptanceTypedData,
  buildRevokeMandateTypedData,
  validateMandateFields,
  checkMandateTime,
  macaroonIdToBytes32,
  isBytes32,
  normalizeSignature,
  normalizeLockAuth,
  encodeHeader,
  decodeHeader,
};
