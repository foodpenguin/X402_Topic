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
    error Dispute__NoProvenEquivocation(bytes32 macaroonId, address provider);
    error Dispute__DisputeActive(bytes32 disputeId);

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

    // ── FIX_PLAN C-3／C-4 附加（只附加在既有變數之後）──
    /// @dev keccak256(macaroonId, provider) → 已證明的較低金額（所有已出示的雙簽中最小者）
    mapping(bytes32 => ProvenAmount) private _provenLower;
    /// @dev macaroonId → 爭議實際退還使用者的金額（供應商餘額＋質押）；雙簽補償扣除這個金額，總額不超過結算額
    mapping(bytes32 => uint256) private _disputeRefunded;

    // ── 審計 20261203 第 1 項附加（只附加在既有變數之後）──
    /// @dev macaroonId → 雙簽補償的質押部分正在延後（_stakeCompensationOpen 尚未成立）
    mapping(bytes32 => bool) private _stakeCompDeferred;
    /// @dev provider → 延後中的筆數。Registry.completeUnstake 要求為 0：延後的補償開放領取的條件與解除質押相同，
    ///      不擋的話供應商可以在同一個區塊搶先取回質押
    mapping(address => uint256) private _deferredStakeCompCount;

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

        // 保證金由使用者的錢包支付（需先對 Vault approve）；不足時整筆 revert。不動用 Vault 餘額（可能已被鏈下圈存）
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
        _disputeRefunded[d.macaroonId] += d.paidFromBalance + d.paidFromStake;
        // 已證明的雙簽補償在結案時一併支付（審計 20261203 第 5 項）：否則同一筆交易接著解除質押時，延後的補償會落空
        _tryCompensate(d.macaroonId, provider);

        // 罰沒截到「補償之後」的質押上限（FIX_PLAN C-6）：退款可能已動用質押，原本的上限會讓整筆裁決 revert。
        // 實際罰沒額寫入紀錄與事件；仲裁者可先以 previewResolution 查看
        uint256 slashed = slashAmount == 0 ? 0 : _cappedSlash(provider, slashAmount);
        if (slashed != 0) _registry.slash(provider, slashed, d.userEvidenceHash, disputeId);
        d.slashAmount = slashed;

        // 保證金去向由 Vault 的 DisputeBondReleased 事件描述
        _vault.releaseDisputeBond(disputeId, bondToProvider ? provider : d.user);

        emit DisputeClosed(
            disputeId, status, resolution, refundAmount, d.paidFromBalance, d.paidFromStake, d.unpaid, slashed
        );
    }

    /// @dev 目前質押下可罰沒的上限（未註冊者為 0）
    function _cappedSlash(address provider, uint256 requested) private view returns (uint256) {
        if (!_registry.isRegistered(provider)) return 0;
        uint256 maxSlash = (_registry.getProvider(provider).stakeAmount * _registry.getMaxSlashPercentage()) / BPS_DENOMINATOR;
        return requested < maxSlash ? requested : maxSlash;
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

    // ── 雙簽罰沒與補償（D14；FIX_PLAN C-3、C-4、CP-5、CP-6）──────────

    /// @notice 出示同一供應商對同一憑證的兩份不同金額 UsageReport 簽名
    /// @dev 金額相同（僅 reportedAt 不同）是合法重試，不構成衝突。
    ///      罰沒與補償分開：
    ///        - 記下已證明的較低金額（所有出示過的雙簽中最小者），之後的補償依此計算。
    ///        - 罰沒每個（憑證、簽署者）只做一次（實際罰沒額為 0 時不算）；已罰過不再 revert。簽署者未註冊（或已解質押）時略過罰沒，仍記下較低金額。
    ///        - 憑證已上鏈且沒有進行中的爭議時，順便補償使用者（不 revert：尚未上鏈、爭議進行中或應補為 0 時略過，之後以
    ///          claimEquivocationCompensation 領取；這筆憑證的爭議結案時也會一併支付）。舉證不會因為爭議進行中而失敗，
    ///          罰沒也不會等爭議結案。
    ///        - 補償先用供應商的可用餘額；質押的部分要等到與解除質押相同的條件才支付（見 _stakeCompensationOpen）。
    ///        - 先補償、再罰沒（與 _close 相同）：罰沒以「補償後、再扣掉尚未付清的應補」的質押計算，受害的使用者優先於國庫。
    ///          （憑證尚未上鏈時無從補償，罰沒當下完成；之後的補償由餘額與剩下的質押支付。）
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

        // 以（憑證、簽署者）為鍵：無關的簽署者對同一 macaroonId 自簽兩份回報，不會佔用真正供應商的紀錄
        bytes32 key = keccak256(abi.encode(macaroonId, provider));
        uint256 lower = reportA.actualAmount < reportB.actualAmount ? reportA.actualAmount : reportB.actualAmount;
        ProvenAmount storage proven = _provenLower[key];
        if (!proven.set || lower < proven.amount) {
            proven.set = true;
            proven.amount = lower;
        }

        uint256 compensation = _tryCompensate(macaroonId, provider);
        uint256 slashAmount;
        if (!_equivocationPunished[key] && _registry.isRegistered(provider)) {
            slashAmount = _slashForEquivocation(macaroonId, provider, keccak256(abi.encode(sigA, sigB)), _owedTo(macaroonId, provider));
            // 實際罰到才標記：尚未付清的應補大於等於質押時罰沒為 0，受害者領取後再次舉證仍可罰沒（審計 20261203 第 13 項）
            if (slashAmount != 0) _equivocationPunished[key] = true;
        }

        emit EquivocationSlashed(macaroonId, provider, slashAmount, compensation, msg.sender);
    }

    /// @notice 領取雙簽補償（任何人可呼叫；款項付給該筆結算的使用者）
    /// @dev 需要：憑證已上鏈結算、結算的供應商就是已證明雙簽的簽署者、沒有進行中的爭議（結案後再領）。
    ///      應補 = 結算額 − 已證明的較低金額 − 爭議已退還 − 已補償（下限 0）；
    ///      供應商 Vault 可用餘額（扣除其他爭議的保留額）→ 質押（已註冊、且符合 _stakeCompensationOpen）→ 不足的部分之後可再領。
    ///      這次付不出任何金額時回傳 0，不 revert。
    /// @return paid 這次付給使用者的金額
    function claimEquivocationCompensation(bytes32 macaroonId) external nonReentrant returns (uint256 paid) {
        IVault.SettlementRecord memory rec = _vault.getSettlement(macaroonId);
        if (rec.postedAt == 0) revert Dispute__NotSettled(macaroonId);
        if (!_provenLower[keccak256(abi.encode(macaroonId, rec.provider))].set) {
            revert Dispute__NoProvenEquivocation(macaroonId, rec.provider);
        }
        bytes32 disputeId = _macaroonToDispute[macaroonId];
        if (disputeId != bytes32(0) && _disputes[disputeId].status == DisputeStatus.EVIDENCE_PERIOD) {
            revert Dispute__DisputeActive(disputeId);
        }
        return _compensate(macaroonId, rec);
    }

    /// @notice 目前應補（雙簽）：沒有已證明的雙簽、尚未上鏈或爭議進行中時為 0
    function owedEquivocationCompensation(bytes32 macaroonId) external view returns (uint256) {
        IVault.SettlementRecord memory rec = _vault.getSettlement(macaroonId);
        if (rec.postedAt == 0) return 0;
        bytes32 disputeId = _macaroonToDispute[macaroonId];
        if (disputeId != bytes32(0) && _disputes[disputeId].status == DisputeStatus.EVIDENCE_PERIOD) return 0;
        return _owed(macaroonId, rec);
    }

    /// @dev slashEquivocation 與 _close 內的補償：任何條件不符都略過，不 revert
    function _tryCompensate(bytes32 macaroonId, address signer) private returns (uint256) {
        IVault.SettlementRecord memory rec = _vault.getSettlement(macaroonId);
        if (rec.postedAt == 0 || rec.provider != signer) return 0;
        bytes32 disputeId = _macaroonToDispute[macaroonId];
        if (disputeId != bytes32(0) && _disputes[disputeId].status == DisputeStatus.EVIDENCE_PERIOD) return 0;
        return _compensate(macaroonId, rec);
    }

    /// @dev 簽署者 signer 對這筆憑證尚未付清的應補（憑證未上鏈或結算的供應商不是 signer 時為 0）
    function _owedTo(bytes32 macaroonId, address signer) private view returns (uint256) {
        IVault.SettlementRecord memory rec = _vault.getSettlement(macaroonId);
        if (rec.postedAt == 0 || rec.provider != signer) return 0;
        return _owed(macaroonId, rec);
    }

    function _owed(bytes32 macaroonId, IVault.SettlementRecord memory rec) private view returns (uint256) {
        return _owedAfter(macaroonId, rec, 0);
    }

    /// @dev 應補；extraRefunded 是尚未記入 _disputeRefunded 的爭議退款（previewResolution 用）
    function _owedAfter(bytes32 macaroonId, IVault.SettlementRecord memory rec, uint256 extraRefunded)
        private
        view
        returns (uint256)
    {
        ProvenAmount storage proven = _provenLower[keccak256(abi.encode(macaroonId, rec.provider))];
        if (!proven.set) return 0;
        // 先比較再相加（審計 20261203 第 10 項）：供應商可自簽天文數字的回報，相加會溢位。
        // _close 結案時也會計算應補，溢位會讓爭議無法結案
        uint256 settled = uint256(rec.amount);
        if (proven.amount >= settled) return 0;
        uint256 deducted = proven.amount + _disputeRefunded[macaroonId] + _compensated[macaroonId] + extraRefunded;
        return settled > deducted ? settled - deducted : 0;
    }

    function _compensate(bytes32 macaroonId, IVault.SettlementRecord memory rec) private returns (uint256 paid) {
        uint256 owed = _owed(macaroonId, rec);
        if (owed == 0) {
            _setStakeCompDeferred(macaroonId, rec.provider, false); // 例如爭議結案已全額退款
            return 0;
        }
        paid = _vault.executeDisputeRefund(macaroonId, rec.user, rec.provider, owed);
        if (paid < owed) {
            if (_stakeCompensationOpen(rec.provider)) {
                paid += _registry.compensate(rec.provider, rec.user, owed - paid, macaroonId);
                _setStakeCompDeferred(macaroonId, rec.provider, false); // 質押已盡力支付（不足的部分之後只能由餘額支付）
            } else {
                _setStakeCompDeferred(macaroonId, rec.provider, true);
            }
        } else {
            _setStakeCompDeferred(macaroonId, rec.provider, false);
        }
        if (paid == 0) return 0;
        _compensated[macaroonId] += paid;
        emit EquivocationCompensated(macaroonId, rec.provider, rec.user, paid);
    }

    /// @dev 標記或清除「質押補償延後中」，維護每個供應商的筆數
    function _setStakeCompDeferred(bytes32 macaroonId, address provider, bool deferred) private {
        if (_stakeCompDeferred[macaroonId] == deferred) return;
        _stakeCompDeferred[macaroonId] = deferred;
        if (deferred) {
            _deferredStakeCompCount[provider] += 1;
            emit StakeCompensationDeferred(macaroonId, provider);
        } else {
            _deferredStakeCompCount[provider] -= 1;
        }
    }

    /// @dev 雙簽補償可動用質押的條件，與 Registry.completeUnstake 相同：沒有進行中的爭議，且供應商最後一筆結算的
    ///      爭議窗口已過（審計 20261203 第 1 項）。質押是所有使用者爭議的共同兜底，不能讓供應商用分身做假結算再自報雙簽，
    ///      在其他使用者還能開爭議時把質押轉走。代價：真正的受害者要等到條件成立才拿到質押支付的部分（餘額部分立即支付）。
    function _stakeCompensationOpen(address provider) private view returns (bool) {
        return _stakeCompensationOpenWith(provider, _activeDisputeCount[provider]);
    }

    function _stakeCompensationOpenWith(address provider, uint256 activeDisputes) private view returns (bool) {
        if (activeDisputes != 0) return false;
        uint256 lastSettledAt = _vault.getLastSettledAt(provider);
        return lastSettledAt == 0 || block.timestamp > lastSettledAt + DISPUTE_WINDOW;
    }

    /// @dev 罰沒質押的 10%，不超過 Registry 上限。尚未付清的應補 owedLeft 先自質押扣除再計算，受害者優先於國庫
    function _slashForEquivocation(bytes32 macaroonId, address provider, bytes32 evidenceHash, uint256 owedLeft)
        private
        returns (uint256 slashAmount)
    {
        uint256 stake = _registry.getProvider(provider).stakeAmount;
        stake = stake > owedLeft ? stake - owedLeft : 0;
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

    function getDeferredStakeCompensationCount(address provider) external view returns (uint256) {
        return _deferredStakeCompCount[provider];
    }

    function isStakeCompensationDeferred(bytes32 macaroonId) external view returns (bool) {
        return _stakeCompDeferred[macaroonId];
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

    function getProvenLowerAmount(bytes32 macaroonId, address provider) external view returns (bool proven, uint256 amount) {
        ProvenAmount storage p = _provenLower[keccak256(abi.encode(macaroonId, provider))];
        return (p.set, p.amount);
    }

    function getDisputeRefunded(bytes32 macaroonId) external view returns (uint256) {
        return _disputeRefunded[macaroonId];
    }

    /// @notice 裁決的預覽（FIX_PLAN C-6）：以目前的餘額與質押計算退款來源與實際罰沒額，不改變狀態
    function previewResolution(bytes32 disputeId, uint256 refundAmount, uint256 slashAmount)
        external
        view
        returns (uint256 paidFromBalance, uint256 paidFromStake, uint256 unpaid, uint256 slashApplied)
    {
        DisputeInfo storage d = _disputes[disputeId];
        if (d.openedAt == 0) revert Dispute__DisputeNotFound(disputeId);
        // 與 Vault.executeDisputeRefund 一致：結案先釋放這筆的保留額，再從扣除其他爭議保留額後的可用餘額支付
        uint256 balance = _vault.getUserBalance(d.provider);
        uint256 otherReserved = d.status == DisputeStatus.EVIDENCE_PERIOD
            ? _vault.getReservedAmount(d.provider) - d.disputedAmount
            : _vault.getReservedAmount(d.provider);
        balance = balance > otherReserved ? balance - otherReserved : 0;
        paidFromBalance = refundAmount < balance ? refundAmount : balance;
        bool registered = _registry.isRegistered(d.provider);
        uint256 stake = registered ? _registry.getProvider(d.provider).stakeAmount : 0;
        uint256 rest = refundAmount - paidFromBalance;
        paidFromStake = rest < stake ? rest : stake;
        unpaid = rest - paidFromStake;
        if (registered && slashAmount != 0) {
            // 與 _close 相同：罰沒之前先支付這筆憑證已證明的雙簽補償（可能動用質押）
            uint256 stakeLeft = stake - paidFromStake;
            stakeLeft -= _previewCloseCompensationFromStake(d, paidFromBalance + paidFromStake, balance - paidFromBalance, stakeLeft);
            uint256 maxSlash = (stakeLeft * _registry.getMaxSlashPercentage()) / BPS_DENOMINATOR;
            slashApplied = slashAmount < maxSlash ? slashAmount : maxSlash;
        }
    }

    /// @dev previewResolution 用：結案時 _tryCompensate 會從質押支付的雙簽補償（先用剩下的可用餘額）
    function _previewCloseCompensationFromStake(
        DisputeInfo storage d,
        uint256 refundPaid,
        uint256 balanceLeft,
        uint256 stakeLeft
    ) private view returns (uint256) {
        IVault.SettlementRecord memory rec = _vault.getSettlement(d.macaroonId);
        if (rec.postedAt == 0 || rec.provider != d.provider) return 0;
        uint256 owed = _owedAfter(d.macaroonId, rec, refundPaid);
        if (owed <= balanceLeft) return 0;
        uint256 active = _activeDisputeCount[d.provider];
        if (d.status == DisputeStatus.EVIDENCE_PERIOD) active -= 1; // 結案時已扣掉這一筆
        if (!_stakeCompensationOpenWith(d.provider, active)) return 0;
        owed -= balanceLeft;
        return owed < stakeLeft ? owed : stakeLeft;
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
