// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {MandateHelpers} from "./helpers/MandateHelpers.sol";
import {Vault} from "../src/Vault.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {X402Types} from "../src/lib/X402Types.sol";

/**
 * @title MandateTest
 * @dev 支出委託（AGENT_MANDATE_PLAN §4）的單元與 fuzz 測試：登記、撤銷、委派簽名結算（原因碼 11～16 與優先順序）、
 *      pause 行為、Exit 挑戰額度與釋放。驗收項目：AC-1、AC-2（鏈上部分）、AC-3；AC-6 的會話規則在鏈下。
 *      不變量測試在 MandateInvariant.t.sol。
 */
contract MandateTest is MandateHelpers {
    address user2;
    uint256 user2Pk;
    address delegate2;
    uint256 delegate2Pk;

    uint256 constant MANDATES_SLOT = 20; // Vault._mandates（storage-layout/Vault.json）
    uint256 constant DELEGATE_MANDATE_SLOT = 23; // Vault._delegateMandate

    function setUp() public override {
        super.setUp();
        _initMandateActors();
        (user2, user2Pk) = makeAddrAndKey("user2");
        (delegate2, delegate2Pk) = makeAddrAndKey("delegate2");
    }

    // ═══════════════════════════════════════════
    // 登記（§4.1）
    // ═══════════════════════════════════════════

    function test_register_ok_emitsEvent_andPacksTwoSlots() public {
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        bytes32 h = _mHash(m);
        (bytes memory oSig, bytes memory dSig) = _sigs(user1Pk, delegate1Pk, m);

        vm.expectEmit(true, true, true, true, address(vault));
        emit MandateRegistered(h, user1, delegate1, 10e6, 50e6, m.validAfter, m.expiresAt, m.registerBy, m.salt);
        vm.record();
        vm.prank(relayer); // 任何人可代送
        vault.registerMandate(m, oSig, dSig);
        (, bytes32[] memory writes) = vm.accesses(address(vault));

        // 只寫 3 個 slot：mandates[h] 的 2 個 + delegateMandate[delegate]
        assertEq(writes.length, 3, "mandates[h] must fit 2 slots");
        bytes32 s0 = keccak256(abi.encode(h, MANDATES_SLOT));
        bytes32 s1 = bytes32(uint256(s0) + 1);
        bytes32 sd = keccak256(abi.encode(delegate1, DELEGATE_MANDATE_SLOT));
        assertTrue(_contains(writes, s0) && _contains(writes, s1) && _contains(writes, sd), "unexpected slots");

        uint256 w0 = uint256(vm.load(address(vault), s0));
        uint256 w1 = uint256(vm.load(address(vault), s1));
        assertEq(address(uint160(w0)), user1);
        assertEq(uint64(w0 >> 160), m.validAfter);
        assertEq(uint64(w1), m.expiresAt);
        assertEq(uint96(w1 >> 64), 10e6);
        assertEq(uint96(w1 >> 160), 50e6);
        assertEq(vm.load(address(vault), sd), h);

        assertEq(vault.getDelegateMandate(delegate1), h);
        assertEq(vault.getMandate(h).owner, user1);
        assertEq(uint256(vault.getMandate(h).totalCap), 50e6);
        assertEq(vault.getMandateSpent(h), 0);
        assertEq(vault.getMandateRevokedAt(h), 0);
    }

    function test_register_idempotent_noStateChange_noVerify() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);

        vm.record();
        vm.recordLogs();
        _registerMandate(user1Pk, delegate1Pk, m); // 同一份重送：成功、不 revert
        vault.registerMandate(m, "", ""); // 已登記就不再驗簽（同一個 hash 即內容相同）
        (, bytes32[] memory writes) = vm.accesses(address(vault));
        assertEq(writes.length, 0, "no writes on resend");
        assertEq(vm.getRecordedLogs().length, 0, "no events on resend");

        // 已登記又已撤銷：重送仍回傳成功（冪等先於「已撤銷」），不改狀態
        vm.prank(user1);
        vault.revokeMandate(m);
        uint64 revokedAt = vault.getMandateRevokedAt(h);
        vm.record();
        vm.recordLogs();
        _registerMandate(user1Pk, delegate1Pk, m);
        (, writes) = vm.accesses(address(vault));
        assertEq(writes.length, 0);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(vault.getMandateRevokedAt(h), revokedAt);
        assertEq(vault.getDelegateMandate(delegate1), h);
    }

    function test_register_frontRun_attackerCannotRegister() public {
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        bytes32 h = _mHash(m);
        (, uint256 attackerPk) = makeAddrAndKey("attacker");
        bytes memory oSig = _sign(user1Pk, h); // 攻擊者從 mempool 看到的擁有者簽名

        // 委派簽名由攻擊者自己簽、簽到別的 digest、或留空：全部失敗
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.registerMandate(m, oSig, _sign(attackerPk, _acceptDigest(h)));
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.registerMandate(m, oSig, _sign(delegate1Pk, h)); // 簽的是委託 digest，不是 acceptance
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.registerMandate(m, oSig, "");
        // 攻擊者拿自己的地址當 delegate 欄位、自己當 owner：沒有 delegate1 的 acceptance，搶不到 delegate1
        X402Types.SpendingMandate memory squat = _mandate(vm.addr(attackerPk), delegate1, 10e6, 50e6);
        bytes32 hs = _mHash(squat);
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.registerMandate(squat, _sign(attackerPk, hs), _sign(attackerPk, _acceptDigest(hs)));
        // 擁有者簽名換成別人的也不行
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.registerMandate(m, _sign(attackerPk, h), _sign(delegate1Pk, _acceptDigest(h)));

        assertEq(vault.getDelegateMandate(delegate1), bytes32(0));
        // 真正的登記不受影響
        _registerMandate(user1Pk, delegate1Pk, m);
        assertEq(vault.getDelegateMandate(delegate1), h);
    }

    function test_register_revokedBeforeRegister_rejected() public {
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        bytes32 h = _mHash(m);
        vm.prank(user1);
        vault.revokeMandate(m); // 尚未登記就撤銷
        (bytes memory oSig, bytes memory dSig) = _sigs(user1Pk, delegate1Pk, m);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__MandateRevoked.selector, h));
        vault.registerMandate(m, oSig, dSig);
        assertEq(vault.getDelegateMandate(delegate1), bytes32(0));

        // 以簽名代送的撤銷也一樣
        X402Types.SpendingMandate memory m2 = _mandate(user1, delegate2, 10e6, 50e6);
        vault.revokeMandateFor(m2, _sign(user1Pk, _revokeDigest(m2)));
        (oSig, dSig) = _sigs(user1Pk, delegate2Pk, m2);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__MandateRevoked.selector, _mHash(m2)));
        vault.registerMandate(m2, oSig, dSig);
    }

    function test_register_registerByBoundary() public {
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        vm.warp(m.registerBy); // 恰好 registerBy：允許
        assertEq(_tryRegister(m, user1Pk, delegate1Pk).length, 0);

        X402Types.SpendingMandate memory m2 = _mandate(user1, delegate2, 10e6, 50e6);
        vm.warp(m2.registerBy + 1); // 超過一秒：拒絕
        bytes memory err = _tryRegister(m2, user1Pk, delegate2Pk);
        assertEq(bytes4(err), Vault.Vault__MandateInvalid.selector);
        assertEq(vault.getDelegateMandate(delegate2), bytes32(0));
    }

    function test_register_fieldRules() public {
        // delegate == owner（兩把簽名都有效，仍拒絕）
        X402Types.SpendingMandate memory m = _mandate(user1, user1, 10e6, 50e6);
        assertEq(bytes4(_tryRegister(m, user1Pk, user1Pk)), Vault.Vault__MandateInvalid.selector, "delegate == owner");

        // owner = 0：空簽名還原為 address(0)，與 owner 相等，所以要靠欄位檢查擋下
        m = _mandate(address(0), delegate1, 10e6, 50e6);
        vm.prank(relayer);
        try vault.registerMandate(m, "", _sign(delegate1Pk, _acceptDigest(_mHash(m)))) {
            fail("owner == 0 must revert");
        } catch (bytes memory err) {
            assertEq(bytes4(err), Vault.Vault__MandateInvalid.selector, "owner == 0");
        }
        // delegate = 0
        m = _mandate(user1, address(0), 10e6, 50e6);
        vm.prank(relayer);
        try vault.registerMandate(m, _sign(user1Pk, _mHash(m)), "") {
            fail("delegate == 0 must revert");
        } catch (bytes memory err) {
            assertEq(bytes4(err), Vault.Vault__MandateInvalid.selector, "delegate == 0");
        }

        // 額度欄位
        m = _mandate(user1, delegate1, 0, 50e6);
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "maxPerLock 0");
        m = _mandate(user1, delegate1, 10e6, 0);
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "totalCap 0");
        m = _mandate(user1, delegate1, 50e6 + 1, 50e6);
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "perLock > total");
        m = _mandate(user1, delegate1, 10e6, uint256(type(uint96).max) + 1);
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "total > uint96");
        m = _mandate(user1, delegate1, uint256(type(uint96).max) + 1, type(uint256).max);
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "huge");
        // maxPerLock == totalCap == uint96.max：合法
        m = _mandate(user1, delegate1, type(uint96).max, type(uint96).max);
        assertEq(_tryRegister(m, user1Pk, delegate1Pk).length, 0, "uint96 max is legal");
        assertEq(uint256(vault.getMandate(_mHash(m)).totalCap), type(uint96).max);
    }

    function test_register_timeRules() public {
        uint64 t = uint64(block.timestamp);
        // validAfter >= expiresAt
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        m.validAfter = m.expiresAt;
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "va == exp");
        // 已過期（expiresAt == now）
        m = _mandate(user1, delegate1, 10e6, 50e6);
        m.validAfter = t - 1;
        m.expiresAt = t;
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "expired");
        // 期限上限：恰好 30 天可以、多 1 秒不行
        m = _mandate(user1, delegate1, 10e6, 50e6);
        m.expiresAt = t + 30 days + 1;
        assertEq(bytes4(_tryRegister(m, user1Pk, delegate1Pk)), Vault.Vault__MandateInvalid.selector, "too long");
        m.expiresAt = t + 30 days;
        assertEq(_tryRegister(m, user1Pk, delegate1Pk).length, 0, "30 days is legal");
        // validAfter 不限制過去
        m = _mandate(user2, delegate2, 10e6, 50e6);
        m.validAfter = 1;
        assertEq(_tryRegister(m, user2Pk, delegate2Pk).length, 0, "far past validAfter is legal");
        // validAfter 在未來允許（但受 validAfter < expiresAt 限制）
        (, uint256 d3Pk) = makeAddrAndKey("delegate3");
        m = _mandate(user1, vm.addr(d3Pk), 10e6, 50e6);
        m.validAfter = t + 3 days;
        assertEq(_tryRegister(m, user1Pk, d3Pk).length, 0, "future validAfter is legal");
    }

    /// forge-config: default.fuzz.runs = 512
    function testFuzz_register_timeRules(uint64 registerByIn, uint64 validAfterIn, uint64 expiresIn) public {
        uint256 nowTs = block.timestamp;
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        m.registerBy = uint64(bound(registerByIn, nowTs - 10, nowTs + 10 days));
        m.validAfter = uint64(bound(validAfterIn, 0, nowTs + 40 days));
        m.expiresAt = uint64(bound(expiresIn, 0, nowTs + 40 days));
        bool expectOk = nowTs <= m.registerBy && m.validAfter < m.expiresAt && nowTs < m.expiresAt
            && m.expiresAt <= nowTs + 30 days;
        bytes memory err = _tryRegister(m, user1Pk, delegate1Pk);
        assertEq(err.length == 0, expectOk, "time rules oracle");
        if (!expectOk) assertEq(bytes4(err), Vault.Vault__MandateInvalid.selector);
    }

    function test_register_delegateUsableOnlyOnce() public {
        (X402Types.SpendingMandate memory m,) = _registerDefault(10e6, 50e6);
        // 同一把委派金鑰、不同內容（不同 salt）
        X402Types.SpendingMandate memory m2 = _mandate(user1, delegate1, 10e6, 60e6);
        m2.salt = bytes32("salt2");
        bytes memory err = _tryRegister(m2, user1Pk, delegate1Pk);
        assertEq(err, abi.encodeWithSelector(Vault.Vault__MandateDelegateUsed.selector, delegate1));
        // 另一個擁有者也不行
        m2 = _mandate(user2, delegate1, 10e6, 50e6);
        err = _tryRegister(m2, user2Pk, delegate1Pk);
        assertEq(err, abi.encodeWithSelector(Vault.Vault__MandateDelegateUsed.selector, delegate1));
        // 撤銷之後仍不能再用
        vm.prank(user1);
        vault.revokeMandate(m);
        m2 = _mandate(user1, delegate1, 10e6, 60e6);
        m2.salt = bytes32("salt3");
        err = _tryRegister(m2, user1Pk, delegate1Pk);
        assertEq(err, abi.encodeWithSelector(Vault.Vault__MandateDelegateUsed.selector, delegate1));
        // 到期之後也不行
        vm.warp(block.timestamp + 8 days);
        m2 = _mandate(user1, delegate1, 10e6, 60e6);
        m2.salt = bytes32("salt4");
        err = _tryRegister(m2, user1Pk, delegate1Pk);
        assertEq(err, abi.encodeWithSelector(Vault.Vault__MandateDelegateUsed.selector, delegate1));
    }

    function _tryRegister(X402Types.SpendingMandate memory m, uint256 ownerPk_, uint256 delegatePk)
        internal
        returns (bytes memory err)
    {
        (bytes memory oSig, bytes memory dSig) = _sigs(ownerPk_, delegatePk, m);
        vm.prank(relayer);
        try vault.registerMandate(m, oSig, dSig) {}
        catch (bytes memory e) {
            err = e.length == 0 ? bytes("empty revert") : e;
        }
    }

    function _contains(bytes32[] memory arr, bytes32 x) internal pure returns (bool) {
        for (uint256 i; i < arr.length; ++i) {
            if (arr[i] == x) return true;
        }
        return false;
    }

    // ═══════════════════════════════════════════
    // pause（D16）
    // ═══════════════════════════════════════════

    function test_pause_blocksRegister_notRevokeNorSettle() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        vm.prank(owner);
        vault.pause();

        // 新的登記與已登記者的冪等重送都被擋（登記是新增支出授權）
        X402Types.SpendingMandate memory m2 = _mandate(user1, delegate2, 10e6, 50e6);
        (bytes memory oSig, bytes memory dSig) = _sigs(user1Pk, delegate2Pk, m2);
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vault.registerMandate(m2, oSig, dSig);
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vault.registerMandate(m, "", "");

        // 結算不受影響
        assertEq(_reasonOf(_delegated(bytes32("p1"), 10e6, 3e6)), 0);
        assertEq(vault.getMandateSpent(h), 3e6);

        // 撤銷不受影響：本人與代送都可以（含尚未登記者）
        vm.prank(user1);
        vault.revokeMandate(m);
        assertEq(vault.getMandateRevokedAt(h), block.timestamp);
        vault.revokeMandateFor(m2, _sign(user1Pk, _revokeDigest(m2)));
        assertEq(vault.getMandateRevokedAt(_mHash(m2)), block.timestamp);

        // 解除 pause 後，已撤銷的 m2 不能登記；全新的可以
        vm.prank(owner);
        vault.unpause();
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__MandateRevoked.selector, _mHash(m2)));
        vault.registerMandate(m2, oSig, dSig);
    }

    // ═══════════════════════════════════════════
    // 撤銷（§4.4）
    // ═══════════════════════════════════════════

    function test_revoke_onlyOwner_unregisteredOk_firstWriteOnly() public {
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        bytes32 h = _mHash(m);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__Unauthorized.selector, relayer, bytes32(0)));
        vault.revokeMandate(m);

        uint256 t0 = block.timestamp;
        vm.expectEmit(true, true, false, true, address(vault));
        emit MandateRevoked(h, user1, uint64(t0)); // 尚未登記也可以撤銷
        vm.prank(user1);
        vault.revokeMandate(m);
        assertEq(vault.getMandateRevokedAt(h), t0);

        // 只寫第一次：之後本人或代送再撤銷，revokedAt 不變、不再發事件
        vm.warp(t0 + 1 hours);
        vm.recordLogs();
        vm.prank(user1);
        vault.revokeMandate(m);
        vault.revokeMandateFor(m, _sign(user1Pk, _revokeDigest(m)));
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(vault.getMandateRevokedAt(h), t0);
    }

    function test_revokeFor_signatureRules() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        (, uint256 attackerPk) = makeAddrAndKey("attacker");

        // 非擁有者、委派金鑰、型別混用（簽成 SpendingMandate 的 digest）、簽到別的委託：全部拒絕
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.revokeMandateFor(m, _sign(attackerPk, _revokeDigest(m)));
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.revokeMandateFor(m, _sign(delegate1Pk, _revokeDigest(m)));
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.revokeMandateFor(m, _sign(user1Pk, h));
        X402Types.SpendingMandate memory other = _mandate(user1, delegate2, 10e6, 50e6);
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.revokeMandateFor(m, _sign(user1Pk, _revokeDigest(other)));
        // owner = 0 的委託配空簽名（還原為 address(0)）也不能撤銷
        X402Types.SpendingMandate memory zero = _mandate(address(0), delegate2, 10e6, 50e6);
        vm.expectRevert(Vault.Vault__MandateSigInvalid.selector);
        vault.revokeMandateFor(zero, "");
        assertEq(vault.getMandateRevokedAt(h), 0);

        // 任何人憑擁有者簽名代送
        vm.expectEmit(true, true, false, true, address(vault));
        emit MandateRevoked(h, user1, uint64(block.timestamp));
        vm.prank(relayer);
        vault.revokeMandateFor(m, _sign(user1Pk, _revokeDigest(m)));
        assertEq(vault.getMandateRevokedAt(h), block.timestamp);
    }

    // ═══════════════════════════════════════════
    // 結算（§4.2）
    // ═══════════════════════════════════════════

    function test_settle_delegated_ok_eventsOrderedAndAccounting() public {
        (, bytes32 h) = _registerDefault(10e6, 50e6);
        X402Types.SettlementItem memory item = _delegated(bytes32("a1"), 10e6, 4e6);

        vm.expectEmit(true, true, true, true, address(vault));
        emit DelegatedSettlementApplied(bytes32("a1"), h, user1, 4e6, 4e6);
        vm.expectEmit(true, true, true, true, address(vault));
        emit SettlementItemApplied(bytes32("a1"), user1, provider1, 4e6, 0);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1);

        assertEq(vault.getMandateSpent(h), 4e6);
        assertEq(vault.getUserBalance(user1), 1_000e6 - 4e6);
        assertEq(vault.getUserBalance(provider1), 4e6);
        assertTrue(vault.isSettled(bytes32("a1")));
        assertEq(vault.getSettlement(bytes32("a1")).user, user1, "record keeps the owner");

        // 擁有者本人簽的憑證不動委託額度
        assertEq(_reasonOf(_makeItem(_makeLockAuth(bytes32("own"), 5e6), 5e6)), 0);
        assertEq(vault.getMandateSpent(h), 4e6);
    }

    function test_settle_logOrder_delegatedBeforeItemApplied() public {
        _registerDefault(10e6, 50e6);
        vm.recordLogs();
        _post(_delegated(bytes32("o1"), 10e6, 1e6));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        int256 iDel = -1;
        int256 iApplied = -1;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == DelegatedSettlementApplied.selector) iDel = int256(i);
            if (logs[i].topics[0] == SettlementItemApplied.selector) iApplied = int256(i);
        }
        assertTrue(iDel >= 0 && iApplied >= 0, "both events present");
        assertTrue(iDel < iApplied, "DelegatedSettlementApplied must precede SettlementItemApplied");
    }

    function test_settle_grossAmountCountsFee() public {
        vm.prank(owner);
        vault.setSettlementFeeBps(100); // 1%
        (, bytes32 h) = _registerDefault(10e6, 50e6);
        assertEq(_reasonOf(_delegated(bytes32("f1"), 10e6, 10e6)), 0);
        assertEq(vault.getMandateSpent(h), 10e6, "spent is gross, including fee");
        assertEq(vault.getUserBalance(provider1), 10e6 - 0.1e6);
        assertEq(vault.getTreasuryBalance(), 0.1e6);
    }

    function test_settle_phaseTwo_selfSettle_noAttestation() public {
        (, bytes32 h) = _registerDefault(10e6, 50e6);
        X402Types.SettlementItem memory item = _delegated(bytes32("s2"), 10e6, 2e6);
        item.settlementAttestation = "";
        vm.warp(item.auth.expiresAt + vault.SETTLEMENT_GRACE() + 1); // 階段二：供應商自行送出
        assertEq(_reasonOf(item), 0);
        assertEq(vault.getMandateSpent(h), 2e6);
    }

    function test_settle_afterMandateNaturalExpiry_withinBound() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        // 委託自然到期後，expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL 的憑證仍可結算
        vm.warp(m.expiresAt - 1000);
        X402Types.LockAuthorization memory a = _makeLockAuth(bytes32("e1"), 10e6);
        a.expiresAt = uint256(m.expiresAt) + vault.MAX_MACAROON_TTL();
        vm.warp(m.expiresAt + 100); // 委託已到期
        assertEq(_reasonOf(_itemSignedBy(a, 1e6, delegate1Pk)), 0);
        // 多 1 秒：永久的 16
        X402Types.LockAuthorization memory b = _makeLockAuth(bytes32("e2"), 10e6);
        b.expiresAt = uint256(m.expiresAt) + vault.MAX_MACAROON_TTL() + 1;
        assertEq(_reasonOf(_itemSignedBy(b, 1e6, delegate1Pk)), R_TIME);
        assertEq(vault.getMandateSpent(h), 1e6);
    }

    function test_settle_revokedBound_exactBoundary() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        vm.prank(user1);
        vault.revokeMandate(m);
        uint256 bound = block.timestamp + vault.MAX_MACAROON_TTL() + vault.REVOKE_GRACE();

        X402Types.LockAuthorization memory ok = _makeLockAuth(bytes32("in"), 10e6);
        ok.expiresAt = bound; // 恰好在界線：仍可結算
        assertEq(_reasonOf(_itemSignedBy(ok, 1e6, delegate1Pk)), 0);
        X402Types.LockAuthorization memory bad = _makeLockAuth(bytes32("out"), 10e6);
        bad.expiresAt = bound + 1; // 超出 1 秒：永久拒絕
        assertEq(_reasonOf(_itemSignedBy(bad, 1e6, delegate1Pk)), R_REVOKED);
        assertEq(vault.getMandateSpent(h), 1e6);
    }

    /// forge-config: default.fuzz.runs = 256
    function testFuzz_settle_revokedBoundOracle(uint256 revokeDelay, uint256 expiresPick) public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + bound(revokeDelay, 0, 3 days));
        uint256 rv = block.timestamp;
        vm.prank(user1);
        vault.revokeMandate(m);

        uint256 lo = rv > 3 hours ? rv - 3 hours : 1;
        if (lo <= t0) lo = t0 + 1; // 必須晚於 validAfter（= t0）
        X402Types.LockAuthorization memory a = _makeLockAuth(bytes32("fz"), 10e6);
        a.expiresAt = bound(expiresPick, lo, rv + 2 hours);
        uint8 expected = a.expiresAt > rv + 3600 + 600 ? R_REVOKED : 0;
        assertEq(_reasonOf(_itemSignedBy(a, 1e6, delegate1Pk)), expected);
        assertEq(vault.getMandateSpent(h), expected == 0 ? 1e6 : 0);
    }

    function test_settle_precedence() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 10e6);

        // 11 優先於 12：憑證的 user 不是擁有者，同時 maxCap 又超過 maxPerLock
        X402Types.LockAuthorization memory a = _makeLockAuth(bytes32("p11"), 10e6 + 1);
        a.user = user2;
        assertEq(_reasonOf(_itemSignedBy(a, 1e6, delegate1Pk)), R_OWNER);

        // 12 優先於 16：maxCap 超過 maxPerLock，同時期限超出委託範圍
        a = _makeLockAuth(bytes32("p12"), 10e6 + 1);
        a.expiresAt = uint256(m.expiresAt) + 3600 + 1;
        assertEq(_reasonOf(_itemSignedBy(a, 1e6, delegate1Pk)), R_PER_LOCK);

        // 16 優先於 14：已撤銷且期限超出委託範圍
        // （先把額度花掉一部分，後面的 15 案例要用）
        assertEq(_reasonOf(_delegated(bytes32("spend"), 10e6, 8e6)), 0); // spent = 8e6，剩 2e6
        a = _makeLockAuth(bytes32("p16"), 10e6);
        a.expiresAt = uint256(m.expiresAt) + 3600 + 1;

        // 15 優先於 13：區塊時間回到 validAfter 之前（只有測試能做到；用來驗證檢查順序）
        vm.warp(m.validAfter - 1);
        X402Types.LockAuthorization memory c = _makeLockAuth(bytes32("p15"), 5e6);
        assertEq(_reasonOf(_itemSignedBy(c, 3e6, delegate1Pk)), R_TOTAL, "15 before 13");
        // 沒有額度問題時，同一個時間點回 13
        X402Types.LockAuthorization memory d = _makeLockAuth(bytes32("p13"), 5e6);
        assertEq(_reasonOf(_itemSignedBy(d, 1e6, delegate1Pk)), R_NOT_YET, "13 when only time is wrong");
        vm.warp(m.validAfter);

        // 撤銷後：16 優先於 14，14 優先於 15
        vm.prank(user1);
        vault.revokeMandate(m);
        assertEq(_reasonOf(_itemSignedBy(a, 1e6, delegate1Pk)), R_TIME, "16 before 14");
        X402Types.LockAuthorization memory e = _makeLockAuth(bytes32("p14"), 5e6);
        e.expiresAt = block.timestamp + 3600 + 600 + 1;
        assertEq(_reasonOf(_itemSignedBy(e, 3e6, delegate1Pk)), R_REVOKED, "14 before 15");
        // 界線內、額度不足：15
        X402Types.LockAuthorization memory f = _makeLockAuth(bytes32("p15b"), 5e6);
        assertEq(_reasonOf(_itemSignedBy(f, 3e6, delegate1Pk)), R_TOTAL);
        assertEq(vault.getMandateSpent(h), 8e6);
    }

    function test_settle_notYetValid_isTransient() public {
        X402Types.SpendingMandate memory m = _mandate(user1, delegate1, 10e6, 50e6);
        m.validAfter = uint64(block.timestamp + 1 hours);
        bytes32 h = _registerMandate(user1Pk, delegate1Pk, m);

        X402Types.LockAuthorization memory a = _makeLockAuth(bytes32("ny"), 10e6);
        a.expiresAt = block.timestamp + 2 hours;
        X402Types.SettlementItem memory item = _itemSignedBy(a, 1e6, delegate1Pk);
        assertEq(_reasonOf(item), R_NOT_YET);
        assertEq(_reasonOf(item), R_NOT_YET); // 重送仍是 13，額度不動
        assertEq(vault.getMandateSpent(h), 0);

        vm.warp(m.validAfter); // 區塊時間追上：同一筆可以結算
        assertEq(_reasonOf(item), 0);
        assertEq(vault.getMandateSpent(h), 1e6);

        // 憑證期限不晚於 validAfter：永久的 16，不是 13
        X402Types.LockAuthorization memory b = _makeLockAuth(bytes32("ny2"), 10e6);
        b.expiresAt = m.validAfter;
        assertEq(_reasonOf(_itemSignedBy(b, 1e6, delegate1Pk)), R_TIME);
    }

    function test_settle_unregisteredSigner_isReason5_andOwnerPathUnchanged() public {
        _registerDefault(10e6, 50e6);
        (, uint256 stranger) = makeAddrAndKey("stranger");
        assertEq(_reasonOf(_itemSignedBy(_makeLockAuth(bytes32("x1"), 1e6), 1e6, stranger)), R_USER_SIG);
        // 簽名格式錯誤（還原為 address(0)）同樣是 5
        X402Types.SettlementItem memory bad = _makeItem(_makeLockAuth(bytes32("x2"), 1e6), 1e6);
        bad.userSig = hex"deadbeef";
        assertEq(_reasonOf(bad), R_USER_SIG);
        // 擁有者本人的簽名照常
        assertEq(_reasonOf(_makeItem(_makeLockAuth(bytes32("x3"), 1e6), 1e6)), 0);
        // 一個人簽自己的 LockAuthorization：即使他同時是 user1 登記的委派金鑰，簽名者等於 auth.user，走原本的流程
        (address u3, uint256 u3Pk) = makeAddrAndKey("delegateAsUser");
        _registerMandate(user1Pk, u3Pk, _mandate(user1, u3, 10e6, 50e6));
        usdc.mint(u3, 5e6);
        _deposit(u3, 5e6);
        X402Types.LockAuthorization memory own = _makeLockAuth(bytes32("x4"), 1e6);
        own.user = u3;
        X402Types.SettlementItem memory item = _makeItem(own, 1e6);
        item.userSig = _signLockAuth(u3Pk, own);
        assertEq(_reasonOf(item), 0);
    }

    function test_settle_otherOwnersLockWithMyDelegate_isReason11() public {
        // user2 的委託；delegate2 簽 user1 的憑證 → 11（不能挪用）
        X402Types.SpendingMandate memory m2 = _mandate(user2, delegate2, 10e6, 50e6);
        bytes32 h2 = _registerMandate(user2Pk, delegate2Pk, m2);
        X402Types.SettlementItem memory item = _itemSignedBy(_makeLockAuth(bytes32("cross"), 1e6), 1e6, delegate2Pk);
        assertEq(_reasonOf(item), R_OWNER);
        assertEq(vault.getMandateSpent(h2), 0);
        assertEq(vault.getUserBalance(user1), 1_000e6);
    }

    function test_settle_batch_oneBadItemDoesNotPoisonOthers() public {
        (, bytes32 h) = _registerDefault(5e6, 10e6);
        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](4);
        items[0] = _delegated(bytes32("b0"), 5e6, 4e6);
        items[1] = _delegated(bytes32("b1"), 5e6 + 1, 1e6); // 12
        items[2] = _delegated(bytes32("b2"), 5e6, 5e6); // 4 + 5 ≤ 10：成功
        items[3] = _delegated(bytes32("b3"), 5e6, 5e6); // 9 + 5 > 10：15
        vm.recordLogs();
        vm.prank(relayer);
        (uint256 applied, uint256 skipped) = vault.postSettlement(items);
        assertEq(applied, 2);
        assertEq(skipped, 2);
        assertEq(vault.getMandateSpent(h), 9e6);
        // spentAfter 在同一批內嚴格遞增
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 last;
        uint256 seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == DelegatedSettlementApplied.selector) {
                (, uint256 spentAfter) = abi.decode(logs[i].data, (uint256, uint256));
                assertGt(spentAfter, last);
                last = spentAfter;
                ++seen;
            }
        }
        assertEq(seen, 2);
        assertEq(last, 9e6);
    }

    function test_settle_insufficientBalance_noAccrue_retryAccruesOnce() public {
        (, bytes32 h) = _registerDefault(2_000e6, 5_000e6);
        X402Types.SettlementItem memory big = _delegated(bytes32("big"), 2_000e6, 1_500e6); // 餘額只有 1000e6
        for (uint256 i; i < 3; ++i) {
            assertEq(_reasonOf(big), R_INSUFFICIENT);
            assertEq(vault.getMandateSpent(h), 0, "failed item must not accrue");
        }
        // 補足餘額後重送：只累計一次
        usdc.mint(user1, 1_000e6);
        _deposit(user1, 1_000e6);
        assertEq(_reasonOf(big), 0);
        assertEq(vault.getMandateSpent(h), 1_500e6);
        assertEq(_reasonOf(big), 1); // 已結算：再送是 R_ALREADY_SETTLED，額度不動
        assertEq(vault.getMandateSpent(h), 1_500e6);
    }

    // ── 失敗的項目永遠不累計額度 ────────────────

    struct FailFixture {
        bytes32 h1;
        bytes32 h2;
        bytes32 h3;
        bytes32 h4;
        uint256 d3Pk;
        uint256 d4Pk;
        uint256 user1BalBefore;
    }

    FailFixture internal fx;

    function _setupFailing() internal {
        (, fx.h1) = _registerDefault(10e6, 10e6);
        assertEq(_reasonOf(_delegated(bytes32("done"), 10e6, 8e6)), 0); // spent = 8e6，剩 2e6；也供「已結算」案例
        // user2 的委託，餘額只有 1e6（reason 10）
        usdc.mint(user2, 1e6);
        _deposit(user2, 1e6);
        fx.h2 = _registerMandate(user2Pk, delegate2Pk, _mandate(user2, delegate2, 10e6, 50e6));
        // 已撤銷的委託（reason 14）
        X402Types.SpendingMandate memory m3;
        address d3;
        (d3, fx.d3Pk) = makeAddrAndKey("delegate3");
        m3 = _mandate(user1, d3, 10e6, 50e6);
        fx.h3 = _registerMandate(user1Pk, fx.d3Pk, m3);
        vm.prank(user1);
        vault.revokeMandate(m3);
        // 尚未生效的委託（reason 13）
        address d4;
        (d4, fx.d4Pk) = makeAddrAndKey("delegate4");
        X402Types.SpendingMandate memory m4 = _mandate(user1, d4, 10e6, 50e6);
        m4.validAfter = uint64(block.timestamp + 1 hours);
        fx.h4 = _registerMandate(user1Pk, fx.d4Pk, m4);
        fx.user1BalBefore = vault.getUserBalance(user1);
    }

    /// @dev 17 種失敗：回傳該情境的結算項目與預期原因碼
    function _failing(uint256 which) internal returns (X402Types.SettlementItem memory it, uint8 expect) {
        X402Types.LockAuthorization memory a = _makeLockAuth(keccak256(abi.encode("fail", which)), 5e6);
        uint256 actual = 1e6;
        uint256 signer = delegate1Pk;
        if (which == 0) {
            // 已結算：重送同一個 macaroonId
            a = _makeLockAuth(bytes32("done"), 10e6);
            actual = 8e6;
            expect = 1;
        } else if (which == 2) {
            actual = 0; // 金額為 0
            expect = 3;
        } else if (which == 3) {
            actual = 5e6 + 1; // 超過 maxCap
            expect = 3;
        } else if (which == 4) {
            a.chainId = 999;
            expect = 4;
        } else if (which == 5) {
            (, signer) = makeAddrAndKey("stranger");
            expect = 5;
        } else if (which == 6) {
            a.user = user2; // 11
            expect = R_OWNER;
        } else if (which == 7) {
            a.maxCap = 10e6 + 1; // 12
            expect = R_PER_LOCK;
        } else if (which == 8) {
            a.expiresAt = block.timestamp + 7 days + 3600 + 1; // 16
            expect = R_TIME;
        } else if (which == 9) {
            a.maxCap = 5e6;
            actual = 3e6; // 剩 2e6 → 15
            expect = R_TOTAL;
        } else if (which == 10) {
            signer = fx.d3Pk; // 已撤銷：期限超出界線 → 14
            a.expiresAt = block.timestamp + 3600 + 600 + 1;
            expect = R_REVOKED;
        } else if (which == 11) {
            signer = fx.d4Pk; // validAfter 在 1 小時後 → 13
            a.expiresAt = block.timestamp + 2 hours;
            expect = R_NOT_YET;
        } else if (which == 12) {
            a.user = user2;
            signer = delegate2Pk;
            actual = 2e6; // user2 只有 1e6 → 10
            a.maxCap = 3e6;
            expect = R_INSUFFICIENT;
        } else if (which == 16) {
            a.expiresAt = block.timestamp - 5 hours; // 超過結算期限 → 8
            expect = 8;
        }
        if (which == 1) a.macaroonId = bytes32("m1"); // 2：report 的 macaroonId 不符
        it = _itemSignedBy(a, actual, signer);
        if (which == 1) {
            it.report.macaroonId = bytes32("other");
            expect = 2;
        }
        if (which == 13) {
            it.lockAttestation = _signLockAuth(delegate1Pk, a); // 6：附署者不在名單
            expect = 6;
        }
        if (which == 14) {
            it.providerSig = _signUsageReport(delegate1Pk, it.report); // 7
            expect = 7;
        }
        if (which == 15) {
            it.settlementAttestation = _signSettlementAttestation(delegate1Pk, a.macaroonId, actual); // 9
            expect = 9;
        }
    }

    /// forge-config: default.fuzz.runs = 24
    function testFuzz_failedItems_neverAccrue(uint8 retriesIn) public {
        _setupFailing();
        uint256 retries = bound(retriesIn, 1, 4);
        uint256 spent1 = vault.getMandateSpent(fx.h1);
        assertEq(spent1, 8e6);
        for (uint256 r; r < retries; ++r) {
            for (uint256 which; which < 17; ++which) {
                (X402Types.SettlementItem memory it, uint8 expect) = _failing(which);
                assertEq(_reasonOf(it), expect, string.concat("reason of case ", vm.toString(which)));
                assertEq(vault.getMandateSpent(fx.h1), spent1, "h1 spent changed");
                assertEq(vault.getMandateSpent(fx.h2), 0, "h2 spent changed");
                assertEq(vault.getMandateSpent(fx.h3), 0, "h3 spent changed");
                assertEq(vault.getMandateSpent(fx.h4), 0, "h4 spent changed");
            }
        }
        assertEq(vault.getUserBalance(user1), fx.user1BalBefore, "no balance moved");
        assertEq(vault.getUserBalance(user2), 1e6);
    }

    /// forge-config: default.fuzz.runs = 256
    function testFuzz_settle_neverExceedsTotalCap(uint256 totalCapIn, uint256 perLockIn, uint256[8] memory seeds)
        public
    {
        uint256 totalCap = bound(totalCapIn, 1e6, 100e6);
        uint256 perLock = bound(perLockIn, 1, totalCap);
        (, bytes32 h) = _registerDefault(perLock, totalCap);

        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](8);
        for (uint256 i; i < 8; ++i) {
            // 一部分的憑證故意超過 maxPerLock（原因碼 12）；金額不超過自己的 maxCap
            uint256 maxCap = bound(seeds[i], 1, perLock + perLock / 4 + 1);
            uint256 actual = bound(seeds[i] >> 64, 1, maxCap);
            items[i] = _delegated(keccak256(abi.encode("fz", i)), maxCap, actual);
        }
        vm.recordLogs();
        vm.prank(relayer);
        (uint256 applied,) = vault.postSettlement(items);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 sumApplied;
        uint256 lastSpentAfter;
        uint256 events;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == DelegatedSettlementApplied.selector) {
                (uint256 amount, uint256 spentAfter) = abi.decode(logs[i].data, (uint256, uint256));
                sumApplied += amount;
                assertGt(spentAfter, lastSpentAfter, "spentAfter must strictly increase");
                assertEq(spentAfter, sumApplied, "spentAfter is the running sum");
                lastSpentAfter = spentAfter;
                ++events;
            }
        }
        assertEq(events, applied);
        assertLe(vault.getMandateSpent(h), totalCap, "never exceeds totalCap");
        assertEq(vault.getMandateSpent(h), sumApplied);
        assertEq(vault.getUserBalance(user1), 1_000e6 - sumApplied);
        assertEq(vault.getUserBalance(provider1), sumApplied);
    }

    // ═══════════════════════════════════════════
    // Exit（§4.6、AC-3）
    // ═══════════════════════════════════════════

    function _requestExit(uint256 amount) internal {
        vm.prank(user1);
        exitManager.requestExit(amount);
    }

    function _skipped(Vm.Log[] memory logs) internal pure returns (uint256 n, uint8 lastWhy) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == MandateChallengeSkipped.selector) {
                ++n;
                (, lastWhy) = abi.decode(logs[i].data, (bytes32, uint8));
            }
        }
    }

    /// 審計 20261203 第 3 項的修法：委派挑戰與本人簽的一樣保留全額，不受 totalCap 限制，不再略過
    function test_exit_delegatedChallenges_reserveFullCap_noQuota() public {
        (, bytes32 h) = _registerDefault(20e6, 50e6);
        _requestExit(100e6);

        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](5);
        uint256[] memory pks = new uint256[](5);
        for (uint256 i; i < 5; ++i) {
            auths[i] = _liveAuth(keccak256(abi.encode("q", i)), 20e6);
            pks[i] = delegate1Pk;
        }
        vm.recordLogs();
        _challengeBatch(auths, pks); // 不 revert
        (uint256 skipped,) = _skipped(vm.getRecordedLogs());

        // 5 × 20 = 100 > totalCap 50：全部保留
        assertEq(skipped, 0);
        assertEq(exitManager.getOutstandingChallenged(1), 100e6);
        for (uint256 i; i < 5; ++i) {
            assertTrue(exitManager.isChallenged(1, keccak256(abi.encode("q", i))));
            assertEq(exitManager.getChallengeMandate(1, keccak256(abi.encode("q", i))), h);
        }
        assertEq(exitManager.getExit(user1).claimable, 0);
    }

    function test_exit_settledButUnreleased_doesNotBlockLaterChallenges() public {
        (, bytes32 h) = _registerDefault(40e6, 50e6);
        _requestExit(100e6);

        X402Types.LockAuthorization memory c1 = _liveAuth(bytes32("c1"), 40e6);
        _challengeOneAuth(c1, delegate1Pk);
        // c1 全額結算（spent = 40e6），但尚未釋放
        assertEq(_reasonOf(_itemSignedBy(c1, 40e6, delegate1Pk)), 0);
        assertEq(vault.getMandateSpent(h), 40e6);

        // 之後的委派挑戰照常保留（額度還沒用完）
        vm.recordLogs();
        _challengeOneAuth(_liveAuth(bytes32("c2"), 10e6), delegate1Pk);
        _challengeOneAuth(_liveAuth(bytes32("c3"), 1), delegate1Pk);
        (uint256 skipped,) = _skipped(vm.getRecordedLogs());
        assertEq(skipped, 0, "legit later challenges must not be skipped");
        assertEq(exitManager.getOutstandingChallenged(1), 40e6 + 10e6 + 1);
        assertEq(_release(bytes32("c1")), 40e6, "settled challenge is released");
    }

    function test_exit_mixedBatch_ownerAndDelegate_allReserved() public {
        (, bytes32 h) = _registerDefault(40e6, 50e6);
        _requestExit(100e6);

        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](4);
        uint256[] memory pks = new uint256[](4);
        auths[0] = _liveAuth(bytes32("c1"), 40e6);
        pks[0] = delegate1Pk;
        auths[1] = _liveAuth(bytes32("c2"), 40e6); // 超過 totalCap 也保留
        pks[1] = delegate1Pk;
        auths[2] = _liveAuth(bytes32("c3"), 5e6);
        pks[2] = delegate1Pk;
        auths[3] = _liveAuth(bytes32("own"), 10e6); // 擁有者本人簽
        pks[3] = user1Pk;
        vm.recordLogs();
        _challengeBatch(auths, pks);
        (uint256 skipped,) = _skipped(vm.getRecordedLogs());
        assertEq(skipped, 0);
        assertEq(exitManager.getOutstandingChallenged(1), 95e6);
        assertEq(exitManager.getChallengeMandate(1, bytes32("c2")), h);
        assertEq(exitManager.getChallengeMandate(1, bytes32("own")), bytes32(0));

        // c1 結算後釋放
        assertEq(_reasonOf(_itemSignedBy(auths[0], 2e6, delegate1Pk)), 0);
        assertEq(_release(bytes32("c1")), 40e6);
        assertEq(exitManager.getOutstandingChallenged(1), 55e6);
    }

    function test_exit_idempotent_noDoubleCount_noRepeatSkipEvent() public {
        (, bytes32 h) = _registerDefault(40e6, 50e6);
        _requestExit(100e6);
        X402Types.LockAuthorization memory c1 = _liveAuth(bytes32("c1"), 40e6);
        _challengeOneAuth(c1, delegate1Pk);
        _challengeOneAuth(c1, delegate1Pk);
        assertEq(exitManager.getOutstandingChallenged(1), 40e6);

        // 已經計過的憑證，在額度用完之後重送也不會被當成「略過」
        assertEq(_reasonOf(_delegated(bytes32("all"), 40e6, 40e6)), 0);
        assertEq(_reasonOf(_delegated(bytes32("all2"), 10e6, 10e6)), 0);
        assertEq(vault.getMandateSpent(h), 50e6);
        vm.recordLogs();
        _challengeOneAuth(c1, delegate1Pk);
        (uint256 skipped,) = _skipped(vm.getRecordedLogs());
        assertEq(skipped, 0);
        assertEq(exitManager.getOutstandingChallenged(1), 40e6);
    }

    function test_exit_revoked_beyondBoundSkipped_withinBoundAccepted() public {
        (X402Types.SpendingMandate memory m,) = _registerDefault(10e6, 50e6);
        _requestExit(100e6);
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        vm.warp(claimableAt - 1 hours); // 接近可領取時間才撤銷：界線落在 claimableAt 附近
        vm.prank(user1);
        vault.revokeMandate(m);
        uint256 bound = block.timestamp + 3600 + 600;
        assertTrue(bound >= claimableAt - 4 hours, "test setup: bound must reach the live region");

        X402Types.LockAuthorization memory inB = _makeLockAuth(bytes32("in"), 10e6);
        inB.expiresAt = bound; // 界線內
        X402Types.LockAuthorization memory outB = _makeLockAuth(bytes32("out"), 10e6);
        outB.expiresAt = bound + 1; // 超出界線：之後必定結算不了 → 略過
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](2);
        auths[0] = inB;
        auths[1] = outB;
        uint256[] memory pks = new uint256[](2);
        pks[0] = delegate1Pk;
        pks[1] = delegate1Pk;
        vm.recordLogs();
        _challengeBatch(auths, pks);
        (uint256 skipped, uint8 why) = _skipped(vm.getRecordedLogs());
        assertEq(skipped, 1);
        assertEq(why, 1, "revoked beyond bound");
        assertTrue(exitManager.isChallenged(1, bytes32("in")));
        assertFalse(exitManager.isChallenged(1, bytes32("out")));
        assertEq(exitManager.getOutstandingChallenged(1), 10e6);
    }

    function test_exit_release_afterRevoke_beyondBound() public {
        (X402Types.SpendingMandate memory m,) = _registerDefault(10e6, 50e6);
        _requestExit(100e6);
        X402Types.LockAuthorization memory c1 = _liveAuth(bytes32("c1"), 10e6);
        _challengeOneAuth(c1, delegate1Pk);
        assertEq(_release(bytes32("c1")), 0, "not releasable before revoke");

        vm.prank(user1);
        vault.revokeMandate(m); // 憑證期限（T0 + 48h）遠超出 revokedAt + 1h10m
        assertEq(_release(bytes32("c1")), 10e6);
        assertEq(exitManager.getOutstandingChallenged(1), 0);
        assertEq(_release(bytes32("c1")), 0, "release is idempotent");
    }

    function test_exit_release_revokeBoundary_viaView() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        assertFalse(vault.mandateReleasable(h, type(uint64).max), "not revoked: never releasable by time bound");
        vm.prank(user1);
        vault.revokeMandate(m);
        uint256 edge = block.timestamp + 3600 + 600 + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW();
        assertFalse(vault.mandateReleasable(h, edge), "settleDeadline at the bound is still settleable");
        assertTrue(vault.mandateReleasable(h, edge + 1), "one second beyond the bound");
    }

    function test_exit_release_exhaustedIsNotReleasable() public {
        (, bytes32 h) = _registerDefault(10e6, 10e6);
        assertEq(_reasonOf(_delegated(bytes32("all"), 10e6, 10e6)), 0);
        assertFalse(vault.mandateReleasable(h, block.timestamp + 1 days), "exhausted alone never releases");
    }

    /// 審計 20261203 第 2 項的修法：額度用完不再提早釋放（擁有者可以自己用完額度）
    function test_exit_exhaustedAfterChallenge_holdsUntilDeadline() public {
        (, bytes32 h) = _registerDefault(40e6, 50e6);
        _requestExit(100e6);
        X402Types.LockAuthorization memory c1 = _liveAuth(bytes32("c1"), 40e6);
        X402Types.LockAuthorization memory c2 = _liveAuth(bytes32("c2"), 10e6);
        _challengeOneAuth(c1, delegate1Pk);
        _challengeOneAuth(c2, delegate1Pk);

        assertEq(_reasonOf(_delegated(bytes32("u1"), 40e6, 40e6)), 0);
        assertEq(_reasonOf(_delegated(bytes32("u2"), 10e6, 10e6)), 0);
        assertEq(vault.getMandateSpent(h), 50e6);
        assertEq(_release(bytes32("c1")), 0, "exhausted: still held");
        assertEq(_release(bytes32("c2")), 0);
        assertEq(exitManager.getOutstandingChallenged(1), 50e6);

        // 過了結算期限才釋放
        vm.warp(uint256(exitManager.getChallengeInfo(1, bytes32("c1")).settleDeadline) + 1);
        assertEq(_release(bytes32("c1")), 40e6);
        assertEq(_release(bytes32("c2")), 10e6);
        assertEq(exitManager.getOutstandingChallenged(1), 0);
    }

    function test_exit_exhaustedMandate_challengeSkipped() public {
        (, bytes32 h) = _registerDefault(10e6, 10e6);
        assertEq(_reasonOf(_delegated(bytes32("all"), 10e6, 10e6)), 0);
        assertEq(vault.getMandateSpent(h), 10e6);
        _requestExit(100e6);
        vm.recordLogs();
        _challengeOneAuth(_liveAuth(bytes32("c1"), 10e6), delegate1Pk);
        (uint256 skipped, uint8 why) = _skipped(vm.getRecordedLogs());
        assertEq(skipped, 1);
        assertEq(why, 3, "exhausted");
        assertEq(exitManager.getOutstandingChallenged(1), 0);
        assertFalse(exitManager.isChallenged(1, bytes32("c1")), "skipped: not marked");
    }

    function test_exit_staticChecks_revert() public {
        _registerDefault(10e6, 50e6);
        X402Types.SpendingMandate memory m2 = _mandate(user2, delegate2, 10e6, 50e6);
        _registerMandate(user2Pk, delegate2Pk, m2);
        _requestExit(100e6);

        // 簽名者不是已登記的委派金鑰：沿用原本的錯誤
        (, uint256 stranger) = makeAddrAndKey("stranger");
        X402Types.LockAuthorization memory a = _liveAuth(bytes32("s5"), 1e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__InvalidUserSignature.selector, a.macaroonId));
        this.challengeExternal(a, stranger);

        // 11：別人的委派金鑰簽 user1 的憑證
        a = _liveAuth(bytes32("s11"), 1e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__MandateRejected.selector, a.macaroonId, R_OWNER));
        this.challengeExternal(a, delegate2Pk);
        // 12
        a = _liveAuth(bytes32("s12"), 10e6 + 1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__MandateRejected.selector, a.macaroonId, R_PER_LOCK));
        this.challengeExternal(a, delegate1Pk);
        // 16：期限超出委託範圍（上界）
        a = _liveAuth(bytes32("s16"), 1e6);
        a.expiresAt = block.timestamp + 7 days + 3600 + 1;
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__MandateRejected.selector, a.macaroonId, R_TIME));
        this.challengeExternal(a, delegate1Pk);
        // 16：期限不晚於 validAfter（下界）；改用 validAfter 在遠處的新委託
        (address d5, uint256 d5Pk) = makeAddrAndKey("delegate5");
        X402Types.SpendingMandate memory m5 = _mandate(user1, d5, 10e6, 50e6);
        m5.validAfter = uint64(block.timestamp + 3 days);
        _registerMandate(user1Pk, d5Pk, m5);
        a = _liveAuth(bytes32("s16b"), 1e6);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__MandateRejected.selector, a.macaroonId, R_TIME));
        this.challengeExternal(a, d5Pk);

        assertEq(exitManager.getOutstandingChallenged(1), 0);
    }

    /// @dev 讓 expectRevert 作用在 exitManager.challenge：測試合約本身發出外部呼叫
    function challengeExternal(X402Types.LockAuthorization calldata a, uint256 signerPk) external {
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = a;
        uint256[] memory pks = new uint256[](1);
        pks[0] = signerPk;
        _challengeBatch(auths, pks);
    }

    struct ChallengeView {
        uint8 reason;
        bytes32 mandateHash;
        bool exhausted;
        bool beyond;
    }

    function _view(X402Types.LockAuthorization memory a, uint256 signerPk) internal view returns (ChallengeView memory v) {
        (v.reason, v.mandateHash, v.exhausted, v.beyond) =
            vault.delegatedChallengeView(a, _signLockAuth(signerPk, a));
    }

    function test_exit_delegatedChallengeView_fields() public {
        (X402Types.SpendingMandate memory m, bytes32 h) = _registerDefault(10e6, 50e6);
        X402Types.LockAuthorization memory a = _makeLockAuth(bytes32("v1"), 10e6);

        ChallengeView memory v = _view(a, delegate1Pk);
        assertEq(v.reason, 0);
        assertEq(v.mandateHash, h);
        assertFalse(v.exhausted);
        assertFalse(v.beyond);

        // 靜態檢查不看 block.timestamp 與額度：validAfter 在未來也是 0
        // （13 只在結算時才判斷，挑戰時之後可能成立）
        (X402Types.SpendingMandate memory mf, bytes32 hf, uint256 pkf) = _futureMandate();
        X402Types.LockAuthorization memory af = _makeLockAuth(bytes32("v2"), 1e6);
        af.expiresAt = uint256(mf.validAfter) + 100;
        v = _view(af, pkf);
        assertEq(v.reason, 0);
        assertEq(v.mandateHash, hf);

        // 簽名者未登記 → 5（hash 為 0）；簽名格式錯誤 → 5
        (, uint256 stranger) = makeAddrAndKey("stranger");
        v = _view(a, stranger);
        assertEq(v.reason, 5);
        assertEq(v.mandateHash, bytes32(0));
        (uint8 reason,,,) = vault.delegatedChallengeView(a, hex"00");
        assertEq(reason, 5);

        // 撤銷後：超出界線者 beyond = true，界線上不算
        vm.prank(user1);
        vault.revokeMandate(m);
        a.expiresAt = block.timestamp + 3600 + 600 + 1;
        v = _view(a, delegate1Pk);
        assertEq(v.reason, 0);
        assertTrue(v.beyond);
        a.expiresAt = block.timestamp + 3600 + 600;
        assertFalse(_view(a, delegate1Pk).beyond);
    }

    function _futureMandate() internal returns (X402Types.SpendingMandate memory m, bytes32 h, uint256 pk) {
        address d;
        (d, pk) = makeAddrAndKey("delegateFuture");
        m = _mandate(user1, d, 10e6, 50e6);
        m.validAfter = uint64(block.timestamp + 1 days);
        h = _registerMandate(user1Pk, pk, m);
    }

    function test_exit_finalize_endToEnd() public {
        _registerDefault(40e6, 50e6);
        _requestExit(1_000e6);
        X402Types.LockAuthorization memory c1 = _liveAuth(bytes32("c1"), 40e6);
        _challengeOneAuth(c1, delegate1Pk);
        assertEq(exitManager.getOutstandingChallenged(1), 40e6);

        // 領取：保留被挑戰的 40e6，其餘 960e6 付給擁有者
        vm.warp(exitManager.getExit(user1).claimableAt);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - before, 960e6);
        assertEq(vault.getUserBalance(user1), 40e6);
    }

    // ── Exit 的 fuzz：委派挑戰保留全額（不少保留） ──

    /// forge-config: default.fuzz.runs = 128
    function testFuzz_exit_delegatedChallengesReserveFullCap(uint256 totalCapIn, uint256[6] memory caps) public {
        uint256 totalCap = bound(totalCapIn, 1e6, 80e6);
        uint256 perLock = totalCap;
        (, bytes32 h) = _registerDefault(perLock, totalCap);
        _requestExit(100e6);

        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](6);
        uint256[] memory pks = new uint256[](6);
        uint256 expectOutstanding;
        for (uint256 i; i < 6; ++i) {
            uint256 cap = bound(caps[i], 1, perLock);
            auths[i] = _liveAuth(keccak256(abi.encode("fe", i)), cap);
            pks[i] = delegate1Pk;
            expectOutstanding += cap;
        }
        _challengeBatch(auths, pks); // 任何組合都不 revert
        assertEq(exitManager.getOutstandingChallenged(1), expectOutstanding);
        for (uint256 i; i < 6; ++i) assertEq(exitManager.getChallengeMandate(1, auths[i].macaroonId), h);
    }
}
