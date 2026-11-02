// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

import {IPaymentGateway} from "./interface/IPaymentGateway.sol";
import {IVault} from "./interface/IVault.sol";

/**
 * @title PaymentGateway
 * @dev **停用的舊模組，不部署、不授予 `ROLE_PAYMENT_GATEWAY`**（D10，2026-10-05 修訂；FIX_PLAN CP-12）。
 *      Gasless 已改為「使用者簽名授權＋沒有鏈上特權的代送者」：入金經 DepositRouter（EIP-3009），
 *      出金由 Gateway 代送既有的 WithdrawProof（Vault.*WithdrawFor），不採用 ERC-4337 與第三方 Paymaster（D12）。
 *      規則見協議規格 v3 §13。
 *
 *      保留原始碼只是為了說明 Vault 的凍結入口 `debitUserToTreasury` 的來歷：舊設計由 Paymaster 先墊付 Gas，
 *      再經本合約把等值 USDC 從使用者餘額轉入國庫（v2.0 F6/F7 已移除「扣款無去向」的 executeExternalPayment）。
 *      Deploy.s.sol 與 Gateway 的 verifyDeployment 都要求該角色為零地址；授予它等於讓持有者可扣任何使用者的餘額。
 */
contract PaymentGateway is IPaymentGateway, UUPSUpgradeable, OwnableUpgradeable {

    // ── Custom Errors ──────────────────────────
    error Payment__ZeroAddress();
    error Payment__ZeroAmount();
    error Payment__UnauthorizedPaymaster();

    // ── Storage ────────────────────────────────
    IVault private _vault;
    address private _paymaster;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address vault_, address owner_) external initializer {
        if (vault_ == address(0) || owner_ == address(0)) revert Payment__ZeroAddress();

        __Ownable_init(owner_);

        _vault = IVault(vault_);
    }

    // ── Write Functions ────────────────────────

    /// @notice Gas 代付結算（僅限 Paymaster 呼叫）
    /// @dev 扣除的 USDC 轉入國庫，不會憑空消失（維持償付不變式）
    function deductGasFromBalance(address user, uint256 gasCostInToken) external {
        if (msg.sender != _paymaster) revert Payment__UnauthorizedPaymaster();
        if (gasCostInToken == 0) revert Payment__ZeroAmount();

        _vault.debitUserToTreasury(user, gasCostInToken);

        emit GasPaidFromBalance(user, gasCostInToken, _paymaster);
    }

    // ── Admin ──────────────────────────────────

    function setPaymaster(address paymaster_) external onlyOwner {
        address oldPaymaster = _paymaster;
        _paymaster = paymaster_;
        emit PaymasterUpdated(oldPaymaster, paymaster_);
    }

    // ── View Functions ─────────────────────────

    function getPaymaster() external view returns (address) {
        return _paymaster;
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
