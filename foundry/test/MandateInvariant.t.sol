// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {MandateHelpers} from "./helpers/MandateHelpers.sol";
import {Vault} from "../src/Vault.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {X402Types} from "../src/lib/X402Types.sol";

/**
 * @dev 支出委託不變量的 handler（AGENT_MANDATE_PLAN §4.7）：對一份委託隨機發動
 *      委派簽名結算（含各種失敗）、擁有者簽名結算、出金與補款、撤銷、時間推進、Exit 挑戰／結算／釋放。
 *      自己是 TestSetup，建構時佈署整套合約。每次動作都核對「這次結算前後的 mandateSpent」與事件。
 */
contract MandateHandler is MandateHelpers {
    bytes32 public h;
    uint256 public perLock = 20e6;
    uint256 public totalCap = 100e6;
    X402Types.SpendingMandate internal m;

    // ghost
    uint256 public ghostDelegatedSpent; // 經委派簽名成功結算的毛額總和
    uint256 public ghostSettledToProvider; // 所有成功結算（含擁有者簽）的總額
    uint256 public lastSpentAfter;
    uint256 public violations; // 非 0 代表某次動作違反了委託規則（見 _track）

    uint256 private _counter;
    uint256 private _withdrawNonce;
    bool public exitRequested;
    uint256 public challengeReverts;
    X402Types.LockAuthorization[] internal _liveAuths; // 曾送去挑戰的憑證（含被略過的）

    constructor() {
        setUp(); // TestSetup：佈署並接線整套合約
        _initMandateActors();
        m = _mandate(user1, delegate1, perLock, totalCap);
        h = _registerMandate(user1Pk, delegate1Pk, m);
    }

    // ── 結算 ────────────────────────────────

    function settleDelegated(uint256 capSeed, uint256 actualSeed) external {
        uint256 maxCap = bound(capSeed, 1, perLock + 5e6); // 有時超過 maxPerLock（12）
        uint256 actual = bound(actualSeed, 1, maxCap);
        _track(_delegated(_id(), maxCap, actual), actual, true);
    }

    function settleOwnerSigned(uint256 seed) external {
        uint256 actual = bound(seed, 1, 5e6);
        _track(_makeItem(_makeLockAuth(_id(), 5e6), actual), actual, false);
    }

    function settleBadProviderSig(uint256 seed) external {
        uint256 actual = bound(seed, 1, 5e6);
        X402Types.SettlementItem memory it = _delegated(_id(), 5e6, actual);
        it.providerSig = _signUsageReport(delegate1Pk, it.report); // 供應商簽名錯誤（7）
        _track(it, actual, true);
    }

    function settleStranger(uint256 seed) external {
        uint256 actual = bound(seed, 1, 5e6);
        (, uint256 pk) = makeAddrAndKey(string.concat("inv-stranger-", vm.toString(seed % 3)));
        _track(_itemSignedBy(_makeLockAuth(_id(), 5e6), actual, pk), actual, true);
    }

    function topUp(uint256 seed) external {
        uint256 amount = bound(seed, 1e6, 200e6);
        usdc.mint(user1, amount);
        _deposit(user1, amount);
    }

    function withdraw(uint256 seed) external {
        uint256 bal = vault.getAvailableBalance(user1);
        if (bal == 0) return;
        uint256 amount = bound(seed, 1, bal);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, amount, deadline, ++_withdrawNonce);
        vm.prank(user1);
        vault.userWithdraw(amount, deadline, _withdrawNonce, sig);
    }

    function warp(uint256 seconds_) external {
        vm.warp(block.timestamp + bound(seconds_, 1, 3 hours));
    }

    function revoke() external {
        vm.prank(user1);
        vault.revokeMandate(m);
    }

    // ── Exit ────────────────────────────────

    function requestExit(uint256 seed) external {
        if (exitRequested) return;
        uint256 bal = vault.getAvailableBalance(user1);
        if (bal == 0) return;
        vm.prank(user1);
        exitManager.requestExit(bound(seed, 1, bal));
        exitRequested = true;
    }

    /// @dev 一次挑戰 1～6 張憑證（有的會因額度用完或撤銷界線被略過；整批不得 revert）
    function challenge(uint256 capSeed, uint256 offsetSeed, uint256 countSeed) external {
        if (!exitRequested) return;
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        if (block.timestamp >= claimableAt) return;
        // 憑證期限會超出委託範圍時，合約依規則 revert（16）；那不是這個不變量要測的情況
        if (claimableAt + 3 hours > uint256(m.expiresAt) + vault.MAX_MACAROON_TTL()) return;
        uint256 n = bound(countSeed, 1, 6);
        X402Types.LockAuthorization[] memory batch = new X402Types.LockAuthorization[](n);
        for (uint256 i; i < n; ++i) {
            X402Types.LockAuthorization memory a =
                _makeLockAuth(_id(), bound(uint256(keccak256(abi.encode(capSeed, i))), 1, perLock));
            a.expiresAt = claimableAt + bound(offsetSeed, 0, 3 hours);
            _liveAuths.push(a);
            batch[i] = a;
        }
        try this.challengeBatchExternal(batch) {}
        catch {
            ++challengeReverts; // 批次因合約 revert 失敗（例如已過 claimableAt 之外的原因）要被注意到
        }
    }

    function challengeBatchExternal(X402Types.LockAuthorization[] calldata batch) external {
        uint256[] memory pks = new uint256[](batch.length);
        for (uint256 i; i < batch.length; ++i) pks[i] = delegate1Pk;
        _challengeBatch(batch, pks);
    }

    function settleChallenged(uint256 idxSeed, uint256 actualSeed) external {
        if (_liveAuths.length == 0) return;
        X402Types.LockAuthorization memory a = _liveAuths[idxSeed % _liveAuths.length];
        uint256 actual = bound(actualSeed, 1, a.maxCap);
        _track(_itemSignedBy(a, actual, delegate1Pk), actual, true);
    }

    function release(uint256 idxSeed) external {
        if (!exitRequested || _liveAuths.length == 0) return;
        bytes32 id = _liveAuths[idxSeed % _liveAuths.length].macaroonId;
        try this.releaseExternal(id) {} catch {}
    }

    function releaseExternal(bytes32 id) external {
        _release(id);
    }

    // ── 核對 ────────────────────────────────

    // TestSetup 的欄位是 internal：開 getter 給不變量測試
    function vaultC() external view returns (Vault) {
        return vault;
    }

    function exitC() external view returns (ExitManager) {
        return exitManager;
    }

    function usdcBalanceOfVault() external view returns (uint256) {
        return usdc.balanceOf(address(vault));
    }

    function user1p() external view returns (address) {
        return user1;
    }

    function provider1p() external view returns (address) {
        return provider1;
    }

    function liveAuthCount() external view returns (uint256) {
        return _liveAuths.length;
    }

    function liveAuthId(uint256 i) external view returns (bytes32) {
        return _liveAuths[i].macaroonId;
    }

    function liveAuthCap(uint256 i) external view returns (uint256) {
        return _liveAuths[i].maxCap;
    }

    function _id() internal returns (bytes32) {
        return keccak256(abi.encode("inv", ++_counter));
    }

    /// @dev 送出單筆並核對：委派成功 → spent 恰好增加 actual、發 DelegatedSettlementApplied 且 spentAfter 嚴格遞增；
    ///      其他情況（失敗或擁有者簽名）→ spent 完全不變、沒有 DelegatedSettlementApplied
    function _track(X402Types.SettlementItem memory it, uint256 actual, bool delegatedSigner) internal {
        uint256 before = vault.getMandateSpent(h);
        vm.recordLogs();
        (uint256 applied,) = _post(it);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 afterSpent = vault.getMandateSpent(h);

        uint256 delegatedEvents;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == DelegatedSettlementApplied.selector) {
                ++delegatedEvents;
                (, uint256 spentAfter) = abi.decode(logs[i].data, (uint256, uint256));
                if (spentAfter <= lastSpentAfter || spentAfter != afterSpent) ++violations;
                lastSpentAfter = spentAfter;
            }
        }

        // 這份委託的委派金鑰簽名的結算才會動 spent；別的簽名者（stranger 等）簽的在 _checkDelegated 就被拒
        if (applied == 1 && delegatedSigner) {
            if (afterSpent != before + actual || delegatedEvents != 1) ++violations;
            ghostDelegatedSpent += actual;
        } else if (afterSpent != before || delegatedEvents != 0) {
            ++violations;
        }
        if (applied == 1) ghostSettledToProvider += actual;
    }
}

/**
 * @title MandateInvariantTest
 * @dev 支出委託的鏈上不變量（AC-1、AC-3）：
 *   M1 mandateSpent ≤ totalCap（任何 calldata、任何時間順序都不超過）
 *   M2 mandateSpent == 所有成功的委派結算毛額總和；失敗與擁有者簽的結算不動它
 *   M3 DelegatedSettlementApplied.spentAfter 嚴格遞增且等於寫入後的 mandateSpent（handler 逐筆核對，違反計入 violations）
 *   M4 Exit：整體保留額等於仍有效的委派挑戰 cap 之和；仍有效的挑戰保留全額 maxCap（不少保留，審計 20261203 第 3 項）；
 *      已釋放的挑戰必定已結算、已過結算期限、或委託已撤銷且超出撤銷界線（額度用完不釋放，第 2 項）
 *   M5 償付：Vault 持有的 USDC == Σ 帳戶餘額 + 國庫 + 保證金
 */
contract MandateInvariantTest is Test {
    MandateHandler handler;
    Vault vault;
    ExitManager exitManager;

    function setUp() public {
        handler = new MandateHandler();
        vault = handler.vaultC();
        exitManager = handler.exitC();

        targetContract(address(handler));
        bytes4[] memory sel = new bytes4[](12);
        sel[0] = MandateHandler.settleDelegated.selector;
        sel[1] = MandateHandler.settleOwnerSigned.selector;
        sel[2] = MandateHandler.settleBadProviderSig.selector;
        sel[3] = MandateHandler.settleStranger.selector;
        sel[4] = MandateHandler.topUp.selector;
        sel[5] = MandateHandler.withdraw.selector;
        sel[6] = MandateHandler.warp.selector;
        sel[7] = MandateHandler.revoke.selector;
        sel[8] = MandateHandler.requestExit.selector;
        sel[9] = MandateHandler.challenge.selector;
        sel[10] = MandateHandler.settleChallenged.selector;
        sel[11] = MandateHandler.release.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    function invariant_M1_spentNeverExceedsTotalCap() public view {
        assertLe(vault.getMandateSpent(handler.h()), handler.totalCap());
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    function invariant_M2_spentEqualsSuccessfulDelegatedSettlements() public view {
        assertEq(vault.getMandateSpent(handler.h()), handler.ghostDelegatedSpent());
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    function invariant_M3_noPerActionViolation() public view {
        assertEq(handler.violations(), 0, "spentAfter / per-action accounting violated");
        assertEq(handler.challengeReverts(), 0, "a delegated challenge batch must never revert");
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    function invariant_M4_exitReservesFullCap_releasesOnlyWhenUnsettleable() public view {
        bytes32 h = handler.h();
        uint256 sum;
        uint256 n = handler.liveAuthCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = handler.liveAuthId(i);
            if (!exitManager.isChallenged(1, id)) continue;
            assertEq(exitManager.getChallengeMandate(1, id), h, "every recorded delegated challenge is bound to the mandate");
            ExitManager.ChallengeInfo memory info = exitManager.getChallengeInfo(1, id);
            if (info.cap != 0) {
                assertEq(info.cap, handler.liveAuthCap(i), "a live delegated challenge reserves the full maxCap");
                sum += info.cap;
            } else {
                assertTrue(
                    vault.isSettled(id) || block.timestamp > info.settleDeadline
                        || vault.mandateReleasable(h, info.settleDeadline),
                    "released only when settled, past its deadline, or revoked beyond the bound"
                );
            }
        }
        // handler 只做委派挑戰，所以整體保留額也相同
        assertEq(exitManager.getOutstandingChallenged(1), sum);
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 120
    function invariant_M5_solvency() public view {
        MandateHandler hd = handler;
        uint256 held = hd.usdcBalanceOfVault();
        uint256 accounted = vault.getUserBalance(hd.user1p()) + vault.getUserBalance(hd.provider1p())
            + vault.getTreasuryBalance() + vault.getTotalBondHeld();
        assertEq(held, accounted);
        assertEq(vault.getUserBalance(hd.provider1p()), hd.ghostSettledToProvider());
    }
}
