// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./TestSetup.sol";
import {ISolver} from "../../src/interface/ISolver.sol";

/**
 * @dev Solver 測試共用：組出 CCTP V2 燒毀訊息與模擬的 Circle 證明。
 *      直接組訊息時不經過來源鏈的 TokenMessenger；另有測試以真實的燒毀流程驗證兩者版面一致。
 */
abstract contract SolverFixture is TestSetup {
    struct BurnParams {
        uint32 sourceDomain;
        uint32 destinationDomain;
        bytes32 nonce;
        bytes32 sender;             // 來源鏈 TokenMessenger
        bytes32 recipient;          // 目標鏈 TokenMessenger
        bytes32 destinationCaller;
        bytes32 mintRecipient;
        uint256 amount;
        bytes32 messageSender;
        uint256 maxFee;
        uint256 feeExecuted;
        bytes hookData;
    }

    uint256 internal constant AMOUNT = 100e6;
    uint256 internal constant MAX_FEE = 50_000;       // 0.05 USDC
    uint256 internal constant FEE_EXECUTED = 13_000;  // 0.013 USDC
    // 依 TestSetup 的費率：平台費 0.1%、價差 0.2%
    uint256 internal constant PLATFORM_FEE = 100_000;
    uint256 internal constant SPREAD = 200_000;
    uint256 internal constant USER_AMOUNT = AMOUNT - MAX_FEE - PLATFORM_FEE - SPREAD; // 99.65 USDC
    uint256 internal constant OUTLAY = USER_AMOUNT + PLATFORM_FEE;                    // 99.75 USDC
    uint256 internal constant MINTED = AMOUNT - FEE_EXECUTED;                         // 99.987 USDC

    uint256 private _nonceCounter;

    function setUp() public virtual override {
        super.setUp();
        _wireSolver();
    }

    function _b32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// @dev 標準的入金訊息：user1 在來源鏈燒毀 AMOUNT，受益人 beneficiary
    function _burn(address beneficiary, bytes32 salt) internal returns (BurnParams memory p) {
        return _burn(user1, beneficiary, AMOUNT, MAX_FEE, FEE_EXECUTED, salt);
    }

    function _burn(address from, address beneficiary, uint256 amount, uint256 maxFee, uint256 feeExecuted, bytes32 salt)
        internal
        returns (BurnParams memory p)
    {
        p.sourceDomain = SOURCE_DOMAIN;
        p.destinationDomain = LOCAL_DOMAIN;
        p.nonce = keccak256(abi.encode("cctp-nonce", ++_nonceCounter));
        p.sender = _b32(address(srcTokenMessenger));
        p.recipient = _b32(address(tokenMessenger));
        p.destinationCaller = _b32(address(solverContract));
        p.mintRecipient = _b32(address(solverContract));
        p.amount = amount;
        p.messageSender = _b32(from);
        p.maxFee = maxFee;
        p.feeExecuted = feeExecuted;
        p.hookData = abi.encode(beneficiary, salt);
    }

    function _encode(BurnParams memory p) internal pure returns (bytes memory) {
        bytes memory header = abi.encodePacked(
            uint32(1), p.sourceDomain, p.destinationDomain, p.nonce, p.sender, p.recipient, p.destinationCaller, uint32(1000), uint32(1000)
        );
        bytes memory body = abi.encodePacked(
            uint32(1), _b32(address(0xB0B)), p.mintRecipient, p.amount, p.messageSender, p.maxFee, p.feeExecuted, uint256(0), p.hookData
        );
        return bytes.concat(header, body);
    }

    function _attest(bytes memory message) internal view returns (bytes memory) {
        return _sign(cctpAttesterPk, keccak256(message));
    }

    function _intent(BurnParams memory p, address beneficiary, bytes32 salt) internal pure returns (ISolver.Intent memory) {
        return ISolver.Intent({
            sourceDomain: p.sourceDomain,
            messageSender: p.messageSender,
            beneficiary: beneficiary,
            amount: p.amount,
            maxFee: p.maxFee,
            salt: salt
        });
    }

    function _fundSolver(address s, uint256 amount) internal {
        vm.startPrank(s);
        usdc.approve(address(solverContract), amount);
        solverContract.depositLiquidity(amount);
        vm.stopPrank();
    }

    function _fulfill(address s, ISolver.Intent memory intent) internal returns (bytes32) {
        vm.prank(s);
        return solverContract.fulfillIntent(intent);
    }

    /// @dev 由無特權的 relayer 送出
    function _settleMsg(BurnParams memory p) internal returns (bytes32) {
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        vm.prank(relayer);
        return solverContract.settle(message, attestation);
    }
}
