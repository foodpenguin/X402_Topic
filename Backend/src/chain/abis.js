// src/chain/abis.js
// 合約 ABI — 由 foundry 編譯產物產生（scripts/gen-abis.js），不手寫。
// 修改合約後執行 `forge build && node scripts/gen-abis.js`；CI 以 `--check` 確保兩者一致。

"use strict";

const generated = require("./abis.generated.json");

// 鏈上 enum 的索引順序（foundry/src/interface/IDispute.sol）
const DISPUTE_STATUS = ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION", "RESOLVED", "REJECTED", "AUTO_RESOLVED", "TIMED_OUT"];
const DISPUTE_REASON = ["OVERCHARGE", "SERVICE_NOT_DELIVERED"];
const DISPUTE_RESOLUTION = ["FULL_REFUND", "PARTIAL_REFUND", "NO_REFUND", "REFUND_AND_SLASH"];
const EXIT_STATUS = ["NONE", "ACTIVE", "FINALIZED", "CANCELLED"];

// Vault.postSettlement 的逐筆拒絕原因碼（規格 v3 §5）
const SETTLEMENT_REJECT_REASON = {
  1: "ALREADY_SETTLED",
  2: "MACAROON_MISMATCH",
  3: "INVALID_AMOUNT",
  4: "WRONG_CHAIN",
  5: "INVALID_USER_SIG",
  6: "INVALID_LOCK_ATTESTATION",
  7: "INVALID_PROVIDER_SIG",
  8: "DEADLINE_PASSED",
  9: "INVALID_SETTLEMENT_ATTESTATION",
  10: "INSUFFICIENT_BALANCE",
};

// OpenZeppelin 基底合約的事件（治理可見性，TASK-SC-08）
const OZ_GOVERNANCE_EVENTS = [
  "event Paused(address account)",
  "event Unpaused(address account)",
  "event Upgraded(address indexed implementation)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function mint(address,uint256)",
];

module.exports = {
  VAULT_ABI: generated.Vault,
  REGISTRY_ABI: generated.Registry,
  DISPUTE_ABI: generated.Dispute,
  EXIT_MANAGER_ABI: generated.ExitManager,
  SOLVER_ABI: generated.Solver,
  OZ_GOVERNANCE_EVENTS,
  ERC20_ABI,
  DISPUTE_STATUS,
  DISPUTE_REASON,
  DISPUTE_RESOLUTION,
  EXIT_STATUS,
  SETTLEMENT_REJECT_REASON,
};
