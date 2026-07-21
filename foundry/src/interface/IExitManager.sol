// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {X402Types} from "../lib/X402Types.sol";

/**
 * @title IExitManager
 * @dev 免信任出口協議（設計文件 §14）
 * @notice 讓「錢隨時拿得回來」在鏈上成立 —— Gateway 死亡、拒絕服務或被駭，
 *         使用者與供應商都能取回資金，無需任何人配合。
 *
 * 定位: 這是**逃生梯，不是日常路徑**。
 *       等待期間正常的 Gateway 簽名出金照常可用（快速通道），
 *       exit 只在快速通道失效時才需要。
 *
 * 賽局:
 *   1. 帳戶 requestExit(amount) → 進入 EXIT_WINDOW 倒數
 *   2. 挑戰期內，任何人（實務上是 Gateway 的挑戰服務）可出示該帳戶
 *      **本人簽名**的 LockAuthorization，證明有未結算的圈存 → 扣減可領金額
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
        uint256 claimable;    // 扣減挑戰後的可領金額
        uint256 requestedAt;  // 發起時間（挑戰有效性的時間基準）
        uint256 claimableAt;  // 可領取時間 = requestedAt + EXIT_WINDOW
        ExitStatus status;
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
    event ExitFinalized(address indexed account, uint256 indexed exitId, uint256 payout);
    event ExitCancelled(address indexed account, uint256 indexed exitId);
    event ChallengePeriodUpdated(uint256 oldPeriod, uint256 newPeriod);
    event GatewayAttestationSignerUpdated(address indexed oldSigner, address indexed newSigner);
    /// @notice 舊附署金鑰已撤銷（F13：撤銷後無法再以該金鑰的附署挑戰 exit）
    event AttestationSignerRevoked(address indexed signer);

    // ==========================================
    // Write Functions
    // ==========================================

    /**
     * @notice 發起 Exit（逃生梯）
     * @dev 不凍結餘額 —— 等待期間正常出金照常可用。
     *      每帳戶同時只能有一筆進行中的 exit。
     * @param amount 申報要取回的金額（實際放款另受挑戰扣減與 Vault 餘額限制）
     */
    function requestExit(uint256 amount) external;

    /**
     * @notice 挑戰 Exit — 出示未結算的圈存承諾以扣減可領金額
     * @dev 任何人可呼叫（實務上為 Gateway 的自動挑戰服務）。
     *      逐筆驗證:
     *        1. 使用者簽名與 Gateway 附署皆有效
     *        2. auth.user == account
     *        3. auth.expiresAt > exit.requestedAt（發起時仍有效的圈存才算數）
     *        4. 同一 macaroonId 於同一筆 exit 只計一次（冪等）
     *      扣減採保守策略（扣 maxCap 而非實際用量）；多扣部分由正常結算入帳歸還。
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
     * @dev 放款額 = min(claimable, Vault 餘額)。
     *      供應商帳戶額外要求無進行中爭議（與 Registry 解質押互鎖同一原則）。
     */
    function finalizeExit() external;

    // ==========================================
    // View Functions
    // ==========================================

    function getExit(address account) external view returns (ExitRequest memory);
    function isChallenged(uint256 exitId, bytes32 macaroonId) external view returns (bool);
    function getExitWindow() external view returns (uint256);
    function getChallengePeriod() external view returns (uint256);
    function getVault() external view returns (address);
}
