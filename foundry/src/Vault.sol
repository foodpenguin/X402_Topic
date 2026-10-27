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
import {X402Types} from "./lib/X402Types.sol";

/**
 * @title Vault
 * @dev 資金託管核心 — 唯一持有使用者／供應商／國庫 USDC 餘額的合約（規格 v3）
 *
 * 償付不變式：Σ 帳戶餘額 + 國庫 + 爭議保證金 <= Vault 實際持有的 USDC
 *
 * 扣款授權模型（規格 v3 §5）：
 *   - 結算扣款：每筆需使用者簽名 + Gateway 圈存附署 + 供應商用量簽名；任何人可代送，不受 pause 影響。
 *   - 出金：Gateway 出金簽署者的 WithdrawProof，受帳戶可用餘額限制。
 *   - Exit：ExitManager 依挑戰期規則放款，不受 pause 影響。
 *   - 在 owner 誠實的前提下，沒有任何角色可以在缺少使用者簽名的情況下把使用者餘額轉給他人
 *     （ROLE_CROSS_CHAIN／ROLE_PAYMENT_GATEWAY 為凍結模組，本階段部署不授予）。
 *
 * 信任前提（FIX_PLAN CP-1、CP-2；D17）：`pause()` 不影響逐筆結算與 Exit，但這不等於 owner 無法影響它們。
 * owner（測試網為單一 EOA、無 timelock）仍可移動資金或阻斷這些路徑：
 *   - setAuthorizedContract 把 ROLE_DISPUTE／ROLE_EXIT 或凍結角色指派給任意地址（可直接改動或轉出餘額）；
 *   - Registry.setVault／setDisputeContract 改變質押與罰沒的去向；
 *   - 更換或撤銷附署者與出金簽署者（撤銷會讓已附署、尚未結算的項目無法上鏈）；
 *   - UUPS 升級改寫任何規則。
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
    error Vault__RelayConsentInvalid();
    error Vault__RelayConsentExpired(uint256 requestTimestamp);
    error Vault__RelayConsentFromFuture(uint256 requestTimestamp);
    error Vault__RelayConsentUsed(bytes32 digest);
    error Vault__DailyLimitExceeded(uint256 dailyUsed, uint256 limit);
    error Vault__Unauthorized(address caller, bytes32 requiredRole);
    error Vault__EmptyBatch();
    error Vault__FeeTooHigh(uint256 bps);
    error Vault__SignerInUse(address signer);
    error Vault__BondExists(bytes32 disputeId);
    error Vault__BondNotFound(bytes32 disputeId);
    error Vault__ReserveUnderflow(uint256 reserved, uint256 release);

    // ── Constants ──────────────────────────────
    bytes32 public constant ROLE_CROSS_CHAIN = keccak256("CROSS_CHAIN_SETTLEMENT");
    bytes32 public constant ROLE_PAYMENT_GATEWAY = keccak256("PAYMENT_GATEWAY");
    bytes32 public constant ROLE_DISPUTE = keccak256("DISPUTE");
    bytes32 public constant ROLE_EXIT = keccak256("EXIT_MANAGER");

    /// @notice 憑證最大存續期（秒）
    uint256 public constant MAX_MACAROON_TTL = 3600;
    /// @notice 階段一：expiresAt 之後仍需 Gateway 結算附署才能上鏈的期間（D4）
    uint256 public constant SETTLEMENT_GRACE = 2 hours;
    /// @notice 階段二：寬限期後供應商可不經 Gateway 自行送鏈的期間（D14）
    uint256 public constant SELF_SETTLE_WINDOW = 2 hours;
    /// @dev 代送出金時，帳戶的出金請求簽名在這段時間內有效（涵蓋 proof 的有效期）
    uint256 public constant RELAY_CONSENT_WINDOW = 2 hours;
    /// @dev 代送出金的同意可容許的未來時間（秒）；與 Gateway 的 SIGNATURE_WINDOW_SECONDS 一致（FIX_PLAN C-7）
    uint256 public constant RELAY_CONSENT_MAX_SKEW = 300;
    /// @notice 平台手續費上限（basis points）
    uint256 public constant MAX_SETTLEMENT_FEE_BPS = 1000;

    // 逐筆結算拒絕原因碼（規格 v3 §5）
    uint8 internal constant R_ALREADY_SETTLED = 1;
    uint8 internal constant R_MACAROON_MISMATCH = 2;
    uint8 internal constant R_INVALID_AMOUNT = 3;
    uint8 internal constant R_WRONG_CHAIN = 4;
    uint8 internal constant R_INVALID_USER_SIG = 5;
    uint8 internal constant R_INVALID_LOCK_ATTESTATION = 6;
    uint8 internal constant R_INVALID_PROVIDER_SIG = 7;
    uint8 internal constant R_DEADLINE_PASSED = 8;
    uint8 internal constant R_INVALID_SETTLEMENT_ATTESTATION = 9;
    uint8 internal constant R_INSUFFICIENT_BALANCE = 10;

    bytes32 private constant WITHDRAW_TYPEHASH =
        keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)");

    uint256 private constant DAILY_WINDOW = 1 days;
    uint256 private constant BPS_DENOMINATOR = 10_000;

    // ── Storage ────────────────────────────────
    // 注意: UUPS 升級時不得刪除或重排；新增變數一律附加於最後。
    // slot 8、10 為 v2 遺留欄位，保留佔位以維持 layout。
    IERC20 private _usdc;
    mapping(address => uint256) private _userBalances;
    uint256 private _treasuryBalance;
    mapping(address => mapping(uint256 => bool)) private _usedNonces;

    uint256 private _dailyWithdrawLimit;          // 0 = 無限制
    mapping(address => uint256) private _dailyWithdrawn;
    mapping(address => uint256) private _dailyResetAt;

    mapping(bytes32 => address) private _authorizedContracts;
    mapping(address => bool) private __deprecated_supportedTokens;   // v2: 多代幣入金（D9 移除）

    address private _withdrawSigner;

    mapping(bytes32 => bool) private __deprecated_postedBatches;     // v2: 角色制批次冪等（F16 移除）

    // ── v3 新增 ──
    mapping(bytes32 => SettlementRecord) private _settlements;       // macaroonId → 逐筆結算紀錄（D13）
    mapping(address => uint64) private _lastSettledAt;               // 供應商最後一筆結算時間
    mapping(address => bool) private _validAttestationSigners;       // Gateway 附署者集合（F17）
    address private _attestationSigner;                              // 目前用於簽發的附署者
    uint256 private _settlementFeeBps;
    mapping(address => uint256) private _reserved;                   // 爭議保留額（不可出金／Exit；已附署的結算仍可扣款，見 _trySettle）
    mapping(bytes32 => Bond) private _bonds;                         // disputeId → 保證金
    uint256 private _totalBondHeld;
    // ── 2026-10 新增（只能附加在既有變數之後）──
    mapping(bytes32 => bool) private _usedRelayConsent;              // 已用過的代送出金同意（FIX_PLAN C-7）

    struct Bond {
        address payer;
        uint96 amount;
    }

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address usdc_,
        address withdrawSigner_,
        address attestationSigner_,
        address owner_
    ) external initializer {
        if (
            usdc_ == address(0) || withdrawSigner_ == address(0) || attestationSigner_ == address(0)
                || owner_ == address(0)
        ) revert Vault__ZeroAddress();

        __Ownable_init(owner_);
        __Pausable_init();
        __EIP712_init("X402Vault", "1");

        _usdc = IERC20(usdc_);
        _withdrawSigner = withdrawSigner_;
        _attestationSigner = attestationSigner_;
        _validAttestationSigners[attestationSigner_] = true;
    }

    // ── Modifiers ──────────────────────────────

    modifier onlyRole(bytes32 role) {
        if (msg.sender != _authorizedContracts[role]) revert Vault__Unauthorized(msg.sender, role);
        _;
    }

    // ── 入金（僅 USDC，D9）─────────────────────

    /// @notice USDC 入金
    function deposit(uint256 amount) external whenNotPaused nonReentrant {
        _deposit(msg.sender, msg.sender, amount);
    }

    /// @notice 代他人入金：USDC 由呼叫者支付，記入 beneficiary 餘額
    /// @dev 無須許可。先轉入再入帳，不破壞償付不變式。Registry 以此將質押補償轉給使用者。
    ///      不受 pause 影響：爭議結案（含質押補償）不應被暫停阻擋。
    function depositFor(address beneficiary, uint256 amount) external nonReentrant {
        if (beneficiary == address(0)) revert Vault__ZeroAddress();
        _deposit(msg.sender, beneficiary, amount);
    }

    /// @notice 將 USDC 轉入國庫（罰沒款去向）
    function depositToTreasury(uint256 amount) external nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        _usdc.safeTransferFrom(msg.sender, address(this), amount);
        _treasuryBalance += amount;
        emit TreasuryDeposited(msg.sender, amount);
    }

    function _deposit(address payer, address beneficiary, uint256 amount) private {
        if (amount == 0) revert Vault__ZeroAmount();
        _usdc.safeTransferFrom(payer, address(this), amount);
        _userBalances[beneficiary] += amount;
        emit Deposit(beneficiary, address(_usdc), amount);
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

    /// @notice 代送的供應商出金：任何人可送出，款項仍只付給 `provider` 本人（Gasless 出金）
    /// @dev proof 的型別、nonce 與檢查都與 providerWithdraw 相同，只是帳戶由參數指定而不是 msg.sender。
    ///      自行出金時「帳戶本人送出交易」就是同意；代送時改以帳戶對 WithdrawRequest{account, amount, timestamp} 的簽名為同意
    ///      （與帳戶向 Gateway 申請出金時簽的是同一份），且只在 RELAY_CONSENT_WINDOW 內有效；
    ///      時間戳不可晚於區塊時間 RELAY_CONSENT_MAX_SKEW 以上，同一份同意只能用於一次出金。
    ///      因此單有出金簽署金鑰不足以把任何帳戶的餘額推出 Vault：還需要該帳戶近期對同一金額簽過出金請求。
    function providerWithdrawFor(
        address provider,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature,
        uint256 requestTimestamp,
        bytes calldata accountSignature
    ) external whenNotPaused nonReentrant {
        _checkRelayConsent(provider, amount, requestTimestamp, accountSignature);
        _validateAndExecuteWithdraw(provider, amount, deadline, nonce, signature);
        emit ProviderWithdrawn(provider, amount, nonce);
    }

    /// @notice 代送的使用者出金：任何人可送出，款項仍只付給 `user` 本人（Gasless 出金）
    /// @dev 同 providerWithdrawFor。
    function userWithdrawFor(
        address user,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature,
        uint256 requestTimestamp,
        bytes calldata accountSignature
    ) external whenNotPaused nonReentrant {
        _checkRelayConsent(user, amount, requestTimestamp, accountSignature);
        _validateAndExecuteWithdraw(user, amount, deadline, nonce, signature);
        emit UserWithdrawn(user, amount, nonce);
    }

    /// @dev 代送出金的同意：帳戶本人對 WithdrawRequest 的簽名（EOA；D12），簽名時間在視窗內，且未用過。
    ///      未來時間戳的同意會讓視窗從未來才開始計算，等於長期有效，因此只容許時鐘誤差（C-7）。
    function _checkRelayConsent(address account, uint256 amount, uint256 requestTimestamp, bytes calldata accountSignature)
        private
    {
        if (requestTimestamp > block.timestamp + RELAY_CONSENT_MAX_SKEW) revert Vault__RelayConsentFromFuture(requestTimestamp);
        if (block.timestamp > requestTimestamp + RELAY_CONSENT_WINDOW) revert Vault__RelayConsentExpired(requestTimestamp);
        bytes32 digest = X402Types.withdrawRequestDigest(account, amount, requestTimestamp, address(this));
        if (account == address(0) || _recover(digest, accountSignature) != account) revert Vault__RelayConsentInvalid();
        if (_usedRelayConsent[digest]) revert Vault__RelayConsentUsed(digest);
        _usedRelayConsent[digest] = true;
    }

    /// @notice 某份代送出金的同意（WithdrawRequest 的 digest）是否已被使用
    function isRelayConsentUsed(bytes32 digest) external view returns (bool) {
        return _usedRelayConsent[digest];
    }

    /// @notice 國庫出金（僅 owner）
    function withdrawTreasury(uint256 amount, address to) external onlyOwner nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        if (to == address(0)) revert Vault__ZeroAddress();
        if (_treasuryBalance < amount) revert Vault__InsufficientBalance(_treasuryBalance, amount);

        _treasuryBalance -= amount;
        _usdc.safeTransfer(to, amount);

        emit TreasuryWithdrawn(to, amount, block.timestamp);
    }

    // ── 逐筆授權結算（F16／D13／D14／D16）─────────

    /// @notice 送出逐筆結算。任何人可呼叫；**不受 pause 影響**。
    /// @dev 任一筆驗證失敗只跳過該筆並發出 SettlementItemRejected，不影響其他項目。
    ///      同一 macaroonId 只能結算一次（_settlements 為防重放與爭議查證的唯一來源）。
    function postSettlement(X402Types.SettlementItem[] calldata items)
        external
        nonReentrant
        returns (uint256 applied, uint256 skipped)
    {
        if (items.length == 0) revert Vault__EmptyBatch();

        for (uint256 i; i < items.length; ++i) {
            uint8 reason = _trySettle(items[i]);
            if (reason == 0) {
                ++applied;
            } else {
                ++skipped;
                emit SettlementItemRejected(items[i].auth.macaroonId, items[i].auth.user, reason);
            }
        }
    }

    function _trySettle(X402Types.SettlementItem calldata item) private returns (uint8) {
        X402Types.LockAuthorization calldata auth = item.auth;
        bytes32 macaroonId = auth.macaroonId;
        uint256 amount = item.report.actualAmount;

        if (_settlements[macaroonId].postedAt != 0) return R_ALREADY_SETTLED;
        if (item.report.macaroonId != macaroonId) return R_MACAROON_MISMATCH;
        if (amount == 0 || amount > auth.maxCap || amount > type(uint96).max) return R_INVALID_AMOUNT;
        if (auth.chainId != block.chainid) return R_WRONG_CHAIN;

        // 時間窗（規格 v3 §3）
        uint256 expiresAt = auth.expiresAt;
        if (expiresAt > type(uint64).max) return R_DEADLINE_PASSED;
        if (block.timestamp > expiresAt + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW) return R_DEADLINE_PASSED;
        bool phaseOne = block.timestamp <= expiresAt + SETTLEMENT_GRACE;

        // 三方簽名
        bytes32 lockDigest = X402Types.lockAuthorizationDigest(auth, address(this));
        if (auth.user == address(0) || _recover(lockDigest, item.userSig) != auth.user) return R_INVALID_USER_SIG;
        if (!_validAttestationSigners[_recover(lockDigest, item.lockAttestation)]) return R_INVALID_LOCK_ATTESTATION;

        bytes32 reportDigest = X402Types.usageReportDigest(item.report, address(this));
        if (auth.provider == address(0) || _recover(reportDigest, item.providerSig) != auth.provider) {
            return R_INVALID_PROVIDER_SIG;
        }

        if (phaseOne) {
            bytes32 saDigest = X402Types.settlementAttestationDigest(macaroonId, amount, address(this));
            if (!_validAttestationSigners[_recover(saDigest, item.settlementAttestation)]) {
                return R_INVALID_SETTLEMENT_ATTESTATION;
            }
        }

        // 以帳戶餘額（不扣爭議保留額）判斷：已由使用者簽名並經 Gateway 附署的圈存，
        // 優先於之後才出現的爭議保留。否則身兼供應商的付款人可用「讓自己被爭議」阻擋對他人的結算。
        // Gateway 簽發新憑證時會扣除保留額（鏈下），因此保留額只會被先前已附署的債務動用。
        if (_userBalances[auth.user] < amount) return R_INSUFFICIENT_BALANCE;

        // 入帳
        uint256 fee = (amount * _settlementFeeBps) / BPS_DENOMINATOR;
        _userBalances[auth.user] -= amount;
        _userBalances[auth.provider] += amount - fee;
        _treasuryBalance += fee;

        _settlements[macaroonId] = SettlementRecord({
            user: auth.user,
            amount: uint96(amount),
            provider: auth.provider,
            postedAt: uint64(block.timestamp)
        });
        _lastSettledAt[auth.provider] = uint64(block.timestamp);

        emit SettlementItemApplied(macaroonId, auth.user, auth.provider, amount, fee);
        return 0;
    }

    /// @dev 簽名格式錯誤時回傳 address(0)，不 revert（單筆錯誤不得毒化整批）
    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        return err == ECDSA.RecoverError.NoError ? signer : address(0);
    }

    // ── 爭議（僅 ROLE_DISPUTE）─────────────────

    /// @notice 爭議退款：由供應商餘額支付，不足時只付到餘額為止並回傳實付額（不 revert，F18）
    function executeDisputeRefund(
        bytes32 disputeId,
        address user,
        address provider,
        uint256 refundAmount
    ) external onlyRole(ROLE_DISPUTE) nonReentrant returns (uint256 paid) {
        if (user == address(0) || provider == address(0)) revert Vault__ZeroAddress();

        uint256 balance = _userBalances[provider];
        paid = refundAmount < balance ? refundAmount : balance;
        if (paid != 0) {
            _userBalances[provider] = balance - paid;
            _userBalances[user] += paid;
        }
        emit DisputeRefundExecuted(disputeId, user, provider, paid);
    }

    /// @notice 對供應商保留爭議金額
    function reserveDisputeAmount(address provider, uint256 amount) external onlyRole(ROLE_DISPUTE) {
        _reserved[provider] += amount;
        emit DisputeReserveChanged(provider, _reserved[provider]);
    }

    /// @notice 解除爭議保留
    function releaseDisputeAmount(address provider, uint256 amount) external onlyRole(ROLE_DISPUTE) {
        uint256 reserved = _reserved[provider];
        if (reserved < amount) revert Vault__ReserveUnderflow(reserved, amount);
        _reserved[provider] = reserved - amount;
        emit DisputeReserveChanged(provider, reserved - amount);
    }

    /// @notice 收取爭議保證金（D2）：自付款人的**錢包**轉入（需事先對 Vault approve），不動用其 Vault 餘額。
    /// @dev Vault 餘額可能已被鏈下圈存（Gateway 已向供應商附署）。若保證金從 Vault 餘額扣除，
    ///      使用者就能以開爭議的方式抽走圈存的擔保，使供應商的結算因餘額不足而失敗。
    ///      除 Exit（受挑戰保護）與已簽名的結算外，鏈上沒有任何由帳戶持有人單方發起、會減少其 Vault 餘額的動作。
    function reserveDisputeBond(bytes32 disputeId, address payer, uint256 amount)
        external
        onlyRole(ROLE_DISPUTE)
        nonReentrant
    {
        if (amount == 0 || amount > type(uint96).max) revert Vault__ZeroAmount();
        if (_bonds[disputeId].payer != address(0)) revert Vault__BondExists(disputeId);

        _usdc.safeTransferFrom(payer, address(this), amount);
        _bonds[disputeId] = Bond({payer: payer, amount: uint96(amount)});
        _totalBondHeld += amount;
        emit DisputeBondReserved(disputeId, payer, amount);
    }

    /// @notice 釋放保證金給指定對象（退還付款人，或沒收給供應商）
    function releaseDisputeBond(bytes32 disputeId, address recipient)
        external
        onlyRole(ROLE_DISPUTE)
        returns (uint256 amount)
    {
        if (recipient == address(0)) revert Vault__ZeroAddress();
        Bond memory bond = _bonds[disputeId];
        if (bond.payer == address(0)) revert Vault__BondNotFound(disputeId);

        amount = bond.amount;
        delete _bonds[disputeId];
        _totalBondHeld -= amount;
        _userBalances[recipient] += amount;
        emit DisputeBondReleased(disputeId, recipient, amount);
    }

    // ── 凍結模組的餘額操作（本階段部署不授予角色，D10／D11）──

    /// @notice 使用者入帳（僅 ROLE_CROSS_CHAIN）
    function creditUser(address user, uint256 amount) external onlyRole(ROLE_CROSS_CHAIN) {
        if (amount == 0) revert Vault__ZeroAmount();
        if (user == address(0)) revert Vault__ZeroAddress();
        _userBalances[user] += amount;
        emit BalanceAdjusted(user, amount, true, msg.sender);
    }

    /// @notice 國庫入帳（僅 ROLE_CROSS_CHAIN）
    function creditTreasury(uint256 amount) external onlyRole(ROLE_CROSS_CHAIN) {
        if (amount == 0) revert Vault__ZeroAmount();
        _treasuryBalance += amount;
        emit BalanceAdjusted(address(this), amount, true, msg.sender);
    }

    /// @notice 扣款轉入國庫（僅 ROLE_PAYMENT_GATEWAY）
    /// @dev **設計約束: 本合約不得存在任何「只減餘額、無對應去向」的函式。**
    function debitUserToTreasury(address user, uint256 amount) external onlyRole(ROLE_PAYMENT_GATEWAY) {
        if (amount == 0) revert Vault__ZeroAmount();
        if (user == address(0)) revert Vault__ZeroAddress();
        uint256 available = _availableOf(user);
        if (available < amount) revert Vault__InsufficientBalance(available, amount);
        _userBalances[user] -= amount;
        _treasuryBalance += amount;
        emit BalanceAdjusted(user, amount, false, msg.sender);
    }

    // ── Exit（僅 ROLE_EXIT）────────────────────

    /// @notice 執行 Exit 出金
    /// @dev 刻意繞過 _withdrawSigner 且不套用 whenNotPaused；金額受可用餘額（扣除爭議保留）限制。
    function executeExit(address account, uint256 amount) external onlyRole(ROLE_EXIT) nonReentrant {
        if (amount == 0) revert Vault__ZeroAmount();
        if (account == address(0)) revert Vault__ZeroAddress();
        uint256 available = _availableOf(account);
        if (available < amount) revert Vault__InsufficientBalance(available, amount);

        _userBalances[account] -= amount;
        _usdc.safeTransfer(account, amount);

        emit ExitExecuted(account, amount, msg.sender);
    }

    // ── 管理 ───────────────────────────────────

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

    /// @notice 新增並切換目前的附署者；舊附署者仍有效，直到顯式撤銷（F13／F17）
    function setAttestationSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert Vault__ZeroAddress();
        address oldSigner = _attestationSigner;
        _attestationSigner = signer;
        _validAttestationSigners[signer] = true;
        emit AttestationSignerUpdated(oldSigner, signer);
    }

    /// @notice 撤銷附署者。撤銷後它附署過的憑證不能再結算或用於 Exit 挑戰。
    /// @dev 不得撤銷目前使用中的附署者；輪替政策見規格 v3 §4。
    function revokeAttestationSigner(address signer) external onlyOwner {
        if (signer == _attestationSigner) revert Vault__SignerInUse(signer);
        _validAttestationSigners[signer] = false;
        emit AttestationSignerRevoked(signer);
    }

    function setSettlementFeeBps(uint256 bps) external onlyOwner {
        if (bps > MAX_SETTLEMENT_FEE_BPS) revert Vault__FeeTooHigh(bps);
        uint256 oldBps = _settlementFeeBps;
        _settlementFeeBps = bps;
        emit SettlementFeeUpdated(oldBps, bps);
    }

    /// @notice 暫停入金與出金。逐筆結算與 Exit 不受影響（D16）。
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ── View ───────────────────────────────────

    function getUserBalance(address user) external view returns (uint256) {
        return _userBalances[user];
    }

    /// @notice 可動用餘額 = 餘額 − 爭議保留（下限 0）
    function getAvailableBalance(address account) external view returns (uint256) {
        return _availableOf(account);
    }

    function getReservedAmount(address account) external view returns (uint256) {
        return _reserved[account];
    }

    function getBond(bytes32 disputeId) external view returns (address payer, uint256 amount) {
        Bond memory bond = _bonds[disputeId];
        return (bond.payer, bond.amount);
    }

    function getTotalBondHeld() external view returns (uint256) {
        return _totalBondHeld;
    }

    function getTreasuryBalance() external view returns (uint256) {
        return _treasuryBalance;
    }

    function getSettlement(bytes32 macaroonId) external view returns (SettlementRecord memory) {
        return _settlements[macaroonId];
    }

    function isSettled(bytes32 macaroonId) external view returns (bool) {
        return _settlements[macaroonId].postedAt != 0;
    }

    function getLastSettledAt(address provider) external view returns (uint256) {
        return _lastSettledAt[provider];
    }

    function isValidAttestationSigner(address signer) external view returns (bool) {
        return _validAttestationSigners[signer];
    }

    function getAttestationSigner() external view returns (address) {
        return _attestationSigner;
    }

    function getSettlementFeeBps() external view returns (uint256) {
        return _settlementFeeBps;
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

    // ── Internal ───────────────────────────────

    function _availableOf(address account) private view returns (uint256) {
        uint256 balance = _userBalances[account];
        uint256 reserved = _reserved[account];
        return balance > reserved ? balance - reserved : 0;
    }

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

        bytes32 structHash = keccak256(abi.encode(
            WITHDRAW_TYPEHASH, account, amount, address(_usdc), deadline, nonce
        ));
        bytes32 digest = _hashTypedDataV4(structHash);
        address signer = ECDSA.recover(digest, signature);

        if (signer != _withdrawSigner) revert Vault__InvalidSignature();

        // 標記 nonce 已使用（鏈上唯一信任來源）
        _usedNonces[account][nonce] = true;

        _checkDailyLimit(account, amount);

        uint256 available = _availableOf(account);
        if (available < amount) revert Vault__InsufficientBalance(available, amount);
        _userBalances[account] -= amount;
        _usdc.safeTransfer(account, amount);
    }

    /// @dev 24 小時滑動窗口出金限額檢查
    function _checkDailyLimit(address account, uint256 amount) private {
        if (_dailyWithdrawLimit == 0) return; // 0 = 無限制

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
