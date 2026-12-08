// sdk/common/providerProfile.js
// 供應商商家資料（ProviderProfile；規格 v3 §6.5）：欄位規則、EIP-712 型別與 digest、簽名驗證。
// Gateway（驗證與保存）與供應商端、前端（組出與簽署）共用這一份規則；
// 共用向量在 Backend/test/fixtures/provider-profile-vectors.json，前端以同一份向量驗證自己的實作。
//
// 商家資料只存在 Gateway 的資料庫（鏈上 Registry 只存端點、E2EE 公鑰與質押），由供應商以 domain A 簽名：
// Gateway 不能竄改內容，但可以選擇不提供；合約不驗證這份簽名。內容是不可信的文字（顯示時須當成純文字，不得當成 HTML 或指令）。
//
// ── EIP-712 ──
//
//   domain A：{ name: "X402", version: "1", chainId, verifyingContract: Vault }（與 LockAuthorization 相同；型別名稱不同，簽名不能互相冒用）
//   ProviderProfile(address provider,string name,string description,uint256 refPrice,string priceNote,string website,uint256 version,uint256 issuedAt)
//   簽名者必須等於 provider；只支援 EOA 簽名（65 bytes；接受 64 bytes 的 EIP-2098 形式，一律展開後才驗證）。
//
// ── 欄位規則（validateProviderProfile）──
//
//   provider     EIP-55 位址（接受全小寫或正確的混合大小寫），非零位址
//   name         必填，1～60 個字元
//   description  必填，1～500 個字元；可含換行
//   refPrice     每次呼叫的參考單價，USDC 最小單位（6 位小數）的十進位整數字串，> 0 且 ≤ 1,000,000 USDC（"1000000000000"）。
//                只供參考：實際收費以供應商的 402 回應為準，協議與 Gateway 都不以它收費或限制
//   priceNote    選填，0～200 個字元；可含換行
//   website      選填：空字串，或 https:// 開頭、可被 WHATWG URL 解析、長度 ≤ 200、不含帳密與空白
//   version      正整數，第一份為 1；Gateway 要求恰為現行版本加 1（避免被很大的版本號卡住）
//   issuedAt     正整數，Unix 秒；Gateway 拒絕超過伺服器時間 + 300 秒者，只作稽核與顯示，不參與排序
//
//   - 字數以 Unicode code point 計；所有字串拒絕控制字元（換行 "\n" 只允許在 description 與 priceNote），也拒絕不成對的代理碼位（無法編成 UTF-8）。
//   - 簽名涵蓋的是使用者送來的原字串：不合規就拒絕，不自動修剪或改寫。前後有空白（String.prototype.trim 會去掉的字元）也視為不合規，
//     由簽署端先修剪；name、description 修剪後必須非空。
//   - 未列出的欄位一律拒絕；priceNote、website 省略時視為空字串（簽名也必須簽空字串）。
//
// 只依賴 ethers 與 Node 內建模組（不引用 Backend/src 或 agent-service）。

"use strict";

const { ethers } = require("ethers");
const { normalizeSignature } = require("./types");

const PROVIDER_PROFILE_TYPES = {
  ProviderProfile: [
    { name: "provider", type: "address" },
    { name: "name", type: "string" },
    { name: "description", type: "string" },
    { name: "refPrice", type: "uint256" },
    { name: "priceNote", type: "string" },
    { name: "website", type: "string" },
    { name: "version", type: "uint256" },
    { name: "issuedAt", type: "uint256" },
  ],
};

const PROFILE_LIMITS = Object.freeze({
  nameMax: 60,
  descriptionMax: 500,
  priceNoteMax: 200,
  websiteMax: 200,
  refPriceMax: 1_000_000_000_000n, // 1,000,000 USDC（6 位小數）
  maxVersion: Number.MAX_SAFE_INTEGER,
});

/** 欄位名稱（依型別順序）；請求本文只允許這些欄位加 signature */
const PROFILE_FIELDS = Object.freeze(PROVIDER_PROFILE_TYPES.ProviderProfile.map((f) => f.name));

// 控制字元：C0（含 DEL）與 C1。"\n" 另外判斷
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_EXCEPT_LF_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/;

/** 取字元數（Unicode code point） */
function codePointLength(s) {
  let n = 0;
  for (const _ of s) n++; // eslint-disable-line no-unused-vars
  return n;
}

function bad(path, reason, message) {
  return { ok: false, path, reason, message };
}

/**
 * 檢查一個字串欄位；通過回傳 null，否則回傳錯誤。
 * @param {{required: boolean, max: number, allowLf: boolean}} rule
 */
function checkText(path, v, { required, max, allowLf }) {
  if (typeof v !== "string") return bad(path, "invalid_type", `${path} must be a string`);
  if (!v.isWellFormed()) return bad(path, "invalid_encoding", `${path} contains an unpaired surrogate`);
  if ((allowLf ? CONTROL_EXCEPT_LF_RE : CONTROL_RE).test(v)) {
    return bad(path, "control_character", `${path} must not contain control characters${allowLf ? " other than line feed" : ""}`);
  }
  if (v.trim() === "") {
    if (required) return bad(path, "empty", `${path} is required`);
    return v.length === 0 ? null : bad(path, "not_trimmed", `${path} must not start or end with whitespace`);
  }
  if (v !== v.trim()) return bad(path, "not_trimmed", `${path} must not start or end with whitespace`);
  if (codePointLength(v) > max) return bad(path, "too_long", `${path} must be at most ${max} characters`);
  return null;
}

function checkWebsite(v) {
  const err = checkText("website", v, { required: false, max: PROFILE_LIMITS.websiteMax, allowLf: false });
  if (err) return err;
  if (v === "") return null;
  if (!v.startsWith("https://")) return bad("website", "not_https", "website must be empty or start with https://");
  if (/\s/.test(v)) return bad("website", "invalid_url", "website must not contain whitespace");
  let u;
  try {
    u = new URL(v);
  } catch {
    return bad("website", "invalid_url", "website is not a valid URL");
  }
  if (u.protocol !== "https:" || u.hostname === "") return bad("website", "invalid_url", "website is not a valid https URL");
  if (u.username !== "" || u.password !== "") return bad("website", "invalid_url", "website must not contain credentials");
  return null;
}

/** 正整數：安全整數的 number，或不含前導 0 的十進位字串；回傳 BigInt，否則 null */
function positiveInt(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null;
  if (typeof v === "string") return /^[1-9][0-9]{0,15}$/.test(v) ? BigInt(v) : null;
  return null;
}

/**
 * 驗證並正規化商家資料欄位。
 * @param {object} fields { provider, name, description, refPrice, priceNote?, website?, version, issuedAt }
 * @returns {{ok: true, fields: object} | {ok: false, path: string, reason: string, message: string}}
 *   成功時 fields 是正規化後的欄位：provider 為 EIP-55、refPrice 為十進位字串、version 與 issuedAt 為 number、
 *   priceNote 與 website 缺少時補空字串；文字欄位一字不改。失敗時 path 是出錯的欄位，reason 是機器可讀的原因
 */
function validateProviderProfile(fields) {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return bad("", "invalid_type", "profile must be an object");
  for (const k of Object.keys(fields)) {
    if (!PROFILE_FIELDS.includes(k)) {
      const shown = k.length > 64 ? `${k.slice(0, 64)}...` : k; // 回應不原樣回傳過長的欄位名稱
      return bad(shown, "unknown_field", `unknown field: ${shown}`);
    }
  }
  for (const k of ["provider", "name", "description", "refPrice", "version", "issuedAt"]) {
    if (fields[k] === undefined) return bad(k, "missing_field", `${k} is required`);
  }

  const p = fields.provider;
  if (typeof p !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(p)) return bad("provider", "invalid_address", "provider must be a 0x-prefixed 20-byte hex address");
  let provider;
  try {
    provider = ethers.getAddress(p); // 混合大小寫時驗證 EIP-55 校驗和
  } catch {
    return bad("provider", "invalid_address", "provider has an invalid EIP-55 checksum");
  }
  if (provider === ethers.ZeroAddress) return bad("provider", "zero_address", "provider must not be the zero address");

  const priceNote = fields.priceNote === undefined ? "" : fields.priceNote;
  const website = fields.website === undefined ? "" : fields.website;
  const err =
    checkText("name", fields.name, { required: true, max: PROFILE_LIMITS.nameMax, allowLf: false }) ||
    checkText("description", fields.description, { required: true, max: PROFILE_LIMITS.descriptionMax, allowLf: true }) ||
    checkText("priceNote", priceNote, { required: false, max: PROFILE_LIMITS.priceNoteMax, allowLf: true }) ||
    checkWebsite(website);
  if (err) return err;

  // refPrice 只接受十進位字串（超過 JS 安全整數的金額不能用 number 傳遞）
  if (typeof fields.refPrice !== "string" || !/^[1-9][0-9]*$/.test(fields.refPrice)) {
    return bad("refPrice", "invalid_amount", "refPrice must be a positive decimal integer string (USDC micro-units)");
  }
  if (fields.refPrice.length > 13 || BigInt(fields.refPrice) > PROFILE_LIMITS.refPriceMax) {
    return bad("refPrice", "ref_price_too_large", "refPrice must not exceed 1000000000000 (1,000,000 USDC)");
  }

  const version = positiveInt(fields.version);
  if (version === null) return bad("version", "invalid_version", "version must be a positive integer");
  const issuedAt = positiveInt(fields.issuedAt);
  if (issuedAt === null) return bad("issuedAt", "invalid_issued_at", "issuedAt must be a positive integer (Unix seconds)");

  return {
    ok: true,
    fields: {
      provider,
      name: fields.name,
      description: fields.description,
      refPrice: fields.refPrice,
      priceNote,
      website,
      version: Number(version),
      issuedAt: Number(issuedAt),
    },
  };
}

class ProviderProfileError extends Error {
  constructor(v) {
    super(`${v.path || "profile"}: ${v.message}`);
    this.name = "ProviderProfileError";
    this.path = v.path;
    this.reason = v.reason;
  }
}

/** 驗證不過就拋出 ProviderProfileError；通過回傳正規化的欄位 */
function assertProviderProfile(fields) {
  const v = validateProviderProfile(fields);
  if (!v.ok) throw new ProviderProfileError(v);
  return v.fields;
}

/** domain 參數是 types.domain(chainId, vault) 的回傳值（也接受 { chainId, vault }） */
function _domain(d) {
  if (!d || typeof d !== "object") throw new Error("domain is required");
  const vault = d.verifyingContract ?? d.vault;
  return { name: "X402", version: "1", chainId: Number(d.chainId), verifyingContract: ethers.getAddress(vault) };
}

/** typed data 的訊息：數字欄位一律十進位字串（避免 JSON 傳遞時失去精度）。欄位不合規會拋出 ProviderProfileError */
function providerProfileMessage(fields) {
  const f = assertProviderProfile(fields);
  return {
    provider: f.provider,
    name: f.name,
    description: f.description,
    refPrice: f.refPrice,
    priceNote: f.priceNote,
    website: f.website,
    version: String(f.version),
    issuedAt: String(f.issuedAt),
  };
}

/** 給錢包簽的完整 typed data */
function buildProviderProfileTypedData(domain, fields) {
  return { domain: _domain(domain), types: PROVIDER_PROFILE_TYPES, primaryType: "ProviderProfile", message: providerProfileMessage(fields) };
}

/** ProviderProfile 的 EIP-712 digest（欄位不合規會拋出 ProviderProfileError） */
function providerProfileDigest(domain, fields) {
  return ethers.TypedDataEncoder.hash(_domain(domain), PROVIDER_PROFILE_TYPES, providerProfileMessage(fields));
}

/**
 * 還原簽署者（EIP-55 位址）。簽名先正規化（65 bytes、low-s）；簽名或欄位不合法會拋錯。
 */
function recoverProviderProfileSigner(domain, fields, signature) {
  return ethers.recoverAddress(providerProfileDigest(domain, fields), normalizeSignature(signature));
}

/**
 * 簽名是否出自 provider 本人。任何無法驗證的情況（欄位不合規、簽名格式錯誤、還原出別人）一律回傳 false，不拋錯。
 * @returns {boolean}
 */
function verifyProviderProfile(domain, fields, signature) {
  try {
    const f = assertProviderProfile(fields);
    return recoverProviderProfileSigner(domain, f, signature) === f.provider;
  } catch {
    return false;
  }
}

module.exports = {
  PROVIDER_PROFILE_TYPES,
  PROFILE_LIMITS,
  PROFILE_FIELDS,
  ProviderProfileError,
  codePointLength,
  validateProviderProfile,
  assertProviderProfile,
  providerProfileMessage,
  buildProviderProfileTypedData,
  providerProfileDigest,
  recoverProviderProfileSigner,
  verifyProviderProfile,
};
