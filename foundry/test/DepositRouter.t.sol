// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {RouterFixture} from "./helpers/RouterFixture.sol";
import {RouterBase} from "../src/RouterBase.sol";
import {DepositRouter} from "../src/DepositRouter.sol";

/// @dev 同鏈入金周邊合約：Gasless 入金（EIP-3009）與 Zap 入金（Uniswap v3）
contract DepositRouterTest is RouterFixture {
    bytes32 constant SALT = keccak256("deposit-1");
    uint256 constant AMT = 100e6;
    uint256 constant RELAY_FEE = 50_000; // 0.05 USDC

    function _auth(address beneficiary, uint256 fee) internal view returns (RouterBase.Authorization memory) {
        return _authorize(
            user1Pk, user1, address(depositRouter), AMT, block.timestamp + 1 hours, depositRouter.depositNonce(beneficiary, fee, address(0), SALT)
        );
    }

    function _assertRouterEmpty() internal view {
        assertEq(usdc.balanceOf(address(depositRouter)), 0, "router keeps no USDC");
        assertEq(weth.balanceOf(address(depositRouter)), 0, "router keeps no WETH");
        assertEq(tkn.balanceOf(address(depositRouter)), 0, "router keeps no tokens");
        assertEq(address(depositRouter).balance, 0, "router keeps no ETH");
    }

    // ── Gasless 入金 ───────────────────────────

    function test_gaslessDeposit_userPaysNoGas_relayerTakesSignedFee() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        uint256 userUsdc = usdc.balanceOf(user1);
        uint256 userEth = user1.balance;
        uint256 relayerUsdc = usdc.balanceOf(relayer);
        uint256 vaultHeld = usdc.balanceOf(address(vault));

        vm.expectEmit(true, true, true, true, address(depositRouter));
        emit DepositRouter.GaslessDeposit(user1, user1, relayer, AMT, RELAY_FEE, address(0), depositRouter.depositNonce(user1, RELAY_FEE, address(0), SALT));
        vm.prank(relayer);
        uint256 deposited = depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);

        assertEq(deposited, AMT - RELAY_FEE);
        assertEq(vault.getUserBalance(user1), AMT - RELAY_FEE, "credited in the Vault");
        assertEq(usdc.balanceOf(address(vault)) - vaultHeld, AMT - RELAY_FEE, "real USDC moved into the Vault");
        assertEq(userUsdc - usdc.balanceOf(user1), AMT);
        assertEq(usdc.balanceOf(relayer) - relayerUsdc, RELAY_FEE);
        assertEq(user1.balance, userEth, "the user sent no transaction");
        _assertRouterEmpty();
    }

    function test_gaslessDeposit_zeroFee_andOtherBeneficiary() public {
        RouterBase.Authorization memory auth = _auth(provider1, 0);
        vm.prank(relayer);
        depositRouter.depositWithAuthorization(auth, provider1, 0, address(0), SALT);
        assertEq(vault.getUserBalance(provider1), AMT);
        assertEq(vault.getUserBalance(user1), 0);
    }

    /// @dev 代送者把手續費調高：重算出的 nonce 不是使用者簽過的那個，USDC 拒絕
    function test_gaslessDeposit_revert_relayerRaisesFee() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE + 1, address(0), SALT);
    }

    /// @dev 代送者把受益人換成自己
    function test_gaslessDeposit_revert_relayerChangesBeneficiary() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        depositRouter.depositWithAuthorization(auth, relayer, RELAY_FEE, address(0), SALT);
    }

    function test_gaslessDeposit_revert_relayerChangesAmountOrSalt() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        auth.amount = AMT * 2;
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);

        auth = _auth(user1, RELAY_FEE);
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), keccak256("other"));
    }

    function test_gaslessDeposit_revert_replay() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        vm.startPrank(relayer);
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);
        vm.expectRevert(bytes("FiatTokenV2: authorization is used or canceled"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), AMT - RELAY_FEE, "credited exactly once");
    }

    function test_gaslessDeposit_revert_expired() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: authorization is expired"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);
    }

    function test_gaslessDeposit_revert_feeNotBelowAmount_zeroAmount_zeroBeneficiary() public {
        RouterBase.Authorization memory auth = _auth(user1, AMT);
        vm.startPrank(relayer);
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__FeeTooHigh.selector, AMT, AMT));
        depositRouter.depositWithAuthorization(auth, user1, AMT, address(0), SALT);

        auth.amount = 0;
        vm.expectRevert(RouterBase.Router__ZeroAmount.selector);
        depositRouter.depositWithAuthorization(auth, user1, 0, address(0), SALT);

        auth = _auth(user1, RELAY_FEE);
        vm.expectRevert(RouterBase.Router__ZeroAddress.selector);
        depositRouter.depositWithAuthorization(auth, address(0), RELAY_FEE, address(0), SALT);
        vm.stopPrank();
    }

    /// @dev 簽名外流也不能繞過本合約：直接向 USDC 送出時，只有收款合約本身能用這份授權
    function test_gaslessDeposit_signatureIsUselessOutsideTheRouter() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        bytes32 nonce = depositRouter.depositNonce(user1, RELAY_FEE, address(0), SALT);
        address attacker = makeAddr("attacker");

        vm.startPrank(attacker);
        vm.expectRevert(bytes("FiatTokenV2: caller must be the payee"));
        usdc.receiveWithAuthorization(user1, address(depositRouter), AMT, 0, auth.validBefore, nonce, auth.v, auth.r, auth.s);
        // 同一份簽名也不是 TransferWithAuthorization（型別不同）
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        usdc.transferWithAuthorization(user1, address(depositRouter), AMT, 0, auth.validBefore, nonce, auth.v, auth.r, auth.s);
        vm.stopPrank();
    }

    /// @dev 另一個 Router 部署（或另一條鏈）的 nonce 不同：簽名不能跨部署重用
    function test_depositNonce_isBoundToThisDeployment() public {
        DepositRouter other = new DepositRouter(address(usdc), address(vault), address(swapRouter), address(weth));
        assertTrue(other.depositNonce(user1, RELAY_FEE, address(0), SALT) != depositRouter.depositNonce(user1, RELAY_FEE, address(0), SALT));

        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        other.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);
    }

    function testFuzz_gaslessDeposit_conserves(uint256 amount, uint256 fee) public {
        amount = bound(amount, 1, 5_000e6);
        fee = bound(fee, 0, amount - 1);
        RouterBase.Authorization memory auth = _authorize(
            user1Pk, user1, address(depositRouter), amount, block.timestamp + 1, depositRouter.depositNonce(user1, fee, address(0), SALT)
        );
        uint256 relayerBefore = usdc.balanceOf(relayer);
        vm.prank(relayer);
        depositRouter.depositWithAuthorization(auth, user1, fee, address(0), SALT);
        assertEq(vault.getUserBalance(user1) + (usdc.balanceOf(relayer) - relayerBefore), amount);
        _assertRouterEmpty();
    }

    // ── Zap 入金 ───────────────────────────────

    function test_zap_ethToVault_inOneTransaction() public {
        vm.expectEmit(true, true, false, true, address(depositRouter));
        emit DepositRouter.ZapDeposit(user1, user1, 20e6);
        vm.prank(user1);
        uint256 out = depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 19e6, block.timestamp, user1);
        assertEq(out, 20e6);
        assertEq(vault.getUserBalance(user1), 20e6);
        _assertRouterEmpty();
    }

    function test_zap_erc20_singleHop_andMultiHop() public {
        vm.startPrank(user1);
        tkn.approve(address(depositRouter), 15e18);
        depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(tkn), 5e18, _path(address(tkn), address(usdc)))), 10e6, block.timestamp, user1
        );
        assertEq(vault.getUserBalance(user1), 10e6);
        // TKN → WETH → USDC：10 TKN = 0.01 WETH = 20 USDC
        depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(tkn), 10e18, _path(address(tkn), address(weth), address(usdc)))), 20e6, block.timestamp, provider1
        );
        vm.stopPrank();
        assertEq(vault.getUserBalance(provider1), 20e6);
        _assertRouterEmpty();
    }

    /// @dev 多代幣：ETH、一般代幣與 USDC 合併成一次入金
    function test_zap_multipleInputs() public {
        RouterBase.Swap[] memory swaps = new RouterBase.Swap[](3);
        swaps[0] = _ethSwap(0.005 ether); // 10 USDC
        swaps[1] = RouterBase.Swap(address(tkn), 3e18, _path(address(tkn), address(usdc))); // 6 USDC
        swaps[2] = RouterBase.Swap(address(usdc), 4e6, ""); // 4 USDC，不換幣
        vm.startPrank(user1);
        tkn.approve(address(depositRouter), 3e18);
        usdc.approve(address(depositRouter), 4e6);
        uint256 out = depositRouter.zapAndDeposit{value: 0.005 ether}(swaps, 20e6, block.timestamp, user1);
        vm.stopPrank();
        assertEq(out, 20e6);
        assertEq(vault.getUserBalance(user1), 20e6);
        _assertRouterEmpty();
    }

    function test_zap_revert_slippage() public {
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__InsufficientOutput.selector, 20e6, 20e6 + 1));
        depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 20e6 + 1, block.timestamp, user1);
        assertEq(user1.balance, 10 ether, "nothing is taken when the zap reverts");
    }

    function test_zap_revert_deadline_noSwaps_zeroAmount_zeroBeneficiary() public {
        RouterBase.Swap[] memory none = new RouterBase.Swap[](0);
        vm.startPrank(user1);
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__DeadlinePassed.selector, block.timestamp - 1));
        depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp - 1, user1);
        vm.expectRevert(RouterBase.Router__NoSwaps.selector);
        depositRouter.zapAndDeposit(none, 0, block.timestamp, user1);
        vm.expectRevert(RouterBase.Router__ZeroAmount.selector);
        depositRouter.zapAndDeposit(_one(_ethSwap(0)), 0, block.timestamp, user1);
        vm.expectRevert(RouterBase.Router__ZeroAddress.selector);
        depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, address(0));
        vm.stopPrank();
    }

    /// @dev 路徑必須由輸入代幣開始、以 USDC 結束
    function test_zap_revert_invalidPath() public {
        vm.startPrank(user1);
        tkn.approve(address(depositRouter), 10e18);
        // 換出來的不是 USDC
        vm.expectRevert(RouterBase.Router__InvalidPath.selector);
        depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(tkn), 1e18, _path(address(tkn), address(weth)))), 0, block.timestamp, user1
        );
        // 路徑的第一個代幣與輸入代幣不同
        vm.expectRevert(RouterBase.Router__InvalidPath.selector);
        depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(tkn), 1e18, _path(address(weth), address(usdc)))), 0, block.timestamp, user1
        );
        // 長度不合法
        vm.expectRevert(RouterBase.Router__InvalidPath.selector);
        depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(tkn), 1e18, abi.encodePacked(address(tkn), address(usdc)))), 0, block.timestamp, user1
        );
        // USDC 直接入金時不得帶路徑
        usdc.approve(address(depositRouter), 1e6);
        vm.expectRevert(RouterBase.Router__InvalidPath.selector);
        depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(usdc), 1e6, _path(address(usdc), address(usdc)))), 0, block.timestamp, user1
        );
        vm.stopPrank();
    }

    function test_zap_revert_ethMismatch() public {
        vm.startPrank(user1);
        // 多送的 ETH 不會被合約吞掉：整筆 revert
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__EthMismatch.selector, 0.02 ether, 0.01 ether));
        depositRouter.zapAndDeposit{value: 0.02 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, user1);
        // 少送
        vm.expectRevert();
        depositRouter.zapAndDeposit{value: 0.005 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, user1);
        vm.stopPrank();
    }

    function test_router_rejectsPlainEth() public {
        vm.prank(user1);
        (bool ok,) = address(depositRouter).call{value: 1 ether}("");
        assertFalse(ok);
    }

    /// @dev 沒有設定 Uniswap 的部署只提供 Gasless；Zap 的換幣路徑不可用，USDC 直接入金仍可
    function test_routerWithoutSwapRouter_onlyGasless() public {
        DepositRouter plain = new DepositRouter(address(usdc), address(vault), address(0), address(0));
        vm.startPrank(user1);
        vm.expectRevert();
        plain.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, user1);
        usdc.approve(address(plain), 3e6);
        plain.zapAndDeposit(_one(RouterBase.Swap(address(usdc), 3e6, "")), 3e6, block.timestamp, user1);
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 3e6);
    }

    /// @dev Vault 的償付不變式不受影響：入帳都是真實的 USDC
    function test_vaultSolvency_afterRouterDeposits() public {
        RouterBase.Authorization memory auth = _auth(user1, RELAY_FEE);
        vm.prank(relayer);
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);
        vm.prank(user1);
        depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, provider1);
        assertEq(
            usdc.balanceOf(address(vault)),
            vault.getUserBalance(user1) + vault.getUserBalance(provider1) + vault.getTreasuryBalance() + vault.getTotalBondHeld()
        );
    }

    // ── 審查後補上的性質 ───────────────────────

    /// @dev 手續費付給使用者簽名指定的收款人：抄走交易搶先送出的人拿不到
    function test_gaslessDeposit_feeGoesToSignedRecipient_notToWhoeverSubmits() public {
        address copycat = makeAddr("copycat");
        RouterBase.Authorization memory auth = _authorize(
            user1Pk, user1, address(depositRouter), AMT, block.timestamp + 1 hours, depositRouter.depositNonce(user1, RELAY_FEE, relayer, SALT)
        );
        vm.prank(copycat);
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, relayer, SALT);
        assertEq(usdc.balanceOf(copycat), 0, "the submitter gets nothing");
        assertEq(usdc.balanceOf(relayer), RELAY_FEE, "the signed recipient is paid");
        assertEq(vault.getUserBalance(user1), AMT - RELAY_FEE);
        _assertRouterEmpty();
    }

    /// @dev 收款人是簽名的一部分：改成自己就不是使用者簽過的 nonce
    function test_gaslessDeposit_revert_feeRecipientChanged() public {
        address copycat = makeAddr("copycat");
        RouterBase.Authorization memory auth = _authorize(
            user1Pk, user1, address(depositRouter), AMT, block.timestamp + 1 hours, depositRouter.depositNonce(user1, RELAY_FEE, relayer, SALT)
        );
        vm.startPrank(copycat);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, copycat, SALT);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT);
        vm.stopPrank();
        assertEq(usdc.balanceOf(copycat), 0);
    }

    /// @dev 池子的流動性不足時 Uniswap 只成交一部分：整筆交易失敗，輸入不會卡在 Router 裡
    function test_zap_revert_partialFill_noInputStranded() public {
        swapRouter.setFillBps(6_000); // 只用掉 60%
        uint256 ethBefore = user1.balance;
        vm.prank(user1);
        // minUsdcOut 以報價合約的數字設定也擋不住：報價回傳的就是部分成交的產出
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__PartialFill.selector, address(weth)));
        depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 12e6, block.timestamp, user1);
        assertEq(user1.balance, ethBefore, "the user keeps the ETH");

        vm.startPrank(user1);
        tkn.approve(address(depositRouter), 5e18);
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__PartialFill.selector, address(tkn)));
        depositRouter.zapAndDeposit(_one(RouterBase.Swap(address(tkn), 5e18, _path(address(tkn), address(usdc)))), 1, block.timestamp, user1);
        vm.stopPrank();
        assertEq(tkn.balanceOf(user1), 1_000e18);
        assertEq(vault.getUserBalance(user1), 0);
        _assertRouterEmpty();

        // 恢復完整成交後照常運作，Router 對 SwapRouter 的授權額度沒有殘留
        swapRouter.setFillBps(10_000);
        vm.prank(user1);
        depositRouter.zapAndDeposit{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 20e6, block.timestamp, user1);
        assertEq(weth.allowance(address(depositRouter), address(swapRouter)), 0);
        assertEq(tkn.allowance(address(depositRouter), address(swapRouter)), 0);
        _assertRouterEmpty();
    }

    /// @dev 有人誤轉代幣進 Router：那些代幣不屬於任何一筆交易，之後的 Zap 不會動用它，也不會因此失敗
    function test_zap_strayBalanceIsNeitherUsedNorBlocking() public {
        tkn.mint(address(depositRouter), 7e18);
        vm.startPrank(user1);
        tkn.approve(address(depositRouter), 5e18);
        uint256 out = depositRouter.zapAndDeposit(
            _one(RouterBase.Swap(address(tkn), 5e18, _path(address(tkn), address(usdc)))), 10e6, block.timestamp, user1
        );
        vm.stopPrank();
        assertEq(out, 10e6, "only the caller's own input was swapped");
        assertEq(tkn.balanceOf(address(depositRouter)), 7e18);
    }
}
