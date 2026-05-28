// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {PaymentGateway} from "../src/PaymentGateway.sol";
import {IPaymentGateway} from "../src/interface/IPaymentGateway.sol";

contract PaymentGatewayTest is TestSetup {
    function test_executeExternalPayment() public {
        // 使用者先入金
        _depositFor(user1, 1000e6);

        address recipient = makeAddr("recipient");
        uint256 deadline = block.timestamp + 1 hours;
        uint256 nonce = 100; // 用不同 nonce 避免與 vault 衝突

        // user1 簽名
        bytes memory sig = _signExternalPaymentProof(user1Pk, user1, recipient, 200e6, deadline, nonce);

        vm.prank(gateway);
        paymentGateway.executeExternalPayment(
            user1, recipient, 200e6, IPaymentGateway.PaymentScheme.EXACT, deadline, nonce, sig, ""
        );

        assertEq(vault.getUserBalance(user1), 800e6);
    }

    function test_executeExternalPayment_revert_notGateway() public {
        vm.prank(user1);
        vm.expectRevert(PaymentGateway.Payment__UnauthorizedGateway.selector);
        paymentGateway.executeExternalPayment(user1, makeAddr("to"), 100e6, IPaymentGateway.PaymentScheme.EXACT, 0, 0, "", "");
    }

    function test_deductGasFromBalance() public {
        _depositFor(user1, 1000e6);

        vm.prank(paymaster);
        paymentGateway.deductGasFromBalance(user1, 5e6); // 5 USDC gas

        assertEq(vault.getUserBalance(user1), 995e6);
    }

    function test_deductGasFromBalance_revert_notPaymaster() public {
        vm.prank(user1);
        vm.expectRevert(PaymentGateway.Payment__UnauthorizedPaymaster.selector);
        paymentGateway.deductGasFromBalance(user1, 5e6);
    }

    // ── View ───────────────────────────────────

    function test_getVault() public view {
        assertEq(paymentGateway.getVault(), address(vault));
    }

    function test_getGateway() public view {
        assertEq(paymentGateway.getGateway(), gateway);
    }

    // ── Helpers ─────────────────────────────────

    function _depositFor(address account, uint256 amount) internal {
        vm.startPrank(account);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }
}
