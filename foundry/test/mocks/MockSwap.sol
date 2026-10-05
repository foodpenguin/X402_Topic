// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @dev 測試用 WETH：存入 ETH 鑄出等量代幣
contract MockWETH is ERC20 {
    constructor() ERC20("Wrapped Ether", "WETH") {}

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "MockWETH: transfer failed");
    }
}

/// @dev 測試用的一般代幣（18 位小數，可自由 mint）
contract MockToken is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/**
 * @dev 測試用的 Uniswap v3 SwapRouter02：只實作 exactInput，以固定匯率換幣。
 *
 * 路徑版面與真實合約相同（token(20) fee(3) token(20) ...），可多跳。收走第一個代幣，
 * 依每一跳的匯率換算後把最後一個代幣**鑄給** recipient（最後一個代幣需可自由 mint，例如 MockUSDC）。
 * 匯率以 1e18 為基數：out = in × rate / 1e18。與真實 Uniswap 的相容性另由 fork 測試驗證。
 */
contract MockSwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    mapping(address => mapping(address => uint256)) public rate;
    /// @dev 實際成交的比例（萬分之一）。真實的 Uniswap v3 在池子的流動性不足時只會用掉一部分輸入，且只收走用掉的部分
    uint256 public fillBps = 10_000;

    function setFillBps(uint256 bps) external {
        fillBps = bps;
    }

    function setRate(address tokenIn, address tokenOut, uint256 rateE18) external {
        rate[tokenIn][tokenOut] = rateE18;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut) {
        uint256 consumed = (params.amountIn * fillBps) / 10_000;
        IERC20(address(bytes20(params.path[:20]))).transferFrom(msg.sender, address(this), consumed);
        address tokenOut;
        (amountOut, tokenOut) = _quote(params.path, consumed);
        require(amountOut >= params.amountOutMinimum, "Too little received");
        IMintable(tokenOut).mint(params.recipient, amountOut);
    }

    /// @dev 與 Uniswap QuoterV2.quoteExactInput 相同的函式簽名與回傳形狀；本機測試以本合約兼作報價合約
    function quoteExactInput(bytes calldata path, uint256 amountIn)
        external
        view
        returns (uint256 amountOut, uint160[] memory sqrtPriceX96AfterList, uint32[] memory initializedTicksCrossedList, uint256 gasEstimate)
    {
        // 與 QuoterV2 相同：部分成交時回傳的就是部分成交的產出，不會另外標示
        (amountOut,) = _quote(path, (amountIn * fillBps) / 10_000);
        sqrtPriceX96AfterList = new uint160[](0);
        initializedTicksCrossedList = new uint32[](0);
        gasEstimate = 0;
    }

    function _quote(bytes calldata path, uint256 amountIn) private view returns (uint256 amountOut, address tokenOut) {
        require(path.length >= 43 && (path.length - 20) % 23 == 0, "MockSwapRouter: bad path");
        amountOut = amountIn;
        tokenOut = address(bytes20(path[:20]));
        for (uint256 offset = 20; offset < path.length; offset += 23) {
            address next = address(bytes20(path[offset + 3:offset + 23]));
            uint256 r = rate[tokenOut][next];
            require(r != 0, "MockSwapRouter: no pool");
            amountOut = (amountOut * r) / 1e18;
            tokenOut = next;
        }
    }
}
