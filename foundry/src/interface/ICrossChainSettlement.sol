// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ICrossChainSettlement
 * @dev 跨鏈結算合約介面 — Solver CCTP 墊付入帳
 * @notice 不直接持有資金，透過 IVault.creditUser/creditTreasury 記帳。
 */
interface ICrossChainSettlement {
    // ==========================================
    // Events
    // ==========================================

    event SolverFunded(
        bytes32 indexed intentId,
        address indexed solver,
        address indexed user,
        uint256 grossAmount,
        uint256 netAmount,
        uint256 feeTaken
    );

    event CctpMessageProcessed(bytes32 indexed cctpMessageHash, bytes32 indexed intentId);

    // ==========================================
    // Write Functions
    // ==========================================

    /// @notice 僅限 ISolver 合約呼叫
    function solverDeposit(
        bytes32 intentId,
        address solver,
        address user,
        uint256 grossAmount,
        uint256 feeAmount,
        bytes32 cctpMessageHash
    ) external;

    // ==========================================
    // View Functions
    // ==========================================

    function isCctpMessageProcessed(bytes32 cctpMessageHash) external view returns (bool);
    function getSolverPendingReimbursement(address solver) external view returns (uint256);
    function getVault() external view returns (address);
}
