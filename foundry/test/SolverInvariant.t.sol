// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {TestSetup} from "./helpers/TestSetup.sol";
import {Solver} from "../src/Solver.sol";
import {ISolver} from "../src/interface/ISolver.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";

/**
 * @title SolverInvariantTest
 * @dev Solver 合約持有真實 USDC 流動性，卻長期缺少償付不變式檢驗 —
 *      F9（報銷無授權/無冪等/金額不設限）與 F10（墊付記帳與實際轉出額不符）
 *      都是在這個檢驗空白中存活下來的。
 *
 *      核心不變式：Σ 所有 Solver 的 availableLiquidity <= Solver 合約實際持有的 USDC
 *
 *      為何是 <= 而非 ==：
 *        墊付後至 CCTP 報銷到帳前，資金在途（pendingReimbursement），
 *        此時帳上可用流動性低於實際持有屬正常。
 *        但**可用流動性一旦超過實際持有，Solver 就能提走不屬於自己的錢**。
 */
contract SolverHandler is Test {
    Solver public solverContract;
    MockUSDC public usdc;
    address public reporter;

    address[] public solvers;
    bytes32[] public liveIntents;

    uint256 private _intentCounter;

    constructor(Solver solverContract_, MockUSDC usdc_, address reporter_, address[] memory solvers_) {
        solverContract = solverContract_;
        usdc = usdc_;
        reporter = reporter_;
        solvers = solvers_;
    }

    function allSolvers() external view returns (address[] memory) {
        return solvers;
    }

    // ── Actions ─────────────────────────────────

    function depositLiquidity(uint256 solverSeed, uint256 amount) external {
        address s = solvers[solverSeed % solvers.length];
        amount = bound(amount, 1e6, 100_000e6);

        usdc.mint(s, amount);
        vm.startPrank(s);
        usdc.approve(address(solverContract), amount);
        solverContract.depositLiquidity(amount);
        vm.stopPrank();
    }

    function withdrawLiquidity(uint256 solverSeed, uint256 amount) external {
        address s = solvers[solverSeed % solvers.length];
        uint256 avail = solverContract.getSolverInfo(s).availableLiquidity;
        if (avail == 0) return;
        amount = bound(amount, 1, avail);

        vm.prank(s);
        solverContract.withdrawLiquidity(amount);
    }

    function fulfillIntent(uint256 solverSeed, uint256 gross, uint256 feeSeed) external {
        address s = solvers[solverSeed % solvers.length];
        uint256 avail = solverContract.getSolverInfo(s).availableLiquidity;
        if (avail < 10) return;

        // outlay = gross - solverSpread，必須 <= availableLiquidity
        gross = bound(gross, 10, avail);
        uint256 platformFee = bound(feeSeed, 0, gross / 100);
        uint256 solverSpread = bound(feeSeed >> 8, 0, gross / 100);
        if (platformFee + solverSpread >= gross) return;
        if (gross - solverSpread > avail) return;

        bytes32 intentId = keccak256(abi.encodePacked("inv-intent", _intentCounter++));

        vm.prank(s);
        solverContract.fulfillIntent(ISolver.FulfillIntent({
            intentId: intentId,
            sourceDomain: 0,
            destinationDomain: 6,
            user: address(uint160(0x1000 + (solverSeed % 5))),
            grossAmount: gross,
            platformFee: platformFee,
            solverSpread: solverSpread,
            cctpNonce: uint64(_intentCounter),
            sourceBlockNumber: block.number,
            sourceBlockTimestamp: block.timestamp
        }));

        liveIntents.push(intentId);
    }

    /// @dev 模擬 CCTP 於目標鏈 mint USDC 至本合約後，見證者確認報銷
    function confirmReimbursement(uint256 intentSeed) external {
        if (liveIntents.length == 0) return;
        bytes32 intentId = liveIntents[intentSeed % liveIntents.length];
        if (solverContract.isIntentReimbursed(intentId)) return;

        uint256 due = solverContract.getIntentReimbursementDue(intentId);
        if (due == 0) return;

        // CCTP 實際到帳
        usdc.mint(address(solverContract), due);

        vm.prank(reporter);
        solverContract.confirmReimbursement(intentId, uint64(intentSeed), due);
    }
}

contract SolverInvariantTest is TestSetup {
    SolverHandler handler;

    function setUp() public override {
        super.setUp();
        _wireFrozenModules();

        address solver2 = makeAddr("inv-solver2");
        vm.prank(owner);
        solverContract.addSolver(solver2);

        address[] memory list = new address[](2);
        list[0] = solver1;
        list[1] = solver2;

        handler = new SolverHandler(solverContract, usdc, reimbursementReporter, list);
        targetContract(address(handler));
    }

    /// @dev 帳上可用流動性總額不得超過合約實際持有的 USDC
    function invariant_solverLiquidityBacked() public view {
        address[] memory list = handler.allSolvers();
        uint256 totalAvailable;
        for (uint256 i; i < list.length; ++i) {
            totalAvailable += solverContract.getSolverInfo(list[i]).availableLiquidity;
        }
        assertLe(
            totalAvailable,
            usdc.balanceOf(address(solverContract)),
            "solver liquidity not backed by held USDC"
        );
    }
}
