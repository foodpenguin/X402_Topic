// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {X402Types} from "../lib/X402Types.sol";

/**
 * @title IDispute
 * @dev 爭議解決合約介面 — 僅處理可客觀裁決的爭議（超收、未交付）
 * @notice 開啟爭議必須出示 LockAuthorization 雙簽（使用者 + Gateway 附署），
 *         證明爭議綁定真實簽發的 Macaroon，防止免審核架構下的虛構爭議攻擊。
 *         爭議流程支援自動裁決（供應商逾時未回應）與人工仲裁。
 *
 * 爭議生命週期:
 *   OPENED → EVIDENCE_PERIOD → ARBITRATION → RESOLVED
 *                                           → REJECTED (爭議不成立)
 *   OPENED → AUTO_RESOLVED (供應商逾時未回應，自動判使用者勝訴)
 */
interface IDispute {
    // ==========================================
    // Enums
    // ==========================================

    enum DisputeStatus {
        OPENED,            // 爭議已開啟，等待雙方提交證據
        EVIDENCE_PERIOD,   // 證據收集期（雙方可提交）
        ARBITRATION,       // 仲裁中（由仲裁者/多簽裁決）
        RESOLVED,          // 爭議已解決（使用者勝訴，退款 + 可能 Slash）
        REJECTED,          // 爭議被駁回（供應商勝訴，無退款）
        AUTO_RESOLVED      // 供應商逾時未回應，自動判使用者勝訴
    }

    // 純支付定位下，協議看不到資料流量，僅保留可用簽名回執客觀裁決的理由。
    // 服務品質等不可客觀證明的申訴降級為鏈下信譽機制，不觸發退款。
    enum DisputeReason {
        OVERCHARGE,             // 收費超過回執/預期（可比對雙方簽名的 UsageReport）
        SERVICE_NOT_DELIVERED   // 已扣款但無供應商簽名回執（未交付）
    }

    enum Resolution {
        FULL_REFUND,          // 全額退款給使用者
        PARTIAL_REFUND,       // 部分退款
        NO_REFUND,            // 不退款（供應商勝訴）
        REFUND_AND_SLASH      // 退款 + 扣除供應商質押金
    }

    // ==========================================
    // Events
    // ==========================================

    /**
     * @notice 爭議被開啟
     * @param disputeId 爭議唯一 ID
     * @param macaroonId 關聯的 Macaroon 憑證 ID
     * @param user 發起爭議的使用者
     * @param provider 被爭議的供應商
     * @param reason 爭議原因
     * @param amount 爭議涉及的金額
     */
    event DisputeOpened(
        bytes32 indexed disputeId,
        bytes32 indexed macaroonId,
        address indexed user,
        address provider,
        DisputeReason reason,
        uint256 amount
    );

    /**
     * @notice 證據已提交
     * @param disputeId 爭議 ID
     * @param submitter 提交者地址（使用者或供應商）
     * @param evidenceHash 證據的 keccak256 雜湊（實際證據存於鏈下）
     */
    event EvidenceSubmitted(
        bytes32 indexed disputeId,
        address indexed submitter,
        bytes32 evidenceHash
    );

    /**
     * @notice 爭議已裁決
     * @param disputeId 爭議 ID
     * @param resolution 裁決結果
     * @param refundAmount 退款金額
     * @param slashAmount 質押扣除金額 (0 = 不扣)
     * @param arbitrator 裁決者地址
     */
    event DisputeResolved(
        bytes32 indexed disputeId,
        Resolution resolution,
        uint256 refundAmount,
        uint256 slashAmount,
        address arbitrator
    );

    /**
     * @notice 爭議因供應商逾時未回應而自動裁決
     * @param disputeId 爭議 ID
     * @param refundAmount 自動退款金額
     */
    event DisputeAutoResolved(
        bytes32 indexed disputeId,
        uint256 refundAmount
    );

    /**
     * @notice 證據期時長已更新 (M-07 修復)
     * @param oldPeriod 舊證據期時長 (秒)
     * @param newPeriod 新證據期時長 (秒)
     */
    event EvidencePeriodUpdated(uint256 oldPeriod, uint256 newPeriod);

    /**
     * @notice Gateway 附署簽名者已更新
     */
    event GatewayAttestationSignerUpdated(address indexed oldSigner, address indexed newSigner);

    /**
     * @notice 舊附署金鑰已撤銷（F13：撤銷後該金鑰附署的憑證無法再開啟爭議）
     */
    event AttestationSignerRevoked(address indexed signer);

    // ==========================================
    // Structs
    // ==========================================

    struct DisputeInfo {
        bytes32 disputeId;
        bytes32 macaroonId;         // 關聯的 Macaroon
        address user;               // 爭議發起者
        address provider;           // 被爭議的供應商
        DisputeReason reason;
        DisputeStatus status;
        uint256 disputedAmount;     // 爭議涉及金額 (USDC)
        uint256 refundAmount;       // 實際退款金額 (裁決後填入)
        uint256 slashAmount;        // 質押扣除金額 (裁決後填入)
        uint256 openedAt;           // 開啟時間
        uint256 evidenceDeadline;   // 證據提交截止時間
        uint256 resolvedAt;         // 裁決時間 (0 = 未裁決)
        bytes32 userEvidenceHash;   // 使用者提交的證據雜湊
        bytes32 providerEvidenceHash; // 供應商提交的證據雜湊
    }

    // ==========================================
    // Write Functions
    // ==========================================

    /**
     * @notice 使用者開啟爭議 — 必須出示 LockAuthorization 雙簽
     * @dev 限制條件（F2 修復，虛構爭議防護）：
     *      - userSig 必須由 auth.user 簽署、gatewaySig 必須由 Gateway 附署簽名者簽署
     *      - msg.sender 必須等於 auth.user
     *      - disputedAmount 不得超過 auth.maxCap（不再由呼叫者自由填寫）
     *      - 必須在 auth.expiresAt + DISPUTE_WINDOW 內開啟（防陳年舊帳）
     *      - 同一 macaroon 不能重複開啟爭議
     * @param auth 簽發 Macaroon 時的圈存授權（見 X402Types.LockAuthorization）
     * @param userSig 使用者對 auth 的 EIP-712 簽名
     * @param gatewaySig Gateway 附署簽名（證明 Macaroon 確實簽發）
     * @param reason 爭議原因
     * @param disputedAmount 爭議金額（<= auth.maxCap）
     * @param evidenceHash 初始證據的 keccak256 雜湊
     * @return disputeId 生成的爭議 ID
     */
    function openDispute(
        X402Types.LockAuthorization calldata auth,
        bytes calldata userSig,
        bytes calldata gatewaySig,
        DisputeReason reason,
        uint256 disputedAmount,
        bytes32 evidenceHash
    ) external returns (bytes32 disputeId);

    /**
     * @notice 提交額外證據（使用者或供應商皆可）
     * @dev 只有在 EVIDENCE_PERIOD 且 evidenceDeadline 之前可以提交
     * @param disputeId 爭議 ID
     * @param evidenceHash 證據的 keccak256 雜湊
     */
    function submitEvidence(
        bytes32 disputeId,
        bytes32 evidenceHash
    ) external;

    /**
     * @notice 仲裁者裁決爭議
     * @dev 僅限授權仲裁者（owner / multisig）呼叫
     *      裁決後自動執行：退款至使用者、扣除供應商質押（若適用）
     *      M-04 修復: 實作必須強制 require(refundAmount <= dispute.disputedAmount)，
     *      防止仲裁者操作失誤或惡意退款超過爭議金額。
     * @param disputeId 爭議 ID
     * @param resolution 裁決結果
     * @param refundAmount 退款金額 (0 ~ disputedAmount，實作必須 require <= disputedAmount)
     * @param slashAmount 扣除供應商質押金額 (0 = 不扣)
     */
    function resolveDispute(
        bytes32 disputeId,
        Resolution resolution,
        uint256 refundAmount,
        uint256 slashAmount
    ) external;

    /**
     * @notice 觸發逾時自動裁決 — 任何人可呼叫
     * @dev 當 EVIDENCE_PERIOD 結束後，供應商未提交任何證據，
     *      任何人可觸發此函式自動判使用者勝訴（全額退款）
     *      目的：確保供應商離線時使用者資金不會被永久鎖定
     * @param disputeId 爭議 ID
     */
    function autoResolve(bytes32 disputeId) external;

    // ==========================================
    // View Functions
    // ==========================================

    /**
     * @notice 查詢爭議詳情
     * @param disputeId 爭議 ID
     * @return 回傳 DisputeInfo 結構
     */
    function getDispute(bytes32 disputeId) external view returns (DisputeInfo memory);

    /**
     * @notice 查詢特定 Macaroon 是否有進行中的爭議
     * @param macaroonId Macaroon ID
     * @return hasDispute 是否有爭議
     * @return disputeId 爭議 ID (若無爭議則為 bytes32(0))
     */
    function getMacaroonDispute(bytes32 macaroonId) 
        external view returns (bool hasDispute, bytes32 disputeId);

    /**
     * @notice 查詢供應商的進行中爭議數量
     * @param provider 供應商地址
     * @return 進行中的爭議數
     */
    function getProviderActiveDisputeCount(address provider) external view returns (uint256);

    /**
     * @notice 查詢證據提交期的時長設定
     * @return 證據期時長 (秒)
     */
    function getEvidencePeriod() external view returns (uint256);

    /**
     * @notice 設定證據提交期時長 (M-07 修復: 支援動態調整)
     * @dev 僅限 owner / multisig 呼叫
     *      建議範圍: 24 小時 ~ 7 天 (86400 ~ 604800 秒)
     *      已開啟的爭議不受影響，僅對新開啟的爭議生效
     * @param periodInSeconds 證據期時長 (秒)
     */
    function setEvidencePeriod(uint256 periodInSeconds) external;

    /**
     * @notice 設定 Gateway 附署簽名者（驗證 gatewaySig 用）
     * @dev 僅限 owner 呼叫。與 Vault 的 withdrawSigner 分離，遵循最小權限原則。
     */
    function setGatewayAttestationSigner(address signer) external;

    /**
     * @notice 撤銷已輪換的舊附署金鑰（F13）
     * @dev 撤銷後該金鑰附署的 Macaroon 無法再開啟爭議，
     *      務必等其簽發的憑證全數逾 DISPUTE_WINDOW 後才執行。
     */
    function revokeAttestationSigner(address signer) external;

    /**
     * @notice 查詢當前 Gateway 附署簽名者
     */
    function getGatewayAttestationSigner() external view returns (address);

    /**
     * @notice 查詢某金鑰是否仍為有效附署金鑰（含已輪換但未撤銷的舊金鑰）
     */
    function isValidAttestationSigner(address signer) external view returns (bool);

    /**
     * @notice 查詢爭議開啟窗口（Macaroon 到期後仍可開爭議的期限，秒）
     */
    function getDisputeWindow() external pure returns (uint256);
}
