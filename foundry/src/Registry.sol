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

/**
 * @title Registry
 * @dev 供應商註冊與 USDC 質押管理
 * @notice 供應商質押 USDC 註冊服務（免審核，質押即上架）。
 *         X25519 公鑰為選填 metadata（純支付定位下 E2EE 出協議範圍）。
 *         支援 7 天冷卻期解質押、IDispute 觸發的 Slash 機制、分頁查詢。
 *         解質押與進行中爭議互鎖，防止作惡後跑路逃脫 Slash（F3 修復）。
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
    error Registry__NotActive();
    error Registry__CooldownNotStarted();
    error Registry__CooldownNotFinished(uint256 cooldownEnd);
    error Registry__AlreadyInCooldown();
    error Registry__UnauthorizedCaller();        // 非 IDispute 合約
    error Registry__SlashExceedsLimit(uint256 requested, uint256 maxAllowed);
    error Registry__InvalidBps();                // bps > 10000
    error Registry__HasActiveDisputes(uint256 count);  // 有進行中爭議，禁止完成解質押

    // ── Constants ──────────────────────────────
    uint256 public constant COOLDOWN_PERIOD = 7 days;
    uint256 private constant BPS_DENOMINATOR = 10_000;
    uint256 private constant X25519_PUBKEY_LENGTH = 32;

    // ── Storage ────────────────────────────────
    IERC20 private _stakeToken;
    uint256 private _minStake;
    uint256 private _maxSlashBps;
    address private _disputeContract;

    mapping(address => ProviderInfo) private _providers;
    EnumerableSet.AddressSet private _activeProviders;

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

    // ── Write Functions ────────────────────────

    /// @notice 供應商質押 USDC 並註冊服務
    /// @dev pubKey 選填（空 = 不提供 E2EE metadata），提供時必須為 32 bytes X25519 公鑰
    function registerProvider(
        string calldata endpointUrl,
        bytes calldata pubKey,
        string calldata openapiURI,
        uint256 stakeAmount
    ) external nonReentrant {
        if (pubKey.length != 0 && pubKey.length != X25519_PUBKEY_LENGTH) revert Registry__InvalidPubKeyLength();
        if (stakeAmount < _minStake) revert Registry__StakeTooLow(stakeAmount, _minStake);
        if (_providers[msg.sender].registeredAt != 0) revert Registry__AlreadyRegistered();

        // 從供應商轉入質押金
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
    function updateProvider(
        string calldata endpointUrl,
        bool isActive,
        string calldata openapiURI
    ) external {
        ProviderInfo storage info = _providers[msg.sender];
        if (info.registeredAt == 0) revert Registry__NotRegistered();

        info.endpointUrl = endpointUrl;
        info.openapiURI = openapiURI;

        // 狀態變更：同步 EnumerableSet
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

        // 進入冷卻期即視為不活躍
        if (info.isActive) {
            info.isActive = false;
            _activeProviders.remove(msg.sender);
        }

        emit ProviderUnstakeInitiated(msg.sender, info.stakeAmount, info.cooldownEnd);
    }

    /// @notice 冷卻期結束後完成解質押，取回 USDC
    /// @dev F3 修復: 有進行中爭議時禁止完成解質押，防止作惡後跑路逃脫 Slash。
    ///      不變式: COOLDOWN_PERIOD 必須 > 最長證據期 + 仲裁緩衝
    function completeUnstake() external nonReentrant {
        ProviderInfo storage info = _providers[msg.sender];
        if (info.cooldownEnd == 0) revert Registry__CooldownNotStarted();
        if (block.timestamp < info.cooldownEnd) revert Registry__CooldownNotFinished(info.cooldownEnd);

        if (_disputeContract != address(0)) {
            uint256 activeDisputes = IDispute(_disputeContract).getProviderActiveDisputeCount(msg.sender);
            if (activeDisputes != 0) revert Registry__HasActiveDisputes(activeDisputes);
        }

        uint256 amount = info.stakeAmount;
        // 清除供應商紀錄
        delete _providers[msg.sender];
        _activeProviders.remove(msg.sender);

        _stakeToken.safeTransfer(msg.sender, amount);

        emit ProviderUnstaked(msg.sender, amount);
    }

    /// @notice Slash 供應商質押金（僅限 IDispute 合約呼叫）
    /// @dev 扣除的 USDC 留在本合約，由 owner 透過其他機制轉至國庫
    function slash(
        address provider,
        uint256 amount,
        bytes32 evidenceHash,
        bytes32 disputeId
    ) external {
        if (msg.sender != _disputeContract) revert Registry__UnauthorizedCaller();
        if (amount == 0) revert Registry__ZeroAmount();

        ProviderInfo storage info = _providers[provider];
        if (info.registeredAt == 0) revert Registry__NotRegistered();

        // 上限檢查：不超過 stakeAmount * maxSlashBps / 10000
        uint256 maxSlash = (info.stakeAmount * _maxSlashBps) / BPS_DENOMINATOR;
        if (amount > maxSlash) revert Registry__SlashExceedsLimit(amount, maxSlash);

        info.stakeAmount -= amount;

        emit ProviderSlashed(provider, amount, evidenceHash, disputeId);
    }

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
    }

    /// @notice 設定最低質押額
    function setMinStake(uint256 minStake_) external onlyOwner {
        _minStake = minStake_;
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

        uint256 end = offset + limit;
        if (end > total) end = total;
        uint256 count = end - offset;

        providers = new address[](count);
        for (uint256 i; i < count; ++i) {
            providers[i] = _activeProviders.at(offset + i);
        }
    }

    function isProviderActive(address provider) external view returns (bool) {
        return _providers[provider].isActive;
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

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
