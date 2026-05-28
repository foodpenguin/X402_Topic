// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IPaymentGateway} from "./interface/IPaymentGateway.sol";
import {IVault} from "./interface/IVault.sol";

/**
 * @title PaymentGateway
 * @dev x402 外部代付 + ERC-4337 Gas 代付
 * @notice 不直接持有資金，透過 IVault.debitUser 扣款。
 *         代付需使用者 EIP-712 簽名授權，防止 Gateway 被入侵時冒充使用者轉帳。
 */
contract PaymentGateway is IPaymentGateway, UUPSUpgradeable, OwnableUpgradeable, EIP712Upgradeable {

    // ── Custom Errors ──────────────────────────
    error Payment__ZeroAddress();
    error Payment__ZeroAmount();
    error Payment__UnauthorizedGateway();
    error Payment__UnauthorizedPaymaster();
    error Payment__SignatureExpired(uint256 deadline);
    error Payment__InvalidSignature();
    error Payment__NonceAlreadyUsed(address user, uint256 nonce);

    // ── Constants ──────────────────────────────
    bytes32 private constant EXTERNAL_PAYMENT_TYPEHASH =
        keccak256("ExternalPaymentProof(address user,address to,uint256 amount,address token,uint256 deadline,uint256 nonce)");

    // ── Storage ────────────────────────────────
    IVault private _vault;
    address private _gateway;
    address private _paymaster;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address vault_,
        address gateway_,
        address owner_
    ) external initializer {
        if (vault_ == address(0) || owner_ == address(0)) revert Payment__ZeroAddress();

        __Ownable_init(owner_);
        __EIP712_init("X402PaymentGateway", "1");

        _vault = IVault(vault_);
        _gateway = gateway_;
    }

    // ── Write Functions ────────────────────────

    /// @notice 代付外部 x402 服務（需使用者 EIP-712 簽名）
    /// @dev 僅限授權 Gateway 地址呼叫
    function executeExternalPayment(
        address user,
        address to,
        uint256 amount,
        PaymentScheme scheme,
        uint256 deadline,
        uint256 nonce,
        bytes calldata userSignature,
        bytes calldata x402PaymentData
    ) external {
        if (msg.sender != _gateway) revert Payment__UnauthorizedGateway();
        if (amount == 0) revert Payment__ZeroAmount();
        if (to == address(0)) revert Payment__ZeroAddress();
        if (block.timestamp > deadline) revert Payment__SignatureExpired(deadline);
        if (_vault.isNonceUsed(user, nonce)) revert Payment__NonceAlreadyUsed(user, nonce);

        // 驗證使用者 EIP-712 簽名
        address usdcAddr = _vault.getUSDCAddress();
        bytes32 structHash = keccak256(abi.encode(
            EXTERNAL_PAYMENT_TYPEHASH, user, to, amount, usdcAddr, deadline, nonce
        ));
        bytes32 digest = _hashTypedDataV4(structHash);
        address signer = ECDSA.recover(digest, userSignature);
        if (signer != user) revert Payment__InvalidSignature();

        // 透過 Vault 扣除使用者餘額
        _vault.debitUser(user, amount);

        // scheme 和 x402PaymentData 目前用於事件記錄，未來可擴展鏈上邏輯
        // 避免 unused 警告
        (scheme, x402PaymentData);

        emit ExternalPaymentExecuted(user, to, usdcAddr, amount);
    }

    /// @notice Gas 代付（僅限 Paymaster 呼叫）
    function deductGasFromBalance(address user, uint256 gasCostInToken) external {
        if (msg.sender != _paymaster) revert Payment__UnauthorizedPaymaster();
        if (gasCostInToken == 0) revert Payment__ZeroAmount();

        _vault.debitUser(user, gasCostInToken);

        emit GasPaidFromBalance(user, gasCostInToken, _paymaster);
    }

    // ── Admin ──────────────────────────────────

    function setPaymaster(address paymaster_) external onlyOwner {
        _paymaster = paymaster_;
    }

    function setGateway(address gateway_) external onlyOwner {
        if (gateway_ == address(0)) revert Payment__ZeroAddress();
        _gateway = gateway_;
    }

    // ── View Functions ─────────────────────────

    function getPaymaster() external view returns (address) {
        return _paymaster;
    }

    function getGateway() external view returns (address) {
        return _gateway;
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
