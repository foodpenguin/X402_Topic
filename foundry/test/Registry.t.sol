// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Registry} from "../src/Registry.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {X402Types} from "../src/lib/X402Types.sol";

contract RegistryTest is TestSetup {
    // ── 註冊 ───────────────────────────────────

    function test_registerProvider() public {
        vm.startPrank(provider1);
        usdc.approve(address(registry), 200e6);
        bytes memory pubKey = new bytes(32);
        registry.registerProvider("https://api.provider1.com", pubKey, "ipfs://openapi", 200e6);
        vm.stopPrank();

        assertTrue(registry.isProviderActive(provider1));
        assertEq(registry.getProvider(provider1).stakeAmount, 200e6);
    }

    function test_registerProvider_revert_stakeTooLow() public {
        vm.startPrank(provider1);
        usdc.approve(address(registry), 50e6);
        bytes memory pubKey = new bytes(32);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__StakeTooLow.selector, 50e6, 100e6));
        registry.registerProvider("https://api.com", pubKey, "", 50e6);
        vm.stopPrank();
    }

    function test_registerProvider_revert_invalidPubKeyLength() public {
        vm.startPrank(provider1);
        usdc.approve(address(registry), 200e6);
        bytes memory shortKey = new bytes(16); // 非 0 也非 32 bytes
        vm.expectRevert(Registry.Registry__InvalidPubKeyLength.selector);
        registry.registerProvider("https://api.com", shortKey, "", 200e6);
        vm.stopPrank();
    }

    function test_registerProvider_emptyPubKey() public {
        // 純支付定位：pubKey 為選填 metadata，空值可註冊
        vm.startPrank(provider1);
        usdc.approve(address(registry), 200e6);
        registry.registerProvider("https://api.provider1.com", "", "ipfs://openapi", 200e6);
        vm.stopPrank();

        assertTrue(registry.isProviderActive(provider1));
        assertEq(registry.getProvider(provider1).pubKey.length, 0);
    }

    function test_registerProvider_revert_alreadyRegistered() public {
        _registerProvider(provider1, 200e6);

        vm.startPrank(provider1);
        usdc.approve(address(registry), 200e6);
        bytes memory pubKey = new bytes(32);
        vm.expectRevert(Registry.Registry__AlreadyRegistered.selector);
        registry.registerProvider("https://api2.com", pubKey, "", 200e6);
        vm.stopPrank();
    }

    // ── 更新 ───────────────────────────────────

    function test_updateProvider() public {
        _registerProvider(provider1, 200e6);

        vm.prank(provider1);
        registry.updateProvider("https://new-api.com", false, "ipfs://new");

        assertFalse(registry.isProviderActive(provider1));
        assertEq(registry.getProvider(provider1).endpointUrl, "https://new-api.com");
    }

    // ── 解質押 ─────────────────────────────────

    function test_unstake_lifecycle() public {
        _registerProvider(provider1, 200e6);
        uint256 balBefore = usdc.balanceOf(provider1);

        // 發起解質押
        vm.prank(provider1);
        registry.initiateUnstake();
        assertFalse(registry.isProviderActive(provider1));

        // 冷卻期未結束 → 應 revert
        vm.prank(provider1);
        vm.expectRevert();
        registry.completeUnstake();

        // 快轉 7 天
        vm.warp(block.timestamp + 7 days);
        vm.prank(provider1);
        registry.completeUnstake();

        assertEq(usdc.balanceOf(provider1), balBefore + 200e6);
    }

    function test_completeUnstake_revert_hasActiveDispute() public {
        // F3 修復：有進行中爭議時禁止完成解質押（防作惡後跑路逃脫 Slash）
        _registerProvider(provider1, 200e6);
        _openDisputeAgainstProvider1();

        vm.prank(provider1);
        registry.initiateUnstake();

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__HasActiveDisputes.selector, 1));
        registry.completeUnstake();
    }

    function test_completeUnstake_afterDisputeResolved() public {
        _registerProvider(provider1, 200e6);
        bytes32 disputeId = _openDisputeAgainstProvider1();

        vm.prank(provider1);
        registry.initiateUnstake();

        // 裁決駁回爭議後，解質押恢復可用
        vm.prank(owner);
        dispute.resolveDispute(disputeId, IDispute.Resolution.NO_REFUND, 0, 0);

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(provider1);
        registry.completeUnstake();

        assertEq(registry.getProvider(provider1).registeredAt, 0);
    }

    // ── Slash ──────────────────────────────────

    function test_slash_onlyDispute() public {
        _registerProvider(provider1, 200e6);

        // 非 dispute 合約不可呼叫
        vm.prank(user1);
        vm.expectRevert(Registry.Registry__UnauthorizedCaller.selector);
        registry.slash(provider1, 50e6, bytes32(0), bytes32(0));

        // dispute 合約可呼叫
        vm.prank(address(dispute));
        registry.slash(provider1, 50e6, keccak256("evidence"), keccak256("dispute1"));
        assertEq(registry.getProvider(provider1).stakeAmount, 150e6);
    }

    function test_slash_exceedsLimit() public {
        _registerProvider(provider1, 200e6);

        // maxSlash = 50% = 100 USDC, 嘗試 slash 150
        vm.prank(address(dispute));
        vm.expectRevert();
        registry.slash(provider1, 150e6, bytes32(0), bytes32(0));
    }

    // ── 分頁查詢 ───────────────────────────────

    function test_getActiveProviders_pagination() public {
        // 註冊 3 個供應商
        address p2 = makeAddr("provider2");
        address p3 = makeAddr("provider3");
        usdc.mint(p2, 1_000e6);
        usdc.mint(p3, 1_000e6);

        _registerProvider(provider1, 200e6);
        _registerProvider(p2, 200e6);
        _registerProvider(p3, 200e6);

        // 查全部
        (address[] memory all, uint256 total) = registry.getActiveProviders(0, 10);
        assertEq(total, 3);
        assertEq(all.length, 3);

        // 分頁
        (address[] memory page, uint256 t2) = registry.getActiveProviders(1, 1);
        assertEq(t2, 3);
        assertEq(page.length, 1);
    }

    // ── Admin ──────────────────────────────────

    function test_setMaxSlashPercentage() public {
        vm.prank(owner);
        registry.setMaxSlashPercentage(3000); // 30%
        assertEq(registry.getMaxSlashPercentage(), 3000);
    }

    function test_setMaxSlashPercentage_revert_invalidBps() public {
        vm.prank(owner);
        vm.expectRevert(Registry.Registry__InvalidBps.selector);
        registry.setMaxSlashPercentage(10001);
    }

    // ── Helpers ─────────────────────────────────

    function _registerProvider(address provider, uint256 amount) internal {
        vm.startPrank(provider);
        usdc.approve(address(registry), amount);
        bytes memory pubKey = new bytes(32);
        registry.registerProvider("https://api.test.com", pubKey, "ipfs://test", amount);
        vm.stopPrank();
    }

    function _openDisputeAgainstProvider1() internal returns (bytes32) {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("registry-dispute-mac"), 100e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        vm.prank(user1);
        return dispute.openDispute(
            auth, userSig, gwSig,
            IDispute.DisputeReason.SERVICE_NOT_DELIVERED,
            100e6,
            keccak256("evidence")
        );
    }
}
