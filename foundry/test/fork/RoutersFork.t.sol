// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Vault} from "../../src/Vault.sol";
import {RouterBase} from "../../src/RouterBase.sol";
import {DepositRouter} from "../../src/DepositRouter.sol";
import {SourceRouter} from "../../src/SourceRouter.sol";

interface IUsdcDomain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address, bytes32) external view returns (bool);
}

/**
 * @dev 對**真實合約**的 fork 測試（唯讀 fork，不送任何交易到公開網路）。
 *
 * 其他 Router 測試使用自寫的模擬合約；這裡確認對 Uniswap v3 SwapRouter02、Circle 的 USDC（EIP-3009）
 * 與 CCTP V2 TokenMessenger 的介面假設在測試網的真實合約上成立。
 *
 * 需要 RPC 才會執行；未設定環境變數時整組略過：
 *   FORK_ETHEREUM_SEPOLIA_RPC   來源鏈（SourceRouter）
 *   FORK_BASE_SEPOLIA_RPC       目標鏈（DepositRouter）
 */
abstract contract ForkBase is Test {
    bytes32 constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    uint24 internal poolFee;
    address internal usdc;
    address internal weth;
    address internal swapRouter;
    address internal usdcHolder; // 持有測試 USDC 的 Uniswap 池，用來撥款給測試帳戶

    address user;
    uint256 userPk;
    address relayer;

    function _fork(string memory envName) internal returns (bool) {
        string memory rpc = vm.envOr(envName, string(""));
        if (bytes(rpc).length == 0) return false;
        vm.createSelectFork(rpc);
        (user, userPk) = makeAddrAndKey("forkUser");
        relayer = makeAddr("forkRelayer");
        vm.deal(user, 1 ether);
        return true;
    }

    function _giveUsdc(address to, uint256 amount) internal {
        vm.prank(usdcHolder);
        IERC20(usdc).transfer(to, amount);
    }

    function _ethSwap(uint256 amountIn) internal view returns (RouterBase.Swap[] memory swaps) {
        swaps = new RouterBase.Swap[](1);
        swaps[0] = RouterBase.Swap({tokenIn: address(0), amountIn: amountIn, path: abi.encodePacked(weth, poolFee, usdc)});
    }

    function _authorize(address to, uint256 amount, bytes32 nonce) internal view returns (RouterBase.Authorization memory auth) {
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(RECEIVE_TYPEHASH, user, to, amount, uint256(0), validBefore, nonce));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(userPk, keccak256(abi.encodePacked("\x19\x01", IUsdcDomain(usdc).DOMAIN_SEPARATOR(), structHash)));
        auth = RouterBase.Authorization({from: user, amount: amount, validAfter: 0, validBefore: validBefore, v: v, r: r, s: s});
    }
}

/// @dev Ethereum Sepolia：Uniswap → USDC → CCTP 燒毀
contract SourceRouterForkTest is ForkBase {
    address constant TOKEN_MESSENGER = 0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA;
    bytes32 constant SOLVER = bytes32(uint256(uint160(0x3e67910607f5c5318565C5f3359e2d5a9A0d30D3)));
    bytes32 constant DEPOSIT_FOR_BURN = keccak256(
        "DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)"
    );

    SourceRouter router;
    bool active;

    function setUp() public {
        active = _fork("FORK_ETHEREUM_SEPOLIA_RPC");
        if (!active) return;
        usdc = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
        weth = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
        swapRouter = 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E;
        usdcHolder = 0x3289680dD4d6C10bb19b899729cda5eEF58AEfF1; // WETH/USDC 0.05% 池
        poolFee = 500;
        router = new SourceRouter(usdc, TOKEN_MESSENGER, 6, SOLVER, swapRouter, weth);
    }

    function _assertBurnLog(Vm.Log[] memory logs, uint256 amount, address beneficiary, bytes32 hookSalt) internal view {
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != TOKEN_MESSENGER || logs[i].topics[0] != DEPOSIT_FOR_BURN) continue;
            (uint256 burned, bytes32 mintRecipient, uint32 domain,, bytes32 caller,, bytes memory hook) =
                abi.decode(logs[i].data, (uint256, bytes32, uint32, bytes32, bytes32, uint256, bytes));
            assertEq(burned, amount);
            assertEq(mintRecipient, SOLVER);
            assertEq(caller, SOLVER);
            assertEq(domain, 6);
            assertEq(address(uint160(uint256(logs[i].topics[2]))), address(router), "depositor is the router");
            assertEq(hook, abi.encode(beneficiary, hookSalt));
            found = true;
        }
        assertTrue(found, "Circle's TokenMessenger emitted DepositForBurn");
    }

    function test_fork_zapAndBurn_ethThroughRealUniswapAndCctp() public {
        if (!active) return vm.skip(true);
        uint256 supplyBefore = IERC20(usdc).totalSupply();
        SourceRouter.BurnParams memory p =
            SourceRouter.BurnParams({beneficiary: user, salt: keccak256("fork"), maxFee: 0, minFinalityThreshold: 2000});

        vm.recordLogs();
        vm.prank(user);
        uint256 out = router.zapAndBurn{value: 0.001 ether}(_ethSwap(0.001 ether), 1, block.timestamp, p);

        assertGt(out, 0, "the real pool returned USDC");
        assertEq(supplyBefore - IERC20(usdc).totalSupply(), out, "exactly the swapped USDC was burned");
        assertEq(IERC20(usdc).balanceOf(address(router)), 0);
        assertEq(IERC20(weth).balanceOf(address(router)), 0);
        _assertBurnLog(vm.getRecordedLogs(), out, user, router.hookSaltOf(user, keccak256("fork")));
    }

    function test_fork_gaslessBurn_withRealUsdcAuthorization() public {
        if (!active) return vm.skip(true);
        _giveUsdc(user, 10e6);
        SourceRouter.BurnParams memory p =
            SourceRouter.BurnParams({beneficiary: user, salt: keccak256("fork-g"), maxFee: 0, minFinalityThreshold: 2000});
        uint256 fee = 50_000;
        bytes32 nonce = this.nonceOf(p, fee);
        RouterBase.Authorization memory auth = _authorize(address(router), 10e6, nonce);

        vm.recordLogs();
        vm.prank(relayer);
        uint256 burned = router.burnWithAuthorization(auth, p, fee, address(0));

        assertEq(burned, 10e6 - fee);
        assertEq(IERC20(usdc).balanceOf(relayer), fee, "relayer received the signed fee");
        assertEq(IERC20(usdc).balanceOf(user), 0);
        assertTrue(IUsdcDomain(usdc).authorizationState(user, nonce));
        _assertBurnLog(vm.getRecordedLogs(), burned, user, router.hookSaltOf(user, keccak256("fork-g")));

        // 真實的 USDC 同樣拒絕被改過條件的請求
        _giveUsdc(user, 10e6);
        p.salt = keccak256("fork-g2");
        auth = _authorize(address(router), 10e6, this.nonceOf(p, fee));
        vm.prank(relayer);
        vm.expectRevert();
        router.burnWithAuthorization(auth, p, fee + 1, address(0));
    }

    function nonceOf(SourceRouter.BurnParams calldata p, uint256 fee) external view returns (bytes32) {
        return router.burnNonce(p, fee, address(0));
    }
}

/// @dev Base Sepolia：Gasless 入金與 Zap 入金（Vault 在 fork 內另行部署，邏輯與正式合約相同）
contract DepositRouterForkTest is ForkBase {
    DepositRouter router;
    Vault vault;
    bool active;

    function setUp() public {
        active = _fork("FORK_BASE_SEPOLIA_RPC");
        if (!active) return;
        usdc = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
        weth = 0x4200000000000000000000000000000000000006;
        swapRouter = 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
        usdcHolder = 0x46880b404CD35c165EDdefF7421019F8dD25F4Ad; // WETH/USDC 0.3% 池
        poolFee = 3000;

        Vault impl = new Vault();
        vault = Vault(
            address(
                new ERC1967Proxy(
                    address(impl), abi.encodeCall(Vault.initialize, (usdc, makeAddr("ws"), makeAddr("as"), makeAddr("owner")))
                )
            )
        );
        router = new DepositRouter(usdc, address(vault), swapRouter, weth);
    }

    function test_fork_gaslessDeposit_withRealUsdcAuthorization() public {
        if (!active) return vm.skip(true);
        _giveUsdc(user, 5e6);
        uint256 fee = 10_000;
        bytes32 salt = keccak256("fork-d");
        RouterBase.Authorization memory auth = _authorize(address(router), 5e6, router.depositNonce(user, fee, address(0), salt));

        vm.prank(relayer);
        router.depositWithAuthorization(auth, user, fee, address(0), salt);

        assertEq(vault.getUserBalance(user), 5e6 - fee);
        assertEq(IERC20(usdc).balanceOf(relayer), fee);
        assertEq(IERC20(usdc).balanceOf(address(vault)), 5e6 - fee);
        assertEq(IERC20(usdc).balanceOf(address(router)), 0);

        vm.prank(relayer);
        vm.expectRevert();
        router.depositWithAuthorization(auth, user, fee, address(0), salt); // 重放
    }

    function test_fork_zapAndDeposit_ethThroughRealUniswap() public {
        if (!active) return vm.skip(true);
        vm.prank(user);
        uint256 out = router.zapAndDeposit{value: 0.0005 ether}(_ethSwap(0.0005 ether), 1, block.timestamp, user);
        assertGt(out, 0);
        assertEq(vault.getUserBalance(user), out);
        assertEq(IERC20(usdc).balanceOf(address(vault)), out);
        assertEq(IERC20(usdc).balanceOf(address(router)), 0);
        assertEq(IERC20(weth).balanceOf(address(router)), 0);
    }
}
