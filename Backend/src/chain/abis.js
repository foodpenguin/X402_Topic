// src/chain/abis.js
// 合約 ABI — 由 foundry 編譯產物產生（scripts/gen-abis.js），不手寫。
// 修改合約後執行 `forge build && node scripts/gen-abis.js`；CI 以 `--check` 確保兩者一致。

"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const generated = require("./abis.generated.json");
// 支出委託的原因碼名稱（11～16）在 sdk/common/mandate.js 只定義一份，這裡併入同一張表（AGENT_MANDATE_PLAN 第 4.2 節）
const { MANDATE_REASON_NAMES } = require("../../sdk/common/mandate");

/** ABI 檔的版本：abis.generated.json 內容（LF 換行）的 keccak256。部署腳本寫入 manifest，啟動時核對（FIX_PLAN CP-8） */
const ABI_VERSION = ethers.keccak256(
  ethers.toUtf8Bytes(fs.readFileSync(path.join(__dirname, "abis.generated.json"), "utf8").replace(/\r\n/g, "\n"))
);

// 鏈上 enum 的索引順序（foundry/src/interface/IDispute.sol）
const DISPUTE_STATUS = ["OPENED", "EVIDENCE_PERIOD", "ARBITRATION", "RESOLVED", "REJECTED", "AUTO_RESOLVED", "TIMED_OUT"];
const DISPUTE_REASON = ["OVERCHARGE", "SERVICE_NOT_DELIVERED"];
const DISPUTE_RESOLUTION = ["FULL_REFUND", "PARTIAL_REFUND", "NO_REFUND", "REFUND_AND_SLASH"];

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
  // 委派金鑰簽的憑證（支出委託）：11、12、14、15、16 是永久原因，13 是暫時原因（區塊時間追上 validAfter 就會成立）
  ...MANDATE_REASON_NAMES,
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

// EIP-3009（Circle FiatToken v2）與 EIP-712 domain 的讀取；Gasless 入金（規格 v3 §13）用
const ERC3009_ABI = [
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  // x402 `exact` facilitator（D23）：代送使用者簽名的轉帳。用 (v, r, s) 版本：Circle FiatToken v2 與本機 MockUSDC 都有
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)",
];

// Uniswap v3 QuoterV2：真實合約的 quoteExactInput 不是 view（以 revert 回傳結果），一律用 staticCall 呼叫
const QUOTER_V2_ABI = [
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
];

module.exports = {
  VAULT_ABI: generated.Vault,
  REGISTRY_ABI: generated.Registry,
  DISPUTE_ABI: generated.Dispute,
  EXIT_MANAGER_ABI: generated.ExitManager,
  SOLVER_ABI: generated.Solver,
  DEPOSIT_ROUTER_ABI: generated.DepositRouter,
  SOURCE_ROUTER_ABI: generated.SourceRouter,
  ERC3009_ABI,
  QUOTER_V2_ABI,
  OZ_GOVERNANCE_EVENTS,
  ERC20_ABI,
  DISPUTE_STATUS,
  DISPUTE_REASON,
  DISPUTE_RESOLUTION,
  SETTLEMENT_REJECT_REASON,
  ABI_VERSION,
};
