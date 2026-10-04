// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev 測試用 Mock USDC — 6 decimals，可自由 mint
contract MockUSDC is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @dev 燒毀呼叫者自己的餘額（模擬 CCTP 來源鏈的燒毀）
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}
