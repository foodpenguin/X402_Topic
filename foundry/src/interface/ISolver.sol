// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ISolver
 * @dev 官方 Solver Bot 存取控制與流動性管理介面
 * @notice 管理授權 Solver 白名單，追蹤 Solver 流動性，執行跨鏈墊付。
 *         僅限官方 Solver 可執行墊付，搭配 Circle CCTP 進行跨鏈結算。
 */
interface ISolver {
    // ==========================================
    // Structs
    // ==========================================

    struct SolverInfo {
        bool isAuthorized;
        uint256 totalLiquidity;
        uint256 availableLiquidity;
        uint256 pendingReimbursement;
        uint256 totalFulfilled;
        uint256 totalSpreadEarned;
        uint256 addedAt;
    }

    struct FulfillIntent {
        bytes32 intentId;
        uint32 sourceDomain;
        uint32 destinationDomain;
        address user;
        uint256 grossAmount;
        uint256 platformFee;
        uint256 solverSpread;
        uint64 cctpNonce;
        uint256 sourceBlockNumber;
        uint256 sourceBlockTimestamp;
    }

    // ==========================================
    // Events
    // ==========================================

    event SolverAdded(address indexed solver, address indexed addedBy);
    event SolverRemoved(address indexed solver, address indexed removedBy);
    /// @notice 報銷見證者已更新（F9：可監控此高權限角色的輪換）
    event ReimbursementReporterUpdated(address indexed oldReporter, address indexed newReporter);

    event LiquidityDeposited(address indexed solver, address indexed token, uint256 amount);
    event LiquidityWithdrawn(address indexed solver, address indexed token, uint256 amount);

    event SolverFulfilled(
        address indexed solver,
        bytes32 indexed intentId,
        uint32 sourceDomain,
        address indexed user,
        uint256 grossAmount,
        uint256 netAmount,
        uint256 platformFee,
        uint256 solverSpread
    );

    event SolverReimbursed(
        address indexed solver,
        bytes32 indexed intentId,
        uint256 amount,
        uint64 cctpNonce
    );

    // ==========================================
    // Admin Functions
    // ==========================================

    function addSolver(address solver) external;
    function removeSolver(address solver) external;
    function setFeeRate(uint256 feeBps) external;
    function setMinConfirmations(uint32 sourceDomain, uint256 minConfirmations) external;
    function setReimbursementReporter(address reporter) external;

    // ==========================================
    // Solver Functions
    // ==========================================

    function depositLiquidity(uint256 amount) external;
    function withdrawLiquidity(uint256 amount) external;
    function fulfillIntent(FulfillIntent calldata intent) external;
    function confirmReimbursement(bytes32 intentId, uint64 cctpNonce, uint256 amount) external;

    // ==========================================
    // View Functions
    // ==========================================

    function getSolverInfo(address solver) external view returns (SolverInfo memory);
    function isAuthorizedSolver(address solver) external view returns (bool);
    function getAuthorizedSolvers(uint256 offset, uint256 limit) external view returns (address[] memory solvers, uint256 total);
    function getFeeRate() external view returns (uint256 feeBps);
    function getMinConfirmations(uint32 sourceDomain) external view returns (uint256);
    function isIntentFulfilled(bytes32 intentId) external view returns (bool);
    function isIntentReimbursed(bytes32 intentId) external view returns (bool);
    function getIntentReimbursementDue(bytes32 intentId) external view returns (uint256);
    function getReimbursementReporter() external view returns (address);
    function getTotalAvailableLiquidity() external view returns (uint256);
}
