# X402 跨鏈微支付協議 — 介面設計總覽文件

> **版本**: v1.2  
> **最後更新**: 2026-06-04  
> **適用範圍**: 區塊鏈 ↔ 後端 ↔ 前端 全介面

---

## 目錄

1. [系統架構總覽](#1-系統架構總覽)
2. [智能合約介面 (區塊鏈層)](#2-智能合約介面)
3. [Gateway API 介面 (後端層)](#3-gateway-api-介面)
4. [資料庫 Schema (持久化層)](#4-資料庫-schema)
5. [Redis Key 結構 (快取層)](#5-redis-key-結構)
6. [Provider SDK 介面 (供應商層)](#6-provider-sdk-介面)
7. [WebSocket 事件介面 (即時通訊層)](#7-websocket-事件介面)
8. [跨鏈流程 (Circle CCTP)](#8-跨鏈流程)
9. [爭議解決流程](#9-爭議解決流程)
10. [x402 標準兼容設計](#10-x402-標準兼容設計)
11. [ERC-4337 帳戶抽象整合](#11-erc-4337-帳戶抽象整合)

---

## 1. 系統架構總覽

```mermaid
graph TD
    %% Styling
    classDef frontend fill:#E3F2FD,stroke:#1E88E5,stroke-width:2px,color:#0D47A1
    classDef gateway fill:#F3E5F5,stroke:#8E24AA,stroke-width:2px,color:#4A148C
    classDef db fill:#FFF3E0,stroke:#FB8C00,stroke-width:2px,color:#E65100
    classDef blockchain fill:#E8F5E9,stroke:#43A047,stroke-width:2px,color:#1B5E20
    classDef infra fill:#ECEFF1,stroke:#546E7A,stroke-width:2px,color:#263238
    classDef provider fill:#E0F7FA,stroke:#00ACC1,stroke-width:2px,color:#006064
    classDef external fill:#FFFDE7,stroke:#FBC02D,stroke-width:2px,color:#F57F17

    %% Components
    subgraph Client["Frontend / AI Agent"]
        FE["前端 / AI Agent<br/>(ERC-4337 嵌入式錢包)"]:::frontend
    end

    subgraph Service["Provider & Services"]
        SDK["Provider SDK<br/>(X25519 E2EE)"]:::provider
        AI["AI Service"]:::provider
        SDK -.->|"Call"| AI
    end

    subgraph Gateway["Gateway API Layer"]
        G["API Gateway<br/>(22 REST + 1 WebSocket)"]:::gateway
    end

    subgraph Storage["Data & Cache Layer"]
        REDIS["Redis<br/>(20 key patterns, A~T)<br/>純快取層"]:::db
        PG["PostgreSQL<br/>(14 models, 含 OutboxEvent)"]:::db
        WORKER["Outbox Worker<br/>(非同步同步)"]:::infra
    end

    subgraph Infra["Infrastructure"]
        IDX["Indexer<br/>(事件同步)"]:::infra
        SOL["Solver Bot<br/>(CCTP 監聽)"]:::infra
    end

    subgraph Chain["Blockchain (Solidity)"]
        REG["IRegistry<br/>(USDC 質押)"]:::blockchain
        VAULT["IVault<br/>(資金託管)"]:::blockchain
        PAY["IPaymentGateway<br/>(x402 代付)"]:::blockchain
        XSET["ICrossChainSettlement<br/>(跨鏈結算)"]:::blockchain
        SOL_C["ISolver<br/>(官方 Solver 白名單)"]:::blockchain
        DIS["IDispute<br/>(爭議解決)"]:::blockchain
    end

    subgraph Ext["External Networks"]
        CCTP["Circle CCTP<br/>(TokenMessenger)"]:::external
        IRIS["Circle Iris API<br/>(Attestation)"]:::external
    end

    %% Relations (Top to Bottom flow to reduce crossing)
    FE <==>|"REST + WS (認證)"| G
    FE ==>|"Direct Mode (X25519 E2EE)"| SDK
    FE -.->|"deposit() / userWithdraw()"| VAULT
    FE -.->|"openDispute()"| DIS

    SDK -->|"Report / Withdraw"| G
    
    G <-->|"Write First (Outbox)"| PG
    G <-->|"Read (快取)"| REDIS
    PG -.->|"OutboxEvent"| WORKER
    WORKER -->|"冪等同步"| REDIS

    IDX -->|"Webhook"| G
    IDX -->|"Sync"| REDIS
    IDX -->|"Write"| PG
    IDX -.->|"Monitor Events"| REG
    IDX -.->|"Monitor Events"| VAULT
    IDX -.->|"Monitor Events"| DIS

    SOL -->|"fulfillIntent()"| SOL_C
    SOL -->|"Query Attestation"| IRIS
    CCTP -.->|"MessageSent"| SOL
    SOL_C -->|"solverDeposit()"| XSET
    XSET -->|"creditUser()"| VAULT
    PAY -->|"debitUser()"| VAULT
    
    DIS -->|"executeDisputeRefund()"| VAULT
    DIS -->|"slash()"| REG
```

### 技術決策摘要

| 決策項 | 選擇 | 影響 |
|--------|------|------|
| 質押代幣 | **USDC (ERC-20)** | IRegistry 使用 approve + transferFrom 模式 |
| 結算代幣 | **USDC 優先**，預留多幣種擴展 | IVault 含 `addSupportedToken()` |
| E2EE 方案 | **X25519** | Diffie-Hellman 密鑰交換，32 bytes 公鑰 (Base64) |
| 跨鏈橋接 | **Circle CCTP** | depositForBurn → Iris Attestation → receiveMessage |
| Solver 模式 | **官方限定**（白名單） | ISolver 合約管理授權 Solver |
| Gas 代付 | **從 USDC 餘額扣**，預留 4337 介面 | Paymaster 預留介面，依節點商決定啟用 |
| 爭議解決 | **完整 Dispute 機制** | IDispute 合約 + 可設定證據期 + 自動裁決 |
| 資料一致性 | **Outbox Pattern** | 先寫 PostgreSQL → Worker 同步 Redis，定期 BalanceSnapshot 對帳 |
| 數據權威層級 | **鏈上 > PostgreSQL > Redis** | Redis 作為純快取，災難恢復可從 DB 重建 |

---

## 1.1 介面邊界資料流向圖

為了更清晰地展示各個組件之間的資料流動邊界與介面互動，以下是系統的介面邊界資料流向圖：

```mermaid
graph TD
    %% Styling
    classDef frontend fill:#E3F2FD,stroke:#1E88E5,stroke-width:2px,color:#0D47A1
    classDef gateway fill:#F3E5F5,stroke:#8E24AA,stroke-width:2px,color:#4A148C
    classDef db fill:#FFF3E0,stroke:#FB8C00,stroke-width:2px,color:#E65100
    classDef blockchain fill:#E8F5E9,stroke:#43A047,stroke-width:2px,color:#1B5E20
    classDef infra fill:#ECEFF1,stroke:#546E7A,stroke-width:2px,color:#263238
    classDef provider fill:#E0F7FA,stroke:#00ACC1,stroke-width:2px,color:#006064

    %% Components
    subgraph Client["Frontend / AI Agent"]
        FE["前端 / AI Agent"]:::frontend
    end

    subgraph Service["Provider"]
        SDK["Provider SDK"]:::provider
    end

    subgraph API["Gateway API"]
        G["API Gateway<br/>(22 REST + 1 WS)"]:::gateway
    end

    subgraph Storage["Database"]
        REDIS["Redis (20 key patterns)"]:::db
        PG["PostgreSQL (12 models)"]:::db
    end

    subgraph Infra["Infrastructure"]
        IDX["Indexer"]:::infra
        SOL["Solver Bot"]:::infra
    end

    subgraph Chain["Blockchain"]
        REG["IRegistry"]:::blockchain
        VAULT["IVault"]:::blockchain
        PAY["IPaymentGateway"]:::blockchain
        XSET["ICrossChainSettlement"]:::blockchain
        SOL_C["ISolver"]:::blockchain
        DIS["IDispute"]:::blockchain
    end

    %% Flows
    FE <==>|"22 REST + WS"| G
    FE == "Direct Mode (E2EE)" ==> SDK
    FE -.->|"deposit() / withdraw()"| VAULT
    FE -.->|"openDispute()"| DIS

    SDK -->|"Report/Withdraw"| G

    G <-->|"R/W 20 keys"| REDIS
    G <-->|"R/W 12 models"| PG
    G -.->|"簽發 WithdrawProof"| VAULT

    IDX -->|"Webhook"| G
    IDX -->|"Sync Balance"| REDIS
    IDX -->|"Write"| PG
    IDX -.->|"Monitor Events"| REG
    IDX -.->|"Monitor Events"| VAULT
    IDX -.->|"Monitor Events"| DIS

    SOL -->|"fulfillIntent()"| SOL_C
    SOL_C -->|"solverDeposit()"| XSET
    XSET -->|"creditUser()"| VAULT
    PAY -->|"debitUser()"| VAULT
```

---

## 2. 智能合約介面

### 檔案清單

| 合約 | 檔案 | 功能 |
|------|------|------|
| IRegistry | [IRegistry.sol](file:///d:/penguin_data/code/X402_Topic/foundry/src/interface/IRegistry.sol) | 供應商 USDC 質押、註冊、服務發現 |
| IVault | [IVault.sol](file:///d:/penguin_data/code/X402_Topic/foundry/src/interface/IVault.sol) | 資金託管核心：USDC 入金、出金、國庫、Nonce、暫停控制 |
| IPaymentGateway | [IPaymentGateway.sol](file:///d:/penguin_data/code/X402_Topic/foundry/src/interface/IPaymentGateway.sol) | 外部 x402 代付、ERC-4337 Gas 代付 |
| ICrossChainSettlement | [ICrossChainSettlement.sol](file:///d:/penguin_data/code/X402_Topic/foundry/src/interface/ICrossChainSettlement.sol) | Solver CCTP 跨鏈墊付入帳 |
| ISolver | [ISolver.sol](file:///d:/penguin_data/code/X402_Topic/foundry/src/interface/ISolver.sol) | 官方 Solver 白名單、CCTP 墊付、流動性管理 |
| IDispute | [IDispute.sol](file:///d:/penguin_data/code/X402_Topic/foundry/src/interface/IDispute.sol) | 爭議開啟、證據提交、仲裁裁決、自動裁決 |

### 2.1 IRegistry — 供應商註冊與質押

```
Functions (9):
├── registerProvider(endpointUrl, pubKey, openapiURI, stakeAmount)  [USDC approve 模式]
├── updateProvider(endpointUrl, isActive, openapiURI)
├── initiateUnstake()                                               [7 天冷卻期]
├── completeUnstake()
├── slash(provider, amount, evidenceHash, disputeId)                [僅限 IDispute 合約呼叫]
├── setMaxSlashPercentage(bps)                                      [Admin, basis points]
├── getProvider(address) → ProviderInfo
├── getActiveProviders(offset, limit) → (address[], total)
├── isProviderActive(address) → bool
├── getMinStake() → uint256
├── getMaxSlashPercentage() → uint256
└── getStakeToken() → address                                      [目前返回 USDC 地址]

Events (6):
├── ProviderRegistered(provider, endpointUrl, pubKey, stakeToken, stakeAmount, openapiURI)
├── ProviderUpdated(provider, endpointUrl, isActive, openapiURI)
├── ProviderUnstakeInitiated(provider, stakeAmount, cooldownEndTimestamp)
├── ProviderUnstaked(provider, amount)
├── ProviderSlashed(provider, slashedAmount, evidenceHash, disputeId)   [含爭議 ID]
└── MaxSlashPercentageUpdated(oldBps, newBps)

Struct:
└── ProviderInfo { endpointUrl, pubKey(X25519), stakeToken, stakeAmount, isActive, openapiURI, registeredAt, cooldownEnd }

修復:
  - slash() 限 IDispute 合約呼叫 (移除 owner/multisig 直接權限)
  - slash() 新增 disputeId 參數，強制與爭議案件綁定
  - 新增 maxSlashPercentage 配置，amount 不可超過 stakeAmount * maxSlashPercentage / 10000
```

### 2.2 IVault — 資金託管核心

```
EIP-712 Domain: { name: "X402Vault", version: "1", chainId, verifyingContract }

職責: 系統的資金信任錨點，唯一持有使用者/國庫 USDC 餘額的合約。
       其他合約 (IPaymentGateway, ICrossChainSettlement) 透過受限的
       creditUser / debitUser 方法操作餘額，不直接持有資金。

Structs:
├── WithdrawProof { account, amount, token, deadline, nonce }
└── BatchSettlementProof { provider, totalAmount, token, macaroonIdsHash, deadline, nonce }

Functions (19):
├── deposit(amount)                                                 [USDC 入金]
├── depositToken(token, amount)                                     [未來多幣種擴展]
├── providerWithdraw(amount, deadline, nonce, signature)            [需鏈上 nonce 驗證]
├── batchProviderWithdraw(totalAmount, macaroonIdsHash, deadline, nonce, signature)
├── userWithdraw(amount, deadline, nonce, signature)                [available_balance >= amount 即可]
├── withdrawTreasury(amount, to)                                    [僅限 owner/multisig]
├── executeDisputeRefund(disputeId, user, provider, refundAmount)   [僅限 IDispute 呼叫]
├── creditUser(user, amount)                                        [僅限 ICrossChainSettlement 呼叫]
├── creditTreasury(amount)                                          [僅限 ICrossChainSettlement 呼叫]
├── debitUser(user, amount)                                         [僅限 IPaymentGateway 呼叫]
├── addSupportedToken(token)                                        [未來擴展]
├── setDailyWithdrawLimit(limit)                                    [Admin, 0=無限制]
├── setAuthorizedContract(role, contractAddress)                     [Admin, 設定授權合約]
├── pause() / unpause()                                             [Admin, 緊急暫停]
├── getUserBalance(user) → uint256
├── getTreasuryBalance() → uint256
├── isNonceUsed(account, nonce) → bool
├── getAvailableLiquidity() → uint256
├── getDailyWithdrawLimit() → uint256
├── DOMAIN_SEPARATOR() → bytes32
├── isSupportedToken(token) → bool
├── getUSDCAddress() → address
├── isPaused() → bool
└── getAuthorizedContract(role) → address

Events (9):
├── Deposit(user, token, amount)
├── ProviderWithdrawn(provider, amount, nonce)
├── UserWithdrawn(user, amount, nonce)
├── TreasuryWithdrawn(to, amount, timestamp)
├── DisputeRefundExecuted(disputeId, user, refundAmount)
├── DailyWithdrawLimitUpdated(oldLimit, newLimit)
├── TokenAdded(token)
├── BalanceAdjusted(user, amount, isCredit, caller)
├── AuthorizedContractUpdated(role, contractAddress)
├── Paused(account)
└── Unpaused(account)

存取控制:
  - 任何人: deposit, depositToken
  - EIP-712 簽名持有者: providerWithdraw, batchProviderWithdraw, userWithdraw
  - IDispute 合約: executeDisputeRefund
  - ICrossChainSettlement: creditUser, creditTreasury
  - IPaymentGateway: debitUser
  - Owner/Multisig: withdrawTreasury, addSupportedToken, setDailyWithdrawLimit, setAuthorizedContract, pause, unpause
```

### 2.3 IPaymentGateway — 外部支付與 Gas 代付

```
EIP-712 Domain: { name: "X402PaymentGateway", version: "1", chainId, verifyingContract }

職責: 處理兩類支付場景，不直接持有資金，透過 IVault.debitUser() 扣款。
  1. 外部 x402 標準代付：使用者授權平台代為支付外部 x402 相容服務
  2. ERC-4337 Gas 代付：Paymaster 先墊付 ETH Gas，再從使用者 USDC 餘額扣除

Structs:
├── ExternalPaymentProof { user, to, amount, token, deadline, nonce }   [使用者 EIP-712 簽名]
├── GasPaymentInfo { user, paymaster, maxGasCostInToken, paymasterData } [ERC-4337 預留]
└── PaymentScheme { EXACT, UPTO }

Functions (6):
├── executeExternalPayment(user, to, amount, scheme, deadline, nonce, userSignature, x402PaymentData)
├── deductGasFromBalance(user, gasCostInToken)                      [ERC-4337 預留]
├── setPaymaster(paymaster)                                         [Admin]
├── setGateway(gateway)                                             [Admin]
├── getPaymaster() → address
├── getGateway() → address
└── getVault() → address

Events (2):
├── ExternalPaymentExecuted(user, to, token, amount)
└── GasPaidFromBalance(user, gasCostInToken, paymaster)

存取控制:
  - Gateway 地址: executeExternalPayment
  - Paymaster 合約: deductGasFromBalance
  - Owner/Multisig: setPaymaster, setGateway
```

### 2.4 ICrossChainSettlement — 跨鏈結算

```
職責: 專責處理 Solver 透過 Circle CCTP 進行的跨鏈墊付入帳。
       不直接持有使用者資金，透過 IVault.creditUser() / creditTreasury() 記帳。

Functions (4):
├── solverDeposit(intentId, solver, user, grossAmount, feeAmount, cctpMessageHash) [ISolver 呼叫]
├── isCctpMessageProcessed(cctpMessageHash) → bool                 [防偽造入帳]
├── getSolverPendingReimbursement(solver) → uint256
└── getVault() → address

Events (2):
├── SolverFunded(intentId, solver, user, grossAmount, netAmount, feeTaken)
└── CctpMessageProcessed(cctpMessageHash, intentId)

存取控制:
  - ISolver 合約: solverDeposit
```

### 2.5 ISolver — 官方 Solver 管理

```
Circle CCTP 整合流程:
  1. Solver Bot 監聽來源鏈 TokenMessenger.depositForBurn() → MessageSent 事件
  2. 等待來源鏈確認數 (ETH=12, L2=1) 防 Reorg
  3. 呼叫 ISolver.fulfillIntent() 在目標鏈墊付 → ICrossChainSettlement.solverDeposit()
  4. 從 Circle Iris API 取得 attestation
  5. 在目標鏈呼叫 MessageTransmitter.receiveMessage() mint USDC
  6. 呼叫 ISolver.confirmReimbursement() 歸還 Solver 本金

CCTP Domain IDs:
  0=Ethereum, 1=Avalanche, 2=Optimism, 3=Arbitrum, 6=Base, 7=Polygon

Functions (12):
├── addSolver(solver)                                              [Admin]
├── removeSolver(solver)                                           [Admin]
├── setFeeRate(feeBps)                                             [Admin, basis points]
├── setMinConfirmations(sourceDomain, minConfirmations)             [Admin, 按鏈設定]
├── depositLiquidity(amount)                                       [Solver, USDC]
├── withdrawLiquidity(amount)                                      [Solver]
├── fulfillIntent(FulfillIntent)                                   [Solver, 核心墊付]
├── confirmReimbursement(intentId, cctpNonce, amount)               [CCTP 報銷]
├── getSolverInfo(solver) → SolverInfo
├── isAuthorizedSolver(solver) → bool
├── getAuthorizedSolvers(offset, limit) → (address[], total)       [分頁查詢]
├── getFeeRate() → uint256
├── getMinConfirmations(sourceDomain) → uint256
├── isIntentFulfilled(intentId) → bool
└── getTotalAvailableLiquidity() → uint256

Structs:
├── SolverInfo { isAuthorized, totalLiquidity, availableLiquidity, pendingReimbursement, totalFulfilled, totalSpreadEarned, addedAt }
└── FulfillIntent { intentId, sourceDomain, destinationDomain, user, grossAmount, platformFee, solverSpread, cctpNonce, sourceBlockNumber, sourceBlockTimestamp }

修復:
  - getAuthorizedSolvers: 改為分頁查詢 (offset + limit)，防止 Gas 爆炸
  - SolverInfo: totalFeeEarned → totalSpreadEarned (命名統一)
  - FulfillIntent: feeAmount → platformFee + solverSpread (精細化費用結構)
```

### 2.6 IDispute — 爭議解決

```
爭議生命週期:
  OPENED → EVIDENCE_PERIOD (可設定，預設 48hr) → ARBITRATION → RESOLVED / REJECTED
  OPENED → EVIDENCE_PERIOD → AUTO_RESOLVED (供應商未回應)

Functions (8):
├── openDispute(macaroonId, reason, evidenceHash) → disputeId
├── submitEvidence(disputeId, evidenceHash)
├── resolveDispute(disputeId, resolution, refundAmount, slashAmount)  [仲裁者, refundAmount <= disputedAmount]
├── autoResolve(disputeId)                                            [任何人, 逾時觸發]
├── setEvidencePeriod(periodInSeconds)                                 [Admin, 動態調整]
├── getDispute(disputeId) → DisputeInfo
├── getMacaroonDispute(macaroonId) → (hasDispute, disputeId)
├── getProviderActiveDisputeCount(provider) → uint256
└── getEvidencePeriod() → uint256

Events (新增):
└── EvidencePeriodUpdated(oldPeriod, newPeriod)

Enums:
├── DisputeStatus { OPENED, EVIDENCE_PERIOD, ARBITRATION, RESOLVED, REJECTED, AUTO_RESOLVED }
├── DisputeReason { SERVICE_OFFLINE, SERVICE_TIMEOUT, QUALITY_MISMATCH, OVERCHARGE, DATA_BREACH, OTHER }
└── Resolution { FULL_REFUND, PARTIAL_REFUND, NO_REFUND, REFUND_AND_SLASH }

修復:
  - resolveDispute: 實作必須 require(refundAmount <= dispute.disputedAmount)
  - 新增 setEvidencePeriod: 支援動態調整證據期 (建議 24hr ~ 7 天)
  - 已開啟爭議不受新設定影響，僅對新爭議生效
```

---

## 3. Gateway API 介面

**完整規格**: [Gateway_interface.yaml](file:///d:/penguin_data/code/X402_Topic/Backend/docs/Gateway_interface.yaml)

### 端點總覽 (22 個)

| # | 方法 | 路徑 | 標籤 | 說明 |
|---|------|------|------|------|
| 1 | POST | `/auth/macaroon` | Auth | 簽發 L402 Macaroon 憑證 |
| 2 | POST | `/provider/report` | Settlement | 單筆用量回報與結算 |
| 3 | POST | `/provider/report/batch` | Settlement | 批次用量回報 |
| 4 | GET | `/user/{addr}/balance` | User | 查詢 USDC 餘額 (available + locked) |
| 5 | POST | `/user/{addr}/withdraw` | User | 申請出金 (取得 WithdrawProof) |
| 6 | GET | `/user/{addr}/transactions` | User | 鏈上交易歷史 |
| 7 | GET | `/user/{addr}/macaroons` | User | 憑證歷史 |
| 8 | POST | `/provider/{addr}/withdraw` | Provider | 供應商出金申請 |
| 9 | GET | `/provider/{addr}/balance` | Provider | 供應商待結算餘額 |
| 10 | GET | `/providers` | Discovery | 服務發現 (支援 tag/chainId 篩選) |
| 11 | GET | `/providers/{addr}` | Discovery | 單一供應商詳情 |
| 12 | GET | `/providers/{addr}/openapi` | Discovery | OpenAPI 規格快取 |
| 13 | POST | `/disputes` | Dispute | 開啟爭議 |
| 14 | GET | `/disputes` | Dispute | 爭議列表 |
| 15 | GET | `/disputes/{id}` | Dispute | 爭議詳情 |
| 16 | POST | `/disputes/{id}/evidence` | Dispute | 提交證據 |
| 17 | POST | `/disputes/{id}/resolve` | Dispute | 仲裁裁決 (Admin) |
| 18 | POST | `/disputes/{id}/auto-resolve` | Dispute | 自動裁決 (任何人) |
| 19 | GET | `/admin/solvers` | Solver | 查詢所有 Solver |
| 20 | GET | `/admin/solvers/{addr}` | Solver | 單一 Solver 詳情 |
| 21 | GET | `/admin/solvers/{addr}/intents` | Solver | Solver 墊付歷史 |
| 22 | POST | `/x402/external-pay` | x402 | 外部 x402 標準代付 |
| 23 | GET | `/health` | System | 健康檢查 |
| 24 | GET | `/admin/metrics` | System | 營運指標 (Admin) |
| 25 | POST | `/internal/webhook/chain-event` | System | Indexer 鏈上事件通知 |
| 26 | POST | `/internal/webhook/macaroon-expired` | System | 過期處理通知 |
| — | WS | `/ws` | WebSocket | 即時事件推播 (10 事件, 需認證) |

### 認證方式

| 對象 | 方式 | 說明 |
|------|------|------|
| 使用者 | EIP-712 簽名 | 每次請求攜帶 `signature` 欄位 |
| 供應商 | 錢包簽名 | `providerSignature` 欄位 |
| 管理員 | API Key | `X-Admin-Api-Key` header |
| 內部服務 | API Key | `X-Internal-Api-Key` header |
| 直連模式 | L402 | `Authorization: L402 <macaroon>` header |
| WebSocket | 首次訊息或 Token | 連線後第一條訊息必須認證或用 query param token |

### 統一錯誤碼表

| 錯誤碼 | HTTP | 說明 |
|--------|------|------|
| 40001 | 400 | 請求格式錯誤 |
| 40010 | 400 | 地址不符 EIP-55 |
| 40011 | 400 | 金額格式錯誤 |
| 40012 | 402 | USDC 餘額不足 |
| 40013 | 400 | 使用者 EIP-712 簽名失敗 |
| 40014 | 400 | 供應商簽名失敗 |
| 40015 | 400 | 金額超過圈存上限 |
| 40016 | 400 | 不支援的 chainId |
| 40020 | 403 | 供應商未註冊或停用 |
| 40030 | 403 | ~~使用者有進行中圈存~~ (已移除，改為 available_balance 檢查) |
| 40031 | 403 | 供應商有進行中爭議 |
| 40040 | 400 | 證據期已結束 |
| 40041 | 400 | 非爭議當事人 |
| 40042 | 400 | 未達自動裁決條件 |
| 40043 | 400 | 超過每日出金上限 |
| 40044 | 400 | 未達最低出金金額 |
| 40401 | 404 | Macaroon 不存在 |
| 40402 | 404 | 供應商不存在 |
| 40403 | 404 | 使用者不存在 |
| 40901 | 409 | 憑證已結算 (防重放, 冪等鎖 TTL=7 天) |
| 40902 | 409 | Nonce 已使用 |
| 40903 | 409 | 爭議已存在 |
| 42901 | 429 | 請求頻率超限 |
| 50001 | 500 | Redis 連線失敗 |
| 50002 | 500 | 簽名服務不可用 |

---

## 4. 資料庫 Schema

**完整規格**: [schema.prisma](file:///d:/penguin_data/code/X402_Topic/Backend/prisma/schema.prisma)

### 實體關聯圖 (ER Diagram)

此圖表展示了系統核心的 Data Table 結構與關聯性：

```mermaid
erDiagram
    User ||--o{ OnChainTransaction : "initiates"
    Provider ||--o{ OnChainTransaction : "relates_to"
    Solver ||--o{ OnChainTransaction : "executes"
    OnChainTransaction ||--o| SolverIntent : "links_to"

    User ||--o{ MacaroonTicket : "owns"
    Provider ||--o{ MacaroonTicket : "issues"

    Solver ||--o{ SolverIntent : "handles"

    MacaroonTicket ||--o| Dispute : "can_trigger"
    Dispute ||--o{ DisputeEvidence : "contains"

    User {
        varchar42 address PK
        bigint depositedTotal "USDC 微單位"
        bigint withdrawnTotal "USDC 微單位"
        bigint availableBalance "快照"
        bigint lockedBalance "快照"
        int nonce "防重放"
        int primaryChainId
    }
    
    Provider {
        varchar42 address PK
        string endpointUrl
        string pubKey "X25519"
        bigint stakeAmount "USDC 微單位"
        bigint pendingBalance "快照"
        int withdrawNonce "出金 nonce"
        boolean isActive
    }
    
    Solver {
        varchar42 address PK
        boolean isAuthorized
        bigint totalLiquidity "USDC 微單位"
        bigint availableLiquidity "USDC 微單位"
        bigint pendingReimbursement "USDC 微單位"
        int withdrawNonce "出金 nonce"
    }

    OnChainTransaction {
        uuid id PK
        string txHash "nullable"
        int chainId
        int logIndex "nullable"
        string type "Enum: TxType"
        string status "Enum: TxStatus"
        bigint grossAmount "USDC 微單位"
        uuid solverIntentId FK "nullable"
    }
    
    MacaroonTicket {
        string macaroonId PK
        bigint maxCapAmount "USDC 微單位"
        bigint actualAmount "USDC 微單位"
        string status "Enum: MacaroonStatus"
        timestamptz expiresAt
    }

    Dispute {
        uuid id PK
        string macaroonId UK
        string reason "Enum: DisputeReason"
        string status "Enum: DisputeStatus"
        bigint disputedAmount "USDC 微單位"
        timestamptz evidenceDeadline
    }
    
    DisputeEvidence {
        uuid id PK
        varchar42 submitterAddress
        string submitterRole
        string evidenceHash
    }

    SolverIntent {
        uuid id PK
        string intentId UK
        int sourceDomain
        int destinationDomain
        bigint platformFee "USDC 微單位"
        bigint solverSpread "USDC 微單位"
        string status "Enum: IntentStatus"
    }
    
    OutboxEvent {
        uuid id PK
        string aggregateType
        string eventType
        json payload
        boolean processed
    }

    BalanceSnapshot {
        uuid id PK
        string entityType
        varchar42 entityAddress
        boolean isConsistent
    }
    
    TreasuryLedger {
        uuid id PK
        string type "Enum: TreasuryTxType"
        bigint amount "USDC 微單位"
    }
    
    AuditLog {
        uuid id PK
        string action "Enum: AuditAction"
        varchar42 actorAddress
        string targetId
    }
    
    IndexerCursor {
        string id PK
        int chainId
        varchar42 contractAddress
        string eventName
    }
```

### Model 總覽 (14 個)

核心: `User` · `Provider` · `Solver` · `MacaroonTicket` · `OnChainTransaction` · `SolverIntent` · `Dispute` · `DisputeEvidence`

輔助: `TreasuryLedger` · `AuditLog` · `IndexerCursor`

一致性: `OutboxEvent` (Outbox Pattern) · `BalanceSnapshot` (Redis ↔ DB 對帳)

### v1.2 Schema 變更摘要

| 變更項 | 說明 |
|--------|------|
| 金額型別 | 所有 USDC 金額從 `String` 改為 `BigInt`（整數微單位, 1 USDC = 1000000），搭配 DB 層 `CHECK >= 0` 約束 |
| UUID 型別 | 所有 `@default(uuid())` 的 id 欄位加上 `@db.Uuid`，縮小索引並加速查詢 |
| 時間型別 | 所有 `DateTime` 改為 `@db.Timestamptz(3)` 避免跨時區錯誤 |
| 交易唯一性 | `OnChainTransaction.txHash` 移除 `@unique`，改為 `@@unique([chainId, txHash, logIndex])` 複合唯一鍵 |
| 地址型別 | 所有地址欄位統一標註 `@db.VarChar(42)` |
| Nonce 快照 | `Provider` 與 `Solver` 新增 `withdrawNonce` 欄位，與 Redis `nonce:withdraw:{addr}` 同步 |
| 索引補強 | 新增 `userAddress + createdAt`、`providerAddress + createdAt` 等分頁查詢索引；`tags`/`supportedChains` 加 GIN 索引 |
| CHECK 約束 | 透過 [001_check_constraints.sql](file:///d:/penguin_data/code/X402_Topic/Backend/prisma/migrations/001_check_constraints.sql) 加入金額非負與業務不變式約束 |
| Outbox Worker | 明確標註 `FOR UPDATE SKIP LOCKED` 查詢模式 |

### Enum 總覽 (10 個)

⚠️ 所有 Enum 同步於 Solidity 合約 / Gateway API / DB，修改任一層需同步

`TxStatus` · `TxType` · `MacaroonStatus` · `TreasuryTxType` · `DisputeStatus` · `DisputeReason` · `DisputeResolution` · `IntentStatus` · `AuditAction`

---

## 5. Redis Key 結構

**完整規格**: [Redis_key_struct.txt](file:///d:/penguin_data/code/X402_Topic/Backend/docs/Redis_key_struct.txt)

### 命名空間前綴 (v1.2 新增)

所有 Key 統一加上 `x402:v1:` 前綴（下表省略前綴以保持可讀性）。已實作統一的 [keyBuilder](file:///d:/penguin_data/code/X402_Topic/Backend/src/redis/keyBuilder.js) 工具函式，根據環境自動切換前綴 (`x402:v1:` / `x402:v1:dev:` / `x402:v1:test:`)。

### Key Pattern 總覽 (21 個, A~U)

所有金額統一為 **USDC 整數微單位**（如 `"1000000"` = 1 USDC）。數據權威層級: 鏈上 > PostgreSQL > Redis (純快取)。

| Key | Type | TTL | 用途 |
|-----|------|-----|------|
| A. `user:{addr}:available_balance` | String | ∞ | USDC 可用餘額 (微單位) |
| B. `macaroon:{id}:locked` | Hash | TTL=憑證過期 | 圈存資金 (含 chainId/providerAddress)。⚠️ 需設定 `notify-keyspace-events Ex` + Cron fallback |
| C. `provider:{addr}:pending_balance` | String | ∞ | 供應商待結算 USDC (微單位) |
| D. `provider:{addr}:metadata` | Hash | 3600s | 供應商元數據快取 |
| E. `user:{addr}:locked_balance` | String | ∞ | 圈存總額聚合 (微單位) |
| F. `idempotent:settle:{id}` | String | **7 天** | 防雙重結算 (含 Lua Script 互斥保護) |
| G. `solver:{addr}:liquidity` | String | ∞ | Solver 總 USDC 流動性 (微單位) |
| H. `solver:{addr}:chain:{id}:liquidity` | String | ∞ | Solver 分鏈流動性 (微單位) |
| I. `nonce:withdraw:{addr}` | String | ∞ | 出金 Nonce 計數器（同步 DB: User.nonce / Provider.withdrawNonce / Solver.withdrawNonce） |
| J. `ratelimit:{routeId}:{addr}` | String | 60s | API 速率限制（routeId 為固定路由 ID，避免 Key 爆炸） |
| K. `lock:user:{addr}:withdraw` | String | 30s | 分散式互斥鎖 |
| L. `providers:active` | Sorted Set | ∞ | 活躍供應商索引 |
| M. `providers:chain:{id}` | Set | ∞ | 鏈別供應商索引 |
| N. `provider:{addr}:openapi_spec` | String | 3600s | OpenAPI 規格快取 |
| O. `indexer:event:{chain}:{tx}:{log}` | String | 24h | Indexer 事件冪等 |
| P. `dispute:freeze:provider:{addr}` | String | ∞ | 爭議凍結標記 |
| Q. `dispute:{id}:status` | Hash | ∞ | 爭議狀態快取 |
| R. `solver:intent:{intentId}` | Hash | 24h | Solver 意圖追蹤 |
| S. `cctp:attestation:{msgHash}` | String | 3600s | CCTP Attestation 快取 |
| T. `gas:deducted:{addr}:total` | String | ∞ | ERC-4337 Gas 扣除追蹤 |
| U. *Redis 災難重建 SOP* | — | — | 依 PostgreSQL 快照重建所有 Key 的標準流程（見完整規格） |

### Redis 操作層實作 (v1.2 已完成)

以上 20 個 Key Pattern (A~T) 及災難重建 (U) 均已實作完成，程式碼位於 [src/redis/](file:///d:/penguin_data/code/X402_Topic/Backend/src/redis)：

```
Backend/src/redis/
├── client.js              # Singleton 連線管理 (ioredis, 指數退避重連)
├── keyBuilder.js          # 統一 Key 前綴組裝 (20 個具名建構函式)
├── luaScripts.js          # 6 個原子 Lua Script (結算/圈存/鎖/限速)
├── index.js               # Barrel export + initialize()
├── services/
│   ├── balanceService.js      # A + E: 使用者餘額 (available + locked)
│   ├── macaroonService.js     # B + F: Macaroon 圈存 + 結算冪等
│   ├── providerService.js     # C + D + L + M + N: 供應商全功能
│   ├── solverService.js       # G + H + R + S: Solver 流動性 + 意圖追蹤
│   ├── nonceService.js        # I: 出金 Nonce
│   ├── rateLimiter.js         # J: API 速率限制 (Express 中介層)
│   ├── lockService.js         # K: 分散式鎖 (SET NX PX + Lua)
│   ├── disputeService.js      # P + Q: 爭議凍結 + 狀態快取
│   ├── indexerService.js      # O: 事件冪等追蹤
│   └── gasService.js          # T: Gas 代付追蹤
├── recovery.js            # U: 10 步災難重建 (支援 --dry-run)
└── test.js                # 整合測試 (50+ assertions)
```

使用方式：
```javascript
const redis = require('./src/redis');
await redis.initialize();

// 取得餘額
const { available, locked } = await redis.balance.getBalance('0x...');
// 結算 Macaroon
const result = await redis.macaroon.settle(macaroonId, { ... });
// 速率限制中介層
app.post('/auth/macaroon', redis.rateLimiter.createMiddleware('auth_macaroon'), handler);
```

---

## 6. Provider SDK 介面

### 中介軟體元件

```
Provider SDK (隨插即用 Middleware)
├── HTTP 攔截器 (Interceptor)
│   └── 檢查 Authorization: L402 <macaroon> → 402 Payment Required
│
├── 本地驗證器 (Local Verifier)
│   ├── 驗證 Macaroon 簽名 (Gateway 公鑰)
│   ├── 驗證 Caveats (效期/上限/供應商/鏈ID)
│   └── 零延遲，完全本地
│
├── X25519 E2EE 解密器
│   ├── 使用供應商 X25519 私鑰
│   ├── ECDH 密鑰交換 → 對稱加密金鑰
│   └── 解密 request body (Prompt 等敏感資料)
│
└── 非同步結算回報器
    ├── 單筆: POST /provider/report
    ├── 批次: POST /provider/report/batch (累積後送)
    └── 重試: 指數退避, 最多 5 次
```

### SDK → Gateway 回報格式

```json
// 單筆回報
POST /provider/report
{
  "macaroonId": "550e8400-e29b-41d4-a716-446655440000",
  "actualAmount": "450000",          // USDC, 6 decimals
  "providerSignature": "0x...",
  "usageBreakdown": [
    { "operationId": "chat-completion", "quantity": 1500, "unitPrice": "300", "subtotal": "450000" }
  ],
  "metadata": { "model": "gpt-4", "inputTokens": 500, "outputTokens": 1000 }
}
```

---

## 7. WebSocket 事件介面

**連線**: `wss://api.your-dapp.com/v1/ws`

### 認證 

連線後需先認證，支援兩種方式：

```json
// 方式 A: Query Parameter
// wss://host/v1/ws?token=<signed_auth_token>

// 方式 B: 首次訊息認證
{ "action": "auth", "address": "0xABC...", "signature": "0x...", "timestamp": 1716120000 }
// 成功回應:
{ "action": "authenticated", "address": "0xABC...", "timestamp": 1716120000 }
// 失敗: Server 斷開連線 (close code: 4001)
```

**訂閱權限**: 訂閱 `user:{address}` 需身份驗證符合 address；`system` 頻道無限制。

### 訂閱

```json
{ "action": "subscribe", "channels": ["user:0xABC...", "system"] }
```

### 事件清單 (10 個)

| # | 事件 | 觸發時機 | 主要 payload |
|---|------|----------|-------------|
| 1 | `balance_updated` | 餘額變動 | availableBalance, lockedBalance, trigger |
| 2 | `macaroon_settled` | 憑證結算完成 | macaroonId, settledAmount, refundedAmount |
| 3 | `macaroon_expired` | 憑證逾時解凍 | macaroonId, refundedAmount |
| 4 | `tx_confirmed` | 鏈上交易狀態變更 | txHash, type, status, confirmations |
| 5 | `provider_status_changed` | 供應商上下線 | providerAddress, isActive |
| 6 | `dispute_opened` | 爭議已開啟 | disputeId, macaroonId, reason, evidenceDeadline |
| 7 | `dispute_evidence_submitted` | 證據已提交 | disputeId, submitter, evidenceHash |
| 8 | `dispute_resolved` | 爭議已裁決 | disputeId, resolution, refundAmount, slashAmount |
| 9 | `dispute_auto_resolved` | 自動裁決 | disputeId, refundAmount |
| 10 | `solver_intent_fulfilled` | Solver 完成墊付 | intentId, solverAddress, grossAmount, netAmount |

---

## 8. 跨鏈流程 (Circle CCTP)

```mermaid
sequenceDiagram
    autonumber
    box rgb(227, 242, 253) 使用者層
    participant User as 使用者
    end
    box rgb(232, 245, 233) 區塊鏈網路
    participant SrcChain as 來源鏈
    participant DstChain as 目標鏈
    end
    box rgb(236, 239, 241) 基礎設施
    participant CCTP as Circle CCTP
    participant Iris as Iris API
    participant Solver as 官方 Solver
    participant Gateway as Gateway
    end

    User->>SrcChain: USDC.approve(TokenMessenger)
    User->>SrcChain: TokenMessenger.depositForBurn(amount, dstDomain, recipient, USDC)
    SrcChain-->>CCTP: MessageSent(message) 事件
    
    Note over Solver: 監聽 MessageSent, 等待確認數 (ETH=12, L2=1)

    Solver->>DstChain: ISolver.fulfillIntent(intent)
    DstChain->>DstChain: ICrossChainSettlement.solverDeposit() → IVault.creditUser() 入帳
    DstChain-->>Gateway: Indexer 同步 → Redis INCRBY user balance

    Note right of User: 使用者即時可用 (< 10秒)

    Solver->>Iris: GET /attestations/{messageHash}
    Iris-->>Solver: attestation (簽名證明)
    
    Solver->>DstChain: MessageTransmitter.receiveMessage(message, attestation)
    DstChain-->>DstChain: USDC mint → Solver 本金歸還
    Solver->>DstChain: ISolver.confirmReimbursement(intentId, cctpNonce, amount)
```

---

## 9. 爭議解決流程

```mermaid
sequenceDiagram
    autonumber
    box rgb(227, 242, 253) 參與方
    participant User as 使用者
    participant Provider as 供應商
    end
    box rgb(243, 229, 245) 後端系統 (Gateway)
    participant Gateway as Gateway
    participant Redis as Redis
    participant PG as PostgreSQL
    end
    box rgb(232, 245, 233) 區塊鏈網路
    participant Chain as IDispute
    end

    User->>Gateway: POST /disputes { macaroonId, reason, evidenceHash }
    Gateway->>Chain: openDispute(macaroonId, reason, evidenceHash)
    Gateway->>Redis: SET dispute:freeze:provider:{addr}
    Gateway->>Redis: HSET dispute:{id}:status
    Gateway->>PG: INSERT Dispute + DisputeEvidence

    Note over User,Provider: 48 小時證據收集期

    User->>Gateway: POST /disputes/{id}/evidence
    Provider->>Gateway: POST /disputes/{id}/evidence
    Gateway->>PG: INSERT DisputeEvidence

    alt 供應商有回應
        Note over Gateway: 進入 ARBITRATION
        Gateway->>Chain: resolveDispute(resolution, refundAmount, slashAmount)
        Chain->>Chain: IVault.executeDisputeRefund()
        opt REFUND_AND_SLASH
            Chain->>Chain: IRegistry.slash(provider, slashAmount, evidenceHash, disputeId)
        end
    else 供應商逾時未回應
        Note over Gateway: 任何人可觸發
        User->>Gateway: POST /disputes/{id}/auto-resolve
        Gateway->>Chain: autoResolve(disputeId) → 全額退款
    end

    Gateway->>Redis: DEL dispute:freeze:provider:{addr}
    Gateway-->>User: WebSocket: dispute_resolved / dispute_auto_resolved
```

---

## 10. x402 標準兼容設計

### x402 Payment Header 格式

```json
{
  "version": "x402-v1",
  "scheme": "exact | macaroon | l402",
  "network": "eip155:11155111",        // CAIP-2 格式
  "token": "0xA0b86991c...",           // USDC 地址
  "amount": "500000",                  // USDC 6 decimals
  "recipient": "0x...",
  "proof": "<macaroon_or_txhash>",
  "extra": {}                          // 版本升級擴展欄位
}
```

### 兼容原則

1. **協議版本化**: `X-Payment-Version: x402-v1`
2. **付款方案抽象**: Gateway 內部 Payment Scheme 插件層
3. **網路標識**: CAIP-2 (`eip155:{chainId}`)
4. **向後兼容**: 新版必須支援舊版格式

---

## 11. ERC-4337 帳戶抽象整合

```
預留介面 (依節點供應商方案啟用):

IPaymentGateway:
├── deductGasFromBalance(user, gasCostInToken)   [Paymaster 專用, 透過 IVault.debitUser 扣款]
├── setPaymaster(paymaster)                       [Admin 設定]
├── getPaymaster() → address                      [查詢]
└── GasPaymentInfo struct                         [UserOp 附加資料]

Redis:
└── gas:deducted:{addr}:total                     [累計 Gas 扣除]

流程:
  1. 使用者透過嵌入式錢包建立 UserOperation
  2. Paymaster 評估是否代付 Gas
  3. 若代付 → 先墊付 ETH Gas
  4. 交易完成後 → Paymaster 呼叫 deductGasFromBalance()
  5. 從使用者 USDC 餘額扣除等值費用
```
