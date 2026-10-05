// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {SolverFixture} from "./SolverFixture.sol";
import {RouterBase} from "../../src/RouterBase.sol";
import {DepositRouter} from "../../src/DepositRouter.sol";
import {SourceRouter} from "../../src/SourceRouter.sol";
import {MockSwapRouter02, MockWETH, MockToken} from "../mocks/MockSwap.sol";

/**
 * @dev 入金周邊合約的測試環境：在 SolverFixture（Vault、Solver、模擬的 CCTP）之上，
 *      加上模擬的 Uniswap（固定匯率）、WETH、一個一般代幣，以及兩個 Router。
 *      匯率：1 WETH = 2,000 USDC；1 TKN = 0.001 WETH（即 2 USDC）。
 */
abstract contract RouterFixture is SolverFixture {
    MockSwapRouter02 swapRouter;
    MockWETH weth;
    MockToken tkn;
    DepositRouter depositRouter;
    SourceRouter sourceRouter;

    uint24 constant FEE = 3000;

    function setUp() public virtual override {
        super.setUp();
        weth = new MockWETH();
        tkn = new MockToken("Token", "TKN");
        swapRouter = new MockSwapRouter02();
        swapRouter.setRate(address(weth), address(usdc), 2000e6);
        swapRouter.setRate(address(tkn), address(weth), 0.001e18);
        swapRouter.setRate(address(tkn), address(usdc), 2e6);

        depositRouter = new DepositRouter(address(usdc), address(vault), address(swapRouter), address(weth));
        sourceRouter = new SourceRouter(
            address(usdc), address(srcTokenMessenger), LOCAL_DOMAIN, _b32(address(solverContract)), address(swapRouter), address(weth)
        );

        vm.deal(user1, 10 ether);
        tkn.mint(user1, 1_000e18);
    }

    function _path(address a, address b) internal pure returns (bytes memory) {
        return abi.encodePacked(a, FEE, b);
    }

    function _path(address a, address b, address c) internal pure returns (bytes memory) {
        return abi.encodePacked(a, FEE, b, FEE, c);
    }

    function _one(RouterBase.Swap memory s) internal pure returns (RouterBase.Swap[] memory swaps) {
        swaps = new RouterBase.Swap[](1);
        swaps[0] = s;
    }

    function _ethSwap(uint256 amountIn) internal view returns (RouterBase.Swap memory) {
        return RouterBase.Swap({tokenIn: address(0), amountIn: amountIn, path: _path(address(weth), address(usdc))});
    }

    /// @dev 以 `pk` 簽出 USDC 的 ReceiveWithAuthorization（EIP-3009）
    function _authorize(uint256 pk, address from, address to, uint256 amount, uint256 validBefore, bytes32 nonce)
        internal
        view
        returns (RouterBase.Authorization memory auth)
    {
        bytes32 structHash = keccak256(
            abi.encode(usdc.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, to, amount, uint256(0), validBefore, nonce)
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash)));
        auth = RouterBase.Authorization({from: from, amount: amount, validAfter: 0, validBefore: validBefore, v: v, r: r, s: s});
    }

    /// @dev 取出最近一次來源鏈燒毀的 CCTP 訊息，並由「證明服務」填入 nonce 與實際費用（與 Circle 的行為一致）
    function _attestedMessage(Vm.Log[] memory logs, bytes32 nonce, uint256 feeExecuted)
        internal
        pure
        returns (bytes memory message)
    {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == keccak256("MessageSent(bytes)")) message = abi.decode(logs[i].data, (bytes));
        }
        require(message.length > 0, "no MessageSent");
        assembly {
            mstore(add(message, 44), nonce) // header.nonce（offset 12）
            mstore(add(add(message, 32), 312), feeExecuted) // body.feeExecuted（148 + 164）
        }
    }
}
