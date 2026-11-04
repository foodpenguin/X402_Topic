// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title IPaymentGateway
 * @dev 舊的 ERC-4337 Gas 代付結算介面。**已停用：不部署、不授予 ROLE_PAYMENT_GATEWAY**（D10 修訂；見 PaymentGateway.sol）。
 * @notice 不直接持有資金，透過 IVault.debitUserToTreasury 將使用者餘額轉入國庫。
 *
 * v2.0 變更（純支付定位 + F6/F7 修復）:
 *   - 移除 executeExternalPayment：
 *       1. 架構性阻礙 — x402 `exact` scheme 要求付款方以持幣 EOA 簽署 EIP-3009
 *          transferWithAuthorization；Vault 為合約且 USDC 不支援 ERC-1271 簽名驗證，
 *          Vault 在架構上不可能作為 x402 exact 的付款方。
 *       2. 舊實作有 F6 缺陷：扣使用者餘額但從未轉出 USDC，收款人收不到錢。
 *       3. 代付外部服務與「純支付介面」核心定位無關。
 *      未來如有需求，改以熱錢包中繼方案（設計文件 §10.4 方案 A）獨立實作。
 *   - Gas 扣款改用 debitUserToTreasury（修 F7）：扣除的 USDC 明確轉入國庫，
 *     由平台以國庫資金補償 Paymaster，維持償付不變式。
 */
interface IPaymentGateway {
    // ==========================================
    // Structs
    // ==========================================

    /// @dev ERC-4337 UserOperation 附加資料（預留）
    struct GasPaymentInfo {
        address user;
        address paymaster;
        uint256 maxGasCostInToken;
        bytes paymasterData;
    }

    // ==========================================
    // Events
    // ==========================================

    /**
     * @notice Paymaster 代付的 Gas 已從使用者 USDC 餘額扣除並轉入國庫
     * @param user 使用者地址
     * @param gasCostInToken 扣除的 USDC 金額 (微單位)
     * @param paymaster 代付的 Paymaster 合約地址
     */
    event GasPaidFromBalance(address indexed user, uint256 gasCostInToken, address indexed paymaster);

    /**
     * @notice Paymaster 地址已更新
     */
    event PaymasterUpdated(address indexed oldPaymaster, address indexed newPaymaster);

    // ==========================================
    // Write Functions
    // ==========================================

    /**
     * @notice 從使用者 USDC 餘額扣除 Paymaster 代付的 Gas 費用
     * @dev 僅限已設定的 Paymaster 合約呼叫。
     *      扣除額轉入國庫（非銷毀），平台再以國庫資金補償 Paymaster。
     * @param user 使用者地址
     * @param gasCostInToken 等值的 USDC 金額 (微單位)
     */
    function deductGasFromBalance(address user, uint256 gasCostInToken) external;

    /**
     * @notice 設定 Paymaster 合約地址
     * @dev 僅限 owner 呼叫
     */
    function setPaymaster(address paymaster) external;

    // ==========================================
    // View Functions
    // ==========================================

    function getPaymaster() external view returns (address);
    function getVault() external view returns (address);
}
