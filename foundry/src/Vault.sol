// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IVault} from "./interface/IVault.sol";

/**
 * @title Vault
 * @dev 資金託管核心 — 唯一持有使用者/國庫 USDC 餘額的合約
 * @notice 搭配 EIP-712 簽名驗證出金安全，提供 creditUser/debitUser
 *         受限方法供 ICrossChainSettlement 和 IPaymentGateway 操作餘額。
 */
contract Vault is IVault, UUPSUpgradeable, OwnableUpgradeable, PausableUpgradeable, ReentrancyGuard, EIP712Upgradeable {
    using SafeERC20 for IERC20;

    // ── Custom Errors ──────────────────────────
    error Vault__ZeroAddress();
    error Vault__ZeroAmount();
    error Vault__InsufficientBalance(uint256 available, uint256 required);
    error Vault__NonceAlreadyUsed(address account, uint256 nonce);
    error Vault__SignatureExpired(uint256 deadline);
    error Vault__InvalidSignature();
    error Vault__DailyLimitExceeded(uint256 dailyUsed, uint256 limit);
    error Vault__Unauthorized(address caller, bytes32 requiredRole);
    error Vault__UnsupportedToken(address token);
    error Vault__ArrayLengthMismatch();
    error Vault__BatchAmountMismatch(uint256 totalDebits, uint256 totalCredits, uint256 treasuryFee);
    error Vault__BatchAlreadyPosted(bytes32 batchRoot);

    // ── Constants ──────────────────────────────
    bytes32 public constant ROLE_CROSS_CHAIN = keccak256("CROSS_CHAIN_SETTLEMENT");
    bytes32 public constant ROLE_PAYMENT_GATEWAY = keccak256("PAYMENT_GATEWAY");
    bytes32 public constant ROLE_DISPUTE = keccak256("DISPUTE");
    bytes32 public constant ROLE_SETTLEMENT = keccak256("SETTLEMENT_POSTER");
    // v2 ExitManager 預留槽位，經 setAuthorizedContract(ROLE_EXIT, ...) 掛載
    bytes32 public constant ROLE_EXIT = keccak256("EXIT_MANAGER");

    /// @notice Macaroon 最大存續期（秒）。安全參數：v2 exit 挑戰窗口的下界，
    ///         Gateway 簽發憑證的 ttlSeconds 不得超過此值。
    uint256 public constant MAX_MACAROON_TTL = 3600;

    // EIP-712 TypeHash — 出金簽名結構
    bytes32 private constant WITHDRAW_TYPEHASH =
        keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)");

    bytes32 private constant BATCH_TYPEHASH =
        keccak256("BatchSettlementProof(address provider,uint256 totalAmount,address token,bytes32 macaroonIdsHash,uint256 deadline,uint256 nonce)");

    uint256 private constant DAILY_WINDOW = 1 days;

    // ── Storage ────────────────────────────────
    IERC20 private _usdc;
    mapping(address => uint256) private _userBalances;
    uint256 private _treasuryBalance;
    mapping(address => mapping(uint256 => bool)) private _usedNonces;

    uint256 private _dailyWithdrawLimit;          // 0 = 無限制
    mapping(address => uint256) private _dailyWithdrawn;
    mapping(address => uint256) private _dailyResetAt;

    mapping(bytes32 => address) private _authorizedContracts;
    mapping(address => bool) private _supportedTokens;

    address private _withdrawSigner;              // Gateway 簽發出金 proof 的公鑰

    // 結算批次冪等（batchRoot = 批內 macaroonIds 的 Merkle root）
    // 注意: UUPS 升級，新增儲存必須 append 於此之後
    mapping(bytes32 => bool) private _postedBatches;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address usdc_,
        address withdrawSigner_,
        address owner_
    ) external initializer {
        if (usdc_ == address(0) || withdrawSigner_ == address(0) || owner_ == address(0))
            revert Vault__ZeroAddress();

        __Ownable_init(owner_);
        __Pausable_init();
        __EIP712_init("X402Vault", "1");

        _usdc = IERC20(usdc_);
        _withdrawSigner = withdrawSigner_;
        _supportedTokens[usdc_] = true;
    }

    // ── Modifiers ──────────────────────────────

    modifier onlyRole(bytes32 role) {
        if (msg.sender != _authorizedContracts[role]) revert Vault__Unauthorized(msg.sender, role);
        _;
    }

    // ── 入金 ───────────────────────────────────

    /// @notice USDC 入金
    function deposit(uint256 amount) external whenNotPaused nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        _usdc.safeTransferFrom(msg.sender, address(this), amount);
        _userBalances[msg.sender] += amount;
        emit Deposit(msg.sender, address(_usdc), amount);
    }

    /// @notice 指定代幣入金（未來擴展）
    function depositToken(address token, uint256 amount) external whenNotPaused nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        if (!_supportedTokens[token]) revert Vault__UnsupportedToken(token);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        _userBalances[msg.sender] += amount;
        emit Deposit(msg.sender, token, amount);
    }

    // ── 出金 (EIP-712 簽名驗證) ────────────────

    /// @notice 供應商出金
    function providerWithdraw(
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external whenNotPaused nonReentrant {
        _validateAndExecuteWithdraw(msg.sender, amount, deadline, nonce, signature);
        emit ProviderWithdrawn(msg.sender, amount, nonce);
    }

    /// @notice 供應商批次出金
    function batchProviderWithdraw(
        uint256 totalAmount,
        bytes32 macaroonIdsHash,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external whenNotPaused nonReentrant {
        _validateBatchWithdraw(msg.sender, totalAmount, macaroonIdsHash, deadline, nonce, signature);
        emit ProviderWithdrawn(msg.sender, totalAmount, nonce);
    }

    /// @notice 使用者出金
    function userWithdraw(
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external whenNotPaused nonReentrant {
        _validateAndExecuteWithdraw(msg.sender, amount, deadline, nonce, signature);
        emit UserWithdrawn(msg.sender, amount, nonce);
    }

    // ── 國庫 ───────────────────────────────────

    function withdrawTreasury(uint256 amount, address to) external onlyOwner nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        if (to == address(0)) revert Vault__ZeroAddress();
        if (amount > _treasuryBalance) revert Vault__InsufficientBalance(_treasuryBalance, amount);

        _treasuryBalance -= amount;
        _usdc.safeTransfer(to, amount);
        emit TreasuryWithdrawn(to, amount, block.timestamp);
    }

    // ── 爭議退款 ───────────────────────────────

    /// @notice IDispute 合約執行退款
    function executeDisputeRefund(
        bytes32 disputeId,
        address user,
        address provider,
        uint256 refundAmount
    ) external onlyRole(ROLE_DISPUTE) nonReentrant {
        if (refundAmount == 0) revert Vault__ZeroAmount();
        // 從供應商餘額扣除退款至使用者
        if (_userBalances[provider] < refundAmount) {
            revert Vault__InsufficientBalance(_userBalances[provider], refundAmount);
        }
        _userBalances[provider] -= refundAmount;
        _userBalances[user] += refundAmount;
        emit DisputeRefundExecuted(disputeId, user, refundAmount);
    }

    // ── 結算入帳 (Settlement Posting) ──────────

    /// @notice Gateway 每小時把鏈下已結算的淨額批次上鏈
    /// @dev 解決鏈下結算後「使用者鏈上餘額虛高、供應商鏈上餘額為零」的帳實分歧。
    ///      微支付明細不上鏈，只上 netting 後的淨額 + Merkle root 審計錨點。
    ///      不變式: Σdebits == Σcredits + treasuryFee
    /// @param users        本批被扣款的使用者
    /// @param debits       每位使用者本批被扣總額
    /// @param providers    本批入帳的供應商
    /// @param credits      每位供應商本批入帳總額
    /// @param treasuryFee  本批平台手續費（入國庫）
    /// @param batchRoot    批內 macaroonIds 的 Merkle root（冪等鍵 + 審計錨點）
    function postSettlementBatch(
        address[] calldata users,
        uint256[] calldata debits,
        address[] calldata providers,
        uint256[] calldata credits,
        uint256 treasuryFee,
        bytes32 batchRoot
    ) external onlyRole(ROLE_SETTLEMENT) whenNotPaused nonReentrant {
        if (users.length != debits.length || providers.length != credits.length) {
            revert Vault__ArrayLengthMismatch();
        }
        if (_postedBatches[batchRoot]) revert Vault__BatchAlreadyPosted(batchRoot);
        _postedBatches[batchRoot] = true;

        uint256 totalDebits = _applyDebits(users, debits);
        uint256 totalCredits = _applyCredits(providers, credits);

        if (totalDebits != totalCredits + treasuryFee) {
            revert Vault__BatchAmountMismatch(totalDebits, totalCredits, treasuryFee);
        }
        _treasuryBalance += treasuryFee;

        emit SettlementPosted(batchRoot, totalDebits, users.length, providers.length);
    }

    /// @dev 批次扣款（結算入帳的使用者側）
    function _applyDebits(address[] calldata users, uint256[] calldata debits)
        private returns (uint256 total)
    {
        for (uint256 i; i < users.length; ++i) {
            uint256 debit = debits[i];
            if (debit == 0) revert Vault__ZeroAmount();
            uint256 balance = _userBalances[users[i]];
            if (balance < debit) revert Vault__InsufficientBalance(balance, debit);
            _userBalances[users[i]] = balance - debit;
            total += debit;
        }
    }

    /// @dev 批次入帳（結算入帳的供應商側）
    function _applyCredits(address[] calldata providers, uint256[] calldata credits)
        private returns (uint256 total)
    {
        for (uint256 i; i < providers.length; ++i) {
            uint256 credit = credits[i];
            if (credit == 0) revert Vault__ZeroAmount();
            _userBalances[providers[i]] += credit;
            total += credit;
        }
    }

    // ── 授權合約餘額操作 ───────────────────────

    /// @notice ICrossChainSettlement 跨鏈入帳
    function creditUser(address user, uint256 amount) external onlyRole(ROLE_CROSS_CHAIN) {
        if (amount == 0) revert Vault__ZeroAmount();
        if (user == address(0)) revert Vault__ZeroAddress();
        _userBalances[user] += amount;
        emit BalanceAdjusted(user, amount, true, msg.sender);
    }

    /// @notice ICrossChainSettlement 手續費入國庫
    function creditTreasury(uint256 amount) external onlyRole(ROLE_CROSS_CHAIN) {
        if (amount == 0) revert Vault__ZeroAmount();
        _treasuryBalance += amount;
        emit BalanceAdjusted(address(this), amount, true, msg.sender);
    }

    // ── 免信任出口通道 (ROLE_EXIT) ─────────────

    /// @notice 執行 Exit 出金 — 免信任逃生梯（設計文件 §14）
    /// @dev 僅限掛載於 ROLE_EXIT 的 ExitManager 呼叫。
    ///
    ///      **刻意繞過 _withdrawSigner**：這正是本函式存在的意義。
    ///      正常出金需 Gateway 簽發 WithdrawProof；若 Gateway 死亡、拒絕服務或作惡，
    ///      使用者仍可經 ExitManager 的 48 小時挑戰期取回資金。
    ///      金額正確性由 ExitManager 的挑戰賽局保證（挑戰需出示使用者本人簽名的
    ///      LockAuthorization，無法偽造）。
    ///
    ///      **刻意不套用 whenNotPaused**：pause 由 owner 控制，若 exit 可被 pause 阻斷，
    ///      owner 即可無限期封鎖逃生梯，免信任的宣稱將不成立。
    ///      緊急事件的防線是 48 小時 EXIT_WINDOW 本身——owner 有充裕時間以
    ///      Timelock 治理流程回應，而非仰賴單方面凍結使用者資金的能力。
    ///      （此取捨記錄於設計文件 §14.5）
    function executeExit(address account, uint256 amount) external onlyRole(ROLE_EXIT) nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        if (account == address(0)) revert Vault__ZeroAddress();
        if (_userBalances[account] < amount) {
            revert Vault__InsufficientBalance(_userBalances[account], amount);
        }

        _userBalances[account] -= amount;
        _usdc.safeTransfer(account, amount);

        emit ExitExecuted(account, amount, msg.sender);
    }

    /// @notice IPaymentGateway 扣款轉入國庫（ERC-4337 Gas 代付結算）
    /// @dev F7 修復: 舊版 `debitUser` 只遞減使用者餘額而無資金去向，
    ///      導致扣款憑空消失並破壞償付不變式 (Σ 餘額 + 國庫 == 實際持有)。
    ///      本函式強制資金流入國庫，扣款必有去向。
    ///      **設計約束: 本合約不得再新增任何「只減餘額、無對應去向」的函式。**
    function debitUserToTreasury(address user, uint256 amount) external onlyRole(ROLE_PAYMENT_GATEWAY) {
        if (amount == 0) revert Vault__ZeroAmount();
        if (user == address(0)) revert Vault__ZeroAddress();
        if (_userBalances[user] < amount) revert Vault__InsufficientBalance(_userBalances[user], amount);
        _userBalances[user] -= amount;
        _treasuryBalance += amount;
        emit BalanceAdjusted(user, amount, false, msg.sender);
    }

    // ── 管理 ───────────────────────────────────

    function addSupportedToken(address token) external onlyOwner {
        if (token == address(0)) revert Vault__ZeroAddress();
        _supportedTokens[token] = true;
        emit TokenAdded(token);
    }

    function setDailyWithdrawLimit(uint256 limit) external onlyOwner {
        uint256 oldLimit = _dailyWithdrawLimit;
        _dailyWithdrawLimit = limit;
        emit DailyWithdrawLimitUpdated(oldLimit, limit);
    }

    function setAuthorizedContract(bytes32 role, address contractAddress) external onlyOwner {
        _authorizedContracts[role] = contractAddress;
        emit AuthorizedContractUpdated(role, contractAddress);
    }

    function setWithdrawSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert Vault__ZeroAddress();
        address oldSigner = _withdrawSigner;
        _withdrawSigner = signer;
        emit WithdrawSignerUpdated(oldSigner, signer);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ── View Functions ─────────────────────────

    function getUserBalance(address user) external view returns (uint256) {
        return _userBalances[user];
    }

    function getTreasuryBalance() external view returns (uint256) {
        return _treasuryBalance;
    }

    function isNonceUsed(address account, uint256 nonce) external view returns (bool) {
        return _usedNonces[account][nonce];
    }

    function getAvailableLiquidity() external view returns (uint256) {
        return _usdc.balanceOf(address(this));
    }

    function getDailyWithdrawLimit() external view returns (uint256) {
        return _dailyWithdrawLimit;
    }

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function isSupportedToken(address token) external view returns (bool) {
        return _supportedTokens[token];
    }

    function getUSDCAddress() external view returns (address) {
        return address(_usdc);
    }

    function isPaused() external view returns (bool) {
        return paused();
    }

    function getAuthorizedContract(bytes32 role) external view returns (address) {
        return _authorizedContracts[role];
    }

    function getWithdrawSigner() external view returns (address) {
        return _withdrawSigner;
    }

    function isBatchPosted(bytes32 batchRoot) external view returns (bool) {
        return _postedBatches[batchRoot];
    }

    // ── Internal ───────────────────────────────

    /// @dev 驗證 EIP-712 出金簽名 → 執行轉帳（共用於 provider/user withdraw）
    function _validateAndExecuteWithdraw(
        address account,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) private {
        if (amount == 0) revert Vault__ZeroAmount();
        if (block.timestamp > deadline) revert Vault__SignatureExpired(deadline);
        if (_usedNonces[account][nonce]) revert Vault__NonceAlreadyUsed(account, nonce);

        // EIP-712 結構雜湊
        bytes32 structHash = keccak256(abi.encode(
            WITHDRAW_TYPEHASH, account, amount, address(_usdc), deadline, nonce
        ));
        bytes32 digest = _hashTypedDataV4(structHash);
        address signer = ECDSA.recover(digest, signature);

        if (signer != _withdrawSigner) revert Vault__InvalidSignature();

        // 標記 nonce 已使用（鏈上唯一信任來源）
        _usedNonces[account][nonce] = true;

        // 每日限額檢查
        _checkDailyLimit(account, amount);

        // 餘額檢查與轉帳
        if (_userBalances[account] < amount) {
            revert Vault__InsufficientBalance(_userBalances[account], amount);
        }
        _userBalances[account] -= amount;
        _usdc.safeTransfer(account, amount);
    }

    /// @dev 驗證批次出金簽名
    function _validateBatchWithdraw(
        address provider,
        uint256 totalAmount,
        bytes32 macaroonIdsHash,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) private {
        if (totalAmount == 0) revert Vault__ZeroAmount();
        if (block.timestamp > deadline) revert Vault__SignatureExpired(deadline);
        if (_usedNonces[provider][nonce]) revert Vault__NonceAlreadyUsed(provider, nonce);

        bytes32 structHash = keccak256(abi.encode(
            BATCH_TYPEHASH, provider, totalAmount, address(_usdc), macaroonIdsHash, deadline, nonce
        ));
        bytes32 digest = _hashTypedDataV4(structHash);
        address signer = ECDSA.recover(digest, signature);

        if (signer != _withdrawSigner) revert Vault__InvalidSignature();

        _usedNonces[provider][nonce] = true;
        _checkDailyLimit(provider, totalAmount);

        if (_userBalances[provider] < totalAmount) {
            revert Vault__InsufficientBalance(_userBalances[provider], totalAmount);
        }
        _userBalances[provider] -= totalAmount;
        _usdc.safeTransfer(provider, totalAmount);
    }

    /// @dev 24 小時滑動窗口出金限額檢查
    function _checkDailyLimit(address account, uint256 amount) private {
        if (_dailyWithdrawLimit == 0) return; // 0 = 無限制

        // 若超過 24 小時，重置計數器
        if (block.timestamp >= _dailyResetAt[account]) {
            _dailyWithdrawn[account] = 0;
            _dailyResetAt[account] = block.timestamp + DAILY_WINDOW;
        }

        uint256 newTotal = _dailyWithdrawn[account] + amount;
        if (newTotal > _dailyWithdrawLimit) {
            revert Vault__DailyLimitExceeded(_dailyWithdrawn[account], _dailyWithdrawLimit);
        }
        _dailyWithdrawn[account] = newTotal;
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
