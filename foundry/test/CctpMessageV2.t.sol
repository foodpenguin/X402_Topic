// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {CctpMessageV2} from "../src/lib/CctpMessageV2.sol";

contract CctpMessageHarness {
    function parse(bytes calldata message) external pure returns (CctpMessageV2.Burn memory) {
        return CctpMessageV2.parseBurn(message);
    }
}

/**
 * @dev CctpMessageV2 的解析測試，向量是 Circle 的真實訊息（Ethereum Sepolia → Base Sepolia，
 *      2026-10-04 的測試網驗收；同一批資料見 Backend/test/fixtures/cctp-v2-messages.json）。
 *      其他 Solver 測試的訊息由自寫的模擬合約產生；這裡確認版面與真實的 Circle 訊息一致。
 */
contract CctpMessageV2Test is Test {
    CctpMessageHarness harness;

    function setUp() public {
        harness = new CctpMessageHarness();
    }

    function test_parseBurn_realCircleMessage_standardFinality() public view {
        // standard finality (2000), no fee；來源鏈交易 0x6dc78b49e096a4d727846e229d37230b047648452af2bd9659470205efe9a4d9
        bytes memory message =
            hex"000000010000000000000006ebf34e768753d9fa84754775d122925862e2087b336d89b0d29e1f7868fa8d670000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa0000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d3000007d0000007d0000000010000000000000000000000001c7d4b196cb0c7b01d743fbc6116a902379c72380000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d300000000000000000000000000000000000000000000000000000000004c4b4000000000000000000000000007b2ef9dcd309385a637cc117cf77c092c3e446400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000007b2ef9dcd309385a637cc117cf77c092c3e4464e919f9f2884381422903927ebd9030706c1a21eb0c74c1fc24d04bf6111231a0";
        CctpMessageV2.Burn memory b = harness.parse(message);
        assertEq(b.sourceDomain, 0);
        assertEq(b.destinationDomain, 6);
        assertEq(b.nonce, 0xebf34e768753d9fa84754775d122925862e2087b336d89b0d29e1f7868fa8d67);
        assertEq(b.sender, 0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa);
        assertEq(b.recipient, 0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa);
        assertEq(b.destinationCaller, 0x0000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d3);
        assertEq(b.mintRecipient, 0x0000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d3);
        assertEq(b.amount, 5000000);
        assertEq(b.messageSender, 0x00000000000000000000000007b2ef9dcd309385a637cc117cf77c092c3e4464);
        assertEq(b.maxFee, 0);
        assertEq(b.feeExecuted, 0);
        assertEq(b.hookData, abi.encode(address(0x07b2ef9DcD309385A637cC117CF77c092c3E4464), bytes32(0xe919f9f2884381422903927ebd9030706c1a21eb0c74c1fc24d04bf6111231a0)));
    }

    function test_parseBurn_realCircleMessage_fastTransfer() public view {
        // fast transfer (1000), fee 300；來源鏈交易 0xaa0c116de08d345edd7fbb4313b15cba8b3fedc076e8cb778c77976711c47798
        bytes memory message =
            hex"0000000100000000000000066e0eadf3b2e9788d2cadc9d6a1c7e932e3f1adb783d4093512adcd58b42b1bea0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa0000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d3000003e8000003e8000000010000000000000000000000001c7d4b196cb0c7b01d743fbc6116a902379c72380000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d300000000000000000000000000000000000000000000000000000000002dc6c000000000000000000000000003763bb61c8601a90b96fab960125e7a5fbc40a2000000000000000000000000000000000000000000000000000000000000012c000000000000000000000000000000000000000000000000000000000000012c0000000000000000000000000000000000000000000000000000000002d7eb1500000000000000000000000003763bb61c8601a90b96fab960125e7a5fbc40a2ae8829c5e0e204571ca442a14d3b623dba6a5f84ff83e00a88be868294f11ca5";
        CctpMessageV2.Burn memory b = harness.parse(message);
        assertEq(b.sourceDomain, 0);
        assertEq(b.destinationDomain, 6);
        assertEq(b.nonce, 0x6e0eadf3b2e9788d2cadc9d6a1c7e932e3f1adb783d4093512adcd58b42b1bea);
        assertEq(b.sender, 0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa);
        assertEq(b.recipient, 0x0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa);
        assertEq(b.destinationCaller, 0x0000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d3);
        assertEq(b.mintRecipient, 0x0000000000000000000000003e67910607f5c5318565c5f3359e2d5a9a0d30d3);
        assertEq(b.amount, 3000000);
        assertEq(b.messageSender, 0x00000000000000000000000003763bb61c8601a90b96fab960125e7a5fbc40a2);
        assertEq(b.maxFee, 300);
        assertEq(b.feeExecuted, 300);
        assertEq(b.hookData, abi.encode(address(0x03763bb61c8601A90b96FAB960125E7A5fBC40a2), bytes32(0xae8829c5e0e204571ca442a14d3b623dba6a5f84ff83e00a88be868294f11ca5)));
    }

    function test_parseBurn_revert_tooShort() public {
        bytes memory short = new bytes(375);
        vm.expectRevert(abi.encodeWithSelector(CctpMessageV2.CctpMessage__TooShort.selector, 375));
        harness.parse(short);
    }

    function test_parseBurn_emptyHookData() public view {
        bytes memory message = new bytes(376);
        CctpMessageV2.Burn memory b = harness.parse(message);
        assertEq(b.hookData.length, 0);
    }

    function test_addressHelpers() public pure {
        address a = 0x3e67910607f5c5318565C5f3359e2d5a9A0d30D3;
        bytes32 b = CctpMessageV2.toBytes32(a);
        assertTrue(CctpMessageV2.isEvmAddress(b));
        assertEq(CctpMessageV2.toAddress(b), a);
        assertFalse(CctpMessageV2.isEvmAddress(bytes32(uint256(1) << 160)));
    }
}
