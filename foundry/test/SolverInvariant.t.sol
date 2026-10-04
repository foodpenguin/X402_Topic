// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SolverFixture} from "./helpers/SolverFixture.sol";
import {Solver} from "../src/Solver.sol";
import {ISolver} from "../src/interface/ISolver.sol";
import {Vault} from "../src/Vault.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";

/**
 * @dev Solver 的償付不變式。
 *
 * 動作：存入／提領流動性、墊付、以（模擬的）Circle 證明報銷、未墊付的直接入帳、
 *       墊錯受益人、有人直接把 USDC 轉進合約、owner 取回帳外餘額、移除／加回 Solver。
 *
 * 不變式：
 *   S1  Σ 各 Solver 的 liquidity == getTotalLiquidity() <= 合約持有的 USDC
 *       （流動性一旦超過實際持有，Solver 就能提走不屬於自己的錢）
 *   S2  Σ 各 Solver 的 pending == 狀態為 FRONTED 的墊付額總和
 *   S3  Vault 償付：受益人餘額 + 國庫 == Vault 持有的 USDC（跨鏈入帳都是真實的 USDC）
 */
contract SolverHandler is Test {
    Solver public solverContract;
    Vault public vault;
    MockUSDC public usdc;
    address public owner;
    uint256 public attesterPk;
    bytes32 public remoteTokenMessenger;
    bytes32 public localTokenMessenger;
    uint32 public sourceDomain;
    uint32 public localDomain;

    address[] public solvers;
    address[] public beneficiaries;

    struct Pending {
        bytes message;
        bytes32 intentId;
        uint256 outlay;
        bool fronted;
    }

    Pending[] private _pending;
    uint256 private _counter;

    uint256 public toggles; // 成功切換白名單的次數（確認這個動作確實有執行）
    uint256 public ghostFrontedOutstanding; // 尚未報銷的墊付額（含墊錯而永遠不會報銷者）
    uint256 public ghostSwept;

    constructor(
        Solver solverContract_,
        Vault vault_,
        MockUSDC usdc_,
        address owner_,
        uint256 attesterPk_,
        bytes32 remoteTokenMessenger_,
        bytes32 localTokenMessenger_,
        uint32 sourceDomain_,
        uint32 localDomain_,
        address[] memory solvers_,
        address[] memory beneficiaries_
    ) {
        solverContract = solverContract_;
        vault = vault_;
        usdc = usdc_;
        owner = owner_;
        attesterPk = attesterPk_;
        remoteTokenMessenger = remoteTokenMessenger_;
        localTokenMessenger = localTokenMessenger_;
        sourceDomain = sourceDomain_;
        localDomain = localDomain_;
        solvers = solvers_;
        beneficiaries = beneficiaries_;
    }

    function allSolvers() external view returns (address[] memory) {
        return solvers;
    }

    function allBeneficiaries() external view returns (address[] memory) {
        return beneficiaries;
    }

    function pendingCount() external view returns (uint256) {
        return _pending.length;
    }

    // ── Actions ─────────────────────────────────

    function depositLiquidity(uint256 solverSeed, uint256 amount) external {
        address s = solvers[solverSeed % solvers.length];
        if (!solverContract.isAuthorizedSolver(s)) return;
        amount = bound(amount, 1e6, 100_000e6);
        usdc.mint(s, amount);
        vm.startPrank(s);
        usdc.approve(address(solverContract), amount);
        solverContract.depositLiquidity(amount);
        vm.stopPrank();
    }

    function withdrawLiquidity(uint256 solverSeed, uint256 amount) external {
        address s = solvers[solverSeed % solvers.length];
        uint256 avail = solverContract.getSolverInfo(s).liquidity;
        if (avail == 0) return;
        amount = bound(amount, 1, avail);
        vm.prank(s);
        solverContract.withdrawLiquidity(amount);
    }

    /// @dev 一筆來源鏈燒毀；可能被墊付（受益人正確或墊錯），也可能沒人墊付
    function burn(uint256 solverSeed, uint256 benSeed, uint256 amount, uint256 maxFee, uint256 feeExecuted, uint8 mode) external {
        amount = bound(amount, 1e6, 5_000e6);
        maxFee = bound(maxFee, 0, amount / 20);
        feeExecuted = bound(feeExecuted, 0, maxFee);
        address beneficiary = beneficiaries[benSeed % beneficiaries.length];
        bytes32 salt = bytes32(++_counter);
        bytes32 messageSender = bytes32(uint256(uint160(beneficiary)));

        bytes memory message = _message(amount, maxFee, feeExecuted, messageSender, abi.encode(beneficiary, salt));
        Pending memory item;
        item.message = message;

        if (mode % 3 != 0) {
            address s = solvers[solverSeed % solvers.length];
            // mode % 3 == 2：墊錯受益人（永遠不會被報銷）
            address frontedTo = mode % 3 == 2 ? beneficiaries[(benSeed + 1) % beneficiaries.length] : beneficiary;
            ISolver.Intent memory intent = ISolver.Intent(sourceDomain, messageSender, frontedTo, amount, maxFee, salt);
            (uint256 userAmount, uint256 platformFee,) = solverContract.quote(amount, maxFee);
            uint256 outlay = userAmount + platformFee;
            if (solverContract.isAuthorizedSolver(s) && solverContract.getSolverInfo(s).liquidity >= outlay) {
                vm.prank(s);
                bytes32 id = solverContract.fulfillIntent(intent);
                ghostFrontedOutstanding += outlay;
                if (frontedTo == beneficiary) {
                    item.fronted = true;
                    item.intentId = id;
                    item.outlay = outlay;
                }
            }
        }
        _pending.push(item);
    }

    /// @dev Circle 證明出來：任何人送出 settle
    function settle(uint256 seed) external {
        if (_pending.length == 0) return;
        uint256 i = seed % _pending.length;
        Pending memory item = _pending[i];
        _pending[i] = _pending[_pending.length - 1];
        _pending.pop();

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(attesterPk, keccak256(item.message));
        solverContract.settle(item.message, abi.encodePacked(r, s, v));
        if (item.fronted) ghostFrontedOutstanding -= item.outlay;
    }

    function donate(uint256 amount) external {
        amount = bound(amount, 1, 1_000e6);
        usdc.mint(address(solverContract), amount);
    }

    function sweep() external {
        if (solverContract.getUnaccounted() == 0) return;
        vm.prank(owner);
        ghostSwept += solverContract.sweepUnaccounted(owner);
    }

    function toggleSolver(uint256 solverSeed) external {
        address s = solvers[solverSeed % solvers.length];
        // 先讀狀態再 prank：vm.prank 只作用於下一個呼叫（包含 view 呼叫）
        bool authorized = solverContract.isAuthorizedSolver(s);
        vm.prank(owner);
        if (authorized) solverContract.removeSolver(s);
        else solverContract.addSolver(s);
        toggles++;
    }

    function _message(uint256 amount, uint256 maxFee, uint256 feeExecuted, bytes32 messageSender, bytes memory hookData)
        private
        returns (bytes memory)
    {
        bytes32 me = bytes32(uint256(uint160(address(solverContract))));
        bytes memory header = abi.encodePacked(
            uint32(1),
            sourceDomain,
            localDomain,
            keccak256(abi.encode("nonce", ++_counter)),
            remoteTokenMessenger,
            localTokenMessenger,
            me,
            uint32(1000),
            uint32(1000)
        );
        bytes memory body =
            abi.encodePacked(uint32(1), bytes32(uint256(0xB0B)), me, amount, messageSender, maxFee, feeExecuted, uint256(0), hookData);
        return bytes.concat(header, body);
    }
}

contract SolverInvariantTest is SolverFixture {
    /// @dev 處理器的白名單切換確實會執行（曾因 vm.prank 被 view 呼叫消耗而全部 revert）
    function test_handler_toggleSolver_executes() public {
        assertTrue(solverContract.isAuthorizedSolver(solver1));
        handler.toggleSolver(0);
        assertFalse(solverContract.isAuthorizedSolver(solver1));
        handler.toggleSolver(0);
        assertTrue(solverContract.isAuthorizedSolver(solver1));
        assertEq(handler.toggles(), 2);
    }

    SolverHandler handler;

    function setUp() public override {
        super.setUp();

        address[] memory solvers = new address[](3);
        solvers[0] = solver1;
        solvers[1] = makeAddr("solver2");
        solvers[2] = makeAddr("solver3");
        vm.startPrank(owner);
        solverContract.addSolver(solvers[1]);
        solverContract.addSolver(solvers[2]);
        vm.stopPrank();

        address[] memory beneficiaries = new address[](3);
        beneficiaries[0] = makeAddr("ben1");
        beneficiaries[1] = makeAddr("ben2");
        beneficiaries[2] = makeAddr("ben3");

        handler = new SolverHandler(
            solverContract,
            vault,
            usdc,
            owner,
            cctpAttesterPk,
            _b32(address(srcTokenMessenger)),
            _b32(address(tokenMessenger)),
            SOURCE_DOMAIN,
            LOCAL_DOMAIN,
            solvers,
            beneficiaries
        );
        targetContract(address(handler));
    }

    /// @dev S1
    function invariant_liquidityNeverExceedsHeldUSDC() public view {
        uint256 sum;
        address[] memory solvers = handler.allSolvers();
        for (uint256 i; i < solvers.length; ++i) {
            sum += solverContract.getSolverInfo(solvers[i]).liquidity;
        }
        assertEq(sum, solverContract.getTotalLiquidity(), "total liquidity out of sync");
        assertLe(sum, usdc.balanceOf(address(solverContract)), "liquidity exceeds held USDC");
    }

    /// @dev S2
    function invariant_pendingMatchesOutstandingFronting() public view {
        uint256 pending;
        address[] memory solvers = handler.allSolvers();
        for (uint256 i; i < solvers.length; ++i) {
            pending += solverContract.getSolverInfo(solvers[i]).pending;
        }
        assertEq(pending, handler.ghostFrontedOutstanding(), "pending != outstanding fronted outlay");
    }

    /// @dev S3
    function invariant_vaultSolvency() public view {
        uint256 tracked = vault.getTreasuryBalance() + vault.getTotalBondHeld();
        address[] memory bens = handler.allBeneficiaries();
        for (uint256 i; i < bens.length; ++i) {
            tracked += vault.getUserBalance(bens[i]);
        }
        assertEq(usdc.balanceOf(address(vault)), tracked, "vault solvency violated");
    }
}
