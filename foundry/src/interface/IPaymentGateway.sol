// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title IPaymentGateway
 * @dev 外部支付與 Gas 代付合約介面
 * @notice 處理 x402 代付 + ERC-4337 Paymaster 整合。
 *         不直接持有資金，透過 IVault.debitUser 扣款。
 *
 * EIP-712 Domain: { name: "X402PaymentGateway", version: "1", chainId, verifyingContract }
 */
interface IPaymentGateway {
    // ==========================================
    // Structs
    // ==========================================

    struct ExternalPaymentProof {
        address user;
        address to;
        uint256 amount;
        address token;
        uint256 deadline;
        uint256 nonce;
    }

    struct GasPaymentInfo {
        address user;
        address paymaster;
        uint256 maxGasCostInToken;
        bytes paymasterData;
    }

    enum PaymentScheme {
        EXACT,
        UPTO
    }

    // ==========================================
    // Events
    // ==========================================

    event ExternalPaymentExecuted(
        address indexed user,
        address indexed to,
        address token,
        uint256 amount
    );

    event GasPaidFromBalance(
        address indexed user,
        uint256 gasCostInToken,
        address indexed paymaster
    );

    // ==========================================
    // Write Functions
    // ==========================================

    function executeExternalPayment(
        address user,
        address to,
        uint256 amount,
        PaymentScheme scheme,
        uint256 deadline,
        uint256 nonce,
        bytes calldata userSignature,
        bytes calldata x402PaymentData
    ) external;

    function deductGasFromBalance(address user, uint256 gasCostInToken) external;

    function setPaymaster(address paymaster) external;
    function setGateway(address gateway) external;

    // ==========================================
    // View Functions
    // ==========================================

    function getPaymaster() external view returns (address);
    function getGateway() external view returns (address);
    function getVault() external view returns (address);
}
