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

    // ── 結算入帳 (Settlement Posting, F1 修復) ──

    function test_postSettlementBatch() public {
        _depositFor(user1, 1000e6);

        // user1 被扣 500，provider1 入帳 490，國庫收 10
        (address[] memory users, uint256[] memory debits,
         address[] memory providers, uint256[] memory credits) = _singleBatch(user1, 500e6, provider1, 490e6);

        vm.prank(settlementPoster);
        vault.postSettlementBatch(users, debits, providers, credits, 10e6, keccak256("batch-1"));

        assertEq(vault.getUserBalance(user1), 500e6);
        assertEq(vault.getUserBalance(provider1), 490e6);
        assertEq(vault.getTreasuryBalance(), 10e6);
        assertTrue(vault.isBatchPosted(keccak256("batch-1")));
    }

    function test_postSettlementBatch_thenProviderWithdraw() public {
        // F1 端到端驗證：結算入帳後，供應商出金真的走得通
        _depositFor(user1, 1000e6);

        (address[] memory users, uint256[] memory debits,
         address[] memory providers, uint256[] memory credits) = _singleBatch(user1, 500e6, provider1, 500e6);

        vm.prank(settlementPoster);
        vault.postSettlementBatch(users, debits, providers, credits, 0, keccak256("batch-e2e"));

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, provider1, 500e6, deadline, 0);

        uint256 balBefore = usdc.balanceOf(provider1);
        vm.prank(provider1);
        vault.providerWithdraw(500e6, deadline, 0, sig);

        assertEq(usdc.balanceOf(provider1), balBefore + 500e6);
        assertEq(vault.getUserBalance(provider1), 0);
    }

    function test_postSettlementBatch_revert_unauthorized() public {
        (address[] memory users, uint256[] memory debits,
         address[] memory providers, uint256[] memory credits) = _singleBatch(user1, 100e6, provider1, 100e6);

        vm.prank(user1);
        vm.expectRevert();
        vault.postSettlementBatch(users, debits, providers, credits, 0, keccak256("b"));
    }

    function test_postSettlementBatch_revert_duplicateBatch() public {
        _depositFor(user1, 1000e6);
        (address[] memory users, uint256[] memory debits,
         address[] memory providers, uint256[] memory credits) = _singleBatch(user1, 100e6, provider1, 100e6);

        vm.startPrank(settlementPoster);
        vault.postSettlementBatch(users, debits, providers, credits, 0, keccak256("dup"));

        // 冪等鍵：同一 batchRoot 不可重複入帳
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__BatchAlreadyPosted.selector, keccak256("dup")));
        vault.postSettlementBatch(users, debits, providers, credits, 0, keccak256("dup"));
        vm.stopPrank();
    }

    function test_postSettlementBatch_revert_amountMismatch() public {
        _depositFor(user1, 1000e6);
        // 扣 500 但只入帳 490 + 費 5 = 495 ≠ 500
        (address[] memory users, uint256[] memory debits,
         address[] memory providers, uint256[] memory credits) = _singleBatch(user1, 500e6, provider1, 490e6);

        vm.prank(settlementPoster);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__BatchAmountMismatch.selector, 500e6, 490e6, 5e6));
        vault.postSettlementBatch(users, debits, providers, credits, 5e6, keccak256("mismatch"));
    }

    function test_postSettlementBatch_revert_insufficientUserBalance() public {
        _depositFor(user1, 100e6);
        (address[] memory users, uint256[] memory debits,
         address[] memory providers, uint256[] memory credits) = _singleBatch(user1, 500e6, provider1, 500e6);

        vm.prank(settlementPoster);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 100e6, 500e6));
        vault.postSettlementBatch(users, debits, providers, credits, 0, keccak256("insufficient"));
    }

    function test_postSettlementBatch_revert_lengthMismatch() public {
        address[] memory users = new address[](2);
        uint256[] memory debits = new uint256[](1);
        address[] memory providers = new address[](1);
        uint256[] memory credits = new uint256[](1);

        vm.prank(settlementPoster);
        vm.expectRevert(Vault.Vault__ArrayLengthMismatch.selector);
        vault.postSettlementBatch(users, debits, providers, credits, 0, keccak256("len"));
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

    function test_debitUserToTreasury_onlyAuthorized() public {
        vm.prank(user1);
        vm.expectRevert();
        vault.debitUserToTreasury(user1, 100e6);
    }

    /// @dev F7 修復：扣款必有去向 — 使用者餘額轉入國庫，總量守恆
    function test_debitUserToTreasury_movesToTreasury() public {
        _depositFor(user1, 1000e6);
        uint256 treasuryBefore = vault.getTreasuryBalance();

        vm.prank(address(paymentGateway));
        vault.debitUserToTreasury(user1, 300e6);

        assertEq(vault.getUserBalance(user1), 700e6);
        assertEq(vault.getTreasuryBalance(), treasuryBefore + 300e6);
        // 總量守恆
        assertEq(
            usdc.balanceOf(address(vault)),
            vault.getUserBalance(user1) + vault.getTreasuryBalance()
        );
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

    function _singleBatch(address user, uint256 debit, address provider, uint256 credit)
        internal pure
        returns (address[] memory users, uint256[] memory debits, address[] memory providers, uint256[] memory credits)
    {
        users = new address[](1);
        users[0] = user;
        debits = new uint256[](1);
        debits[0] = debit;
        providers = new address[](1);
        providers[0] = provider;
        credits = new uint256[](1);
        credits[0] = credit;
    }

    function _creditTreasuryViaProxy(uint256 amount) internal {
        // 模擬 crossChain 合約呼叫 → 先轉 USDC 給 vault
        usdc.mint(address(vault), amount);

        vm.prank(address(crossChain));
        vault.creditTreasury(amount);
    }
}
