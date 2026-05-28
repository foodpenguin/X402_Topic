// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ISolver
 * @dev 官方 Solver Bot 的存取控制與流動性管理介面
 * @notice 此合約管理被授權的 Solver 白名單，以及 Solver 在各鏈的流動性追蹤。
 *         僅限官方 Solver 可執行跨鏈墊付操作。
 *
 * 整合 Circle CCTP:
 *   - Solver 監聽來源鏈 TokenMessenger 的 depositForBurn() 觸發的 MessageSent 事件
 *   - 確認區塊安全後（防 Reorg），在目標鏈呼叫 ISettlement.solverDeposit() 墊付
 *   - 待 Circle Iris API 產出 attestation 後，在來源鏈呼叫 MessageTransmitter.receiveMessage() 取回本金
 */
interface ISolver {
    // ==========================================
    // Events
    // ==========================================

    /**
     * @notice 新的 Solver 被加入白名單
     * @param solver Solver 錢包地址
     * @param addedBy 操作者地址 (owner / multisig)
     */
    event SolverAdded(address indexed solver, address indexed addedBy);

    /**
     * @notice Solver 被移出白名單
     * @param solver Solver 錢包地址
     * @param removedBy 操作者地址
     */
    event SolverRemoved(address indexed solver, address indexed removedBy);

    /**
     * @notice Solver 向合約注入流動性 (USDC)
     * @param solver Solver 地址
     * @param token 代幣地址 (USDC)
     * @param amount 注入金額
     */
    event LiquidityDeposited(
        address indexed solver,
        address indexed token,
        uint256 amount
    );

    /**
     * @notice Solver 提取流動性
     * @param solver Solver 地址
     * @param token 代幣地址
     * @param amount 提取金額
     */
    event LiquidityWithdrawn(
        address indexed solver,
        address indexed token,
        uint256 amount
    );

    /**
     * @notice Solver 完成一筆跨鏈墊付
     * @param solver Solver 地址
     * @param intentId 來源鏈的跨鏈意圖 ID
     * @param sourceDomain CCTP 來源鏈 domain ID
     * @param user 受益使用者地址
     * @param grossAmount 來源鏈銷毀的總額
     * @param netAmount 扣除全部手續費後的實際入帳額
     * @param platformFee 平台手續費 (流入國庫 TreasuryLedger.FEE_INCOME)
     * @param solverSpread Solver 墊付利差 (歸 Solver 所有，記入 SolverInfo.totalSpreadEarned)
     */
    event SolverFulfilled(
        address indexed solver,
        bytes32 indexed intentId,
        uint32 sourceDomain,
        address indexed user,
        uint256 grossAmount,
        uint256 netAmount,
        uint256 platformFee,
        uint256 solverSpread
    );

    /**
     * @notice CCTP 報銷完成，Solver 本金已歸還
     * @param solver Solver 地址
     * @param intentId 對應的意圖 ID
     * @param amount 歸還金額
     * @param cctpNonce CCTP MessageTransmitter 的 nonce
     */
    event SolverReimbursed(
        address indexed solver,
        bytes32 indexed intentId,
        uint256 amount,
        uint64 cctpNonce
    );

    // ==========================================
    // Structs
    // ==========================================

    /**
     * @dev Solver 資訊結構
     */
    struct SolverInfo {
        bool isAuthorized;           // 是否在白名單中
        uint256 totalLiquidity;      // 總注入流動性 (USDC)
        uint256 availableLiquidity;  // 可用流動性 (扣除待報銷的墊付)
        uint256 pendingReimbursement; // 待 CCTP 報銷的墊付金額
        uint256 totalFulfilled;      // 歷史累計墊付金額
        uint256 totalSpreadEarned;   // 歷史累計 Solver 利差收入 (區分於平台手續費)
        uint256 addedAt;             // 加入白名單的時間戳
    }

    /**
     * @dev 跨鏈墊付意圖結構 — Solver Bot 組裝後呼叫 fulfillIntent()
     */
    struct FulfillIntent {
        bytes32 intentId;          // 唯一意圖 ID = keccak256(sourceDomain, cctpNonce, sender)
        uint32 sourceDomain;       // CCTP 來源鏈 domain ID (0=Ethereum, 1=Avalanche, 2=OP, 3=Arbitrum, 6=Base, 7=Polygon)
        uint32 destinationDomain;  // CCTP 目標鏈 domain ID (當前鏈)
        address user;              // 目標鏈上的受益使用者
        uint256 grossAmount;       // 來源鏈 USDC 銷毀總額 (6 decimals)
        uint256 platformFee;       // 平台手續費 (流入國庫, 6 decimals)
        uint256 solverSpread;      // Solver 墊付利差 (歸 Solver, 6 decimals)
        uint64 cctpNonce;          // CCTP MessageTransmitter 分配的 nonce
        uint256 sourceBlockNumber; // 來源鏈的區塊號 (用於 Reorg 安全檢查)
        uint256 sourceBlockTimestamp; // 來源鏈的區塊時間戳
    }

    // ==========================================
    // Admin Functions (Owner / Multisig Only)
    // ==========================================

    /**
     * @notice 將 Solver 地址加入官方白名單
     * @dev 僅限合約 owner 或多簽錢包呼叫
     * @param solver Solver 的錢包地址
     */
    function addSolver(address solver) external;

    /**
     * @notice 將 Solver 地址移出白名單
     * @dev 移除後該 Solver 無法再執行墊付操作
     *      已在途的墊付和報銷不受影響
     * @param solver Solver 的錢包地址
     */
    function removeSolver(address solver) external;

    /**
     * @notice 設定墊付手續費費率 (Spread)
     * @dev 以 basis points (bps) 為單位，如 50 = 0.5%
     * @param feeBps 手續費費率 (basis points, 最大 1000 = 10%)
     */
    function setFeeRate(uint256 feeBps) external;

    /**
     * @notice 設定 Solver 墊付前需等待的最小來源鏈確認區塊數 (防 Reorg)
     * @param sourceDomain CCTP 來源鏈 domain ID
     * @param minConfirmations 最小確認區塊數 (如 ETH=12, L2=1)
     */
    function setMinConfirmations(uint32 sourceDomain, uint256 minConfirmations) external;

    // ==========================================
    // Solver Functions (Authorized Solver Only)
    // ==========================================

    /**
     * @notice Solver 向合約注入 USDC 流動性
     * @dev Solver 需先 approve USDC 給本合約
     * @param amount 注入的 USDC 金額 (6 decimals)
     */
    function depositLiquidity(uint256 amount) external;

    /**
     * @notice Solver 提取閒置 USDC 流動性
     * @dev 只能提取 availableLiquidity 部分（不含 pendingReimbursement）
     * @param amount 提取金額
     */
    function withdrawLiquidity(uint256 amount) external;

    /**
     * @notice Solver 執行跨鏈墊付 — 為使用者在目標鏈即時入帳
     * @dev 內部流程：
     *      1. 驗證 msg.sender 在白名單中
     *      2. 驗證 intentId 未被處理過（防重放）
     *      3. 驗證來源鏈區塊已達最小確認數
     *      4. 計算 netAmount = grossAmount - platformFee - solverSpread
     *      5. 從 Solver 流動性中扣除 netAmount
     *      6. 呼叫 ISettlement.solverDeposit() 將 netAmount 記入使用者帳戶
     *      7. platformFee 流入國庫，solverSpread 記入 Solver 收益
     *      8. 記錄 pendingReimbursement += grossAmount
     * @param intent 墊付意圖結構
     */
    function fulfillIntent(FulfillIntent calldata intent) external;

    /**
     * @notice 確認 CCTP 報銷完成，歸還 Solver 本金
     * @dev 當 CCTP receiveMessage() 在本鏈成功 mint USDC 後，
     *      由 Indexer 或 Solver Bot 呼叫此函式，將資金歸還 Solver 流動性池
     * @param intentId 對應的意圖 ID
     * @param cctpNonce CCTP MessageTransmitter 的 nonce (驗證用)
     * @param amount 歸還金額 (= grossAmount)
     */
    function confirmReimbursement(
        bytes32 intentId,
        uint64 cctpNonce,
        uint256 amount
    ) external;

    // ==========================================
    // View Functions
    // ==========================================

    /**
     * @notice 查詢特定 Solver 的完整資訊
     * @param solver Solver 地址
     * @return 回傳 SolverInfo 結構
     */
    function getSolverInfo(address solver) external view returns (SolverInfo memory);

    /**
     * @notice 查詢地址是否為授權 Solver
     * @param solver 待查詢地址
     * @return true 表示在白名單中
     */
    function isAuthorizedSolver(address solver) external view returns (bool);

    /**
     * @notice 分頁取得授權的 Solver 地址列表 (M-10 修復: 防止 Gas 爆炸)
     * @param offset 起始索引 (0-based)
     * @param limit 每頁筆數 (建議上限 100，防止 Gas 超限)
     * @return solvers Solver 地址陣列
     * @return total 授權 Solver 總數
     */
    function getAuthorizedSolvers(uint256 offset, uint256 limit)
        external view returns (address[] memory solvers, uint256 total);

    /**
     * @notice 取得目前的墊付手續費費率
     * @return feeBps 手續費費率 (basis points)
     */
    function getFeeRate() external view returns (uint256 feeBps);

    /**
     * @notice 查詢特定來源鏈的最小確認區塊數
     * @param sourceDomain CCTP 來源鏈 domain ID
     * @return 最小確認區塊數
     */
    function getMinConfirmations(uint32 sourceDomain) external view returns (uint256);

    /**
     * @notice 查詢特定意圖是否已被處理
     * @param intentId 意圖 ID
     * @return true 表示已處理
     */
    function isIntentFulfilled(bytes32 intentId) external view returns (bool);

    /**
     * @notice 查詢所有 Solver 的總可用流動性
     * @return 總可用流動性 (USDC, 6 decimals)
     */
    function getTotalAvailableLiquidity() external view returns (uint256);
}
