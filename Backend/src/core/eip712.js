// src/core/eip712.js
// EIP-712 簽名與驗證（規格 v3 §4）— 必須與 foundry/src/lib/X402Types.sol **完全一致**
//
// ⚠️ 四處必須同步，任一處改動都要同步其餘並重跑向量測試:
//    1. foundry/src/lib/X402Types.sol、Vault.sol（WithdrawProof）   鏈上驗證
//    2. 本檔                                                          Gateway 簽發與驗證
//    3. docs/Protocol_Spec_v3.md §4、docs/Gateway_interface.yaml      對外契約
//    4. test/eip712-vector.test.js、foundry/test/X402TypesVector.t.sol 跨語言向量
//
// Domain A（X402）以 **Vault 地址**為 verifyingContract，使 Vault、ExitManager 與供應商驗證同一份簽名。
// Domain B（X402Vault）是 Vault 自己的 EIP712 domain，只用於 WithdrawProof。

"use strict";

const { ethers } = require("ethers");
const { config } = require("./config");

// ── Domains ─────────────────────────────────

function domain(chainId, vaultAddress) {
  return {
    name: "X402",
    version: "1",
    chainId: chainId ?? config.chain.chainId,
    verifyingContract: vaultAddress ?? config.chain.contracts.vault,
  };
}

function vaultDomain(chainId, vaultAddress) {
  return {
    name: "X402Vault",
    version: "1",
    chainId: chainId ?? config.chain.chainId,
    verifyingContract: vaultAddress ?? config.chain.contracts.vault,
  };
}

// ── Types（欄位順序必須與 Solidity struct 完全一致）──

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

const SETTLEMENT_ATTESTATION_TYPES = {
  SettlementAttestation: [
    { name: "macaroonId", type: "bytes32" },
    { name: "actualAmount", type: "uint256" },
  ],
};

// Domain B
const WITHDRAW_TYPES = {
  WithdrawProof: [
    { name: "account", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "token", type: "address" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

// 鏈下身份簽名（不上鏈）
const WITHDRAW_REQUEST_TYPES = {
  WithdrawRequest: [
    { name: "account", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "timestamp", type: "uint256" },
  ],
};

// 取回證據用；macaroonId 為 UUID 字串，或 "*" 表示該帳戶的全部證據
const AUTH_QUERY_TYPES = {
  AuthQuery: [
    { name: "account", type: "address" },
    { name: "macaroonId", type: "string" },
    { name: "timestamp", type: "uint256" },
  ],
};

// ── macaroonId 映射 ─────────────────────────
// PostgreSQL UUID ↔ bytes32 = keccak256(utf8(uuid 小寫字串))。此規則不可更動。
function macaroonIdToBytes32(uuid) {
  return ethers.keccak256(ethers.toUtf8Bytes(String(uuid).toLowerCase()));
}

function isBytes32(v) {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

// ── 簽名正規化（TASK-BE-06）──────────────────
/**
 * 把任何合法的 ECDSA 簽名轉成鏈上可驗證的標準形式：65 bytes、low-s、v ∈ {27, 28}。
 * 接受 64-byte EIP-2098 形式（展開）；拒絕其他長度、high-s、無法解析者。
 * OpenZeppelin ECDSA.recover(bytes) 只接受 65 bytes，因此保存與轉交前都必須先經過此函式。
 * @returns {string} 0x + 130 hex
 */
function normalizeSignature(sig) {
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) {
    throw new Error("signature must be a hex string");
  }
  const len = (sig.length - 2) / 2;
  if (len !== 64 && len !== 65) throw new Error(`invalid signature length: ${len}`);
  // ethers.Signature.from 會拒絕 high-s（non-canonical）與不合法的 v
  const parsed = ethers.Signature.from(sig);
  const out = parsed.serialized;
  if ((out.length - 2) / 2 !== 65) throw new Error("signature normalization failed");
  return out.toLowerCase();
}

// ── 欄位正規化 ──────────────────────────────

function normalizeLockAuth(auth) {
  if (!isBytes32(auth.macaroonId)) throw new Error("macaroonId must be bytes32 hex");
  return {
    user: ethers.getAddress(auth.user),
    provider: ethers.getAddress(auth.provider),
    macaroonId: auth.macaroonId.toLowerCase(),
    maxCap: BigInt(auth.maxCap),
    chainId: BigInt(auth.chainId),
    expiresAt: BigInt(auth.expiresAt),
    nonce: BigInt(auth.nonce),
  };
}

function normalizeUsageReport(report) {
  if (!isBytes32(report.macaroonId)) throw new Error("macaroonId must be bytes32 hex");
  return {
    macaroonId: report.macaroonId.toLowerCase(),
    actualAmount: BigInt(report.actualAmount),
    reportedAt: BigInt(report.reportedAt),
  };
}

// ── Digest ──────────────────────────────────

function lockAuthorizationDigest(auth, opts = {}) {
  return ethers.TypedDataEncoder.hash(domain(opts.chainId, opts.vault), LOCK_AUTHORIZATION_TYPES, normalizeLockAuth(auth));
}

function usageReportDigest(report, opts = {}) {
  return ethers.TypedDataEncoder.hash(domain(opts.chainId, opts.vault), USAGE_REPORT_TYPES, normalizeUsageReport(report));
}

function settlementAttestationDigest(macaroonId, actualAmount, opts = {}) {
  return ethers.TypedDataEncoder.hash(domain(opts.chainId, opts.vault), SETTLEMENT_ATTESTATION_TYPES, {
    macaroonId,
    actualAmount: BigInt(actualAmount),
  });
}

function withdrawRequestDigest(req, opts = {}) {
  return ethers.TypedDataEncoder.hash(domain(opts.chainId, opts.vault), WITHDRAW_REQUEST_TYPES, {
    account: ethers.getAddress(req.account),
    amount: BigInt(req.amount),
    timestamp: BigInt(req.timestamp),
  });
}

// ── 驗證（一律先正規化簽名）─────────────────

function recoverLockAuthSigner(auth, signature, opts = {}) {
  return ethers.recoverAddress(lockAuthorizationDigest(auth, opts), normalizeSignature(signature));
}

function recoverUsageReportSigner(report, signature, opts = {}) {
  return ethers.recoverAddress(usageReportDigest(report, opts), normalizeSignature(signature));
}

function recoverSettlementAttestationSigner(macaroonId, actualAmount, signature, opts = {}) {
  return ethers.recoverAddress(settlementAttestationDigest(macaroonId, actualAmount, opts), normalizeSignature(signature));
}

function recoverWithdrawRequestSigner(req, signature, opts = {}) {
  return ethers.recoverAddress(withdrawRequestDigest(req, opts), normalizeSignature(signature));
}

function recoverAuthQuerySigner(query, signature, opts = {}) {
  const digest = ethers.TypedDataEncoder.hash(domain(opts.chainId, opts.vault), AUTH_QUERY_TYPES, {
    account: ethers.getAddress(query.account),
    macaroonId: String(query.macaroonId),
    timestamp: BigInt(query.timestamp),
  });
  return ethers.recoverAddress(digest, normalizeSignature(signature));
}

/** 大小寫不敏感的地址比對 */
function addressEquals(a, b) {
  if (!a || !b) return false;
  try {
    return ethers.getAddress(a) === ethers.getAddress(b);
  } catch {
    return false;
  }
}

/** 產生給錢包簽名的完整 typed data（/auth/macaroon/prepare 的回應） */
function buildLockAuthTypedData(auth, opts = {}) {
  return {
    domain: domain(opts.chainId, opts.vault),
    types: LOCK_AUTHORIZATION_TYPES,
    primaryType: "LockAuthorization",
    message: {
      user: auth.user,
      provider: auth.provider,
      macaroonId: auth.macaroonId,
      maxCap: auth.maxCap.toString(),
      chainId: auth.chainId.toString(),
      expiresAt: auth.expiresAt.toString(),
      nonce: auth.nonce.toString(),
    },
  };
}

/**
 * 組出 Vault.postSettlement 的一筆 SettlementItem（tuple 欄位順序與 X402Types.SettlementItem 相同）
 * @param {object} e 證據包（見 core/credential.js buildEvidence）
 */
function toSettlementItem(e) {
  const a = normalizeLockAuth(e.authorization);
  const r = normalizeUsageReport(e.report);
  return {
    auth: a,
    userSig: normalizeSignature(e.userSignature),
    lockAttestation: normalizeSignature(e.lockAttestation),
    report: r,
    providerSig: normalizeSignature(e.providerSignature),
    settlementAttestation: e.settlementAttestation ? normalizeSignature(e.settlementAttestation) : "0x",
  };
}

module.exports = {
  domain,
  vaultDomain,
  LOCK_AUTHORIZATION_TYPES,
  USAGE_REPORT_TYPES,
  SETTLEMENT_ATTESTATION_TYPES,
  WITHDRAW_TYPES,
  WITHDRAW_REQUEST_TYPES,
  AUTH_QUERY_TYPES,
  macaroonIdToBytes32,
  isBytes32,
  normalizeSignature,
  normalizeLockAuth,
  normalizeUsageReport,
  lockAuthorizationDigest,
  usageReportDigest,
  settlementAttestationDigest,
  withdrawRequestDigest,
  recoverLockAuthSigner,
  recoverUsageReportSigner,
  recoverSettlementAttestationSigner,
  recoverWithdrawRequestSigner,
  recoverAuthQuerySigner,
  addressEquals,
  buildLockAuthTypedData,
  toSettlementItem,
};
