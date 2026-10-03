// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Registry} from "../src/Registry.sol";
import {IRegistry} from "../src/interface/IRegistry.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

/**
 * @dev 回歸對應：
 *   CR-REG-02 → test_CR_REG_02_*   爭議窗口內不能取回質押
 *   CR-REG-03 → test_CR_REG_03_*   冷卻期內不能重新啟用
 */
contract RegistryTest is TestSetup {
    bytes32 constant M1 = keccak256("m1");

    // ── 註冊 ────────────────────────────────────

    function test_registerProvider() public {
        _register(provider1, 500e6);
        IRegistry.ProviderInfo memory info = registry.getProvider(provider1);
        assertEq(info.stakeAmount, 500e6);
        assertTrue(info.isActive);
        assertTrue(registry.isProviderActive(provider1));
        assertTrue(registry.isRegistered(provider1));
        assertEq(usdc.balanceOf(address(registry)), 500e6);
    }

    function test_registerProvider_revert_stakeTooLow() public {
        vm.startPrank(provider1);
        usdc.approve(address(registry), 50e6);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__StakeTooLow.selector, 50e6, MIN_STAKE));
        registry.registerProvider("https://p", "", "", 50e6);
        vm.stopPrank();
    }

    function test_registerProvider_revert_invalidPubKeyLength() public {
        vm.startPrank(provider1);
        usdc.approve(address(registry), 100e6);
        vm.expectRevert(Registry.Registry__InvalidPubKeyLength.selector);
        registry.registerProvider("https://p", hex"1234", "", 100e6);
        vm.stopPrank();
    }

    function test_registerProvider_revert_alreadyRegistered() public {
        _register(provider1, 100e6);
        vm.startPrank(provider1);
        usdc.approve(address(registry), 100e6);
        vm.expectRevert(Registry.Registry__AlreadyRegistered.selector);
        registry.registerProvider("https://p", "", "", 100e6);
        vm.stopPrank();
    }

    function test_updateProvider() public {
        _register(provider1, 100e6);
        vm.prank(provider1);
        registry.updateProvider("https://new", false, "ipfs://spec");
        IRegistry.ProviderInfo memory info = registry.getProvider(provider1);
        assertEq(info.endpointUrl, "https://new");
        assertFalse(info.isActive);

        vm.prank(provider1);
        registry.updateProvider("https://new", true, "ipfs://spec");
        assertTrue(registry.isProviderActive(provider1));
    }

    // ── 解質押 ──────────────────────────────────

    function test_unstake_lifecycle_noSettlements() public {
        _register(provider1, 100e6);
        uint256 before = usdc.balanceOf(provider1);

        vm.prank(provider1);
        registry.initiateUnstake();
        assertFalse(registry.isProviderActive(provider1));

        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__CooldownNotFinished.selector, block.timestamp + 7 days));
        registry.completeUnstake();

        vm.warp(block.timestamp + 7 days);
        vm.prank(provider1);
        registry.completeUnstake();
        assertEq(usdc.balanceOf(provider1), before + 100e6);
        assertFalse(registry.isRegistered(provider1));
    }

    /// @dev 冷卻期內不得把自己重新設為 active
    function test_CR_REG_03_cannotReactivateDuringCooldown() public {
        _register(provider1, 100e6);
        vm.startPrank(provider1);
        registry.initiateUnstake();
        vm.expectRevert(Registry.Registry__InCooldown.selector);
        registry.updateProvider("https://p", true, "");
        // 仍可更新 metadata（維持 inactive）
        registry.updateProvider("https://p2", false, "");
        vm.stopPrank();
        assertFalse(registry.isProviderActive(provider1));
    }

    /// @dev 冷卻期滿，但最後一筆結算的爭議窗口未過 → 不能取回質押
    function test_CR_REG_02_cannotUnstakeWhileDisputeWindowOpen() public {
        _register(provider1, 100e6);
        _deposit(user1, 100e6);

        vm.prank(provider1);
        registry.initiateUnstake();

        // 冷卻期第 6 天仍有一筆結算上鏈（冷卻前簽發的憑證）
        vm.warp(block.timestamp + 6 days);
        _settle(M1, 50e6, 40e6);
        uint256 postedAt = block.timestamp;

        vm.warp(postedAt + 1 days + 1); // 冷卻期滿
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__DisputeWindowOpen.selector, postedAt + 72 hours));
        registry.completeUnstake();

        // 使用者在窗口內開爭議 → 質押仍在，可被罰沒
        vm.prank(user1);
        bytes32 id = dispute.openDispute(M1, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 40e6, keccak256("e"));

        vm.warp(postedAt + 72 hours + 1);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__HasActiveDisputes.selector, 1));
        registry.completeUnstake();

        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 40e6, 10e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 90e6);

        vm.prank(provider1);
        registry.completeUnstake();
        assertFalse(registry.isRegistered(provider1));
    }

    function test_completeUnstake_revert_notStarted() public {
        _register(provider1, 100e6);
        vm.prank(provider1);
        vm.expectRevert(Registry.Registry__CooldownNotStarted.selector);
        registry.completeUnstake();
    }

    // ── 罰沒與補償（僅 Dispute）──────────────────

    function test_slash_onlyDispute() public {
        _register(provider1, 100e6);
        vm.prank(owner);
        vm.expectRevert(Registry.Registry__UnauthorizedCaller.selector);
        registry.slash(provider1, 10e6, bytes32("e"), bytes32("d"));
    }

    function test_compensate_onlyDispute() public {
        _register(provider1, 100e6);
        vm.prank(owner);
        vm.expectRevert(Registry.Registry__UnauthorizedCaller.selector);
        registry.compensate(provider1, user1, 10e6, bytes32("d"));
    }

    function test_slash_exceedsLimit() public {
        _register(provider1, 100e6);
        vm.prank(address(dispute));
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__SlashExceedsLimit.selector, 60e6, 50e6));
        registry.slash(provider1, 60e6, bytes32("e"), bytes32("d"));
    }

    function test_slash_movesFundsToTreasury_andDelistsWhenUnderstaked() public {
        _register(provider1, 150e6);
        vm.prank(address(dispute));
        registry.slash(provider1, 60e6, bytes32("e"), bytes32("d"));

        assertEq(registry.getProvider(provider1).stakeAmount, 90e6);
        assertEq(usdc.balanceOf(address(registry)), 90e6);
        assertEq(vault.getTreasuryBalance(), 60e6);
        assertFalse(registry.isProviderActive(provider1), "below min stake");

        // 質押不足時不能自行重新啟用
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__StakeTooLow.selector, 90e6, MIN_STAKE));
        registry.updateProvider("https://p", true, "");
    }

    function test_compensate_paysUserThroughVault_capsAtStake() public {
        _register(provider1, 100e6);
        vm.prank(address(dispute));
        uint256 paid = registry.compensate(provider1, user1, 130e6, bytes32("d"));
        assertEq(paid, 100e6);
        assertEq(vault.getUserBalance(user1), 100e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 0);
        assertEq(usdc.balanceOf(address(registry)), 0);
    }

    function test_compensate_unregisteredProvider_returnsZero() public {
        vm.prank(address(dispute));
        assertEq(registry.compensate(provider1, user1, 10e6, bytes32("d")), 0);
    }

    // ── 查詢與設定 ──────────────────────────────

    function test_getActiveProviders_pagination() public {
        for (uint256 i; i < 5; ++i) {
            address p = makeAddr(string(abi.encodePacked("p", vm.toString(i))));
            usdc.mint(p, 100e6);
            _register(p, 100e6);
        }
        (address[] memory page, uint256 total) = registry.getActiveProviders(0, 3);
        assertEq(total, 5);
        assertEq(page.length, 3);
        (page,) = registry.getActiveProviders(3, 10);
        assertEq(page.length, 2);
        (page,) = registry.getActiveProviders(10, 10);
        assertEq(page.length, 0);
    }

    function test_setMaxSlashPercentage() public {
        vm.prank(owner);
        registry.setMaxSlashPercentage(3000);
        assertEq(registry.getMaxSlashPercentage(), 3000);

        vm.prank(owner);
        vm.expectRevert(Registry.Registry__InvalidBps.selector);
        registry.setMaxSlashPercentage(10001);
    }

    function test_admin_onlyOwner() public {
        vm.startPrank(user1);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, user1));
        registry.setVault(user1);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, user1));
        registry.setDisputeContract(user1);
        vm.stopPrank();
        assertEq(registry.getVault(), address(vault));
        assertEq(registry.getDisputeContract(), address(dispute));
    }
}
