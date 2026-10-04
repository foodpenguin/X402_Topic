// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockMessageTransmitterV2} from "./MockMessageTransmitterV2.sol";

interface IMintBurn is IERC20 {
    function mint(address to, uint256 amount) external;
    function burn(uint256 amount) external;
}

/**
 * @dev 測試用的 Circle CCTP V2 TokenMessengerV2。
 *
 * 來源鏈：depositForBurn／depositForBurnWithHook 收走並燒毀 USDC，經 MessageTransmitter 發出燒毀訊息，
 *         並發出與真實合約相同簽名的 DepositForBurn 事件。
 * 目標鏈：由 MessageTransmitter 呼叫 handleReceiveMessage，鑄 (amount − feeExecuted) 給 mintRecipient、
 *         feeExecuted 給 feeRecipient。hookData 不執行（與真實合約一致）。
 */
contract MockTokenMessengerV2 {
    uint32 public constant MESSAGE_BODY_VERSION = 1;

    IMintBurn public immutable token;
    MockMessageTransmitterV2 public immutable transmitter;
    address public immutable feeRecipient;
    mapping(uint32 => bytes32) public remoteTokenMessengers;
    /// @dev 測試用：鑄幣時少鑄這個數量，模擬實際鑄幣與訊息內容不符
    uint256 public mintShortfall;

    event DepositForBurn(
        address indexed burnToken,
        uint256 amount,
        address indexed depositor,
        bytes32 mintRecipient,
        uint32 destinationDomain,
        bytes32 destinationTokenMessenger,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 indexed minFinalityThreshold,
        bytes hookData
    );
    event MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected);

    constructor(address token_, address transmitter_, address feeRecipient_) {
        token = IMintBurn(token_);
        transmitter = MockMessageTransmitterV2(transmitter_);
        feeRecipient = feeRecipient_;
    }

    /// @dev 與真實合約相同的讀取函式（Gateway 啟動時用它核對來源鏈的 domain）
    function localMessageTransmitter() external view returns (address) {
      return address(transmitter);
    }

    function setMintShortfall(uint256 shortfall) external {
        mintShortfall = shortfall;
    }

    function setRemoteTokenMessenger(uint32 domain, bytes32 tokenMessenger) external {
        remoteTokenMessengers[domain] = tokenMessenger;
    }

    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external {
        _depositForBurn(amount, destinationDomain, mintRecipient, burnToken, destinationCaller, maxFee, minFinalityThreshold, "");
    }

    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external {
        require(hookData.length > 0, "Hook data is empty");
        _depositForBurn(amount, destinationDomain, mintRecipient, burnToken, destinationCaller, maxFee, minFinalityThreshold, hookData);
    }

    function _depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes memory hookData
    ) private {
        require(amount > 0, "Amount must be nonzero");
        require(mintRecipient != bytes32(0), "Mint recipient must be nonzero");
        require(maxFee < amount, "Max fee must be less than amount");
        require(burnToken == address(token), "Burn token not supported");
        bytes32 remote = remoteTokenMessengers[destinationDomain];
        require(remote != bytes32(0), "No TokenMessenger for domain");

        token.transferFrom(msg.sender, address(this), amount);
        token.burn(amount);

        bytes memory body = abi.encodePacked(
            MESSAGE_BODY_VERSION,
            bytes32(uint256(uint160(burnToken))),
            mintRecipient,
            amount,
            bytes32(uint256(uint160(msg.sender))),
            maxFee,
            uint256(0), // feeExecuted：證明時指定
            uint256(0), // expirationBlock
            hookData
        );
        transmitter.sendMessage(destinationDomain, remote, destinationCaller, minFinalityThreshold, body);

        emit DepositForBurn(
            burnToken, amount, msg.sender, mintRecipient, destinationDomain, remote, destinationCaller, maxFee, minFinalityThreshold, hookData
        );
    }

    function handleReceiveMessage(uint32 sourceDomain, bytes32 sender, uint32, bytes calldata body) external returns (bool) {
        require(msg.sender == address(transmitter), "Invalid message transmitter");
        require(sender != bytes32(0) && remoteTokenMessengers[sourceDomain] == sender, "Remote TokenMessenger unsupported");
        require(body.length >= 228, "Invalid burn message");

        address mintRecipient = address(uint160(uint256(bytes32(body[36:68]))));
        uint256 amount = uint256(bytes32(body[68:100]));
        uint256 fee = uint256(bytes32(body[164:196]));
        require(fee < amount, "Fee equals or exceeds amount");

        uint256 minted = amount - fee - mintShortfall;
        if (minted > 0) token.mint(mintRecipient, minted);
        if (fee > 0) token.mint(feeRecipient, fee);
        emit MintAndWithdraw(mintRecipient, minted, address(token), fee);
        return true;
    }
}
