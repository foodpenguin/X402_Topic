// sdk/common/agentPolicy.js
// 代理政策（AgentPolicy）：文件格式、驗證與正規化、policyHash、EIP-712 簽名（AGENT_MANDATE_PLAN_2026-12 第 5.3 節）。
// Gateway（驗證與保存）、代理服務（執行單次價格上限等）、主控台前端（組出與簽署）共用這一份規則；
// 共用向量在 Backend/test/fixtures/agent-policy-vectors.json，前端以同一份向量驗證自己的實作。
//
// ── 政策文件（policy document，JSON；欄位名稱與型別如下，未列出的欄位一律拒絕）──
//
//   {
//     owner:                        EIP-55 位址（委託擁有者）                                 必填
//     mandateHash:                  bytes32 十六進位（委託編號；政策以 (owner, mandateHash) 為鍵）  必填
//     version:                      正整數，第一份為 1；Gateway 要求 = 現行版本 + 1            必填
//     issuedAt:                     正整數，Unix 秒；只作稽核與顯示，不參與排序                  必填
//     allowedProviders:             供應商位址陣列；預設 []（空 = 不允許任何供應商 = 緊急停用）
//     maxIssuedPerHour:             整份委託每小時最多簽發幾張憑證，0..2^32-1；預設 20
//     maxIssuedPerProviderPerHour:  單一供應商每小時最多簽發幾張，0..2^32-1；預設 5
//     agent: {                      代理服務執行的部分（Gateway 不執行）
//       maxPricePerCall:            單次呼叫價格上限，USDC 6 位小數整數字串（"1000000" = 1 USDC），≥ 1；預設 "1000000"
//       exactHosts:                 允許以 exact 付款的主機（已正規化，見下）陣列；預設 []（不允許）
//       maxCallsPerDay:             每日最多呼叫次數，1..1000000；預設 100
//       threshold: {                門檻條件：自主簽發的上限，超過就改走每張憑證確認
//         maxCapPerCredential:      單張憑證的圈存上限（最壞支出），金額字串，≥ 1；預設 "5000000"
//       }
//     }
//   }
//
// 預設值的選擇：一律保守（fail closed）。沒有列出供應商就不允許任何供應商；金額與次數沿用 agent-service 的預設預算
//（MAX_PRICE_PER_CALL = 1 USDC、MAX_CAP_PER_SESSION = 5 USDC），簽發張數與 agent-service 每家族每小時 20 張的上限同量級。
// `agent`、`agent.threshold` 整段省略時視為全部取預設值；正規化後的文件一律展開所有欄位，所以雜湊不因「省略或寫出預設值」而不同。
//
// 數字規則：文件中只有整數（JS number 的安全整數）與字串；金額一律是十進位字串（不含前導 0、符號、小數點、指數；上限 uint96）。
// 不允許小數、NaN、bigint 以外的數字表示，所以 JCS 的數字序列化不會有歧義。
//
// 正規化（normalizePolicy）：
//   - 位址轉 EIP-55（接受全小寫或正確的混合大小寫；混合大小寫但校驗和錯誤者拒絕）；零位址拒絕；
//   - allowedProviders 去重，依「小寫位址」升冪排序（字串比較）；最多 100 個；
//   - exactHosts：小寫主機名稱，可帶非預設連接埠（host 或 host:port）；不接受協定、路徑、帳密、萬用字元、尾端的點、預設連接埠（:443，因為只用於 https）、
//     非 ASCII（IDN 須先轉成 punycode）；去重後依字串升冪排序；最多 64 個；
//   - mandateHash 轉小寫；
//   - 缺少的欄位補預設值。
//
// ── policyHash 涵蓋什麼 ──
//
//   policyHash = keccak256( UTF-8( JCS( 正規化後的完整政策文件 ) ) )   （JCS = RFC 8785，見 ./jcs.js）
//
//   涵蓋文件的**全部欄位**：owner、mandateHash、version、issuedAt、allowedProviders、兩個簽發上限、整個 agent 區塊。
//   文件本身沒有 `policyHash` 或簽名欄位（出現就當成未知欄位拒絕）；簽名與雜湊都在文件之外：上傳時是 { policy, signature }。
//   所以「排除」的只有 typed data 專有的欄位：`policyHash` 本身（它是雜湊的結果，不能包含自己）與簽名。
//   前端用同一份文件、同樣的正規化與 JCS，就能重算出同一個雜湊（向量見 agent-policy-vectors.json）。
//   雜湊包含 owner、version 等已在 typed data 內直接出現的欄位是刻意的：它讓 policyHash 成為整份文件的內容位址，
//   代理服務讀回「目前生效的 policyHash」就能確認自己拿到的是被簽名的那一份文件。
//
// ── EIP-712 ──
//
//   domain: { name: "Settle402 Agent", version: "1", chainId, verifyingContract: Vault }（與 domain A 不同名，簽名不能互相冒用）
//   AgentPolicy(address owner,bytes32 mandateHash,uint64 version,uint64 issuedAt,address[] allowedProviders,
//               uint32 maxIssuedPerHour,uint32 maxIssuedPerProviderPerHour,bytes32 policyHash)
//   Gateway 實際執行的三項（allowedProviders、兩個簽發上限）直接在 typed data 內，錢包看得到；其餘（agent 區塊）錢包只看得到 policyHash。
//
// 只依賴 ethers 與 Node 內建模組（不引用 Backend/src 或 agent-service）。

"use strict";

const { ethers } = require("ethers");
const { jcsHash } = require("./jcs");
const { normalizeSignature, isBytes32, UINT96_MAX } = require("./types");

const POLICY_DOMAIN_NAME = "Settle402 Agent";
const POLICY_DOMAIN_VERSION = "1";

const AGENT_POLICY_TYPES = {
  AgentPolicy: [
    { name: "owner", type: "address" },
    { name: "mandateHash", type: "bytes32" },
    { name: "version", type: "uint64" },
    { name: "issuedAt", type: "uint64" },
    { name: "allowedProviders", type: "address[]" },
    { name: "maxIssuedPerHour", type: "uint32" },
    { name: "maxIssuedPerProviderPerHour", type: "uint32" },
    { name: "policyHash", type: "bytes32" },
  ],
};

const UINT32_MAX = 4294967295;

const POLICY_LIMITS = Object.freeze({
  maxAllowedProviders: 100,
  maxExactHosts: 64,
  maxHostLength: 253,
  maxCallsPerDay: 1_000_000,
});

/** 預設值（見檔頭）。金額是 USDC 6 位小數的整數字串 */
const POLICY_DEFAULTS = Object.freeze({
  allowedProviders: Object.freeze([]),
  maxIssuedPerHour: 20,
  maxIssuedPerProviderPerHour: 5,
  agent: Object.freeze({
    maxPricePerCall: "1000000",
    exactHosts: Object.freeze([]),
    maxCallsPerDay: 100,
    threshold: Object.freeze({ maxCapPerCredential: "5000000" }),
  }),
});

class PolicyError extends Error {
  /**
   * @param {string} path 出錯欄位，例如 "agent.maxPricePerCall"、"allowedProviders[2]"
   * @param {string} code 機器可讀的原因，例如 "unknown_field"、"invalid_address"
   */
  constructor(path, code, message) {
    super(`${path}: ${message}`);
    this.name = "PolicyError";
    this.path = path;
    this.code = code;
  }
}

function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function expectObject(v, path) {
  if (!isPlainObject(v)) throw new PolicyError(path, "invalid_type", "must be an object");
  return v;
}

/** 只允許列出的欄位；缺少必填欄位也在這裡擋下 */
function checkKeys(obj, path, allowed, required = []) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new PolicyError(path ? `${path}.${k}` : k, "unknown_field", "unknown field");
  }
  for (const k of required) {
    if (obj[k] === undefined) throw new PolicyError(path ? `${path}.${k}` : k, "missing_field", "required field is missing");
  }
}

function parseAddress(v, path) {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new PolicyError(path, "invalid_address", "must be a 0x-prefixed 20-byte hex address");
  let a;
  try {
    a = ethers.getAddress(v); // 混合大小寫時驗證 EIP-55 校驗和
  } catch {
    throw new PolicyError(path, "invalid_address", "invalid EIP-55 checksum");
  }
  if (a === ethers.ZeroAddress) throw new PolicyError(path, "zero_address", "must not be the zero address");
  return a;
}

function parseInt_(v, path, min, max) {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new PolicyError(path, "invalid_integer", "must be an integer number");
  if (v < min || v > max) throw new PolicyError(path, "out_of_range", `must be between ${min} and ${max}`);
  return v;
}

/** USDC 最小單位的金額字串：十進位、不含前導 0、≥ 1、≤ uint96 */
function parseAmount(v, path) {
  if (typeof v !== "string" || !/^[1-9][0-9]{0,28}$/.test(v)) throw new PolicyError(path, "invalid_amount", "must be a positive integer decimal string without leading zeros");
  if (BigInt(v) > UINT96_MAX) throw new PolicyError(path, "invalid_amount", "exceeds uint96");
  return v;
}

/** 正規化的主機：小寫 ASCII 的 host 或 host:port；不含協定、路徑、帳密、萬用字元、尾端的點、預設連接埠 */
function parseHost(v, path) {
  const bad = (msg) => new PolicyError(path, "invalid_host", msg);
  if (typeof v !== "string" || v.length === 0 || v.length > POLICY_LIMITS.maxHostLength + 6) throw bad("must be a non-empty host string");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/.test(v)) {
    throw bad("must be lowercase ASCII host[:port] (no scheme, path, credentials, wildcard or trailing dot; IDN must be punycode)");
  }
  if (!v.includes(".") && !v.startsWith("localhost")) throw bad("must be a fully qualified host name");
  let u;
  try {
    u = new URL(`https://${v}`);
  } catch {
    throw bad("not a valid host");
  }
  // URL 會把主機正規化（去預設連接埠 :443、轉換 IP 的各種寫法、連接埠的前導 0）；輸入必須與正規化結果完全相同
  if (u.host !== v) throw bad(`not normalized (expected "${u.host}")`);
  return v;
}

/**
 * 驗證並正規化政策文件；任何不符都拋 PolicyError。回傳新物件（不改動輸入），欄位齊全、陣列已去重排序。
 * @param {object} doc 政策文件（JSON 解析後的物件）
 * @returns {object} 正規化的文件
 */
function normalizePolicy(doc) {
  expectObject(doc, "policy");
  checkKeys(
    doc,
    "",
    ["owner", "mandateHash", "version", "issuedAt", "allowedProviders", "maxIssuedPerHour", "maxIssuedPerProviderPerHour", "agent"],
    ["owner", "mandateHash", "version", "issuedAt"]
  );

  const owner = parseAddress(doc.owner, "owner");
  if (!isBytes32(doc.mandateHash)) throw new PolicyError("mandateHash", "invalid_bytes32", "must be a 0x-prefixed 32-byte hex string");
  const mandateHash = doc.mandateHash.toLowerCase();
  const version = parseInt_(doc.version, "version", 1, Number.MAX_SAFE_INTEGER);
  const issuedAt = parseInt_(doc.issuedAt, "issuedAt", 1, Number.MAX_SAFE_INTEGER);

  const rawProviders = doc.allowedProviders === undefined ? POLICY_DEFAULTS.allowedProviders : doc.allowedProviders;
  if (!Array.isArray(rawProviders)) throw new PolicyError("allowedProviders", "invalid_type", "must be an array");
  if (rawProviders.length > POLICY_LIMITS.maxAllowedProviders) {
    throw new PolicyError("allowedProviders", "too_many", `at most ${POLICY_LIMITS.maxAllowedProviders} providers`);
  }
  const providerSet = new Map(); // 小寫位址 → EIP-55
  rawProviders.forEach((p, i) => {
    const a = parseAddress(p, `allowedProviders[${i}]`);
    providerSet.set(a.toLowerCase(), a);
  });
  const allowedProviders = [...providerSet.keys()].sort().map((k) => providerSet.get(k));

  const maxIssuedPerHour = doc.maxIssuedPerHour === undefined ? POLICY_DEFAULTS.maxIssuedPerHour : parseInt_(doc.maxIssuedPerHour, "maxIssuedPerHour", 0, UINT32_MAX);
  const maxIssuedPerProviderPerHour =
    doc.maxIssuedPerProviderPerHour === undefined
      ? POLICY_DEFAULTS.maxIssuedPerProviderPerHour
      : parseInt_(doc.maxIssuedPerProviderPerHour, "maxIssuedPerProviderPerHour", 0, UINT32_MAX);

  const a = doc.agent === undefined ? {} : expectObject(doc.agent, "agent");
  checkKeys(a, "agent", ["maxPricePerCall", "exactHosts", "maxCallsPerDay", "threshold"]);
  const maxPricePerCall = a.maxPricePerCall === undefined ? POLICY_DEFAULTS.agent.maxPricePerCall : parseAmount(a.maxPricePerCall, "agent.maxPricePerCall");
  const maxCallsPerDay =
    a.maxCallsPerDay === undefined ? POLICY_DEFAULTS.agent.maxCallsPerDay : parseInt_(a.maxCallsPerDay, "agent.maxCallsPerDay", 1, POLICY_LIMITS.maxCallsPerDay);

  const rawHosts = a.exactHosts === undefined ? POLICY_DEFAULTS.agent.exactHosts : a.exactHosts;
  if (!Array.isArray(rawHosts)) throw new PolicyError("agent.exactHosts", "invalid_type", "must be an array");
  if (rawHosts.length > POLICY_LIMITS.maxExactHosts) throw new PolicyError("agent.exactHosts", "too_many", `at most ${POLICY_LIMITS.maxExactHosts} hosts`);
  const exactHosts = [...new Set(rawHosts.map((h, i) => parseHost(h, `agent.exactHosts[${i}]`)))].sort();

  const t = a.threshold === undefined ? {} : expectObject(a.threshold, "agent.threshold");
  checkKeys(t, "agent.threshold", ["maxCapPerCredential"]);
  const maxCapPerCredential =
    t.maxCapPerCredential === undefined ? POLICY_DEFAULTS.agent.threshold.maxCapPerCredential : parseAmount(t.maxCapPerCredential, "agent.threshold.maxCapPerCredential");

  return {
    owner,
    mandateHash,
    version,
    issuedAt,
    allowedProviders,
    maxIssuedPerHour,
    maxIssuedPerProviderPerHour,
    agent: { maxPricePerCall, exactHosts, maxCallsPerDay, threshold: { maxCapPerCredential } },
  };
}

/** 政策雜湊：keccak256(JCS(正規化後的完整文件))，見檔頭 */
function policyHash(doc) {
  return jcsHash(normalizePolicy(doc));
}

/** EIP-712 domain。domainParams：{ chainId, vault }（也接受 verifyingContract 當作 vault 的別名） */
function policyDomain(domainParams) {
  const vault = domainParams.vault ?? domainParams.verifyingContract;
  return { name: POLICY_DOMAIN_NAME, version: POLICY_DOMAIN_VERSION, chainId: Number(domainParams.chainId), verifyingContract: ethers.getAddress(vault) };
}

/** typed data 的訊息（版本與時間是十進位字串、張數上限是數字；allowedProviders 已排序） */
function policyMessage(doc) {
  const p = normalizePolicy(doc);
  return {
    owner: p.owner,
    mandateHash: p.mandateHash,
    version: String(p.version),
    issuedAt: String(p.issuedAt),
    allowedProviders: p.allowedProviders,
    maxIssuedPerHour: p.maxIssuedPerHour,
    maxIssuedPerProviderPerHour: p.maxIssuedPerProviderPerHour,
    policyHash: jcsHash(p),
  };
}

/**
 * 給錢包簽的完整 typed data。政策文件會先驗證與正規化（所以簽名涵蓋的是正規化後的內容；上傳時 Gateway 也以同一個函式重算）。
 * @returns {{domain: object, types: object, primaryType: "AgentPolicy", message: object}}
 */
function buildPolicyTypedData(domainParams, doc) {
  return { domain: policyDomain(domainParams), types: AGENT_POLICY_TYPES, primaryType: "AgentPolicy", message: policyMessage(doc) };
}

/** AgentPolicy 的 EIP-712 digest */
function policyDigest(domainParams, doc) {
  return ethers.TypedDataEncoder.hash(policyDomain(domainParams), AGENT_POLICY_TYPES, policyMessage(doc));
}

/**
 * 還原政策簽名的簽署者（EIP-55 位址）。呼叫端要自己比對它是否等於 policy.owner。
 * 簽名先正規化（65 bytes、low-s）；不合法的簽名拋錯。
 */
function verifyPolicySignature(domainParams, doc, signature) {
  return ethers.recoverAddress(policyDigest(domainParams, doc), normalizeSignature(signature));
}

function _nonNeg(v) {
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string") return /^(0|[1-9][0-9]*)$/.test(v) ? BigInt(v) : null;
  return null;
}

/**
 * 版本規則：新版本必須恰好等於現行版本加 1（沒有現行政策為 null，第一份是 1）。不接受跳號，也不用時間戳排序：
 * 被入侵的主控台簽了很大的版本號也卡不住之後的政策；緊急停用永遠只需要「現行版本 + 1」。
 * @param {number|bigint|string|null|undefined} currentVersion
 * @param {number|bigint|string} newVersion
 * @returns {{ok: boolean, expected?: number, code?: string}} 不符時 code 是 "version_mismatch"，輸入不合法時是 "malformed"
 */
function checkPolicyVersion(currentVersion, newVersion) {
  const cur = currentVersion === null || currentVersion === undefined ? 0n : _nonNeg(currentVersion);
  const next = _nonNeg(newVersion);
  if (cur === null || next === null) return { ok: false, code: "malformed" };
  const expected = cur + 1n;
  if (next !== expected) return { ok: false, expected: Number(expected), code: "version_mismatch" };
  return { ok: true, expected: Number(expected) };
}

/**
 * issuedAt 只作稽核與顯示，不參與排序；超過「伺服器時間 + skew」的一律拒絕。
 * @param {number|bigint|string} issuedAt Unix 秒
 * @param {number|bigint} serverNowSec 伺服器的 Unix 秒
 * @param {number} [skew=300] 容許的時鐘誤差（秒）
 * @returns {{ok: boolean, code?: string}} "malformed" 或 "issued_in_future"
 */
function checkIssuedAt(issuedAt, serverNowSec, skew = 300) {
  const at = _nonNeg(issuedAt);
  if (at === null || at === 0n) return { ok: false, code: "malformed" };
  if (at > BigInt(serverNowSec) + BigInt(skew)) return { ok: false, code: "issued_in_future" };
  return { ok: true };
}

module.exports = {
  POLICY_DOMAIN_NAME,
  POLICY_DOMAIN_VERSION,
  AGENT_POLICY_TYPES,
  POLICY_DEFAULTS,
  POLICY_LIMITS,
  PolicyError,
  normalizePolicy,
  policyHash,
  policyDomain,
  policyMessage,
  buildPolicyTypedData,
  policyDigest,
  verifyPolicySignature,
  checkPolicyVersion,
  checkIssuedAt,
};
