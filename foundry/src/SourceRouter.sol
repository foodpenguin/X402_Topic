// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {RouterBase} from "./RouterBase.sol";
import {ITokenMessengerV2} from "./interface/ICctpV2.sol";

/**
 * @title SourceRouter
 * @dev 跨鏈入金在**來源鏈**上的周邊合約（規格 v3 §13、§14）：
 *
 *   zapAndBurn             原子化 Zap。把 ETH 或其他代幣經 Uniswap v3 換成 USDC，並在同一筆交易內
 *                          以 Circle CCTP V2 燒毀、指定目標鏈的 Solver 合約為收款與呼叫者。
 *   burnWithAuthorization  Gasless 的跨鏈入金。使用者只簽一份 USDC 的轉帳授權，由任何人代送；
 *                          手續費從金額扣給代送者，其餘燒毀。
 *
 * 目標鏈的受益人寫在 hookData = abi.encode(beneficiary, hookSalt) 內，之後由 Circle 的證明保護；
 * 目標鏈的 Solver 合約只認這份已證明的訊息。hookSalt = keccak256(付款人, salt)，
 * 不同付款人即使選了相同的 salt 也不會得到相同的入金識別碼。
 * 本合約在 CCTP 訊息中是 messageSender；受益人一律不得為零地址，否則 Solver 合約會把款項記給 messageSender（本合約）。
 * 共同的安全性質見 RouterBase。
 */
contract SourceRouter is RouterBase {
    using SafeERC20 for IERC20;

    error Router__MaxFeeTooHigh(uint256 maxFee, uint256 amount);

    ITokenMessengerV2 public immutable tokenMessenger;
    uint32 public immutable destinationDomain;
    /// @dev 目標鏈的 Solver 合約（bytes32）：同時作為 mintRecipient 與 destinationCaller
    bytes32 public immutable destinationSolver;

    bytes32 private constant BURN_TAG = keccak256("x402.SourceRouter.burnWithAuthorization");

    /// @dev 一筆跨鏈入金的條件
    struct BurnParams {
        address beneficiary; // 目標鏈 Vault 的入帳對象
        bytes32 salt; // 付款人自選；與付款人一起決定 hookSalt
        uint256 maxFee; // 允許 Circle 收取的最高費用
        uint32 minFinalityThreshold; // 2000 標準；1000 快速
    }

    event Burned(
        address indexed payer,
        address indexed beneficiary,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes32 hookSalt
    );
    event GaslessBurn(address indexed from, address indexed relayer, uint256 amount, uint256 fee, address feeRecipient, bytes32 nonce);

    constructor(
        address usdc_,
        address tokenMessenger_,
        uint32 destinationDomain_,
        bytes32 destinationSolver_,
        address swapRouter_,
        address weth_
    ) RouterBase(usdc_, swapRouter_, weth_) {
        if (tokenMessenger_ == address(0) || destinationSolver_ == bytes32(0)) revert Router__ZeroAddress();
        tokenMessenger = ITokenMessengerV2(tokenMessenger_);
        destinationDomain = destinationDomain_;
        destinationSolver = destinationSolver_;
    }

    /// @notice 使用者簽名時應使用的 EIP-3009 nonce：綁定本合約、鏈、手續費與全部的入金條件
    function burnNonce(BurnParams calldata p, uint256 fee, address feeRecipient) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                BURN_TAG, block.chainid, address(this), p.beneficiary, fee, feeRecipient, p.maxFee, p.minFinalityThreshold, p.salt
            )
        );
    }

    /// @notice 付款人為 `payer` 時，寫入 hookData 的 salt
    function hookSaltOf(address payer, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, salt));
    }

    /// @notice 原子化 Zap：換成 USDC 後立即以 CCTP 燒毀，目標為另一條鏈上的 Vault
    function zapAndBurn(Swap[] calldata swaps, uint256 minUsdcOut, uint256 deadline, BurnParams calldata p)
        external
        payable
        nonReentrant
        returns (uint256 usdcOut)
    {
        usdcOut = _swapAll(swaps, minUsdcOut, deadline);
        _burn(msg.sender, usdcOut, p);
    }

    /// @notice Gasless 的跨鏈入金：以使用者的簽名授權收款，扣除手續費後燒毀
    /// @param auth USDC 的 ReceiveWithAuthorization（to 為本合約；nonce 為 burnNonce(p, fee)）
    function burnWithAuthorization(Authorization calldata auth, BurnParams calldata p, uint256 fee, address feeRecipient)
        external
        nonReentrant
        returns (uint256 burned)
    {
        bytes32 nonce = burnNonce(p, fee, feeRecipient);
        burned = _collect(auth, fee, feeRecipient, nonce);
        _burn(auth.from, burned, p);
        emit GaslessBurn(auth.from, msg.sender, auth.amount, fee, feeRecipient, nonce);
    }

    function _burn(address payer, uint256 amount, BurnParams calldata p) private {
        if (p.beneficiary == address(0)) revert Router__ZeroAddress();
        if (p.maxFee >= amount) revert Router__MaxFeeTooHigh(p.maxFee, amount);

        bytes32 hookSalt = hookSaltOf(payer, p.salt);
        usdc.forceApprove(address(tokenMessenger), amount);
        tokenMessenger.depositForBurnWithHook(
            amount,
            destinationDomain,
            destinationSolver,
            address(usdc),
            destinationSolver,
            p.maxFee,
            p.minFinalityThreshold,
            abi.encode(p.beneficiary, hookSalt)
        );
        emit Burned(payer, p.beneficiary, amount, p.maxFee, p.minFinalityThreshold, hookSalt);
    }
}
