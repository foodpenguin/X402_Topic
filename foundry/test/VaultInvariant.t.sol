// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {TestSetup} from "./helpers/TestSetup.sol";
import {Vault} from "../src/Vault.sol";
import {PaymentGateway} from "../src/PaymentGateway.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {IExitManager} from "../src/interface/IExitManager.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";

/**
 * @title VaultInvariantTest
 * @dev 託管系統的核心償付不變式：
 *        Σ 所有帳戶餘額 + 國庫餘額 == Vault 實際持有的 USDC
 *      任何操作序列（入金 / 結算入帳 / 出金 / 國庫提款 / Gas 代付）都不得打破此式。
 *      單元測試驗證單一路徑正確，invariant 測試驗證狀態機不會走到帳實分歧。
 *
 *      ⚠️ 覆蓋範圍即防護範圍：
 *      缺陷 F6/F7（扣款無去向）之所以能長期存在，正是因為舊版 handler
 *      未涵蓋 PaymentGateway 路徑。**任何會變動 Vault 餘額的合約都必須
 *      納入本 handler**，否則同類缺陷會再次逃過檢測。
 */
contract VaultHandler is Test {
    Vault public vault;
    PaymentGateway public paymentGateway;
    ExitManager public exitManager;
    MockUSDC public usdc;
    address public owner;
    address public settlementPoster;
    address public paymaster;
    uint256 public gatewayPk;

    address[] public users;
    address[] public providers;

    uint256 private _nonceCounter;
    uint256 private _batchCounter;

    constructor(
        Vault vault_,
        PaymentGateway paymentGateway_,
        ExitManager exitManager_,
        MockUSDC usdc_,
        address owner_,
        address settlementPoster_,
        address paymaster_,
        uint256 gatewayPk_
    ) {
        vault = vault_;
        paymentGateway = paymentGateway_;
        exitManager = exitManager_;
        usdc = usdc_;
        owner = owner_;
        settlementPoster = settlementPoster_;
        paymaster = paymaster_;
        gatewayPk = gatewayPk_;

        for (uint256 i; i < 3; ++i) {
            users.push(makeAddr(string(abi.encodePacked("inv-user", i))));
        }
        for (uint256 i; i < 2; ++i) {
            providers.push(makeAddr(string(abi.encodePacked("inv-provider", i))));
        }
    }

    function allActors() external view returns (address[] memory actors) {
        actors = new address[](users.length + providers.length);
        for (uint256 i; i < users.length; ++i) actors[i] = users[i];
        for (uint256 i; i < providers.length; ++i) actors[users.length + i] = providers[i];
    }

    // ── Actions ─────────────────────────────────

    function deposit(uint256 actorSeed, uint256 amount) external {
        address user = users[actorSeed % users.length];
        amount = bound(amount, 1, 1_000_000e6);

        usdc.mint(user, amount);
        vm.startPrank(user);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function postSettlement(uint256 userSeed, uint256 provSeed, uint256 amount, uint256 feeSeed) external {
        address user = users[userSeed % users.length];
        uint256 balance = vault.getUserBalance(user);
        if (balance == 0) return;

        amount = bound(amount, 1, balance);
        // credit 必須 > 0，故 fee 最多 amount - 1
        uint256 fee = amount > 1 ? bound(feeSeed, 0, amount - 1) : 0;

        address[] memory u = new address[](1);
        u[0] = user;
        uint256[] memory d = new uint256[](1);
        d[0] = amount;
        address[] memory p = new address[](1);
        p[0] = providers[provSeed % providers.length];
        uint256[] memory c = new uint256[](1);
        c[0] = amount - fee;

        vm.prank(settlementPoster);
        vault.postSettlementBatch(u, d, p, c, fee, keccak256(abi.encodePacked("inv-batch", _batchCounter++)));
    }

    function withdraw(uint256 actorSeed, uint256 amount) external {
        // 使用者與供應商共用同一出金路徑
        uint256 totalActors = users.length + providers.length;
        uint256 idx = actorSeed % totalActors;
        address actor = idx < users.length ? users[idx] : providers[idx - users.length];

        uint256 balance = vault.getUserBalance(actor);
        if (balance == 0) return;
        amount = bound(amount, 1, balance);

        uint256 deadline = block.timestamp + 1 hours;
        uint256 nonce = _nonceCounter++;
        bytes memory sig = _signWithdraw(actor, amount, deadline, nonce);

        vm.prank(actor);
        vault.userWithdraw(amount, deadline, nonce, sig);
    }

    function withdrawTreasury(uint256 amount) external {
        uint256 balance = vault.getTreasuryBalance();
        if (balance == 0) return;
        amount = bound(amount, 1, balance);

        vm.prank(owner);
        vault.withdrawTreasury(amount, owner);
    }

    /// @dev F7 覆蓋：ERC-4337 Gas 代付路徑（使用者餘額 → 國庫）
    function deductGas(uint256 actorSeed, uint256 amount) external {
        address user = users[actorSeed % users.length];
        uint256 balance = vault.getUserBalance(user);
        if (balance == 0) return;
        amount = bound(amount, 1, balance);

        vm.prank(paymaster);
        paymentGateway.deductGasFromBalance(user, amount);
    }

    /// @dev 免信任出口路徑（§14）：繞過 withdrawSigner 的 Vault.executeExit
    function requestExit(uint256 actorSeed, uint256 amount) external {
        uint256 idx = actorSeed % (users.length + providers.length);
        address actor = idx < users.length ? users[idx] : providers[idx - users.length];

        if (exitManager.getExit(actor).status == IExitManager.ExitStatus.ACTIVE) return;
        amount = bound(amount, 1, 1_000_000e6);

        vm.prank(actor);
        exitManager.requestExit(amount);
    }

    function finalizeExit(uint256 actorSeed) external {
        uint256 idx = actorSeed % (users.length + providers.length);
        address actor = idx < users.length ? users[idx] : providers[idx - users.length];

        IExitManager.ExitRequest memory e = exitManager.getExit(actor);
        if (e.status != IExitManager.ExitStatus.ACTIVE) return;
        if (block.timestamp < e.claimableAt) return;
        if (vault.getUserBalance(actor) == 0 || e.claimable == 0) return;

        vm.prank(actor);
        exitManager.finalizeExit();
    }

    /// @dev 推進時間，讓 exit 有機會走到可領取狀態
    function warpForward(uint256 secondsSeed) external {
        vm.warp(block.timestamp + bound(secondsSeed, 1 hours, 60 hours));
    }

    // ── Internal ────────────────────────────────

    function _signWithdraw(address account, uint256 amount, uint256 deadline, uint256 nonce)
        private view returns (bytes memory)
    {
        bytes32 structHash = keccak256(abi.encode(
            keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)"),
            account, amount, address(usdc), deadline, nonce
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(gatewayPk, digest);
        return abi.encodePacked(r, s, v);
    }
}

contract VaultInvariantTest is TestSetup {
    VaultHandler handler;

    function setUp() public override {
        super.setUp();

        handler = new VaultHandler(
            vault, paymentGateway, exitManager, usdc, owner, settlementPoster, paymaster, gatewayPk
        );

        // 只 fuzz handler 的動作
        targetContract(address(handler));
    }

    /// @dev 償付不變式：Σ 帳戶餘額 + 國庫 == Vault 實際持有 USDC
    ///      held > tracked → 有扣款未記入任何帳戶（F6/F7 類缺陷）
    ///      held < tracked → 帳上憑空多出餘額，Vault 資不抵債（更嚴重）
    function invariant_solvency() public view {
        uint256 tracked = vault.getTreasuryBalance();
        address[] memory actors = handler.allActors();
        for (uint256 i; i < actors.length; ++i) {
            tracked += vault.getUserBalance(actors[i]);
        }
        assertEq(usdc.balanceOf(address(vault)), tracked, "solvency violated: held != tracked");
    }
}
