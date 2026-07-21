// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IExitManager} from "./interface/IExitManager.sol";
import {IVault} from "./interface/IVault.sol";
import {IDispute} from "./interface/IDispute.sol";
import {X402Types} from "./lib/X402Types.sol";

/**
 * @title ExitManager
 * @dev 免信任出口協議實作（設計文件 §14）
 * @notice 託管熱路徑換取微支付 UX，本合約則是那份信任的**退款機制**：
 *         只要「錢隨時拿得回來」在鏈上成立，中間過程的託管就從
 *         「資金風險」降級為「服務可用性風險」。
 *
 *         EXIT_WINDOW = MAX_MACAROON_TTL + CHALLENGE_PERIOD
 *         挑戰期涵蓋所有可能仍有效的 Macaroon，確保 Gateway 有足夠時間
 *         就任何未結算圈存提出挑戰。
 */
contract ExitManager is IExitManager, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuard {

    // ── Custom Errors ──────────────────────────
    error Exit__ZeroAddress();
    error Exit__ZeroAmount();
    error Exit__ExitAlreadyActive(address account);
    error Exit__NoActiveExit(address account);
    error Exit__ChallengePeriodNotPassed(uint256 claimableAt);
    error Exit__ChallengePeriodEnded(uint256 claimableAt);
    error Exit__ArrayLengthMismatch();
    error Exit__NotAuthUser(address authUser, address account);
    error Exit__AuthExpiredBeforeRequest(uint256 expiresAt, uint256 requestedAt);
    error Exit__InvalidUserSignature(bytes32 macaroonId);
    error Exit__InvalidGatewaySignature(bytes32 macaroonId);
    error Exit__NothingToClaim(address account);
    error Exit__ProviderHasActiveDisputes(address account, uint256 count);
    error Exit__InvalidChallengePeriod(uint256 period);
    error Exit__CannotRevokeActiveSigner();

    // ── Constants ──────────────────────────────

    /// @notice 挑戰期下界。低於此值 Gateway 挑戰服務可用性要求過高，風險轉嫁給使用者以外的一方。
    uint256 public constant MIN_CHALLENGE_PERIOD = 12 hours;
    /// @notice 挑戰期上界。過長則逃生梯形同虛設。
    uint256 public constant MAX_CHALLENGE_PERIOD = 7 days;

    // ── Storage ────────────────────────────────
    IVault private _vault;
    IDispute private _dispute;
    address private _gatewayAttestationSigner;
    uint256 private _challengePeriod;
    uint256 private _exitIdCounter;

    mapping(address => ExitRequest) private _exits;
    /// @dev exitId → macaroonId → 已挑戰。以 exitId 隔離命名空間，
    ///      使同一 macaroonId 在不同輪 exit 中可各自計一次。
    mapping(uint256 => mapping(bytes32 => bool)) private _challenged;

    // F13 修復：有效附署金鑰**集合**（非單一地址）
    //
    // 若只認當前金鑰，一旦輪換，Gateway 將無法以舊金鑰附署的 LockAuthorization
    // 挑戰 exit —— 使用者可帶著未結算的圈存全額取回，損失轉嫁給供應商與平台。
    // 與 Dispute 合約採同一機制與同一輪換 SOP。
    mapping(address => bool) private _validAttestationSigners;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address vault_,
        address dispute_,
        address gatewayAttestationSigner_,
        uint256 challengePeriod_,
        address owner_
    ) external initializer {
        if (vault_ == address(0) || dispute_ == address(0) || owner_ == address(0)) {
            revert Exit__ZeroAddress();
        }
        if (gatewayAttestationSigner_ == address(0)) revert Exit__ZeroAddress();
        if (challengePeriod_ < MIN_CHALLENGE_PERIOD || challengePeriod_ > MAX_CHALLENGE_PERIOD) {
            revert Exit__InvalidChallengePeriod(challengePeriod_);
        }

        __Ownable_init(owner_);

        _vault = IVault(vault_);
        _dispute = IDispute(dispute_);
        _gatewayAttestationSigner = gatewayAttestationSigner_;
        _validAttestationSigners[gatewayAttestationSigner_] = true;
        _challengePeriod = challengePeriod_;
    }

    // ── Write Functions ────────────────────────

    /// @notice 發起 Exit
    /// @dev 刻意不凍結餘額：等待期間正常出金照常可用，exit 只是逃生梯。
    function requestExit(uint256 amount) external {
        if (amount == 0) revert Exit__ZeroAmount();

        ExitRequest storage existing = _exits[msg.sender];
        if (existing.status == ExitStatus.ACTIVE) {
            revert Exit__ExitAlreadyActive(msg.sender);
        }

        uint256 exitId = ++_exitIdCounter;
        uint256 claimableAt = block.timestamp + _exitWindow();

        _exits[msg.sender] = ExitRequest({
            exitId: exitId,
            amount: amount,
            claimable: amount,
            requestedAt: block.timestamp,
            claimableAt: claimableAt,
            status: ExitStatus.ACTIVE
        });

        emit ExitRequested(msg.sender, exitId, amount, claimableAt);
    }

    /// @notice 挑戰 Exit — 出示未結算的圈存承諾
    /// @dev 任何人可呼叫。挑戰的正當性完全由密碼學保證：
    ///      必須附使用者**本人**簽名的 LockAuthorization，無法偽造。
    function challenge(
        address account,
        X402Types.LockAuthorization[] calldata auths,
        bytes[] calldata userSigs,
        bytes[] calldata gatewaySigs
    ) external {
        if (auths.length != userSigs.length || auths.length != gatewaySigs.length) {
            revert Exit__ArrayLengthMismatch();
        }

        ExitRequest storage exitReq = _exits[account];
        if (exitReq.status != ExitStatus.ACTIVE) revert Exit__NoActiveExit(account);
        // 挑戰必須在可領取前提出
        if (block.timestamp >= exitReq.claimableAt) {
            revert Exit__ChallengePeriodEnded(exitReq.claimableAt);
        }

        uint256 challengedAmount = _accumulateChallenges(account, exitReq, auths, userSigs, gatewaySigs);

        // 保守扣減，下限 0
        uint256 claimable = exitReq.claimable;
        exitReq.claimable = challengedAmount >= claimable ? 0 : claimable - challengedAmount;

        emit ExitChallenged(account, exitReq.exitId, challengedAmount, exitReq.claimable, msg.sender);
    }

    /// @notice 取消進行中的 Exit（僅本人）
    function cancelExit() external {
        ExitRequest storage exitReq = _exits[msg.sender];
        if (exitReq.status != ExitStatus.ACTIVE) revert Exit__NoActiveExit(msg.sender);

        exitReq.status = ExitStatus.CANCELLED;
        emit ExitCancelled(msg.sender, exitReq.exitId);
    }

    /// @notice 挑戰期滿後領取 — 繞過 Gateway 的 withdrawSigner
    function finalizeExit() external nonReentrant {
        ExitRequest storage exitReq = _exits[msg.sender];
        if (exitReq.status != ExitStatus.ACTIVE) revert Exit__NoActiveExit(msg.sender);
        if (block.timestamp < exitReq.claimableAt) {
            revert Exit__ChallengePeriodNotPassed(exitReq.claimableAt);
        }

        // 供應商不得帶著進行中的爭議退出（與 Registry 解質押互鎖同一原則）。
        // 非供應商帳戶此值恆為 0，不受影響。
        uint256 activeDisputes = _dispute.getProviderActiveDisputeCount(msg.sender);
        if (activeDisputes != 0) {
            revert Exit__ProviderHasActiveDisputes(msg.sender, activeDisputes);
        }

        uint256 vaultBalance = _vault.getUserBalance(msg.sender);
        uint256 payout = exitReq.claimable < vaultBalance ? exitReq.claimable : vaultBalance;
        if (payout == 0) revert Exit__NothingToClaim(msg.sender);

        // checks-effects-interactions
        exitReq.status = ExitStatus.FINALIZED;
        exitReq.claimable = 0;

        _vault.executeExit(msg.sender, payout);

        emit ExitFinalized(msg.sender, exitReq.exitId, payout);
    }

    // ── Admin ──────────────────────────────────

    /// @notice 調整挑戰期
    /// @dev 僅影響**新發起**的 exit；進行中的 exit 其 claimableAt 已固定，
    ///      不受設定變更影響 —— 否則 owner 可藉調長挑戰期無限延後既有逃生梯。
    function setChallengePeriod(uint256 periodInSeconds) external onlyOwner {
        if (periodInSeconds < MIN_CHALLENGE_PERIOD || periodInSeconds > MAX_CHALLENGE_PERIOD) {
            revert Exit__InvalidChallengePeriod(periodInSeconds);
        }
        uint256 oldPeriod = _challengePeriod;
        _challengePeriod = periodInSeconds;
        emit ChallengePeriodUpdated(oldPeriod, periodInSeconds);
    }

    /// @notice 設定當前 Gateway 附署簽名者（需與 Dispute 合約保持一致）
    /// @dev F13: 舊金鑰仍保持有效，否則輪換後 Gateway 無法以舊附署挑戰 exit。
    function setGatewayAttestationSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert Exit__ZeroAddress();
        address oldSigner = _gatewayAttestationSigner;
        _gatewayAttestationSigner = signer;
        _validAttestationSigners[signer] = true;
        emit GatewayAttestationSignerUpdated(oldSigner, signer);
    }

    /// @notice 撤銷已輪換的舊附署金鑰
    /// @dev ⚠️ 撤銷後無法再以該金鑰的附署挑戰 exit。
    ///      務必等舊金鑰簽發的憑證全數逾 EXIT_WINDOW 後才執行。
    function revokeAttestationSigner(address signer) external onlyOwner {
        if (signer == _gatewayAttestationSigner) revert Exit__CannotRevokeActiveSigner();
        _validAttestationSigners[signer] = false;
        emit AttestationSignerRevoked(signer);
    }

    function isValidAttestationSigner(address signer) external view returns (bool) {
        return _validAttestationSigners[signer];
    }

    // ── View Functions ─────────────────────────

    function getExit(address account) external view returns (ExitRequest memory) {
        return _exits[account];
    }

    function isChallenged(uint256 exitId, bytes32 macaroonId) external view returns (bool) {
        return _challenged[exitId][macaroonId];
    }

    function getExitWindow() external view returns (uint256) {
        return _exitWindow();
    }

    function getChallengePeriod() external view returns (uint256) {
        return _challengePeriod;
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    function getGatewayAttestationSigner() external view returns (address) {
        return _gatewayAttestationSigner;
    }

    // ── Internal ───────────────────────────────

    /// @dev EXIT_WINDOW = Macaroon 最大存續期 + 挑戰期
    ///      前者確保發起當下仍可能有效的 Macaroon 全數涵蓋，
    ///      後者是 Gateway 挑戰服務的作業時間。
    function _exitWindow() private view returns (uint256) {
        return _vault.MAX_MACAROON_TTL() + _challengePeriod;
    }

    /// @dev 逐筆驗證挑戰並累加金額（拆出以避免 stack too deep）
    function _accumulateChallenges(
        address account,
        ExitRequest storage exitReq,
        X402Types.LockAuthorization[] calldata auths,
        bytes[] calldata userSigs,
        bytes[] calldata gatewaySigs
    ) private returns (uint256 total) {
        uint256 exitId = exitReq.exitId;
        uint256 requestedAt = exitReq.requestedAt;
        address vaultAddr = address(_vault);

        for (uint256 i; i < auths.length; ++i) {
            X402Types.LockAuthorization calldata auth = auths[i];

            if (auth.user != account) revert Exit__NotAuthUser(auth.user, account);
            // 發起 exit 時已過期的圈存不能用來挑戰 —— 那筆資金早已退回使用者
            if (auth.expiresAt <= requestedAt) {
                revert Exit__AuthExpiredBeforeRequest(auth.expiresAt, requestedAt);
            }

            bytes32 digest = X402Types.lockAuthorizationDigest(auth, vaultAddr);
            if (ECDSA.recover(digest, userSigs[i]) != account) {
                revert Exit__InvalidUserSignature(auth.macaroonId);
            }
            // F13: 接受任一目前有效的附署金鑰（含已輪換但未撤銷的舊金鑰）
            if (!_validAttestationSigners[ECDSA.recover(digest, gatewaySigs[i])]) {
                revert Exit__InvalidGatewaySignature(auth.macaroonId);
            }

            // 冪等：同一 macaroonId 於同一筆 exit 只計一次
            if (_challenged[exitId][auth.macaroonId]) continue;
            _challenged[exitId][auth.macaroonId] = true;

            total += auth.maxCap;
        }
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
