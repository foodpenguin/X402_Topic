// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {X402Types} from "../lib/X402Types.sol";

/**
 * @title IExitManager
 * @dev 免信任出口協議（設計文件 §14）
 * @notice 讓「錢隨時拿得回來」在鏈上成立 —— Gateway 死亡、拒絕服務或被駭，
 *         使用者與供應商都能取回資金，無需 Gateway 配合。
 *         前提是 owner 誠實：pause() 不影響 Exit，但 owner 仍可透過角色指派（ROLE_EXIT）或升級改變此路徑（D17；FIX_PLAN CP-1）。
 *
 * 定位: 這是**逃生梯，不是日常路徑**。
 *       等待期間正常的 Gateway 簽名出金照常可用（快速通道），
 *       exit 只在快速通道失效時才需要。
 *
 * 賽局:
 *   1. 帳戶 requestExit(amount) → 進入 EXIT_WINDOW 倒數
 *   2. 挑戰期內，任何人（實務上是 Gateway 的挑戰服務）可出示該帳戶
 *      **本人簽名**的 LockAuthorization，證明有未結算的圈存 → 該圈存的上限在領取時保留在 Vault；
 *      它結算或過了結算期限後，任何人可 releaseChallenges 釋放（FIX_PLAN C-1、C-2）
 *   3. 期滿 finalizeExit()，Vault 經 ROLE_EXIT 直接放款，繞過 withdrawSigner
 *
 * 安全論證核心:
 *   - 挑戰必須附使用者本人 ECDSA 簽名 → Gateway 無法憑空捏造挑戰
 *   - 無人挑戰 → 全額可領 → Gateway 擺爛無法扣住資金
 *   - 資金被竊需要偽造使用者簽名（不可能）
 */
interface IExitManager {
    // ==========================================
    // Enums
    // ==========================================

    enum ExitStatus {
        NONE,       // 從未發起
        ACTIVE,     // 進行中（挑戰期）
        FINALIZED,  // 已領取
        CANCELLED   // 本人取消
    }

    // ==========================================
    // Structs
    // ==========================================

    struct ExitRequest {
        uint256 exitId;       // 全域遞增，用於挑戰冪等的命名空間隔離
        uint256 amount;       // 發起時申報的金額
        uint256 claimable;    // 顯示用：申報額扣除仍有效的挑戰（下限 0）；實際放款另受領取當下的可用餘額限制
        uint256 requestedAt;  // 發起時間（挑戰有效性的時間基準）
        uint256 claimableAt;  // 可領取時間 = requestedAt + EXIT_WINDOW
        ExitStatus status;
    }

    /// @notice 一筆被挑戰的圈存：上限與結算期限。cap 為 0 代表沒有挑戰或已釋放
    struct ChallengeInfo {
        uint256 cap;
        uint64 settleDeadline;
    }

    // ==========================================
    // Events
    // ==========================================

    event ExitRequested(address indexed account, uint256 indexed exitId, uint256 amount, uint256 claimableAt);
    event ExitChallenged(
        address indexed account,
        uint256 indexed exitId,
        uint256 challengedAmount,
        uint256 remainingClaimable,
        address indexed challenger
    );
    /// @notice 挑戰中的每一筆（releaseChallenges 需要這些 macaroonId）
    event ExitChallengeRecorded(address indexed account, uint256 indexed exitId, bytes32 indexed macaroonId, uint256 cap, uint256 settleDeadline);
    /// @notice 被挑戰的圈存已結算或已過結算期限，不再保留
    event ChallengeReleased(address indexed account, uint256 indexed exitId, bytes32 indexed macaroonId, uint256 amount);
    event ExitFinalized(address indexed account, uint256 indexed exitId, uint256 payout);
    event ExitCancelled(address indexed account, uint256 indexed exitId);
    event ChallengePeriodUpdated(uint256 oldPeriod, uint256 newPeriod);
    /// @notice 委派金鑰簽的挑戰被略過（沒有保留、沒有標記為已挑戰、整批不 revert）。
    ///         why：1 委託已撤銷而且憑證超出撤銷界線、3 委託額度已用完（2 為已停用的額度上限略過，不再發出）
    event MandateChallengeSkipped(
        address indexed account, uint256 indexed exitId, bytes32 indexed macaroonId, bytes32 mandateHash, uint8 why
    );

    // ==========================================
    // Write Functions
    // ==========================================

    /**
     * @notice 發起 Exit（逃生梯）
     * @dev 不凍結餘額 —— 等待期間正常出金照常可用。
     *      每帳戶同時只能有一筆進行中的 exit。
     * @param amount 申報要取回的金額；不得超過當下可用餘額（實際放款另受挑戰扣減與 Vault 餘額限制）
     */
    function requestExit(uint256 amount) external;

    /**
     * @notice 挑戰 Exit — 出示未結算的圈存承諾以扣減可領金額
     * @dev 任何人可呼叫（實務上為 Gateway 的自動挑戰服務）。
     *      逐筆驗證:
     *        1. 使用者簽名與 Gateway 附署皆有效
     *        2. auth.user == account
     *        3. 該圈存的結算期限（expiresAt + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW）不早於 exit.claimableAt：
     *           領取當下債務仍可能未結算者才需要保留。結算期限較早者到領取時必然已扣款或已消滅，不可用來挑戰
     *        4. 同一 macaroonId 於同一筆 exit 只計一次（冪等）；已在鏈上結算者略過
     *      委派金鑰簽的憑證（支出委託）：改以 Vault.delegatedChallengeView 做靜態檢查（擁有者、maxPerLock、期限範圍；
     *      不符即 revert），通過後與本人簽的憑證一樣保留全額 maxCap；額度已用完、委託已撤銷且超出撤銷界線者
     *      略過、不 revert、不標記為已挑戰，並發出 MandateChallengeSkipped。
     *      保留的是 maxCap（而非實際用量），計入仍有效的挑戰總和（outstanding），在領取時自當下的餘額扣除；
     *      不另外扣減申報額。留在 Vault 的部分之後可再出金或 Exit 取回。
     * @param account 被挑戰的帳戶
     * @param auths 圈存授權陣列
     * @param userSigs 對應的使用者簽名
     * @param gatewaySigs 對應的 Gateway 附署
     */
    function challenge(
        address account,
        X402Types.LockAuthorization[] calldata auths,
        bytes[] calldata userSigs,
        bytes[] calldata gatewaySigs
    ) external;

    /**
     * @notice 取消進行中的 Exit（僅本人）
     */
    function cancelExit() external;

    /**
     * @notice 挑戰期滿後領取
     * @dev 放款額 = min(申報額, Vault 可用餘額 − 仍有效的挑戰總和)，飽和減法。可用餘額已扣除爭議保留額：
     *      供應商有進行中爭議時只保留爭議金額，其餘仍可退出。已結算或已過期的挑戰先以 releaseChallenges 釋放。
     */
    function finalizeExit() external;

    /**
     * @notice 釋放已在鏈上結算、或已過結算期限的挑戰（任何人可呼叫；仍可能結算者略過）
     * @return released 自仍有效的挑戰總和移除的金額
     */
    function releaseChallenges(address account, bytes32[] calldata macaroonIds) external returns (uint256 released);

    /// @notice 先釋放已結算或已過期的挑戰，再領取（本人）
    function finalizeExitWithRelease(bytes32[] calldata macaroonIds) external;

    // ==========================================
    // View Functions
    // ==========================================

    function getExit(address account) external view returns (ExitRequest memory);
    function isChallenged(uint256 exitId, bytes32 macaroonId) external view returns (bool);
    function getExitWindow() external view returns (uint256);
    function getChallengePeriod() external view returns (uint256);
    function getChallengedTotal(uint256 exitId) external view returns (uint256);
    function getOutstandingChallenged(uint256 exitId) external view returns (uint256);
    function getChallengeInfo(uint256 exitId, bytes32 macaroonId) external view returns (ChallengeInfo memory);
    function getChallengedIds(uint256 exitId) external view returns (bytes32[] memory);
    function getVault() external view returns (address);
}
