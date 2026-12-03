// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {MandateHelpers} from "../helpers/MandateHelpers.sol";
import {X402Types} from "../../src/lib/X402Types.sol";

/**
 * @dev 審計報告 20261203-110609 第 2、3 項的回歸測試（修法：AUDIT_TRIAGE_2026-12-03 §2.1 選項 A）。
 *      原本的 PoC 證明問題存在；修法後改為驗證修正後的行為。
 *      前提（兩項共通）：被挑戰的憑證是 Exit 發起後才簽發的（結算期限不早於 claimableAt），
 *      誠實的 Gateway 不會簽發；這是 Gateway 落後或被入侵時才會出現的情況。
 */
contract AuditMandateTest is MandateHelpers {
    function setUp() public override {
        super.setUp();
        _initMandateActors();
    }

    function _requestExit(uint256 amount) internal {
        vm.prank(user1);
        exitManager.requestExit(amount);
    }

    /// 第 2 項：擁有者用自己的陷阱委託搶先綁定供應商手上「本人簽」的憑證、再用完額度——修法後挑戰仍保留到結算或期限
    function test_finding2_trapDelegate_cannotReleaseOwnerSignedChallenge() public {
        (, bytes32 h) = _registerDefault(100e6, 100e6);
        _requestExit(1_000e6);

        X402Types.LockAuthorization memory x = _liveAuth(bytes32("X"), 100e6);
        _challengeOneAuth(x, delegate1Pk); // 攻擊者搶先用委派簽名挑戰
        assertEq(exitManager.getChallengeMandate(1, bytes32("X")), h);
        assertEq(exitManager.getOutstandingChallenged(1), 100e6);

        // 用完陷阱委託的額度
        assertEq(_reasonOf(_delegated(bytes32("burn"), 100e6, 100e6)), 0);
        assertEq(vault.getMandateSpent(h), 100e6);

        // 額度用完不再提早釋放
        assertEq(_release(bytes32("X")), 0, "exhaustion no longer releases");
        assertEq(exitManager.getOutstandingChallenged(1), 100e6);

        // 擁有者在可領取時只能領走保留額以外的部分
        vm.warp(exitManager.getExit(user1).claimableAt);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(vault.getUserBalance(user1), 100e6, "X's cap stays in the Vault");

        // 供應商以擁有者簽名結算 X：成功
        assertEq(_reasonOf(_makeItem(x, 100e6)), 0, "provider is paid");
    }

    /// 第 2 項（變形）：陷阱委託在挑戰後撤銷——誠實憑證不會超出撤銷界線，仍不能提早釋放
    function test_finding2_revokeAfterBinding_doesNotRelease() public {
        (X402Types.SpendingMandate memory m,) = _registerDefault(100e6, 100e6);
        _requestExit(1_000e6);
        X402Types.LockAuthorization memory x = _liveAuth(bytes32("X"), 100e6);
        _challengeOneAuth(x, delegate1Pk);
        // 撤銷時刻晚於憑證簽發：expiresAt ≤ 簽發 + TTL < revokedAt + TTL + GRACE
        vm.warp(x.expiresAt - vault.MAX_MACAROON_TTL() + 1);
        vm.prank(user1);
        vault.revokeMandate(m);
        assertEq(_release(bytes32("X")), 0, "within the revoke bound: still held");
    }

    /// 第 3 項：額度上限的略過已移除——先佔住額度的挑戰不會讓之後的委派憑證失去保留
    function test_finding3_noQuotaSkip_fullReserve() public {
        _registerDefault(100e6, 100e6);
        _requestExit(1_000e6);

        _challengeOneAuth(_liveAuth(bytes32("F"), 60e6), delegate1Pk);
        X402Types.LockAuthorization memory y = _liveAuth(bytes32("Y"), 70e6);
        _challengeOneAuth(y, delegate1Pk); // 60 + 70 > totalCap：仍保留
        assertTrue(exitManager.isChallenged(1, bytes32("Y")));
        assertEq(exitManager.getOutstandingChallenged(1), 130e6);

        vm.warp(exitManager.getExit(user1).claimableAt);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(vault.getUserBalance(user1), 130e6);

        assertEq(_reasonOf(_itemSignedBy(y, 70e6, delegate1Pk)), 0, "provider of Y is paid");
    }
}
