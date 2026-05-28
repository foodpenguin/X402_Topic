// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Dispute} from "../src/Dispute.sol";
import {IDispute} from "../src/interface/IDispute.sol";

contract DisputeTest is TestSetup {
    // ── openDisputeWithDetails ─────────────────

    function test_openDispute() public {
        // 先讓 provider1 有餘額（模擬已結算款項）
        _creditProviderBalance(provider1, 500e6);

        vm.prank(user1);
        bytes32 disputeId = dispute.openDisputeWithDetails(
            keccak256("mac1"),
            IDispute.DisputeReason.SERVICE_OFFLINE,
            keccak256("evidence1"),
            provider1,
            500e6
        );

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(info.user, user1);
        assertEq(info.provider, provider1);
        assertEq(info.disputedAmount, 500e6);
        assertEq(uint8(info.status), uint8(IDispute.DisputeStatus.EVIDENCE_PERIOD));
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 1);
    }

    function test_openDispute_revert_duplicateMacaroon() public {
        bytes32 macId = keccak256("dup-mac");

        vm.prank(user1);
        dispute.openDisputeWithDetails(macId, IDispute.DisputeReason.OVERCHARGE, keccak256("e"), provider1, 100e6);

        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__MacaroonAlreadyDisputed.selector, macId));
        dispute.openDisputeWithDetails(macId, IDispute.DisputeReason.OVERCHARGE, keccak256("e"), provider1, 100e6);
    }

    // ── submitEvidence ─────────────────────────

    function test_submitEvidence() public {
        bytes32 disputeId = _openTestDispute();

        // 供應商提交證據
        vm.prank(provider1);
        dispute.submitEvidence(disputeId, keccak256("provider-evidence"));

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(info.providerEvidenceHash, keccak256("provider-evidence"));
    }

    function test_submitEvidence_revert_notParticipant() public {
        bytes32 disputeId = _openTestDispute();

        vm.prank(makeAddr("outsider"));
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__NotParticipant.selector, makeAddr("outsider")));
        dispute.submitEvidence(disputeId, keccak256("bad"));
    }

    function test_submitEvidence_revert_afterDeadline() public {
        bytes32 disputeId = _openTestDispute();

        // 超過證據期
        vm.warp(block.timestamp + 3 days);
        vm.prank(provider1);
        vm.expectRevert(Dispute.Dispute__EvidenceDeadlinePassed.selector);
        dispute.submitEvidence(disputeId, keccak256("late"));
    }

    // ── resolveDispute ─────────────────────────

    function test_resolveDispute_fullRefund() public {
        _creditProviderBalance(provider1, 500e6);
        bytes32 disputeId = _openTestDispute();

        uint256 userBalBefore = vault.getUserBalance(user1);

        vm.prank(owner);
        dispute.resolveDispute(disputeId, IDispute.Resolution.FULL_REFUND, 500e6, 0);

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(uint8(info.status), uint8(IDispute.DisputeStatus.RESOLVED));
        assertEq(vault.getUserBalance(user1), userBalBefore + 500e6);
    }

    function test_resolveDispute_refundAndSlash() public {
        // 供應商需要有 Registry 質押 + Vault 餘額
        _registerProvider(provider1, 200e6);
        _creditProviderBalance(provider1, 500e6);

        bytes32 disputeId = _openTestDispute();

        vm.prank(owner);
        dispute.resolveDispute(disputeId, IDispute.Resolution.REFUND_AND_SLASH, 300e6, 50e6);

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(info.refundAmount, 300e6);
        assertEq(info.slashAmount, 50e6);

        // Registry 質押應減少
        assertEq(registry.getProvider(provider1).stakeAmount, 150e6);
    }

    function test_resolveDispute_revert_refundExceedsDisputed() public {
        _creditProviderBalance(provider1, 1000e6);
        bytes32 disputeId = _openTestDispute();

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__RefundExceedsDisputed.selector, 600e6, 500e6));
        dispute.resolveDispute(disputeId, IDispute.Resolution.FULL_REFUND, 600e6, 0);
    }

    function test_resolveDispute_rejected() public {
        _creditProviderBalance(provider1, 500e6);
        bytes32 disputeId = _openTestDispute();

        vm.prank(owner);
        dispute.resolveDispute(disputeId, IDispute.Resolution.NO_REFUND, 0, 0);

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(uint8(info.status), uint8(IDispute.DisputeStatus.REJECTED));
    }

    // ── autoResolve ────────────────────────────

    function test_autoResolve() public {
        _creditProviderBalance(provider1, 500e6);
        bytes32 disputeId = _openTestDispute();

        // 快轉超過證據期
        vm.warp(block.timestamp + 3 days);

        uint256 userBalBefore = vault.getUserBalance(user1);

        // 任何人可呼叫
        vm.prank(makeAddr("anyone"));
        dispute.autoResolve(disputeId);

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(uint8(info.status), uint8(IDispute.DisputeStatus.AUTO_RESOLVED));
        assertEq(vault.getUserBalance(user1), userBalBefore + 500e6);
    }

    function test_autoResolve_revert_providerResponded() public {
        bytes32 disputeId = _openTestDispute();

        // 供應商提交證據
        vm.prank(provider1);
        dispute.submitEvidence(disputeId, keccak256("resp"));

        vm.warp(block.timestamp + 3 days);

        vm.expectRevert(Dispute.Dispute__ProviderHasResponded.selector);
        dispute.autoResolve(disputeId);
    }

    function test_autoResolve_revert_notExpired() public {
        bytes32 disputeId = _openTestDispute();

        vm.expectRevert(Dispute.Dispute__EvidenceDeadlineNotPassed.selector);
        dispute.autoResolve(disputeId);
    }

    // ── setEvidencePeriod ──────────────────────

    function test_setEvidencePeriod() public {
        vm.prank(owner);
        dispute.setEvidencePeriod(3 days);
        assertEq(dispute.getEvidencePeriod(), 3 days);
    }

    function test_setEvidencePeriod_revert_tooShort() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__InvalidEvidencePeriod.selector, 1 hours));
        dispute.setEvidencePeriod(1 hours);
    }

    // ── getMacaroonDispute ─────────────────────

    function test_getMacaroonDispute() public {
        bytes32 macId = keccak256("mac-query");
        vm.prank(user1);
        bytes32 dId = dispute.openDisputeWithDetails(macId, IDispute.DisputeReason.OTHER, keccak256("e"), provider1, 100e6);

        (bool has, bytes32 result) = dispute.getMacaroonDispute(macId);
        assertTrue(has);
        assertEq(result, dId);

        (bool noHas,) = dispute.getMacaroonDispute(keccak256("no-exist"));
        assertFalse(noHas);
    }

    // ── Helpers ─────────────────────────────────

    function _openTestDispute() internal returns (bytes32) {
        vm.prank(user1);
        return dispute.openDisputeWithDetails(
            keccak256(abi.encodePacked("mac", block.timestamp)),
            IDispute.DisputeReason.SERVICE_OFFLINE,
            keccak256("evidence"),
            provider1,
            500e6
        );
    }

    function _creditProviderBalance(address provider, uint256 amount) internal {
        // 透過直接入金模擬供應商已有餘額
        usdc.mint(provider, amount);
        vm.startPrank(provider);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function _registerProvider(address provider, uint256 amount) internal {
        vm.startPrank(provider);
        usdc.approve(address(registry), amount);
        bytes memory pubKey = new bytes(32);
        registry.registerProvider("https://api.test.com", pubKey, "ipfs://test", amount);
        vm.stopPrank();
    }
}
