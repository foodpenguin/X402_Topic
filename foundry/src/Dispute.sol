// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IDispute} from "./interface/IDispute.sol";
import {IVault} from "./interface/IVault.sol";
import {IRegistry} from "./interface/IRegistry.sol";
import {X402Types} from "./lib/X402Types.sol";

/**
 * @title Dispute
 * @dev 爭議解決合約
 * @notice 處理供應商服務爭議：開啟 → 證據收集 → 仲裁/自動裁決 → 退款/Slash
 *         開啟爭議必須出示 LockAuthorization 雙簽（使用者 + Gateway 附署），
 *         防止免審核架構下以虛構 Macaroon 掏空供應商餘額（F2 修復）。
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
    error Dispute__NotAuthUser(address caller, address authUser);
    error Dispute__AmountExceedsCap(uint256 disputed, uint256 maxCap);
    error Dispute__DisputeWindowPassed(uint256 expiresAt, uint256 windowEnd);
    error Dispute__InvalidUserSignature();
    error Dispute__InvalidGatewaySignature();
    error Dispute__CannotRevokeActiveSigner();

    // ── Constants ──────────────────────────────
    uint256 private constant MIN_EVIDENCE_PERIOD = 1 days;
    uint256 private constant MAX_EVIDENCE_PERIOD = 7 days;

    /// @notice Macaroon 到期後仍可開啟爭議的窗口（防陳年舊帳）
    uint256 public constant DISPUTE_WINDOW = 14 days;

    // ── Storage ────────────────────────────────
    IVault private _vault;
    IRegistry private _registry;
    uint256 private _evidencePeriod;

    mapping(bytes32 => DisputeInfo) private _disputes;
    mapping(bytes32 => bytes32) private _macaroonToDispute;
    mapping(address => uint256) private _activeDisputeCount;

    // Gateway 附署簽名者（驗證 LockAuthorization 的 gatewaySig）
    // 注意: UUPS 升級，新增儲存必須 append 於此之後
    address private _gatewayAttestationSigner;

    // F13 修復：有效附署金鑰**集合**（非單一地址）
    //
    // 為何需要集合: 附署是對「此 Macaroon 確由 Gateway 簽發」的歷史事實見證。
    // 若只認當前金鑰，一旦輪換，所有既有 Macaroon 的附署立即失效 —— 使用者
    // 將無法對這些憑證開啟爭議，等同金鑰輪換即摧毀使用者的求償權。
    //
    // 輪換 SOP: 加入新金鑰 → 新憑證改用新金鑰簽發 → 待舊金鑰簽發的憑證全數
    //           超過 expiresAt + DISPUTE_WINDOW (14 天) 後，才 revoke 舊金鑰。
    mapping(address => bool) private _validAttestationSigners;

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

    /// @notice 開啟爭議 — 必須出示 LockAuthorization 雙簽（F2 修復）
    /// @dev 驗證使用者簽名（證明圈存承諾真實）+ Gateway 附署（證明 Macaroon 確實簽發），
    ///      虛構爭議不可能成立；autoResolve 最大損害被限制在真實 Macaroon 的 cap 內。
    function openDispute(
        X402Types.LockAuthorization calldata auth,
        bytes calldata userSig,
        bytes calldata gatewaySig,
        DisputeReason reason,
        uint256 disputedAmount,
        bytes32 evidenceHash
    ) external returns (bytes32 disputeId) {
        if (auth.macaroonId == bytes32(0)) revert Dispute__ZeroHash();
        if (evidenceHash == bytes32(0)) revert Dispute__ZeroHash();
        if (auth.provider == address(0)) revert Dispute__ZeroAddress();
        if (disputedAmount == 0) revert Dispute__ZeroAmount();
        if (msg.sender != auth.user) revert Dispute__NotAuthUser(msg.sender, auth.user);
        if (disputedAmount > auth.maxCap) revert Dispute__AmountExceedsCap(disputedAmount, auth.maxCap);
        if (block.timestamp > auth.expiresAt + DISPUTE_WINDOW) {
            revert Dispute__DisputeWindowPassed(auth.expiresAt, auth.expiresAt + DISPUTE_WINDOW);
        }
        if (_macaroonToDispute[auth.macaroonId] != bytes32(0)) {
            revert Dispute__MacaroonAlreadyDisputed(auth.macaroonId);
        }

        // 驗證雙簽（domain 以 Vault 為 verifyingContract，與 v2 ExitManager 共用）
        bytes32 digest = X402Types.lockAuthorizationDigest(auth, address(_vault));
        if (ECDSA.recover(digest, userSig) != auth.user) revert Dispute__InvalidUserSignature();
        // F13: 接受任一**目前有效**的附署金鑰，使輪換不會摧毀歷史證據
        if (!_validAttestationSigners[ECDSA.recover(digest, gatewaySig)]) {
            revert Dispute__InvalidGatewaySignature();
        }

        // 生成唯一 disputeId
        disputeId = keccak256(abi.encodePacked(auth.macaroonId, msg.sender, block.timestamp, block.number));

        uint256 deadline = block.timestamp + _evidencePeriod;

        _disputes[disputeId] = DisputeInfo({
            disputeId: disputeId,
            macaroonId: auth.macaroonId,
            user: auth.user,
            provider: auth.provider,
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

        _macaroonToDispute[auth.macaroonId] = disputeId;
        _activeDisputeCount[auth.provider] += 1;

        emit DisputeOpened(disputeId, auth.macaroonId, auth.user, auth.provider, reason, disputedAmount);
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

    /// @notice 設定當前 Gateway 附署簽名者（與 Vault withdrawSigner 分離，最小權限原則）
    /// @dev F13: 新金鑰加入有效集合，**舊金鑰仍保持有效**，
    ///      避免輪換摧毀既有 Macaroon 的附署（使用者將無法開啟爭議）。
    ///      舊金鑰須待其簽發的憑證全數逾 DISPUTE_WINDOW 後，再以 revokeAttestationSigner 移除。
    function setGatewayAttestationSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert Dispute__ZeroAddress();
        address oldSigner = _gatewayAttestationSigner;
        _gatewayAttestationSigner = signer;
        _validAttestationSigners[signer] = true;
        emit GatewayAttestationSignerUpdated(oldSigner, signer);
    }

    /// @notice 撤銷已輪換的舊附署金鑰
    /// @dev ⚠️ 撤銷後，該金鑰附署的所有 Macaroon 將無法再開啟爭議。
    ///      務必等到舊金鑰簽發的憑證全數超過 expiresAt + DISPUTE_WINDOW 後才執行。
    ///      不可撤銷當前使用中的金鑰（避免誤操作導致新憑證也無法爭議）。
    function revokeAttestationSigner(address signer) external onlyOwner {
        if (signer == _gatewayAttestationSigner) revert Dispute__CannotRevokeActiveSigner();
        _validAttestationSigners[signer] = false;
        emit AttestationSignerRevoked(signer);
    }

    function isValidAttestationSigner(address signer) external view returns (bool) {
        return _validAttestationSigners[signer];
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

    function getGatewayAttestationSigner() external view returns (address) {
        return _gatewayAttestationSigner;
    }

    function getDisputeWindow() external pure returns (uint256) {
        return DISPUTE_WINDOW;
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
