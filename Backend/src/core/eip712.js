// src/core/eip712.js
// EIP-712 簽名與驗證 — 必須與 foundry/src/lib/X402Types.sol **完全一致**
//
// ⚠️ 三處必須同步，任一處改動都要同步其餘兩處:
//    1. foundry/src/lib/X402Types.sol      (鏈上驗證)
//    2. 本檔                                 (Gateway 簽發與驗證)
//    3. docs/Gateway_interface.yaml         (對外契約)
//
// Domain 以 **Vault 地址**為 verifyingContract（非各合約自身），
// 使 Dispute 與 ExitManager 能驗證同一份簽名。

"use strict";

const { ethers } = require("ethers");
const { config } = require("./config");

// ── EIP-712 Domain ──────────────────────────
// 對應 X402Types.domainSeparator()
function domain(chainId, vaultAddress) {
  return {
    name: "X402",
    version: "1",
    chainId: chainId ?? config.chain.chainId,
    verifyingContract: vaultAddress ?? config.chain.contracts.vault,
  };
}

// ── Types ───────────────────────────────────
// 欄位順序必須與 Solidity struct 完全一致，否則 digest 不同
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

// Vault 自有 domain（出金證明用，與上方 X402 domain 不同）
const WITHDRAW_TYPES = {
  WithdrawProof: [
    { name: "account", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "token", type: "address" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

function vaultDomain(chainId, vaultAddress) {
  return {
    name: "X402Vault",
    version: "1",
    chainId: chainId ?? config.chain.chainId,
    verifyingContract: vaultAddress ?? config.chain.contracts.vault,
  };
}

// 身份查詢簽名（取回 authorization 用，非鏈上驗證）
const AUTH_QUERY_TYPES = {
  AuthQuery: [
    { name: "account", type: "address" },
    { name: "macaroonId", type: "string" },
    { name: "timestamp", type: "uint256" },
  ],
};

// ── macaroonId 映射 ─────────────────────────
// PostgreSQL UUID ↔ Solidity bytes32 = keccak256(utf8(uuid string))
// ⚠️ 此映射規則寫死於三層，不可更動
function macaroonIdToBytes32(uuid) {
  return ethers.keccak256(ethers.toUtf8Bytes(uuid));
}

// ── 正規化 ──────────────────────────────────
/** 將 LockAuthorization 各欄位正規化為 ethers 可簽的型別 */
function normalizeLockAuth(auth) {
  return {
    user: ethers.getAddress(auth.user),
    provider: ethers.getAddress(auth.provider),
    macaroonId: auth.macaroonId,
    maxCap: BigInt(auth.maxCap),
    chainId: BigInt(auth.chainId),
    expiresAt: BigInt(auth.expiresAt),
    nonce: BigInt(auth.nonce),
  };
}

function normalizeUsageReport(report) {
  return {
    macaroonId: report.macaroonId,
    actualAmount: BigInt(report.actualAmount),
    reportedAt: BigInt(report.reportedAt),
  };
}

// ── Digest ──────────────────────────────────

function lockAuthorizationDigest(auth, opts = {}) {
  return ethers.TypedDataEncoder.hash(
    domain(opts.chainId, opts.vault),
    LOCK_AUTHORIZATION_TYPES,
    normalizeLockAuth(auth)
  );
}

function usageReportDigest(report, opts = {}) {
  return ethers.TypedDataEncoder.hash(
    domain(opts.chainId, opts.vault),
    USAGE_REPORT_TYPES,
    normalizeUsageReport(report)
  );
}

// ── 驗證 ────────────────────────────────────

/**
 * 驗證 LockAuthorization 簽名並回傳簽署者
 * @returns {string} EIP-55 checksum 地址
 */
function recoverLockAuthSigner(auth, signature, opts = {}) {
  return ethers.verifyTypedData(
    domain(opts.chainId, opts.vault),
    LOCK_AUTHORIZATION_TYPES,
    normalizeLockAuth(auth),
    signature
  );
}

function recoverUsageReportSigner(report, signature, opts = {}) {
  return ethers.verifyTypedData(
    domain(opts.chainId, opts.vault),
    USAGE_REPORT_TYPES,
    normalizeUsageReport(report),
    signature
  );
}

function recoverAuthQuerySigner(query, signature, opts = {}) {
  return ethers.verifyTypedData(
    domain(opts.chainId, opts.vault),
    AUTH_QUERY_TYPES,
    {
      account: ethers.getAddress(query.account),
      macaroonId: query.macaroonId,
      timestamp: BigInt(query.timestamp),
    },
    signature
  );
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

/**
 * 產生給前端錢包簽名的完整 typed data
 * （對應 /auth/macaroon/prepare 的回應）
 */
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

module.exports = {
  domain,
  vaultDomain,
  LOCK_AUTHORIZATION_TYPES,
  USAGE_REPORT_TYPES,
  WITHDRAW_TYPES,
  AUTH_QUERY_TYPES,
  macaroonIdToBytes32,
  normalizeLockAuth,
  normalizeUsageReport,
  lockAuthorizationDigest,
  usageReportDigest,
  recoverLockAuthSigner,
  recoverUsageReportSigner,
  recoverAuthQuerySigner,
  addressEquals,
  buildLockAuthTypedData,
};
