// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title IRegistry
 * @dev 供應商註冊與質押管理介面
 * @notice 供應商透過質押 USDC 註冊服務，並提供端點 URL、X25519 公鑰等資訊。
 *         支援 7 天冷卻期解質押、爭議 Slash、分頁查詢活躍供應商。
 */
interface IRegistry {
    // ==========================================
    // Structs
    // ==========================================

    struct ProviderInfo {
        string endpointUrl;       // 服務端點 URL
        bytes pubKey;             // X25519 E2EE 公鑰 (32 bytes)
        address stakeToken;       // 質押代幣地址 (USDC)
        uint256 stakeAmount;      // 質押金額
        bool isActive;            // 是否啟用
        string openapiURI;        // OpenAPI 規格 URI
        uint256 registeredAt;     // 註冊時間
        uint256 cooldownEnd;      // 解質押冷卻期結束時間 (0 = 未發起)
    }

    // ==========================================
    // Events
    // ==========================================

    event ProviderRegistered(
        address indexed provider,
        string endpointUrl,
        bytes pubKey,
        address stakeToken,
        uint256 stakeAmount,
        string openapiURI
    );

    event ProviderUpdated(
        address indexed provider,
        string endpointUrl,
        bool isActive,
        string openapiURI
    );

    event ProviderUnstakeInitiated(
        address indexed provider,
        uint256 stakeAmount,
        uint256 cooldownEndTimestamp
    );

    event ProviderUnstaked(address indexed provider, uint256 amount);

    event ProviderSlashed(
        address indexed provider,
        uint256 slashedAmount,
        bytes32 evidenceHash,
        bytes32 indexed disputeId
    );

    event ProviderCompensated(
        address indexed provider,
        address indexed user,
        uint256 amount,
        bytes32 indexed disputeId
    );
    event MaxSlashPercentageUpdated(uint256 oldBps, uint256 newBps);
    event MinStakeUpdated(uint256 oldMinStake, uint256 newMinStake);
    event DisputeContractUpdated(address indexed dispute);
    event VaultUpdated(address indexed vault);

    // ==========================================
    // Write Functions
    // ==========================================

    function registerProvider(
        string calldata endpointUrl,
        bytes calldata pubKey,
        string calldata openapiURI,
        uint256 stakeAmount
    ) external;

    function updateProvider(
        string calldata endpointUrl,
        bool isActive,
        string calldata openapiURI
    ) external;

    function initiateUnstake() external;

    function completeUnstake() external;

    /// @notice 僅限 IDispute 合約呼叫
    function slash(
        address provider,
        uint256 amount,
        bytes32 evidenceHash,
        bytes32 disputeId
    ) external;

    /// @notice 以質押補償使用者（僅 IDispute）；回傳實付額，質押不足不 revert
    function compensate(
        address provider,
        address user,
        uint256 amount,
        bytes32 disputeId
    ) external returns (uint256 paid);

    /// @notice 僅限 owner
    function setMaxSlashPercentage(uint256 bps) external;

    // ==========================================
    // View Functions
    // ==========================================

    function getProvider(address provider) external view returns (ProviderInfo memory);

    function getActiveProviders(uint256 offset, uint256 limit)
        external view returns (address[] memory providers, uint256 total);

    function isProviderActive(address provider) external view returns (bool);

    function getMinStake() external view returns (uint256);

    function getMaxSlashPercentage() external view returns (uint256);

    function getStakeToken() external view returns (address);
    function isRegistered(address provider) external view returns (bool);
    function getVault() external view returns (address);
    function getDisputeContract() external view returns (address);
    function setVault(address vault) external;
    function setDisputeContract(address dispute) external;
    function setMinStake(uint256 minStake) external;
}
