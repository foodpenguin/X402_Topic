// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {X402Types} from "../lib/X402Types.sol";

/**
 * @title IVault
 * @dev 資金託管核心合約介面（規格 v3，見 Backend/docs/Protocol_Spec_v3.md）
 * @notice 唯一持有使用者／供應商／國庫 USDC 餘額的合約。
 *
 * 償付不變式（VaultInvariant.t.sol 驗證）:
 *   Σ 帳戶餘額 + 國庫餘額 + 爭議保證金 <= Vault 實際持有的 USDC
 *   任何新增函式都不得破壞此式 — 扣款必有去向，入帳必有來源。
 *
 * EIP-712 Domain（出金）: { name: "X402Vault", version: "1", chainId, verifyingContract }
 * EIP-712 Domain（圈存／用量／結算附署）: { name: "X402", version: "1", chainId, verifyingContract }
 */
interface IVault {
    // ==========================================
    // Structs
    // ==========================================

    struct WithdrawProof {
        address account;
        uint256 amount;
        address token;
        uint256 deadline;
        uint256 nonce;
    }

    /// @dev 鏈上逐筆結算紀錄（D13）。postedAt != 0 代表已結算。
    struct SettlementRecord {
        address user;
        uint96 amount;
        address provider;
        uint64 postedAt;
    }

    // ==========================================
    // Events
    // ==========================================

    event Deposit(address indexed user, address indexed token, uint256 amount);
    event TreasuryDeposited(address indexed from, uint256 amount);
    event ProviderWithdrawn(address indexed provider, uint256 amount, uint256 nonce);
    event UserWithdrawn(address indexed user, uint256 amount, uint256 nonce);
    event TreasuryWithdrawn(address indexed to, uint256 amount, uint256 timestamp);

    event SettlementItemApplied(
        bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee
    );
    event SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason);

    event DisputeRefundExecuted(bytes32 indexed disputeId, address indexed user, address indexed provider, uint256 paid);
    event DisputeReserveChanged(address indexed provider, uint256 reserved);
    event DisputeBondReserved(bytes32 indexed disputeId, address indexed payer, uint256 amount);
    event DisputeBondReleased(bytes32 indexed disputeId, address indexed recipient, uint256 amount);

    event ExitExecuted(address indexed account, uint256 amount, address indexed exitManager);
    event BalanceAdjusted(address indexed user, uint256 amount, bool isCredit, address indexed caller);

    event DailyWithdrawLimitUpdated(uint256 oldLimit, uint256 newLimit);
    event AuthorizedContractUpdated(bytes32 indexed role, address indexed contractAddress);
    event WithdrawSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event AttestationSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event AttestationSignerRevoked(address indexed signer);
    event SettlementFeeUpdated(uint256 oldBps, uint256 newBps);

    // ==========================================
    // 入金（僅 USDC）
    // ==========================================

    function deposit(uint256 amount) external;
    function depositFor(address beneficiary, uint256 amount) external;
    function depositToTreasury(uint256 amount) external;

    // ==========================================
    // 出金 (EIP-712)
    // ==========================================

    function providerWithdraw(uint256 amount, uint256 deadline, uint256 nonce, bytes calldata signature) external;
    function userWithdraw(uint256 amount, uint256 deadline, uint256 nonce, bytes calldata signature) external;
    /// @notice 代送的出金：任何人可送出，款項只付給指定帳戶本人；proof 與上面兩個函式相同
    function providerWithdrawFor(
        address provider,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature,
        uint256 requestTimestamp,
        bytes calldata accountSignature
    ) external;
    function userWithdrawFor(
        address user,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature,
        uint256 requestTimestamp,
        bytes calldata accountSignature
    ) external;
    /// @notice 某份代送出金的同意（WithdrawRequest 的 EIP-712 digest）是否已被使用；每份同意只能用一次
    function isRelayConsentUsed(bytes32 digest) external view returns (bool);
    function withdrawTreasury(uint256 amount, address to) external;

    // ==========================================
    // 逐筆授權結算（任何人可代送，不受 pause 影響）
    // ==========================================

    function postSettlement(X402Types.SettlementItem[] calldata items)
        external
        returns (uint256 applied, uint256 skipped);

    // ==========================================
    // 爭議（僅 ROLE_DISPUTE）
    // ==========================================

    function executeDisputeRefund(bytes32 disputeId, address user, address provider, uint256 refundAmount)
        external
        returns (uint256 paid);
    function reserveDisputeAmount(address provider, uint256 amount) external;
    function releaseDisputeAmount(address provider, uint256 amount) external;
    function reserveDisputeBond(bytes32 disputeId, address payer, uint256 amount) external;
    function releaseDisputeBond(bytes32 disputeId, address recipient) external returns (uint256 amount);

    // ==========================================
    // 凍結模組（本階段不授予角色）
    // ==========================================

    function creditUser(address user, uint256 amount) external;
    function creditTreasury(uint256 amount) external;
    function debitUserToTreasury(address user, uint256 amount) external;

    // ==========================================
    // Exit（僅 ROLE_EXIT）
    // ==========================================

    function executeExit(address account, uint256 amount) external;

    // ==========================================
    // 管理
    // ==========================================

    function setDailyWithdrawLimit(uint256 limit) external;
    function setAuthorizedContract(bytes32 role, address contractAddress) external;
    function setWithdrawSigner(address signer) external;
    function setAttestationSigner(address signer) external;
    function revokeAttestationSigner(address signer) external;
    function setSettlementFeeBps(uint256 bps) external;
    function pause() external;
    function unpause() external;

    // ==========================================
    // View
    // ==========================================

    function getUserBalance(address user) external view returns (uint256);
    function getAvailableBalance(address account) external view returns (uint256);
    function getReservedAmount(address account) external view returns (uint256);
    function getBond(bytes32 disputeId) external view returns (address payer, uint256 amount);
    function getTotalBondHeld() external view returns (uint256);
    function getTreasuryBalance() external view returns (uint256);
    function getSettlement(bytes32 macaroonId) external view returns (SettlementRecord memory);
    function isSettled(bytes32 macaroonId) external view returns (bool);
    function getLastSettledAt(address provider) external view returns (uint256);
    function isValidAttestationSigner(address signer) external view returns (bool);
    function getAttestationSigner() external view returns (address);
    function getSettlementFeeBps() external view returns (uint256);
    function isNonceUsed(address account, uint256 nonce) external view returns (bool);
    function getAvailableLiquidity() external view returns (uint256);
    function getDailyWithdrawLimit() external view returns (uint256);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function getUSDCAddress() external view returns (address);
    function isPaused() external view returns (bool);
    function getAuthorizedContract(bytes32 role) external view returns (address);
    function getWithdrawSigner() external view returns (address);

    function MAX_MACAROON_TTL() external view returns (uint256);
    function SETTLEMENT_GRACE() external view returns (uint256);
    function SELF_SETTLE_WINDOW() external view returns (uint256);
}
