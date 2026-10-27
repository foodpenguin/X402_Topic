// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {IExitManager} from "./interface/IExitManager.sol";
import {IVault} from "./interface/IVault.sol";
import {X402Types} from "./lib/X402Types.sol";

/**
 * @title ExitManager
 * @dev 鏈上退出路徑（規格 v3 §3）
 * @notice 使用者與供應商在 Gateway 不配合或不可用時取回資金的方式。
 *
 *   EXIT_WINDOW = MAX_MACAROON_TTL + challengePeriod，且 challengePeriod > SETTLEMENT_GRACE + SELF_SETTLE_WINDOW。
 *
 *   發起 Exit 之前簽發的憑證，其結算期限（expiresAt + 4h）必然早於 claimableAt，
 *   因此應付款可由 Gateway 或供應商在可領取前送鏈結算。
 *   挑戰（出示使用者簽名＋Gateway 附署的 LockAuthorization）用於發起 Exit 之後仍有效的圈存：
 *   每一筆記下上限與結算期限，計入「仍有效的被挑戰上限總和」（outstanding）。被挑戰的圈存之後上鏈結算
 *   （餘額已扣款）或過了結算期限（債務消滅）時，任何人可呼叫 releaseChallenges 把它自 outstanding 移除。
 *   finalizeExit 付 min(申報額, 可用餘額 − outstanding)（飽和減法）：挑戰不另外扣減申報額，
 *   已結算的挑戰不會被重複扣除（FIX_PLAN C-1、C-2）。
 *
 *   Exit 與逐筆結算都不受 Vault pause 影響（D16）。
 *   附署者集合由 Vault 統一管理（F17）。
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
    error Exit__WrongChain(uint256 chainId);
    /// @dev 該圈存的結算期限早於可領取時間：到時必然已結算（已自餘額扣款）或已消滅，不需要也不得用來挑戰
    error Exit__DebtResolvesBeforeClaim(bytes32 macaroonId, uint256 settleDeadline, uint256 claimableAt);
    error Exit__InvalidUserSignature(bytes32 macaroonId);
    error Exit__InvalidGatewaySignature(bytes32 macaroonId);
    error Exit__NothingToClaim(address account);
    error Exit__InvalidChallengePeriod(uint256 period);
    error Exit__AmountExceedsBalance(uint256 amount, uint256 available);
    error Exit__TooManyItems(uint256 count);

    // ── Constants ──────────────────────────────

    /// @notice 挑戰期下界
    uint256 public constant MIN_CHALLENGE_PERIOD = 12 hours;
    /// @notice 挑戰期上界。過長則退出路徑形同虛設。
    uint256 public constant MAX_CHALLENGE_PERIOD = 7 days;
    /// @notice releaseChallenges 每次最多處理的筆數（避免單筆交易超過 gas 上限）
    uint256 public constant MAX_RELEASE_ITEMS = 500;

    // ── Storage ────────────────────────────────
    // 注意: UUPS 升級時不得刪除或重排；新增變數一律附加於最後。
    // slot 1、2、7 為 v2 遺留欄位（爭議互鎖改為 Vault 保留額；附署者集合移至 Vault），保留佔位。
    IVault private _vault;
    address private __deprecated_dispute;
    address private __deprecated_gatewayAttestationSigner;
    uint256 private _challengePeriod;
    uint256 private _exitIdCounter;

    mapping(address => ExitRequest) private _exits;
    /// @dev exitId → macaroonId → 已挑戰。以 exitId 隔離命名空間，
    ///      使同一 macaroonId 在不同輪 exit 中可各自計一次。
    mapping(uint256 => mapping(bytes32 => bool)) private _challenged;

    mapping(address => bool) private __deprecated_validAttestationSigners;

    /// @dev exitId → 曾被挑戰的圈存上限總和（歷史紀錄；不再參與計算，見 _outstandingChallenged）
    mapping(uint256 => uint256) private _challengedTotal;

    // ── 以下為 FIX_PLAN C-1／C-2 附加的狀態（只附加在既有變數之後）──
    /// @dev exitId → macaroonId → 被挑戰的上限與結算期限；cap 為 0 代表沒有挑戰或已釋放
    mapping(uint256 => mapping(bytes32 => ChallengeInfo)) private _challengeInfo;
    /// @dev exitId → 仍有效的被挑戰上限總和：領取時自當下可用餘額扣除
    mapping(uint256 => uint256) private _outstandingChallenged;
    /// @dev exitId → 被挑戰的 macaroonId（依挑戰順序；釋放後仍保留，供查詢）
    mapping(uint256 => bytes32[]) private _challengedIds;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address vault_, uint256 challengePeriod_, address owner_) external initializer {
        if (vault_ == address(0) || owner_ == address(0)) revert Exit__ZeroAddress();

        __Ownable_init(owner_);

        _vault = IVault(vault_);
        _checkChallengePeriod(challengePeriod_);
        _challengePeriod = challengePeriod_;
    }

    // ── Write Functions ────────────────────────

    /// @notice 發起 Exit
    /// @dev 刻意不凍結餘額：等待期間正常出金照常可用。
    ///      申報金額不得超過當下可用餘額：否則挑戰扣減的是一個任意大的數字，形同無效。
    function requestExit(uint256 amount) external {
        if (amount == 0) revert Exit__ZeroAmount();
        uint256 available = _vault.getAvailableBalance(msg.sender);
        if (amount > available) revert Exit__AmountExceedsBalance(amount, available);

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

    /// @notice 挑戰 Exit — 出示尚未結清的圈存授權
    /// @dev 任何人可呼叫。每筆必須：使用者本人簽名、有效附署，且其結算期限不早於本次 Exit 的可領取時間
    ///      （也就是領取當下這筆債務仍可能未結算）；任一筆不符即 revert（挑戰者需先逐筆模擬）。
    ///      結算期限早於可領取時間的圈存不需要挑戰：到領取時它不是已上鏈扣款，就是債務已消滅。
    ///      已在鏈上結算的項目直接略過（債務已扣款）：避免模擬後才被結算的單筆讓整批挑戰失敗。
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
        if (block.timestamp >= exitReq.claimableAt) {
            revert Exit__ChallengePeriodEnded(exitReq.claimableAt);
        }

        uint256 exitId = exitReq.exitId;
        uint256 challengedAmount = _accumulateChallenges(account, exitReq, auths, userSigs, gatewaySigs);
        _challengedTotal[exitId] += challengedAmount;
        _outstandingChallenged[exitId] += challengedAmount;
        _refreshClaimable(exitReq);

        emit ExitChallenged(account, exitId, challengedAmount, exitReq.claimable, msg.sender);
    }

    /// @notice 釋放已結算或已過結算期限的挑戰（任何人可呼叫）
    /// @dev 已結算：債務已自餘額扣款，不必再保留；已過結算期限：債務消滅。仍可能結算者略過（不 revert）。
    /// @return released 這次自 outstanding 移除的金額
    function releaseChallenges(address account, bytes32[] calldata macaroonIds) external nonReentrant returns (uint256 released) {
        return _release(account, macaroonIds);
    }

    /// @notice 先釋放已結算或已過期的挑戰，再領取（一筆交易完成）
    function finalizeExitWithRelease(bytes32[] calldata macaroonIds) external nonReentrant {
        _release(msg.sender, macaroonIds);
        _finalize(msg.sender);
    }

    /// @notice 取消進行中的 Exit（僅本人）
    function cancelExit() external {
        ExitRequest storage exitReq = _exits[msg.sender];
        if (exitReq.status != ExitStatus.ACTIVE) revert Exit__NoActiveExit(msg.sender);

        exitReq.status = ExitStatus.CANCELLED;
        emit ExitCancelled(msg.sender, exitReq.exitId);
    }

    /// @notice 挑戰期滿後領取 — 不需要 Gateway 的出金簽名
    /// @dev 付 min(申報額, Vault 可用餘額 − 仍有效的被挑戰上限總和)，飽和減法（被挑戰的上限可能大於當下餘額）。
    ///      可用餘額已扣除爭議保留額，因此供應商有進行中爭議時只被保留爭議金額，其餘仍可退出（F18-3）。
    ///      仍有效的挑戰自「當下餘額」扣除：能被挑戰的圈存，其結算期限都不早於可領取時間，
    ///      領取當下債務仍可能未結算，上限必須留在 Vault。留下的部分之後可再次出金或 Exit 取回。
    ///      已結算或已過期的挑戰請先以 releaseChallenges 釋放（或改用 finalizeExitWithRelease），否則仍被保留。
    function finalizeExit() external nonReentrant {
        _finalize(msg.sender);
    }

    // ── Admin ──────────────────────────────────

    /// @notice 調整挑戰期
    /// @dev 僅影響**新發起**的 exit；進行中的 exit 其 claimableAt 已固定。
    function setChallengePeriod(uint256 periodInSeconds) external onlyOwner {
        _checkChallengePeriod(periodInSeconds);
        uint256 oldPeriod = _challengePeriod;
        _challengePeriod = periodInSeconds;
        emit ChallengePeriodUpdated(oldPeriod, periodInSeconds);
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

    function getChallengedTotal(uint256 exitId) external view returns (uint256) {
        return _challengedTotal[exitId];
    }

    function getOutstandingChallenged(uint256 exitId) external view returns (uint256) {
        return _outstandingChallenged[exitId];
    }

    function getChallengeInfo(uint256 exitId, bytes32 macaroonId) external view returns (ChallengeInfo memory) {
        return _challengeInfo[exitId][macaroonId];
    }

    function getChallengedIds(uint256 exitId) external view returns (bytes32[] memory) {
        return _challengedIds[exitId];
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    // ── Internal ───────────────────────────────

    function _finalize(address account) private {
        ExitRequest storage exitReq = _exits[account];
        if (exitReq.status != ExitStatus.ACTIVE) revert Exit__NoActiveExit(account);
        if (block.timestamp < exitReq.claimableAt) {
            revert Exit__ChallengePeriodNotPassed(exitReq.claimableAt);
        }

        uint256 available = _vault.getAvailableBalance(account);
        uint256 outstanding = _outstandingChallenged[exitReq.exitId];
        uint256 free = available > outstanding ? available - outstanding : 0;
        uint256 payout = exitReq.amount < free ? exitReq.amount : free;
        if (payout == 0) revert Exit__NothingToClaim(account);

        // checks-effects-interactions
        exitReq.status = ExitStatus.FINALIZED;
        exitReq.claimable = 0;

        _vault.executeExit(account, payout);

        emit ExitFinalized(account, exitReq.exitId, payout);
    }

    function _release(address account, bytes32[] calldata macaroonIds) private returns (uint256 released) {
        if (macaroonIds.length > MAX_RELEASE_ITEMS) revert Exit__TooManyItems(macaroonIds.length);
        ExitRequest storage exitReq = _exits[account];
        if (exitReq.status != ExitStatus.ACTIVE) revert Exit__NoActiveExit(account);
        uint256 exitId = exitReq.exitId;
        IVault vault = _vault;

        for (uint256 i; i < macaroonIds.length; ++i) {
            bytes32 macaroonId = macaroonIds[i];
            ChallengeInfo storage info = _challengeInfo[exitId][macaroonId];
            uint256 cap = info.cap;
            if (cap == 0) continue; // 沒有挑戰或已釋放
            // 仍可能結算的圈存不能釋放：上限必須留在 Vault
            if (block.timestamp <= info.settleDeadline && !vault.isSettled(macaroonId)) continue;
            info.cap = 0;
            _outstandingChallenged[exitId] -= cap;
            released += cap;
            emit ChallengeReleased(account, exitId, macaroonId, cap);
        }
        if (released != 0) _refreshClaimable(exitReq);
    }

    /// @dev 顯示用：申報額扣除仍有效的挑戰（下限 0）。實際放款另受當下可用餘額限制
    function _refreshClaimable(ExitRequest storage exitReq) private {
        uint256 outstanding = _outstandingChallenged[exitReq.exitId];
        exitReq.claimable = outstanding >= exitReq.amount ? 0 : exitReq.amount - outstanding;
    }

    /// @dev EXIT_WINDOW = 憑證最大存續期 + 挑戰期
    function _exitWindow() private view returns (uint256) {
        return _vault.MAX_MACAROON_TTL() + _challengePeriod;
    }

    /// @dev 挑戰期必須大於結算總期限（F19）：發起 Exit 前簽發的憑證最晚在
    ///      requestedAt + TTL + GRACE + SELF_WINDOW 前上鏈，必須早於 claimableAt = requestedAt + TTL + challengePeriod。
    function _checkChallengePeriod(uint256 period) private view {
        uint256 settleSpan = _vault.SETTLEMENT_GRACE() + _vault.SELF_SETTLE_WINDOW();
        if (period < MIN_CHALLENGE_PERIOD || period > MAX_CHALLENGE_PERIOD || period <= settleSpan) {
            revert Exit__InvalidChallengePeriod(period);
        }
    }

    /// @dev 逐筆驗證挑戰並累加金額
    function _accumulateChallenges(
        address account,
        ExitRequest storage exitReq,
        X402Types.LockAuthorization[] calldata auths,
        bytes[] calldata userSigs,
        bytes[] calldata gatewaySigs
    ) private returns (uint256 total) {
        uint256 exitId = exitReq.exitId;
        uint256 claimableAt = exitReq.claimableAt;

        for (uint256 i; i < auths.length; ++i) {
            bytes32 macaroonId = auths[i].macaroonId;
            // 已結算者債務已扣款：略過，不 revert
            if (_vault.isSettled(macaroonId)) continue;

            uint256 settleDeadline = _validateChallenge(account, claimableAt, auths[i], userSigs[i], gatewaySigs[i]);
            total += _recordChallenge(account, exitId, macaroonId, auths[i].maxCap, settleDeadline);
        }
    }

    /// @dev 記下一筆挑戰；同一 macaroonId 於同一筆 exit 只計一次（冪等）。回傳計入的上限
    function _recordChallenge(address account, uint256 exitId, bytes32 macaroonId, uint256 cap, uint256 settleDeadline)
        private
        returns (uint256)
    {
        if (_challenged[exitId][macaroonId]) return 0;
        _challenged[exitId][macaroonId] = true;
        if (cap == 0) return 0; // 上限為 0 的圈存不構成債務
        // expiresAt ≤ uint64.max 的授權 Vault 仍可結算，但加上結算期限後可能超過 uint64：截到上限（實質上永不過期，
        // 只能在結算後釋放），不可直接轉型——轉型會繞回過去的時間，讓仍可能結算的債務被立即釋放
        uint64 deadline = settleDeadline > type(uint64).max ? type(uint64).max : uint64(settleDeadline);
        _challengeInfo[exitId][macaroonId] = ChallengeInfo({cap: cap, settleDeadline: deadline});
        _challengedIds[exitId].push(macaroonId);
        emit ExitChallengeRecorded(account, exitId, macaroonId, cap, deadline);
        return cap;
    }

    function _validateChallenge(
        address account,
        uint256 claimableAt,
        X402Types.LockAuthorization calldata auth,
        bytes calldata userSig,
        bytes calldata gatewaySig
    ) private view returns (uint256 settleDeadline) {
        IVault vault = _vault;
        bytes32 macaroonId = auth.macaroonId;

        if (auth.user != account) revert Exit__NotAuthUser(auth.user, account);
        if (auth.chainId != block.chainid) revert Exit__WrongChain(auth.chainId);
        // 只有「到可領取時仍可能未結算」的圈存才構成需要保留的債務。
        // 結算期限早於 claimableAt 者，領取時不是已上鏈扣款就是已消滅；用它挑戰只會多扣使用者。
        // （expiresAt 超過 uint64 的授權在 Vault 永遠無法結算，不構成債務。）
        if (auth.expiresAt > type(uint64).max) revert Exit__DebtResolvesBeforeClaim(macaroonId, 0, claimableAt);
        settleDeadline = auth.expiresAt + vault.SETTLEMENT_GRACE() + vault.SELF_SETTLE_WINDOW();
        if (settleDeadline < claimableAt) revert Exit__DebtResolvesBeforeClaim(macaroonId, settleDeadline, claimableAt);

        bytes32 digest = X402Types.lockAuthorizationDigest(auth, address(vault));
        if (ECDSA.recover(digest, userSig) != account) revert Exit__InvalidUserSignature(macaroonId);
        if (!vault.isValidAttestationSigner(ECDSA.recover(digest, gatewaySig))) {
            revert Exit__InvalidGatewaySignature(macaroonId);
        }
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
