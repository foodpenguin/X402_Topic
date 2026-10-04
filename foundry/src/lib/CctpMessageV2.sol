// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title CctpMessageV2
 * @dev 解析 Circle CCTP V2 的訊息與燒毀訊息（BurnMessageV2）。
 *
 * 訊息標頭（offset／長度）：
 *   version 0/4、sourceDomain 4/4、destinationDomain 8/4、nonce 12/32、sender 44/32、recipient 76/32、
 *   destinationCaller 108/32、minFinalityThreshold 140/4、finalityThresholdExecuted 144/4、messageBody 148/…
 * 燒毀訊息（messageBody 內的 offset／長度）：
 *   version 0/4、burnToken 4/32、mintRecipient 36/32、amount 68/32、messageSender 100/32、
 *   maxFee 132/32、feeExecuted 164/32、expirationBlock 196/32、hookData 228/…
 *
 * 本函式庫只讀取欄位；訊息的真偽由 MessageTransmitterV2.receiveMessage 以 Circle 的證明驗證。
 */
library CctpMessageV2 {
    uint256 internal constant HEADER_LENGTH = 148;
    uint256 internal constant BURN_BODY_MIN_LENGTH = 228;

    struct Burn {
        uint32 sourceDomain;
        uint32 destinationDomain;
        bytes32 nonce;
        bytes32 sender;             // 來源鏈的 TokenMessenger
        bytes32 recipient;          // 目標鏈的 TokenMessenger
        bytes32 destinationCaller;
        bytes32 mintRecipient;
        uint256 amount;
        bytes32 messageSender;      // 在來源鏈呼叫 depositForBurn 的帳戶
        uint256 maxFee;
        uint256 feeExecuted;
        bytes hookData;
    }

    error CctpMessage__TooShort(uint256 length);

    function parseBurn(bytes calldata message) internal pure returns (Burn memory b) {
        if (message.length < HEADER_LENGTH + BURN_BODY_MIN_LENGTH) revert CctpMessage__TooShort(message.length);

        b.sourceDomain = uint32(bytes4(message[4:8]));
        b.destinationDomain = uint32(bytes4(message[8:12]));
        b.nonce = bytes32(message[12:44]);
        b.sender = bytes32(message[44:76]);
        b.recipient = bytes32(message[76:108]);
        b.destinationCaller = bytes32(message[108:140]);

        bytes calldata body = message[HEADER_LENGTH:];
        b.mintRecipient = bytes32(body[36:68]);
        b.amount = uint256(bytes32(body[68:100]));
        b.messageSender = bytes32(body[100:132]);
        b.maxFee = uint256(bytes32(body[132:164]));
        b.feeExecuted = uint256(bytes32(body[164:196]));
        b.hookData = body[BURN_BODY_MIN_LENGTH:];
    }

    function toBytes32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// @dev 高 12 bytes 非零者不是 EVM 地址
    function isEvmAddress(bytes32 b) internal pure returns (bool) {
        return uint256(b) >> 160 == 0;
    }

    function toAddress(bytes32 b) internal pure returns (address) {
        return address(uint160(uint256(b)));
    }
}
