// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IERC3009, ISwapRouter02, IWETH9} from "./interface/IRouterDeps.sol";

/**
 * @title RouterBase
 * @dev 入金周邊合約（DepositRouter、SourceRouter）的共用邏輯：以簽名授權收款（Gasless）與經 Uniswap v3 換成 USDC（Zap）。
 *
 * 周邊合約的共同性質（規格 v3 §13、§14）：
 *   - 對 Vault 沒有任何角色：只呼叫無須許可的 Vault.depositFor，或在來源鏈呼叫 Circle 的 TokenMessenger。
 *   - 不可升級、沒有 owner、沒有任何管理函式；設定全部是 immutable。
 *   - 交易之間不保留任何資金：每筆交易收到多少 USDC 就全部送出。
 *   - 代送者（msg.sender）不能更改使用者簽過的任何條件：受益人、手續費、手續費的收款人與其餘參數都綁在 EIP-3009 的 nonce 裡，
 *     由合約重算；被改動就不是使用者簽過的那個 nonce，USDC 會拒絕。
 *   - 手續費付給使用者簽名指定的收款人，不是「誰送出就給誰」：抄走交易搶先送出的人拿不到手續費
 *     （收款人為零地址時才付給 msg.sender，由使用者自己選擇開放給任何代送者）。
 */
abstract contract RouterBase is ReentrancyGuard {
    using SafeERC20 for IERC20;

    error Router__ZeroAddress();
    error Router__ZeroAmount();
    error Router__FeeTooHigh(uint256 fee, uint256 amount);
    error Router__DeadlinePassed(uint256 deadline);
    error Router__NoSwaps();
    error Router__InvalidPath();
    error Router__EthMismatch(uint256 sent, uint256 required);
    error Router__InsufficientOutput(uint256 usdcOut, uint256 minUsdcOut);
    error Router__PartialFill(address tokenIn);

    /// @dev 以簽名授權收款的參數（EIP-3009 ReceiveWithAuthorization；nonce 由合約依其餘條件算出）
    struct Authorization {
        address from;
        uint256 amount;
        uint256 validAfter;
        uint256 validBefore;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @dev 一筆換幣。tokenIn 為零地址表示 ETH（先包成 WETH）；tokenIn 就是 USDC 時 path 留空、不換幣。
    struct Swap {
        address tokenIn;
        uint256 amountIn;
        bytes path; // Uniswap v3 路徑：第一個代幣必須是 tokenIn（ETH 時為 WETH），最後一個必須是 USDC
    }

    IERC20 public immutable usdc;
    ISwapRouter02 public immutable swapRouter;
    address public immutable weth;

    uint256 private constant ADDR = 20;
    uint256 private constant HOP = 23; // fee(3) + token(20)

    constructor(address usdc_, address swapRouter_, address weth_) {
        if (usdc_ == address(0)) revert Router__ZeroAddress();
        usdc = IERC20(usdc_);
        // swapRouter／weth 可為零地址：該部署不提供 Zap（只有 Gasless）
        swapRouter = ISwapRouter02(swapRouter_);
        weth = weth_;
    }

    /// @dev 以 `auth.from` 的簽名收取 USDC，並把 `fee` 付給 `feeRecipient`（零地址時付給送出交易的人）。回傳扣除手續費後的金額。
    function _collect(Authorization calldata auth, uint256 fee, address feeRecipient, bytes32 nonce) internal returns (uint256 net) {
        if (auth.amount == 0) revert Router__ZeroAmount();
        if (fee >= auth.amount) revert Router__FeeTooHigh(fee, auth.amount);
        IERC3009(address(usdc)).receiveWithAuthorization(
            auth.from, address(this), auth.amount, auth.validAfter, auth.validBefore, nonce, auth.v, auth.r, auth.s
        );
        if (fee != 0) usdc.safeTransfer(feeRecipient == address(0) ? msg.sender : feeRecipient, fee);
        net = auth.amount - fee;
    }

    /// @dev 依序執行換幣，回傳這筆交易實際取得的 USDC（以餘額差計算，不採信路由器的回傳值）
    function _swapAll(Swap[] calldata swaps, uint256 minUsdcOut, uint256 deadline) internal returns (uint256 usdcOut) {
        if (block.timestamp > deadline) revert Router__DeadlinePassed(deadline);
        if (swaps.length == 0) revert Router__NoSwaps();

        uint256 balanceBefore = usdc.balanceOf(address(this));
        uint256 ethRequired;
        for (uint256 i; i < swaps.length; ++i) {
            Swap calldata s = swaps[i];
            if (s.amountIn == 0) revert Router__ZeroAmount();

            if (s.tokenIn == address(usdc)) {
                // 直接以 USDC 入金：不換幣
                if (s.path.length != 0) revert Router__InvalidPath();
                usdc.safeTransferFrom(msg.sender, address(this), s.amountIn);
                continue;
            }

            address tokenIn = s.tokenIn;
            uint256 amountIn = s.amountIn;
            uint256 held; // 收款前本合約持有的 tokenIn（正常為 0；有人誤轉進來的不屬於這筆交易）
            if (tokenIn == address(0)) {
                if (weth == address(0)) revert Router__ZeroAddress();
                tokenIn = weth;
                held = IERC20(tokenIn).balanceOf(address(this));
                ethRequired += amountIn;
                IWETH9(weth).deposit{value: amountIn}();
            } else {
                // 以實際收到的數量為準（代幣可能在轉帳時扣費）
                held = IERC20(tokenIn).balanceOf(address(this));
                IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
                amountIn = IERC20(tokenIn).balanceOf(address(this)) - held;
                if (amountIn == 0) revert Router__ZeroAmount();
            }
            _checkPath(s.path, tokenIn);

            IERC20(tokenIn).forceApprove(address(swapRouter), amountIn);
            swapRouter.exactInput(
                ISwapRouter02.ExactInputParams({path: s.path, recipient: address(this), amountIn: amountIn, amountOutMinimum: 0})
            );
            // 輸入必須被完全用掉。池子的流動性不足時 Uniswap 只會成交一部分，沒用掉的輸入會留在本合約裡（沒有人能取回）；
            // 報價合約也不會標示部分成交。與其退回餘額，直接讓整筆交易失敗：使用者應改用較小的金額或別的路徑。
            if (IERC20(tokenIn).balanceOf(address(this)) != held) revert Router__PartialFill(tokenIn);
        }
        if (msg.value != ethRequired) revert Router__EthMismatch(msg.value, ethRequired);

        usdcOut = usdc.balanceOf(address(this)) - balanceBefore;
        // 滑價保護只看最後的總數：使用者關心的是實際入金的 USDC
        if (usdcOut == 0 || usdcOut < minUsdcOut) revert Router__InsufficientOutput(usdcOut, minUsdcOut);
    }

    /// @dev 路徑必須由 tokenIn 開始、以 USDC 結束：換出來的不是 USDC 就沒有東西可以入金
    function _checkPath(bytes calldata path, address tokenIn) private view {
        if (address(swapRouter) == address(0) || tokenIn == address(0)) revert Router__ZeroAddress();
        uint256 len = path.length;
        if (len < ADDR + HOP || (len - ADDR) % HOP != 0) revert Router__InvalidPath();
        address first = address(bytes20(path[:ADDR]));
        address last = address(bytes20(path[len - ADDR:]));
        if (first != tokenIn || last != address(usdc)) revert Router__InvalidPath();
    }
}
