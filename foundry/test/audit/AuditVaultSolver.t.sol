// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {RouterFixture} from "../helpers/RouterFixture.sol";
import {RouterBase} from "../../src/RouterBase.sol";
import {Vault} from "../../src/Vault.sol";
import {Registry} from "../../src/Registry.sol";
import {ExitManager} from "../../src/ExitManager.sol";
import {IExitManager} from "../../src/interface/IExitManager.sol";
import {IVault} from "../../src/interface/IVault.sol";
import {ISolver} from "../../src/interface/ISolver.sol";
import {X402Types} from "../../src/lib/X402Types.sol";

/**
 * @title AuditVaultSolverTest
 * @dev 對 AI 稽核報告（20261203-110609）中 Vault／ExitManager／Solver／Router／Registry 相關發現的查證。
 *
 * 每個測試的名稱以報告編號開頭。測試通過代表「行為如描述般存在」，不代表它是漏洞；
 * 是否構成漏洞、需要誰的金鑰或串謀，寫在各測試上方的註解（與最終報告）。
 * 本檔只讀取 src，不修改任何合約。
 */
contract AuditVaultSolverTest is RouterFixture {
    bytes32 constant SALT2 = keccak256("audit-salt-2");
    uint256 constant AMT = 100e6;
    uint256 constant RELAY_FEE = 50_000;

    address attacker;

    function setUp() public override {
        super.setUp();
        attacker = makeAddr("attacker");
    }

    // ─────────────────────────────────────────────
    // 共用工具
    // ─────────────────────────────────────────────

    function _depositRouterAuth(address beneficiary, uint256 fee, bytes32 salt)
        internal
        view
        returns (RouterBase.Authorization memory)
    {
        return _authorize(
            user1Pk,
            user1,
            address(depositRouter),
            AMT,
            block.timestamp + 1 hours,
            depositRouter.depositNonce(beneficiary, fee, address(0), salt)
        );
    }

    function _challengeBatch(X402Types.LockAuthorization[] memory auths) internal {
        bytes[] memory us = new bytes[](auths.length);
        bytes[] memory gs = new bytes[](auths.length);
        for (uint256 i; i < auths.length; ++i) {
            us[i] = _signLockAuth(user1Pk, auths[i]);
            gs[i] = _signLockAuth(gatewayPk, auths[i]);
        }
        exitManager.challenge(user1, auths, us, gs);
    }

    function _challengeSingle(X402Types.LockAuthorization memory auth) internal {
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = auth;
        _challengeBatch(auths);
    }

    /// @dev 結算期限等於可領取時間的圈存：領取當下債務仍可能未結算（可被挑戰）
    function _liveAuth(bytes32 id, uint256 cap) internal view returns (X402Types.LockAuthorization memory auth) {
        auth = _makeLockAuth(id, cap);
        auth.expiresAt = exitManager.getExit(user1).claimableAt;
    }

    function _wd(address account, uint256 amount, uint256 nonce) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, account, amount, deadline, nonce);
        vm.prank(account);
        vault.userWithdraw(amount, deadline, nonce, sig);
    }

    // ─────────────────────────────────────────────
    // #8 Exit 永不過期、challenge 在 claimableAt 關閉
    // ─────────────────────────────────────────────

    /// @dev 誠實流程：Exit 之前簽發的憑證，結算期限必然早於 claimableAt，供應商可在領取前結算，
    ///      使用者領走的是「扣除已結算債務後」的餘額。這是 ExitManager 標頭註解的設計前提。
    function test_8_honestLockBeforeExit_settlesBeforeClaimable() public {
        _deposit(user1, AMT);

        // Exit 之前由 Gateway 簽發的圈存
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("honest"), 40e6);
        vm.prank(user1);
        exitManager.requestExit(AMT);
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;

        // 任何合法的 TTL（<= 1h）加上結算總期間（4h）都早於 claimableAt（>= 5h + 7h 的下界）
        assertLt(auth.expiresAt + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW(), claimableAt, "deadline < claimableAt");

        // 供應商（或 Gateway）在可領取之前結算
        vm.warp(block.timestamp + 90 minutes);
        (uint256 applied,) = _post(_makeItem(auth, 40e6));
        assertEq(applied, 1);

        vm.warp(claimableAt);
        vm.prank(user1);
        exitManager.finalizeExit();
        // 使用者領走 min(申報額, 餘額) = 60，供應商拿到 40
        assertEq(vault.getUserBalance(provider1), 40e6);
        assertEq(vault.getUserBalance(user1), 0);
    }

    /// @dev 報告的情境：claimableAt 之後 challenge 關閉，使用者用「Exit 期間才出現」的新圈存取走餘額。
    ///      成立的前提是 Gateway 在 Exit 進行中仍附署新圈存：鏈下 assertNoActiveExit（EXIT_IN_PROGRESS）
    ///      在 ExitRequest 為 ACTIVE 的整段期間（含 claimableAt 之後）都會拒絕簽發。
    ///      下面用「附署者金鑰直接簽出新圈存」模擬 Gateway 失守／串謀；沒有附署金鑰的使用者做不到。
    function test_8_lateLockAfterClaimable_needsAttestationKeyToViolateExitInProgress() public {
        _deposit(user1, AMT);
        vm.prank(user1);
        exitManager.requestExit(AMT);
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        vm.warp(claimableAt + 1);

        // 新圈存：使用者簽名＋「違規的」Gateway 附署
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("late"), 40e6);
        X402Types.SettlementItem memory item = _makeItem(auth, 40e6);

        // 挑戰已關閉
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = auth;
        bytes[] memory us = new bytes[](1);
        bytes[] memory gs = new bytes[](1);
        us[0] = item.userSig;
        gs[0] = item.lockAttestation;
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__ChallengePeriodEnded.selector, claimableAt));
        exitManager.challenge(user1, auths, us, gs);

        // 使用者先領走全部，供應商的結算落空（R_INSUFFICIENT_BALANCE）
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(vault.getUserBalance(user1), 0);
        (uint256 applied, uint256 skipped) = _post(item);
        assertEq(applied, 0);
        assertEq(skipped, 1);

        // 沒有附署者簽名的圈存，不論時間窗都無法結算
        X402Types.SettlementItem memory forged = _makeItem(_makeLockAuth(keccak256("forged"), 10e6), 10e6);
        forged.lockAttestation = _signLockAuth(user1Pk, _makeLockAuth(keccak256("forged"), 10e6)); // 使用者自己附署
        (applied,) = _post(forged);
        assertEq(applied, 0, "user cannot self-attest");
    }

    // ─────────────────────────────────────────────
    // #9 / #16 / #20 暫停中的 Vault 仍可 depositFor
    // ─────────────────────────────────────────────

    /// @dev #9：DepositRouter 經 Vault.depositFor 入帳；暫停時仍成功。規格 v3 §3、§13.6 明文如此（刻意）。
    ///      資金沒有被鎖死：Exit 不受 pause 影響，窗口後可全額取回。
    function test_9_depositRouterIntoPausedVault_isDesign_exitRecovers() public {
        vm.prank(owner);
        vault.pause();

        uint256 walletBefore = usdc.balanceOf(user1);
        RouterBase.Authorization memory auth = _depositRouterAuth(user1, RELAY_FEE, SALT2);
        vm.prank(relayer);
        uint256 deposited = depositRouter.depositWithAuthorization(auth, user1, RELAY_FEE, address(0), SALT2);
        assertEq(deposited, AMT - RELAY_FEE);
        assertEq(vault.getUserBalance(user1), AMT - RELAY_FEE, "credited while paused");
        assertEq(usdc.balanceOf(relayer), RELAY_FEE, "relayer got only the user-signed fee");

        // 一般入金與出金仍被暫停擋住
        vm.startPrank(user1);
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vault.deposit(1e6);
        vm.stopPrank();
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 1e6, deadline, 1);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vault.userWithdraw(1e6, deadline, 1, sig);

        // Exit：不受 pause 影響，窗口期滿後全額取回
        vm.prank(user1);
        exitManager.requestExit(AMT - RELAY_FEE);
        vm.warp(exitManager.getExit(user1).claimableAt);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(vault.getUserBalance(user1), 0);
        assertEq(usdc.balanceOf(user1), walletBefore - RELAY_FEE, "user lost only the signed relay fee");
    }

    /// @dev #16：Solver 在暫停的 Vault 上墊付與直接入帳都成功（同樣是 depositFor）；規格 §13.6 列為「不受影響」。
    function test_16_solverIntoPausedVault_isDesign() public {
        _fundSolver(solver1, 1_000e6);
        vm.prank(owner);
        vault.pause();

        BurnParams memory p = _burn(user1, SALT2);
        _fulfill(solver1, _intent(p, user1, SALT2));
        assertEq(vault.getUserBalance(user1), USER_AMOUNT, "fronted into paused vault");
        _settleMsg(p);
        assertEq(solverContract.getSolverInfo(solver1).pending, 0);

        BurnParams memory q = _burn(user1, keccak256("direct"));
        _settleMsg(q);
        assertEq(vault.getUserBalance(user1), USER_AMOUNT + MINTED - PLATFORM_FEE, "direct deposit into paused vault");

        // 款項沒有被鎖：走 Exit
        uint256 bal = vault.getUserBalance(user1);
        vm.prank(user1);
        exitManager.requestExit(bal);
        vm.warp(exitManager.getExit(user1).claimableAt);
        uint256 walletBefore = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - walletBefore, bal);
    }

    /// @dev #20：depositFor 刻意不受 pause 影響（Vault 註解、規格 §3）。報告建議加 whenNotPaused 會讓
    ///      「爭議結案的質押補償」在暫停期間 revert：Registry.compensate → Vault.depositFor。
    ///      任意人入金只是用自己的 USDC 加給別人的餘額，沒有任何人的資金減少。
    function test_20_depositForWhilePaused_registryCompensationDependsOnIt() public {
        _register(provider1, 500e6);
        vm.prank(owner);
        vault.pause();

        // 質押補償（只有 Dispute 合約可呼叫 Registry.compensate）在暫停期間必須能完成
        vm.prank(address(dispute));
        uint256 paid = registry.compensate(provider1, user1, 60e6, keccak256("d1"));
        assertEq(paid, 60e6);
        assertEq(vault.getUserBalance(user1), 60e6, "compensation credited while paused");

        // 任意人替他人入金：自己付 USDC，受益人餘額增加；一般 deposit 仍被擋
        address stranger = makeAddr("stranger");
        usdc.mint(stranger, 5e6);
        vm.startPrank(stranger);
        usdc.approve(address(vault), 5e6);
        vault.depositFor(user1, 5e6);
        vm.expectRevert(abi.encodeWithSignature("EnforcedPause()"));
        vault.deposit(1e6);
        vm.stopPrank();
        assertEq(vault.getUserBalance(user1), 65e6);
        assertEq(usdc.balanceOf(stranger), 0);
    }

    // ─────────────────────────────────────────────
    // #17 Solver 在證明已出時墊付，取走價差與未用的 maxFee
    // ─────────────────────────────────────────────

    /// @dev 標準轉帳（feeExecuted = 0）：Solver 在證明已存在時於同一區塊墊付並 settle，
    ///      使用者少收 價差 + 整個 maxFee，Solver 全數收下。規格 §12.8 明文列為已知限制
    ///      （「使用者不能拒絕墊付」），保證下限是 amount − maxFee − 平台費 − 價差。
    function test_17_solverTakesSpreadAndUnusedMaxFee_documentedResidual() public {
        _fundSolver(solver1, 1_000e6);

        // 墊付路徑：證明已經存在（message/attestation 先備妥），Solver 一口氣墊付再 settle
        BurnParams memory p = _burn(user1, user1, AMOUNT, MAX_FEE, 0, SALT2);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);
        uint256 liqBefore = solverContract.getSolverInfo(solver1).liquidity;
        uint256 userBefore = vault.getUserBalance(user1);
        vm.startPrank(solver1);
        solverContract.fulfillIntent(_intent(p, user1, SALT2));
        solverContract.settle(message, attestation);
        vm.stopPrank();
        uint256 frontedCredit = vault.getUserBalance(user1) - userBefore;
        uint256 solverProfit = solverContract.getSolverInfo(solver1).liquidity - liqBefore;

        // 對照：同樣金額、沒有 Solver 墊付（直接入帳）
        BurnParams memory q = _burn(user1, user1, AMOUNT, MAX_FEE, 0, keccak256("no-solver"));
        userBefore = vault.getUserBalance(user1);
        _settleMsg(q);
        uint256 directCredit = vault.getUserBalance(user1) - userBefore;

        assertEq(frontedCredit, AMOUNT - MAX_FEE - PLATFORM_FEE - SPREAD, "guaranteed floor");
        assertEq(directCredit, AMOUNT - PLATFORM_FEE);
        assertEq(directCredit - frontedCredit, SPREAD + MAX_FEE, "user pays spread + whole maxFee");
        assertEq(solverProfit, SPREAD + MAX_FEE, "solver keeps all of it");
        // 上界：價差 <= 3% 為合約上限；maxFee 為使用者自己在燒毀時簽下的數字（前端核對 <= 0.25%）
        assertLe(SPREAD, AMOUNT * solverContract.MAX_SOLVER_SPREAD_BPS() / 10_000);
    }

    // ─────────────────────────────────────────────
    // Solver leads
    // ─────────────────────────────────────────────

    /// @dev destinationCaller 為零：任何人可直接對 Circle 的 MessageTransmitter 完成接收，USDC 進 Solver 但沒有入帳。
    ///      規格 §12.8 / FIX_PLAN CP-7 已揭露（owner 以 sweepUnaccounted 處理）。
    ///      若合約在 _validateBurn 強制 destinationCaller == this，則「settle 先到」這個今天可正常入帳的情況會變成 revert，
    ///      而直接接收的風險不變，所以那樣修沒有好處。
    function test_lead_destinationCallerZero_externalReceiveStrandsUsdc_ownerSweeps() public {
        _fundSolver(solver1, 1_000e6);
        BurnParams memory p = _burn(user1, SALT2);
        p.destinationCaller = bytes32(0);
        bytes memory message = _encode(p);
        bytes memory attestation = _attest(message);

        // 合約沒有檢查 destinationCaller：Solver 仍可墊付
        _fulfill(solver1, _intent(p, user1, SALT2));

        // 攻擊者搶先直接接收：USDC 鑄給 Solver 合約，沒有入帳也沒有報銷
        vm.prank(attacker);
        messageTransmitter.receiveMessage(message, attestation);
        vm.expectRevert(bytes("Nonce already used"));
        solverContract.settle(message, attestation);

        assertEq(solverContract.getUnaccounted(), MINTED, "minted USDC sits unaccounted");
        assertEq(solverContract.getSolverInfo(solver1).pending, OUTLAY, "fronted outlay stays pending");

        // 資金仍在合約內，owner 可取回（依賴 owner；已揭露的信任假設）
        vm.prank(owner);
        uint256 swept = solverContract.sweepUnaccounted(owner);
        assertEq(swept, MINTED);

        // 對照：settle 先到時，destinationCaller 為零的燒毀正常入帳
        BurnParams memory q = _burn(user1, keccak256("dc0"));
        q.destinationCaller = bytes32(0);
        uint256 before = vault.getUserBalance(user1);
        _settleMsg(q);
        assertEq(vault.getUserBalance(user1) - before, MINTED - PLATFORM_FEE);
    }

    /// @dev 小額進位：低於 500 單位（0.0005 USDC）時平台費與價差皆為 0（20 bps 的價差在 500 單位進位為 1）。純經濟面，沒有資金風險。
    ///      直接入帳的平台費以燒毀總額計、並截到實收；maxFee 由使用者自己選，極端時實收被全數吃掉（使用者自己簽的數字）。
    function test_lead_feeRoundingAndGrossFeeClamp_economicOnly() public {
        (uint256 userAmount, uint256 platformFee, uint256 spread) = solverContract.quote(499, 0);
        assertEq(platformFee, 0);
        assertEq(spread, 0);
        assertEq(userAmount, 499);

        // maxFee、feeExecuted 接近 amount：Circle 自己已收走絕大部分，平台費截到剩餘實收
        BurnParams memory p = _burn(user1, user1, AMOUNT, 99_950_000, 99_950_000, SALT2);
        uint256 treasury = vault.getTreasuryBalance();
        uint256 userBal = vault.getUserBalance(user1);
        _settleMsg(p);
        assertEq(vault.getUserBalance(user1), userBal, "nothing credited to the user");
        assertEq(vault.getTreasuryBalance() - treasury, AMOUNT - 99_950_000, "treasury takes the whole minted amount");
    }

    // ─────────────────────────────────────────────
    // #18 每日出金上限的固定窗口
    // ─────────────────────────────────────────────

    /// @dev 固定窗口：窗口自第一筆出金起算，到期瞬間歸零。同一帳戶可在窗口邊界前後各領滿一次上限，
    ///      1 秒內 ≈ 2 × limit。註解寫「滑動窗口」與實作不符。限額只是 Gateway 簽名被入侵時的次要防護
    ///      （主要仍需 withdrawSigner 簽名），且是「每帳戶」限額。
    function test_18_dailyLimit_fixedWindowAllowsTwiceLimitAcrossBoundary() public {
        _deposit(user1, 1_000e6);
        uint256 limit = 100e6;
        vm.prank(owner);
        vault.setDailyWithdrawLimit(limit);

        uint256 t0 = block.timestamp;
        uint256 walletStart = usdc.balanceOf(user1);
        _wd(user1, 1, 1); // 啟動窗口：resetAt = t0 + 1 day

        vm.warp(t0 + 1 days - 1);
        _wd(user1, limit - 1, 2); // 窗口內補滿上限
        // 同窗口內再多 1 單位被擋
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 1, deadline, 3);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__DailyLimitExceeded.selector, limit, limit));
        vault.userWithdraw(1, deadline, 3, sig);

        vm.warp(t0 + 1 days); // 僅 1 秒後：窗口歸零
        _wd(user1, limit, 4);

        // 自 t0 + 1 day - 1 起算的 1 秒內共領出 2 × limit - 1
        assertEq(usdc.balanceOf(user1) - walletStart - 1, 2 * limit - 1);
    }

    // ─────────────────────────────────────────────
    // #21 / #22 直接出金不消耗 WithdrawRequest 的同意
    // ─────────────────────────────────────────────

    struct Replay {
        address account;
        bool providerSide;
        uint256 amount;
        uint256 ts;
        uint256 deadline;
        bytes32 reqDigest;
        bytes reqSig;
    }

    /// @dev 以 attacker 的身分呼叫代送出金（provider 或 user 版）
    function _relay(Replay memory r, uint256 nonce, bytes memory consentSig) internal {
        _relay(r, nonce, consentSig, "");
    }

    /// @param expectedRevert 非空時預期 revert 並比對 revert data（先算好 proof，避免 expectRevert 被 view 呼叫消耗）
    function _relay(Replay memory r, uint256 nonce, bytes memory consentSig, bytes memory expectedRevert) internal {
        bytes memory proof = _signWithdrawProof(gatewayPk, r.account, r.amount, r.deadline, nonce);
        if (expectedRevert.length != 0) vm.expectRevert(expectedRevert);
        vm.prank(attacker);
        if (r.providerSide) vault.providerWithdrawFor(r.account, r.amount, r.deadline, nonce, proof, r.ts, consentSig);
        else vault.userWithdrawFor(r.account, r.amount, r.deadline, nonce, proof, r.ts, consentSig);
    }

    function _replayScenario(address account, uint256 pk, bool providerSide) internal {
        _deposit(account, 100e6);
        Replay memory r;
        r.account = account;
        r.providerSide = providerSide;
        r.amount = 10e6;
        r.ts = block.timestamp;
        r.deadline = r.ts + 1 hours;
        r.reqDigest = X402Types.withdrawRequestDigest(account, r.amount, r.ts, address(vault));
        r.reqSig = _sign(pk, r.reqDigest); // 帳戶向 Gateway 申請出金時簽的那一份（只有 Gateway 持有）

        // 誠實流程：Gateway 回 proof（nonce 1），帳戶自己送出
        bytes memory sig1 = _signWithdrawProof(gatewayPk, account, r.amount, r.deadline, 1);
        vm.prank(account);
        if (providerSide) vault.providerWithdraw(r.amount, r.deadline, 1, sig1);
        else vault.userWithdraw(r.amount, r.deadline, 1, sig1);
        assertFalse(vault.isRelayConsentUsed(r.reqDigest), "direct path never marks the consent");

        uint256 wallet = usdc.balanceOf(account);

        // 沒有帳戶簽名：僅有出金簽署金鑰不足以代送（規格 §13.6 的主張仍成立）
        bytes memory forgedConsent = _sign(attackerPk(), r.reqDigest);
        _relay(r, 2, forgedConsent, abi.encodeWithSelector(Vault.Vault__RelayConsentInvalid.selector));

        // 出金簽署金鑰（Gateway）＋Gateway 手上留存的同一份請求簽名：同意仍有效，可再推出一次，款項只付給帳戶本人
        _relay(r, 2, r.reqSig);
        assertEq(usdc.balanceOf(account) - wallet, r.amount, "second payout lands in the account's own wallet");
        assertEq(usdc.balanceOf(attacker), 0, "attacker gets nothing");
        assertEq(vault.getUserBalance(account), 80e6);
        assertTrue(vault.isRelayConsentUsed(r.reqDigest), "now consumed: only one replay per request");

        // 同一份同意不能第三次使用
        _relay(r, 3, r.reqSig, abi.encodeWithSelector(Vault.Vault__RelayConsentUsed.selector, r.reqDigest));
    }

    uint256 private _attackerPk;

    function attackerPk() internal returns (uint256) {
        if (_attackerPk == 0) (, _attackerPk) = makeAddrAndKey("attacker-signer");
        return _attackerPk;
    }

    /// @dev #22：使用者端。需要：出金簽署金鑰 + 帳戶先前的 WithdrawRequest 簽名（只存在於 Gateway）+ 視窗內（2 小時）。
    ///      效果僅是把同額 USDC 再推到帳戶自己的錢包，不是竊取。
    function test_22_userDirectWithdraw_requestConsentStillReplayable() public {
        _replayScenario(user1, user1Pk, false);
    }

    /// @dev #21：供應商端，同上。
    function test_21_providerDirectWithdraw_requestConsentStillReplayable() public {
        _replayScenario(provider1, provider1Pk, true);
    }

    /// @dev 視窗外同意失效，因此重放只能發生在 RELAY_CONSENT_WINDOW（2h）內
    function test_21_22_replayWindowIsBounded() public {
        _deposit(user1, 100e6);
        uint256 ts = block.timestamp;
        bytes memory reqSig = _sign(user1Pk, X402Types.withdrawRequestDigest(user1, 10e6, ts, address(vault)));
        vm.warp(ts + vault.RELAY_CONSENT_WINDOW() + 1);
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 9);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__RelayConsentExpired.selector, ts));
        vault.userWithdrawFor(user1, 10e6, deadline, 9, sig, ts, reqSig);
    }

    /// @dev lead：任何代送者可以把使用者的 proof 用 providerWithdrawFor 送出，只改變事件名稱；
    ///      帳本（Indexer 的 withdrawn）對兩個事件做完全相同的扣帳，只有交易類型標籤不同。
    function test_lead_relayerCanChooseWithdrawEventName_noBalanceEffect() public {
        _deposit(user1, 100e6);
        uint256 ts = block.timestamp;
        bytes memory reqSig = _sign(user1Pk, X402Types.withdrawRequestDigest(user1, 10e6, ts, address(vault)));
        uint256 deadline = ts + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 10e6, deadline, 1);

        vm.expectEmit(true, false, false, true, address(vault));
        emit IVault.ProviderWithdrawn(user1, 10e6, 1);
        vm.prank(attacker);
        vault.providerWithdrawFor(user1, 10e6, deadline, 1, sig, ts, reqSig);
        assertEq(vault.getUserBalance(user1), 90e6);
    }

    // ─────────────────────────────────────────────
    // ExitManager leads
    // ─────────────────────────────────────────────

    /// @dev lead：部分 Exit 的 claimable 顯示為 0，但 finalizeExit 仍付 min(申報額, 餘額 − outstanding)。
    ///      規格 §3 明文：claimable「僅供顯示」。鏈下挑戰者（exitChallenger.js）只用 claimableAt 與 isChallenged，不看 claimable。
    function test_lead_partialExitClaimableDisplaysZero_butPayoutIsPositive() public {
        _deposit(user1, AMT);
        vm.prank(user1);
        exitManager.requestExit(30e6);
        _challengeSingle(_liveAuth(keccak256("c1"), 40e6));
        assertEq(exitManager.getExit(user1).claimable, 0, "display: amount - outstanding floored at 0");
        assertEq(exitManager.getOutstandingChallenged(exitManager.getExit(user1).exitId), 40e6);

        vm.warp(exitManager.getExit(user1).claimableAt);
        uint256 before = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1) - before, 30e6, "payout = min(amount, balance - outstanding)");
        assertEq(vault.getUserBalance(user1), 70e6);
    }

    /// @dev lead：附署者被 owner 撤銷後，已被挑戰（因此被保留）的圈存無法再結算，但在 settleDeadline 前不能釋放。
    ///      影響：finalizeExit 是一次性的，早領會少領；差額仍留在 Vault 餘額（可再出金或再 Exit），不是損失。
    ///      需要：owner 輪替並撤銷附署者 + 一筆在 Exit 之後仍被附署的圈存（鏈下已禁止）。上限為該圈存的 settleDeadline。
    function test_lead_revokedAttestationSigner_challengeHeldUntilDeadline_fundsNotLost() public {
        _deposit(user1, AMT);
        vm.prank(user1);
        exitManager.requestExit(AMT);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("c2"), 40e6);
        _challengeSingle(auth);
        uint256 exitId = exitManager.getExit(user1).exitId;
        uint256 claimableAt = exitManager.getExit(user1).claimableAt;

        // owner 輪替並撤銷舊附署者：此圈存之後無法結算
        address newSigner = makeAddr("newSigner");
        vm.startPrank(owner);
        vault.setAttestationSigner(newSigner);
        vault.revokeAttestationSigner(gateway);
        vm.stopPrank();
        (uint256 applied,) = _post(_makeItem(auth, 40e6));
        assertEq(applied, 0, "revoked signer's attestation cannot settle");

        // 但 ExitManager 不知道：領取時仍保留 40
        vm.warp(claimableAt);
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = auth.macaroonId;
        assertEq(exitManager.releaseChallenges(user1, ids), 0, "not releasable before settleDeadline");
        assertEq(exitManager.getOutstandingChallenged(exitId), 40e6);

        // 若等到 settleDeadline 之後再領，可以全額領出
        vm.warp(auth.expiresAt + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW() + 1);
        vm.prank(user1);
        exitManager.finalizeExitWithRelease(ids);
        assertEq(vault.getUserBalance(user1), 0, "full amount after the deadline");
    }

    function test_lead_revokedAttestationSigner_earlyFinalizeLeavesRemainderInVault() public {
        _deposit(user1, AMT);
        vm.prank(user1);
        exitManager.requestExit(AMT);
        X402Types.LockAuthorization memory auth = _liveAuth(keccak256("c3"), 40e6);
        _challengeSingle(auth);
        vm.warp(exitManager.getExit(user1).claimableAt);

        vm.prank(user1);
        exitManager.finalizeExit();
        // 只領出 60，其餘 40 仍是使用者的 Vault 餘額（之後可用 Gateway 出金或再次 Exit 取回）
        assertEq(vault.getUserBalance(user1), 40e6);
    }

    /// @dev lead：擁有者簽名的挑戰不檢查 provider 非零與 maxCap 上限。需要使用者簽名 + Gateway 附署，
    ///      誠實的 Gateway 只附署「供應商已註冊、maxCap <= 餘額」的圈存，所以第三方無法製造這類挑戰。
    ///      溢位時整批 revert（Solidity 0.8 檢查算術），不會寫入壞狀態。
    function test_lead_challengeWithZeroProviderAndHugeCap_needsGatewayAttestation() public {
        _deposit(user1, AMT);
        vm.prank(user1);
        exitManager.requestExit(AMT);
        uint256 exitId = exitManager.getExit(user1).exitId;

        // provider = 0：Vault 永遠不會結算它（R_INVALID_PROVIDER_SIG），挑戰仍被記入
        X402Types.LockAuthorization memory zeroProv = _liveAuth(keccak256("zp"), 10e6);
        zeroProv.provider = address(0);
        _challengeSingle(zeroProv);
        assertEq(exitManager.getOutstandingChallenged(exitId), 10e6);
        X402Types.SettlementItem memory item = _makeItem(zeroProv, 1e6);
        (uint256 applied,) = _post(item);
        assertEq(applied, 0, "vault rejects provider == 0");

        // 巨大的 maxCap：累加溢位整批 revert，outstanding 不變
        X402Types.LockAuthorization[] memory batch = new X402Types.LockAuthorization[](2);
        batch[0] = _liveAuth(keccak256("big1"), type(uint256).max);
        batch[1] = _liveAuth(keccak256("big2"), 1);
        vm.expectRevert(); // Panic(0x11)
        _challengeBatch(batch);
        assertEq(exitManager.getOutstandingChallenged(exitId), 10e6);
    }

    // ─────────────────────────────────────────────
    // Registry leads
    // ─────────────────────────────────────────────

    function _registerAnother(string memory label) internal returns (address who) {
        who = makeAddr(label);
        usdc.mint(who, 1_000e6);
        _register(who, MIN_STAKE);
    }

    /// @dev lead：offset + limit 溢位（已修：end 以 limit > total − offset 判斷）。極大的 limit 截到 total，不再 panic。
    function test_lead_paginationOverflow_fixed_clampsToTotal() public {
        _register(provider1, MIN_STAKE);
        _registerAnother("p2");
        (address[] memory ps, uint256 total) = registry.getActiveProviders(1, type(uint256).max);
        assertEq(total, 2);
        assertEq(ps.length, 1);

        vm.prank(owner);
        solverContract.addSolver(makeAddr("solver2"));
        (address[] memory ss, uint256 stotal) = solverContract.getAuthorizedSolvers(1, type(uint256).max);
        assertEq(ss.length, stotal - 1);

        (ps,) = registry.getActiveProviders(0, type(uint256).max);
        assertEq(ps.length, 2);
    }

    /// @dev lead：調高 minStake 不會讓既有供應商下架（既有者保留資格）；但它自己無法再 updateProvider(isActive=true)。
    function test_lead_raisingMinStake_doesNotDeactivateExistingProviders() public {
        _register(provider1, MIN_STAKE);
        vm.prank(owner);
        registry.setMinStake(300e6);
        assertTrue(registry.isProviderActive(provider1), "still listed as active");
        (address[] memory list,) = registry.getActiveProviders(0, 10);
        assertEq(list.length, 1);

        vm.startPrank(provider1);
        registry.updateProvider("https://provider.example", false, "");
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__StakeTooLow.selector, MIN_STAKE, 300e6));
        registry.updateProvider("https://provider.example", true, "");
        vm.stopPrank();
        // Gateway 的曝險上限直接用 stakeAmount × 倍數（guards.assertProviderExposure），不依賴 isActive 判斷額度
    }

    /// @dev lead：被補償／罰沒到低於 minStake 後自動下架，沒有補質押的函式：只能解質押（7 天 + 爭議窗口）後重新註冊。
    function test_lead_noStakeTopUp_slashedProviderMustUnstakeAndReregister() public {
        _register(provider1, MIN_STAKE);
        vm.prank(address(dispute));
        registry.compensate(provider1, user1, 30e6, keccak256("d"));
        assertFalse(registry.isProviderActive(provider1), "auto-deactivated below minStake");

        vm.startPrank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__StakeTooLow.selector, 70e6, MIN_STAKE));
        registry.updateProvider("https://provider.example", true, "");
        usdc.approve(address(registry), 100e6);
        vm.expectRevert(Registry.Registry__AlreadyRegistered.selector);
        registry.registerProvider("https://provider.example", "", "", 100e6);

        // 唯一路徑：冷卻 7 天 → 取回 → 重新註冊
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days);
        registry.completeUnstake();
        registry.registerProvider("https://provider.example", "", "", 100e6);
        vm.stopPrank();
        assertTrue(registry.isProviderActive(provider1));
    }
}
