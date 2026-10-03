// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {CrossChainSettlement} from "../src/CrossChainSettlement.sol";

contract CrossChainSettlementTest is TestSetup {
    function setUp() public override {
        super.setUp();
        _wireFrozenModules();
    }

    function test_solverDeposit() public {
        // Vault 需要持有 USDC 才能 creditUser 有意義（帳務記錄層面）
        usdc.mint(address(vault), 1000e6);

        bytes32 intentId = keccak256("intent1");
        bytes32 cctpHash = keccak256("cctp1");

        vm.prank(address(solverContract));
        crossChain.solverDeposit(intentId, solver1, user1, 900e6, 100e6, cctpHash);

        // user1 入帳 800, 國庫入帳 100
        assertEq(vault.getUserBalance(user1), 800e6);
        assertEq(vault.getTreasuryBalance(), 100e6);
        assertTrue(crossChain.isCctpMessageProcessed(cctpHash));
        assertEq(crossChain.getSolverPendingReimbursement(solver1), 900e6);
    }

    function test_solverDeposit_revert_duplicateCctp() public {
        usdc.mint(address(vault), 2000e6);

        bytes32 cctpHash = keccak256("cctp-dup");

        vm.prank(address(solverContract));
        crossChain.solverDeposit(keccak256("i1"), solver1, user1, 100e6, 10e6, cctpHash);

        vm.prank(address(solverContract));
        vm.expectRevert(abi.encodeWithSelector(CrossChainSettlement.CrossChain__CctpAlreadyProcessed.selector, cctpHash));
        crossChain.solverDeposit(keccak256("i2"), solver1, user1, 100e6, 10e6, cctpHash);
    }

    function test_solverDeposit_revert_unauthorized() public {
        vm.prank(user1);
        vm.expectRevert(CrossChainSettlement.CrossChain__UnauthorizedCaller.selector);
        crossChain.solverDeposit(bytes32(0), solver1, user1, 100e6, 10e6, bytes32(0));
    }

    function test_solverDeposit_revert_feeExceedsGross() public {
        vm.prank(address(solverContract));
        vm.expectRevert(abi.encodeWithSelector(CrossChainSettlement.CrossChain__FeeExceedsGross.selector, 200e6, 100e6));
        crossChain.solverDeposit(keccak256("x"), solver1, user1, 100e6, 200e6, keccak256("y"));
    }

    function test_solverDeposit_zeroFee() public {
        usdc.mint(address(vault), 500e6);

        vm.prank(address(solverContract));
        crossChain.solverDeposit(keccak256("no-fee"), solver1, user1, 500e6, 0, keccak256("c1"));

        assertEq(vault.getUserBalance(user1), 500e6);
        assertEq(vault.getTreasuryBalance(), 0);
    }
}
