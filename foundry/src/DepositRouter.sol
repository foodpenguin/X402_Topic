// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {RouterBase} from "./RouterBase.sol";
import {IVault} from "./interface/IVault.sol";

/**
 * @title DepositRouter
 * @dev 同鏈入金的周邊合約（規格 v3 §13、§14），部署在 Vault 所在的鏈：
 *
 *   depositWithAuthorization  Gasless 入金。使用者只簽一份 USDC 的轉帳授權（EIP-3009），由任何人代送；
 *                             手續費從入金額扣給代送者，其餘存入受益人的 Vault 餘額。
 *   zapAndDeposit             Zap 入金。把 ETH 或其他代幣經 Uniswap v3 換成 USDC 後存入 Vault，一筆交易完成。
 *
 * 本合約對 Vault 沒有任何角色，入帳只經無須許可的 Vault.depositFor：Vault 仍然只持有 USDC（D9），
 * Gateway 帳本仍只由 Vault 的 Deposit 事件入帳。共同的安全性質見 RouterBase。
 */
contract DepositRouter is RouterBase {
    using SafeERC20 for IERC20;

    IVault public immutable vault;

    bytes32 private constant DEPOSIT_TAG = keccak256("x402.DepositRouter.depositWithAuthorization");

    event GaslessDeposit(
        address indexed from,
        address indexed beneficiary,
        address indexed relayer,
        uint256 amount,
        uint256 fee,
        address feeRecipient,
        bytes32 nonce
    );
    event ZapDeposit(address indexed payer, address indexed beneficiary, uint256 usdcOut);

    constructor(address usdc_, address vault_, address swapRouter_, address weth_) RouterBase(usdc_, swapRouter_, weth_) {
        if (vault_ == address(0)) revert Router__ZeroAddress();
        vault = IVault(vault_);
    }

    /// @notice 使用者簽名時應使用的 EIP-3009 nonce：綁定本合約、鏈、受益人、手續費與使用者自選的 salt
    function depositNonce(address beneficiary, uint256 fee, address feeRecipient, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(DEPOSIT_TAG, block.chainid, address(this), beneficiary, fee, feeRecipient, salt));
    }

    /// @notice Gasless 入金：以使用者的簽名授權收款，扣除手續費後存入 `beneficiary` 的 Vault 餘額
    /// @param auth        USDC 的 ReceiveWithAuthorization（to 為本合約；nonce 為 depositNonce(beneficiary, fee, salt)）
    /// @param beneficiary Vault 入帳對象
    /// @param fee         付給送出交易者的手續費（使用者簽過；代送者改不了）
    function depositWithAuthorization(
        Authorization calldata auth,
        address beneficiary,
        uint256 fee,
        address feeRecipient,
        bytes32 salt
    ) external nonReentrant returns (uint256 deposited) {
        if (beneficiary == address(0)) revert Router__ZeroAddress();
        bytes32 nonce = depositNonce(beneficiary, fee, feeRecipient, salt);
        deposited = _collect(auth, fee, feeRecipient, nonce);
        _depositToVault(beneficiary, deposited);
        emit GaslessDeposit(auth.from, beneficiary, msg.sender, auth.amount, fee, feeRecipient, nonce);
    }

    /// @notice Zap 入金：換成 USDC 後存入 `beneficiary` 的 Vault 餘額
    /// @param minUsdcOut 可接受的最少 USDC（滑價保護）
    function zapAndDeposit(Swap[] calldata swaps, uint256 minUsdcOut, uint256 deadline, address beneficiary)
        external
        payable
        nonReentrant
        returns (uint256 usdcOut)
    {
        if (beneficiary == address(0)) revert Router__ZeroAddress();
        usdcOut = _swapAll(swaps, minUsdcOut, deadline);
        _depositToVault(beneficiary, usdcOut);
        emit ZapDeposit(msg.sender, beneficiary, usdcOut);
    }

    function _depositToVault(address beneficiary, uint256 amount) private {
        usdc.forceApprove(address(vault), amount);
        vault.depositFor(beneficiary, amount);
    }
}
