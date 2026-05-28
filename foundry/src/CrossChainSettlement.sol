// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

import {ICrossChainSettlement} from "./interface/ICrossChainSettlement.sol";
import {IVault} from "./interface/IVault.sol";

/**
 * @title CrossChainSettlement
 * @dev Solver CCTP 跨鏈墊付入帳
 * @notice 不直接持有資金，透過 IVault.creditUser / creditTreasury 記帳。
 *         僅限 ISolver 合約呼叫 solverDeposit，防止偽造入帳。
 */
contract CrossChainSettlement is ICrossChainSettlement, UUPSUpgradeable, OwnableUpgradeable {

    // ── Custom Errors ──────────────────────────
    error CrossChain__ZeroAddress();
    error CrossChain__ZeroAmount();
    error CrossChain__UnauthorizedCaller();
    error CrossChain__CctpAlreadyProcessed(bytes32 cctpMessageHash);
    error CrossChain__FeeExceedsGross(uint256 fee, uint256 gross);

    // ── Storage ────────────────────────────────
    IVault private _vault;
    address private _solverContract;
    mapping(bytes32 => bool) private _processedCctpMessages;
    mapping(address => uint256) private _solverPendingReimbursement;

    // ── Initializer ────────────────────────────
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address vault_,
        address solverContract_,
        address owner_
    ) external initializer {
        if (vault_ == address(0) || owner_ == address(0)) revert CrossChain__ZeroAddress();

        __Ownable_init(owner_);

        _vault = IVault(vault_);
        _solverContract = solverContract_;
    }

    // ── Write Functions ────────────────────────

    /// @notice Solver 跨鏈墊付入帳（僅限 ISolver 合約）
    /// @dev 1. CCTP 唯一性檢查  2. creditUser  3. creditTreasury
    function solverDeposit(
        bytes32 intentId,
        address solver,
        address user,
        uint256 grossAmount,
        uint256 feeAmount,
        bytes32 cctpMessageHash
    ) external {
        if (msg.sender != _solverContract) revert CrossChain__UnauthorizedCaller();
        if (grossAmount == 0) revert CrossChain__ZeroAmount();
        if (user == address(0)) revert CrossChain__ZeroAddress();
        if (feeAmount > grossAmount) revert CrossChain__FeeExceedsGross(feeAmount, grossAmount);
        if (_processedCctpMessages[cctpMessageHash]) {
            revert CrossChain__CctpAlreadyProcessed(cctpMessageHash);
        }

        // 標記 CCTP 訊息已處理
        _processedCctpMessages[cctpMessageHash] = true;

        uint256 netAmount = grossAmount - feeAmount;

        // 使用者入帳
        _vault.creditUser(user, netAmount);

        // 手續費入國庫
        if (feeAmount > 0) {
            _vault.creditTreasury(feeAmount);
        }

        // 追蹤 Solver 待報銷金額
        _solverPendingReimbursement[solver] += grossAmount;

        emit SolverFunded(intentId, solver, user, grossAmount, netAmount, feeAmount);
        emit CctpMessageProcessed(cctpMessageHash, intentId);
    }

    // ── Admin ──────────────────────────────────

    function setSolverContract(address solverContract_) external onlyOwner {
        if (solverContract_ == address(0)) revert CrossChain__ZeroAddress();
        _solverContract = solverContract_;
    }

    // ── View Functions ─────────────────────────

    function isCctpMessageProcessed(bytes32 cctpMessageHash) external view returns (bool) {
        return _processedCctpMessages[cctpMessageHash];
    }

    function getSolverPendingReimbursement(address solver) external view returns (uint256) {
        return _solverPendingReimbursement[solver];
    }

    function getVault() external view returns (address) {
        return address(_vault);
    }

    function getSolverContract() external view returns (address) {
        return _solverContract;
    }

    // ── UUPS ───────────────────────────────────
    function _authorizeUpgrade(address) internal override onlyOwner {}
}
