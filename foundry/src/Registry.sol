// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

import {IRegistry} from "./interface/IRegistry.sol";
import {IDispute} from "./interface/IDispute.sol";
import {IVault} from "./interface/IVault.sol";

/**
 * @title Registry
 * @dev 供應商註冊與 USDC 質押管理（規格 v3）
 * @notice 供應商質押 USDC 註冊服務（免審核，質押即上架）。
 *         質押是爭議賠付的最後防線：
 *           - compensate：補足供應商 Vault 餘額不足的退款，經 Vault.depositFor 記給使用者。
 *           - slash：懲罰性罰沒，經 Vault.depositToTreasury 進國庫（不再滯留本合約）。
 *         解質押需同時滿足：7 天冷卻期滿、沒有進行中爭議、最後一筆結算的爭議窗口已過。
 */
contract Registry is IRegistry, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    // ── Custom Errors ──────────────────────────
    error Registry__ZeroAddress();
    error Registry__ZeroAmount();
    error Registry__InvalidPubKeyLength();       // X25519 公鑰必須為 32 bytes
    error Registry__StakeTooLow(uint256 provided, uint256 minimum);
    error Registry__AlreadyRegistered();
    error Registry__NotRegistered();
    error Registry__CooldownNotStarted();
    error Registry__CooldownNotFinished(uint256 cooldownEnd);
    error Registry__AlreadyInCooldown();
    error Registry__InCooldown();                // 冷卻期內不得重新啟用
    error Registry__UnauthorizedCaller();        // 非 IDispute 合約
    error Registry__SlashExceedsLimit(uint256 requested, uint256 maxAllowed);
    error Registry__InvalidBps();                // bps > 10000
    error Registry__HasActiveDisputes(uint256 count);
    error Registry__DisputeWindowOpen(uint256 unlockAt);
    /// @dev 還有延後中的雙簽質押補償：先由任何人呼叫 Dispute.claimEquivocationCompensation
    error Registry__PendingCompensation(uint256 count);
    error Registry__NotConfigured();             // vault 或 dispute 尚未設定

    // ── Constants ──────────────────────────────
    uint256 public constant COOLDOWN_PERIOD = 7 days;
    uint256 private constant BPS_DENOMINATOR = 10_000;
    uint256 private constant X25519_PUBKEY_LENGTH = 32;

    // ── Storage ────────────────────────────────
    // 注意: UUPS 升級時不得刪除或重排；新增變數一律附加於最後。
    IERC20 private _stakeToken;
    uint256 private _minStake;
    uint256 private _maxSlashBps;
    address private _disputeContract;

    mapping(address => ProviderInfo) private _providers;
    EnumerableSet.AddressSet private _activeProviders;

    // ── v3 新增 ──
    IVault private _vault;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address stakeToken_,
        uint256 minStake_,
        uint256 maxSlashBps_,
        address owner_
    ) external initializer {
        if (stakeToken_ == address(0) || owner_ == address(0)) revert Registry__ZeroAddress();
        if (maxSlashBps_ > BPS_DENOMINATOR) revert Registry__InvalidBps();

        __Ownable_init(owner_);

        _stakeToken = IERC20(stakeToken_);
        _minStake = minStake_;
        _maxSlashBps = maxSlashBps_;
    }

    modifier onlyDispute() {
        if (msg.sender != _disputeContract) revert Registry__UnauthorizedCaller();
        _;
    }

    // ── Write Functions ────────────────────────

    /// @notice 供應商質押 USDC 並註冊服務
    function registerProvider(
        string calldata endpointUrl,
        bytes calldata pubKey,
        string calldata openapiURI,
        uint256 stakeAmount
    ) external nonReentrant {
        if (pubKey.length != 0 && pubKey.length != X25519_PUBKEY_LENGTH) revert Registry__InvalidPubKeyLength();
        if (stakeAmount < _minStake) revert Registry__StakeTooLow(stakeAmount, _minStake);
        if (_providers[msg.sender].registeredAt != 0) revert Registry__AlreadyRegistered();

        _stakeToken.safeTransferFrom(msg.sender, address(this), stakeAmount);

        _providers[msg.sender] = ProviderInfo({
            endpointUrl: endpointUrl,
            pubKey: pubKey,
            stakeToken: address(_stakeToken),
            stakeAmount: stakeAmount,
            isActive: true,
            openapiURI: openapiURI,
            registeredAt: block.timestamp,
            cooldownEnd: 0
        });

        _activeProviders.add(msg.sender);

        emit ProviderRegistered(msg.sender, endpointUrl, pubKey, address(_stakeToken), stakeAmount, openapiURI);
    }

    /// @notice 供應商更新服務資訊
    /// @dev 冷卻期內或質押低於最低額時不得設為 active
    function updateProvider(
        string calldata endpointUrl,
        bool isActive,
        string calldata openapiURI
    ) external {
        ProviderInfo storage info = _providers[msg.sender];
        if (info.registeredAt == 0) revert Registry__NotRegistered();

        if (isActive) {
            if (info.cooldownEnd != 0) revert Registry__InCooldown();
            if (info.stakeAmount < _minStake) revert Registry__StakeTooLow(info.stakeAmount, _minStake);
        }

        info.endpointUrl = endpointUrl;
        info.openapiURI = openapiURI;

        if (isActive && !info.isActive) {
            info.isActive = true;
            _activeProviders.add(msg.sender);
        } else if (!isActive && info.isActive) {
            info.isActive = false;
            _activeProviders.remove(msg.sender);
        }

        emit ProviderUpdated(msg.sender, endpointUrl, isActive, openapiURI);
    }

    /// @notice 發起解質押，啟動 7 天冷卻期
    function initiateUnstake() external {
        ProviderInfo storage info = _providers[msg.sender];
        if (info.registeredAt == 0) revert Registry__NotRegistered();
        if (info.cooldownEnd != 0) revert Registry__AlreadyInCooldown();

        info.cooldownEnd = block.timestamp + COOLDOWN_PERIOD;

        if (info.isActive) {
            info.isActive = false;
            _activeProviders.remove(msg.sender);
        }

        emit ProviderUnstakeInitiated(msg.sender, info.stakeAmount, info.cooldownEnd);
    }

    /// @notice 完成解質押，取回剩餘質押
    /// @dev 四個條件，在呼叫當下同時成立（不是依序累加的等待時間）：
    ///      1. 冷卻期滿
    ///      2. 沒有進行中爭議
    ///      3. 沒有延後中的雙簽質押補償
    ///      4. 最後一筆鏈上結算的爭議窗口已過 —— 否則供應商可在使用者能提出爭議之前取走質押
    function completeUnstake() external nonReentrant {
        ProviderInfo storage info = _providers[msg.sender];
        if (info.cooldownEnd == 0) revert Registry__CooldownNotStarted();
        if (block.timestamp < info.cooldownEnd) revert Registry__CooldownNotFinished(info.cooldownEnd);
        if (_disputeContract == address(0) || address(_vault) == address(0)) revert Registry__NotConfigured();

        IDispute dispute = IDispute(_disputeContract);
        uint256 activeDisputes = dispute.getProviderActiveDisputeCount(msg.sender);
        if (activeDisputes != 0) revert Registry__HasActiveDisputes(activeDisputes);
        uint256 pending = dispute.getDeferredStakeCompensationCount(msg.sender);
        if (pending != 0) revert Registry__PendingCompensation(pending);

        uint256 lastSettledAt = _vault.getLastSettledAt(msg.sender);
        if (lastSettledAt != 0) {
            uint256 unlockAt = lastSettledAt + dispute.getDisputeWindow();
            if (block.timestamp <= unlockAt) revert Registry__DisputeWindowOpen(unlockAt);
        }

        uint256 amount = info.stakeAmount;
        delete _providers[msg.sender];
        _activeProviders.remove(msg.sender);

        if (amount != 0) _stakeToken.safeTransfer(msg.sender, amount);

        emit ProviderUnstaked(msg.sender, amount);
    }

    /// @notice 懲罰性罰沒（僅 Dispute）：罰沒款進 Vault 國庫
    function slash(
        address provider,
        uint256 amount,
        bytes32 evidenceHash,
        bytes32 disputeId
    ) external onlyDispute nonReentrant {
        if (amount == 0) revert Registry__ZeroAmount();
        if (address(_vault) == address(0)) revert Registry__NotConfigured();

        ProviderInfo storage info = _providers[provider];
        if (info.registeredAt == 0) revert Registry__NotRegistered();

        uint256 maxSlash = (info.stakeAmount * _maxSlashBps) / BPS_DENOMINATOR;
        if (amount > maxSlash) revert Registry__SlashExceedsLimit(amount, maxSlash);

        info.stakeAmount -= amount;
        _deactivateIfUnderstaked(provider, info);

        _stakeToken.forceApprove(address(_vault), amount);
        _vault.depositToTreasury(amount);

        emit ProviderSlashed(provider, amount, evidenceHash, disputeId);
    }

    /// @notice 以質押補償使用者（僅 Dispute）：補足供應商 Vault 餘額不足的退款
    /// @dev 不受 maxSlashBps 限制（補償不是懲罰）；質押不足時只付到質押為止並回傳實付額，不 revert。
    ///      未註冊（已解質押）的供應商回傳 0。
    function compensate(
        address provider,
        address user,
        uint256 amount,
        bytes32 disputeId
    ) external onlyDispute nonReentrant returns (uint256 paid) {
        if (user == address(0)) revert Registry__ZeroAddress();
        if (address(_vault) == address(0)) revert Registry__NotConfigured();

        ProviderInfo storage info = _providers[provider];
        if (info.registeredAt == 0 || amount == 0) return 0;

        paid = amount < info.stakeAmount ? amount : info.stakeAmount;
        if (paid == 0) return 0;

        info.stakeAmount -= paid;
        _deactivateIfUnderstaked(provider, info);

        _stakeToken.forceApprove(address(_vault), paid);
        _vault.depositFor(user, paid);

        emit ProviderCompensated(provider, user, paid, disputeId);
    }

    // ── Admin ──────────────────────────────────

    /// @notice 設定最大 Slash 比例（basis points）
    function setMaxSlashPercentage(uint256 bps) external onlyOwner {
        if (bps > BPS_DENOMINATOR) revert Registry__InvalidBps();
        uint256 oldBps = _maxSlashBps;
        _maxSlashBps = bps;
        emit MaxSlashPercentageUpdated(oldBps, bps);
    }

    /// @notice 設定 IDispute 合約地址（依賴注入）
    function setDisputeContract(address dispute) external onlyOwner {
        if (dispute == address(0)) revert Registry__ZeroAddress();
        _disputeContract = dispute;
        emit DisputeContractUpdated(dispute);
    }

    /// @notice 設定 Vault 地址（補償與罰沒款的去向）
    function setVault(address vault) external onlyOwner {
        if (vault == address(0)) revert Registry__ZeroAddress();
        _vault = IVault(vault);
        emit VaultUpdated(vault);
    }

    /// @notice 設定最低質押額
    function setMinStake(uint256 minStake_) external onlyOwner {
        uint256 oldMinStake = _minStake;
        _minStake = minStake_;
        emit MinStakeUpdated(oldMinStake, minStake_);
    }

    // ── View Functions ─────────────────────────

    function getProvider(address provider) external view returns (ProviderInfo memory) {
        return _providers[provider];
    }

    /// @notice 分頁查詢活躍供應商，避免大量資料導致 Gas 爆炸
    function getActiveProviders(uint256 offset, uint256 limit)
        external view returns (address[] memory providers, uint256 total)
    {
        total = _activeProviders.length();
        if (offset >= total || limit == 0) {
            return (new address[](0), total);
        }

        uint256 end = limit > total - offset ? total : offset + limit; // 不溢位
        uint256 count = end - offset;

        providers = new address[](count);
        for (uint256 i; i < count; ++i) {
            providers[i] = _activeProviders.at(offset + i);
        }
    }

    function isProviderActive(address provider) external view returns (bool) {
        return _providers[provider].isActive;
    }

    function isRegistered(address provider) external view returns (bool) {
        return _providers[provider].registeredAt != 0;
    }

    function getMinStake() external view returns (uint256) {
        return _minStake;
    }

    function getMaxSlashPercentage() external view returns (uint256) {
        return _maxSlashBps;
    }

    function getStakeToken() external view returns (address) {
        return address(_stakeToken);
    }

    function getDisputeContract() external view returns (address) {
        return _disputeContract;
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    // ── Internal ───────────────────────────────

    /// @dev 質押低於最低額時自動下架，並發 ProviderUpdated 讓 Indexer 同步
    function _deactivateIfUnderstaked(address provider, ProviderInfo storage info) private {
        if (info.isActive && info.stakeAmount < _minStake) {
            info.isActive = false;
            _activeProviders.remove(provider);
            emit ProviderUpdated(provider, info.endpointUrl, false, info.openapiURI);
        }
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
