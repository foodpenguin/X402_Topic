// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Dispute} from "../src/Dispute.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {X402Types} from "../src/lib/X402Types.sol";

contract DisputeTest is TestSetup {
    // ── openDispute (LockAuthorization 雙簽) ────

    function test_openDispute() public {
        // 先讓 provider1 有餘額（模擬已結算款項）
        _creditProviderBalance(provider1, 500e6);

        bytes32 disputeId = _openDisputeFor(keccak256("mac1"), 500e6, 500e6);

        IDispute.DisputeInfo memory info = dispute.getDispute(disputeId);
        assertEq(info.user, user1);
        assertEq(info.provider, provider1);
        assertEq(info.disputedAmount, 500e6);
        assertEq(uint8(info.status), uint8(IDispute.DisputeStatus.EVIDENCE_PERIOD));
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 1);
    }

    function test_openDispute_revert_duplicateMacaroon() public {
        bytes32 macId = keccak256("dup-mac");
        _openDisputeFor(macId, 100e6, 100e6);

        X402Types.LockAuthorization memory auth = _makeLockAuth(macId, 100e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__MacaroonAlreadyDisputed.selector, macId));
        dispute.openDispute(auth, userSig, gwSig, IDispute.DisputeReason.OVERCHARGE, 100e6, keccak256("e"));
    }

    // ── F2 修復：虛構爭議防護 ───────────────────

    function test_openDispute_revert_forgedUserSignature() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("forged"), 500e6);
        // 攻擊者用自己的 key 偽造使用者簽名
        bytes memory forgedSig = _signLockAuth(solver1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        vm.prank(user1);
        vm.expectRevert(Dispute.Dispute__InvalidUserSignature.selector);
        dispute.openDispute(auth, forgedSig, gwSig, IDispute.DisputeReason.OVERCHARGE, 500e6, keccak256("e"));
    }

    function test_openDispute_revert_forgedGatewaySignature() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("no-gw"), 500e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        // 沒有真的 Gateway 附署，用使用者自己的 key 冒充
        bytes memory forgedGwSig = _signLockAuth(user1Pk, auth);

        vm.prank(user1);
        vm.expectRevert(Dispute.Dispute__InvalidGatewaySignature.selector);
        dispute.openDispute(auth, userSig, forgedGwSig, IDispute.DisputeReason.OVERCHARGE, 500e6, keccak256("e"));
    }

    function test_openDispute_revert_notAuthUser() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("not-me"), 500e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        // 第三者持有真簽名也不能代開爭議
        address outsider = makeAddr("outsider");
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__NotAuthUser.selector, outsider, user1));
        dispute.openDispute(auth, userSig, gwSig, IDispute.DisputeReason.OVERCHARGE, 500e6, keccak256("e"));
    }

    function test_openDispute_revert_amountExceedsCap() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("over-cap"), 500e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        // 爭議金額不能超過圈存上限（F2 的損害上界）
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__AmountExceedsCap.selector, 600e6, 500e6));
        dispute.openDispute(auth, userSig, gwSig, IDispute.DisputeReason.OVERCHARGE, 600e6, keccak256("e"));
    }

    function test_openDispute_revert_windowPassed() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("stale"), 500e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        // 超過 Macaroon 到期 + DISPUTE_WINDOW
        vm.warp(auth.expiresAt + dispute.getDisputeWindow() + 1);

        vm.prank(user1);
        vm.expectRevert();
        dispute.openDispute(auth, userSig, gwSig, IDispute.DisputeReason.OVERCHARGE, 500e6, keccak256("e"));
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

    // ── setGatewayAttestationSigner ────────────

    function test_setGatewayAttestationSigner() public {
        address newSigner = makeAddr("newAttestation");
        vm.prank(owner);
        dispute.setGatewayAttestationSigner(newSigner);
        assertEq(dispute.getGatewayAttestationSigner(), newSigner);
    }

    function test_setGatewayAttestationSigner_revert_notOwner() public {
        vm.prank(user1);
        vm.expectRevert();
        dispute.setGatewayAttestationSigner(user1);
    }

    // ── F13: 附署金鑰輪換不得摧毀使用者的求償權 ──

    /// @dev 輪換後，使用者仍須能以**舊金鑰**附署的憑證開啟爭議
    function test_F13_rotatedSigner_oldAttestationStillDisputable() public {
        bytes32 macId = keccak256("pre-rotate-dispute");
        X402Types.LockAuthorization memory auth = _makeLockAuth(macId, 500e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory oldGwSig = _signLockAuth(gatewayPk, auth);

        (address newSigner, ) = makeAddrAndKey("newDisputeSigner");
        vm.prank(owner);
        dispute.setGatewayAttestationSigner(newSigner);

        // 舊附署仍可開爭議 —— 否則輪換金鑰即等同剝奪使用者求償權
        vm.prank(user1);
        bytes32 disputeId = dispute.openDispute(
            auth, userSig, oldGwSig,
            IDispute.DisputeReason.OVERCHARGE, 500e6, keccak256("evidence")
        );
        assertEq(dispute.getDispute(disputeId).disputedAmount, 500e6);
    }

    function test_F13_revokedSigner_disputeRejected() public {
        bytes32 macId = keccak256("revoked-dispute");
        X402Types.LockAuthorization memory auth = _makeLockAuth(macId, 500e6);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory oldGwSig = _signLockAuth(gatewayPk, auth);

        (address newSigner, ) = makeAddrAndKey("newDisputeSigner2");
        vm.startPrank(owner);
        dispute.setGatewayAttestationSigner(newSigner);
        dispute.revokeAttestationSigner(gateway);
        vm.stopPrank();

        vm.prank(user1);
        vm.expectRevert(Dispute.Dispute__InvalidGatewaySignature.selector);
        dispute.openDispute(
            auth, userSig, oldGwSig,
            IDispute.DisputeReason.OVERCHARGE, 500e6, keccak256("evidence")
        );
    }

    function test_F13_cannotRevokeActiveSigner() public {
        vm.prank(owner);
        vm.expectRevert(Dispute.Dispute__CannotRevokeActiveSigner.selector);
        dispute.revokeAttestationSigner(gateway);
    }

    // ── getMacaroonDispute ─────────────────────

    function test_getMacaroonDispute() public {
        bytes32 macId = keccak256("mac-query");
        bytes32 dId = _openDisputeFor(macId, 100e6, 100e6);

        (bool has, bytes32 result) = dispute.getMacaroonDispute(macId);
        assertTrue(has);
        assertEq(result, dId);

        (bool noHas,) = dispute.getMacaroonDispute(keccak256("no-exist"));
        assertFalse(noHas);
    }

    // ── Helpers ─────────────────────────────────

    function _openDisputeFor(bytes32 macaroonId, uint256 maxCap, uint256 disputedAmount)
        internal returns (bytes32)
    {
        X402Types.LockAuthorization memory auth = _makeLockAuth(macaroonId, maxCap);
        bytes memory userSig = _signLockAuth(user1Pk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        vm.prank(user1);
        return dispute.openDispute(
            auth, userSig, gwSig,
            IDispute.DisputeReason.SERVICE_NOT_DELIVERED,
            disputedAmount,
            keccak256("evidence")
        );
    }

    function _openTestDispute() internal returns (bytes32) {
        return _openDisputeFor(keccak256(abi.encodePacked("mac", block.timestamp)), 500e6, 500e6);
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
