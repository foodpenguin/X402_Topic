// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev EIP-3009（簽名授權轉帳）的最小介面。Circle 的 USDC（FiatToken v2 起）有實作。
interface IERC3009 {
    /// @notice 以 `from` 的簽名把款項轉給呼叫者。只有收款人（`to`）本人可以呼叫，交易不會被別人搶先送出。
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;

    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

/// @dev Uniswap v3 `SwapRouter02` 的最小介面（`IV3SwapRouter.exactInput`；結構沒有 deadline 欄位）。
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path; // tokenIn(20) fee(3) token(20) [fee(3) token(20) ...]
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IWETH9 {
    function deposit() external payable;
}
