// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";
import {Vault} from "../src/Vault.sol";
import {IVault} from "../src/interface/IVault.sol";
import {X402Types} from "../src/lib/X402Types.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

/// @dev 入金、出金、暫停、角色與管理。逐筆結算見 Settlement.t.sol。
contract VaultTest is TestSetup {
    // ── 入金 ────────────────────────────────────

    function test_deposit() public {
        _deposit(user1, 100e6);
        assertEq(vault.getUserBalance(user1), 100e6);
        assertEq(usdc.balanceOf(address(vault)), 100e6);
    }

    function test_deposit_revert_zeroAmount() public {
        vm.prank(user1);
        vm.expectRevert(Vault.Vault__ZeroAmount.selector);
        vault.deposit(0);
    }

    function test_depositFor_creditsBeneficiary() public {
        vm.startPrank(provider1);
        usdc.approve(address(vault), 30e6);
        vault.depositFor(user1, 30e6);
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 30e6);
        assertEq(vault.getUserBalance(provider1), 0);
        assertEq(usdc.balanceOf(address(vault)), 30e6);
    }

    function test_depositToTreasury() public {
        vm.startPrank(provider1);
        usdc.approve(address(vault), 5e6);
        vault.depositToTreasury(5e6);
        vm.stopPrank();
        assertEq(vault.getTreasuryBalance(), 5e6);
        assertEq(usdc.balanceOf(address(vault)), 5e6);
    }

    /// @dev Vault 只有 USDC 入金入口，其他代幣沒有任何換取 USDC 帳面餘額的路徑
    function test_D9_onlyUsdc_otherTokenCannotCredit() public {
        _deposit(user1, 1000e6);
        MockUSDC other = new MockUSDC();
        address attacker = makeAddr("attacker");
        other.mint(attacker, 1000e6);

        vm.startPrank(attacker);
        other.approve(address(vault), 1000e6);
        // deposit 只會拉 USDC；攻擊者沒有 USDC，轉帳失敗
        vm.expectRevert();
        vault.deposit(1000e6);
        // v2 的 depositToken／addSupportedToken 已不存在
        (bool ok,) = address(vault).call(abi.encodeWithSignature("depositToken(address,uint256)", address(other), 1000e6));
        assertFalse(ok);
        vm.stopPrank();
        vm.prank(owner);
        (ok,) = address(vault).call(abi.encodeWithSignature("addSupportedToken(address)", address(other)));
        assertFalse(ok);

        assertEq(vault.getUserBalance(attacker), 0);
        assertEq(usdc.balanceOf(address(vault)), 1000e6);
    }

    // ── 出金 ────────────────────────────────────

    function test_userWithdraw() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 40e6, deadline, 1);

        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        vault.userWithdraw(40e6, deadline, 1, sig);

        assertEq(vault.getUserBalance(user1), 60e6);
        assertEq(usdc.balanceOf(user1), before + 40e6);
        assertTrue(vault.isNonceUsed(user1, 1));
    }

    function test_userWithdraw_revert_nonceReused() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.startPrank(user1);
        vault.userWithdraw(10e6, deadline, 1, sig);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__NonceAlreadyUsed.selector, user1, 1));
        vault.userWithdraw(10e6, deadline, 1, sig);
        vm.stopPrank();
    }

    function test_userWithdraw_revert_expired() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.warp(deadline + 1);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__SignatureExpired.selector, deadline));
        vault.userWithdraw(10e6, deadline, 1, sig);
    }

    function test_userWithdraw_revert_invalidSignature() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(user1Pk, user1, 10e6, deadline, 1);
        vm.prank(user1);
        vm.expectRevert(Vault.Vault__InvalidSignature.selector);
        vault.userWithdraw(10e6, deadline, 1, sig);
    }

    /// @dev proof 綁定帳戶：他人拿到 proof 也不能用
    function test_userWithdraw_revert_proofBoundToAccount() public {
        _deposit(user1, 100e6);
        _deposit(provider1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.prank(provider1);
        vm.expectRevert(Vault.Vault__InvalidSignature.selector);
        vault.userWithdraw(10e6, deadline, 1, sig);
    }

    function test_providerWithdraw_afterSettlement() public {
        _deposit(user1, 100e6);
        _settle(keccak256("m1"), 50e6, 40e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, provider1, 40e6, deadline, 1);
        uint256 before = usdc.balanceOf(provider1);
        vm.prank(provider1);
        vault.providerWithdraw(40e6, deadline, 1, sig);
        assertEq(usdc.balanceOf(provider1), before + 40e6);
        assertEq(vault.getUserBalance(provider1), 0);
    }

    // ── 代送的出金（Gasless）──────────────────

    /// @dev 帳戶對 WithdrawRequest{account, amount, timestamp} 的簽名（domain A；不呼叫合約，不會消耗 vm.prank）
    function _consentAt(uint256 pk, address account, uint256 amount, uint256 timestamp) internal view returns (bytes memory) {
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                X402Types.domainSeparator(address(vault)),
                keccak256(abi.encode(X402Types.WITHDRAW_REQUEST_TYPEHASH, account, amount, timestamp))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev 以帳戶自己的金鑰在當下簽出同意；沒有金鑰的位址（例如 relayer）只能得到別人的簽名
    function _consent(address account, uint256 amount) internal view returns (bytes memory) {
        return _consentAt(account == provider1 ? provider1Pk : user1Pk, account, amount, block.timestamp);
    }

    /// @dev 只有出金簽署金鑰（例如金鑰外洩）不足以把別人的餘額推出 Vault：沒有帳戶本人的同意就不能代送
    function test_withdrawFor_revert_withoutAccountConsent() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        uint256 ts = block.timestamp;

        vm.startPrank(relayer);
        // 沒有簽名、別人的簽名、出金簽署者自己的簽名
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts, "");
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts, _consentAt(provider1Pk, user1, 10e6, ts));
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts, _consentAt(gatewayPk, user1, 10e6, ts));
        // 帳戶同意的是別的金額，或簽名的時間與送出的不同
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts, _consentAt(user1Pk, user1, 9e6, ts));
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts + 1, _consentAt(user1Pk, user1, 10e6, ts));
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.providerWithdrawFor(user1, 10e6, deadline, 1, sig, ts, _consentAt(provider1Pk, user1, 10e6, ts));
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 100e6);
        assertFalse(vault.isNonceUsed(user1, 1));
    }

    /// @dev 同意有時效：舊的出金請求簽名不能在之後被拿來配上新的 proof
    function test_withdrawFor_revert_consentExpired() public {
        _deposit(user1, 100e6);
        uint256 ts = block.timestamp;
        bytes memory consent = _consentAt(user1Pk, user1, 10e6, ts);
        vm.warp(ts + vault.RELAY_CONSENT_WINDOW() + 1);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__RelayConsentExpired.selector, ts));
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts, consent);

        // 視窗內則可以
        vm.warp(ts + vault.RELAY_CONSENT_WINDOW());
        deadline = block.timestamp + 1 hours;
        sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.prank(relayer);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, ts, consent);
        assertEq(vault.getUserBalance(user1), 90e6);
    }

    /// @dev 未來時間戳的同意會讓有效期從未來才起算，只容許 RELAY_CONSENT_MAX_SKEW 的時鐘誤差
    function test_C7_withdrawFor_revert_consentFromFuture() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        uint256 far = block.timestamp + 365 days;
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__RelayConsentFromFuture.selector, far));
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, far, _consentAt(user1Pk, user1, 10e6, far));

        uint256 justOver = block.timestamp + vault.RELAY_CONSENT_MAX_SKEW() + 1;
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__RelayConsentFromFuture.selector, justOver));
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, justOver, _consentAt(user1Pk, user1, 10e6, justOver));

        // 誤差內可以
        uint256 skewed = block.timestamp + vault.RELAY_CONSENT_MAX_SKEW();
        vm.prank(relayer);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, skewed, _consentAt(user1Pk, user1, 10e6, skewed));
        assertEq(vault.getUserBalance(user1), 90e6);
    }

    /// @dev 同一份同意只能用於一次出金，即使搭配另一張有效的 proof（不同 nonce）
    function test_C7_withdrawFor_revert_consentReused() public {
        _deposit(user1, 100e6);
        _deposit(provider1, 100e6);
        uint256 ts = block.timestamp;
        bytes memory consent = _consentAt(user1Pk, user1, 10e6, ts);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig1 = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        bytes memory sig2 = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 2);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                X402Types.domainSeparator(address(vault)),
                keccak256(abi.encode(X402Types.WITHDRAW_REQUEST_TYPEHASH, user1, uint256(10e6), ts))
            )
        );
        assertFalse(vault.isRelayConsentUsed(digest));

        vm.prank(relayer);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig1, ts, consent);
        assertTrue(vault.isRelayConsentUsed(digest));

        vm.warp(ts + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__RelayConsentUsed.selector, digest));
        vault.userWithdrawFor(user1, 10e6, deadline, 2, sig2, ts, consent);
        assertEq(vault.getUserBalance(user1), 90e6);
        assertFalse(vault.isNonceUsed(user1, 2));

        // 被 revert 的嘗試不會把同意標為已用：proof 無效時同意仍可留待之後使用
        bytes memory consentP = _consentAt(provider1Pk, provider1, 10e6, block.timestamp);
        bytes memory badSig = _signWithdrawProof(provider1Pk, provider1, 10e6, block.timestamp + 1 hours, 1);
        vm.prank(relayer);
        vm.expectRevert(Vault.Vault__InvalidSignature.selector);
        vault.providerWithdrawFor(provider1, 10e6, block.timestamp + 1 hours, 1, badSig, block.timestamp, consentP);
        bytes memory goodSig = _signWithdrawProof(gatewayPk, provider1, 10e6, block.timestamp + 1 hours, 1);
        vm.prank(relayer);
        vault.providerWithdrawFor(provider1, 10e6, block.timestamp + 1 hours, 1, goodSig, block.timestamp, consentP);
        assertEq(vault.getUserBalance(provider1), 90e6);
    }

    /// @dev 任何人可送出，款項只到帳戶本人；送出者一毛都拿不到
    function test_userWithdrawFor_paysOnlyTheAccount() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 40e6, deadline, 1);

        uint256 userBefore = usdc.balanceOf(user1);
        uint256 relayerBefore = usdc.balanceOf(relayer);
        vm.expectEmit(true, false, false, true, address(vault));
        emit IVault.UserWithdrawn(user1, 40e6, 1);
        vm.prank(relayer);
        vault.userWithdrawFor(user1, 40e6, deadline, 1, sig, block.timestamp, _consent(user1, 40e6));

        assertEq(usdc.balanceOf(user1), userBefore + 40e6);
        assertEq(usdc.balanceOf(relayer), relayerBefore);
        assertEq(vault.getUserBalance(user1), 60e6);
        assertTrue(vault.isNonceUsed(user1, 1));
    }

    /// @dev 代送與本人自行出金共用同一個 nonce：同一份 proof 只能用一次，不論由誰送出
    function test_userWithdrawFor_sharesNonceWithSelfWithdraw() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);

        vm.prank(relayer);
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, block.timestamp, _consent(user1, 10e6));
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__NonceAlreadyUsed.selector, user1, 1));
        vault.userWithdraw(10e6, deadline, 1, sig);
        // 新的同意（每份同意只能用一次）配上同一張 proof 仍被 nonce 擋下
        vm.warp(block.timestamp + 1);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__NonceAlreadyUsed.selector, user1, 1));
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, block.timestamp, _consent(user1, 10e6));
        assertEq(vault.getUserBalance(user1), 90e6);
    }

    /// @dev 送出者不能把款項導向別的帳戶，也不能更改金額：proof 綁定帳戶與金額
    function test_userWithdrawFor_revert_cannotRedirectOrChangeAmount() public {
        _deposit(user1, 100e6);
        _deposit(provider1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);

        vm.startPrank(relayer);
        vm.expectRevert(Vault.Vault__InvalidSignature.selector);
        vault.userWithdrawFor(provider1, 10e6, deadline, 1, sig, block.timestamp, _consent(provider1, 10e6));
        vm.expectRevert(Vault.Vault__RelayConsentInvalid.selector);
        vault.userWithdrawFor(relayer, 10e6, deadline, 1, sig, block.timestamp, _consent(relayer, 10e6));
        vm.expectRevert(Vault.Vault__InvalidSignature.selector);
        vault.userWithdrawFor(user1, 11e6, deadline, 1, sig, block.timestamp, _consent(user1, 11e6));
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 100e6);
    }

    function test_userWithdrawFor_revert_expired() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.warp(deadline + 1);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__SignatureExpired.selector, deadline));
        vault.userWithdrawFor(user1, 10e6, deadline, 1, sig, block.timestamp, _consent(user1, 10e6));
    }

    /// @dev 與本人出金相同的限制：暫停時不可代送；爭議保留額不可提領
    function test_withdrawFor_respectsPauseAndAvailableBalance() public {
        _deposit(user1, 100e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory tooMuch = _signWithdrawProof(gatewayPk, user1, 101e6, deadline, 1);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 100e6, 101e6));
        vault.userWithdrawFor(user1, 101e6, deadline, 1, tooMuch, block.timestamp, _consent(user1, 101e6));

        vm.prank(owner);
        vault.pause();
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 2);
        vm.prank(relayer);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vault.userWithdrawFor(user1, 10e6, deadline, 2, sig, block.timestamp, _consent(user1, 10e6));
        vm.prank(relayer);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vault.providerWithdrawFor(user1, 10e6, deadline, 2, sig, block.timestamp, _consent(user1, 10e6));
    }

    function test_providerWithdrawFor_afterSettlement() public {
        _deposit(user1, 100e6);
        _settle(keccak256("m1"), 50e6, 40e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, provider1, 40e6, deadline, 1);
        uint256 before = usdc.balanceOf(provider1);
        vm.expectEmit(true, false, false, true, address(vault));
        emit IVault.ProviderWithdrawn(provider1, 40e6, 1);
        vm.prank(relayer);
        vault.providerWithdrawFor(provider1, 40e6, deadline, 1, sig, block.timestamp, _consent(provider1, 40e6));
        assertEq(usdc.balanceOf(provider1), before + 40e6);
        assertEq(vault.getUserBalance(provider1), 0);
    }

    /// @dev 每日限額以帳戶計，不因為由別人代送而繞過
    function test_userWithdrawFor_countsTowardDailyLimit() public {
        _deposit(user1, 1000e6);
        vm.prank(owner);
        vault.setDailyWithdrawLimit(100e6);
        uint256 deadline = block.timestamp + 2 days;

        // 先簽好再 prank：_signWithdrawProof 會呼叫 vault 的 view 函式，會消耗掉 vm.prank
        bytes memory sig1 = _signWithdrawProof(gatewayPk, user1, 60e6, deadline, 1);
        bytes memory sig2 = _signWithdrawProof(gatewayPk, user1, 60e6, deadline, 2);
        vm.prank(user1);
        vault.userWithdraw(60e6, deadline, 1, sig1);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__DailyLimitExceeded.selector, 60e6, 100e6));
        vault.userWithdrawFor(user1, 60e6, deadline, 2, sig2, block.timestamp, _consent(user1, 60e6));
    }

    function test_dailyLimit() public {
        _deposit(user1, 1000e6);
        vm.prank(owner);
        vault.setDailyWithdrawLimit(100e6);

        uint256 deadline = block.timestamp + 2 days;
        vm.startPrank(user1);
        vault.userWithdraw(60e6, deadline, 1, _signWithdrawProof(gatewayPk, user1, 60e6, deadline, 1));
        bytes memory sig2 = _signWithdrawProof(gatewayPk, user1, 60e6, deadline, 2);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__DailyLimitExceeded.selector, 60e6, 100e6));
        vault.userWithdraw(60e6, deadline, 2, sig2);

        vm.warp(block.timestamp + 1 days + 1);
        vault.userWithdraw(60e6, deadline, 2, sig2);
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 880e6);
    }

    function test_withdrawTreasury() public {
        vm.startPrank(provider1);
        usdc.approve(address(vault), 5e6);
        vault.depositToTreasury(5e6);
        vm.stopPrank();

        address to = makeAddr("treasuryRecipient");
        vm.prank(owner);
        vault.withdrawTreasury(5e6, to);
        assertEq(usdc.balanceOf(to), 5e6);
        assertEq(vault.getTreasuryBalance(), 0);

        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, user1));
        vault.withdrawTreasury(1, to);
    }

    // ── 凍結模組與角色 ──────────────────────────

    /// @dev 預設佈線下沒有任何地址持有凍結模組角色
    function test_frozenRoles_notGrantedByDefault() public view {
        assertEq(vault.getAuthorizedContract(vault.ROLE_PAYMENT_GATEWAY()), address(0));
        assertEq(vault.getAuthorizedContract(vault.ROLE_CROSS_CHAIN()), address(0));
        assertEq(vault.getAuthorizedContract(vault.ROLE_DISPUTE()), address(dispute));
        assertEq(vault.getAuthorizedContract(vault.ROLE_EXIT()), address(exitManager));
    }

    /// @dev 角色未授予時，任何帳戶（含曾被當作代付者的 debiter）都不能扣款轉國庫
    function test_CR_PGW_01_debitUserToTreasury_revertsWhenRoleNotGranted() public {
        _deposit(user1, 100e6);

        bytes32 role = vault.ROLE_PAYMENT_GATEWAY();
        vm.prank(debiter);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, debiter, role));
        vault.debitUserToTreasury(user1, 100e6);
        assertEq(vault.getUserBalance(user1), 100e6);
    }

    /// @dev 使用者本人也不能呼叫（只有持有角色的地址可以）
    function test_debitUserToTreasury_revert_userCaller() public {
        _deposit(user1, 100e6);
        _grantDebitRole();

        bytes32 role = vault.ROLE_PAYMENT_GATEWAY();
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, user1, role));
        vault.debitUserToTreasury(user1, 10e6);
    }

    /// @dev 扣款必有去向（轉入國庫），且不破壞償付不變式
    function test_debitUserToTreasury_movesToTreasury_preservesSolvency() public {
        _deposit(user1, 1000e6);
        _grantDebitRole();
        uint256 treasuryBefore = vault.getTreasuryBalance();

        vm.prank(debiter);
        vault.debitUserToTreasury(user1, 5e6);

        assertEq(vault.getUserBalance(user1), 995e6);
        assertEq(vault.getTreasuryBalance(), treasuryBefore + 5e6);
        uint256 tracked = vault.getUserBalance(user1) + vault.getTreasuryBalance() + vault.getTotalBondHeld();
        assertEq(usdc.balanceOf(address(vault)), tracked, "solvency violated after debit");
    }

    function test_debitUserToTreasury_revert_zeroAmount() public {
        _grantDebitRole();
        vm.prank(debiter);
        vm.expectRevert(Vault.Vault__ZeroAmount.selector);
        vault.debitUserToTreasury(user1, 0);
    }

    function test_debitUserToTreasury_revert_zeroAddress() public {
        _grantDebitRole();
        vm.prank(debiter);
        vm.expectRevert(Vault.Vault__ZeroAddress.selector);
        vault.debitUserToTreasury(address(0), 1e6);
    }

    function test_debitUserToTreasury_revert_insufficientBalance() public {
        _deposit(user1, 1e6);
        _grantDebitRole();

        vm.prank(debiter);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 1e6, 5e6));
        vault.debitUserToTreasury(user1, 5e6);
    }

    function test_creditUser_revert_unauthorized() public {
        bytes32 role = vault.ROLE_CROSS_CHAIN();
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, owner, role));
        vault.creditUser(owner, 1e6);
    }

    function test_disputeFunctions_revert_unauthorized() public {
        bytes32 role = vault.ROLE_DISPUTE();
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, owner, role));
        vault.executeDisputeRefund(bytes32("d"), user1, provider1, 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, owner, role));
        vault.reserveDisputeAmount(provider1, 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, owner, role));
        vault.reserveDisputeBond(bytes32("d"), user1, 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, owner, role));
        vault.releaseDisputeBond(bytes32("d"), user1);
        vm.stopPrank();
    }

    function test_executeExit_revert_unauthorized() public {
        _deposit(user1, 10e6);
        bytes32 role = vault.ROLE_EXIT();
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, user1, role));
        vault.executeExit(user1, 10e6);
    }

    /// @dev v2 的角色制批次扣款入口已不存在
    function test_F16_legacyRoleSettlementRemoved() public {
        address[] memory a = new address[](1);
        uint256[] memory u = new uint256[](1);
        vm.prank(owner);
        (bool ok,) = address(vault).call(abi.encodeWithSignature(
            "postSettlementBatch(address[],uint256[],address[],uint256[],uint256,bytes32)", a, u, a, u, 0, bytes32(0)
        ));
        assertFalse(ok);
    }

    // ── 暫停 ────────────────────────────────────

    function test_pause_blocksDepositAndWithdraw() public {
        _deposit(user1, 100e6);
        vm.prank(owner);
        vault.pause();
        assertTrue(vault.isPaused());

        vm.startPrank(user1);
        usdc.approve(address(vault), 1e6);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vault.deposit(1e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vault.userWithdraw(10e6, deadline, 1, sig);
        vm.stopPrank();

        vm.prank(owner);
        vault.unpause();
        vm.prank(user1);
        vault.deposit(1e6);
        assertEq(vault.getUserBalance(user1), 101e6);
    }

    // ── 附署者集合───────────────────

    function test_attestationSigner_rotationKeepsOldValid() public {
        (address newSigner,) = makeAddrAndKey("newAttester");
        vm.prank(owner);
        vault.setAttestationSigner(newSigner);

        assertEq(vault.getAttestationSigner(), newSigner);
        assertTrue(vault.isValidAttestationSigner(newSigner));
        assertTrue(vault.isValidAttestationSigner(gateway), "old signer stays valid until revoked");

        vm.prank(owner);
        vault.revokeAttestationSigner(gateway);
        assertFalse(vault.isValidAttestationSigner(gateway));
    }

    function test_attestationSigner_revert_revokeActive() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__SignerInUse.selector, gateway));
        vault.revokeAttestationSigner(gateway);
    }

    function test_attestationSigner_revert_notOwner() public {
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, user1));
        vault.setAttestationSigner(user1);
    }

    // ── 手續費 ──────────────────────────────────

    function test_setSettlementFeeBps_cap() public {
        vm.startPrank(owner);
        vault.setSettlementFeeBps(1000);
        assertEq(vault.getSettlementFeeBps(), 1000);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__FeeTooHigh.selector, 1001));
        vault.setSettlementFeeBps(1001);
        vm.stopPrank();
    }

    // ── 初始化 ──────────────────────────────────

    function test_initialize_revert_zeroAddress() public {
        Vault impl = new Vault();
        vm.expectRevert(Vault.Vault__ZeroAddress.selector);
        new ERC1967Proxy(address(impl), abi.encodeCall(Vault.initialize, (address(usdc), gateway, address(0), owner)));
    }

    function test_constants() public view {
        assertEq(vault.MAX_MACAROON_TTL(), 3600);
        assertEq(vault.SETTLEMENT_GRACE(), 2 hours);
        assertEq(vault.SELF_SETTLE_WINDOW(), 2 hours);
        assertEq(vault.getUSDCAddress(), address(usdc));
        assertEq(vault.getWithdrawSigner(), gateway);
    }
}
