// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {X402Types} from "../lib/X402Types.sol";

/**
 * @title IDispute
 * @dev 支付爭議介面（規格 v3 §6，見 Backend/docs/Protocol_Spec_v3.md）
 *
 * 核心規則：
 *   - 只能對 Vault 中存在的逐筆結算紀錄開爭議（F20）；求償上限是實付額。
 *   - 窗口：結算上鏈後 72 小時（D3）。
 *   - 開啟時從使用者保留保證金 max(0.1 USDC, 10%)（D2），並對供應商保留爭議金額。
 *   - 每筆爭議必定可結案：供應商未回應 → autoResolve；仲裁者缺席 → resolveByTimeout（D1、D5）。
 *   - 退款先由供應商 Vault 餘額支付，不足由質押補足，仍不足記為 unpaid，不 revert（F18）。
 *   - 供應商對同一憑證簽兩份不同金額可被舉證罰沒（D14）。
 */
interface IDispute {
    // ==========================================
    // Enums
    // ==========================================

    enum DisputeStatus {
        OPENED,            // 保留值（從未寫入；為維持列舉值不變而保留）
        EVIDENCE_PERIOD,   // 證據收集期（雙方可提交）
        ARBITRATION,       // 保留值（從未寫入；仲裁期以時間判定）
        RESOLVED,          // 仲裁者裁決退款（全額／部分／含罰沒）
        REJECTED,          // 仲裁者駁回（不退款，保證金歸供應商）
        AUTO_RESOLVED,     // 供應商逾時未回應，全額退款
        TIMED_OUT          // 仲裁逾時，不退款、保證金退還（D1）
    }

    // 純支付定位下，協議看不到資料流量，僅保留可用簽名回執客觀裁決的理由。
    enum DisputeReason {
        OVERCHARGE,             // 收費超過回執／預期
        SERVICE_NOT_DELIVERED   // 已結算但主張未交付
    }

    enum Resolution {
        FULL_REFUND,          // 全額退款
        PARTIAL_REFUND,       // 部分退款
        NO_REFUND,            // 不退款
        REFUND_AND_SLASH      // 退款 + 罰沒供應商質押
    }

    // ==========================================
    // Events
    // ==========================================

    event DisputeOpened(
        bytes32 indexed disputeId,
        bytes32 indexed macaroonId,
        address indexed user,
        address provider,
        DisputeReason reason,
        uint256 amount,
        uint256 bond,
        uint256 evidenceDeadline
    );

    event EvidenceSubmitted(bytes32 indexed disputeId, address indexed submitter, bytes32 evidenceHash);

    /// @notice 爭議結案（所有結案路徑共用）。資金移動（退款、保證金、質押補償、罰沒）另由 Vault／Registry 事件描述。
    event DisputeClosed(
        bytes32 indexed disputeId,
        DisputeStatus status,
        Resolution resolution,
        uint256 refundAmount,
        uint256 paidFromBalance,
        uint256 paidFromStake,
        uint256 unpaid,
        uint256 slashAmount
    );

    event EquivocationSlashed(
        bytes32 indexed macaroonId,
        address indexed provider,
        uint256 slashAmount,
        uint256 compensation,
        address indexed reporter
    );

    /// @notice 雙簽補償已付給使用者（slashEquivocation 時順便付、該憑證的爭議結案時一併付，或之後以 claimEquivocationCompensation 領取）
    event EquivocationCompensated(bytes32 indexed macaroonId, address indexed provider, address indexed user, uint256 amount);
    /// @notice 雙簽補償的質押部分延後（供應商有進行中的爭議，或最後一筆結算的爭議窗口未過）。
    ///         條件成立後任何人可呼叫 claimEquivocationCompensation；在那之前供應商不能解除質押
    event StakeCompensationDeferred(bytes32 indexed macaroonId, address indexed provider);

    event EvidencePeriodUpdated(uint256 oldPeriod, uint256 newPeriod);

    // ==========================================
    // Structs
    // ==========================================

    /// @notice 已證明的雙簽較低金額
    struct ProvenAmount {
        uint256 amount;
        bool set;
    }

    struct DisputeInfo {
        bytes32 disputeId;
        bytes32 macaroonId;
        address user;
        address provider;
        DisputeReason reason;
        DisputeStatus status;
        uint256 disputedAmount;
        uint256 refundAmount;       // 裁決的退款額
        uint256 slashAmount;        // 實際罰沒額
        uint256 openedAt;
        uint256 evidenceDeadline;
        uint256 resolvedAt;         // 0 = 未結案
        bytes32 userEvidenceHash;
        bytes32 providerEvidenceHash;
        // ── v3 新增（只能附加於末端）──
        uint256 bond;               // 保證金
        uint256 paidFromBalance;    // 由供應商 Vault 餘額支付
        uint256 paidFromStake;      // 由質押補足
        uint256 unpaid;             // 仍未能支付
    }

    // ==========================================
    // Write Functions
    // ==========================================

    /// @notice 對一筆鏈上結算開啟爭議；呼叫者必須是該筆結算的使用者
    function openDispute(bytes32 macaroonId, DisputeReason reason, uint256 disputedAmount, bytes32 evidenceHash)
        external
        returns (bytes32 disputeId);

    /// @notice 提交證據（爭議雙方，證據期內）
    function submitEvidence(bytes32 disputeId, bytes32 evidenceHash) external;

    /// @notice 仲裁者裁決（owner）
    function resolveDispute(bytes32 disputeId, Resolution resolution, uint256 refundAmount, uint256 slashAmount)
        external;

    /// @notice 供應商於證據期內未提交證據：任何人可觸發全額退款
    function autoResolve(bytes32 disputeId) external;

    /// @notice 供應商已回應但仲裁逾時：任何人可觸發，不退款、保證金退還
    function resolveByTimeout(bytes32 disputeId) external;

    /// @notice 出示同一供應商對同一憑證的兩份不同金額簽名，罰沒其質押
    function slashEquivocation(
        X402Types.UsageReport calldata reportA,
        bytes calldata sigA,
        X402Types.UsageReport calldata reportB,
        bytes calldata sigB
    ) external;

    function setEvidencePeriod(uint256 periodInSeconds) external;

    // ==========================================
    // View Functions
    // ==========================================

    function getDispute(bytes32 disputeId) external view returns (DisputeInfo memory);
    function getMacaroonDispute(bytes32 macaroonId) external view returns (bool hasDispute, bytes32 disputeId);
    function getProviderActiveDisputeCount(address provider) external view returns (uint256);
    /// @notice 質押補償延後中的筆數；不為 0 時 Registry.completeUnstake 會 revert
    function getDeferredStakeCompensationCount(address provider) external view returns (uint256);
    function isStakeCompensationDeferred(bytes32 macaroonId) external view returns (bool);
    function getEvidencePeriod() external view returns (uint256);
    function getDisputeWindow() external pure returns (uint256);
    function getArbitrationPeriod() external pure returns (uint256);
    function computeBond(uint256 disputedAmount) external pure returns (uint256);
    function getCompensated(bytes32 macaroonId) external view returns (uint256);
    function isEquivocationPunished(bytes32 macaroonId, address provider) external view returns (bool);
    function claimEquivocationCompensation(bytes32 macaroonId) external returns (uint256 paid);
    function owedEquivocationCompensation(bytes32 macaroonId) external view returns (uint256);
    function getProvenLowerAmount(bytes32 macaroonId, address provider) external view returns (bool proven, uint256 amount);
    function getDisputeRefunded(bytes32 macaroonId) external view returns (uint256);
    function previewResolution(bytes32 disputeId, uint256 refundAmount, uint256 slashAmount)
        external
        view
        returns (uint256 paidFromBalance, uint256 paidFromStake, uint256 unpaid, uint256 slashApplied);
}
