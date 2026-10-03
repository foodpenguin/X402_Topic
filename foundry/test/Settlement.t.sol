// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {Vault} from "../src/Vault.sol";
import {IVault} from "../src/interface/IVault.sol";
import {X402Types} from "../src/lib/X402Types.sol";

/**
 * @title SettlementTest
 * @dev 逐筆授權結算（F16／D13／D14／D15／D16，規格 v3 §3、§5）
 *
 * 回歸對應：
 *   F16        → test_F16_*            無使用者授權不得扣款
 *   CR-SET-01  → test_CR_SET_01_*      單筆錯誤不毒化整批
 *   CR-SET-02  → test_CR_SET_02_*      同一憑證重送不重複扣款
 *   CR-SIG-01  → test_CR_SIG_01_*      64-byte 簽名在鏈上被拒（後端必須先正規化）
 *   CR-VLT-04  → test_D16_*            暫停時結算仍可上鏈
 */
contract SettlementTest is TestSetup {
    event SettlementItemApplied(
        bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee
    );
    event SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason);

    bytes32 constant M1 = keccak256("m1");

    function setUp() public override {
        super.setUp();
        _deposit(user1, 1000e6);
    }

    function _expectRejected(X402Types.SettlementItem memory item, uint8 reason) internal {
        uint256 userBefore = vault.getUserBalance(item.auth.user);
        vm.expectEmit(true, true, false, true, address(vault));
        emit SettlementItemRejected(item.auth.macaroonId, item.auth.user, reason);
        (uint256 applied, uint256 skipped) = _post(item);
        assertEq(applied, 0);
        assertEq(skipped, 1);
        assertEq(vault.getUserBalance(item.auth.user), userBefore, "rejected item must not move funds");
        assertFalse(vault.isSettled(item.auth.macaroonId));
    }

    // ── 正常路徑 ────────────────────────────────

    function test_postSettlement_appliesAndRecords() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);

        vm.expectEmit(true, true, true, true, address(vault));
        emit SettlementItemApplied(M1, user1, provider1, 40e6, 0);
        (uint256 applied, uint256 skipped) = _post(item);

        assertEq(applied, 1);
        assertEq(skipped, 0);
        assertEq(vault.getUserBalance(user1), 960e6);
        assertEq(vault.getUserBalance(provider1), 40e6);

        IVault.SettlementRecord memory rec = vault.getSettlement(M1);
        assertEq(rec.user, user1);
        assertEq(rec.provider, provider1);
        assertEq(rec.amount, 40e6);
        assertEq(rec.postedAt, block.timestamp);
        assertEq(vault.getLastSettledAt(provider1), block.timestamp);
        assertTrue(vault.isSettled(M1));
    }

    function test_postSettlement_feeGoesToTreasury() public {
        vm.prank(owner);
        vault.setSettlementFeeBps(250); // 2.5%
        _settle(M1, 100e6, 80e6);

        assertEq(vault.getUserBalance(user1), 920e6);
        assertEq(vault.getUserBalance(provider1), 78e6);
        assertEq(vault.getTreasuryBalance(), 2e6);
        // 守恆
        assertEq(vault.getUserBalance(user1) + vault.getUserBalance(provider1) + vault.getTreasuryBalance(), 1000e6);
    }

    function test_postSettlement_revert_emptyBatch() public {
        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](0);
        vm.expectRevert(Vault.Vault__EmptyBatch.selector);
        vault.postSettlement(items);
    }

    // ── F16：扣款必須有三方簽名 ──────────────────

    function test_F16_noUserSignature_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        item.userSig = _signLockAuth(gatewayPk, auth); // Gateway 冒簽
        _expectRejected(item, 5);
    }

    /// @dev 惡意代送者把 auth.user 換成受害者：使用者簽名對不上
    function test_F16_swapVictimAddress_rejected() public {
        address victim = makeAddr("victim");
        usdc.mint(victim, 100e6);
        _deposit(victim, 100e6);

        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        auth.user = victim;
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6); // userSig 由 user1 簽，不是 victim
        _expectRejected(item, 5);
        assertEq(vault.getUserBalance(victim), 100e6);
    }

    /// @dev 使用者自簽、未經 Gateway 圈存附署的授權不能上鏈（防使用者與自有供應商串通雙花）
    function test_F16_noLockAttestation_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        item.lockAttestation = _signLockAuth(user1Pk, auth);
        _expectRejected(item, 6);
    }

    function test_F16_wrongProviderSignature_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        item.providerSig = _signUsageReport(gatewayPk, item.report);
        _expectRejected(item, 7);
    }

    /// @dev 代送者竄改金額：供應商與 Gateway 簽名皆對不上
    function test_F16_tamperedAmount_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 10e6);
        item.report.actualAmount = 50e6;
        _expectRejected(item, 7);
    }

    function test_F16_amountExceedsCap_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        _expectRejected(_makeItem(auth, 50e6 + 1), 3);
    }

    function test_D15_zeroAmount_rejectedOnChain() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        _expectRejected(_makeItem(auth, 0), 3);
    }

    function test_F16_macaroonMismatch_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        item.report.macaroonId = keccak256("other");
        _expectRejected(item, 2);
    }

    function test_F16_wrongChainField_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        auth.chainId = block.chainid + 1;
        _expectRejected(_makeItem(auth, 40e6), 4);
    }

    /// @dev 換鏈重放：domain 內含 chainId，簽名在另一條鏈上對不上
    function test_F16_crossChainReplay_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        vm.chainId(block.chainid + 1);
        // auth.chainId 仍是原鏈 → WRONG_CHAIN；即使竄改 chainId 欄位，簽名也會失效
        _expectRejected(item, 4);
        item.auth.chainId = block.chainid;
        _expectRejected(item, 5);
    }

    function test_F16_revokedAttestationSigner_rejected() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);

        (address newSigner,) = makeAddrAndKey("newAttester");
        vm.startPrank(owner);
        vault.setAttestationSigner(newSigner);
        vault.revokeAttestationSigner(gateway);
        vm.stopPrank();

        _expectRejected(item, 6);
    }

    // ── CR-SET-02：同一憑證只結算一次 ────────────

    function test_CR_SET_02_replaySameItem_noDoubleDebit() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        _post(item);

        vm.expectEmit(true, true, false, true, address(vault));
        emit SettlementItemRejected(M1, user1, 1);
        (uint256 applied, uint256 skipped) = _post(item);
        assertEq(applied, 0);
        assertEq(skipped, 1);
        assertEq(vault.getUserBalance(user1), 960e6);
        assertEq(vault.getUserBalance(provider1), 40e6);
    }

    /// @dev 同一憑證以另一個金額再次送出（供應商雙簽）也不能再扣
    function test_CR_SET_02_differentAmountSameMacaroon_noSecondDebit() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        _post(_makeItem(auth, 10e6));
        (uint256 applied,) = _post(_makeItem(auth, 50e6));
        assertEq(applied, 0);
        assertEq(vault.getUserBalance(user1), 990e6);
    }

    /// @dev 同一批內重複的項目：第一筆入帳，第二筆被跳過
    function test_CR_SET_02_duplicateWithinBatch() public {
        X402Types.SettlementItem memory item = _makeItem(_makeLockAuth(M1, 50e6), 40e6);
        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](2);
        items[0] = item;
        items[1] = item;
        vm.prank(relayer);
        (uint256 applied, uint256 skipped) = vault.postSettlement(items);
        assertEq(applied, 1);
        assertEq(skipped, 1);
        assertEq(vault.getUserBalance(user1), 960e6);
    }

    // ── CR-SET-01：單筆錯誤不毒化整批 ────────────

    function test_CR_SET_01_badItemsDoNotPoisonBatch() public {
        // 第二位使用者餘額不足
        (address user2, uint256 user2Pk) = makeAddrAndKey("user2");
        usdc.mint(user2, 5e6);
        _deposit(user2, 5e6);

        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](4);
        items[0] = _makeItem(_makeLockAuth(keccak256("ok-1"), 50e6), 40e6);
        items[1] = _makeItem(_makeLockAuth(keccak256("zero"), 50e6), 0);          // 0 元

        X402Types.LockAuthorization memory poor = _makeLockAuth(keccak256("poor"), 50e6);
        poor.user = user2;
        items[2] = _makeItem(poor, 10e6);
        items[2].userSig = _signLockAuth(user2Pk, poor);                            // 餘額不足

        items[3] = _makeItem(_makeLockAuth(keccak256("ok-2"), 50e6), 5e6);

        vm.prank(relayer);
        (uint256 applied, uint256 skipped) = vault.postSettlement(items);
        assertEq(applied, 2);
        assertEq(skipped, 2);
        assertEq(vault.getUserBalance(provider1), 45e6);
        assertEq(vault.getUserBalance(user2), 5e6);
    }

    function test_insufficientBalance_canRetryAfterDeposit() public {
        (address user2, uint256 user2Pk) = makeAddrAndKey("user2");
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        auth.user = user2;
        X402Types.SettlementItem memory item = _makeItem(auth, 10e6);
        item.userSig = _signLockAuth(user2Pk, auth);

        _expectRejected(item, 10);

        usdc.mint(user2, 10e6);
        _deposit(user2, 10e6);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1);
        assertEq(vault.getUserBalance(user2), 0);
    }

    // ── CR-SIG-01：簽名格式 ──────────────────────

    /// @dev 鏈上只接受 65-byte；64-byte 形式被跳過而非 revert。後端必須在入口展開（TASK-BE-06）。
    function test_CR_SIG_01_compactSignatureRejectedNotReverted() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        bytes memory full = item.userSig;
        item.userSig = _compact(full);
        assertEq(item.userSig.length, 64);
        _expectRejected(item, 5);

        // 同一簽名展開後即可結算
        item.userSig = full;
        (uint256 applied,) = _post(item);
        assertEq(applied, 1);
    }

    function test_garbageSignature_rejectedNotReverted() public {
        X402Types.SettlementItem memory item = _makeItem(_makeLockAuth(M1, 50e6), 40e6);
        item.providerSig = hex"deadbeef";
        _expectRejected(item, 7);
    }

    // ── D14：兩階段時間窗 ────────────────────────

    function test_D14_phaseOne_requiresSettlementAttestation() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        item.settlementAttestation = "";
        _expectRejected(item, 9);

        // 到期後、寬限期內仍是階段一
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE());
        _expectRejected(item, 9);
    }

    /// @dev 階段一內，供應商以另一個金額的簽名自行送鏈：沒有對應金額的 Gateway 結算附署 → 拒絕
    function test_D14_phaseOne_providerCannotSubmitUnattestedAmount() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 10e6);      // Gateway 附署 10
        X402Types.UsageReport memory higher =
            X402Types.UsageReport({macaroonId: M1, actualAmount: 50e6, reportedAt: block.timestamp});
        item.report = higher;
        item.providerSig = _signUsageReport(provider1Pk, higher);          // 供應商改簽 50
        vm.prank(provider1);
        (uint256 applied,) = vault.postSettlement(_one(item));
        assertEq(applied, 0);
        assertFalse(vault.isSettled(M1));
    }

    /// @dev Gateway 失聯：寬限期後供應商只憑使用者簽名、圈存附署與自己的簽名即可送鏈
    function test_D14_phaseTwo_providerSelfSettlesWithoutGateway() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        item.settlementAttestation = "";

        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        vm.prank(provider1);
        (uint256 applied,) = vault.postSettlement(_one(item));
        assertEq(applied, 1);
        assertEq(vault.getUserBalance(provider1), 40e6);
    }

    function test_D14_settleDeadline_boundary() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);
        uint256 deadline = auth.expiresAt + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW();

        vm.warp(deadline + 1);
        _expectRejected(item, 8);

        vm.warp(deadline);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1);
    }

    function test_absurdExpiry_rejectedNotReverted() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(M1, 50e6);
        auth.expiresAt = type(uint256).max;
        _expectRejected(_makeItem(auth, 40e6), 8);
    }

    // ── D16：pause 不阻擋結算 ────────────────────

    function test_D16_settlementWorksWhilePaused() public {
        vm.prank(owner);
        vault.pause();
        _settle(M1, 50e6, 40e6);
        assertEq(vault.getUserBalance(provider1), 40e6);
    }

    // ── 多方 ────────────────────────────────────

    function test_batch_multipleUsersAndProviders() public {
        (address user2, uint256 user2Pk) = makeAddrAndKey("user2");
        (address provider2, uint256 provider2Pk) = makeAddrAndKey("provider2");
        usdc.mint(user2, 100e6);
        _deposit(user2, 100e6);

        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](2);
        items[0] = _makeItem(_makeLockAuth(keccak256("a"), 50e6), 30e6);

        X402Types.LockAuthorization memory auth2 = _makeLockAuth(keccak256("b"), 20e6);
        auth2.user = user2;
        auth2.provider = provider2;
        X402Types.UsageReport memory rep2 =
            X402Types.UsageReport({macaroonId: auth2.macaroonId, actualAmount: 20e6, reportedAt: block.timestamp});
        items[1].auth = auth2;
        items[1].userSig = _signLockAuth(user2Pk, auth2);
        items[1].lockAttestation = _signLockAuth(gatewayPk, auth2);
        items[1].report = rep2;
        items[1].providerSig = _signUsageReport(provider2Pk, rep2);
        items[1].settlementAttestation = _signSettlementAttestation(gatewayPk, auth2.macaroonId, 20e6);

        vm.prank(relayer);
        (uint256 applied,) = vault.postSettlement(items);
        assertEq(applied, 2);
        assertEq(vault.getUserBalance(provider1), 30e6);
        assertEq(vault.getUserBalance(provider2), 20e6);
        assertEq(vault.getUserBalance(user2), 80e6);
    }

    // ── Gas 實測（D19：批次大小依據）─────────────

    function _gasForBatch(uint256 n, bytes32 salt) internal returns (uint256 gasUsed) {
        X402Types.SettlementItem[] memory items = new X402Types.SettlementItem[](n);
        for (uint256 i; i < n; ++i) {
            items[i] = _makeItem(_makeLockAuth(keccak256(abi.encode(salt, i)), 1e6), 1e6 - 1);
        }
        vm.prank(relayer);
        uint256 before = gasleft();
        (uint256 applied,) = vault.postSettlement(items);
        gasUsed = before - gasleft();
        assertEq(applied, n);
    }

    function test_gas_batchSizes() public {
        uint256 g1 = _gasForBatch(1, "one");
        uint256 g50 = _gasForBatch(50, "fifty");
        uint256 g100 = _gasForBatch(100, "hundred");
        emit log_named_uint("gas: 1 item", g1);
        emit log_named_uint("gas: 50 items", g50);
        emit log_named_uint("gas: 100 items", g100);
        emit log_named_uint("gas per item (100 batch)", g100 / 100);
        // 單筆上限的合理性檢查：若超過代表實作有非預期的額外儲存寫入
        assertLt(g100 / 100, 120_000);
    }
}
