// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {IExitManager} from "../src/interface/IExitManager.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {Vault} from "../src/Vault.sol";
import {X402Types} from "../src/lib/X402Types.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/**
 * @title ExitManagerTest
 * @dev 鏈上退出路徑（規格 v3 §3）
 *
 * 回歸對應：
 *   F19／I5    → test_F19_*          Exit 不能帶走應付款；結算期限早於可領取時間
 *   CR-VLT-04  → test_D16_*          暫停時結算與 Exit 都可用，且應付款不被帶走
 *   CR-SIG-01  → test_CR_SIG_01_*    64-byte 簽名在鏈上被拒
 *   F18-3      → test_F18_*          供應商有爭議時只保留爭議額
 */
contract ExitManagerTest is TestSetup {
    uint256 constant EXIT_WINDOW = 3600 + CHALLENGE_PERIOD;

    function setUp() public override {
        super.setUp();
        _deposit(user1, 100e6);
    }

    function _challengeOne(X402Types.LockAuthorization memory auth, bytes memory uSig, bytes memory gSig) internal {
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = auth;
        bytes[] memory us = new bytes[](1);
        bytes[] memory gs = new bytes[](1);
        us[0] = uSig;
        gs[0] = gSig;
        exitManager.challenge(user1, auths, us, gs);
    }

    function _challenge(X402Types.LockAuthorization memory auth) internal {
        _challengeOne(auth, _signLockAuth(user1Pk, auth), _signLockAuth(gatewayPk, auth));
    }

    /// @dev 可用於挑戰的圈存：到期時間等於 Exit 的可領取時間，因此領取當下債務仍可能未結算。
    ///      （正常 TTL ≤ 1 小時的憑證只有在發起 Exit 很久之後才簽發時才會如此。）
    function _liveAuth(bytes32 id, uint256 cap, uint256 claimableAt)
        internal
        view
        returns (X402Types.LockAuthorization memory auth)
    {
        auth = _makeLockAuth(id, cap);
        auth.expiresAt = claimableAt;
    }

    function _liveAuth(bytes32 id, uint256 cap) internal view returns (X402Types.LockAuthorization memory) {
        return _liveAuth(id, cap, exitManager.getExit(user1).claimableAt);
    }

    // ── 基本流程 ────────────────────────────────

    function test_requestExit() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        IExitManager.ExitRequest memory r = exitManager.getExit(user1);
        assertEq(r.amount, 100e6);
        assertEq(r.claimable, 100e6);
        assertEq(r.claimableAt, block.timestamp + EXIT_WINDOW);
        assertEq(uint8(r.status), uint8(IExitManager.ExitStatus.ACTIVE));
        assertEq(exitManager.getExitWindow(), 48 hours);
    }

    function test_requestExit_revert_alreadyActive() public {
        vm.startPrank(user1);
        exitManager.requestExit(10e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__ExitAlreadyActive.selector, user1));
        exitManager.requestExit(10e6);
        vm.stopPrank();
    }

    /// @dev Gateway 完全失聯：使用者仍能全額取回
    function test_gatewayDead_userRecoversFunds() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        vm.warp(block.timestamp + EXIT_WINDOW);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1), before + 100e6);
        assertEq(vault.getUserBalance(user1), 0);
    }

    function test_finalizeExit_revert_beforeWindow() public {
        vm.startPrank(user1);
        exitManager.requestExit(100e6);
        vm.warp(block.timestamp + EXIT_WINDOW - 1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__ChallengePeriodNotPassed.selector, block.timestamp + 1));
        exitManager.finalizeExit();
        vm.stopPrank();
    }

    function test_finalizeExit_revert_doubleFinalize() public {
        vm.startPrank(user1);
        exitManager.requestExit(60e6);
        vm.warp(block.timestamp + EXIT_WINDOW);
        exitManager.finalizeExit();
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NoActiveExit.selector, user1));
        exitManager.finalizeExit();
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 40e6);
    }

    function test_cancelExit() public {
        vm.startPrank(user1);
        exitManager.requestExit(10e6);
        exitManager.cancelExit();
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NoActiveExit.selector, user1));
        exitManager.cancelExit();
        vm.stopPrank();
        assertEq(uint8(exitManager.getExit(user1).status), uint8(IExitManager.ExitStatus.CANCELLED));
    }

    // ── 挑戰 ────────────────────────────────────

    function test_challenge_reducesClaimable() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        _challenge(_liveAuth(keccak256("m1"), 40e6));
        assertEq(exitManager.getExit(user1).claimable, 60e6);
    }

    function test_challenge_clampsToZero_andIdempotentPerMacaroon() public {
        vm.prank(user1);
        exitManager.requestExit(30e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6);
        _challenge(auth);
        assertEq(exitManager.getExit(user1).claimable, 0);

        // 重複挑戰同一憑證不再扣（同一時間重新發起，claimableAt 相同）
        vm.prank(user1);
        exitManager.cancelExit();
        vm.prank(user1);
        exitManager.requestExit(100e6);
        _challenge(auth);
        _challenge(auth);
        assertEq(exitManager.getExit(user1).claimable, 60e6);
    }

    function test_challenge_revert_forgedUserSignature() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidUserSignature.selector, auth.macaroonId));
        _challengeOne(auth, _signLockAuth(gatewayPk, auth), _signLockAuth(gatewayPk, auth));
    }

    function test_challenge_revert_missingAttestation() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidGatewaySignature.selector, auth.macaroonId));
        _challengeOne(auth, _signLockAuth(user1Pk, auth), _signLockAuth(user1Pk, auth));
    }

    function test_challenge_revert_otherUsersAuth() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6);
        auth.user = provider1;
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NotAuthUser.selector, provider1, user1));
        _challenge(auth);
    }

    /// @dev 回歸（第二輪審查）：發起 Exit 前簽發的一般憑證（TTL ≤ 1 小時）不能用來挑戰。
    ///      它的結算期限早於可領取時間：領取時不是已扣款就是已消滅，挑戰只會多扣使用者。
    function test_challenge_revert_debtResolvesBeforeClaim() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m1"), 40e6);
        vm.prank(user1);
        exitManager.requestExit(100e6);
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        uint256 settleDeadline = auth.expiresAt + 4 hours;
        assertLt(settleDeadline, claimableAt);
        vm.expectRevert(abi.encodeWithSelector(
            ExitManager.Exit__DebtResolvesBeforeClaim.selector, auth.macaroonId, settleDeadline, claimableAt
        ));
        _challenge(auth);

        // 邊界：結算期限恰等於可領取時間 → 可挑戰；早一秒 → 不可
        X402Types.LockAuthorization memory edge = _makeLockAuth(keccak256("edge"), 10e6);
        edge.expiresAt = claimableAt - 4 hours;
        _challenge(edge);
        assertEq(exitManager.getExit(user1).claimable, 90e6);
        X402Types.LockAuthorization memory early = _makeLockAuth(keccak256("early"), 10e6);
        early.expiresAt = claimableAt - 4 hours - 1;
        vm.expectRevert(abi.encodeWithSelector(
            ExitManager.Exit__DebtResolvesBeforeClaim.selector, early.macaroonId, claimableAt - 1, claimableAt
        ));
        _challenge(early);
    }

    /// @dev 一般情況：使用者有未回報的圈存時發起 Exit，不需要任何挑戰；
    ///      債務在可領取前上鏈結算，使用者一次領走扣除債務後的全部餘額。
    function test_exit_withPreRequestLock_paysBalanceMinusSettledDebt() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m1"), 40e6);
        vm.prank(user1);
        exitManager.requestExit(100e6);
        // 供應商於階段二自行結算 30
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        X402Types.SettlementItem memory item = _makeItem(auth, 30e6);
        item.settlementAttestation = "";
        (uint256 applied,) = _post(item);
        assertEq(applied, 1);

        vm.warp(exitManager.getExit(user1).claimableAt);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - before, 70e6, "one exit pays everything except the settled debt");
        assertEq(vault.getUserBalance(user1), 0);
    }

    function test_challenge_revert_afterWindow() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m1"), 40e6);
        vm.warp(block.timestamp + EXIT_WINDOW);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__ChallengePeriodEnded.selector, block.timestamp));
        _challenge(auth);
    }

    /// @dev 已上鏈結算的憑證不能再用來挑戰（否則同一筆債務被扣兩次）
    /// @dev 已結算的憑證債務已扣款：挑戰時略過（不扣減、不 revert），避免單筆讓整批挑戰失敗
    function test_F19_challenge_skipsAlreadySettled() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _settle(keccak256("m1"), 40e6, 30e6);
        _challenge(auth);
        assertEq(exitManager.getExit(user1).claimable, 100e6);
        assertEq(exitManager.getChallengedTotal(exitManager.getExit(user1).exitId), 0);
    }

    /// @dev 回歸（審查發現）：申報金額不得超過可用餘額，否則挑戰扣減的是任意大的數字
    function test_requestExit_revert_amountExceedsBalance() public {
        uint256 bal = vault.getAvailableBalance(user1);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__AmountExceedsBalance.selector, type(uint256).max, bal));
        exitManager.requestExit(type(uint256).max);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__AmountExceedsBalance.selector, bal + 1, bal));
        exitManager.requestExit(bal + 1);
    }

    /// @dev 回歸（審查發現）：被挑戰的圈存上限自「領取當下的餘額」保留。
    ///      發起後另一筆債務上鏈使餘額下降時，不會吃掉為被挑戰憑證保留的額度。
    function test_finalizeExit_challengedCapReservedFromLiveBalance() public {
        uint256 bal = vault.getAvailableBalance(user1);
        vm.prank(user1);
        exitManager.requestExit(bal);

        // 一張到領取時仍可能未結算的憑證被挑戰（上限 20）
        _challenge(_liveAuth(keccak256("unsettled"), 20e6));
        // 另一張發起前簽的憑證在等待期間上鏈結算 30
        _settle(keccak256("settled"), 30e6, 30e6);

        vm.warp(block.timestamp + EXIT_WINDOW);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();

        // 餘額 bal − 30，其中 20 必須留給被挑戰的憑證。
        // 修正前付 min(claimable = bal − 20, 餘額 = bal − 30) = bal − 30，被挑戰的 20 完全沒有擔保。
        assertEq(usdc.balanceOf(user1) - before, bal - 30e6 - 20e6);
        assertEq(vault.getUserBalance(user1), 20e6, "challenged cap stays in the Vault");
    }

    function test_CR_SIG_01_compactSignature_revertsOnChain_expandedWorks() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6);
        bytes memory full = _signLockAuth(user1Pk, auth);
        bytes memory gSig = _signLockAuth(gatewayPk, auth);

        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 64));
        _challengeOne(auth, _compact(full), gSig);

        _challengeOne(auth, full, gSig);
        assertEq(exitManager.getExit(user1).claimable, 60e6);
    }

    // ── F17：附署者由 Vault 統一管理 ─────────────

    function test_F17_rotatedSigner_oldAttestationStillChallengeable() public {
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6, block.timestamp + EXIT_WINDOW);
        bytes memory oldGw = _signLockAuth(gatewayPk, auth);

        (address newSigner,) = makeAddrAndKey("newAttester");
        vm.prank(owner);
        vault.setAttestationSigner(newSigner);

        vm.prank(user1);
        exitManager.requestExit(100e6);
        _challengeOne(auth, _signLockAuth(user1Pk, auth), oldGw);
        assertEq(exitManager.getExit(user1).claimable, 60e6);
    }

    function test_F17_revokedSigner_attestationRejected() public {
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("m1"), 40e6, block.timestamp + EXIT_WINDOW);
        (address newSigner,) = makeAddrAndKey("newAttester");
        vm.startPrank(owner);
        vault.setAttestationSigner(newSigner);
        vault.revokeAttestationSigner(gateway);
        vm.stopPrank();

        vm.prank(user1);
        exitManager.requestExit(100e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidGatewaySignature.selector, auth.macaroonId));
        _challenge(auth);
    }

    // ── F19／I5：Exit 不能帶走應付款 ─────────────

    /// @dev 消費後立刻 Exit：債務在 claimableAt 前上鏈，領取額只剩餘額
    function test_F19_spendThenExit_settlementLandsBeforeClaimable() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m1"), 40e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 30e6);

        vm.prank(user1);
        exitManager.requestExit(100e6);

        // Gateway 失聯；供應商在階段二自行送鏈
        item.settlementAttestation = "";
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        assertLt(block.timestamp, exitManager.getExit(user1).claimableAt);
        vm.prank(provider1);
        vault.postSettlement(_one(item));

        vm.warp(exitManager.getExit(user1).claimableAt);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1), before + 70e6);
        assertEq(vault.getUserBalance(provider1), 30e6);
    }

    /// @dev 任何在發起 Exit 前簽發的憑證，其結算期限都早於 claimableAt
    function test_F19_settleDeadlineAlwaysBeforeClaimable() public {
        // 發起 Exit 的同一秒簽發、TTL 最長的憑證
        vm.prank(user1);
        exitManager.requestExit(100e6);
        uint256 worstExpiry = block.timestamp + vault.MAX_MACAROON_TTL();
        uint256 settleDeadline = worstExpiry + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW();
        assertLt(settleDeadline, exitManager.getExit(user1).claimableAt);
    }

    function test_F19_challengePeriodMustExceedSettleSpan() public {
        // 下界 12 小時 > 4 小時，因此任何合法設定都滿足；直接驗證初始化與設定的範圍檢查
        ExitManager impl = new ExitManager();
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidChallengePeriod.selector, 4 hours));
        new ERC1967Proxy(address(impl), abi.encodeCall(ExitManager.initialize, (address(vault), 4 hours, owner)));

        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidChallengePeriod.selector, 11 hours));
        exitManager.setChallengePeriod(11 hours);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidChallengePeriod.selector, 8 days));
        exitManager.setChallengePeriod(8 days);
        exitManager.setChallengePeriod(12 hours);
        vm.stopPrank();
        assertEq(exitManager.getChallengePeriod(), 12 hours);
    }

    function test_setChallengePeriod_doesNotAffectActiveExit() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        vm.prank(owner);
        exitManager.setChallengePeriod(7 days);
        assertEq(exitManager.getExit(user1).claimableAt, claimableAt);
    }

    // ── D16：pause ──────────────────────────────

    /// @dev CR-VLT-04：暫停期間結算照常上鏈，Exit 照常可領，且應付款沒有被帶走
    function test_D16_pause_settlementAndExitBothWork_debtNotEscaped() public {
        X402Types.SettlementItem memory item = _makeItem(_makeLockAuth(keccak256("m1"), 40e6), 40e6);
        vm.prank(user1);
        exitManager.requestExit(100e6);

        vm.prank(owner);
        vault.pause();

        (uint256 applied,) = _post(item);
        assertEq(applied, 1);

        vm.warp(exitManager.getExit(user1).claimableAt);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1), before + 60e6);
        assertEq(vault.getUserBalance(provider1), 40e6);
    }

    // ── F18-3：供應商 Exit 與爭議保留 ────────────

    function test_F18_providerExit_onlyDisputedAmountWithheld() public {
        _register(provider1, 1000e6);
        _settle(keccak256("m1"), 50e6, 40e6);
        vm.prank(user1);
        dispute.openDispute(keccak256("m1"), IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 30e6, keccak256("e"));

        // 可用餘額已扣除爭議保留額（40 − 30）；超過即拒絕
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__AmountExceedsBalance.selector, 40e6, 10e6));
        exitManager.requestExit(40e6);
        vm.prank(provider1);
        exitManager.requestExit(10e6);
        vm.warp(block.timestamp + EXIT_WINDOW);
        uint256 before = usdc.balanceOf(provider1);
        vm.prank(provider1);
        exitManager.finalizeExit();

        assertEq(usdc.balanceOf(provider1), before + 10e6, "only undisputed part exits");
        assertEq(vault.getUserBalance(provider1), 30e6);
    }

    function test_finalizeExit_revert_nothingToClaim() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        _challenge(_liveAuth(keccak256("m1"), 100e6));
        vm.warp(block.timestamp + EXIT_WINDOW);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NothingToClaim.selector, user1));
        exitManager.finalizeExit();
    }

    function test_exit_preservesSolvency() public {
        vm.prank(user1);
        exitManager.requestExit(60e6);
        vm.warp(block.timestamp + EXIT_WINDOW);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(address(vault)), vault.getUserBalance(user1) + vault.getTreasuryBalance());
    }

    // ── FIX_PLAN C-1／C-2：挑戰只在領取時保留一次，已結算或已過期的挑戰可以釋放 ──

    function _ids(bytes32 a) internal pure returns (bytes32[] memory ids) {
        ids = new bytes32[](1);
        ids[0] = a;
    }

    /// @dev C-1：部分 Exit 被挑戰時，挑戰額不再同時扣減申報額與可用餘額。
    ///      修正前：餘額 100、申報 50、挑戰 30 → 付 min(50 − 30, 100 − 30) = 20。
    function test_C1_partialExit_challengeNotSubtractedTwice() public {
        vm.prank(user1);
        exitManager.requestExit(50e6);
        _challenge(_liveAuth(keccak256("c1"), 30e6));
        assertEq(exitManager.getExit(user1).claimable, 20e6, "display: amount minus outstanding");
        assertEq(exitManager.getOutstandingChallenged(exitManager.getExit(user1).exitId), 30e6);

        vm.warp(block.timestamp + EXIT_WINDOW);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - before, 50e6, "min(50, 100 - 30)");
        assertEq(vault.getUserBalance(user1), 50e6);
    }

    /// @dev C-2：被挑戰的圈存在領取前上鏈結算後，釋放挑戰，已扣款的債務不再重複保留。
    ///      修正前：申報 100、挑戰 30、之後結算 30 → 付 min(70, 70 − 30) = 40。
    function test_C2_challengedThenSettled_releaseAvoidsDoubleCount() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("c2"), 30e6);
        _challenge(auth);
        (uint256 applied,) = _post(_makeItem(auth, 30e6));
        assertEq(applied, 1);
        assertEq(vault.getAvailableBalance(user1), 70e6);

        vm.warp(block.timestamp + EXIT_WINDOW);
        uint256 exitId = exitManager.getExit(user1).exitId;
        vm.expectEmit(true, true, true, true, address(exitManager));
        emit IExitManager.ChallengeReleased(user1, exitId, auth.macaroonId, 30e6);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExitWithRelease(_ids(auth.macaroonId));
        assertEq(usdc.balanceOf(user1) - before, 70e6, "everything left after the settled debt");
        assertEq(vault.getUserBalance(user1), 0);
        assertEq(exitManager.getOutstandingChallenged(exitId), 0);
    }

    /// @dev 任何人可釋放（例如 Gateway 的挑戰服務）；本人之後以 finalizeExit 領取
    function test_C2_releaseByAnyone_thenFinalize() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("c2b"), 30e6);
        _challenge(auth);
        _post(_makeItem(auth, 10e6)); // 實際只用了 10
        vm.prank(relayer);
        assertEq(exitManager.releaseChallenges(user1, _ids(auth.macaroonId)), 30e6);
        assertEq(exitManager.getExit(user1).claimable, 100e6);
        vm.warp(block.timestamp + EXIT_WINDOW);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - before, 90e6);
    }

    /// @dev 被挑戰的圈存一直沒結算、結算期限也過了：債務消滅，釋放後全額領取
    function test_release_afterSettleDeadline_fullPayout() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("expired"), 30e6);
        _challenge(auth);
        uint256 deadline = auth.expiresAt + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW();
        assertEq(exitManager.getChallengeInfo(exitManager.getExit(user1).exitId, auth.macaroonId).settleDeadline, deadline);

        vm.warp(deadline);
        // 期限當下仍可結算：不能釋放
        assertEq(exitManager.releaseChallenges(user1, _ids(auth.macaroonId)), 0);
        vm.warp(deadline + 1);
        assertEq(exitManager.releaseChallenges(user1, _ids(auth.macaroonId)), 30e6);
        // 重複釋放無作用
        assertEq(exitManager.releaseChallenges(user1, _ids(auth.macaroonId)), 0);

        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - before, 100e6);
    }

    /// @dev 仍可能結算的挑戰不能被釋放：上限照樣留在 Vault
    function test_release_noop_whileStillSettleable() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("live"), 30e6);
        _challenge(auth);
        vm.warp(block.timestamp + EXIT_WINDOW);
        assertEq(exitManager.releaseChallenges(user1, _ids(auth.macaroonId)), 0);
        // 沒被挑戰的 ID 也無作用
        assertEq(exitManager.releaseChallenges(user1, _ids(keccak256("never"))), 0);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExitWithRelease(_ids(auth.macaroonId));
        assertEq(usdc.balanceOf(user1) - before, 70e6);
        assertEq(vault.getUserBalance(user1), 30e6, "the cap stays in the Vault");
    }

    /// @dev 被挑戰的上限大於領取當下的餘額：飽和減法，沒有可領取時回 NothingToClaim（不是算術溢位）
    function test_finalize_outstandingAboveBalance_saturates() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        _challenge(_liveAuth(keccak256("big"), 90e6));
        _settle(keccak256("other"), 30e6, 30e6); // 發起前的另一筆債務上鏈：餘額 70 < 被挑戰的 90
        vm.warp(block.timestamp + EXIT_WINDOW);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NothingToClaim.selector, user1));
        exitManager.finalizeExit();
    }

    function test_release_revert_noActiveExit_andTooMany() public {
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NoActiveExit.selector, user1));
        exitManager.releaseChallenges(user1, _ids(keccak256("x")));
        vm.prank(user1);
        exitManager.requestExit(10e6);
        bytes32[] memory many = new bytes32[](exitManager.MAX_RELEASE_ITEMS() + 1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__TooManyItems.selector, many.length));
        exitManager.releaseChallenges(user1, many);
    }

    function test_challengedIds_recorded() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        _challenge(_liveAuth(keccak256("a"), 10e6));
        _challenge(_liveAuth(keccak256("b"), 5e6));
        _challenge(_liveAuth(keccak256("a"), 10e6)); // 冪等
        bytes32[] memory ids = exitManager.getChallengedIds(exitManager.getExit(user1).exitId);
        assertEq(ids.length, 2);
        assertEq(ids[0], keccak256("a"));
        assertEq(ids[1], keccak256("b"));
        assertEq(exitManager.getChallengedTotal(exitManager.getExit(user1).exitId), 15e6);
    }

    /// @dev 不變量（fuzz）：任何順序的挑戰、結算、釋放與領取，放款不超過「可用餘額 − 仍有效的挑戰」，
    ///      也不超過申報額；全額 Exit 且沒有結算時，結果與修正前相同（餘額 − 挑戰）。
    function testFuzz_exitPayoutBound(uint96 amountSeed, uint96 capSeed, uint8 settleSeed, bool release, bool expire) public {
        uint256 bal = vault.getAvailableBalance(user1);
        uint256 amount = bound(uint256(amountSeed), 1, bal);
        uint256 cap = bound(uint256(capSeed), 1, bal);
        vm.prank(user1);
        exitManager.requestExit(amount);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("fz"), cap);
        _challenge(auth);
        uint256 settled = settleSeed % 3 == 0 ? 0 : bound(uint256(settleSeed), 1, cap);
        if (settled != 0) _post(_makeItem(auth, settled));

        uint256 deadline = auth.expiresAt + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW();
        vm.warp(expire ? deadline + 1 : block.timestamp + EXIT_WINDOW);
        if (release) exitManager.releaseChallenges(user1, _ids(auth.macaroonId));

        uint256 exitId = exitManager.getExit(user1).exitId;
        uint256 available = vault.getAvailableBalance(user1);
        uint256 outstanding = exitManager.getOutstandingChallenged(exitId);
        uint256 free = available > outstanding ? available - outstanding : 0;
        uint256 expected = amount < free ? amount : free;
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        if (expected == 0) {
            vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NothingToClaim.selector, user1));
            exitManager.finalizeExit();
            return;
        }
        exitManager.finalizeExit();
        uint256 paid = usdc.balanceOf(user1) - before;
        assertEq(paid, expected);
        assertLe(paid, amount);
        // 仍有效的挑戰上限沒有被帶走
        assertGe(vault.getUserBalance(user1), outstanding < available ? outstanding : available);
        if (settled == 0 && !release && amount == bal) assertEq(paid, bal > cap ? bal - cap : 0);
    }

    /// @dev 審查發現（uint64 截斷）：expiresAt 在 uint64 內（Vault 仍可結算）但加上結算期限後超過 uint64。
    ///      修正前：轉型繞回過去的時間，任何人可立即釋放這筆仍可能結算的挑戰，Exit 全額領走後供應商的結算失敗。
    function test_review_settleDeadlineBeyondUint64_notReleasableUntilSettled() public {
        vm.prank(user1);
        exitManager.requestExit(100e6);
        uint256 exitId = exitManager.getExit(user1).exitId;
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("far"), 60e6);
        auth.expiresAt = uint256(type(uint64).max) - 1;
        _challenge(auth);
        assertEq(exitManager.getOutstandingChallenged(exitId), 60e6);
        assertEq(exitManager.getChallengeInfo(exitId, auth.macaroonId).settleDeadline, type(uint64).max, "clamped, not wrapped");

        // 仍可能結算：不能釋放，領取時保留上限
        vm.prank(relayer);
        assertEq(exitManager.releaseChallenges(user1, _ids(auth.macaroonId)), 0);
        vm.warp(exitManager.getExit(user1).claimableAt);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(vault.getUserBalance(user1), 60e6, "the challenged cap stays in the Vault");
    }
}
