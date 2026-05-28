// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

import {IDispute} from "./interface/IDispute.sol";
import {IVault} from "./interface/IVault.sol";
import {IRegistry} from "./interface/IRegistry.sol";

/**
 * @title Dispute
 * @dev 爭議解決合約
 * @notice 處理供應商服務爭議：開啟 → 證據收集 → 仲裁/自動裁決 → 退款/Slash
 *         openDispute 需額外傳入 provider 與 disputedAmount（鏈上無法查詢 Macaroon）
 */
contract Dispute is IDispute, UUPSUpgradeable, OwnableUpgradeable {

    // ── Custom Errors ──────────────────────────
    error Dispute__ZeroAddress();
    error Dispute__ZeroAmount();
    error Dispute__ZeroHash();
    error Dispute__DisputeNotFound(bytes32 disputeId);
    error Dispute__MacaroonAlreadyDisputed(bytes32 macaroonId);
    error Dispute__InvalidStatus(DisputeStatus current, DisputeStatus expected);
    error Dispute__EvidenceDeadlinePassed();
    error Dispute__EvidenceDeadlineNotPassed();
    error Dispute__NotParticipant(address caller);
    error Dispute__RefundExceedsDisputed(uint256 refund, uint256 disputed);
    error Dispute__ProviderHasResponded();
    error Dispute__InvalidEvidencePeriod(uint256 period);

    // ── Constants ──────────────────────────────
    uint256 private constant MIN_EVIDENCE_PERIOD = 1 days;
    uint256 private constant MAX_EVIDENCE_PERIOD = 7 days;

    // ── Storage ────────────────────────────────
    IVault private _vault;
    IRegistry private _registry;
    uint256 private _evidencePeriod;

    mapping(bytes32 => DisputeInfo) private _disputes;
    mapping(bytes32 => bytes32) private _macaroonToDispute;
    mapping(address => uint256) private _activeDisputeCount;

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
        if (vault_ == address(0) || registry_ == address(0) || owner_ == address(0))
            revert Dispute__ZeroAddress();
        if (evidencePeriod_ < MIN_EVIDENCE_PERIOD || evidencePeriod_ > MAX_EVIDENCE_PERIOD)
            revert Dispute__InvalidEvidencePeriod(evidencePeriod_);

        __Ownable_init(owner_);

        _vault = IVault(vault_);
        _registry = IRegistry(registry_);
        _evidencePeriod = evidencePeriod_;
    }

    // ── Write Functions ────────────────────────

    /// @notice 開啟爭議（需額外提供 provider 和 disputedAmount，因鏈上無法查詢 Macaroon）
    /// @dev 擴充原 IDispute 參數：增加 provider + disputedAmount
    function openDispute(
        bytes32 macaroonId,
        DisputeReason reason,
        bytes32 evidenceHash
    ) external returns (bytes32 disputeId) {
        // 無法在純鏈上取得 provider / amount，此處 revert 提示使用 openDisputeWithDetails
        revert("Use openDisputeWithDetails");
    }

    /// @notice 實際的爭議開啟函式（含完整參數）
    function openDisputeWithDetails(
        bytes32 macaroonId,
        DisputeReason reason,
        bytes32 evidenceHash,
        address provider,
        uint256 disputedAmount
    ) external returns (bytes32 disputeId) {
        if (macaroonId == bytes32(0)) revert Dispute__ZeroHash();
        if (evidenceHash == bytes32(0)) revert Dispute__ZeroHash();
        if (provider == address(0)) revert Dispute__ZeroAddress();
        if (disputedAmount == 0) revert Dispute__ZeroAmount();
        if (_macaroonToDispute[macaroonId] != bytes32(0)) {
            revert Dispute__MacaroonAlreadyDisputed(macaroonId);
        }

        // 生成唯一 disputeId
        disputeId = keccak256(abi.encodePacked(macaroonId, msg.sender, block.timestamp, block.number));

        uint256 deadline = block.timestamp + _evidencePeriod;

        _disputes[disputeId] = DisputeInfo({
            disputeId: disputeId,
            macaroonId: macaroonId,
            user: msg.sender,
            provider: provider,
            reason: reason,
            status: DisputeStatus.EVIDENCE_PERIOD,
            disputedAmount: disputedAmount,
            refundAmount: 0,
            slashAmount: 0,
            openedAt: block.timestamp,
            evidenceDeadline: deadline,
            resolvedAt: 0,
            userEvidenceHash: evidenceHash,
            providerEvidenceHash: bytes32(0)
        });

        _macaroonToDispute[macaroonId] = disputeId;
        _activeDisputeCount[provider] += 1;

        emit DisputeOpened(disputeId, macaroonId, msg.sender, provider, reason, disputedAmount);
    }

    /// @notice 提交額外證據
    function submitEvidence(bytes32 disputeId, bytes32 evidenceHash) external {
        DisputeInfo storage dispute = _getDisputeOrRevert(disputeId);
        if (evidenceHash == bytes32(0)) revert Dispute__ZeroHash();

        // 只有在證據期內可提交
        if (dispute.status != DisputeStatus.EVIDENCE_PERIOD) {
            revert Dispute__InvalidStatus(dispute.status, DisputeStatus.EVIDENCE_PERIOD);
        }
        if (block.timestamp > dispute.evidenceDeadline) {
            revert Dispute__EvidenceDeadlinePassed();
        }

        // 只有爭議雙方可提交
        if (msg.sender == dispute.user) {
            dispute.userEvidenceHash = evidenceHash;
        } else if (msg.sender == dispute.provider) {
            dispute.providerEvidenceHash = evidenceHash;
        } else {
            revert Dispute__NotParticipant(msg.sender);
        }

        emit EvidenceSubmitted(disputeId, msg.sender, evidenceHash);
    }

    /// @notice 仲裁者裁決爭議
    function resolveDispute(
        bytes32 disputeId,
        Resolution resolution,
        uint256 refundAmount,
        uint256 slashAmount
    ) external onlyOwner {
        DisputeInfo storage dispute = _getDisputeOrRevert(disputeId);

        // 裁決只能在 EVIDENCE_PERIOD 或之後（但未結案）
        if (dispute.status != DisputeStatus.EVIDENCE_PERIOD && dispute.status != DisputeStatus.ARBITRATION) {
            revert Dispute__InvalidStatus(dispute.status, DisputeStatus.ARBITRATION);
        }

        // 退款不可超過爭議金額
        if (refundAmount > dispute.disputedAmount) {
            revert Dispute__RefundExceedsDisputed(refundAmount, dispute.disputedAmount);
        }

        // 根據 resolution 設定最終狀態
        DisputeStatus finalStatus = (resolution == Resolution.NO_REFUND)
            ? DisputeStatus.REJECTED
            : DisputeStatus.RESOLVED;

        dispute.status = finalStatus;
        dispute.refundAmount = refundAmount;
        dispute.slashAmount = slashAmount;
        dispute.resolvedAt = block.timestamp;

        _activeDisputeCount[dispute.provider] -= 1;

        // 執行退款（透過 Vault）
        if (refundAmount > 0) {
            _vault.executeDisputeRefund(disputeId, dispute.user, dispute.provider, refundAmount);
        }

        // 執行 Slash（透過 Registry）
        if (slashAmount > 0 && (resolution == Resolution.REFUND_AND_SLASH)) {
            _registry.slash(dispute.provider, slashAmount, dispute.userEvidenceHash, disputeId);
        }

        emit DisputeResolved(disputeId, resolution, refundAmount, slashAmount, msg.sender);
    }

    /// @notice 逾時自動裁決 — 任何人可呼叫
    function autoResolve(bytes32 disputeId) external {
        DisputeInfo storage dispute = _getDisputeOrRevert(disputeId);

        if (dispute.status != DisputeStatus.EVIDENCE_PERIOD) {
            revert Dispute__InvalidStatus(dispute.status, DisputeStatus.EVIDENCE_PERIOD);
        }
        // 必須逾期
        if (block.timestamp <= dispute.evidenceDeadline) {
            revert Dispute__EvidenceDeadlineNotPassed();
        }
        // 供應商必須未回應
        if (dispute.providerEvidenceHash != bytes32(0)) {
            revert Dispute__ProviderHasResponded();
        }

        // 全額退款
        dispute.status = DisputeStatus.AUTO_RESOLVED;
        dispute.refundAmount = dispute.disputedAmount;
        dispute.resolvedAt = block.timestamp;

        _activeDisputeCount[dispute.provider] -= 1;

        _vault.executeDisputeRefund(disputeId, dispute.user, dispute.provider, dispute.disputedAmount);

        emit DisputeAutoResolved(disputeId, dispute.disputedAmount);
    }

    /// @notice 設定證據期時長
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

    function getMacaroonDispute(bytes32 macaroonId)
        external view returns (bool hasDispute, bytes32 disputeId)
    {
        disputeId = _macaroonToDispute[macaroonId];
        hasDispute = disputeId != bytes32(0);
    }

    function getProviderActiveDisputeCount(address provider) external view returns (uint256) {
        return _activeDisputeCount[provider];
    }

    function getEvidencePeriod() external view returns (uint256) {
        return _evidencePeriod;
    }

    // ── Internal ───────────────────────────────

    function _getDisputeOrRevert(bytes32 disputeId) private view returns (DisputeInfo storage) {
        DisputeInfo storage dispute = _disputes[disputeId];
        if (dispute.openedAt == 0) revert Dispute__DisputeNotFound(disputeId);
        return dispute;
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
