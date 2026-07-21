// src/chain/abis.js
// 合約事件 ABI — 供 Indexer 解析鏈上事件
//
// 只列出實際監聽的事件，不載入完整 artifact（減少體積與版本漂移風險）。
// ⚠️ 事件簽名須與 foundry/src/interface/*.sol 完全一致，
//    任一方改動事件參數都必須同步此處，否則 Indexer 會靜默漏事件。

"use strict";

const VAULT_EVENTS = [
  "event Deposit(address indexed user, address indexed token, uint256 amount)",
  "event ProviderWithdrawn(address indexed provider, uint256 amount, uint256 nonce)",
  "event UserWithdrawn(address indexed user, uint256 amount, uint256 nonce)",
  "event TreasuryWithdrawn(address indexed to, uint256 amount, uint256 timestamp)",
  "event DisputeRefundExecuted(bytes32 indexed disputeId, address indexed user, uint256 refundAmount)",
  "event BalanceAdjusted(address indexed user, uint256 amount, bool isCredit, address indexed caller)",
  "event SettlementPosted(bytes32 indexed batchRoot, uint256 totalDebited, uint256 userCount, uint256 providerCount)",
  "event ExitExecuted(address indexed account, uint256 amount, address indexed exitManager)",
  "event WithdrawSignerUpdated(address indexed oldSigner, address indexed newSigner)",
];

const REGISTRY_EVENTS = [
  "event ProviderRegistered(address indexed provider, string endpointUrl, bytes pubKey, address stakeToken, uint256 stakeAmount, string openapiURI)",
  "event ProviderUpdated(address indexed provider, string endpointUrl, bool isActive, string openapiURI)",
  "event ProviderUnstakeInitiated(address indexed provider, uint256 stakeAmount, uint256 cooldownEndTimestamp)",
  "event ProviderUnstaked(address indexed provider, uint256 amount)",
  "event ProviderSlashed(address indexed provider, uint256 slashedAmount, bytes32 evidenceHash, bytes32 disputeId)",
];

const DISPUTE_EVENTS = [
  "event DisputeOpened(bytes32 indexed disputeId, bytes32 indexed macaroonId, address indexed user, address provider, uint8 reason, uint256 amount)",
  "event EvidenceSubmitted(bytes32 indexed disputeId, address indexed submitter, bytes32 evidenceHash)",
  "event DisputeResolved(bytes32 indexed disputeId, uint8 resolution, uint256 refundAmount, uint256 slashAmount, address arbitrator)",
  "event DisputeAutoResolved(bytes32 indexed disputeId, uint256 refundAmount)",
];

const EXIT_MANAGER_EVENTS = [
  "event ExitRequested(address indexed account, uint256 indexed exitId, uint256 amount, uint256 claimableAt)",
  "event ExitChallenged(address indexed account, uint256 indexed exitId, uint256 challengedAmount, uint256 remainingClaimable, address indexed challenger)",
  "event ExitFinalized(address indexed account, uint256 indexed exitId, uint256 payout)",
  "event ExitCancelled(address indexed account, uint256 indexed exitId)",
];

const CROSS_CHAIN_EVENTS = [
  "event SolverFunded(bytes32 indexed intentId, address indexed solver, address indexed user, uint256 grossAmount, uint256 netAmount, uint256 feeTaken)",
  "event CctpMessageProcessed(bytes32 indexed cctpMessageHash, bytes32 indexed intentId)",
];

const SOLVER_EVENTS = [
  "event SolverFulfilled(address indexed solver, bytes32 indexed intentId, uint32 sourceDomain, address indexed user, uint256 grossAmount, uint256 netAmount, uint256 platformFee, uint256 solverSpread)",
  "event SolverReimbursed(address indexed solver, bytes32 indexed intentId, uint256 amount, uint64 cctpNonce)",
];

// Enum 順序必須與 Solidity 一致（IDispute.sol）
const DISPUTE_REASON = ["OVERCHARGE", "SERVICE_NOT_DELIVERED"];
const DISPUTE_RESOLUTION = ["FULL_REFUND", "PARTIAL_REFUND", "NO_REFUND", "REFUND_AND_SLASH"];

module.exports = {
  VAULT_EVENTS,
  REGISTRY_EVENTS,
  DISPUTE_EVENTS,
  EXIT_MANAGER_EVENTS,
  CROSS_CHAIN_EVENTS,
  SOLVER_EVENTS,
  DISPUTE_REASON,
  DISPUTE_RESOLUTION,
};
