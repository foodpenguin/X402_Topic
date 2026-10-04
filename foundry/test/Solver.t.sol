// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SolverFixture} from "./helpers/SolverFixture.sol";
import {Solver} from "../src/Solver.sol";
import {ISolver} from "../src/interface/ISolver.sol";
import {IVault} from "../src/interface/IVault.sol";

/// @dev 跨鏈入金與 Solver 墊付的功能測試（規格 v3 §12）
contract SolverTest is SolverFixture {
    bytes32 constant SALT = keccak256("salt-1");

    // ── 初始化 ─────────────────────────────────

    function test_initialize_values() public view {
        assertEq(solverContract.getVault(), address(vault));
        assertEq(solverContract.getUSDC(), address(usdc));
        assertEq(solverContract.getMessageTransmitter(), address(messageTransmitter));
        assertEq(solverContract.getTokenMessenger(), address(tokenMessenger));
        assertEq(solverContract.localDomain(), LOCAL_DOMAIN);
        (uint256 fee, uint256 spread) = solverContract.getFees();
        assertEq(fee, PLATFORM_FEE_BPS);
        assertEq(spread, SOLVER_SPREAD_BPS);
        assertEq(solverContract.owner(), owner);
        assertEq(solverContract.getRemoteTokenMessenger(SOURCE_DOMAIN), _b32(address(srcTokenMessenger)));
    }

    function test_initialize_revert_zeroAddress() public {
        Solver impl = new Solver();
        vm.expectRevert(Solver.Solver__ZeroAddress.selector);
        new ERC1967Proxy(
            address(impl),
            abi.encodeCall(
                Solver.initialize, (address(usdc), address(0), address(messageTransmitter), address(tokenMessenger), 0, 0, owner)
            )
        );
    }

    function test_initialize_revert_twice() public {
        vm.expectRevert();
        solverContract.initialize(address(usdc), address(vault), address(messageTransmitter), address(tokenMessenger), 0, 0, owner);
    }

    /// @dev 跨鏈不需要任何 Vault 角色
    function test_solverHoldsNoVaultRole() public view {
        assertEq(vault.getAuthorizedContract(vault.ROLE_CROSS_CHAIN()), address(0));
        assertEq(vault.getAuthorizedContract(vault.ROLE_PAYMENT_GATEWAY()), address(0));
    }

    // ── 白名單 ─────────────────────────────────

    function test_addSolver() public {
        address s = makeAddr("newSolver");
        vm.expectEmit(true, false, false, false);
        emit ISolver.SolverAdded(s);
        vm.prank(owner);
        solverContract.addSolver(s);
        assertTrue(solverContract.isAuthorizedSolver(s));
        (address[] memory list, uint256 total) = solverContract.getAuthorizedSolvers(0, 10);
        assertEq(total, 2);
        assertEq(list[1], s);
    }

    function test_addSolver_revert_notOwner() public {
        vm.prank(solver1);
        vm.expectRevert();
        solverContract.addSolver(makeAddr("x"));
    }

    function test_addSolver_revert_alreadyAuthorized() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__AlreadyAuthorized.selector, solver1));
        solverContract.addSolver(solver1);
    }

    function test_removeSolver() public {
        vm.prank(owner);
        solverContract.removeSolver(solver1);
        assertFalse(solverContract.isAuthorizedSolver(solver1));
        (, uint256 total) = solverContract.getAuthorizedSolvers(0, 10);
        assertEq(total, 0);
    }

    function test_removeSolver_revert_notAuthorized() public {
        address s = makeAddr("x");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, s));
        solverContract.removeSolver(s);
    }

    // ── 流動性 ─────────────────────────────────

    function test_depositLiquidity() public {
        _fundSolver(solver1, 10_000e6);
        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.liquidity, 10_000e6);
        assertEq(solverContract.getTotalLiquidity(), 10_000e6);
        assertEq(usdc.balanceOf(address(solverContract)), 10_000e6);
    }

    function test_depositLiquidity_revert_notAuthorized() public {
        vm.startPrank(user1);
        usdc.approve(address(solverContract), 1e6);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, user1));
        solverContract.depositLiquidity(1e6);
        vm.stopPrank();
    }

    function test_depositLiquidity_revert_zero() public {
        vm.prank(solver1);
        vm.expectRevert(Solver.Solver__ZeroAmount.selector);
        solverContract.depositLiquidity(0);
    }

    function test_withdrawLiquidity() public {
        _fundSolver(solver1, 10_000e6);
        uint256 before = usdc.balanceOf(solver1);
        vm.prank(solver1);
        solverContract.withdrawLiquidity(4_000e6);
        assertEq(usdc.balanceOf(solver1) - before, 4_000e6);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 6_000e6);
        assertEq(solverContract.getTotalLiquidity(), 6_000e6);
    }

    function test_withdrawLiquidity_revert_insufficient() public {
        _fundSolver(solver1, 100e6);
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__InsufficientLiquidity.selector, 100e6, 101e6));
        solverContract.withdrawLiquidity(101e6);
    }

    // ── 報價 ───────────────────────────────────

    function test_quote() public view {
        (uint256 userAmount, uint256 platformFee, uint256 spread) = solverContract.quote(AMOUNT, MAX_FEE);
        assertEq(platformFee, PLATFORM_FEE);
        assertEq(spread, SPREAD);
        assertEq(userAmount, USER_AMOUNT);
    }

    function test_quote_revert_amountTooSmall() public {
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__AmountTooSmall.selector, 50_000, 50_150));
        solverContract.quote(50_000, 50_000);
    }

    function testFuzz_quote_conserves(uint256 amount, uint256 maxFee) public view {
        amount = bound(amount, 1e6, 1_000_000_000e6);
        maxFee = bound(maxFee, 0, amount / 2);
        (uint256 userAmount, uint256 platformFee, uint256 spread) = solverContract.quote(amount, maxFee);
        assertEq(userAmount + platformFee + spread + maxFee, amount);
    }

    // ── 墊付 ───────────────────────────────────

    function test_fulfillIntent_creditsBeneficiaryFromSolverLiquidity() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT);
        ISolver.Intent memory intent = _intent(p, user1, SALT);
        bytes32 expectedId = solverContract.computeIntentId(intent);

        uint256 vaultHeld = usdc.balanceOf(address(vault));
        uint256 treasury = vault.getTreasuryBalance();

        vm.expectEmit(true, true, true, true, address(solverContract));
        emit ISolver.IntentFulfilled(expectedId, solver1, user1, SOURCE_DOMAIN, AMOUNT, USER_AMOUNT, PLATFORM_FEE, SPREAD);
        bytes32 id = _fulfill(solver1, intent);
        assertEq(id, expectedId);

        assertEq(vault.getUserBalance(user1), USER_AMOUNT, "beneficiary credited");
        assertEq(vault.getTreasuryBalance() - treasury, PLATFORM_FEE, "platform fee to treasury");
        assertEq(usdc.balanceOf(address(vault)) - vaultHeld, OUTLAY, "real USDC moved into the Vault");

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.liquidity, 1_000e6 - OUTLAY);
        assertEq(info.pending, OUTLAY);
        assertEq(info.totalFronted, AMOUNT);
        assertEq(solverContract.getTotalLiquidity(), 1_000e6 - OUTLAY);

        ISolver.IntentRecord memory rec = solverContract.getIntent(id);
        assertEq(rec.solver, solver1);
        assertEq(rec.outlay, OUTLAY);
        assertEq(uint8(rec.state), uint8(ISolver.IntentState.FRONTED));
    }

    function test_fulfillIntent_revert_notAuthorized() public {
        BurnParams memory p = _burn(user1, SALT);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, user1));
        solverContract.fulfillIntent(_intent(p, user1, SALT));
    }

    function test_fulfillIntent_revert_unsupportedDomain() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT);
        p.sourceDomain = 3;
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__UnsupportedSourceDomain.selector, uint32(3)));
        solverContract.fulfillIntent(_intent(p, user1, SALT));
    }

    function test_fulfillIntent_revert_zeroBeneficiary() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT);
        vm.prank(solver1);
        vm.expectRevert(Solver.Solver__ZeroAddress.selector);
        solverContract.fulfillIntent(_intent(p, address(0), SALT));
    }

    function test_fulfillIntent_revert_duplicate() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT);
        bytes32 id = _fulfill(solver1, _intent(p, user1, SALT));
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__IntentAlreadyProcessed.selector, id));
        solverContract.fulfillIntent(_intent(p, user1, SALT));
    }

    function test_fulfillIntent_revert_insufficientLiquidity() public {
        _fundSolver(solver1, 50e6);
        BurnParams memory p = _burn(user1, SALT);
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__InsufficientLiquidity.selector, 50e6, OUTLAY));
        solverContract.fulfillIntent(_intent(p, user1, SALT));
    }

    // ── 報銷 ───────────────────────────────────

    function test_settle_reimbursesSolverWithMintedAmount() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT);
        bytes32 id = _fulfill(solver1, _intent(p, user1, SALT));
        uint256 userBal = vault.getUserBalance(user1);

        vm.expectEmit(true, true, false, true, address(solverContract));
        emit ISolver.IntentSettled(id, solver1, MINTED, p.nonce);
        bytes32 settledId = _settleMsg(p);
        assertEq(settledId, id);

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.pending, 0);
        assertEq(info.liquidity, 1_000e6 - OUTLAY + MINTED, "liquidity restored with the spread and the unused fee");
        assertEq(info.liquidity - 1_000e6, SPREAD + (MAX_FEE - FEE_EXECUTED), "solver profit");
        assertEq(info.totalReimbursed, MINTED);
        assertEq(uint8(solverContract.getIntent(id).state), uint8(ISolver.IntentState.SETTLED));
        assertEq(vault.getUserBalance(user1), userBal, "beneficiary is not credited twice");
        assertEq(usdc.balanceOf(address(solverContract)), solverContract.getTotalLiquidity());
        assertEq(usdc.balanceOf(cctpFeeRecipient), FEE_EXECUTED);
    }

    function test_settle_direct_whenNotFronted() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes32 expectedId = solverContract.computeIntentId(_intent(p, user1, SALT));
        uint256 treasury = vault.getTreasuryBalance();

        vm.expectEmit(true, true, false, true, address(solverContract));
        emit ISolver.DirectDeposited(expectedId, user1, SOURCE_DOMAIN, MINTED, MINTED - PLATFORM_FEE, PLATFORM_FEE, p.nonce);
        bytes32 id = _settleMsg(p);

        assertEq(id, expectedId);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE, "no solver spread on the standard path");
        assertEq(vault.getTreasuryBalance() - treasury, PLATFORM_FEE);
        assertEq(uint8(solverContract.getIntent(id).state), uint8(ISolver.IntentState.DIRECT));
        assertEq(usdc.balanceOf(address(solverContract)), 0);
        assertEq(solverContract.getTotalLiquidity(), 0);
    }

    function test_settle_revert_replay() public {
        BurnParams memory p = _burn(user1, SALT);
        _settleMsg(p);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(bytes("Nonce already used"));
        solverContract.settle(message, attestation);
    }

    function test_fulfillIntent_revert_afterDirectDeposit() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT);
        bytes32 id = _settleMsg(p);
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__IntentAlreadyProcessed.selector, id));
        solverContract.fulfillIntent(_intent(p, user1, SALT));
    }

    /// @dev 內容完全相同（含 salt）的第二筆燒毀：第一筆報銷 Solver，第二筆直接入帳，不會卡住
    function test_settle_identicalSecondBurn_goesDirect() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p1 = _burn(user1, SALT);
        BurnParams memory p2 = _burn(user1, SALT);
        bytes32 id = _fulfill(solver1, _intent(p1, user1, SALT));

        _settleMsg(p1);
        assertEq(vault.getUserBalance(user1), USER_AMOUNT);
        bytes32 id2 = _settleMsg(p2);
        assertEq(id2, id);
        assertEq(vault.getUserBalance(user1), USER_AMOUNT + MINTED - PLATFORM_FEE);
        assertEq(uint8(solverContract.getIntent(id).state), uint8(ISolver.IntentState.SETTLED));
        assertEq(solverContract.getSolverInfo(solver1).pending, 0);
    }

    /// @dev hookData 不是 (address, bytes32) 時，受益人為來源鏈的呼叫者
    function test_settle_malformedHookData_creditsMessageSender() public {
        BurnParams memory p = _burn(provider1, SALT);
        p.hookData = hex"deadbeef";
        _settleMsg(p);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE, "messageSender (user1) is credited");
        assertEq(vault.getUserBalance(provider1), 0);
    }

    function test_settle_emptyHookData_creditsMessageSender() public {
        BurnParams memory p = _burn(provider1, SALT);
        p.hookData = "";
        _settleMsg(p);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE);
    }

    function test_settle_hookWithZeroBeneficiary_creditsMessageSender() public {
        BurnParams memory p = _burn(address(0), SALT);
        _settleMsg(p);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE);
    }

    // ── 來源鏈的真實燒毀流程（驗證訊息版面與模擬合約一致）──────

    function test_endToEnd_burnOnSource_frontAndSettle() public {
        _fundSolver(solver1, 1_000e6);

        // 使用者在來源鏈燒毀
        vm.recordLogs();
        vm.startPrank(user1);
        usdc.approve(address(srcTokenMessenger), AMOUNT);
        srcTokenMessenger.depositForBurnWithHook(
            AMOUNT,
            LOCAL_DOMAIN,
            _b32(address(solverContract)),
            address(usdc),
            _b32(address(solverContract)),
            MAX_FEE,
            1000,
            abi.encode(provider1, SALT)
        );
        vm.stopPrank();

        // 取出 MessageSent(bytes) 並由「證明服務」填入 nonce 與實際費用
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes memory raw;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == keccak256("MessageSent(bytes)")) raw = abi.decode(logs[i].data, (bytes));
        }
        assertGt(raw.length, 0, "MessageSent emitted");
        bytes32 nonce = keccak256("iris-nonce");
        assembly {
            mstore(add(raw, 44), nonce)                  // header.nonce（offset 12）
            mstore(add(add(raw, 32), 312), FEE_EXECUTED) // body.feeExecuted（148 + 164）
        }

        // Solver 墊付：受益人是 hookData 指定的 provider1
        ISolver.Intent memory intent = ISolver.Intent({
            sourceDomain: SOURCE_DOMAIN,
            messageSender: _b32(user1),
            beneficiary: provider1,
            amount: AMOUNT,
            maxFee: MAX_FEE,
            salt: SALT
        });
        bytes32 id = _fulfill(solver1, intent);
        assertEq(vault.getUserBalance(provider1), USER_AMOUNT);

        vm.prank(relayer);
        bytes32 settled = solverContract.settle(raw, _attest(raw));
        assertEq(settled, id, "intentId recomputed from the attested message matches the fronted intent");
        assertEq(uint8(solverContract.getIntent(id).state), uint8(ISolver.IntentState.SETTLED));
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - OUTLAY + MINTED);
    }

    // ── 管理 ───────────────────────────────────

    function test_setSourceDomain_disable() public {
        vm.prank(owner);
        solverContract.setSourceDomain(SOURCE_DOMAIN, bytes32(0));
        BurnParams memory p = _burn(user1, SALT);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__UnsupportedSourceDomain.selector, SOURCE_DOMAIN));
        solverContract.settle(message, attestation);
    }

    function test_setSourceDomain_revert_notOwner() public {
        vm.prank(solver1);
        vm.expectRevert();
        solverContract.setSourceDomain(3, bytes32(uint256(1)));
    }
}
