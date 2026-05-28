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

        // 從 Solver 可用流動性中扣除 netAmount（Solver 墊付部分）
        SolverInfo storage info = _solvers[msg.sender];
        if (info.availableLiquidity < netAmount) {
            revert Solver__InsufficientLiquidity(info.availableLiquidity, netAmount);
        }
        info.availableLiquidity -= netAmount;
        info.totalFulfilled += intent.grossAmount;
        info.totalSpreadEarned += intent.solverSpread;
        info.pendingReimbursement += intent.grossAmount;

        // 標記 intent 已處理
        _fulfilledIntents[intent.intentId] = true;
        _intentSolver[intent.intentId] = msg.sender;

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
    /// @dev 由 Indexer 或 Solver Bot 在 CCTP receiveMessage 成功後呼叫
    function confirmReimbursement(
        bytes32 intentId,
        uint64 cctpNonce,
        uint256 amount
    ) external nonReentrant {
        if (!_fulfilledIntents[intentId]) revert Solver__IntentNotFulfilled(intentId);
        if (amount == 0) revert Solver__ZeroAmount();

        address solver = _intentSolver[intentId];

        SolverInfo storage info = _solvers[solver];
        // 安全扣減：避免底溢
        uint256 deduction = amount > info.pendingReimbursement ? info.pendingReimbursement : amount;
        info.pendingReimbursement -= deduction;
        info.availableLiquidity += amount;
        info.totalLiquidity += amount;

        emit SolverReimbursed(solver, intentId, amount, cctpNonce);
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
