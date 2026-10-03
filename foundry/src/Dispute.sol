// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IDispute} from "./interface/IDispute.sol";
import {IVault} from "./interface/IVault.sol";
import {IRegistry} from "./interface/IRegistry.sol";
import {X402Types} from "./lib/X402Types.sol";

/**
 * @title Dispute
 * @dev 支付爭議（規格 v3 §6）
 * @notice 爭議綁定 Vault 的鏈上逐筆結算紀錄（F20），賠付由餘額再到質押（F18），
 *         每筆爭議有確定的結案期限（D1、D5），並可舉證供應商雙簽（D14）。
 *
 * 資金移動全部經 Vault／Registry 執行並由它們發事件；本合約的事件只描述爭議狀態。
 */
contract Dispute is IDispute, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuard {
    // ── Custom Errors ──────────────────────────
    error Dispute__ZeroAddress();
    error Dispute__ZeroHash();
    error Dispute__ZeroAmount();
    error Dispute__NotSettled(bytes32 macaroonId);
    error Dispute__NotSettlementUser(address caller, address user);
    error Dispute__AmountExceedsSettled(uint256 requested, uint256 maxDisputable);
    error Dispute__DisputeWindowPassed(uint256 postedAt, uint256 deadline);
    error Dispute__MacaroonAlreadyDisputed(bytes32 macaroonId);
    error Dispute__DisputeNotFound(bytes32 disputeId);
    error Dispute__InvalidStatus(DisputeStatus current);
    error Dispute__EvidenceDeadlinePassed();
    error Dispute__EvidenceDeadlineNotPassed();
    error Dispute__ProviderHasResponded();
    error Dispute__ProviderHasNotResponded();
    error Dispute__ArbitrationPeriodNotPassed(uint256 deadline);
    error Dispute__NotParticipant(address caller);
    error Dispute__InvalidResolution();
    error Dispute__InvalidEvidencePeriod(uint256 period);
    error Dispute__ReportsNotConflicting();
    error Dispute__SignerMismatch();
    error Dispute__ProviderNotRegistered(address provider);
    error Dispute__NotSettlementProvider(address signer, address provider);
    error Dispute__AlreadyPunished(bytes32 macaroonId);

    // ── Constants ──────────────────────────────
    uint256 private constant MIN_EVIDENCE_PERIOD = 1 days;
    uint256 private constant MAX_EVIDENCE_PERIOD = 7 days;

    /// @notice 爭議窗口：結算上鏈後 72 小時（D3）
    uint256 public constant DISPUTE_WINDOW = 72 hours;
    /// @notice 仲裁期限：證據期結束後 7 天（D5）
    uint256 public constant ARBITRATION_PERIOD = 7 days;
    /// @notice 保證金下限 0.1 USDC 與比例 10%（D2）
    uint256 public constant MIN_BOND = 100_000;
    uint256 public constant BOND_DIVISOR = 10;
    /// @notice 雙簽罰沒比例（質押的 10%，另受 Registry.maxSlashBps 限制）
    uint256 public constant EQUIVOCATION_SLASH_BPS = 1000;
    uint256 private constant BPS_DENOMINATOR = 10_000;

    // ── Storage ────────────────────────────────
    // 注意: UUPS 升級時不得刪除或重排；新增變數一律附加於最後。
    // slot 6、7 為 v2 遺留欄位（附署者集合已移至 Vault，F17），保留佔位。
    IVault private _vault;
    IRegistry private _registry;
    uint256 private _evidencePeriod;

    mapping(bytes32 => DisputeInfo) private _disputes;
    mapping(bytes32 => bytes32) private _macaroonToDispute;
    mapping(address => uint256) private _activeDisputeCount;

    address private __deprecated_gatewayAttestationSigner;
    mapping(address => bool) private __deprecated_validAttestationSigners;

    // ── v3 新增 ──
    mapping(bytes32 => uint256) private _compensated;          // macaroonId → 已因雙簽補償的金額
    mapping(bytes32 => bool) private _equivocationPunished;    // keccak256(macaroonId, provider) → 已罰沒

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address vault_,
        address registry_,
        uint256 evidencePeriod_,
        address owner_
    ) external initializer {
        if (vault_ == address(0) || registry_ == address(0) || owner_ == address(0)) {
            revert Dispute__ZeroAddress();
        }
        if (evidencePeriod_ < MIN_EVIDENCE_PERIOD || evidencePeriod_ > MAX_EVIDENCE_PERIOD) {
            revert Dispute__InvalidEvidencePeriod(evidencePeriod_);
        }

        __Ownable_init(owner_);

        _vault = IVault(vault_);
        _registry = IRegistry(registry_);
        _evidencePeriod = evidencePeriod_;
    }

    // ── 開啟與證據 ─────────────────────────────

    /// @notice 對一筆鏈上結算開啟爭議
    function openDispute(
        bytes32 macaroonId,
        DisputeReason reason,
        uint256 disputedAmount,
        bytes32 evidenceHash
    ) external nonReentrant returns (bytes32 disputeId) {
        if (evidenceHash == bytes32(0)) revert Dispute__ZeroHash();
        if (disputedAmount == 0) revert Dispute__ZeroAmount();

        IVault.SettlementRecord memory rec = _vault.getSettlement(macaroonId);
        if (rec.postedAt == 0) revert Dispute__NotSettled(macaroonId);
        if (msg.sender != rec.user) revert Dispute__NotSettlementUser(msg.sender, rec.user);

        uint256 maxDisputable = uint256(rec.amount) - _compensated[macaroonId];
        if (disputedAmount > maxDisputable) {
            revert Dispute__AmountExceedsSettled(disputedAmount, maxDisputable);
        }

        uint256 windowEnd = uint256(rec.postedAt) + DISPUTE_WINDOW;
        if (block.timestamp > windowEnd) revert Dispute__DisputeWindowPassed(rec.postedAt, windowEnd);

        if (_macaroonToDispute[macaroonId] != bytes32(0)) {
            revert Dispute__MacaroonAlreadyDisputed(macaroonId);
        }

        // 每個 macaroonId 只有一筆爭議 → disputeId 可確定性推導（重組後仍相同）
        disputeId = keccak256(abi.encode(macaroonId, rec.user, block.chainid, address(this)));

        uint256 bond = computeBond(disputedAmount);
        uint256 deadline = block.timestamp + _evidencePeriod;

        DisputeInfo storage d = _disputes[disputeId];
        d.disputeId = disputeId;
        d.macaroonId = macaroonId;
        d.user = rec.user;
        d.provider = rec.provider;
        d.reason = reason;
        d.status = DisputeStatus.EVIDENCE_PERIOD;
        d.disputedAmount = disputedAmount;
        d.openedAt = block.timestamp;
        d.evidenceDeadline = deadline;
        d.userEvidenceHash = evidenceHash;
        d.bond = bond;

        _macaroonToDispute[macaroonId] = disputeId;
        _activeDisputeCount[rec.provider] += 1;

        // 保證金不足時整筆 revert（使用者需先入金）
        _vault.reserveDisputeBond(disputeId, rec.user, bond);
        _vault.reserveDisputeAmount(rec.provider, disputedAmount);

        emit DisputeOpened(disputeId, macaroonId, rec.user, rec.provider, reason, disputedAmount, bond, deadline);
    }

    /// @notice 提交證據（爭議雙方，證據期內）
    function submitEvidence(bytes32 disputeId, bytes32 evidenceHash) external {
        DisputeInfo storage d = _getOpenDispute(disputeId);
        if (evidenceHash == bytes32(0)) revert Dispute__ZeroHash();
        if (block.timestamp > d.evidenceDeadline) revert Dispute__EvidenceDeadlinePassed();

        if (msg.sender == d.user) {
            d.userEvidenceHash = evidenceHash;
        } else if (msg.sender == d.provider) {
            d.providerEvidenceHash = evidenceHash;
        } else {
            revert Dispute__NotParticipant(msg.sender);
        }

        emit EvidenceSubmitted(disputeId, msg.sender, evidenceHash);
    }

    // ── 結案 ───────────────────────────────────

    /// @notice 仲裁者裁決
    /// @dev 裁決類型與金額必須一致（CR-DSP-01）：
    ///      FULL_REFUND      → refund == disputedAmount，slash == 0
    ///      PARTIAL_REFUND   → 0 < refund < disputedAmount，slash == 0
    ///      NO_REFUND        → refund == 0，slash == 0（保證金歸供應商）
    ///      REFUND_AND_SLASH → 0 < refund <= disputedAmount，slash > 0
    function resolveDispute(
        bytes32 disputeId,
        Resolution resolution,
        uint256 refundAmount,
        uint256 slashAmount
    ) external onlyOwner nonReentrant {
        DisputeInfo storage d = _getOpenDispute(disputeId);
        uint256 disputed = d.disputedAmount;

        if (resolution == Resolution.FULL_REFUND) {
            if (refundAmount != disputed || slashAmount != 0) revert Dispute__InvalidResolution();
        } else if (resolution == Resolution.PARTIAL_REFUND) {
            if (refundAmount == 0 || refundAmount >= disputed || slashAmount != 0) revert Dispute__InvalidResolution();
        } else if (resolution == Resolution.NO_REFUND) {
            if (refundAmount != 0 || slashAmount != 0) revert Dispute__InvalidResolution();
        } else {
            if (refundAmount == 0 || refundAmount > disputed || slashAmount == 0) revert Dispute__InvalidResolution();
        }

        bool rejected = resolution == Resolution.NO_REFUND;
        _close(
            d,
            rejected ? DisputeStatus.REJECTED : DisputeStatus.RESOLVED,
            resolution,
            refundAmount,
            slashAmount,
            rejected
        );
    }

    /// @notice 供應商於證據期內未提交證據：任何人可觸發全額退款
    function autoResolve(bytes32 disputeId) external nonReentrant {
        DisputeInfo storage d = _getOpenDispute(disputeId);
        if (block.timestamp <= d.evidenceDeadline) revert Dispute__EvidenceDeadlineNotPassed();
        if (d.providerEvidenceHash != bytes32(0)) revert Dispute__ProviderHasResponded();

        _close(d, DisputeStatus.AUTO_RESOLVED, Resolution.FULL_REFUND, d.disputedAmount, 0, false);
    }

    /// @notice 供應商已回應但仲裁者逾期未裁決：任何人可觸發，不退款、保證金退還（D1）
    function resolveByTimeout(bytes32 disputeId) external nonReentrant {
        DisputeInfo storage d = _getOpenDispute(disputeId);
        if (d.providerEvidenceHash == bytes32(0)) revert Dispute__ProviderHasNotResponded();
        uint256 deadline = d.evidenceDeadline + ARBITRATION_PERIOD;
        if (block.timestamp <= deadline) revert Dispute__ArbitrationPeriodNotPassed(deadline);

        _close(d, DisputeStatus.TIMED_OUT, Resolution.NO_REFUND, 0, 0, false);
    }

    /// @dev 所有結案路徑共用。退款：供應商餘額 → 質押 → 記為 unpaid（不 revert）。
    function _close(
        DisputeInfo storage d,
        DisputeStatus status,
        Resolution resolution,
        uint256 refundAmount,
        uint256 slashAmount,
        bool bondToProvider
    ) private {
        bytes32 disputeId = d.disputeId;
        address provider = d.provider;

        d.status = status;
        d.refundAmount = refundAmount;
        d.resolvedAt = block.timestamp;
        _activeDisputeCount[provider] -= 1;

        _vault.releaseDisputeAmount(provider, d.disputedAmount);
        _payRefund(d, refundAmount);

        if (slashAmount != 0) {
            _registry.slash(provider, slashAmount, d.userEvidenceHash, disputeId);
            d.slashAmount = slashAmount;
        }

        // 保證金去向由 Vault 的 DisputeBondReleased 事件描述
        _vault.releaseDisputeBond(disputeId, bondToProvider ? provider : d.user);

        emit DisputeClosed(
            disputeId, status, resolution, refundAmount, d.paidFromBalance, d.paidFromStake, d.unpaid, slashAmount
        );
    }

    function _payRefund(DisputeInfo storage d, uint256 refundAmount) private {
        if (refundAmount == 0) return;
        uint256 paidFromBalance = _vault.executeDisputeRefund(d.disputeId, d.user, d.provider, refundAmount);
        uint256 paidFromStake;
        if (paidFromBalance < refundAmount) {
            paidFromStake = _registry.compensate(d.provider, d.user, refundAmount - paidFromBalance, d.disputeId);
        }
        d.paidFromBalance = paidFromBalance;
        d.paidFromStake = paidFromStake;
        d.unpaid = refundAmount - paidFromBalance - paidFromStake;
    }

    // ── 雙簽罰沒（D14）─────────────────────────

    /// @notice 出示同一供應商對同一憑證的兩份不同金額 UsageReport 簽名
    /// @dev 金額相同（僅 reportedAt 不同）是合法重試，不構成衝突。每個 macaroonId 只罰一次。
    ///      若鏈上結算金額高於兩份中較低者，且該憑證沒有爭議，另由供應商補償使用者差額。
    function slashEquivocation(
        X402Types.UsageReport calldata reportA,
        bytes calldata sigA,
        X402Types.UsageReport calldata reportB,
        bytes calldata sigB
    ) external nonReentrant {
        bytes32 macaroonId = reportA.macaroonId;
        if (macaroonId != reportB.macaroonId || reportA.actualAmount == reportB.actualAmount) {
            revert Dispute__ReportsNotConflicting();
        }

        address provider = ECDSA.recover(X402Types.usageReportDigest(reportA, address(_vault)), sigA);
        if (provider != ECDSA.recover(X402Types.usageReportDigest(reportB, address(_vault)), sigB)) {
            revert Dispute__SignerMismatch();
        }
        if (!_registry.isRegistered(provider)) revert Dispute__ProviderNotRegistered(provider);

        // 以（憑證、簽署者）為鍵：無關的供應商對同一 macaroonId 自簽兩份回報，不會佔用真正供應商的罰沒紀錄
        bytes32 punishKey = keccak256(abi.encode(macaroonId, provider));
        if (_equivocationPunished[punishKey]) revert Dispute__AlreadyPunished(macaroonId);
        _equivocationPunished[punishKey] = true;

        uint256 lower = reportA.actualAmount < reportB.actualAmount ? reportA.actualAmount : reportB.actualAmount;
        uint256 compensation = _compensateOvercharge(macaroonId, provider, lower);
        uint256 slashAmount = _slashForEquivocation(macaroonId, provider, keccak256(abi.encode(sigA, sigB)));

        emit EquivocationSlashed(macaroonId, provider, slashAmount, compensation, msg.sender);
    }

    /// @dev 鏈上結算金額高於較低的那份簽名、且該憑證尚無爭議時，由供應商（餘額 → 質押）補償差額。
    ///      已有爭議者由爭議流程處理金額，不重複補償。
    function _compensateOvercharge(bytes32 macaroonId, address provider, uint256 lower)
        private
        returns (uint256 compensation)
    {
        IVault.SettlementRecord memory rec = _vault.getSettlement(macaroonId);
        if (rec.postedAt == 0) return 0;
        if (rec.provider != provider) revert Dispute__NotSettlementProvider(provider, rec.provider);
        if (_macaroonToDispute[macaroonId] != bytes32(0) || rec.amount <= lower) return 0;

        uint256 owed = uint256(rec.amount) - lower;
        compensation = _vault.executeDisputeRefund(macaroonId, rec.user, provider, owed);
        if (compensation < owed) {
            compensation += _registry.compensate(provider, rec.user, owed - compensation, macaroonId);
        }
        _compensated[macaroonId] = compensation;
    }

    /// @dev 罰沒質押的 10%，不超過 Registry 上限
    function _slashForEquivocation(bytes32 macaroonId, address provider, bytes32 evidenceHash)
        private
        returns (uint256 slashAmount)
    {
        uint256 stake = _registry.getProvider(provider).stakeAmount;
        slashAmount = (stake * EQUIVOCATION_SLASH_BPS) / BPS_DENOMINATOR;
        uint256 maxSlash = (stake * _registry.getMaxSlashPercentage()) / BPS_DENOMINATOR;
        if (slashAmount > maxSlash) slashAmount = maxSlash;
        if (slashAmount != 0) _registry.slash(provider, slashAmount, evidenceHash, macaroonId);
    }

    // ── Admin ──────────────────────────────────

    function setEvidencePeriod(uint256 periodInSeconds) external onlyOwner {
        if (periodInSeconds < MIN_EVIDENCE_PERIOD || periodInSeconds > MAX_EVIDENCE_PERIOD) {
            revert Dispute__InvalidEvidencePeriod(periodInSeconds);
        }
        uint256 oldPeriod = _evidencePeriod;
        _evidencePeriod = periodInSeconds;
        emit EvidencePeriodUpdated(oldPeriod, periodInSeconds);
    }

    // ── View Functions ─────────────────────────

    function getDispute(bytes32 disputeId) external view returns (DisputeInfo memory) {
        return _disputes[disputeId];
    }

    function getMacaroonDispute(bytes32 macaroonId) external view returns (bool hasDispute, bytes32 disputeId) {
        disputeId = _macaroonToDispute[macaroonId];
        hasDispute = disputeId != bytes32(0);
    }

    function getProviderActiveDisputeCount(address provider) external view returns (uint256) {
        return _activeDisputeCount[provider];
    }

    function getEvidencePeriod() external view returns (uint256) {
        return _evidencePeriod;
    }

    function getDisputeWindow() external pure returns (uint256) {
        return DISPUTE_WINDOW;
    }

    function getArbitrationPeriod() external pure returns (uint256) {
        return ARBITRATION_PERIOD;
    }

    /// @notice 保證金 = max(0.1 USDC, 爭議額 / 10)（整數除法）
    function computeBond(uint256 disputedAmount) public pure returns (uint256) {
        uint256 proportional = disputedAmount / BOND_DIVISOR;
        return proportional > MIN_BOND ? proportional : MIN_BOND;
    }

    function getCompensated(bytes32 macaroonId) external view returns (uint256) {
        return _compensated[macaroonId];
    }

    function isEquivocationPunished(bytes32 macaroonId, address provider) external view returns (bool) {
        return _equivocationPunished[keccak256(abi.encode(macaroonId, provider))];
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    function getRegistry() external view returns (address) {
        return address(_registry);
    }

    // ── Internal ───────────────────────────────

    function _getOpenDispute(bytes32 disputeId) private view returns (DisputeInfo storage d) {
        d = _disputes[disputeId];
        if (d.openedAt == 0) revert Dispute__DisputeNotFound(disputeId);
        if (d.status != DisputeStatus.EVIDENCE_PERIOD) revert Dispute__InvalidStatus(d.status);
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
