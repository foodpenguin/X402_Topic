# X402 跨鏈微支付協議 — 介面設計總覽文件

> **閱讀順序（2026-11-08 更新）**：先讀 [§0 目前架構（v3）](#0-目前架構v32026-11-08)，那是現況。§1 以後是 **v2 的設計與歷史審查紀錄**，
> 保留作為背景；其中的架構圖、合約清單、端點數、Redis 熱帳本、WebSocket、ERC-4337 與跨鏈設計大多已不適用（差異見 §0.4）。
> 規則與介面的權威來源：協議規則以 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md)、端點以 [Gateway_interface.yaml](./Gateway_interface.yaml)、
> Redis 以 [Redis_key_struct.txt](./Redis_key_struct.txt) 為準；切換與恢復見 [Runbook_v3_Cutover.md](./Runbook_v3_Cutover.md)，
> 供應商整合見 [Provider_Guide_v3.md](./Provider_Guide_v3.md)。與本文件衝突時以上述文件為準。
>
> F16～F20 的 v3 實作與本機驗證證據（之後也在 Base Sepolia 以 t01～t06 驗證過；見 §0.5 關於測試網合約版本的說明）：
>
> | 項目 | v3 實作 | 本機證據 |
> |------|---------|----------|
> | F16 結算授權 | 逐筆三方簽名、階段一需 Gateway 結算附署、任何人可代送、不受 pause | `foundry/test/Settlement.t.sol`；`Backend/test/integration/e01`、`e04`、`e11` |
> | F17 憑證 | ECDSA 附署的 x402 v2 PaymentPayload，供應商離線可驗 | `test/unit/credential.test.js`；`e01`、`e11`（`scripts/provider-verify.js`） |
> | F18 爭議資金 | 保證金（由錢包）、對供應商保留爭議額、餘額不足由質押補足、不 revert | `foundry/test/Dispute.t.sol`；`e09` |
> | F19 Exit | 挑戰需未結算且在結算期限內、保留額自領取當下餘額扣除、申報額不得超過餘額 | `foundry/test/ExitManager.t.sol`；`e06`、`e10` |
> | F20 爭議綁定結算紀錄 | 只能對鏈上逐筆結算紀錄開爭議，72 小時窗口，必定可結案 | `foundry/test/Dispute.t.sol`；`e09` |

---

## 0. 目前架構（v3，2026-11-08）

本節描述目前程式的實際組成（基準：`FP` 分支 2026-11-08）。細節規則一律以 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md) 為準，這裡只做導覽。

### 0.1 架構圖

```mermaid
graph TD
    classDef client fill:#E3F2FD,stroke:#1E88E5,color:#0D47A1
    classDef gateway fill:#F3E5F5,stroke:#8E24AA,color:#4A148C
    classDef db fill:#FFF3E0,stroke:#FB8C00,color:#E65100
    classDef chain fill:#E8F5E9,stroke:#43A047,color:#1B5E20
    classDef provider fill:#E0F7FA,stroke:#00ACC1,color:#006064
    classDef ext fill:#FFFDE7,stroke:#FBC02D,color:#F57F17

    subgraph Clients["使用者端"]
        WEB["前端 Settle402<br/>官網＋主控台（含代理錢包頁 /agents）"]:::client
        AGENT["AI 代理<br/>sdk/agent 無頭代理<br/>或 examples/agent-mcp（MCP server）"]:::client
    end

    subgraph Provider["供應商（服務內容與傳輸自行決定）"]
        PMW["sdk/provider<br/>驗憑證、會話、回報、證據保存、自行結算"]:::provider
    end

    subgraph GW["Gateway（Backend/src）"]
        API["API /v1（Express）"]:::gateway
        IDX["Indexer（只用 safe 區塊）"]:::gateway
        WK["workers：settlementPoster、expiryCron、reclaimCron、reconciliation、<br/>exitChallenger、outboxWorker、gaslessRelayer、<br/>cctpWatcher、solverBot、cctpRelayer"]:::gateway
    end

    subgraph Store["資料"]
        PG["PostgreSQL<br/>權威鏈下帳本（D8）"]:::db
        RD["Redis<br/>可重建的投影與限流"]:::db
    end

    subgraph Chain["目標鏈（Base Sepolia 84532）"]
        VAULT["Vault（UUPS）"]:::chain
        REG["Registry"]:::chain
        DIS["Dispute"]:::chain
        EXIT["ExitManager"]:::chain
        SOLV["Solver（CCTP V2）"]:::chain
        DR["DepositRouter（無 owner、不可升級）"]:::chain
    end

    subgraph Src["來源鏈（Ethereum Sepolia）"]
        SR["SourceRouter（無 owner、不可升級）"]:::chain
        TM["Circle TokenMessengerV2"]:::ext
    end

    IRIS["Circle Iris（證明服務）"]:::ext
    UNI["Uniswap v3"]:::ext

    WEB -->|"REST"| API
    AGENT -->|"REST（prepare／簽發憑證、餘額、Gasless）"| API
    AGENT ==>|"x402 v2 HTTP：PAYMENT-SIGNATURE＋會話／Voucher"| PMW
    PMW -->|"用量回報、證據"| API
    PMW -.->|"Gateway 停機：自行 postSettlement"| VAULT
    WEB -.->|"入金、出金、Exit、爭議、depositFor（替代理入金）"| VAULT
    WEB -.-> EXIT
    WEB -.-> DIS

    API <--> PG
    API <--> RD
    IDX -->|"事件套用"| PG
    IDX -.->|"讀事件"| VAULT
    WK -->|"逐筆 postSettlement（附署）"| VAULT
    WK -->|"代送 EIP-3009 授權"| DR
    WK -->|"代送跨鏈燒毀"| SR
    WK -->|"墊付、報銷"| SOLV
    WK -->|"取證明"| IRIS

    DR -->|"depositFor"| VAULT
    DR --> UNI
    SR --> UNI
    SR --> TM
    TM -.->|"CCTP 訊息"| SOLV
    SOLV -->|"depositFor"| VAULT
    DIS --> VAULT
    DIS --> REG
    EXIT --> VAULT
```

### 0.2 組成

| 層 | 元件 | 位置 | 說明 |
|---|---|---|---|
| 合約 | Vault、Registry、Dispute、ExitManager | `foundry/src/` | UUPS 可升級（D21）；Vault 只持有 USDC（D9）；逐筆結算與 Exit 不受 pause（D16） |
| 合約 | Solver | `foundry/src/Solver.sol` | CCTP V2 墊付與報銷（D11 修訂）；入帳一律經 `Vault.depositFor`，不持有 Vault 角色 |
| 合約 | DepositRouter、SourceRouter | `foundry/src/` | Gasless（EIP-3009）與 Zap 的周邊合約（D10 修訂、規格 §13、§14）；無 owner、不可升級、不持有 Vault 角色 |
| 合約 | PaymentGateway | `foundry/src/PaymentGateway.sol` | 停用：`ROLE_PAYMENT_GATEWAY` 不授予（D10） |
| Gateway | API | `Backend/src/api/` | `/v1` 下約 40 條路徑（以 OpenAPI 為準）；簽發憑證（ECDSA 附署的 x402 v2 PaymentPayload）、帳本查詢、出金 proof、Gasless 代送、Zap 報價、跨鏈入金、x402 facilitator 端點 |
| Gateway | Indexer | `Backend/src/indexer/` | 只用 `safe` 區塊、偵測重組（D20）；掃描進度與套用進度分開 |
| Gateway | workers | `Backend/src/workers/` | 每小時有界批次結算（D19；交易重送狀態機見規格 §17）、到期、圈存回收、對帳、Exit 挑戰、outbox、Gasless 代送、跨鏈監看／墊付／轉送 |
| 資料 | PostgreSQL、Redis | `Backend/prisma/`、`Backend/src/redis/` | PG 是權威帳本；Redis 是可重建的投影與限流（D8） |
| 參考實作 | `sdk/provider` | `Backend/sdk/provider/` | 供應商 middleware：離線驗憑證、會話協議（§15）、用量回報、證據保存（FileStore）、Gateway 停機時自行結算 |
| 參考實作 | `sdk/agent` | `Backend/sdk/agent/` | 無頭代理：發現、詢價、圈存、呼叫、核對票根、依政策補充餘額；只依賴 ethers 與 Node 內建模組 |
| 參考實作 | `examples/agent-mcp` | `Backend/examples/agent-mcp/` | 代理錢包的 MCP server（stdio）：把 `sdk/agent` 包成 8 個工具，預算上限由程式強制；另有給人用的命令列（`init`、`withdraw`、`sweep`…）。見 [README](../examples/agent-mcp/README.md) 與 [規劃](../../AGENT_WALLET_PLAN_2026-11.md) |
| 參考實作 | 其他示範 | `Backend/examples/` | `provider-server.js`、`agent-demo.js`、`logging-proxy.js` |
| 前端 | Settle402 | `frontend/` | 官網與主控台：總覽、憑證、活動、代理錢包、入金（錢包／Gasless／跨鏈／Zap）、出金、Exit、爭議、供應商後台；結構見 [STRUCTURE.md](../../frontend/docs/STRUCTURE.md) |

### 0.3 主要流程（索引）

| 流程 | 規則 |
|---|---|
| 入金（同鏈、Gasless、Zap、跨鏈） | 規格 §12～§14 |
| 簽名、憑證簽發與狀態、會話、Voucher、票根 | 規格 §4、§8、§15 |
| 用量回報與兩階段結算（寬限期後供應商可自行送鏈） | 規格 §3、§5、§9（D13、D14） |
| 結算交易的重送與加價 | 規格 §17 |
| 爭議 | 規格 §6（D1～D3、D5） |
| Exit（含挑戰與釋放） | 規格 §1、§3 |
| 鏈下帳本與 Indexer | 規格 §7、§10 |
| 代理的預算上限 | `examples/agent-mcp/README.md`。因為鏈上結算不驗證 Voucher（規格 §15），代理端的每日上限以「當日開出的憑證圈存總額」計算，而不是已付金額 |

### 0.4 與 §1 以後（v2）的主要差異

| v2 的內容 | 目前 |
|---|---|
| Redis 熱帳本、Lua 記帳 | PostgreSQL 權威帳本，Redis 只是投影（D8） |
| HMAC Macaroon | ECDSA 附署的 x402 v2 PaymentPayload（名稱沿用 macaroon） |
| `postSettlementBatch`、Merkle 批次 | 逐筆 `postSettlement`，以 `macaroonId` 防重放（D13） |
| `ROLE_SETTLEMENT` | 結算無須許可，階段一需 Gateway 結算附署（D14） |
| `IPaymentGateway`、ERC-4337（§2.3、§11） | 停用；Gasless 改用 EIP-3009 加無特權代送者（D10 修訂、規格 §13） |
| `ICrossChainSettlement`、見證者報銷（§2.4、§8） | 已移除；改為 CCTP V2 加 Solver 墊付（D11 修訂、規格 §12） |
| WebSocket 事件（§7）、內部 webhook | 沒有實作；前端以 REST 輪詢 |
| 「22 個端點」（§3） | 約 40 條路徑，以 OpenAPI 為準 |
| x402 相容性結論（§10） | 已不成立：本專案的 `batch-settlement` 與官方 2026-05 合併的同名 scheme 內容不同，無法互通。見審查報告 `REVIEW_DOCS_X402_2026-11.md`（分支 `claude/lucid-thompson-gnaym6`） |

### 0.5 部署與信任假設

- 測試網：目標鏈 Base Sepolia（`chainId=84532`，部署區塊 47719129），來源鏈 Ethereum Sepolia。**目前部署的合約早於 2026-10-27 的修正**（FIX_PLAN 階段 3：Exit 挑戰釋放、雙簽補償、代送同意防重放），要重新部署才會反映；見 FIX_PLAN §7.6。
- 治理：單一 EOA owner，沒有 timelock（D17：測試網不部署），未經第三方審計。owner 可以升級、改派角色、更換附署者，等同能影響結算與 Exit；主網門檻見 TODO（TASK-SC-08、TASK-SC-12）。
- 主網：尚未部署，也沒有主網部署工具。

---

> 以下 §1～§15 為 v2（2026-07-16）的設計與歷史審查紀錄。

> **版本**: v2.0  
> **最後更新**: 2026-07-16  
> **適用範圍**: 區塊鏈 ↔ 後端 ↔ 前端 全介面  
> **定位**: **純支付介面 + 無須許可**。協議只做三件事——資金託管/結算（鏈上）、
> Macaroon 簽發與用量結算（鏈下）、爭議仲裁。資料傳輸方式完全出協議範圍，供應商自行決定。
>
> **v2.0 變更摘要**:
> - 定位改版：資料層（E2EE / Direct Mode 中繼）出協議，Provider SDK 降級為[結算協議規格](#6-結算協議規格)
> - 合約 P1 已實作：結算入帳 `postSettlementBatch`（修 F1）、爭議 LockAuthorization 雙簽綁定（修 F2）、
>   解質押爭議互鎖（修 F3）、`pubKey` 選填、`X402Types.sol` 共用 EIP-712 結構
> - DisputeReason 收窄為可客觀裁決的兩項：`OVERCHARGE` / `SERVICE_NOT_DELIVERED`
> - 新增[第 13 節：Gateway 實作規格](#13-gateway-實作規格)（服務拆分、失敗補償表、冪等鍵）
> - 新增[第 14 節：免信任出口協議](#14-免信任出口協議v2)（v2 Exit 設計）
> - **[第 10 節](#10-x402-標準兼容設計)依 x402 官方 v2 規格全面重寫**：確認本專案架構
>   即為 x402 `batch-settlement`（capital-backed）的一個 network binding；
>   同時發現缺陷 F6（外部代付扣款不轉帳）
> - **免信任出口協議已實作**：`ExitManager` + `Vault.executeExit` + Exit 挑戰服務，
>   exit 路徑納入償付 invariant
> - **Gateway、Indexer、Exit 挑戰服務已實作**：三根支柱（純支付介面/無須許可/免信任）
>   端到端可展示，合計 197 項測試（合約 130、Gateway 67）
> - 新增[第 15 節：系統審計報告](#15-系統審計報告)：四輪審計整合，累計發現並修復
>   15 個缺陷（F1~F15），含 1 個可直接掏空 Solver 合約的嚴重漏洞（F9）
> - 完整規劃背景見 [Refactor_Plan_Pure_Payment.md](./Refactor_Plan_Pure_Payment.md)

---

## 目錄

0. [目前架構（v3，2026-11-08）](#0-目前架構v32026-11-08)（現況）
1. [系統架構總覽](#1-系統架構總覽)（以下為 v2 歷史內容）
2. [智能合約介面 (區塊鏈層)](#2-智能合約介面)
3. [Gateway API 介面 (後端層)](#3-gateway-api-介面)
4. [資料庫 Schema (持久化層)](#4-資料庫-schema)
5. [Redis Key 結構 (熱帳本層)](#5-redis-key-結構)
6. [結算協議規格 (供應商整合)](#6-結算協議規格)
7. [WebSocket 事件介面 (即時通訊層)](#7-websocket-事件介面)
8. [跨鏈流程 (Circle CCTP)](#8-跨鏈流程)
9. [爭議解決流程](#9-爭議解決流程)
10. [x402 標準兼容設計](#10-x402-標準兼容設計)
11. [ERC-4337 帳戶抽象整合](#11-erc-4337-帳戶抽象整合)
12. [架構風險與設計約束](#12-架構風險與設計約束)
13. [Gateway 實作規格](#13-gateway-實作規格)
14. [免信任出口協議（v2）](#14-免信任出口協議v2)
15. [系統審計報告](#15-系統審計報告)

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

    subgraph Service["Provider (資料層出協議)"]
        SDK["結算協議實作<br/>(驗證 Macaroon + 簽名回執)"]:::provider
        AI["AI Service<br/>(傳輸方式自定)"]:::provider
        SDK -.->|"Call"| AI
    end

    subgraph Gateway["Gateway API Layer"]
        G["API Gateway<br/>(REST + WebSocket)"]:::gateway
    end

    subgraph Storage["Data & Hot-Ledger Layer"]
        REDIS["Redis<br/>(21 key patterns, A~U)<br/>熱帳本 + 快取"]:::db
        PG["PostgreSQL<br/>(15 models, 含 OutboxEvent)"]:::db
        WORKER["Outbox Worker<br/>(非同步同步)"]:::infra
        POSTER["Settlement Poster<br/>(每小時結算入帳)"]:::infra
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
    FE ==>|"L402 Macaroon (傳輸自定)"| SDK
    FE -.->|"deposit() / userWithdraw()"| VAULT
    FE -.->|"openDispute(雙簽)"| DIS

    SDK -->|"UsageReport / Withdraw"| G
    
    G <-->|"Write First (Outbox)"| PG
    G <-->|"Read (快取)"| REDIS
    PG -.->|"OutboxEvent"| WORKER
    WORKER -->|"冪等同步"| REDIS
    PG -.->|"已結算淨額"| POSTER
    POSTER -->|"postSettlementBatch()"| VAULT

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
| **產品定位** | **純支付介面**：資料傳輸出協議範圍 | 協議面 = 合約 + Macaroon 規格 + 結算 API；供應商用任何傳輸方式服務客戶 |
| **加入模式** | **免審核**：質押即上架、入金即消費 | 無審批流程；Indexer 監聽 `ProviderRegistered` 自動建檔；濫用防護靠質押 + 速率限制 + 爭議雙簽 |
| **信任模型** | **託管 + 免信任出口（分兩階段）** | v1 託管（Gateway 簽出金）+ 結算入帳壓縮信任；v2 Exit 逃生梯（[第 14 節](#14-免信任出口協議v2)） |
| 質押代幣 | **USDC (ERC-20)** | IRegistry 使用 approve + transferFrom 模式 |
| 結算代幣 | **USDC 優先**，預留多幣種擴展 | IVault 含 `addSupportedToken()` |
| 結算入帳 | **每小時 netting 上鏈** (`postSettlementBatch`) | 帳實誤差上限 = 單小時結算量；供應商鏈上餘額真實存在（修 F1） |
| 簽名證據 | **LockAuthorization + UsageReport (EIP-712)** | 簽發時使用者簽 + Gateway 附署；回報時供應商簽；爭議與 v2 Exit 共用同一證據格式 |
| E2EE 方案 | ~~X25519 必要~~ → **選填 metadata** | `Registry.pubKey` 允許空值；加密與否是供應商與客戶之間的事 |
| 跨鏈橋接 | **Circle CCTP** | depositForBurn → Iris Attestation → receiveMessage |
| Solver 模式 | **官方限定**（白名單） | 營運角色，不影響使用者/供應商的免審核性質 |
| Gas 代付 | **從 USDC 餘額扣**，預留 4337 介面 | Paymaster 預留介面，依節點商決定啟用 |
| 爭議解決 | **雙簽綁定 + 僅可客觀裁決項** | 開爭議須出示 LockAuthorization 雙簽（修 F2）；理由收窄為 OVERCHARGE / SERVICE_NOT_DELIVERED |
| 資料一致性 | **Outbox Pattern** | 先寫 PostgreSQL → Worker 同步 Redis，定期 BalanceSnapshot 對帳 |
| 數據權威層級 | **鏈上 > PostgreSQL > Redis** | Redis 在 Macaroon 生命週期內為即時熱帳本，其餘為快取；災難恢復可從 DB 重建（詳見 [第 12 節](#12-架構風險與設計約束)） |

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
| X402Types | [X402Types.sol](file://X402_Topic/foundry/src/lib/X402Types.sol) | 共用 EIP-712 結構庫：LockAuthorization、UsageReport |
| IRegistry | [IRegistry.sol](file://X402_Topic/foundry/src/interface/IRegistry.sol) | 供應商 USDC 質押、註冊（免審核）、服務發現 |
| IVault | [IVault.sol](file://X402_Topic/foundry/src/interface/IVault.sol) | 資金託管核心：入金、出金、結算入帳、國庫、Nonce、暫停控制 |
| IPaymentGateway | [IPaymentGateway.sol](file://X402_Topic/foundry/src/interface/IPaymentGateway.sol) | 外部 x402 代付、ERC-4337 Gas 代付 |
| ICrossChainSettlement | [ICrossChainSettlement.sol](file://X402_Topic/foundry/src/interface/ICrossChainSettlement.sol) | Solver CCTP 跨鏈墊付入帳 |
| ISolver | [ISolver.sol](file://X402_Topic/foundry/src/interface/ISolver.sol) | 官方 Solver 白名單、CCTP 墊付、流動性管理 |
| IDispute | [IDispute.sol](file://X402_Topic/foundry/src/interface/IDispute.sol) | 爭議開啟（雙簽綁定）、證據提交、仲裁裁決、自動裁決 |

### 2.0 X402Types — 共用 EIP-712 結構庫

```
EIP-712 Domain: { name: "X402", version: "1", chainId, verifyingContract: Vault 地址 }
  以 Vault（資金信任錨）為 verifyingContract，讓 Dispute 與 v2 ExitManager 驗證同一份簽名。

Structs:
├── LockAuthorization { user, provider, macaroonId(bytes32), maxCap, chainId, expiresAt, nonce }
│     簽署時機: 使用者請求 /auth/macaroon 時簽署，Gateway 以 attestation key 附署
│     用途:     爭議開啟的綁定證據（修 F2）；v2 Exit 挑戰時證明未結算圈存
│     映射:     macaroonId = keccak256(uuid string)，沿用 PG ↔ Solidity 映射規則
│
└── UsageReport { macaroonId(bytes32), actualAmount, reportedAt }
      簽署時機: 供應商回報結算 (/provider/report) 與回傳客戶端回執時簽署
      用途:     取代裸簽 providerSignature；OVERCHARGE 爭議的比對證據

Functions (internal library):
├── domainSeparator(vault) → bytes32
├── hashLockAuthorization(auth) / hashUsageReport(report) → bytes32
└── lockAuthorizationDigest(auth, vault) / usageReportDigest(report, vault) → bytes32
```

### 2.1 IRegistry — 供應商註冊與質押（免審核）

```
免審核原則: 質押 >= minStake 即上架，無任何審批。質押本身就是 sybil 防禦。

Functions (9):
├── registerProvider(endpointUrl, pubKey, openapiURI, stakeAmount)  [USDC approve 模式]
│     v2.0: pubKey 選填 — length == 0 (不提供) 或 32 bytes (X25519)
├── updateProvider(endpointUrl, isActive, openapiURI)
├── initiateUnstake()                                               [7 天冷卻期]
├── completeUnstake()
│     v2.0 (修 F3): 有進行中爭議時 revert Registry__HasActiveDisputes
│     不變式: COOLDOWN_PERIOD(7d) > MAX_EVIDENCE_PERIOD(7d 上限) 需保持仲裁緩衝
├── slash(provider, amount, evidenceHash, disputeId)                [僅限 IDispute 合約呼叫]
├── setMaxSlashPercentage(bps)                                      [Admin, basis points]
├── setDisputeContract(dispute) / setMinStake(minStake)             [Admin]
├── getProvider(address) → ProviderInfo
├── getActiveProviders(offset, limit) → (address[], total)
├── isProviderActive(address) → bool
└── getMinStake() / getMaxSlashPercentage() / getStakeToken() / getDisputeContract()

Events (6):
├── ProviderRegistered(provider, endpointUrl, pubKey, stakeToken, stakeAmount, openapiURI)
│     ← Indexer 監聽此事件自動建檔（免審核上架的機制基礎）
├── ProviderUpdated(provider, endpointUrl, isActive, openapiURI)
├── ProviderUnstakeInitiated(provider, stakeAmount, cooldownEndTimestamp)
├── ProviderUnstaked(provider, amount)
├── ProviderSlashed(provider, slashedAmount, evidenceHash, disputeId)   [含爭議 ID]
└── MaxSlashPercentageUpdated(oldBps, newBps)

Struct:
└── ProviderInfo { endpointUrl, pubKey(選填 X25519), stakeToken, stakeAmount, isActive, openapiURI, registeredAt, cooldownEnd }

修復記錄:
  - slash() 限 IDispute 合約呼叫 + disputeId 綁定 + maxSlashPercentage 上限 (v1.2)
  - completeUnstake() 爭議互鎖，防作惡後跑路逃脫 Slash (v2.0, F3)
  - pubKey 選填，E2EE 降為 metadata (v2.0)
```

### 2.2 IVault — 資金託管核心

```
EIP-712 Domain: { name: "X402Vault", version: "1", chainId, verifyingContract }

職責: 系統的資金信任錨點，唯一持有使用者/供應商/國庫 USDC 餘額的合約。
       其他合約 (IPaymentGateway, ICrossChainSettlement) 透過受限的
       creditUser / debitUser 方法操作餘額，不直接持有資金。

安全常數 (v2.0):
├── MAX_MACAROON_TTL = 3600 秒
│     Gateway 簽發憑證的 ttlSeconds 上限；v2 Exit 挑戰窗口的下界（安全參數）
└── Roles: ROLE_CROSS_CHAIN / ROLE_PAYMENT_GATEWAY / ROLE_DISPUTE
           / ROLE_SETTLEMENT (結算入帳, v2.0) / ROLE_EXIT (v2 ExitManager 預留)

Structs:
├── WithdrawProof { account, amount, token, deadline, nonce }
└── BatchSettlementProof { provider, totalAmount, token, macaroonIdsHash, deadline, nonce }

Functions:
├── deposit(amount)                                                 [USDC 入金, 免審核]
├── depositToken(token, amount)                                     [未來多幣種擴展]
├── providerWithdraw(amount, deadline, nonce, signature)            [需鏈上 nonce 驗證]
├── batchProviderWithdraw(totalAmount, macaroonIdsHash, deadline, nonce, signature)
├── userWithdraw(amount, deadline, nonce, signature)                [available_balance >= amount 即可]
├── postSettlementBatch(users[], debits[], providers[], credits[],  [v2.0, 修 F1]
│                        treasuryFee, batchRoot)                     [僅限 ROLE_SETTLEMENT]
│     每小時把鏈下已結算淨額批次上鏈:
│       - 不變式: Σdebits == Σcredits + treasuryFee (鏈上強制檢查)
│       - batchRoot = 批內 macaroonIds 的 Merkle root，作冪等鍵 + 審計錨點
│       - 逐筆檢查 _userBalances[user] >= debit
│       - 微支付明細不上鏈，只上 netting 淨額 → gas 可控
├── withdrawTreasury(amount, to)                                    [僅限 owner/multisig]
├── executeDisputeRefund(disputeId, user, provider, refundAmount)   [僅限 IDispute 呼叫]
├── creditUser(user, amount)                                        [僅限 ICrossChainSettlement 呼叫]
├── creditTreasury(amount)                                          [僅限 ICrossChainSettlement 呼叫]
├── debitUserToTreasury(user, amount)                               [僅限 IPaymentGateway 呼叫, v2.0]
│     v2.0 取代 debitUser（修 F7）：扣除額明確轉入國庫，不再憑空消失。
│      設計約束: 本合約不得存在任何「只減餘額、無對應去向」的函式。
├── addSupportedToken / setDailyWithdrawLimit / setAuthorizedContract
├── setWithdrawSigner(signer)                                       [v2.0: 發出 WithdrawSignerUpdated 事件]
├── pause() / unpause()                                             [Admin, 緊急暫停]
└── Views: getUserBalance / getTreasuryBalance / isNonceUsed / getAvailableLiquidity
           / getDailyWithdrawLimit / DOMAIN_SEPARATOR / isSupportedToken / getUSDCAddress
           / isPaused / getAuthorizedContract / getWithdrawSigner / isBatchPosted(batchRoot)

Events:
├── Deposit(user, token, amount)
├── ProviderWithdrawn(provider, amount, nonce)
├── UserWithdrawn(user, amount, nonce)
├── SettlementPosted(batchRoot, totalDebited, userCount, providerCount)   [v2.0]
├── WithdrawSignerUpdated(oldSigner, newSigner)                           [v2.0]
├── TreasuryWithdrawn(to, amount, timestamp)
├── DisputeRefundExecuted(disputeId, user, refundAmount)
├── DailyWithdrawLimitUpdated(oldLimit, newLimit)
├── TokenAdded(token)
├── BalanceAdjusted(user, amount, isCredit, caller)
├── AuthorizedContractUpdated(role, contractAddress)
└── Paused / Unpaused(account)

存取控制:
  - 任何人: deposit, depositToken
  - EIP-712 簽名持有者: providerWithdraw, batchProviderWithdraw, userWithdraw
  - ROLE_SETTLEMENT (Gateway 結算服務): postSettlementBatch
  - IDispute 合約: executeDisputeRefund
  - ICrossChainSettlement: creditUser, creditTreasury
  - IPaymentGateway: debitUserToTreasury
  - Owner: withdrawTreasury, addSupportedToken, setDailyWithdrawLimit,
           setAuthorizedContract, setWithdrawSigner, pause, unpause

已驗證不變式 (VaultInvariant.t.sol):
  Σ 所有帳戶餘額 + 國庫 == Vault 實際持有 USDC
  (invariant fuzz: 任意 deposit/postSettlement/withdraw/withdrawTreasury/deductGas 序列)
   任何會變動餘額的合約都必須納入 handler，否則同類缺陷會逃過檢測（見 §12.5）
```

### 2.3 IPaymentGateway — ERC-4337 Gas 代付結算

```
職責 (v2.0 縮減為單一): ERC-4337 Gas 代付結算。
  Paymaster 先墊付 ETH Gas → 呼叫本合約 → 透過 IVault.debitUserToTreasury()
  將等值 USDC 從使用者餘額轉入國庫 → 平台以國庫資金補償 Paymaster。
  本合約不直接持有資金。

v2.0 移除 executeExternalPayment（F6，見 §10.4 / §12.5）:
  1. 架構性不可行 — x402 `exact` scheme 要求付款方為持幣 EOA 簽署 EIP-3009；
     Vault 為合約且 USDC 不支援 ERC-1271，不可能作為 exact 付款方
  2. 舊實作扣使用者餘額但從未轉出 USDC，收款人收不到錢
  3. 代付外部服務與「純支付介面」核心定位無關
  → 一併移除 ExternalPaymentProof、PaymentScheme、EIP-712 domain、gateway 地址

Structs:
└── GasPaymentInfo { user, paymaster, maxGasCostInToken, paymasterData } [ERC-4337 預留]

Functions (4):
├── deductGasFromBalance(user, gasCostInToken)     [僅 Paymaster；扣款轉入國庫]
├── setPaymaster(paymaster)                        [Admin]
├── getPaymaster() → address
└── getVault() → address

Events (2):
├── GasPaidFromBalance(user, gasCostInToken, paymaster)
└── PaymasterUpdated(oldPaymaster, newPaymaster)   [v2.0 新增，可監控輪換]

存取控制:
  - Paymaster 合約: deductGasFromBalance
  - Owner/Multisig: setPaymaster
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
├── confirmReimbursement(intentId, cctpNonce, amount)               [僅報銷見證者, v2.0]
│     v2.0 三重防護（修 F9，舊版可被任意人掏空合約）:
│       1. msg.sender 必須為 _reimbursementReporter（Indexer / Solver Bot）
│          ※ 白名單 Solver 本身也不得自行報銷（利益衝突）
│       2. intent 級冪等：_reimbursedIntents 防重放
│       3. amount 必須等於 fulfillIntent 時鎖定的 _intentReimbursementDue
├── setReimbursementReporter(reporter)                              [Admin, v2.0]
├── isIntentReimbursed(intentId) → bool                             [v2.0]
├── getIntentReimbursementDue(intentId) → uint256                   [v2.0]
├── getReimbursementReporter() → address                            [v2.0]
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

Events (新增):
└── ReimbursementReporterUpdated(oldReporter, newReporter)          [v2.0, 可監控高權限角色輪換]

已驗證不變式 (SolverInvariant.t.sol, v2.0 新增):
  Σ 所有 Solver 的 availableLiquidity <= Solver 合約實際持有的 USDC
  （用 <= 因墊付後至 CCTP 到帳前資金在途；一旦超過即可提走他人本金）

修復:
  - getAuthorizedSolvers: 改為分頁查詢 (offset + limit)，防止 Gas 爆炸
  - SolverInfo: totalFeeEarned → totalSpreadEarned (命名統一)
  - FulfillIntent: feeAmount → platformFee + solverSpread (精細化費用結構)
  - confirmReimbursement 三重防護 (v2.0, F9 — 嚴重漏洞)
  - fulfillIntent 扣帳額改為實際轉出額 netAmount + platformFee (v2.0, F10 記帳漂移)
```

### 2.6 IDispute — 爭議解決（雙簽綁定）

```
免審核下的核心防線: 開爭議必須出示真實簽發的 Macaroon 證明，
虛構爭議在密碼學上不可能成立（修 F2）。

爭議生命週期:
  OPENED → EVIDENCE_PERIOD (1~7 天可設定) → ARBITRATION → RESOLVED / REJECTED
  OPENED → EVIDENCE_PERIOD → AUTO_RESOLVED (供應商未回應，全額退款)

安全常數:
└── DISPUTE_WINDOW = 14 天  [Macaroon 到期後仍可開爭議的窗口，防陳年舊帳]

Functions:
├── openDispute(auth: LockAuthorization, userSig, gatewaySig,       [v2.0 簽名]
│               reason, disputedAmount, evidenceHash) → disputeId
│     鏈上驗證:
│       1. msg.sender == auth.user                  (本人才能開)
│       2. ECDSA(userSig) == auth.user              (使用者確實授權過此圈存)
│       3. ECDSA(gatewaySig) == attestationSigner   (Macaroon 確實由 Gateway 簽發)
│       4. disputedAmount <= auth.maxCap            (損害上界 = 真實圈存上限)
│       5. now <= auth.expiresAt + DISPUTE_WINDOW   (時效)
│       6. macaroonId 未曾開過爭議                   (冪等)
├── submitEvidence(disputeId, evidenceHash)                           [僅當事人, 證據期內]
├── resolveDispute(disputeId, resolution, refundAmount, slashAmount)  [仲裁者, refundAmount <= disputedAmount]
├── autoResolve(disputeId)                                            [任何人, 逾時且供應商未回應]
├── setEvidencePeriod(periodInSeconds)                                [Admin, 1~7 天]
├── setGatewayAttestationSigner(signer)                               [Admin, v2.0 — 與 Vault withdrawSigner 分離（最小權限）]
├── getDispute(disputeId) → DisputeInfo
├── getMacaroonDispute(macaroonId) → (hasDispute, disputeId)
├── getProviderActiveDisputeCount(provider) → uint256                 [Registry 解質押互鎖引用]
├── getEvidencePeriod() / getDisputeWindow() / getGatewayAttestationSigner()

Events:
├── DisputeOpened(disputeId, macaroonId, user, provider, reason, amount)
├── EvidenceSubmitted(disputeId, submitter, evidenceHash)
├── DisputeResolved(disputeId, resolution, refundAmount, slashAmount, arbitrator)
├── DisputeAutoResolved(disputeId, refundAmount)
├── EvidencePeriodUpdated(oldPeriod, newPeriod)
└── GatewayAttestationSignerUpdated(oldSigner, newSigner)             [v2.0]

Enums:
├── DisputeStatus { OPENED, EVIDENCE_PERIOD, ARBITRATION, RESOLVED, REJECTED, AUTO_RESOLVED }
├── DisputeReason { OVERCHARGE, SERVICE_NOT_DELIVERED }               [v2.0 收窄]
│     OVERCHARGE:            收費超過回執 — 比對雙方簽名的 UsageReport 客觀裁決
│     SERVICE_NOT_DELIVERED: 已扣款但無供應商簽名回執 — 客觀可認定
│     ※ 服務品質等主觀申訴降級為鏈下信譽機制，不觸發鏈上退款
└── Resolution { FULL_REFUND, PARTIAL_REFUND, NO_REFUND, REFUND_AND_SLASH }

修復記錄:
  - resolveDispute 強制 refundAmount <= disputedAmount (v1.2)
  - openDispute 雙簽綁定 + disputedAmount 上界 + DISPUTE_WINDOW (v2.0, F2)
  - 攻擊防護測試: 偽造使用者簽 / 偽造附署 / 第三者代開 / 超額申報 全數 revert
```

---

## 3. Gateway API 介面

**完整規格**: [Gateway_interface.yaml](file://X402_Topic/Backend/docs/Gateway_interface.yaml)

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
| 13 | POST | `/disputes` | Dispute | 開啟爭議（附 LockAuthorization 雙簽） |
| 14 | GET | `/disputes` | Dispute | 爭議列表 |
| 15 | GET | `/disputes/{id}` | Dispute | 爭議詳情 |
| 16 | POST | `/disputes/{id}/evidence` | Dispute | 提交證據 |
| 17 | POST | `/disputes/{id}/resolve` | Dispute | 仲裁裁決 (Admin) |
| 18 | POST | `/disputes/{id}/auto-resolve` | Dispute | 自動裁決 (任何人) |
| 18a | GET | `/user/{addr}/macaroons/{id}/authorization` | User | **[v2.0 新增]** 取回 LockAuthorization + 雙簽（開爭議 / v2 Exit 挑戰用） |
| 19 | GET | `/admin/solvers` | Solver | 查詢所有 Solver |
| 20 | GET | `/admin/solvers/{addr}` | Solver | 單一 Solver 詳情 |
| 21 | GET | `/admin/solvers/{addr}/intents` | Solver | Solver 墊付歷史 |
| 22 | POST | `/x402/external-pay` | x402 | 外部 x402 標準代付 |
| 23 | GET | `/health` | System | 健康檢查 |
| 24 | GET | `/admin/metrics` | System | 營運指標 (Admin) |
| 25 | POST | `/internal/webhook/chain-event` | System | Indexer 鏈上事件通知 |
| 26 | POST | `/internal/webhook/macaroon-expired` | System | 過期處理通知 |
| — | WS | `/ws` | WebSocket | 即時事件推播 (10 事件, 需認證) |

### 認證方式（免審核原則）

使用者與供應商端點**全部採純簽名認證，無 API key、無註冊審批流程**。
Admin key 僅保留給營運監控與仲裁代理端點。

| 對象 | 方式 | 說明 |
|------|------|------|
| 使用者 | EIP-712 簽名 | 每次請求攜帶 `signature` 欄位；`/auth/macaroon` 的簽名結構固定為 `LockAuthorization`（鏈上可驗證） |
| 供應商 | EIP-712 簽名 | 結算回報的 `providerSignature` 結構固定為 `UsageReport`（v2.0 起，取代裸簽） |
| 管理員 | API Key | `X-Admin-Api-Key` header（僅 metrics / solver 監控 / 仲裁代理） |
| 內部服務 | API Key | `X-Internal-Api-Key` header（Indexer / Cron webhook） |
| 供應商驗證 Macaroon | L402 | `Authorization: L402 <macaroon>`（供應商本地驗證，見[第 6 節](#6-結算協議規格)） |
| WebSocket | 首次訊息或 Token | 連線後第一條訊息必須認證或用 query param token |

### v2.0 DTO 修訂摘要（對照 Gateway_interface.yaml 待同步項）

| DTO / 端點 | 修訂 |
|------------|------|
| `MacaroonRequest.signature` | 定義為使用者對 `LockAuthorization{user, provider, macaroonId, maxCap, chainId, expiresAt, nonce}` 的 EIP-712 簽名（domain: `X402`/`1`/chainId/Vault）。Gateway 先產生 macaroonId (UUID) 回給前端組簽，或改為兩段式：`POST /auth/macaroon/prepare` 回傳待簽 payload → 前端簽名 → `POST /auth/macaroon` 附簽提交 |
| `MacaroonResponse` | 新增 `lockAuthorization` + `userSignature` + `gatewayAttestation`（Gateway attestation key 的附署，開爭議必備）；`providerPubKey` 改為 nullable（選填 metadata） |
| `ReportUsageRequest.providerSignature` | 定義為供應商對 `UsageReport{macaroonId, actualAmount, reportedAt}` 的 EIP-712 簽名；新增 `reportedAt` 欄位 |
| `ReportUsageResponse` | 新增 `usageReportDigest`（回執憑據，客戶端可要求供應商提供同格式簽名回執） |
| `OpenDisputeRequest` | 改為 `{ lockAuthorization, userSignature, gatewayAttestation, reason, disputedAmount, evidenceHash, description?, evidenceURI? }`；`reason` enum 收窄為 `OVERCHARGE \| SERVICE_NOT_DELIVERED` |
| `DisputeResponse.reason` | enum 同步收窄 |
| `ProviderSummary.pubKey` / `ProviderDetail.pubKey` | 改 nullable |
| 新端點 `GET /user/{addr}/macaroons/{id}/authorization` | 回傳 `{ lockAuthorization, userSignature, gatewayAttestation }`；使用者遺失本地副本時取回爭議/Exit 證據（需 EIP-712 身份簽名） |
| 錯誤碼新增 | `40017` LockAuthorization 簽名無效、`40045` 超過爭議窗口 (DISPUTE_WINDOW)、`40046` 爭議理由不可裁決（舊 enum 值）、`40904` 結算批次已入帳 (batchRoot 重複) |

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
| 40051 | 400 | 代送手續費低於下限（Gasless，規格 v3 §13） |
| 40052 | 400 | EIP-3009 授權尚未生效或期限太近，無法代送 |
| 40053 | 402 | 錢包的 USDC 少於授權金額 |
| 40054 | 400 | 找不到換成 USDC 的路徑（Zap 報價，規格 v3 §14） |
| 40401 | 404 | Macaroon 不存在 |
| 40402 | 404 | 供應商不存在 |
| 40403 | 404 | 使用者不存在 |
| 40405 | 404 | 代送請求不存在 |
| 40901 | 409 | 憑證已結算 (防重放, 冪等鎖 TTL=7 天) |
| 40902 | 409 | Nonce 已使用 |
| 40903 | 409 | 爭議已存在 |
| 40909 | 409 | 對帳發現帳本高於鏈上餘額（或無法讀取鏈上餘額），暫停該帳戶（或全部）的簽發與出金，待對帳一致後自動解除（FIX_PLAN BP-1） |
| 42901 | 429 | 請求頻率超限 |
| 42902 | 429 | 此帳戶的代送額度已用完（排隊上限，或每日免費代送出金次數） |
| 50001 | 500 | Redis 連線失敗 |
| 50002 | 500 | 簽名服務不可用 |

---

## 4. 資料庫 Schema

**完整規格**: [schema.prisma](file:///X402_Topic/Backend/prisma/schema.prisma)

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
| CHECK 約束 | 透過 [001_check_constraints.sql](file://X402_Topic/Backend/prisma/migrations/001_check_constraints.sql) 加入金額非負與業務不變式約束 |
| Outbox Worker | 明確標註 `FOR UPDATE SKIP LOCKED` 查詢模式 |

### v2.0 Schema 規劃變更（待實作，P2 階段）

| 變更項 | 說明 |
|--------|------|
| `MacaroonTicket.userLockSignature` | `String?` — 使用者對 LockAuthorization 的 EIP-712 簽名（爭議/Exit 證據，**簽發當下即存，事後不可補**） |
| `MacaroonTicket.gatewayAttestation` | `String?` — Gateway attestation key 的 ECDSA 附署（與現有 `gatewaySignature` HMAC 分開存放） |
| `MacaroonTicket.lockNonce` | `BigInt` — LockAuthorization.nonce 快照 |
| `Provider.syncedFromChain` | `Boolean @default(true)` — 免審核原則標記：供應商建檔只能來自 Indexer 鏈上事件，禁止人工寫入路徑 |
| `Provider.pubKey` | 改為 `String?`（選填） |
| **新 Model `SettlementBatch`** | `{ id(uuid), batchRoot(unique), chainId, txHash?, status(PENDING/POSTED/FAILED), totalDebits(BigInt), totalCredits(BigInt), treasuryFee(BigInt), macaroonCount(Int), postedAt?, createdAt }` — Settlement Poster 每小時批次的審計記錄；`batchRoot` 對應鏈上冪等鍵 |
| **新關聯 `MacaroonTicket.settlementBatchId`** | `String? @db.Uuid` — 每筆已結算 Macaroon 歸屬哪個入帳批次（NULL = 尚未入帳）；Poster 以 `WHERE status='SETTLED' AND settlementBatchId IS NULL` 組批 |
| Enum `DisputeReason` | 收窄為 `OVERCHARGE / SERVICE_NOT_DELIVERED`（migration 需處理既有資料映射：SERVICE_OFFLINE/SERVICE_TIMEOUT → SERVICE_NOT_DELIVERED，其餘標記為 legacy 不可再開） |
| Enum `AuditAction` | 新增 `SETTLEMENT_BATCH_POSTED`、`LOCK_AUTH_ISSUED` |
| Enum `TxType` | 新增 `SETTLEMENT_POSTED` |

### Enum 總覽 (10 個)

所有 Enum 同步於 Solidity 合約 / Gateway API / DB，修改任一層需同步

`TxStatus` · `TxType` · `MacaroonStatus` · `TreasuryTxType` · `DisputeStatus` · `DisputeReason` · `DisputeResolution` · `IntentStatus` · `AuditAction`

---

## 5. Redis Key 結構

**完整規格**: [Redis_key_struct.txt](file://X402_Topic/Backend/docs/Redis_key_struct.txt)

### 命名空間前綴 (v1.2 新增)

所有 Key 統一加上 `x402:v1:` 前綴（下表省略前綴以保持可讀性）。已實作統一的 [keyBuilder](file://X402_Topic/Backend/src/redis/keyBuilder.js) 工具函式，根據環境自動切換前綴 (`x402:v1:` / `x402:v1:dev:` / `x402:v1:test:`)。

### Key Pattern 總覽 (21 個, A~U)

所有金額統一為 **USDC 整數微單位**（如 `"1000000"` = 1 USDC）。數據權威層級: 鏈上 > PostgreSQL > Redis (純快取)。

| Key | Type | TTL | 用途 |
|-----|------|-----|------|
| A. `user:{addr}:available_balance` | String | ∞ | USDC 可用餘額 (微單位) |
| B. `macaroon:{id}:locked` | Hash | TTL=憑證過期 | 圈存資金 (含 chainId/providerAddress)。 需設定 `notify-keyspace-events Ex` + Cron fallback |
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
| P. `dispute:freeze:provider:{addr}` | **Set** | ∞ | 爭議凍結（成員 = 進行中的 disputeId）。凍結 = 集合非空。v2.0 由 String 改為 Set（修 F8，見 [§12.6](#126-f8-爭議凍結標記併發缺陷v20-已修復)） |
| Q. `dispute:{id}:status` | Hash | ∞ | 爭議狀態快取 |
| R. `solver:intent:{intentId}` | Hash | 24h | Solver 意圖追蹤 |
| S. `cctp:attestation:{msgHash}` | String | 3600s | CCTP Attestation 快取 |
| T. `gas:deducted:{addr}:total` | String | ∞ | ERC-4337 Gas 扣除追蹤 |
| U. *Redis 災難重建 SOP* | — | — | 依 PostgreSQL 快照重建所有 Key 的標準流程（見完整規格） |

### Redis 操作層實作 (v1.2 已完成)

以上 20 個 Key Pattern (A~T) 及災難重建 (U) 均已實作完成，程式碼位於 [src/redis/](file://X402_Topic/Backend/src/redis)：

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

## 6. 結算協議規格

> **v2.0 定位轉變**: 原「Provider SDK 中介軟體」（HTTP 攔截器 + E2EE 解密器）廢除。
> 協議對供應商的要求縮減為**一份規格 + 約 100 行的參考實作**——供應商用任何語言、
> 任何傳輸方式（HTTP / WebSocket / gRPC / 自訂協定）服務客戶，協議只管三件事：
> **驗證、回報、回執**。

### 6.1 供應商必須實作的三件事

```
1. 驗證 (Verify) — 完全本地，零延遲
   輸入: Authorization: L402 <macaroon> (或供應商自訂的憑證傳遞方式)
   步驟:
     a. 驗證 Macaroon HMAC 鏈式簽名 (Gateway 根公鑰, rootKeyId 支援輪換)
     b. 驗證 Caveats:
        - expires_at  > now
        - max_amount  >= 本次預估費用
        - provider    == 自己的地址
        - chain_id    在自己支援的清單內
        - service_id  (選填) 符合被呼叫的服務
   輸出: 通過 → 提供服務；不通過 → 拒絕 (HTTP 場景回 402/401，其他傳輸自定)

2. 回報 (Report) — 非同步，不阻塞服務路徑
   POST /provider/report (單筆) 或 /provider/report/batch (<=50 筆)
   簽名: EIP-712 UsageReport { macaroonId, actualAmount, reportedAt }
         domain = { name:"X402", version:"1", chainId, verifyingContract: Vault }
   重試: 指數退避，最多 5 次；冪等 (Gateway 端 idempotent:settle:{id} 7 天鎖)
   時限: 必須在 Macaroon expiresAt 前回報，逾時圈存自動退回使用者 → 收入歸零

3. 回執 (Receipt) — 爭議防護，強烈建議
   完成服務後，把同一份 UsageReport EIP-712 簽名回傳給客戶端（傳輸方式不限）。
   意義:
     - 客戶端持有回執 → OVERCHARGE 爭議時可比對「回執金額 vs 回報金額」
     - 供應商持有回執副本 → SERVICE_NOT_DELIVERED 爭議時可自證已交付
     - 沒有回執的交付，爭議時視同未交付（autoResolve 對供應商不利）
```

### 6.2 回報格式（v2.0）

```json
// 單筆回報
POST /provider/report
{
  "macaroonId": "550e8400-e29b-41d4-a716-446655440000",
  "actualAmount": "450000",          // USDC, 6 decimals，不得大於 maxCapAmount
  "reportedAt": 1716120000,          // v2.0 新增，UsageReport 簽名欄位
  "providerSignature": "0x...",      // EIP-712 UsageReport 簽名（v2.0：取代裸簽）
  "usageBreakdown": [                // 選填，審計透明度
    { "operationId": "chat-completion", "quantity": 1500, "unitPrice": "300", "subtotal": "450000" }
  ],
  "metadata": { "model": "gpt-4", "inputTokens": 500, "outputTokens": 1000 }
}
```

### 6.3 資金到帳路徑（供應商視角）

```
回報成功 → Redis pending_balance 即時入帳 (鏈下)
         → 每小時 Settlement Poster 批次上鏈 postSettlementBatch() → Vault 鏈上餘額
         → 隨時可申請出金: POST /provider/{addr}/withdraw 取得 WithdrawProof → 鏈上 providerWithdraw()
注意: 出金上限 = 鏈上已入帳餘額（最多 1 小時延遲），非 Redis pending_balance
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

## 9. 爭議解決流程（v2.0 雙簽綁定）

**兩條開啟路徑（免審核原則）**：
- **路徑 A（便利）**: 經 Gateway API 代理上鏈——Gateway 只是代發交易，驗證邏輯全在鏈上
- **路徑 B（無許可）**: 使用者持 LockAuthorization + 雙簽**直接呼叫鏈上 `openDispute`**，
  完全不需要 Gateway 配合。這是免信任的關鍵性質：Gateway 拒絕服務不能阻止爭議。

**資料流原則（12.3 約束）**: 鏈上為唯一權威，PG/Redis 一律由 **Indexer 監聽事件回寫**，
Gateway 不在同一請求內同步寫三個系統。凍結狀態從 PG 爭議表推導，Redis flag 僅為加速快取。

```mermaid
sequenceDiagram
    autonumber
    box rgb(227, 242, 253) 參與方
    participant User as 使用者
    participant Provider as 供應商
    end
    box rgb(232, 245, 233) 區塊鏈網路
    participant Chain as IDispute
    end
    box rgb(243, 229, 245) 後端系統
    participant IDX as Indexer
    participant Gateway as Gateway
    participant PG as PostgreSQL
    participant Redis as Redis
    end

    Note over User: 取出簽發時保存的 LockAuthorization + userSig + gatewayAttestation<br/>(遺失可從 GET /user/{addr}/macaroons/{id}/authorization 取回)

    User->>Chain: openDispute(auth, userSig, gatewaySig, reason, disputedAmount, evidenceHash)
    Chain->>Chain: 驗雙簽 + disputedAmount <= maxCap + DISPUTE_WINDOW
    Chain-->>IDX: DisputeOpened 事件
    IDX->>PG: INSERT Dispute (權威回寫)
    IDX->>Redis: SET dispute:freeze:provider:{addr} + HSET dispute:{id}:status
    IDX->>Gateway: webhook → WebSocket: dispute_opened

    Note over User,Provider: 證據收集期 (1~7 天，預設 48hr)

    User->>Chain: submitEvidence(disputeId, evidenceHash)
    Provider->>Chain: submitEvidence(disputeId, evidenceHash)
    Note over Provider: 關鍵證據 = UsageReport 簽名回執<br/>(證明已交付 / 證明金額正確)
    Chain-->>IDX: EvidenceSubmitted → PG/Redis/WS 同步

    alt 仲裁裁決
        Gateway->>Chain: resolveDispute(resolution, refundAmount, slashAmount)  [仲裁者]
        Chain->>Chain: IVault.executeDisputeRefund()
        opt REFUND_AND_SLASH
            Chain->>Chain: IRegistry.slash(provider, slashAmount, evidenceHash, disputeId)
        end
    else 供應商逾時未回應
        User->>Chain: autoResolve(disputeId)  [任何人可呼叫，全額退款]
    end

    Chain-->>IDX: DisputeResolved / DisputeAutoResolved 事件
    IDX->>PG: UPDATE Dispute 終態
    IDX->>Redis: DEL dispute:freeze:provider:{addr} (冪等)
    IDX->>Gateway: webhook → WebSocket: dispute_resolved
```

**凍結一致性**: 若 Indexer 在 DEL freeze 前崩潰，供應商出金檢查採
「Redis flag 存在 → 回查 PG 爭議終態」的 fallback，凍結永遠可從權威層解除（修 12.3 風險）。

---

## 10. x402 標準兼容設計

> **v2.0 全面改寫**：本節依據 [x402 官方 v2 規格](https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md)
> （2026-07 查證）重寫。x402 已由 Coinbase 移交 **x402 Foundation** 治理，Cloudflare、
> Stripe、Google 等已投入實作，累計逾 1 億筆支付。舊版本節內容（`x402-v1` 字串版本號、
> 自創 `macaroon`/`l402` scheme）**與現行標準不相容，已作廢**。

### 10.1 關鍵發現：本專案 = x402 `batch-settlement` 的一個 network binding

x402 v2 定義三種 scheme，其中 **`batch-settlement`** 的規格描述與本專案架構高度重合：

> *"An AI agent pre-funds an on-chain escrow at session start. Each sub-cent API call
> produces a signed voucher drawn against that balance. The provider accumulates vouchers
> and redeems them in a single on-chain transaction."* — x402 batch-settlement spec

| x402 scheme | 價值移動時機 | 對應本專案 |
|-------------|--------------|-----------|
| `exact` | 每請求即時鏈上轉帳（EIP-3009） |  非本專案模型（見 §10.4） |
| `upto` | 即時轉帳，金額為授權上限內的實際值 | 概念近似 Macaroon，但仍是即時轉帳 |
| **`batch-settlement`** | **承諾即時、價值延後批次結算** |  **本專案即為此 scheme 的 capital-backed 實作** |

**生命週期對照**（spec 定義 Commit → Accumulate → Redeem）：

| x402 階段 | 本專案實作 |
|-----------|-----------|
| **Commit** | `deposit()` 預存 Vault（escrow）→ 使用者簽 `LockAuthorization` → 簽發 Macaroon（commitment） |
| **Accumulate** | 供應商本地驗證 Macaroon → 服務 → 簽 `UsageReport` 回報 → Redis `pending_balance` 累積 |
| **Redeem** | Settlement Poster 每小時 `postSettlementBatch()` 批次上鏈 |

**規格要求的 7 項 network binding 定義，本專案全數已具備**：

| # | x402 要求 | 本專案對應 | 狀態 |
|---|-----------|-----------|------|
| 1 | Commitment format | `X402Types.LockAuthorization`（EIP-712）+ L402 Macaroon | 已具備 |
| 2 | Verification rules | Macaroon HMAC + Caveats 本地驗證（[§6.1](#61-供應商必須實作的三件事)） | 已具備 |
| 3 | Storage behavior | Redis 熱帳本 + PG 權威；commitment identifier = `macaroonId` | 已具備 |
| 4 | Double-spend prevention | `idempotent:settle:{id}`(7d) + PG 樂觀鎖 + 鏈上 `batchRoot` 冪等（[§13.4](#134-冪等鍵總表)） | 已具備 |
| 5 | Commitment expiry | `expiresAt` / `MAX_MACAROON_TTL=3600`；逾時圈存自動退款 | 已具備 |
| 6 | Redemption | Settlement Poster 每小時觸發 `Vault.postSettlementBatch()` | 已具備 |
| 7 | Trust model | **capital-backed**（使用者自有資金存於 Vault escrow） | 已具備 |

**結論**：架構層面**已經是**合規的 x402 batch-settlement 實作，不需要改架構。
需要改的只有**線上格式（wire format）與 facilitator 端點**——見 §10.2。
且本專案額外提供標準未涵蓋的兩項能力：**供應商質押擔保**與**鏈上爭議仲裁**。

### 10.2 Wire Format 差異表（必須修正）

現行 [Gateway_interface.yaml](file://X402_Topic/Backend/docs/Gateway_interface.yaml) 與本文件舊版
使用的是 x402 v1 或自創格式，**與 v2 不相容**。P2 階段必須修正：

| 項目 | 現況（不相容） | x402 v2 標準 |
|------|---------------|--------------|
| 版本欄位 | `"version": "x402-v1"` (string) | `"x402Version": 2` (**number**) |
| scheme 值 | `"macaroon"` / `"l402"`（自創） | `"batch-settlement"`（註冊 scheme） |
| 金額欄位 | `maxAmountRequired`（v1 命名） | **`amount`**（v2 已改名） |
| 代幣欄位 | `token` | **`asset`** |
| 收款欄位 | `recipient` | **`payTo`** |
| 憑證欄位 | `proof` | `payload.signature` + `payload.authorization` |
| HTTP Headers | `X-PAYMENT` / `X-Payment-Version` | **`PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`**（v2 移除 `X-` 前綴） |
| 402 回應體 | 自訂 | `PaymentRequired{ x402Version, error?, resource{url,description?,mimeType?}, accepts[], extensions? }` |
| Facilitator 端點 | 僅 `/x402/verify` | **`POST /verify` + `POST /settle` + `GET /supported`**（缺兩個） |
| 驗證回應 | `{valid, txHash, ...}` | `VerifyResponse{ isValid, invalidReason?, payer? }` |
| 結算回應 | 無 | `SettleResponse{ success, errorReason?, payer?, transaction, network, amount?, extensions? }` |

**本專案作為 batch-settlement facilitator 的語意對應**：
```
POST /verify  → 驗證 LockAuthorization 簽名 + 使用者 available_balance 足額
                回應 { isValid: true, payer: <user address> }
POST /settle  → 不廣播交易，而是記錄 commitment（簽發 Macaroon / 接受 UsageReport）
                回應 { success: true, transaction: "", network: "eip155:...",
                       extensions: { commitmentId: <macaroonId> } }
                ※ spec 明訂 batch-settlement 的 settle 回傳 commitment identifier 而非 txHash
GET /supported → { kinds: [{ x402Version: 2, scheme: "batch-settlement",
                             network: "eip155:11155111" }], extensions: [], signers: {...} }
```

### 10.3 服務發現：Registry vs Bazaar

x402 的官方發現層 **Bazaar** 採「用 CDP facilitator 結算即自動編目」模式（`GET /list`）。
本專案的鏈上 `Registry` 是**去中心化替代方案**，且與免審核定位更一致：

| 面向 | x402 Bazaar | 本專案 Registry |
|------|-------------|----------------|
| 上架方式 | 經 CDP facilitator 結算後自動編目 | 鏈上質押即上架，Indexer 自動同步 |
| 信任來源 | facilitator 背書 | 鏈上質押金 + Slash 機制 |
| Sybil 防禦 | facilitator 把關 | 經濟成本（minStake） |
| 可攜性 | 綁定 facilitator | 任何人可讀鏈上狀態自建索引 |

**建議**：`GET /providers` 增設 Bazaar 相容的回應格式（`?format=x402-bazaar`），
讓標準 x402 agent 也能發現我們的供應商——單向相容成本極低。

### 10.4  無法相容的方向：作為 `exact` scheme 的付款方（含現存缺陷 F6）

**架構性阻礙**：x402 `exact` scheme 要求付款方簽署 EIP-3009 `transferWithAuthorization`，
簽名必須來自**持有 USDC 的 EOA**。本專案的 USDC 由 **Vault 合約**持有，而：
- 合約無法產生 ECDSA 簽名
- USDC 的 `transferWithAuthorization` **不支援 ERC-1271** 合約簽名驗證

→ **Vault 在架構上不可能成為 x402 `exact` 的付款方。**

**F6（新發現，高嚴重度）— `executeExternalPayment` 扣款但從未付款**

[PaymentGateway.sol](file://X402_Topic/foundry/src/PaymentGateway.sol) 的
`executeExternalPayment()` 驗簽後呼叫 `_vault.debitUser(user, amount)`，
而 [Vault.sol](file://X402_Topic/foundry/src/Vault.sol) 的 `debitUser()` **只遞減內部帳本，
不轉出任何 USDC**。整條路徑沒有任何 `safeTransfer` 到 `to` 地址。

後果：
1. 使用者餘額被扣，**外部服務商一分錢都收不到**
2. 被扣的 USDC 滯留 Vault，成為無歸屬的帳外盈餘
3. **破壞償付不變式**：`Σ 餘額 + 國庫 < Vault 實際持有`
   （現有 `VaultInvariant.t.sol` 未覆蓋 PaymentGateway 路徑，故未被測出）

**修復方向（三選一，P2/P3 決策）**：

| 方案 | 做法 | 評估 |
|------|------|------|
| **A. 熱錢包中繼**（建議） | Vault 新增 `ROLE_EXTERNAL_PAY` 授權 `withdrawTo(user, amount, hotWallet)`；平台熱錢包持 USDC，由其簽 EIP-3009 對外付款 | 可真正相容 x402 `exact`；代價是熱錢包風險敞口（需限額 + 監控） |
| **B. 直接轉帳** | `debitUser` 改為 `debitAndTransfer(user, amount, to)`，Vault 直接 `safeTransfer` 給收款人 | 最簡單、不破壞不變式；但只能付給「接受直接轉帳」的服務，**不符合 x402 exact 的簽名語意** |
| **C. 移除功能** | 刪除 `executeExternalPayment`，外部代付不在 v1 範圍 | 最誠實；純支付定位下，代付外部服務本就是次要場景 |

**建議採 C（v1）→ A（v2）**：目前功能是壞的且無測試覆蓋，與「純支付介面」核心定位無關，
先移除避免誤用；待有真實需求再以熱錢包方案正確實作。

### 10.5 相容性總結與行動項

| 角色 | 相容性 | 行動 |
|------|--------|------|
| **batch-settlement network binding**（核心定位） |  **架構已相容** | 修 wire format（§10.2）+ 補 `/settle`、`/supported` 端點 |
| **服務發現** |  需橋接 | `/providers` 增設 Bazaar 相容格式 |
| **`exact` scheme facilitator**（為他人結算） |  可加做 | 獨立模組：驗 EIP-3009 + 廣播交易，與 Vault 無關 |
| **`exact` scheme 付款方**（代付外部服務） |  **架構不相容** |  已採方案 C 移除（F6/F7 同時修復，見 [§12.5](#125-f6f7-扣款無去向缺陷v20-已修復)）。未來如需支援改以熱錢包中繼（方案 A） |
| **`upto` scheme** |  可加做 | Permit2 witness 模式，與現有 Macaroon 並行 |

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

---

## 12. 架構風險與設計約束

> **性質**: 本節記錄 v1.2 架構評估中識別出的結構性風險與必須遵守的設計約束。
> **重要**: 以下事項需在 Gateway API 實作**之前**確認解法，因為它們直接影響 Gateway 的實作形狀。

### 12.0 風險處理狀態總覽（v2.0 更新）

| 編號 | 風險 | 狀態 |
|------|------|------|
| F1 | Vault 缺「使用者→供應商」結算入帳路徑，供應商出金必 revert | 已修復 — `postSettlementBatch` + 端到端測試（[§2.2](#22-ivault--資金託管核心)） |
| F2 | Dispute 可被虛構爭議掏空供應商（免審核下致命） | 已修復 — LockAuthorization 雙簽綁定 + 四種攻擊路徑測試（[§2.6](#26-idispute--爭議解決雙簽綁定)） |
| F3 | 解質押可逃脫 Slash | 已修復 — `completeUnstake` 爭議互鎖（[§2.1](#21-iregistry--供應商註冊與質押免審核)） |
| F4 | UUPS 即時升級權 = 免信任後門 | 測試網階段暫緩（決策見規劃文件 §6）— **主網前置條件**: TimelockController (delay ≥ EXIT_WINDOW) |
| F6 | `executeExternalPayment` 扣使用者餘額但從未轉出 USDC | 已修復 — 採方案 C 移除整個函式（[§10.4](#104-️-無法相容的方向作為-exact-scheme-的付款方含現存缺陷-f6)） |
| F7 | `deductGasFromBalance` 同類缺陷：扣使用者 USDC 但 Paymaster 從未獲補償，資金滯留 Vault 成帳外盈餘 | 已修復 — 改用 `debitUserToTreasury` 明確轉入國庫；並移除 `debitUser` 這個 footgun（[§12.5](#125-f6f7-扣款無去向缺陷v20-已修復)） |
| F8 | 爭議凍結標記為 String 只存單一 disputeId，供應商多筆併發爭議時後者覆蓋前者，任一筆結案即解凍 | 已修復 — Key P 由 String 改為 Set（[§12.6](#126-f8-爭議凍結標記併發缺陷v20-已修復)） |
| **F9** | **`Solver.confirmReimbursement` 無存取控制、無冪等、金額不設限 → 可憑空灌爆流動性後提走真實 USDC** | 已修復 — 見證者授權 + intent 級冪等 + 金額鎖定（[§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復)） |
| F10 | `Solver.fulfillIntent` 實際轉出 `netAmount + platformFee` 但只扣帳 `netAmount`，每筆墊付產生 `platformFee` 的記帳漂移 | 已修復 — 扣帳額改為實際轉出額（[§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復)） |
| F11 | 六個 UUPS 合約皆無 `__gap` 儲存間隙 | 低風險，接受現狀 — 均為 leaf 合約，新增儲存一律 append（已於程式碼註解標明約束）；若未來出現繼承結構需補 gap |
| F12 | 災難重建未還原結算冪等鎖，Redis 全毀後 7 天內已結算憑證可被重放回報 | 已修復 — `recovery.js` 新增 step 6b（[§12.8](#128-f12-災難重建遺漏結算冪等鎖v20-已修復)） |
| F13 | 附署金鑰輪換會使**所有歷史附署失效** → 使用者失去爭議權、Gateway 失去挑戰權 | 已修復 — 改為有效金鑰集合 + 顯式撤銷（[§12.9](#129-f13-附署金鑰輪換摧毀歷史證據v20-已修復)） |
| F14 | 出金上限檢查在 RPC 失效時 fail-open（跳過檢查而非拒絕） | 已修復 — 改為 fail-closed，RPC 不可用時直接拒絕出金（見 [§15](#15-系統審計報告)） |
| F15 | `reclaimCron`（proof 逾期未上鏈的退款回收）規格已寫但未實作 | 已修復 — 新增 `workers/reclaimCron.js`（見 [§15](#15-系統審計報告)） |
| **F16** | **`postSettlementBatch` 扣款未綁定使用者授權：持結算角色者可扣任意使用者並經 exit 領出，惡意 Gateway 可架空逃生梯** | 規劃中 — 改為逐筆三方簽名驗證、無須許可代送（見 [Defect_Fix_Plan.md](./Defect_Fix_Plan.md) §2.1） |
| F17 | HMAC Macaroon 需分發 root key，與免審核矛盾，供應商無法安全地本地驗證 | 規劃中 — 憑證改為 LockAuthorization + Gateway ECDSA 附署（見 Defect_Fix_Plan.md §2.2） |
| F18 | 爭議賠付來源可被提光、仲裁無期限、凍結範圍為全部出金、無保證金 | 規劃中 — 質押補足、仲裁逾時、只保留爭議金額、保證金（見 Defect_Fix_Plan.md §2.3） |
| F19 | 單一帳戶餘額不足使整批結算 revert；exit 期間可持續簽發造成競態 | 規劃中 — 逐筆跳過、poster 預檢、挑戰篩選修正、exit 期間停止簽發（見 Defect_Fix_Plan.md §2.4） |
| F20 | 爭議金額只受 maxCap 限制，可對未結算（已退款）憑證求償，零成本掏空供應商 | 規劃中 — 開爭議須出示鏈上結算 Merkle 證明，上限為實際付款額（見 Defect_Fix_Plan.md §2.5） |
| 12.1 | 出金私鑰單點 | 緩解中 — 結算入帳把「無限自律信任」壓縮為單批次上限；根治靠 v2 Exit（[§14](#14-免信任出口協議v2)）；HSM 約束不變 |
| 12.2 | Redis 熱帳本定位 | 設計已修正 — 約束不變（AOF/HA/Cron 主機制）；結算入帳使鏈上每小時追上熱帳本 |
| 12.3 | 跨系統寫入無補償 | 設計已修正 — 爭議流程改為「鏈上 → Indexer 回寫」單向流（[§9](#9-爭議解決流程v20-雙簽綁定)）；全流程補償表見 [§13.3](#133-失敗補償表) |

### 12.1 出金簽名者信任模型（最高優先）

**現況**: [Vault.sol](file://X402_Topic/foundry/src/Vault.sol) 的所有出金路徑（`userWithdraw` / `providerWithdraw` / `batchProviderWithdraw`）均驗證**單一** `_withdrawSigner` 地址的 EIP-712 簽名。

**含義（必須誠實面對的定位）**:
- 「誰能領多少錢」實際由 Gateway 的鏈下帳本決定，鏈上僅驗章執行。對出金而言，真正的信任錨是 **Gateway 的出金私鑰**，而非鏈上狀態。
- 本系統定位為**託管系統（Custodial）+ 鏈上結算**，並非 trustless 協議。此定位對產品是可接受的，但不可對外宣稱 trustless。
- 出金私鑰洩漏 = 整個 Vault 可被榨乾，僅受 `dailyWithdrawLimit` 與 `pause()` 緩衝。

**設計約束**:

| # | 約束 | 說明 |
|---|------|------|
| 1 | 出金私鑰必須置於 **HSM / KMS**（如 AWS KMS、Cloud HSM），私鑰明文不得出現在應用程式記憶體 | 簽名服務獨立成最小化微服務，僅暴露「簽 WithdrawProof」單一介面 |
| 2 | 生產環境 `dailyWithdrawLimit` **不得為 0（無限制）** | 上限值 = 可接受的單日最大損失 |
| 3 | 簽名服務需獨立審計日誌（AuditLog）+ 異常出金告警（金額/頻率閾值） | 配合 `pause()` 形成止血鏈路 |
| 4 | 中期演進方向: 門檻簽名（threshold signature / MPC）或多簽 signer 輪換機制 | `setWithdrawSigner` 已支援輪換，輪換 SOP 需納入營運文件 |

### 12.2 Redis 的實際角色：熱帳本，而非純快取

**現況**: 簽發 Macaroon 的圈存（`TRANSFER_TO_LOCKED_SCRIPT`）與結算分帳（`SETTLE_SCRIPT`）均**先在 Redis 以 Lua Script 原子執行**，PostgreSQL 透過 Outbox 非同步跟上。在 Macaroon 生命週期內，Redis 是餘額的即時權威。

**含義**:
- 「Redis 純快取、掉了從 DB 重建」的說法僅對靜態資料（供應商元數據、OpenAPI 快取等）成立。
- 對圈存/結算路徑，Redis 掉資料的重建視窗內（PG 尚未透過 Outbox 同步的部分）可能造成**雙花或錯誤退款**。

**設計約束**:

| # | 約束 | 說明 |
|---|------|------|
| 1 | Redis persistence 必須開啟 **AOF（appendfsync everysec 以上）** | RDB-only 不可接受 |
| 2 | 生產環境必須有 HA 方案（**Sentinel 或 Cluster**），並明確定義 failover 時的寫入語義 | failover 期間應拒絕圈存/結算寫入（fail-closed），而非降級寫入 |
| 3 | Macaroon 過期解凍以 **Cron 掃描為主機制**，keyspace notification (`Ex`) 僅為加速通道 | keyspace notification 是 fire-and-forget，不得作為資金解凍的唯一觸發 |
| 4 | 災難重建（[recovery.js](file://X402_Topic/Backend/src/redis/recovery.js)）執行期間，Gateway 必須進入**維護模式**拒絕寫入 | 避免重建中的髒讀寫 |
| 5 | BalanceSnapshot 對帳頻率與不一致告警閾值需明訂於營運文件 | 對帳是託管系統的生命線 |

### 12.3 跨系統寫入缺乏補償機制（Saga）

**現況**: 部分流程由 Gateway 依序寫「鏈上 → Redis → PostgreSQL」多個系統（如爭議流程），中間任一步失敗沒有定義補償行為。

**已知具體風險**:
- `dispute:freeze:provider:{addr}`（TTL=∞）依賴流程結尾的 `DEL` 解除。若 Gateway 在鏈上裁決成功後、`DEL` 之前崩潰，供應商將被**永久凍結**。
- 「鏈上開爭議成功但 PG 寫入失敗」等路徑會造成三層狀態分歧。

**設計約束**:

| # | 約束 | 說明 |
|---|------|------|
| 1 | 凍結等業務狀態必須**可從 PostgreSQL / 鏈上狀態推導**，Redis flag 僅為加速快取 | 禁止以孤立的 Redis key 作為唯一狀態來源 |
| 2 | 涉及鏈上寫入的流程，統一採「**先寫 PG（含 OutboxEvent）→ 送鏈 → Indexer 回寫確認**」的單向流 | Gateway 不得在同一請求內同步寫三個系統 |
| 3 | 每個多步驟流程需定義**失敗補償表**（哪一步失敗、由誰補償、冪等鍵為何） | 於 Gateway 實作規格中逐流程列出 |
| 4 | 修復排程: Redis `disputeService` 的凍結判斷需增加 DB fallback | 對應約束 1 |

### 12.4 次要事項

| 事項 | 說明 | 處置 |
|------|------|------|
| Nonce 三份存放 | Redis 計數器 / DB 快照欄位 / 鏈上 used-nonce mapping。鏈上為權威，`isNonceUsed()` 是最終防線 | 接受現狀；DB 快照欄位僅供對帳，不參與業務判斷 |
| 報銷見證者為信任假設 | `confirmReimbursement` 依賴 `_reimbursementReporter` 誠實見證 CCTP 到帳。見證者作惡可虛增 Solver 流動性（上界 = 已 fulfill 但未報銷的 intent 總額） | 接受（Solver 本為營運角色）。損害有界且有 invariant 兜底；徹底解法為鏈上驗證 CCTP attestation，列 v2+ 議題 |
| Solver 白名單制 | 中心化，但 v1 務實選擇。CCTP 確認數、防 reorg、訊息去重已覆蓋 | 接受；去中心化 Solver 為 v2+ 議題 |
| Gateway 為最大執行風險 | 簽名服務、Outbox Worker、對帳邏輯（即本節 12.1~12.3 的解法）全部落在 Gateway 層 | 已依規格實作，見[第 13 節](#13-gateway-實作規格) |
| Key 管理未文件化 | 出金私鑰、Admin API Key、Internal API Key 的儲存/輪換 SOP 缺失 | 簽名服務規格見 [§13.5](#135-簽名服務規格)；營運 SOP 待辦 |

### 12.5 F6/F7 「扣款無去向」缺陷（v2.0 已修復）

**根因**：舊版 `Vault.debitUser(user, amount)` 只執行 `_userBalances[user] -= amount`，
**沒有任何資金去向**。兩個呼叫點都因此產生資損：

| 呼叫點 | 後果 |
|--------|------|
| `executeExternalPayment`（F6） | 使用者被扣款，**外部服務商一分錢都收不到**；USDC 滯留 Vault 成帳外盈餘 |
| `deductGasFromBalance`（F7） | 使用者被扣 Gas 費，**Paymaster 從未獲得補償**；同樣滯留成帳外盈餘 |

兩者皆破壞償付不變式（`Σ 餘額 + 國庫 < Vault 實際持有`）。

**修復**：

1. **F6 — 採方案 C 移除**：刪除 `executeExternalPayment` 及其 `ExternalPaymentProof`
   struct、`PaymentScheme` enum、EIP-712 domain 與 gateway 地址。理由不只是實作有 bug，
   更是架構性不可行（x402 `exact` 要求持幣 EOA 簽 EIP-3009，Vault 為合約且 USDC
   不支援 ERC-1271）。未來如有需求改以熱錢包中繼（方案 A）獨立實作。
   `PaymentGateway` 因此縮減為單一職責：ERC-4337 Gas 代付結算。

2. **F7 — 扣款必有去向**：`debitUser` → `debitUserToTreasury(user, amount)`，
   扣除額明確轉入國庫，平台再以國庫資金補償 Paymaster。

3. **結構性防護**：**`debitUser` 已從 Vault 完全移除**。系統中不再存在任何
   「只減餘額、無對應去向」的函式；此為 IVault 的明文設計約束，
   未來新增函式一律不得違反。

**為何長期未被發現 — 測試覆蓋的教訓**：
`VaultInvariant.t.sol` 原本只涵蓋 deposit / postSettlement / withdraw / withdrawTreasury，
**未涵蓋 PaymentGateway 路徑**，因此償付不變式從未在該路徑上被檢驗。

v2.0 已將 Gas 代付納入 invariant handler，並經**缺陷重現驗證**確認測試有效
（暫時還原 F7 後 invariant 立即失敗，差額正是被吞掉的扣款）。

> **設計約束**：任何會變動 Vault 餘額的合約都**必須**納入 `VaultInvariant` 的 handler，
> 否則同類缺陷會再次逃過檢測。覆蓋範圍即防護範圍。

### 12.6 F8 爭議凍結標記併發缺陷（v2.0 已修復）

**根因**：Redis Key P `dispute:freeze:provider:{addr}` 原為 **String**，只能存單一 disputeId。

**攻擊/故障情境**：
1. 使用者甲對供應商開爭議 A → `SET key = A`
2. 使用者乙對同一供應商開爭議 B → `SET key = B`（**A 被覆蓋**）
3. 爭議 B 先結案 → `DEL key`
4. **爭議 A 仍進行中，但供應商已解凍可自由出金** — 爭議退款的資金保障落空

災難重建 `recovery.js` 亦有同樣問題（每筆 `SET` 覆蓋前一筆），重建後只剩最後一筆爭議的凍結。

**修復**：Key P 改為 **Set of active disputeIds**
- 凍結狀態 = 集合非空（`SCARD > 0`）
- `freezeProvider` = `SADD`、`unfreezeProvider(addr, disputeId)` = `SREM`（**必須指定 disputeId**）
- `unfreezeProvider` 未帶 disputeId 時直接拋錯，杜絕無差別清空
- `recovery.js` 改用 `SADD` 正確累積
- SADD/SREM 天然冪等，符合 §13.4 的冪等要求

**同時實作 12.3 的權威層 fallback**：
`isProviderFrozen(addr, { verifyActive })` 可注入 PostgreSQL 查詢核對每筆爭議是否真的仍進行中，
已結案者自動從集合移除 —— Indexer 崩潰不會造成供應商永久凍結。
**verifier 拋錯時 fail-closed**（維持凍結），寧可誤擋不可誤放行資金。
redis 層不 import prisma，以 callback 注入維持分層純淨。

**Key P 型別變更屬 Schema 破壞性變更**：升級時既有 String key 必須刪除後由
`recovery.js` step 8 重建，或於部署前執行一次性轉換腳本。

### 12.7 F9 Solver 報銷函式可被任意人掏空（嚴重，v2.0 已修復）

> 本次審計發現的**最嚴重漏洞**：可直接提走 Solver 合約持有的真實 USDC。

**舊版 `Solver.confirmReimbursement(intentId, cctpNonce, amount)` 同時具備四項缺陷**：

| # | 缺陷 | 後果 |
|---|------|------|
| 1 | 無任何存取控制（僅 `nonReentrant`） | 任何 EOA 皆可呼叫 |
| 2 | 無冪等保護 | 同一 `intentId` 可無限次重放 |
| 3 | `amount` 由呼叫者自由指定並直接累加 `availableLiquidity` / `totalLiquidity` | 金額無上限 |
| 4 | 不驗證 USDC 是否真的入帳 | 純憑空記帳 |

**攻擊路徑**：
```
1. 等待任一 Solver 執行 fulfillIntent（或攻擊者自身為白名單 Solver）
2. confirmReimbursement(intentId, 0, 天文數字) — 重複呼叫
   → availableLiquidity 任意膨脹，完全不需要真實 USDC 入帳
3. withdrawLiquidity(膨脹後金額)
   → safeTransfer 提走合約內**所有** USDC，包含其他 Solver 的本金
```

**修復（三重防護）**：

1. **見證者授權**：新增 `_reimbursementReporter` 角色（`setReimbursementReporter`，onlyOwner）。
   `confirmReimbursement` 本質是對「CCTP 已在目標鏈 mint USDC」的鏈下見證，
   屬受信任的預言機角色。**白名單 Solver 本身也不得自行報銷**（利益衝突）。
2. **intent 級冪等**：`_reimbursedIntents[intentId]`，重放直接 revert。
3. **金額鎖定**：`fulfillIntent` 時將 `grossAmount` 寫入 `_intentReimbursementDue[intentId]`，
   報銷金額必須**完全相符**，呼叫者無法自訂。

新增 `ReimbursementReporterUpdated` 事件，此高權限角色的輪換可被鏈下監控。

### F10 Solver 墊付記帳漂移（v2.0 已修復）

追蹤 F9 的資金流時發現的第二個缺陷：

```
fulfillIntent 實際轉出:  netAmount + platformFee   (safeTransfer 至 Vault)
fulfillIntent 帳上扣除:  netAmount                  ← 少扣 platformFee
```

每筆墊付都讓帳上 `availableLiquidity` 比實際持有的 USDC 多出 `platformFee`。
長期累積後，Solver 可提走超過自己應得的金額，實際上是動用其他 Solver 的本金。

**修復**：扣帳額改為實際轉出額 `outlay = netAmount + platformFee`，
餘額檢查同步改為 `availableLiquidity >= outlay`。

**新增 Solver 償付不變式**（`SolverInvariant.t.sol`）：
```
Σ 所有 Solver 的 availableLiquidity <= Solver 合約實際持有的 USDC
```
用 `<=` 而非 `==`：墊付後至 CCTP 報銷到帳前資金在途，帳上低於實際持有屬正常；
但**一旦帳上超過實際持有，Solver 就能提走不屬於自己的錢**。

已經缺陷重現驗證：暫時還原 F10 後 invariant 立即失敗。

> **教訓（與 §12.5 同）**：Solver 合約長期持有真實 USDC 卻**從未有償付不變式檢驗**，
> F9 與 F10 都是在這個檢驗空白中存活下來的。
> **任何持有或記帳資金的合約都必須有對應的 invariant 測試。**

### 12.8 F12 災難重建遺漏結算冪等鎖（v2.0 已修復）

`recovery.js` 原本未重建 Key Pattern F (`idempotent:settle:{macaroonId}`)。
Redis 全毀後該鎖消失，**7 天內已結算的憑證可被供應商重放回報**。

PostgreSQL 的樂觀鎖（`UPDATE ... WHERE status='LOCKED'`）是最終防線，
但那是「事後擋下」；重建冪等鎖讓重放在進入結算邏輯前即被拒絕，屬縱深防禦。

**修復**：新增 `step6b_rebuildSettlementIdempotency`，
自 `MacaroonTicket WHERE status IN ('SETTLED','DISPUTED') AND settledAt > now() - 7 days`
重建，TTL 依 `settledAt` 起算的 7 天剩餘時間設定。

其餘未重建的 Key（metadata / OpenAPI 快取 / 各式鎖 / 限流 / indexer 去重 /
solver intent / CCTP attestation / gas 累計）經檢視均為**可自然重建或無資金風險**，維持現狀。

### 12.9 F13 附署金鑰輪換摧毀歷史證據（v2.0 已修復）

**根因**：`Dispute` 與 `ExitManager` 原本都以**單一地址等值比較**驗證 Gateway 附署：
```solidity
if (ECDSA.recover(digest, gatewaySig) != _gatewayAttestationSigner) revert;
```

附署是對「此 Macaroon 確由 Gateway 簽發」的**歷史事實見證**。
只認當前金鑰，等於一輪換金鑰就宣告所有既有附署無效：

| 受害方 | 後果 |
|--------|------|
| 使用者 | 無法對輪換前簽發的憑證開啟爭議 → **求償權被金鑰輪換剝奪** |
| 供應商 / 平台 | Gateway 無法以舊附署挑戰 exit → 使用者可帶著未結算圈存全額取回 |

**這與 §12.1 的安全要求直接衝突**：該節將金鑰輪換列為必要的安全控制，
但實作卻讓輪換成為破壞性操作 —— 規格與實作互相矛盾。

**修復**：改為**有效金鑰集合** `mapping(address => bool) _validAttestationSigners`
- `setGatewayAttestationSigner(new)`：設為當前金鑰並加入集合，**舊金鑰保持有效**
- `revokeAttestationSigner(old)`：顯式撤銷，且**不得撤銷使用中的金鑰**
- 驗證改為 `_validAttestationSigners[recovered]`

**輪換 SOP**（兩合約一致）：
```
1. setGatewayAttestationSigner(新金鑰)     — 新憑證改用新金鑰簽發
2. 等待舊金鑰簽發的憑證全數逾期:
     Dispute:     expiresAt + DISPUTE_WINDOW (14 天)
     ExitManager: expiresAt + EXIT_WINDOW    (48 小時)
   取兩者較長者 = 14 天 + 1 小時
3. revokeAttestationSigner(舊金鑰)
```

迴歸測試：`test_F13_rotatedSigner_oldAttestationStillDisputable` /
`test_F13_rotatedSigner_oldAttestationStillChallengeable` /
`test_F13_revokedSigner_*` / `test_F13_cannotRevokeActiveSigner`

---

## 13. Gateway 實作規格

> **狀態**: **已實作**（`Backend/src/{core,signer,api,workers,chain,indexer}/`）。
> 67 項測試通過，含 **EIP-712 跨語言一致性驗證**（JS digest 與鏈上 X402Types 位元級比對）。
> **技術棧**: Node.js + Express（沿用既有 Redis 層 [src/redis/](file://X402_Topic/Backend/src/redis)）+ Prisma + ethers.js v6
>
> 未實作項目: WebSocket Hub（§7）—— 見 [第 15 節](#15-系統審計報告)

### 13.1 進程拆分

```
Backend/src/
├── api/                    # ① API Server (Express)
│   ├── routes/             #    22+ REST 端點（見第 3 節）
│   ├── middlewares/        #    認證(EIP-712 驗簽)、速率限制(redis.rateLimiter)、requestId
│   └── ws/                 #    WebSocket Hub（第 7 節事件推播）
│
├── signer/                 # ② 簽名服務 (獨立最小化進程)
│   │                       #    僅暴露內部 RPC: signWithdrawProof / signLockAttestation
│   │                       #    金鑰: 環境變數(測試網) → KMS/HSM(主網前置)
│   └──                     #    每次簽名寫 AuditLog + 金額/頻率告警
│
├── workers/                # ③ 背景工作進程 (可獨立部署，WORKERS 環境變數選擇性啟動)
│   ├── outboxWorker.js     #    Outbox → Redis 冪等同步 (FOR UPDATE SKIP LOCKED, batch=50, 1s poll)
│   ├── settlementPoster.js #    每小時: 組批已結算 Macaroon → postSettlementBatch 上鏈
│   ├── expiryCron.js       #    每 60s: 掃 PG 過期 LOCKED Macaroon → 退款 (主機制)
│   ├── reclaimCron.js      #    proof 逾期未上鏈 → 查證 isNonceUsed 後安全退回餘額 (F15)
│   ├── exitChallenger.js   #    §14.4 Exit 挑戰服務：主動掃描未結算圈存並提交 challenge
│   └── reconciliation.js   #    每 10 分鐘: BalanceSnapshot 對帳 Redis ↔ PG，不一致告警
│                           #    注意: 只偵測不自動修復 —— 自動覆蓋會掩蓋根因
│
└── indexer/                # ④ Indexer (每鏈一實例) — 系統的資金入口
    │                       #    監聽 6 合約事件 → 確認數等待 → 雙層冪等 → 寫 PG → 同步 Redis
    │                       #    水位: IndexerCursor；去重: indexer:event:{chain}:{tx}:{log} + DB 複合唯一鍵
    ├── index.js            #    掃描迴圈、確認數、水位管理
    └── handlers.js         #    16 個事件處理器（全部冪等）
                            #    注意: 有事件處理失敗時**不推進水位**，下一輪重掃
```

**進程間依賴**: ①③④ 依賴 ②（簽名）與 Redis/PG；② 無任何外部依賴（攻擊面最小化）。
啟動順序（災難恢復同）: Indexer → Outbox Worker → API Server。

### 13.2 核心流程實作規格

寫入順序原則：**延遲敏感的走 Redis-first（簽發），錢真正移動的走 PG-first（結算）**。

```
[A] 簽發 Macaroon — POST /auth/macaroon (延遲敏感, Redis-first)
  1. 驗 LockAuthorization EIP-712 簽名 (使用者)
  2. 驗 provider 活躍 (Redis metadata, miss → PG → 鏈上)
  3. redis.balance.transferToLocked(user, maxCap)        [Lua 原子圈存, 不足→40012]
  4. redis.macaroon.createLock(macaroonId, ..., ttl)     [ttl <= MAX_MACAROON_TTL=3600]
  5. signer.signLockAttestation(auth)                     [Gateway 附署]
  6. PG 交易: INSERT MacaroonTicket(含 userLockSignature, gatewayAttestation)
              + OutboxEvent(MACAROON_ISSUED)
  7. 組 Macaroon (HMAC + caveats) → 回應
  失敗補償: 見 13.3-A

[B] 結算回報 — POST /provider/report (非同步場景, 錢移動, PG-first)
  1. 驗 UsageReport EIP-712 簽名 == macaroon.providerAddress
  2. 驗 actualAmount <= maxCapAmount (40015)
  3. PG 交易: UPDATE MacaroonTicket SET status=SETTLED, actualAmount, settledAt
              WHERE macaroonId=? AND status=LOCKED       [樂觀鎖: 影響行數=0 → 409/40901]
              + INSERT OutboxEvent(MACAROON_SETTLED)
  4. redis.macaroon.settle(...)                           [Lua: 冪等鎖+圈存互斥+分帳]
     4a. 若返回 MACAROON_EXPIRED → PG 回滾至 EXPIRED 處理 (罕見競態: 過期在 3~4 之間發生)
  5. 回應 + WS macaroon_settled
  ※ 若 4 失敗: OutboxWorker 重放 (冪等)，不阻塞回應——PG 已是權威

[C] 過期退款 — expiryCron (主機制) / expiryListener (加速)
  1. SELECT ... WHERE status='LOCKED' AND expiresAt < now()
  2. PG 交易: UPDATE → EXPIRED (樂觀鎖) + OutboxEvent(MACAROON_EXPIRED)
  3. redis.balance.releaseFromLocked + DEL macaroon lock (冪等, Outbox 兜底)
  4. WS macaroon_expired

[D] 出金 (使用者/供應商) — POST /{user|provider}/{addr}/withdraw
  1. lockService.acquire(lock:{type}:{addr}:withdraw, 30s)  [並發互斥]
  2. 驗身份簽名; 供應商加驗: 凍結檢查 (Redis flag → PG 爭議表 fallback, 修 12.3)
  3. 出金上限 = min(Redis 餘額, 鏈上餘額)                 [鏈上餘額有最多 1hr 入帳延遲]
  4. nonce = redis.nonce.getAndIncrement(addr); 同 PG 交易更新快照欄位
  5. redis.balance.decreaseAvailable / provider.decreasePending  [safeDecrby]
  6. PG: INSERT OnChainTransaction(PENDING) + AuditLog(WITHDRAW_SIGNED)
  7. signer.signWithdrawProof(...deadline=now+1hr)
  8. 回應 WithdrawProof; Indexer 監聽 UserWithdrawn/ProviderWithdrawn 確認終態
  逾期未上鏈: deadline 過後 reclaimCron 將扣掉的餘額退回 (nonce 已耗損, 安全)

[E] 結算入帳 — settlementPoster (每小時)
  1. PG 交易: SELECT macaroonId, userAddress, providerAddress, actualAmount, maxCapAmount
              FROM MacaroonTicket WHERE status='SETTLED' AND settlementBatchId IS NULL
              FOR UPDATE SKIP LOCKED LIMIT 500
  2. netting: Σ per-user debits(actual), Σ per-provider credits(actual - fee), treasuryFee
  3. batchRoot = merkleRoot(sorted macaroonIds); INSERT SettlementBatch(PENDING)
     + UPDATE MacaroonTicket SET settlementBatchId
  4. 上鏈 vault.postSettlementBatch(...)                   [from: ROLE_SETTLEMENT 熱錢包]
  5. Indexer 確認 SettlementPosted → SettlementBatch=POSTED + TxType=SETTLEMENT_POSTED
  失敗: tx revert → batch=FAILED, 解除 macaroon 歸屬, 下一輪重組
        (batchRoot 冪等: 同 root 重送安全 revert Vault__BatchAlreadyPosted)

[F] 入金/鏈上事件 — indexer
  1. 監聽 → 等確認數 (ETH=12, L2=1)
  2. 冪等: SETNX indexer:event:{chain}:{tx}:{log} + DB @@unique([chainId,txHash,logIndex])
  3. PG 交易: INSERT OnChainTransaction + UPDATE 快照 + OutboxEvent
  4. Redis INCRBY (Outbox 兜底) + webhook → WS
```

### 13.3 失敗補償表

每格式: 失敗點 → 影響 → 補償者 → 補償動作。

| 流程 | 失敗點 | 影響 | 補償者 | 補償動作 |
|------|--------|------|--------|----------|
| A 簽發 | 步驟 3 後崩潰（Redis 已圈存, PG 無記錄） | 使用者資金短暫多圈存 | macaroon TTL | lock key 到期自動釋放（expiryListener 收斂 locked_balance）；PG 無記錄 → 無憑證可用，無資損 |
| A 簽發 | 步驟 6 PG 寫入失敗 | 同上 | Gateway 同步補償 | 立即反向 Lua（release + DEL lock）→ 回 500；失敗則同上由 TTL 收斂 |
| B 結算 | 步驟 3 成功、4 失敗 | PG=SETTLED，Redis 帳未動 | OutboxWorker | 重放 settle Lua（冪等鎖防雙扣）直到成功；告警於重試 >5 |
| B 結算 | 4a 競態（過期先發生） | PG 已 SETTLED 但圈存已退 | Gateway | PG 更正為 EXPIRED + AuditLog + 通知供應商回報失敗（40901 語義） |
| C 過期 | 步驟 2 成功、3 失敗 | Redis 圈存未釋放 | OutboxWorker | 重放 release（冪等：以 PG status=EXPIRED 為準） |
| D 出金 | 步驟 5 成功、7 簽名失敗 | 使用者餘額已扣、無 proof | Gateway 同步補償 | 立即 INCRBY 退回 + nonce 作廢記錄 + 回 50002 |
| D 出金 | proof 簽出、使用者未上鏈 | 餘額已扣、鏈上未動 | reclaimCron | deadline 後查鏈上 isNonceUsed=false → 退回餘額 + Tx 標記 FAILED |
| E 入帳 | 步驟 3 成功、4 revert | batch 卡 PENDING | settlementPoster | 標 FAILED、解除歸屬、下輪重組新 batch（新 root）；連續失敗告警 |
| E 入帳 | 4 成功、5 前崩潰 | PG 不知已上鏈 | settlementPoster 啟動時 | 以 batchRoot 查鏈上 isBatchPosted() → 補記 POSTED（鏈上為權威） |
| 爭議 | Indexer 崩潰未 DEL freeze | 供應商凍結卡住 | 出金檢查 fallback | freeze flag 存在時回查 PG 爭議終態；已結案 → 放行 + DEL（見 §9） |
| 全域 | Redis 全丟 | 熱帳本消失 | recovery.js SOP | Gateway 進維護模式 → 10 步重建 → BalanceSnapshot 驗證 → 恢復（12.2 約束 4） |

### 13.4 冪等鍵總表

| 操作 | 冪等鍵 | 層 |
|------|--------|-----|
| 結算 | `idempotent:settle:{macaroonId}` (7 天) + `MacaroonTicket.status` 樂觀鎖 | Redis + PG 雙重 |
| 結算入帳 | `batchRoot` | 鏈上 (`isBatchPosted`) + PG unique |
| 出金 proof | `nonce` | 鏈上 `_usedNonces` (最終權威) + Redis 計數器 |
| 鏈上事件 | `{chainId}:{txHash}:{logIndex}` | Redis SETNX + PG 複合唯一鍵 |
| 爭議開啟 | `macaroonId` | 鏈上 `_macaroonToDispute` + PG unique |
| Outbox 事件 | `OutboxEvent.id` + processed flag | PG (SKIP LOCKED) |

### 13.5 簽名服務規格

| 金鑰 | 用途 | 簽名頻率 | 洩漏爆炸半徑 |
|------|------|----------|--------------|
| withdrawSigner | WithdrawProof（Vault 出金） | 低 | 整個 Vault（受 dailyLimit + pause 緩衝）→ **最高防護等級** |
| attestationSigner | LockAuthorization 附署（Dispute 驗證） | 高（每次簽發） | 可偽造爭議證據，損害上界 = 單 Macaroon cap × 可開爭議數 |
| settlementPoster (EOA) | postSettlementBatch 上鏈 | 每小時 | **此欄原宣稱「無法偽造金額，最多 DoS 入帳」，為錯誤（F16）。** 鏈上不變式只檢查總額平衡，持此金鑰者可扣任意使用者並經 exit 領出，實為權限最大的金鑰。F16 修正後結算改為無須許可，此金鑰將不再具任何特權 |

約束（對照 12.1）:
1. 三把金鑰**必須分開**——最小權限，單鑰洩漏不全損
2. 測試網: 環境變數 + 程式內不落日誌；主網前置: KMS/HSM + 簽名服務獨立部署
3. 每次 withdrawProof 簽名: AuditLog + 單筆/滑動窗金額閾值告警 → 超閾自動 pause() 預案
4. 輪換: `setWithdrawSigner` / `setGatewayAttestationSigner` 均有鏈上事件可監控

### 13.6 觀測性最低要求

```
Metrics (Prometheus 格式, /admin/metrics 沿用):
  x402_issuance_total / x402_settlement_total / x402_settlement_amount_usdc
  x402_batch_post_duration / x402_batch_post_failures_total
  x402_reconciliation_discrepancy_usdc     ← 對帳差額，非零即告警
  x402_withdraw_signed_amount_usdc         ← 滑動窗出金簽名額
  x402_redis_pg_lag_seconds                ← Outbox 積壓延遲
告警紅線:
  對帳不一致 / batch 連續 2 次失敗 / 出金簽名額超日限 80% / Outbox 積壓 > 5 分鐘
```

---

## 14. 免信任出口協議（v2）

> **目的**: 讓「錢隨時拿得回來」在鏈上成立，Gateway 死亡、拒絕服務或被駭都無法阻止
> 使用者與供應商取回資金。這是託管熱路徑的信任代價的**退款機制**。
>
> **狀態**: **合約與鏈下配套已實作並通過測試**（[ExitManager.sol](file://X402_Topic/foundry/src/ExitManager.sol)、
> [IExitManager.sol](file://X402_Topic/foundry/src/interface/IExitManager.sol)、
> `Vault.executeExit`、`workers/exitChallenger.js`）。25 個合約單元測試涵蓋 §14.3 全部攻擊情境，
> exit 路徑已納入 `VaultInvariant` 償付檢驗。§14.4 挑戰服務已實作；前端與部分 API 待補。
>
> **規劃順序調整說明**: 原規劃為 P3 Gateway → P4 ExitManager。實際先做 ExitManager，理由：
> 1. 它是「免信任」支柱的**唯一未完成件**，而 Gateway 是「純支付介面」支柱
> 2. 它**不依賴 Gateway** —— 所需地基（LockAuthorization 格式、MAX_MACAROON_TTL、
>    ROLE_EXIT 槽位）於 v1 已就緒
> 3. 逃生梯先於日常路徑落地，可讓 Gateway 開發期間的測試網資金始終有鏈上保障

### 14.1 參數

```
EXIT_WINDOW = MAX_MACAROON_TTL + CHALLENGE_PERIOD = 1h + 47h = 48h   [已定案]
CHALLENGE_PERIOD 的意義: Gateway 挑戰服務的可用性要求 — 必須在 47 小時內
對惡意 exit 提交挑戰，故挑戰服務需要高可用部署 + 監控。

實作補充:
├── MAX_MACAROON_TTL  讀自 Vault 常數（單一事實來源，兩合約不會漂移）
├── CHALLENGE_PERIOD  可由 owner 於 [12h, 7d] 區間調整
│     下界 12h: 低於此值挑戰服務可用性要求過高，風險轉嫁給營運方
│     上界 7d:  過長則逃生梯形同虛設
└── 注意: 調整只影響**新發起**的 exit。進行中的 exit 其 claimableAt 已寫入 storage，
      不受設定變更影響 —— 否則 owner 可藉調長挑戰期無限延後既有逃生梯。
      （已有測試 test_setChallengePeriod_doesNotAffectActiveExit 保障）
```

### 14.2 ExitManager 合約規格

```
部署: 新合約，經 Vault.setAuthorizedContract(ROLE_EXIT, exitManager) 掛載
      （槽位已預留，Vault 無需升級即可接上）

State:
└── mapping(address => ExitRequest) exits
    ExitRequest { amount, claimable, requestedAt, claimableAt, status }
    每帳戶同時最多一筆進行中 exit。

Functions:
├── requestExit(amount)
│     - 記錄 { amount, claimable=amount, claimableAt = now + EXIT_WINDOW }
│     - 不凍結餘額：正常 Gateway 簽名出金照走（快速通道），exit 只是逃生梯
│     - event ExitRequested(account, amount, claimableAt)
│
├── challenge(account, LockAuthorization[] auths, userSigs[], gatewaySigs[])
│     - 任何人可呼叫（實務上 = Gateway 自動挑戰服務）
│     - 逐筆驗證: 雙簽有效 + auth.user == account + auth.expiresAt > exit.requestedAt
│     - claimable -= Σ maxCap（下限 0）
│     - 冪等: 每個 macaroonId 每筆 exit 只計一次
│     - 多扣部分（actual < maxCap 的差額）由正常結算入帳歸還——挑戰寧可保守多扣
│     - event ExitChallenged(account, challengedAmount, macaroonIds)
│
├── cancelExit()                        [本人取消]
│
└── finalizeExit()
      - require(now >= claimableAt && status == ACTIVE)
      - payout = min(claimable, vault.getUserBalance(account))
      - 供應商帳戶加驗: Dispute.getProviderActiveDisputeCount(account) == 0
      - Vault 經 ROLE_EXIT 執行轉帳——完全繞過 _withdrawSigner
      - event ExitFinalized(account, payout)
```

### 14.3 安全論證

```
攻擊: 使用者簽發 Macaroon 消費後立即 requestExit 想連本帶利取回
防禦: Gateway 在 47h 挑戰窗內出示該使用者的 LockAuthorization 雙簽 → claimable 扣減。
      挑戰證據就是簽發時的簽名，Gateway 資料庫裡永遠有。

攻擊: Gateway 惡意挑戰不存在的圈存
防禦: 挑戰必須附使用者本人簽名的 LockAuthorization——Gateway 無法偽造使用者簽名。

攻擊: Gateway 拒簽出金 + 拒絕結算入帳（完全擺爛/死亡）
結果: 使用者走 48h 逃生梯全額取回（無人挑戰 → claimable 不減）。
      供應商損失最後一小時未入帳收入（上界明確），已入帳部分可 exit 取回，
      另有 Registry 質押金經爭議機制兜底。

攻擊: owner 升級 Vault 移除 ROLE_EXIT
防禦: 這就是 F4——主網前 TimelockController (delay >= EXIT_WINDOW) 是不可妥協的前置條件。
      Timelock 保證使用者總有一個完整 exit 窗口可以在惡意升級生效前逃生。

結論: 資金被竊需要偽造使用者 ECDSA 簽名（不可能）。
      最壞情境從「全部存款」降為「最後一小時未入帳結算 + exit 等待期的時間成本」。
```

### 14.4 配套鏈下建設

| 元件 | 規格 | 狀態 |
|------|------|------|
| 挑戰服務 | [`workers/exitChallenger.js`](file://X402_Topic/Backend/src/workers/exitChallenger.js)。主動掃描有圈存活動的帳戶（非僅監聽事件，避免服務重啟期間漏事件）→ 蒐集 `status=LOCKED` 且 `expiresAt > requestedAt` 且具完整雙簽的憑證 → 提交 challenge。錯過挑戰期會發出 `exit_challenge_window_missed` 告警。SLA < 1 小時，高可用部署 | 已實作 |
| 前端 | Exit 流程頁（發起/倒數/領取）；餘額頁標示「鏈上已入帳 / 熱帳本」兩層餘額 | 待辦 |
| API | `POST /exit/prepare`（查詢可 exit 額與未入帳圈存預估）、WS 事件 `exit_requested / exit_challenged / exit_finalized` | 待辦 |
| 監控 | 未挑戰的活躍 exit 數、挑戰服務延遲、finalize 金額統計 | 待辦 |

### 14.5 兩項刻意的設計取捨

實作過程中有兩處刻意違反一般安全直覺，理由是**免信任的定義本身要求如此**：

**取捨一：`Vault.executeExit` 不套用 `whenNotPaused`**

一般而言所有資金移動都應可被緊急暫停。但 `pause` 由 owner 控制——
若 exit 可被 pause 阻斷，owner 即可無限期封鎖逃生梯，免信任的宣稱直接不成立。

- **代價**：真實遭駭時無法用 pause 阻止經 exit 路徑的資金流出
- **緩解**：exit 的 48 小時等待期本身就是防線。owner 有充裕時間以
  Timelock 治理流程回應（升級 ExitManager 邏輯、調整參數），
  而非仰賴單方面凍結使用者資金的能力
- **驗證**：`test_attack_ownerPause_cannotBlockExit`

**取捨二：`requestExit` 不凍結餘額**

發起 exit 後不鎖定餘額，使用者仍可走 Gateway 快速通道出金。
這使 `finalizeExit` 的實付額必須取 `min(claimable, Vault 餘額)`。

- **理由**：exit 是逃生梯不是日常路徑。若發起 exit 就凍結資金 48 小時，
  等於逼使用者在「快速但需信任」與「慢但免信任」之間二選一，
  而正確的設計是**兩者並存、隨時可切換**
- **驗證**：`test_finalizeExit_cappedByVaultBalance`

### 14.6 實作與規格的兩點強化

| 項目 | 規格原文 | 實作 | 理由 |
|------|----------|------|------|
| 挑戰冪等範圍 | 「每個 macaroonId 每筆 exit 只計一次」 | 以全域遞增的 `exitId` 作命名空間：`_challenged[exitId][macaroonId]` | 同一 macaroon 在使用者取消後重新發起的新一輪 exit 中仍應可被挑戰。若只用 macaroonId 全域去重，使用者可藉「發起→被挑戰→取消→再發起」規避挑戰。（`test_challenge_namespaceIsolatedPerExit`） |
| 挑戰的時效檢查 | 「auth.expiresAt > exit.requestedAt」 | 相同，且違反時**明確 revert** 而非靜默略過 | 靜默略過會讓挑戰服務誤以為已成功扣減。明確失敗使營運方能立即察覺證據選取邏輯有誤 |

---

## 15. 系統審計報告

> **範圍**：全系統。六個核心合約 + ExitManager + 全部介面、Redis 操作層（10 services / 6 Lua / 災難重建）、
> Prisma Schema 與 migration、Gateway 介面契約、Gateway 全部程式碼（`core/` `signer/` `api/` `workers/` `chain/` `indexer/`）。
>
> **方法**：全函式存取控制盤點、資金流逐路徑追蹤、三層 Enum 一致性驗證、介面與實作漂移比對、
> 償付不變式 fuzz、缺陷重現驗證（把修好的洞放回去確認測試會失敗）、EIP-712 跨語言一致性驗證、
> 端到端流程測試（以行為等價的替身驅動真實服務層程式碼，非 mock）。
>
> 本節整合此前分四輪執行的審計（合約基線、ExitManager、Gateway、Indexer/Exit 挑戰服務），
> 依主題重新編排，避免逐輪重複記錄相同的驗證結果。

### 15.1 最終驗證結果

| 驗證項 | 結果 |
|--------|------|
| 合約測試套件 | 130 passed / 0 failed，0 編譯警告（11 個套件，含 2 組 invariant fuzz） |
| 償付不變式（Vault，含 exit 路徑） | 256 runs × 128,000 calls，0 違反 |
| 償付不變式（Solver） | 256 runs × 128,000 calls，0 違反 |
| 三層 Enum 一致性 | DisputeStatus / DisputeReason / Resolution 全數對齊（Solidity / Prisma / YAML） |
| 介面 vs 實作 | 六組介面零漂移 |
| Prisma Schema | valid |
| Gateway 介面契約（YAML） | 可解析，38 個 `$ref` 零斷鏈 |
| EIP-712 跨語言一致性 | 9 項 — JS digest 與鏈上 `X402Types` 位元級相同 |
| Gateway 單元測試 | 28 項 — Macaroon、Merkle root、錯誤碼、SSRF、金鑰分離 |
| Gateway 端到端流程測試 | 15 項 — 簽發、結算、失敗補償、雙重結算防護 |
| Indexer + Exit 挑戰服務測試 | 15 項 |
| Gateway 測試合計 | 67 項 / 0 失敗（4 套件） |
| 全系統測試合計 | **197 項 / 0 失敗** |
| 硬編碼密鑰掃描 | `src/` 無私鑰殘留 |
| §14.3 安全論證 | 四種攻擊情境全數轉為測試並通過 |
| CEI / 重入 | `finalizeExit` 先寫終態再外呼，且有 `nonReentrant` |

### 15.2 缺陷總表（F1~F15）

全部缺陷的完整技術寫法保留於各自的原始章節（見「詳細說明」欄連結），此處僅彙總狀態。

| 編號 | 缺陷 | 嚴重度 | 狀態 | 詳細說明 |
|------|------|--------|------|----------|
| F1 | Vault 缺「使用者→供應商」結算入帳路徑，供應商出金必 revert | 高（功能性阻斷） | 已修復 | [§2.2](#22-ivault--資金託管核心) |
| F2 | Dispute 可被虛構爭議掏空供應商（免審核下致命） | 高 | 已修復 | [§2.6](#26-idispute--爭議解決雙簽綁定) |
| F3 | 解質押可逃脫 Slash | 中 | 已修復 | [§2.1](#21-iregistry--供應商註冊與質押免審核) |
| F4 | UUPS 即時升級權 = 免信任後門 | 高（主網前置） | 測試網階段暫緩 | [§12.0](#120-風險處理狀態總覽v20-更新) |
| F6 | `executeExternalPayment` 扣使用者餘額但從未轉出 USDC | 高（資損） | 已修復（移除整個函式） | [§10.4](#104-️-無法相容的方向作為-exact-scheme-的付款方含現存缺陷-f6) |
| F7 | `deductGasFromBalance` 同類缺陷：扣款無去向，資金滯留 Vault 成帳外盈餘 | 高（資損） | 已修復（改用 `debitUserToTreasury`） | [§12.5](#125-f6f7-扣款無去向缺陷v20-已修復) |
| F8 | 爭議凍結標記為 String 只存單一 disputeId，多筆併發爭議時後者覆蓋前者 | 中 | 已修復（Key P 由 String 改為 Set） | [§12.6](#126-f8-爭議凍結標記併發缺陷v20-已修復) |
| F9 | `Solver.confirmReimbursement` 無存取控制、無冪等、金額不設限 — 可憑空灌爆流動性後提走真實 USDC | **嚴重（可直接掏空合約）** | 已修復（見證者授權 + intent 級冪等 + 金額鎖定） | [§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復) |
| F10 | `Solver.fulfillIntent` 實際轉出額與扣帳額不符，每筆墊付產生記帳漂移 | 高 | 已修復（扣帳額改為實際轉出額） | [§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復) |
| F11 | 六個 UUPS 合約皆無 `__gap` 儲存間隙 | 低 | 接受現狀（leaf 合約，新增儲存一律 append） | — |
| F12 | 災難重建未還原結算冪等鎖，Redis 全毀後 7 天內已結算憑證可被重放回報 | 中（縱深防禦缺口） | 已修復（`recovery.js` 新增 step 6b） | [§12.8](#128-f12-災難重建遺漏結算冪等鎖v20-已修復) |
| F13 | 附署金鑰輪換會使所有歷史附署失效，使用者失去爭議權、Gateway 失去挑戰權 | 高 | 已修復（改為有效金鑰集合 + 顯式撤銷） | [§12.9](#129-f13-附署金鑰輪換摧毀歷史證據v20-已修復) |
| F14 | 出金上限檢查在 RPC 失效時 fail-open（跳過檢查而非拒絕） | 中 | 已修復（改為 fail-closed） | [§15.5](#155-規格與實作一致性缺陷f13f14) |
| F15 | `reclaimCron`（proof 逾期未上鏈的退款回收）規格已寫但未實作 | 中（資金卡死風險） | 已修復（新增 `workers/reclaimCron.js`） | [§15.5](#155-規格與實作一致性缺陷f13f14) |
| F16 | 結算扣款未綁定使用者授權 | **嚴重（免信任不成立）** | 規劃中 | [Defect_Fix_Plan.md](./Defect_Fix_Plan.md) §2.1 |
| F17 | HMAC 憑證與免審核矛盾 | 高 | 規劃中 | Defect_Fix_Plan.md §2.2 |
| F18 | 爭議賠付無保證、可永久卡死、濫訴成本低 | 高 | 規劃中 | Defect_Fix_Plan.md §2.3 |
| F19 | 結算批次毒化與 exit 競態 | 中 | 規劃中 | Defect_Fix_Plan.md §2.4 |
| F20 | 爭議金額未綁定實際結算額 | 高 | 規劃中 | Defect_Fix_Plan.md §2.5 |

### 15.3 貫穿全部缺陷的根因

**根因一：扣款無去向（F6、F7）**
`Vault.debitUser` 只遞減餘額而無資金流向，兩個呼叫點都因此產生資損。已從合約中完全移除該函式；
系統中不再存在「只減餘額、無對應去向」的路徑，並將此立為 `IVault` 的明文設計約束。

**根因二：記帳與實際資金流不符（F10）**
`fulfillIntent` 轉出 `netAmount + platformFee` 卻只扣帳 `netAmount`。已對齊為「轉出 X 就必須扣帳 X」。

**根因三：缺少不變式檢驗的區域，缺陷就在那裡存活（F6、F7、F9、F10）**
四個缺陷全部落在當時沒有 invariant 覆蓋的路徑上：PaymentGateway 路徑（F6/F7）與整個 Solver 合約（F9/F10）。
已補齊兩者的 invariant，並確立約束：**任何持有或記帳資金的合約都必須有對應的償付 invariant 測試；
任何會變動 Vault 餘額的合約都必須納入 `VaultInvariant` 的 handler。覆蓋範圍即防護範圍。**

**根因四：規格與實作行為相反（F13、F14）**
F13 是 `Dispute`/`ExitManager` 只認當前附署金鑰，與「金鑰應可安全輪換」的規格矛盾；
F14 是 `withdrawService` 在 RPC 查詢失敗時跳過出金上限檢查，與 `chain/index.js` 明文的
「資金決策查不到必須拒絕放行」政策矛盾。兩者的教訓相同：**政策寫在註解裡不會自動生效，
必須有測試斷言實作確實遵守政策。**

### 15.4 缺陷重現驗證

修復完成後，逐一將部分缺陷暫時還原，確認測試確實會失敗（而非只是「碰巧通過」）：

| 缺陷 | 還原後測試反應 |
|------|----------------|
| F7（Gas 扣款不轉國庫） | `invariant_solvency` 立即失敗，差額 = 被吞掉的扣款 |
| F10（墊付少扣 platformFee） | `invariant_solverLiquidityBacked` 失敗，帳上流動性超出實際持有 |
| F8（凍結標記覆蓋） | 多爭議情境斷言失敗（解除一筆即誤放行） |
| 12.3（Indexer 崩潰殘留 flag） | 權威層核對測試確認可自動清除，且 verifier 失敗時 fail-closed |

### 15.5 規格與實作一致性缺陷（F13、F14）

**F13 — 附署金鑰輪換摧毀歷史證據**：`Dispute` 與 `ExitManager` 原本都以單一地址等值比較驗證
Gateway 附署。附署是對「此 Macaroon 確由 Gateway 簽發」的歷史事實見證，只認當前金鑰意味著一輪換
金鑰就宣告所有既有附署無效——使用者無法對輪換前的憑證開爭議，Gateway 也無法挑戰 exit。
修復：改為有效金鑰集合 `mapping(address => bool)`，`setGatewayAttestationSigner` 加入新金鑰但保留舊金鑰有效，
`revokeAttestationSigner` 顯式撤銷且不得撤銷使用中的金鑰。輪換 SOP：加入新金鑰 → 等待舊金鑰簽發的
憑證全數逾期（14 天 DISPUTE_WINDOW，或 48 小時 EXIT_WINDOW，取兩者較長者）→ 撤銷舊金鑰。

**F14 — 出金上限檢查在 RPC 失效時 fail-open**：`chain/index.js` 明文寫著「資金決策若查不到，
上層必須拒絕放行」，但 `withdrawService` 原本寫成 `if (onChain !== null && onChain < amt)`——
RPC 失效時 `onChain === null`，整個上限檢查被跳過。後果雖非直接盜領（鏈上 Vault 仍會擋下超額出金），
但會簽出無法使用的 proof、消耗 nonce，且使用者餘額遭扣後需等 `reclaimCron` 才退回。
修復：`onChain === null` 時直接拒絕出金並回傳明確原因，代價是 RPC 中斷期間出金停擺——
用可接受的可用性損失換取安全性不打折。

**F15 — `reclaimCron` 規格有寫但未實作**：§13.3-D 的補償表明訂「proof 簽出、使用者未上鏈 →
deadline 後查鏈上 `isNonceUsed=false` → 退回餘額」，但 worker 清單裡沒有它，導致使用者取得
proof 後未上鏈時，餘額會永久被扣而鏈上沒有對應交易。已新增 `workers/reclaimCron.js`，
查證 `isNonceUsed` 為 false 才退回（fail-closed：查不到鏈上狀態時不動作）。

### 15.6 最重要的驗證：EIP-712 跨語言一致性

Gateway 以 JS 產生的 digest 若與鏈上 `X402Types` 不一致，系統會靜默失效：簽發正常、結算正常、
餘額正常，直到使用者要開爭議或走 exit 逃生梯時，才發現附署無法通過鏈上驗證——那時資金已在
系統內，且使用者失去所有鏈上救濟手段。

因此建立雙向驗證機制：`foundry/test/X402TypesVector.t.sol` 產生鏈上權威向量，
`Backend/test/eip712-vector.test.js` 比對 JS 輸出。涵蓋 domain separator、`macaroonId`
UUID→bytes32 映射、兩個 struct 的 digest、簽名往返、竄改偵測，以及 domain 綁定
（不同 Vault 地址／不同 chainId 必須產生不同 digest，防跨部署與跨鏈重放）。

> 維護約束：`X402Types.sol`、`core/eip712.js`、`Gateway_interface.yaml` 三者任一改動
> 都必須同步其餘兩處，並重跑向量測試。

### 15.7 §14.3 安全論證的測試對應

| 安全主張 | 對應測試 |
|----------|----------|
| Gateway 完全擺爛 → 使用者仍能全額取回 | `test_attack_gatewayDead_userStillRecoversFunds` |
| owner 以 pause 封鎖逃生梯 → 不成立 | `test_attack_ownerPause_cannotBlockExit` |
| 消費後想連本帶利取回 → 挑戰扣減 | `test_attack_spendThenExit_challengeReducesClaimable` |
| Gateway 偽造挑戰 → 無使用者簽名即失敗 | `test_attack_forgedChallenge_withoutUserSignature` |
| 供應商帶爭議退出 → 阻擋 | `test_finalizeExit_revert_providerWithActiveDispute` |

**確認已封閉的攻擊面**：

| 攻擊 | 分析 | 結論 |
|------|------|------|
| 搶跑挑戰後立即 finalize | `challenge` 要求 `now < claimableAt`、`finalize` 要求 `now >= claimableAt`，兩者互斥 | 不可行 |
| 取消後重發以重置挑戰時鐘 | 重發使 `claimableAt` 變更晚，且 Gateway 可在新命名空間重新挑戰 | 無收益 |
| 代他人發起 exit 干擾 | `requestExit` 以 `msg.sender` 為主體 | 不可行 |
| 重複挑戰同一 macaroon 扣到歸零 | `_challenged[exitId][macaroonId]` 冪等 | 不可行 |
| 以他人授權挑戰 | 強制 `auth.user == account` 且驗使用者本人簽名 | 不可行 |
| 用已過期圈存挑戰 | `auth.expiresAt > requestedAt`，違反即 revert | 不可行 |
| owner 調長挑戰期延後既有 exit | `claimableAt` 於發起時寫入 storage，不受設定影響 | 不可行 |
| 重複領取 | 先寫 `FINALIZED` 再外呼 + `nonReentrant` | 不可行 |

### 15.8 三根支柱的端到端串接

**純支付介面**
```
使用者 deposit → [Indexer] 確認數等待 → PG + Redis 熱帳本
  → [API] prepare/簽發 Macaroon（圈存 + 雙簽附署）
  → 供應商本地驗證憑證、提供服務（傳輸方式不限，協議不介入）
  → [API] UsageReport 回報結算
  → [settlementPoster] 每小時 postSettlementBatch 上鏈
  → [Indexer] SettlementPosted 確認 → 供應商可出金
```

**免審核**
```
供應商鏈上質押 registerProvider
  → [Indexer] ProviderRegistered → 自動建檔（syncedFromChain=true）
  → 立即出現在 /providers 服務發現
注意: Gateway 沒有任何人工建檔路徑 —— 信任來源是鏈上質押金，不是平台審核
```

**免信任**
```
使用者 requestExit → 48h 窗口
  → [exitChallenger] 掃描該帳戶未結算圈存 → 提交 challenge（附使用者本人簽名）
  → finalizeExit → Vault.executeExit 繞過 withdrawSigner

賽局三種結果（皆已測試）:
  誠實使用者   → 無未結算圈存 → 無可挑戰 → 全額取回（正確）
  惡意使用者   → 有未結算圈存 → 被扣減至應得金額（正確）
  Gateway 死亡 → 挑戰服務同時死亡 → 無人挑戰 → 使用者全額取回（正確）
```

### 15.9 設計取捨總表

實作過程中有數處刻意偏離規格原文或一般直覺，理由收斂如下：

| 項目 | 規格/直覺 | 實作 | 理由 |
|------|-----------|------|------|
| `Vault.executeExit` 是否受 `whenNotPaused` 限制 | 一般資金移動應可被緊急暫停 | 刻意不套用 | `pause` 由 owner 控制，若 exit 可被 pause 阻斷，owner 即可無限期封鎖逃生梯，免信任宣稱不成立。48 小時等待期本身就是防線 |
| `requestExit` 是否凍結餘額 | 發起後應鎖定，避免競態 | 刻意不凍結 | Exit 是逃生梯不是日常路徑；快速通道（Gateway 簽名出金）應始終可用，兩者並存by design |
| 挑戰冪等範圍 | 「每個 macaroonId 每筆 exit 只計一次」 | 以全域遞增的 `exitId` 作命名空間 | 使用者取消後重新發起的新一輪 exit 仍應可被挑戰，避免「發起→被挑戰→取消→再發起」規避挑戰 |
| 挑戰的時效檢查失敗行為 | 未明訂 | 明確 revert 而非靜默略過 | 靜默略過會讓挑戰服務誤以為已成功扣減，明確失敗使異常可被立即發現 |
| 挑戰服務的觸發方式 | 「監聽 `ExitRequested`」 | 主動掃描有圈存活動的帳戶 | 純監聽會漏掉服務重啟期間的事件，而漏掉一次挑戰就是一次真實損失；主動掃描以 DB 為準，重啟後自動涵蓋 |
| Indexer 事件失敗處理 | 未明訂 | 失敗時不推進水位，下一輪重掃 | 冪等保證重掃安全；推進水位則永久漏事件 |
| 挑戰的證據篩選 | 「`expiresAt > requestedAt` 的 LockAuthorization」 | 額外要求 `status=LOCKED` 且雙簽完整 | 無雙簽者鏈上必 revert，送出只是浪費 gas。**原理由「已結算者再挑戰等於重複扣減」為錯誤（F19）**：finalize 付的是 `min(claimable, 鏈上餘額)`，挑戰已結算但未上鏈的圈存不會重複扣款，且為必要。修正見 Defect_Fix_Plan.md §2.4 |
| 挑戰交易的簽名者 | 未明訂 | 用 `settlementPoster` 金鑰（最低權限那把） | 挑戰不涉及資金移動，不該動用 withdrawSigner |
| 錯過挑戰期的處理 | 未明訂 | 發出 `exit_challenge_window_missed` 告警 | 這是營運事故（未結算資金流失），必須立即可見而非靜默 |

### 15.10 尚未實作

| 項目 | 說明 |
|------|------|
| WebSocket Hub（§7） | 10 個即時事件推播。不影響資金安全，屬 UX 層 |
| Exit 前端流程與 `/exit/*` API | 見 §14.4；挑戰服務本身（後端邏輯）已實作 |
| 整合測試 | 需真實 PostgreSQL + Redis + 測試網 RPC 的完整鏈路演練 |
| `/x402/external-pay` 移除 | Gateway_interface.yaml 中目前標記 deprecated + 501，待正式移除 |

### 15.11 剩餘風險

| 項目 | 等級 | 說明 |
|------|------|------|
| F4 治理時間鎖未部署 | 主網前置條件 | UUPS owner 為 EOA，可即時升級掉 ExitManager/Vault 移除逃生梯，免信任宣稱因此不成立。測試網階段接受；上主網前必須部署 TimelockController（delay ≥ EXIT_WINDOW） |
| 金鑰以環境變數存放 | 主網前置條件 | §13.5 要求主網改用 KMS/HSM。程式碼已預留（signer 模組不 export 私鑰，可整體抽離為獨立進程） |
| 出金私鑰單點（§12.1） | 緩解中 | 結算入帳已將「無限自律信任」壓縮為單批次上限；根治靠 v2 Exit（§14） |
| 報銷見證者信任假設 | 有界風險 | 見證者作惡上界 = 已 fulfill 未報銷的 intent 總額；徹底解法為鏈上驗證 CCTP attestation（v2+ 議題） |
| Redis HA / AOF | 部署要求 | 熱帳本定位下非可選項（§12.2 約束） |
| 挑戰服務為單點 | 營運要求 | 服務中斷 47 小時以上才會造成實際損失，但需高可用部署 + 監控告警 |
| RPC 單點 | 可用性 | F14 修復後出金依賴 RPC 可用性，主網應配置多 RPC fallback |
| `_findMacaroonByBytes32` 為線性掃描 | 效能 | 爭議開啟時需掃描近 30 天憑證比對雜湊。資料量大時應改為 DB 加存 bytes32 欄位並建索引 |
| F11 無 `__gap` | 低 | leaf 合約僅需 append；若未來出現繼承結構需補 |
| 合約外部審計 | 待辦 | 本報告為內部審計，主網前應委外專業審計 |
