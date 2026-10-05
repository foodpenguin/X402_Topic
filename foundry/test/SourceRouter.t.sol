// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {RouterFixture} from "./helpers/RouterFixture.sol";
import {RouterBase} from "../src/RouterBase.sol";
import {SourceRouter} from "../src/SourceRouter.sol";
import {ISolver} from "../src/interface/ISolver.sol";

/**
 * @dev 來源鏈的入金周邊合約：原子化 Zap（Uniswap → CCTP 燒毀）與 Gasless 的跨鏈入金。
 *      燒毀後的訊息交給真正的 Solver 合約處理（墊付、報銷或直接入帳），驗證兩端對得起來。
 *      測試把來源鏈與目標鏈放在同一個 EVM 內，兩組模擬的 CCTP 合約共用一個 MockUSDC。
 */
contract SourceRouterTest is RouterFixture {
    bytes32 constant SALT = keccak256("burn-1");
    bytes32 constant NONCE = keccak256("iris-nonce-1");
    uint256 constant AMT = 100e6;
    uint256 constant RELAY_FEE = 80_000; // 0.08 USDC

    function _params(address beneficiary, uint256 maxFee, uint32 threshold) internal pure returns (SourceRouter.BurnParams memory) {
        return SourceRouter.BurnParams({beneficiary: beneficiary, salt: SALT, maxFee: maxFee, minFinalityThreshold: threshold});
    }

    function _auth(SourceRouter.BurnParams memory p, uint256 fee) internal view returns (RouterBase.Authorization memory) {
        return _authorize(user1Pk, user1, address(sourceRouter), AMT, block.timestamp + 1 hours, this.burnNonceOf(p, fee));
    }

    /// @dev burnNonce 的參數是 calldata：經外部呼叫轉一次
    function burnNonceOf(SourceRouter.BurnParams calldata p, uint256 fee) external view returns (bytes32) {
        return sourceRouter.burnNonce(p, fee, address(0));
    }

    function _assertRouterEmpty() internal view {
        assertEq(usdc.balanceOf(address(sourceRouter)), 0, "router keeps no USDC");
        assertEq(weth.balanceOf(address(sourceRouter)), 0, "router keeps no WETH");
        assertEq(address(sourceRouter).balance, 0, "router keeps no ETH");
    }

    function test_immutables() public view {
        assertEq(address(sourceRouter.usdc()), address(usdc));
        assertEq(address(sourceRouter.tokenMessenger()), address(srcTokenMessenger));
        assertEq(sourceRouter.destinationDomain(), LOCAL_DOMAIN);
        assertEq(sourceRouter.destinationSolver(), _b32(address(solverContract)));
    }

    // ── 原子化 Zap ─────────────────────────────

    /// @dev ETH → USDC → 燒毀，一筆交易；目標鏈由 Solver 墊付，之後以鑄幣報銷
    function test_zapAndBurn_eth_thenSolverFrontsAndIsReimbursed() public {
        _fundSolver(solver1, 1_000e6);
        uint256 supplyBefore = usdc.totalSupply();

        vm.recordLogs();
        vm.prank(user1);
        uint256 out = sourceRouter.zapAndBurn{value: 0.05 ether}(
            _one(_ethSwap(0.05 ether)), 99e6, block.timestamp, _params(provider1, 0, 2000)
        );
        assertEq(out, 100e6);
        assertEq(usdc.totalSupply(), supplyBefore, "minted by the swap, then burned by CCTP");
        _assertRouterEmpty();
        bytes memory message = _attestedMessage(vm.getRecordedLogs(), NONCE, 0);

        // 目標鏈：messageSender 是 SourceRouter；受益人與 salt 取自 hookData
        ISolver.Intent memory intent = ISolver.Intent({
            sourceDomain: SOURCE_DOMAIN,
            messageSender: _b32(address(sourceRouter)),
            beneficiary: provider1,
            amount: 100e6,
            maxFee: 0,
            salt: sourceRouter.hookSaltOf(user1, SALT)
        });
        bytes32 id = _fulfill(solver1, intent);
        (uint256 userAmount, uint256 platformFee,) = solverContract.quote(100e6, 0);
        assertEq(vault.getUserBalance(provider1), userAmount, "beneficiary credited by the solver");

        vm.prank(relayer);
        bytes32 settled = solverContract.settle(message, _attest(message));
        assertEq(settled, id, "the attested message matches the fronted intent");
        assertEq(uint8(solverContract.getIntent(id).state), uint8(ISolver.IntentState.SETTLED));
        assertEq(solverContract.getSolverInfo(solver1).liquidity, 1_000e6 - (userAmount + platformFee) + 100e6);
        assertEq(vault.getUserBalance(address(sourceRouter)), 0, "nothing is credited to the router itself");
    }

    /// @dev 多代幣、多跳合併成一次燒毀；沒有 Solver 墊付時直接入帳
    function test_zapAndBurn_multipleInputs_directDeposit() public {
        RouterBase.Swap[] memory swaps = new RouterBase.Swap[](2);
        swaps[0] = _ethSwap(0.01 ether); // 20 USDC
        swaps[1] = RouterBase.Swap(address(tkn), 10e18, _path(address(tkn), address(weth), address(usdc))); // 20 USDC

        vm.recordLogs();
        vm.startPrank(user1);
        tkn.approve(address(sourceRouter), 10e18);
        vm.expectEmit(true, true, false, true, address(sourceRouter));
        emit SourceRouter.Burned(user1, user1, 40e6, 4_000, 1000, sourceRouter.hookSaltOf(user1, SALT));
        sourceRouter.zapAndBurn{value: 0.01 ether}(swaps, 40e6, block.timestamp, _params(user1, 4_000, 1000));
        vm.stopPrank();
        bytes memory message = _attestedMessage(vm.getRecordedLogs(), NONCE, 4_000);

        vm.prank(relayer);
        solverContract.settle(message, _attest(message));
        uint256 platformFee = (40e6 * PLATFORM_FEE_BPS) / 10_000;
        assertEq(vault.getUserBalance(user1), 40e6 - 4_000 - platformFee);
        _assertRouterEmpty();
    }

    function test_zapAndBurn_revert_slippage_zeroBeneficiary_maxFee() public {
        vm.startPrank(user1);
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__InsufficientOutput.selector, 20e6, 21e6));
        sourceRouter.zapAndBurn{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 21e6, block.timestamp, _params(user1, 0, 2000));

        // 受益人為零地址時，目標鏈會把款項記給 messageSender（本合約）：必須在來源鏈就擋下
        vm.expectRevert(RouterBase.Router__ZeroAddress.selector);
        sourceRouter.zapAndBurn{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, _params(address(0), 0, 2000));

        vm.expectRevert(abi.encodeWithSelector(SourceRouter.Router__MaxFeeTooHigh.selector, 20e6, 20e6));
        sourceRouter.zapAndBurn{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 0, block.timestamp, _params(user1, 20e6, 2000));
        vm.stopPrank();
        assertEq(user1.balance, 10 ether);
    }

    /// @dev 不同付款人選了相同的 salt，入金識別碼仍不同
    function test_hookSalt_isPerPayer() public view {
        assertTrue(sourceRouter.hookSaltOf(user1, SALT) != sourceRouter.hookSaltOf(provider1, SALT));
        assertTrue(sourceRouter.hookSaltOf(user1, SALT) != sourceRouter.hookSaltOf(user1, keccak256("other")));
    }

    // ── Gasless 的跨鏈入金 ──────────────────────

    function test_gaslessBurn_relayerPaysGas_thenDirectDeposit() public {
        SourceRouter.BurnParams memory p = _params(user1, 0, 2000);
        RouterBase.Authorization memory auth = _auth(p, RELAY_FEE);
        uint256 userEth = user1.balance;
        uint256 relayerUsdc = usdc.balanceOf(relayer);

        vm.recordLogs();
        vm.prank(relayer);
        uint256 burned = sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, address(0));
        assertEq(burned, AMT - RELAY_FEE);
        assertEq(usdc.balanceOf(relayer) - relayerUsdc, RELAY_FEE);
        assertEq(user1.balance, userEth, "the user sent no transaction");
        _assertRouterEmpty();
        bytes memory message = _attestedMessage(vm.getRecordedLogs(), NONCE, 0);

        vm.prank(relayer);
        solverContract.settle(message, _attest(message));
        uint256 platformFee = ((AMT - RELAY_FEE) * PLATFORM_FEE_BPS) / 10_000;
        assertEq(vault.getUserBalance(user1), AMT - RELAY_FEE - platformFee);
    }

    /// @dev 代送者改動任何一項條件（手續費、受益人、Circle 費用上限、finality），簽名即失效
    function test_gaslessBurn_revert_relayerChangesAnyTerm() public {
        SourceRouter.BurnParams memory p = _params(user1, 0, 2000);
        RouterBase.Authorization memory auth = _auth(p, RELAY_FEE);

        vm.startPrank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE + 1, address(0));

        SourceRouter.BurnParams memory q = _params(relayer, 0, 2000);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, q, RELAY_FEE, address(0));

        q = _params(user1, 1e6, 2000);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, q, RELAY_FEE, address(0));

        q = _params(user1, 0, 1000);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, q, RELAY_FEE, address(0));

        q = _params(user1, 0, 2000);
        q.salt = keccak256("other");
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, q, RELAY_FEE, address(0));
        vm.stopPrank();
    }

    function test_gaslessBurn_revert_replay() public {
        SourceRouter.BurnParams memory p = _params(user1, 0, 2000);
        RouterBase.Authorization memory auth = _auth(p, RELAY_FEE);
        vm.startPrank(relayer);
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, address(0));
        vm.expectRevert(bytes("FiatTokenV2: authorization is used or canceled"));
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, address(0));
        vm.stopPrank();
    }

    /// @dev 同鏈入金的簽名不能拿到來源鏈的 Router 用（nonce 的標記與合約位址都不同）
    function test_gaslessBurn_revert_depositSignatureIsNotABurnSignature() public {
        RouterBase.Authorization memory depositAuth = _authorize(
            user1Pk, user1, address(depositRouter), AMT, block.timestamp + 1 hours, depositRouter.depositNonce(user1, RELAY_FEE, address(0), SALT)
        );
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(depositAuth, _params(user1, 0, 2000), RELAY_FEE, address(0));
    }

    function test_gaslessBurn_revert_zeroBeneficiary_andMaxFee() public {
        SourceRouter.BurnParams memory p = _params(address(0), 0, 2000);
        RouterBase.Authorization memory auth = _auth(p, RELAY_FEE);
        vm.prank(relayer);
        vm.expectRevert(RouterBase.Router__ZeroAddress.selector);
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, address(0));

        p = _params(user1, AMT, 1000);
        auth = _auth(p, RELAY_FEE);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(SourceRouter.Router__MaxFeeTooHigh.selector, AMT, AMT - RELAY_FEE));
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, address(0));
        assertEq(usdc.balanceOf(user1), 10_000e6, "a reverted burn takes nothing from the user");
    }

    // ── 審查後補上的性質 ───────────────────────

    /// @dev 手續費付給簽名指定的收款人；改掉收款人或拿掉（改成付給送出者）都使簽名失效
    function test_gaslessBurn_feeGoesToSignedRecipient() public {
        address copycat = makeAddr("copycat");
        SourceRouter.BurnParams memory p = _params(user1, 0, 2000);
        RouterBase.Authorization memory auth =
            _authorize(user1Pk, user1, address(sourceRouter), AMT, block.timestamp + 1 hours, this.burnNonceFor(p, RELAY_FEE, relayer));

        vm.startPrank(copycat);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, copycat);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, address(0));
        uint256 burned = sourceRouter.burnWithAuthorization(auth, p, RELAY_FEE, relayer);
        vm.stopPrank();

        assertEq(burned, AMT - RELAY_FEE);
        assertEq(usdc.balanceOf(copycat), 0, "the submitter gets nothing");
        assertEq(usdc.balanceOf(relayer), RELAY_FEE);
        assertEq(usdc.balanceOf(address(sourceRouter)), 0);
    }

    function burnNonceFor(SourceRouter.BurnParams calldata p, uint256 fee, address feeRecipient) external view returns (bytes32) {
        return sourceRouter.burnNonce(p, fee, feeRecipient);
    }

    /// @dev 跨鏈 Zap 遇到部分成交同樣整筆失敗：不會只燒掉一部分而把其餘輸入留在 Router
    function test_zapAndBurn_revert_partialFill() public {
        swapRouter.setFillBps(5_000);
        uint256 supply = usdc.totalSupply();
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(RouterBase.Router__PartialFill.selector, address(weth)));
        sourceRouter.zapAndBurn{value: 0.01 ether}(_one(_ethSwap(0.01 ether)), 1, block.timestamp, _params(user1, 0, 2000));
        assertEq(usdc.totalSupply(), supply, "nothing was burned");
        assertEq(weth.balanceOf(address(sourceRouter)), 0);
    }
}
