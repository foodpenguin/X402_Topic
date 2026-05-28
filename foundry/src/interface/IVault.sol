// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title IVault
 * @dev 資金託管核心合約介面
 * @notice 唯一持有使用者/國庫 USDC 餘額的合約。
 *         其他合約透過 creditUser/debitUser 受限方法操作餘額。
 *
 * EIP-712 Domain: { name: "X402Vault", version: "1", chainId, verifyingContract }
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

    struct BatchSettlementProof {
        address provider;
        uint256 totalAmount;
        address token;
        bytes32 macaroonIdsHash;
        uint256 deadline;
        uint256 nonce;
    }

    // ==========================================
    // Events
    // ==========================================

    event Deposit(address indexed user, address indexed token, uint256 amount);
    event ProviderWithdrawn(address indexed provider, uint256 amount, uint256 nonce);
    event UserWithdrawn(address indexed user, uint256 amount, uint256 nonce);
    event TreasuryWithdrawn(address indexed to, uint256 amount, uint256 timestamp);
    event DisputeRefundExecuted(bytes32 indexed disputeId, address indexed user, uint256 refundAmount);
    event DailyWithdrawLimitUpdated(uint256 oldLimit, uint256 newLimit);
    event TokenAdded(address indexed token);
    event BalanceAdjusted(address indexed user, uint256 amount, bool isCredit, address indexed caller);
    event AuthorizedContractUpdated(bytes32 indexed role, address indexed contractAddress);

    // ==========================================
    // Write Functions — 入金
    // ==========================================

    function deposit(uint256 amount) external;
    function depositToken(address token, uint256 amount) external;

    // ==========================================
    // Write Functions — 出金 (EIP-712)
    // ==========================================

    function providerWithdraw(uint256 amount, uint256 deadline, uint256 nonce, bytes calldata signature) external;
    function batchProviderWithdraw(uint256 totalAmount, bytes32 macaroonIdsHash, uint256 deadline, uint256 nonce, bytes calldata signature) external;
    function userWithdraw(uint256 amount, uint256 deadline, uint256 nonce, bytes calldata signature) external;

    // ==========================================
    // Write Functions — 國庫
    // ==========================================

    function withdrawTreasury(uint256 amount, address to) external;

    // ==========================================
    // Write Functions — 爭議退款 (僅 IDispute)
    // ==========================================

    function executeDisputeRefund(bytes32 disputeId, address user, address provider, uint256 refundAmount) external;

    // ==========================================
    // Write Functions — 授權合約餘額操作
    // ==========================================

    function creditUser(address user, uint256 amount) external;
    function creditTreasury(uint256 amount) external;
    function debitUser(address user, uint256 amount) external;

    // ==========================================
    // Write Functions — 管理
    // ==========================================

    function addSupportedToken(address token) external;
    function setDailyWithdrawLimit(uint256 limit) external;
    function setAuthorizedContract(bytes32 role, address contractAddress) external;
    function pause() external;
    function unpause() external;

    // ==========================================
    // View Functions
    // ==========================================

    function getUserBalance(address user) external view returns (uint256);
    function getTreasuryBalance() external view returns (uint256);
    function isNonceUsed(address account, uint256 nonce) external view returns (bool);
    function getAvailableLiquidity() external view returns (uint256);
    function getDailyWithdrawLimit() external view returns (uint256);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function isSupportedToken(address token) external view returns (bool);
    function getUSDCAddress() external view returns (address);
    function isPaused() external view returns (bool);
    function getAuthorizedContract(bytes32 role) external view returns (address);
}
