// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Vault} from "../src/Vault.sol";

contract VaultTest is TestSetup {
    // ── 入金 ───────────────────────────────────

    function test_deposit() public {
        vm.startPrank(user1);
        usdc.approve(address(vault), 1000e6);
        vault.deposit(1000e6);
        vm.stopPrank();

        assertEq(vault.getUserBalance(user1), 1000e6);
    }

    function test_deposit_revert_zeroAmount() public {
        vm.prank(user1);
        vm.expectRevert(Vault.Vault__ZeroAmount.selector);
        vault.deposit(0);
    }

    // ── 出金 (EIP-712) ─────────────────────────

    function test_userWithdraw() public {
        // 先入金
        vm.startPrank(user1);
        usdc.approve(address(vault), 1000e6);
        vault.deposit(1000e6);
        vm.stopPrank();

        uint256 balBefore = usdc.balanceOf(user1);
        uint256 deadline = block.timestamp + 1 hours;
        uint256 nonce = 0;

        // Gateway 簽名
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 500e6, deadline, nonce);

        vm.prank(user1);
        vault.userWithdraw(500e6, deadline, nonce, sig);

        assertEq(vault.getUserBalance(user1), 500e6);
        assertEq(usdc.balanceOf(user1), balBefore + 500e6);
    }

    function test_userWithdraw_revert_nonceReused() public {
        _depositFor(user1, 1000e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 100e6, deadline, 0);

        vm.prank(user1);
        vault.userWithdraw(100e6, deadline, 0, sig);

        // 重用 nonce
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__NonceAlreadyUsed.selector, user1, 0));
        vault.userWithdraw(100e6, deadline, 0, sig);
    }

    function test_userWithdraw_revert_expired() public {
        _depositFor(user1, 1000e6);

        uint256 deadline = block.timestamp - 1; // 已過期
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 100e6, deadline, 0);

        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__SignatureExpired.selector, deadline));
        vault.userWithdraw(100e6, deadline, 0, sig);
    }

    function test_userWithdraw_revert_invalidSignature() public {
        _depositFor(user1, 1000e6);

        uint256 deadline = block.timestamp + 1 hours;
        // 用 user1 的 key 簽名（不是 gateway）
        bytes memory badSig = _signWithdrawProof(user1Pk, user1, 100e6, deadline, 0);

        vm.prank(user1);
        vm.expectRevert(Vault.Vault__InvalidSignature.selector);
        vault.userWithdraw(100e6, deadline, 0, badSig);
    }

    // ── 批次出金 ───────────────────────────────

    function test_batchProviderWithdraw() public {
        _depositFor(provider1, 2000e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes32 macaroonHash = keccak256("mac1mac2");
        bytes memory sig = _signBatchProof(gatewayPk, provider1, 1500e6, macaroonHash, deadline, 0);

        vm.prank(provider1);
        vault.batchProviderWithdraw(1500e6, macaroonHash, deadline, 0, sig);

        assertEq(vault.getUserBalance(provider1), 500e6);
    }

    // ── 每日限額 ───────────────────────────────

    function test_dailyLimit() public {
        _depositFor(user1, 5000e6);

        // 設定每日限額 1000 USDC
        vm.prank(owner);
        vault.setDailyWithdrawLimit(1000e6);

        uint256 deadline = block.timestamp + 1 hours;

        // 第一筆 800
        bytes memory sig1 = _signWithdrawProof(gatewayPk, user1, 800e6, deadline, 0);
        vm.prank(user1);
        vault.userWithdraw(800e6, deadline, 0, sig1);

        // 第二筆 300 → 超出限額 (800 + 300 = 1100 > 1000)
        bytes memory sig2 = _signWithdrawProof(gatewayPk, user1, 300e6, deadline, 1);
        vm.prank(user1);
        vm.expectRevert();
        vault.userWithdraw(300e6, deadline, 1, sig2);
    }

    // ── 國庫 ───────────────────────────────────

    function test_withdrawTreasury() public {
        // 透過 crossChain 增加國庫餘額
        _creditTreasuryViaProxy(500e6);

        uint256 balBefore = usdc.balanceOf(owner);
        vm.prank(owner);
        vault.withdrawTreasury(500e6, owner);

        assertEq(vault.getTreasuryBalance(), 0);
        assertEq(usdc.balanceOf(owner), balBefore + 500e6);
    }

    // ── 授權合約操作 ───────────────────────────

    function test_creditUser_onlyAuthorized() public {
        // 非授權合約
        vm.prank(user1);
        vm.expectRevert();
        vault.creditUser(user1, 100e6);
    }

    function test_debitUser_onlyAuthorized() public {
        vm.prank(user1);
        vm.expectRevert();
        vault.debitUser(user1, 100e6);
    }

    // ── Pause ──────────────────────────────────

    function test_pause_preventsDeposit() public {
        vm.prank(owner);
        vault.pause();

        vm.startPrank(user1);
        usdc.approve(address(vault), 100e6);
        vm.expectRevert(); // EnforcedPause
        vault.deposit(100e6);
        vm.stopPrank();
    }

    function test_unpause_resumesDeposit() public {
        vm.prank(owner);
        vault.pause();
        vm.prank(owner);
        vault.unpause();

        vm.startPrank(user1);
        usdc.approve(address(vault), 100e6);
        vault.deposit(100e6);
        vm.stopPrank();

        assertEq(vault.getUserBalance(user1), 100e6);
    }

    // ── View ───────────────────────────────────

    function test_isPaused() public {
        assertFalse(vault.isPaused());
        vm.prank(owner);
        vault.pause();
        assertTrue(vault.isPaused());
    }

    function test_isSupportedToken() public view {
        assertTrue(vault.isSupportedToken(address(usdc)));
        assertFalse(vault.isSupportedToken(address(0x1234)));
    }

    // ── Helpers ─────────────────────────────────

    function _depositFor(address account, uint256 amount) internal {
        vm.startPrank(account);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function _creditTreasuryViaProxy(uint256 amount) internal {
        // 模擬 crossChain 合約呼叫 → 先轉 USDC 給 vault
        usdc.mint(address(vault), amount);

        vm.prank(address(crossChain));
        vault.creditTreasury(amount);
    }
}
