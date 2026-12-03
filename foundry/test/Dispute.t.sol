// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Dispute} from "../src/Dispute.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {Vault} from "../src/Vault.sol";
import {Registry} from "../src/Registry.sol";
import {X402Types} from "../src/lib/X402Types.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

/**
 * @title DisputeTest
 * @dev 爭議（規格 v3 §6）
 *
 * 回歸對應：
 *   F20        → test_F20_*           只能對鏈上結算紀錄求償，上限為實付額
 *   CR-VLT-02  → test_F18_providerDrained_*   餘額不足由質押補足，不 revert
 *   CR-REG-01  → test_F18_slashGoesToTreasury
 *   CR-DSP-01  → test_CR_DSP_01_*     裁決類型與金額一致；仲裁逾時可結案
 *   D14        → test_D14_*           雙簽罰沒
 */
contract DisputeTest is TestSetup {
    bytes32 constant M1 = keccak256("m1");
    bytes32 constant EV = keccak256("evidence");

    function setUp() public override {
        super.setUp();
        _register(provider1, 1000e6);
        _deposit(user1, 1000e6);
    }

    function _open(bytes32 macaroonId, uint256 amount) internal returns (bytes32 id) {
        vm.prank(user1);
        id = dispute.openDispute(macaroonId, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, amount, EV);
    }

    /// @dev 供應商把 Vault 餘額全部領走（模擬「先提光再被告」）
    function _drainProvider() internal {
        uint256 bal = vault.getAvailableBalance(provider1);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, provider1, bal, deadline, 77);
        vm.prank(provider1);
        vault.providerWithdraw(bal, deadline, 77, sig);
    }

    // ── 開啟（F20）──────────────────────────────

    function test_openDispute_bindsToSettlementRecord() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);

        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(d.user, user1);
        assertEq(d.provider, provider1);
        assertEq(d.disputedAmount, 30e6);
        assertEq(uint8(d.status), uint8(IDispute.DisputeStatus.EVIDENCE_PERIOD));
        assertEq(d.evidenceDeadline, block.timestamp + EVIDENCE_PERIOD);
        assertEq(d.bond, 3e6);

        (bool has, bytes32 got) = dispute.getMacaroonDispute(M1);
        assertTrue(has);
        assertEq(got, id);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 1);

        // 保證金離開使用者餘額；供應商被保留爭議額
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6, "bond comes from the wallet, not the Vault balance");
        (address payer, uint256 bond) = vault.getBond(id);
        assertEq(payer, user1);
        assertEq(bond, 3e6);
        assertEq(vault.getReservedAmount(provider1), 30e6);
        assertEq(vault.getAvailableBalance(provider1), 10e6);
    }

    function test_F20_unsettledCredential_cannotDispute() public {
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__NotSettled.selector, M1));
        dispute.openDispute(M1, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 30e6, EV);
    }

    function test_F20_amountCappedAtActualPaid() public {
        _settle(M1, 50e6, 10e6); // maxCap 50、實付 10
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__AmountExceedsSettled.selector, 10e6 + 1, 10e6));
        dispute.openDispute(M1, IDispute.DisputeReason.OVERCHARGE, 10e6 + 1, EV);

        _open(M1, 10e6); // 等於實付額可以
    }

    function test_F20_onlySettlementUser() public {
        _settle(M1, 50e6, 40e6);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__NotSettlementUser.selector, provider1, user1));
        dispute.openDispute(M1, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 1e6, EV);
    }

    function test_D3_window72hFromPosting_boundary() public {
        _settle(M1, 50e6, 40e6);
        uint256 postedAt = block.timestamp;

        vm.warp(postedAt + 72 hours + 1);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(
            Dispute.Dispute__DisputeWindowPassed.selector, postedAt, postedAt + 72 hours
        ));
        dispute.openDispute(M1, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 1e6, EV);

        vm.warp(postedAt + 72 hours);
        _open(M1, 1e6);
    }

    function test_openDispute_revert_duplicate() public {
        _settle(M1, 50e6, 40e6);
        _open(M1, 10e6);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__MacaroonAlreadyDisputed.selector, M1));
        dispute.openDispute(M1, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 10e6, EV);
    }

    function test_D2_bondIsMaxOfFloorAndTenPercent() public view {
        assertEq(dispute.computeBond(1), 100_000);
        assertEq(dispute.computeBond(999_999), 100_000);
        assertEq(dispute.computeBond(1_000_000), 100_000);
        assertEq(dispute.computeBond(1_000_009), 100_000);   // 整數除法
        assertEq(dispute.computeBond(1_000_010), 100_001);
        assertEq(dispute.computeBond(50e6), 5e6);
    }

    /// @dev 保證金由錢包支付：錢包沒有足夠 USDC 時不能開爭議，即使 Vault 內有餘額
    function test_D2_openRevertsWhenBondUnaffordable() public {
        _settle(M1, 50e6, 40e6);
        uint256 wallet = usdc.balanceOf(user1);
        vm.prank(user1);
        usdc.transfer(address(0xdead), wallet);
        assertGt(vault.getUserBalance(user1), 3e6);

        vm.prank(user1);
        vm.expectRevert();
        dispute.openDispute(M1, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 30e6, EV);
    }

    /// @dev 回歸（審查發現）：保證金不得動用 Vault 餘額。Vault 餘額可能已被鏈下圈存，
    ///      若保證金從中扣除，使用者可藉開爭議使他人對自己的結算因餘額不足而失敗。
    function test_bond_paidFromWallet_vaultBalanceUntouched() public {
        _settle(M1, 50e6, 40e6);
        uint256 vaultBefore = vault.getUserBalance(user1);
        uint256 walletBefore = usdc.balanceOf(user1);
        uint256 vaultUsdcBefore = usdc.balanceOf(address(vault));

        _open(M1, 30e6);

        assertEq(vault.getUserBalance(user1), vaultBefore);
        assertEq(vault.getAvailableBalance(user1), vaultBefore);
        assertEq(usdc.balanceOf(user1), walletBefore - 3e6);
        assertEq(usdc.balanceOf(address(vault)), vaultUsdcBefore + 3e6, "bond is held by the Vault");
        assertEq(vault.getTotalBondHeld(), 3e6);

        // 之後對該使用者的結算仍可全額入帳
        (uint256 applied,) = _post(_makeItem(_makeLockAuth(keccak256("m2"), vaultBefore), vaultBefore));
        assertEq(applied, 1);
    }

    /// @dev 回歸（審查發現）：無關的供應商對同一 macaroonId 自簽兩份回報，不能佔用真正供應商的罰沒紀錄
    function test_D14_unrelatedSignerCannotBurnPunishment() public {
        (address sybil, uint256 sybilPk) = makeAddrAndKey("sybil-provider");
        usdc.mint(sybil, 1000e6);
        _register(sybil, 100e6);

        X402Types.UsageReport memory a = X402Types.UsageReport({macaroonId: M1, actualAmount: 1, reportedAt: 1});
        X402Types.UsageReport memory b = X402Types.UsageReport({macaroonId: M1, actualAmount: 2, reportedAt: 1});
        dispute.slashEquivocation(a, _signUsageReport(sybilPk, a), b, _signUsageReport(sybilPk, b));
        assertTrue(dispute.isEquivocationPunished(M1, sybil));
        assertFalse(dispute.isEquivocationPunished(M1, provider1));

        // 真正的供應商雙簽仍可被罰
        X402Types.UsageReport memory x = X402Types.UsageReport({macaroonId: M1, actualAmount: 10e6, reportedAt: 5});
        X402Types.UsageReport memory y = X402Types.UsageReport({macaroonId: M1, actualAmount: 20e6, reportedAt: 5});
        uint256 stakeBefore = registry.getProvider(provider1).stakeAmount;
        dispute.slashEquivocation(x, _signUsageReport(provider1Pk, x), y, _signUsageReport(provider1Pk, y));
        assertEq(registry.getProvider(provider1).stakeAmount, stakeBefore - stakeBefore / 10);
        assertTrue(dispute.isEquivocationPunished(M1, provider1));
    }

    // ── 證據 ────────────────────────────────────

    function test_submitEvidence() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(provider1);
        dispute.submitEvidence(id, keccak256("p"));
        assertEq(dispute.getDispute(id).providerEvidenceHash, keccak256("p"));
    }

    function test_submitEvidence_revert_notParticipant() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__NotParticipant.selector, relayer));
        dispute.submitEvidence(id, keccak256("x"));
    }

    function test_submitEvidence_revert_afterDeadline() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        vm.prank(provider1);
        vm.expectRevert(Dispute.Dispute__EvidenceDeadlinePassed.selector);
        dispute.submitEvidence(id, keccak256("p"));
    }

    // ── 裁決 ────────────────────────────────────

    function test_resolve_fullRefund_bondReturned() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);

        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 30e6, 0);

        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(uint8(d.status), uint8(IDispute.DisputeStatus.RESOLVED));
        assertEq(d.paidFromBalance, 30e6);
        assertEq(d.paidFromStake, 0);
        assertEq(d.unpaid, 0);
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6 + 30e6 + 3e6);   // 保證金退回、退款入帳
        assertEq(vault.getUserBalance(provider1), 10e6);
        assertEq(vault.getReservedAmount(provider1), 0);
        assertEq(vault.getTotalBondHeld(), 0);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 0);
    }

    function test_resolve_partialRefund() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.PARTIAL_REFUND, 12e6, 0);
        assertEq(vault.getUserBalance(provider1), 28e6);
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6 + 12e6 + 3e6);
    }

    function test_resolve_rejected_bondForfeitedToProvider() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.NO_REFUND, 0, 0);

        assertEq(uint8(dispute.getDispute(id).status), uint8(IDispute.DisputeStatus.REJECTED));
        assertEq(vault.getUserBalance(provider1), 40e6 + 3e6);
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6);
    }

    function test_CR_DSP_01_resolutionMustMatchAmounts() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.startPrank(owner);

        // 駁回不得附退款或罰沒
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.NO_REFUND, 30e6, 0);
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.NO_REFUND, 0, 1e6);
        // 全額退款必須等於爭議額
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 29e6, 0);
        // 部分退款必須介於 0 與爭議額之間
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.PARTIAL_REFUND, 30e6, 0);
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.PARTIAL_REFUND, 0, 0);
        // 超過爭議額
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 31e6, 1e6);
        // 罰沒類型必須真的有罰沒
        vm.expectRevert(Dispute.Dispute__InvalidResolution.selector);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 30e6, 0);
        vm.stopPrank();
    }

    function test_resolve_revert_notOwner() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(OwnableUpgradeable.OwnableUnauthorizedAccount.selector, user1));
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 30e6, 0);
    }

    function test_resolve_revert_alreadyClosed() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.startPrank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.NO_REFUND, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__InvalidStatus.selector, IDispute.DisputeStatus.REJECTED));
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 30e6, 0);
        vm.stopPrank();
    }

    /// @dev CR-REG-01：罰沒款進 Vault 國庫，不滯留 Registry
    function test_F18_slashGoesToTreasury() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);

        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 30e6, 200e6);

        assertEq(registry.getProvider(provider1).stakeAmount, 800e6);
        assertEq(usdc.balanceOf(address(registry)), 800e6, "registry holds exactly the remaining stake");
        assertEq(vault.getTreasuryBalance(), 200e6);
        assertEq(dispute.getDispute(id).slashAmount, 200e6);
    }

    // ── F18-1：賠付來源 ─────────────────────────

    /// @dev CR-VLT-02：供應商先提光餘額，退款由質押補足，爭議照常結案
    function test_F18_providerDrained_compensatedFromStake() public {
        _settle(M1, 50e6, 40e6);
        _drainProvider();
        // 提光後才被告：保留額大於餘額也能開
        bytes32 id = _open(M1, 30e6);

        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(id); // 任何人可呼叫

        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(uint8(d.status), uint8(IDispute.DisputeStatus.AUTO_RESOLVED));
        assertEq(d.paidFromBalance, 0);
        assertEq(d.paidFromStake, 30e6);
        assertEq(d.unpaid, 0);
        assertEq(registry.getProvider(provider1).stakeAmount, 970e6);
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6 + 30e6 + 3e6);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 0, "provider is not stuck");
    }

    function test_F18_partialBalance_thenStake() public {
        _settle(M1, 50e6, 40e6);
        // 供應商領走 30，只剩 10
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, provider1, 30e6, deadline, 5);
        vm.prank(provider1);
        vault.providerWithdraw(30e6, deadline, 5, sig);

        bytes32 id = _open(M1, 40e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 40e6, 0);

        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(d.paidFromBalance, 10e6);
        assertEq(d.paidFromStake, 30e6);
        assertEq(d.unpaid, 0);
    }

    /// @dev 餘額與質押都不足：記錄 unpaid，不 revert
    function test_F18_stakeAlsoInsufficient_recordsUnpaid() public {
        // 另一個只質押最低額的供應商
        (address p2, uint256 p2Pk) = makeAddrAndKey("smallProvider");
        usdc.mint(p2, MIN_STAKE);
        _register(p2, MIN_STAKE);

        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 500e6);
        auth.provider = p2;
        X402Types.SettlementItem memory item = _makeItem(auth, 300e6);
        item.providerSig = _signUsageReport(p2Pk, item.report);
        _post(item);

        // p2 把 300 全部領走
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, p2, 300e6, deadline, 1);
        vm.prank(p2);
        vault.providerWithdraw(300e6, deadline, 1, sig);

        bytes32 id = _open(M1, 300e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(id);

        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(d.paidFromBalance, 0);
        assertEq(d.paidFromStake, MIN_STAKE);
        assertEq(d.unpaid, 300e6 - MIN_STAKE);
        assertEq(registry.getProvider(p2).stakeAmount, 0);
        assertFalse(registry.isProviderActive(p2), "understaked provider is delisted");
    }

    // ── 逾時結案（D1、D5）───────────────────────

    function test_autoResolve_fullRefund() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        vm.prank(relayer);
        dispute.autoResolve(id);
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6 + 30e6 + 3e6);
        assertEq(vault.getUserBalance(provider1), 10e6);
    }

    function test_autoResolve_revert_beforeDeadline() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.expectRevert(Dispute.Dispute__EvidenceDeadlineNotPassed.selector);
        dispute.autoResolve(id);
    }

    function test_autoResolve_revert_providerResponded() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(provider1);
        dispute.submitEvidence(id, keccak256("p"));
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        vm.expectRevert(Dispute.Dispute__ProviderHasResponded.selector);
        dispute.autoResolve(id);
    }

    /// @dev CR-DSP-01：仲裁者缺席不會讓爭議永久卡住
    function test_D1_arbitratorAbsent_timeoutClosesWithoutRefund() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.prank(provider1);
        dispute.submitEvidence(id, keccak256("p"));

        uint256 deadline = dispute.getDispute(id).evidenceDeadline + 7 days;
        vm.warp(deadline);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__ArbitrationPeriodNotPassed.selector, deadline));
        dispute.resolveByTimeout(id);

        vm.warp(deadline + 1);
        vm.prank(relayer);
        dispute.resolveByTimeout(id);

        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(uint8(d.status), uint8(IDispute.DisputeStatus.TIMED_OUT));
        assertEq(d.refundAmount, 0);
        assertEq(vault.getUserBalance(user1), 1000e6 - 40e6 + 3e6, "bond returned to the Vault balance, no refund");
        assertEq(vault.getUserBalance(provider1), 40e6);
        assertEq(vault.getReservedAmount(provider1), 0);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 0);
    }

    function test_resolveByTimeout_revert_providerSilent() public {
        _settle(M1, 50e6, 40e6);
        bytes32 id = _open(M1, 30e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 8 days);
        vm.expectRevert(Dispute.Dispute__ProviderHasNotResponded.selector);
        dispute.resolveByTimeout(id);
    }

    // ── F18-3：只保留爭議金額 ────────────────────

    function test_F18_reserveBlocksOnlyDisputedAmount() public {
        _settle(M1, 50e6, 40e6);
        _open(M1, 30e6);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory tooMuch = _signWithdrawProof(gatewayPk, provider1, 11e6, deadline, 1);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 10e6, 11e6));
        vault.providerWithdraw(11e6, deadline, 1, tooMuch);

        bytes memory ok = _signWithdrawProof(gatewayPk, provider1, 10e6, deadline, 2);
        vm.prank(provider1);
        vault.providerWithdraw(10e6, deadline, 2, ok);
        assertEq(vault.getUserBalance(provider1), 30e6);
    }

    function test_F18_multipleDisputes_reservesAccumulate() public {
        _settle(M1, 50e6, 40e6);
        _settle(keccak256("m2"), 50e6, 20e6);
        bytes32 id1 = _open(M1, 30e6);
        _open(keccak256("m2"), 20e6);
        assertEq(vault.getReservedAmount(provider1), 50e6);
        assertEq(vault.getAvailableBalance(provider1), 10e6);

        vm.prank(owner);
        dispute.resolveDispute(id1, IDispute.Resolution.NO_REFUND, 0, 0);
        assertEq(vault.getReservedAmount(provider1), 20e6);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 1);
    }

    // ── D14：雙簽 ───────────────────────────────

    function _report(bytes32 id, uint256 amount, uint256 at) internal pure returns (X402Types.UsageReport memory) {
        return X402Types.UsageReport({macaroonId: id, actualAmount: amount, reportedAt: at});
    }

    /// @dev 供應商回報 10 給 Gateway，卻在寬限期後以另一份簽名自行送鏈 50
    function test_D14_equivocation_slashAndCompensate() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.UsageReport memory low = _report(M1, 10e6, block.timestamp);
        bytes memory lowSig = _signUsageReport(provider1Pk, low);

        X402Types.SettlementItem memory item = _makeItem(auth, 50e6);
        item.settlementAttestation = "";
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        vm.prank(provider1);
        vault.postSettlement(_one(item));
        assertEq(vault.getUserBalance(user1), 950e6);

        vm.prank(relayer); // 任何人可舉證
        dispute.slashEquivocation(low, lowSig, item.report, item.providerSig);

        // 補償差額 40、罰沒質押 10%
        assertEq(vault.getUserBalance(user1), 990e6);
        assertEq(vault.getUserBalance(provider1), 10e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6);
        assertEq(vault.getTreasuryBalance(), 100e6);
        assertEq(dispute.getCompensated(M1), 40e6);
        assertTrue(dispute.isEquivocationPunished(M1, provider1));

        // 重複舉證不再罰、也不重複補償（不 revert：只更新已證明的較低金額）
        dispute.slashEquivocation(low, lowSig, item.report, item.providerSig);
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6);
        assertEq(dispute.getCompensated(M1), 40e6);
        assertEq(vault.getUserBalance(user1), 990e6);

        // 補償後可爭議額只剩實付 50 − 已補償 40
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__AmountExceedsSettled.selector, 11e6, 10e6));
        dispute.openDispute(M1, IDispute.DisputeReason.OVERCHARGE, 11e6, EV);
    }

    /// @dev 金額相同、時間不同是合法重試，不是雙簽
    function test_D14_sameAmountRetry_notEquivocation() public {
        X402Types.UsageReport memory a = _report(M1, 10e6, 1000);
        X402Types.UsageReport memory b = _report(M1, 10e6, 2000);
        bytes memory sigA = _signUsageReport(provider1Pk, a);
        bytes memory sigB = _signUsageReport(provider1Pk, b);
        vm.expectRevert(Dispute.Dispute__ReportsNotConflicting.selector);
        dispute.slashEquivocation(a, sigA, b, sigB);
    }

    function test_D14_differentSigners_revert() public {
        X402Types.UsageReport memory a = _report(M1, 10e6, 1000);
        X402Types.UsageReport memory b = _report(M1, 20e6, 1000);
        bytes memory sigA = _signUsageReport(provider1Pk, a);
        bytes memory sigB = _signUsageReport(user1Pk, b);
        vm.expectRevert(Dispute.Dispute__SignerMismatch.selector);
        dispute.slashEquivocation(a, sigA, b, sigB);
    }

    /// @dev CP-5：未註冊的簽署者不會被罰（沒有質押），但仍記下已證明的較低金額
    function test_D14_unregisteredSigner_recordedWithoutSlash() public {
        X402Types.UsageReport memory a = _report(M1, 10e6, 1000);
        X402Types.UsageReport memory b = _report(M1, 20e6, 1000);
        bytes memory sigA = _signUsageReport(user1Pk, a);
        bytes memory sigB = _signUsageReport(user1Pk, b);
        dispute.slashEquivocation(a, sigA, b, sigB);
        assertFalse(dispute.isEquivocationPunished(M1, user1));
        (bool proven, uint256 lower) = dispute.getProvenLowerAmount(M1, user1);
        assertTrue(proven);
        assertEq(lower, 10e6);
    }

    /// @dev 尚未上鏈結算的雙簽：只罰沒，沒有可補償的金額
    function test_D14_equivocationWithoutSettlement_slashOnly() public {
        X402Types.UsageReport memory a = _report(M1, 10e6, 1000);
        X402Types.UsageReport memory b = _report(M1, 20e6, 1000);
        bytes memory sigA = _signUsageReport(provider1Pk, a);
        bytes memory sigB = _signUsageReport(provider1Pk, b);
        dispute.slashEquivocation(a, sigA, b, sigB);
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6);
        assertEq(dispute.getCompensated(M1), 0);
    }

    // ── 設定 ────────────────────────────────────

    function test_setEvidencePeriod() public {
        vm.prank(owner);
        dispute.setEvidencePeriod(3 days);
        assertEq(dispute.getEvidencePeriod(), 3 days);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__InvalidEvidencePeriod.selector, 1 hours));
        dispute.setEvidencePeriod(1 hours);
    }

    function test_constants() public view {
        assertEq(dispute.getDisputeWindow(), 72 hours);
        assertEq(dispute.getArbitrationPeriod(), 7 days);
    }

    // ── FIX_PLAN C-3／C-4／CP-5：罰沒與補償分開 ─────────────────

    /// @dev 階段二：供應商不經 Gateway 自行送鏈（不需要結算附署）
    function _selfSettle(X402Types.LockAuthorization memory auth, uint256 amount) internal returns (X402Types.SettlementItem memory item) {
        item = _makeItem(auth, amount);
        item.settlementAttestation = "";
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        vm.prank(provider1);
        (uint256 applied,) = vault.postSettlement(_one(item));
        assertEq(applied, 1);
    }

    /// @dev C-3：憑證還沒上鏈就被舉證（罰沒、補償 0）→ 供應商之後自行送出高的金額 → 使用者仍可領取補償。
    ///      修正前：第一次舉證就把（憑證、供應商）標為已處理，之後再舉證 revert AlreadyPunished，補償永遠拿不到。
    function test_C3_slashBeforeSettlement_thenClaimCompensation() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        X402Types.UsageReport memory high = _report(M1, 10e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), high, _signUsageReport(provider1Pk, high));
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6, "slashed once");
        assertEq(dispute.getCompensated(M1), 0, "nothing settled yet");

        // 供應商在階段二以 10 自行送鏈
        X402Types.SettlementItem memory item = _makeItem(auth, 10e6);
        item.report = high;
        item.providerSig = _signUsageReport(provider1Pk, high);
        item.settlementAttestation = "";
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        vm.prank(provider1);
        vault.postSettlement(_one(item));

        assertEq(dispute.owedEquivocationCompensation(M1), 9e6);
        uint256 before = vault.getUserBalance(user1);
        vm.prank(relayer);
        assertEq(dispute.claimEquivocationCompensation(M1), 9e6);
        assertEq(vault.getUserBalance(user1) - before, 9e6);
        // 重複領取不會重複付款
        assertEq(dispute.claimEquivocationCompensation(M1), 0);
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6, "not slashed again");
    }

    function _equivocateAfter(X402Types.SettlementItem memory item, uint256 lowAmount) internal {
        X402Types.UsageReport memory low = _report(M1, lowAmount, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
    }

    /// @dev C-4：爭議以仲裁逾時結案、沒有退款 → 之後的雙簽補償照付。
    ///      修正前：只要曾有爭議，補償永遠為 0。
    function test_C4_disputeTimedOutWithoutRefund_thenCompensated() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), 10e6);
        bytes32 id = _open(M1, 10e6);
        vm.prank(provider1);
        dispute.submitEvidence(id, keccak256("provider evidence"));
        vm.warp(block.timestamp + EVIDENCE_PERIOD + dispute.ARBITRATION_PERIOD() + 1);
        dispute.resolveByTimeout(id);
        assertEq(dispute.getDisputeRefunded(M1), 0);

        _equivocateAfter(item, 1e6); // 結案後才找到另一份 1 USDC 的回報
        assertEq(dispute.getCompensated(M1), 9e6, "paid during the slash call");
    }

    /// @dev C-4：爭議部分退款 5 → 雙簽補償只補 10 − 1 − 5 = 4
    function test_C4_partialRefund_thenCompensationNetOfRefund() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), 10e6);
        bytes32 id = _open(M1, 10e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.PARTIAL_REFUND, 5e6, 0);
        assertEq(dispute.getDisputeRefunded(M1), 5e6);
        _equivocateAfter(item, 1e6);
        assertEq(dispute.getCompensated(M1), 4e6);
    }

    /// @dev 爭議全額退款後：補償為 0（使用者取回的總額不超過結算額）
    function test_C4_fullRefund_thenNoCompensation() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), 10e6);
        bytes32 id = _open(M1, 10e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(id);
        _equivocateAfter(item, 1e6);
        assertEq(dispute.getCompensated(M1), 0);
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
    }

    /// @dev 爭議進行中舉證：罰沒照常完成、補償延後；爭議結案時一併支付（審計 20261203 第 5 項）
    function test_C4_equivocationDuringActiveDispute_slashNowCompensateAtClose() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), 10e6);
        bytes32 id = _open(M1, 2e6);
        _equivocateAfter(item, 1e6);
        // 罰沒以「質押 − 尚未付清的應補 9」計算：(1000 − 9) × 10% = 99.1
        assertEq(registry.getProvider(provider1).stakeAmount, 900.9e6, "slashed even while the dispute is open");
        assertEq(dispute.getCompensated(M1), 0, "compensation deferred");
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__DisputeActive.selector, id));
        dispute.claimEquivocationCompensation(M1);

        uint256 before = vault.getUserBalance(user1);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 2e6, 0);
        // 結案時：爭議退款 2，加上雙簽補償 10 − 1 − 2 = 7（另退還保證金）
        assertEq(dispute.getCompensated(M1), 7e6, "paid at close");
        assertEq(vault.getUserBalance(user1) - before, 2e6 + 7e6 + dispute.getDispute(id).bond);
        assertEq(dispute.claimEquivocationCompensation(M1), 0);
        // 總額：爭議 2 + 補償 7 = 9 ≤ 結算 10
    }

    /// @dev CP-5：已解質押的供應商雙簽：不罰沒（沒有質押），補償改由其 Vault 餘額支付
    function test_CP5_unregisteredProvider_compensatedFromVaultBalance() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), 10e6);
        // 供應商解質押（冷卻期與最後結算的爭議窗口都過了）
        vm.prank(provider1);
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days + dispute.DISPUTE_WINDOW() + 1);
        vm.prank(provider1);
        registry.completeUnstake();
        assertFalse(registry.isRegistered(provider1));

        uint256 before = vault.getUserBalance(user1);
        _equivocateAfter(item, 1e6);
        assertFalse(dispute.isEquivocationPunished(M1, provider1));
        assertEq(vault.getUserBalance(user1) - before, 9e6, "paid from the provider's Vault balance");
    }

    /// @dev 不變量：任何順序下，爭議退款加雙簽補償不超過結算額
    function testFuzz_disputeRefundPlusCompensationBounded(uint64 settledSeed, uint64 lowSeed, uint64 refundSeed, bool disputeFirst) public {
        uint256 settled = bound(uint256(settledSeed), 2, 40e6);
        uint256 lowAmt = bound(uint256(lowSeed), 0, settled - 1);
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), settled);
        uint256 userBefore = vault.getUserBalance(user1);
        uint256 refund = bound(uint256(refundSeed), 1, settled);
        if (disputeFirst) {
            bytes32 id = _open(M1, refund);
            vm.prank(owner);
            dispute.resolveDispute(id, refund == refund ? IDispute.Resolution.FULL_REFUND : IDispute.Resolution.PARTIAL_REFUND, refund, 0);
            _equivocateAfter(item, lowAmt);
        } else {
            _equivocateAfter(item, lowAmt);
            uint256 left = settled - dispute.getCompensated(M1);
            if (left > 0) {
                bytes32 id = _open(M1, refund > left ? left : refund);
                vm.prank(owner);
                uint256 r = refund > left ? left : refund;
                dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, r, 0);
            }
        }
        dispute.claimEquivocationCompensation(M1);
        uint256 received = vault.getUserBalance(user1) - userBefore;
        // 退還的保證金另計：扣掉後，使用者取回的不超過結算額
        assertLe(received - _bondReturned(), settled);
        assertLe(dispute.getCompensated(M1), settled - lowAmt);
    }

    function _bondReturned() internal view returns (uint256) {
        (bool has, bytes32 id) = dispute.getMacaroonDispute(M1);
        if (!has) return 0;
        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        return d.status == IDispute.DisputeStatus.REJECTED ? 0 : d.bond;
    }

    // ── FIX_PLAN C-6：退款加罰沒的裁決不再整筆 revert ─────────────

    /// @dev 修正前：補償先動用質押，罰沒上限以扣減後的質押計算，罰沒額大時整筆 revert
    function test_C6_refundFromStakeThenSlash_cappedNotReverted() public {
        _settle(M1, 50e6, 40e6);
        _drainProvider();
        bytes32 id = _open(M1, 40e6);
        // 質押 1000、上限 50%；退款 40 全部由質押支付後剩 960，罰沒上限 480
        (uint256 fromBal, uint256 fromStake, uint256 unpaid, uint256 slashApplied) = dispute.previewResolution(id, 40e6, 600e6);
        assertEq(fromBal, 0);
        assertEq(fromStake, 40e6);
        assertEq(unpaid, 0);
        assertEq(slashApplied, 480e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 40e6, 600e6);
        assertEq(dispute.getDispute(id).slashAmount, 480e6, "the applied slash is recorded");
        assertEq(registry.getProvider(provider1).stakeAmount, 960e6 - 480e6);
    }

    /// @dev 質押被補償用光：裁決照常完成，罰沒 0
    function test_C6_stakeExhausted_resolutionSucceedsWithZeroSlash() public {
        _settle(M1, 50e6, 40e6);
        _drainProvider();
        // 把質押降到低於退款額（每次罰沒上限 50%）
        while (registry.getProvider(provider1).stakeAmount >= 40e6) {
            uint256 half = registry.getProvider(provider1).stakeAmount / 2;
            vm.prank(address(dispute));
            registry.slash(provider1, half, EV, bytes32(0));
        }
        uint256 stake = registry.getProvider(provider1).stakeAmount;
        assertTrue(registry.isRegistered(provider1));
        bytes32 id = _open(M1, 40e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 40e6, 10e6);
        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(d.paidFromStake, stake);
        assertEq(d.slashAmount, 0);
        assertEq(d.unpaid, 40e6 - stake);
    }

    /// @dev 審查發現（先罰沒後補償）：供應商已提光 Vault 餘額時，補償由質押支付，必須先於罰沒。
    ///      修正前：先罰質押的 10% 進國庫，使用者只拿到 900（應補 999），剩下 99 沒有擔保。
    ///      審計 20261203 第 1 項之後：質押支付的部分延後到最後一筆結算的爭議窗口過後；罰沒先扣掉尚未付清的應補再計算。
    function test_review_compensationBeforeSlash_userPaidFirst() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 1000e6), 1000e6);
        _drainProvider();
        assertEq(vault.getUserBalance(provider1), 0);

        uint256 treasuryBefore = vault.getTreasuryBalance();
        uint256 userBefore = vault.getUserBalance(user1);
        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);

        assertEq(vault.getUserBalance(user1), userBefore, "stake part deferred: dispute window still open");
        assertEq(dispute.owedEquivocationCompensation(M1), 999e6);
        // 罰沒以「質押 1000 − 尚未付清的應補 999」= 1 USDC 計算：10%
        assertEq(vault.getTreasuryBalance() - treasuryBefore, 0.1e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 999.9e6);

        // 爭議窗口過後領取：質押足以全額補償
        vm.warp(vault.getLastSettledAt(provider1) + dispute.DISPUTE_WINDOW());
        assertEq(dispute.claimEquivocationCompensation(M1), 0, "at the window edge: still deferred");
        vm.warp(block.timestamp + 1);
        assertEq(dispute.claimEquivocationCompensation(M1), 999e6);
        assertEq(vault.getUserBalance(user1) - userBefore, 999e6, "user fully compensated before the treasury");
        assertEq(registry.getProvider(provider1).stakeAmount, 0.9e6);
    }

    /// @dev 審計 20261203 第 1 項：質押補償延後的條件與解除質押的爭議條件相同，但解除質押另需 7 天冷卻，
    ///      冷卻開始後誠實的 Gateway 不再簽發新憑證，所以質押補償可領取的時間早於可解除質押。
    function test_audit1_deferredStakeCompensation_claimableBeforeUnstake() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 1000e6), 100e6);
        _drainProvider();
        vm.prank(provider1);
        registry.initiateUnstake();
        uint256 cooldownEnd = registry.getProvider(provider1).cooldownEnd;

        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
        assertEq(dispute.owedEquivocationCompensation(M1), 99e6, "stake part deferred");

        uint256 opensAt = vault.getLastSettledAt(provider1) + dispute.DISPUTE_WINDOW() + 1;
        assertLt(opensAt, cooldownEnd, "claim opens before unstake can complete");
        vm.warp(opensAt);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__CooldownNotFinished.selector, cooldownEnd));
        registry.completeUnstake();

        uint256 before = vault.getUserBalance(user1);
        assertEq(dispute.claimEquivocationCompensation(M1), 99e6);
        assertEq(vault.getUserBalance(user1) - before, 99e6);
    }

    /// @dev 審計 20261203 第 1 項：冷卻期已過時（例如 Gateway 被入侵、冷卻開始後仍附署了新憑證），
    ///      延後中的質押補償會擋住解除質押，供應商無法在同一個區塊搶先取回質押
    function test_audit1_pendingStakeCompensation_blocksUnstake() public {
        vm.prank(provider1);
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days + 1); // 冷卻已過
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 1000e6), 100e6);
        _drainProvider();

        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
        assertTrue(dispute.isStakeCompensationDeferred(M1));
        assertEq(dispute.getDeferredStakeCompensationCount(provider1), 1);

        vm.warp(vault.getLastSettledAt(provider1) + dispute.DISPUTE_WINDOW() + 1);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__PendingCompensation.selector, 1));
        registry.completeUnstake();

        // 任何人（包括供應商自己）領取後才能解除質押
        vm.prank(provider1);
        assertEq(dispute.claimEquivocationCompensation(M1), 99e6);
        assertFalse(dispute.isStakeCompensationDeferred(M1));
        assertEq(dispute.getDeferredStakeCompensationCount(provider1), 0);
        vm.prank(provider1);
        registry.completeUnstake();
        assertFalse(registry.isRegistered(provider1));
    }

    /// @dev previewResolution 模擬結案時一併支付的雙簽補償：預覽的罰沒額與實際相同
    function test_previewResolution_includesCloseCompensation() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 500e6), 400e6);
        _drainProvider();
        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
        bytes32 id = _open(M1, 2e6); // 應補 400 − 1 = 399 延後中
        vm.warp(vault.getLastSettledAt(provider1) + dispute.DISPUTE_WINDOW() + 1); // 質押條件只差這筆爭議

        (uint256 fromBal, uint256 fromStake, uint256 unpaid, uint256 slashApplied) = dispute.previewResolution(id, 2e6, 600e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 2e6, 600e6);
        IDispute.DisputeInfo memory d = dispute.getDispute(id);
        assertEq(dispute.getCompensated(M1), 400e6 - 1e6 - 2e6, "compensation paid from stake at close");
        assertEq(d.paidFromBalance, fromBal);
        assertEq(d.paidFromStake, fromStake);
        assertEq(d.unpaid, unpaid);
        assertEq(d.slashAmount, slashApplied, "preview matches the applied slash");
    }

    /// @dev 延後的補償在爭議結案全額退款後應補變 0：清除延後標記，不會永久擋住解除質押
    function test_audit1_deferredFlagClearedWhenOwedBecomesZero() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 50e6), 10e6);
        _drainProvider();
        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
        assertEq(dispute.getDeferredStakeCompensationCount(provider1), 1);

        bytes32 id = _open(M1, 9e6);
        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 9e6, 0); // 退 9：應補 10 − 1 − 9 = 0
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
        assertEq(dispute.getDeferredStakeCompensationCount(provider1), 0);
    }

    /// @dev 審計 20261203 第 1 項：供應商有其他進行中的爭議時，質押不支付雙簽補償；餘額部分照付
    function test_audit1_activeDisputeBlocksStakeCompensation_balancePaid() public {
        X402Types.SettlementItem memory item = _selfSettle(_makeLockAuth(M1, 1000e6), 100e6);
        _drainProvider();
        _settle(keccak256("m2"), 50e6, 30e6); // 供應商可用餘額 30
        bytes32 other = _open(keccak256("m2"), 30e6); // 保留 30：可用餘額變 0
        vm.warp(block.timestamp + dispute.DISPUTE_WINDOW() + 1);

        X402Types.UsageReport memory low = _report(M1, 1e6, block.timestamp);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
        assertEq(dispute.getCompensated(M1), 0, "reserved balance and stake are both untouched");
        assertEq(vault.getUserBalance(provider1), 30e6, "the other dispute's reserve is intact");

        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(other); // 爭議結案：退款 30 用掉保留額；之後沒有進行中的爭議
        assertEq(dispute.claimEquivocationCompensation(M1), 99e6, "stake pays once no dispute is active");
    }
}
