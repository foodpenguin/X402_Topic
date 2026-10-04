// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Circle CCTP V2 `MessageTransmitterV2` 的最小介面（只含本專案使用的函式）。
///      來源：circlefin/evm-cctp-contracts `src/v2/MessageTransmitterV2.sol`。
interface IMessageTransmitterV2 {
    /// @notice 驗證證明並把訊息交給接收者（對燒毀訊息而言是 TokenMessengerV2，由它鑄幣給 mintRecipient）
    /// @dev 訊息的 destinationCaller 非零時，只有該地址可以呼叫。同一 nonce 只能使用一次。
    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool success);

    function localDomain() external view returns (uint32);
}

/// @dev Circle CCTP V2 `TokenMessengerV2` 的最小介面（來源鏈上由使用者呼叫；本專案的合約不呼叫它）。
interface ITokenMessengerV2 {
    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external;
}
