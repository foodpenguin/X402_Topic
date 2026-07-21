// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title IVault
 * @dev 資金託管核心合約介面
 * @notice 唯一持有使用者/供應商/國庫 USDC 餘額的合約。
 *         其他合約透過 creditUser/debitUserToTreasury 等受限方法操作餘額。
 *
 * 償付不變式（VaultInvariant.t.sol 驗證）:
 *   Σ 所有帳戶餘額 + 國庫餘額 == Vault 實際持有的 USDC
 *   任何新增函式都不得破壞此式 — 扣款必有去向，入帳必有來源。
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
    event WithdrawSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event SettlementPosted(bytes32 indexed batchRoot, uint256 totalDebited, uint256 userCount, uint256 providerCount);
    event ExitExecuted(address indexed account, uint256 amount, address indexed exitManager);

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
    // Write Functions — 結算入帳 (僅 ROLE_SETTLEMENT)
    // ==========================================

    /**
     * @notice Gateway 定期（每小時）批次上鏈鏈下結算淨額
     * @dev 不變式: Σdebits == Σcredits + treasuryFee；batchRoot 為冪等鍵
     */
    function postSettlementBatch(
        address[] calldata users,
        uint256[] calldata debits,
        address[] calldata providers,
        uint256[] calldata credits,
        uint256 treasuryFee,
        bytes32 batchRoot
    ) external;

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

    /**
     * @notice 從使用者餘額扣款並轉入國庫（僅 IPaymentGateway，ERC-4337 Gas 代付）
     * @dev v2.0 取代舊版 `debitUser`（F7 修復）。
     *      舊版只遞減餘額而無資金去向，使扣款憑空消失並破壞償付不變式。
     *      **設計約束：本合約不得存在任何「只減餘額、無對應去向」的函式。**
     */
    function debitUserToTreasury(address user, uint256 amount) external;

    /**
     * @notice 執行 Exit 出金（僅 ROLE_EXIT 的 ExitManager，設計文件 §14）
     * @dev 免信任逃生梯：刻意繞過 _withdrawSigner 且不套用 whenNotPaused，
     *      使 Gateway 死亡/作惡或 owner 凍結皆無法阻擋使用者取回資金。
     */
    function executeExit(address account, uint256 amount) external;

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
    function isBatchPosted(bytes32 batchRoot) external view returns (bool);

    /**
     * @notice Macaroon 最大存續期（秒）
     * @dev 安全參數：ExitManager 以此計算 EXIT_WINDOW 的下界，
     *      確保挑戰期涵蓋所有可能仍有效的圈存。
     */
    function MAX_MACAROON_TTL() external view returns (uint256);
}
