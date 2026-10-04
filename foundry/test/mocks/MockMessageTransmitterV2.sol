// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IMockMessageHandler {
    function handleReceiveMessage(uint32 sourceDomain, bytes32 sender, uint32 finalityThresholdExecuted, bytes calldata body)
        external
        returns (bool);
}

/**
 * @dev 測試用的 Circle CCTP V2 MessageTransmitterV2。
 *
 * 保留本專案依賴的行為：
 *   - 證明必須由指定的簽署者對 keccak256(message) 簽名（真實合約是多個 attester 的門檻簽名）。
 *   - destinationDomain 必須是本鏈；destinationCaller 非零時只有該地址可以呼叫。
 *   - 同一 nonce 只能使用一次。
 *   - 把訊息內容交給 recipient（TokenMessenger）處理。
 * 訊息版面與真實合約相同（見 src/lib/CctpMessageV2.sol）。
 * 來源鏈發出的訊息 nonce 與 finalityThresholdExecuted 為 0，由證明服務填入後簽名（與 Circle 的行為一致）。
 */
contract MockMessageTransmitterV2 {
    uint32 public constant VERSION = 1;
    uint32 public immutable localDomain;
    address public immutable attester;

    mapping(bytes32 => bool) public usedNonces;

    event MessageSent(bytes message);
    event MessageReceived(
        address indexed caller,
        uint32 sourceDomain,
        bytes32 indexed nonce,
        bytes32 sender,
        uint32 indexed finalityThresholdExecuted,
        bytes messageBody
    );

    constructor(uint32 localDomain_, address attester_) {
        localDomain = localDomain_;
        attester = attester_;
    }

    function sendMessage(
        uint32 destinationDomain,
        bytes32 recipient,
        bytes32 destinationCaller,
        uint32 minFinalityThreshold,
        bytes calldata messageBody
    ) external {
        emit MessageSent(
            abi.encodePacked(
                VERSION,
                localDomain,
                destinationDomain,
                bytes32(0), // nonce：證明時指定
                bytes32(uint256(uint160(msg.sender))),
                recipient,
                destinationCaller,
                minFinalityThreshold,
                uint32(0), // finalityThresholdExecuted：證明時指定
                messageBody
            )
        );
    }

    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool) {
        require(message.length >= 148, "Invalid message: too short");
        _verify(message, attestation);
        require(uint32(bytes4(message[8:12])) == localDomain, "Invalid destination domain");

        bytes32 destinationCaller = bytes32(message[108:140]);
        if (destinationCaller != bytes32(0)) {
            require(destinationCaller == bytes32(uint256(uint160(msg.sender))), "Invalid caller for message");
        }

        bytes32 nonce = bytes32(message[12:44]);
        require(!usedNonces[nonce], "Nonce already used");
        usedNonces[nonce] = true;

        _dispatch(message, nonce);
        return true;
    }

    function _verify(bytes calldata message, bytes calldata attestation) private view {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(keccak256(message), attestation);
        require(err == ECDSA.RecoverError.NoError && signer == attester, "Invalid attestation");
    }

    function _dispatch(bytes calldata message, bytes32 nonce) private {
        uint32 sourceDomain = uint32(bytes4(message[4:8]));
        bytes32 sender = bytes32(message[44:76]);
        uint32 finality = uint32(bytes4(message[144:148]));
        address recipient = address(uint160(uint256(bytes32(message[76:108]))));
        require(
            IMockMessageHandler(recipient).handleReceiveMessage(sourceDomain, sender, finality, message[148:]),
            "handleReceiveMessage() failed"
        );
        emit MessageReceived(msg.sender, sourceDomain, nonce, sender, finality, message[148:]);
    }
}
