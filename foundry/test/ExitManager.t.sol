// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestSetup} from "./helpers/TestSetup.sol";
import {ExitManager} from "../src/ExitManager.sol";
import {IExitManager} from "../src/interface/IExitManager.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {Vault} from "../src/Vault.sol";
import {X402Types} from "../src/lib/X402Types.sol";

/**
 * @title ExitManagerTest
 * @dev 免信任出口協議測試（設計文件 §14）
 *
 * 重點在驗證 §14.3 的安全論證確實成立，而非只跑通 happy path。
 */
contract ExitManagerTest is TestSetup {
    uint256 constant DEPOSIT = 1000e6;

    function setUp() public override {
        super.setUp();
        _depositFor(user1, DEPOSIT);
    }

    // ── 基本流程 ────────────────────────────────

    function test_requestExit() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        IExitManager.ExitRequest memory e = exitManager.getExit(user1);
        assertEq(uint8(e.status), uint8(IExitManager.ExitStatus.ACTIVE));
        assertEq(e.claimable, DEPOSIT);
        assertEq(e.claimableAt, block.timestamp + exitManager.getExitWindow());
    }

    /// @dev EXIT_WINDOW = MAX_MACAROON_TTL(1hr) + CHALLENGE_PERIOD(47hr) = 48hr
    function test_exitWindow_is48Hours() public view {
        assertEq(exitManager.getExitWindow(), 48 hours);
    }

    function test_requestExit_revert_alreadyActive() public {
        vm.startPrank(user1);
        exitManager.requestExit(DEPOSIT);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__ExitAlreadyActive.selector, user1)
        );
        exitManager.requestExit(DEPOSIT);
        vm.stopPrank();
    }

    // ── §14.3 攻擊一：Gateway 完全擺爛/死亡 ─────

    /// @dev 這是本協議存在的理由：無人挑戰 → 使用者全額取回，不需任何人配合
    function test_attack_gatewayDead_userStillRecoversFunds() public {
        uint256 balBefore = usdc.balanceOf(user1);

        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        // Gateway 完全沒有動作（不簽出金、不結算入帳、不挑戰）
        vm.warp(block.timestamp + 48 hours + 1);

        vm.prank(user1);
        exitManager.finalizeExit();

        assertEq(usdc.balanceOf(user1), balBefore + DEPOSIT, "should recover full deposit");
        assertEq(vault.getUserBalance(user1), 0);
    }

    /// @dev owner 惡意 pause 也不得封鎖逃生梯（否則免信任不成立）
    function test_attack_ownerPause_cannotBlockExit() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        vm.warp(block.timestamp + 48 hours + 1);

        // owner 試圖以 pause 封鎖
        vm.prank(owner);
        vault.pause();

        uint256 balBefore = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();

        assertEq(usdc.balanceOf(user1), balBefore + DEPOSIT, "pause must not block the escape hatch");
    }

    // ── §14.3 攻擊二：消費後想連本帶利取回 ──────

    function test_attack_spendThenExit_challengeReducesClaimable() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        // Gateway 出示使用者本人簽過的圈存承諾
        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _buildChallenge(keccak256("mac-spent"), 400e6);

        vm.prank(gateway);
        exitManager.challenge(user1, auths, uSigs, gSigs);

        IExitManager.ExitRequest memory e = exitManager.getExit(user1);
        assertEq(e.claimable, DEPOSIT - 400e6, "claimable must be reduced by maxCap");

        vm.warp(block.timestamp + 48 hours + 1);
        uint256 balBefore = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();

        assertEq(usdc.balanceOf(user1), balBefore + (DEPOSIT - 400e6));
    }

    /// @dev 挑戰金額超過餘額時歸零，不得下溢
    function test_challenge_clampsToZero() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _buildChallenge(keccak256("mac-huge"), DEPOSIT * 5);

        vm.prank(gateway);
        exitManager.challenge(user1, auths, uSigs, gSigs);

        assertEq(exitManager.getExit(user1).claimable, 0);
    }

    // ── §14.3 攻擊三：Gateway 偽造挑戰 ──────────

    /// @dev 沒有使用者本人簽名，Gateway 無法憑空扣減任何人的 exit
    function test_attack_forgedChallenge_withoutUserSignature() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        X402Types.LockAuthorization memory auth = _makeAuthFor(user1, keccak256("forged"), 900e6);
        // Gateway 自己簽了「使用者簽名」的位置
        bytes memory forgedUserSig = _signLockAuth(gatewayPk, auth);
        bytes memory gwSig = _signLockAuth(gatewayPk, auth);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _wrap(auth, forgedUserSig, gwSig);

        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__InvalidUserSignature.selector, auth.macaroonId)
        );
        exitManager.challenge(user1, auths, uSigs, gSigs);
    }

    /// @dev 使用者也不能拿別人的授權來挑戰（auth.user 必須等於被挑戰帳戶）
    function test_challenge_revert_authUserMismatch() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        X402Types.LockAuthorization memory auth = _makeAuthFor(provider1, keccak256("other"), 100e6);
        bytes memory uSig = _signLockAuth(provider1Pk, auth);
        bytes memory gSig = _signLockAuth(gatewayPk, auth);
        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _wrap(auth, uSig, gSig);

        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__NotAuthUser.selector, provider1, user1)
        );
        exitManager.challenge(user1, auths, uSigs, gSigs);
    }

    /// @dev 缺少 Gateway 附署 → 該圈存並非真實簽發
    function test_challenge_revert_missingGatewayAttestation() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        X402Types.LockAuthorization memory auth = _makeAuthFor(user1, keccak256("no-gw"), 100e6);
        bytes memory uSig = _signLockAuth(user1Pk, auth);
        bytes memory badGwSig = _signLockAuth(user1Pk, auth);
        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _wrap(auth, uSig, badGwSig);

        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__InvalidGatewaySignature.selector, auth.macaroonId)
        );
        exitManager.challenge(user1, auths, uSigs, gSigs);
    }

    // ── 挑戰的時間與冪等約束 ────────────────────

    /// @dev 發起 exit 時已過期的圈存不能用來挑戰 — 那筆資金早已退回
    function test_challenge_revert_authExpiredBeforeRequest() public {
        vm.warp(block.timestamp + 10 hours);

        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        uint256 requestedAt = exitManager.getExit(user1).requestedAt;

        X402Types.LockAuthorization memory auth = X402Types.LockAuthorization({
            user: user1,
            provider: provider1,
            macaroonId: keccak256("stale"),
            maxCap: 500e6,
            chainId: block.chainid,
            expiresAt: requestedAt - 1, // 發起前就過期
            nonce: 1
        });
        bytes memory uSig = _signLockAuth(user1Pk, auth);
        bytes memory gSig = _signLockAuth(gatewayPk, auth);
        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _wrap(auth, uSig, gSig);

        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(
                ExitManager.Exit__AuthExpiredBeforeRequest.selector, auth.expiresAt, requestedAt
            )
        );
        exitManager.challenge(user1, auths, uSigs, gSigs);
    }

    /// @dev 同一 macaroonId 重複挑戰只計一次，防止 Gateway 反覆扣減歸零
    function test_challenge_idempotentPerMacaroon() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _buildChallenge(keccak256("mac-dup"), 300e6);

        vm.startPrank(gateway);
        exitManager.challenge(user1, auths, uSigs, gSigs);
        exitManager.challenge(user1, auths, uSigs, gSigs); // 重放
        exitManager.challenge(user1, auths, uSigs, gSigs); // 再重放
        vm.stopPrank();

        assertEq(
            exitManager.getExit(user1).claimable,
            DEPOSIT - 300e6,
            "duplicate challenges must only count once"
        );
    }

    /// @dev 挑戰期結束後不得再挑戰
    function test_challenge_revert_afterWindow() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        vm.warp(claimableAt);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _buildChallenge(keccak256("mac-late"), 100e6);

        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__ChallengePeriodEnded.selector, claimableAt)
        );
        exitManager.challenge(user1, auths, uSigs, gSigs);
    }

    /// @dev 新一輪 exit 的挑戰命名空間獨立，同一 macaroon 可再次挑戰
    function test_challenge_namespaceIsolatedPerExit() public {
        bytes32 macId = keccak256("mac-reused");

        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);
        (X402Types.LockAuthorization[] memory a1, bytes[] memory u1, bytes[] memory g1) =
            _buildChallenge(macId, 200e6);
        vm.prank(gateway);
        exitManager.challenge(user1, a1, u1, g1);

        vm.prank(user1);
        exitManager.cancelExit();

        // 第二輪
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);
        assertFalse(exitManager.isChallenged(exitManager.getExit(user1).exitId, macId));

        vm.prank(gateway);
        exitManager.challenge(user1, a1, u1, g1);
        assertEq(exitManager.getExit(user1).claimable, DEPOSIT - 200e6);
    }

    // ── finalize 的約束 ─────────────────────────

    function test_finalizeExit_revert_beforeWindow() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        uint256 claimableAt = exitManager.getExit(user1).claimableAt;
        vm.warp(claimableAt - 1);

        vm.prank(user1);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__ChallengePeriodNotPassed.selector, claimableAt)
        );
        exitManager.finalizeExit();
    }

    /// @dev 供應商不得帶著進行中的爭議退出（與 Registry 解質押互鎖同一原則）
    function test_finalizeExit_revert_providerWithActiveDispute() public {
        _depositFor(provider1, 500e6);

        vm.prank(provider1);
        exitManager.requestExit(500e6);

        _openDisputeAgainst(provider1, keccak256("exit-dispute"), 100e6);

        vm.warp(block.timestamp + 48 hours + 1);

        vm.prank(provider1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ExitManager.Exit__ProviderHasActiveDisputes.selector, provider1, 1
            )
        );
        exitManager.finalizeExit();
    }

    /// @dev 放款不得超過 Vault 實際餘額（期間走了快速通道出金的情況）
    function test_finalizeExit_cappedByVaultBalance() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        // 等待期間使用者改走正常出金領走大部分
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signWithdrawProof(gatewayPk, user1, 800e6, deadline, 0);
        vm.prank(user1);
        vault.userWithdraw(800e6, deadline, 0, sig);

        vm.warp(block.timestamp + 48 hours + 1);

        uint256 balBefore = usdc.balanceOf(user1);
        vm.prank(user1);
        exitManager.finalizeExit();

        // 只能領到剩餘的 200，不是申報的 1000
        assertEq(usdc.balanceOf(user1), balBefore + 200e6);
        assertEq(vault.getUserBalance(user1), 0);
    }

    function test_finalizeExit_revert_nothingToClaim() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _buildChallenge(keccak256("mac-all"), DEPOSIT);
        vm.prank(gateway);
        exitManager.challenge(user1, auths, uSigs, gSigs);

        vm.warp(block.timestamp + 48 hours + 1);

        vm.prank(user1);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__NothingToClaim.selector, user1)
        );
        exitManager.finalizeExit();
    }

    /// @dev finalize 後不可重複領取
    function test_finalizeExit_revert_doubleFinalize() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);
        vm.warp(block.timestamp + 48 hours + 1);

        vm.startPrank(user1);
        exitManager.finalizeExit();
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NoActiveExit.selector, user1));
        exitManager.finalizeExit();
        vm.stopPrank();
    }

    // ── 償付不變式 ──────────────────────────────

    /// @dev exit 路徑不得破壞 Vault 償付不變式
    function test_exit_preservesSolvency() public {
        _depositFor(provider1, 500e6);

        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);
        vm.warp(block.timestamp + 48 hours + 1);
        vm.prank(user1);
        exitManager.finalizeExit();

        uint256 tracked = vault.getUserBalance(user1)
            + vault.getUserBalance(provider1)
            + vault.getTreasuryBalance();
        assertEq(usdc.balanceOf(address(vault)), tracked, "solvency violated after exit");
    }

    // ── 存取控制 ────────────────────────────────

    /// @dev 只有掛載於 ROLE_EXIT 的合約能動用出口通道
    function test_executeExit_revert_unauthorized() public {
        vm.prank(user1);
        vm.expectRevert();
        vault.executeExit(user1, 100e6);
    }

    function test_cancelExit_revert_notActive() public {
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(ExitManager.Exit__NoActiveExit.selector, user1));
        exitManager.cancelExit();
    }

    // ── Admin ──────────────────────────────────

    /// @dev 調整挑戰期不得影響進行中的 exit（否則 owner 可無限延後既有逃生梯）
    function test_setChallengePeriod_doesNotAffectActiveExit() public {
        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);
        uint256 originalClaimableAt = exitManager.getExit(user1).claimableAt;

        vm.prank(owner);
        exitManager.setChallengePeriod(7 days);

        assertEq(
            exitManager.getExit(user1).claimableAt,
            originalClaimableAt,
            "active exit deadline must be immutable"
        );

        vm.warp(originalClaimableAt + 1);
        vm.prank(user1);
        exitManager.finalizeExit(); // 仍可依原時程領取
    }

    function test_setChallengePeriod_revert_outOfRange() public {
        vm.startPrank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__InvalidChallengePeriod.selector, 1 hours)
        );
        exitManager.setChallengePeriod(1 hours);

        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__InvalidChallengePeriod.selector, 30 days)
        );
        exitManager.setChallengePeriod(30 days);
        vm.stopPrank();
    }

    function test_setChallengePeriod_revert_notOwner() public {
        vm.prank(user1);
        vm.expectRevert();
        exitManager.setChallengePeriod(1 days);
    }

    // ── F13: 附署金鑰輪換不得摧毀歷史證據 ───────

    /// @dev 輪換後，仍須能以**舊金鑰**的附署挑戰 exit
    ///      否則 Gateway 一輪換金鑰，使用者即可帶著未結算圈存全額取回
    function test_F13_rotatedSigner_oldAttestationStillChallengeable() public {
        // 以當前（舊）金鑰簽發附署
        X402Types.LockAuthorization memory auth = _makeAuthFor(user1, keccak256("pre-rotate"), 400e6);
        bytes memory uSig = _signLockAuth(user1Pk, auth);
        bytes memory oldGwSig = _signLockAuth(gatewayPk, auth);

        // 輪換至新金鑰
        (address newSigner, ) = makeAddrAndKey("newAttestationSigner");
        vm.prank(owner);
        exitManager.setGatewayAttestationSigner(newSigner);

        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _wrap(auth, uSig, oldGwSig);

        // 舊金鑰的附署仍然有效
        vm.prank(gateway);
        exitManager.challenge(user1, auths, uSigs, gSigs);

        assertEq(exitManager.getExit(user1).claimable, DEPOSIT - 400e6);
    }

    /// @dev 撤銷舊金鑰後，其附署即失效（輪換 SOP 的最後一步）
    function test_F13_revokedSigner_attestationRejected() public {
        X402Types.LockAuthorization memory auth = _makeAuthFor(user1, keccak256("revoked"), 400e6);
        bytes memory uSig = _signLockAuth(user1Pk, auth);
        bytes memory oldGwSig = _signLockAuth(gatewayPk, auth);

        (address newSigner, ) = makeAddrAndKey("newAttestationSigner2");
        vm.startPrank(owner);
        exitManager.setGatewayAttestationSigner(newSigner);
        exitManager.revokeAttestationSigner(gateway);
        vm.stopPrank();

        assertFalse(exitManager.isValidAttestationSigner(gateway));

        vm.prank(user1);
        exitManager.requestExit(DEPOSIT);

        (X402Types.LockAuthorization[] memory auths, bytes[] memory uSigs, bytes[] memory gSigs) =
            _wrap(auth, uSig, oldGwSig);

        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(ExitManager.Exit__InvalidGatewaySignature.selector, auth.macaroonId)
        );
        exitManager.challenge(user1, auths, uSigs, gSigs);
    }

    /// @dev 不得撤銷使用中的金鑰（誤操作會使新憑證也無法挑戰）
    function test_F13_cannotRevokeActiveSigner() public {
        vm.prank(owner);
        vm.expectRevert(ExitManager.Exit__CannotRevokeActiveSigner.selector);
        exitManager.revokeAttestationSigner(gateway);
    }

    // ── Helpers ─────────────────────────────────

    function _depositFor(address account, uint256 amount) internal {
        usdc.mint(account, amount);
        vm.startPrank(account);
        usdc.approve(address(vault), amount);
        vault.deposit(amount);
        vm.stopPrank();
    }

    function _makeAuthFor(address user, bytes32 macId, uint256 maxCap)
        internal view returns (X402Types.LockAuthorization memory)
    {
        return X402Types.LockAuthorization({
            user: user,
            provider: provider1,
            macaroonId: macId,
            maxCap: maxCap,
            chainId: block.chainid,
            expiresAt: block.timestamp + 3600,
            nonce: uint256(macId)
        });
    }

    function _wrap(X402Types.LockAuthorization memory auth, bytes memory uSig, bytes memory gSig)
        internal pure
        returns (X402Types.LockAuthorization[] memory, bytes[] memory, bytes[] memory)
    {
        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = auth;
        bytes[] memory uSigs = new bytes[](1);
        uSigs[0] = uSig;
        bytes[] memory gSigs = new bytes[](1);
        gSigs[0] = gSig;
        return (auths, uSigs, gSigs);
    }

    function _buildChallenge(bytes32 macId, uint256 maxCap)
        internal view
        returns (X402Types.LockAuthorization[] memory, bytes[] memory, bytes[] memory)
    {
        X402Types.LockAuthorization memory auth = _makeAuthFor(user1, macId, maxCap);
        return _wrap(auth, _signLockAuth(user1Pk, auth), _signLockAuth(gatewayPk, auth));
    }

    function _openDisputeAgainst(address provider, bytes32 macId, uint256 amount) internal {
        X402Types.LockAuthorization memory auth = X402Types.LockAuthorization({
            user: user1,
            provider: provider,
            macaroonId: macId,
            maxCap: amount,
            chainId: block.chainid,
            expiresAt: block.timestamp + 3600,
            nonce: uint256(macId)
        });
        vm.prank(user1);
        dispute.openDispute(
            auth,
            _signLockAuth(user1Pk, auth),
            _signLockAuth(gatewayPk, auth),
            IDispute.DisputeReason.SERVICE_NOT_DELIVERED,
            amount,
            keccak256("evidence")
        );
    }
}
