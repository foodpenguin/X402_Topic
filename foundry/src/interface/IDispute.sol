// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title IDispute
 * @dev 爭議解決合約介面 — 處理供應商服務失敗、離線、品質爭議等情境
 * @notice 當供應商未能正常提供服務（離線、逾時、品質不符），使用者或系統可發起爭議。
 *         爭議流程支援自動裁決（超時自動判使用者勝訴）與人工仲裁（多簽裁決）。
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

    enum DisputeReason {
        SERVICE_OFFLINE,      // 供應商離線，完全無法連線
        SERVICE_TIMEOUT,      // 服務超時，未在合理時間內回應
        QUALITY_MISMATCH,     // 服務品質與描述不符
        OVERCHARGE,           // 收費超過預期（actualAmount 異常）
        DATA_BREACH,          // 懷疑 E2EE 資料洩漏
        OTHER                 // 其他原因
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
     * @notice 使用者開啟爭議
     * @dev 限制條件：
     *      - macaroon 必須處於 SETTLED 或 LOCKED 狀態
     *      - 同一 macaroon 不能重複開啟爭議
     *      - 開啟後進入 EVIDENCE_PERIOD (如 48 小時)
     *      - 爭議開啟後，相關的供應商 pending_balance 會被凍結
     * @param macaroonId 關聯的 Macaroon ID
     * @param reason 爭議原因
     * @param evidenceHash 初始證據的 keccak256 雜湊
     * @return disputeId 生成的爭議 ID
     */
    function openDispute(
        bytes32 macaroonId,
        DisputeReason reason,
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
}
