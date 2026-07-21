// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

import {ISolver} from "./interface/ISolver.sol";
import {ICrossChainSettlement} from "./interface/ICrossChainSettlement.sol";

/**
 * @title Solver
 * @dev 官方 Solver 白名單管理與跨鏈墊付執行
 * @notice 管理授權 Solver 的流動性、執行跨鏈墊付（呼叫 ICrossChainSettlement），
 *         並在 CCTP 報銷完成後歸還 Solver 本金。
 */
contract Solver is ISolver, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    // ── Custom Errors ──────────────────────────
    error Solver__ZeroAddress();
    error Solver__ZeroAmount();
    error Solver__NotAuthorized(address solver);
    error Solver__AlreadyAuthorized(address solver);
    error Solver__InsufficientLiquidity(uint256 available, uint256 required);
    error Solver__IntentAlreadyFulfilled(bytes32 intentId);
    error Solver__IntentNotFulfilled(bytes32 intentId);
    error Solver__InvalidFeeRate(uint256 bps);
    error Solver__FeeExceedsGross(uint256 totalFees, uint256 gross);
    // F9 修復
    error Solver__NotReimbursementReporter(address caller);
    error Solver__IntentAlreadyReimbursed(bytes32 intentId);
    error Solver__ReimbursementAmountMismatch(uint256 provided, uint256 due);

    // ── Constants ──────────────────────────────
    uint256 private constant MAX_FEE_BPS = 1_000; // 10%
    uint256 private constant BPS_DENOMINATOR = 10_000;

    // ── Storage ────────────────────────────────
    IERC20 private _usdc;
    ICrossChainSettlement private _crossChainSettlement;
    uint256 private _feeRateBps;

    mapping(address => SolverInfo) private _solvers;
    EnumerableSet.AddressSet private _authorizedSolverSet;
    mapping(bytes32 => bool) private _fulfilledIntents;
    mapping(uint32 => uint256) private _minConfirmations;

    // ── 額外追蹤：intent → solver (報銷時驗證用)
    mapping(bytes32 => address) private _intentSolver;

    // ── F9 修復：報銷授權、冪等與金額上限 ────────
    // 注意: UUPS 升級，新增儲存必須 append 於此之後
    //
    // 報銷見證者：confirmReimbursement 是對「CCTP receiveMessage 已在鏈上完成」的見證，
    // 屬於受信任的預言機角色，必須由指定地址擔任（Indexer / Solver Bot）。
    address private _reimbursementReporter;
    // 每筆 intent 的應報銷金額（fulfillIntent 時鎖定，報銷時必須完全相符）
    mapping(bytes32 => uint256) private _intentReimbursementDue;
    // 冪等：已完成報銷的 intent
    mapping(bytes32 => bool) private _reimbursedIntents;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address usdc_,
        address crossChainSettlement_,
        uint256 feeRateBps_,
        address owner_
    ) external initializer {
        if (usdc_ == address(0) || crossChainSettlement_ == address(0) || owner_ == address(0))
            revert Solver__ZeroAddress();
        if (feeRateBps_ > MAX_FEE_BPS) revert Solver__InvalidFeeRate(feeRateBps_);

        __Ownable_init(owner_);

        _usdc = IERC20(usdc_);
        _crossChainSettlement = ICrossChainSettlement(crossChainSettlement_);
        _feeRateBps = feeRateBps_;
    }

    // ── Modifiers ──────────────────────────────

    modifier onlyAuthorizedSolver() {
        if (!_solvers[msg.sender].isAuthorized) revert Solver__NotAuthorized(msg.sender);
        _;
    }

    // ── Admin Functions ────────────────────────

    function addSolver(address solver) external onlyOwner {
        if (solver == address(0)) revert Solver__ZeroAddress();
        if (_solvers[solver].isAuthorized) revert Solver__AlreadyAuthorized(solver);

        _solvers[solver].isAuthorized = true;
        _solvers[solver].addedAt = block.timestamp;
        _authorizedSolverSet.add(solver);

        emit SolverAdded(solver, msg.sender);
    }

    function removeSolver(address solver) external onlyOwner {
        if (!_solvers[solver].isAuthorized) revert Solver__NotAuthorized(solver);
        // 移除白名單但保留歷史數據（pendingReimbursement 等），在途墊付不受影響
        _solvers[solver].isAuthorized = false;
        _authorizedSolverSet.remove(solver);

        emit SolverRemoved(solver, msg.sender);
    }

    function setFeeRate(uint256 feeBps) external onlyOwner {
        if (feeBps > MAX_FEE_BPS) revert Solver__InvalidFeeRate(feeBps);
        _feeRateBps = feeBps;
    }

    function setMinConfirmations(uint32 sourceDomain, uint256 minConfirmations) external onlyOwner {
        _minConfirmations[sourceDomain] = minConfirmations;
    }

    function setCrossChainSettlement(address crossChainSettlement_) external onlyOwner {
        if (crossChainSettlement_ == address(0)) revert Solver__ZeroAddress();
        _crossChainSettlement = ICrossChainSettlement(crossChainSettlement_);
    }

    /// @notice 設定報銷見證者（F9）
    /// @dev confirmReimbursement 是對「CCTP 已在目標鏈 mint USDC」的鏈下見證，
    ///      屬受信任的預言機角色，僅此地址可呼叫。實務上由 Indexer / Solver Bot 擔任。
    function setReimbursementReporter(address reporter) external onlyOwner {
        if (reporter == address(0)) revert Solver__ZeroAddress();
        address oldReporter = _reimbursementReporter;
        _reimbursementReporter = reporter;
        emit ReimbursementReporterUpdated(oldReporter, reporter);
    }

    // ── Solver Functions ───────────────────────

    /// @notice Solver 注入 USDC 流動性
    function depositLiquidity(uint256 amount) external onlyAuthorizedSolver nonReentrant {
        if (amount == 0) revert Solver__ZeroAmount();

        _usdc.safeTransferFrom(msg.sender, address(this), amount);

        SolverInfo storage info = _solvers[msg.sender];
        info.totalLiquidity += amount;
        info.availableLiquidity += amount;

        emit LiquidityDeposited(msg.sender, address(_usdc), amount);
    }

    /// @notice Solver 提取閒置流動性（不含 pendingReimbursement）
    function withdrawLiquidity(uint256 amount) external onlyAuthorizedSolver nonReentrant {
        if (amount == 0) revert Solver__ZeroAmount();

        SolverInfo storage info = _solvers[msg.sender];
        if (info.availableLiquidity < amount) {
            revert Solver__InsufficientLiquidity(info.availableLiquidity, amount);
        }

        info.availableLiquidity -= amount;
        info.totalLiquidity -= amount;
        _usdc.safeTransfer(msg.sender, amount);

        emit LiquidityWithdrawn(msg.sender, address(_usdc), amount);
    }

    /// @notice 執行跨鏈墊付 — 為使用者在目標鏈即時入帳
    function fulfillIntent(FulfillIntent calldata intent) external onlyAuthorizedSolver nonReentrant {
        if (_fulfilledIntents[intent.intentId]) {
            revert Solver__IntentAlreadyFulfilled(intent.intentId);
        }
        if (intent.user == address(0)) revert Solver__ZeroAddress();
        if (intent.grossAmount == 0) revert Solver__ZeroAmount();

        uint256 totalFees = intent.platformFee + intent.solverSpread;
        if (totalFees > intent.grossAmount) {
            revert Solver__FeeExceedsGross(totalFees, intent.grossAmount);
        }

        uint256 netAmount = intent.grossAmount - totalFees;

        // Solver 實際墊付並轉出的 USDC = netAmount + platformFee（見下方 safeTransfer）
        // F10 修復: 舊版只扣帳 netAmount，與實際轉出額相差 platformFee，
        //           每筆墊付都讓帳上流動性高於實際持有，長期累積可提走他人資金。
        uint256 outlay = netAmount + intent.platformFee;

        SolverInfo storage info = _solvers[msg.sender];
        if (info.availableLiquidity < outlay) {
            revert Solver__InsufficientLiquidity(info.availableLiquidity, outlay);
        }
        info.availableLiquidity -= outlay;
        info.totalFulfilled += intent.grossAmount;
        info.totalSpreadEarned += intent.solverSpread;
        // CCTP 將於目標鏈 mint grossAmount 回本合約
        info.pendingReimbursement += intent.grossAmount;

        // 標記 intent 已處理
        _fulfilledIntents[intent.intentId] = true;
        _intentSolver[intent.intentId] = msg.sender;
        // F9: 鎖定應報銷金額，confirmReimbursement 必須完全相符
        _intentReimbursementDue[intent.intentId] = intent.grossAmount;

        // 產生 CCTP message hash（用 intent 關鍵參數推導）
        bytes32 cctpMessageHash = keccak256(abi.encodePacked(
            intent.intentId, intent.sourceDomain, intent.cctpNonce
        ));

        // 透過 USDC approve + CrossChainSettlement 記帳
        // 注意：實際 USDC 已在本合約，creditUser 只是帳務記錄
        // 需要先轉 USDC 給 Vault 以維持帳務一致性
        _usdc.safeTransfer(address(_crossChainSettlement.getVault()), netAmount + intent.platformFee);

        // 呼叫 CrossChainSettlement 記帳
        _crossChainSettlement.solverDeposit(
            intent.intentId,
            msg.sender,
            intent.user,
            netAmount + intent.platformFee, // grossAmount 給 CrossChain = net + platformFee
            intent.platformFee,
            cctpMessageHash
        );

        emit SolverFulfilled(
            msg.sender,
            intent.intentId,
            intent.sourceDomain,
            intent.user,
            intent.grossAmount,
            netAmount,
            intent.platformFee,
            intent.solverSpread
        );
    }

    /// @notice CCTP 報銷完成，歸還 Solver 本金
    /// @dev 由指定的報銷見證者（Indexer / Solver Bot）在 CCTP receiveMessage
    ///      於目標鏈成功 mint USDC 至本合約後呼叫。
    ///
    ///      F9 修復 — 舊版此函式為嚴重漏洞:
    ///        1. 無存取控制 → 任何人可呼叫
    ///        2. 無冪等 → 同一 intentId 可無限重放
    ///        3. amount 由呼叫者自由指定且直接累加流動性
    ///        4. 不驗證 USDC 是否真的入帳
    ///        → 可憑空灌爆 availableLiquidity 後 withdrawLiquidity 提走真實 USDC
    ///
    ///      現行三重防護: 見證者授權 + intent 級冪等 + 金額必須等於 fulfillIntent 時鎖定的應報銷額
    function confirmReimbursement(
        bytes32 intentId,
        uint64 cctpNonce,
        uint256 amount
    ) external nonReentrant {
        if (msg.sender != _reimbursementReporter) {
            revert Solver__NotReimbursementReporter(msg.sender);
        }
        if (!_fulfilledIntents[intentId]) revert Solver__IntentNotFulfilled(intentId);
        if (_reimbursedIntents[intentId]) revert Solver__IntentAlreadyReimbursed(intentId);

        uint256 due = _intentReimbursementDue[intentId];
        if (amount != due) revert Solver__ReimbursementAmountMismatch(amount, due);

        // 冪等標記先行（checks-effects-interactions）
        _reimbursedIntents[intentId] = true;
        _intentReimbursementDue[intentId] = 0;

        address solver = _intentSolver[intentId];
        SolverInfo storage info = _solvers[solver];

        // due 於 fulfillIntent 時同額計入 pendingReimbursement，故此處必然不會底溢
        info.pendingReimbursement -= due;
        info.availableLiquidity += due;
        info.totalLiquidity += due;

        emit SolverReimbursed(solver, intentId, due, cctpNonce);
    }

    // ── View Functions ─────────────────────────

    function getSolverInfo(address solver) external view returns (SolverInfo memory) {
        return _solvers[solver];
    }

    function isAuthorizedSolver(address solver) external view returns (bool) {
        return _solvers[solver].isAuthorized;
    }

    /// @notice 分頁查詢授權 Solver
    function getAuthorizedSolvers(uint256 offset, uint256 limit)
        external view returns (address[] memory solvers, uint256 total)
    {
        total = _authorizedSolverSet.length();
        if (offset >= total || limit == 0) {
            return (new address[](0), total);
        }
        uint256 end = offset + limit;
        if (end > total) end = total;
        uint256 count = end - offset;

        solvers = new address[](count);
        for (uint256 i; i < count; ++i) {
            solvers[i] = _authorizedSolverSet.at(offset + i);
        }
    }

    function getFeeRate() external view returns (uint256 feeBps) {
        return _feeRateBps;
    }

    function getMinConfirmations(uint32 sourceDomain) external view returns (uint256) {
        return _minConfirmations[sourceDomain];
    }

    function isIntentFulfilled(bytes32 intentId) external view returns (bool) {
        return _fulfilledIntents[intentId];
    }

    function isIntentReimbursed(bytes32 intentId) external view returns (bool) {
        return _reimbursedIntents[intentId];
    }

    /// @notice 該 intent 尚待 CCTP 報銷的金額（已報銷則為 0）
    function getIntentReimbursementDue(bytes32 intentId) external view returns (uint256) {
        return _intentReimbursementDue[intentId];
    }

    function getReimbursementReporter() external view returns (address) {
        return _reimbursementReporter;
    }

    function getTotalAvailableLiquidity() external view returns (uint256) {
        uint256 total;
        uint256 len = _authorizedSolverSet.length();
        for (uint256 i; i < len; ++i) {
            total += _solvers[_authorizedSolverSet.at(i)].availableLiquidity;
        }
        return total;
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
