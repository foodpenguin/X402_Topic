// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title IRegistry
 * @dev AI 服務供應商的無許可註冊與質押合約（支援 x402 與 OpenAPI 動態服務發現）
 * @notice 此合約負責管理 AI 供應商的生命週期與元數據，不涉及終端使用者的微支付結算。
 *
 * 質押機制: 使用 USDC (ERC-20) 質押，供應商需先 approve 本合約再呼叫 registerProvider()。
 * 未來擴展: 可透過 setSupportedToken() 新增支援的質押代幣。
 */
interface IRegistry {
    // ==========================================
    // Events
    // ==========================================

    /**
     * @notice 當新的供應商註冊並完成 USDC 質押時觸發
     * @param provider 供應商的錢包地址 (Ethereum EOA 或智能合約錢包)
     * @param endpointUrl 供應商的 API 進入點 (Base URL)
     * @param pubKey 供應商用於端對端加密 (E2EE) 的 X25519 公鑰 (32 bytes, Base64 編碼)
     * @param stakeToken 質押代幣地址 (目前為 USDC)
     * @param stakeAmount 實際質押的金額 (token 最小單位, USDC = 6 decimals)
     * @param openapiURI 指向供應商 OpenAPI 規格書的去中心化連結 (如 ipfs://...)
     */
    event ProviderRegistered(
        address indexed provider,
        string endpointUrl,
        string pubKey,
        address stakeToken,
        uint256 stakeAmount,
        string openapiURI
    );

    /**
     * @notice 當供應商更新其服務狀態或資訊時觸發
     * @param provider 供應商的錢包地址
     * @param endpointUrl 新的 API 請求網址
     * @param isActive 是否繼續接受新訂單
     * @param openapiURI 新的 OpenAPI 規格書連結
     */
    event ProviderUpdated(
        address indexed provider,
        string endpointUrl,
        bool isActive,
        string openapiURI
    );

    /**
     * @notice 供應商發起質押解除，進入冷卻期
     * @param provider 供應商地址
     * @param stakeAmount 解鎖的質押金額
     * @param cooldownEndTimestamp 冷卻期結束的 Unix 時間戳
     */
    event ProviderUnstakeInitiated(
        address indexed provider,
        uint256 stakeAmount,
        uint256 cooldownEndTimestamp
    );

    /**
     * @notice 質押冷卻期結束，USDC 已返還給供應商
     * @param provider 供應商地址
     * @param amount 返還金額
     */
    event ProviderUnstaked(address indexed provider, uint256 amount);

    /**
     * @notice 供應商因違規被懲罰（Slash），質押 USDC 被沒收至國庫
     * @param provider 被懲罰的供應商地址
     * @param slashedAmount 被罰沒的金額
     * @param evidenceHash 違規證據的 keccak256 雜湊值（供鏈下驗證）
     * @param disputeId 關聯的爭議 ID (H-01 修復: 強制與爭議關聯)
     */
    event ProviderSlashed(
        address indexed provider,
        uint256 slashedAmount,
        bytes32 indexed evidenceHash,
        bytes32 indexed disputeId
    );

    /**
     * @notice 最大懲罰比例已更新 (H-01 修復)
     * @param oldBps 舊比例 (basis points)
     * @param newBps 新比例 (basis points)
     */
    event MaxSlashPercentageUpdated(uint256 oldBps, uint256 newBps);

    // ==========================================
    // Structs
    // ==========================================

    /**
     * @dev 儲存供應商的註冊元數據
     */
    struct ProviderInfo {
        string endpointUrl;       // AI 服務的 API Base URL
        string pubKey;            // E2EE X25519 公鑰 (32 bytes, Base64 編碼)
        address stakeToken;       // 質押代幣地址 (USDC)
        uint256 stakeAmount;      // 質押金額 (token 最小單位)
        bool isActive;            // 是否接受新訂單
        string openapiURI;        // OpenAPI 規格書連結 (如 ipfs://...)
        uint256 registeredAt;     // 註冊時間戳 (block.timestamp)
        uint256 cooldownEnd;      // 解除質押冷卻期結束時間 (0 = 未申請解鎖)
    }

    // ==========================================
    // Write Functions
    // ==========================================

    /**
     * @notice 供應商註冊服務 — 使用 USDC 質押
     * @dev 供應商需先呼叫 USDC.approve(registryAddress, amount) 授權本合約
     *      此函式內部呼叫 IERC20(stakeToken).transferFrom(msg.sender, address(this), amount)
     *      並檢查質押金額 >= getMinStake()
     * @param endpointUrl AI 服務的請求網址 (例如: https://api.my-ai-service.com/v1)
     * @param pubKey 用於 E2EE 的 X25519 公鑰 (Base64 編碼的 32 bytes)
     * @param openapiURI OpenAPI 規格文件的分散式儲存連結
     * @param stakeAmount 質押的 USDC 金額 (6 decimals, 如 100 USDC = 100000000)
     */
    function registerProvider(
        string calldata endpointUrl, 
        string calldata pubKey,
        string calldata openapiURI,
        uint256 stakeAmount
    ) external;

    /**
     * @notice 供應商更新其 API 資訊、狀態或 OpenAPI 規格
     * @dev 只有已註冊的 provider 本人可以呼叫此函式
     * @param endpointUrl 新的 API 請求網址
     * @param isActive 是否繼續接受新訂單 (true: 開啟, false: 暫停服務)
     * @param openapiURI 新的 OpenAPI 規格文件連結
     */
    function updateProvider(
        string calldata endpointUrl, 
        bool isActive,
        string calldata openapiURI
    ) external;

    /**
     * @notice 供應商發起質押解除，進入冷卻期（例如 7 天）
     * @dev 冷卻期內供應商 isActive 應自動設為 false，禁止接受新訂單
     *      需檢查供應商無進行中的未結算憑證（Gateway 檢查 Redis 後簽發許可）
     *      需檢查供應商無進行中的爭議案件 (Dispute)
     */
    function initiateUnstake() external;

    /**
     * @notice 冷卻期結束後，供應商提取全部質押 USDC
     * @dev 必須在 cooldownEnd 時間之後才能呼叫
     *      成功後以 IERC20.transfer() 返還質押 USDC
     */
    function completeUnstake() external;

    // ==========================================
    // Write Functions — 懲罰 (Slash)
    // ==========================================

    /**
     * @notice 扣除供應商質押金 — 由爭議裁決觸發
     * @dev H-01 修復: 僅限 IDispute 合約呼叫 (msg.sender == disputeContract)，
     *      移除 owner/multisig 直接呼叫權限，避免管理員濫用。
     *      扣除的 USDC 轉入國庫 (ISettlement.treasuryBalance)
     *      實作必須:
     *      1. require(amount <= stakeAmount * getMaxSlashPercentage() / 10000)
     *      2. 若 amount 超過計算上限，則以上限為準
     *      觸發 ProviderSlashed 事件
     * @param provider 被懲罰的供應商地址
     * @param amount 扣除金額 (USDC, 6 decimals)
     * @param evidenceHash 違規證據的 keccak256 雜湊值 (可從 IDispute.DisputeInfo 獲取)
     * @param disputeId 關聯的爭議 ID (強制與爭議案件綁定)
     */
    function slash(
        address provider,
        uint256 amount,
        bytes32 evidenceHash,
        bytes32 disputeId
    ) external;

    // ==========================================
    // Write Functions — 懲罰配置 (H-01 修復)
    // ==========================================

    /**
     * @notice 設定最大懲罰比例
     * @dev 僅限 owner / multisig 呼叫
     *      預設建議 5000 (50%)，最大 10000 (100%)
     * @param bps 最大懲罰比例 (basis points, 如 5000 = 50%)
     */
    function setMaxSlashPercentage(uint256 bps) external;

    /**
     * @notice 查詢最大懲罰比例
     * @return 最大懲罰比例 (basis points, 10000 = 100%)
     */
    function getMaxSlashPercentage() external view returns (uint256);

    // ==========================================
    // View Functions
    // ==========================================

    /**
     * @notice 查詢特定供應商的完整註冊資料
     * @param provider 供應商的錢包地址
     * @return 回傳該供應商的 ProviderInfo 結構資料
     */
    function getProvider(address provider) external view returns (ProviderInfo memory);

    /**
     * @notice 查詢供應商是否已註冊且處於活躍狀態
     * @param provider 供應商的錢包地址
     * @return true 表示已註冊且 isActive == true
     */
    function isProviderActive(address provider) external view returns (bool);

    /**
     * @notice 分頁取得所有活躍供應商地址（支援前端服務發現與 Indexer 同步）
     * @param offset 起始索引（0-based）
     * @param limit 每頁筆數（建議上限 100，防止 Gas 超限）
     * @return providers 供應商地址陣列
     * @return total 活躍供應商總數
     */
    function getActiveProviders(uint256 offset, uint256 limit)
        external view returns (address[] memory providers, uint256 total);

    /**
     * @notice 取得平台最低 USDC 質押門檻
     * @return 最低質押金額 (USDC, 6 decimals)
     */
    function getMinStake() external view returns (uint256);

    /**
     * @notice 取得目前支援的質押代幣地址 (目前為 USDC)
     * @return 質押代幣的 ERC-20 合約地址
     */
    function getStakeToken() external view returns (address);
}