// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {PaymentGateway} from "../src/PaymentGateway.sol";
import {Vault} from "../src/Vault.sol";

contract PaymentGatewayTest is TestSetup {
    function setUp() public override {
        super.setUp();
        _wireFrozenModules();
    }

    // ── Gas 代付結算 (F7 修復後) ────────────────

    function test_deductGasFromBalance() public {
        _depositFor(user1, 1000e6);
        uint256 treasuryBefore = vault.getTreasuryBalance();

        vm.prank(paymaster);
        paymentGateway.deductGasFromBalance(user1, 5e6); // 5 USDC gas

        assertEq(vault.getUserBalance(user1), 995e6);
        // F7 修復核心：扣款必有去向 — 轉入國庫而非憑空消失
        assertEq(vault.getTreasuryBalance(), treasuryBefore + 5e6);
    }

    /// @dev F7 迴歸測試：Gas 扣款不得破壞償付不變式
    function test_deductGasFromBalance_preservesSolvency() public {
        _depositFor(user1, 1000e6);

        vm.prank(paymaster);
        paymentGateway.deductGasFromBalance(user1, 5e6);

        uint256 tracked = vault.getUserBalance(user1) + vault.getTreasuryBalance();
        assertEq(usdc.balanceOf(address(vault)), tracked, "solvency violated after gas deduction");
    }

    function test_deductGasFromBalance_revert_notPaymaster() public {
        vm.prank(user1);
        vm.expectRevert(PaymentGateway.Payment__UnauthorizedPaymaster.selector);
        paymentGateway.deductGasFromBalance(user1, 5e6);
    }

    function test_deductGasFromBalance_revert_zeroAmount() public {
        vm.prank(paymaster);
        vm.expectRevert(PaymentGateway.Payment__ZeroAmount.selector);
        paymentGateway.deductGasFromBalance(user1, 0);
    }

    function test_deductGasFromBalance_revert_insufficientBalance() public {
        _depositFor(user1, 1e6);

        vm.prank(paymaster);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 1e6, 5e6));
        paymentGateway.deductGasFromBalance(user1, 5e6);
    }

    // ── Vault 存取控制 ─────────────────────────

    /// @dev 只有掛載在 ROLE_PAYMENT_GATEWAY 的合約能扣款轉國庫
    function test_debitUserToTreasury_revert_unauthorized() public {
        _depositFor(user1, 100e6);

        vm.prank(user1);
        vm.expectRevert();
        vault.debitUserToTreasury(user1, 10e6);
    }

    // ── Admin ──────────────────────────────────

    function test_setPaymaster() public {
        address newPaymaster = makeAddr("newPaymaster");
        vm.prank(owner);
        paymentGateway.setPaymaster(newPaymaster);
        assertEq(paymentGateway.getPaymaster(), newPaymaster);
    }

    function test_setPaymaster_revert_notOwner() public {
        vm.prank(user1);
        vm.expectRevert();
        paymentGateway.setPaymaster(user1);
    }

    // ── View ───────────────────────────────────

    function test_getVault() public view {
        assertEq(paymentGateway.getVault(), address(vault));
    }

    function test_getPaymaster() public view {
        assertEq(paymentGateway.getPaymaster(), paymaster);
    }

    // ── Helpers ─────────────────────────────────

    function _depositFor(address account, uint256 amount) internal {
        vm.startPrank(account);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }
}
