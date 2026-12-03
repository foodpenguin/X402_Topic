// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "../helpers/TestSetup.sol";
import {Dispute} from "../../src/Dispute.sol";
import {IDispute} from "../../src/interface/IDispute.sol";
import {IVault} from "../../src/interface/IVault.sol";
import {X402Types} from "../../src/lib/X402Types.sol";

/**
 * @title AuditDispute
 * @dev AI 審查報告（20261203-110609）中 Dispute／Vault 爭議退款／結算與保留額 相關發現的回歸測試。
 *
 * 這個檔案原本是 PoC（證明舊行為）；合約修正後改成驗證「修正後」的行為
 * （分類與決策見 AUDIT_TRIAGE_2026-12-03.md：已修 #1 #4 #5 #10；#6 接受並於規格揭露；其餘為設計如此或另案）。
 *
 * 命名：test_F<編號>_*（F1 = 發現 #1 ...）；lead 以 test_LEAD_* 命名。
 *   #1  補償動用質押須等「沒有進行中爭議，且最後一筆結算的爭議窗口已過」；餘額部分只付可用餘額，立即支付
 *   #4  Vault.executeDisputeRefund 只付可用餘額（扣除保留額），不動用其他爭議的保留額
 *   #5  Dispute._close 結案時一併支付已證明的雙簽補償（供應商來不及先解質押）
 *   #6  未修（接受）：autoResolve 仍可能由質押支付（但先付可用餘額，不再碰其他爭議的保留額）
 *   #10 _owed 不再溢位
 *   #13 已修（罰沒為 0 不標記）；#7 #11 #12 與 lead：設計如此或未修，行為描述見各測試
 * 仍然通過、描述設計行為的測試（F4_pure…、F6_…_fixWouldDeadlock、F7、F11、LEAD）維持原樣。
 *
 * 共同的角色：
 *   provider1 = 惡意供應商 P（質押 1000 USDC）
 *   user1     = 受害使用者 V（正當的付款人）
 *   acc       = P 的共犯／分身（獨立地址的付款人）
 */
contract AuditDisputeTest is TestSetup {
    bytes32 constant M1 = keccak256("m1");
    bytes32 constant M2 = keccak256("m2");
    bytes32 constant EV = keccak256("evidence");

    address acc;
    uint256 accPk;

    function setUp() public override {
        super.setUp();
        _register(provider1, 1000e6);
        _deposit(user1, 1000e6);
        (acc, accPk) = makeAddrAndKey("accomplice");
        usdc.mint(acc, 10_000e6);
    }

    // ── helpers ─────────────────────────────────

    /// @dev 以任意付款人／供應商組出完整簽名的結算項目（階段一：附 Gateway 結算附署）
    function _itemFor(
        address u,
        uint256 uPk,
        address prov,
        uint256 provPk,
        bytes32 id,
        uint256 maxCap,
        uint256 actual
    ) internal view returns (X402Types.SettlementItem memory item) {
        X402Types.LockAuthorization memory auth = X402Types.LockAuthorization({
            user: u,
            provider: prov,
            macaroonId: id,
            maxCap: maxCap,
            chainId: block.chainid,
            expiresAt: block.timestamp + 3600,
            nonce: uint256(id)
        });
        item.auth = auth;
        item.userSig = _signLockAuth(uPk, auth);
        item.lockAttestation = _signLockAuth(gatewayPk, auth);
        item.report = X402Types.UsageReport({macaroonId: id, actualAmount: actual, reportedAt: block.timestamp});
        item.providerSig = _signUsageReport(provPk, item.report);
        item.settlementAttestation = _signSettlementAttestation(gatewayPk, id, actual);
    }

    /// @dev acc 付給 provider1（供應商 P 的分身付款；洗交易）
    function _accPaysP(bytes32 id, uint256 amount) internal returns (X402Types.SettlementItem memory item) {
        _deposit(acc, amount);
        item = _itemFor(acc, accPk, provider1, provider1Pk, id, amount, amount);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1, "wash settlement applies");
    }

    function _openAs(address who, bytes32 id, uint256 amount) internal returns (bytes32 disputeId) {
        vm.prank(who);
        disputeId = dispute.openDispute(id, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, amount, EV);
    }

    /// @dev 帳戶把可用餘額（扣除保留額）全部出金（Gateway 簽出金 proof）
    function _withdrawAvailable(address who, uint256 nonce) internal returns (uint256 amount) {
        amount = vault.getAvailableBalance(who);
        _withdrawAmount(who, amount, nonce);
    }

    function _withdrawAmount(address who, uint256 amount, uint256 nonce) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, who, amount, deadline, nonce);
        vm.prank(who);
        vault.providerWithdraw(amount, deadline, nonce, sig);
    }

    /// @dev 等到 P 最後一筆結算的爭議窗口已過（質押補償與解除質押的共同條件）
    function _warpPastDisputeWindow() internal {
        vm.warp(vault.getLastSettledAt(provider1) + dispute.DISPUTE_WINDOW() + 1);
    }

    function _report(bytes32 id, uint256 amount) internal view returns (X402Types.UsageReport memory) {
        return X402Types.UsageReport({macaroonId: id, actualAmount: amount, reportedAt: block.timestamp});
    }

    /// @dev P 自己簽一份金額為 lowAmount 的回報，與 item 內較高的那份構成「雙簽」並出示
    function _selfEquivocate(X402Types.SettlementItem memory item, uint256 lowAmount) internal {
        X402Types.UsageReport memory low = _report(item.auth.macaroonId, lowAmount);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), item.report, item.providerSig);
    }

    // ════════════════════════════════════════════
    // #1 自我舉證雙簽（已修）：質押補償延後，餘額補償只付可用餘額
    // ════════════════════════════════════════════

    /// @dev 攻擊前提：P 控制付款人 acc（acc 的資金是自己的），洗一筆 1030（= 保留 30 + 質押 1000）後自報雙簽，
    ///      想把 V 的爭議擔保（餘額與質押）轉給 acc。修正後：P 先領走可用餘額 → 可用餘額為 0；V 的爭議進行中，質押不可動用；
    ///      V 的爭議退款仍由保留額擔保。窗口過後（沒有進行中的爭議、最後一筆結算已超過 72 小時）延後的質押補償才可領取。
    function test_F1_selfReportedEquivocation_stakeDeferred_reserveProtected() public {
        _settle(M1, 50e6, 40e6);                       // V 付 P 40
        bytes32 dV = _openAs(user1, M1, 30e6);         // V 對 P 開爭議，保留 30
        assertEq(vault.getReservedAmount(provider1), 30e6);

        X402Types.SettlementItem memory item = _accPaysP(M2, 1030e6);
        assertEq(vault.getUserBalance(provider1), 1070e6);

        uint256 walletBefore = usdc.balanceOf(provider1);
        uint256 out = _withdrawAvailable(provider1, 1);   // P 領走可用餘額（扣除保留額）
        assertEq(out, 1040e6);
        assertEq(usdc.balanceOf(provider1) - walletBefore, 1040e6);
        assertEq(vault.getUserBalance(provider1), 30e6, "only V's reserved funds are left");

        // 自報雙簽：可用餘額 0、V 的爭議進行中 → 質押不動用，補償 0
        _selfEquivocate(item, 0);
        assertEq(dispute.getCompensated(M2), 0, "nothing is paid to the accomplice yet");
        assertEq(vault.getUserBalance(acc), 0);
        assertEq(vault.getUserBalance(provider1), 30e6, "V's reserved balance untouched");
        assertEq(registry.getProvider(provider1).stakeAmount, 1000e6, "stake is not drained while V's dispute is active");
        // 罰沒以「質押 − 尚未付清的應補（1030）」計算 → 0（受害者優先於國庫）；罰沒為 0 不標記，之後仍可罰（見 F13）
        assertEq(vault.getTreasuryBalance(), 0);
        assertFalse(dispute.isEquivocationPunished(M2, provider1));
        assertEq(dispute.owedEquivocationCompensation(M2), 1030e6, "still owed on paper, claimable later");
        assertEq(dispute.claimEquivocationCompensation(M2), 0, "claim pays nothing now and does not revert");

        // V 的爭議：仲裁者判全額退款，由 V 自己的保留額付清
        vm.prank(owner);
        dispute.resolveDispute(dV, IDispute.Resolution.FULL_REFUND, 30e6, 0);
        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromBalance, 30e6, "V's refund is still backed by the reserved balance");
        assertEq(d.paidFromStake, 0);
        assertEq(d.unpaid, 0);

        // V 的爭議結案了，但 P 最後一筆結算（M2）的 72 小時窗口還沒過 → 質押仍不開放
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 0);
        assertEq(dispute.claimEquivocationCompensation(M2), 0, "stake still closed within 72h of the last settlement");
        assertEq(registry.getProvider(provider1).stakeAmount, 1000e6);

        // 合法路徑：窗口過後，延後的質押補償可以領（付給 acc；P 的洗交易不能在窗口內把質押轉走）
        _warpPastDisputeWindow();
        assertEq(dispute.claimEquivocationCompensation(M2), 1000e6);
        assertEq(vault.getUserBalance(acc), 1000e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 0);
        assertEq(dispute.owedEquivocationCompensation(M2), 30e6, "the rest stays owed (stake exhausted)");
    }

    /// @dev 供應商保有真實餘額時，補償先付「可用餘額」（立即支付）：付 40，V 的保留額（30）原封不動；
    ///      質押不動用，罰沒以質押扣掉尚未付清的應補（990）後的 10 計算。
    function test_F1_selfReportedEquivocation_onlyAvailableBalancePaidImmediately() public {
        _settle(M1, 50e6, 40e6);
        bytes32 dV = _openAs(user1, M1, 30e6);         // 保留 30
        X402Types.SettlementItem memory item = _accPaysP(M2, 1030e6);
        _withdrawAmount(provider1, 1000e6, 1);         // 餘額 1070 → 70；可用 70 − 30 = 40
        assertEq(vault.getUserBalance(provider1), 70e6);
        assertEq(vault.getAvailableBalance(provider1), 40e6);

        _selfEquivocate(item, 0);
        assertEq(dispute.getCompensated(M2), 40e6, "only the available balance is paid");
        assertEq(vault.getUserBalance(acc), 40e6);
        assertEq(vault.getUserBalance(provider1), 30e6, "balance never dips below V's reserve");
        assertEq(vault.getReservedAmount(provider1), 30e6);
        // 罰沒 = (1000 − 尚未付清的 990) × 10% = 1；受害者（acc 的應補）優先於國庫
        assertEq(vault.getTreasuryBalance(), 1e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 999e6);
        assertEq(dispute.owedEquivocationCompensation(M2), 990e6);

        vm.prank(owner);
        dispute.resolveDispute(dV, IDispute.Resolution.FULL_REFUND, 30e6, 0);
        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromBalance, 30e6);
        assertEq(d.unpaid, 0, "V is paid in full");
    }

    /// @dev 報告建議的修法（_activeDisputeCount == 0 才補償）擋不住：V 的爭議窗口還沒開（72 小時內）時，
    ///      P 沒有任何進行中的爭議。現在多了「最後一筆結算的窗口已過」的條件：質押不動用，V 之後開爭議仍領得到。
    function test_F1_noActiveDisputeYet_stillDeferredWithinWindow_victimStillPaid() public {
        _settle(M1, 50e6, 40e6);                       // V 付 P 40，尚未開爭議
        X402Types.SettlementItem memory item = _accPaysP(M2, 1040e6);
        _withdrawAvailable(provider1, 1);              // P 領走 1080
        assertEq(vault.getUserBalance(provider1), 0);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 0, "no active dispute: the count gate alone would not trigger");

        _selfEquivocate(item, 0);
        assertEq(registry.getProvider(provider1).stakeAmount, 1000e6, "stake kept: P's last settlement is within 72h");
        assertEq(vault.getUserBalance(acc), 0);
        assertEq(dispute.getCompensated(M2), 0);

        // V 在自己的 72 小時窗口內才開爭議，證據期過後 autoResolve：由質押付清
        bytes32 dV = _openAs(user1, M1, 40e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(dV);
        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromStake, 40e6);
        assertEq(d.unpaid, 0, "V is paid in full from the stake");
        assertEq(registry.getProvider(provider1).stakeAmount, 960e6);
        // 結案時順便嘗試補償：窗口（M2 起算 72 小時）還沒過 → 質押部分仍不付
        assertEq(dispute.getCompensated(M2), 0);

        // 窗口過後：acc 的延後補償由剩下的質押支付（V 已先被付清）
        _warpPastDisputeWindow();
        assertEq(dispute.claimEquivocationCompensation(M2), 960e6);
        assertEq(vault.getUserBalance(acc), 960e6);
        assertEq(dispute.owedEquivocationCompensation(M2), 80e6);
    }

    // ════════════════════════════════════════════
    // #4 executeDisputeRefund 不看 _reserved（只在雙簽補償路徑上實際越過保留額）
    // ════════════════════════════════════════════

    /// @dev 誠實情境：對另一憑證（M2）的雙簽補償，不再把餘額付到低於「另一筆爭議的保留額」。
    ///      V 的爭議由自己的保留額付清；M2 的補償延後到窗口過後再由質押支付。
    function test_F4_equivocationCompensationLeavesOtherDisputesReserveIntact() public {
        _settle(M1, 50e6, 40e6);
        bytes32 dV = _openAs(user1, M1, 30e6);         // 保留 30，餘額 40
        X402Types.SettlementItem memory item = _accPaysP(M2, 20e6);   // 餘額 60
        _withdrawAvailable(provider1, 1);              // 領走 30，餘額 30 = 保留額
        assertEq(vault.getUserBalance(provider1), 30e6);

        _selfEquivocate(item, 0);                      // 可用餘額 0；質押因進行中的爭議而不開放
        assertEq(dispute.getCompensated(M2), 0);
        assertEq(vault.getUserBalance(provider1), 30e6, "balance does not dip below the reserve");
        assertEq(vault.getReservedAmount(provider1), 30e6);
        assertEq(vault.getAvailableBalance(provider1), 0);
        // 罰沒 = (1000 − 尚未付清的 20) × 10% = 98
        assertEq(registry.getProvider(provider1).stakeAmount, 902e6, "stake slashed 10% of (stake - owed)");
        assertEq(vault.getTreasuryBalance(), 98e6);

        // V 的退款：全額由餘額（自己的保留額）付清，不需動用質押
        vm.prank(owner);
        dispute.resolveDispute(dV, IDispute.Resolution.FULL_REFUND, 30e6, 0);
        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromBalance, 30e6);
        assertEq(d.paidFromStake, 0);
        assertEq(d.unpaid, 0);

        // M2 的補償：窗口過後由質押支付
        assertEq(dispute.claimEquivocationCompensation(M2), 0, "still within the window of M2");
        _warpPastDisputeWindow();
        assertEq(dispute.claimEquivocationCompensation(M2), 20e6);
        assertEq(vault.getUserBalance(acc), 20e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 882e6);
    }

    /// @dev 兩筆爭議 A、B 針對同一供應商，餘額小於總保留額：結案 A 只能動用（餘額 − B 的保留額）再補質押，B 的保留額不被吃掉；
    ///      previewResolution 與實際結案一致。
    function test_F4_closingOneDispute_doesNotTouchOtherDisputesReserve_previewMatches() public {
        _settle(M1, 50e6, 40e6);                                // user1 付 P 40
        _accPaysP(M2, 20e6);                                    // acc 付 P 20 → 餘額 60
        _withdrawAmount(provider1, 30e6, 1);                    // 餘額 30（尚無保留額）
        bytes32 dA = _openAs(user1, M1, 40e6);                  // 保留 40
        bytes32 dB = _openAs(acc, M2, 20e6);                    // 保留 20 → 總保留 60 > 餘額 30
        assertEq(vault.getUserBalance(provider1), 30e6);
        assertEq(vault.getReservedAmount(provider1), 60e6);
        assertEq(vault.getAvailableBalance(provider1), 0);

        // 預覽：A 結案後 B 的保留額 20 要留下 → 可用 30 − 20 = 10；其餘 30 由質押付
        (uint256 pBal, uint256 pStake, uint256 pUnpaid, uint256 pSlash) =
            dispute.previewResolution(dA, 40e6, 50e6);
        assertEq(pBal, 10e6, "only balance minus B's reserve");
        assertEq(pStake, 30e6);
        assertEq(pUnpaid, 0);

        uint256 userBefore = vault.getUserBalance(user1);
        vm.prank(owner);
        dispute.resolveDispute(dA, IDispute.Resolution.REFUND_AND_SLASH, 40e6, 50e6);
        IDispute.DisputeInfo memory a = dispute.getDispute(dA);
        assertEq(a.paidFromBalance, 10e6);
        assertEq(a.paidFromStake, 30e6);
        assertEq(a.unpaid, 0);
        assertEq(vault.getUserBalance(user1) - userBefore, 40e6 + 4e6, "refund 40 + returned bond 4 (10% of 40)");
        // 預覽與實付一致
        assertEq(a.paidFromBalance, pBal);
        assertEq(a.paidFromStake, pStake);
        assertEq(a.unpaid, pUnpaid);
        assertEq(a.slashAmount, pSlash);
        assertGt(a.slashAmount, 0);

        // B 的保留額完好：餘額恰為 B 的保留額
        assertEq(vault.getUserBalance(provider1), 20e6);
        assertEq(vault.getReservedAmount(provider1), 20e6);

        // B 結案：由自己的保留額全額付清
        (uint256 bBal,, uint256 bUnpaid,) = dispute.previewResolution(dB, 20e6, 0);
        assertEq(bBal, 20e6);
        assertEq(bUnpaid, 0);
        vm.prank(owner);
        dispute.resolveDispute(dB, IDispute.Resolution.FULL_REFUND, 20e6, 0);
        assertEq(dispute.getDispute(dB).paidFromBalance, 20e6);
        assertEq(dispute.getDispute(dB).unpaid, 0);
    }

    /// @dev 純爭議流程（不含雙簽）不會越過保留額：退款 ≤ 該筆爭議額，而該額在退款前已先解除保留。
    function test_F4_pureDisputeRefundNeverExceedsOwnReserve() public {
        _settle(M1, 50e6, 40e6);
        _accPaysP(M2, 20e6);                                    // 第二筆結算（acc 付 20）
        bytes32 dA = _openAs(user1, M1, 40e6);
        _openAs(acc, M2, 20e6);
        assertEq(vault.getUserBalance(provider1), 60e6);
        assertEq(vault.getReservedAmount(provider1), 60e6);

        vm.prank(owner);
        dispute.resolveDispute(dA, IDispute.Resolution.FULL_REFUND, 40e6, 0);
        // 付完 A 之後，剩下的餘額恰好等於 B 的保留額
        assertEq(vault.getUserBalance(provider1), 20e6);
        assertEq(vault.getReservedAmount(provider1), 20e6);
    }

    // ════════════════════════════════════════════
    // #5 爭議結案時一併支付雙簽補償（已修）：供應商來不及在領取前解質押
    // ════════════════════════════════════════════

    /// @dev 爭議進行中舉證雙簽 → 補償延後；爭議逾時結案（P 自己觸發）時，同一筆交易內補償先由釋放後的餘額支付，
    ///      P 之後解質押、出金也拿不回這筆。
    function test_F5_compensationPaidAtClose_beforeProviderCanUnstake() public {
        // P 自行送鏈 10（階段二）；V 對此開爭議；P 提交證據（使爭議走仲裁而非 autoResolve）
        X402Types.SettlementItem memory item = _selfSettleByProvider(M1, 50e6, 10e6);
        bytes32 dV = _openAs(user1, M1, 10e6);
        vm.prank(provider1);
        dispute.submitEvidence(dV, keccak256("provider evidence"));
        vm.prank(provider1);
        registry.initiateUnstake();                    // P 先啟動解質押（冷卻 7 天）

        // 雙簽出示：爭議進行中 → 補償延後（罰沒照做：質押 1000 − 應補 9 = 991 的 10%）
        _selfEquivocate(item, 1e6);
        assertEq(dispute.getCompensated(M1), 0, "compensation is deferred while the dispute is active");
        vm.expectRevert(abi.encodeWithSelector(Dispute.Dispute__DisputeActive.selector, dV));
        dispute.claimEquivocationCompensation(M1);
        assertEq(vault.getTreasuryBalance(), 99.1e6);

        // 仲裁者缺席：證據期＋7 天後，P 自己觸發逾時結案（不退款）。補償 9 在同一筆交易內自釋放後的餘額付給 V
        uint256 vBefore = vault.getUserBalance(user1);
        vm.warp(dispute.getDispute(dV).evidenceDeadline + dispute.ARBITRATION_PERIOD() + 1);
        vm.startPrank(provider1);
        dispute.resolveByTimeout(dV);
        assertEq(dispute.getCompensated(M1), 9e6, "paid in the closing transaction");
        assertEq(vault.getUserBalance(user1) - vBefore, 9e6 + 1e6, "compensation 9 + returned bond 1 (10% of 10)");
        registry.completeUnstake();
        vm.stopPrank();

        // P 解質押成功、領走剩下的餘額（10 − 9 = 1）
        assertFalse(registry.isRegistered(provider1));
        assertEq(_withdrawAvailable(provider1, 9), 1e6);
        assertEq(vault.getUserBalance(provider1), 0);

        // 補償已付清，沒有任何遺留的應補
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
        assertEq(dispute.claimEquivocationCompensation(M1), 0);
    }

    /// @dev 補償的餘額部分不足時：結案當下若質押已開放（沒有進行中的爭議、最後一筆結算已超過 72 小時），
    ///      不足的部分在同一筆交易內由質押支付，P 沒機會先解質押。
    function test_F5_compensationPaidFromStakeAtClose_beforeUnstake() public {
        X402Types.SettlementItem memory item = _selfSettleByProvider(M1, 50e6, 10e6);
        _withdrawAvailable(provider1, 1);              // P 先領光餘額（10）
        assertEq(vault.getUserBalance(provider1), 0);
        bytes32 dV = _openAs(user1, M1, 10e6);
        vm.prank(provider1);
        dispute.submitEvidence(dV, keccak256("provider evidence"));
        vm.prank(provider1);
        registry.initiateUnstake();
        _selfEquivocate(item, 1e6);
        assertEq(dispute.getCompensated(M1), 0);

        uint256 vBefore = vault.getUserBalance(user1);
        vm.warp(dispute.getDispute(dV).evidenceDeadline + dispute.ARBITRATION_PERIOD() + 1);
        vm.startPrank(provider1);
        dispute.resolveByTimeout(dV);
        assertEq(dispute.getCompensated(M1), 9e6, "balance is empty: paid from the stake in the closing transaction");
        assertEq(vault.getUserBalance(user1) - vBefore, 9e6 + 1e6, "compensation 9 + returned bond 1 (10% of 10)");
        registry.completeUnstake();                    // 之後解質押只拿得回扣除罰沒與補償後的質押
        vm.stopPrank();
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
        assertEq(dispute.claimEquivocationCompensation(M1), 0);
    }

    /// @dev 階段二：供應商不經 Gateway 自行送鏈（使用者 user1）
    function _selfSettleByProvider(bytes32 id, uint256 maxCap, uint256 amount)
        internal
        returns (X402Types.SettlementItem memory item)
    {
        item = _makeItem(_makeLockAuth(id, maxCap), amount);
        item.settlementAttestation = "";
        vm.warp(item.auth.expiresAt + vault.SETTLEMENT_GRACE() + 1);
        vm.prank(provider1);
        (uint256 applied,) = vault.postSettlement(_one(item));
        assertEq(applied, 1);
    }

    // ════════════════════════════════════════════
    // #6 供應商忽略共犯的爭議 → autoResolve 由質押支付（接受，規格揭露）；#4 修正後不再吃掉受害者的保留餘額
    // ════════════════════════════════════════════

    /// @dev 殘餘行為（未修、接受）：共犯對洗交易開爭議，P 沉默 → autoResolve 仍可動用質押，
    ///      質押是所有爭議共同的兜底，V 的爭議可能因此兜底不足。修正 #4 後：共犯的退款只動用可用餘額，
    ///      不再拿走 V 的保留餘額，V 的爭議仍由自己的保留額付清。
    function test_F6_autoResolveOfSybilDispute_stillDrawsStake_butNotVictimsReservedBalance() public {
        _settle(M1, 50e6, 40e6);
        bytes32 dV = _openAs(user1, M1, 30e6);                  // 受害者 V：保留 30
        _accPaysP(M2, 1030e6);
        _withdrawAvailable(provider1, 1);                       // P 領走 1040，餘額剩 30（= V 的保留額）
        bytes32 dA = _openAs(acc, M2, 1030e6);                  // 共犯對洗交易開爭議，保證金 103 來自 acc 的錢包

        // P 對受害者的爭議提交「假證據」（讓 autoResolve 對 V 失效），對共犯的爭議保持沉默
        vm.prank(provider1);
        dispute.submitEvidence(dV, keccak256("dummy"));

        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        vm.prank(relayer);
        dispute.autoResolve(dA);

        IDispute.DisputeInfo memory a = dispute.getDispute(dA);
        assertEq(a.paidFromBalance, 0, "V's reserved balance is no longer taken (#4 fixed)");
        assertEq(a.paidFromStake, 1000e6, "residual (#6, accepted): the whole stake is still drawn");
        assertEq(a.unpaid, 30e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 0);
        assertEq(vault.getUserBalance(provider1), 30e6, "V's reserve intact");

        // 仲裁者之後處理 V：由 V 自己的保留額付清
        vm.prank(owner);
        dispute.resolveDispute(dV, IDispute.Resolution.FULL_REFUND, 30e6, 0);
        IDispute.DisputeInfo memory v = dispute.getDispute(dV);
        assertEq(v.paidFromBalance, 30e6);
        assertEq(v.unpaid, 0, "V is paid from its own reserve even though the stake is gone");
    }

    /// @dev 報告建議的修法（_activeDisputeCount > 1 時 autoResolve revert）會讓兩筆都沉默的爭議互相卡死：
    ///      count 為 2 時兩筆都不能 autoResolve；而 resolveByTimeout 又要求供應商已回應。目前的行為：兩筆都能 autoResolve。
    function test_F6_currentBehavior_twoSilentDisputesBothAutoResolve_fixWouldDeadlock() public {
        _settle(M1, 50e6, 40e6);
        _accPaysP(M2, 20e6);
        bytes32 d1 = _openAs(user1, M1, 40e6);
        bytes32 d2 = _openAs(acc, M2, 20e6);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 2);

        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(d1);   // 修法下：count == 2 → revert
        dispute.autoResolve(d2);   // 修法下：此時 count == 1 才可行；但第一筆就卡住了 → 兩筆都結不了案
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 0);

        // 沉默的爭議無法走逾時路徑（要求供應商已回應）
        // → 修法後唯一的出路是仲裁者（owner），違反規格 §6.2「每筆爭議必定在 evidencePeriod + 7 天內可被結案」
    }

    // ════════════════════════════════════════════
    // #7 結算不扣 _reserved（階段一與階段二都一樣）——設計如此
    // ════════════════════════════════════════════

    function test_F7_settlementSpendsReservedBalance_bothPhases_byDesign() public {
        _settle(M1, 50e6, 40e6);
        bytes32 dV = _openAs(user1, M1, 30e6);
        assertEq(vault.getAvailableBalance(provider1), 10e6);

        // P 作為「付款人」對 acc（作為供應商）的一張已附署圈存，在階段一（附結算附署）就能動用保留額
        X402Types.SettlementItem memory item = _itemFor(provider1, provider1Pk, acc, accPk, M2, 40e6, 40e6);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1);
        assertEq(vault.getUserBalance(provider1), 0, "reserved funds moved by an attested lock (phase one)");
        assertEq(vault.getUserBalance(acc), 40e6);

        // 受害者仍由質押補足（規格 §6.3 的「殘餘風險」）
        vm.prank(owner);
        dispute.resolveDispute(dV, IDispute.Resolution.FULL_REFUND, 30e6, 0);
        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromBalance, 0);
        assertEq(d.paidFromStake, 30e6);
        assertEq(d.unpaid, 0);
    }

    /// @dev 報告修法的副作用：若結算改扣 _reserved，被爭議的付款人（身兼供應商）就能阻擋他人已附署的結算。
    ///      這裡展示現況下「無辜供應商」仍能收款——Vault 註解與規格 §6.3 把這當作刻意的取捨。
    function test_F7_innocentProviderStillPaidWhilePayerIsDisputed() public {
        // acc 是正當的供應商（收款方）；P 同時是別人的供應商（被爭議）與 acc 的付款人
        _settle(M1, 50e6, 40e6);
        _openAs(user1, M1, 40e6);                    // P 的全部餘額被保留
        X402Types.SettlementItem memory item = _itemFor(provider1, provider1Pk, acc, accPk, M2, 40e6, 40e6);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1, "attested lock is honoured even though the payer is under dispute");
    }

    // ════════════════════════════════════════════
    // #10 UsageReport 金額極大（已修）：_owed 不再溢位
    // ════════════════════════════════════════════

    function test_F10_hugeProvenAmount_noOverflow_disputeStillResolves() public {
        _settle(M1, 50e6, 40e6);

        // P 自簽兩份天文數字的回報：記下 proven = max-1（已大於結算額 → 應補 0）
        X402Types.UsageReport memory a = _report(M1, type(uint256).max);
        X402Types.UsageReport memory b = _report(M1, type(uint256).max - 1);
        dispute.slashEquivocation(a, _signUsageReport(provider1Pk, a), b, _signUsageReport(provider1Pk, b));
        (bool set, uint256 lower) = dispute.getProvenLowerAmount(M1, provider1);
        assertTrue(set);
        assertEq(lower, type(uint256).max - 1);

        // 之後發生一筆爭議退款 → _disputeRefunded > 0；結案時的 _owed 不會溢位，爭議可以正常結案
        bytes32 dV = _openAs(user1, M1, 10e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(dV);
        assertEq(dispute.getDisputeRefunded(M1), 10e6);
        assertEq(dispute.getDispute(dV).unpaid, 0);

        // view 與 claim 不再 Panic：回 0
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
        assertEq(dispute.claimEquivocationCompensation(M1), 0);

        // 任何真實的雙簽證明（P 在鏈上自行送出 40 又簽過 1）把 proven 拉低，補償照常：40 − 1 − 10 = 29
        X402Types.UsageReport memory real = _report(M1, 40e6);
        X402Types.UsageReport memory low = _report(M1, 1e6);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), real, _signUsageReport(provider1Pk, real));
        (, lower) = dispute.getProvenLowerAmount(M1, provider1);
        assertEq(lower, 1e6);
        assertEq(dispute.getCompensated(M1), 40e6 - 1e6 - 10e6, "the real proof compensates 29 in the same call");
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
        assertEq(dispute.claimEquivocationCompensation(M1), 0);
    }

    // ════════════════════════════════════════════
    // #11 全額退款：供應商吸收結算手續費（毛額退款），國庫保留手續費
    // ════════════════════════════════════════════

    function test_F11_refundIsGross_providerAbsorbsFee() public {
        vm.prank(owner);
        vault.setSettlementFeeBps(250);                 // 2.5%
        _settle(M1, 100e6, 100e6);                      // P 實收 97.5，國庫 2.5
        assertEq(vault.getUserBalance(provider1), 97.5e6);
        assertEq(vault.getTreasuryBalance(), 2.5e6);

        bytes32 dV = _openAs(user1, M1, 100e6);
        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(dV);

        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromBalance, 97.5e6);
        assertEq(d.paidFromStake, 2.5e6, "fee share comes out of the stake");
        assertEq(vault.getTreasuryBalance(), 2.5e6, "treasury keeps the fee");
        assertEq(registry.getProvider(provider1).stakeAmount, 997.5e6);
        assertTrue(registry.isProviderActive(provider1), "still above MIN_STAKE: no delisting");
    }

    // ════════════════════════════════════════════
    // #12 爭議進行中舉證雙簽：補償延後（設計如此）；罰沒改以「質押 − 尚未付清的應補」計算，受害者的退款不再因此短少
    // ════════════════════════════════════════════

    function test_F12_slashDuringActiveDispute_victimPriorityOverTreasury() public {
        _settle(M1, 1000e6, 950e6);
        // P 先領光餘額（P 已無力以餘額退款）
        _withdrawAvailable(provider1, 1);
        bytes32 dV = _openAs(user1, M1, 950e6);

        // 雙簽（P 另簽了 1 USDC 的回報）：爭議進行中 → 補償延後；罰沒 = (1000 − 應補 949) × 10% = 5.1
        X402Types.UsageReport memory low = _report(M1, 1e6);
        X402Types.UsageReport memory high = _report(M1, 950e6);
        dispute.slashEquivocation(low, _signUsageReport(provider1Pk, low), high, _signUsageReport(provider1Pk, high));
        assertEq(vault.getTreasuryBalance(), 5.1e6, "slash leaves the victim's claim untouched");
        assertEq(registry.getProvider(provider1).stakeAmount, 994.9e6);

        vm.warp(block.timestamp + EVIDENCE_PERIOD + 1);
        dispute.autoResolve(dV);
        IDispute.DisputeInfo memory d = dispute.getDispute(dV);
        assertEq(d.paidFromStake, 950e6);
        assertEq(d.unpaid, 0, "the 950 refund is paid in full: the slash did not eat into it");
        assertEq(registry.getProvider(provider1).stakeAmount, 44.9e6);
        // 爭議退款已涵蓋應補（950 ≥ 950 − 1）→ 沒有重複的雙簽補償
        assertEq(dispute.getCompensated(M1), 0);
        assertEq(dispute.owedEquivocationCompensation(M1), 0);
    }

    // ════════════════════════════════════════════
    // #13 罰沒為 0 不再標記「已罰沒」：受害者領取後再次舉證，仍會罰沒（含重新註冊後的質押）
    // ════════════════════════════════════════════

    function test_F13_zeroSlashDoesNotMarkPunished_laterProofSlashes() public {
        _settle(M1, 1000e6, 1000e6);
        _withdrawAvailable(provider1, 1);                 // 領光餘額 → 補償只能由質押付

        X402Types.UsageReport memory high = _report(M1, 1000e6);
        bytes memory highSig = _signUsageReport(provider1Pk, high);
        X402Types.UsageReport memory low = _report(M1, 0);
        bytes memory lowSig = _signUsageReport(provider1Pk, low);
        dispute.slashEquivocation(low, lowSig, high, highSig);

        // 最後一筆結算的窗口還沒過 → 質押不動用、補償 0；罰沒以（質押 − 應補 1000）= 0 計算 → 0，不標記為已罰沒
        assertEq(dispute.getCompensated(M1), 0);
        assertEq(registry.getProvider(provider1).stakeAmount, 1000e6);
        assertEq(vault.getTreasuryBalance(), 0);
        assertFalse(dispute.isEquivocationPunished(M1, provider1), "zero slash does not consume the one-time punishment");

        // 窗口過後受害者領走全部質押
        _warpPastDisputeWindow();
        assertEq(dispute.claimEquivocationCompensation(M1), 1000e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 0);

        // P 解質押（質押 0）並以新質押重新註冊
        vm.startPrank(provider1);
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days + 1);
        registry.completeUnstake();
        vm.stopPrank();
        _register(provider1, 1000e6);

        // 同一份舊證據再次出示：受害者已全額補償，這次罰沒新質押的 10%（#13 修正）；之後不再重複罰沒
        dispute.slashEquivocation(low, lowSig, high, highSig);
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6, "the offence is punished once the victim is paid");
        assertEq(vault.getTreasuryBalance(), 100e6);
        assertTrue(dispute.isEquivocationPunished(M1, provider1));
        dispute.slashEquivocation(low, lowSig, high, highSig);
        assertEq(registry.getProvider(provider1).stakeAmount, 900e6, "punished only once");
    }

    // ════════════════════════════════════════════
    // lead：付款人 == 供應商（自我結算）
    // ════════════════════════════════════════════

    /// @dev P 自付自收 → 以「使用者」身分對自己開爭議：submitEvidence 永遠落在 user 分支，providerEvidenceHash 不會被設，
    ///      autoResolve 恆可觸發；質押經 Registry.compensate → Vault.depositFor(P) 轉進 P 自己的 Vault 餘額並可出金，
    ///      不需要 7 天冷卻。結果與 #6 相同，只是不需要共犯地址（而有共犯地址時 vault 檢查本來就擋不住）。
    function test_LEAD_selfSettlement_selfDispute_bypassesUnstakeCooldown() public {
        _deposit(provider1, 500e6);
        X402Types.SettlementItem memory item =
            _itemFor(provider1, provider1Pk, provider1, provider1Pk, M1, 500e6, 500e6);
        (uint256 applied,) = _post(item);
        assertEq(applied, 1, "user == provider is accepted by Vault");
        _withdrawAvailable(provider1, 1);                 // 餘額 0（P 把自己的 500 領回錢包）

        bytes32 dS = _openAs(provider1, M1, 500e6);       // msg.sender == rec.user == P
        // P 想以供應商身分回應也不行：落在 user 分支
        vm.prank(provider1);
        dispute.submitEvidence(dS, keccak256("as provider"));
        assertEq(dispute.getDispute(dS).providerEvidenceHash, bytes32(0));
        vm.warp(block.timestamp + dispute.getEvidencePeriod() + 8 days);
        vm.expectRevert(Dispute.Dispute__ProviderHasNotResponded.selector);
        dispute.resolveByTimeout(dS);

        dispute.autoResolve(dS);
        assertEq(dispute.getDispute(dS).paidFromStake, 500e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 500e6);
        // 質押變成 P 自己的 Vault 餘額（外加保證金 50），P 可立刻出金；全程沒有等 7 天冷卻
        assertEq(vault.getUserBalance(provider1), 500e6 + 50e6);
    }

    // ════════════════════════════════════════════
    // lead：小額結算手續費捨去為 0
    // ════════════════════════════════════════════

    function test_LEAD_smallSettlementFeeRoundsToZero() public {
        vm.prank(owner);
        vault.setSettlementFeeBps(10);                    // 0.1%
        _settle(keccak256("tiny"), 999, 999);
        assertEq(vault.getTreasuryBalance(), 0, "999 base units * 10bps / 10000 == 0");
        _settle(keccak256("small"), 1000, 1000);
        assertEq(vault.getTreasuryBalance(), 1, "1000 base units is the first amount that pays a fee");
    }
}
