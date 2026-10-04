// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ISolver
 * @dev 跨鏈入金（Circle CCTP V2）與 Solver 墊付（規格 v3 §12）
 *
 * 使用者在來源鏈燒毀 USDC，指定本合約為 mintRecipient 與 destinationCaller，hookData = abi.encode(beneficiary, salt)。
 *   - 快速路徑：白名單 Solver 以自己的流動性先把款項存入 Vault（fulfillIntent）；
 *     Circle 的證明出來後，任何人呼叫 settle，合約以實際收到的 USDC 補回該 Solver 的流動性。
 *   - 標準路徑：沒有 Solver 墊付時，settle 直接把收到的款項存入 Vault 給受益人。
 *
 * 本合約對 Vault 沒有任何特權：所有入帳都經由無須許可的 Vault.depositFor／depositToTreasury，
 * 轉入的是真實的 USDC。Solver 墊錯（來源鏈沒有對應的燒毀、或訊息始終未到）只損失它自己的流動性。
 */
interface ISolver {
    // ==========================================
    // Types
    // ==========================================

    enum IntentState {
        NONE,       // 尚未處理
        FRONTED,    // Solver 已墊付，等待 CCTP 款項報銷
        SETTLED,    // 已墊付且已報銷
        DIRECT      // 未經墊付，CCTP 款項到達時直接入帳
    }

    /// @notice 一筆跨鏈入金的識別欄位。全部取自來源鏈的燒毀訊息；settle 時由已證明的訊息重算。
    struct Intent {
        uint32 sourceDomain;      // CCTP 來源 domain
        bytes32 messageSender;    // 在來源鏈呼叫 depositForBurn 的帳戶
        address beneficiary;      // Vault 入帳對象（hookData）
        uint256 amount;           // 燒毀金額
        uint256 maxFee;           // 使用者允許 CCTP 收取的最高費用
        bytes32 salt;             // 使用者自選，區分內容相同的多筆入金（hookData）
    }

    struct IntentRecord {
        address solver;
        uint96 outlay;            // Solver 墊出的金額（使用者實收＋平台費）
        IntentState state;
    }

    struct SolverInfo {
        bool isAuthorized;
        uint256 liquidity;        // 可用於墊付或提領的流動性
        uint256 pending;          // 已墊付、尚未報銷的金額
        uint256 totalFronted;     // 累計墊付的入金總額（以燒毀金額計）
        uint256 totalReimbursed;  // 累計收到的報銷
    }

    // ==========================================
    // Events
    // ==========================================

    event SolverAdded(address indexed solver);
    event SolverRemoved(address indexed solver);
    event LiquidityDeposited(address indexed solver, uint256 amount);
    event LiquidityWithdrawn(address indexed solver, uint256 amount);

    /// @notice Solver 已墊付：beneficiary 的 Vault 餘額增加 userAmount（另見 Vault 的 Deposit 事件）
    event IntentFulfilled(
        bytes32 indexed intentId,
        address indexed solver,
        address indexed beneficiary,
        uint32 sourceDomain,
        uint256 amount,
        uint256 userAmount,
        uint256 platformFee,
        uint256 solverSpread
    );

    /// @notice CCTP 款項已到，補回墊付 Solver 的流動性
    event IntentSettled(bytes32 indexed intentId, address indexed solver, uint256 reimbursed, bytes32 cctpNonce);

    /// @notice 未經墊付：CCTP 款項到達時直接入帳
    event DirectDeposited(
        bytes32 indexed intentId,
        address indexed beneficiary,
        uint32 sourceDomain,
        uint256 received,
        uint256 userAmount,
        uint256 platformFee,
        bytes32 cctpNonce
    );

    event SourceDomainUpdated(uint32 indexed sourceDomain, bytes32 remoteTokenMessenger);
    event FeesUpdated(uint256 platformFeeBps, uint256 solverSpreadBps);
    event UnaccountedSwept(address indexed to, uint256 amount);

    // ==========================================
    // Admin（owner）
    // ==========================================

    function addSolver(address solver) external;
    function removeSolver(address solver) external;
    /// @notice 啟用或停用來源 domain；remoteTokenMessenger 為 0 表示停用
    function setSourceDomain(uint32 sourceDomain, bytes32 remoteTokenMessenger) external;
    function setFees(uint256 platformFeeBps, uint256 solverSpreadBps) external;
    /// @notice 取回不屬於任何 Solver 流動性的 USDC（例如有人不經 settle 直接完成了 CCTP 接收）
    function sweepUnaccounted(address to) external returns (uint256 amount);

    // ==========================================
    // Solver
    // ==========================================

    function depositLiquidity(uint256 amount) external;
    /// @dev 不要求仍在白名單：被移除的 Solver 可提走流動性
    function withdrawLiquidity(uint256 amount) external;
    function fulfillIntent(Intent calldata intent) external returns (bytes32 intentId);

    // ==========================================
    // 任何人
    // ==========================================

    /// @notice 以 Circle 的證明完成 CCTP 接收，並報銷墊付的 Solver 或直接入帳
    function settle(bytes calldata message, bytes calldata attestation) external returns (bytes32 intentId);

    // ==========================================
    // Views
    // ==========================================

    function computeIntentId(Intent calldata intent) external view returns (bytes32);
    /// @notice 墊付時各項金額；amount 不足以支付費用時 revert
    function quote(uint256 amount, uint256 maxFee)
        external
        view
        returns (uint256 userAmount, uint256 platformFee, uint256 solverSpread);
    function getIntent(bytes32 intentId) external view returns (IntentRecord memory);
    function getSolverInfo(address solver) external view returns (SolverInfo memory);
    function isAuthorizedSolver(address solver) external view returns (bool);
    function getAuthorizedSolvers(uint256 offset, uint256 limit) external view returns (address[] memory solvers, uint256 total);
    function getRemoteTokenMessenger(uint32 sourceDomain) external view returns (bytes32);
    function getFees() external view returns (uint256 platformFeeBps, uint256 solverSpreadBps);
    function getTotalLiquidity() external view returns (uint256);
    function getUnaccounted() external view returns (uint256);
    function getVault() external view returns (address);
    function getMessageTransmitter() external view returns (address);
    function getTokenMessenger() external view returns (address);
    function localDomain() external view returns (uint32);
}
