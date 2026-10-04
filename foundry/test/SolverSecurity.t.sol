// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SolverFixture} from "./helpers/SolverFixture.sol";
import {Solver} from "../src/Solver.sol";
import {ISolver} from "../src/interface/ISolver.sol";
import {CctpMessageV2} from "../src/lib/CctpMessageV2.sol";

/**
 * @dev 跨鏈模組的安全性回歸測試。
 *
 * 舊版（凍結模組）的三項缺陷，在新版應不再成立：
 *   CR-XC-01 Solver 被移除後流動性與報銷取不回
 *   CR-XC-02 報銷由受信任的見證者回報，不驗證 USDC 是否實際到帳
 *   CR-XC-03 費率設定了但沒有生效
 * 以及新設計需要守住的性質：受益人與金額只來自已證明的訊息、墊付與報銷一一對應、
 * owner 不能動用 Solver 的流動性。
 */
contract SolverSecurityTest is SolverFixture {
    bytes32 constant SALT = keccak256("salt-sec");
    address attacker;
    uint256 attackerPk;

    function setUp() public override {
        super.setUp();
        (attacker, attackerPk) = makeAddrAndKey("attacker");
        _fundSolver(solver1, 1_000e6);
    }

    // ── CR-XC-01：被移除的 Solver ───────────────

    function test_removedSolver_canStillWithdrawLiquidity() public {
        vm.prank(owner);
        solverContract.removeSolver(solver1);

        uint256 before = usdc.balanceOf(solver1);
        vm.prank(solver1);
        solverContract.withdrawLiquidity(1_000e6);
        assertEq(usdc.balanceOf(solver1) - before, 1_000e6);
    }

    function test_removedSolver_isStillReimbursed_andCanWithdraw() public {
        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));

        vm.prank(owner);
        solverContract.removeSolver(solver1);

        _settleMsg(p);
        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.pending, 0);
        assertEq(info.liquidity, 1_000e6 - OUTLAY + MINTED);

        vm.prank(solver1);
        solverContract.withdrawLiquidity(info.liquidity);
        assertEq(usdc.balanceOf(address(solverContract)), 0);
    }

    function test_removedSolver_cannotFrontOrDeposit() public {
        vm.prank(owner);
        solverContract.removeSolver(solver1);
        BurnParams memory p = _burn(user1, SALT);

        vm.startPrank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, solver1));
        solverContract.fulfillIntent(_intent(p, user1, SALT));
        usdc.approve(address(solverContract), 1e6);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, solver1));
        solverContract.depositLiquidity(1e6);
        vm.stopPrank();
    }

    // ── CR-XC-02：報銷必須有真實到帳的 USDC ─────

    function test_settle_revert_forgedAttestation() public {
        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));
        bytes memory message = _encode(p);
        bytes memory forged = _sign(attackerPk, keccak256(message));

        vm.prank(solver1);
        vm.expectRevert(bytes("Invalid attestation"));
        solverContract.settle(message, forged);
        assertEq(solverContract.getSolverInfo(solver1).pending, OUTLAY, "no reimbursement without a real mint");
    }

    /// @dev 沒有任何函式可以在不經 Circle 鑄幣的情況下增加 Solver 的流動性
    function test_noReimbursementPathWithoutMint() public {
        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));

        // 直接把 USDC 轉進合約不會變成任何人的流動性
        vm.prank(attacker);
        usdc.mint(address(solverContract), 500e6);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - OUTLAY);
        assertEq(solverContract.getTotalLiquidity(), 1_000e6 - OUTLAY);
        assertEq(solverContract.getUnaccounted(), 500e6);
    }

    /// @dev 鑄給別人的訊息不能拿來報銷
    function test_settle_revert_mintRecipientIsNotSolverContract() public {
        BurnParams memory p = _burn(user1, SALT);
        p.mintRecipient = _b32(attacker);
        p.destinationCaller = bytes32(0);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__WrongMintRecipient.selector, _b32(attacker)));
        solverContract.settle(message, attestation);
    }

    /// @dev 不是來自已設定之來源鏈 TokenMessenger 的訊息（任意 CCTP 訊息）不被接受
    function test_settle_revert_senderIsNotRemoteTokenMessenger() public {
        BurnParams memory p = _burn(user1, SALT);
        p.sender = _b32(attacker);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(Solver.Solver__NotBurnMessage.selector);
        solverContract.settle(message, attestation);
    }

    function test_settle_revert_recipientIsNotLocalTokenMessenger() public {
        BurnParams memory p = _burn(user1, SALT);
        p.recipient = _b32(attacker);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(Solver.Solver__NotBurnMessage.selector);
        solverContract.settle(message, attestation);
    }

    function test_settle_revert_wrongDestinationDomain() public {
        BurnParams memory p = _burn(user1, SALT);
        p.destinationDomain = 3;
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__WrongDestination.selector, uint32(3)));
        solverContract.settle(message, attestation);
    }

    function test_settle_revert_unsupportedSourceDomain() public {
        BurnParams memory p = _burn(user1, SALT);
        p.sourceDomain = 3;
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__UnsupportedSourceDomain.selector, uint32(3)));
        solverContract.settle(message, attestation);
    }

    function test_settle_revert_truncatedMessage() public {
        bytes memory message = new bytes(200);
        vm.expectRevert(abi.encodeWithSelector(CctpMessageV2.CctpMessage__TooShort.selector, 200));
        solverContract.settle(message, "");
    }

    // ── CR-XC-03：費率實際生效且有上限 ──────────

    function test_setFees_takesEffect() public {
        vm.prank(owner);
        solverContract.setFees(100, 50); // 1%、0.5%
        (uint256 userAmount, uint256 platformFee, uint256 spread) = solverContract.quote(AMOUNT, MAX_FEE);
        assertEq(platformFee, 1e6);
        assertEq(spread, 0.5e6);
        assertEq(userAmount, AMOUNT - MAX_FEE - 1.5e6);

        BurnParams memory p = _burn(user1, SALT);
        uint256 treasury = vault.getTreasuryBalance();
        _fulfill(solver1, _intent(p, user1, SALT));
        assertEq(vault.getUserBalance(user1), userAmount);
        assertEq(vault.getTreasuryBalance() - treasury, 1e6);
    }

    function test_setFees_revert_aboveCap() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__InvalidFeeRate.selector, 301));
        solverContract.setFees(301, 0);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__InvalidFeeRate.selector, 301));
        solverContract.setFees(0, 301);
        vm.stopPrank();
    }

    function test_setFees_revert_notOwner() public {
        vm.prank(solver1);
        vm.expectRevert();
        solverContract.setFees(0, 0);
    }

    /// @dev 墊付之後才調費率：已墊付項目的報銷不受影響（報銷額只看實際鑄幣）
    function test_feeChangeAfterFronting_doesNotAffectReimbursement() public {
        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));
        vm.prank(owner);
        solverContract.setFees(300, 300);
        _settleMsg(p);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - OUTLAY + MINTED);
    }

    // ── 受益人與金額只來自已證明的訊息 ───────────

    /// @dev 送出 settle 的人不能把款項導向自己
    function test_settleCaller_cannotRedirectFunds() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.prank(attacker);
        solverContract.settle(message, attestation);
        assertEq(vault.getUserBalance(attacker), 0);
        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE);
    }

    /// @dev 竄改已證明訊息的任何欄位都會讓證明失效
    function test_settle_revert_tamperedBeneficiary() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes memory attestation = _attest(_encode(p));
        p.hookData = abi.encode(attacker, SALT);
        bytes memory tampered = _encode(p);
        vm.expectRevert(bytes("Invalid attestation"));
        solverContract.settle(tampered, attestation);
    }

    /// @dev Solver 墊錯受益人：真正的受益人仍在訊息到達時全額入帳，墊錯的損失由該 Solver 自負
    function test_wrongBeneficiaryFronting_isSolversOwnLoss() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes32 wrongId = _fulfill(solver1, _intent(p, attacker, SALT));
        assertEq(vault.getUserBalance(attacker), USER_AMOUNT);

        bytes32 realId = _settleMsg(p);
        assertTrue(realId != wrongId);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE, "the attested beneficiary is paid in full");
        assertEq(uint8(solverContract.getIntent(realId).state), uint8(ISolver.IntentState.DIRECT));

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.pending, OUTLAY, "the mismatched outlay is never reimbursed");
        assertEq(info.liquidity, 1_000e6 - OUTLAY);
        assertEq(usdc.balanceOf(address(solverContract)), solverContract.getTotalLiquidity());
    }

    /// @dev 金額不符的墊付同樣對不上
    function test_wrongAmountFronting_isNotReimbursed() public {
        BurnParams memory p = _burn(user1, SALT);
        ISolver.Intent memory intent = _intent(p, user1, SALT);
        intent.amount = AMOUNT * 2;
        _fulfill(solver1, intent);
        _settleMsg(p);
        assertGt(solverContract.getSolverInfo(solver1).pending, 0);
    }

    /// @dev 另一個 Solver 不能搶走已墊付項目的報銷
    function test_reimbursementGoesToTheFrontingSolver() public {
        address solver2 = makeAddr("solver2");
        usdc.mint(solver2, 1_000e6);
        vm.prank(owner);
        solverContract.addSolver(solver2);
        _fundSolver(solver2, 1_000e6);

        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));

        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.prank(solver2);
        solverContract.settle(message, attestation);

        assertEq(solverContract.getSolverInfo(solver2).liquidity, 1_000e6);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - OUTLAY + MINTED);
    }

    // ── 繞過 settle 直接完成 CCTP 接收 ──────────

    /// @dev destinationCaller 為本合約時，別人無法直接對 Circle 合約送出訊息
    function test_directReceive_revert_whenDestinationCallerIsSolverContract() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.prank(attacker);
        vm.expectRevert(bytes("Invalid caller for message"));
        messageTransmitter.receiveMessage(message, attestation);
    }

    /// @dev 使用者沒有設定 destinationCaller 而被別人直接送出：USDC 進到合約但不入帳，
    ///      不會變成任何 Solver 的流動性；owner 可取回帳外餘額後人工處理。
    function test_directReceive_withoutDestinationCaller_leavesUnaccountedBalance() public {
        BurnParams memory p = _burn(user1, SALT);
        p.destinationCaller = bytes32(0);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);

        vm.prank(attacker);
        messageTransmitter.receiveMessage(message, attestation);
        assertEq(solverContract.getUnaccounted(), MINTED);
        assertEq(vault.getUserBalance(user1), 0);

        vm.expectRevert(bytes("Nonce already used"));
        solverContract.settle(message, attestation);

        address rescue = makeAddr("rescue");
        vm.prank(owner);
        uint256 swept = solverContract.sweepUnaccounted(rescue);
        assertEq(swept, MINTED);
        assertEq(usdc.balanceOf(rescue), MINTED);
        assertEq(usdc.balanceOf(address(solverContract)), solverContract.getTotalLiquidity());
    }

    // ── owner 權限的界線 ────────────────────────

    function test_sweepUnaccounted_cannotTouchSolverLiquidity() public {
        vm.prank(owner);
        vm.expectRevert(Solver.Solver__ZeroAmount.selector);
        solverContract.sweepUnaccounted(owner);

        usdc.mint(address(solverContract), 7e6);
        vm.prank(owner);
        assertEq(solverContract.sweepUnaccounted(owner), 7e6);
        assertEq(usdc.balanceOf(address(solverContract)), 1_000e6);

        vm.prank(solver1);
        solverContract.withdrawLiquidity(1_000e6);
    }

    function test_sweepUnaccounted_revert_notOwner() public {
        usdc.mint(address(solverContract), 7e6);
        vm.prank(attacker);
        vm.expectRevert();
        solverContract.sweepUnaccounted(attacker);
    }

    function test_upgrade_revert_notOwner() public {
        Solver impl = new Solver();
        vm.prank(attacker);
        vm.expectRevert();
        solverContract.upgradeToAndCall(address(impl), "");
    }

    /// @dev 帳外餘額的計算以流動性總和為界：墊付在途時合約餘額仍等於流動性總和
    function test_unaccounted_isZeroWhileFrontingIsPending() public {
        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));
        assertEq(solverContract.getUnaccounted(), 0);
        assertEq(usdc.balanceOf(address(solverContract)), solverContract.getTotalLiquidity());
    }

    // ── 獨立審查補充（2026-10-04）───────────────

    /// @dev owner 停用來源 domain 會讓在途訊息（含已墊付者的報銷）停住，直到重新啟用。這是已揭露的治理權限。
    function test_disabledSourceDomain_blocksInFlightSettle_untilReEnabled() public {
        BurnParams memory p = _burn(user1, SALT);
        _fulfill(solver1, _intent(p, user1, SALT));
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);

        vm.prank(owner);
        solverContract.setSourceDomain(SOURCE_DOMAIN, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__UnsupportedSourceDomain.selector, SOURCE_DOMAIN));
        solverContract.settle(message, attestation);
        assertEq(solverContract.getSolverInfo(solver1).pending, OUTLAY, "reimbursement is paused, not lost");

        // 訊息沒有被消耗：重新啟用後照常報銷
        vm.prank(owner);
        solverContract.setSourceDomain(SOURCE_DOMAIN, _b32(address(srcTokenMessenger)));
        solverContract.settle(message, attestation);
        assertEq(solverContract.getSolverInfo(solver1).pending, 0);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - OUTLAY + MINTED);
    }

    /// @dev 實際鑄幣與訊息內容不符：整筆 revert（訊息未被消耗，之後仍可 settle），不以不可信的解析結果入帳
    function test_settle_revert_whenMintDiffersFromMessage() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);

        tokenMessenger.setMintShortfall(1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__UnexpectedMintAmount.selector, MINTED - 1, MINTED));
        solverContract.settle(message, attestation);
        assertEq(vault.getUserBalance(user1), 0);
        assertFalse(messageTransmitter.usedNonces(p.nonce), "the message is not consumed by a reverted settle");

        tokenMessenger.setMintShortfall(0);
        solverContract.settle(message, attestation);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE);
    }

    function test_settle_revert_whenNothingIsMinted() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        tokenMessenger.setMintShortfall(MINTED);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__UnexpectedMintAmount.selector, 0, MINTED));
        solverContract.settle(message, attestation);
    }

    /// @dev hookData 的第一個字高位元非零（不是 EVM 地址）：視為格式不符，受益人為來源鏈的送出者
    function test_settle_hookWithNonEvmBeneficiary_creditsMessageSender() public {
        BurnParams memory p = _burn(provider1, SALT);
        p.hookData = abi.encode(bytes32(uint256(uint160(provider1)) | (uint256(1) << 200)), SALT);
        _settleMsg(p);
        assertEq(vault.getUserBalance(user1), MINTED - PLATFORM_FEE);
        assertEq(vault.getUserBalance(provider1), 0);
    }

    /// @dev 來源鏈的送出者不是 EVM 地址，hookData 也不合格：沒有可入帳的對象，整筆 revert（屬於使用者錯誤）
    function test_settle_revert_noBeneficiary() public {
        BurnParams memory p = _burn(user1, SALT);
        p.messageSender = bytes32(uint256(1) << 200);
        p.hookData = hex"00";
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.expectRevert(Solver.Solver__NoBeneficiary.selector);
        solverContract.settle(message, attestation);
    }

    function test_fulfillIntent_revert_amountTooLarge() public {
        vm.prank(owner);
        solverContract.setFees(0, 0);
        BurnParams memory p = _burn(user1, SALT);
        ISolver.Intent memory intent = _intent(p, user1, SALT);
        intent.amount = uint256(type(uint96).max) + 2;
        intent.maxFee = 0;
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__AmountTooLarge.selector, intent.amount));
        solverContract.fulfillIntent(intent);
    }

    /// @dev 費率為 0：墊付與直接入帳都不收費，國庫不變
    function test_zeroFees() public {
        vm.prank(owner);
        solverContract.setFees(0, 0);
        uint256 treasury = vault.getTreasuryBalance();

        BurnParams memory fronted = _burn(user1, SALT);
        _fulfill(solver1, _intent(fronted, user1, SALT));
        assertEq(vault.getUserBalance(user1), AMOUNT - MAX_FEE);
        _settleMsg(fronted);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 + (MAX_FEE - FEE_EXECUTED));

        BurnParams memory direct = _burn(provider1, keccak256("salt-zero"));
        _settleMsg(direct);
        assertEq(vault.getUserBalance(provider1), MINTED);
        assertEq(vault.getTreasuryBalance(), treasury);
    }

    /// @dev UUPS 升級後狀態保留：流動性、在途的墊付與費率不變，升級前墊付的項目照常報銷
    function test_upgrade_preservesState() public {
        BurnParams memory p = _burn(user1, SALT);
        bytes32 id = _fulfill(solver1, _intent(p, user1, SALT));

        Solver newImpl = new Solver();
        vm.prank(owner);
        solverContract.upgradeToAndCall(address(newImpl), "");

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertTrue(info.isAuthorized);
        assertEq(info.liquidity, 1_000e6 - OUTLAY);
        assertEq(info.pending, OUTLAY);
        assertEq(uint8(solverContract.getIntent(id).state), uint8(ISolver.IntentState.FRONTED));
        (uint256 fee, uint256 spread) = solverContract.getFees();
        assertEq(fee, PLATFORM_FEE_BPS);
        assertEq(spread, SOLVER_SPREAD_BPS);
        assertEq(solverContract.getRemoteTokenMessenger(SOURCE_DOMAIN), _b32(address(srcTokenMessenger)));
        assertEq(solverContract.getVault(), address(vault));

        _settleMsg(p);
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - OUTLAY + MINTED);
    }

    // ── 金額邊界 ───────────────────────────────

    /// @dev Circle 實收費用高於使用者授權上限（協定不應發生）時，差額由墊付的 Solver 承擔，不影響受益人
    function testFuzz_frontThenSettle_solverNeverLosesWhenFeeWithinMax(uint256 amount, uint256 maxFee, uint256 feeExecuted) public {
        amount = bound(amount, 1e6, 900e6);
        maxFee = bound(maxFee, 0, amount / 10);
        feeExecuted = bound(feeExecuted, 0, maxFee);

        BurnParams memory p = _burn(user1, user1, amount, maxFee, feeExecuted, SALT);
        (uint256 userAmount, uint256 platformFee, uint256 spread) = solverContract.quote(amount, maxFee);
        _fulfill(solver1, _intent(p, user1, SALT));
        _settleMsg(p);

        ISolver.SolverInfo memory info = solverContract.getSolverInfo(solver1);
        assertEq(info.pending, 0);
        assertEq(info.liquidity, 1_000e6 - (userAmount + platformFee) + (amount - feeExecuted));
        assertGe(info.liquidity, 1_000e6 + spread, "reimbursement covers the outlay plus the spread");
        assertEq(vault.getUserBalance(user1), userAmount);
        assertEq(usdc.balanceOf(address(solverContract)), solverContract.getTotalLiquidity());
    }
}
