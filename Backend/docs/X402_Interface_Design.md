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
        IDX["Indexer（預設 safe 區塊）"]:::gateway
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

    subgraph Src["來源鏈（Ethereum Sepolia、Arbitrum Sepolia；每條各一）"]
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
| Gateway | API | `Backend/src/api/` | `/v1` 下 41 條路徑（以 OpenAPI 為準；2026-11-19 移除固定回 501 的 `/x402/external-pay`）；簽發憑證（ECDSA 附署的 x402 v2 PaymentPayload）、帳本查詢、出金 proof、Gasless 代送、Zap 報價、跨鏈入金、x402 facilitator 端點 |
| Gateway | Indexer | `Backend/src/indexer/` | 預設用 `safe` 區塊，可設定為 `finalized`；生產環境不得用 `latest`，RPC 不支援時也不會自動降級（D20）；偵測重組；掃描進度與套用進度分開 |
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
| 「22 個端點」（§3） | 42 條路徑，以 OpenAPI 為準 |
| x402 相容性結論（§10） | 2026-11-19（D23）：自訂 scheme 由 `batch-settlement` 改名為 `settle402-batch`（原名與官方 2026-05 合併的同名綁定撞名）；另支援 x402 標準 `exact`（Gateway facilitator、供應商中介層、代理）。v2 的「本專案即官方 batch-settlement 的 binding」結論不成立（審查報告 `REVIEW_DOCS_X402_2026-11.md`，遠端分支 `origin/claude/lucid-thompson-gnaym6`） |

### 0.5 部署與信任假設

- 測試網：目標鏈 Base Sepolia（`chainId=84532`，2026-11-18 重新部署，部署區塊 60264519，位址見 `foundry/deployments/84532.json`），來源鏈 Ethereum Sepolia（domain 0）與 Arbitrum Sepolia（domain 3；Gateway 支援多條來源鏈，見規格 §12.10）。這次部署已包含 2026-10-27 的合約修正（FIX_PLAN 階段 3：Exit 挑戰釋放、雙簽補償、代送同意防重放）；核心（t01）與代理（t06）驗收通過，兩條來源鏈的跨鏈入金、Gasless 與 Zap（t02、t04、t05）都已完成測試網驗收（Arbitrum Sepolia 的 t02 情境 C 是以相同步驟單獨重現），見 `TODO.md` §18「測試網部署與驗收（2026-11-18）」。Exit 挑戰釋放與雙簽補償沒有測試網驗收情境，只有合約與整合測試；需要真實等待的 t03 情境在這次部署只完成出金證明回收與圈存到期釋放（`TODO.md` §19.9）。上一次部署（區塊 47719129）的資金已取回，只剩兩個 provider 的 `completeUnstake` 要在 2026-11-25 之後執行；舊紀錄在 `foundry/deployments/archive/`。
- 治理：單一 EOA owner，沒有 timelock（D17：測試網不部署），未經第三方審計。owner 可以升級、改派角色、更換附署者，等同能影響結算與 Exit；主網門檻見 TODO（TASK-SC-08、TASK-SC-12）。
- 主網：尚未部署，也沒有主網部署工具。

---

> 以下 §1～§15 原為 v2（2026-07-16）的設計與歷史審查紀錄。**2026-11-08 已逐節對照程式與協議規格修訂**（見下方「修訂方式」）。

> **版本**: v2.0（2026-07-16 原版）；2026-11-08 逐節修訂 §1～§15  
> **最後更新**: 2026-11-08（§0 為現況；§1～§15 的修訂內容見各節開頭的「狀態」行）  
> **適用範圍**: 區塊鏈 ↔ 後端 ↔ 前端 全介面  
> **定位**: **純支付介面 + 無須許可**。協議只做三件事——資金託管/結算（鏈上）、
> 憑證簽發與用量結算（鏈下）、爭議仲裁。資料傳輸方式完全出協議範圍，供應商自行決定。
>
> **修訂方式（2026-11-08）**: §1～§15 依下列三種處理，標題與章節編號不變（外部文件以章節編號引用）：
> - **更新**：主題仍存在（合約介面、API、Schema、Redis、Gateway 實作、Exit、爭議、跨鏈）→ 改寫為目前的內容，並指向權威文件；
> - **歷史**：v2 審計與缺陷紀錄（§12.5～§12.9、§15.1、§15.3～§15.5）→ 保留原文，開頭標明後續狀態；
> - **已移除**：WebSocket（§7）、ERC-4337（§11）、`ICrossChainSettlement`（§2.4）→ 只留簡短說明、原因（決策編號）與取代它的設計。
>
> 每節開頭的「**狀態**」行說明該節的現況。與程式不一致時，以程式與 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md) 為準。
>
> **v2.0 變更摘要（2026-07-16，歷史；下列「已實作」「合計 N 項測試」等是當時的狀態）**:
> - 定位改版：資料層（E2EE / Direct Mode 中繼）出協議，Provider SDK 降級為[結算協議規格](#6-結算協議規格)
> - 合約 P1 已實作：結算入帳 `postSettlementBatch`（修 F1）、爭議 LockAuthorization 雙簽綁定（修 F2）、
>   解質押爭議互鎖（修 F3）、`pubKey` 選填、`X402Types.sol` 共用 EIP-712 結構
> - DisputeReason 收窄為可客觀裁決的兩項：`OVERCHARGE` / `SERVICE_NOT_DELIVERED`
> - 新增[第 13 節：Gateway 實作規格](#13-gateway-實作規格)（服務拆分、失敗補償表、冪等鍵）
> - 新增[第 14 節：免信任出口協議](#14-免信任出口協議v2)（v2 Exit 設計）
> - **[第 10 節](#10-x402-標準兼容設計)依 x402 官方 v2 規格全面重寫**：確認本專案架構
>   即為 x402 `batch-settlement`（capital-backed）的一個 network binding；
>   同時發現缺陷 F6（外部代付扣款不轉帳）（2026-11-08：此結論已不成立，見 [§10](#10-x402-標準兼容設計)）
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
1. [系統架構總覽](#1-系統架構總覽)（已改寫：決策摘要）
2. [智能合約介面 (區塊鏈層)](#2-智能合約介面)（已更新；§2.3、§2.4 為停用／已移除）
3. [Gateway API 介面 (後端層)](#3-gateway-api-介面)（已更新）
4. [資料庫 Schema (持久化層)](#4-資料庫-schema)（已更新）
5. [Redis Key 結構 (投影層)](#5-redis-key-結構)（已更新：不再是熱帳本）
6. [結算協議規格 (供應商整合)](#6-結算協議規格)（已更新）
7. [WebSocket 事件介面 (即時通訊層)](#7-websocket-事件介面)（未實作）
8. [跨鏈流程 (Circle CCTP)](#8-跨鏈流程-circle-cctp)（已更新）
9. [爭議解決流程](#9-爭議解決流程v20-雙簽綁定)（已更新）
10. [x402 標準兼容設計](#10-x402-標準兼容設計)（v2 結論已不成立）
11. [ERC-4337 帳戶抽象整合](#11-erc-4337-帳戶抽象整合)（未採用）
12. [架構風險與設計約束](#12-架構風險與設計約束)（§12.0～12.4 已更新；§12.5～12.9 為歷史）
13. [Gateway 實作規格](#13-gateway-實作規格)（已更新）
14. [免信任出口協議（v2）](#14-免信任出口協議v2)（已更新）
15. [系統審計報告](#15-系統審計報告)（歷史＋現況更新）

---

## 1. 系統架構總覽

> **狀態（2026-11-08 修訂）**：架構圖以 [§0.1](#01-架構圖) 為準；v2 的圖（含 ERC-4337 錢包、WebSocket、ICrossChainSettlement、Redis 熱帳本、Outbox Worker 同步熱帳本）已移除。
> 本節只保留仍適用的「技術決策摘要」並改寫為目前的內容。

系統由四部分組成：合約（`foundry/src/`）、Gateway（`Backend/src/` 的 API、Indexer 與 workers）、資料層（PostgreSQL 與 Redis）、
用戶端與供應商端的參考實作（`Backend/sdk/`、`Backend/examples/`、`frontend/`）。各元件的位置與職責見 [§0.2](#02-組成)，主要流程的規則索引見 [§0.3](#03-主要流程索引)。

### 技術決策摘要

| 決策項 | 目前的選擇 | 影響與出處 |
|--------|-----------|-----------|
| **產品定位** | **純支付介面**：資料傳輸與服務內容出協議範圍 | 協議面 = 合約 + 憑證／結算規格 + 結算 API；供應商用任何傳輸方式服務客戶（AGENTS.md「產品定位」） |
| **加入模式** | **無須許可**：供應商質押到 Registry 即註冊（沒有審批），使用者入金即可消費 | 合約層沒有白名單。需另行辨識的營運角色權限：新憑證需要 Gateway 附署（Gateway 依帳本與風控拒絕時使用者取不到新憑證，仍可 Exit）；跨鏈墊付的 Solver 由 owner 白名單；owner 可調整 `minStake` |
| **信任模型** | 資金在 Vault，鏈上逐筆結算與 Exit 提供退路；**不宣稱 trustless** | Gateway 失聯時供應商憑自存證據自行送鏈、使用者與供應商以 ExitManager 取回；測試網 owner 為單一 EOA、無 timelock（D17），可升級與改派角色（[§0.5](#05-部署與信任假設)、規格 §1） |
| 結算資產 | **只有 USDC**（6 位小數，整數最小單位） | D9；Vault 沒有多幣種入口 |
| 帳戶型別 | **只支援 EOA** | D12；不支援 ERC-1271 |
| 部署目標 | **只限 L2**；測試網 Base Sepolia（`chainId=84532`） | D7；本機整合測試用獨立設定的 anvil |
| 結算入帳 | 每小時觸發、以多個有界批次**逐筆** `Vault.postSettlement(items)`；鏈上以 `macaroonId` 去重 | D13、D19；不再有 `postSettlementBatch` 與 Merkle 批次 |
| 結算授權 | 每筆需使用者簽名、Gateway 圈存附署、供應商簽名；階段一（到期後 2 小時內）另需 Gateway 結算附署，之後任何人可代送 | D14；規格 §3、§5 |
| 簽名證據 | `LockAuthorization`（使用者簽、Gateway 對同一 digest 附署）、`UsageReport`（供應商簽）、`SettlementAttestation`（Gateway 簽） | [§2.0](#20-x402types--共用-eip-712-結構庫)；爭議、Exit 與供應商離線驗證共用同一份 |
| 憑證 | ECDSA 附署的 x402 v2 `PaymentPayload`（名稱沿用 macaroon），供應商不需 Gateway 秘密即可離線驗證 | `src/core/credential.js`；規格 §4、§8 |
| E2EE | 不屬於核心協議；`Registry.pubKey` 選填；`sdk/common/e2ee.js` 為最小示範 | 規格 §16 |
| 跨鏈入金 | **Circle CCTP V2 ＋ 白名單 Solver 墊付**；Solver 合約不持有 Vault 角色，入帳經 `Vault.depositFor` | D11（2026-10-04 修訂）；規格 §12 |
| Gas 代付 | **EIP-3009 簽名授權 ＋ 無特權代送者**（`DepositRouter`／`SourceRouter`、`Vault.*WithdrawFor`）；不採 ERC-4337 與 Paymaster | D10（2026-10-05 修訂）；規格 §13 |
| 原子化 Zap | 周邊合約經 Uniswap v3 換成 USDC 後入金或 CCTP 燒毀，使用者自己送交易 | 規格 §14 |
| 爭議 | 只能對**鏈上逐筆結算紀錄**開爭議；72 小時窗口、保證金 `max(0.1 USDC, 爭議額 × 10%)`、仲裁逾時不退款 | D1～D3、D5；規格 §6 |
| 資料一致性 | PostgreSQL 為鏈下帳本權威（分錄帶唯一 `opKey`），Redis 是可重建的投影；資金判斷只讀 PG 並鎖帳戶列 | D8；規格 §7；舊的「先寫 Redis／Outbox 補 PG」已移除 |
| 數據權威層級 | 鏈上資產與已確認的合約狀態 > PostgreSQL > Redis | D8 |
| Indexer | 只用 `safe` 區塊並偵測重組；掃描進度與套用進度分開；死信不標示為同步完成 | D20；規格 §10 |
| 合約升級 | 測試網：重新部署；未來主網：UUPS，需先通過 storage layout、資料遷移與治理門檻 | D21、D17 |

---

## 1.1 介面邊界資料流向圖

> **狀態（2026-11-08 修訂）**：v2 的邊界圖（22 REST + 1 WS、20 key patterns、12 models、`IPaymentGateway`／`ICrossChainSettlement`）已移除。
> 圖形見 [§0.1](#01-架構圖)；下表列出各邊界使用的介面與規則出處。

| 邊界 | 介面 | 說明 |
|------|------|------|
| 前端／代理 ↔ Gateway | REST `/v1`（[Gateway_interface.yaml](./Gateway_interface.yaml)） | 讀取端點公開（D18）；寫入以 EIP-712 簽名授權（簽發、出金、`AuthQuery`），見 [§3](#3-gateway-api-介面) |
| 代理 ↔ 供應商 | x402 v2 HTTP：`PAYMENT-REQUIRED`、`PAYMENT-SIGNATURE`、`PAYMENT-RESPONSE`；本專案擴充 `X402-SESSION`、`X402-VOUCHER`、`X402-RECEIPT` | 不經過 Gateway；規格 §15 |
| 供應商 ↔ Gateway | `POST /provider/report`、證據匯出端點 | 用量回報、取得結算證據；規格 §3 |
| 使用者／供應商 → 鏈 | `Vault.deposit`／`userWithdraw`／`providerWithdraw`、`ExitManager`、`Dispute`、`Registry` | 不需 Gateway 配合的退路與爭議路徑 |
| Gateway workers → 鏈 | `Vault.postSettlement`、`ExitManager.challenge`、`DepositRouter`／`SourceRouter` 的代送、`Solver`、CCTP `settle` | 送出者金鑰沒有鏈上特權；見 [§13.5](#135-簽名服務規格) |
| 鏈 → Indexer → PostgreSQL | 事件（`safe` 區塊） | 帳本只在 Indexer 套用 Vault 事件時變動；見 [§13.1](#131-進程拆分) |
| PostgreSQL → Redis | `OutboxEvent`（`ACCOUNT_PROJECTION`）→ `outboxWorker` | 單向投影；見 [§5](#5-redis-key-結構) |
| 周邊合約 → Vault | `Vault.depositFor`、`depositToTreasury` | 入帳只經此入口，Vault 不授予周邊合約角色 |
| Gateway／Solver ↔ Circle | TokenMessengerV2、MessageTransmitterV2、Iris 證明服務 | 外部信任依賴；規格 §12.8 |

---

## 2. 智能合約介面

> **狀態（2026-11-08 修訂）**：已依 `foundry/src/` 目前的原始碼改寫。函式與事件的完整簽名以 `foundry/src/interface/*.sol` 為準，規則（時間窗、費率、狀態轉移）以 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md) 為準；
> 本節只摘要職責、存取控制與兩者之間容易被誤解的地方。

### 檔案清單

| 合約／介面 | 檔案 | 功能 |
|------|------|------|
| X402Types | [X402Types.sol](../../foundry/src/lib/X402Types.sol) | 共用 EIP-712 結構庫：`LockAuthorization`、`UsageReport`、`SettlementAttestation`、`SettlementItem`、`WithdrawRequest` |
| IRegistry／Registry | [IRegistry.sol](../../foundry/src/interface/IRegistry.sol)、[Registry.sol](../../foundry/src/Registry.sol) | 供應商 USDC 質押、註冊（無須許可）、服務發現、質押補償與罰沒 |
| IVault／Vault | [IVault.sol](../../foundry/src/interface/IVault.sol)、[Vault.sol](../../foundry/src/Vault.sol) | 資金託管：入金、出金 proof、逐筆結算、爭議保留與保證金、國庫、附署者集合、Exit 放款 |
| IDispute／Dispute | [IDispute.sol](../../foundry/src/interface/IDispute.sol)、[Dispute.sol](../../foundry/src/Dispute.sol) | 對鏈上結算紀錄開爭議、證據、裁決、逾時結案、雙簽罰沒與補償 |
| IExitManager／ExitManager | [IExitManager.sol](../../foundry/src/interface/IExitManager.sol)、[ExitManager.sol](../../foundry/src/ExitManager.sol) | 免信任出口：發起、挑戰、釋放、領取 |
| ISolver／Solver | [ISolver.sol](../../foundry/src/interface/ISolver.sol)、[Solver.sol](../../foundry/src/Solver.sol) | CCTP V2 跨鏈入金：白名單 Solver 墊付、報銷、直接入帳（[§2.5](#25-isolver--官方-solver-管理)） |
| RouterBase／DepositRouter／SourceRouter | [RouterBase.sol](../../foundry/src/RouterBase.sol)、[DepositRouter.sol](../../foundry/src/DepositRouter.sol)、[SourceRouter.sol](../../foundry/src/SourceRouter.sol) | Gasless（EIP-3009）與 Zap 的周邊合約（規格 §13、§14）；無 owner、不可升級、不持有 Vault 角色 |
| ICctpV2、IRouterDeps、CctpMessageV2 | [ICctpV2.sol](../../foundry/src/interface/ICctpV2.sol)、[IRouterDeps.sol](../../foundry/src/interface/IRouterDeps.sol)、[CctpMessageV2.sol](../../foundry/src/lib/CctpMessageV2.sol) | 外部合約介面與 CCTP V2 訊息解析 |
| IPaymentGateway／PaymentGateway | [IPaymentGateway.sol](../../foundry/src/interface/IPaymentGateway.sol)、[PaymentGateway.sol](../../foundry/src/PaymentGateway.sol) | **停用**（D10），見 [§2.3](#23-ipaymentgateway--erc-4337-gas-代付結算) |

可升級性：Vault、Registry、Dispute、ExitManager、Solver（以及停用的 PaymentGateway）是 UUPS，`_authorizeUpgrade` 為 `onlyOwner`；
`DepositRouter`、`SourceRouter` 不可升級。`foundry/src/` 中沒有 `__gap`（F11 的現況見 [§12.0](#120-風險處理狀態總覽v20-更新)）；
`Dispute`、`ExitManager` 以 `__deprecated_*` 欄位保留舊 storage 位置。

### 2.0 X402Types — 共用 EIP-712 結構庫

```
Domain A（X402Types.domainSeparator）: { name: "X402", version: "1", chainId, verifyingContract: Vault }
  以 Vault（資金信任錨）為 verifyingContract，讓 Vault、Dispute、ExitManager、後端與供應商驗證同一份簽名。
Domain B（Vault 自己的 EIP712）: { name: "X402Vault", version: "1", chainId, verifyingContract: Vault }
  只用於 WithdrawProof。

Structs（domain A）:
├── LockAuthorization { user, provider, macaroonId(bytes32), maxCap, chainId, expiresAt, nonce }
│     簽署者: 使用者；Gateway 附署金鑰對同一 digest 再簽一次（圈存附署）
│     用途:   逐筆結算、Exit 挑戰、供應商離線驗證。nonce 保留欄位，鏈上不用於防重放（D13 以 macaroonId 為鍵）
│     映射:   macaroonId = keccak256(utf8(uuid))；PG 以 UUID 為主鍵、macaroonIdHash 為唯一鍵
├── UsageReport { macaroonId, actualAmount, reportedAt }
│     簽署者: 供應商。結算證據，也是雙簽罰沒的證據
├── SettlementAttestation { macaroonId, actualAmount }
│     簽署者: Gateway 附署金鑰。階段一的鏈上結算必須附，防止供應商以另一份較高金額的 UsageReport 搶先上鏈
├── WithdrawRequest { account, amount, timestamp }
│     簽署者: 帳戶持有人。向 Gateway 申請出金時簽；代送出金時 Vault 也驗證它（每份同意只能用一次）
└── SettlementItem { auth, userSig, lockAttestation, report, providerSig, settlementAttestation }
      Vault.postSettlement 的輸入

Domain B:
└── WithdrawProof { account, amount, token, deadline, nonce }   簽署者: Gateway 出金簽署金鑰

僅後端使用（不上鏈）: AuthQuery { account, macaroonId(string), timestamp }（domain A），用於取得結算證據的身分證明
```

一致性檢查：`foundry/test/X402TypesVector.t.sol` 產生鏈上權威向量，`Backend/test/unit/eip712-vector.test.js` 與 `Backend/test/unit/sdk.test.js` 比對。
`X402Types.sol`、`Backend/src/core/eip712.js`、`Backend/sdk/common/types.js`、[Protocol_Spec_v3.md §4](./Protocol_Spec_v3.md)、[Gateway_interface.yaml](./Gateway_interface.yaml) 任一改動都必須同步其餘並重跑向量測試。

### 2.1 IRegistry — 供應商註冊與質押（免審核）

```
原則: 質押 >= minStake 即註冊，沒有審批；質押本身是 sybil 防禦。

Functions:
├── registerProvider(endpointUrl, pubKey, openapiURI, stakeAmount)   [USDC approve 模式]
│     pubKey 選填: 長度為 0 或 32 bytes（X25519，規格 §16 的 E2EE 示範用）
├── updateProvider(endpointUrl, isActive, openapiURI)                 [冷卻期內或質押低於 minStake 時不得設為 active]
├── initiateUnstake()                                                  [啟動 7 天冷卻期並下架]
├── completeUnstake()
│     條件: 冷卻期滿；Dispute 沒有進行中的爭議（Registry__HasActiveDisputes）；
│           且距離最後一筆鏈上結算（Vault.getLastSettledAt）已超過 DISPUTE_WINDOW（Registry__DisputeWindowOpen）
├── slash(provider, amount, evidenceHash, disputeId)                  [僅 Dispute；罰沒款經 Vault.depositToTreasury 進國庫，受 maxSlashBps 限制]
├── compensate(provider, user, amount, disputeId) → paid              [僅 Dispute；以質押補償使用者，經 Vault.depositFor；不受 maxSlashBps 限制，質押不足時只付到為止]
├── setMaxSlashPercentage / setMinStake / setVault / setDisputeContract  [onlyOwner]
└── Views: getProvider、getActiveProviders(offset, limit)、isProviderActive、isRegistered、
           getMinStake、getMaxSlashPercentage、getStakeToken、getVault、getDisputeContract

Events:
ProviderRegistered、ProviderUpdated、ProviderUnstakeInitiated、ProviderUnstaked、ProviderSlashed、ProviderCompensated、
MaxSlashPercentageUpdated、MinStakeUpdated、DisputeContractUpdated、VaultUpdated
  ← Indexer 鏡像 ProviderRegistered 等事件，供應商才出現在 GET /providers；Gateway 沒有人工建檔路徑

Struct: ProviderInfo { endpointUrl, pubKey, stakeToken, stakeAmount, isActive, openapiURI, registeredAt, cooldownEnd }
```

質押被罰沒或補償到低於 `minStake` 時，供應商會被下架（`isActive = false`），仍可收取已簽發憑證的款項（規格 §6.4）。
v2 的「`completeUnstake` 只檢查進行中爭議」（F3）已擴充為上述三個條件（程式註解標示 F3、CR-REG-02）。

### 2.2 IVault — 資金託管核心

```
職責: 系統的資金信任錨點，唯一持有使用者／供應商／國庫 USDC 餘額的合約（只有 USDC，D9）。
      其他合約只能透過受限入口操作餘額，不直接持有資金。

償付不變式（VaultInvariant.t.sol）:
  Σ 帳戶餘額 + 國庫餘額 + 爭議保證金 <= Vault 實際持有的 USDC
  設計約束: 不得存在「只減餘額、無對應去向」或「入帳沒有來源」的函式。

常數: MAX_MACAROON_TTL = 3600 秒、SETTLEMENT_GRACE = 2 小時、SELF_SETTLE_WINDOW = 2 小時、
      RELAY_CONSENT_WINDOW = 2 小時、RELAY_CONSENT_MAX_SKEW = 300 秒、MAX_SETTLEMENT_FEE_BPS = 1000

角色（setAuthorizedContract，onlyOwner）:
  ROLE_DISPUTE  → Dispute 合約          ROLE_EXIT → ExitManager 合約
  ROLE_CROSS_CHAIN、ROLE_PAYMENT_GATEWAY → 凍結模組，部署不授予（Deploy.s.sol 與 chain.verifyDeployment 都要求為零地址）
  v2 的 ROLE_SETTLEMENT 已不存在：結算無須許可

Functions:
├── 入金: deposit(amount)［whenNotPaused］、depositFor(beneficiary, amount)（無須許可，不受 pause 影響）、depositToTreasury(amount)
├── 出金: userWithdraw／providerWithdraw(amount, deadline, nonce, signature)［帳戶為 msg.sender，驗 WithdrawProof］
│         userWithdrawFor／providerWithdrawFor(account, …, requestTimestamp, accountSignature)［代送：款項只付給 account；另驗帳戶對 WithdrawRequest 的同意］
│         isRelayConsentUsed(digest)；withdrawTreasury(amount, to)［onlyOwner］
│         每日限額: setDailyWithdrawLimit（以帳戶為單位的 24 小時滑動窗；0 = 不限制）
├── 結算: postSettlement(SettlementItem[]) → (applied, skipped)［任何人可呼叫；不受 pause 影響；逐筆驗證，失敗只跳過並發 SettlementItemRejected］
├── 爭議（僅 ROLE_DISPUTE）: executeDisputeRefund、reserveDisputeAmount／releaseDisputeAmount、reserveDisputeBond／releaseDisputeBond
├── Exit（僅 ROLE_EXIT）: executeExit(account, amount)［不套用 whenNotPaused，D16］
├── 凍結入口（本階段不授予角色）: creditUser、creditTreasury（ROLE_CROSS_CHAIN）、debitUserToTreasury（ROLE_PAYMENT_GATEWAY）
├── 管理（onlyOwner）: setWithdrawSigner、setAttestationSigner／revokeAttestationSigner、setSettlementFeeBps、
│                       setAuthorizedContract、setDailyWithdrawLimit、pause／unpause
└── Views: getUserBalance、getAvailableBalance（餘額 − 爭議保留額）、getReservedAmount、getBond、getTotalBondHeld、getTreasuryBalance、
           getSettlement(macaroonId)、isSettled、getLastSettledAt、isValidAttestationSigner、getAttestationSigner、getSettlementFeeBps、
           isNonceUsed、getAvailableLiquidity、getDailyWithdrawLimit、DOMAIN_SEPARATOR、getUSDCAddress、isPaused、
           getAuthorizedContract、getWithdrawSigner、MAX_MACAROON_TTL、SETTLEMENT_GRACE、SELF_SETTLE_WINDOW

Events:
Deposit、TreasuryDeposited、UserWithdrawn、ProviderWithdrawn、TreasuryWithdrawn、
SettlementItemApplied(macaroonId, user, provider, amount, fee)、SettlementItemRejected(macaroonId, user, reason)、
DisputeRefundExecuted、DisputeReserveChanged、DisputeBondReserved、DisputeBondReleased、ExitExecuted、BalanceAdjusted、
DailyWithdrawLimitUpdated、AuthorizedContractUpdated、WithdrawSignerUpdated、AttestationSignerUpdated、AttestationSignerRevoked、SettlementFeeUpdated
```

存取控制摘要：

| 呼叫者 | 可呼叫 |
|--------|--------|
| 任何人 | `deposit`、`depositFor`、`depositToTreasury`、`postSettlement`、`userWithdrawFor`／`providerWithdrawFor`（需帳戶同意與出金 proof） |
| 帳戶本人（持 Gateway 簽的 WithdrawProof） | `userWithdraw`、`providerWithdraw` |
| Dispute 合約 | 爭議退款、保留額、保證金 |
| ExitManager | `executeExit` |
| owner | 管理函式、`withdrawTreasury`、UUPS 升級；測試網為單一 EOA、無 timelock（D17） |

出金簽署金鑰洩漏的後果與 v2 不同：款項只付給 proof 中的帳戶本人（`msg.sender` 或經帳戶簽名同意的代送），因此持有該金鑰者不能把他人餘額轉給自己；
可造成的是替任何帳戶簽出 proof（金額受該帳戶可用餘額限制）而耗用 nonce 等干擾，詳見 [§12.1](#121-出金簽名者信任模型最高優先)。

不變式測試：`foundry/test/VaultInvariant.t.sol`（`invariant_solvency`、`invariant_userDebitBoundedByAuthorization`、`invariant_registryStakeBacked`）、
`foundry/test/SolverInvariant.t.sol`。任何會變動 Vault 餘額的合約都必須納入 `VaultInvariant` 的 handler（v2 審計的結論，仍適用，見 [§12.5](#125-f6f7-扣款無去向缺陷v20-已修復)）。

### 2.3 IPaymentGateway — ERC-4337 Gas 代付結算

> **狀態：停用（不部署、不授予 `ROLE_PAYMENT_GATEWAY`）**。決策 D10（2026-10-05 修訂）：ERC-4337 與第三方 Paymaster 不採用（D12 只支援 EOA），
> Gasless 改為「使用者簽名授權＋沒有鏈上特權的代送者」（規格 §13）。

`PaymentGateway.sol`／`IPaymentGateway.sol` 仍在 repo 中，只為說明 Vault 凍結入口 `debitUserToTreasury` 的來歷，並由 `foundry/test/PaymentGateway.t.sol` 覆蓋。
`Deploy.s.sol`（`verify: gas sponsorship must be off`）與 `chain.verifyDeployment` 都要求該角色為零地址；授予它等於讓持有者可扣任何使用者的餘額。
取代它的設計：入金經 `DepositRouter`／`SourceRouter` 使用 USDC 的 EIP-3009（[§2.7](#27-周邊合約-depositrouter-與-sourcerouter)），出金由 Gateway 代送 `Vault.*WithdrawFor`（[§2.2](#22-ivault--資金託管核心)）。

### 2.4 ICrossChainSettlement — 跨鏈結算

> **狀態：已移除**。`ICrossChainSettlement` 與 `CrossChainSettlement` 合約、`creditUser` 式的「Solver 報銷由見證者回報」流程已被決策 D11（2026-10-04 修訂）取代：
> 跨鏈入金改為 CCTP V2 加白名單 Solver 墊付，由 `Solver` 合約自己驗證 Circle 的證明（`MessageTransmitterV2.receiveMessage`）後經 `Vault.depositFor` 入帳，
> 不持有任何 Vault 角色；`ROLE_CROSS_CHAIN` 維持不授予。規則見 [Protocol_Spec_v3.md §12](./Protocol_Spec_v3.md)，合約見 [§2.5](#25-isolver--官方-solver-管理)。

### 2.5 ISolver — 官方 Solver 管理

> **狀態（2026-11-08 修訂）**：v2 的 `ISolver`（白名單 Solver 加 `confirmReimbursement` 見證者）已被重寫的 `Solver` 合約取代（D11 修訂）。以下為目前的介面摘要；
> 流程、費率與殘餘風險以 [規格 §12](./Protocol_Spec_v3.md) 為準。v2 的 F9／F10 缺陷紀錄見 [§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復)。

```
流程（規格 §12.3）:
  1. 使用者在來源鏈呼叫 TokenMessengerV2.depositForBurnWithHook（mintRecipient 與 destinationCaller 都是目標鏈的 Solver 合約；
     hookData = abi.encode(beneficiary, salt)），或經 SourceRouter（Gasless／Zap）。
  2. 墊付: 白名單 Solver 呼叫 fulfillIntent(Intent)，自己的流動性經 Vault.depositFor 記給受益人、平台費經 depositToTreasury 記入國庫。
  3. 報銷／直接入帳: 任何人呼叫 settle(message, attestation)；合約在同一筆交易內呼叫 MessageTransmitterV2.receiveMessage，
     以實際收到的 USDC 補回墊付者（IntentState.SETTLED）或直接存入受益人（IntentState.DIRECT）。

Functions:
├── fulfillIntent(Intent) → intentId           [白名單 Solver]
├── settle(message, attestation) → intentId    [任何人]
├── depositLiquidity(amount) / withdrawLiquidity(amount)   [Solver；被移出白名單後仍可提款]
├── addSolver / removeSolver / setSourceDomain / setFees(platformFeeBps, solverSpreadBps) / sweepUnaccounted(to)   [onlyOwner]
└── Views: computeIntentId、quote(amount, maxFee)、getIntent、getSolverInfo、isAuthorizedSolver、getAuthorizedSolvers(offset, limit)、
           getRemoteTokenMessenger、getFees、getTotalLiquidity、getUnaccounted、getVault、getMessageTransmitter、getTokenMessenger、localDomain

Structs / Enums:
├── Intent { sourceDomain, messageSender, beneficiary, amount, maxFee, salt }
├── IntentRecord { solver, outlay, state }          IntentState { NONE, FRONTED, SETTLED, DIRECT }
└── SolverInfo { isAuthorized, liquidity, pending, totalFronted, totalReimbursed }

Events: SolverAdded／Removed、LiquidityDeposited／Withdrawn、IntentFulfilled、IntentSettled、DirectDeposited、
        SourceDomainUpdated、FeesUpdated、UnaccountedSwept
```

費率上限各 3%（`MAX_PLATFORM_FEE_BPS`、`MAX_SOLVER_SPREAD_BPS` = 300）。Base Sepolia 部署的 `localDomain` 為 6、啟用的來源 domain 為 0（Ethereum Sepolia；Arbitrum Sepolia 的 domain 3 以 `setSourceDomain` 另行登記，見規格 §12.10），
費率 `platformFeeBps` 10、`solverSpreadBps` 20（`foundry/deployments/84532.crosschain.json`）。
v2 的「償付不變式 `Σ availableLiquidity <= 持有 USDC`」由 `SolverInvariant.t.sol` 的 `invariant_liquidityNeverExceedsHeldUSDC`、
`invariant_pendingMatchesOutstandingFronting`、`invariant_vaultSolvency` 延續；另有 `SolverSecurity.t.sol`。

### 2.6 IDispute — 爭議解決（雙簽綁定）

> **狀態（2026-11-08 修訂）**：標題的「雙簽綁定」是 v2 的設計（開爭議時出示 `LockAuthorization` 雙簽）。v3 改為**綁定鏈上逐筆結算紀錄**（F20、D13）：
> 開爭議不再需要附簽名，合約直接讀 `Vault.getSettlement(macaroonId)`。以下為目前的合約；規則見 [規格 §6](./Protocol_Spec_v3.md)。
> 「雙簽」一詞在 v3 指供應商對同一憑證簽兩份不同金額的 `UsageReport`（可罰沒，規格 §6.4）。

```
開爭議的核心防線: 只能對已上鏈結算的憑證開爭議，爭議額不超過結算額，虛構爭議在合約層不可能成立。

openDispute(macaroonId, reason, disputedAmount, evidenceHash) → disputeId
  1. 結算紀錄必須存在（Vault.getSettlement(macaroonId).postedAt != 0）
  2. msg.sender == 紀錄中的 user
  3. 0 < disputedAmount <= record.amount − 已補償額（_compensated）
  4. now <= postedAt + DISPUTE_WINDOW（72 小時）
  5. 每個 macaroonId 只能開一次
  disputeId = keccak256(abi.encode(macaroonId, user, chainid, Dispute 地址))（可確定性推導，重組後相同）
  保證金 computeBond = max(100000, disputedAmount / 10)，自使用者**錢包**收取（先對 Vault approve；不動用 Vault 餘額）；
  同時對供應商保留 disputedAmount（不可出金或 Exit）。

結案路徑（每筆必定在 evidencePeriod + 7 天內可結案）:
├── autoResolve(disputeId)      證據期滿且供應商未提交證據；任何人可呼叫；全額退款、保證金退使用者
├── resolveDispute(...)         owner（仲裁者）；FULL_REFUND／PARTIAL_REFUND／NO_REFUND／REFUND_AND_SLASH，金額須與類型一致
│                                NO_REFUND（狀態 REJECTED）保證金歸供應商，其餘退使用者
└── resolveByTimeout(disputeId) 供應商已提交證據且 now > evidenceDeadline + ARBITRATION_PERIOD（7 天）；任何人可呼叫；不退款、保證金退使用者（D1）

賠付來源: 供應商 Vault 可用餘額（扣除其他爭議的保留額；結案先釋放本筆保留額）→ Registry 質押（compensate）→ 記為 unpaid（不 revert）（規格 §6.3）
雙簽: slashEquivocation(reportA, sigA, reportB, sigB)、claimEquivocationCompensation(macaroonId)（規格 §6.4）
      補償的質押部分須「無進行中爭議且最後一筆結算已過 72 小時」才支付（與 Registry.completeUnstake 相同），餘額部分立即支付；爭議結案時同一筆交易也會支付已證明的補償；
      罰沒以「質押 − 尚未付清的應補」計算。質押是所有使用者共用的賠付池，爭議退款動用質押沒有同類條件（殘餘風險，規格 §6.3）

Admin: setEvidencePeriod（1～7 天）
Views: getDispute、getMacaroonDispute、getProviderActiveDisputeCount、getEvidencePeriod、getDisputeWindow、getArbitrationPeriod、computeBond、
       getCompensated、isEquivocationPunished、owedEquivocationCompensation、getProvenLowerAmount、getDisputeRefunded、previewResolution

Events: DisputeOpened、EvidenceSubmitted、DisputeClosed（帶 status、paidFromBalance、paidFromStake、unpaid、slashAmount）、
        EquivocationSlashed、EquivocationCompensated、EvidencePeriodUpdated

Enums:
├── DisputeStatus { OPENED(保留), EVIDENCE_PERIOD, ARBITRATION(保留), RESOLVED, REJECTED, AUTO_RESOLVED, TIMED_OUT }
├── DisputeReason { OVERCHARGE, SERVICE_NOT_DELIVERED }
│     協議看不到服務內容: 理由只有這兩項，且判定受證據與信任前提限制（AGENTS.md「產品範圍」、規格 §6）；服務品質等主觀申訴不觸發鏈上退款
└── Resolution { FULL_REFUND, PARTIAL_REFUND, NO_REFUND, REFUND_AND_SLASH }
```

參數（規格 §2）：`DISPUTE_WINDOW` 72 小時（v2 為 14 天，自 `expiresAt` 起算）、`evidencePeriod` 1～7 天（預設 2 天；Base Sepolia 部署為 1 天）、
`ARBITRATION_PERIOD` 7 天、`EQUIVOCATION_SLASH_BPS` 1000。仲裁者就是 Dispute 合約的 owner；Gateway **沒有**代理爭議寫入的端點（爭議直接在鏈上操作，見 [§3](#3-gateway-api-介面)、[§9](#9-爭議解決流程v20-雙簽綁定)）。
附署者集合在 Vault（`isValidAttestationSigner`）：ExitManager 驗證挑戰時向 Vault 查詢；Dispute 不再驗證附署（開爭議綁定的是鏈上結算紀錄）。

### 2.7 周邊合約 DepositRouter 與 SourceRouter

> **狀態**：v2 沒有此節；2026-11-08 補上，作為 §2.3 的取代方案。規則見 [規格 §13、§14](./Protocol_Spec_v3.md)。

```
RouterBase（內部）: _collect（驗 EIP-3009 並收款、付手續費）、_swapAll（Uniswap v3 多筆輸入與多跳路徑，輸入必須完全用掉）
DepositRouter（目標鏈）:
├── depositWithAuthorization(auth, beneficiary, fee, feeRecipient, salt)   [任何人送出；EIP-3009 ReceiveWithAuthorization 的 nonce 由 Router 依條件重算]
├── zapAndDeposit(swaps, minUsdcOut, deadline, beneficiary)                [使用者自己送出]
└── depositNonce(...) view；事件 GaslessDeposit、ZapDeposit
SourceRouter（來源鏈）:
├── burnWithAuthorization(auth, BurnParams, fee, feeRecipient)             [免 gas 跨鏈燒毀]
├── zapAndBurn(swaps, minUsdcOut, deadline, BurnParams)
└── burnNonce(...)、hookSaltOf(payer, salt) view；事件 Burned、GaslessBurn
```

兩者沒有 owner、不可升級、交易之間不留資金，也沒有取回誤轉資金的函式；對 Vault 沒有任何角色，入帳經無須許可的 `Vault.depositFor`。
測試：`foundry/test/DepositRouter.t.sol`、`SourceRouter.t.sol`。

---

## 3. Gateway API 介面

**完整規格**: [Gateway_interface.yaml](./Gateway_interface.yaml)（OpenAPI 3.0.3，`info.version` 3.0.0；路徑與方法由 `npm run openapi:check` 與 `Backend/src/api/routes/index.js` 比對）

> **狀態（2026-11-08 修訂）**：端點表由 v2 的 22 個改為目前 OpenAPI 的 **41 個路徑**（2026-11-19 移除固定回 501 的 `/x402/external-pay`）；下表只做分組摘要，端點的請求／回應格式一律以 YAML 為準。
> 認證方式、錯誤碼表已依程式更新。v2 的 `POST /disputes*` 寫入端點、`/admin/solvers*`、`/internal/webhook/*`、`/ws` 與
> `GET /user/{addr}/macaroons/{id}/authorization` 已不存在（見下方「已移除」）。

### 端點總覽（42 個路徑，依功能分組）

| 分組 | 方法 路徑 | 說明 |
|------|-----------|------|
| 系統 | `GET /meta`、`GET /health` | 部署、協議參數與 Indexer 同步狀態（`headBlock`／`safeBlock`／`scannedBlock`／`appliedBlock`／`gaps`／`status`，規格 §10）；健康檢查 |
| 憑證簽發 | `POST /auth/macaroon/prepare`、`POST /auth/macaroon` | 兩段式：prepare 由 Gateway 配發憑證 ID 並回傳待簽的 `LockAuthorization`（無資金效果）；issue 以使用者簽名簽發（圈存、Gateway 附署） |
| 用量回報與證據 | `POST /provider/report`、`POST /provider/report/batch`（1～50 筆）、`GET /macaroons/{id}/evidence`、`GET /provider/{address}/evidence` | 供應商回報用量並取得結算證據包；證據端點需 `AuthQuery` 簽名（供應商整批匯出供 Gateway 失聯時自行結算） |
| 使用者 | `GET /user/{address}/balance`、`POST /user/{address}/withdraw`、`GET /user/{address}/macaroons`、`GET /user/{address}/transactions`、`GET /user/{address}/exit` | 餘額（各分桶）、出金 proof（可要求 `relay: true` 由 Gateway 免費代送）、憑證與鏈上活動、Exit 紀錄 |
| 供應商 | `GET /providers`、`GET /providers/{address}`、`GET /provider/{address}/balance`、`POST /provider/{address}/withdraw`、`GET /provider/{address}/macaroons` | 服務發現（鏈上註冊，依質押排序）、收益與可提領額、出金 proof |
| 結算與爭議（唯讀） | `GET /settlements/{id}`、`GET /settlement/txs`、`GET /disputes`、`GET /disputes/{id}` | 一筆憑證的結算狀態與開爭議所需參數、Gateway 代送的結算交易、爭議鏡像 |
| x402 facilitator | `GET /x402/supported`、`POST /x402/verify`、`POST /x402/settle` | 依 `paymentRequirements.scheme` 分流：`settle402-batch`（舊名 `batch-settlement`）圈存並附署、不廣播交易；`exact` 代送 EIP-3009 轉帳（`X402_EXACT_ENABLED`；見 [§10](#10-x402-標準兼容設計)） |
| 跨鏈入金 | `GET /crosschain/config`、`GET /crosschain/quote`、`POST /crosschain/deposits`、`GET /crosschain/deposits/{id}`、`GET /user/{address}/crosschain/deposits` | 規格 §12；不經手資金、不要求簽名；入帳只來自 Vault 的 `Deposit` 事件 |
| Gasless | `GET /gasless/config`、`POST /gasless/deposit`、`POST /gasless/burn`、`GET /gasless/requests/{id}`、`GET /user/{address}/gasless/requests` | 規格 §13；未設定 `GASLESS_ENABLED=true` 時不提供 |
| Zap | `GET /zap/config`、`GET /zap/quote` | 規格 §14；唯讀的設定與報價，交易由使用者自己送出 |
| 管理（`X-Admin-Api-Key`） | `GET /admin/metrics`、`GET /admin/dead-letters`、`POST /admin/dead-letters/{id}/retry`、`POST /admin/reconcile` | 營運指標（JSON，非 Prometheus 格式）、Indexer 死信重試、立即對帳 |

**已移除（v2 → v3）**：經 Gateway 代理的爭議寫入端點（`POST /disputes`、`/disputes/{id}/evidence`、`/resolve`、`/auto-resolve`；爭議直接在鏈上操作，不需 Gateway 配合）、
`GET /user/{addr}/macaroons/{id}/authorization`（改由證據端點取得）、`/admin/solvers*`（Solver 為合約，狀態由 Indexer 鏡像到 `SolverEvent`）、
`/internal/webhook/*`（Indexer 直接寫 PG，沒有 webhook）、`/ws`（沒有 WebSocket，見 [§7](#7-websocket-事件介面)）。

### 認證方式（無須許可原則）

沒有 API key、沒有註冊審批流程；使用者與供應商端點以 EIP-712 簽名授權。**讀取端點全部公開**（D18：內容是鏈上可得或可由鏈上推導的資料，並已記錄隱私影響）；
受保護的結算證據需證明是當事人。

| 對象 | 方式 | 說明 |
|------|------|------|
| 使用者簽發憑證 | `LockAuthorization` 的 EIP-712 簽名（domain A） | `POST /auth/macaroon`；須與 prepare 紀錄完全相符 |
| 使用者出金 | `WithdrawRequest{account, amount, timestamp}` 的簽名 | `POST /user/{address}/withdraw`；時間窗 `SIGNATURE_WINDOW_SECONDS`（300 秒）、同一 digest 只能用一次 |
| 供應商回報 | `UsageReport{macaroonId, actualAmount, reportedAt}` 的簽名 | `POST /provider/report`；一張憑證只接受一個金額，衝突回報保存為證據 |
| 取得結算證據 | `AuthQuery{account, macaroonId, timestamp}` 的簽名 | 標頭 `X-Auth-Account`、`X-Auth-Timestamp`、`X-Auth-Signature`；整批匯出時 `macaroonId = "*"` |
| Gasless | USDC EIP-3009 授權簽名（在請求本文） | `/gasless/deposit`、`/gasless/burn`；代送者不能更改簽名涵蓋的條件 |
| 供應商驗證憑證 | x402 v2 `PaymentPayload`（ECDSA） | 本地驗證，不需 Gateway 秘密（規格 §4、§8；[§6.1](#61-供應商必須實作的三件事)） |
| 管理員 | `X-Admin-Api-Key`（`ADMIN_API_KEY`） | 僅 `/admin/*` |

沒有「內部服務 API key」：v2 的 `X-Internal-Api-Key` 與 webhook 已移除。寫入端點另有限流（Redis，依簽名者與 IP；Redis 不可用時 POST 回 50001），各路由上限見 `Backend/src/redis/rateLimiter.js`。

### v2.0 DTO 修訂摘要（歷史）

> **狀態**：v2 這張表記錄「`Gateway_interface.yaml` 待同步項」。這些項目已完成，且格式又隨 v3 改變；現在的 DTO 以 YAML 為準。留下對照以便閱讀舊文件：

| v2 的描述 | v3 現況 |
|-----------|---------|
| `MacaroonRequest.signature`、`MacaroonResponse` 帶 `lockAuthorization`／`userSignature`／`gatewayAttestation` | 兩段式 `POST /auth/macaroon/prepare` → `POST /auth/macaroon`；回應為 `IssuedCredential`，含 x402 v2 `PaymentPayload` |
| `ReportUsageRequest.providerSignature` 為 `UsageReport` 簽名、新增 `reportedAt` | 相同；回應帶完整證據包（含 Gateway 的結算附署），供應商須立刻保存 |
| `OpenDisputeRequest`（雙簽）、`DisputeResponse.reason` 收窄 | 沒有開爭議的 API；`GET /disputes*` 為鏈上事件的鏡像，`reason` 只有 `OVERCHARGE`／`SERVICE_NOT_DELIVERED` |
| `GET /user/{addr}/macaroons/{id}/authorization` | 改為 `GET /macaroons/{id}/evidence` 與 `GET /provider/{address}/evidence` |
| 錯誤碼新增 40017、40045、40046、40904 | 40017 仍使用；40045、40046、40904 已移除（見下表） |

### 統一錯誤碼表

> 唯一來源是 [`Backend/src/core/errors.js`](../src/core/errors.js)（該檔註解要求同步本表）。「保留」表示該碼仍定義、前端仍有對應訊息，但目前 `Backend/src/` 沒有任何程式丟出它；「已移除」的碼不再定義，也不要重新使用（2026-11-14 以 grep 確認）。

| 錯誤碼 | HTTP | 說明 |
|--------|------|------|
| 40001 | 400 | 請求格式錯誤 |
| 40010 | 400 | 地址不符 EIP-55 |
| 40011 | 400 | 金額格式錯誤 |
| 40012 | 402 | 可用餘額不足 |
| 40013 | 400 | 使用者 EIP-712 簽名失敗 |
| 40014 | 400 | 供應商簽名失敗（UsageReport） |
| 40015 | 400 | 金額超過圈存上限 |
| 40016 | 400 | 不支援的 chainId |
| 40017 | 400 | LockAuthorization 簽名無效 |
| 40018 | 409 | 這份簽名請求已被使用（重放） |
| 40019 | 400 | 找不到對應的 prepare 紀錄（逾時、已簽發或參數不符） |
| 40020 | 403 | 供應商未註冊或已停用 |
| 40030 | — | 已移除 |
| 40031 | 403 | 供應商有進行中爭議，出金凍結（保留：v3 改為只保留爭議金額） |
| 40040 | — | 已移除（原為證據期已結束） |
| 40041 | — | 已移除（原為非爭議當事人） |
| 40042 | — | 已移除（原為未達自動裁決條件） |
| 40043 | 400 | 超過每日出金上限（保留：每日上限由 Vault 鏈上強制） |
| 40044 | 400 | 未達最低出金金額（`WITHDRAW_MIN_AMOUNT`，預設 1 USDC） |
| 40045 | — | 已移除（原為超過爭議窗口） |
| 40046 | — | 已移除（原為爭議理由不可裁決） |
| 40047 | 402 | 金額超過鏈上已結算的餘額，待下一輪結算後重試 |
| 40048 | 409 | 帳戶可用餘額為負，待對帳 |
| 40049 | 409 | 帳戶有進行中的 Exit，暫停簽發 |
| 40050 | 403 | 供應商曝險上限（依質押的風控，D6） |
| 40051 | 400 | 代送手續費低於下限（Gasless，規格 §13） |
| 40052 | 400 | EIP-3009 授權尚未生效或期限太近，無法代送；出金請求時間戳過於未來 |
| 40053 | 402 | 錢包的 USDC 少於授權金額 |
| 40054 | 400 | 找不到換成 USDC 的路徑（Zap 報價，規格 §14） |
| 40057 | 400 | 支出委託的欄位或時間不合法（回應帶 `reason`，例如 `delegate_is_owner`、`register_by_passed`、`duration_too_long`；AGENT_MANDATE_PLAN_2026-12） |
| 40058 | 400 | 委派簽的憑證超出委託的單張上限、時間界線，或委託已到期（回應帶 `reason`：`cap_per_lock`、`time_bound`、`mandate_expired`） |
| 40059 | 400 | 代理政策文件不合法（回應帶 `path`、`reason`） |
| 40060 | 400 | 代理政策的 `issuedAt` 超前太多 |
| 40100 | 401 | 未授權（缺少或無效的認證） |
| 40300 | 403 | 禁止 |
| 40306 | 403 | 委託的剩餘額度不足以支付這張憑證的上限（回應帶 `remaining`，可能為負） |
| 40307 | 403 | 委託沒有上傳政策，拒絕自主簽發 |
| 40308 | 403 | 供應商不在委託政策的允許清單內 |
| 40401 | 404 | 憑證不存在 |
| 40402 | 404 | 供應商不存在 |
| 40403 | — | 已移除（原為使用者不存在） |
| 40404 | 404 | 跨鏈入金不存在 |
| 40405 | 404 | 代送請求不存在 |
| 40406 | 404 | 找不到這份支出委託 |
| 40407 | 404 | 這份委託還沒有上傳政策 |
| 40901 | 409 | 憑證已結算（重放被拒） |
| 40902 | 409 | Nonce 已使用（出金時鏈上 nonce 領先帳本，需人工檢查） |
| 40903 | — | 已移除（原為爭議已存在） |
| 40904 | — | 已移除（原為結算批次已入帳） |
| 40905 | 409 | 此憑證的回報期限已過（回應帶 `status`、`selfSettleAfter`、`settleDeadline`） |
| 40906 | 409 | 相同 ID 的憑證已存在 |
| 40907 | 409 | 此憑證已回報過不同金額（回應帶 `acceptedAmount`） |
| 40908 | 409 | 憑證屬於舊部署，不能在此處理 |
| 40909 | 409 | 對帳發現帳本高於鏈上餘額（或無法讀取鏈上餘額），暫停該帳戶（或全部）的簽發與出金，待對帳一致後自動解除（FIX_PLAN BP-1） |
| 40910 | 409 | 委託已撤銷（回應帶 `revokedAt`） |
| 40911 | 409 | 委託暫停自主簽發：已用額度與鏈上不一致待對帳（`pausedReason` 或 `MANDATE_LEDGER_BEHIND` 對帳暫停；回應帶 `reason`） |
| 40912 | 409 | 委託尚未生效（`validAfter` 未到） |
| 40913 | 409 | 這把委派金鑰已登記過其他委託 |
| 40914 | 409 | 政策版本必須是現行版本加 1（回應帶 `expected`） |
| 42901 | 429 | 請求頻率超限 |
| 42902 | 429 | 此帳戶的代送額度已用完（排隊上限，或每日免費代送出金次數） |
| 42903 | 429 | 委託政策的每小時簽發上限已達（回應帶 `scope`：`mandate` 或 `provider`） |
| 50000 | 500 | 內部錯誤 |
| 50001 | 500 | Redis 連線失敗（限流不可用時寫入暫停） |
| 50002 | 500 | 簽名服務不可用（保留：金鑰未設定時丟出一般錯誤，結果為 50000） |
| 50003 | 501 | 功能停用（例如未啟用的 Gasless 出金） |
| 50301 | 503 | 鏈上狀態暫時不可用，資金操作暫停 |
| 50302 | 503 | Indexer 有缺口或停滯，資金操作暫停 |
| 50304 | 503 | 讀不到委託在鏈上的撤銷狀態，暫停自主簽發 |

---

## 4. 資料庫 Schema

**完整規格**: [schema.prisma](../prisma/schema.prisma)（遷移在 `Backend/prisma/migrations/0000_baseline` ～ `0010_tx_lifecycle`，用 `prisma migrate deploy` 套用）

> **狀態（2026-11-08 修訂）**：v2 的 ER 圖與「14 個 Model」已過時，目前 schema 有 **33 個 model、17 個 enum**。
> D8 之後 PostgreSQL 是鏈下帳本的權威：資金效果一律是帶唯一 `opKey` 的雙邊分錄（`LedgerOp`／`LedgerEntry`），`Account` 是各桶餘額的彙總（規格 §7）。

### 實體關聯圖 (ER Diagram)

下圖只畫有外鍵關聯的 v3 核心表；`Account`、`Withdrawal`、`ExitRequest`、`ProcessedEvent`、`RelayRequest`、`CrossChainDeposit` 等以地址、ID 或 `opKey` 關聯，沒有 Prisma 外鍵。

```mermaid
erDiagram
    User ||--o{ MacaroonTicket : "owns"
    Provider ||--o{ MacaroonTicket : "receives"
    MacaroonTicket ||--o{ UsageReportEvidence : "reports"
    MacaroonTicket ||--o{ SettlementTxItem : "queued_in"
    SettlementTx ||--o{ SettlementTxItem : "contains"
    MacaroonTicket ||--o| Dispute : "may_have"
    Dispute ||--o{ DisputeEvidence : "contains"
    LedgerOp ||--o{ LedgerEntry : "entries"

    MacaroonTicket {
        string macaroonId PK
        string macaroonIdHash UK
        string status "MacaroonStatus"
        string onChainStatus "OnChainSettleStatus"
        bigint maxCapAmount
        bigint actualAmount
        timestamptz expiresAt
        timestamptz settleDeadline
        string userLockSignature
        string gatewayAttestation
        string usageReportSignature
        string settlementAttestation
    }
    Account {
        varchar42 address PK
        bigint available
        bigint locked
        bigint spentUnposted
        bigint withdrawPending
        bigint earnedUnposted
        bigint bondHeld
        bigint disputeReserved
        bigint version
    }
    LedgerOp {
        string opKey PK
        string kind
        string refType
        string refId
        string revertOf
    }
    LedgerEntry {
        bigint id PK
        string opKey FK
        varchar42 address
        string bucket "LedgerBucket"
        bigint delta
    }
    SettlementTx {
        uuid id PK
        string status "SettlementTxStatus"
        string txHash
        int txNonce
        json txState
    }
    SettlementTxItem {
        uuid settlementTxId FK
        string macaroonId FK
    }
    UsageReportEvidence {
        uuid id PK
        string macaroonIdHash
        bigint actualAmount
        string signature
        boolean accepted
    }
    Withdrawal {
        uuid id PK
        varchar42 account
        int nonce
        string requestDigest UK
        string status "WithdrawalStatus"
    }
    Dispute {
        uuid id PK
        string macaroonId UK
        string onChainDisputeId UK
        string status "DisputeStatus"
        bigint disputedAmount
        bigint bondAmount
    }
    DisputeEvidence {
        uuid id PK
        uuid disputeId FK
        string evidenceHash
    }
    ExitRequest {
        string id PK
        bigint exitId
        varchar42 account
        string status "ExitRequestStatus"
    }
    ProcessedEvent {
        bigint id PK
        string blockHash
        int logIndex
        string status "ProcessedEventStatus"
    }
    IndexerState {
        string id PK
        bigint scannedBlock
        bigint safeBlock
    }
```

### Model 總覽（33 個）

| 類別 | Model | 說明 |
|------|-------|------|
| 帳本（權威） | `Account`、`LedgerOp`、`LedgerEntry` | 六個分桶（`AVAILABLE`／`LOCKED`／`SPENT_UNPOSTED`／`WITHDRAW_PENDING`／`EARNED_UNPOSTED`／`BOND_HELD`）加非分桶的 `disputeReserved`；`Account.version` 每次變動遞增，Redis 投影只接受較新的版本 |
| 憑證與結算 | `MacaroonTicket`、`UsageReportEvidence`、`SettlementTx`、`SettlementTxItem` | 憑證狀態機見規格 §8；`UsageReportEvidence` 保存每一份收到的有效用量簽名（含被拒絕的衝突回報）；`SettlementTx` 保存簽名交易與在途紀錄（`txState`、`txRev`，規格 §17） |
| 出金 | `Withdrawal` | 每張出金 proof；nonce 於 PG 交易內配發並與扣款同時提交 |
| 鏈上事件與同步 | `ProcessedEvent`、`IndexedBlock`、`IndexerState`、`GovernanceEvent` | 事件永久去重（`chainId + blockHash + logIndex`；`APPLIED`／`DEAD`／`REVERTED`）、重組偵測、掃描進度與套用進度分開、治理事件可見性 |
| 鏈上實體鏡像 | `Provider`、`Dispute`、`DisputeEvidence`、`ExitRequest`、`OnChainTransaction` | 由 Indexer 依事件寫入；`Provider` 只能來自鏈上 `ProviderRegistered`（`syncedFromChain`）；`OnChainTransaction` 是入金、結算、出金、Exit 的活動紀錄（`GET /user/{address}/transactions` 讀取） |
| 使用者紀錄 | `User` | 簽發憑證時建立；餘額一律以 `Account` 為準，v2 的餘額快照欄位不再使用 |
| 跨鏈入金 | `CrossChainDeposit`、`CrossChainCursor`、`SolverEvent` | 流程追蹤資料，**不是帳本**；`SolverEvent` 為 Solver 合約事件的鏡像 |
| Gasless | `RelayRequest`、`RelayBudget` | 代送請求與免費代送的全體每日名額；不是帳本 |
| 風控與對帳 | `ReconciliationHold`、`ReconciliationRun` | 帳本高於鏈上的帳戶暫停簽發與出金；最近一次對帳結果供 `/admin/metrics` 讀取 |
| 營運 | `AuditLog`、`OutboxEvent` | `AuditLog.action` 為字串（不再是 enum）；`OutboxEvent` 以租約（`lockedBy`／`lockedUntil`）供多 worker 原子 claim，目前只投遞 `ACCOUNT_PROJECTION` |
| v2 遺留（v3 不讀寫） | `SettlementBatch`、`IndexerCursor`、`SolverIntent`、`TreasuryLedger`、`BalanceSnapshot`、`Solver` | 保留是因為既有部署的歷史資料與遷移證據不得遺棄；只由 `scripts/migrate-v3.js` 讀取。刪除前須確認所有環境已完成遷移並另行封存 |

### 型別與慣例（仍適用）

| 項目 | 說明 |
|------|------|
| 金額 | `BigInt`（USDC 最小單位，6 位小數），搭配 `0001_check_constraints` 的非負與業務不變式約束；`Account.available` 允許為負（deficit），不截為 0 |
| UUID／時間／地址 | `@db.Uuid`、`@db.Timestamptz(3)`、`@db.VarChar(42)` |
| 事件唯一性 | `ProcessedEvent` 以 `blockHash` 為鍵：重組後同一交易落在新區塊是另一筆事件，舊事件先以反向分錄撤銷 |
| 在途交易唯一性 | `SettlementTx` 的 `(chainId, fromAddress, txNonce)` 與 `txHash` 唯一性由部分唯一索引保證（遷移 0002、0010） |
| 部署綁定 | 一個資料庫的帳本只對應一個 Vault 部署；重新部署必須使用新的資料庫（啟動時檢查） |

### v1.2／v2.0 Schema 變更摘要（歷史）

v1.2 的型別慣例（BigInt、Uuid、Timestamptz、複合唯一鍵、CHECK 約束）仍然有效，已併入上表。v2.0 當時規劃的變更，目前的結局如下：

| v2.0 規劃項 | 結局 |
|-------------|------|
| `MacaroonTicket.userLockSignature`／`gatewayAttestation`／`lockNonce` | 已實作，簽發當下寫入（爭議、Exit 與離線結算的證據） |
| `Provider.syncedFromChain`、`Provider.pubKey` 可為 null | 已實作 |
| 新 Model `SettlementBatch`、`MacaroonTicket.settlementBatchId` | 已被 `SettlementTx`／`SettlementTxItem` 取代（D13：逐筆結算、不再有批次 root）；舊表與欄位保留為歷史資料 |
| Enum `DisputeReason` 收窄 | 已實作（`OVERCHARGE`／`SERVICE_NOT_DELIVERED`） |
| Enum `AuditAction` 新增值 | `AuditLog.action` 已改為字串，現用值包含 `LOCK_AUTH_ISSUED`、`MACAROON_SETTLED`、`MACAROON_EXPIRED`、`SETTLEMENT_VOIDED`、`WITHDRAW_PROOF_ISSUED`、`WITHDRAW_PROOF_RECLAIMED`、`RELAY_REQUEST_ACCEPTED`、`RECONCILIATION_MISMATCH` |
| `TxType.SETTLEMENT_POSTED`／`GAS_DEDUCTED` | 值仍在 enum 中但 v3 不產生；v3 新增 `SETTLEMENT_ITEM`、`EXIT` |

### Enum 總覽（17 個）

`TxStatus`、`TxType`、`MacaroonStatus`（含 v3 的 `PREPARED`／`CANCELLED`／`VOID`）、`TreasuryTxType`、`DisputeStatus`（含 `TIMED_OUT`）、`DisputeReason`、`DisputeResolution`、`IntentStatus`、`SettlementBatchStatus`、
`OnChainSettleStatus`、`LedgerBucket`、`SettlementTxStatus`、`WithdrawalStatus`、`ProcessedEventStatus`、`ExitRequestStatus`、`CrossChainStatus`、`RelayStatus`。

`DisputeStatus`、`DisputeReason`、`DisputeResolution` 與 `foundry/src/interface/IDispute.sol`、`Gateway_interface.yaml` 三層必須同步（schema 檔頭註解）；`TxType`／`IntentStatus`／`TreasuryTxType`／`SettlementBatchStatus` 屬 v2 遺留。

---

## 5. Redis Key 結構

**完整規格**: [Redis_key_struct.txt](./Redis_key_struct.txt)

> **狀態（2026-11-08 修訂）**：v2 的 21 個 key pattern（熱帳本、Lua 記帳、冪等鎖、Nonce 計數、爭議凍結 Set、Solver 流動性、Gas 追蹤等）**已全部移除**（D8）。
> 現在 Redis 只保存「可由 PostgreSQL 重建」的資料；任何資金判斷（簽發、回報、出金、到期、回收）只讀 PostgreSQL 並鎖定帳戶列，Redis 全部遺失不影響資金正確性。

### 命名空間

前綴 `x402:v3:{chainId}:{vault 地址的前 8 個 hex}`（例：`x402:v3:84532:0f2529d8`）。前綴含協議版本、chainId 與 Vault 地址：重新部署合約後自動換到新的命名空間，不與舊部署的投影混用（實作：`Backend/src/redis/keyBuilder.js`）。

### Key 總覽（目前程式使用的三種）

| Key | Type | TTL | 用途 |
|-----|------|-----|------|
| `{prefix}:acct:{address 小寫}` | Hash | 無 | 帳戶餘額快照（`version` 加各桶餘額、`disputeReserved`、`totalEarned`、`updatedAt`）；只有 `outboxWorker` 與重建／修復才寫入，且僅在 `version` 較新時覆寫（Lua `setSnapshotIfNewer`，覆寫前先 DEL 整個 hash） |
| `{prefix}:rl:{routeId}:{鍵 小寫}` | String（整數） | 窗口秒數（60） | 固定窗口限流計數（Lua `rateLimit`）；帶地址的請求同時計入地址桶與 IP 桶（IP 上限為路由上限 × 5；`/auth/macaroon/prepare` 與 `/auth/macaroon` 驗簽前不看請求裡的地址，只計入 IP 桶，上限同為 × 5，避免第三方以他人地址耗盡擁有者的配額）；簽名驗證後另以 `verified:{簽名者地址}` 桶再計一次（`rateLimiter.assertVerified`） |
| `{prefix}:alert:withdraw-window` | Sorted Set | 窗口長度 | 出金簽名額的滑動窗，只用於告警，不阻擋任何出金（Lua `withdrawWindow`；見 `Redis_key_struct.txt` C 節） |

讀取：`GET /user/{address}/balance`、`/provider/{address}/balance`、`/providers/{address}` 先讀快照，未命中時改讀 PG 並可回填。Redis 不可用時：GET 放行，POST 回 50001（沒有濫用防護時不簽發）。

### Redis 操作層實作

```
Backend/src/redis/
├── client.js        # ioredis 連線管理
├── keyBuilder.js    # key 前綴與建構函式（account、rateLimit、withdrawAlertWindow）
├── luaScripts.js    # 3 個 Lua：setSnapshotIfNewer、rateLimit、withdrawWindow
├── projection.js    # 帳戶快照的寫入／修復／讀取／清除
├── rateLimiter.js   # 路由限流（含以驗證後身分限流的 assertVerified）
└── index.js         # initialize()／close()
```

重建與驗證：`node scripts/rebuild-redis.js`（清除本命名空間的帳戶快照後由 PG 重寫）、`--verify`（只比對，有差異時 exit 1）；重建期間服務可持續運作。
`reconciliation` worker 也會以 PG 覆寫不一致的快照。v2 的 `recovery.js`（10 步災難重建，含冪等鎖重建）已隨熱帳本移除。

---

## 6. 結算協議規格

> **狀態（2026-11-08 修訂）**：v2 的「HMAC Macaroon 驗證、`idempotent:settle` 鎖、Redis `pending_balance` 即時入帳、每小時 `postSettlementBatch`」已全部被取代。
> 協議對供應商的要求仍可歸納為**驗證、回報、回執**，但內容已改寫。規則以 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md) 為準，操作步驟見 [Provider_Guide_v3.md](./Provider_Guide_v3.md)，
> 參考實作是 `Backend/sdk/provider/`（只依賴 ethers 與 Node 內建模組，範圍限於支付流程，不是通用 SDK 平台）。

供應商用任何語言、任何傳輸方式（HTTP／WebSocket／gRPC／自訂協定）服務客戶；協議只管下列事項。

### 6.1 供應商必須實作的三件事

```
1. 驗證 (Verify) — 完全本地，不需要 Gateway 在線，也不需要任何 Gateway 秘密
   輸入: 客戶在 PAYMENT-SIGNATURE 標頭帶的 x402 v2 PaymentPayload（ECDSA 附署的持有者憑證）
   驗證（純函式 verifyPaymentPayload，Backend/src/core/credential.js；SDK 版本在 sdk/common/credential.js）:
     a. x402Version == 2、scheme、network（eip155:{chainId}）
     b. 授權內容: chainId、provider == 自己的地址、外層 accepted（payTo／amount／asset／vault）不得與已簽名的授權矛盾
     c. 尚未到期（expiresAt > now）；maxCap 不低於本次預估費用
     d. 使用者簽名還原出的地址 == authorization.user
     e. Gateway 圈存附署還原出的地址在有效附署者集合（Vault.isValidAttestationSigner，或 GET /x402/supported 的 signers）
   另需確認: 尚未在鏈上結算（Vault.isSettled）、同一個 macaroonId 只服務一次。
   憑證是持有者憑證，被截取者可在 maxCap 與有效期內使用；以 TLS 傳輸，會話協議（規格 §15）可降低截取風險。

2. 回報 (Report) 並保存證據 — 不阻塞服務路徑
   POST /provider/report（單筆）或 /provider/report/batch（1～50 筆）
   簽名: EIP-712 UsageReport { macaroonId, actualAmount, reportedAt }，domain A（X402／1／chainId／Vault）
   時限: 憑證到期後 REPORT_GRACE（15 分鐘）內
   回應的 evidence 是完整結算證據包（含 Gateway 的結算附署），必須立刻保存；也可整批匯出（AuthQuery 簽名）
   一張憑證只能有一個金額：相同金額重送冪等；不同金額會被拒（40907）並保存為衝突證據，構成可被罰沒的雙簽（規格 §6.4）
   0 元回報合法：鏈下全額釋放，不送鏈上（D15）

3. 回執 (Receipt) — 會話協議的一部分，選用但建議
   供應商對每次成功的呼叫簽 X402-RECEIPT（累計金額與回應內容雜湊，規格 §15），使用者有供應商簽過的票根為憑；
   不採用會話協議時，憑證退回單純的持有者憑證。失敗的呼叫（4xx、5xx）不計費、沒有票根。
```

v2 把「爭議中沒有回執視同未交付」寫成協議規則。v3 的爭議只看鏈上結算紀錄與雙方提交的證據雜湊，協議看不到服務內容也不判定服務品質（規格 §6、AGENTS.md「產品範圍」）；
Voucher 與 Receipt 只是使用者與供應商之間可出示的證據。

### 6.2 回報格式（v3）

```json
// POST /provider/report
{
  "macaroonId": "550e8400-e29b-41d4-a716-446655440000",   // UUID 或 bytes32 皆可
  "actualAmount": "450000",                                // USDC 最小單位字串；0 ≤ actualAmount ≤ maxCap
  "reportedAt": 1790000000,                                // UsageReport 簽名欄位（Unix 秒）
  "providerSignature": "0x..."                             // 對 UsageReport 的 EIP-712 簽名（65 byte；64 byte EIP-2098 由後端展開）
}
```

回應與完整欄位以 [Gateway_interface.yaml](./Gateway_interface.yaml) 的 `/provider/report` 為準；v2 的 `usageBreakdown`、`metadata` 欄位不在 v3 契約中。

### 6.3 資金到帳路徑（供應商視角）

```
回報成功 → 同一個 PG 交易: 憑證 LOCKED → SETTLED、分錄（使用者 LOCKED→SPENT_UNPOSTED，供應商 EARNED_UNPOSTED +(X−fee)）
         → 簽出結算附署並排入代送（onChainStatus = QUEUED）
         → 每小時 settlementPoster 以多個有界批次呼叫 Vault.postSettlement（逐筆驗證三方簽名；任何人可代送）
         → Indexer 套用 SettlementItemApplied 事件：EARNED_UNPOSTED → AVAILABLE，鏈上餘額入帳
         → 取得 proof（POST /provider/{address}/withdraw）後呼叫 Vault.providerWithdraw 出金
注意: 可提領額以鏈上已入帳餘額為準（約一小時延遲），不是鏈下的 EARNED_UNPOSTED。
Gateway 不可用: 階段一（到期後 2 小時內）用保存的證據（含結算附署）、階段二（再 2 小時）不需結算附署，由供應商自行 postSettlement（sdk/provider 的 selfSettle／autoSettle，scripts/provider-settle.js）。
已回報但始終無法上鏈（例如使用者鏈上餘額不足）: 過了結算期限後 Gateway 沖銷鏈下收入，損失由供應商承擔（D22）。
```

---

## 7. WebSocket 事件介面

> **狀態：未實作（已不在目前設計內）**。v2 規劃的 `/v1/ws`、`balance_updated` 等 10 個事件從未實作，Gateway 的 `src/api/` 沒有 `ws/`，前端與代理以 REST 輪詢取得進度
> （React Query 的 `refetchInterval`；跨鏈入金與 Gasless 代送各有進度端點與 `phase`／`status`，見規格 §12.7、§13.4）。
> 沒有 WebSocket 的原因是它屬於 UX 層、不影響資金安全，且 D8 之後狀態以 PG／鏈上為準，輪詢已足夠；目前沒有恢復計畫。
>
> 同樣不存在的還有 Indexer 到 Gateway 的 `/internal/webhook/*`：Indexer 直接寫 PostgreSQL（規格 §10）。
> 現有的對外通知只有營運告警：`level: "alert"` 的日誌事件會送到 `ALERT_WEBHOOK_URL`（選填，同類每 `ALERT_THROTTLE_SECONDS` 秒最多一次，`Backend/src/core/alerts.js`），內容不是使用者事件。

---

## 8. 跨鏈流程 (Circle CCTP)

> **狀態（2026-11-08 修訂）**：v2 的流程（`ISolver.fulfillIntent` → `ICrossChainSettlement.solverDeposit` → `IVault.creditUser`，見證者 `confirmReimbursement` 報銷）已移除。
> 下圖為 D11（2026-10-04 修訂）後的 CCTP V2 ＋ 白名單 Solver 墊付流程；規則、費率、殘餘風險與推演檢查見 [規格 §12](./Protocol_Spec_v3.md)，
> 合約見 [§2.5](#25-isolver--官方-solver-管理)，Gateway 的三個 worker 見 [§13.1](#131-進程拆分)。測試網路徑是 Ethereum Sepolia 與 Arbitrum Sepolia 到 Base Sepolia（多條來源鏈見規格 §12.10）。

```mermaid
sequenceDiagram
    autonumber
    participant User as 使用者
    participant Src as 來源鏈（TokenMessengerV2 / SourceRouter）
    participant Watcher as cctpWatcher（Gateway）
    participant Bot as solverBot（參考 Solver）
    participant Solver as Solver 合約（目標鏈）
    participant Vault as Vault（目標鏈）
    participant IDX as Indexer
    participant Relayer as cctpRelayer（Gateway）
    participant Iris as Circle Iris

    User->>Src: depositForBurnWithHook（mintRecipient＝destinationCaller＝Solver 合約，hookData＝受益人與 salt）
    Watcher->>Src: 掃 DepositForBurn（只到 head − 確認數）→ 寫入 CrossChainDeposit
    Bot->>Solver: fulfillIntent(Intent)（自行確認：燒毀指向本合約、已達確認數、額度內、非快速轉帳、證明未出）
    Solver->>Vault: depositFor(受益人, userAmount)、depositToTreasury(platformFee)
    Vault-->>IDX: Deposit 事件（safe 區塊）
    IDX->>IDX: 套用入金分錄 → 使用者餘額可用
    Relayer->>Iris: 查證明
    Relayer->>Solver: settle(message, attestation)
    Solver->>Solver: MessageTransmitterV2.receiveMessage → 鑄幣
    alt 該 intent 已墊付（FRONTED）
        Solver->>Solver: 補回墊付 Solver 的流動性（SETTLED）
    else 未墊付
        Solver->>Vault: depositFor(受益人, 扣除平台費後金額)（DIRECT）
    end
```

要點：

- 帳本的入帳來源只有 Vault 的 `Deposit` 事件（由 Indexer 套用）；`CrossChainDeposit`、`CrossChainCursor`、`SolverEvent` 只追蹤流程，不是帳本。
- 受益人與金額只來自 Circle 已證明的訊息；Gateway、Solver、代送交易的人都不能更改。
- Gateway 全部停機時，使用者向 Circle 取得證明後自行送 `settle`（規格 §12.9）。
- `GET /crosschain/deposits/{id}` 的 `phase`：`SOURCE_PENDING`、`SOURCE_CONFIRMED`、`CREDITED_ON_CHAIN`、`CREDITED`、`COMPLETED`、`REORGED`／`UNSUPPORTED`／`NEEDS_ATTENTION`（規格 §12.7）。
- v2 的「ETH 12 個確認、L2 1 個」改為 Gateway 設定 `CROSSCHAIN_SOURCE_CONFIRMATIONS`（預設 2，參考 Solver 的風控，不是鏈上保證）。

---

## 9. 爭議解決流程（v2.0 雙簽綁定）

> **狀態（2026-11-08 修訂）**：標題的「v2.0 雙簽綁定」是歷史名稱（為保持連結穩定而保留）。v3 的爭議**綁定鏈上逐筆結算紀錄**，不再出示 `LockAuthorization` 雙簽（F20、D13）；
> Gateway 沒有代發爭議交易的路徑，凍結旗標（Redis `dispute:freeze:*`）也已移除，改為鏈上對供應商保留爭議金額。規則見 [規格 §6](./Protocol_Spec_v3.md)。

**開啟路徑只有一條，且不需要 Gateway**：使用者（結算紀錄中的 `user`）直接呼叫鏈上 `Dispute.openDispute(macaroonId, reason, disputedAmount, evidenceHash)`。
`GET /settlements/{id}` 提供鏈上結算狀態、爭議窗口結束時間與參數（`disputeParams`），僅供參考；合約自己檢查所有條件。

**資料流原則**：鏈上為唯一權威；PG 的 `Dispute`／`DisputeEvidence` 由 **Indexer 監聽事件回寫**，`GET /disputes*` 只是鏡像。Gateway 不在同一請求內寫鏈上與資料庫。

```mermaid
sequenceDiagram
    autonumber
    participant User as 使用者
    participant Provider as 供應商
    participant Chain as Dispute／Vault／Registry
    participant IDX as Indexer
    participant PG as PostgreSQL

    Note over User: 結算上鏈後 72 小時內；需先對 Vault approve 保證金
    User->>Chain: openDispute(macaroonId, reason, disputedAmount, evidenceHash)
    Chain->>Chain: 驗證結算紀錄、msg.sender == user、金額、窗口、每憑證一次
    Chain->>Chain: Vault.reserveDisputeBond（自錢包收保證金）＋ reserveDisputeAmount（對供應商保留爭議額）
    Chain-->>IDX: DisputeOpened、DisputeBondReserved、DisputeReserveChanged
    IDX->>PG: 寫入 Dispute、保證金與保留額分錄（opKey 冪等）

    Note over User,Provider: 證據期（evidencePeriod，1～7 天）
    User->>Chain: submitEvidence(disputeId, evidenceHash)
    Provider->>Chain: submitEvidence(disputeId, evidenceHash)
    Chain-->>IDX: EvidenceSubmitted → DisputeEvidence

    alt 供應商證據期內未回應
        User->>Chain: autoResolve(disputeId)（任何人可呼叫；全額退款、保證金退使用者）
    else 仲裁者裁決（owner）
        Chain->>Chain: resolveDispute（FULL／PARTIAL／NO_REFUND／REFUND_AND_SLASH）
    else 供應商已回應、仲裁者逾期（證據期後 7 天）
        User->>Chain: resolveByTimeout(disputeId)（不退款、保證金退使用者，D1）
    end
    Chain->>Chain: 退款先由供應商 Vault 餘額支付，不足由質押補足（Registry.compensate），仍不足記為 unpaid，不 revert
    Chain-->>IDX: DisputeClosed、DisputeRefundExecuted、DisputeBondReleased、ProviderSlashed／ProviderCompensated
    IDX->>PG: 更新 Dispute 終態與分錄
```

**不變式與限制**：

- 每個 `macaroonId` 只能開一次；`disputedAmount ≤ 結算額 − 已補償額`；保證金 `max(0.1 USDC, 爭議額 × 10%)`（D2）。
- 爭議保留額只限制供應商的出金與 Exit，不阻擋已附署的圈存結算（規格 §6.3 的殘餘風險）。
- 原因只有 `OVERCHARGE`／`SERVICE_NOT_DELIVERED`；協議看不到服務內容，判定依雙方提交的證據雜湊與仲裁者的判斷，信任前提是仲裁者（Dispute owner）。
- 凍結一致性：v2 的「Redis flag → 回查 PG」fallback 不再需要；保留額在鏈上（`Vault.getReservedAmount`），Indexer 以 `DisputeReserveChanged` 鏡像為 `Account.disputeReserved`。

---

## 10. x402 標準兼容設計

> **狀態（2026-11-19，D23）**：已照源碼改寫。相容範圍分三層：
>
> 1. **傳輸與 facilitator 介面**：採用 x402 v2（`x402Version: 2`、`PAYMENT-REQUIRED`／`PAYMENT-SIGNATURE`／`PAYMENT-RESPONSE`、
>    `PaymentRequired.accepts[]`、`/x402/supported`、`/x402/verify`、`/x402/settle`）。
> 2. **本專案的 scheme `settle402-batch`**：Vault 帳戶加鏈下圈存的自訂綁定，以 x402 的 scheme 擴充機制定義
>    （規格：[x402_scheme_settle402_batch.md](x402_scheme_settle402_batch.md)）。2026-11-19 以前叫 `batch-settlement`，
>    與官方 2026-05 合併的同名 EVM 綁定（逐通道的單向支付通道）撞名、語意不同而無法互通，所以改名；舊名在過渡期仍接受讀取
>    （`Backend/src/core/credential.js`、`Backend/sdk/common/types.js` 的 `LEGACY_SCHEMES`）。
> 3. **x402 標準 `exact` scheme（EIP-3009）**：Gateway 提供 facilitator（`src/x402/exact.js`，`X402_EXACT_ENABLED`）；
>    供應商中介層可同時宣告 `exact`（`sdk/provider` 的 `exact` 選項）；代理以 `payExact()` 付款給任何接受 `exact` 的 x402 服務。
>    `exact` 的款項直接從付款人轉給 `payTo`，不經過 Vault，沒有 Exit 與爭議保障。
>
> 互通驗證：本機以官方 npm 套件（`@x402/*`）對打的結果見 TODO §21；測試網驗收尚未執行（等伺服器的 soak 結束）。
> 官方規格的引用以 coinbase/x402 main 分支 2026-11-19 的 `specs/x402-specification-v2.md` 與 `specs/schemes/exact/scheme_exact_evm.md` 為準。

### 10.1 `settle402-batch` 的結構（v2 曾稱為官方 batch-settlement 的 network binding，該結論已不成立）

v2 當時（2026-07）的結論是「本專案架構即為 x402 `batch-settlement`（capital-backed）的 network binding」。該對照基於已過時的元件，
且忽略了 2026-05 已合併的官方 EVM 綁定。本專案的 scheme 改名為 `settle402-batch` 後，下表描述的是這個自訂 scheme 本身的結構：

| x402 階段 | v2 的對照 | 目前的實作 |
|-----------|-----------|-----------|
| Commit | `deposit()` 預存 Vault，簽發 Macaroon | 入金 Vault → 使用者簽 `LockAuthorization` → Gateway 附署，形成 x402 v2 `PaymentPayload`（圈存在 PG 帳本） |
| Accumulate | 供應商本地驗證 → 回報 → Redis `pending_balance` | 供應商離線驗證 → 回報 `UsageReport` → PG 分錄；會話協議另有 Voucher／Receipt（規格 §15） |
| Redeem | 每小時 `postSettlementBatch()` | 每小時有界批次 `Vault.postSettlement(items)`，逐筆以 `macaroonId` 記錄（D13）；供應商可自行送鏈（D14） |

| # | x402 binding 要求 | 目前對應 |
|---|-------------------|---------|
| 1 | Commitment format | `LockAuthorization`（EIP-712）加 Gateway ECDSA 附署，`payload = { authorization, signature, gatewayAttestation }` |
| 2 | Verification rules | ECDSA 還原加 `Vault.isValidAttestationSigner`，本地驗證（[§6.1](#61-供應商必須實作的三件事)）；不再有 HMAC 與 caveats |
| 3 | Storage behavior | PostgreSQL 權威帳本，Redis 只是投影；commitment identifier = `macaroonId` |
| 4 | Double-spend prevention | 鏈上以 `macaroonId` 逐筆去重（`ALREADY_SETTLED`）；PG 以憑證列鎖與 `opKey` 冪等；沒有 `batchRoot` 與 `idempotent:settle` |
| 5 | Commitment expiry | `expiresAt`／`MAX_MACAROON_TTL = 3600`；未回報者圈存保留到 `settleDeadline`（`expiresAt + 4h`）才釋放，**不是**逾時立即退款（規格 §3） |
| 6 | Redemption | 每小時觸發，逐筆結算 |
| 7 | Trust model | 資金在鏈上 Vault，但圈存在鏈下；Gateway 附署與帳本是信任前提，退路是 Exit 與供應商自行送鏈 |

本專案額外提供標準未涵蓋的兩項能力：供應商質押擔保與鏈上爭議。

### 10.2 Wire format（2026-11-19 的源碼）

| 項目 | 目前 |
|------|------|
| 版本欄位 | `x402Version: 2`（number） |
| HTTP 標頭 | `PAYMENT-REQUIRED`、`PAYMENT-SIGNATURE`、`PAYMENT-RESPONSE`（`sdk/common/types.js`）；`settle402-batch` 的會話協議另有 `X402-SESSION`、`X402-VOUCHER`、`X402-RECEIPT`（非標準，只在本 scheme 使用） |
| 402 的 `accepts[]` | 供應商中介層：`settle402-batch` 一項（`amount` = 單次價格；`extra { vault, commitmentModel, pricePerCall, suggestedCommitment, session, e2ee, gateway }`）；設定 `exact` 時再加一項 `{ scheme: "exact", amount: 單次價格, maxTimeoutSeconds, extra: { name, version } }` |
| `PaymentPayload.accepted` | 客戶端選中的那一項。`settle402-batch`：Gateway 簽發時填圈存上限（不知道供應商的價格），代理以供應商 402 的那一項取代；驗證規則是 `0 < accepted.amount ≤ maxCap`。`accepted` 不在任何簽名內 |
| `/x402/supported` | `kinds` 含 `settle402-batch`（開啟 exact 時另有 `exact`）；`signers[network]` 是附署者與 exact 代送者 |
| `/x402/verify` | 只讀。回 `{ isValid, invalidReason?, payer?, extra? }`；`settle402-batch` 已簽發的憑證在 `extra.commitmentId` |
| `/x402/settle` | `settle402-batch`：圈存並附署，不廣播交易，`transaction` 恆為空字串、不回 `amount`（圈存額在 `extensions.lockedAmount`）。`exact`：代送 `transferWithAuthorization`，見 §10.4 |
| 舊名 | `batch-settlement` 在過渡期仍被當成 `settle402-batch` 接受（Gateway、供應商、代理三邊）；新產生的一律用新名 |

與官方規格仍不同、刻意保留的地方：

- `settle402-batch` 的 `/settle` 是「圈存」而不是「轉帳」；價值在之後的批次結算上鏈時移轉。泛用的 x402 工具不認得這個 scheme，會略過它（不會誤用官方 batch-settlement 的語意，因為名稱已不同）。
- `settle402-batch` 的憑證由客戶端先向 Gateway 取得（`/auth/macaroon`），不是由資源伺服器呼叫 `/settle` 產生；`/x402/settle` 的「未簽發」路徑保留給其他整合方式。
- `exact` 只支援 `assetTransferMethod = eip3009` 與 EOA 簽名（D12）；`permit2`、`erc7710` 不支援。

### 10.3 服務發現：Registry vs Bazaar

Registry 作為去中心化的服務發現層，與 Bazaar 的比較（定性描述）仍成立：Registry 是鏈上質押即註冊、Indexer 鏡像到 `GET /providers`，任何人可讀鏈上狀態自建索引；Bazaar 依 facilitator 編目。
v2 建議的 `GET /providers?format=x402-bazaar` **沒有實作**。審查報告指出官方 Bazaar 目前的端點是 `/discovery/resources` 與 `/discovery/search`，由 402 的 `extensions.bazaar` 宣告，且不限於特定 facilitator（v2 文中的 `GET /list` 與「經 CDP facilitator 自動編目」已過時；引自審查報告）。

### 10.4 `exact` scheme（D23，2026-11-19）

三個方向，各自的信任與資金路徑：

| 方向 | 實作 | 款項路徑 |
|------|------|----------|
| Gateway 當 facilitator | `src/x402/exact.js`、`src/workers/gaslessRelayer.js`（`RelayRequest.kind = EXACT`，migration `0011_x402_exact`） | 付款人錢包 → `payTo`，由 USDC 依付款人的 EIP-3009 簽名直接轉帳；Gateway 的代送者只付 gas |
| 供應商宣告 exact | `sdk/provider` 的 `exact: { facilitatorUrl }`；facilitator 可以是本專案 Gateway，也可以是其他 x402 facilitator | 同上；供應商不需要 Vault |
| 代理付款給外部服務 | `sdk/agent` 的 `payExact(url)`（`policy.exact.enabled`）；`call()` 遇到只接受 exact 的供應商也改用它 | 代理錢包 → 服務的 `payTo`（不是 Vault 餘額） |

facilitator 的規則（`src/x402/exact.js`）：

- verify（只讀）：還原簽名者必須是 `from`；`to == payTo`、`value ≥ amount`、金額在 `X402_EXACT_MIN/MAX_AMOUNT` 之內；以鏈上最新區塊時間檢查
  `validAfter ≤ now < validBefore − X402_EXACT_MIN_VALIDITY_SECONDS`；`authorizationState` 未使用；餘額足夠；最後以代送者身分模擬
  `transferWithAuthorization`。`requirements.extra.name／version` 有提供時必須與 USDC 的 domain 相同。鏈上讀取失敗回 `chain_unavailable`。
  另檢查本服務的狀態（只讀）：這份授權已受理過回 `authorization_used`、付款人排隊中的 exact 請求達上限回 `payer_pending_limit`、
  今天的預算用完回 `facilitator_budget_exhausted`。這些在 verify 就擋下，資源伺服器不會為一筆 settle 必定失敗的付款先執行服務。
- settle：通過 verify 後以驗證後的付款人限流（每分鐘 10 次），在同一個 PG 交易內佔用每日預算（`RelayBudget`，kind = EXACT）並建立唯一的一列
  （唯一鍵 `(chainId, kind, account, authNonce)`）。等待最多 `X402_EXACT_SETTLE_WAIT_MS`：確認回 `success: true`＋交易雜湊；已廣播未確認回
  `settlement_pending`＋交易雜湊；尚未廣播回 `settlement_queued`。**一份授權只換一次交付**：只有建立那一列的 settle 回報結果，
  同一份授權的其他 settle（重送或並行）回 `duplicate_settlement`（附該筆的交易雜湊），不會送第二筆交易，也不會讓第二個請求拿到內容。
  排隊上限只算 exact 自己的請求，與 Gasless 的入金、燒毀、出金分開計算。
- 送出與結案沿用 Gasless 的規則（規格 §13、§17）：先簽名保存再廣播、不加價、gas 價格過高暫停；別人以同一份簽名搶先送出時以 USDC 的
  `AuthorizationUsed` 事件結案（`external`）；付款人自行取消（`AuthorizationCanceled`）時結案為 CANCELLED；重組掉的交易在 finality 核對後重送；
  沒有上鏈的請求退回每日名額。
- 不收手續費；Gateway 承擔 gas，所以以金額下限、限流與每日預算限制濫用。代送者沒有任何 Vault 角色，`PaymentGateway` 仍停用（D10）。

供應商中介層的 exact 流程（x402 的 authorization flow）：facilitator `verify` → 執行服務並緩衝回應 → 服務成功（2xx／3xx）才 `settle` →
settle 成功才送出內容並附 `PAYMENT-RESPONSE`；settle 失敗（含 `settlement_pending`）回 402、不交付內容。

殘餘風險：`settlement_pending`／`settlement_queued` 時交易可能稍後確認，而這次請求沒有拿到內容；要取得內容必須簽新的授權再付一次
（與官方 x402 的 authorization flow 相同）。代理的 `PAYMENT_REJECTED` 錯誤附有交易雜湊，可用來查證款項。

### 10.4.1 歷史：作為 `exact` scheme 的付款方（含缺陷 F6）

> **狀態**：F6 已處理（採方案 C）。`executeExternalPayment` 與 `/x402/external-pay` 都已移除（2026-11-19 前者早已移除，後者原本固定回 501）；
> `PaymentGateway` 停用（D10）。下文為歷史紀錄。「Vault 不能當 exact 的付款方」仍成立：代理以 `payExact()` 付款時用的是自己錢包裡的 USDC，不是 Vault 餘額。
> 另外，審查報告認為「USDC 的 `transferWithAuthorization` 不支援 ERC-1271」可能已過時（Circle FiatToken v2.2 為 EIP-3009 加了合約簽名驗證，Base 上實際版本未查證）；
> 結論宜改為「需要重大的合約變更」而非「架構上不可能」。本專案目前只支援 EOA（D12）。

**架構性阻礙（v2 當時的分析）**：x402 `exact` scheme 要求付款方簽署 EIP-3009 `transferWithAuthorization`，簽名必須來自**持有 USDC 的 EOA**。本專案的 USDC 由 **Vault 合約**持有，而：
- 合約無法產生 ECDSA 簽名
- （v2 認為）USDC 的 `transferWithAuthorization` 不支援 ERC-1271 合約簽名驗證

→ Vault 無法成為 x402 `exact` 的付款方。

**F6（v2.0 發現，高嚴重度）— `executeExternalPayment` 扣款但從未付款**

舊版 `PaymentGateway.executeExternalPayment()` 驗簽後呼叫 `Vault.debitUser(user, amount)`，而 `debitUser()` 只遞減內部帳本，不轉出任何 USDC，整條路徑沒有任何 `safeTransfer` 到 `to` 地址。後果：

1. 使用者餘額被扣，外部服務商一分錢都收不到
2. 被扣的 USDC 滯留 Vault，成為無歸屬的帳外盈餘
3. 破壞償付不變式 `Σ 餘額 + 國庫 < Vault 實際持有`（當時的 `VaultInvariant.t.sol` 未覆蓋 PaymentGateway 路徑）

修復方向（當時三選一）：

| 方案 | 做法 | 評估 |
|------|------|------|
| A. 熱錢包中繼 | Vault 新增角色授權 `withdrawTo(user, amount, hotWallet)`，平台熱錢包持 USDC 簽 EIP-3009 對外付款 | 可相容 `exact`；代價是熱錢包風險敞口 |
| B. 直接轉帳 | `debitUser` 改為 `debitAndTransfer(user, amount, to)` | 最簡單；但不符合 `exact` 的簽名語意 |
| C. 移除功能 | 刪除 `executeExternalPayment` | 最誠實；純支付定位下代付外部服務本就是次要場景 |

**採用方案 C**，F6／F7 同時修復（見 [§12.5](#125-f6f7-扣款無去向缺陷v20-已修復)）。

### 10.5 相容性總結（2026-11-19）

| 角色 | 相容性 | 證據 |
|------|--------|------|
| 傳輸與 facilitator 介面 | 符合 x402 v2 | `sdk/common/types.js`、`src/api/routes/index.js`、OpenAPI；單元與整合測試 |
| `settle402-batch`（核心） | 自訂 scheme，以 x402 擴充機制定義；不與官方 batch-settlement 互通（刻意） | [scheme 規格](x402_scheme_settle402_batch.md) |
| `exact` facilitator | 已實作 | `test/unit/x402-exact.test.js`、`test/integration/x06-x402-exact.test.js` |
| `exact` 資源伺服器（供應商） | 已實作 | `test/unit/sdk-exact.test.js` |
| `exact` 客戶端（代理） | 已實作 | `test/unit/sdk-exact.test.js` |
| 與官方 SDK 互通 | 本機對打結果見 TODO §21；測試網未驗收 | `Backend/interop/` |
| 服務發現（Bazaar） | 未做 | §10.3 |
| `upto`、`auth-capture` scheme | 未做 | — |

---

## 11. ERC-4337 帳戶抽象整合

> **狀態：未實作，且已決定不採用（D10 於 2026-10-05 修訂、D12）**。v2 預留的 `IPaymentGateway.deductGasFromBalance`、Redis `gas:deducted:{addr}:total` 與「Paymaster 先墊付 Gas、再從使用者 USDC 餘額扣款」的流程都沒有使用：
> `ROLE_PAYMENT_GATEWAY` 不授予，`PaymentGateway` 合約停用（[§2.3](#23-ipaymentgateway--erc-4337-gas-代付結算)），Redis 的 gas 追蹤 key 已隨熱帳本移除（[§5](#5-redis-key-結構)）。
> 本階段只支援 EOA，不使用 ERC-4337 與第三方 Paymaster。
>
> 取代它的 Gasless 設計：使用者簽 USDC 的 EIP-3009 授權（入金、跨鏈燒毀，手續費由使用者簽名同意並從金額扣除，經 `DepositRouter`／`SourceRouter`），
> 出金由 Gateway 免費代送既有的 `WithdrawProof`（`Vault.userWithdrawFor`／`providerWithdrawFor`，另驗帳戶對 `WithdrawRequest` 的同意）；代送者沒有任何鏈上特權。規則見 [規格 §13](./Protocol_Spec_v3.md)。

---

## 12. 架構風險與設計約束

> **性質**: 本節記錄 v1.2／v2.0 架構評估中識別出的結構性風險與設計約束，以及 v2 審計發現的缺陷（F1～F15）。
> **狀態（2026-11-08 修訂）**：§12.0～§12.4 已改寫為目前的現況（含 v2 項目的結局）；§12.5～§12.9 是 v2 審計的缺陷紀錄，**保留原文作為歷史**，每節開頭標明後續狀態。
> 第 12 節原本要求「Gateway API 實作之前確認解法」，這些解法現已落地或被取代，結果見下表。

### 12.0 風險處理狀態總覽（v2.0 更新）

「v2.0 狀態」是 2026-07-16 當時的宣稱；「2026-11-08 現況」是依目前程式與規格重新判斷的結果。F16～F20 的 v3 實作與證據見文件開頭的對照表。

| 編號 | 風險 | v2.0 狀態 | 2026-11-08 現況 |
|------|------|-----------|----------------|
| F1 | Vault 缺「使用者→供應商」結算入帳路徑，供應商出金必 revert | 已修復（`postSettlementBatch`，[§2.2](#22-ivault--資金託管核心)） | 已被取代：`postSettlementBatch` 已移除，改為逐筆 `Vault.postSettlement`（D13，規格 §5） |
| F2 | Dispute 可被虛構爭議掏空供應商 | 已修復（LockAuthorization 雙簽綁定，[§2.6](#26-idispute--爭議解決雙簽綁定)） | 已被取代：爭議綁定鏈上結算紀錄（F20），只有紀錄中的 user 能開，額度受結算額限制（規格 §6.1） |
| F3 | 解質押可逃脫 Slash | 已修復（`completeUnstake` 爭議互鎖，[§2.1](#21-iregistry--供應商註冊與質押免審核)） | 仍有效並擴充：冷卻期滿、無進行中爭議、距最後一筆結算已過 `DISPUTE_WINDOW`（`Registry.completeUnstake`） |
| F4 | UUPS 即時升級權 = 免信任後門 | 測試網暫緩；主網前置：timelock | **仍是限制**：測試網 owner 為單一 EOA、無 timelock（D17）；主網 timelock 延遲須至少為 Exit 窗口加結算寬限期，未部署。見 TODO TASK-SC-08、SC-12 |
| F5 | 盤點備忘：出金簽署者輪換沒有事件；供應商公鑰強制 32 bytes | 已修復（低，只見於 `Refactor_Plan_Pure_Payment.md`） | 仍成立：`setWithdrawSigner` 發出 `WithdrawSignerUpdated`；`registerProvider` 的公鑰可省略（長度 0 或 32） |
| F6 | `executeExternalPayment` 扣款但從未轉出 USDC | 已修復（方案 C 移除，[§10.4](#1041-歷史作為-exact-scheme-的付款方含缺陷-f6)） | 仍成立：函式已移除；`PaymentGateway` 停用；`/x402/external-pay` 已於 2026-11-19 移除 |
| F7 | `deductGasFromBalance` 扣款無去向 | 已修復（改用 `debitUserToTreasury`，[§12.5](#125-f6f7-扣款無去向缺陷v20-已修復)） | 路徑停用：`ROLE_PAYMENT_GATEWAY` 不授予；`debitUserToTreasury` 仍在 Vault 但無人可呼叫 |
| F8 | 爭議凍結標記併發覆蓋 | 已修復（Key P 改為 Set，[§12.6](#126-f8-爭議凍結標記併發缺陷v20-已修復)） | 不再適用：Redis 凍結 Set 已隨熱帳本移除；改為鏈上對供應商保留爭議金額（`Vault.reserveDisputeAmount`） |
| F9 | `Solver.confirmReimbursement` 可被任意人掏空 | 已修復（見證者授權＋冪等＋金額鎖定，[§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復)） | 不再適用：舊合約與見證者角色已移除；新 `Solver` 的報銷由 Circle 的證明驅動（規格 §12） |
| F10 | `Solver.fulfillIntent` 記帳漂移 | 已修復（[§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復)） | 不再適用（同上）；新合約有 `SolverInvariant.t.sol` 與 `SolverSecurity.t.sol` |
| F11 | UUPS 合約無 `__gap` | 接受現狀 | **仍成立**：`foundry/src/` 沒有 `__gap`；`Dispute`、`ExitManager` 以 `__deprecated_*` 欄位保留舊 slot；主網原地升級前須通過 storage layout 檢查與資料遷移（D21、TASK-SC-12） |
| F12 | 災難重建遺漏結算冪等鎖 | 已修復（`recovery.js` step 6b，[§12.8](#128-f12-災難重建遺漏結算冪等鎖v20-已修復)） | 不再適用：Redis 不再保存冪等鎖；重放防護在 PG（憑證列鎖、`opKey`）與鏈上（`macaroonId` 去重）；重建改用 `scripts/rebuild-redis.js` |
| F13 | 附署金鑰輪換摧毀歷史證據 | 已修復（有效金鑰集合，[§12.9](#129-f13-附署金鑰輪換摧毀歷史證據v20-已修復)） | 以新形式延續：有效附署者集合在 Vault（`setAttestationSigner` 加入、`revokeAttestationSigner` 撤銷，規格 §4）；`Vault.t.sol`、`ExitManager.t.sol`、`Settlement.t.sol` 有測試 |
| F14 | 出金上限檢查在 RPC 失效時 fail-open | 已修復（fail-closed，[§15.5](#155-規格與實作一致性缺陷f13f14)） | 仍成立：鏈上餘額未知時 `withdrawService` 回 `CHAIN_UNAVAILABLE`（50301） |
| F15 | `reclaimCron` 未實作 | 已修復（[§15.5](#155-規格與實作一致性缺陷f13f14)） | 仍成立並加強：finality 區塊時間已過 deadline、且同一區塊查到 nonce 未使用，才退回餘額；RPC 錯誤不動作 |
| F16 | 結算扣款未綁定使用者授權 | 規劃中 | v3 已實作：逐筆三方簽名、階段一需 Gateway 結算附署、任何人可代送、不受 pause（`Settlement.t.sol`、`e01`、`e04`、`e11`） |
| F17 | HMAC Macaroon 與無須許可矛盾 | 規劃中 | v3 已實作：ECDSA 附署的 x402 v2 `PaymentPayload`，供應商離線可驗（`credential.test.js`、`e01`、`e11`） |
| F18 | 爭議賠付、仲裁無期限、凍結範圍、無保證金 | 規劃中 | v3 已實作：保證金由錢包繳、只保留爭議額、質押補足、逾時必定可結案（`Dispute.t.sol`、`e09`） |
| F19 | 單筆餘額不足毒化整批；Exit 競態 | 規劃中 | v3 已實作：逐筆跳過、挑戰需未結算且在結算期限內、保留額自領取當下餘額扣（`ExitManager.t.sol`、`e06`、`e10`） |
| F20 | 爭議金額未綁定實際結算額 | 規劃中 | v3 已實作：只能對鏈上逐筆結算紀錄開爭議，72 小時窗口（`Dispute.t.sol`、`e09`） |
| 12.1 | 出金私鑰單點 | 緩解中 | 範圍縮小，見 [§12.1](#121-出金簽名者信任模型最高優先) |
| 12.2 | Redis 熱帳本定位 | 設計已修正 | 已被取代：Redis 不再是熱帳本（D8），見 [§12.2](#122-redis-的實際角色熱帳本而非純快取) |
| 12.3 | 跨系統寫入無補償 | 設計已修正 | 已由「PG 單一交易＋鏈上事件回寫」取代，見 [§12.3](#123-跨系統寫入缺乏補償機制saga) |

### 12.1 出金簽名者信任模型（最高優先）

> **狀態（2026-11-08 修訂）**：已依 v3 改寫。v2 的「出金私鑰洩漏 = 整個 Vault 可被榨乾」不再成立；仍不可宣稱 trustless。

**現況**: [Vault.sol](../../foundry/src/Vault.sol) 的出金路徑（`userWithdraw`／`providerWithdraw` 與代送版 `*WithdrawFor`）驗證**單一** `_withdrawSigner` 對 `WithdrawProof{account, amount, token, deadline, nonce}` 的簽名。
批次出金（`batchProviderWithdraw`）已不存在。proof 綁定帳戶，款項只付給該帳戶本人：自行出金時 `account = msg.sender`；代送時另需帳戶本人在 2 小時內對 `WithdrawRequest` 的簽名，且每份同意只能用一次（規格 §13.3）。

**含義（必須誠實面對的定位）**:
- 「誰能領多少錢」仍由 Gateway 的鏈下帳本決定，鏈上只驗 proof 與帳戶的可動用餘額（餘額扣除爭議保留額）。Gateway 失聯時的退路是 Exit（[§14](#14-免信任出口協議v2)）與供應商自行結算。
- 出金簽署金鑰洩漏的後果（`Backend/src/signer/index.js` 註解、規格 §1）：可替任何帳戶簽出 proof，但金額受該帳戶鏈上可用餘額限制、款項只會轉給該帳戶本人，**無法把 A 的錢轉給 B**；可造成的是耗用 nonce、干擾出金等 DoS，並受 `dailyWithdrawLimit` 與 `pause()` 緩衝。
- 真正的信任錨在別處：Gateway 附署金鑰（決定誰能取得新憑證）與合約 owner（可升級、改派角色、更換附署者與出金簽署者）。測試網 owner 為單一 EOA、無 timelock，等同可即時影響資金（D17、[§0.5](#05-部署與信任假設)）。
- 本系統是**託管系統加鏈上結算與退出路徑**，不可對外宣稱 trustless。

**設計約束（現況）**:

| # | 約束 | 現況 |
|---|------|------|
| 1 | 出金私鑰必須置於 HSM／KMS，私鑰明文不得出現在應用程式記憶體 | **主網前置條件，尚未實作**：測試網用環境變數（`WITHDRAW_SIGNER_KEY`）；`signer` 模組不 export 私鑰、日誌不輸出金鑰，可整體抽離為獨立行程 |
| 2 | 生產環境 `dailyWithdrawLimit` 不得為 0 | Vault 的限額以**帳戶**為單位、24 小時滑動窗（`setDailyWithdrawLimit`；0 = 不限制）。Base Sepolia 目前設定值：未驗證 |
| 3 | 簽名需審計日誌與異常出金告警 | `AuditLog` 記 `WITHDRAW_PROOF_ISSUED`；單筆（`WITHDRAW_ALERT_SINGLE`）與滑動窗（`WITHDRAW_ALERT_WINDOW`）超閾值時寫 `level: "alert"` 日誌並送 `ALERT_WEBHOOK_URL`。**不會自動 `pause()`**，由人工判斷（Exit 與逐筆結算不受 pause 影響） |
| 4 | 中期演進: 門檻簽名或多簽輪換 | `setWithdrawSigner` 支援輪換並發出 `WithdrawSignerUpdated`；輪換 SOP 尚未寫入營運文件（`Runbook_v3_Cutover.md` 沒有金鑰輪換章節） |

### 12.2 Redis 的實際角色：熱帳本，而非純快取

> **狀態（2026-11-08 修訂）**：**v2 的前提已被取代。** v2 的圈存與結算先在 Redis 以 Lua 原子執行、PG 透過 Outbox 跟上；D8 之後 **PostgreSQL 是鏈下帳本的權威，Redis 只是可重建的投影**。
> 標題保留以維持連結；下表是目前的約束（v2 的 AOF／Sentinel／keyspace notification 約束不再是正確性的前提）。

**現況**: 簽發、回報、出金、到期、回收都只讀 PostgreSQL 並以 `SELECT … FOR UPDATE` 鎖定帳戶列；Redis 只保存帳戶餘額快照（帶 `version`，僅在較新時覆寫）、限流計數與出金告警視窗（[§5](#5-redis-key-結構)）。

| # | 約束 | 說明 |
|---|------|------|
| 1 | 資金判斷不得讀 Redis | 讀取端點快取未命中時改讀 PG；Redis 全部遺失不影響資金正確性（`e07-redis-loss-pg-restore.test.js` 驗證） |
| 2 | Redis 不可用時的行為 | GET 放行；POST 回 50001（沒有限流的濫用防護時不簽發）。持久化（AOF）與 HA 只影響可用性與限流，不影響帳本正確性 |
| 3 | 憑證到期處理由 `expiryCron` 掃 PG | 以 finality 區塊的時間判定（規格 §3、§8）；不使用 keyspace notification |
| 4 | 重建 | `node scripts/rebuild-redis.js`，重建期間服務可持續運作；`--verify` 只比對 |
| 5 | 三方對帳 | `reconciliation` worker 每 10 分鐘比對鏈上 ↔ PG ↔ Redis：Redis 與 PG 不一致時以 PG 覆寫；帳本高於鏈上時寫入 `ReconciliationHold`，停止該帳戶的簽發與出金（40909），不自動調帳 |

### 12.3 跨系統寫入缺乏補償機制（Saga）

> **狀態（2026-11-08 修訂）**：v2 描述的具體風險（Redis 凍結旗標永久卡住、Redis／PG／鏈上三層狀態分歧）隨熱帳本與 Redis 凍結 Set 一併消失。以下為目前的約束。

**目前的做法**:

| # | 約束 | 實作 |
|---|------|------|
| 1 | 業務狀態必須能由 PostgreSQL／鏈上推導 | Redis 只是投影；爭議保留額在鏈上，PG 的 `Account.disputeReserved` 由 Indexer 鏡像 |
| 2 | Gateway 不在同一請求內同步寫多個系統 | 簽發、回報、出金都在**單一 PG 交易**內完成（分錄、業務狀態、Outbox 一起提交，提交成功才回應）；鏈上動作由 worker 另行送出，結果由 Indexer 事件回寫 |
| 3 | 每個多步驟流程有失敗補償與冪等鍵 | 見 [§13.3](#133-失敗補償表)、[§13.4](#134-冪等鍵總表) |
| 4 | 結果未知不等於失敗 | 廣播後的任何錯誤保持 `SENDING`，以收據與鏈上紀錄判定；判明前不重組、不沖銷（規格 §9、§17） |

### 12.4 次要事項

| 事項 | 說明 | 處置（2026-11-08） |
|------|------|------|
| Nonce 存放 | v2：Redis 計數器／DB 快照欄位／鏈上 used-nonce 三份 | 現在：出金 nonce 於 PG 交易內配發（`Account.withdrawNonce`、`Withdrawal` 的 `(chainId, account, nonce)` 唯一），鏈上 `isNonceUsed` 是最終防線；Redis 不再保存 nonce |
| 報銷見證者為信任假設 | v2：`confirmReimbursement` 依賴 `_reimbursementReporter` | 已不存在：Solver 的報銷由 Circle 證明驅動；外部信任依賴改為 Circle（規格 §12.8） |
| Solver 白名單制 | 中心化，v1 務實選擇 | 仍是 owner 白名單（`Solver.addSolver`）；白名單 Solver 可墊付，使用者無法拒絕墊付也沒有最低實收保護（規格 §12.8）；去中心化為後續議題 |
| Gateway 為最大執行風險 | 簽名服務、worker、對帳全在 Gateway | 仍成立，但結算與 Exit 無須許可，Gateway 失聯時有退路；詳見 [§13](#13-gateway-實作規格) |
| Key 管理未文件化 | 出金私鑰、Admin API Key、Internal API Key 的儲存／輪換 SOP 缺失 | Internal API Key 已不存在；`config.validate` 強制六把金鑰各自不同（[§13.5](#135-簽名服務規格)）；儲存與輪換 SOP 仍待辦 |

### 12.5 F6/F7 「扣款無去向」缺陷（v2.0 已修復）

> **狀態（2026-11-08）**：歷史紀錄（v2.0，保留原文）。`executeExternalPayment`、`debitUser`、`deductGasFromBalance` 路徑已移除或停用（D10）；文中的 `PaymentGateway` 是 ERC-4337 Gas 代付的舊設計，見 [§2.3](#23-ipaymentgateway--erc-4337-gas-代付結算)。Vault 的設計約束「不得存在只減餘額、無對應去向的函式」與「任何會變動 Vault 餘額的合約都必須納入 `VaultInvariant` 的 handler」仍適用（`foundry/test/VaultInvariant.t.sol`）。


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

> **狀態（2026-11-08）**：歷史紀錄（v2.0，保留原文）。Redis Key P（`dispute:freeze:provider:{addr}`）與 `recovery.js` 已隨熱帳本移除（D8）；v3 以鏈上的爭議保留額（`Vault.reserveDisputeAmount`）與 PG 的 `Account.disputeReserved` 取代凍結旗標（[§9](#9-爭議解決流程v20-雙簽綁定)）。F8 的教訓——單一值無法表示多筆併發的狀態、驗證失敗時寧可誤擋不可誤放行——仍適用。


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

> **狀態（2026-11-08）**：歷史紀錄（v2.0，保留原文）。`confirmReimbursement`、`_reimbursementReporter`、v2 的 `fulfillIntent` 已隨 `Solver` 重寫而移除（D11 修訂，見 [§2.5](#25-isolver--官方-solver-管理)）；新 `Solver` 的測試是 `foundry/test/SolverInvariant.t.sol`、`SolverSecurity.t.sol`、`Solver.t.sol`。教訓「任何持有或記帳資金的合約都必須有對應的償付 invariant 測試」仍適用。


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

> **狀態（2026-11-08）**：歷史紀錄（v2.0，保留原文），後續狀態同 [§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復)：v2 的 `fulfillIntent` 已被重寫的 `Solver` 取代，`SolverInvariant.t.sol` 以 `invariant_liquidityNeverExceedsHeldUSDC` 等延續償付檢驗。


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

> **狀態（2026-11-08）**：歷史紀錄（v2.0，保留原文）。`recovery.js` 的 step 6b 與 Redis 結算冪等鎖已不存在；v3 的重放防護在 PG（憑證列鎖、帶唯一 `opKey` 的分錄）與鏈上（`macaroonId` 去重），見 [§13.4](#134-冪等鍵總表)。Redis 重建改用 `scripts/rebuild-redis.js`（[§5](#5-redis-key-結構)）。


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

> **狀態（2026-11-08）**：歷史紀錄（v2.0，保留原文）。附署者集合現在在 Vault（`isValidAttestationSigner`、`setAttestationSigner`、`revokeAttestationSigner`），`Dispute` 不再驗證附署，`ExitManager` 向 Vault 查詢。文中的窗口已改變：`DISPUTE_WINDOW` 現為 72 小時、自結算上鏈起算（v2 為 14 天），`EXIT_WINDOW` 見 [§14.1](#141-參數)。輪換 SOP（v3，規格 §4）：新增新金鑰 → 待舊金鑰簽發的憑證全部超過 `settleDeadline`、且相關的 Exit 挑戰需求已結束 → 撤銷舊金鑰。對應測試：`Vault.t.sol` 的 `test_attestationSigner_rotationKeepsOldValid`、`ExitManager.t.sol` 的 `test_F17_rotatedSigner_oldAttestationStillChallengeable`。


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

> **狀態（2026-11-08 修訂）**：**已實作，本節已改寫為 v3 的現況。** v2 版本描述的 Redis-first 簽發、`postSettlementBatch`、Merkle `batchRoot`、WebSocket Hub、Prometheus 指標、「67 項測試」都已不適用。
> 規則以 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md) 為準（簽名 §4、帳本 §7、憑證狀態機 §8、結算代送 §9、Indexer §10、交易重送 §17）；
> 切換、部署與恢復程序見 [Runbook_v3_Cutover.md](./Runbook_v3_Cutover.md)。測試數量不在本文件記錄，請以 `npm test`、`npm run test:int` 與 `forge test` 的實際輸出為準。
>
> **技術棧**: Node.js + Express 5、Prisma 7（`@prisma/adapter-pg`）、ioredis、ethers v6（見 `Backend/package.json`）。

### 13.1 進程拆分

```
Backend/src/
├── api/                      # ① API Server（npm run start:api；/v1 下 42 個路徑，對照 OpenAPI）
│   ├── routes/index.js       #    路由；npm run openapi:check 比對 YAML 的方法與路徑
│   ├── middlewares/index.js  #    requestId、CORS、錯誤處理、rateLimit、requireAdmin、requireAuthQuery（AuthQuery 簽名）
│   └── services/             #    issuanceService（簽發）、settlementService（回報）、withdrawService（出金 proof）、guards（資金操作前置檢查）
│                             #    沒有 ws/（沒有 WebSocket）
├── core/                     # config（啟動時 validate）、db（Prisma、audit）、ledger（applyOp：唯一的帳本寫入口）、eip712、credential、errors、clock、alerts、deployment
├── signer/                   # ② 簽名服務：行程內模組（不是獨立微服務）。signLockAttestation、signSettlementAttestation、signWithdrawProof、getSender；不 export 私鑰
├── chain/                    # 鏈上讀取（RPC 失敗回 null＝未知）、verifyDeployment、ABI（abis.generated.json 由編譯產物生成，npm run abis:check）
├── crosschain/、gasless/、zap/   # 規格 §12～§14 的服務層
├── redis/                    # 帳戶快照投影與限流（§5）
├── workers/                  # ③ 背景工作進程（npm run start:workers；WORKERS 環境變數選擇性啟動）
│   ├── outboxWorker.js       #    OutboxEvent（ACCOUNT_PROJECTION）→ Redis 快照；以租約原子 claim，輪詢 500ms、每批 50
│   ├── settlementPoster.js   #    每小時；多個有界批次 Vault.postSettlement；SettlementTx 狀態機（規格 §9、§17）
│   ├── expiryCron.js         #    每 60 秒：PREPARED 逾時→CANCELLED；LOCKED 過 settleDeadline 且鏈上無紀錄→EXPIRED；SETTLED 未上鏈過期→VOID（D22）
│   ├── reclaimCron.js        #    每 60 秒：逾期未用的出金 proof，在 finality 區塊確認 nonce 未使用後才回收
│   ├── exitChallenger.js     #    每 30 秒：Exit 進行中的帳戶先緊急結算已回報的債務，必要時以使用者簽名的授權挑戰
│   ├── reconciliation.js     #    每 10 分鐘：鏈上 ↔ PG ↔ Redis 三方對帳（只自動修復 Redis）
│   ├── cctpWatcher.js、solverBot.js、cctpRelayer.js   # 跨鏈入金（設定 CROSSCHAIN_MANIFEST 才啟動，規格 §12.6）
│   ├── gaslessRelayer.js     #    Gasless 代送（GASLESS_ENABLED=true 才啟動，規格 §13.4）
│   └── loop.js、settlementTx.js、revertTracker.js   # 共用的迴圈、交易送出與失敗追蹤
└── indexer/                  # ④ Indexer（npm run start:indexer；每個部署一個）— 帳本的資金入口
    ├── index.js              #    掃描迴圈：只用 safe 區塊、重組偵測、逐事件在 PG 交易內套用、死信
    ├── handlers.js           #    Vault、Registry、Dispute、ExitManager、Solver 的事件處理器（全部冪等）
    └── status.js             #    進度語意與 /meta 的 status（規格 §10）
```

**進程間依賴**: API、workers、Indexer 都依賴 PostgreSQL；API 與 outboxWorker 另用 Redis。啟動時 API 與 workers 都會核對部署（`chain.verifyDeployment`：chainId、合約間參照、附署者／出金簽署者、`ROLE_PAYMENT_GATEWAY` 與 `ROLE_CROSS_CHAIN` 為零地址；`assertLedgerMatchesDeployment`：一個資料庫只對應一個 Vault 部署），任何不一致即不啟動。
`settlement`、`exitChallenger`、`cctpRelayer` 共用送出者金鑰（同一把金鑰只應由一個行程使用）；`solverBot` 用 `SOLVER_KEY`，`gaslessRelayer` 可用 `GASLESS_RELAYER_KEY`（見 `workers/index.js` 檔頭）。
Indexer 有事件處理失敗時不會因一筆毒事件停擺：永久性錯誤立即記為死信，暫時性錯誤重試後記為死信；`appliedBlock` 停在最低死信之前，涉及的帳戶停止簽發與出金。

### 13.2 核心流程實作規格

寫入順序原則（v3，D8）：**所有資金效果都在單一 PostgreSQL 交易內完成**（鎖帳戶列 → 檢查 → 帳本分錄 `applyOp` → 業務狀態 → Outbox），提交成功才回應；沒有 Redis-first 的路徑。鏈上動作由 worker 另行送出，結果由 Indexer 的事件回寫。

```
[A] 簽發憑證 — POST /auth/macaroon/prepare、POST /auth/macaroon（issuanceService）
  prepare: 驗證請求、供應商在本鏈有效（Indexer 鏡像的註冊）、TTL ≤ MAX_MACAROON_TTL；伺服器配發 UUID，寫入 PREPARED 紀錄（無資金效果）；回傳待簽的 LockAuthorization 與 typedData。
  issue（單一 PG 交易）:
    1. 驗 LockAuthorization 欄位與使用者簽名；以簽名者本人限流（rateLimiter.assertVerified）
    2. 比對 PREPARED 紀錄與請求完全相符（ID 由伺服器配發並綁定使用者、供應商、金額、期限）
    3. 鎖定帳戶列；guards: Indexer 運作中且無涉及此帳戶的死信、帳戶非 deficit、無 ReconciliationHold、無進行中 Exit、可動用額（AVAILABLE − disputeReserved）≥ maxCap、供應商曝險上限（D6）
    4. signer.signLockAttestation（Gateway 圈存附署）
    5. PREPARED → LOCKED 並保存雙簽；分錄 lock:{uuid}（AVAILABLE −cap、LOCKED +cap）；AuditLog LOCK_AUTH_ISSUED
    6. 提交後回傳憑證（x402 v2 PaymentPayload）。同一簽名重送回傳相同結果（replay）
  失敗: 交易回滾，不存在「Redis 已圈存、PG 沒紀錄」的狀態。

[B] 用量回報 — POST /provider/report（settlementService）
  1. 驗 UsageReport 簽名 == 憑證的 provider；金額 > maxCap 時保存為證據後拒絕（40015）
  2. 鎖定憑證列（單一 PG 交易）:
     - 已 SETTLED 且金額相同 → 冪等回傳；金額不同 → 保存衝突證據並回 40907
     - 狀態非 LOCKED 或超過 expiresAt + REPORT_GRACE → 40905
     - X > 0: 簽結算附署；LOCKED → SETTLED、onChainStatus = QUEUED；分錄 settle:{uuid}（LOCKED −cap、AVAILABLE +(cap−X)、SPENT_UNPOSTED +X、供應商 EARNED_UNPOSTED +(X−fee)）
     - X = 0: 全額釋放，onChainStatus = NONE，不上鏈（D15）
     - 保存 UsageReportEvidence 與 AuditLog MACAROON_SETTLED
  3. 回應含完整證據包；被拒絕的有效簽名在交易外另行保存（不隨回滾消失）

[C] 到期處理 — expiryCron（三種轉移，PG 列鎖與唯一 opKey 保護）
  PREPARED 逾時 → CANCELLED；LOCKED 過 settleDeadline 且 finality 區塊上無鏈上紀錄 → EXPIRED（全額釋放）；
  SETTLED（X>0）過 settleDeadline 且 finality 區塊上無鏈上紀錄 → VOID（D22：使用者取回 X，供應商承擔）。
  「期限已過」以 finality 區塊的時間判定，鏈上狀態未知時本輪不做（未知不等於未結算）。

[D] 出金 — POST /user|provider/{address}/withdraw（withdrawService）
  單一 PG 交易: 驗 WithdrawRequest 簽名（時間窗、digest 一次性）→ 鏈上可用餘額已知（否則 50301）→ 鎖帳戶列、guards、
  可動用額、不超過鏈上已入帳餘額（40047）→ 配發 nonce → 簽 WithdrawProof（deadline 預設為簽出後 1 小時，`WITHDRAW_PROOF_TTL`）→ 寫入 Withdrawal 與分錄 withdraw:{id}（AVAILABLE → WITHDRAW_PENDING）。
  relay: true 時另建 RelayRequest，由 gaslessRelayer 以 *WithdrawFor 代送（規格 §13.3）。
  確認: Indexer 套用 UserWithdrawn／ProviderWithdrawn → WITHDRAW_PENDING 銷帳。逾期未用: reclaimCron（見 §13.3）。

[E] 結算代送 — settlementPoster（規格 §9、§17）
  每小時，把 onChainStatus = QUEUED 的憑證以有界批次（預設每批 50、每輪最多 40 批）送 Vault.postSettlement；
  送出前逐筆 eth_call 模擬，會被拒的項目隔離並記錄 lastRejectReason；先簽名並保存交易再廣播（SettlementTx），
  廣播後的任何錯誤保持 SENDING，以收據與 getSettlement(macaroonId) 判定。入帳只由 Indexer 的 SettlementItemApplied／Rejected 事件決定。
  Exit 進行中帳戶的項目優先並立即送出。

[F] 鏈上事件 — indexer
  1. 取得 head 與 finality 區塊（預設 safe；`INDEXER_FINALITY` 可明確指定 finalized 或 latest，但 RPC 不支援 safe 時只記錄錯誤並停在原地，不會自動降級為 latest，D20）
  2. 重組偵測：比對 IndexedBlock 的 hash，不符則回溯到共同祖先並以反向分錄撤銷其後的事件
  3. 取回 (scannedBlock, safe] 的 log，逐筆在 PG 交易內套用：ProcessedEvent（以 blockHash 為鍵）＋分錄（opKey 含 blockHash）＋業務狀態
  4. 帳本變動時寫 ACCOUNT_PROJECTION 的 OutboxEvent，outboxWorker 再更新 Redis 快照

[G] 代送與跨鏈 — gaslessRelayer、cctpWatcher、solverBot、cctpRelayer
  規格 §12.6、§13.4；這些流程不改帳本，只追蹤進度（RelayRequest、CrossChainDeposit）。
```

### 13.3 失敗補償表

每格式: 失敗點 → 影響 → 補償者 → 補償動作。

| 流程 | 失敗點 | 影響 | 補償者 | 補償動作 |
|------|--------|------|--------|----------|
| A 簽發 | 交易中任一步失敗 | 無（整個 PG 交易回滾） | — | 使用者可重送同一份簽名（冪等）；PREPARED 逾時未簽發由 expiryCron 標 CANCELLED |
| B 回報 | 簽名或狀態檢查失敗 | 無資金效果 | — | 有效但被拒的簽名保存為證據；衝突金額可用於 `Dispute.slashEquivocation` |
| B 回報 | 回報被接受但結算始終無法上鏈（例如使用者鏈上餘額不足） | 供應商的鏈下收入在鏈上沒有對應 | expiryCron | 過 `settleDeadline` 且鏈上無紀錄 → VOID，反向沖銷（D22）；供應商承擔損失；Gateway 以圈存、Exit 挑戰與曝險上限降低機率 |
| C 到期 | 鏈上狀態未知 | 本輪不處理 | expiryCron | 下一輪重試；不猜測 |
| D 出金 | proof 簽出、帳戶未上鏈 | 餘額停在 WITHDRAW_PENDING | reclaimCron | finality 區塊時間已過 deadline 且同一區塊 `isNonceUsed` 為 false → 退回 AVAILABLE（opKey `reclaim:{id}`）；查詢失敗不動作 |
| D 出金 | 鏈上 nonce 領先帳本 | 不簽 proof | 人工 | 回 40902，需人工檢查 |
| E 結算 | 廣播後回應遺失、逾時、節點錯誤 | 結果未知 | settlementPoster | 保持 SENDING，以收據與鏈上紀錄判定；有未判明的交易時不送新批次；鏈上以 `macaroonId` 去重，重送不會重複扣款 |
| E 結算 | 交易被取代或放棄 | 項目未上鏈 | settlementPoster | 標 DROPPED、項目回到 QUEUED 重新預檢（規格 §17 規則 4、5） |
| E 結算 | 批次執行失敗（status 0） | 可疑項目 | `revertTracker` | 可疑憑證單獨或減半重送；單獨仍失敗者暫停自動重送並告警，由人工判斷 |
| F Indexer | 事件處理失敗 | 該事件的帳本效果缺漏 | Indexer／人工 | 暫時性錯誤重試；超過次數記為死信（涉及帳戶停止簽發與出金，`/meta.status = degraded`）；原因排除後 `scripts/dead-letters.js retry` 或 `POST /admin/dead-letters/{id}/retry` |
| F Indexer | 鏈重組 | 已套用事件失效 | Indexer | 反向分錄撤銷（`revert:{原 opKey}`），新區塊上的同一交易是另一筆事件 |
| 投影 | Outbox 投遞失敗 | Redis 快照落後 | outboxWorker／reconciliation | 重試至 `OUTBOX_MAX_RETRY`（8）；對帳以 PG 覆寫不一致的快照 |
| 對帳 | 帳本高於鏈上 | 簽發的附署可能對應鏈上不存在的資金 | reconciliation | 寫入 `ReconciliationHold`，停止該帳戶（或全部）簽發與出金（40909），之後一次比對一致即解除；不自動調帳 |
| 全域 | Redis 全丟 | 快照與限流計數消失 | `scripts/rebuild-redis.js` | 由 PG 重建並驗證；資金判斷不受影響（Runbook §4.1） |
| 爭議 | 無需 Gateway 補償 | — | — | 保留額與保證金在鏈上，Indexer 鏡像；不存在 Redis 凍結旗標 |

### 13.4 冪等鍵總表

| 操作 | 冪等鍵 | 層 |
|------|--------|-----|
| 簽發 | 憑證 UUID（PREPARED → LOCKED 的條件更新）＋ opKey `lock:{uuid}` | PG |
| 回報 | 憑證列鎖與 `status` 條件更新；opKey `settle:{uuid}`；`UsageReportEvidence` 唯一 `(macaroonIdHash, signature)` | PG |
| 鏈上結算 | `macaroonId`（`ALREADY_SETTLED`） | 鏈上 `SettlementRecord` |
| 出金 proof | `Withdrawal.requestDigest` 唯一；`(chainId, account, nonce)` 唯一 | PG；鏈上 `_usedNonces` 為最終防線 |
| 代送出金同意 | `WithdrawRequest` 的 EIP-712 digest | 鏈上 `isRelayConsentUsed` |
| 鏈上事件 | `ProcessedEvent` 唯一 `(chainId, blockHash, logIndex)`；opKey 含 blockHash | PG |
| 爭議開啟 | `macaroonId`；`disputeId` 可確定性推導 | 鏈上 `_macaroonToDispute`；PG `Dispute.macaroonId` 唯一 |
| Outbox 投影 | 帳戶 `version`（Lua `setSnapshotIfNewer` 只接受較新者）；事件租約 | Redis／PG |
| 代送請求 | `RelayRequest` 唯一 `(chainId, kind, account, authNonce)`；EIP-3009 nonce | PG；鏈上 `authorizationState` |
| 跨鏈入金 | `CrossChainDeposit` 唯一 `(sourceChainId, sourceTxHash, sourceLogIndex)`；`intentId`；CCTP nonce | PG；鏈上 |

### 13.5 簽名服務規格

`Backend/src/signer/index.js`，三把金鑰，權限與洩漏後果各不相同，`config.validate` 在所有環境強制檢查它們（連同 Solver 與 Gasless 的金鑰）**各自不同**：

| 金鑰（環境變數） | 用途 | 簽名頻率 | 洩漏爆炸半徑 |
|--------|------|----------|--------------|
| 出金簽署金鑰（`WITHDRAW_SIGNER_KEY`） | `WithdrawProof`（Vault 出金） | 低 | 可替任何帳戶簽 proof，但金額受該帳戶鏈上可用餘額限制、款項只轉給該帳戶本人（[§12.1](#121-出金簽名者信任模型最高優先)）；高防護等級 |
| 附署金鑰（`ATTESTATION_SIGNER_KEY`） | 圈存附署與結算附署 | 高（每次簽發、每次回報） | 只能為「使用者已簽名」的圈存附署；仍需使用者與供應商簽名才能扣款，上界是使用者簽過的 `maxCap`。應變：`Vault.setAttestationSigner` 換新、待舊憑證過結算期限後 `revokeAttestationSigner` |
| 送出者金鑰（`SETTLEMENT_POSTER_KEY`） | 付 gas 送出結算與 Exit 挑戰交易 | 每小時＋事件觸發 | **沒有任何鏈上特權**（v3 起結算無須許可）；洩漏只損失其 gas 餘額。v2 把它列為「權限最大的金鑰」（F16）已不適用 |
| Solver 金鑰（`SOLVER_KEY`，選用） | 參考 Solver 墊付 | 事件觸發 | 只能動用該 Solver 自己存入的流動性（規格 §12.2） |
| 代送者金鑰（`GASLESS_RELAYER_KEY`、`GASLESS_SOURCE_RELAYER_KEY`，選用） | Gasless 代送；手續費的收款人就是代送者地址 | 事件觸發 | 沒有鏈上特權，不能更改簽名涵蓋的條件（規格 §13） |

約束（對照 [§12.1](#121-出金簽名者信任模型最高優先)）:
1. 金鑰**必須分開**——最小權限，單鑰洩漏不全損（程式強制）。
2. 測試網: 環境變數＋日誌不輸出金鑰；主網前置: KMS／HSM，**尚未實作**。
3. 每次出金 proof 簽名寫 `AuditLog`（`WITHDRAW_PROOF_ISSUED`）並檢查單筆與滑動窗閾值告警；超閾值只告警（不自動 `pause()`）。
4. 輪換: `setWithdrawSigner`／`setAttestationSigner` 皆有鏈上事件（`WithdrawSignerUpdated`、`AttestationSignerUpdated`），Indexer 鏡像到 `GovernanceEvent`；輪換 SOP 尚未寫入營運文件。

### 13.6 觀測性最低要求

v2 規劃的 Prometheus 指標（`x402_*`）**沒有實作**。目前的觀測介面：

```
GET /v1/meta                      部署、協議參數、Indexer 進度（status: synced／lagging／degraded）、治理資訊（timelock = false）
GET /v1/admin/metrics (JSON)      accounts、activeMacaroons、lockedTotal、awaitingSettlementCount／Total、itemsInFlight、settlementTxInFlight、
                                  lastSettlementMinedAt、deadLetters、deficitAccounts、conflictingTickets、outboxLagSeconds、indexer、lastReconciliation
日誌                              單行 JSON；level: "alert" 的事件（治理操作、雙簽、未知結算、對帳不一致、死信、出金閾值）應接到告警；
                                  設定 ALERT_WEBHOOK_URL 時同類事件每 ALERT_THROTTLE_SECONDS 秒送出一次
告警紅線（Runbook §5）            deadLetters > 0、deficitAccounts > 0、conflictingTickets > 0、settlementTxInFlight 長時間不為 0、outboxLagSeconds 持續增加、對帳不一致
```

---

## 14. 免信任出口協議（v2）

> **目的**: 讓「錢隨時拿得回來」在鏈上成立，Gateway 死亡、拒絕服務或被駭都無法阻止使用者與供應商取回自己的資金（不依賴 Gateway 的簽名）。
>
> **狀態（2026-11-08 修訂）**：**合約與鏈下配套已實作；本節已依 v3 改寫。** v2 的參數（`EXIT_WINDOW` 48 小時、挑戰期 47 小時）、「挑戰扣減申報額」、「`finalizeExit` 付 `min(claimable, 餘額)`」都已改變。
> 規則以 [Protocol_Spec_v3.md §3](./Protocol_Spec_v3.md) 為準；合約是 [ExitManager.sol](../../foundry/src/ExitManager.sol)、`Vault.executeExit`，
> 鏈下是 `workers/exitChallenger.js`、`GET /user/{address}/exit`。測試：`foundry/test/ExitManager.t.sol`、`Backend/test/integration/e06`、`e10`。
> 標題的「（v2）」是歷史名稱，為保持連結穩定而保留。
>
> **不可宣稱 trustless**：owner 可升級合約、改派角色（包含 `ROLE_EXIT`）或撤銷附署者，測試網為單一 EOA、無 timelock（D17）；
> 主網的 timelock 延遲須至少為 Exit 窗口加結算寬限期（D17），尚未部署。

### 14.1 參數

```
EXIT_WINDOW = MAX_MACAROON_TTL + challengePeriod        （ExitManager.getExitWindow）
  MAX_MACAROON_TTL = 3600 秒（讀自 Vault 常數，單一事實來源）
  challengePeriod  ∈ [12 小時, 7 天]，且必須 > SETTLEMENT_GRACE + SELF_SETTLE_WINDOW（= 4 小時）；owner 可調整，只影響之後發起的 Exit
  Base Sepolia 部署: challengePeriod = 12 小時 → EXIT_WINDOW = 13 小時（foundry/deployments/84532.json）

claimableAt = requestedAt + EXIT_WINDOW（發起時寫入 storage，之後調整參數不影響進行中的 Exit）
```

為什麼 `challengePeriod > 4 小時`：發起 Exit 前簽發的憑證，其 `settleDeadline ≤ requestedAt + 1h + 4h < claimableAt`，
因此全部債務都能在可領取前由 Gateway 或供應商送鏈結算——到領取時它們不是已上鏈扣款，就是債務已消滅，使用者一次 Exit 即可領走扣除已結算債務後的全部餘額（規格 §3）。

### 14.2 ExitManager 合約規格

```
部署: 經 Vault.setAuthorizedContract(ROLE_EXIT, exitManager) 掛載

State: mapping(address => ExitRequest)
    ExitRequest { exitId(全域遞增), amount, claimable(僅顯示), requestedAt, claimableAt, status(NONE|ACTIVE|FINALIZED|CANCELLED) }
    每帳戶同時最多一筆進行中 Exit（取消後可重新發起）。

Functions:
├── requestExit(amount)
│     amount 不得超過當下可用餘額（getAvailableBalance，已扣爭議保留額）；不凍結餘額，正常出金照走
├── challenge(account, LockAuthorization[] auths, userSigs[], gatewaySigs[])
│     任何人可呼叫；只適用於「結算期限不早於 claimableAt」的圈存（領取當下債務仍可能未結算）；
│     逐筆驗使用者簽名與有效附署（Vault.isValidAttestationSigner）；已在鏈上結算者略過；以 (exitId, macaroonId) 冪等；
│     記錄每筆的 cap 與結算期限（ExitChallengeRecorded），累加到 outstanding；**不**直接扣減申報額；
│     委派金鑰簽的憑證（支出委託）也保留全額 maxCap；委託已撤銷且超出撤銷界線、或額度已用完者略過（MandateChallengeSkipped，之後仍可用本人簽名挑戰）（規格 §3）
├── releaseChallenges(account, macaroonIds[]) → released
│     任何人可呼叫；已結算（債務已扣款）或已過結算期限（債務消滅）的挑戰自 outstanding 移除（ChallengeReleased）；委派挑戰另在「委託已撤銷且超出撤銷界線」時可提早釋放（額度用完不釋放）；仍可能結算者略過；每次最多 500 筆
├── cancelExit()                          [本人]
├── finalizeExit()
│     now >= claimableAt；payout = min(amount, free)，free = 可用餘額 > outstanding ? 可用餘額 − outstanding : 0（飽和減法）；payout = 0 時 revert；
│     Vault.executeExit 繞過 withdrawSigner；供應商有進行中爭議時只被保留爭議金額，其餘仍可退出
└── finalizeExitWithRelease(macaroonIds[]) 先釋放再領取，一筆交易完成

Views: getExit、isChallenged、getExitWindow、getChallengePeriod、getChallengedTotal、getOutstandingChallenged、getChallengeInfo、getChallengedIds、getVault
Events: ExitRequested、ExitChallenged、ExitChallengeRecorded、ChallengeReleased、ExitFinalized、ExitCancelled、ChallengePeriodUpdated
```

### 14.3 安全論證

```
攻擊: 使用者簽發憑證、消費後立即 requestExit 想連本帶利取回
防禦: 一般憑證（TTL ≤ 1 小時）的結算期限必然早於 claimableAt——債務在領取前可由 Gateway 或供應商送鏈扣款（供應商也能在階段二自行送鏈）；
      Gateway 於 Exit 進行中停止簽發新憑證，exitChallenger 並對已回報的債務立即結算。
      仍可能在領取當下未結算的圈存可用使用者本人簽名的 LockAuthorization 挑戰，挑戰金額在 finalize 時自當下餘額保留。

攻擊: Gateway 惡意挑戰不存在的圈存
防禦: 挑戰必須附使用者本人簽名的 LockAuthorization 與有效附署——Gateway 無法偽造使用者簽名。

攻擊: Gateway 拒簽出金、拒絕結算（完全失聯）
結果: 使用者走 Exit 全額取回（無人挑戰、無未結算債務）。供應商已回報的收入依證據自行送鏈（D14）；
      未上鏈部分的風險由供應商承擔（D22），上界明確。

攻擊: owner 以 pause() 封鎖逃生梯
結果: 不成立——executeExit 不套用 whenNotPaused；逐筆結算同樣不受 pause 影響（D16）。

攻擊: owner 升級 Vault／改派 ROLE_EXIT／撤銷附署者
結果: 這是治理信任假設，**測試網沒有 timelock，owner 可即時達成**（D17）。主網需 timelock，延遲至少為 Exit 窗口加結算寬限期。

結論: 資金被竊需要偽造使用者 ECDSA 簽名，或取得 owner 權限。最壞情境受治理權限限制，不是「不可能」。
```

### 14.4 配套鏈下建設

| 元件 | 規格 | 狀態（2026-11-08） |
|------|------|------|
| 挑戰服務 | [`workers/exitChallenger.js`](../src/workers/exitChallenger.js)：資料來源是 Indexer 鏡像的 `ExitRequest`（每 30 秒），不逐一查詢所有使用者。先以 `settlementPoster.runOnce({ urgentOnly })` 立即送出已回報的債務；再逐筆 `staticCall` 模擬挑戰、排除已挑戰與簽名無效者，以每批 20 筆提交。失敗在下一輪重試並告警。 | 已實作 |
| API | `GET /user/{address}/exit`（Exit 紀錄、`claimable`、`outstandingChallenged`、狀態）。v2 規劃的 `POST /exit/prepare` 與 WS 事件 `exit_requested／exit_challenged／exit_finalized` **未實作** | 部分 |
| 前端 | Exit 流程頁（發起／倒數／領取）在主控台 `/exit`（`frontend/index_html/exit/`，見 [STRUCTURE.md](../../frontend/docs/STRUCTURE.md)） | 已有頁面（本機與測試網的實測範圍見前端文件） |
| 監控 | 未挑戰的活躍 Exit 數、挑戰服務延遲：`/admin/metrics` 沒有專屬欄位，只有 worker 日誌 | 待辦 |

### 14.5 兩項刻意的設計取捨

實作過程中有兩處刻意違反一般安全直覺，理由是**免信任的定義本身要求如此**（仍然成立）：

**取捨一：`Vault.executeExit` 不套用 `whenNotPaused`**

若 Exit 可被 pause 阻斷，owner 即可無限期封鎖逃生梯。代價：真實遭駭時無法用 pause 阻止經 Exit 路徑的資金流出；緩解：Exit 的等待期本身就是防線，owner 有充裕時間回應。
同一原則延伸為 D16：逐筆結算也不受 pause 阻擋。驗證：`ExitManager.t.sol` 的 `test_D16_pause_settlementAndExitBothWork_debtNotEscaped`。

**取捨二：`requestExit` 不凍結餘額**

發起 Exit 後不鎖定餘額，使用者仍可走 Gateway 快速通道出金，讓「快速但需信任」與「慢但免信任」並存。因此 `finalizeExit` 的實付額取領取當下的可用餘額（扣除仍有效的挑戰）與申報額的較小者。
`requestExit` 要求申報額不得超過發起當下的可用餘額（v2 沒有此限制）。驗證：`test_finalizeExit_challengedCapReservedFromLiveBalance`、`test_finalize_outstandingAboveBalance_saturates`、`test_requestExit_revert_amountExceedsBalance`。

### 14.6 實作與規格的強化（歷史紀錄與現況）

| 項目 | 現況 | 理由 |
|------|------|------|
| 挑戰冪等範圍 | 以全域遞增的 `exitId` 作命名空間：`isChallenged(exitId, macaroonId)` | 同一憑證在使用者取消後重新發起的新一輪 Exit 中仍應可被挑戰，避免「發起→被挑戰→取消→再發起」規避挑戰（`ExitManager.t.sol` 有對應測試） |
| 挑戰的資格檢查 | 不符資格的授權明確 revert（挑戰者先逐筆模擬）；已在鏈上結算者略過 | 靜默略過會讓挑戰服務誤以為已成功保留；v3 改為只接受「結算期限不早於 `claimableAt`」的圈存，v2 的 `auth.expiresAt > requestedAt` 規則（會造成重複扣減，F19）已被取代 |
| 挑戰與申報額 | 挑戰記錄 `outstanding`，在 `finalizeExit` 自當下餘額飽和減法；不扣申報額 | FIX_PLAN C-1：舊版同時扣減申報額與可用餘額，部分 Exit 被扣兩次 |
| 已結算／過期挑戰的釋放 | `releaseChallenges`、`finalizeExitWithRelease` | FIX_PLAN C-2：舊版已挑戰總額只增不減 |

---

## 15. 系統審計報告

> **狀態（2026-11-08 修訂）**：**本節是 v2（2026-07-16）審計的歷史紀錄，保留原文。** 其中的測試數量、合約套件數、檔案路徑與「剩餘風險」反映當時的程式；v2 的多數缺陷（F6～F10、F12）所在的程式已被 v3 取代，
> F16～F20 在 v3 實作（見文件開頭的對照表與 [§12.0](#120-風險處理狀態總覽v20-更新)）。§15.2 加了「2026-11-08 現況」欄；§15.6～§15.11 已依目前程式更新；
> §15.1、§15.3～§15.5 保留原文並在開頭標明後續狀態。目前的驗證入口：`Backend/` 的 `npm test`（ABI、OpenAPI 與單元測試）與 `npm run test:int`（需 Docker 的 PostgreSQL／Redis 與 anvil）、
> `foundry/` 的 `forge test`；執行結果以實際輸出為準，本文件不記錄測試數量。

> **範圍（v2 當時）**：全系統。六個核心合約 + ExitManager + 全部介面、Redis 操作層（10 services / 6 Lua / 災難重建）、
> Prisma Schema 與 migration、Gateway 介面契約、Gateway 全部程式碼（`core/` `signer/` `api/` `workers/` `chain/` `indexer/`）。
>
> **方法**：全函式存取控制盤點、資金流逐路徑追蹤、三層 Enum 一致性驗證、介面與實作漂移比對、
> 償付不變式 fuzz、缺陷重現驗證（把修好的洞放回去確認測試會失敗）、EIP-712 跨語言一致性驗證、
> 端到端流程測試（以行為等價的替身驅動真實服務層程式碼，非 mock）。
>
> 本節整合此前分四輪執行的審計（合約基線、ExitManager、Gateway、Indexer/Exit 挑戰服務），
> 依主題重新編排，避免逐輪重複記錄相同的驗證結果。

### 15.1 最終驗證結果

> **歷史（2026-07-16，v2）**：下表是當時的結果，**沒有在 2026-11-08 重跑**；數字與路徑僅供對照，不代表目前程式的測試狀態。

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

### 15.2 缺陷總表（F1~F20）

全部缺陷的完整技術寫法保留於各自的原始章節（見「詳細說明」欄連結），此處彙總狀態。F16～F20 是 v2 之後的審查（`Defect_Fix_Plan.md`）新增的項目。

| 編號 | 缺陷 | 嚴重度 | v2.0 狀態 | 2026-11-08 現況 | 詳細說明 |
|------|------|--------|-----------|----------------|----------|
| F1 | Vault 缺「使用者→供應商」結算入帳路徑，供應商出金必 revert | 高（功能性阻斷） | 已修復 | 已被取代（逐筆 `postSettlement`，D13） | [§2.2](#22-ivault--資金託管核心) |
| F2 | Dispute 可被虛構爭議掏空供應商（免審核下致命） | 高 | 已修復 | 已被取代（綁定鏈上結算紀錄，F20） | [§2.6](#26-idispute--爭議解決雙簽綁定) |
| F3 | 解質押可逃脫 Slash | 中 | 已修復 | 仍有效並擴充 | [§2.1](#21-iregistry--供應商註冊與質押免審核) |
| F4 | UUPS 即時升級權 = 免信任後門 | 高（主網前置） | 測試網階段暫緩 | **仍是限制**（D17） | [§12.0](#120-風險處理狀態總覽v20-更新) |
| F5 | 出金簽署者輪換沒有事件；供應商公鑰強制 32 bytes | 低 | 已修復 | 仍成立（`WithdrawSignerUpdated` 事件；公鑰可省略） | [`Refactor_Plan_Pure_Payment.md`](Refactor_Plan_Pure_Payment.md) 的 F5 |
| F6 | `executeExternalPayment` 扣使用者餘額但從未轉出 USDC | 高（資損） | 已修復（移除整個函式） | 仍成立；`PaymentGateway` 停用 | [§10.4](#1041-歷史作為-exact-scheme-的付款方含缺陷-f6) |
| F7 | `deductGasFromBalance` 扣款無去向，資金滯留 Vault 成帳外盈餘 | 高（資損） | 已修復（改用 `debitUserToTreasury`） | 路徑停用（角色不授予） | [§12.5](#125-f6f7-扣款無去向缺陷v20-已修復) |
| F8 | 爭議凍結標記為 String 只存單一 disputeId，多筆併發時後者覆蓋前者 | 中 | 已修復（Key P 改為 Set） | 不再適用（Redis 凍結 Set 已移除） | [§12.6](#126-f8-爭議凍結標記併發缺陷v20-已修復) |
| F9 | `Solver.confirmReimbursement` 無存取控制、無冪等、金額不設限，可掏空合約 | **嚴重** | 已修復（見證者授權＋intent 級冪等＋金額鎖定） | 不再適用（舊合約與見證者角色已移除；新 Solver 見 §2.5） | [§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復) |
| F10 | `Solver.fulfillIntent` 實際轉出額與扣帳額不符，記帳漂移 | 高 | 已修復 | 不再適用（同上） | [§12.7](#127-f9-solver-報銷函式可被任意人掏空嚴重v20-已修復) |
| F11 | UUPS 合約皆無 `__gap` 儲存間隙 | 低 | 接受現狀（leaf 合約，新增儲存一律 append） | **仍成立**；主網原地升級前須通過 storage layout 檢查（D21） | — |
| F12 | 災難重建未還原結算冪等鎖 | 中（縱深防禦缺口） | 已修復（`recovery.js` step 6b） | 不再適用（Redis 不再保存冪等鎖） | [§12.8](#128-f12-災難重建遺漏結算冪等鎖v20-已修復) |
| F13 | 附署金鑰輪換使所有歷史附署失效 | 高 | 已修復（有效金鑰集合＋顯式撤銷） | 以新形式延續（集合在 Vault） | [§12.9](#129-f13-附署金鑰輪換摧毀歷史證據v20-已修復) |
| F14 | 出金上限檢查在 RPC 失效時 fail-open | 中 | 已修復（fail-closed） | 仍成立 | [§15.5](#155-規格與實作一致性缺陷f13f14) |
| F15 | `reclaimCron` 規格已寫但未實作 | 中（資金卡死風險） | 已修復 | 仍成立並加強 | [§15.5](#155-規格與實作一致性缺陷f13f14) |
| F16 | 結算扣款未綁定使用者授權 | **嚴重（免信任不成立）** | 規劃中 | v3 已實作 | [Defect_Fix_Plan.md](./Defect_Fix_Plan.md) §2.1；[規格 §3、§5](./Protocol_Spec_v3.md) |
| F17 | HMAC 憑證與免審核矛盾 | 高 | 規劃中 | v3 已實作 | Defect_Fix_Plan.md §2.2；規格 §4、§8 |
| F18 | 爭議賠付無保證、可永久卡死、濫訴成本低 | 高 | 規劃中 | v3 已實作 | Defect_Fix_Plan.md §2.3；規格 §6 |
| F19 | 結算批次毒化與 Exit 競態 | 中 | 規劃中 | v3 已實作 | Defect_Fix_Plan.md §2.4；規格 §3 |
| F20 | 爭議金額未綁定實際結算額 | 高 | 規劃中 | v3 已實作 | Defect_Fix_Plan.md §2.5；規格 §6.1 |

「v3 已實作」的依據是文件開頭的 F16～F20 對照表所列的合約測試與整合測試，以及之後在 Base Sepolia 的 t01～t06 驗證；2026-11-18 的測試網部署已含 2026-10-27 的合約修正，驗收範圍見 [§0.5](#05-部署與信任假設)。

### 15.3 貫穿全部缺陷的根因

> **狀態（2026-11-08）**：歷史根因分析（v2），**教訓仍適用**。根因一至三涉及的程式（`debitUser`、v2 `Solver`）已被取代；根因四——政策寫在註解裡不會自動生效，必須有測試斷言實作確實遵守——同樣適用於 v3（見 `TODO.md` TASK-TST-02：缺陷 PoC 要改成驗證修復後行為的回歸測試）。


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

> **狀態（2026-11-08）**：歷史紀錄（v2）。「暫時還原修法、確認測試會失敗」的做法在 `TODO.md` TASK-TST-02 延續；下表的缺陷與測試多數已隨 v3 改版不存在。


修復完成後，逐一將部分缺陷暫時還原，確認測試確實會失敗（而非只是「碰巧通過」）：

| 缺陷 | 還原後測試反應 |
|------|----------------|
| F7（Gas 扣款不轉國庫） | `invariant_solvency` 立即失敗，差額 = 被吞掉的扣款 |
| F10（墊付少扣 platformFee） | `invariant_solverLiquidityBacked` 失敗，帳上流動性超出實際持有 |
| F8（凍結標記覆蓋） | 多爭議情境斷言失敗（解除一筆即誤放行） |
| 12.3（Indexer 崩潰殘留 flag） | 權威層核對測試確認可自動清除，且 verifier 失敗時 fail-closed |

### 15.5 規格與實作一致性缺陷（F13、F14）

> **狀態（2026-11-08）**：歷史紀錄（v2，保留原文）。F13 以新形式延續（附署者集合在 Vault，見 [§12.0](#120-風險處理狀態總覽v20-更新)）；F14 仍成立（`withdrawService` 在鏈上餘額未知時回 `CHAIN_UNAVAILABLE`）；F15 仍成立並加強（`reclaimCron` 需 finality 區塊確認，見 [§13.3](#133-失敗補償表)）。原文提到的 `recovery.js` 與舊 `withdrawService` 位置已改變。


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

Gateway 以 JS 產生的 digest 若與鏈上 `X402Types` 不一致，系統會靜默失效：簽發正常、結算正常、餘額正常，直到使用者要走 Exit 或供應商要自行送鏈時，才發現附署無法通過鏈上驗證——那時資金已在系統內，且使用者失去鏈上救濟手段。

因此建立雙向驗證機制：`foundry/test/X402TypesVector.t.sol` 產生鏈上權威向量，`Backend/test/unit/eip712-vector.test.js` 比對 JS 輸出，`Backend/test/unit/sdk.test.js` 比對獨立 SDK 的型別。
涵蓋 `macaroonId` UUID→bytes32 映射、domain separator、`LockAuthorization`／`UsageReport`／`SettlementAttestation` 的 digest 與 typehash、簽名往返、竄改偵測，
以及 domain 綁定（不同 Vault 地址或 chainId 必須產生不同 digest，防跨部署與跨鏈重放）。
`WithdrawProof`（Vault 自己的 `X402Vault` domain）的鏈上驗證由整合測試涵蓋（`X402TypesVector.t.sol` 檔頭說明）；`WithdrawRequest` 目前沒有固定的跨語言向量。

> 維護約束：`X402Types.sol`、`Backend/src/core/eip712.js`、`Backend/sdk/common/types.js`、`Protocol_Spec_v3.md` §4、`Gateway_interface.yaml` 任一改動都必須同步其餘並重跑向量測試。
> （`eip712.js` 檔頭註解仍寫測試路徑為 `test/eip712-vector.test.js`，實際在 `test/unit/`。）

### 15.7 §14.3 安全論證的測試對應

> **狀態**：v2 的測試名稱（`test_attack_*` 等）已隨 v3 改版重新命名或移除；下表是目前 `foundry/test/ExitManager.t.sol` 中對應的測試（2026-11-08 以 grep 確認名稱存在，未重跑）。

| 安全主張 | 對應測試 |
|----------|----------|
| Gateway 完全擺爛 → 使用者仍能全額取回 | `test_gatewayDead_userRecoversFunds` |
| owner 以 pause 封鎖逃生梯 → 不成立（逐筆結算同樣不受 pause 影響） | `test_D16_pause_settlementAndExitBothWork_debtNotEscaped` |
| 消費後想連本帶利取回 → 債務在領取前上鏈扣款 | `test_F19_spendThenExit_settlementLandsBeforeClaimable`、`test_exit_withPreRequestLock_paysBalanceMinusSettledDebt` |
| Gateway 偽造挑戰 → 無使用者簽名即失敗 | `test_challenge_revert_forgedUserSignature`、`test_challenge_revert_missingAttestation` |
| 供應商帶爭議退出 → 只保留爭議金額（v2 為整個阻擋） | `test_F18_providerExit_onlyDisputedAmountWithheld` |

**確認已封閉的攻擊面**：

| 攻擊 | 分析 | 結論 |
|------|------|------|
| 搶跑挑戰後立即 finalize | `challenge` 要求 `now < claimableAt`、`finalize` 要求 `now >= claimableAt`，兩者互斥（`test_challenge_revert_afterWindow`） | 不可行 |
| 取消後重發以重置挑戰時鐘 | 重發使 `claimableAt` 變更晚，且可在新的 `exitId` 命名空間重新挑戰 | 無收益 |
| 代他人發起 Exit 干擾 | `requestExit` 以 `msg.sender` 為主體 | 不可行 |
| 重複挑戰同一 macaroon | `(exitId, macaroonId)` 冪等（`test_challenge_clampsToZero_andIdempotentPerMacaroon`） | 不可行 |
| 以他人授權挑戰 | 強制 `auth.user == account` 且驗使用者本人簽名（`test_challenge_revert_otherUsersAuth`） | 不可行 |
| 用債務已確定消滅或必然先結算的圈存挑戰 | 只接受結算期限不早於 `claimableAt` 者（`test_challenge_revert_debtResolvesBeforeClaim`） | 不可行 |
| owner 調長挑戰期延後既有 Exit | `claimableAt` 於發起時寫入 storage（`test_setChallengePeriod_doesNotAffectActiveExit`） | 不可行 |
| 重複領取 | 先寫 `FINALIZED` 再外呼＋`nonReentrant`（`test_finalizeExit_revert_doubleFinalize`） | 不可行 |

### 15.8 三根支柱的端到端串接

**純支付介面**
```
使用者入金（Vault.deposit，或 Gasless／Zap／跨鏈入金）→ [Indexer] safe 區塊 → PG 分錄（AVAILABLE +a）→ Redis 投影
  → [API] prepare／issue（圈存＋使用者簽名＋Gateway 附署，形成 x402 v2 PaymentPayload）
  → 供應商離線驗證憑證、提供服務（傳輸方式不限，協議不介入）
  → [API] UsageReport 回報 → 鏈下結算（SPENT_UNPOSTED／EARNED_UNPOSTED），回應含結算證據
  → [settlementPoster] 每小時有界批次 Vault.postSettlement
  → [Indexer] SettlementItemApplied → 供應商可出金
```

**無須許可**
```
供應商鏈上 Registry.registerProvider（質押）
  → [Indexer] ProviderRegistered → 建立 Provider 列（syncedFromChain = true）
  → 立即出現在 GET /providers 服務發現
注意: Gateway 沒有任何人工建檔路徑，信任來源是鏈上質押金，不是平台審核。
      需另行辨識的營運角色權限：新憑證需要 Gateway 附署（Gateway 可拒簽）；跨鏈墊付 Solver 為 owner 白名單；owner 可調整 minStake。
```

**降低信任依賴與鏈上退出路徑**
```
Gateway 失聯:
  供應商 → 用回報時取得並保存的證據自行 Vault.postSettlement（階段一需 Gateway 結算附署，階段二不需）
  使用者／供應商 → ExitManager.requestExit → 等待 EXIT_WINDOW（Base Sepolia 13 小時）→ finalizeExit，繞過出金簽署金鑰
Gateway 在線:
  [exitChallenger] 對 Exit 進行中的帳戶先結算已回報的債務，必要時以使用者簽名的授權挑戰

賽局（皆有測試，見 §15.7 與 FIX_PLAN 回歸測試）:
  誠實使用者   → 無未結算債務 → 全額取回
  惡意使用者   → 發起 Exit 前簽發的憑證，其債務在領取前可由 Gateway 或供應商上鏈扣款；Exit 期間 Gateway 停止簽發新憑證
  Gateway 死亡 → 使用者全額取回扣除已結算債務；供應商若來不及自行送鏈，未上鏈的收入消滅（D22，供應商承擔）
```

### 15.9 設計取捨總表

實作過程中有數處刻意偏離規格原文或一般直覺，理由收斂如下（2026-11-08 更新為 v3 現況）：

| 項目 | 規格／直覺 | 實作 | 理由 |
|------|-----------|------|------|
| `Vault.executeExit` 是否受 `whenNotPaused` 限制 | 一般資金移動應可被緊急暫停 | 刻意不套用；逐筆結算同樣不受 pause（D16） | `pause` 由 owner 控制，若可阻斷 Exit，owner 即可無限期封鎖逃生梯。Exit 的等待期本身就是防線 |
| `requestExit` 是否凍結餘額 | 發起後應鎖定，避免競態 | 刻意不凍結；申報額不得超過發起時的可用餘額 | Exit 是逃生梯不是日常路徑，快速通道（Gateway 簽名出金）應始終可用 |
| 挑戰冪等範圍 | 每個 macaroonId 每筆 Exit 只計一次 | 以全域遞增的 `exitId` 作命名空間 | 取消後重新發起的新一輪 Exit 仍應可被挑戰 |
| 挑戰資格不符的行為 | 未明訂 | 明確 revert（挑戰者先模擬）；已結算者略過 | 靜默略過會讓挑戰服務誤以為已成功保留 |
| 挑戰服務的觸發方式 | 監聽 `ExitRequested` | 主動輪詢 Indexer 鏡像的 `ExitRequest`（每 30 秒） | 純監聽會漏掉服務重啟期間的事件 |
| Indexer 事件失敗處理 | v2：失敗時不推進水位，下一輪重掃 | v3：死信不阻擋後續事件，`appliedBlock` 停在最低死信之前，涉及帳戶停止簽發與出金（D20、規格 §10） | 一筆毒事件不應使整個 Indexer 停擺，但缺口不得被標示為同步完成 |
| 挑戰的證據篩選 | v2：額外要求 `status=LOCKED` 且雙簽完整；v2 的理由「已結算者再挑戰等於重複扣減」錯誤（F19） | v3：逐筆 `staticCall` 模擬，合約只接受結算期限不早於 `claimableAt` 的授權 | 送出必 revert 的挑戰只是浪費 gas |
| 挑戰交易的簽名者 | v2：用 `settlementPoster` 金鑰（最低權限） | 送出者金鑰（`SETTLEMENT_POSTER_KEY`），沒有任何鏈上特權 | 挑戰不涉及資金移動，不該動用出金簽署金鑰 |
| 錯過挑戰期的處理 | v2：`exit_challenge_window_missed` 告警 | 該告警不再存在；挑戰失敗時寫 `level: "alert"` 日誌（`challenge failed; will retry next round`）並於下一輪重試 | 一般憑證的債務在領取前即可上鏈，挑戰只剩例外情境（規格 §3） |

### 15.10 尚未實作

> **2026-11-08 更新**；完整、可追蹤的清單在 [TODO.md](../../TODO.md)。

| 項目 | 現況 |
|------|------|
| WebSocket Hub（§7） | 不再規劃；前端以 REST 輪詢 |
| `POST /exit/prepare` 與 Exit 事件推播 | 未實作；`GET /user/{address}/exit` 與主控台 Exit 頁已存在 |
| 整合測試 | 已有：`Backend/test/integration/` 的 e01～e14、x01～x05 等（需 Docker 的 PostgreSQL／Redis 與 anvil），以及 Base Sepolia 的 `Backend/test/testnet/t01～t06`。更長時間運轉、較高流量與公開 RPC 每日額度仍未驗證（Runbook §6） |
| `/x402/external-pay` | 2026-11-19 移除（原本固定回 501）；x402 `exact` 改由 `/x402/verify`、`/x402/settle` 提供（D23） |
| 主網 | 尚未部署，也沒有主網部署工具；前置條件：timelock、KMS／HSM 金鑰管理、UUPS storage layout 與資料遷移（TASK-SC-08、SC-12、BE-13）、外部審計 |

### 15.11 剩餘風險

> **2026-11-08 更新**：v2 的項目逐一對照，並補上 v3 的風險。

| 項目 | 等級 | 說明 |
|------|------|------|
| F4 治理時間鎖未部署 | 主網前置條件 | owner 為單一 EOA，可即時升級、改派 `ROLE_EXIT`／`ROLE_DISPUTE`、更換附署者與出金簽署者。測試網接受並已揭露（D17）；主網 timelock 延遲須至少為 Exit 窗口加結算寬限期 |
| 金鑰以環境變數存放 | 主網前置條件 | [§13.5](#135-簽名服務規格) 要求主網改用 KMS／HSM，尚未實作 |
| 出金私鑰單點（§12.1） | 範圍縮小 | 洩漏不能把他人餘額轉給自己，但可造成 nonce 耗用等干擾；根本退路是 Exit |
| 報銷見證者信任假設 | 已消除 | 見證者角色已移除；改為依賴 Circle 的證明（外部信任，規格 §12.8） |
| Redis HA／AOF | 降為可用性要求 | Redis 不再是熱帳本；只影響投影延遲與限流（Redis 不可用時寫入端點暫停） |
| 挑戰服務為單點 | 營運要求 | 只在 Gateway 於 Exit 發起很久之後仍簽發憑證的例外情境才需要挑戰；一般債務在領取前即可上鏈 |
| RPC 可用性與 `safe` 延遲 | 可用性 | 可設定備援端點：送交易固定走主要端點，區塊掃描每輪固定用同一個端點、出錯才冷卻並換下一個（規格 §10）；RPC 錯誤時資金操作 fail-closed；公開 Base Sepolia RPC 的 `safe` 落後 head 約 600～1100 個區塊（約 20～37 分鐘，2026-11-18 實測；規格 §12.8），帳本入帳因此延遲 |
| Gateway 附署可拒簽新憑證 | 無須許可的例外 | 使用者取不到新憑證時只能入金後 Exit 或提領；供應商註冊不受影響 |
| 供應商承擔無法上鏈的損失（D22） | 設計取捨 | 已回報但過了結算期限仍無法上鏈者，鏈下收入被沖銷 |
| 爭議保留額不阻擋已附署圈存的結算 | 殘餘風險 | 規格 §6.3；由質押與曝險上限界定 |
| 質押是所有使用者共用的賠付池：供應商可用分身對自己的假結算開爭議並保持沉默，由 `autoResolve` 動用質押（審計 20261203 第 6 項） | 已接受的殘餘風險 | 規格 §6.3；界線是 Gateway 的鏈下曝險上限（D6），不是鏈上保證；僅經 Foundry 單元測試驗證 |
| 測試網合約版本 | 部署事實 | 2026-11-18 重新部署（區塊 60264519），已含 2026-10-27 的修正；Exit 挑戰釋放與雙簽補償尚未在測試網驗證（[§0.5](#05-部署與信任假設)） |
| F11 無 `__gap` | 低 | 主網原地升級前須通過 storage layout 檢查（D21） |
| 合約外部審計 | 待辦 | 本報告為內部審計，主網前應委外專業審計 |
| ~~`_findMacaroonByBytes32` 為線性掃描~~ | 已消除 | v3 的 `MacaroonTicket.macaroonIdHash` 為唯一索引欄位，爭議不再由 Gateway 查詢憑證 |
