// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Solver} from "../src/Solver.sol";
import {ISolver} from "../src/interface/ISolver.sol";

/**
 * @title SolverSecurityTest
 * @dev F9 迴歸測試 — confirmReimbursement 授權/冪等/金額上限
 *
 * 修復前的攻擊路徑（可直接掏空 Solver 合約的 USDC）:
 *   1. confirmReimbursement 無任何存取控制 → 任何人可呼叫
 *   2. 無冪等保護 → 同一 intentId 可無限次重放
 *   3. amount 由呼叫者自由指定，直接累加至 availableLiquidity/totalLiquidity
 *   4. 不驗證 USDC 是否真的入帳 → 純憑空記帳
 *   → 灌爆 availableLiquidity 後呼叫 withdrawLiquidity 提走真實 USDC
 */
contract SolverSecurityTest is TestSetup {
    bytes32 constant INTENT_ID = keccak256("intent-sec-1");

    function setUp() public override {
        super.setUp();
        _wireFrozenModules();
        _solverDepositAndFulfill();
    }

    // ── F9-1: 存取控制 ─────────────────────────

    function test_confirmReimbursement_revert_unauthorizedCaller() public {
        address attacker = makeAddr("attacker");

        vm.prank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(Solver.Solver__NotReimbursementReporter.selector, attacker)
        );
        solverContract.confirmReimbursement(INTENT_ID, 1, 1_000_000e6);
    }

    /// @dev 白名單 Solver 本身也不得自行報銷（報銷是對鏈上 CCTP 事件的見證）
    function test_confirmReimbursement_revert_solverCannotSelfReport() public {
        vm.prank(solver1);
        vm.expectRevert(
            abi.encodeWithSelector(Solver.Solver__NotReimbursementReporter.selector, solver1)
        );
        solverContract.confirmReimbursement(INTENT_ID, 1, 1000e6);
    }

    // ── F9-2: 冪等 ─────────────────────────────

    function test_confirmReimbursement_revert_replay() public {
        uint256 due = solverContract.getIntentReimbursementDue(INTENT_ID);

        vm.startPrank(reimbursementReporter);
        solverContract.confirmReimbursement(INTENT_ID, 1, due);

        vm.expectRevert(
            abi.encodeWithSelector(Solver.Solver__IntentAlreadyReimbursed.selector, INTENT_ID)
        );
        solverContract.confirmReimbursement(INTENT_ID, 1, due);
        vm.stopPrank();
    }

    // ── F9-3: 金額上限 ─────────────────────────

    function test_confirmReimbursement_revert_amountMismatch() public {
        uint256 due = solverContract.getIntentReimbursementDue(INTENT_ID);

        vm.prank(reimbursementReporter);
        vm.expectRevert(
            abi.encodeWithSelector(
                Solver.Solver__ReimbursementAmountMismatch.selector, due + 1, due
            )
        );
        solverContract.confirmReimbursement(INTENT_ID, 1, due + 1);
    }

    // ── 正常路徑 ────────────────────────────────

    function test_confirmReimbursement_happyPath() public {
        uint256 due = solverContract.getIntentReimbursementDue(INTENT_ID);
        assertGt(due, 0, "fulfillIntent must record the reimbursement due");

        ISolver.SolverInfo memory before = solverContract.getSolverInfo(solver1);

        vm.prank(reimbursementReporter);
        solverContract.confirmReimbursement(INTENT_ID, 1, due);

        ISolver.SolverInfo memory afterInfo = solverContract.getSolverInfo(solver1);
        assertEq(afterInfo.pendingReimbursement, before.pendingReimbursement - due);
        assertEq(afterInfo.availableLiquidity, before.availableLiquidity + due);
        assertTrue(solverContract.isIntentReimbursed(INTENT_ID));
        assertEq(solverContract.getIntentReimbursementDue(INTENT_ID), 0, "reimbursement due must be cleared");
    }

    // ── 償付：帳上流動性不得超過實際持有 USDC ───

    /// @dev F9 的最終防線：即使記帳出錯，也不得讓 Solver 提走超過合約持有的 USDC
    function test_solvency_liquidityNotExceedingHeldUsdc() public {
        // CCTP 報銷實際到帳（mint 至 Solver 合約）
        uint256 due = solverContract.getIntentReimbursementDue(INTENT_ID);
        usdc.mint(address(solverContract), due);

        vm.prank(reimbursementReporter);
        solverContract.confirmReimbursement(INTENT_ID, 1, due);

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertLe(
            info.availableLiquidity,
            usdc.balanceOf(address(solverContract)),
            "ledger liquidity must not exceed USDC actually held"
        );
    }

    // ── Admin ──────────────────────────────────

    function test_setReimbursementReporter() public {
        address newReporter = makeAddr("newReporter");
        vm.prank(owner);
        solverContract.setReimbursementReporter(newReporter);
        assertEq(solverContract.getReimbursementReporter(), newReporter);
    }

    function test_setReimbursementReporter_revert_notOwner() public {
        vm.prank(solver1);
        vm.expectRevert();
        solverContract.setReimbursementReporter(solver1);
    }

    // ── Helpers ─────────────────────────────────

    function _solverDepositAndFulfill() private {
        vm.startPrank(solver1);
        usdc.approve(address(solverContract), 10_000e6);
        solverContract.depositLiquidity(10_000e6);

        ISolver.FulfillIntent memory intent = ISolver.FulfillIntent({
            intentId: INTENT_ID,
            sourceDomain: 0,
            destinationDomain: 6,
            user: user1,
            grossAmount: 1000e6,
            platformFee: 5e6,
            solverSpread: 5e6,
            cctpNonce: 42,
            sourceBlockNumber: 100,
            sourceBlockTimestamp: block.timestamp
        });
        solverContract.fulfillIntent(intent);
        vm.stopPrank();
    }
}
