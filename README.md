# Settle402（X402_Topic）

給 AI Agent 與 API 服務的 USDC 微支付協議。

1. 使用者把 USDC 存進鏈上 Vault，簽圈存授權，由 Gateway 附署成為支付憑證。
2. 供應商離線驗證憑證、提供服務後簽用量回報。
3. Gateway 定時把結算批次送上鏈；每張憑證以 `macaroonId` 只結算一次。

Gateway 不配合或停機時，供應商可在結算寬限期後自行送鏈結算，使用者可走 Exit 取回餘額。
AI 代理可以用無頭代理 SDK 付款，或透過代管的 Claude 代理服務。Claude 代理服務有兩種模式：

- 由擁有者逐筆用錢包核准。
- 由擁有者簽一份支出委託，代理在委託額度內自行付款。

## 系統全貌

下圖回答「Settle402 由哪些部分組成、各自連到誰」。只畫人與外部系統；Gateway、代理服務與合約的內部元件見 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) §1 的元件圖。

```mermaid
flowchart TB
    U["使用者（瀏覽器）"]
    AG["AI 代理（MCP 或 SDK）"]
    P["供應商的服務"]
    PRV["Privy"]
    subgraph OFF["Settle402 鏈下服務"]
        FE["前端主控台"]
        AS["代理服務"]
        GW["Gateway"]
    end
    DST["目標鏈 Base Sepolia"]
    SRC["來源鏈（Eth、Arb Sepolia）"]
    CIR["Circle CCTP"]
    UNI["Uniswap v3"]

    U -->|"瀏覽器操作"| FE
    FE -->|"Email 或錢包登入"| PRV
    FE -->|"查詢、簽發憑證"| GW
    FE -->|"SIWE、核准付款"| AS
    FE -->|"錢包送交易"| DST
    AG -->|"MCP 加 OAuth"| AS
    AG -->|"SDK 簽發憑證"| GW
    AG -->|"SDK 請求與憑證"| P
    AS -->|"代為呼叫"| P
    P -->|"用量回報"| GW
    P -->|"讀鏈、自行結算"| DST
    GW -->|"送交易、掃描事件"| DST
    GW -->|"監看燒毀事件"| SRC
    GW -->|"取得證明"| CIR
    SRC -->|"燒毀訊息"| CIR
    DST & SRC -->|"Zap 換幣"| UNI
```

- 鏈下服務：Gateway 簽發憑證、批次結算並同步鏈上事件；代理服務是代管的 MCP server，擁有者在前端主控台核准付款；前端主控台是 Next.js 網站。
- 代理服務與供應商都不經過 Gateway 傳輸服務內容：代理服務或 SDK 直接呼叫供應商，Gateway 只在簽發憑證與用量回報時出現。代理服務也會讀取 Gateway 的餘額與供應商清單，圖中省略。
- 鏈上：資金與結算在目標鏈的 Vault；跨鏈入金從來源鏈（Ethereum Sepolia、Arbitrum Sepolia）以 CCTP 燒毀，由 Circle 出證明、目標鏈入帳。Zap 在各鏈的合約內經 Uniswap v3 換成 USDC，再入金或燒毀。
- Privy 負責登入與錢包連線；Email 登入的使用者由 Privy 建立嵌入式錢包。

## 部署與信任假設

- 目標鏈限定 L2。目前的測試網是 Base Sepolia（`chainId=84532`），位址與部署區塊見 `foundry/deployments/84532.json`。
- 跨鏈入金的來源鏈是 Ethereum Sepolia 與 Arbitrum Sepolia（Circle CCTP V2）。
- 合約變更以重新部署處理。程式中的合約若比 manifest 記錄的部署新，要重新部署後才會生效。目前測試網的核心部署區塊是 66977712，前次部署的 manifest 封存在 `foundry/deployments/archive/`。
- 可升級合約（Vault、Registry、Dispute、ExitManager、Solver）的 owner 是同一個 EOA，沒有 timelock 或多簽。

細節見 [foundry/README.md](foundry/README.md)。

## 目錄

| 目錄 | 內容 | 核心文件 |
|---|---|---|
| `foundry/` | Solidity 合約：Vault、Registry、Dispute、ExitManager、Solver、DepositRouter、SourceRouter | [foundry/README.md](foundry/README.md) |
| `Backend/` | Gateway API、Indexer、背景 workers；`sdk/` 供應商與代理端參考實作；`examples/` 示範程式；`agent-service/` 代管的 Claude 代理服務；`experiments/` 評估實驗；`interop/` 與官方 x402 SDK 的互通驗證 | [Backend/README.md](Backend/README.md) |
| `frontend/` | Next.js 前端，包含官網與主控台 | [frontend/README.md](frontend/README.md) |
| `ops/windows/` | 測試網服務在 Windows 上常駐的安裝與維運腳本 | [ops/windows/README.md](ops/windows/README.md) |

協議規則以 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) 為準，涵蓋時間窗、簽名、帳本、狀態轉移、爭議、Exit、跨鏈、Gasless、Zap、支出委託與 x402 scheme。
Gateway 的 HTTP 介面見 [Gateway_interface.yaml](Backend/docs/Gateway_interface.yaml)。

## 快速開始

clone 時要帶 `--recurse-submodules`。OpenZeppelin 以 git submodule 收錄，已經 clone 的話，執行 `git submodule update --init --recursive`。後端與代理服務需要 Node.js 22 以上，合約需要 [Foundry](https://book.getfoundry.sh/)。

| 範圍 | 指令 |
|---|---|
| 合約 | `cd foundry && forge build && forge test` |
| 後端 | `cd Backend && npm ci && npm test`<br>整合測試需要 Docker 與 foundry：`npm run test:env:up && npm run test:int` |
| Claude 代理服務 | `cd Backend/agent-service && npm ci && npm test` |
| 前端 | `cd frontend && npm ci && npm test && npm run build` |
