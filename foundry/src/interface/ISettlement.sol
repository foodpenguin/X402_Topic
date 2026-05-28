// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ISettlement
 * @dev 資金託管與結算合約 — 處理 USDC 入金、Solver 跨鏈墊付、出金、國庫管理
 * @notice 作為系統的信任錨點，搭配 EIP-712 簽名驗證確保 Gateway 簽發的出金證明安全可靠。
 *         所有資金流以 USDC (ERC-20, 6 decimals) 計價。
 *         未來可透過 addSupportedToken() 擴展支援其他代幣。
 *         合約繼承 OpenZeppelin Pausable，緊急時可暫停所有資金操作。
 *
 * EIP-712 Domain:
 *   name: "X402Settlement"
 *   version: "1"
 *   chainId: <部署鏈 ID>
 *   verifyingContract: <Settlement 合約地址>
 *
 * 存取控制:
 *   - owner / multisig: pause, unpause, withdrawTreasury, setPaymaster, addSupportedToken
 *   - ISolver 合約: solverDeposit
 *   - IDispute 合約: executeDisputeRefund
 *   - Gateway 地址: executeExternalPayment
 *   - Paymaster 合約: deductGasFromBalance
 *
 * 外部依賴:
 *   - Circle CCTP TokenMessenger (depositForBurn)
 *   - Circle CCTP MessageTransmitter (receiveMessage)
 *   - ISolver (官方 Solver 白名單與墊付)
 *   - IDispute (爭議解決 → 退款/Slash)
 *
 * ERC-4337 相容:
 *   - 所有 Write Functions 支援由 EntryPoint 代為呼叫 (msg.sender = EntryPoint)
 *   - Gas 費從使用者 USDC 餘額中扣除，透過 Paymaster 合約轉換
 */
interface ISettlement {
    // ==========================================
    // EIP-712 Structs (用於鏈下簽名 / 鏈上驗證)
    // ==========================================

    /**
     * @dev 出金簽名結構 — Gateway 簽發，供 provider/user 上鏈提款
     * TypeHash: keccak256("WithdrawProof(address account,uint256 amount,address token,uint256 deadline,uint256 nonce)")
     */
    struct WithdrawProof {
        address account;    // 出金地址（provider 或 user）
        uint256 amount;     // 出金金額 (token 最小單位, USDC = 6 decimals)
        address token;      // 出金代幣地址 (目前為 USDC，預留多幣種擴展)
        uint256 deadline;   // 簽名有效截止時間 (Unix timestamp)
        uint256 nonce;      // 單調遞增的防重放 nonce
    }

    /**
     * @dev 批次結算簽名結構 — 供應商批量提款時使用
     * TypeHash: keccak256("BatchSettlementProof(address provider,uint256 totalAmount,address token,bytes32 macaroonIdsHash,uint256 deadline,uint256 nonce)")
     */
    struct BatchSettlementProof {
        address provider;          // 供應商地址
        uint256 totalAmount;       // 批次總金額
        address token;             // 代幣地址
        bytes32 macaroonIdsHash;   // keccak256(abi.encodePacked(macaroonId1, macaroonId2, ...))
        uint256 deadline;          // 簽名有效截止時間
        uint256 nonce;             // 防重放 nonce
    }

    /**
     * @dev 外部代付簽名結構 — 使用者簽署授權 Gateway 代付外部 x402 服務
     * TypeHash: keccak256("ExternalPaymentProof(address user,address to,uint256 amount,address token,uint256 deadline,uint256 nonce)")
     * @notice C-02 修復: 防止 Gateway 被入侵時冒充使用者轉移資金
     */
    struct ExternalPaymentProof {
        address user;       // 付款使用者
        address to;         // 外部收款地址
        uint256 amount;     // 代付金額 (USDC, 6 decimals)
        address token;      // 代幣地址 (USDC)
        uint256 deadline;   // 簽名有效截止時間 (Unix timestamp)
        uint256 nonce;      // 防重放 nonce (與 WithdrawProof 共用 nonce 空間)
    }

    /**
     * @dev ERC-4337 UserOperation 相容的 Gas 代付結構
     * @notice 預留介面，供 Paymaster 合約判斷是否代付 Gas 及從何處扣除
     */
    struct GasPaymentInfo {
        address user;              // 使用者地址
        address paymaster;         // Paymaster 合約地址 (address(0) = 無代付)
        uint256 maxGasCostInToken; // 最大 Gas 成本的等值 USDC 金額
        bytes paymasterData;       // Paymaster 附加資料 (節點供應商特定格式)
    }

    /**
     * @dev x402 付款方案 — 區分不同的鏈上驗證策略
     */
    enum PaymentScheme {
        EXACT,   // 精確金額付款 (一次性)
        UPTO     // 最高上限付款 (Pre-authorization，對應 Macaroon 模式)
    }

    // ==========================================
    // Events
    // ==========================================

    /**
     * @notice 使用者以 USDC 入金
     * @param user 使用者地址
     * @param token 代幣地址 (USDC)
     * @param amount 入金金額 (6 decimals)
     */
    event Deposit(
        address indexed user,
        address indexed token,
        uint256 amount
    );

    /**
     * @notice Solver 跨鏈墊付完成 — 搭配 Circle CCTP 使用
     * @param intentId 來源鏈的跨鏈意圖 ID
     * @param solver 執行墊付的官方 Solver 地址
     * @param user 受益使用者地址
     * @param grossAmount 來源鏈銷毀的 USDC 總額
     * @param netAmount 扣除手續費後的實際入帳額
     * @param feeTaken 平台手續費 (流入國庫)
     */
    event SolverFunded(
        bytes32 indexed intentId, 
        address indexed solver, 
        address indexed user, 
        uint256 grossAmount,
        uint256 netAmount,
        uint256 feeTaken
    );

    /**
     * @notice 供應商出金
     * @param provider 供應商地址
     * @param amount 出金 USDC 金額 (6 decimals)
     * @param nonce 防重放 nonce
     */
    event ProviderWithdrawn(address indexed provider, uint256 amount, uint256 nonce);

    /**
     * @notice 使用者出金
     * @param user 使用者地址
     * @param amount 出金 USDC 金額 (6 decimals)
     * @param nonce 防重放 nonce
     */
    event UserWithdrawn(address indexed user, uint256 amount, uint256 nonce);

    /**
     * @notice 國庫提款
     */
    event TreasuryWithdrawn(
        address indexed to,
        uint256 amount,
        uint256 timestamp
    );

    /**
     * @notice 平台代付外部 x402 標準服務
     * @param user 付款使用者
     * @param to 外部收款地址
     * @param token 付款代幣 (USDC)
     * @param amount 付款金額
     */
    event ExternalPaymentExecuted(
        address indexed user,
        address indexed to,
        address token,
        uint256 amount
    );

    /**
     * @notice 爭議退款執行
     * @param disputeId 爭議 ID
     * @param user 退款接收者
     * @param refundAmount 退款金額
     */
    event DisputeRefundExecuted(
        bytes32 indexed disputeId,
        address indexed user,
        uint256 refundAmount
    );

    /**
     * @notice 新增支援代幣 (未來擴展用)
     * @param token 新增的 ERC-20 代幣地址
     */
    event TokenAdded(address indexed token);

    /**
     * @notice Gas 代付已從使用者 USDC 餘額扣除 (ERC-4337)
     * @param user 使用者地址
     * @param gasCostInToken 扣除的 USDC 金額
     * @param paymaster Paymaster 合約地址
     */
    event GasPaidFromBalance(
        address indexed user,
        uint256 gasCostInToken,
        address indexed paymaster
    );

    /**
     * @notice 每日出金上限已更新 (M-03 修復)
     * @param oldLimit 舊上限
     * @param newLimit 新上限
     */
    event DailyWithdrawLimitUpdated(uint256 oldLimit, uint256 newLimit);

    /**
     * @notice CCTP 訊息已處理 (H-02 修復: 防止 solverDeposit 重複入帳)
     * @param cctpMessageHash CCTP 訊息雜湊
     * @param intentId 對應的跨鏈意圖 ID
     */
    event CctpMessageProcessed(bytes32 indexed cctpMessageHash, bytes32 indexed intentId);

    /**
     * @notice 合約已暫停
     * @param account 操作者地址
     */
    event Paused(address account);

    /**
     * @notice 合約已恢復
     * @param account 操作者地址
     */
    event Unpaused(address account);

    // ==========================================
    // Write Functions — 入金
    // ==========================================

    /**
     * @notice 使用者以 USDC 入金
     * @dev 使用者需先 approve USDC 給本合約
     *      內部呼叫 IERC20(usdc).transferFrom(msg.sender, address(this), amount)
     * @param amount 入金的 USDC 金額 (6 decimals)
     */
    function deposit(uint256 amount) external;

    /**
     * @notice (未來擴展) 使用者以指定 ERC-20 代幣入金
     * @dev 需先透過 addSupportedToken() 將代幣加入白名單
     * @param token ERC-20 代幣地址
     * @param amount 入金金額
     */
    function depositToken(address token, uint256 amount) external;

    // ==========================================
    // Write Functions — Solver 跨鏈墊付 (僅限 ISolver 合約呼叫)
    // ==========================================

    /**
     * @notice Solver 跨鏈墊付 — 將資金記入使用者帳戶
     * @dev 僅限 ISolver 合約呼叫 (msg.sender == solverContract)
     *      此函式由 ISolver.fulfillIntent() 內部呼叫
     *      H-02 修復: 新增 cctpMessageHash 參數，在 ISettlement 層驗證唯一性，
     *      防止 ISolver 合約漏洞導致偽造 intent 入帳
     *      實作必須: require(!isCctpMessageProcessed(cctpMessageHash))
     * @param intentId 來源鏈的跨鏈意圖 ID
     * @param solver 執行墊付的 Solver 地址
     * @param user 受益使用者地址
     * @param grossAmount 來源鏈 USDC 總額
     * @param feeAmount 平台手續費
     * @param cctpMessageHash CCTP MessageSent 事件的 keccak256 雜湊 (用於雙重驗證唯一性)
     */
    function solverDeposit(
        bytes32 intentId,
        address solver,
        address user, 
        uint256 grossAmount,
        uint256 feeAmount,
        bytes32 cctpMessageHash
    ) external;

    // ==========================================
    // Write Functions — 出金
    // ==========================================

    /**
     * @notice 供應商出金 — 需 Gateway 簽發的 EIP-712 WithdrawProof
     * @dev H-03 修復: 實作必須以鏈上 isNonceUsed() 為唯一防重放信任來源。
     *      Gateway 簽發 WithdrawProof 前，應先查詢鏈上 nonce 狀態，
     *      不可僅依賴 Redis nonce:withdraw:{address} 計數器。
     *      M-03 修復: 實作需檢查 amount <= getDailyWithdrawLimit()（若已設定），
     *      並追蹤 24 小時滑動窗口內的累計出金額。
     * @param amount 出金 USDC 金額
     * @param deadline 簽名有效截止時間
     * @param nonce 防重放 nonce
     * @param signature Gateway 的 EIP-712 簽名
     */
    function providerWithdraw(
        uint256 amount, 
        uint256 deadline, 
        uint256 nonce, 
        bytes calldata signature
    ) external;

    /**
     * @notice 供應商批次出金 — 一次提取多筆已結算憑證的收益
     * @dev H-03 修復: 實作必須以鏈上 isNonceUsed() 為唯一防重放信任來源。
     * @param totalAmount 批次總 USDC 金額
     * @param macaroonIdsHash 所有 macaroonId 的 keccak256 雜湊
     * @param deadline 簽名有效截止時間
     * @param nonce 防重放 nonce
     * @param signature Gateway 的 EIP-712 簽名
     */
    function batchProviderWithdraw(
        uint256 totalAmount,
        bytes32 macaroonIdsHash,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external;

    /**
     * @notice 使用者出金 — 確認 available_balance >= amount 後由 Gateway 簽名許可
     * @dev H-03 修復: 實作必須以鏈上 isNonceUsed() 為唯一防重放信任來源。
     *      Gateway 簽發 WithdrawProof 前，應先查詢鏈上 nonce 狀態。
     *      M-03 修復: 實作需檢查 amount <= getDailyWithdrawLimit()（若已設定）。
     *      M-05 修復: 出金條件改為 available_balance >= amount，
     *      不再要求零 LOCKED Macaroon（locked_balance 已獨立追蹤）。
     * @param amount 出金 USDC 金額
     * @param deadline 簽名有效截止時間
     * @param nonce 防重放 nonce
     * @param signature Gateway 的 EIP-712 簽名
     */
    function userWithdraw(
        uint256 amount, 
        uint256 deadline, 
        uint256 nonce, 
        bytes calldata signature
    ) external;

    // ==========================================
    // Write Functions — 國庫管理
    // ==========================================

    /**
     * @notice 國庫提款 — 提領平台手續費收益
     * @dev 僅限 owner / multisig 呼叫
     * @param amount USDC 提款金額
     * @param to 提款目標地址
     */
    function withdrawTreasury(uint256 amount, address to) external;

    // ==========================================
    // Write Functions — 外部 x402 兼容
    // ==========================================

    /**
     * @notice 代付外部 x402 標準服務
     * @dev C-02 修復: 新增使用者 EIP-712 簽名驗證，防止 Gateway 被入侵時冒充使用者轉移資金。
     *      僅限授權 Gateway 地址呼叫 (msg.sender == gatewayAddress)
     *      實作必須:
     *      1. 驗證 userSignature 為 user 對 ExternalPaymentProof 的合法 EIP-712 簽名
     *      2. 驗證 deadline >= block.timestamp
     *      3. 驗證 nonce 未被使用 (isNonceUsed(user, nonce) == false)
     *      4. 驗證 amount <= dailyExternalPaymentLimit（若已設定）
     *      5. 標記 nonce 為已使用
     *      所有呼叫受 whenNotPaused 保護
     * @param user 付款使用者
     * @param to 外部收款地址
     * @param amount USDC 代付金額 (6 decimals)
     * @param scheme 付款方案 (EXACT=一次性精確金額, UPTO=預授權上限)
     * @param deadline 使用者簽名有效截止時間 (Unix timestamp)
     * @param nonce 使用者防重放 nonce
     * @param userSignature 使用者對 ExternalPaymentProof 的 EIP-712 簽名
     * @param x402PaymentData x402 標準付款附加資料 (ABI encoded: version, network, maxAmountRequired)
     */
    function executeExternalPayment(
        address user,
        address to,
        uint256 amount,
        PaymentScheme scheme,
        uint256 deadline,
        uint256 nonce,
        bytes calldata userSignature,
        bytes calldata x402PaymentData
    ) external;

    // ==========================================
    // Write Functions — 爭議退款 (僅限 IDispute 合約呼叫)
    // ==========================================

    /**
     * @notice 執行爭議退款 — 由 IDispute 合約裁決後呼叫
     * @dev 僅限 IDispute 合約呼叫 (msg.sender == disputeContract)
     *      從供應商 pending_balance 或合約託管資金中退款至使用者
     * @param disputeId 爭議 ID
     * @param user 退款接收的使用者地址
     * @param provider 被扣款的供應商地址
     * @param refundAmount 退款金額
     */
    function executeDisputeRefund(
        bytes32 disputeId,
        address user,
        address provider,
        uint256 refundAmount
    ) external;

    // ==========================================
    // Write Functions — ERC-4337 Gas 代付 (預留介面)
    // ==========================================

    /**
     * @notice (預留) 從使用者 USDC 餘額中扣除 Gas 費用
     * @dev 僅限授權的 Paymaster 合約呼叫
     *      當節點供應商不附贈 Gas 代付時啟用此機制
     *      Paymaster 先墊付 ETH Gas，再從使用者 USDC 餘額中扣除等值費用
     * @param user 使用者地址
     * @param gasCostInToken Gas 費用的 USDC 等值金額
     */
    function deductGasFromBalance(
        address user,
        uint256 gasCostInToken
    ) external;

    /**
     * @notice (預留) 設定授權的 Paymaster 合約地址
     * @dev 僅限 owner 呼叫；未來可依節點供應商提供的方案選擇是否啟用
     * @param paymaster Paymaster 合約地址 (address(0) = 停用)
     */
    function setPaymaster(address paymaster) external;

    // ==========================================
    // Write Functions — 代幣管理 (未來擴展)
    // ==========================================

    /**
     * @notice (未來擴展) 新增支援的入金代幣
     * @dev 僅限 owner 呼叫；v1 僅支援 USDC
     * @param token ERC-20 代幣地址
     */
    function addSupportedToken(address token) external;

    // ==========================================
    // Write Functions — 緊急暫停 (Pausable)
    // ==========================================

    /**
     * @notice 緊急暫停所有資金操作
     * @dev 僅限 owner / multisig 呼叫
     *      暫停後所有 Write Functions 無法執行 (deposit, withdraw, solverDeposit 等)
     *      View Functions 不受影響
     */
    function pause() external;

    /**
     * @notice 恢復合約正常運作
     * @dev 僅限 owner / multisig 呼叫；建議搭配 timelock
     */
    function unpause() external;

    /**
     * @notice 設定授權的 Gateway 地址 (用於 executeExternalPayment 存取控制)
     * @dev 僅限 owner 呼叫
     * @param gateway 授權的 Gateway 合約/EOA 地址
     */
    function setGateway(address gateway) external;

    // ==========================================
    // View Functions
    // ==========================================

    /**
     * @notice 查詢使用者的 USDC 託管餘額
     * @param user 使用者地址
     * @return 託管 USDC 餘額
     */
    function getUserBalance(address user) external view returns (uint256);

    /**
     * @notice 查詢國庫累積的 USDC 手續費收益
     */
    function getTreasuryBalance() external view returns (uint256);

    /**
     * @notice 查詢 Nonce 是否已使用
     * @param account 出金地址
     * @param nonce nonce 值
     */
    function isNonceUsed(address account, uint256 nonce) external view returns (bool);

    /**
     * @notice 查詢合約可用 USDC 流動性
     */
    function getAvailableLiquidity() external view returns (uint256);

    /**
     * @notice 查詢 Solver 待 CCTP 報銷的金額
     * @param solver Solver 地址
     */
    function getSolverPendingReimbursement(address solver) external view returns (uint256);

    /**
     * @notice 取得 EIP-712 domain separator
     */
    function DOMAIN_SEPARATOR() external view returns (bytes32);

    /**
     * @notice 查詢代幣是否在支援列表中
     * @param token ERC-20 地址
     * @return true = 支援入金
     */
    function isSupportedToken(address token) external view returns (bool);

    /**
     * @notice 查詢目前的 USDC 代幣地址
     */
    function getUSDCAddress() external view returns (address);

    /**
     * @notice 查詢 Paymaster 合約地址 (ERC-4337)
     * @return Paymaster 地址 (address(0) = 未設定/停用)
     */
    function getPaymaster() external view returns (address);

    /**
     * @notice 查詢合約是否處於暫停狀態
     * @return true = 已暫停，所有 Write Functions 被禁止
     */
    function isPaused() external view returns (bool);

    /**
     * @notice 查詢授權的 Gateway 地址
     * @return Gateway 地址 (address(0) = 未設定)
     */
    function getGateway() external view returns (address);

    /**
     * @notice 查詢 CCTP 訊息是否已被處理 (H-02 修復)
     * @param cctpMessageHash CCTP 訊息雜湊
     * @return true = 已處理，不可重複入帳
     */
    function isCctpMessageProcessed(bytes32 cctpMessageHash) external view returns (bool);

    // ==========================================
    // Write/View Functions — 每日出金上限 (M-03 修復)
    // ==========================================

    /**
     * @notice 設定每日出金上限
     * @dev 僅限 owner / multisig 呼叫
     *      設為 0 表示不限制
     * @param limit 每日最大出金金額 (USDC, 6 decimals)
     */
    function setDailyWithdrawLimit(uint256 limit) external;

    /**
     * @notice 查詢每日出金上限
     * @return 每日最大出金金額 (USDC, 6 decimals, 0 = 無限制)
     */
    function getDailyWithdrawLimit() external view returns (uint256);
}