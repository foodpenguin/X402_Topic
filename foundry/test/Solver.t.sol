// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Solver} from "../src/Solver.sol";
import {ISolver} from "../src/interface/ISolver.sol";

contract SolverTest is TestSetup {
    function setUp() public override {
        super.setUp();
        _wireFrozenModules();
    }

    // ── Admin ──────────────────────────────────

    function test_addSolver() public {
        address newSolver = makeAddr("newSolver");
        vm.prank(owner);
        solverContract.addSolver(newSolver);
        assertTrue(solverContract.isAuthorizedSolver(newSolver));
    }

    function test_removeSolver() public {
        vm.prank(owner);
        solverContract.removeSolver(solver1);
        assertFalse(solverContract.isAuthorizedSolver(solver1));
    }

    function test_addSolver_revert_alreadyAuthorized() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__AlreadyAuthorized.selector, solver1));
        solverContract.addSolver(solver1);
    }

    // ── 流動性 ─────────────────────────────────

    function test_depositLiquidity() public {
        vm.startPrank(solver1);
        usdc.approve(address(solverContract), 10_000e6);
        solverContract.depositLiquidity(10_000e6);
        vm.stopPrank();

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.totalLiquidity, 10_000e6);
        assertEq(info.availableLiquidity, 10_000e6);
    }

    function test_withdrawLiquidity() public {
        _depositSolverLiquidity(10_000e6);

        uint256 balBefore = usdc.balanceOf(solver1);
        vm.prank(solver1);
        solverContract.withdrawLiquidity(5_000e6);

        assertEq(usdc.balanceOf(solver1), balBefore + 5_000e6);
        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.availableLiquidity, 5_000e6);
    }

    function test_withdrawLiquidity_revert_insufficient() public {
        _depositSolverLiquidity(1_000e6);

        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__InsufficientLiquidity.selector, 1_000e6, 5_000e6));
        solverContract.withdrawLiquidity(5_000e6);
    }

    // ── fulfillIntent ──────────────────────────

    function test_fulfillIntent() public {
        _depositSolverLiquidity(10_000e6);

        ISolver.FulfillIntent memory intent = ISolver.FulfillIntent({
            intentId: keccak256("intent1"),
            sourceDomain: 0,
            destinationDomain: 6,
            user: user1,
            grossAmount: 1000e6,
            platformFee: 10e6,
            solverSpread: 5e6,
            cctpNonce: 1,
            sourceBlockNumber: 100,
            sourceBlockTimestamp: block.timestamp
        });

        vm.prank(solver1);
        solverContract.fulfillIntent(intent);

        assertTrue(solverContract.isIntentFulfilled(intent.intentId));

        // 使用者餘額增加: net = 1000 - 10 - 5 = 985
        assertEq(vault.getUserBalance(user1), 985e6);

        // 國庫: platformFee = 10
        assertEq(vault.getTreasuryBalance(), 10e6);

        // Solver 流動性減少
        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.totalFulfilled, 1000e6);
        assertEq(info.totalSpreadEarned, 5e6);
    }

    function test_fulfillIntent_revert_duplicateIntent() public {
        _depositSolverLiquidity(10_000e6);

        ISolver.FulfillIntent memory intent = _makeIntent("dup", 500e6);

        vm.prank(solver1);
        solverContract.fulfillIntent(intent);

        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__IntentAlreadyFulfilled.selector, intent.intentId));
        solverContract.fulfillIntent(intent);
    }

    function test_fulfillIntent_revert_notAuthorized() public {
        address fakeAddr = makeAddr("fake");
        ISolver.FulfillIntent memory intent = _makeIntent("x", 100e6);

        vm.prank(fakeAddr);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, fakeAddr));
        solverContract.fulfillIntent(intent);
    }

    // ── confirmReimbursement ───────────────────

    function test_confirmReimbursement() public {
        _depositSolverLiquidity(10_000e6);

        ISolver.FulfillIntent memory intent = _makeIntent("reimburse", 1000e6);
        vm.prank(solver1);
        solverContract.fulfillIntent(intent);

        // 報銷（F9: 僅限指定的報銷見證者呼叫，金額須等於應報銷額）
        vm.prank(reimbursementReporter);
        solverContract.confirmReimbursement(intent.intentId, 1, 1000e6);

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.pendingReimbursement, 0);
    }

    // ── 分頁查詢 ───────────────────────────────

    function test_getAuthorizedSolvers() public view {
        (address[] memory solvers, uint256 total) = solverContract.getAuthorizedSolvers(0, 10);
        assertEq(total, 1);
        assertEq(solvers[0], solver1);
    }

    // ── Helpers ─────────────────────────────────

    function _depositSolverLiquidity(uint256 amount) internal {
        vm.startPrank(solver1);
        usdc.approve(address(solverContract), amount);
        solverContract.depositLiquidity(amount);
        vm.stopPrank();
    }

    function _makeIntent(string memory seed, uint256 gross) internal view returns (ISolver.FulfillIntent memory) {
        return ISolver.FulfillIntent({
            intentId: keccak256(bytes(seed)),
            sourceDomain: 0,
            destinationDomain: 6,
            user: user1,
            grossAmount: gross,
            platformFee: gross / 100, // 1%
            solverSpread: gross / 200, // 0.5%
            cctpNonce: 1,
            sourceBlockNumber: 100,
            sourceBlockTimestamp: block.timestamp
        });
    }
}
