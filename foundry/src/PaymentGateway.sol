// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

import {IPaymentGateway} from "./interface/IPaymentGateway.sol";
import {IVault} from "./interface/IVault.sol";

/**
 * @title PaymentGateway
 * @dev ERC-4337 Gas 代付結算（預留介面，依節點供應商方案啟用）
 * @notice 不直接持有資金。Paymaster 先墊付 ETH Gas，再呼叫本合約
 *         透過 IVault.debitUserToTreasury 將等值 USDC 從使用者餘額轉入國庫，
 *         平台再以國庫資金補償 Paymaster。
 *
 *         v2.0（F6/F7 修復）: 移除 executeExternalPayment；
 *         Gas 扣款改為明確轉入國庫，不再有「扣款無去向」的路徑。
 *         詳見 IPaymentGateway 註解與設計文件 §10.4。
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
