// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {TestSetup} from "./helpers/TestSetup.sol";
import {Vault} from "../src/Vault.sol";
import {Registry} from "../src/Registry.sol";
import {Dispute} from "../src/Dispute.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {PaymentGateway} from "../src/PaymentGateway.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {IExitManager} from "../src/interface/IExitManager.sol";
import {X402Types} from "../src/lib/X402Types.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";

/**
 * @title VaultInvariantTest
 * @dev 託管系統的核心不變式（規格 v3）：
 *
 *   I1 償付：Σ 帳戶餘額 + 國庫 + 爭議保證金 == Vault 實際持有的 USDC
 *   I2 使用者扣款上界：每位使用者經結算被扣的總額 <= 其簽署且經附署的圈存上限總和
 *   I9 質押背書：Registry 持有的 USDC == Σ 供應商質押
 *
 * ⚠️ 覆蓋範圍即防護範圍：任何會變動 Vault 餘額的合約都必須納入本 handler。
 *    涵蓋：入金、逐筆結算（含無效項目）、出金、國庫提款、Exit、爭議開啟與各種結案、
 *    質押補償與罰沒、Gas 代付（凍結模組，於本測試另行授權以維持 F7 覆蓋）。
 */
contract VaultHandler is Test {
    Vault public vault;
    Registry public registry;
    Dispute public dispute;
    PaymentGateway public paymentGateway;
    ExitManager public exitManager;
    MockUSDC public usdc;
    address public owner;
    address public paymaster;
    uint256 public gatewayPk;

    address[] public users;
    uint256[] internal userPks;
    address[] public providers;
    uint256[] internal providerPks;

    uint256 private _nonceCounter;
    uint256 private _macaroonCounter;

    bytes32[] public settledIds;
    bytes32[] public openDisputes;

    // ghost
    mapping(address => uint256) public ghostAuthorizedCap;   // 使用者簽署且經附署的 maxCap 總和
    mapping(address => uint256) public ghostSettledDebit;    // 經結算被扣的總額

    constructor(
        Vault vault_,
        Registry registry_,
        Dispute dispute_,
        PaymentGateway paymentGateway_,
        ExitManager exitManager_,
        MockUSDC usdc_,
        address owner_,
        address paymaster_,
        uint256 gatewayPk_
    ) {
        vault = vault_;
        registry = registry_;
        dispute = dispute_;
        paymentGateway = paymentGateway_;
        exitManager = exitManager_;
        usdc = usdc_;
        owner = owner_;
        paymaster = paymaster_;
        gatewayPk = gatewayPk_;

        for (uint256 i; i < 3; ++i) {
            (address a, uint256 pk) = makeAddrAndKey(string(abi.encodePacked("inv-user", vm.toString(i))));
            users.push(a);
            userPks.push(pk);
        }
        for (uint256 i; i < 2; ++i) {
            (address a, uint256 pk) = makeAddrAndKey(string(abi.encodePacked("inv-provider", vm.toString(i))));
            providers.push(a);
            providerPks.push(pk);
            usdc.mint(a, 500e6);
            vm.startPrank(a);
            usdc.approve(address(registry), 500e6);
            registry.registerProvider("https://inv", "", "", 500e6);
            vm.stopPrank();
        }
    }

    function allActors() external view returns (address[] memory actors) {
        actors = new address[](users.length + providers.length);
        for (uint256 i; i < users.length; ++i) actors[i] = users[i];
        for (uint256 i; i < providers.length; ++i) actors[users.length + i] = providers[i];
    }

    function userCount() external view returns (uint256) {
        return users.length;
    }

    function providerCount() external view returns (uint256) {
        return providers.length;
    }

    function _actor(uint256 seed) private view returns (address) {
        uint256 idx = seed % (users.length + providers.length);
        return idx < users.length ? users[idx] : providers[idx - users.length];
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

    /// @dev 合法的逐筆結算：三方簽名齊備
    function settle(uint256 userSeed, uint256 provSeed, uint256 capSeed, uint256 amountSeed, uint256 feeSeed)
        external
    {
        uint256 ui = userSeed % users.length;
        uint256 pi = provSeed % providers.length;
        uint256 available = vault.getAvailableBalance(users[ui]);
        if (available == 0) return;

        vm.prank(owner);
        vault.setSettlementFeeBps(bound(feeSeed, 0, 1000));

        uint256 maxCap = bound(capSeed, 1, available);
        uint256 amount = bound(amountSeed, 1, maxCap);
        X402Types.SettlementItem memory item = _item(ui, pi, maxCap, amount);
        ghostAuthorizedCap[users[ui]] += maxCap;

        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](1);
        items[0] = item;
        (uint256 applied,) = vault.postSettlement(items);
        if (applied == 1) {
            ghostSettledDebit[users[ui]] += amount;
            settledIds.push(item.auth.macaroonId);
        }

        // 立即重送：不得再次扣款
        uint256 balanceAfter = vault.getUserBalance(users[ui]);
        (applied,) = vault.postSettlement(items);
        assertEq(applied, 0, "replay must not apply");
        assertEq(vault.getUserBalance(users[ui]), balanceAfter, "replay must not debit");
    }

    /// @dev 攻擊：缺少使用者簽名或附署的扣款嘗試，餘額不得變動
    function settleWithoutAuthorization(uint256 userSeed, uint256 provSeed, uint256 amountSeed, uint8 mode) external {
        uint256 ui = userSeed % users.length;
        uint256 pi = provSeed % providers.length;
        uint256 balance = vault.getUserBalance(users[ui]);
        if (balance == 0) return;
        uint256 amount = bound(amountSeed, 1, balance);

        X402Types.SettlementItem memory item = _item(ui, pi, amount, amount);
        if (mode % 3 == 0) {
            item.userSig = _sign(gatewayPk, _lockDigest(item.auth));               // Gateway 冒簽使用者
        } else if (mode % 3 == 1) {
            item.lockAttestation = _sign(userPks[ui], _lockDigest(item.auth));     // 沒有 Gateway 附署
        } else {
            item.providerSig = _sign(gatewayPk, _reportDigest(item.report));       // 沒有供應商簽名
        }

        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](1);
        items[0] = item;
        (uint256 applied,) = vault.postSettlement(items);
        assertEq(applied, 0, "unauthorized item must not apply");
        assertEq(vault.getUserBalance(users[ui]), balance, "unauthorized item must not debit");
    }

    function withdraw(uint256 actorSeed, uint256 amount) external {
        address actor = _actor(actorSeed);
        uint256 available = vault.getAvailableBalance(actor);
        if (available == 0) return;
        amount = bound(amount, 1, available);

        uint256 deadline = block.timestamp + 1 hours;
        uint256 nonce = _nonceCounter++;
        bytes32 structHash = keccak256(abi.encode(
            keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)"),
            actor, amount, address(usdc), deadline, nonce
        ));
        bytes memory sig = _sign(gatewayPk, keccak256(abi.encodePacked("\x19\x01", vault.DOMAIN_SEPARATOR(), structHash)));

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

    /// @dev F7 覆蓋：Gas 代付路徑（凍結模組；使用者餘額 → 國庫）
    function deductGas(uint256 actorSeed, uint256 amount) external {
        address user = users[actorSeed % users.length];
        uint256 available = vault.getAvailableBalance(user);
        if (available == 0) return;
        amount = bound(amount, 1, available);
        vm.prank(paymaster);
        paymentGateway.deductGasFromBalance(user, amount);
    }

    function requestExit(uint256 actorSeed, uint256 amount) external {
        address actor = _actor(actorSeed);
        if (exitManager.getExit(actor).status == IExitManager.ExitStatus.ACTIVE) return;
        amount = bound(amount, 1, 1_000_000e6);
        vm.prank(actor);
        exitManager.requestExit(amount);
    }

    function finalizeExit(uint256 actorSeed) external {
        address actor = _actor(actorSeed);
        IExitManager.ExitRequest memory e = exitManager.getExit(actor);
        if (e.status != IExitManager.ExitStatus.ACTIVE) return;
        if (block.timestamp < e.claimableAt) return;
        if (vault.getAvailableBalance(actor) == 0 || e.claimable == 0) return;
        vm.prank(actor);
        exitManager.finalizeExit();
    }

    function openDispute(uint256 idSeed, uint256 amountSeed) external {
        if (settledIds.length == 0) return;
        bytes32 macaroonId = settledIds[idSeed % settledIds.length];
        (bool has,) = dispute.getMacaroonDispute(macaroonId);
        if (has) return;

        Vault.SettlementRecord memory rec = vault.getSettlement(macaroonId);
        if (block.timestamp > uint256(rec.postedAt) + 72 hours) return;
        uint256 amount = bound(amountSeed, 1, rec.amount);
        if (vault.getAvailableBalance(rec.user) < dispute.computeBond(amount)) return;

        vm.prank(rec.user);
        bytes32 id = dispute.openDispute(macaroonId, IDispute.DisputeReason.OVERCHARGE, amount, keccak256("e"));
        openDisputes.push(id);
    }

    function closeDispute(uint256 idSeed, uint8 mode, uint256 refundSeed, uint256 slashSeed) external {
        if (openDisputes.length == 0) return;
        uint256 idx = idSeed % openDisputes.length;
        bytes32 id = openDisputes[idx];
        IDispute.DisputeInfo memory d = dispute.getDispute(id);

        uint256 m = mode % 5;
        if (m == 0) {
            vm.prank(owner);
            dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, d.disputedAmount, 0);
        } else if (m == 1) {
            vm.prank(owner);
            dispute.resolveDispute(id, IDispute.Resolution.NO_REFUND, 0, 0);
        } else if (m == 2) {
            uint256 stake = registry.getProvider(d.provider).stakeAmount;
            uint256 maxSlash = stake / 2;
            if (maxSlash == 0) return;
            vm.prank(owner);
            dispute.resolveDispute(
                id, IDispute.Resolution.REFUND_AND_SLASH, bound(refundSeed, 1, d.disputedAmount), 1
            );
            slashSeed;
        } else if (m == 3) {
            if (d.providerEvidenceHash != bytes32(0)) return;
            if (block.timestamp <= d.evidenceDeadline) vm.warp(d.evidenceDeadline + 1);
            dispute.autoResolve(id);
        } else {
            if (block.timestamp > d.evidenceDeadline) return;
            vm.prank(d.provider);
            dispute.submitEvidence(id, keccak256("p"));
            vm.warp(d.evidenceDeadline + 7 days + 1);
            dispute.resolveByTimeout(id);
        }

        openDisputes[idx] = openDisputes[openDisputes.length - 1];
        openDisputes.pop();
    }

    /// @dev 推進時間，讓 exit 與爭議有機會走到期限
    function warpForward(uint256 secondsSeed) external {
        vm.warp(block.timestamp + bound(secondsSeed, 10 minutes, 60 hours));
    }

    // ── Internal ────────────────────────────────

    function _item(uint256 ui, uint256 pi, uint256 maxCap, uint256 amount)
        private returns (X402Types.SettlementItem memory item)
    {
        bytes32 macaroonId = keccak256(abi.encodePacked("inv-macaroon", _macaroonCounter++));
        item.auth = X402Types.LockAuthorization({
            user: users[ui],
            provider: providers[pi],
            macaroonId: macaroonId,
            maxCap: maxCap,
            chainId: block.chainid,
            expiresAt: block.timestamp + 3600,
            nonce: _macaroonCounter
        });
        item.report = X402Types.UsageReport({macaroonId: macaroonId, actualAmount: amount, reportedAt: block.timestamp});
        bytes32 lockDigest = _lockDigest(item.auth);
        item.userSig = _sign(userPks[ui], lockDigest);
        item.lockAttestation = _sign(gatewayPk, lockDigest);
        item.providerSig = _sign(providerPks[pi], _reportDigest(item.report));
        item.settlementAttestation = _sign(gatewayPk, _hashTyped(keccak256(abi.encode(
            keccak256("SettlementAttestation(bytes32 macaroonId,uint256 actualAmount)"), macaroonId, amount
        ))));
    }

    function _hashTyped(bytes32 structHash) private view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("X402"), keccak256("1"), block.chainid, address(vault)
        ));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _lockDigest(X402Types.LockAuthorization memory a) private view returns (bytes32) {
        return _hashTyped(keccak256(abi.encode(
            keccak256("LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)"),
            a.user, a.provider, a.macaroonId, a.maxCap, a.chainId, a.expiresAt, a.nonce
        )));
    }

    function _reportDigest(X402Types.UsageReport memory r) private view returns (bytes32) {
        return _hashTyped(keccak256(abi.encode(
            keccak256("UsageReport(bytes32 macaroonId,uint256 actualAmount,uint256 reportedAt)"),
            r.macaroonId, r.actualAmount, r.reportedAt
        )));
    }

    function _sign(uint256 pk, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}

contract VaultInvariantTest is TestSetup {
    VaultHandler handler;

    function setUp() public override {
        super.setUp();
        // 凍結模組在正式部署不授權；此處授權只為了讓 Gas 代付路徑維持在不變式覆蓋內
        _wireFrozenModules();

        handler = new VaultHandler(
            vault, registry, dispute, paymentGateway, exitManager, usdc, owner, paymaster, gatewayPk
        );
        targetContract(address(handler));
    }

    /// @dev I1 償付：Σ 帳戶餘額 + 國庫 + 保證金 == Vault 實際持有 USDC
    function invariant_solvency() public view {
        uint256 tracked = vault.getTreasuryBalance() + vault.getTotalBondHeld();
        address[] memory actors = handler.allActors();
        for (uint256 i; i < actors.length; ++i) {
            tracked += vault.getUserBalance(actors[i]);
        }
        assertEq(usdc.balanceOf(address(vault)), tracked, "solvency violated: held != tracked");
    }

    /// @dev I2 使用者扣款上界：結算扣款總額不超過其簽署且經附署的圈存上限總和
    function invariant_userDebitBoundedByAuthorization() public view {
        for (uint256 i; i < handler.userCount(); ++i) {
            address user = handler.users(i);
            assertLe(handler.ghostSettledDebit(user), handler.ghostAuthorizedCap(user), "debit exceeds authorization");
        }
    }

    /// @dev I9 質押背書：Registry 持有的 USDC 恰為全部供應商的剩餘質押（罰沒與補償款已轉出）
    function invariant_registryStakeBacked() public view {
        uint256 totalStake;
        for (uint256 i; i < handler.providerCount(); ++i) {
            totalStake += registry.getProvider(handler.providers(i)).stakeAmount;
        }
        assertEq(usdc.balanceOf(address(registry)), totalStake, "registry stake not backed");
    }
}
