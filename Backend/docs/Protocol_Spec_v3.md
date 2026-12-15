# X402 協議規格 v3

本文件定義 Settle402 的時間窗、簽名、帳本、狀態轉移、跨鏈入金、Gasless、Zap、會話協議與 x402 互通規則，內容以目前的程式碼為準：

- 合約：`foundry/src/`（`Vault`、`Registry`、`Dispute`、`ExitManager`、`Solver`、`DepositRouter`、`SourceRouter`、`lib/X402Types.sol`）。
- Gateway（後端）：`Backend/src/`（`core/eip712.js`、`core/config.js`、`api/services/`、`workers/`、`indexer/`、`gasless/`、`x402/`、`zap/`、`crosschain/`）。
- 參考實作：`Backend/sdk/`（`common/`、`provider/`、`agent/`，只依賴 ethers 與 Node 內建模組，不引用 `Backend/src/`）、`Backend/agent-service/`。

HTTP 端點與資料格式見 [Gateway_interface.yaml](./Gateway_interface.yaml)。文件結構：§0 是概覽（文件狀態、摘要、威脅模型、治理、費用、限制）；§1～§18 是規則與本實作的設計；附錄 A～D 是線上格式、各角色的必要檢查與金鑰失效處置、錯誤碼與合約事件總表，以及版本說明。文件描述的是程式實際的行為與目前的信任假設，不代表任何「免信任」的宣稱：每個角色的權限、治理權限與外部依賴都在對應章節如實陳述。

## 0. 概覽

本章給第一次接觸本協議的讀者、評審與整合者：先看文件狀態與摘要，再依閱讀路徑進入後面的規則。本章的數字與規則都取自後面的章節與原始碼，兩者不一致時以後面的章節與原始碼為準。

### 0.1 文件狀態

| 項目 | 現況 |
|---|---|
| 文件範圍 | 描述 `foundry/src/` 的合約、`Backend/src/` 的 Gateway、`Backend/sdk/` 與 `Backend/agent-service/` 的參考實作，**以原始碼為準**；與程式不一致時以程式為準。內容是實際行為與目前的信任假設，不是「免信任」的宣稱 |
| 部署 | 只有測試網：Base Sepolia（`chainId` 84532，`eip155:84532`）；跨鏈入金來源鏈為 Ethereum Sepolia 與 Arbitrum Sepolia。沒有主網部署 |
| 目前的核心部署 | 區塊 66977712（Vault、Registry、Dispute、ExitManager），位址與參數見 `foundry/deployments/84532*.json`；manifest 的 `abiVersion` 與目前程式相符（含支出委託）。參數與前次部署相同：`minStake` 10 USDC、`evidencePeriod` 1 天、`challengePeriod` 12 小時、`settlementFeeBps` 0、Solver 費率 10／20 bps。前次部署（區塊 60264519）的 manifest 封存在 `foundry/deployments/archive/` |
| 治理 | 五個可升級合約的 owner 是同一個 EOA，沒有 timelock、多簽或升級延遲（§0.7） |

驗證範圍（區分「做過什麼」與「沒做什麼」）：

| 層 | 已有的驗證 | 範圍外或限制 |
|---|---|---|
| 合約 | `forge test`：單元、fuzz（Dispute、ExitManager、Mandate、Solver、DepositRouter 等）、invariant（Vault 償付、Solver 流動性、委託額度）、與後端交叉比對的 EIP-712 digest 向量；UUPS storage layout 快照檢查；fork 測試（只有設定 `FORK_*_RPC` 才執行，否則略過） | storage layout 檢查是升級安全的必要條件而非充分條件 |
| Gateway 與 SDK | `npm test`（單元、ABI 與 OpenAPI 一致性檢查）；`npm run test:int` 整合測試（需 Docker 與 foundry；含回應遺失、RPC 中斷、重組、非自動出塊的故障注入）；EIP-712 與證據包的跨語言向量 | mock 與整合測試通過不等於測試網或主網行為 |
| 測試網驗收 | `Backend/test/testnet/` 的 t01～t07 驗收腳本與證據檔（核心、跨鏈、時間窗、Gasless、Zap、代理、x402 互通） | repo 內的驗收證據記錄的是**前一次部署**（區塊 60264519，Vault `0x831B…`，manifest 已封存）及更早的部署；repo 中還沒有區塊 66977712 這次部署的驗收證據 |
| 長時間運轉 | 2026-11-18 起持續運轉（到 2026-12-15 的快照為 611.53 小時）。區塊 66977712 的部署上 274.66 小時：1,645 輪代理呼叫、276 筆 Gasless 入金、95 筆跨鏈入金、47 筆代送出金，失敗共 2 次；548 次三方對帳與鏈上無差異，Redis 有 2 次差異並在下一次對帳消失。2026-11-20～12-01 有一次約 10.5 天的停擺（資料庫埠落在臨時埠範圍造成的自我連線）。較早的 2026-10-06 運轉為 14.25 小時，含中斷後復原與供應商自行結算 | 流量很低，驗證的是連續運轉的正確性，不是負載能力；單機部署；監測只寫紀錄檔，停擺沒有主動通知 |
| 威脅對照 | 21 項威脅對應 45 個測試引用（`exp5-security.js` 確認引用的測試都存在） | 只證明「威脅有對應的測試」，不記錄測試是否通過，也不代表沒有其他弱點 |
| 評估實驗 | 見 [評估實驗](../experiments/README.md)（EXP-1～EXP-5） | 沒有主網費用量測、沒有多機擴展實驗、沒有出塊抖動與 RPC 失敗注入下的延遲分佈、不含前端 |

**實驗數據對應的部署版本**：[評估實驗](../experiments/README.md)的測試網數字對應 Base Sepolia 區塊 47719129 的部署；之後的合約變更與重新部署（含支出委託）**沒有重跑這些量測**。2026-10-06 的長時間運轉紀錄屬於區塊 47719129 的部署；2026-11-18 起的運轉先在區塊 60264519、2026-12-03 起在區塊 66977712 的部署（見[評估實驗](../experiments/README.md)的「長時間運轉」）。本機實驗（anvil）不屬於任何測試網部署。三個部署區塊（47719129、60264519、66977712）是不同的部署，數字不可互相套用。

### 0.2 摘要

**解決什麼問題**：AI 代理與 API 服務之間的高頻、小額呼叫（例如推論），若每次呼叫都付一筆鏈上交易，延遲受出塊時間支配、成本高；若改用中心化預付點數，資金與帳本都在營運方手上。Settle402 的做法是把資金放在鏈上 Vault，每次呼叫不上鏈，之後批次逐筆結算，並讓使用者與供應商在 Gateway 不配合時仍有鏈上取回資金的路徑。協議只處理授權、付款、結算、爭議與取回，不傳輸服務內容。

**核心機制**（細節見 §3、§5、§8、§9）：

1. **預存**：使用者把 USDC 存入鏈上 Vault（入金；也可跨鏈入金、Gasless 入金或以 Zap 把其他代幣換成 USDC 後入金）。
2. **圈存**：使用者簽一份圈存授權（上限、供應商、有效期），Gateway 在鏈下帳本保留這筆額度並附署，兩個簽名構成供應商不需要 Gateway 在線即可驗證的支付憑證（簽名在本機還原，附署者與結算狀態讀鏈確認）。
3. **回報**：供應商驗證憑證、提供服務，到期前簽用量回報；未用完的圈存釋放，回報 0 元則不上鏈。
4. **批次逐筆上鏈**：Gateway 每小時把回報以有界批次送上 Vault；每張憑證以 `macaroonId` 在鏈上只結算一次，每筆仍需使用者、Gateway 附署與供應商三方簽名。
5. **Exit 與自行結算**：Gateway 停機或不配合時，供應商可憑自存證據自行送鏈（持有結算附署者在階段一即可；沒有結算附署者要等階段二，也就是 `E + 2 小時` 之後），使用者可發起 Exit 取回餘額；結算後 72 小時內使用者可對該筆開爭議。

**給誰用**：付款人（AI 代理或其擁有者；代理可持有自己的金鑰，也可由擁有者簽一份支出委託讓代理在額度內自主付款）；API 服務供應商（質押 USDC 註冊，無人工審核）；選擇性的參與者是白名單 Solver（跨鏈入金墊付）與 Gateway 營運者。

**主要性質**：取得憑證後的每次呼叫不需要鏈上交易（Base Sepolia 量測中位數 15.2 ms，n = 30）；一張憑證涵蓋足夠多次呼叫時，每次呼叫的鏈上成本才低於逐筆轉帳（§0.5）；資金在鏈上、結算逐筆去重、有鏈上退路；**代價是治理目前集中在單一 EOA，且協議看不到服務內容，爭議判定受證據限制**。

**圖：正常路徑的資金與簽名流向。** 這張圖回答：一筆付款從入金到出金，資金與簽名各走哪裡。實線是資金（記帳）的移動，虛線是簽名與資料；編號對應下表。

```mermaid
flowchart TB
    U["使用者或 AI 代理"]
    G["Gateway"]
    P["供應商"]
    subgraph V["Vault（鏈上）"]
        UB["使用者餘額"]
        PB["供應商餘額"]
        TR["國庫"]
    end

    U -->|"1 入金 USDC"| UB
    U -.->|"2 簽圈存授權"| G
    G -.->|"3 圈存附署"| U
    U -.->|"4 憑證與請求"| P
    P -.->|"回應與票根"| U
    P -.->|"5 簽用量回報"| G
    G -->|"6 每小時批次結算"| V
    UB -->|"7 結算：扣 X"| PB
    PB -->|"結算費"| TR
    PB -->|"8 供應商出金"| P
    UB -->|"出金或 Exit"| U
```

| 編號 | 說明 |
|---|---|
| 1 | 使用者把 USDC 存入 Vault。同鏈入金沒有協議費；跨鏈、Gasless 與 Zap 的費用見 §0.8 |
| 2、3 | 使用者簽圈存授權；Gateway 在鏈下帳本保留額度並附署，兩個簽名構成支付憑證 |
| 4 | 使用者把憑證與請求交給供應商，供應商回應並附票根 |
| 5 | 供應商到期前簽用量回報交給 Gateway |
| 6 | Gateway 每小時把回報以 `postSettlement` 分批送上 Vault |
| 7 | 結算：使用者餘額減 X，供應商餘額加 `X − 結算費` |
| 結算費 | `X × settlementFeeBps`，預設 0，進國庫（Vault 內帳） |
| 8 | 供應商出金：Gateway 簽 `WithdrawProof` 並免費代送（§13.3）。使用者的一般出金同理（可自行送出，或由 Gateway 代送）；Exit 不需要 Gateway，見 §3 |

入金、結算與出金的鏈上動作都發生在 Vault，Vault 是唯一持有 USDC 的合約；Gateway 不持有使用者資金，只持有附署與出金簽署金鑰。各流程的費用、上限與 Gateway 補貼見 §0.8。Exit、爭議、跨鏈入金、國庫與質押的資金流向見 §1.3。

### 0.3 閱讀路徑

| 讀者 | 建議順序 |
|---|---|
| 第一次接觸、評審、決策者 | §0 → §1 角色 → §3 時間線 → §11 推演檢查 |
| 供應商整合者 | §0.6 → §1 → §3 → §4 → §18.1 → §15 → §9 → 附錄 A、B |
| 代理端／錢包整合者 | §4 → §8.1 → §5.1（委託模式）→ §15 → §18 → 附錄 A、B |
| 第三方驗證者（facilitator） | §4 → §5 → §18.1 C、D → §18.3 → 附錄 B、C |
| 合約審查者 | §1 → §2 → §3 → §5 → §5.1 → §6 → §12、§13、§14 的合約部分 |
| Gateway 營運者 | §7 → §8 → §9 → §10 → §17 → 附錄 C |

各章的架構圖與情境表：§1（元件、合約角色、資金流、USDC 離開 Vault 的路徑）、§0.10.1（Gateway 停機）、§7.1（鏈上到鏈下的同步）、§9.1（簽名與證據）、§17.6（結果未知與重組）、附錄 B.6（金鑰失效處置）、附錄 C.5 與 C.6（合約事件與錯誤）。

§7 起的 Gateway 帳本、Indexer、交易重送等章節（§7～§10、§17）是本實作的設計，不是其他實作必須遵守的協議規則；協議規則集中在 §1～§6、§12～§16 的合約部分、§18 與附錄 A。

### 0.4 名詞與命名

| 名詞 | 意思 |
|---|---|
| 憑證（macaroon） | 使用者簽的 `LockAuthorization` 加上 Gateway 的圈存附署，供應商不需要 Gateway 在線即可驗證（簽名在本機還原，附署者與結算狀態讀鏈確認）。名稱沿用早期的 HMAC macaroon 設計，現在是 EIP-712 簽名，不是 HMAC macaroon |
| `macaroonId` | 憑證的鏈上 ID（bytes32）。Gateway 簽發的憑證由 UUID 推導（§4）；鏈上以它逐筆記錄結算，同一 ID 只結算一次 |
| 圈存 | 簽發憑證時，Gateway 在鏈下帳本把使用者的 `maxCap` 從可用餘額轉為保留（`AVAILABLE` → `LOCKED`，§7），讓誠實的 Gateway 不會把同一筆錢同時許給兩個供應商。**圈存只存在 Gateway 的鏈下帳本，鏈上沒有鎖定**：Vault 不知道有哪些圈存，結算時才檢查付款人的鏈上餘額，不足時該筆以 `INSUFFICIENT_BALANCE` 失敗（§0.6「不在保證範圍」） |
| 圈存附署／結算附署 | Gateway 附署金鑰的兩種簽名：圈存附署證明鏈下已保留資金（簽發時）；結算附署確認回報的金額（階段一結算時需要，§5） |
| `E`、`settleDeadline` | `E` 是憑證的 `expiresAt`；`settleDeadline = E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`（E + 4 小時），之後不能再結算（§3） |
| `REPORT_GRACE`（回報期限） | `E` 之後 Gateway 仍接受 `UsageReport` 的時間，預設 15 分鐘；Gateway 設定 `REPORT_GRACE_SECONDS`，不是鏈上參數（§3、§8.2） |
| `SETTLEMENT_GRACE`（結算寬限期） | `E` 之後的 2 小時，Vault 常數。這段期間是階段一：鏈上結算必須附 Gateway 的結算附署（§3、§5）。它與 `REPORT_GRACE` 是兩件事，本文件不單獨使用「寬限期」一詞 |
| 階段一／階段二 | 階段一：`now ≤ E + SETTLEMENT_GRACE`（`E + 2 小時`），鏈上結算需要結算附署。階段二：之後到 `settleDeadline`（再 `SELF_SETTLE_WINDOW` 2 小時），供應商可不經 Gateway 自行送鏈，不需結算附署（§3、§5） |
| `SELF_SETTLE_WINDOW`（自行結算窗口） | 階段二的 2 小時：`E + SETTLEMENT_GRACE` 之後到 `settleDeadline`，供應商可不經 Gateway、不需結算附署自行送鏈（§3、§5） |
| 回報 | 供應商簽 `UsageReport` 把實際金額交給 Gateway（§8.2），之後由 Gateway 批次送鏈 |
| Exit | 使用者不經 Gateway、直接向 `ExitManager` 取回餘額的退出程序；`claimableAt` 前 Gateway 可提出挑戰保留尚未結算的債務（§3） |
| finality 區塊 | Indexer 採信的區塊高度，預設 L2 的 `safe` 區塊（§10）；鏈上事件到了這個高度才改變鏈下帳本 |
| 鏡像 | Indexer 依鏈上事件寫入 PostgreSQL 的鏈上狀態副本（例如供應商、爭議、Exit、委託），只供讀取與判斷，不改變資金 |
| hold、死信 | 對帳發現帳本高於鏈上時停止該帳戶簽發與出金的暫停紀錄；Indexer 無法處理的事件，存在時相關帳戶停止資金操作（§10） |
| `opKey` | 每個鏈下資金效果的唯一鍵，同一鍵只套用一次（§7） |
| 國庫 | Vault 內的 treasury 餘額，收結算費、跨鏈平台費與罰沒款，由 owner 以 `withdrawTreasury` 領取 |
| Solver | 跨鏈入金時先以自己的流動性墊付給使用者、之後由 CCTP 鑄出的 USDC 報銷的參與者（§12） |
| 支出委託、委派金鑰 | 擁有者簽一份有額度與期限的 `SpendingMandate`，授權代理持有的委派金鑰代簽憑證（§5.1） |
| 會話金鑰、Voucher、Receipt | 會話協議中代理逐次簽的付款單與供應商回簽的票根，只在鏈下驗證，作為爭議證據（§15） |
| 代送者 | 替使用者付 gas 送出已簽名交易的帳戶，沒有鏈上特權（§13） |
| `MAX_MACAROON_TTL` 與 `MACAROON_MAX_TTL` | 前者是 Vault 常數（3600 秒），只用在兩處：委託憑證的期限界線（§5.1）與 ExitManager 的 Exit 窗口（`claimableAt`，§3）。**Vault 對一般憑證的 `expiresAt` 不檢查這個上限**，所以鏈上沒有「憑證期限不得超過 1 小時」的強制。後者是 Gateway 設定（預設 3600，不得大於前者，啟動時核對）：Gateway 簽發與 `/x402/verify` 以它限制憑證期限；供應商 SDK 另以 `maxCredentialTtlSeconds`（預設 3600）檢查（`ttl_too_long`）。委託憑證另有 `MACAROON_DELEGATED_MAX_TTL`（預設 900 秒） |

命名：`X402` 是 EIP-712 domain 名稱與本專案的原始名稱；`x402` 是以 HTTP 402 傳遞付款的公開標準（§18）；Settle402 是產品名稱；`settle402-batch` 是本協議在 x402 中的 scheme 名稱。

### 0.5 與其他方案比較

下表只寫本文件與[評估實驗](../experiments/README.md)有依據的事實；「規格未述」表示本文件沒有資料，不代表沒有。延遲與 gas 數字都是測試網或本機的量測（樣本數與條件見實驗文件），不是服務水準。

| 面向 | `settle402-batch`（本專案） | `exact`（x402 標準，本專案 Gateway 可作 facilitator） | 官方 `batch-settlement`（§18.1 E） | 逐筆鏈上轉帳（EXP-1 模式 A） | 傳統預付點數／中心化計費 |
|---|---|---|---|---|---|
| 每次呼叫延遲 | 取得憑證後：Base Sepolia 中位數 15.2 ms（p95 21.0 ms，n = 30）；本機單向網路延遲 80 ms 時 185.7 ms。取得憑證的第一次呼叫：測試網 570 ms（n = 5），不含入金等待 | 本專案未以 `exact` 路徑量測。結構上服務成功後才 `settle`，`settle` 成功才送出回應，最多等 20 秒（§18.2） | 規格未述 | Base Sepolia 中位數 1,240 ms（n = 30）；本機出塊 2 秒約 1.1 秒，出塊 12 秒約 6.0 秒 | 本專案未量測 |
| 鏈上成本 | 每張憑證的結算 86,212（批次 50、同一對帳戶）～172,636 gas（批次 1、同一對帳戶），依批次大小與帳戶是否相同，見下表；入金 121,847、出金 108,512 gas 另計 | 每次呼叫一筆 `transferWithAuthorization`，85,720 gas（EXP-3 實測）；gas 由 Gateway 負擔 | 規格未述 | `transfer` 62,159 gas；`transferWithAuthorization` 85,720 gas | 無鏈上成本（一般概念，非本專案量測） |
| 損益平衡 | 見下表：一張憑證涵蓋 k ≥ 1.40～2.78 次呼叫才比直接轉帳（62,159 gas）省；k ≥ 14.0～27.8 才省 90%（k 範圍以表列批次 1、10、100 計，不含上列的批次 50）；只涵蓋 1～2 次時更貴 | 不適用（每次呼叫一筆交易） | 規格未述 | 基準 | 不適用 |
| 資金是否預存 | 是，先入鏈上 Vault，圈存在鏈下 | 否，從付款人錢包直接轉給收款方 | 規格只寫「逐通道的單向支付通道」，未述資金配置 | 否 | 是，預付給營運方（一般概念） |
| 對多個供應商的資本效率 | 同一份 Vault 餘額可對任何已註冊供應商簽圈存；圈存額度在憑證有效期間（最長 1 小時，另加結算期限內未回報者）不可動用 | 錢包餘額可付任何收款方，不占用額度 | 規格未述 | 同 `exact` | 規格未述 |
| 爭議保障 | 有：結算後 72 小時內可對該筆開爭議，質押與供應商餘額賠付；但仲裁者是 owner，且協議看不到服務內容（§6） | 無（§18.2：沒有 Exit 與爭議保障） | 規格未述 | 本專案無 | 規格未述 |
| Gateway 停機時的退路 | 供應商憑自存證據自行送鏈（有結算附署者階段一即可，沒有者要在 `E + 2 小時` 之後，§0.10.1）；使用者 Exit（測試網約 13 小時後可領）；Gateway 簽出金 proof 的路徑停止，改走 Exit | facilitator 停止；款項不經 Vault。由誰送出已簽授權，規格未述（授權在鏈上只能用一次） | 規格未述 | 不依賴 Gateway | 取決於營運方 |
| 信任前提 | Gateway 附署代表額度已保留；owner 單一 EOA 且無 timelock；仲裁者等於 owner；Circle（跨鏈入金）；USDC 發行商 | Gateway 代送者（無 Vault 角色，不能改簽名內的欄位）；USDC 發行商 | 規格未述 | 鏈與 USDC 發行商 | 營運方（一般概念） |

**EXP-3：一張憑證涵蓋 k 次呼叫時的損益**（以逐筆 USDC `transfer` 62,159 gas 為基準；每張憑證的 gas 取自 forge 量測，批次大小為一筆交易內的憑證數）：

| 情境 | 批次大小 | 每張憑證的 gas | 損益平衡的 k | 節省 90% 所需的 k |
|---|---|---|---|---|
| 同一對帳戶 | 1／10／100 | 172,636／92,068／86,984 | 2.78／1.48／1.40 | 27.8／14.8／14.0 |
| 各不相同的帳戶 | 1／10／100 | 167,712／135,360／135,430 | 2.70／2.18／2.18 | 27.0／21.8／21.8 |

**批次 50 比批次 100 低的說明**：上方的成本區間與 §0.8 的表用到批次 50 的數字（同一對帳戶 86,212、各不相同的帳戶 133,937），表中沒有列，它們比批次 100 的 86,984／135,430 低。兩者出自同一組 forge 量測（`foundry/test/GasBenchmark.t.sol`：每個批次大小各是一筆獨立交易，量測前儲存槽先設為冷；原始數字在 `Backend/experiments/data/exp3-gas-batch.csv`），不是不同的量測設定。差異在執行 gas（同一對帳戶：批次 50 每張約 76,750、批次 100 約 77,732），calldata 部分相同（每張約 9,040 gas）；資料沒有記錄原因，本文件不推測。每張憑證的 gas 最低點落在批次 20～50（批次 20 為 87,909），之後略升；各不相同的帳戶也是同樣的趨勢。

**以 `exact` 為基準**：`exact` 每次呼叫一筆 `transferWithAuthorization`，85,720 gas（EXP-3 實測，三筆樣本 85,720～85,740，取第一筆；gas 由 Gateway 付）。算法與上表相同、k 的定義也相同（一張憑證涵蓋的呼叫次數），只把基準由 62,159 換成 85,720：損益平衡的 k ＝ 每張憑證 gas ÷ 85,720；節省 90% 所需的 k ＝ 每張憑證 gas ÷（0.1 × 85,720）。

| 情境 | 批次大小 | 每張憑證的 gas | 損益平衡的 k | 節省 90% 所需的 k |
|---|---|---|---|---|
| 同一對帳戶 | 1／10／100 | 172,636／92,068／86,984 | 2.01／1.07／1.01 | 20.1／10.7／10.1 |
| 各不相同的帳戶 | 1／10／100 | 167,712／135,360／135,430 | 1.96／1.58／1.58 | 19.6／15.8／15.8 |

兩個基準的數字量測方法不同（每張憑證的 gas 是 forge 量測；62,159 與 85,720 是 Base Sepolia 實際交易的收據），而且只比 gas：`exact` 的款項不經 Vault，沒有 Exit 與爭議保障（§18.2），兩者功能不對等。

「節省 90% 以上」只在每次 API 呼叫的邊際成本上成立，條件是一張憑證涵蓋約 14～28 次以上的呼叫；入金與出金的 gas 另計，與呼叫次數無關。測試網實付費用（3 張憑證一批）的結果一致（損益平衡 k 約 2.1，節省 90% 需 k 約 21）。**沒有主網費用量測**：測試網的 gas 價格與 L1 資料費不代表主網。直連時 Gateway 的負擔與呼叫次數無關，但 k = 1 時簽發比驗證貴，直連反而較差（EXP-4）。

### 0.6 威脅模型與安全性質

本節集中列出攻擊者模型與可檢驗的安全性質；各機制的細節在引用的章節。表中的「最大損失」是合約或程式強制的上界，不含營運失誤；它們都建立在下列前提上：測試網的 owner 是單一 EOA、沒有 timelock（見 §1），Gateway 以單一營運者運作，RPC 與 Circle 屬外部依賴。本專案不宣稱「免信任」。

符號：`Σ maxCap(S)` 是集合 S 內各張憑證 `maxCap` 的加總。`E` 是憑證的 `expiresAt`（§3）。「Exit 最早可領時間」是 `requestedAt + MAX_MACAROON_TTL + challengePeriod`（§3；測試網 `challengePeriod` 為 12 小時，所以是 13 小時）。

#### 信任邊界與金鑰位置

下面的「攻擊者模型」逐列說明某把金鑰被入侵時的後果；讀者需要先知道**有哪些金鑰、各放在哪個元件、能簽什麼**，才看得懂那張表為什麼這樣分列。這一節只畫邊界與持有關係，攻擊細節見攻擊者模型。

**圖：金鑰在哪個元件。** 回答「每個角色持有哪把金鑰，哪些金鑰在同一個行程裡」。方框是持有金鑰的元件；虛線是「誰授權誰」，不是資金流。

```mermaid
flowchart TB
    subgraph U["使用者的錢包"]
        UK["使用者金鑰"]
    end
    subgraph AG["代理服務"]
        DK["委派金鑰"]
        SK["會話金鑰"]
    end
    subgraph GW["Gateway 行程"]
        AT["附署金鑰"]
        WD["出金簽署金鑰"]
        SN["送出者金鑰"]
        RL["代送者金鑰"]
        SV["Solver 金鑰"]
    end
    subgraph PV["供應商伺服器"]
        PK["供應商金鑰"]
        EK["E2EE 私鑰"]
    end
    subgraph GV["治理"]
        OW["owner 金鑰"]
    end

    UK -.->|"簽委託"| DK
    UK -.->|"簽會話授權"| SK
    OW -.->|"指派與更換"| AT
    OW -.->|"指派與更換"| WD
    OW -.->|"白名單"| SV
```

- 代理服務的圖示是代管模式：服務沒有使用者金鑰，只有委派金鑰與會話金鑰。無頭代理（`sdk/agent`）把使用者金鑰與會話金鑰放在同一個代理行程裡，沒有代理服務這一格（§0.11）。委託模式下 `SessionKey` 由委派金鑰簽（§5.1）。
- Gateway 的金鑰（含來源鏈代送者共六把）必須各自不同，啟動時檢查已設定者；代送者金鑰與來源鏈代送者、Solver 金鑰都是選填，代送者沒設定時沿用送出者金鑰。
- 測試網的部署把 Gateway 與代理服務裝在同一台機器（各自的行程與資料庫）；所以「Gateway 與代理服務同機被入侵」的情境需要一併看（攻擊者模型的委派金鑰列）。

**表：金鑰能簽什麼。** domain A 與 B 的定義見 §4。

| 金鑰 | 放在哪裡 | 簽的內容 | 簽不了的 |
|---|---|---|---|
| 使用者金鑰 | 使用者的錢包（前端主控台請錢包簽名；無頭代理時在代理行程） | `LockAuthorization`、`SessionKey`、`WithdrawRequest`、`AuthQuery`、`SpendingMandate`、`RevokeMandate`（domain A）；`AgentPolicy`（獨立 domain）；USDC 的 EIP-3009 授權；入金、Exit、爭議等交易 | — |
| 委派金鑰 | 代理服務：每份委託一把，信封加密存在代理服務的資料庫，主金鑰是本機檔案，沒有 KMS（§0.11）；`sdk/agent` 的 `delegate` 選項也可由呼叫端自持 | 登記時簽 `DelegateAcceptance`；委託額度內簽 `LockAuthorization` 與 `SessionKey`（domain A） | `WithdrawRequest`、EIP-3009、入金授權；超過委託的單張上限、總額與期限的憑證 |
| 會話金鑰 | 代理端：`sdk/agent` 放在行程記憶體；代理服務加密保存，期限到就銷毀 | `Voucher`（domain A） | 其他一切 |
| 供應商金鑰 | 供應商伺服器（`sdk/provider` 的 `wallet`，簽名不需要連 RPC） | `UsageReport`、`Receipt`、`ProviderProfile`（domain A）；註冊、質押、解除質押與自行結算的交易（付 gas 的帳戶可以是別的帳戶） | 超過 `maxCap` 的收款：鏈上不接受 |
| 供應商的 E2EE 私鑰 | 供應商伺服器 | 不簽名；解密使用者的請求（§16） | — |
| 附署金鑰（`ATTESTATION_SIGNER_KEY`） | Gateway 行程 | 圈存附署（對 `LockAuthorization` 的 digest）與結算附署（`SettlementAttestation`），domain A | 單獨扣款：結算仍需使用者與供應商的簽名 |
| 出金簽署金鑰（`WITHDRAW_SIGNER_KEY`） | Gateway 行程 | `WithdrawProof`，domain B（Vault 自己的 domain） | 把餘額轉給帳戶以外的地址；代送出金另需帳戶本人的 `WithdrawRequest` |
| 送出者金鑰（`SETTLEMENT_POSTER_KEY`） | Gateway 行程 | 只簽交易：`postSettlement`、Exit 挑戰、`Solver.settle`（跨鏈入帳，由 `cctpRelayer` 送出）；沒有鏈上特權 | 任何 EIP-712 業務簽名 |
| 代送者金鑰（`GASLESS_RELAYER_KEY`，選填）與來源鏈代送者（`GASLESS_SOURCE_RELAYER_KEY`，選填） | Gateway 行程 | 只簽交易：Gasless 入金與跨鏈燒毀、代送出金、`exact` 的 `transferWithAuthorization`、委託登記與撤銷；沒有鏈上特權 | 更改金額、受益人或手續費（都在使用者簽名內） |
| Solver 金鑰（`SOLVER_KEY`，選填） | Gateway 的 `solverBot` | 只簽交易：`Solver.fulfillIntent`（墊付）；動用的是 Solver 自己的流動性。`settle` 由送出者金鑰送（§12.2 的轉送者） | 動用 Vault 餘額（對 Vault 沒有任何角色） |
| owner 金鑰 | 部署者的 EOA（測試網五個可升級合約同一個；金鑰存放位置不在 repo 內） | 升級、Vault 角色指派、更換附署者與出金簽署者、暫停、仲裁、領取國庫（§0.7） | `pause()` 不能阻擋逐筆結算與 Exit |

#### 攻擊者模型

| 攻擊者 | 能做什麼 | 不能做什麼 | 受影響的一方與最大損失 | 緩解與退路 | 章節 |
|---|---|---|---|---|---|
| Gateway 失聯（離線、被封鎖、停止服務） | 不簽發憑證與附署、不簽出金 proof、不代送交易、不挑戰、不更新帳本 | 動用已存入的資金；阻止 Exit；阻止供應商憑自存證據自行送鏈；阻止入金（`depositFor` 無須許可） | 使用者：資金停留到 Exit 完成（最早 13 小時，測試網）。供應商：已簽發的憑證須在 `E + 4 小時` 之前自行送鏈。有結算附署者取得後即可送（階段一合約沒有下限）；沒有結算附署者要在 `E + 2 小時` 之後（嚴格晚於）才能送，窗口只有到 `E + 4 小時` 的 2 小時；SDK 的 `autoSettle` 預設在 `E + 2 小時 + 60 秒` 才開始送。錯過窗口該憑證的應收款永久失去，損失以該憑證的回報金額（不超過 `maxCap`）為限 | 使用者 `requestExit`，Gateway 不必在線；供應商保存證據包並常駐自行結算（`autoSettle`）；出金改走 Exit | §3、§9、§13.6、§15 |
| Gateway 被入侵或作惡：**附署金鑰** | 對任意 `LockAuthorization` 簽圈存附署、對任意金額簽結算附署，不受鏈下帳本檢查約束（同一把金鑰簽兩種附署） | 單獨扣任何帳戶的款：每筆結算仍需使用者（或其登記的委派金鑰）對 `LockAuthorization` 的簽名與供應商對 `UsageReport` 的簽名；單獨出金 | 供應商：收到「附署了但餘額不足」的憑證，結算以 `INSUFFICIENT_BALANCE` 失敗，損失以它已接受而無法結算的憑證的 `Σ maxCap` 為上界。使用者：損失以其簽出的 `LockAuthorization` 的 `Σ maxCap` 為上界（簽名無法撤回） | owner 以 `setAttestationSigner` 換新金鑰、`revokeAttestationSigner` 撤銷舊金鑰；**撤銷會讓舊金鑰附署過的所有憑證（含誠實的）無法結算也無法挑戰**，須等它們都過 `settleDeadline`（§4）。供應商自保見下節 | §4、§5、§8.1 |
| Gateway 被入侵或作惡：**出金簽署金鑰** | 簽任何帳戶、任何金額的 `WithdrawProof`（不扣鏈下圈存） | 單獨使資金離開 Vault：直接出金只有帳戶本人能送；代送出金另需該帳戶 2 小時內、每份只能用一次的 `WithdrawRequest` 簽名；款項只付給帳戶本人；金額受鏈上可用餘額（扣除爭議保留額）與每日上限限制；不影響 Exit。例外（§13.5）：帳戶簽過的請求若改走直接出金，同一份簽名可在有效期內配新 proof 代送一次，造成第二筆同額出金，仍只付給帳戶本人 | 與該帳戶有未結清憑證的供應商：配合的帳戶可提走已被圈存的餘額，結算以 `INSUFFICIENT_BALANCE` 失敗；損失以該帳戶未結清憑證的 `Σ maxCap` 為上界。沒有第三方的資金被轉走 | owner `setWithdrawSigner` 換金鑰；換金鑰對誠實帳戶手上未用 proof 的影響與完整步驟見附錄 B.6 | §4、§7、§13.3、§13.5、§13.6 |
| Gateway 被入侵或作惡：**代送者金鑰**（`SETTLEMENT_POSTER_KEY`、`GASLESS_RELAYER_KEY`、來源鏈代送者）與 **Solver 金鑰** | 代送者：付 gas 送出已簽名的交易、拒送；收取使用者簽名指定的手續費。Solver 金鑰：動用該 Solver 存入的流動性 | 代送者：更改金額、受益人或手續費（都在簽名內）；持有任何 Vault 角色；`exact` 只能轉出付款人簽名授權的 USDC。Solver 金鑰：動用 Vault 餘額（對 Vault 沒有任何角色） | 代送者：金鑰內的原生代幣與已收手續費。Solver：該 Solver 自己的流動性（§12.2、§12.8）。延遲或拒送只造成延遲 | 使用者與供應商自行送交易；owner 以 `removeSolver` 停止新的墊付；金鑰必須各自不同（`config.validate`） | §9、§12、§13.4、§13.5 |
| Gateway 被入侵或作惡：**帳本與服務**（PostgreSQL、Indexer、API） | 改寫鏈下帳本，等同繞過簽發與出金時的帳本檢查；拒絕回報、拒絕附署、沿用舊證據 | 改變鏈上餘額或鏈上結算規則；偽造使用者或供應商的簽名 | 損失上界同上列兩把金鑰（Gateway 對外的效力只有附署與出金 proof）；使用者的鏈上餘額不受影響 | 對帳 worker 以鏈上餘額比對，「帳本高於鏈上」的帳戶停止簽發與出金（§10）；這只能事後偵測，**不能阻止**帳本被竄改後的簽發 | §7、§10 |
| 供應商惡意 | 回報高於實際用量的金額（不超過 `maxCap`）；收款後不提供服務；對同一憑證簽兩份不同金額（雙簽）；不回應爭議；解除質押（受 §6.5 條件限制）；拒收委託憑證 | 收超過 `maxCap` 或未經使用者簽名與附署的款；同一 `macaroonId` 結算兩次；在 `E + 4 小時` 後結算；動用他人餘額 | 使用者：每張憑證最多 `maxCap`（鏈上不驗 `Voucher`；使用者只能以爭議追回，判定受證據限制，§6、§15）。其他使用者：見共謀列 | 使用者以小額、短 TTL 的憑證與會話協議控制曝險；爭議窗口 72 小時、保證金 `max(0.1 USDC, 10%)`；雙簽可被任何人舉證，罰沒質押的 10%（受 `maxSlashBps` 限制）並補償使用者 | §6、§15 |
| 使用者惡意 | 簽發後立刻 Exit；惡意爭議；轉讓或洩漏憑證（持有者憑證）；反覆 `prepare`；取消已送件的 EIP-3009 授權使代送者的交易 revert | 以 Exit 或出金繞過已簽發的債務（Gateway 與供應商 SDK 把憑證期限限制在 `MAX_MACAROON_TTL` 內時，發起 Exit 前簽發的憑證，其 `settleDeadline` 早於 `claimableAt`；期限更長的憑證靠 `ExitManager.challenge` 保留）；以開爭議抽走圈存的擔保（保證金由錢包支付）；單方減少 Vault 餘額（除 Exit 與已簽名的結算外） | 供應商：被爭議的金額最長在 `evidencePeriod + 7 天` 內不可出金（保留額）；使用者的保證金至少 0.1 USDC。Gateway：代送交易的 gas（受名額與限流限制，§13.5）。誠實 Gateway 下供應商的應收款不因此減少 | 保證金、爭議窗口、每帳戶排隊上限與限流 | §3、§6.1、§13.5 |
| 使用者與供應商共謀（含分身掏空共用質押） | 分身付款人對自己的供應商做結算，以分身開爭議、供應商保持沉默，`autoResolve` 動用質押付給分身；被爭議前先出金，或以事先附署的圈存把保留額移走；以分身繞過 7 天解除質押冷卻 | 動用第三方使用者的 Vault 餘額；動用其他供應商的質押 | 同一供應商的其他使用者：其爭議所依賴的 Registry 質押，最大損失是該供應商的質押；分身結算本身的資金是共謀者自己的 | 只有 Gateway 的曝險上限（`質押 × PROVIDER_EXPOSURE_MULTIPLIER`）與鏈下監看；**沒有鏈上防護**（§6.3 已接受並揭露） | §6.3、§6.4 |
| owner 惡意（或 owner 金鑰外洩） | 見 §1 的 owner 列：UUPS 升級任一合約、指派 Vault 角色、更換出金簽署者與附署者、暫停、調整費率與期限、領取國庫、仲裁、管理 Solver、改 Registry 的 Vault 與 Dispute 位址 | 以 `pause()` 暫停逐筆結算或 Exit（`pause()` 不擋這兩條）。不經升級或角色指派，Vault 沒有 owner 可呼叫的使用者餘額提領函式（`withdrawTreasury` 只動國庫） | 全體：升級或角色指派可動用全部託管資金與質押；測試網「可即時取走資金」，屬已揭露的信任假設。較窄的動作各有範圍：`setDailyWithdrawLimit` 只擋出金（不擋 Exit）、`revokeAttestationSigner` 使舊附署的憑證無法結算、`setSettlementFeeBps` 最多 10% 的結算額入國庫 | 目前沒有 timelock 與多簽；若日後以 timelock 持有 owner，延遲至少應涵蓋 Exit 窗口加結算寬限期 `SETTLEMENT_GRACE`（尚未實作）；owner 失聯時資金與 Exit 不受影響，爭議仍可由 `autoResolve`／`resolveByTimeout` 結案（§6.2） | §1、§3、§6.2、§12.2 |
| RPC 說謊或落後 | **Gateway 的主要 RPC**：對不存在的入金簽發憑證、漏掉或延後事件。**供應商的 RPC**：回答錯的「附署者是否有效」「是否已結算」「是否有進行中的 Exit」。**代理端的 RPC**：回傳錯的 Registry 資料（端點、公鑰、收款人） | 改變鏈上狀態；偽造簽名 | Gateway 端：未備資憑證的 `Σ maxCap`（供應商承擔）。供應商端：它接受而無法結算的憑證的 `Σ maxCap`。代理端：每張憑證的 `maxCapPerSession`（預設 5 USDC）乘以被導向的憑證數 | 落後：Indexer 進度停滯或最近一輪出錯時 Gateway 停止簽發與出金，有死信缺口時對受影響帳戶停止（§10）；進度仍在更新、只是落後 `safe` 區塊時（`lagging`）不停止；Indexer 掃描每輪固定一個端點並檢查重組；讀不到鏈時供應商回 503、不接單（fail closed）。**沒有多節點交叉驗證**；節點宣稱有區塊卻回傳不完整 logs 是已揭露的殘餘風險（§10） | §10、§12.8、§15 |
| 委派金鑰被入侵（代理服務） | 在擁有者簽的 `SpendingMandate` 額度內簽 `LockAuthorization`（`user` 仍是擁有者）與 `SessionKey`；Gateway 與代理服務同機被入侵時，連附署一起簽 | 簽擁有者的 `WithdrawRequest`、EIP-3009、入金授權；發起 Exit；超過單張上限、總額與期限；持有 Vault 角色。Vault 結算不檢查供應商是否在 Registry 註冊，所以入侵者可把自己的地址當供應商 | 擁有者：所有有效委託的 `totalCap` 加總（合約強制，單一委託的 `mandateSpent ≤ totalCap`）；只有委派金鑰外洩而 Gateway 未被入侵時，另受政策的允許清單與每小時張數限制 | 擁有者以 `revokeMandate`／`revokeMandateFor` 撤銷（不需 Gateway）；撤銷後界線內（約 5 小時 10 分）的憑證仍可結算；政策允許清單改空白是第一道緊急停用（§5.1） | §5.1、§11 |
| 轉送者與中間人（截取 402 與憑證） | 重放持有者憑證；改動 402 的價格；看到請求與回應（未加密時） | 簽 `Voucher`（沒有會話金鑰）；讓使用者多付（改價後的 `Voucher` 被誠實供應商拒絕） | 使用者：浪費一次圈存；E2EE 只保護內容不保護後設資料（§16） | 會話協議；代理端每分鐘開新會話的上限（§15） | §15、§16 |

各金鑰失效後的偵測與止血步驟見附錄 B.6。

#### 安全性質

每條性質是一個可檢驗的陳述。「層級」說明性質由誰保證：**合約**（鏈上強制，與 Gateway 是否誠實無關）、**Gateway**（只在信任 Gateway 的前提下成立）、**SDK**（只在供應商或代理端正確使用參考實作時成立）。「驗證證據」是 repo 內的自動化測試（以 `…` 開頭者是測試函式名稱的後段，可在該檔案中搜尋）；寫「無自動化測試」者，本性質由程式碼保證但沒有專門的測試。

| 編號 | 性質 | 層級 | 前提 | 驗證證據 |
|---|---|---|---|---|
| S1 | 同一 `macaroonId` 在 Vault 最多結算一次：重送、不同金額、不同簽名、同批重複都以 `ALREADY_SETTLED` 略過，不再扣款 | 合約 | 無 | `foundry/test/Settlement.t.sol`：`…replaySameItem_noDoubleDebit`、`…differentAmountSameMacaroon_noSecondDebit`、`…duplicateWithinBatch` |
| S2 | 每筆成功的結算都有三份簽名：使用者（或其登記的委派金鑰）對 `LockAuthorization`、有效附署者對同一 digest 的圈存附署、供應商對 `UsageReport`；`0 < actualAmount ≤ maxCap`；階段一另需結算附署 | 合約 | 有效附署者集合只含 owner 加入的金鑰 | `Settlement.t.sol`：`…noUserSignature_rejected`、`…noLockAttestation_rejected`、`…wrongProviderSignature_rejected`、`…amountExceedsCap_rejected`、`…phaseOne_requiresSettlementAttestation` |
| S3 | 任一使用者經結算被扣的總額，不超過他簽署且經附署的 `LockAuthorization` 的 `maxCap` 加總；Gateway 的任何金鑰都不能把它變大 | 合約 | 同 S2 | `foundry/test/VaultInvariant.t.sol`：`invariant_userDebitBoundedByAuthorization` |
| S4 | 償付：Vault 持有的 USDC 等於各帳戶餘額、國庫與爭議保證金的總和（涵蓋入金、結算、出金、Exit、爭議、質押補償與罰沒）；Registry 持有的 USDC 等於各供應商的剩餘質押 | 合約 | `ROLE_CROSS_CHAIN` 未授予（持有者呼叫 `creditUser`／`creditTreasury` 會增加餘額而不轉入 USDC）；只有 USDC | `VaultInvariant.t.sol`：`invariant_solvency`、`invariant_registryStakeBacked`；`MandateInvariant.t.sol`：`…solvency`；`SolverInvariant.t.sol`：`invariant_vaultSolvency` |
| S5 | 時間窗：`now > E + 4 小時` 的憑證永遠不能結算；`now ≤ E + 2 小時` 需要有效的結算附署；之後不需要 | 合約 | 無 | `Settlement.t.sol`：`…settleDeadline_boundary`、`…phaseOne_providerCannotSubmitUnattestedAmount`、`…phaseTwo_providerSelfSettlesWithoutGateway` |
| S6 | 供應商離線收款：持有完整證據包（§9）的供應商，在 Gateway 全部停機時，可在 `E + 4 小時` 前自行送出結算並收款一次（沒有結算附署者須在 `E + 2 小時` 之後，見 §0.10.1） | 合約 | 付款人的鏈上餘額在送出當下不小於金額（鏈上沒有圈存，見「不在保證範圍」）；附署者仍在有效集合；供應商在窗口內送出 | `Settlement.t.sol`：`…phaseTwo_providerSelfSettlesWithoutGateway`、`test_insufficientBalance_canRetryAfterDeposit`；`Backend/test/integration/e11-provider-offline-settle.test.js`、`e12-provider-offline-batches.test.js` |
| S7 | Exit：誠實使用者在 Gateway 完全失聯時，於 Exit 最早可領時間之後可取回 `min(申報額, 可用餘額 − 有效挑戰額)`；發起前簽發、期限不超過 `MAX_MACAROON_TTL` 的憑證，在領取前必已結算或消滅，一次 Exit 即可領走扣除已結算債務後的全部申報額；期限更長的憑證，其債務由 `ExitManager.challenge` 保留 | 合約（Exit 與挑戰）；憑證期限上限由 Gateway 與 SDK 保證 | owner 未更換 `ROLE_EXIT` 持有者、未升級；使用者自付 gas；申報額不超過發起當下的可用餘額；作為被爭議的供應商時，爭議保留額不可領；**憑證期限不超過 `MAX_MACAROON_TTL`**：Vault 不檢查一般憑證的 `expiresAt`，這個上限來自 Gateway 的 `MACAROON_MAX_TTL` 與供應商 SDK 的 `ttl_too_long`，超過者只有被 `challenge` 才受保護，而 `challenge` 需要有人送出（Gateway 或任何人），所以鏈上兜底不是自動的 | `foundry/test/ExitManager.t.sol`：`test_gatewayDead_userRecoversFunds`、`…settleDeadlineAlwaysBeforeClaimable`、`…spendThenExit_settlementLandsBeforeClaimable`、`…challengePeriodMustExceedSettleSpan`、`testFuzz_exitPayoutBound`；`Backend/test/integration/e10-exit.test.js` |
| S8 | `pause()` 不阻擋逐筆結算、`requestExit`／`finalizeExit`、委託撤銷與 `depositFor`；只擋 `deposit`、四個出金函式與 `registerMandate` | 合約 | 無 | `Settlement.t.sol`：`…settlementWorksWhilePaused`；`ExitManager.t.sol`：`…pause_settlementAndExitBothWork_debtNotEscaped`；`Mandate.t.sol`：`test_pause_blocksRegister_notRevokeNorSettle`；`Vault.t.sol`：`test_pause_blocksDepositAndWithdraw` |
| S9 | 出金簽署金鑰與附署金鑰的持有者（不是 owner），無法在沒有帳戶本人簽名的情況下使任一帳戶的餘額轉給該帳戶以外的地址：出金只付帳戶本人；代送需帳戶近期的 `WithdrawRequest` 簽名且每份只能用一次（§13.5 的重複一次例外除外，款項仍付帳戶本人）；結算路徑見 S2、S3 | 合約 | owner 未改寫角色或升級 | `foundry/test/Vault.t.sol`：`test_userWithdraw_revert_proofBoundToAccount`、`test_withdrawFor_revert_withoutAccountConsent`、`…withdrawFor_revert_consentReused`、`test_userWithdrawFor_paysOnlyTheAccount`、`test_userWithdrawFor_revert_cannotRedirectOrChangeAmount`；`Backend/test/integration/e01-happy-path.test.js`（超額出金與他人簽名被拒）。「同一份同意可在直接出金後再代送一次」的例外：無自動化測試 |
| S10 | `ROLE_PAYMENT_GATEWAY` 與 `ROLE_CROSS_CHAIN` 部署時為零地址；Gateway 啟動時核對，否則拒絕啟動；周邊合約（`DepositRouter`、`SourceRouter`）與 `Solver` 對 Vault 沒有任何角色 | 合約與 Gateway | 啟動之後 owner 才授予的角色，Gateway 不會再察覺（只在啟動時核對） | `Vault.t.sol`：`test_frozenRoles_notGrantedByDefault`；`Backend/test/integration/rev01-hardening.test.js`（啟動核對）；`x03-gasless.test.js`（設定：Vault 沒有授予代付或跨鏈角色） |
| S11 | 雙簽可舉證：供應商對同一 `macaroonId` 簽兩份金額不同的 `UsageReport`，任何人可憑兩份簽名罰沒其質押的 10%（受 `maxSlashBps` 限制）並補償使用者差額；金額相同的重試不算衝突 | 合約 | 供應商仍已註冊（已解除質押者只記錄較低金額、不罰沒） | `foundry/test/Dispute.t.sol`：`…equivocation_slashAndCompensate`、`…sameAmountRetry_notEquivocation`、`…unregisteredSigner_recordedWithoutSlash`；`Backend/test/integration/e09-disputes-equivocation.test.js`（雙簽） |
| S12 | 每筆爭議在 `evidencePeriod + 7 天` 內可被結案：供應商沒有提交證據走 `autoResolve`（全額退款）；提交了證據而 owner 缺席走 `resolveByTimeout`（不退款、保證金退還）；任何人可呼叫 | 合約 | 有人（使用者即可）呼叫 | `Dispute.t.sol`：`test_autoResolve_fullRefund`、`…arbitratorAbsent_timeoutClosesWithoutRefund`；`e09-disputes-equivocation.test.js` |
| S13 | 使用者由爭議退款與雙簽補償取回的總額不超過該憑證的結算額 | 合約 | 無 | `Dispute.t.sol`：`testFuzz_disputeRefundPlusCompensationBounded` |
| S14 | 供應商不能在最後一筆結算後 72 小時內、有進行中爭議、或有延後中的雙簽質押補償時完成解除質押（`completeUnstake`）；`initiateUnstake` 不受這三項限制，只啟動冷卻並下架 | 合約 | 不涵蓋 §6.3 的分身路徑（見「不在保證範圍」） | `foundry/test/Registry.t.sol`：`…cannotUnstakeWhileDisputeWindowOpen`；`Dispute.t.sol`：`…pendingStakeCompensation_blocksUnstake` |
| S15 | 委託損失上界：對任一已登記的委託，`mandateSpent ≤ totalCap`，每張憑證 `maxCap ≤ maxPerLock`，期限落在委託界線內；撤銷後只有 `expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` 的憑證能結算。因此委派金鑰外洩的損失不超過擁有者所有有效委託的 `totalCap` 加總 | 合約 | 擁有者簽的委託；「所有委託加總」是各委託上界的相加 | `foundry/test/MandateInvariant.t.sol`：`…spentNeverExceedsTotalCap`、`…spentEqualsSuccessfulDelegatedSettlements`；`Mandate.t.sol`：`testFuzz_settle_neverExceedsTotalCap`、`testFuzz_settle_revokedBoundOracle`。跨多份委託的加總：無自動化測試 |
| S16 | 擁有者只靠 RPC 與自己的簽名即可撤銷委託，不需要 Gateway，也不受 `pause()` 影響 | 合約 | 擁有者能取得簽名工具；代送者付 gas | `Mandate.t.sol`：`test_revoke_onlyOwner_unregisteredOk_firstWriteOnly`、`test_revokeFor_signatureRules`；`Backend/test/integration/e15-mandate-sdk-script.test.js`（`revoke-mandate`） |
| S17 | Gasless 與 Zap 的周邊合約沒有 owner、沒有管理函式、不可升級；代送者不能更改金額、受益人或手續費；同一份授權只能使用一次；周邊合約不留資金 | 合約 | USDC 支援 EIP-3009；「沒有 owner、不可升級」由程式碼保證，沒有專門的測試 | `foundry/test/DepositRouter.t.sol`：`test_gaslessDeposit_revert_relayerRaisesFee`、`test_gaslessDeposit_revert_relayerChangesBeneficiary`、`test_gaslessDeposit_revert_replay`、`testFuzz_gaslessDeposit_conserves`；`SourceRouter.t.sol`：`test_gaslessBurn_revert_relayerChangesAnyTerm`、`test_gaslessBurn_revert_replay`；`x03-gasless.test.js`（結束時：周邊合約不留資金） |
| S18 | 跨鏈入金的受益人與金額只來自 Circle 已證明的訊息；Solver 的流動性不超過合約持有的 USDC；owner 的 `sweepUnaccounted` 不能動 Solver 的流動性 | 合約 | Circle 的 CCTP 合約與證明服務正確（外部依賴） | `foundry/test/SolverInvariant.t.sol`：`invariant_liquidityNeverExceedsHeldUSDC`；`SolverSecurity.t.sol`：`test_settle_revert_tamperedBeneficiary`、`test_settleCaller_cannotRedirectFunds`、`test_sweepUnaccounted_cannotTouchSolverLiquidity` |
| S19 | Gateway 簽發憑證前檢查：`AVAILABLE − disputeReserved ≥ maxCap`、供應商曝險上限、帳戶沒有進行中的 Exit、Indexer 運作中；並行簽發不超過餘額 | Gateway | Gateway 誠實且帳本與鏈上一致 | `Backend/test/integration/e03-idempotency-concurrency.test.js`（並行簽發超過餘額）；`e09-disputes-equivocation.test.js`（曝險上限）；`e10-exit.test.js`（Exit 進行中停止簽發）；`rev01-hardening.test.js`（Indexer 停滯時簽發與出金停止） |
| S20 | Gateway 簽出金 proof 前，把鏈上可用餘額扣除全部鏈下保留（`LOCKED + SPENT_UNPOSTED + WITHDRAW_PENDING`）後仍須足夠；鏈上讀不到即停止 | Gateway | 同 S19 | `Backend/test/integration/e05-withdraw-reclaim.test.js`（並行出金不超過可用餘額；RPC 不可用時不簽 proof） |
| S21 | 鏈下帳本的每個資金效果只有一個 `opKey`，重送、並行 worker、重組與 Redis 遺失都不造成重複入帳、扣款或退款；帳本與鏈上不一致時對該帳戶停止簽發與出金 | Gateway | PostgreSQL 完整 | `e03-idempotency-concurrency.test.js`、`e07-redis-loss-pg-restore.test.js`、`e08-reorg-finality.test.js`、`e13-risk-controls.test.js`（對帳 hold） |
| S22 | 供應商 SDK：同一張憑證最多簽一份 `UsageReport`；憑證 TTL 超過上限（預設 3600 秒加 300 秒時鐘誤差）一律拒收；設定 `exitManager` 時，付款帳戶有進行中的 Exit 即拒收 | SDK | 所有處理同一供應商地址的行程共用同一個持久 store；Exit 檢查需設定 `exitManager`（預設不檢查） | `Backend/test/unit/sdk.test.js`：「兩個行程共用同一個 store 時，同一張憑證只會有一份已簽的用量回報」、「預設拒絕期限超過 MAX_MACAROON_TTL 的憑證（ttl_too_long）」、「設定 exitManager 時，付款帳戶有進行中的 Exit 就拒絕（payer_exit_active）」 |

#### 不在保證範圍

下列事項常被誤認為協議保證；它們不是。

| 事項 | 實際情形 | 章節 |
|---|---|---|
| 供應商的應收款由鏈上保證 | Vault 沒有「圈存」概念，圈存只存在 Gateway 帳本；結算時付款人鏈上餘額不足就以 `INSUFFICIENT_BALANCE` 失敗，可重送到期限，之後債務消滅。保證來自 Gateway 的附署與 owner 對附署者的管理 | §3、§5、§7 |
| owner 不會取走資金或改寫規則 | 測試網是單一 EOA、無 timelock；升級與角色指派可動用全部資金 | §1 |
| 爭議的判定正確 | 協議看不到服務內容；證據是雜湊與簽名，判定者是 `Dispute` 的 owner | §6、§15 |
| 供應商的曝險上限 | `質押 × PROVIDER_EXPOSURE_MULTIPLIER` 是 Gateway 的鏈下風控，不是鏈上保證；質押是該供應商所有使用者共用的賠付池 | §6.3 |
| 委託額度涵蓋所有付款 | `totalCap` 只約束 `settle402-batch` 的 `LockAuthorization`；`exact` 的款項來自擁有者錢包，不受額度限制，也沒有 Exit 與爭議保障 | §5.1、§18.2 |
| 跨鏈入金完成 | 依賴 Circle 的 CCTP 合約與證明服務；Circle 停止服務時在途款項停住 | §12.8 |
| 公平交換 | 供應商收到 `Voucher` 後可以不提供服務；損失上限是一次呼叫的價格 | §15 |
| RPC 回答正確 | Gateway、供應商與代理端各信任自己的 RPC，沒有多節點交叉驗證 | §10 |

#### 資料可見範圍

本協議的攻擊者模型談的是「誰能花錢」，沒有談「誰能看到什麼」。Gateway 的讀取端點大多不需要簽名，任何人知道地址就能查出誰付款給哪個供應商、金額與狀態，連尚未上鏈的憑證也一樣；整合者與使用者應在使用前知道這點。可見範圍分五層：

1. **鏈上**：任何人可讀，包含交易的 calldata。
2. **Gateway 公開 API**：不需要簽名，只受來源 IP 與路徑地址的限流。
3. **Gateway 的 `AuthQuery` 簽名**：由帳戶持有人簽 `AuthQuery{account, macaroonId, timestamp}`（§4），時間窗 ±300 秒；只有憑證的使用者或供應商讀得到。
4. **代理服務（需登入）**：擁有者以 SIWE 登入取得 Bearer 工作階段（主控台），或以 OAuth 權杖連線的代理（MCP）。
5. **只在本機**：使用者的瀏覽器或供應商的 store，沒有送到任何伺服器。

| 資料 | 鏈上 | Gateway 公開 API | `AuthQuery` | 代理服務（需登入） | 只在本機 |
|---|---|---|---|---|---|
| 帳戶餘額 | 總額（`getUserBalance`），沒有分桶 | 是：`GET /user/{address}/balance`、`/provider/{address}/balance`，使用者端點含 `availableBalance` 與鏈下分桶 `lockedBalance`、`spentUnposted`、`withdrawPending`、`bondHeld`、`disputeReserved`；供應商端點含 `totalEarned`、`pendingBalance`、`availableBalance`、`disputeReserved`、`withdrawableBalance`、`withdrawPending` | 否 | 取自同一個公開端點（5 秒快取）；MCP `wallet_status` | 否 |
| 憑證列表（含尚未上鏈者） | 只有已結算的（`SettlementItemApplied`：憑證 ID、雙方、金額、手續費） | 是：`GET /user/{address}/macaroons`、`/provider/{address}/macaroons`、`GET /settlements/{id}`；內容為狀態、`onChainStatus`、雙方、上限、實際金額、期限，**不含簽名**；使用者端列表可用 `status` 篩選，包括 `PREPARED`、`CANCELLED` | 否 | 是：`GET /console/credentials`（擁有者經代理服務開的憑證）；MCP `list_sessions` 只回這個連線開的 | 否 |
| 結算證據（含簽名的證據包） | 結算後，四份簽名在 `postSettlement` 的 calldata；合約狀態裡沒有 | 否 | 是：`GET /macaroons/{id}/evidence`（該憑證的使用者或供應商）；`GET /provider/{address}/evidence`（只有該供應商本人，整批匯出） | 否（代理服務只有支付憑證，在代理證據包的 `credential`） | 供應商的 store 與匯出檔 |
| 用量回報（`UsageReport` 與簽名） | 金額在 `SettlementItemApplied`，簽名在 calldata | 金額與狀態（`actualAmount`）可見，簽名不可見 | 是：簽名與被拒的衝突回報（`GET /macaroons/{id}/evidence` 的 `reports`） | 否 | 供應商 store 的 `signedReport` |
| 供應商目錄與商家資料 | Registry 只有端點、E2EE 公鑰、質押、`openapiURI`；名稱、說明、參考單價不在鏈上 | 是：`GET /providers`、`/providers/{address}`、`/providers/{address}/profile`（含供應商簽名） | 否 | MCP `list_providers`、`get_provider` 讀 Gateway | 否 |
| 支出委託 | `MandateRegistered`、`MandateRevoked` 的全部欄位；兩份簽名在登記交易的 calldata | 是：`GET /mandates?owner=`、`GET /mandates/{mandateHash}`（含兩份簽名、已用額度與占用額度） | 否 | 是：`GET /console/mandates`；委派金鑰的私鑰以擁有者的資料金鑰加密存放，不離開服務 | 否 |
| 代理政策（`AgentPolicy`） | 否（合約不驗證，鏈上只有 `mandateHash`） | 是：`GET /policies/{mandateHash}` 回**整份**政策文件與簽名，包含 Gateway 不執行的 `agent` 區塊（`maxPricePerCall`、`maxCallsPerDay`、`exactHosts`、`threshold`） | 否 | 代理服務執行 `agent` 區塊；MCP `payment_settings` 回政策摘要 | 否 |
| 代理服務的付款請求（待簽請求） | 否 | 否 | 否 | 是：`/console/approvals`（擁有者）；MCP `approval_status`、`resume_payment` 只限提出請求的那個連線；**`owner_history`、`payment_settings` 讓同一擁有者的任一連線讀到所有連線最近 50 筆的請求與憑證、允許清單、委託額度與政策摘要** | 否 |
| 代理證據包（`Voucher`、`Receipt`、`SessionKey` 授權） | 否（只有爭議時出示的雜湊） | 否 | 否 | 是：`GET /console/credentials/{macaroonId}/evidence`（擁有者）；MCP `get_receipts` 只限開那張憑證的連線 | 前端 IndexedDB（登入並同步過）；匯出檔 |
| 會話金鑰私鑰 | 否 | 否 | 否 | 加密存放（`AgentSession.blobCipher`），金鑰到期銷毀 | 自架的代理端在記憶體 |
| 爭議與證據雜湊 | 事件（證據只有雜湊） | 是：`GET /disputes`、`/disputes/{id}`（含雙方提交的證據雜湊） | 否 | 否 | 證據原文只在當事人手上，鏈上只存雜湊 |
| 鏈上事件與交易紀錄 | 是（全部） | 是：`GET /user/{address}/transactions`、`/user/{address}/exit`（Indexer 鏡像）、`GET /settlement/txs`（Gateway 送出的結算交易） | 否 | 否 | 否 |

其他不需要簽名的 Gateway 讀取端點：`GET /meta`、`GET /health`、`/crosschain/*`、`/user/{address}/crosschain/deposits`、`/gasless/requests/{id}`、`/user/{address}/gasless/requests`、`/x402/supported`、`/zap/*`。營運端點 `/admin/*`（死信、指標、重試與對帳）需要 `X-Admin-Api-Key`，未設定金鑰時一律不可用。

要點與限制（如實）：

- 公開讀取是設計取捨，不是疏漏：路徑上的地址只是宣稱，不驗簽，所以**任何人都能查任一地址的餘額分桶、憑證清單與供應商對象**。簽名保護的只有含簽名的證據；隱私不是協議的目標，使用者不應期待付款對象與金額不被第三方看到。
- 簽名在結算上鏈後就**公開**（calldata），所以 `AuthQuery` 保護的是「上鏈前」與「不想自己去翻 calldata 的人」的取得，不是秘密。
- 代理政策整份公開，包含 Gateway 不看的 `agent` 區塊：使用者設定的每日呼叫上限、單次價格上限與自主簽發門檻，會被任何人讀到。
- 代理服務對擁有者範圍的工具（`owner_history`、`payment_settings`）不分連線；擁有者不希望某個代理讀到時，撤銷那個連線（代理服務 README 的「擁有者範圍工具的暴露範圍」）。

#### 供應商對 Gateway 的信任

供應商收款依賴的是 Gateway 的**附署**，不是鏈上的資金鎖定：Vault 在結算時才檢查付款人的餘額。誠實的 Gateway 以鏈下帳本確保「附署的圈存總額不超過可用餘額」，且發起 Exit 後不再簽發。下表是這個信任失效時，供應商的損失以什麼為界，以及供應商自己能做什麼。三種情境的前提都是付款人（或與之共謀的人）取得了無法結算的憑證，且供應商已提供服務。

| 情境 | 機制 | 最大損失 | 供應商的自保手段 |
|---|---|---|---|
| **附署金鑰被入侵，超額附署** | 附署金鑰可對使用者已簽名的任何 `LockAuthorization` 附署，不論帳本餘額。付款人簽出的憑證總額超過鏈上餘額時，先結算的先成功，其餘以 `INSUFFICIENT_BALANCE` 失敗；該原因可重送到 `settleDeadline`，之後債務消滅。供應商無法在鏈上確認同一付款人對其他供應商的圈存總額（Vault 沒有圈存） | 供應商已接受而最終無法結算的憑證，其實際回報金額（每張不超過 `maxCap`）的加總；同一時間的曝險是「已接受、未結清」的憑證的 `Σ maxCap` | 限制單張 `maxCap` 與同一付款人同時未結清的憑證數（SDK 只提供 `minCap`，上限須自行實作）；在會話協議下只在 `Voucher` 累計金額內服務；**應**在接受前讀 `Vault.getUserBalance(payer)` 並要求不低於 `maxCap`，這是時點檢查，不能排除其他憑證同時動用（SDK 目前沒有封裝這個讀取）；留意 Vault 的 `AttestationSignerRevoked` 事件，被撤銷的附署者簽的憑證不能結算；到期前盡快回報以取得結算附署並由 Gateway 上鏈 |
| **出金簽署金鑰被入侵，簽出不扣圈存的 proof** | Vault 不知道鏈下圈存；proof 只受 deadline、nonce、可用餘額與每日上限限制。與入侵者配合的帳戶可提走已被圈存的餘額，供應商的結算因餘額不足失敗。正常情況下，Gateway 簽 proof 前會扣除全部鏈下保留（S20） | 該付款人未結清憑證的 `Σ maxCap`（只限與入侵者配合的帳戶；沒有配合的帳戶不能被動出金，S9） | 同上列的限額與餘額檢查；以短 TTL 的憑證縮小同時未結清的曝險（SDK 預設接受最長 3600 秒，可調低 `maxCredentialTtlSeconds`） |
| **發起 Exit 後 Gateway 不挑戰（或在 Exit 進行中仍簽發）** | Exit 只有在憑證的 `settleDeadline` 不早於 `claimableAt` 時才需要挑戰（§3）。發起 Exit 前簽發的憑證不需要挑戰：供應商自己能在 `settleDeadline` 前送鏈（前提：憑證期限不超過 `MAX_MACAROON_TTL`，由 Gateway 與供應商 SDK 限制，Vault 不檢查）。Exit 發起之後才簽發的憑證，若結算期限晚於 `claimableAt`，Gateway 不挑戰（失聯、作惡或 Indexer 鏡像落後）時，使用者領走餘額後該憑證結算失敗 | 這種憑證的 `Σ maxCap`（只限發起 Exit 之後才簽發、且結算期限不早於 `claimableAt` 的憑證） | **必須**設定 `exitManager`：供應商在憑證首次出現時直接讀鏈，付款帳戶有進行中的 Exit 即拒收；再加預設的 TTL 檢查（`expiresAt ≤ 現在 + 3600 + 300 秒`）。兩者合起來，在該帳戶沒有進行中的 Exit 時接受的憑證，即使 Exit 隨後發起，其 `settleDeadline`（最晚約發起後 5.1 小時）也早於 `claimableAt`（至少發起後 13 小時），供應商的收款不再依賴 Gateway 挑戰。供應商也可自己呼叫 `ExitManager.challenge`（任何人可呼叫；SDK 與腳本沒有提供這個輔助） |

三種情境共通的前提與限制：

- 供應商的證據包（§9）要在 Gateway 正常時就取得並持久保存；回報得不到結算附署時，仍能以本地組出的證據在階段二（`E + 2 小時` 到 `E + 4 小時`）自行送鏈，所以**必須**有常駐行程巡檢並設定 `autoSettle`（SDK 預設不會自動送鏈）。
- 供應商的損失上界都假設誠實的使用者與其他供應商不受影響；多個供應商對同一付款人的曝險互相看不到，Vault 以先到先結算處理。
- 供應商的收入出金需要 Gateway 的出金 proof，Gateway 不簽時改走 Exit（至少 13 小時，測試網）。
- 這些手段降低曝險，不改變「保證來自 Gateway 附署」這個事實（本節「不在保證範圍」第一列）。

### 0.7 治理現況與主網目標

**owner 的權限**（逐一取自合約的 `onlyOwner` 函式；所有可升級合約的 `_authorizeUpgrade` 也是 `onlyOwner`）：

| 合約 | owner 可呼叫 | 限制（合約內） |
|---|---|---|
| Vault | UUPS 升級；`setAuthorizedContract`（指派 Vault 角色）；`setWithdrawSigner`、`setAttestationSigner`、`revokeAttestationSigner`；`setSettlementFeeBps`；`setDailyWithdrawLimit`；`pause`／`unpause`；`withdrawTreasury` | 結算費上限 1000 bps；每日出金上限是每個帳戶的固定 24 小時窗口，合約預設 0（無限制），部署腳本沒有設定；`pause` 不影響逐筆結算、`depositFor`、Exit 與撤銷委託；不得撤銷使用中的附署者 |
| Registry | `setMaxSlashPercentage`、`setMinStake`、`setDisputeContract`、`setVault`；升級 | `maxSlashBps` 至多 10000 |
| Dispute | `resolveDispute`（仲裁）、`setEvidencePeriod`；升級 | 證據期 1～7 天 |
| ExitManager | `setChallengePeriod`；升級 | 12 小時～7 天且須大於 `SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`；只影響之後發起的 Exit |
| Solver | `addSolver`／`removeSolver`、`setSourceDomain`（登記或停用來源 domain）、`setFees`、`sweepUnaccounted`；升級 | 平台費與價差各上限 3%；`sweepUnaccounted` 只能取走帳外餘額 |

`DepositRouter`、`SourceRouter` 不可升級、沒有 owner。owner 雖不能用 `pause` 阻擋結算與 Exit，但可經升級、角色指派（例如把 Vault 角色授予任意地址）或更換附署者與出金簽署者達到相同效果（§1）。Gateway 啟動時會核對兩個停用角色必須是零地址，這是 Gateway 的檢查，不是合約的限制。

| 項目 | 現況（以合約、部署腳本與 README 為準） | 目標（規格或 README 已寫的方向） |
|---|---|---|
| owner | 五個可升級合約的 owner 在 84532 都是同一個 EOA（部署者；`OWNER` 未設定時不移轉）。繼承 `OwnableUpgradeable`，`transferOwnership` 為單步。測試網**可即時取走資金**，屬已揭露的信任假設 | 無 |
| timelock | 無 | 規格 §1：若日後以 timelock 持有 owner，延遲至少應涵蓋 Exit 窗口加結算寬限期 `SETTLEMENT_GRACE`，使用者才來得及退出（目前沒有實作）。以測試網參數計，Exit 窗口為 `MAX_MACAROON_TTL`（1 小時）加 `challengePeriod`（12 小時），再加 `SETTLEMENT_GRACE`（2 小時）為 15 小時 |
| 多簽 | 無 | 尚未規劃 |
| Gateway 的兩把金鑰 | 附署者與出金簽署者是鏈上的信任錨，兩者必須不同；每筆結算仍需使用者與供應商簽名，代送出金仍需帳戶本人的出金請求簽名 | 無 |
| 仲裁者獨立性 | 仲裁者就是 Dispute 的 owner，與 Vault、Registry 的 owner 是同一個 EOA。**利益衝突**：`REFUND_AND_SLASH` 的罰沒款經 `Registry.slash` 進 Vault 國庫，國庫由 Vault owner 以 `withdrawTreasury` 領取；結算費也進國庫。不依賴 owner 的結案路徑只有 `autoResolve`（供應商沒有回應，全額退款，不罰沒）與 `resolveByTimeout`（仲裁者逾期不作為：不退款、退還保證金） | 尚未規劃 |
| 升級方式 | 測試網合約變更以重新部署處理（舊 manifest 搬入 `archive/`）；周邊合約只能重新部署。UUPS 合約可原地升級，但進行中的 Exit 挑戰與已結案爭議的退款記帳以新部署為前提，原地升級須先遷移或確認沒有進行中者（§6.4） | 主網 UUPS 的前提（foundry README）：storage layout 快照檢查通過（必要而非充分）、審查初始化與資料遷移；`Deploy` 在非本機與測試網的 chainId 必須明確指定 `OWNER` 與每個參數，否則部署失敗。主網的治理門檻與流程：尚未規劃 |

### 0.8 費用與成本

「測試網值」取自部署 manifest（`foundry/deployments/84532.json`、`84532.crosschain.json`）與 `Backend/scripts/testnet/` 的設定腳本；Gateway 預設值取自 `Backend/src/core/config.js`。目前只有測試網部署，沒有主網值（其他 chainId 的部署必須逐項指定參數，§2）。金額單位為 USDC，括號內為最小單位。

**費用總表**

| 流程 | 誰付 gas | 誰收費、費率 | 合約上限 | 測試網值 | Gateway 補貼與限制 |
|---|---|---|---|---|---|
| 簽發與結算（鏈下簽發、每小時批次上鏈） | 簽發沒有鏈上交易；結算批次由 Gateway 的結算送出者付 | `settlementFeeBps`：從供應商入帳額扣，進國庫（owner 以 `withdrawTreasury` 取出） | `MAX_SETTLEMENT_FEE_BPS` = 1000（10%） | 0 | 補貼結算 gas。每小時一次、每批 ≤ 50 項、每輪 ≤ 40 批（`SETTLEMENT_*`） |
| 供應商自行送鏈（Gateway 停機） | 供應商 | 同上 | 同上 | 同上 | 無 |
| 同鏈入金 `deposit` | 使用者（需 ETH，並先 `approve`） | 無 | 無 | 無 | 無 |
| Gasless 入金 | Gateway 代送者 | 手續費由使用者簽名、從金額扣，付給簽名指定的收款人（經 Gateway 時為代送者地址） | 合約只要求 `fee < amount`，沒有費率上限 | Gateway 下限 0.01 USDC（10000）；扣費後至少 0.1 USDC；單筆 ≤ 100,000 USDC | 每帳戶排隊 ≤ 3；gas 價格上限 `GASLESS_MAX_GAS_PRICE_GWEI` 預設 0（不限制）。手續費下限是固定值，gas 高漲時代送者可能虧損（§13.5） |
| 跨鏈入金（來源鏈燒毀，CCTP） | 使用者付來源鏈 gas；或 Gasless 燒毀由代送者付（手續費下限 0.05 USDC）。Solver 墊付的目標鏈 gas 由 Solver 付；`settle` 由 Gateway 轉送者付 | 平台費（墊付與直接入帳都收）進國庫；價差只在墊付時收，歸墊付的 Solver；Circle 費用：標準轉帳 0，快速轉帳收費（`maxFee`） | 平台費、價差各 ≤ 300 bps（3%）。前端核對 `maxFee` ≤ 0.25%（前端規則，不是合約規則） | 平台費 10 bps（0.10%）、價差 20 bps（0.20%）；參考 Solver 單筆 ≤ 10 USDC、未報銷 ≤ 25 USDC（腳本設定；程式預設 100／500） | 補貼 `settle` 的 gas（金額 ≥ 0.01 USDC；未達者使用者自送） |
| Zap（同鏈、跨鏈） | 使用者自己送交易 | Router 不收費；Uniswap v3 池費（`ZAP_FEE_TIERS` 預設 500、3000、100、10000，即 0.05%、0.3%、0.01%、1%）；跨鏈 Zap 之後的費用同跨鏈入金 | 無 | 滑點預設 50 bps、上限 1000 bps（報價參數） | Gateway 只做唯讀報價 |
| 出金（自行送出） | 帳戶本人 | 無 | 無 | Gateway 最低出金 1 USDC（`WITHDRAW_MIN_AMOUNT`）；需 Gateway 簽 `WithdrawProof` | 無 |
| 代送出金 | Gateway | 無（免費） | 無 | 每帳戶 24 小時 5 次、全體每 UTC 日 1000 次（`GASLESS_WITHDRAW_*`） | 超過額度時整筆回滾，帳戶改自行送出 |
| exact 代送 | Gateway 代送者 | Gateway 不收費，款項全額給收款方 | 無 | 預設關閉（`X402_EXACT_ENABLED`），測試網的部署設定腳本不開啟（x402 互通的驗收腳本在自己啟動的 Gateway 上開啟）；單筆 0.001～100 USDC；全體每 UTC 日 2000 筆；每帳戶排隊 ≤ 3 | 補貼 gas；另有付款人與 IP 限流 |
| 支出委託登記與撤銷 | 經 Gateway 代送時為 Gateway；自送時為擁有者（撤銷可由任何人憑擁有者簽名代送） | 無 | 無 | 登記、撤銷各自每 UTC 日 500 筆（`MANDATE_RELAY_DAILY_TX_BUDGET`）；每帳戶排隊 ≤ 3 | 補貼 gas；Gateway 停機時只能自送 |
| 爭議 | 開啟與提交證據：當事人；`autoResolve`、`resolveByTimeout`：任何人；`resolveDispute`：owner | 保證金（不是手續費）= `max(0.1 USDC, 爭議額 / 10)`，由使用者錢包轉入，去向依結案方式（§0.12） | `MIN_BOND` 0.1 USDC、`BOND_DIVISOR` 10 | 同合約常數 | 無 |
| Exit | 帳戶本人付 `requestExit`、`finalizeExit` 兩筆；`challenge` 由 Gateway 或任何人 | 無 | 無 | 等待 1 小時 + `challengePeriod`（12 小時）= 13 小時 | Gateway 為 Exit 進行中的帳戶優先送出結算與挑戰，沒有預算設定 |

**成本量測**（EXP-3，細節與樣本見[評估實驗](../experiments/README.md)）。以下 gas 為 forge 量測與 Base Sepolia 實際收據：

| 操作 | gas | 誰付 |
|---|---|---|
| 結算 1 張憑證（批次大小 1） | 172,636（同一對帳戶）、167,712（各不相同的帳戶） | Gateway |
| 每張憑證，批次大小 50 | 86,212（同一對帳戶）、133,937（各不相同的帳戶） | Gateway |
| 每張憑證的 calldata | 993～1,060 位元組 | 同上 |
| USDC `transfer`（基準） | 62,159 | — |
| 入金 `deposit`／Gasless 入金（Router） | 121,847／163,452 | 使用者／Gateway |
| 出金（自行／代送） | 108,512／115,898 | 帳戶本人／Gateway |
| 同鏈 Zap／跨鏈 Zap（Ethereum Sepolia） | 212,536／245,397 | 使用者 |
| 供應商註冊（含質押） | 334,991 | 供應商 |
| Solver 墊付（兩次量測） | 234,236、200,036 | Solver |

損益平衡：一張憑證涵蓋 k 次呼叫時，每次呼叫攤到的結算 gas 是「每張憑證 gas ÷ k」。以逐筆 USDC 轉帳（62,159 gas）為基準，損益平衡的 k 為 1.40～2.78，節省 90% 所需的 k 為 14.0～27.8（視批次大小與是否同一對帳戶；表列批次 1、10、100）。一張憑證只用一兩次時，本方案比直接轉帳貴。以 `exact`（85,720 gas）為基準時 k 為 1.01～2.01、節省 90% 需 10.1～20.1（算式與表見 §0.5）。批次 50 的每張憑證 gas 比批次 100 低，說明也在 §0.5。

美元成本只能寫成公式，不是量測：`成本（USD）= gas × gas 價格（gwei）× 10⁻⁹ × ETH 價格（USD）`；L2 另有 L1 資料費（Base Sepolia 上約占 1～3%，主網取決於當時的 blob 價格，未量測）。
**算例（假設，不是量測也不是預測）**：若假設 gas 價格 0.01 gwei、ETH 3,000 美元，每 gas 約 3 × 10⁻⁸ 美元，結算 1 張憑證（148,100 gas，Base Sepolia 實測）約 0.0044 美元，不含 L1 資料費。148,100 是測試網上一張憑證單獨結算的交易收據（`Backend/experiments/data/exp3-baselines.csv`），與上表批次大小 1 的 172,636／167,712 不同：後者是 forge 在全新狀態、儲存槽全冷下量到的整筆交易 gas（同一對帳戶：執行 142,296、calldata 9,340、固定成本 21,000）。兩者是不同的量測方法，資料沒有記錄差異的原因，不能互相取代。Base Sepolia 的實測 gas 價格是 0.006 gwei（測試網，與主網無關）。沒有量測的項目：主網費用、爭議與 Exit 的 gas。

**營運方收入與補貼**

| 項目 | 規則 | 去向 | 測試網值 |
|---|---|---|---|
| 結算費 | Vault 的 `settlementFeeBps` | 國庫，owner 取出 | 0（預設也是 0） |
| Solver 平台費 | `Solver.platformFeeBps`，跨鏈入金必收 | 國庫 | 10 bps |
| Solver 價差 | `solverSpreadBps`，只在墊付時收 | 墊付的 Solver 地址，不是國庫 | 20 bps |
| Gasless 手續費 | 使用者簽名的 `fee` | 簽名指定的 `feeRecipient`（經 Gateway 送件時是代送者地址） | 下限 0.01／0.05 USDC |
| 罰沒款 | 雙簽與爭議罰沒 | 國庫（不是設計的收入來源，協議沒有規定用途） | — |

Gateway 補貼的項目：結算批次與 Exit 挑戰的 gas、代送出金、exact、委託登記與撤銷、`settle`（≥ 0.01 USDC）、無法由手續費涵蓋的 Gasless 代送 gas。代送的總支出沒有鏈上上限，以每日預算與金鑰餘額控制（§13.5）。

**目前沒有損益分析**：程式與文件沒有營運成本模型，也沒有收入與補貼的對照；測試網的收費參數（結算費 0）也沒有經過定價研究。唯一的資料點是長時間運轉的低流量：代送者（同時是結算送出者）在 Base Sepolia 的 ETH 餘額，2026-10-06 的 14.25 小時從 0.019926 降到 0.019887（約 0.0000384 ETH，`Backend/test/testnet/evidence/deploy-47719129/soak/summary.json`）；區塊 66977712 的部署上 274.66 小時從 0.018834 降到 0.017787（約 0.00105 ETH，期間結算 549 張票根、276 筆 Gasless 入金、47 筆代送出金；`Backend/test/testnet/evidence/soak/`，以 `soak.js report --since 2026-12-03T16:00:00Z` 重現）。兩者都不能外推到主網或高流量。

### 0.9 供應商的經濟與風險

| 項目 | 規則 | 值 |
|---|---|---|
| 質押下限 | Registry `minStake`；質押低於它會被下架，Gateway 不再簽發新憑證（已簽發的仍結算，§6.4） | 部署腳本預設 100 USDC；測試網 10 USDC |
| 解質押 | `completeUnstake` 的四個條件需同時成立，見 §6.5 | 冷卻 7 天（實際等待取最晚成立者） |
| 曝險上限 | 同時在途的金額（`LOCKED` 的 `maxCap` ＋ 已回報但未上鏈的金額 ＋ 新憑證）≤ 質押 × `PROVIDER_EXPOSURE_MULTIPLIER`；超過時簽發被拒。Gateway 風控，不是鏈上保證 | 倍數預設 10；質押 10 USDC 時上限 100 USDC |

**收款時程**（Gateway 正常運作時）：

| 步驟 | 時間 |
|---|---|
| 憑證有效 | 預設 600 秒，上限 3600 秒（委派金鑰簽的 900 秒） |
| 回報用量 | 到期前由供應商簽 `UsageReport`；Gateway 接受到 `E + 15 分鐘`（§3） |
| 上鏈 | 每小時一批（每批 ≤ 50 項，每輪 ≤ 40 批）；回報 0 的憑證不上鏈 |
| 帳本可用 | 等 Indexer 套用到 `safe` 區塊；Base Sepolia 實測 `safe` 落後最新區塊約 20～37 分鐘，隨 RPC 供應商而異（§12.8） |
| 提領 | Gateway 簽 `WithdrawProof`（最低 1 USDC，有效 1 小時）後自送或由 Gateway 代送；Gateway 停機時只能走 Exit（1 小時 + `challengePeriod`，測試網共 13 小時） |
| 收入可能被退款的期間 | 自上鏈起 72 小時（爭議窗口） |

鏈上沒有收入延遲提領（尚未實作，§6.3）：收入上鏈並入帳後即可申請提領，若之後被爭議，退款改由質押支付。回報到可提領的時間是推算（批次間隔加 `safe` 延遲），不是實測。

**必須持久保存的資料**：

- 結算證據包（`x402-evidence-v3`，§9）：使用者的簽名與 Gateway 的圈存附署、自己簽的 `UsageReport`、Gateway 回傳的結算附署。沒有它就不能在 Gateway 停機時自行送鏈。
- `SessionKey` 授權與最新一張 `Voucher`、`Receipt`（§15）：`Voucher` 是累計金額，最新一張就足以證明累計總額。供應商 SDK 只保存最新一張（每次呼叫覆寫），不保存歷史；需要逐次請求與回應證據的供應商要自行另存。
- 「同一張憑證只簽一份用量回報」的紀錄：所有處理同一供應商地址的行程必須共用同一個 store，否則可能簽出第二份不同金額的回報而構成雙簽（§15）。

**供應商可能被罰沒或承擔損失的情境**：

| 情境 | 後果 |
|---|---|
| 對同一憑證簽兩份不同金額 | 任何人可舉證：罰沒質押的 10%（`EQUIVOCATION_SLASH_BPS`，以扣除未付清應補後的質押計算，另受 `maxSlashBps` 50% 限制）進國庫，並補償使用者；每次罰沒以當下質押計算，隨質押遞減（§6.4） |
| 被爭議，供應商在證據期內沒有提交證據雜湊 | `autoResolve` 全額退款（證據期：測試網 1 天，預設 2 天，可設 1～7 天）；退款先扣可用餘額，不足扣質押，仍不足記為 `unpaid` |
| 被爭議，owner 裁決 | 全額、部分退款，或退款加罰沒（罰沒上限是補償後質押的 `maxSlashBps`，預設 50%）；`NO_REFUND` 時保證金歸供應商 |
| 爭議進行中 | 爭議額保留，不可出金或 Exit；不能完成解質押 |
| 永久無法上鏈 | `E + 4 小時` 後鏈上仍無紀錄：鏈下帳本反向沖銷，**供應商承擔損失，國庫不補貼**（§7）。原因包括使用者餘額到期仍不足、委託的永久拒絕原因（§5.1） |
| Gateway 停機時錯過自行結算窗口 | 時間窗與有無結算附署的差別見 §0.10.1；超過 `E + 4 小時` 後債務消滅（§3）。示範供應商的 `autoSettle` 會自動處理，但長時間運轉中的一次中斷是人工補送的（[評估實驗](../experiments/README.md)） |
| Gateway 被入侵 | 見 §0.6 |

### 0.10 使用者保障一覽

| 情境 | 可用手段 | 成本 | 時限 | 可能結果 | 誰判定 |
|---|---|---|---|---|---|
| 被多收 | 開啟 `OVERCHARGE` 爭議，出示供應商簽的 `Receipt` 與自己簽的 `Voucher`（鏈上只存證據雜湊，原文由當事人保存） | 保證金 `max(0.1 USDC, 爭議額 / 10)`（從錢包轉入，需 USDC 與 ETH）；爭議額 < 0.1 USDC 時保證金高於爭議額本身 | 結算上鏈後 72 小時內；證據期 1 天（測試網）；仲裁期 7 天 | 供應商沉默：自動全額退款。供應商回應：owner 裁決（全額、部分、`NO_REFUND` 或含罰沒）。owner 逾時：不退款、保證金退還 | 供應商沉默時由合約；否則 owner（仲裁者，沒有其他仲裁機制） |
| 服務未交付 | 開啟 `SERVICE_NOT_DELIVERED` 爭議 | 同上 | 同上 | 同上；協議看不到服務內容，owner 只能依雙方出示的簽名與證據判斷 | owner |
| Gateway 停機 | 已簽發的憑證由供應商在 `E + 4 小時` 前自行結算；使用者以 Exit 取回餘額 | 兩筆交易的 gas（需 ETH），無費用 | 1 小時 + `challengePeriod`（測試網 12 小時）= 13 小時 | 領回 `min(申報額, 可用餘額 − 仍有效的挑戰額)`；不需要 Gateway 的出金簽名 | 合約，沒有仲裁者 |
| Gateway 作惡 | 單獨不能扣款：每筆結算仍需使用者與供應商簽名，金額 ≤ 使用者簽的 `maxCap`；拒絕服務時走 Exit | 同上 | 同上 | 損失上限是使用者已簽出、尚未過期的 `maxCap`；治理權限（owner）見 §0.6 | 合約 |
| 代理亂花錢 | 逐筆核准模式下拒絕待簽請求；委託模式下清空政策允許清單（立即，不需 gas）、撤銷委託 | 清空允許清單：無；鏈上撤銷：自送需 ETH，或簽名後由任何人（含 Gateway 代送）送出 | 允許清單：下一次簽發立即生效；撤銷後界線內憑證最晚到撤銷後約 5 小時 10 分仍可結算（§5.1） | 損失上限：所有有效委託的 `totalCap` 加總（合約強制） | 合約 |
| 委派金鑰外洩 | 同上（撤銷、清空允許清單） | 同上 | 同上 | 同上；已用額度不回沖，爭議退款回到擁有者帳戶但額度不恢復（§5.1） | 合約；退款仍走爭議 |
| `exact` 付款 | 沒有：款項直接從錢包轉給收款方，不經 Vault，**沒有 Exit 與爭議保障**。付款前可在 USDC 上取消尚未使用的授權（§13.4） | 取消的方式與成本，規格未記載 | 授權使用前 | 付出的款項無協議層的追回手段；單筆上限是簽名的金額與 Gateway 的上限（預設 100 USDC） | 無 |

幾點要如實說明：鏈上結算只受 `maxCap` 約束，**不驗證 `Voucher`**，供應商可以回報高於最後一張 `Voucher` 的金額（上限 `maxCap`），所以代理端的花費上限應以開出的憑證的圈存額度總和計算，不能只看已付金額（§15）；Gateway 接受用量回報時，使用者沒有事前否決的機會，只有事後爭議；仲裁者是 Dispute 合約的 owner，測試網為單一 EOA；供應商提交任何非零的證據雜湊就能擋下自動退款（鏈上不驗證雜湊對應的內容），之後若 owner 在證據期結束後 7 天內沒有裁決，結果是不退款；小額爭議的保證金下限（0.1 USDC）可能使爭議不划算。

### 0.10.1 Gateway 完全停機時怎麼辦

「Gateway 停機」在本規格的 §0.6、§3、§9、§13 與 §0.9 各有一部分說明（Exit、自行結算、出金）。本節把使用者與供應商各自要做什麼、等多久、事先要備好什麼收在一處；細節見各節的引用。下列時間以測試網（Base Sepolia）的部署參數計算，公式用的是鏈上讀值，換部署時重算。

**測試網參數**（`foundry/deployments/84532.json`；`ExitManager.getChallengePeriod()`、`Vault.SETTLEMENT_GRACE()` 等可直接讀鏈）：

| 符號 | 測試網值 | 意義 |
|---|---|---|
| `E` | 各憑證的 `expiresAt`；Gateway 預設簽發後 10 分鐘，最長 1 小時 | 憑證到期時間（§3） |
| `MAX_MACAROON_TTL` | 3600 秒 | Vault 常數 |
| `SETTLEMENT_GRACE` | 7200 秒 | 階段一長度（結算需 Gateway 結算附署） |
| `SELF_SETTLE_WINDOW` | 7200 秒 | 階段二長度（不需結算附署） |
| `challengePeriod` | 43200 秒（12 小時） | ExitManager 參數，owner 可調整，只影響之後才發起的 Exit |

**共同前提**（兩個角色都適用）：

- 帳戶有原生代幣付 gas（Base Sepolia 的 ETH），且有可用的 RPC。Exit 與自行結算都是帳戶（或任何人）自己送的交易，不需要 Gateway 的任何 API。
- owner 沒有改動規則：`Vault` 的 `ROLE_EXIT` 仍指派給 ExitManager、合約沒有被升級、`challengePeriod` 沒被調高（發起 Exit 前先讀 `ExitManager.getChallengePeriod()`，上限 7 天）。這些屬 owner 的權限（§0.6、§0.7），Gateway 停機與否都不改變。
- `pause()` 不影響 Exit、自行結算與委託撤銷；它擋一般出金（包含用既有 proof 呼叫 `userWithdraw`）、直接 `deposit` 與 `registerMandate`（§1.2）。

#### 使用者

| 目的 | 事先準備 | 鏈上操作 | 要等多久 |
|---|---|---|---|
| 取回 Vault 餘額 | 無須保存任何 Gateway 資料；`amount` 不得超過發起當下的可用餘額（餘額減爭議保留額） | `ExitManager.requestExit(amount)`，等待期滿後 `finalizeExit()`；若有挑戰紀錄，改用 `finalizeExitWithRelease(ids)`（`ids` 取自 `getChallengedIds(exitId)`） | `claimableAt = requestedAt + MAX_MACAROON_TTL + challengePeriod` = 3600 + 43200 = 46800 秒，即 **13 小時**。領到的是 `min(申報額, 可用餘額 − 仍有效的挑戰額)`（§3）；發起 Exit 之前簽出的憑證，結算期限（最晚簽發後 5 小時）早於可領取時間，供應商會在這段時間內把它們結算掉，所以一次 Exit 就能領走扣掉這些債務後的全部餘額 |
| 撤銷支出委託 | 事先簽好的 `RevokeMandate` 簽名（選用，任何人可憑它代送） | 擁有者自送 `revokeMandate(m)`，或任何人送 `revokeMandateFor(m, ownerSig)`（`Backend/scripts/revoke-mandate.js`，只需 RPC） | 立即生效；撤銷界線內的憑證最晚約撤銷後 5 小時 10 分仍可結算（§5.1） |
| 對已上鏈的結算開爭議（不依賴 Gateway） | 原文證據自行保存（鏈上只存雜湊，§15）；錢包要有 USDC 並先對 Vault `approve` | `Dispute.openDispute(macaroonId, reason, disputedAmount, evidenceHash)` | 結算上鏈後 72 小時內；保證金與其餘條件同 §0.10、§6.1 |
| 使用先前已取得、尚未過期的出金 proof | 取得 proof 時就保存（含 `deadline`、`nonce`、簽名） | `Vault.userWithdraw(amount, deadline, nonce, signature)` | proof 簽發後 1 小時內（`deadline` 前）；過期就只能走 Exit |
| 跨鏈入金卡在 Circle 證明之後 | 保存燒毀交易雜湊 | 向 Circle 取得訊息與證明，自送 `Solver.settle(message, attestation)`（§12.9） | 取決於 Circle 出證明的時間 |

使用者停機期間**不能**做的事：取得新的出金 proof（所以不能一般出金）、簽發新憑證、讓鏈下帳本反映新入金（入金本身在鏈上照常，`Vault.deposit` 未暫停時可自行送；Gateway 恢復後 Indexer 依事件補入）。

#### 供應商

| 目的 | 事先準備（必須在 Gateway 正常時完成） | 鏈上操作 | 時間窗 |
|---|---|---|---|
| 把已提供服務的款項結算進自己的 Vault 餘額 | 每張憑證一份**證據包**（`x402-evidence-v3`，§9）：使用者簽名、圈存附署、自己簽的 `UsageReport`，若回報成功另有結算附署。持久保存，並讓同一供應商地址的所有行程共用同一個 store（避免對同一憑證簽出兩份不同金額，§0.9）；取得方式見 §9 | `Vault.postSettlement([item])`；任何人可送，款項記給憑證上的供應商。參考實作：`Backend/scripts/provider-settle.js`、供應商 SDK 的 `autoSettle` | 見下表 |
| 領到錢包 | 無 | 結算上鏈**之後**才 `ExitManager.requestExit(amount)`（`amount` 在發起時固定，之後才入帳的款項不在其中），等待後 `finalizeExit()` | 發起後 13 小時。結算的最晚時間 `E + 4 小時` 加上 13 小時，最壞是憑證到期後 17 小時才在錢包。供應商的 `providerWithdraw` 需要 Gateway 簽的出金 proof，停機時用不了 |
| 取回質押 | 無 | `Registry.initiateUnstake()`，冷卻後 `completeUnstake()`；四個條件見 §6.5 | 見 §6.5 |
| 回應爭議 | 對方開爭議後，原文證據自行保存 | `Dispute.submitEvidence(disputeId, evidenceHash)` | 證據期內（§6.2）；供應商沒有提交，期滿後任何人可 `autoResolve` 全額退款 |

**自行結算的時間窗**（`postSettlement` 逐筆檢查的結果；以憑證 `expiresAt = E` 為基準）：

| 手上有什麼 | 最早 | 最晚 | 測試網 |
|---|---|---|---|
| 有結算附署（回報成功時 Gateway 在回應中交出） | 取得附署的當下。合約在階段一**沒有下限**：不必等到 `E` | `E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW` | `E + 4 小時` |
| 沒有結算附署（Gateway 回報時已停機、回報被拒，或從未回報；證據包由收到的 PaymentPayload 與自簽的 `UsageReport` 組成） | 嚴格晚於 `E + SETTLEMENT_GRACE` | `E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW` | `E + 2 小時` 之後、`E + 4 小時` 之前，只有 2 小時 |

- 兩種情況都另需使用者簽名、圈存附署與供應商簽名齊全；階段一的結算附署只驗金額與 `macaroonId`。
- 結算時使用者的 Vault 餘額必須不少於回報金額，否則該筆以 `INSUFFICIENT_BALANCE` 被拒；它可重送到 `E + 4 小時`，之後債務消滅（§3）。
- 超過 `E + 4 小時` 的憑證永遠不能再結算，應收款失去。
- 供應商 SDK 的 `autoSettle` 預設在 `E + SETTLEMENT_GRACE` 後再等 60 秒才開始送、失敗後每 300 秒重試，所以即使手上有結算附署，它也只用階段二的窗口；要提早送需自己呼叫 `settleOnChain` 或腳本。
- 已向 Gateway 回報過的憑證，重新簽用量回報時必須使用同一金額，否則構成雙簽（§6.4）。

**圖：Gateway 停機後，使用者與供應商各自的路徑。** 這張圖回答「我該呼叫哪些合約函式、順序是什麼」；等待時間見上表。

```mermaid
flowchart TB
    subgraph U["使用者"]
        U1["requestExit"] --> U2["等 13 小時"]
        U2 --> U3["finalizeExit"]
    end
    subgraph P["供應商"]
        PA["保存的證據包"] --> PB["postSettlement"]
        PB --> PC["requestExit"]
        PC --> PD["等 13 小時"]
        PD --> PE["finalizeExit"]
    end
```

**圖：供應商從結算到領回錢包的順序。** 這張圖回答「款項何時進 Vault、何時到錢包」；`E` 與時間窗見上表。

```mermaid
sequenceDiagram
    autonumber
    participant P as "供應商"
    participant V as "Vault"
    participant X as "ExitManager"

    Note over P: Gateway 停機前已保存證據包
    P->>V: postSettlement（證據包）
    Note over V: 有附署：E+4h 前。無附署：E+2h 後、E+4h 前
    V-->>P: 供應商的 Vault 餘額增加
    P->>X: requestExit(amount)
    Note over X: claimableAt = 發起時間 + 13 小時
    P->>X: finalizeExit()
    X->>V: executeExit(供應商, payout)
    V-->>P: USDC 轉到錢包
```

Gateway 恢復後不需要人工對帳：Indexer 從上次進度補掃，供應商自行送鏈的結算依鏈上金額入帳並釋放其餘圈存；`LOCKED` 憑證過 `settleDeadline` 且鏈上無紀錄者由 `expiryCron` 釋放（§7、§9）。

### 0.11 AI 代理的付款模式

| | 逐筆核准（代管服務 `agent-service`） | 支出委託（代管，委派金鑰） | 無頭代理 SDK（自持金鑰，`sdk/agent`） |
|---|---|---|---|
| 誰持有什麼金鑰 | 擁有者的錢包持有付款金鑰，服務沒有擁有者的私鑰；服務只持有每張憑證的會話金鑰（只能簽 `Voucher`） | 擁有者的錢包持有付款金鑰；服務另持有每份委託的委派金鑰（信封加密，主金鑰是本機檔案，沒有 KMS，**可被主機入侵者取走**） | 代理程式持有付款帳戶的私鑰（`wallet`），會話金鑰由代理自己產生 |
| 每張憑證是否要擁有者簽名 | 是：`LockAuthorization`、`SessionKey` 都由錢包簽；`exact` 另簽 EIP-3009 | 否：委派金鑰簽 `LockAuthorization` 與 `SessionKey`；`exact` 仍須擁有者逐張簽（委派金鑰簽不出） | 否：程式自行簽；`exact` 預設關閉，開啟後在 `maxAmount`（預設 1 USDC）內自動簽 |
| 損失上限 | 擁有者已核准的憑證 `maxCap` 加總；嚴格模式（預設）圈存額等於單價、只用一次 | 所有有效委託的 `totalCap` 加總，另有單張上限與期限（合約強制）。Gateway 政策（允許清單、每小時簽發張數）與代理服務政策（單價、每日次數）是額外限制，主機被入侵時不保證 | 帳戶的全部餘額（Vault 餘額與錢包資產）。預算政策（`maxPricePerCall` 1 USDC、`maxCapPerSession` 5 USDC 等）只在 SDK 程式內執行，合約與 Gateway 不強制 |
| 緊急停用 | 拒絕待簽請求；撤銷 OAuth 客戶端（立即，主控台操作）。已簽發的憑證仍鎖定到期（TTL 1200 秒） | 依序：清空 Gateway 政策允許清單（立即，需 Gateway，不需 gas；代理服務對委託與政策的讀取快取預設 5 秒，最多可設到 30 秒）；關閉自主旗標、撤銷客戶端、丟棄委派金鑰（服務側）；鏈上撤銷委託（最終保證，見下） | 沒有撤銷機制：金鑰外洩時，攻擊者與帳戶本人有同樣的權限；本人能做的是出金（需 Gateway 簽 proof）或 Exit |
| Gateway 停機時能否撤銷 | 不需要 Gateway：OAuth 撤銷在代理服務；Gateway 停機時也不會簽發新憑證 | 鏈上撤銷可以：擁有者自送 `revokeMandate`，或簽 `RevokeMandate` 交給任何人送 `revokeMandateFor`（只需 RPC，`Backend/scripts/revoke-mandate.js`）；政策更新與 Gateway 代送不可用 | 沒有撤銷；Exit 可用（13 小時，測試網） |

委託模式撤銷後的界線：`expiresAt ≤ revokedAt + 1 小時 + 10 分鐘` 的憑證仍可結算（§5.1）；委託自然到期後有同樣的窗口。同一份委託只由一個 Gateway 帳本簽發。

### 0.12 經濟安全分析

這一節是依現行參數與程式推導的界線分析，**不是對供應商行為的模擬或實測**。記號：`S` 供應商的質押；`m` 曝險倍數（預設 10）；`B` 供應商被退款當下的 Vault 可用餘額；`σ` 雙簽罰沒比例（10%）；`c` `maxSlashBps`（預設 5000，即 50%）；`G` 供應商多報的金額；`p` 被發現並被處理的機率。

**單張憑證**：多報的上限是 `maxCap − 實際應付`；`maxCap` 是使用者簽的（代理預設單張 ≤ 5 USDC，嚴格模式等於單價）。鏈上不驗 `Voucher`，所以沒有比 `maxCap` 更細的鏈上界線。

**同時在途**：Gateway 在簽發時要求「在途金額 ≤ `m × S`」，因此 `G ≤ m × S`。這是鏈下風控；它限制同時在途的金額，不限制一段時間內的累計（憑證上鏈後即不再計入曝險）。

**可追回的金額**：爭議與雙簽補償先用 `B`，再用質押（質押補償不受 `maxSlashBps` 限制）：可追回 ≤ `B + S`。供應商提走收入後 `B ≈ 0`，可追回約 `S`，只是曝險上限 `m × S` 的 `1/m`（10%）。

**罰則**：結案時先退款、再罰沒（`Dispute._close`），罰沒以補償後剩下的質押計算。

| 情境 | 被發現後的最大罰則 |
|---|---|
| 單純多報（沒有雙簽） | 沒有自動罰沒；退款只把多報的部分還回。owner 可裁決 `REFUND_AND_SLASH`，罰沒 ≤ `c ×（補償後質押）`（預設 50%） |
| 雙簽（Gateway 階段二的衝突金額） | `σ ×（S − 未付清應補）`，上限 `c`；每個（憑證、簽署者）一次，隨質押遞減（約 10%） |

**不等式與結論**：

1. 雙簽的期望淨利：`(1 − p) × G − p × σ × S'`（`S' = S − 未付清應補`，被發現時補償把 `G` 還給使用者，供應商損失的只有罰沒額）。為正的條件是 `p < G / (G + σ × S')`。例：測試網最小質押 `S = 10` USDC，`σS' ≤ 1` USDC；`G = 1` USDC 時，`p < 50%` 仍有利可圖；`G = m × S = 100` USDC 時，`p < 99%` 仍有利可圖（算術推導，不是量測）。
2. 就算每一筆都被發現、仲裁者全額退款（`p = 1`）：若 `G > B + S`，使用者只能取回 `B + S`，供應商保有 `G − B − S`。曝險上限允許 `G` 到 `m × S`，所以當 `m > 1` 時，在途資金被全部多報的最壞情況下，供應商仍有淨收益，約 `(m − 1) × S − B`（前提：有真實使用者把資金鎖在它名下；自己控制的付款人只是把自己的錢轉一圈）。
3. 這是目前參數的結論：**質押只覆蓋曝險上限的 1/m，最大罰則（約 10% 或 50% 的質押）小於可能的不當收益，經濟嚇阻不充分**。實際的保護依賴：使用者簽的 `maxCap`、Gateway 的曝險上限（只對誠實的 Gateway 成立）、爭議的 72 小時窗口與仲裁者，以及質押低於下限後被下架、不再簽發新憑證。
4. **分身掏空共用質押**（§6.3）：供應商可以用自己控制的付款人結算、提走收入、再開爭議並保持沉默，讓 `autoResolve` 從質押付款給分身，把其他使用者的兜底質押轉走，並可能繞過 7 天解質押冷卻。界線只有 Gateway 的曝險上限與鏈下監看，沒有鏈上防護；已接受並揭露。

**惡意使用者濫開爭議的成本**（`Dispute._close`、`Vault.releaseDisputeBond`）：

| 結案路徑 | 保證金去向 |
|---|---|
| `autoResolve`（供應商沉默） | 退還使用者（記入 Vault 餘額），使用者還得到全額退款 |
| `resolveDispute`：全額、部分、含罰沒 | 退還使用者 |
| `resolveDispute`：`NO_REFUND` | 歸供應商（記入其 Vault 餘額），不進國庫 |
| `resolveByTimeout` | 退還使用者 |

濫用者只在 owner 判 `NO_REFUND` 時損失保證金（`max(0.1 USDC, 爭議額 / 10)`），其他情況只付 gas 與保證金的資金鎖定成本。濫用範圍受限：只能對自己付過的款項（`msg.sender == record.user`）、金額不超過結算額、結算後 72 小時內、每張憑證一次。對供應商的影響是爭議額在結案前被保留（不可出金或 Exit）、不能解質押；供應商沒在證據期內提交證據雜湊，`autoResolve` 會全額退款，所以供應商必須監看爭議事件。

### 0.13 設計取捨

只列有程式或規格依據的取捨；沒有記載理由的，明寫「規格未記載理由」。

| 選擇 | 代價 | 理由 |
|---|---|---|
| 鏈上結算只受 `maxCap` 約束，不驗 `Voucher` | 供應商可多報到 `maxCap`；`Voucher` 與 `Receipt` 只是爭議證據；爭議受「看不到服務內容」限制（§6、§15） | 規格把會話層定位為使用者與供應商之間的證據，「合約與 Gateway 都不驗證」（§15）。為何不納入鏈上驗證，規格未記載理由 |
| 逐筆記錄 `macaroonId`（不採淨額或 Merkle 批次） | 每張憑證 86,212～172,636 gas（批次 1～100，視是否同一對帳戶），calldata 約 1 KB；紀錄占 2 個 storage slot；`user`、`provider`、金額公開在鏈上事件。比逐筆 USDC 轉帳（62,159 gas）貴，要涵蓋約 14～28 次呼叫才省 90%（EXP-3） | 紀錄的用途：以 `macaroonId` 防重放（`ALREADY_SETTLED`，§5）、爭議直接讀紀錄（§6.1）、Exit 挑戰略過已結算者（§3）。淨額與 Merkle 批次的比較，規格與程式都沒有討論，規格未記載理由 |
| 爭議保證金 `max(0.1 USDC, 爭議額 / 10)`，由錢包而非 Vault 餘額收取 | 使用者需持有錢包 USDC 與 ETH；小額爭議的保證金可能高於爭議額 | 由錢包收取的理由有記載：Vault 餘額可能已被鏈下圈存，若從餘額扣，使用者能以開爭議抽走圈存的擔保（`Vault.sol` 註解）。0.1 USDC 與 10% 的數值，規格未記載理由 |
| 爭議窗口 72 小時（自上鏈起） | 使用者須在三天內發現多收 | 窗口與解質押綁定：最後一筆結算超過窗口才能取回質押，否則供應商可在使用者能爭議前取走質押（§6.5）。72 小時這個值，規格未記載理由 |
| 仲裁逾時不退款、保證金退還 | 供應商提交證據後，owner 逾期未裁決，使用者拿不到退款 | 每筆爭議必在證據期加 7 天內結案（§6.2）。為何逾時不是退款，規格未記載理由 |
| 質押的動用條件不對稱：爭議退款動用質押不設條件；雙簽補償動用質押要等 72 小時、且無進行中爭議 | 雙簽的真正受害者要等條件成立才拿到質押支付的部分 | 有記載：雙簽補償若不設條件，供應商可用分身自報雙簽把質押轉走；爭議退款若設同類條件，兩筆互相沉默的爭議會彼此鎖死（§6.3、§6.4） |
| 自行結算窗口 2 小時（階段二），Exit 的 `challengePeriod` 必須大於 `SETTLEMENT_GRACE` 加 `SELF_SETTLE_WINDOW`（4 小時） | 階段二不需結算附署，Gateway 已釋放餘額後供應商可送另一金額（雙簽風險，§3）；圈存最久保留到 `E + 4 小時`；Exit 最短等 1 小時 + 12 小時 | 約束不等式有記載：`challengePeriod > SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`，使發起 Exit 前簽發、期限不超過 `MAX_MACAROON_TTL` 的憑證在可領取前必已結算或消滅，不需要挑戰（§3；`challengePeriod` 的範圍 12 小時～7 天由合約強制，憑證期限的上限由 Gateway 與供應商 SDK 把關）。2 小時這個值，規格未記載理由 |
| 曝險倍數 10，且只在 Gateway 檢查 | 質押只覆蓋曝險上限的 1/10；Gateway 不誠實或失常時沒有鏈上保證；鏈上收入延遲提領尚未實作（§6.3） | 倍數 10 的選擇，規格未記載理由 |

### 0.14 外部依賴

| 依賴 | 用途 | 失效時影響誰 | 退路 | 替代 |
|---|---|---|---|---|
| USDC（Circle） | 唯一資產：Vault、Registry 質押、Solver 流動性、EIP-3009（Gasless、`exact`） | 全體。**Vault 位址若被發行商凍結，Vault 的所有 USDC 轉出（`userWithdraw`／`providerWithdraw` 及代送版、`executeExit`、`withdrawTreasury`）都是 USDC 的轉帳呼叫，無法執行，Exit 也無法取回**；Vault 內帳（結算、圈存）照常，但沒有資金可轉出。Registry 位址被凍結時，解質押同理 | 沒有（合約只支援 USDC） | 無（只支援 USDC） |
| Circle CCTP V2 與證明服務 | 跨鏈入金的燒毀、證明與目標鏈鑄幣 | 在途的跨鏈入金與 Solver 未報銷款項停住，直到恢復；已入帳的 Vault 餘額不受影響（§12.8）。測試網使用 sandbox | 使用者可自行向 Circle 取得證明並送 `settle`（Gateway 停機時）；Circle 本身停止出證明時沒有退路 | 無；也可改用同鏈入金 |
| Uniswap v3 | 只用於 Zap（其他代幣換 USDC） | 只影響 Zap：路徑不存在、池子流動性不足或成交不完整時整筆交易 revert（`Router__PartialFill`），Router 不留資金 | 直接用 USDC 入金（不經 Zap） | Router 的 `swapRouter`、`weth` 是 immutable，更換需重新部署 Router |
| Base L2 與 RPC | 目標鏈；Gateway 的 Indexer、送交易與所有資金判斷 | 鏈停止出塊或無法送交易時，所有鏈上退路（Exit、自行結算）同樣不可用（由合約行為推得，規格未另述 L2 排序器停機的處理）。主要 RPC 端點故障：資金判斷與送交易固定用主要端點；區塊掃描可改用備援端點（§10） | 備援端點只用於掃描 | 備援 RPC 可設定；鏈本身無替代（部署目標限定單一 L2） |
| `safe` 區塊延遲 | Indexer 只在區塊達 `safe` 才把入金套用到帳本（不降級為 `latest`） | 入金、跨鏈入金、Gasless 入金在鏈上成功後要等 `safe` 才可用於簽發。§12.8 記錄的是 Base Sepolia `safe` 落後 head 的區塊數：約 600～1100 個區塊（約 20～37 分鐘），不同 RPC 供應商可相差約 1000 個區塊。[評估實驗](../experiments/README.md)量的是從鏈上入帳到 Gateway 帳本可用的時間（跨鏈 171～210 秒、Gasless 入金中位數 120 秒、一次代理補餘額約 178 秒）。**兩者定義與量測時間不同**：前者是 `safe` 落後 head 的長度，後者是入帳到帳本可用；實驗文件說明規格記錄的是較晚的量測，`safe` 落後隨 RPC 供應商與時間而異 | 無（等待） | 無 |
| PostgreSQL | 鏈下帳本（權威） | 簽發、回報、出金 proof 停止；供應商可憑自存證據自行結算，使用者可 Exit | 同左 | 無（單一資料庫） |
| Redis | 餘額快照投影與限流計數 | 不可用時 GET 放行、POST 端點回 500（沒有濫用防護就不簽發）；快照可由 PostgreSQL 重建，不影響資金 | 重建 | 無 |
| Indexer | 把鏈上事件套用到帳本 | 停滯（進度超過門檻未更新或最近一輪有錯誤）時，Gateway 停止所有簽發與出金；有死信缺口時對受影響帳戶停止（§10） | 供應商自行結算、使用者 Exit | 無 |
| Privy（前端） | 登入：外部錢包與 Email 嵌入式錢包 | 只影響前端登入與簽名；Gateway 與合約不依賴。Email 嵌入式錢包不能簽支出委託與政策（前端限制，§5.1） | 直接以錢包呼叫合約或 Gateway API | 可用外部錢包；前端以外的 SDK 與腳本不依賴 Privy |

### 0.15 已知限制與問題

下表集中規格各處已揭露的殘餘風險與限制；每項的細節與條件以所列章節為準。「緩解」欄只寫規格已寫的做法。

「影響」欄是影響的類型：資金安全（資金可能損失或無法追回）、可用性（資金或服務暫時取不到）、隱私（資訊外洩）、營運（營運者的成本與維運限制）。標示「重點」的三項是本文件判斷最重要的限制：治理集中（owner 單一 EOA、無 timelock）、圈存不在鏈上、爭議無法客觀判定；它們也是 §0.6「不在保證範圍」的前三列。各列內容沒有因此改動。

| 內容 | 影響 | 影響對象 | 緩解 | 章節 |
|---|---|---|---|---|
| owner 為單一 EOA、無 timelock，可即時取走資金、升級或更換簽署者 | 資金安全（重點） | 全體使用者與供應商 | 無（測試網）；timelock 方向見 §0.7 | §1、§12.2 |
| 仲裁者等於 owner，罰沒款進 owner 可領的國庫；協議看不到服務內容，爭議判定受證據限制；證據只上鏈雜湊 | 資金安全（重點） | 開爭議的使用者、被爭議的供應商 | 供應商沉默或仲裁逾期有不依賴 owner 的結案路徑 | §6.1、§6.2 |
| 圈存在鏈下：供應商信任 Gateway 附署代表額度已保留；鏈上遇付款人餘額不足該筆被跳過 | 資金安全（重點） | 供應商 | Gateway 簽發前檢查餘額與曝險；階段二可重送到結算期限 | §5、§18.1 |
| Gateway 已依回報 `X` 釋放後，供應商在階段二以另一份簽名送出不同金額 `Y`（雙簽）：鏈上依 `Y` 扣款，使用者可用餘額可能為負，上界為 `maxCap` | 資金安全 | 使用者 | 任何人可憑兩份簽名罰沒並補償；Gateway 正常時每小時批次就在階段一把 `X` 上鏈 | §3、§6.4 |
| 供應商曝險上限（質押 × 倍數）是 Gateway 鏈下風控，不是鏈上保證 | 資金安全 | 使用者 | 無鏈上機制 | §2、§6.3 |
| 爭議保留額：結算以餘額判斷、不扣保留額，被爭議的供應商可用事先附署的圈存把保留的餘額移走；退款改由質押補足，超過質押記為 `unpaid` | 資金安全 | 開爭議的使用者 | 質押與曝險上限；鏈上收入延遲提領尚未實作 | §6.3 |
| 質押是供應商對所有使用者共用的賠付池：供應商可用分身自我結算、開爭議、保持沉默，由 `autoResolve` 從質押付給分身；也可能繞過 7 天解質押冷卻。爭議退款動用質押沒有同類條件（加了會使兩筆互相沉默的爭議鎖死） | 資金安全 | 其他使用者 | 只有 Gateway 的曝險與風控與鏈下監看；沒有針對這條路徑的鏈上防護 | §6.3 |
| 雙簽補償的質押部分須等 72 小時且無進行中爭議；供應商持續結算會持續延後。補償與爭議共用可爭議額，第三方先領補償會使原金額的爭議 revert（改較低金額重開）。每次罰沒是當下質押的 10%，重複雙簽的懲罰遞減 | 資金安全 | 受害使用者 | 餘額部分不受影響；下架與曝險上限 | §6.4 |
| UUPS 原地升級時，進行中 Exit 的舊挑戰與已結案爭議的退款記帳不會自動帶過去 | 營運 | 進行中的 Exit 與爭議 | 測試網以重新部署處理；原地升級須先遷移或確認沒有進行中者 | §6.4 |
| 暫停期間入帳的款項要等恢復後才能出金（或走 Exit）；`depositFor` 無須許可，任何人可替任一帳戶入金 | 可用性 | 使用者 | Exit 不受 pause 影響 | §3 |
| 使用者要 Exit、撤銷委託或開爭議都是自己送的交易：需要少量 ETH 或第三方代送；爭議另需錢包裡的 USDC 作保證金 | 可用性 | 使用者 | Gasless 代送涵蓋入金與出金；撤銷可由任何人憑簽名代送 | §5.1 |
| 委託憑證的 Exit 挑戰保留全額 `maxCap`（只暫時不可領）；附署與委派金鑰同時被入侵時，凍結上限為整筆 Exit 金額，直到各憑證結算期限或撤銷後約 5 小時 10 分 | 可用性 | 進行 Exit 的擁有者 | 只造成延遲不造成損失；前提是擁有者能在 Gateway 停機時撤銷 | §3 |
| 委派金鑰由代理服務以信封加密保管，可被主機入侵者取走；單機部署下 Gateway 與代理服務同時被入侵等於一台主機被入侵；委託有效期最長 30 天 | 資金安全 | 擁有者 | 合約強制的 `totalCap`、單張上限與期限；最壞損失為所有有效委託的 `totalCap` 加總 | §5.1 |
| 委託撤銷後，界線內的憑證仍可結算（最晚 `revokedAt` 加 5 小時加 `REVOKE_GRACE`）；自然到期後有同樣窗口；已用額度不回沖 | 資金安全 | 擁有者 | 先清空政策的允許清單（不需 gas、立即生效），再鏈上撤銷 | §5.1 |
| 委託憑證可能因委託已撤銷、已到期或額度被用完而無法結算（原因碼 11～16），損失由供應商承擔；SDK 的 `checkOnChain` 只是輔助判斷 | 資金安全 | 供應商 | 誠實的 Gateway 以額度占用避免；真正的保證是 Gateway 附署 | §5.1、§18.3 |
| 代理政策只在 Gateway 與代理服務執行，合約不驗證；`exactHosts` 目前沒有任何元件執行；`exact` 款項不受委託 `totalCap` 限制；一份委託只由一個 Gateway 帳本簽發，沒有跨帳本協調；主控台只允許外部錢包簽委託與政策（前端限制） | 資金安全 | 擁有者 | 擁有者逐張簽 `exact`；單一帳本簽發 | §5.1 |
| 永久無法上鏈的項目由供應商承擔損失，反向沖銷鏈下帳本，國庫不補貼；`AVAILABLE` 可為負，帳戶標記 `deficit` 並停止簽發與出金 | 資金安全 | 供應商、出現差額的帳戶 | 只在確認永久失敗時沖銷（RPC 錯誤或結果未知不算） | §7 |
| 一個資料庫的帳本只對應一個 Vault 部署，重新部署必須使用新資料庫 | 營運 | 營運者 | Gateway 啟動時檢查，不符即拒絕啟動 | §7 |
| Redis 不可用時簽發等 POST 端點回 500；PostgreSQL 或 Indexer 停滯時簽發與出金停止 | 可用性 | 使用者、供應商 | 供應商自行結算、使用者 Exit；快照可重建 | §7、§10 |
| 節點宣稱已有某區塊卻回傳不完整的 logs，不在 Indexer 的處理範圍；來源鏈的漏記沒有對帳兜底 | 資金安全 | 使用者（跨鏈入金） | 目標鏈由三方對帳的 hold 事後擋下；使用者可用交易雜湊登記入金 | §10 |
| Circle 停止服務時在途入金與 Solver 未報銷款項無法完成 | 可用性 | 跨鏈入金的使用者、Solver | 已入帳的餘額不受影響 | §12.8 |
| Solver 墊付後來源鏈重組或訊息始終未被證明，損失由 Solver 自己的流動性承擔；來源鏈的「確認數」是 Gateway 風控而非最終性 | 資金安全 | Solver | 協議不補償；參考 Solver 的風控（確認數、上限、預設不墊付快速轉帳） | §12.8、§12.10 |
| `destinationCaller` 為零地址的燒毀若被搶先接收，USDC 進入 Solver 合約而不入帳，需 owner 以 `sweepUnaccounted` 取回並人工轉交 | 資金安全 | 該筆入金的使用者 | 前端一律設 `destinationCaller` 為本合約；參考 Solver 不墊付這類燒毀 | §12.8 |
| 使用者不能拒絕墊付，也沒有最低實收保護；`maxFee` 與實際 `feeExecuted` 的差額歸墊付的 Solver；Gasless 跨鏈燒毀的代送手續費沒有 `maxFee` 那樣的上限（使用者簽名前看得到金額） | 資金安全 | 跨鏈入金的使用者 | 下限為 `amount − maxFee − 平台費 − 價差`；前端核對 `maxFee` 不超過燒毀金額的 0.25%（前端核對，不是合約規則）；參考 Solver 不墊付證明已出的入金 | §12.4、§12.8 |
| `settle` 要求實際鑄幣等於訊息的 `amount − feeExecuted`，不符即 revert（刻意 fail-closed），該筆款項停住直到合約升級 | 可用性 | 該筆入金的使用者 | 訊息不被消耗，升級後可再 `settle` | §12.8 |
| 目前只支援 EVM 來源鏈；owner 可停用來源 domain，使該鏈在途訊息的 `settle` revert | 可用性 | 跨鏈入金的使用者與 Solver | 重新啟用後照常完成；接入非 EVM 來源鏈前須修改合約 | §12.2、§12.4 |
| 前端對 Gateway 回應的信任：無法分辨參照都正確但邏輯被改過的仿冒 Solver 合約 | 資金安全 | 使用 `/deposit` 頁的使用者 | 需在前端固定 Solver 位址 | §12.8 |
| Gasless：手續費下限是固定金額，gas 高漲時代送者可能虧損，總支出沒有鏈上上限；目標鏈代送預設與結算共用送出者金鑰；來源鏈的代送者在每條來源鏈都需原生代幣；使用者可在送件後搶先使用或取消授權使代送交易 revert | 營運 | 營運者（Gateway） | gas 價格上限（選填）、受理檢查、模擬、每帳戶排隊上限、限流；監控與金鑰內餘額 | §13.5 |
| 代送出金：帳戶簽過的出金請求若改走直接出金，合約不標記為已用，持有出金簽署金鑰者可在有效期內以代送路徑再出一次同額款項（只付給帳戶本人）；每日出金上限是固定窗口，跨重設點最多約兩倍 | 資金安全 | 帳戶 | 款項只付給帳戶本人；要由合約排除需變更 `WithdrawProof` 型別並重新部署 | §13.5 |
| Router 沒有 owner、沒有取回誤轉資金的函式；Zap 報價只是試算，成交不完整時整筆 revert，測試網的池子價格任意 | 資金安全 | 誤轉代幣者、使用 Zap 的使用者 | 改用較小金額或其他路徑 | §13.2、§14 |
| 只支援 EOA，不支援 ERC-1271；只有支援 EIP-3009 的代幣可用於 Gasless 與 `exact` | 可用性 | 智慧合約錢包使用者 | 無 | §1、§13.5 |
| 鏈上結算不驗證 Voucher，供應商可回報高於最後一張 Voucher 的金額（上限 `maxCap`）；公平交換無法完全保證（損失上限為一次呼叫的價格）；402 回應沒有簽名，轉送者可改價（誠實的供應商會拒絕，但浪費一次圈存） | 資金安全 | 使用者與代理 | Voucher 與 Receipt 是爭議證據；代理端花費上限以圈存額度總和計算；每分鐘開新會話的上限 | §15 |
| 供應商「同一憑證只簽一份用量回報」靠持久 store；多個行程各用各的 store 時可能簽出第二份不同金額的回報（可被罰沒） | 資金安全 | 供應商 | 所有處理同一供應商地址的行程共用同一個 store | §15 |
| 證據包的 `bundleHash` 只證明內容與雜湊一致，不證明真實；證據包不含請求與回應原文；代理服務在金鑰銷毀前可補簽 Voucher | 資金安全 | 開爭議的使用者 | 逐項驗證簽名（Voucher 為會話金鑰、Receipt 為供應商） | §15.1 |
| E2EE 只保護內容、不隱藏後設資料（大小、時間、端點、付款人與收款人、金額）；不取代 TLS；供應商長期私鑰外洩時，錄下的請求與回應都能被解開；Registry 公鑰更換需重新註冊 | 隱私 | 使用 E2EE 的使用者與供應商 | 公鑰須從鏈上取得；E2EE 不屬於核心支付協議 | §16 |
| `exact`：沒有 Exit 與爭議保障；一份授權只換一次交付，`settle` 逾時時客戶端拿不到內容，要取得內容須簽新授權，而交易稍後確認時該筆款項已付出；只支援 `eip3009` | 資金安全 | 使用 `exact` 的付款人 | Gateway 的金額上下限、限流與每日預算只限制濫用，不補償 | §18.2 |
| `exact` 的 `settle` 在 1 個確認後就回報 `success`，不等 finality；之後若該交易被重組掉，Gateway 會以同一份授權重送，但付款人可能已轉走資金或取消授權而使重送失敗，資源伺服器卻可能已依 `success` 交付服務 | 資金安全 | 供應商（資源伺服器） | 無；`exact` 沒有 Vault 與爭議保障 | §18.2、§17.6 |
| 委託憑證對沒有更新的第三方驗證者是破壞性變更：舊驗證者會拒絕（安全失敗，不會誤收） | 可用性 | 第三方資源伺服器與 facilitator | 供應商須在 402 宣告 `extra.delegatedSigners` 才會收到委託憑證 | §18.3 |

## 1. 角色、權限與失效後果

| 角色 | 可做的事 | 不能做的事 | 失聯時的後果與退路 | 被入侵或作惡時的後果與退路 |
|------|---------|-----------|------------------|------------------------|
| 使用者（EOA） | 入金、簽 `LockAuthorization`、出金、開爭議（錢包繳保證金）、Exit；簽 `SpendingMandate` 並撤銷（§5.1） | 取回已授權且仍在結算期限內的應付款 | 只影響自己；已簽的 `LockAuthorization` 到期前仍有效，其應付款照常結算 | 私鑰外洩等同帳戶被控（Exit 與出金都是本人的權限，合約沒有社會復原）。作惡：簽出的授權不可撤回，損失上限是簽出的 `maxCap` 加總；惡意爭議使供應商被爭議額最長在 `evidencePeriod + 7 天` 內不可出金，保證金至少 0.1 USDC（§6.1）；不能借 Exit 或出金繞過已簽發的債務（§3） |
| 供應商（EOA，已在 Registry 質押） | 驗證憑證、簽 `UsageReport`、取得收入、回應爭議、階段二自行送鏈結算 | 收取超過 `maxCap` 或未經使用者與 Gateway 附署的款項 | 到期前須回報（Gateway 在 `E + 15 分鐘` 後不再接受）；`E + 4 小時` 後該憑證不可再結算，錯過即失去該筆款項，所以須保存證據並常駐自行結算（§0.6、附錄 B.2） | 對同一憑證簽兩份不同金額可被任何人舉證罰沒（§6.4）；虛報最多 `maxCap`，使用者以爭議追回（§6）；私鑰外洩等同帳戶被控，含 `initiateUnstake` |
| Gateway 附署金鑰 | 對圈存附署（保證鏈下已保留資金）、對結算金額附署（同一把金鑰）；Vault 維護有效附署者集合，可有多把 | 單獨扣款：每筆結算仍需使用者與供應商簽名 | 供應商於階段二憑自存證據自行送鏈（持有結算附署者階段一即可）；使用者以 Exit 取回 | 可對沒有鏈下資金支撐的授權附署，供應商的結算以 `INSUFFICIENT_BALANCE` 失敗；損失以供應商已接受而無法結算的憑證的 `maxCap` 加總為界，使用者以其簽出的 `maxCap` 加總為界。退路：owner 輪替金鑰；撤銷舊金鑰會使它附署過的所有憑證不能結算或挑戰，須等它們都過 `settleDeadline`（§4） |
| Gateway 出金簽署金鑰 | 簽 `WithdrawProof`，金額受鏈上帳戶可用餘額限制，款項只付給該帳戶本人 | 動用他人餘額；單獨把任一帳戶的餘額推出 Vault：直接出金只有帳戶本人能送，代送出金另需帳戶本人 2 小時內、每份只能用一次的出金請求簽名（§13.3）。**例外（§13.5，已揭露）**：帳戶簽過的出金請求若改走直接出金，合約不會把它標為已用，持有此金鑰者可在請求有效期內配新的 `WithdrawProof` 再代送一次，造成第二筆同額出金，款項仍只付給帳戶本人 | Exit（不需要 proof） | 可簽出不扣鏈下圈存的 proof；與其配合的帳戶可提走已被圈存的餘額，使供應商的結算以 `INSUFFICIENT_BALANCE` 失敗，損失以該帳戶未結清憑證的 `maxCap` 加總為界；沒有帳戶本人的簽名，不能把任何帳戶的餘額轉給別人。退路：owner `setWithdrawSigner` 換金鑰 |
| 委派金鑰（支出委託，§5.1） | 在擁有者簽的 `SpendingMandate` 額度內代簽 `LockAuthorization`（`user` 仍是擁有者）與 `SessionKey` | 簽出擁有者的 `WithdrawRequest`、EIP-3009 或入金授權；超過委託的單張上限、總額與期限；持有任何 Vault 角色 | 代理服務停機時無法簽發新的委託憑證；已簽發的憑證照常結算；擁有者仍可自行撤銷（§5.1） | 金鑰外洩：損失上限是擁有者所有有效委託的 `totalCap` 加總（合約強制）。擁有者撤銷（`revokeMandate`／`revokeMandateFor`，不需 Gateway）後，只有界線內的憑證仍可結算（§5.1） |
| 結算代送者（任何人；Gateway 以送出者金鑰與代送者金鑰執行） | 代付 gas 送出已簽名的交易（結算、Exit 挑戰、Gasless、委託登記與撤銷）；收取使用者簽名指定的手續費 | 更改金額或對象（都在簽名內）；持有任何 Vault 角色；`exact` 只能轉出付款人簽名授權的 USDC | 使用者與供應商自行送交易；Gateway 的代送者預設與結算共用同一把金鑰，設定 `GASLESS_RELAYER_KEY` 可分開（§13.5） | 無特權；損失限於金鑰內的原生代幣與已收手續費；可延遲或拒送，不能改動簽名涵蓋的欄位 |
| Gateway 帳本與服務（PostgreSQL、Indexer、API、背景 workers） | 決定誰能取得憑證與出金 proof、何時批次結算、對帳 hold | 改變鏈上餘額或結算規則；偽造他人的簽名 | 見附署金鑰與出金簽署金鑰兩列的退路：供應商自行結算、使用者 Exit；誰能讀到哪些資料見 §0.6「資料可見範圍」 | 改寫帳本等同繞過簽發與出金時的帳本檢查，影響上界同附署金鑰與出金簽署金鑰兩列；對帳 worker 只能事後偵測「帳本高於鏈上」並停止該帳戶（§10） |
| 跨鏈角色（Solver、轉送者、Circle） | 見 §12.2 | 見 §12.2 | 見 §12.2（Circle 停止出證明時，在途款項停住；轉送者停機時使用者自行送 `settle`） | 見 §12.2（Solver 墊錯只損失自己的流動性） |
| owner（治理） | Vault：升級（UUPS）、`setAuthorizedContract`（角色指派）、`setWithdrawSigner`、`setAttestationSigner`／`revokeAttestationSigner`、`setSettlementFeeBps`（上限 10%）、`setDailyWithdrawLimit`（每帳戶每日出金上限，0 為不限制）、`pause()`／`unpause()`（範圍見 §3）、`withdrawTreasury`（領取國庫）。ExitManager：升級、`setChallengePeriod`（12 小時～7 天，且大於 `SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`，只影響之後發起的 Exit）。Dispute：升級、`resolveDispute`（仲裁）、`setEvidencePeriod`（1～7 天）。Registry：升級、`setMinStake`、`setMaxSlashPercentage`、`setDisputeContract`、`setVault`。Solver：升級、`addSolver`／`removeSolver`、`setSourceDomain`（啟用或停用來源 domain）、`setFees`（各上限 3%）、`sweepUnaccounted`（§12.2）。DepositRouter 與 SourceRouter 沒有 owner、不可升級 | 以 `pause()` 暫停逐筆結算或 Exit（`pause()` 不影響這兩條路徑）；以 `setDailyWithdrawLimit` 阻擋 Exit（Exit 不套用每日上限）。但 owner 仍可透過角色指派（`setAuthorizedContract`、`Registry.setVault`／`setDisputeContract`）、更換或撤銷附署者，或升級合約達到相同效果 | 資金、Exit、逐筆結算與委託撤銷不受影響；爭議仍可由 `autoResolve`／`resolveByTimeout` 結案（§6.2）；不能輪替附署者與出金簽署者、升級或領取國庫 | owner 地址由部署參數 `OWNER` 決定（預設為部署者）；合約本身沒有 timelock。測試網為單一 EOA、無 timelock：**可即時取走資金，屬已揭露的信任假設**。較窄的動作各有範圍：`setDailyWithdrawLimit` 設成極小值使所有出金失敗（Exit 不受影響）；`revokeAttestationSigner` 使舊金鑰附署的憑證不能結算；`setSettlementFeeBps` 最多 10% 的結算額進國庫；`resolveDispute` 可依爭議金額把供應商的餘額與質押退給付款人（罰沒受 `maxSlashBps` 限制）。若日後以 timelock 持有 owner，延遲至少應涵蓋 Exit 窗口加結算寬限期 `SETTLEMENT_GRACE`，使用者才來得及退出（目前沒有實作） |

`Vault.sol` 仍保留 `ROLE_PAYMENT_GATEWAY`、`ROLE_CROSS_CHAIN` 兩個角色與其函式，但部署不授予，Gateway 啟動時核對兩者必須是零地址（`chain.verifyDeployment`）；只支援 USDC；只支援 EOA 簽名（不驗 ERC-1271）。
跨鏈入金（§12）不使用 `ROLE_CROSS_CHAIN`：Solver 合約對 Vault 沒有任何角色。

**鏈下元件的介面。** §1 用五張圖說明系統架構：圖一與圖二是鏈下元件，圖三到圖五是鏈上合約。圖一回答「一次付費呼叫與結算經過哪些元件、誰呼叫誰」，圖二回答「管理資料與鏈上事件如何進到各個資料庫」。鏈上合約之間的呼叫與 Vault 角色見圖三，入金路徑見圖四（目標鏈）與圖五（跨鏈）。元件名稱：前端主控台是 `frontend/`；代理服務是 `Backend/agent-service/`；Gateway 是 `Backend/src/`（API、Indexer、workers 是三個行程，共用同一個 PostgreSQL；Redis 由 API 與 workers 使用）；供應商中介層是 `Backend/sdk/provider/`。

**圖一：付款路徑。**

```mermaid
flowchart TB
    MCP["MCP 客戶端"]
    HL["無頭代理（SDK）"]
    FE["前端主控台"]
    AS["代理服務"]
    PV["供應商中介層"]
    ST["供應商本機 store"]
    API["Gateway API"]
    WK["Gateway workers"]
    PG[("Gateway PostgreSQL")]
    CH["目標鏈（Vault）"]

    MCP -->|"MCP 工具呼叫"| AS
    FE -->|"待簽請求與核准"| AS
    FE -->|"簽發憑證"| API
    HL -->|"簽發憑證"| API
    AS -->|"委託模式簽發憑證"| API
    AS -->|"請求與支付憑證"| PV
    HL -->|"請求與支付憑證"| PV
    PV -->|"會話與證據"| ST
    PV -->|"用量回報"| API
    PV -->|"讀鏈、自行結算"| CH
    API -->|"帳本"| PG
    WK -->|"帳本"| PG
    WK -->|"批次結算"| CH
```

這張圖回答：付款時哪些元件互相呼叫。資料傳輸（請求與回應）只在代理端與供應商之間，不經 Gateway；Gateway 只在簽發憑證與用量回報時出現。

| 連線 | 呼叫的介面 | 說明 |
|---|---|---|
| MCP 客戶端 → 代理服務 | `POST /mcp`（Bearer）；OAuth 端點 `/oauth/register`、`/oauth/authorize`、`/oauth/token`、`/oauth/revoke` 與 `/.well-known/*` | Claude 等客戶端經 OAuth 2.1 連線後呼叫付款工具 |
| 前端主控台 → 代理服務 | `/console/siwe/*`、`/console/approvals`、`/console/credentials`、`/console/mandates`、`/console/allowlist`、`/console/clients`、`/console/oauth/*`、`/console/push/*` | 擁有者以 SIWE 登入；Bearer 權杖，不用 cookie |
| 前端主控台 → Gateway API | `POST /auth/macaroon/prepare`、`POST /auth/macaroon` | 手動核准：擁有者的錢包簽 `LockAuthorization`，由瀏覽器直接送 Gateway；代理服務沒有擁有者的金鑰（§5.1 的委託模式除外） |
| 無頭代理 → Gateway API | 同上 | `Backend/sdk/agent`，代理持有自己的金鑰 |
| 代理服務 → Gateway API | 委託模式：同上（以委派金鑰簽）；其餘是唯讀的 `GET /meta`、`/user/{address}/balance`、`/providers`、`/mandates`、`/policies` | 手動核准路徑只讀不寫 |
| 代理服務、無頭代理 → 供應商中介層 | 供應商的 HTTP 端點（`PAYMENT-REQUIRED` 與憑證標頭） | 代理服務一律經 SSRF 防護的連線；SDK 直接連線 |
| 供應商中介層 → Gateway API | `POST /provider/report` | 回應帶結算附署，存進本機 store |
| 供應商中介層 → 目標鏈 | 讀 Vault 與 ExitManager；Gateway 停機時 `Vault.postSettlement` | 附署者是否有效直接讀鏈，不問 Gateway |
| Gateway workers → 目標鏈 | `Vault.postSettlement` 等 | 其他 worker 的呼叫見圖二 |

**圖二：管理與同步。**

```mermaid
flowchart TB
    FE["前端主控台"]
    AS["代理服務"]
    AD[("代理服務 PostgreSQL")]
    PS["瀏覽器推播服務"]
    API["Gateway API"]
    IDX["Gateway Indexer"]
    WK["Gateway workers"]
    PG[("Gateway PostgreSQL")]
    RD[("Redis")]
    CH["目標鏈"]
    SRC["來源鏈"]
    CIR["Circle 證明服務"]

    FE -->|"登入、委託、允許清單"| AS
    FE -->|"查詢、出金、爭議"| API
    AS -->|"唯讀查詢"| API
    AS -->|"會話、委託、訂閱"| AD
    AS -->|"Web Push"| PS
    API -->|"讀寫帳本"| PG
    API -->|"限流、餘額快照"| RD
    IDX -->|"掃描 safe 區塊"| CH
    IDX -->|"帳本與鏡像"| PG
    WK -->|"帳本、對帳"| PG
    WK -->|"投影快照"| RD
    WK -->|"送交易"| CH
    WK -->|"監看燒毀"| SRC
    WK -->|"取得證明"| CIR
```

這張圖回答：哪個行程寫哪個資料庫、誰去讀鏈與送交易。

- PostgreSQL 是鏈下帳本的權威來源；Redis 主要存帳戶餘額快照與限流計數，可由 PostgreSQL 重建（outbox worker 與對帳 worker 負責投影與修復）。
- Indexer 只依鏈上事件寫入帳本與鏈上狀態鏡像，預設只採信 `safe` 區塊（§10）；監看 Vault、Registry、Dispute、ExitManager，跨鏈啟用時再加 Solver。資金效果只來自 Vault 事件。
- workers 包含結算、Exit 挑戰、Gasless 與 exact 代送、跨鏈的來源鏈監看與轉送、Solver 墊付、對帳、過期與回收（細節見 §7～§10、§12、§13）。送出交易的帳戶與角色見 §1 角色表；代送者沒有任何 Vault 角色。
- 代理服務與 Gateway 是兩個獨立的資料庫，各有自己的帳號；代理服務不引用 `Backend/src/`，只引用 `Backend/sdk/`，Gateway 與合約不依賴代理服務。
- 前端主控台另外直接連鏈（錢包送交易）與 Circle 證明服務（Gateway 停機時自行取得跨鏈入金的證明），圖中省略。

**圖三：合約與 Vault 角色。**

```mermaid
flowchart TB
    OWN["owner（單一 EOA）"]
    ACC["使用者與供應商"]
    GW["Gateway 簽署金鑰與代送者"]
    SD["Solver、DepositRouter"]
    D["Dispute"]
    X["ExitManager"]
    R["Registry"]
    V["Vault"]

    OWN -->|"setAuthorizedContract"| V
    D -->|"持有 ROLE_DISPUTE"| V
    X -->|"持有 ROLE_EXIT"| V
    D -->|"slash、compensate"| R
    R -->|"depositFor 等（無角色）"| V
    SD -->|"depositFor（無角色）"| V
    ACC -->|"入金、出金、自行結算"| V
    ACC -->|"requestExit"| X
    ACC -->|"openDispute"| D
    ACC -->|"registerProvider"| R
    GW -->|"postSettlement、WithdrawFor"| V
    GW -->|"challenge"| X
```

這張圖回答：目標鏈的合約（Vault、Registry、Dispute、ExitManager、Solver、DepositRouter；SourceRouter 在來源鏈，見圖五）如何互相呼叫，以及誰持有 Vault 角色。實線是呼叫；圖中把 Solver 與 DepositRouter 畫成同一個方框，兩者都沒有 Vault 角色；兩個刻意不授予的角色見下表。只有 Dispute 與 ExitManager 持有 Vault 角色，其餘合約都只用 Vault 的公開函式。

| Vault 角色 | 持有者 | 該角色可呼叫的函式 |
|---|---|---|
| `ROLE_DISPUTE` | Dispute | `executeDisputeRefund`、`reserveDisputeAmount`、`releaseDisputeAmount`、`reserveDisputeBond`、`releaseDisputeBond` |
| `ROLE_EXIT` | ExitManager | `executeExit` |
| `ROLE_CROSS_CHAIN` | 不授予（刻意） | `creditUser`、`creditTreasury`：不經轉帳就增加餘額 |
| `ROLE_PAYMENT_GATEWAY` | 不授予（刻意） | `debitUserToTreasury`：不經使用者簽名就扣款 |

- 兩個刻意不授予的角色：部署腳本部署完會讀回角色並要求為零地址，Gateway 啟動時也核對，不是零地址就拒絕啟動。入帳一律經 `Vault.depositFor`，所以跨鏈入金與 Gasless 都不需要這兩個角色。
- Registry、Solver、DepositRouter 沒有 Vault 角色。Registry 自己持有供應商的質押 USDC；罰沒與補償時才把 USDC 授權給 Vault，再呼叫 `depositToTreasury`（罰沒款進國庫）或 `depositFor`（補償使用者）。Registry 的 `slash`、`compensate` 只有 Dispute 能呼叫；Registry 另外讀 `Vault.getLastSettledAt`（解除質押時檢查爭議窗口）。
- Dispute 與 ExitManager 另外讀 Vault 的結算紀錄與可用餘額；ExitManager 挑戰時讀 Vault 的附署者集合。這些唯讀呼叫圖中省略。
- 角色之外，Vault 還有兩把由 owner 設定、不屬於角色的簽署身分：附署者（可有多把）與出金簽署者。`Vault.setAuthorizedContract` 是 owner 單方的權限：owner 可以把任何角色指派給任何地址，所以「不授予」是部署事實與啟動核對，不是合約強制；信任假設見上面的 owner 列。
- owner 圖中只畫角色指派。五個可升級合約（Vault、Registry、Dispute、ExitManager、Solver）的升級與各自的參數設定都是 owner 的權限；DepositRouter 與 SourceRouter 沒有 owner、不可升級。
- 公開函式（任何人可呼叫）：`deposit`、`depositFor`、`depositToTreasury`、`postSettlement`、`providerWithdrawFor`／`userWithdrawFor`（需帳戶本人簽名的同意）、`registerMandate`、`revokeMandateFor`。

**圖四：目標鏈的入金路徑。** 這張圖回答：USDC 在目標鏈上有哪幾條路進到 Vault。

```mermaid
flowchart TB
    USER["使用者（EOA）"]
    RL["Gateway 代送者"]
    DR["DepositRouter"]
    UNI["Uniswap v3"]
    V["Vault"]

    USER -->|"deposit"| V
    USER -->|"zapAndDeposit"| DR
    RL -->|"depositWithAuthorization"| DR
    DR -->|"exactInput"| UNI
    DR -->|"depositFor"| V
```

| 路徑 | 圖中的呼叫 | 說明 |
|---|---|---|
| 同鏈入金 | 使用者 → `Vault.deposit` | 直接入金 |
| 同鏈 Gasless | 代送者 → `DepositRouter.depositWithAuthorization` → `Vault.depositFor` | 使用者簽 USDC 的 EIP-3009 授權，代送者付 gas（§13） |
| 同鏈 Zap | 使用者 → `DepositRouter.zapAndDeposit` → Uniswap v3 → `Vault.depositFor` | 使用者自己送出，換成 USDC 後入金（§14） |

**圖五：跨鏈入金路徑。** 這張圖回答：USDC 如何從來源鏈燒毀後進到目標鏈的 Vault。規則見 §12。

```mermaid
flowchart TB
    USER["使用者（EOA）"]
    RL["Gateway 代送者"]
    CR["Gateway 轉送者"]
    SV["白名單 Solver"]
    CIR["Circle 證明服務"]
    subgraph SRCC["來源鏈"]
        SR["SourceRouter"]
        UNI["Uniswap v3"]
        TM["TokenMessengerV2"]
    end
    subgraph DSTC["目標鏈"]
        SOL["Solver"]
        MT["MessageTransmitterV2"]
        V["Vault"]
    end

    USER -->|"zapAndBurn"| SR
    RL -->|"burnWithAuthorization"| SR
    SR -->|"exactInput"| UNI
    SR -->|"depositForBurnWithHook"| TM
    USER -->|"depositForBurnWithHook"| TM
    TM -.->|"燒毀訊息"| CIR
    CR -->|"settle"| SOL
    SV -->|"fulfillIntent"| SOL
    CIR -.->|"證明"| CR
    SOL -->|"receiveMessage"| MT
    SOL -->|"depositFor、depositToTreasury"| V
```

| 步驟 | 圖中的呼叫 | 說明 |
|---|---|---|
| 燒毀 | 使用者直接呼叫 `TokenMessengerV2`，或經 `SourceRouter`（`zapAndBurn`、代送者的 `burnWithAuthorization`） | 來源鏈上完成；Circle 對燒毀訊息出具證明 |
| 入帳 | 任何人（通常是 Gateway 的 `cctpRelayer`，以送出者金鑰送出）呼叫 `Solver.settle` → `Vault.depositFor` | 白名單 Solver 可先 `fulfillIntent` 墊付，之後由 CCTP 鑄出的 USDC 報銷 |

- Uniswap v3 是各鏈上的 SwapRouter02：DepositRouter 在目標鏈用（圖四），SourceRouter 在來源鏈用（圖五）。多條來源鏈各有一份 SourceRouter 與 TokenMessengerV2。
- 圖中的「Gateway 代送者」是 `gaslessRelayer`，送 `burnWithAuthorization` 用來源鏈代送者金鑰（未設定時沿用代送者金鑰，再未設定則用送出者金鑰）；「Gateway 轉送者」是 `cctpRelayer`，送 `Solver.settle` 用送出者金鑰（§12.2）。兩者都沒有任何 Vault 角色，也改不了簽名涵蓋的欄位（§13）。
- x402 的 `exact` scheme 不經本專案的任何合約：USDC 依付款人的簽名直接轉給收款方（§18），所以圖中沒有它。

### 1.1 USDC 離開 Vault 的路徑與所需授權

審查資金安全時要回答的問題是「有哪些函式能讓 USDC 離開 Vault，各需要誰的簽名或角色」。下表逐一列出（逐項取自合約中會呼叫 `transfer` 的函式）。Vault 內的 USDC 只有前四列的六個函式能離開；第五列是 Registry 的質押，不在 Vault 內。

| 路徑（函式） | 誰能送交易 | 需要的簽名或角色 | 受 pause | 受每日上限 | 款項給誰 | 另受的上限 |
|---|---|---|---|---|---|---|
| `Vault.userWithdraw`、`providerWithdraw` | 帳戶本人（`msg.sender` 就是帳戶） | 出金簽署金鑰對 `WithdrawProof{account, amount, token, deadline, nonce}` 的簽名；nonce 未用、`deadline` 未過 | 受 | 受（以帳戶計） | `msg.sender` | 可用餘額（餘額減爭議保留額） |
| `Vault.userWithdrawFor`、`providerWithdrawFor` | 任何人（Gateway 代送） | 同上，另需帳戶本人對 `WithdrawRequest` 的簽名：2 小時內、不晚於區塊時間 300 秒以上、每份只能用一次 | 受 | 受（以帳戶計） | 參數指定的帳戶本人 | 可用餘額 |
| `ExitManager.finalizeExit`、`finalizeExitWithRelease` → `Vault.executeExit` | 帳戶本人（ExitManager 以 `msg.sender` 為帳戶）；`executeExit` 只認 `ROLE_EXIT` 持有者 | 不需要 proof；先 `requestExit`，且 `now ≥ claimableAt` | 不受 | 不受 | 帳戶本人 | `min(申報額, 可用餘額 − 仍有效的挑戰額)`；為 0 時 revert |
| `Vault.withdrawTreasury(amount, to)` | owner | `onlyOwner` | 不受 | 不受 | owner 指定的 `to` | 國庫餘額（結算費與罰沒款） |
| `Registry.completeUnstake` | 供應商本人 | 質押存放在 Registry，不在 Vault 內。冷卻 7 天期滿、沒有進行中的爭議、沒有延後中的雙簽補償、最後一筆結算已超過 72 小時 | Registry 不讀 pause | 不適用 | `msg.sender` | 當下的質押額 |

- 一般出金兩條共用同一個內部函式，Vault 不檢查帳戶是否為已註冊供應商；`user`／`provider` 只是事件名稱不同。
- 同一份 `WithdrawProof` 的 nonce 在 Vault 內只能用一次；`*For` 的同意簽名另以 digest 記為已用（細節見 §13.3、§13.5 的已知例外）。
- 每日上限預設為 0（不限制）；設定後以帳戶為單位、固定 24 小時窗口，只限制上表前兩列（§2、§13.5）。
- Vault 以外還有三個會轉出 USDC 的函式，與 Vault 的帳務分開：`Solver.withdrawLiquidity`（有流動性記帳的 Solver 提走自己的流動性，被移出白名單後仍可）、`Solver.sweepUnaccounted`（owner 取走帳外餘額）、DepositRouter／SourceRouter 把使用者簽名指定的手續費付給 `feeRecipient`（沒有指定時付給送出交易的人）。見 §12、§13。

**不轉出 USDC、只移動 Vault 內帳的函式**（款項仍在 Vault 內，之後要經上表的路徑才離開）。需要 `ROLE_CROSS_CHAIN`、`ROLE_PAYMENT_GATEWAY` 的 `creditUser`、`creditTreasury`、`debitUserToTreasury` 是不使用的凍結模組，部署不授予（角色表見前面「圖三：合約與 Vault 角色」）：

| 函式 | 誰能送交易 | 授權 | 帳的變動 | 受 pause |
|---|---|---|---|---|
| `postSettlement` | 任何人 | 使用者（或登記的委派金鑰）簽 `LockAuthorization`、圈存附署、供應商簽 `UsageReport`；階段一另需結算附署（§3、§4） | 使用者 −金額；供應商 +（金額 − 手續費）；國庫 +手續費 | 不受 |
| `executeDisputeRefund` | Dispute 合約（`ROLE_DISPUTE`）；由 `resolveDispute`（owner）、`autoResolve`、`slashEquivocation`、`claimEquivocationCompensation` 觸發 | 角色 | 供應商可用餘額 −實付額；使用者 +實付額；不足部分由 Registry 質押經 `depositFor` 補 | 不受 |
| `releaseDisputeBond` | Dispute 合約 | 角色 | 保證金（開爭議時自錢包轉入、不在使用者餘額內）記入退還對象或供應商的 **Vault 餘額**，不是退回錢包 | 不受 |
| `reserveDisputeAmount`、`releaseDisputeAmount` | Dispute 合約 | 角色 | 只改保留額，不動餘額；保留額內的餘額不能出金或 Exit | 不受 |
| `deposit`、`depositFor`、`depositToTreasury`、`reserveDisputeBond` | 前三者任何人；`reserveDisputeBond` 只有 Dispute | 前三者無須許可；`reserveDisputeBond` 需 `ROLE_DISPUTE` | 轉入（不是轉出） | `deposit` 受；其餘不受 |
| `Registry.slash`、`Registry.compensate` | Dispute 合約 | Registry 的 `onlyDispute`（呼叫者須是 `setDisputeContract` 設定的 Dispute），不是 Vault 角色 | 質押 USDC 從 Registry 轉入 Vault：罰沒經 `depositToTreasury` 進國庫，補償經 `depositFor` 記給使用者 | 不受 |

### 1.2 `pause()` 的完整影響範圍

owner 呼叫 `Vault.pause()` 後，只有 Vault 內標了 `whenNotPaused` 的六個函式被擋。其他合約沒有任何 pause 檢查（`Vault.isPaused()` 只是公開的讀取函式，沒有合約或 Gateway 讀它）。

| 合約 | 被擋的函式 | 不受影響的函式 |
|---|---|---|
| Vault | `deposit`、`userWithdraw`、`providerWithdraw`、`userWithdrawFor`、`providerWithdrawFor`、`registerMandate` | `depositFor`、`depositToTreasury`、`postSettlement`、`revokeMandate`、`revokeMandateFor`、`withdrawTreasury`、`executeExit`、`executeDisputeRefund`、`reserveDisputeBond`、`reserveDisputeAmount`、`releaseDisputeAmount`、各 `set*` 與附署者管理函式、`unpause` |
| ExitManager | 無 | `requestExit`、`cancelExit`、`challenge`、`releaseChallenges`、`finalizeExit`、`finalizeExitWithRelease` |
| Dispute | 無 | `openDispute`、`submitEvidence`、`resolveDispute`、`autoResolve`、`resolveByTimeout`、`slashEquivocation`、`claimEquivocationCompensation` |
| Registry | 無 | `registerProvider`、`updateProvider`、`initiateUnstake`、`completeUnstake`、`slash`、`compensate` |
| Solver、DepositRouter、SourceRouter | 無（入帳都經 `Vault.depositFor`／`depositToTreasury`，這兩個函式不受 pause） | `fulfillIntent`、`settle`、`depositWithAuthorization`、`zapAndDeposit` 等 |

- 暫停期間入帳的款項（含 Gasless 入金、Zap、跨鏈入金、爭議的質押補償）照常記入，要等 `unpause` 後才能一般出金，或走 Exit 取回。
- Gateway 不偵測 pause：暫停期間仍會簽出金 proof 並從帳本扣入保留（`WITHDRAW_PENDING`）；帳戶自行送出會 revert，Gateway 代送的請求重試達上限後標為 `FAILED`，proof 逾期後由 `reclaimCron` 在 finality 區塊確認 nonce 未使用才退回可用餘額（§9、§13.4）。Indexer 只把 `Paused`、`Unpaused` 記為治理事件並告警。
- 要阻擋 Exit 或逐筆結算，`pause()` 做不到；owner 另有升級與角色指派等手段（§0.6、§0.7），不屬本節。

### 1.3 資金流

§0.2 的圖只有入金、結算、出金的正常路徑；Exit、爭議（保證金、退款、罰沒、補償）、跨鏈入金、國庫與質押的款項各走哪條路，散在 §3、§6、§12 與合約程式。審查者要確認「USDC 實際在哪個合約」與「哪些只是 Vault 內的記帳」，才能核對償付（§0.6 的 S4）。這一節用兩張圖回答：第一張是合約之間真正的 USDC 移動，第二張是 Vault 內部只改記帳的移動。

**圖：USDC 實際停在哪裡、怎麼在合約之間移動。** 每條線都有一筆真實的 USDC 轉帳。實線是目標鏈（Base Sepolia）上的轉帳，虛線是跨鏈燒毀與 Circle 在目標鏈鑄幣。

```mermaid
flowchart TB
    W["使用者錢包"]
    PW["供應商錢包"]
    RL["feeRecipient（通常是代送者）"]
    DR["DepositRouter"]
    TM["來源鏈 TokenMessengerV2"]
    S["Solver 合約"]
    SO["Solver 營運者錢包"]
    V["Vault"]
    R["Registry"]
    OW["owner 指定地址"]

    W -->|"deposit、depositFor"| V
    W -->|"EIP-3009 或 Zap"| DR
    DR -->|"depositFor"| V
    DR -->|"手續費"| RL
    W -.->|"燒毀 USDC"| TM
    TM -.->|"Circle 證明後鑄幣"| S
    SO <-->|"存入與提走流動性"| S
    S -->|"depositFor、depositToTreasury"| V
    V -->|"出金、Exit"| W
    V -->|"出金"| PW
    W -->|"爭議保證金"| V
    PW <-->|"質押與解除質押"| R
    R -->|"補償、罰沒"| V
    V -->|"withdrawTreasury"| OW
```

**這張圖回答：** 哪些合約持有 USDC，款項從哪來、到哪去。

| 合約 | 持有的 USDC | 對應的記帳 | 離開的方式 |
|---|---|---|---|
| Vault | 全體使用者與供應商餘額、國庫、爭議保證金 | `_userBalances`、`_treasuryBalance`、`_bonds` | 出金（需 Gateway 簽的 `WithdrawProof`）、Exit、`withdrawTreasury`（owner）；結算、退款、保證金釋放只改記帳，不轉 USDC |
| Registry | 各供應商的質押 | `stakeAmount` | `completeUnstake`、補償、罰沒（兩者都轉進 Vault） |
| Solver | 各 Solver 的流動性，加上沒有對應記帳的帳外餘額（§12.4） | `liquidity`、`_totalLiquidity` | 墊付轉進 Vault、`withdrawLiquidity`、owner 的 `sweepUnaccounted`（上限為合約餘額減流動性總和） |
| DepositRouter、SourceRouter | 不持有：同一筆交易內收款並轉出 | 無 | 不適用（沒有 owner、沒有管理函式） |
| Dispute、ExitManager | 不持有：只呼叫 Vault 與 Registry | 無 | 不適用 |

各路徑的流向（括號為規格章節）：

| 路徑 | USDC 的移動 | 備註 |
|---|---|---|
| 同鏈入金（§3） | 使用者錢包 → Vault；餘額記給受益人 | `deposit` 受 pause 限制；`depositFor` 無須許可，不受 pause 影響 |
| Gasless 入金（§13.2） | 使用者錢包 → DepositRouter →（`fee`）簽名指定的收款人、（其餘）Vault | 手續費不經過 Vault；經 Gateway 送件時收款人是代送者 |
| Zap（§14） | 其他代幣 → Router → Uniswap v3 換成 USDC → Vault（同鏈）或燒毀（跨鏈） | Vault 仍只持有 USDC |
| 跨鏈入金，有 Solver 墊付（§12.3） | 來源鏈：使用者錢包 → TokenMessengerV2（燒毀）。目標鏈：Solver 流動性 → Vault（`userAmount` 記給受益人、`platformFee` 記入國庫）；之後 Circle 鑄出的 USDC 進 Solver，補回流動性（含價差） | 墊付與 `settle` 誰先上鏈都不會雙付 |
| 跨鏈入金，直接入帳（§12.3） | 燒毀同上；Circle 鑄出的 USDC 進 Solver → Vault（扣平台費後記給受益人） | 沒有 Solver 墊付時，或內容相同的另一筆入金 |
| 結算（§5） | 無 USDC 移動：付款人餘額減 `amount`，供應商餘額加 `amount − fee`，國庫加 `fee` | `settlementFeeBps` 預設 0 |
| 出金（§13.3） | Vault → 帳戶錢包本人 | 代送者只付 gas，款項只付給帳戶本人 |
| Exit（§3） | Vault → 帳戶錢包本人（`ExitManager` 呼叫 `Vault.executeExit`） | 金額為 `min(申報額, 可用餘額 − 仍有效的挑戰額)` |
| 爭議保證金（§6.1） | 使用者**錢包** → Vault（不動用其 Vault 餘額）；結案時記給付款人（退還）或供應商（沒收） | 記帳歸對象，不另外轉出 USDC |
| 爭議退款與雙簽補償（§6.2～§6.4） | 先由供應商的 Vault 可用餘額記給付款人；不足的部分由 Registry 質押轉進 Vault（`depositFor` 付款人） | 仍不足記為 `unpaid` |
| 罰沒（§6.2、§6.4） | Registry 質押 → Vault 國庫（`depositToTreasury`） | 不滯留在 Registry |
| 質押（§6.5） | 供應商錢包 → Registry；解除質押時 Registry → 供應商錢包 | 解除受冷卻、爭議窗口與延後補償限制 |
| 國庫（§0.7） | Vault 內的 `_treasuryBalance` → owner 指定的地址 | 來源：結算費、跨鏈平台費、罰沒款；只有 owner 能提領 |
| `exact`（§18.2） | 付款人錢包 → `payTo`（USDC 的 `transferWithAuthorization`，Gateway 的代送者付 gas） | **不經 Vault**，沒有 Exit 與爭議保障 |

**圖：Vault 內部的記帳。** 下圖的方框都在同一個合約裡，線只改記帳，不轉 USDC；與外部的線才是真實的 USDC 進出（上一張圖）。`外部` 代表錢包、Router 與 Solver。

```mermaid
flowchart TB
    EX["外部（錢包、Router、Solver）"]
    REG["Registry 質押"]
    OUT["帳戶錢包"]
    OW["owner 指定地址"]
    subgraph VAULT["Vault 內帳（USDC 都在合約裡）"]
        UB["付款人餘額"]
        PB["供應商餘額"]
        BD["爭議保證金"]
        TR["國庫"]
    end

    EX -->|"入金"| UB
    UB -->|"結算：金額"| PB
    PB -->|"結算費"| TR
    EX -->|"平台費（跨鏈）"| TR
    PB -->|"爭議退款"| UB
    REG -->|"質押補償"| UB
    REG -->|"罰沒"| TR
    EX -->|"保證金（來自錢包）"| BD
    BD -->|"退還付款人"| UB
    BD -->|"沒收歸供應商"| PB
    UB -->|"出金、Exit"| OUT
    PB -->|"出金"| OUT
    TR -->|"withdrawTreasury"| OW
```

**這張圖回答：** 一筆錢在 Vault 裡可能被改記到哪裡。補充：

- 付款人餘額與供應商餘額是同一個 `_userBalances` 映射（每個地址一個餘額，角色不分帳，§7）；圖中分開畫只是為了標示方向。
- 爭議保留額（`reserved`）不是上圖的任何一格：它只是對供應商餘額的限制（保留額不可出金或 Exit），本身不移動款項。
- 國庫的錢只進不出，直到 owner 呼叫 `withdrawTreasury`（國庫的來源與權限見 §0.7）。
- 鏈下帳本的 `LOCKED`、`SPENT_UNPOSTED` 等分桶（§7）不是 USDC 的位置：Vault 沒有圈存概念，圈存只存在 Gateway 的帳本。
- 償付（§0.6 的 S4）：Vault 持有的 USDC 等於上圖四格的加總；Registry 持有的 USDC 等於各供應商剩餘質押的加總。

## 2. 參數

| 參數 | 值 | 位置 |
|------|----|------|
| `MAX_MACAROON_TTL` | 3600 秒 | Vault 常數：用於委託憑證的期限界線與 Exit 窗口；Vault 不用它限制一般憑證的 `expiresAt`（該限制在 Gateway 的 `MACAROON_MAX_TTL` 與供應商 SDK，見 §0.4） |
| `REPORT_GRACE` | 900 秒 | Gateway 設定 `REPORT_GRACE_SECONDS`；啟動時核對必須小於 `SETTLEMENT_GRACE`，且 `MACAROON_MAX_TTL` 不得大於鏈上 `MAX_MACAROON_TTL` |
| `SETTLEMENT_GRACE` | 2 小時 | Vault 常數 |
| `SELF_SETTLE_WINDOW` | 2 小時 | Vault 常數（階段二：`SETTLEMENT_GRACE` 結束後，供應商可不經 Gateway 自行送鏈的期間，稱自行結算窗口） |
| `REVOKE_GRACE` | 10 分鐘 | Vault 常數（支出委託，§5.1）：涵蓋 Gateway 讀到撤銷的延遲與時鐘誤差 |
| `MAX_MANDATE_DURATION` | 30 天 | Vault 常數（支出委託）：登記時 `expiresAt ≤ now + 30 天` |
| `RELAY_CONSENT_WINDOW`、`RELAY_CONSENT_MAX_SKEW` | 2 小時、300 秒 | Vault 常數（代送出金的同意，§13.3） |
| `MAX_SETTLEMENT_FEE_BPS` | 1000 | Vault 常數 |
| `settlementFeeBps` | 預設 0 | Vault 參數（owner） |
| 每日出金上限 | 預設 0（不限制）；部署腳本不設定 | Vault 參數（owner，`setDailyWithdrawLimit`）：每個帳戶各自計算，限制一般出金與代送出金，不限制 Exit；固定 24 小時窗口（§13.5） |
| `DISPUTE_WINDOW` | 72 小時，自 `postedAt` | Dispute 常數 |
| `evidencePeriod` | 1～7 天，預設 2 天（Base Sepolia 測試網部署為 1 天） | Dispute 參數（owner） |
| `ARBITRATION_PERIOD` | 7 天，自證據期結束 | Dispute 常數 |
| 爭議保證金 | `max(100000, disputedAmount / 10)`（整數除法，最小單位；`MIN_BOND = 100000`、`BOND_DIVISOR = 10`） | Dispute |
| `EQUIVOCATION_SLASH_BPS` | 1000（質押的 10%，另受 `maxSlashBps` 限制） | Dispute 常數 |
| `maxSlashBps` | 預設 5000 | Registry 參數（owner） |
| `challengePeriod` | 12 小時～7 天，且必須 > `SETTLEMENT_GRACE + SELF_SETTLE_WINDOW` | ExitManager 參數（owner） |
| 解質押條件 | `Registry.completeUnstake` 的四個條件（冷卻 `COOLDOWN_PERIOD` 7 天等）需同時成立，見 §6.5 | Registry |
| 供應商曝險上限 | `質押 × PROVIDER_EXPOSURE_MULTIPLIER`（預設 10）；Gateway 風控，不是鏈上保證 | Gateway 設定 |

金額一律為 USDC 最小單位（6 位小數）的整數；API 以字串傳遞。

Gateway 的主要設定（預設值，環境變數見 `Backend/src/core/config.js`）：

| 設定 | 預設 | 說明 |
|------|------|------|
| 憑證 TTL | 預設 600 秒，範圍 60～3600 秒；委派金鑰簽的憑證上限 900 秒（`MACAROON_DELEGATED_MAX_TTL`） | `MACAROON_DEFAULT_TTL`、`MACAROON_MAX_TTL` |
| `prepare` 逾時 | 120 秒 | PREPARED 紀錄逾時未簽發即取消 |
| 結算觸發 | 每小時一次；每批最多 50 項（啟動時依 gas 與 calldata 上限檢查）、每次最多 40 批 | `SETTLEMENT_INTERVAL_MS`、`SETTLEMENT_BATCH_SIZE`、`SETTLEMENT_MAX_BATCHES_PER_RUN` |
| 出金 proof | 有效 1 小時；最低 1 USDC；到期後再等 300 秒（且 finality 區塊時間已過期限）才回收 | `WITHDRAW_PROOF_TTL`、`WITHDRAW_MIN_AMOUNT`、`WITHDRAW_RECLAIM_MARGIN` |
| 簽名時間窗 | ±300 秒（與伺服器時間相差不超過，前後對稱） | `SIGNATURE_WINDOW_SECONDS`（出金請求、`AuthQuery`） |
| Indexer | finality 預設 `safe`；一輪最多掃 2000 個區塊；保留最近 256 個區塊 hash；停滯門檻 60 秒；落後容許 5 個區塊 | `INDEXER_*` |

部署參數：`foundry/script/Deploy.s.sol` 的預設值為 `MIN_STAKE` 100 USDC、`MAX_SLASH_BPS` 5000、`evidencePeriod` 2 天、`challengePeriod` 12 小時、`settlementFeeBps` 0，
只在本機（31337）與測試網（84532、11155111）使用；其他 chainId 必須以環境變數明確指定每個參數，否則部署失敗。Base Sepolia 測試網的實際值由 `Backend/scripts/testnet/deploy.js` 設定：
`MIN_STAKE` 10 USDC、`evidencePeriod` 1 天（合約下限）、`challengePeriod` 12 小時、`settlementFeeBps` 0；這些是目前部署（核心部署區塊 66977712）由 `foundry/deployments/84532.json` 讀回的值，與前次部署相同。

## 3. 時間線

以 `E = auth.expiresAt` 為基準：

```
簽發            E            E+15m          E+2h                 E+4h
 |--- 憑證有效 ---|-- 回報期限 --|              |                    |
 |<----------- 階段一：需 Gateway 結算附署 ----->|<- 階段二：供應商 ->|  之後：不可再結算
 |                                             |   可自行送鏈        |  未結算圈存釋放
```

| 時點 | 規則 |
|------|------|
| `now ≤ E` | 憑證有效；供應商可提供服務 |
| `now ≤ E + REPORT_GRACE` | Gateway 接受 `UsageReport`。接受後回傳結算附署與完整證據包（§9） |
| `now ≤ E + SETTLEMENT_GRACE`（階段一） | 鏈上結算必須附 Gateway 結算附署。任何人可代送；合約對階段一沒有下限，取得結算附署後即可送 |
| `E + SETTLEMENT_GRACE < now ≤ E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`（階段二） | 鏈上結算不需結算附署；仍需使用者簽名、圈存附署、供應商簽名 |
| `now > E + 4h`（`settleDeadline`） | 該憑證永遠不能再結算，債務消滅 |

**圖一：結算時間窗。** 這張圖回答：憑證到期（`E`）之後，Gateway 與供應商各在什麼時候可以結算。各時點的規則見上方「時點」表；階段一涵蓋簽發到 `E + 2h`。

```mermaid
flowchart TB
    T0["簽發"]
    T1["E：憑證到期"]
    T2["E+15m：回報截止"]
    T3["E+2h：階段一結束"]
    T4["E+4h：settleDeadline"]
    T5["不可再結算"]

    T0 -->|"憑證有效"| T1
    T1 -->|"回報期限 15 分鐘"| T2
    T2 -->|"結算要結算附署"| T3
    T3 -->|"供應商可自行送鏈"| T4
    T4 --> T5
```

圖中各段對應：`E` 到 `E+15m` 是 `REPORT_GRACE`（Gateway 仍接受用量回報）；到 `E+2h` 是 `SETTLEMENT_GRACE`（階段一，鏈上結算必須附 Gateway 結算附署）；`E+2h` 到 `E+4h` 是 `SELF_SETTLE_WINDOW` 2 小時（階段二，供應商可不經 Gateway 自行送鏈）；`E+4h` 之後該憑證永遠不能再結算，未結算的圈存釋放。`REPORT_GRACE` 是 Gateway 的設定值，其餘為 Vault 與 Dispute 的常數。

**圖二：爭議窗口。** 這張圖回答：使用者何時還能對一筆已結算的款項開爭議。爭議窗口與 `E` 無關，自該筆結算上鏈的時間（`postedAt`）起算。

```mermaid
flowchart TB
    DP["postedAt：結算上鏈"]
    DW["72 小時後：窗口關閉"]

    DP -->|"DISPUTE_WINDOW 72 小時"| DW
```

窗口關閉後不可再對這筆開爭議。Exit 的 `claimableAt`、爭議的證據期與仲裁期見後文的各圖。

**圈存釋放規則（鏈下，唯一規則）**：

1. Gateway 在回報期限內接受回報金額 `X`（`0 ≤ X ≤ maxCap`）：立即消費 `X`、釋放 `maxCap − X`。`X = 0` 時全額釋放、不送鏈上。
2. 回報期限內沒有回報：圈存保留到 `settleDeadline`。期間若鏈上出現該憑證的結算紀錄（供應商自行送鏈金額 `Y`），依紀錄消費 `Y`、釋放 `maxCap − Y`；否則在 `settleDeadline` 後全額釋放。
3. 不存在「`SETTLEMENT_GRACE`（階段一）一結束就無條件退款」。規則 2 的等待是兩階段結算的必然結果：供應商在 `E + 4h` 前都可能合法送鏈。

**規則 1 的殘餘風險**：Gateway 已依 `X` 釋放餘額後，供應商在階段二以另一份簽名送出 `Y ≠ X`。這構成雙簽（§6.4）：鏈上依 `Y` 扣款，
Indexer 依鏈上事實入帳差額，使用者可用餘額可能為負並被標記；任何人可憑兩份簽名罰沒供應商並補償使用者。上界為 `maxCap`。
Gateway 正常運作時在階段一內（每小時批次）就會把 `X` 上鏈，之後同一 `macaroonId` 不能再結算。

**Exit 與結算**：`claimableAt = requestedAt + MAX_MACAROON_TTL + challengePeriod`，且 `challengePeriod > 4h`。
發起 Exit 前簽發的憑證，若期限不超過 `MAX_MACAROON_TTL`，其 `settleDeadline ≤ requestedAt + 1h + 4h < claimableAt`，因此全部債務都能在可領取前由 Gateway 或供應商送鏈，
不需要挑戰：到領取時它們不是已上鏈扣款，就是債務已消滅。使用者一次 Exit 即可領走扣除已結算債務後的全部餘額。
這個「若」不是合約強制的：Vault 不檢查一般憑證的 `expiresAt`，期限上限來自 Gateway 的 `MACAROON_MAX_TTL`（簽發與 `/x402/verify`）與供應商 SDK 的 `ttl_too_long`；期限超過的憑證，`settleDeadline` 可能不早於 `claimableAt`，鏈上的兜底是下述的 `ExitManager.challenge`（需要有人送出）。
`requestExit(amount)` 的 `amount` 不得超過當下可用餘額（餘額減去爭議保留額）；每個帳戶同時只能有一筆進行中的 Exit，本人可用 `cancelExit()` 取消，之後可再發起。合約不凍結餘額：等待期間鏈上出金仍可用（持有有效的 `WithdrawProof` 即可）。但 Gateway 在帳戶有進行中的 Exit 時不簽發新的出金 proof（`EXIT_IN_PROGRESS`；以同一份簽名重試可取回已簽發且仍有效的同一張）。
**挑戰**只適用於結算期限不早於 `claimableAt` 的圈存（`expiresAt + 4h ≥ claimableAt`），也就是領取當下債務仍可能未結算者；
正常情況下只會出現在 Gateway 於使用者發起 Exit 很久之後仍簽發憑證，或憑證期限超過 `MAX_MACAROON_TTL`（Gateway 與 SDK 的限制失效）時（Gateway 在 Exit 進行中與 Indexer 停滯時都停止簽發）。
結算期限較早的圈存不可用來挑戰（`Exit__DebtResolvesBeforeClaim`，否則只會多扣使用者）。
`challenge(account, auths, userSigs, gatewaySigs)` 任何人可呼叫，每筆必須：`auth.user` 是該帳戶、`chainId` 相符、使用者本人簽名（或登記的委派金鑰，見下）、有效的圈存附署；任一筆不符就 revert（挑戰者需先逐筆模擬）。
已在鏈上結算的項目直接略過（債務已扣款，避免模擬後才被結算的單筆讓整批失敗）；同一 `macaroonId` 在同一筆 Exit 只計一次。

**委託憑證的挑戰（支出委託，§5.1）**：委派金鑰簽的憑證同樣可以挑戰，規則與擁有者簽的相同，另受委託約束。
依本節前面所述，Exit 前簽發的憑證本來就會在可領取前結算或消滅；這條路徑只處理 Exit 之後仍被簽發的情況（例如 Indexer 落後），不是主要的防線。

- 資料來源：ExitManager 以 Vault 的單一 view `delegatedChallengeView(auth, userSig)` 一次取得委託的全部資料（不必分別讀委託、撤銷時間與已用額度）。
  簽名者不是這個帳戶登記的委派金鑰時，與簽名無效相同（`Exit__InvalidUserSignature`）。
- 靜態檢查（不依賴區塊時間，結果不會隨時間改變）不過就 revert（`Exit__MandateRejected`，reason 11 擁有者不符、12 超過單張上限、16 憑證期限落在委託期間之外）。
  挑戰時**不要求** `block.timestamp ≥ validAfter`（13）：之後結算時可能成立。
- 保留額：委派簽名的挑戰與擁有者簽的一樣**保留全額 `maxCap`**，不受委託 `totalCap` 限制，也沒有逐份委託的額度記帳。
  理由：逐份委託的額度上限會讓被略過的憑證少保留；而以「額度用完」提早釋放，擁有者可在綁定供應商持有的本人簽名憑證之後，自己用完陷阱委託的額度把它釋放。
- **略過、不 revert、不標記為已挑戰**：只有兩種情形，委託已撤銷而且這張憑證超出撤銷界線（之後必定結算不了，原因碼 14），或委託額度已用完（`mandateSpent ≥ totalCap`，再也結算不了任何憑證），
  都不計入保留額，並發出 `MandateChallengeSkipped(account, exitId, macaroonId, mandateHash, why)`（`why`：1 超出撤銷界線、3 額度已用完；2 為已停用的舊值，不再發出）。
  先送的挑戰不會讓後送的整批失敗。被略過的憑證沒有被標記為已挑戰，之後仍可用**擁有者本人的簽名**挑戰同一張憑證。
- 可釋放的條件（`releaseChallenges`，任何人可呼叫）：原本的「已結算、已過結算期限」，另加一項：委託已撤銷而且這張憑證超出撤銷界線
  （`settleDeadline > revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`，由挑戰記錄的 `settleDeadline` 換算，不另存 `expiresAt`；
  可靠的前提是挑戰時已檢查 16），由 Vault 的 `mandateReleasable(mandateHash, settleDeadline)` 提供。撤銷界線只依撤銷時刻，擁有者無法事後移動。
  **額度用完不提早釋放**：額度可被擁有者自己用完，不能作為釋放條件。
- **多保留的代價（如實）**：保留的金額是 `maxCap`，憑證的實際金額可能較小；被保留的部分只是暫時不能領取，沒有損失。
- **入侵情境的凍結上限**：附署金鑰與委派金鑰同時被入侵時，入侵者可以簽出到期日很遠的憑證來挑戰，灌入的挑戰合計可保留到整筆 Exit 金額（不受 `totalCap` 限制），
  直到各憑證的結算期限，或擁有者撤銷委託為止。撤銷之後，超出界線的挑戰立即可釋放；界線內的挑戰最晚在撤銷後約 5 小時 10 分（`MAX_MACAROON_TTL + REVOKE_GRACE + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`）到期。
  只造成延遲、不造成損失；前提是擁有者能在 Gateway 停機時撤銷（`revokeMandate`、`Backend/scripts/revoke-mandate.js`，§5.1）。
- Gateway 在擁有者有 Exit 進行中時停止一切簽發（含委託憑證）。Gateway 的 `exitChallenger` 對委託憑證先以 `delegatedChallengeView` 預測，預期被略過或靜態檢查不過者不送，
  也不挑戰已被鏈上或預檢以永久原因（11、12、14、15、16）拒絕的委託憑證（它們永遠結算不了，挑戰只會白白保留全額 `maxCap`）。

每筆被挑戰的圈存記錄其上限 `cap` 與結算期限（事件 `ExitChallengeRecorded`；結算期限超過 `uint64` 時截到上限），累加為 `outstanding`（仍有效的挑戰總額）。
挑戰不直接扣減申報額，否則部分 Exit 會被同時扣減申報額與可用餘額兩次。
被挑戰的圈存在鏈上結算後（債務已自餘額扣款），或過了結算期限仍未結算（債務消滅），任何人可呼叫
`releaseChallenges(account, ids)` 把它自 `outstanding` 移除（事件 `ChallengeReleased`）。
仍可能結算者不能釋放（略過，不 revert）。每次最多 500 筆。

`finalizeExit` 支付 `payout = min(amount, free)`，其中 `free = 可用餘額 > outstanding ? 可用餘額 − outstanding : 0`（飽和減法：
被挑戰的上限可能大於當下餘額，例如其他結算先扣了餘額；直接相減會 revert 而讓 Exit 無法領取）。`payout = 0` 時 revert（`Exit__NothingToClaim`）。
`finalizeExitWithRelease(ids)` 先釋放再領取，一筆交易完成。仍有效的被挑戰上限留在 Vault（之後可再出金或 Exit 取回）。
`claimable` 欄位與 `ExitChallenged.remainingClaimable` 為 `amount − outstanding`（下限 0），僅供顯示；實際放款另受領取當下的可用餘額限制。
領取不做迴圈，gas 與被挑戰的筆數無關。可用餘額已扣除爭議保留額，所以供應商有進行中爭議時只被保留爭議金額，其餘仍可退出。
Indexer 停滯（進度超過 `INDEXER_STALE_MS` 未更新或最近一輪失敗）時，Gateway 停止所有簽發與出金。帳戶有進行中的 Exit 時，Gateway 同樣不為該帳戶簽發憑證與新的出金 proof。

**圖一：Exit 的發起與挑戰。** 這張圖回答：帳戶發起 Exit 之後，Gateway 做什麼。`challenge` 只在 Gateway 於 Exit 發起後仍簽發了結算期限不早於 `claimableAt` 的憑證時才會送出（正常情況下只有 `postSettlement` 那一步）。

```mermaid
sequenceDiagram
    autonumber
    participant Acct as "帳戶本人"
    participant EM as "ExitManager"
    participant IDX as "Indexer"
    participant CH as "exitChallenger"
    participant V as "Vault"

    Acct->>EM: requestExit(amount)
    Note over EM: 狀態 ACTIVE
    EM-->>IDX: ExitRequested 事件
    Note over IDX: 鏡像為 ACTIVE，停止簽發
    loop 每 30 秒
        CH->>V: postSettlement
        CH->>EM: challenge(...)
    end
```

1. `requestExit(amount)`：`amount` 不得超過可用餘額；每個帳戶同時只能有一筆進行中的 Exit。
2. 狀態 ACTIVE，`claimableAt = requestedAt + MAX_MACAROON_TTL + challengePeriod`。
3. Indexer 鏡像為 `ExitRequest`（ACTIVE）後，Gateway 對該帳戶停止簽發憑證與出金 proof。
4. `exitChallenger` 只處理 Indexer 鏡像到的 ACTIVE 狀態；`postSettlement` 先把已回報但未上鏈的項目送出。
5. `challenge(account, auths, userSigs, gatewaySigs)`：逐筆驗證與略過條件見上文。

**圖二：Exit 的結束。** 這張圖回答：Exit 怎麼結束，以及誰能釋放挑戰。等待期間鏈上出金仍可用（持有有效的 `WithdrawProof` 即可）。

```mermaid
sequenceDiagram
    autonumber
    participant Any as "任何人"
    participant Acct as "帳戶本人"
    participant EM as "ExitManager"
    participant V as "Vault"

    Any->>EM: releaseChallenges(account, ids)
    alt 本人取消
        Acct->>EM: cancelExit()
        Note over EM: 狀態 CANCELLED
    else 挑戰期滿
        Acct->>EM: finalizeExit()
        EM->>V: executeExit(account, payout)
        V-->>Acct: USDC
        Note over EM: 狀態 FINALIZED
    end
```

1. `releaseChallenges(account, ids)`：釋放已結算或已過結算期限的挑戰；任何人可在等待期間呼叫，每次最多 500 筆。
2. `cancelExit()`：僅本人；取消後可再發起。
3. 挑戰期滿指 `now` 不早於 `claimableAt`。可呼叫 `finalizeExit()`，或 `finalizeExitWithRelease(ids)`（先釋放再領取，一筆交易完成）。
4. `payout = min(amount, 可用餘額 − 仍有效的挑戰額)`，為 0 時 revert（`Exit__NothingToClaim`）。
5. `FINALIZED` 之後可再發起新的 Exit。

**pause 的範圍**：結算與 Exit 都不受 pause 影響。Vault 的 `pause()` 只擋 `deposit()`、四個出金函式（`userWithdraw`／`providerWithdraw` 及其 `*For` 代送版本）與 `registerMandate`（登記是新增一項支出委託，不是資金進出）；
委託的撤銷（`revokeMandate`、`revokeMandateFor`）與逐筆結算照常。
`depositFor` 刻意不受 pause 影響（爭議結案時 Registry 經它把質押補償記給使用者，不能被暫停阻擋），而它是無須許可的：
任何人都能在暫停期間經 `depositFor` 替任一帳戶入金，`DepositRouter`（Gasless 入金、同鏈 Zap，§13、§14）與跨鏈的 `Solver`（§12）也都經由它入帳，
所以這些入金在暫停期間照常完成。`depositToTreasury` 同樣不受 pause 影響。暫停期間入帳的款項要等恢復後才能出金，或走 Exit 取回。

## 4. 簽名

共用 domain A：`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`。
出金 domain B：`{ name: "X402Vault", version: "1", chainId, verifyingContract: Vault }`（Vault 自己的 EIP-712 domain）。
所有簽名為 65-byte、low-s、`v ∈ {27, 28}` 的 ECDSA；後端入口接受 64-byte（EIP-2098）但一律展開後才驗證與保存。

| 型別（domain） | 欄位 | 簽署者 | 驗證者 | 防重放 |
|---------------|------|--------|--------|--------|
| `LockAuthorization`（A） | `address user, address provider, bytes32 macaroonId, uint256 maxCap, uint256 chainId, uint256 expiresAt, uint256 nonce` | 使用者，或擁有者登記的委派金鑰（§5.1；`user` 仍是擁有者）；Gateway 附署金鑰對**同一 digest** 簽名（圈存附署） | 後端、Vault、ExitManager、供應商 | `macaroonId` 鏈上逐筆紀錄；`expiresAt`；domain |
| `UsageReport`（A） | `bytes32 macaroonId, uint256 actualAmount, uint256 reportedAt` | 供應商 | 後端、Vault、Dispute | 同上 |
| `SettlementAttestation`（A） | `bytes32 macaroonId, uint256 actualAmount` | Gateway 附署金鑰（結算附署） | Vault（階段一） | 同上 |
| `AuthQuery`（A） | `address account, string macaroonId, uint256 timestamp`（`macaroonId` 為請求路徑上的 ID 字串原樣，大小寫與形式都不轉換：路徑可用 UUID 或 bytes32 的 `macaroonId`，簽名必須簽同一個字串；整批匯出為 `"*"`） | 帳戶持有人 | 後端 | 時間窗 |
| `WithdrawRequest`（A） | `address account, uint256 amount, uint256 timestamp` | 帳戶持有人 | 後端；代送出金（`Vault.userWithdrawFor`／`providerWithdrawFor`）時 Vault 也驗證（代送同意，§13.3） | 後端：時間窗＋digest 一次性；Vault：簽名時間在 2 小時內、不晚於區塊時間 300 秒以上，每個 digest 只能用一次（`isRelayConsentUsed`） |
| `WithdrawProof`（B） | `address account, uint256 amount, address token, uint256 deadline, uint256 nonce` | Gateway 出金簽署金鑰 | Vault | 每帳戶 nonce、deadline |
| `SpendingMandate`（A） | `address owner, address delegate, uint256 maxPerLock, uint256 totalCap, uint64 validAfter, uint64 expiresAt, uint64 registerBy, bytes32 salt` | 擁有者 | Vault（登記） | `mandateHash`（含 domain 的完整 digest）鏈上去重；`registerBy` |
| `DelegateAcceptance`（A） | `bytes32 mandateHash` | 委派金鑰（proof of possession） | Vault（登記） | 同上；一把委派金鑰只能登記一次 |
| `RevokeMandate`（A） | `SpendingMandate mandate`（巢狀結構，錢包會顯示委託內容） | 擁有者 | Vault（`revokeMandateFor`） | `revokedAt` 只寫第一次 |
| `AgentPolicy`（獨立 domain `{ name: "Settle402 Agent", version: "1", chainId, verifyingContract: Vault }`） | `address owner, bytes32 mandateHash, uint64 version, uint64 issuedAt, address[] allowedProviders, uint32 maxIssuedPerHour, uint32 maxIssuedPerProviderPerHour, bytes32 policyHash` | 擁有者 | 只有 Gateway 與代理服務驗證，**合約不驗證**（§5.1） | `version` 必須恰為現行版本加 1 |
| `ProviderProfile`（A） | `address provider, string name, string description, uint256 refPrice, string priceNote, string website, uint256 version, uint256 issuedAt` | 供應商本人（EOA） | 只有 Gateway 驗證（`POST /providers/{address}/profile`），**合約不驗證**；第三方可自行驗證（§6.5） | `version` 必須恰為現行版本加 1；`issuedAt` 不得晚於伺服器時間 300 秒以上 |

**簽名如何組成憑證與證據。** §4 的表按型別列出每個簽名；這張圖把它們放回流程：簽發時產生哪些簽名、回報時又加上哪些，最後怎麼變成鏈上 `postSettlement` 的一筆 `SettlementItem`。讀者可以由此看出每個欄位是誰簽的、缺哪一個簽名會卡在哪一步。

**圖：從簽發到結算的簽名組成。** 回答「`postSettlement` 的一筆項目裡，每個簽名由誰、在什麼時候簽」。圖中四個簽名（`userSig`、`lockAttestation`、`providerSig`、`settlementAttestation`）都用 domain A（`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`）；domain B 只用於 `WithdrawProof`，不在這條流程內。

```mermaid
flowchart TB
    subgraph LOCK["簽發時"]
        LA["LockAuthorization"]
        S1["userSig"]
        S2["lockAttestation"]
        PP["PaymentPayload"]
    end
    subgraph REPORT["回報時"]
        UR["UsageReport"]
        S3["providerSig"]
        S4["settlementAttestation"]
    end
    EV["證據包"]
    SI["SettlementItem"]
    VT["Vault.postSettlement"]

    LA -->|"使用者或委派金鑰簽"| S1
    LA -->|"Gateway 附署金鑰簽"| S2
    S1 --> PP
    S2 --> PP
    UR -->|"供應商簽"| S3
    S3 -->|"Gateway 驗過才簽"| S4
    PP --> EV
    UR --> EV
    S3 --> EV
    S4 --> EV
    EV -->|"轉成"| SI
    SI --> VT
```

| 簽名 | 簽的型別（domain） | 簽署者 | 何時產生 | 鏈上驗證 |
|---|---|---|---|---|
| `userSig` | `LockAuthorization`（A） | 使用者；或擁有者登記的委派金鑰（§5.1，`user` 仍是擁有者） | 簽發時 | 還原簽名者：等於 `auth.user`，否則必須是 `auth.user` 登記的委派金鑰且通過委託檢查 |
| `lockAttestation` | 與 `userSig` 同一個 digest（A） | Gateway 附署金鑰，在帳本圈存之後 | 簽發時 | 簽名者在 Vault 的有效附署者集合內 |
| `providerSig` | `UsageReport`（A） | 供應商，同一張憑證只簽一個金額 | 回報時 | 簽名者等於 `auth.provider` |
| `settlementAttestation` | `SettlementAttestation(macaroonId, actualAmount)`（A） | Gateway 附署金鑰，在驗過 `providerSig` 之後 | 供應商回報被接受時 | 只有階段一（`E + SETTLEMENT_GRACE` 之前）檢查；階段二可為空（§3） |

- `lockAttestation` 與 `settlementAttestation` 由同一把 Gateway 附署金鑰簽（§1），型別不同、簽的內容不同，不能互相冒用。
- 供應商收到的 `PaymentPayload` 只含 `authorization`、`signature`（即 `userSig`）、`gatewayAttestation`（即 `lockAttestation`）；`UsageReport` 與兩個後續簽名由回報流程補上，組成證據包（§9、附錄 A.3）。
- `SettlementItem` 的六個欄位都取自證據包：`auth` 與 `userSig`、`lockAttestation` 來自憑證，`report`、`providerSig` 來自供應商，`settlementAttestation` 來自 Gateway 的回報回應（沒有時為空）。

- `LockAuthorization.nonce` 為保留欄位，鏈上不用於防重放（防重放以 `macaroonId` 為鍵）。經 `prepare` 簽發時，Gateway 取 `macaroonId` 的低 62 位元。
- 會話協議的 `SessionKey`、`Voucher`、`Receipt`（domain A，型別名稱不同）只在鏈下驗證，見 §15；USDC 的 EIP-3009 簽名見 §13、§18。
- **ID 映射**：對外唯一識別是 `macaroonId`（bytes32）。經 `/auth/macaroon/prepare` 簽發時，Gateway 產生 UUID，`macaroonId = keccak256(utf8(小寫的 uuid))`；
  PG 以 UUID 為主鍵、`macaroonIdHash`（bytes32 hex，小寫）為唯一鍵。
- **附署者輪替**：Vault 維護有效附署者集合（`setAttestationSigner` 新增並切換目前的簽發者，舊的仍有效；`revokeAttestationSigner` 撤銷，但不得撤銷目前使用中的）。
  撤銷舊金鑰前必須等它簽過的憑證全部超過 `settleDeadline`，且由這些憑證產生的 Exit 挑戰需求已結束。撤銷後，舊金鑰附署的憑證不能再結算或用於挑戰。


## 5. 鏈上逐筆結算紀錄

```solidity
struct SettlementRecord { address user; uint96 amount; address provider; uint64 postedAt; }
mapping(bytes32 macaroonId => SettlementRecord)
```

`postSettlement(SettlementItem[] items)` 任何人可呼叫、不受 pause 影響；空陣列 revert（`Vault__EmptyBatch`）。對每筆依序檢查，任一失敗只跳過該筆並發 `SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason)`（`user` 取自該筆的 `auth.user`）；
同一筆同時違反多個條件時，依 1、2、3、4、8、5（委派簽名時含 11～16）、6、7、9、10 的順序回傳第一個不符的原因碼：

| 原因碼 | 條件 |
|--------|------|
| 1 `ALREADY_SETTLED` | 紀錄已存在 |
| 2 `MACAROON_MISMATCH` | `report.macaroonId != auth.macaroonId` |
| 3 `INVALID_AMOUNT` | `actualAmount == 0` 或 `> maxCap`（或超過 `uint96` 最大值） |
| 4 `WRONG_CHAIN` | `auth.chainId != block.chainid` |
| 5 `INVALID_USER_SIG` | 使用者簽名不符（簽名者既不是 `auth.user`，也不是登記給它的委派金鑰） |
| 6 `INVALID_LOCK_ATTESTATION` | 圈存附署者不在有效集合 |
| 7 `INVALID_PROVIDER_SIG` | 供應商簽名不符 |
| 8 `DEADLINE_PASSED` | `now > E + 4h`（`expiresAt` 超過 `uint64` 亦同） |
| 9 `INVALID_SETTLEMENT_ATTESTATION` | 階段一缺少或不符的結算附署 |
| 10 `INSUFFICIENT_BALANCE` | 使用者鏈上餘額不足（可於期限內重送）。以帳戶餘額判斷，**不扣爭議保留額**：已附署的圈存優先於之後才出現的爭議保留 |
| 11 `MANDATE_OWNER_MISMATCH` | 委派簽名：登記的委託 `owner` 不是 `auth.user`（**永久**） |
| 12 `MANDATE_CAP_PER_LOCK` | 委派簽名：`auth.maxCap > maxPerLock`（**永久**） |
| 13 `MANDATE_NOT_YET_VALID` | 委派簽名：`block.timestamp < validAfter`（**暫時**：區塊時間追上就成立，可在 `settleDeadline` 前重送） |
| 14 `MANDATE_REVOKED_BOUND` | 委派簽名：委託已撤銷，且 `auth.expiresAt > revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE`（**永久**） |
| 15 `MANDATE_TOTAL_EXCEEDED` | 委派簽名：`amount > totalCap − mandateSpent`（**永久**：已用額度只增不減） |
| 16 `MANDATE_TIME_BOUND` | 委派簽名：憑證有效期落在委託期間之外，即不滿足 `auth.expiresAt > validAfter` 且 `auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL`（**永久**） |

原因碼 11～16 只出現在委派簽名的項目（§5.1）；同一項目同時違反多個條件時，依 §5.1 的順序回傳第一個。**永久**表示重送也不會成功，呼叫端（Gateway 的 `settlementPoster`、供應商 SDK）
應告警並排除出批次、不再重試，到期時由 Gateway 依 §7 的 `void` 規則沖銷；**暫時**（只有 13）與 10 一樣保留到 `settleDeadline`。
這份表在三處維護，必須一致：合約 `Vault.sol`、Gateway 的 `src/chain/abis.js`（名稱取自 `sdk/common/mandate.js`）、供應商 SDK 的 `REJECT_REASONS`／`FINAL_REASONS`（`sdk/provider/settle.js`；`FINAL_REASONS` 含永久的名稱、不含 13）。

成功：`balance[user] −= amount`；`fee = amount × settlementFeeBps / 10000`；`balance[provider] += amount − fee`；`treasury += fee`；
寫入紀錄；`lastSettledAt[provider] = now`；發 `SettlementItemApplied(macaroonId, user, provider, amount, fee)`。

### 5.1 支出委託與委派簽名

合約在 `foundry/src/Vault.sol`，型別在 `X402Types.sol`，鏈下純函式在 `Backend/sdk/common/mandate.js`、`types.js` 與 `agentPolicy.js`。

擁有者簽一份 `SpendingMandate`，授權一把**委派金鑰**在額度內代簽 `LockAuthorization`（`user` 仍是擁有者）。Vault 在鏈上強制單張上限、總額、期限與撤銷。
Gateway 另以擁有者簽名的政策（`AgentPolicy`，使用自己的 domain，**只在 Gateway 與代理服務執行，合約不驗證**）限制供應商允許清單與簽發頻率。
委派金鑰不持有任何 Vault 角色，只支援 EOA；主控台只允許外部錢包簽委託與政策（Email 嵌入式錢包不行；這是前端的限制，合約與 Gateway 不區分簽署者的錢包類型，只對誠實的主控台有效）。

以代管的代理服務為例（委派金鑰由它產生並保管）；委託與政策由擁有者的外部錢包簽名，Gateway 的代送者只付 gas。支出委託的生命週期分成兩張圖。

**圖一：委託與政策的登記。** 這張圖回答：擁有者如何讓一把委派金鑰在額度內代簽，以及 Gateway 何時才認得這份委託。

```mermaid
sequenceDiagram
    autonumber
    participant O as "擁有者外部錢包"
    participant C as "前端主控台"
    participant A as "代理服務"
    participant GW as "Gateway"
    participant V as "Vault"

    C->>A: POST /console/mandates/prepare
    A-->>C: 候選委託與委派簽名
    Note over C: 重算 mandateHash，核對簽名
    C->>O: 請求簽 SpendingMandate
    O-->>C: ownerSignature
    C->>GW: POST /mandates/register
    GW->>V: registerMandate
    V-->>GW: MandateRegistered 事件
    C->>O: 請求簽 AgentPolicy
    C->>GW: POST /policies
```

1. `POST /console/mandates/prepare`：代理服務產生委派金鑰，回傳候選委託、`mandateHash`，以及委派金鑰對 `DelegateAcceptance` 的簽名。
2. 主控台重算 `mandateHash`，核對 `owner` 與委派簽名後，才請擁有者簽 `SpendingMandate`。
3. `POST /mandates/register` 帶 `mandate`、`ownerSignature`、`delegateSignature`。Gateway 的代送者只付 gas 送出 `registerMandate`。
4. `MandateRegistered` 事件由 Indexer 鏡像為已登記；Gateway 只認已鏡像登記的委託。
5. 擁有者另簽 `AgentPolicy`（供應商允許清單與簽發頻率）並以 `POST /policies` 送到 Gateway。

**圖二：委託憑證的使用與撤銷。** 這張圖回答：委託登記之後，代理如何不經擁有者逐張簽名而付款，以及擁有者如何撤銷。

```mermaid
sequenceDiagram
    autonumber
    participant A as "代理服務"
    participant GW as "Gateway"
    participant P as "供應商"
    participant V as "Vault"
    participant O as "擁有者外部錢包"

    A->>GW: POST /auth/macaroon/prepare
    Note over A: 委派金鑰簽 LockAuthorization
    A->>GW: POST /auth/macaroon
    GW-->>A: 憑證與圈存附署
    Note over A: 委派金鑰簽 SessionKey
    A->>P: 請求、憑證與會話授權
    P->>V: 讀鏈：委託、撤銷、已用額度
    P-->>A: 回應與 Receipt
    opt 擁有者撤銷
        O->>GW: POST /mandates/revoke
        GW->>V: revokeMandateFor
    end
```

1. 代理自主付款，擁有者不必逐張簽名；`LockAuthorization` 的 `user` 仍是擁有者，由委派金鑰簽名。
2. Gateway 簽發前檢查：委託已鏡像登記、鏈上未撤銷、時間與單張上限、額度占用與政策（規則見下文「Gateway 的簽發規則」）。
3. 委派金鑰另簽 `SessionKey`；代理把請求、憑證、`SessionKey` 與 `Voucher` 交給供應商（會話協議見 §15）。
4. 供應商讀鏈檢查：附署者、憑證是否已結算、委託與撤銷、已用額度。
5. `postSettlement` 時 Vault 才真正檢查委託，結算成功才累計 `mandateSpent`。
6. 撤銷：`POST /mandates/revoke` 帶擁有者對 `RevokeMandate` 的簽名，Gateway 送出 `revokeMandateFor`。擁有者也可不經 Gateway，自行送 `revokeMandate`，或憑簽名自行送 `revokeMandateFor`。

圖中省略：供應商須在 402 宣告 `extra.delegatedSigners` 才會收到委託憑證；額度對帳、`MANDATE_LEDGER_BEHIND` hold、撤銷界線與空窗（見下文）；委託憑證的結算證據與一般憑證相同。

**登記** `registerMandate(m, ownerSig, delegateSig)`：任何人可代送。受 `whenNotPaused` 限制（登記是新增一項支出委託，不是資金進出；撤銷與結算不受 pause 影響）。依序檢查：

1. 已登記（`mandates[h].owner ≠ 0`）：直接成功返回，不寫狀態、不驗簽（`h` 相同即內容完全相同）。必須在「已撤銷」之前，冪等才成立：已登記又已撤銷的重送也成功，實際狀態看 `MandateRegistered` 與 `MandateRevoked`。
2. 已撤銷（`revokedAt[h] ≠ 0`）：revert。
3. 簽名：擁有者簽 `SpendingMandate`，委派金鑰對 `mandateHash` 簽 `DelegateAcceptance`。沒有委派金鑰就簽不出，所以搶不到別人的委派地址。
4. 欄位：`owner`、`delegate` 非 0 且不同；`maxPerLock`、`totalCap` 非 0、不超過 `uint96` 最大值、`maxPerLock ≤ totalCap`。
5. 時間：`now ≤ registerBy`、`validAfter < expiresAt`、`now < expiresAt`、`expiresAt ≤ now + MAX_MANDATE_DURATION`（`validAfter` 不限制過去）。
6. 一把委派金鑰只能登記一次（撤銷或過期也不能再用）。

成功時寫入委託（`owner`、`validAfter`、`expiresAt`、`maxPerLock`、`totalCap`；`delegate`、`registerBy`、`salt` 只參與雜湊與事件）並發 `MandateRegistered`（帶完整欄位，讓任何人能重算雜湊）；兩份簽名不在事件內，留在登記交易的 calldata。

**結算**（`postSettlement` 的委託分支）：還原出的簽名者等於 `auth.user`：原流程完全不變。否則查 `delegateMandate[簽名者]`：查不到回 5（與沒有委託時相同）；
查到委託 `m` 就依下表順序**只比較、不寫入**，第一個不符的就是回傳的原因碼；其餘檢查（圈存附署、供應商簽名、階段一的結算附署、餘額）照舊。

| 順序 | 檢查 | 不符時的原因碼 |
|---|---|---|
| 1 | `m.owner == auth.user` | 11 |
| 2 | `auth.maxCap ≤ m.maxPerLock` | 12 |
| 3 | `auth.expiresAt > m.validAfter` 且 `auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL` | 16 |
| 4 | 已撤銷時，`auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` | 14 |
| 5 | `amount ≤ m.totalCap − mandateSpent[h]` | 15 |
| 6 | `block.timestamp ≥ m.validAfter` | 13 |

永久原因排在暫時原因之前（同時違反 15 與 13 的項目，重送也不會成功，回報永久的那個）；16 不併入 13，因為它永遠不會成立。算術一律寫成不會溢位或下溢的比較（例如 `amount > total − spent`）。
在**實際入帳的同一處**才寫入 `mandateSpent[h] += amount`（毛額，含手續費）：任何失敗都不累計額度，`INSUFFICIENT_BALANCE` 重送也不會重複累計。
先發 `DelegatedSettlementApplied(macaroonId, mandateHash, owner, amount, spentAfter)`，再發 `SettlementItemApplied`；每筆 `amount > 0`，所以同一份委託的 `spentAfter` 嚴格遞增。
不變量：`mandateSpent[h]` 等於這份委託所有 `DelegatedSettlementApplied.amount` 的總和。鏈下歸類原因用 `sdk/common/mandate.js` 的 `classifyDelegated`（與合約以跨語言向量對照）。

**撤銷**：`revokeMandate(m)`（`msg.sender == m.owner`）與 `revokeMandateFor(m, ownerSig)`（任何人憑擁有者對 `RevokeMandate` 的簽名代送，**不需要 Gateway，也不需要擁有者有 ETH**；
參考實作 `Backend/scripts/revoke-mandate.js`，只依賴 RPC 與 Vault 地址）。已登記或尚未登記的委託都能撤銷（`revokedAt` 是獨立的 mapping，只寫第一次）；撤銷不受 pause 影響；
已撤銷的雜湊不能再登記，所以擁有者簽了卻不想用的委託可以事先作廢。發 `MandateRevoked(mandateHash, owner, revokedAt)`。

**界線與空窗**：Gateway 在撤銷交易上鏈後不再附署新的委託憑證；鏈上保證的界線是 `auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` 的憑證仍可結算，最晚到 `revokedAt + 5 小時 + REVOKE_GRACE`。
合約看不到簽發時間，只看 `expiresAt`：附署金鑰與委派金鑰同時被入侵時，撤銷之後仍可能簽出到期日落在界線內的憑證，金額以剩餘總額為上限。
委託**自然到期**後有同樣的窗口：`auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL` 的憑證仍可結算。擁有者把 Gateway 上政策的允許清單改成空白（不需要 gas、立即生效）是第一道緊急停用，鏈上撤銷是第二道。
已用額度不回沖：爭議退款與雙簽補償回到擁有者的帳戶，但委託額度不會恢復。

**Gateway 的簽發規則**（`Backend/src/api/services/issuanceService.js`；委託憑證只經 `POST /auth/macaroon` 簽發，`POST /x402/settle` 一律不簽發委託憑證，只對已簽發憑證的同一份簽名重送回傳既有結果）：

1. 簽名者不是 `auth.user` 時，只有「已由 Indexer 鏡像為已登記、擁有者等於 `auth.user`、委派地址等於簽名者」的委託才算數，否則與簽名無效相同（`INVALID_LOCK_AUTH`）。
2. 開資料庫交易之前先以鏈上 `latest` 讀撤銷狀態：鏡像已標示撤銷、鏈上已撤銷、或讀取失敗（含逾時）都拒絕。這是只會拒絕的讀取，不是帳本來源；交易期間才落地的撤銷由合約的 `REVOKE_GRACE` 涵蓋。同一份簽名對已 `LOCKED` 憑證的重送直接回傳既有憑證，不重新簽發，也不做這道讀取。
3. 既有檢查全部沿用（帳戶可操作、Indexer 運作中、沒有進行中的 Exit、供應商曝險）；另外委託列的 `pausedReason` 不為空、或擁有者（或全部）有未解除的 `MANDATE_LEDGER_BEHIND` 對帳 hold，就拒絕（只停止委派金鑰簽的簽發，擁有者自己簽的憑證與出金不受影響）。
4. 時間與上限（與合約相同的界線）：現在不早於 `validAfter`；**委託自然到期後不再簽發**（`now < expiresAt`）；`auth.expiresAt ∈ (validAfter, 委託 expiresAt + MAX_MACAROON_TTL]`；`maxCap ≤ maxPerLock`；憑證 TTL 不超過 `MACAROON_DELEGATED_MAX_TTL`（預設 900 秒）。
5. 額度占用：`used + open + maxCap ≤ totalCap`。`used` 是鏈上 `mandateSpent` 的鏡像（由 `DelegatedSettlementApplied.spentAfter` 更新，取較大者；額度對帳發現鏈上較大時也以鏈上值抬高，只增不減）；`open` 是尚未反映在 `used` 的委託憑證的 `maxCap` 加總：
   `LOCKED`，或 `SETTLED` 而且尚未 `POSTED`、尚未釋放者（包括回報 0 的憑證）。結案：`EXPIRED`、`VOID`、`POSTED`，或回報 0 的憑證在 `settleDeadline` 之後（以 finality 區塊時間判斷）且鏈上查無紀錄時釋放占用。
   `remaining = totalCap − used − open` 可以是負值，不截斷成 0。
6. 政策：必須有現行政策；供應商必須在允許清單內（空清單表示不允許任何供應商，即緊急停用）；最近 60 分鐘這份委託已簽發的張數未達 `maxIssuedPerHour`，對該供應商的張數未達 `maxIssuedPerProviderPerHour`。
7. 同一份委託的簽發以委託列的 `FOR UPDATE` 鎖序列化（鎖順序：憑證列、帳戶列、委託列、供應商 advisory lock），並行的簽發不會同時超過總額或名額。
8. 回報 0 的憑證占用額度的比例超過 `MANDATE_ZERO_REPORT_ALERT_RATIO`（預設 50%）時，簽發當下告警（同一份委託依告警節流）。

**額度對帳**（`mandateReconciler`，預設每 5 分鐘）：只在 Indexer 沒有死信、且不在一輪中途時比對；讀鏈上 `mandateSpent` 在 `appliedBlock` 的值，與鏡像的 `used` 核對。
鏈上較大：鏡像以鏈上值為準（只增不減）、暫停該委託的簽發（`pausedReason`）、告警，並為擁有者開 `MANDATE_LEDGER_BEHIND` hold（代表 Gateway 的帳本落後鏈，例如還原了舊的資料庫備份，已簽發的憑證在表中可能不存在）；
鏡像較大：同樣暫停並告警，但不自動調低。相符時只清除由對帳設定的暫停。hold 的解除條件有兩個，都要成立：該擁有者的委託這一輪都讀得到鏈上值，而且沒有任何一份「鏈上大於鏡像」；且距最近一次偵測已超過 `MAX_MACAROON_TTL + 4 小時`。「鏡像大於鏈上」只維持該委託自己的暫停，不阻擋 hold 解除。
讀不到鏈上值的委託這一輪略過（未知不等於相符）。

**代送登記與撤銷**（`POST /mandates/register`、`POST /mandates/revoke`；`MANDATE_RELAY_ENABLED`，有代送者金鑰時預設開啟）：Gateway 的代送者只付 gas、沒有任何 Vault 角色、也不能更改簽名涵蓋的欄位，手續費為 0，
所以以每個 UTC 日、登記與撤銷各自的全體筆數預算（各預設 `MANDATE_RELAY_DAILY_TX_BUDGET` = 500）、每個帳戶的排隊上限（`GASLESS_MAX_PENDING_PER_ACCOUNT`，預設 3）與驗簽後以擁有者為鍵的限流限制濫用。
登記時 Gateway 以與合約相同的規則驗證欄位、時間與兩份簽名，並要求 `registerBy` 比鏈上最新區塊時間至少晚 `MANDATE_RELAY_MIN_VALIDITY_SECONDS`（預設 60 秒），讓代送者有時間送出；鏈上已登記者回報已確認；已撤銷（含尚未登記就被撤銷）或委派金鑰已被另一份委託使用者拒絕。
撤銷沒有期限（請求一直重送到鏈上生效），已撤銷者回報已確認。同一份委託只有一列代送請求（以帳戶與 `mandateHash` 為鍵），失敗後可以同一份簽名重新排入。
Gateway 停機時代送不可用；擁有者仍可自己送 `registerMandate`、`revokeMandate`／`revokeMandateFor`。

**代理政策**（`AgentPolicy`，由主控台簽名後直接送到 Gateway：`POST /policies`；`GET /policies/*` 公開）：以（擁有者、`mandateHash`）為鍵，欄位與正規化規則在 `sdk/common/agentPolicy.js`（Gateway、代理服務與前端共用，並以 `Backend/test/fixtures/agent-policy-vectors.json` 比對）：

- Gateway 執行的三項：`allowedProviders`（最多 100 個，預設空、即不允許任何供應商）、`maxIssuedPerHour`（預設 20）、`maxIssuedPerProviderPerHour`（預設 5）；這三項直接在 typed data 內，錢包看得到。
- 代理服務執行的 `agent` 區塊（Gateway 不執行，但**保存並經公開的 `GET /policies/*` 回傳整份政策文件**，所以這個區塊的每日呼叫上限與單張門檻是公開資訊）：`maxPricePerCall`（預設 1 USDC）、`maxCallsPerDay`（預設 100）、`threshold.maxCapPerCredential`（自主簽發的單張上限，超過改走逐張確認，預設 5 USDC）。`exactHosts`（預設空）只被驗證、保存並納入 `policyHash`，目前沒有任何元件執行：自主付款不處理 `exact`（委派金鑰簽不出擁有者的 EIP-3009），`exact` 一律要擁有者逐張簽名。錢包只看得到整份文件的 `policyHash`。
- `policyHash = keccak256(UTF-8(JCS(正規化後的完整政策文件)))`（JCS 規則見 §15.1）；政策文件的金額一律是十進位字串。
- 現行政策是同一份委託 `version` 最大的一列；新版本必須恰好等於現行版本加 1（第一份為 1），不接受跳號，所以緊急停用永遠只需要「現行版本 + 1」。`issuedAt` 只作稽核與顯示，不參與排序，不得晚於伺服器時間 300 秒以上。
- 上傳時委託必須已登記且擁有者相符，簽名必須出自擁有者。

**供應商的風險（如實）**：委派簽名的憑證在 Gateway 失常或被入侵時，可能因委託已撤銷、已到期或額度被其他憑證用完而無法結算（原因碼 11～16）；永久無法上鏈的項目由供應商承擔損失（§7）。
誠實的 Gateway 以額度占用（`used + open + maxCap ≤ totalCap`）避免這種情況。供應商 SDK 的 `checkOnChain` 讀委託、撤銷與已用額度，規則與合約一致（含原因碼分類），
但**只是輔助判斷**：額度在驗證之後可能被其他憑證用完，委託也可能在驗證之後才被撤銷；真正的保證是 Gateway 的附署。Exit 挑戰：委派簽名的挑戰與本人簽的一樣保留全額 `maxCap`；只有確定結算不了的（委託已撤銷且超出撤銷界線、額度已用完）才被略過，被略過的憑證之後仍可用擁有者本人的簽名挑戰（§3）。
供應商側的結算證據（`SettlementItem` 與離線提交資料）**格式不變**：Gateway 停機時，供應商可以自行結算委託憑證，Vault 從鏈上狀態解析委託，不需要額外資料。

**信任範圍（要揭露）**：委派金鑰由代理服務以信封加密保管，可以被行程讀出，也可以被主機入侵者取走；委派金鑰的有效期是整份委託（最長 30 天）。
在目前的單機部署下，「Gateway 與代理服務同時被入侵」等於一台主機被入侵：允許清單與政策只擋得住「只有代理服務被入侵」的情況；主機被入侵時，擁有者唯一的保證是合約強制的 `totalCap`、單張上限與期限，
最壞損失是擁有者所有有效委託的 `totalCap` 加總。委託只涵蓋 `settle402-batch` 的 `LockAuthorization`：`exact`（§18）的款項來自擁有者錢包，委派金鑰簽不出擁有者的 EIP-3009，也不受 `totalCap` 限制。
撤銷、Exit 與爭議都是擁有者自己送的交易（Gateway 代送在 Gateway 停機時不能用），所以擁有者需要少量 ETH 或第三方代送；爭議另需錢包裡的 USDC 作保證金（§6.1）。

**一份委託只由一個 Gateway 帳本簽發。** 額度占用（`open`）是 Gateway 帳本的記帳，沒有跨帳本的協調；同一份委託交給兩個 Gateway 簽發，兩邊的占用互相看不到，只剩鏈上的 `totalCap` 擋得住。

## 6. 爭議

### 6.1 開啟

`openDispute(macaroonId, reason, disputedAmount, evidenceHash)`：`evidenceHash` 非零；紀錄必須存在；`msg.sender == record.user`；
`0 < disputedAmount ≤ record.amount − 已補償額`；`now ≤ record.postedAt + 72h`；每個 `macaroonId` 只能開一次。`reason` 為 `OVERCHARGE`（收費超過票根或預期）或 `SERVICE_NOT_DELIVERED`（已結算但主張未交付）。
開啟時自使用者的**錢包**收取保證金（需先對 Vault `approve`；不動用其 Vault 餘額，因為 Vault 餘額可能已被鏈下圈存），
並對供應商保留 `disputedAmount`（保留額不可出金或 Exit；Gateway 不以保留額內的資金簽發新憑證。
保留之前已附署的圈存仍可結算扣款）。保證金退還或沒收時記入對象的 Vault 餘額。雙方可在證據期內以 `submitEvidence` 提交證據雜湊（鏈上只存雜湊，原文由當事人保存並在仲裁時出示）。

### 6.2 結案

| 路徑 | 條件 | 退款 | 保證金 |
|------|------|------|--------|
| `autoResolve` | 證據期滿、供應商未提交證據；任何人可呼叫 | 爭議額（全額退款） | 退還使用者 |
| `resolveDispute`（owner） | 尚未結案（證據期內也可裁決） | `FULL_REFUND`：等於爭議額，罰沒為 0；`PARTIAL_REFUND`：`0 < 退款 < 爭議額`，罰沒為 0；`NO_REFUND`：退款與罰沒都為 0；`REFUND_AND_SLASH`：`0 < 退款 ≤ 爭議額` 且罰沒 > 0 | `NO_REFUND` 歸供應商，其餘退還使用者 |
| `resolveByTimeout` | 供應商已提交證據，且 `now > evidenceDeadline + 7 天`；任何人可呼叫 | 0 | 退還使用者 |

每筆爭議最晚在 `evidenceDeadline + 7 天` 之後可被任何人結案（`autoResolve` 或 `resolveByTimeout`），不會無限期懸置。

**圖：爭議狀態機（`Dispute.sol` 的 `DisputeStatus`）。** 這張圖回答：一筆爭議從開啟到結案有哪幾條路。每條轉移的條件、退款與保證金去向見上方結案表；`AUTO_RESOLVED`、`RESOLVED`、`REJECTED`、`TIMED_OUT` 都是終態。枚舉值 `OPENED` 與 `ARBITRATION` 是保留值，從未寫入，圖中省略；證據期與仲裁期都以時間判定，不是狀態。

```mermaid
stateDiagram-v2
    [*] --> EVIDENCE_PERIOD : openDispute
    EVIDENCE_PERIOD --> EVIDENCE_PERIOD : submitEvidence
    EVIDENCE_PERIOD --> AUTO_RESOLVED : autoResolve
    EVIDENCE_PERIOD --> RESOLVED : resolveDispute 退款
    EVIDENCE_PERIOD --> REJECTED : resolveDispute 駁回
    EVIDENCE_PERIOD --> TIMED_OUT : resolveByTimeout
```

`openDispute` 收保證金並對供應商餘額保留 `disputedAmount`；`submitEvidence` 只在證據期內、由雙方提交證據雜湊，狀態不變。`autoResolve`、`resolveDispute`、`resolveByTimeout` 的條件與結果見上方結案表。

圖中省略：各路徑的保證金去向（見結案表）、退款的支付來源與雙簽補償（§6.3、§6.4）。`resolveDispute` 在狀態仍是 `EVIDENCE_PERIOD` 時隨時可呼叫，不限於證據期結束後。

**仲裁指引（委派簽名的憑證，§5.1）**：一張憑證只要通過了 Vault 的委託檢查並完成結算，就視為擁有者授權（包括撤銷後落在 `REVOKE_GRACE` 與界線內的憑證）。
「代理未經擁有者授權」不構成退款理由；仲裁者不判斷代理是否被授權，只判斷服務有沒有交付與金額是否合理（受前述證據限制：協議看不到服務內容）。
理由：合約看不到簽發時間，Gateway 的簽發紀錄只是營運方的單方說法，不能作為仲裁的客觀依據。撤銷後的窗口風險已在 §5.1 揭露，並以 `totalCap` 為上限。
這是對仲裁者的指引，`Dispute.sol` 不依此改變。委託模式下擁有者沒有逐張簽名：爭議的主要證據是供應商簽的 Receipt，加上委託（擁有者與委派金鑰的簽名）與其登記交易（§15.1、§15.2 的證據包）。

`REFUND_AND_SLASH` 的罰沒額截到「以質押補足退款與雙簽補償之後」的質押乘以 `maxSlashBps` 的上限，不 revert；
供應商已解除質押（未註冊）時罰沒 0。實際罰沒額寫入 `DisputeInfo.slashAmount` 並由 `DisputeClosed` 發出。
仲裁者可先以唯讀的 `previewResolution(disputeId, refund, slash)` 查看實際的支付來源與罰沒額。

結案的順序（所有路徑相同）：先釋放這筆爭議自己的保留額，再支付退款（來源見 §6.3），接著支付該憑證已證明的雙簽補償（§6.4，同一筆交易；
否則同一筆交易接著解除質押時，延後的補償會落空），最後罰沒與保證金去向。`previewResolution` 以相同的順序計算。

### 6.3 賠付來源

退款先由供應商 Vault **可用餘額**支付（餘額減去對其他爭議的保留額：其他爭議的保留額要留給那些爭議），
不足由 Registry 質押補足（經 `Vault.depositFor` 記給使用者；質押補償不受 `maxSlashBps` 限制，因為補償不是懲罰），仍不足記為 `unpaid`，不 revert。`Vault.executeDisputeRefund` 只動用可用餘額；
`Dispute` 結案時先釋放本筆爭議自己的保留額再呼叫它。罰沒款經 `Vault.depositToTreasury` 進國庫。事件 `DisputeClosed` 帶 `paidFromBalance`、`paidFromStake`、`unpaid`。

**殘餘風險（爭議保留額）**：結算以帳戶餘額判斷、不扣保留額（已附署的圈存優先）。被爭議的供應商若事先對自己控制的地址維持一張已附署的圈存，
可在被爭議後以結算把保留的餘額移走；退款改由質押補足，超過質押的部分記為 `unpaid`。這與供應商在被爭議前先行出金屬同一類風險，
由質押與曝險上限界定；鏈上的收入延遲提領尚未實作。

**殘餘風險（質押是所有使用者共用的賠付池；已接受並揭露）**：Registry 質押與供應商的 Vault 餘額是這個供應商對**所有使用者**的爭議共用的賠付來源。
供應商可以用自己控制的分身地址（付款人）對自己做一筆洗錢式的結算，再以該分身開爭議、自己保持沉默，證據期滿後 `autoResolve` 先動用可用餘額、再從質押付給分身，
把其他使用者的爭議所依賴的兜底質押轉到自己手上。雙簽補償動用質押已加條件（§6.4），但**爭議退款動用質押沒有**同類條件：
若加上，兩筆互相沉默的爭議會彼此鎖死，爭議無法結案。因此這項風險的界線是 Gateway 在鏈下的曝險上限（`質押 × PROVIDER_EXPOSURE_MULTIPLIER`），**不是鏈上的保證**。
同一條路徑（使用者等於供應商，或其分身自己結算）另有一條線索：可能被用來繞過 7 天的解除質押冷卻，把質押轉出。這兩點都只有 Gateway 的曝險與風控、以及鏈下監看可以界定；目前沒有針對這條路徑的鏈上防護。

### 6.4 雙簽

**衝突**：兩份 `UsageReport` 的簽名還原出同一個簽署者，`macaroonId` 相同、`actualAmount` 不同。合約只檢查這三件事：不檢查這張憑證是否存在，也不檢查簽署者是否為該憑證的供應商（記錄以（憑證、簽署者）為鍵，無關的簽署者不會佔用真正供應商的紀錄；補償只對結算紀錄上的供應商生效）。金額相同、`reportedAt` 不同是合法重試，不算衝突。
罰沒與補償分開處理：

- `slashEquivocation(reportA, sigA, reportB, sigB)` 任何人可呼叫，驗證兩份簽名出自同一簽署者後：
  - 記錄已證明的較低金額（`provenLower`，以（`macaroonId`、簽署者）為鍵；多次舉證取最小值）。
  - 罰沒每個（`macaroonId`、簽署者）只做一次：質押的 10%（不超過 `maxSlashBps`）進國庫；實際罰沒額為 0（例如尚未付清的應補不小於質押）時不標記為已罰沒，之後再舉證仍會罰沒。簽署者未註冊或已解質押時不罰沒，仍記錄較低金額。
    重複舉證不 revert，只更新較低金額並嘗試補償，並再發出一次 `EquivocationSlashed`（罰沒 0），只增加稽核紀錄。
  - 以「不 revert」的方式嘗試補償：憑證尚未上鏈、有進行中的爭議或應補為 0 時略過，不影響罰沒。
    **先補償、再罰沒**（與 §6.2 的結案順序相同）：罰沒以「質押 − 這筆憑證尚未付清的應補」計算其 10%（再受 `maxSlashBps` 限制，同樣以扣除後的質押計算），受害的使用者優先於國庫。
    憑證尚未上鏈時無從補償，罰沒當下完成，之後的補償由供應商的 Vault 餘額與剩下的質押支付（質押的部分受下列條件限制）。
- `claimEquivocationCompensation(macaroonId)` 任何人可呼叫（款項付給該筆結算的使用者）：需要該憑證已上鏈結算、結算的供應商就是已證明雙簽的簽署者，
  且沒有進行中的爭議（爭議結案後再領）。
- 應補 = `record.amount − provenLower − 爭議已退款 − 已補償`（下限 0），大於 0 才付款。計算先比較再相加，避免供應商自簽天文數字的回報造成溢位而讓爭議無法結案。
  支付順序：供應商 Vault 可用餘額（扣除其他爭議的保留額，立即支付）→ 質押（已註冊才有，**且須符合下列條件**）→ 不足的部分之後可再領（事件 `EquivocationCompensated`）。
  這次付不出任何金額時回傳 0，不 revert。
- **質押部分的支付條件**：供應商沒有進行中的爭議，且距離它最後一筆結算（`getLastSettledAt`）已超過 `DISPUTE_WINDOW`（72 小時），與 `Registry.completeUnstake` 相同。
  理由：質押是所有使用者爭議的共同兜底，不能讓供應商以分身做假結算、再自報雙簽，在其他使用者還能開爭議時把質押轉走（§6.3）。
  代價：真正的受害者要等到條件成立才拿到質押支付的部分；供應商持續結算就持續延後（餘額部分不受影響）。
  條件與 `completeUnstake` 的爭議條件相同，理論上兩者在同一個區塊同時成立時，供應商可能搶先解除質押；實際上解除質押另需 `initiateUnstake` 後 7 天冷卻，
  冷卻開始後誠實的 Gateway 不再為該供應商簽發新憑證，最後一筆結算最晚在冷卻開始後約 5 小時（`MAX_MACAROON_TTL` 1 小時 ＋ `SETTLEMENT_GRACE` 2 小時 ＋ `SELF_SETTLE_WINDOW` 2 小時），
  所以質押補償可領取的時間比可解除質押早至少約 3.8 天。Gateway 被入侵時這個時間差不成立，所以合約另外記錄延後中的筆數：
  質押部分因條件未成立而延後時記一筆（事件 `StakeCompensationDeferred`），之後以質押支付過、餘額已付清、或應補變成 0 時清除；
  `Registry.completeUnstake` 要求這個筆數為 0（`Registry__PendingCompensation`），任何人（包括供應商自己）呼叫 `claimEquivocationCompensation` 即可清除。
  記錄只在有人觸發補償（舉證、領取或爭議結案）時寫入：憑證在舉證之後才上鏈的情況，要有人在供應商 `completeUnstake` 之前呼叫一次 `claimEquivocationCompensation`。
  呼叫時質押的支付條件尚未成立（供應商有進行中的爭議，或最後一筆結算未滿 72 小時）會寫入延後記錄（因而阻擋解除質押）；條件成立後呼叫則直接以質押支付。
- 爭議結案時（同一筆交易）也會支付該憑證已證明的雙簽補償，遵守同樣的條件；所以舉證在先、爭議在後時，補償不會因為供應商接著解除質押而落空。
- 與爭議的關係：`openDispute` 的可爭議額為 `record.amount − 已補償`，爭議本身仍可退到全額；雙簽補償不超過
  `max(0, record.amount − provenLower − 爭議已退款)`；使用者由爭議退款與雙簽補償取回的總額不超過 `record.amount`。
  不對爭議退款另設 `record.amount − provenLower` 的上限（那會限制正當的全額退款）。
- 舉證可以在憑證上鏈前提交：罰沒當下完成；供應商之後以較大的金額自行送鏈時，任何人呼叫 `claimEquivocationCompensation` 即可補償（質押的部分仍受上述條件限制）。
- 已知行為：補償與爭議共用 `record.amount − 已補償` 的額度。第三方先呼叫 `claimEquivocationCompensation` 時，使用者以原金額開爭議會因超過可爭議額而 revert，
  改以較低的金額重開即可，不會損失款項。

**雙簽的處理流程。** 上面的條列依規則寫成文字；這兩張圖把「誰能舉證、罰沒與補償誰先誰後、錢從哪裡來」排成流程。舉證與補償在合約內是兩段：`slashEquivocation` 記錄證明並罰沒，補償由三個入口觸發（舉證、`claimEquivocationCompensation`、爭議結案）。

**圖：`slashEquivocation` 的流程。** 回答「有人出示兩份不同金額的 `UsageReport` 之後，合約依序做什麼」。

```mermaid
flowchart TB
    A["任何人出示兩份用量回報與簽名"] --> B{"衝突且同簽署者？"}
    B -->|"否"| X["revert"]
    B -->|"是"| C["記錄較低金額"]
    C --> D["嘗試補償使用者（見下圖）"]
    D --> E{"已註冊且未罰過？"}
    E -->|"否"| Z["發出事件，罰沒為 0"]
    E -->|"是"| F["罰沒質押的 10% 進國庫"]
    F --> Z
```

- 「衝突」是同一個 `macaroonId`、`actualAmount` 不同；金額相同、`reportedAt` 不同是合法重試，會 revert（`Dispute__ReportsNotConflicting`）。兩份簽名還原出不同簽署者也會 revert（`Dispute__SignerMismatch`）。
- 較低金額以（`macaroonId`、簽署者）為鍵，多次舉證取最小值；之後的補償都依它計算。
- 罰沒額 = （質押 − 這筆憑證尚未付清的應補）× 10%，再受 Registry 的 `maxSlashBps` 限制；補償先於罰沒，所以受害的使用者優先於國庫。實際罰到金額才標記為「已罰沒」，罰沒額為 0 時之後再舉證仍會罰沒。重複舉證不 revert，只發出罰沒 0 的事件。
- 簽署者未註冊（或已解除質押）時只記錄較低金額，不罰沒。

**圖：補償的支付來源與順序。** 回答「使用者的差額從哪裡付、付不出來怎麼辦」。

```mermaid
flowchart TB
    A["補償被觸發"] --> B{"憑證已上鏈？"}
    B -->|"否"| S1["略過，上鏈後再領取"]
    B -->|"是"| C{"爭議進行中？"}
    C -->|"是"| S2["略過，爭議結案時一併付"]
    C -->|"否"| D["算出應補差額"]
    D --> E["先付供應商 Vault 可用餘額"]
    E --> F{"餘額夠付？"}
    F -->|"是"| I["款項記給結算的使用者"]
    F -->|"否"| G{"質押可動用？"}
    G -->|"是"| H["再付質押"]
    G -->|"否"| J["記為延後"]
    H --> I
    J --> I
```

- 應補 = 結算額 − 較低金額 − 爭議已退款 − 已補償（下限 0）。
- 質押「可動用」的條件與 `completeUnstake` 相同：供應商沒有進行中的爭議，且最後一筆結算已超過 72 小時（§6.5）。條件不成立且餘額不夠付時，記為延後（事件 `StakeCompensationDeferred`），延後中的供應商不能 `completeUnstake`；任何人之後呼叫 `claimEquivocationCompensation` 即可再試。質押已動用但仍不足時不再延後，缺口之後只能由供應商的 Vault 餘額支付。
- 三個觸發入口的差別：

| 入口 | 條件不符時（憑證未上鏈、爭議進行中、應補為 0） |
|---|---|
| `slashEquivocation` | 略過補償，不影響罰沒與較低金額的記錄 |
| 爭議結案（同一筆交易） | 爭議已是結案狀態，不會被「進行中」擋下；沒有已證明的雙簽（應補為 0）時付 0 |
| `claimEquivocationCompensation` | 憑證未上鏈、沒有已證明的雙簽、爭議進行中時 revert；其餘（例如應補為 0）回傳 0 |

**與爭議的關係。** 爭議進行中，舉證與罰沒照常進行，只有補償延到爭議結案後。爭議結案的順序是：釋放本筆保留額、支付退款（餘額、質押、`unpaid`）、支付該憑證已證明的雙簽補償、罰沒、處理保證金（§6.2）。兩者共用同一筆結算額度：可爭議額是結算額減已補償，使用者由爭議退款與雙簽補償取回的總額不超過結算額。

**升級限制（UUPS）**：Exit 釋放（§3）與雙簽補償的狀態是以新部署為前提（測試網以重新部署處理合約變更）。若以原地升級套用，
升級當下進行中的 Exit 的舊挑戰不在 `outstanding` 內、已結案爭議的退款不在「爭議已退款」內，必須先完成資料遷移或加上保護，
或確認升級時沒有進行中的 Exit 與相關的已結案爭議。所有合約的 storage 只能附加在既有變數之後。

**質押遞減**：被罰沒或補償到低於最低質押（Registry 的 `minStake` 參數，部署預設 100 USDC、Base Sepolia 為 10 USDC）的供應商會被下架（`isActive = false`，`Registry` 發 `ProviderUpdated`），Gateway 不再對它簽發新憑證；
它仍可收取已完成工作的款項（已簽發、已附署的憑證照常結算），這是設計目標。每次罰沒以當下質押的 10% 計算，
因此重複雙簽的懲罰隨質押遞減；下架與曝險上限界定此風險。

### 6.5 供應商註冊與質押（Registry）

- `registerProvider(endpointUrl, pubKey, openapiURI, stakeAmount)`：無須審核，質押即上架。`stakeAmount ≥ minStake`；`pubKey` 可為空，否則必須是 32 bytes（X25519，§16）；已註冊者 revert；質押 USDC 經 `safeTransferFrom` 轉入 Registry。
- `updateProvider(endpointUrl, isActive, openapiURI)`：冷卻期內或質押低於 `minStake` 時不得設為啟用；公鑰不能更新（更換需解除質押後重新註冊）；能改什麼見下方「`updateProvider` 能改什麼」。
- `initiateUnstake()`：啟動 7 天冷卻並立即下架；`completeUnstake()` 在四個條件同時成立時取回剩餘質押並刪除註冊（條件見下方表）。
- `slash` 與 `compensate` 只有 Dispute 合約能呼叫：罰沒款經 `Vault.depositToTreasury` 進國庫，補償經 `Vault.depositFor` 記給使用者；兩者都不滯留在 Registry。
- Gateway 認定的有效供應商：Indexer 鏡像到的註冊（本部署的鏈）、啟用中、不在冷卻期。

**供應商在 Registry 的狀態。** 上面的條列分別說明每個函式；這張圖把它們串成一條生命週期，讓讀者看出「什麼時候算上架、什麼時候被下架、什麼時候能領回質押」。Registry 沒有獨立的狀態欄位，圖中的狀態由 `registeredAt`、`isActive` 與 `cooldownEnd` 推得。

**圖：供應商的註冊、下架與解除質押。** 回答「供應商在哪些條件下會從活躍變成下架，以及怎樣才能取回質押」。

```mermaid
stateDiagram-v2
    state "未註冊（含已解除）" as None
    state "活躍" as Active
    state "已下架（仍註冊）" as Off
    state "冷卻中（已下架）" as Cool
    [*] --> None
    None --> Active : registerProvider（質押）
    Active --> Off : updateProvider 停用
    Active --> Off : 質押低於 minStake
    Off --> Active : updateProvider 啟用
    Active --> Cool : initiateUnstake
    Off --> Cool : initiateUnstake
    Cool --> None : completeUnstake
```

| 狀態 | 判定（Registry 欄位） | 對外的效果 |
|---|---|---|
| 未註冊（含已解除） | `registeredAt == 0` | 可再次 `registerProvider`；`completeUnstake` 會刪除整筆註冊，所以已解除者與從未註冊者相同 |
| 活躍 | `isActive == true` | 出現在 `getActiveProviders`；Gateway 只對這個狀態的供應商簽發新憑證（Gateway 檢查啟用中且不在冷卻期，兩者在 Registry 內不會同時成立） |
| 已下架（仍註冊） | `isActive == false` 且 `cooldownEnd == 0` | 不簽發新憑證；已簽發、已附署的憑證仍照常結算 |
| 冷卻中 | `cooldownEnd != 0`（`isActive` 必為 `false`） | 同上；質押仍可被罰沒或用於補償 |

**回到活躍。** 只有 `updateProvider(…, true, …)`，且必須同時滿足：不在冷卻期、質押不低於 `minStake`。設計上，冷卻一旦開始就不能取消，質押額只在註冊、罰沒、補償與解除質押時改變，沒有補質押的函式。因此質押因罰沒或補償低於 `minStake` 而被下架的供應商不能自行恢復接單：只有 owner 調降 `minStake`，或供應商走 `initiateUnstake`、`completeUnstake` 後以新的質押重新註冊。

**`updateProvider` 能改什麼。** 任何時候（包含冷卻期）都能改 `endpointUrl` 與 `openapiURI`，也能把自己設為停用；不能改公鑰（`pubKey`）與質押額，也不能在冷卻期或質押不足時設為啟用。

**`completeUnstake` 的四個條件。** 呼叫當下必須同時成立（各自獨立檢查）：

| 條件 | 不成立時 revert | 成立的時間點 |
|---|---|---|
| 已發起解除，且冷卻期滿 | `Registry__CooldownNotStarted`、`Registry__CooldownNotFinished` | `initiateUnstake` 起 7 天 |
| 沒有進行中的爭議 | `Registry__HasActiveDisputes` | 該供應商的爭議都已結案 |
| 沒有延後中的雙簽質押補償 | `Registry__PendingCompensation` | 任何人呼叫 `Dispute.claimEquivocationCompensation` 清除（§6.4） |
| 最後一筆鏈上結算已超過 `DISPUTE_WINDOW`（72 小時；否則供應商可在使用者能提出爭議之前取走質押） | `Registry__DisputeWindowOpen` | 最後一次結算後 72 小時；從未結算過則不受此條限制 |

另外，`Dispute` 與 `Vault` 位址尚未設定時 `completeUnstake` 也會 revert（`Registry__NotConfigured`）；實際等待時間取四個條件中最晚成立者。

**質押被罰沒或補償。** `Dispute` 呼叫 `slash` 或 `compensate` 後，若剩餘質押低於 `minStake`，Registry 立即把活躍的供應商設為停用並發出 `ProviderUpdated`（圖中「質押低於 minStake」那條）；冷卻中的供應商本來就是下架，狀態不變。

**商家資料（`ProviderProfile`，鏈下）**：鏈上 Registry 只存端點、E2EE 公鑰與質押；供應商的名稱、說明、參考單價與網站存在 Gateway 的資料庫，不改合約。

- **簽名**：供應商以 domain A 簽 `ProviderProfile(address provider,string name,string description,uint256 refPrice,string priceNote,string website,uint256 version,uint256 issuedAt)`（§4），簽名者必須等於 `provider`；只支援 EOA。
  Gateway 保存供應商送來的**原字串**與簽名，不改寫；`GET /providers/{address}` 回傳 `profile.signature`，第三方可自行重算 digest 驗證內容沒有被竄改。
  信任前提：Gateway **不能竄改**（沒有供應商的金鑰就無法產生有效簽名），但**可以不提供**（拒絕提交、不回傳、回舊版本）；商家資料不影響資金，不在 Exit 與爭議的路徑上。
- **欄位規則**（Gateway 強制，`Backend/sdk/common/providerProfile.js` 的 `validateProviderProfile` 是同一份）：`name` 必填，1～60 個字元；`description` 必填，1～500；`priceNote` 選填，0～200；
  `website` 選填，空字串或 `https://` 開頭、可被 WHATWG URL 解析、長度 ≤ 200、不含帳密與空白。字數以 Unicode code point 計。所有字串拒絕控制字元（換行只允許在 `description` 與 `priceNote`）與不成對的代理碼位。
  不合規就拒絕，不自動修剪（前後空白視為不合規，由簽署端先修剪）。
- **欄位規則（補充，同一個函式）**：簽署端與第三方實作容易漏掉的規則。
  **未知欄位一律拒絕**：請求本文只允許 `provider`、`name`、`description`、`refPrice`、`priceNote`、`website`、`version`、`issuedAt` 加 `signature`，多出的欄位不會被忽略，而是回 `unknown_field`。
  必填是 `provider`、`name`、`description`、`refPrice`、`version`、`issuedAt`（缺少回 `missing_field`）；`priceNote`、`website` 可省略，視為空字串，簽名也必須簽空字串。
  `provider` 必須是 `0x` 加 40 個十六進位字元：全小寫、全大寫或校驗和正確的混合大小寫都可，混合大小寫但 EIP-55 校驗和錯誤就拒絕；不得是零地址；必須等於請求路徑上的位址（`provider_mismatch`）。
  `refPrice` 只接受十進位字串（不接受 JSON 數字），不含前導 0，至多 13 位且不超過 1,000,000 USDC。
  `version` 與 `issuedAt` 是正整數：安全整數的 JSON 數字，或不含前導 0 的十進位字串（至多 16 位）；簽名涵蓋時一律以十進位字串表示。
  檢查依序是：未知欄位、必填欄位、`provider`、`name`、`description`、`priceNote`、`website`、`refPrice`、`version`、`issuedAt`，回應是第一個不符的（HTTP 400 `BAD_REQUEST`，`error` 為 `invalid_profile`，帶出錯欄位 `path` 與機器可讀的 `reason`）。
- **參考單價**：`refPrice` 是每次呼叫的參考單價（USDC 最小單位的十進位整數字串，> 0 且 ≤ 1,000,000 USDC）。**不具約束力**：實際收費只依供應商 402 回應中的金額與使用者簽的 `maxCap`；Gateway 與合約都不以它收費、限額或爭議判定。
- **版本**：第一份為 1，之後必須恰為現行版本加 1（與代理政策同一套規則，避免被很大的版本號卡住）；`issuedAt` 超過伺服器時間 + 300 秒者拒絕，只作稽核與顯示。每個版本保存一列，現行資料是版本最大的一列。
- **誰能提交**：供應商必須是本鏈已註冊者。先查 Indexer 鏡像；鏡像沒有時才讀一次鏈上 `Registry.isRegistered`（鏡像要等 `safe` 區塊，剛註冊的供應商可能落後 20 分鐘以上）；讀不到鏈時回 `CHAIN_UNAVAILABLE`，不當成通過。
  限流：驗簽前以來源 IP、驗簽後以簽名者本人。註冊後解除質押的供應商，已保存的資料仍在資料庫，但不出現在 `GET /providers`（只列啟用中者）。
- **文字是不可信資料**：內容由供應商任意填寫（協議不審核）。任何顯示它的介面只可當成純文字，不得當成 HTML、Markdown 連結或指令；`website` 只是供應商自稱的網址，不代表它與端點屬於同一個主體。
  代理與工具在把這些文字交給語言模型時，也必須視為資料而不是指令。
- **查詢**：`GET /providers` 每列帶 `profile`（不含簽名；沒有時為 `null`）與 `profileStatus`（`complete`／`missing`）；先依有無商家資料（有者在前），兩組內都依質押由大到小、再依位址；
  `q` 依商家名稱做不分大小寫的子字串搜尋（上限 60 個字元）。
  `GET /providers/{address}/profile` 只回現行商家資料與簽名（`{ address, profile }`，沒有資料時 `profile` 為 `null`、不回 404），不依賴 Indexer 鏡像：商家資料在提交時已讀鏈確認並存進資料庫，而 `GET /providers/{address}` 要等鏡像到 `safe` 區塊才有；這個端點不判斷位址是否已註冊。


## 7. 鏈下帳本（PostgreSQL 權威）

每個地址一個帳戶，角色不分帳（鏈上也是同一餘額）。分桶：

| 桶 | 意義 | 是否在鏈上餘額內 |
|----|------|----------------|
| `AVAILABLE` | 可簽發、可出金 | 是 |
| `LOCKED` | 有效圈存總額 | 是 |
| `SPENT_UNPOSTED` | 已鏈下消費、尚未上鏈扣款 | 是 |
| `WITHDRAW_PENDING` | 已簽出金 proof、尚未確認使用 | 是 |
| `EARNED_UNPOSTED` | 供應商已鏈下入帳、尚未上鏈 | 否 |
| `BOND_HELD` | 爭議保證金 | 否（鏈上另記） |

另有非分桶欄位 `disputeReserved`（鏡像鏈上保留額）：可動用額 = `AVAILABLE − disputeReserved`。

PostgreSQL 是鏈下帳本的權威來源；鏈上資產與已確認的合約狀態以鏈上為準。

**對帳式**（Indexer 連續套用到區塊 B 時）：`鏈上餘額(addr, B) = AVAILABLE + LOCKED + SPENT_UNPOSTED + WITHDRAW_PENDING`。
鏈下操作（圈存、回報、到期、出金簽發、回收）只在桶之間搬移，不改變右式；只有鏈上事件會改變它。

**分錄規則**：每個資金效果是一組分錄，帶唯一 `opKey`；同一 `opKey` 第二次套用為無動作。分錄、業務狀態與 Outbox 在同一個 PG 交易提交。
鏈上事件的 `opKey` 含 blockHash：重組後同一筆交易落在新區塊是另一個事件，舊事件先以反向分錄撤銷；同一個事件在重組後回到原區塊時，以遞增的世代後綴（`:g1`、`:g2`…）產生新的 `opKey`。
一個資料庫的帳本只對應一個 Vault 部署；重新部署必須使用新的資料庫（Gateway 啟動時檢查，不符即拒絕啟動）。
`AVAILABLE` 允許為負（鏈上事實與鏈下帳不符時），其餘各桶由資料庫的 CHECK 保證非負。

| 操作 | `opKey` | 分錄 |
|------|---------|------|
| 入金確認（含質押補償、跨鏈入金、Router 入金，都經 `depositFor` 入帳） | `deposit:{chain}:{blockHash}:{log}` | AVAILABLE +a |
| 簽發圈存 | `lock:{uuid}` | AVAILABLE −cap、LOCKED +cap |
| 回報 X | `settle:{uuid}` | LOCKED −cap、AVAILABLE +(cap−X)、SPENT_UNPOSTED +X；供應商 EARNED_UNPOSTED +(X−fee) |
| 無回報且到 `settleDeadline` | `expire:{uuid}` | LOCKED −cap、AVAILABLE +cap |
| 鏈上結算（與鏈下一致） | `posted:{chain}:{blockHash}:{log}` | 使用者 SPENT_UNPOSTED −X；供應商 EARNED_UNPOSTED −(X−fee)、AVAILABLE +(X−fee)（鏈上實際費率與預估的差額另記入累計收益） |
| 鏈上結算（鏈下尚未回報） | 同上 | 使用者 LOCKED −cap、AVAILABLE +(cap−Y)；供應商 AVAILABLE +(Y−fee) |
| 鏈上結算金額與鏈下不同（雙簽） | 同上，另記 `conflict` | 使用者 SPENT_UNPOSTED −X、AVAILABLE +(X−Y)；供應商 EARNED_UNPOSTED −(X−fee)、AVAILABLE +(Y−fee)；標記待舉證並告警 |
| 鏈上結算，但鏈下沒有這張憑證，或憑證為 `PREPARED`、`CANCELLED` | 同上 | 使用者 AVAILABLE −Y；供應商 AVAILABLE +(Y−fee)；以鏈上為準入帳並發 `settlement_without_ticket` 告警、寫稽核紀錄，憑證列不改成 `POSTED`；使用者可用餘額可能為負 |
| 鏈上結算，但鏈下已釋放／沖銷（憑證為 `EXPIRED`、`VOID`） | 同上，另記 `conflict` | 分錄同上；憑證列轉為鏈上 `POSTED` 並標記 `conflict`，發 `settlement_after_release` 告警 |
| 永久無法上鏈 | `void:{uuid}` | 使用者 SPENT_UNPOSTED −X、AVAILABLE +X；供應商 EARNED_UNPOSTED −(X−fee) |
| 出金 proof 簽出 | `withdraw:{id}` | AVAILABLE −a、WITHDRAW_PENDING +a |
| 出金確認 | `withdrawn:{chain}:{blockHash}:{log}` | WITHDRAW_PENDING −a；proof 已回收或鏈下沒有這張 proof 時改為 AVAILABLE −a，並告警 |
| proof 逾期未用 | `reclaim:{id}` | WITHDRAW_PENDING −a、AVAILABLE +a |
| Exit 放款 | `exit:{chain}:{blockHash}:{log}` | AVAILABLE −a（不足時差額保留為負值並告警） |
| 爭議保證金收取（由錢包） | `bond-reserve:{chain}:{blockHash}:{log}` | BOND_HELD +b（不影響可用餘額） |
| 爭議保證金釋放 | `bond-release:{chain}:{blockHash}:{log}` | 付款人 BOND_HELD −b；收款對象 AVAILABLE +b |
| 爭議退款（由供應商餘額） | `dispute-refund:{chain}:{blockHash}:{log}` | 供應商 AVAILABLE −paid；使用者 AVAILABLE +paid（質押補足的部分以入金事件入帳） |
| 重組撤銷 | `revert:{原 opKey}` | 原分錄的反向 |

**圖一：使用者帳戶的四個桶。** 這張圖回答：使用者的餘額在簽發、回報、結算與出金之間怎麼搬。箭頭上的第一個詞是操作名稱，對應上表的 `opKey` 前綴；`AVAILABLE`、`LOCKED`、`SPENT_UNPOSTED`、`WITHDRAW_PENDING` 四個桶的總和等於鏈上餘額（對帳式）。

```mermaid
flowchart TB
    DEP["鏈上入金事件"]
    AV["AVAILABLE"]
    LK["LOCKED"]
    SP["SPENT_UNPOSTED"]
    WP["WITHDRAW_PENDING"]
    OUT["離開鏈下帳本"]

    DEP -->|"deposit"| AV
    AV -->|"lock 簽發圈存"| LK
    LK -->|"settle 消費 X"| SP
    LK -->|"settle 釋放 cap−X"| AV
    LK -->|"expire 到期未回報"| AV
    SP -->|"posted 鏈上結算"| OUT
    SP -->|"void 永久無法上鏈"| AV
    AV -->|"withdraw 簽出 proof"| WP
    WP -->|"withdrawn 出金確認"| OUT
    WP -->|"reclaim 逾期未用"| AV
    AV -->|"exit Exit 放款"| OUT
```

| 桶或節點 | 意義 |
|---|---|
| `AVAILABLE` | 可簽發、可出金 |
| `LOCKED` | 有效圈存 |
| `SPENT_UNPOSTED` | 已鏈下消費、尚未上鏈扣款 |
| `WITHDRAW_PENDING` | 已簽出金 proof、尚未確認使用 |
| 離開鏈下帳本 | 鏈上同額扣款（結算）或轉出（出金、Exit） |

- `settle`：回報 X 時，`LOCKED` 減 cap，其中 X 轉入 `SPENT_UNPOSTED`、`cap − X` 回到 `AVAILABLE`。
- `expire`：無回報且過 `settleDeadline`，`LOCKED` 全額回到 `AVAILABLE`。
- `void`：永久無法上鏈（條件見下文），`SPENT_UNPOSTED` 回到 `AVAILABLE`。
- `reclaim`：出金 proof 逾期未用，`WITHDRAW_PENDING` 回到 `AVAILABLE`。

**圖二：供應商的未上鏈收入。** 這張圖回答：供應商的收入在鏈上結算前記在哪裡，以及永久無法上鏈時誰承擔。`EARNED_UNPOSTED` 不在鏈上餘額內；供應商的入金、出金與 `AVAILABLE` 的分桶與使用者帳戶相同。

```mermaid
flowchart TB
    LK["使用者 LOCKED"]
    EU["EARNED_UNPOSTED"]
    AVP["供應商 AVAILABLE"]
    GONE["沖銷"]

    LK -.->|"settle 記入 X−fee"| EU
    EU -->|"posted 轉為可用"| AVP
    EU -->|"void 供應商承擔"| GONE
```

- `settle`：使用者回報 X 的同時，供應商 `EARNED_UNPOSTED` 加 `X − fee`。
- `posted`：鏈上結算後，`EARNED_UNPOSTED` 減 `X − fee`、`AVAILABLE` 加 `X − fee`。
- `void`：反向沖銷，`EARNED_UNPOSTED` 減 `X − fee`，供應商承擔損失，國庫不補貼。

圖中省略：`BOND_HELD`（爭議保證金，不在鏈上餘額內，見上表）、鏈上結算與鏈下不一致時的 `conflict` 分錄、爭議退款、重組撤銷，以及供應商的入金與出金（與使用者帳戶的分桶相同）。

`void` 的條件（永久無法上鏈）只在 `now > settleDeadline` 且鏈上確認沒有紀錄時成立；「期限已過」以 finality 區塊的時間判定、「鏈上沒有紀錄」也在同一個 finality 區塊查詢，不用本機時鐘。
RPC 錯誤、交易結果未知、餘額暫時不足都不是永久失敗。永久無法上鏈的項目由供應商承擔損失：反向沖銷鏈下帳本，國庫不補貼。
負的 `AVAILABLE` 不截為 0：帳戶標記 `deficit`，禁止簽發與出金並告警。

**出金 proof**（`withdrawService`；Gateway 先扣款再交出 proof）：驗證 `WithdrawRequest` 簽名（時間在簽名窗內，同一個 digest 只能簽出一張 proof；同一份簽名重試回傳同一張仍有效的 proof）、
Indexer 運作中且帳戶可操作、沒有進行中的 Exit、`AVAILABLE − disputeReserved ≥ amount`、鏈上可用餘額（讀不到即停止）扣除全部鏈下保留（`LOCKED + SPENT_UNPOSTED + WITHDRAW_PENDING`）後仍 ≥ amount、
配發 nonce（鏈上該 nonce 已被使用但鏈下沒有紀錄時停止，交人工處理）。proof 逾期未用時，`reclaimCron` 只在「finality 區塊時間已超過 deadline 加緩衝、且同一個 finality 區塊查得 `isNonceUsed` 為 false」時才回收；
RPC 錯誤或狀態未知一律不動作。

**Redis**：只保存三類資料：帳戶餘額快照投影、限流計數，以及出金告警的滑動窗。鍵的命名空間前綴為 `x402:v3:{chainId}:{vault 位址前 8 個 hex}`（`src/redis/keyBuilder.js`），重新部署後自動換到新的命名空間。

- 帳戶快照（Hash，`{prefix}:acct:{address}`）：欄位為 `version`（對應 `Account.version`）、各分桶、`disputeReserved`、`totalEarned`、`updatedAt`。由 outbox 消費 `ACCOUNT_PROJECTION` 事件，以 Lua 的 `setSnapshotIfNewer` 寫入（版本較新時才覆寫，重複或亂序投遞都安全）；可由 PG 重建（`Backend/scripts/rebuild-redis.js`，對帳 worker 也會修復）。API 讀餘額（`GET /user/{address}/balance`、`GET /provider/{address}/balance`，以及 `GET /providers/{address}` 內的供應商餘額）的路徑：先讀這份快照，命中就直接回，**不與 PG 比對版本**；未命中或 Redis 不可用時才讀 PG，並（盡力）回填快照。快照由 outbox 非同步更新，剛提交的帳本變動可能短暫看不到；餘額回應的 `asOf.appliedBlock` 與 `asOf.updatedAt` 讓呼叫端判斷新舊。
- 限流計數（`{prefix}:rl:{route}:{key}`，窗口 60 秒）：路徑帶 `{address}` 的列表與餘額讀取端點（`/user/{address}/*` 的 GET、`/provider/{address}/balance｜macaroons`）同時計入地址桶與 IP 桶（IP 桶上限為路由上限的 5 倍）；其餘公開讀取端點只計來源 IP 桶，不以路徑上宣稱的地址為鍵，所以第三方無法用某個地址耗盡它的讀取額度，供應商目錄與商家資料的讀取就屬於這一類（`GET /providers` 用 `providers_list`，`GET /providers/{address}` 與 `GET /providers/{address}/profile` 共用 `provider_detail`）；擁有者自己用的寫入端點（憑證簽發、出金、Gasless 受理、委託、政策與商家資料寫入）與供應商的證據匯出、中介層下載（`GET /provider/{address}/evidence`、`GET /provider/{address}/sdk`）在驗簽前只計 IP 桶（上限為 5 倍），驗簽後另有以簽名者本人為鍵的桶（宣稱別人的地址或不帶地址都無法繞過）；委託簽發的簽名者是委派金鑰，每份委託一個桶。
  Redis 不可用時：GET 放行，POST 回 500（沒有濫用防護時不簽發）。各路由上限見 `src/redis/rateLimiter.js`。
- 出金告警滑動窗（`{prefix}:alert:withdraw-window`）：只用於告警、不阻擋出金；Redis 不可用時退回行程內計算。

Redis 不保存分散式鎖、Provider 快取或 Exit 停簽標記：並行控制用 PG 的列鎖與 advisory lock，Exit 進行中停止簽發由 PG 的 `ExitRequest` 判斷（`EXIT_IN_PROGRESS`）。
快照可由 PG 重建；限流與告警窗遺失只會重新計數，不影響資金。資金判斷只讀 PG 並鎖定帳戶列。

### 7.1 鏈上到鏈下的同步資料流

§7 說帳本規則、§10 說進度語意，但「一個鏈上事件如何變成使用者在 API 看到的餘額」要跨 §7、§10、§12 才拼得起來；排查「餘額為什麼沒更新」或「為什麼某個帳戶不能簽發」時，需要知道每一段誰寫、誰讀、在哪裡會停。

**圖：從鏈上事件到 API 回應。** 實線是正常路徑。帳本與 outbox 在同一個 PostgreSQL 交易提交；Redis 只是由 outbox 投影出的快取。

```mermaid
flowchart TB
    CH["鏈上（Vault 等合約）"]
    IDX["Indexer"]
    PG[("PostgreSQL 帳本與 outbox")]
    OW["outboxWorker"]
    RD[("Redis 帳戶快照")]
    API["API 讀取端點"]
    RW["reconciliation"]

    CH -->|"1 getLogs 到 safe 區塊"| IDX
    IDX -->|"2 同交易寫分錄與 outbox"| PG
    PG -->|"3 領取 outbox 事件"| OW
    OW -->|"4 版本較新才覆寫"| RD
    API -->|"5 先讀快照"| RD
    API -->|"6 未命中讀 PG 並回填"| PG
    RW -->|"7 讀 scannedBlock 的餘額"| CH
    RW -->|"8 讀帳本，寫 hold"| PG
    RW -->|"9 不一致以 PG 重寫"| RD
```

**這張圖回答：** 每個步驟由哪個元件執行、資料落在哪裡。補充：

- 步驟 1：只掃 finality 區塊（預設 `safe`）以內，重組偵測先於掃描；RPC 不支援 `safe` 時停在原地並記錄錯誤，不降級為 `latest`（§10）。
- 步驟 2：每個資金效果以 `opKey` 去重，同一個 PG 交易內更新 `Account`、寫 `LedgerOp`／`LedgerEntry`，並為每個受影響的帳戶各寫一筆 `ACCOUNT_PROJECTION` 的 `OutboxEvent`。`opKey` 規則與重組時的反向分錄見 §7 的表。
- 步驟 3、4：outbox 以租約領取（多個行程不會取到同一批）；寫入時讀的是 PG **當下**的 `Account`，只在版本較新時覆寫。事件超過重試次數（預設 8）不影響帳本，由步驟 9 修復。
- 步驟 5、6：API 讀餘額先讀快照、未命中才讀 PG 並回填；命中時不與 PG 比對版本，所以剛提交的帳本變動可能短暫看不到（見上方 Redis 說明）。
- 資金判斷（簽發、出金、回報）**不經過 Redis**：只讀 PG 並鎖定帳戶列（§7）。
- 步驟 7～9：對帳以同一個 PG 快照讀 `scannedBlock` 與帳戶列，再向鏈上讀該區塊的餘額；Indexer 在一輪中途時略過鏈上比對。結果寫入 `ReconciliationRun`（`GET /admin/metrics` 讀它）。

**圖：Indexer 一輪掃描怎麼決定能不能推進進度。** 描述一個鏈上事件落在「已套用」、「死信」或「下輪重掃」的決策。

```mermaid
flowchart TB
    S["取得 safe 區塊"] --> R{"hash 相符？"}
    R -->|"否"| UN["回溯到共同祖先，反向分錄"]
    UN --> L
    R -->|"是"| L["getLogs 到 safe"]
    L --> E["逐筆套用事件"]
    E --> Q{"套用結果？"}
    Q -->|"成功或已處理"| N["下一筆"]
    Q -->|"永久錯誤"| D["記死信，繼續"]
    Q -->|"暫時錯誤"| T["不推進，下輪重掃"]
    D --> N
    N --> A["全部完成：推進 scannedBlock"]
```

**這張圖回答：** 為什麼 `appliedBlock` 可能落後 `scannedBlock`，以及哪些情形會讓帳戶停止資金操作。補充：

- 比對的是已保存的區塊 hash（保留最近 256 個）；RPC 回傳 null 區塊是「不知道」，這一輪中止並重試，不當成重組（§10）。
- 暫時錯誤重試次數用盡（預設 5 次）後也記為死信。死信不阻擋後續事件：`scannedBlock` 照常推進，但 `appliedBlock` 停在最低死信之前，`/meta.indexer.status` 為 `degraded`。
- 死信涉及的帳戶（無法解碼的事件為全部帳戶）簽發與出金停止（`assertAccountOperable`）；Solver 合約的事件例外（§10）。死信只能以 `scripts/dead-letters.js` 或 `POST /admin/dead-letters/{id}/retry` 重試，重試前會核對該區塊仍在主鏈上（比對 `blockHash`）；沒有「略過」。
- 同一個 PG 交易內才把事件記為 `APPLIED`，所以事件的資金效果與它的處理紀錄不會只留下一半。

**圖：跨鏈入金的資料如何進帳本。** 跨鏈相關的資料表只追蹤流程，**帳本只由 Vault 的 `Deposit` 事件入帳**（§12.1）。

```mermaid
flowchart TB
    SRC["來源鏈 DepositForBurn"]
    CW["cctpWatcher"]
    CD[("CrossChainDeposit")]
    SB["solverBot"]
    CR["cctpRelayer"]
    VT["目標鏈 Vault Deposit 事件"]
    IDX["Indexer"]
    LG[("帳本 AVAILABLE")]

    SRC -->|"掃到 head 減確認數"| CW
    CW -->|"寫入 DETECTED"| CD
    CD -->|"待墊付"| SB
    SB -->|"fulfillIntent"| VT
    CD -->|"待 settle"| CR
    CR -->|"settle"| VT
    VT -->|"safe 後套用"| IDX
    IDX -->|"deposit 分錄"| LG
```

**這張圖回答：** 跨鏈入金哪一步才會增加餘額。補充：`cctpWatcher` 不動帳本也不送交易，每條來源鏈各有游標，一條出錯不影響其他條（§10、§12.6）；`solverBot` 與 `cctpRelayer` 送出交易後，先以收據記下狀態，再由 Indexer 鏡像的 `SolverEvent` 核對，目標鏈重組掉該交易時退回前一個狀態重做（§12.6）。來源鏈的漏記沒有對帳兜底，使用者可以交易雜湊登記入金（§10）。

**各資料表由誰寫、誰讀：**

| 資料表 | 誰寫 | 誰讀 | 用途 |
|---|---|---|---|
| `ProcessedEvent`（`APPLIED`／`DEAD`／`REVERTED`） | Indexer | `assertAccountOperable`、`/meta` 與 `/health` 的 `gaps`、對帳（缺口帳戶）、死信工具 | 事件去重、死信、重組撤銷用的紀錄 |
| `IndexedBlock` | Indexer | Indexer（重組偵測） | 最近 256 個區塊 hash |
| `IndexerState` | Indexer | `assertIndexerLive`、`/meta`、`/health`、對帳 | `scannedBlock`、`safeBlock`、`lastError` |
| `LedgerOp`、`LedgerEntry`、`Account` | Indexer（鏈上事件）、API 服務（簽發、回報、出金）、`expiryCron`、`reclaimCron` | API 服務（鎖列判斷）、`outboxWorker`、對帳 | 權威帳本（§7） |
| `OutboxEvent` | 帳本變動的同一個 PG 交易 | `outboxWorker` | Redis 投影的待辦 |
| `ReconciliationHold` | `reconciliation`、`mandateReconciler` | `assertAccountOperable`、`assertMandateOperable` | 停止帳戶的簽發與出金（§10、§5.1） |
| `ReconciliationRun` | `reconciliation` | `GET /admin/metrics` | 最近一次對帳結果 |
| `CrossChainDeposit`、`CrossChainCursor` | `cctpWatcher`、`solverBot`、`cctpRelayer`、`POST /crosschain/deposits` | 跨鏈 API（`GET /crosschain/deposits/{id}`） | 流程進度，不是帳本 |
| `SolverEvent`、`OnChainTransaction` | Indexer | `cctpRelayer`（核對）、`GET /user/{address}/transactions` | 事件鏡像與交易紀錄 |

## 8. 憑證狀態機（PG `MacaroonTicket.status`）

```
PREPARED --issue--> LOCKED --report X>0--> SETTLED --鏈上紀錄--> (onChainStatus = POSTED)
    |                  |--report 0-------> SETTLED（actual=0，不上鏈）
    |                  |--無回報且過 settleDeadline--> EXPIRED
    |                  |--鏈上自行結算 Y--> SETTLED（source=CHAIN）
    +--逾時未簽發--> CANCELLED
SETTLED --過 settleDeadline 且鏈上無紀錄--> VOID（依 §7 沖銷）
```

爭議不是憑證狀態：以 `Dispute` 表關聯，不影響上鏈與到期（`DISPUTED` 列舉值只保留給舊資料，不再寫入）。
`onChainStatus`：`NONE`／`QUEUED`／`SENDING`／`POSTED`／`VOID`。被拒絕的項目回到 `QUEUED` 並記錄 `lastRejectReason`。

**圖：憑證狀態機（`MacaroonTicket.status`）。** 對應上方的文字圖，另加兩條只在異常時出現的轉移（鏈上仍結算已釋放或已沖銷的憑證）。`POST /x402/settle` 對未經 prepare 的授權會在同一個交易內先建立 `PREPARED` 列再簽發，所以圖中同樣從 `PREPARED` 出發；`DISPUTED` 列舉值只保留給舊資料。

```mermaid
stateDiagram-v2
    [*] --> PREPARED : prepare（無資金效果）
    PREPARED --> LOCKED : issue（簽發，圈存並附署）
    PREPARED --> CANCELLED : 逾時未簽發（expiryCron）
    LOCKED --> SETTLED : 供應商回報 X（0 也是 SETTLED，不上鏈）
    LOCKED --> SETTLED : 供應商未回報而自行送鏈，Indexer 依鏈上事件
    LOCKED --> EXPIRED : 無回報且過 settleDeadline，鏈上無紀錄
    SETTLED --> VOID : X 大於 0 尚未上鏈，過 settleDeadline 且鏈上無紀錄
    EXPIRED --> SETTLED : 鏈上仍結算（衝突，告警）
    VOID --> SETTLED : 鏈上仍結算（衝突，告警）
```

這條互動分成兩段：先是簽發與使用，再是回報與結算上鏈。回報的簽名用供應商金鑰（`UsageReport`），結算附署用 Gateway 附署金鑰。

**圖一：憑證的簽發與使用。** 這張圖回答：使用者如何取得憑證、憑證如何交給供應商。憑證經 prepare 為 `PREPARED`，簽發後為 `LOCKED`。

```mermaid
sequenceDiagram
    autonumber
    participant U as "使用者或代理端"
    participant GW as "Gateway"
    participant P as "供應商"
    participant V as "Vault"

    U->>GW: POST /auth/macaroon/prepare
    GW-->>U: 待簽的 LockAuthorization
    Note over U: 簽 LockAuthorization
    U->>GW: POST /auth/macaroon
    GW-->>U: PaymentPayload
    U->>P: 請求與憑證
    P->>V: 讀鏈：附署者、是否已結算
    P-->>U: 服務回應
```

1. prepare：Gateway 回傳待簽的 `LockAuthorization`（含 `macaroonId`、`expiresAt`），憑證為 `PREPARED`。
2. 使用者以 EIP-712 簽 `LockAuthorization`，送 `POST /auth/macaroon`。
3. Gateway 檢查帳戶、Exit、餘額、供應商曝險，簽圈存附署，`AVAILABLE` 轉入 `LOCKED`；憑證為 `LOCKED`。
4. `PaymentPayload` 含使用者簽名與圈存附署；使用者在 `PAYMENT-SIGNATURE` 帶它與請求一起交給供應商。
5. 供應商讀鏈確認附署者有效、憑證尚未結算，再回應服務。

**圖二：回報與結算上鏈。** 這張圖回答：供應商怎麼把用量變成鏈上結算，以及 Gateway 失聯時的退路。這是正常路徑；Gateway 失聯時改走最後一段的自行送鏈（§3、§9）。

```mermaid
sequenceDiagram
    autonumber
    participant P as "供應商"
    participant GW as "Gateway"
    participant V as "Vault"
    participant IDX as "Indexer"

    Note over P: 到期前簽 UsageReport
    P->>GW: POST /provider/report
    GW-->>P: 結算附署與證據包
    GW->>V: postSettlement
    V-->>IDX: SettlementItemApplied
    Note over IDX: 套用 posted 分錄
    opt Gateway 失聯
        P->>V: postSettlement（自存證據包）
    end
```

1. 供應商到期前簽 `UsageReport`；同一張憑證只簽一個金額。
2. Gateway 驗簽，憑證為 `SETTLED`，`LOCKED` 轉入 `SPENT_UNPOSTED`，簽結算附署；回傳結算附署與證據包，供應商須保存。
3. Gateway 每小時以有界批次呼叫 `postSettlement`；Vault 發 `SettlementItemApplied`。
4. Indexer 套用 `posted` 分錄，`onChainStatus` 為 `POSTED`。
5. Gateway 失聯時，供應商憑自存的證據包自行 `postSettlement`：階段一需結算附署，階段二不需要。

圖中省略：會話協議的 Voucher 與 Receipt（§15）、各種拒絕路徑、回報 0 的憑證（不上鏈，鏈下全額釋放）與代送交易的細節（§9、§17）。

### 8.1 簽發（`POST /auth/macaroon/prepare`、`POST /auth/macaroon`）

- **prepare**：產生 UUID 與待簽的 `LockAuthorization`（`ttlSeconds` 為 60～3600 的整數，預設 600；供應商必須是有效供應商），寫入 `PREPARED` 紀錄（無資金效果）。
  ID 由伺服器配發並與使用者、供應商、金額、期限綁定：客戶端不能指定他人的 ID；逾時（預設 120 秒）未簽發的 `PREPARED` 轉為 `CANCELLED`。
- **issue**：驗證簽名者（使用者，或登記的委派金鑰，§5.1）與 `PREPARED` 紀錄逐欄相符，在同一個 PG 交易內鎖定帳戶、檢查：Indexer 運作中且帳戶可操作（沒有負的可用餘額、涉及該地址的死信缺口、未解除的對帳 hold）、
  沒有進行中的 Exit、`AVAILABLE − disputeReserved ≥ maxCap`、供應商曝險（`LOCKED` 加「已回報、尚未上鏈」的金額，加上這張不得超過 `質押 × PROVIDER_EXPOSURE_MULTIPLIER`），
  然後簽圈存附署、寫入圈存分錄、把憑證改為 `LOCKED`、保存簽名。PG 提交成功才回傳憑證；帳本狀態不寫 Redis（只有路由的限流計數，Redis 不可用時簽發回 500，§7）。
  同一份簽名的重送回傳既有的憑證，不重複扣款；其餘重複的 ID 一律拒絕。授權的 `expiresAt` 距現在不得超過 `MACAROON_MAX_TTL`。
- 曝險檢查在供應商的交易層級 advisory lock 下加總，不同使用者並行簽發給同一個供應商時不會一起通過上限。
- `POST /x402/settle`（`settle402-batch`，§18.1）走同一個簽發函式，但 `macaroonId` 由客戶端自選、未經 prepare；仍受唯一鍵保護，不會覆寫：ID 已存在時，只有「`LOCKED` 憑證的同一份簽名重送」（回傳既有結果）或「與 `PREPARED` 紀錄逐欄相符」（照常簽發）會成功，其餘一律拒絕。

### 8.2 回報（`POST /provider/report`）

供應商簽 `UsageReport` 後回報：簽名必須出自該憑證的供應商；`0 ≤ actualAmount ≤ maxCap`（超過上限的有效簽名保存為證據後拒絕）；憑證必須是 `LOCKED` 且在回報期限內。
接受後在同一個 PG 交易內：憑證改為 `SETTLED`、寫入 `settle` 分錄（§7）、保存簽名；`X > 0` 時簽出結算附署並排入代送，`X = 0` 時不上鏈。
一張憑證只接受一個金額：憑證已是 `SETTLED` 時，相同金額的重送回傳相同結果，不同金額拒絕（`CONFLICTING_REPORT`）並**保存為衝突證據**（兩份簽名皆保留，可用於 `Dispute.slashEquivocation`；即使回應是錯誤，證據也已提交）。
憑證不存在、或是尚未簽發的 `PREPARED` 與已取消的 `CANCELLED` 時回 `CREDENTIAL_NOT_FOUND`（不驗簽、不保存）；其餘不是 `LOCKED`／`SETTLED` 的狀態，或已過回報期限（`expiresAt + REPORT_GRACE`），回 `CREDENTIAL_REPORT_CLOSED`。`CONFLICTING_REPORT` 與 `CREDENTIAL_REPORT_CLOSED` 都先把有效的簽名存成證據（`accepted=false`）再回應。
回應含完整證據包（§9）。

## 9. 結算代送（Gateway）

- 每小時觸發，一次處理多個有界批次（每批最多 `SETTLEMENT_BATCH_SIZE`，一輪最多 `SETTLEMENT_MAX_BATCHES_PER_RUN` 批）；Exit 進行中帳戶的項目優先並立即送出（由 `exitChallenger` 每 30 秒檢查進行中的 Exit 時觸發）。
- 送出前逐筆預檢：鏈上已結算的項目直接跳過（他人已代送，等 Indexer 依事件結案，不記原因）；讀不到鏈上狀態時本輪跳過、不記原因；
  已過 `settleDeadline` 或 `eth_call` 模擬會被拒的項目隔離並記錄原因（`lastRejectReason`），不進批次。委託憑證被拒時，先以鏈上委託狀態歸類到 11～16；
  永久原因（11、12、14、15、16）寫入後就被排除出之後的選批，只告警一次，到期由 `expiryCron` 沖銷；暫時原因（10、13）每輪重試到 `settleDeadline`。
- 交易狀態機（`SettlementTx`）：`PENDING`（已在 PG 保存簽名交易、hash、nonce 與項目，尚未廣播或廣播結果未寫回）→ `SENDING`（已廣播、結果未知）→ `MINED` | `DROPPED`。
  廣播前先保存簽名交易；廣播後任何錯誤都保留 `SENDING`，由對帳以收據與 `getSettlement(macaroonId)` 判定；判明前不重組、不沖銷，有未判明的交易時不送新批次。
  `SENDING` 的項目過了 `settleDeadline` 且 finality 區塊上沒有紀錄時，由 `expiryCron` 作廢。因鏈上以 `macaroonId` 去重，重送同一項目不會重複扣款。
- 每筆項目以鏈上事件 `SettlementItemApplied`／`Rejected` 結案；本 worker 不寫帳本，項目是否入帳只由 Indexer 依鏈上事件決定。供應商自行送鏈的項目同樣由 Indexer 識別。
- 交易的重送、加價、放棄與「被取代」的判定依 §17（與供應商 SDK、Gasless 代送共用同一套規則）。
- 到期處理（`expiryCron`）：`PREPARED` 逾時 → `CANCELLED`；`LOCKED` 過 `settleDeadline` 且 finality 區塊上鏈上無紀錄 → `EXPIRED`（全額釋放）；`SETTLED`（`X > 0`）尚未上鏈、過 `settleDeadline` 且鏈上無紀錄 → `VOID`（§7）。鏈上狀態未知時本輪不做釋放與沖銷。
- 結算證據包（`x402-evidence-v3`，`sdk/common/types.js` 的 `EVIDENCE_VERSION`）：`{ version, chainId, vault, macaroonId, authorization, userSignature, lockAttestation, report, providerSignature, settlementAttestation }`，
  全部是當事人簽名的公開資料，不含任何秘密。Gateway 在回報回應中交出，供應商應立刻保存；Gateway 停機後供應商仍可離線提交（`Backend/scripts/provider-settle.js`、`sdk/provider/settle.js`；只需要 RPC 與付 gas 的金鑰）。
  取回證據（`GET /provider/{address}/evidence`、`GET /macaroons/{id}/evidence`）需以 `AuthQuery`（§4）簽名證明是當事人。HTTP 細節如下（`Backend/src/api/middlewares/index.js` 的 `requireAuthQuery`、`Backend/src/api/routes/index.js`），第三方的供應商端實作要照這個格式取回證據。
  供應商的付款中介層（`sdk/provider`）從 `GET /provider/{address}/sdk` 取得（repo 是私有的）：`AuthQuery.macaroonId` 固定為 `"sdk"`，簽名者須等於路徑地址且已註冊為供應商（否則 403／404 `PROVIDER_NOT_FOUND`），回 npm 套件 `settle402-provider` 的 `.tgz`（`Backend/src/api/services/providerSdkPackage.js`）；限流與證據匯出相同（路由 `provider_sdk`，每分鐘 10 次）。

| 項目 | 整批匯出 `GET /provider/{address}/evidence` | 單筆 `GET /macaroons/{id}/evidence` |
|---|---|---|
| 誰能呼叫 | 只有該供應商本人：簽名者必須等於路徑上的位址，否則 403 `FORBIDDEN` | 憑證的使用者或供應商，其他人 403 |
| 標頭 | `X-Auth-Account`（簽名者位址）、`X-Auth-Timestamp`（Unix 秒，整數）、`X-Auth-Signature`（對 `AuthQuery` 的 EIP-712 簽名，domain A）；三個都必須有，缺少、格式錯誤或簽名不符回 401 `UNAUTHORIZED` | 同左 |
| 簽名內容 | `AuthQuery{ account, macaroonId: "*", timestamp }` | `AuthQuery{ account, macaroonId: <路徑上的 ID 字串原樣>, timestamp }`：UUID 或 bytes32 都可，大小寫與形式都不轉換，簽名必須簽同一個字串 |
| 時間窗 | `timestamp` 與伺服器時間相差不超過 ±300 秒（`SIGNATURE_WINDOW_SECONDS`），超出回 401。簽名只綁時間窗，沒有一次性 nonce | 同左 |
| 查詢參數 | `onChainStatus`：`NONE`、`QUEUED`、`SENDING`、`POSTED`、`VOID`，可用逗號分隔多個（例如 `QUEUED,SENDING`，Gateway 停機時最需要的兩種），未知值回 400；`since`：Unix 秒，只列建立時間不早於它者，非整數或超出範圍回 400；`cursor`、`page`、`pageSize` | 無 |
| 分頁 | 帶 `cursor`（空字串為第一頁）時採游標分頁：依 `(createdAt, macaroonId)` 遞增，回應 `nextCursor`（`null` 表示沒有下一頁；游標是 base64url 的 JSON，內容不是秘密，無效回 400），匯出期間有新增或狀態改變時不漏不重。不帶 `cursor` 時為 `page`／`pageSize` 頁碼分頁。兩種都是 `pageSize` 預設 50、每頁最多 200 筆（超過時截到 200）；同一份簽名在時間窗內可重複用於翻頁，上限放寬到 200 是為了在窗內少翻頁 | 單筆，不分頁 |
| 回傳 | `{ data: [{ macaroonId, status, onChainStatus, evidence }], pagination, nextCursor? }`；只含狀態為 `LOCKED` 或 `SETTLED` 的本部署憑證 | `{ ticket, evidence, reports }`；`reports` 含收過的全部供應商回報（含被拒絕的衝突回報） |
| 限流 | 驗簽前只以來源 IP 計：路徑上的位址只是宣稱，若當作鍵，任何人都能讓供應商下載不了證據；驗簽後另以簽名者本人計。簽名者桶每 60 秒 60 次，IP 桶為其 5 倍；超過回 429 `RATE_LIMITED`；Redis 不可用時放行 | 只以來源 IP 計，每 60 秒 60 次 |

### 9.1 簽名與證據的資料流

§4 說明每份簽名「誰簽、誰驗」，§9 與 A.3 說明證據包的欄位，但沒有一處說明這些簽名**從哪裡產生、各自存在哪裡、Gateway 停機後還剩誰手上有什麼**。供應商整合者要回答「我必須保存什麼」，使用者要回答「Gateway 消失後我手上有什麼」，答案都在這一節。

**圖：簽名如何組成證據包，再變成鏈上結算紀錄。** 方框依信任邊界分組：使用者端、Gateway、供應商、鏈上。編號是資料產生的先後。

```mermaid
flowchart TB
    subgraph CL["使用者端"]
        LA["LockAuthorization 與簽名"]
        PP["支付憑證 PaymentPayload"]
    end
    subgraph GW["Gateway"]
        LAT["圈存附署"]
        SAT["結算附署"]
    end
    subgraph PR["供應商"]
        UR["UsageReport 與簽名"]
        EV["證據包 evidence-v3"]
    end
    subgraph CH["鏈上 Vault"]
        IT["SettlementItem"]
        RC["SettlementRecord"]
    end

    LA -->|"1 簽名"| LAT
    LAT -->|"2 附署同一 digest"| PP
    PP -->|"3 憑證交給供應商"| UR
    UR -->|"4 回報金額 X"| SAT
    SAT -->|"5 X 大於 0 才簽"| EV
    PP -->|"授權與兩個簽名"| EV
    UR -->|"用量回報與簽名"| EV
    EV -->|"6 轉成 SettlementItem"| IT
    IT -->|"7 postSettlement"| RC
```

**這張圖回答：** 一筆結算上鏈需要的五份簽名（使用者、圈存附署、供應商、結算附署，加上供應商對用量回報的簽名）是誰在哪個時間點產生的。補充：

- 使用者端的簽名者是使用者本人，或擁有者登記的委派金鑰（§5.1）；`LockAuthorization.user` 仍是擁有者。
- 步驟 2：Gateway 驗證使用者簽名、在同一個 PG 交易內保留額度後，才對**同一個 digest** 簽圈存附署；`PaymentPayload` 是由 Gateway 在回應裡以 `MacaroonTicket` 欄位組出，Gateway 不另存整包。
- 步驟 5：結算附署只在 `X > 0` 時簽；`X = 0` 的證據包沒有結算附署，也不上鏈（§3）。同一把 Gateway 金鑰簽兩種附署（§0.6）。
- 證據包有兩個產生者：Gateway（回報回應與兩個取回證據的端點）與供應商 SDK（以收到的憑證加自己簽的回報在本地組出）。兩者格式相同（A.3）；供應商 SDK 只從 Gateway 回應取結算附署，其餘欄位用自己手上的資料，不讓外部回應改寫收款依據（附錄 B.2）。
- 步驟 6、7：Gateway 的 `settlementPoster` 與供應商自行結算都用同一個轉換（A.3 的「證據包到 `SettlementItem` 的對應」）。鏈上只存 `SettlementRecord{user, amount, provider, postedAt}`；四份簽名只留在交易的 calldata，不存在合約狀態裡。

**圖：各份資料存在哪裡。** 圓柱是持久儲存，方框是處理資料的元件；前端（瀏覽器）、代理服務、Gateway 與供應商各有自己的儲存，彼此沒有共用資料庫。圖畫的是代管模式（擁有者在前端主控台簽名）的常見路徑。

```mermaid
flowchart TB
    FE["前端主控台"]
    IDB[("IndexedDB 證據")]
    AS["代理服務"]
    ADB[("代理服務資料庫")]
    GW["Gateway API"]
    PG[("PostgreSQL")]
    PM["供應商中介層"]
    PS[("供應商 store")]
    V["鏈上 Vault"]

    FE -->|"1 簽名換憑證"| GW
    FE -->|"2 憑證與會話授權"| AS
    AS -->|"3 請求與 Voucher"| PM
    PM -->|"票根 Receipt"| AS
    PM -->|"4 用量回報"| GW
    GW -->|"結算附署與證據包"| PM
    GW -->|"5 每小時 postSettlement"| V
    PM -.->|"Gateway 停機時自行送出"| V
    AS -->|"6 證據包（需登入）"| FE
    FE --- IDB
    AS --- ADB
    GW --- PG
    PM --- PS
```

**這張圖回答：** 一份簽名或證據的副本在哪些邊界各有幾份。下表逐項列出（「無」代表該處沒有這份資料，不是尚未實作）。

| 資料 | Gateway PostgreSQL | 供應商 store | 代理服務資料庫 | 前端 IndexedDB | 鏈上 |
|---|---|---|---|---|---|
| `LockAuthorization` 與使用者簽名 | `MacaroonTicket`：`userLockSignature`、`lockNonce`，授權欄位分散在 `userAddress`、`providerAddress`、`maxCapAmount`、`chainId`、`expiresAt` | 在會話紀錄的 `payment.payload` 內 | `AgentEvidence`（`kind = credential`，內含 `paymentPayload`） | 在證據包的 `credential` 欄位內（需同步過） | 結算後在 `postSettlement` 的 calldata；合約狀態沒有 |
| 圈存附署 | `MacaroonTicket.gatewayAttestation` | 在 `payment.payload.gatewayAttestation` | 同上，在 `paymentPayload` 內 | 同上 | 同上（calldata） |
| `PaymentPayload` 整包 | 無（每次由 `MacaroonTicket` 欄位組出） | 會話紀錄的 `payment` | `AgentEvidence`（`credential`） | 證據包的 `credential` | 無 |
| `SessionKey` 授權 | 無（Gateway 不驗證） | 會話紀錄的 `sessionGrant` | `AgentEvidence`（`kind = session`） | 證據包的 `sessionKeyGrant` | 無 |
| `Voucher` | 無 | 只保存**最後一張**（`lastVoucher`，每次呼叫覆寫） | `AgentEvidence`（`kind = voucher`，每次呼叫一筆，只增不減） | 證據包的 `vouchers` | 無 |
| `Receipt` | 無 | 只保存**最後一張**（`lastReceipt`，每次成功呼叫覆寫） | `AgentEvidence`（`kind = receipt`、`receipt_invalid`） | 證據包的 `receipts`、`invalidReceipts` | 無 |
| 會話金鑰私鑰 | 無 | 無 | `AgentSession.blobCipher`（信封加密；金鑰到期銷毀即設為 `NULL`） | 無 | 無 |
| `UsageReport` 與供應商簽名 | `MacaroonTicket.usageReportSignature`、`reportedAt`、`actualAmount`（最終那一份）；`UsageReportEvidence`（收過的**每一份**簽名，含被拒的衝突回報） | 會話紀錄的 `signedReport`，另有獨立檔 `<id>.report.json`（`signOnce` 保證只有一份） | 無 | 無 | 結算後在 calldata；金額在 `SettlementItemApplied` 事件 |
| 結算附署 | `MacaroonTicket.settlementAttestation` | 只有在回報成功後才補進 `evidence.settlementAttestation` | 無 | 無 | 階段一的結算在 calldata；階段二不需要 |
| 證據包 `x402-evidence-v3` | 無（每次由 `MacaroonTicket` 欄位組出：回報回應、`GET /macaroons/{id}/evidence`、`GET /provider/{address}/evidence`） | 會話紀錄的 `evidence` | 無 | 無（供應商的整批匯出檔是使用者下載到檔案系統，不是 IndexedDB） | 無 |
| 代理證據包 `settle402-agent-evidence-v1／v2` | 無（v2 的委託登記與簽名取自 Gateway 的 `SpendingMandate`） | 無 | 無（每次由 `AgentSession` 與 `AgentEvidence` 組出，`credentialEvidence`） | `evidence` 物件庫（鍵為 `macaroonId`，只增不刪，逐筆聯集合併） | 無 |
| `SettlementItem` | 無（每次由 `MacaroonTicket` 組出）；簽好的結算交易存在 `SettlementTx.rawTx`，項目對應在 `SettlementTxItem` | 組出後交給自行結算；在途交易紀錄與會話紀錄放在同一個 store | 無 | 無 | calldata |
| `SettlementRecord` | 鏡像到 `MacaroonTicket.onChainStatus`、`onChainAmount`、`onChainTxHash`、`onChainPostedAt`（由 Indexer 依事件寫入） | 無 | 無 | 無 | `Vault` 的 `_settlements`（`user`、`amount`、`provider`、`postedAt`） |

表中的限制：

- 供應商 store 只能是持久的（`FileStore` 或自己實作的介面；SDK 沒有 `store` 時拒絕啟動）。`Voucher` 與 `Receipt` 只留最後一張：累計金額已含在最後一張 `Voucher` 內，歷史的完整紀錄在代理端。要在爭議中出示每一次呼叫，供應商必須自己另存。
- 參考 SDK 的代理端（`sdk/agent`）預設是**記憶體** store，重啟後 `Voucher`、`Receipt` 全部消失；持久保存的實作是代管的代理服務（§15.1）。
- 前端的 IndexedDB 只在主控台登入並同步過才有資料；IndexedDB 不可用（私密模式、被封鎖）時退回記憶體，關掉分頁就消失（前端會提示）。

**Gateway 停機時，誰手上還有什麼：**

| 誰 | 手上有 | 可以做 | 手上沒有 |
|---|---|---|---|
| 供應商 | 完整的支付憑證、自己簽的 `UsageReport`、本地組出的證據包；若 Gateway 在停機前回應過回報，另有結算附署 | 有結算附署：階段一即可自行送鏈；沒有：等到 `E + 2 小時` 後、`E + 4 小時` 前自行送鏈（§3、附錄 A.3） | 尚未回報的憑證不是證據包（`report` 為 `null`，不可結算）；Gateway 的帳本狀態 |
| 使用者或代理 | `PaymentPayload`、`SessionKey` 授權、全部 `Voucher` 與 `Receipt`（代理服務或瀏覽器本機） | 鏈上 Exit（§3）；以 `Voucher`／`Receipt` 在爭議中出示 | 供應商的 `UsageReport` 與結算附署（只在 Gateway 與供應商手上；使用者向 Gateway 以 `AuthQuery` 取得，Gateway 停機時取不到） |
| 鏈上 | 餘額、`SettlementRecord`、事件 | 任何人可呼叫 `postSettlement`；帳戶本人可呼叫 `requestExit`、`finalizeExit` | 圈存（`LOCKED`）與 `SPENT_UNPOSTED` 這類鏈下分桶；只存在 Gateway 的 PostgreSQL |
| 只在 Gateway | 圈存分桶、供應商曝險、衝突回報（`UsageReportEvidence` 的被拒簽名）、對帳 hold | 無（停機時這些資料不可用） | 其他邊界沒有副本；Gateway 的資料庫遺失時，已簽發憑證的證據只剩供應商與使用者端的副本 |

**圖：結算代送交易的狀態（`SettlementTx.status`）。** `SettlementTxStatus` 的 `PENDING`、`SENDING` 都是未結案狀態，結案的寫入條件是「狀態在 `PENDING` 或 `SENDING`」（`workers/settlementTx.js` 的 `OPEN`），所以程式也允許直接從 `PENDING` 結案為 `MINED` 或 `DROPPED`，圖中只畫主要路徑。

```mermaid
stateDiagram-v2
    [*] --> PENDING : 保存簽名交易、hash、nonce 與項目
    PENDING --> SENDING : 第一次廣播（不論結果，結果未知）
    SENDING --> SENDING : 重送最高版本，或加價建立新版本（§17）
    SENDING --> MINED : 任一版本有收據
    SENDING --> DROPPED : 被取代或放棄（§17）
```

**圖：項目的鏈上結算進度（`MacaroonTicket.onChainStatus`）。** 項目是否入帳只由 Indexer 依鏈上事件決定，`POSTED`（Indexer 的 `posted` 分錄）、`VOID`（`expiryCron` 的 `void` 分錄）與 `NONE` → `QUEUED`（回報當下的 `settle` 分錄，與狀態在同一個 PG 交易寫入）會寫分錄；`QUEUED`、`SENDING` 之間的轉移不動帳本（§7）。

```mermaid
stateDiagram-v2
    [*] --> NONE
    NONE --> QUEUED : 供應商回報 X 大於 0，簽出結算附署並排入代送
    NONE --> POSTED : 鏈上出現結算紀錄（例如供應商未回報而自行送鏈）
    QUEUED --> SENDING : settlementPoster 組批，保存簽名交易
    SENDING --> QUEUED : 交易被取代或放棄、項目被合約拒絕、整筆 revert，或鏈上確認無紀錄
    SENDING --> POSTED : Indexer 套用 SettlementItemApplied
    QUEUED --> POSTED : 他人代送或供應商自行送鏈
    QUEUED --> VOID : 過 settleDeadline 且鏈上無紀錄
    SENDING --> VOID : 過 settleDeadline 且鏈上無紀錄
    VOID --> POSTED : 鏈上仍結算（衝突，告警）
```

圖中省略：回報 0 的憑證維持 `NONE`（鏈下全額釋放、不上鏈）；預檢跳過的項目與被拒絕時的 `lastRejectReason` 不改變狀態。

## 10. Indexer 進度語意與 `/meta`

| 欄位 | 意義 |
|------|------|
| `headBlock` | RPC 最新區塊（Indexer 停滯或 RPC 錯誤時為 `null`；`safeBlock`、`lagBlocks` 同） |
| `safeBlock` | finality 區塊（預設 L2 的 `safe`）；RPC 不支援時為錯誤，不降級為 `latest`（生產環境不得設定為 `latest`） |
| `scannedBlock` | 已處理的最高區塊：一輪的整段範圍取回 log 並逐筆處理完（套用成功，或記為死信）才推進；取不到 log，或事件處理暫時失敗而等待重試時不推進，下一輪重掃同一範圍 |
| `appliedBlock` | 連續完整套用的最高區塊：其下沒有未處理或死信事件 |
| `gaps` | 死信事件數量與最低所在區塊 |
| `lagBlocks` | `safeBlock − appliedBlock`（不小於 0） |
| `finality`／`reason`／`updatedAt` | finality 設定、非 `synced` 的原因、進度列最後更新時間 |
| `status` | `synced`／`lagging`／`degraded`／`unknown` 之一；判定條件與順序見下表 |

**`status` 的判定**（`Backend/src/indexer/status.js` 的 `getStatus`；由上而下，第一個成立者為準）。「停滯」與「落後」是兩件事：停滯是進度列太久沒更新（Indexer 行程停止或卡住，進度與 head、safe 都是舊值）；落後是 Indexer 仍在更新，只是 `appliedBlock` 比 `safeBlock` 慢。兩者的 `status` 都是 `lagging`，但只有停滯會阻擋簽發與出金。

| 順序 | 條件 | `status` | `reason` |
|---|---|---|---|
| 1 | Indexer 還沒寫入任何進度列 | `unknown` | `indexer has not reported any progress` |
| 2 | 有死信事件（缺口） | `degraded` | 缺口筆數與最低所在區塊 |
| 3 | 最近一輪有錯誤：finality（`safe` 不可用）、RPC、重組，或事件處理重試中 | `degraded` | 該錯誤訊息 |
| 4 | **停滯**：進度列超過 `INDEXER_STALE_MS`（預設 60 秒）沒有更新 | `lagging` | `indexer progress is stale` |
| 5 | **落後**：`safeBlock − appliedBlock` 大於 `INDEXER_LAG_TOLERANCE`（預設 5 個區塊） | `lagging` | 無 |
| 6 | 以上皆否 | `synced` | 無 |

**哪些狀態阻擋資金操作**（`src/api/services/guards.js` 的 `assertIndexerLive` 與 `assertAccountOperable`；`/meta` 與阻擋用同一個健康判斷 `indexerHealth`，兩邊不會給出相反的結論）：

| 狀況 | 簽發憑證與出金 |
|---|---|
| 無進度列（`unknown`）、停滯（第 4 列）、最近一輪有錯誤（第 3 列） | 對**所有**帳戶停止（`SYNC_DEGRADED`） |
| 有死信缺口（第 2 列） | 只對受影響帳戶停止；無法解碼的事件以 `*` 停止全部帳戶（Solver 事件除外，見下） |
| 只是落後（第 5 列）、`synced` | 不因 Indexer 狀態阻擋；對帳 hold（`ReconciliationHold`）是另一個獨立的阻擋條件 |

資金效果只來自 Vault 事件；Registry、Dispute、ExitManager、Solver 事件只更新鏡像資料。無法處理的事件：永久性錯誤立即記為死信，暫時性錯誤重試（預設 5 次）後記為死信；
死信不阻擋後續事件，但 `appliedBlock` 停在最低死信之前。有缺口時：出金與簽發對「受影響帳戶」停止——可解碼的事件以其中出現的地址為受影響帳戶；無法解碼的事件不知道涉及誰，以 `*` 暫停全部帳戶；
Solver 合約的事件例外（只是跨鏈流程的鏡像，入帳完全由 Vault 事件決定，且事件中的受益人由送出交易的人任意指定，不能成為阻擋他人資金操作的手段）。`/meta.status = degraded`。
Indexer 停滯（進度列超過 `INDEXER_STALE_MS` 未更新）或最近一輪有任何錯誤時，`/meta` 不回報 `synced`，簽發與出金停止（兩邊用同一個判斷）。
重組偵測比對已保存的區塊 hash，回溯到共同祖先並撤銷其後已套用的事件；RPC 回傳 null 區塊是「不知道」，不是重組；重組深度超過保存範圍時停止並要求人工處理。

**Indexer 狀態與資金操作的阻擋。** 上面的欄位表與段落分別說明 `status` 的意義與「簽發與出金停止」；這一節回答兩個運維常問的問題：`/meta` 顯示某個狀態時，Gateway 到底會不會停止簽發與出金？停止時是全部帳戶還是個別帳戶？答案分兩層：Indexer 整體的健康（影響所有帳戶），以及帳戶級的阻擋條件。`status` 與整體阻擋是各自計算的（`status.js` 的 `getStatus` 與 `indexerHealth`），所以兩者不是一對一。

**圖：`status` 的判定順序。** 回答「`/meta.status` 依什麼順序決定」。由上往下，第一個成立的就是結果。

```mermaid
flowchart TB
    A["讀取 Indexer 進度列"] --> B{"有進度列？"}
    B -->|"否"| U["unknown"]
    B -->|"是"| C{"有死信缺口？"}
    C -->|"是"| DG["degraded（缺口）"]
    C -->|"否"| D{"最近一輪有錯誤？"}
    D -->|"是"| DE["degraded（錯誤）"]
    D -->|"否"| E{"進度久未更新？"}
    E -->|"是"| L1["lagging（停滯）"]
    E -->|"否"| F{"落後超過容許？"}
    F -->|"是"| L2["lagging（落後）"]
    F -->|"否"| S["synced"]
```

各狀態的條件與 `reason` 見上方 `status` 判定表，哪些狀態阻擋資金操作見上方阻擋表；下面補充兩點。

- 整體阻擋的條件是「沒有進度列、進度列停滯、或最近一輪有錯誤」，三者任一成立就停止所有帳戶的簽發與出金（`indexerHealth`）。因此缺口同時伴隨停滯或錯誤時，`status` 顯示 `degraded`（缺口），但阻擋範圍是全部帳戶。
- 這些阻擋只停止 Gateway 的簽發與出金 proof；入金、鏈上結算、Exit 與供應商自行送鏈是鏈上動作，不受影響（§0.6）。

**表：帳戶級的阻擋。** 簽發憑證與簽出金 proof 在同一個 PostgreSQL 交易內依下列順序檢查，第一個不符的就回錯誤。

| 順序 | 條件 | 錯誤碼 | 範圍 | 解除 | 簽發 | 出金 |
|---|---|---|---|---|---|---|
| 1 | Indexer 整體不健康（見上表） | `SYNC_DEGRADED` | 全部帳戶 | Indexer 恢復更新且最近一輪沒有錯誤 | 停止 | 停止 |
| 2 | 可用餘額為負（鏈上事實與鏈下帳不符） | `ACCOUNT_DEFICIT` | 該帳戶 | 可用餘額回到 0 以上 | 停止 | 停止 |
| 3 | 有死信事件涉及該帳戶，或涉及 `*` | `SYNC_DEGRADED` | 該帳戶；`*` 為全部 | 死信重試成功（`/admin/dead-letters/{id}/retry`、`scripts/dead-letters.js`） | 停止 | 停止 |
| 4 | 對帳 hold `LEDGER_ABOVE_CHAIN`（帳本高於鏈上） | `RECONCILIATION_HOLD` | 該帳戶 | 之後一次比對到鏈上不低於帳本 | 停止 | 停止 |
| 4 | 對帳 hold `CHAIN_UNKNOWN`（有帳戶讀不到鏈上餘額） | `RECONCILIATION_HOLD` | 全部帳戶（`*`） | 某一輪所有帳戶都讀得到 | 停止 | 停止 |
| 5 | Exit 進行中（`ExitRequest` 為 `ACTIVE`） | `EXIT_IN_PROGRESS` | 該帳戶 | Exit 完成或取消 | 停止 | 停止 |
| 另 | 委託額度帳本落後鏈上（`MANDATE_LEDGER_BEHIND`），或委託被標為暫停 | `MANDATE_PAUSED` | 該委託或該擁有者 | 對帳解除 | 只停止委派金鑰簽的簽發 | 不受影響 |

順序 1 到 4 是 `assertAccountOperable`，順序 5 緊接在它之後；委託列只在委派金鑰簽發的路徑上檢查（§5.1），擁有者自己簽的憑證與出金不受影響。

三方對帳（`reconciliation` worker，預設每 10 分鐘）：在 Indexer 不處於一輪中途時，以同一個快照的 `scannedBlock` 比對每個帳戶的鏈上餘額與對帳式；Redis 與 PG 不一致時以 PG 重寫 Redis；
鏈上與 PG 不一致時不自動調整帳本，但「帳本高於鏈上」的帳戶寫入 `ReconciliationHold`（`LEDGER_ABOVE_CHAIN`，停止該帳戶的簽發與出金；之後一次比對到鏈上 ≥ 帳本即解除）；「帳本低於鏈上」只告警；
有帳戶讀不到鏈上餘額時以 `*`（`CHAIN_UNKNOWN`）暫停全部，直到某一輪所有帳戶都讀得到才解除。有死信的帳戶另外標示為缺口（差異是預期的）。鏈上事件到 API 回應的資料流見 §7.1。

**RPC 端點與掃描的一致性**（`src/chain/index.js`、`src/chain/scanEndpoints.js`）：可設定備援端點
（`RPC_URL_FALLBACKS`；來源鏈為 `CROSSCHAIN_SOURCE_<chainId>_RPC_URL_FALLBACKS`）。用途分開：

- 送交易與一切資金判斷：固定用主要端點（`RPC_URL`）的單一 provider。交易池與 pending nonce 是節點各自的，送出流程（§17）依「同一個節點的一致視角」設計。
- 區塊掃描（Indexer、跨鏈監看 `cctpWatcher`）：**每一輪固定用同一個端點**。一輪內的 finality（`safe`）、重組檢查、`getLogs`、區塊標頭都問同一個節點，
  所以範圍上限不會超過該節點自己回報的 `safe`（來源鏈為 `head − 確認數`），節點不會被要求回答它還沒有的區塊。
  該端點在一輪中出 RPC 錯誤（逾時、節流、額度用盡、回傳 null 區塊）就冷卻 `RPC_SCAN_COOLDOWN_MS`（預設 60 秒），下一輪改用下一個端點；冷卻結束回到主要端點。
  兩次讀取之間的重組（log 與區塊標頭的 blockHash 不一致）不冷卻端點，只放棄本輪重掃。
- 不使用 ethers 的 `FallbackProvider`：它逐請求挑節點，主要端點卡住時 `getLogs` 可能由落後的節點回答，
  落後節點對它還沒有的區塊回傳空陣列（不是錯誤），而 blockHash 核對只檢查有 log 的區塊，事件會被略過而進度照常推進。
- 換到落後的端點時 `safeBlock` 可能倒退；已掃描的高度不會回退，Indexer 等該節點追上（或冷卻結束回到主要端點）。
- 殘餘風險：節點宣稱已有某區塊、卻回傳不完整的 logs（節點本身的錯誤），不在此機制的處理範圍；目標鏈的漏記由三方對帳的 `ReconciliationHold` 事後擋下「帳本高於鏈上」的帳戶，
  來源鏈的漏記沒有對帳兜底，使用者可以交易雜湊登記入金（`POST /crosschain/deposits`）。

## 11. 推演檢查

| 情境 | 結果 |
|------|------|
| 正常 | 回報 X → 鏈下消費 → 一小時內上鏈 → `posted` 分錄 → 供應商可出金 |
| Gateway 失聯 | 供應商持回報時取得的證據包；階段一可自行代送（有結算附署）；無附署者等階段二 |
| 重送 | 同一 `macaroonId` 第二次為 `ALREADY_SETTLED`，無資金效果 |
| 交易結果未知 | 批次保持 `SENDING`；對帳查鏈上紀錄；不另組新批次收款 |
| Exit 與結算競態 | 債務在 `claimableAt` 前可上鏈；`finalizeExit` 付 `min(amount, 可用餘額 − 仍有效的挑戰)`（飽和減法），一般情況沒有挑戰；被挑戰的圈存結算或過期後可釋放 |
| 0 元 | 鏈下全額釋放、不上鏈 |
| 無回報 | 圈存保留到 `settleDeadline` 後釋放 |
| 委派簽名的憑證，委託已撤銷或額度被用完 | 該筆被拒（14、15，永久）；不累計額度，不影響其他項目；供應商承擔損失（§5.1、§7） |
| 委派簽名的憑證，`validAfter` 尚未到 | 被拒（13，暫時）；`settleDeadline` 前重送，區塊時間追上就成立 |
| 委派金鑰外洩 | 損失上限是擁有者所有有效委託的 `totalCap` 加總；擁有者可不經 Gateway 撤銷（`revokeMandate`，或任何人憑簽名呼叫 `revokeMandateFor`），之後只有界線內的憑證仍可結算 |
| 委派簽名的 Exit 挑戰，委託已撤銷且超出撤銷界線，或額度已用完 | 該筆略過、不 revert、發 `MandateChallengeSkipped`、不標記為已挑戰；之後仍可用擁有者本人的簽名挑戰（§3）。其餘委派挑戰與本人簽的一樣保留全額 `maxCap` |


## 12. 跨鏈入金（Circle CCTP V2 ＋ 白名單 Solver 墊付）

### 12.1 原則

- Vault 不變。跨鏈模組（`Solver` 合約）對 Vault 沒有任何角色：所有入帳都經無須許可的 `Vault.depositFor`／`depositToTreasury`，
  轉入的是真實的 USDC。Vault 的償付不變式不受影響；`chain.verifyDeployment` 仍要求 `ROLE_CROSS_CHAIN` 為零地址。
- 鏈下帳本的入帳來源不變：只有 Indexer 套用 Vault 的 `Deposit` 事件才會增加使用者餘額（§7）。
  跨鏈相關的資料表（`CrossChainDeposit`、`CrossChainCursor`、`SolverEvent`）只追蹤流程，不是帳本。
- 受益人與金額只來自 Circle 已證明的訊息。Gateway、Solver、代送交易的人都不能更改。

### 12.2 角色

| 角色 | 可做的事 | 不能做的事 | 失效／作惡時的後果與退路 |
|------|---------|-----------|------------------------|
| 使用者 | 在來源鏈燒毀 USDC；自行送出 `settle` | — | — |
| Solver（owner 白名單） | 存入流動性；以自己的流動性墊付；提走流動性 | 自填金額或費用；為不存在的燒毀取得報銷 | 墊錯（來源鏈重組、欄位不符、訊息始終未到）只損失自己的流動性；被移出白名單後仍可提款並收到已墊付項目的報銷 |
| 轉送者（任何人；Gateway 以送出者金鑰執行） | 以 Circle 的證明送出 `settle` | 決定款項去向 | 停機：使用者自行向 Circle 取得證明並送出 `settle` |
| Circle（CCTP 與證明服務） | 證明來源鏈的燒毀、在目標鏈鑄幣 | — | 停止出證明：尚未報銷的 Solver 流動性與未墊付的入金停在途中，直到恢復。**這是外部信任依賴** |
| owner | 白名單、啟用／停用來源 domain、費率（各上限 3%）、UUPS 升級、取回帳外餘額 | 以合約現有的函式動用 Solver 的流動性（`sweepUnaccounted` 以合約餘額減去流動性總和為上限） | 目前的部署沒有 timelock，測試網的 owner 是單一 EOA。owner 可以：(1) 停用來源 domain，使該鏈所有在途訊息的 `settle` revert 直到重新啟用——因 `destinationCaller` 是本合約，這段期間沒有其他人能完成接收，未墊付的入金與 Solver 的報銷都會停住；(2) 調整費率，影響之後才執行的墊付與直接入帳；(3) 經升級改寫任何規則。**皆屬已揭露的信任假設** |

### 12.3 流程

1. 使用者在來源鏈呼叫 Circle `TokenMessengerV2.depositForBurnWithHook(amount, 目標 domain, mintRecipient, USDC, destinationCaller, maxFee, minFinalityThreshold, hookData)`。
   `mintRecipient` 與 `destinationCaller` 都是目標鏈的 `Solver` 合約；`hookData = abi.encode(address beneficiary, bytes32 salt)`。
2. **墊付**（快速入帳）：白名單 Solver 確認燒毀達到設定的來源鏈確認數後呼叫 `fulfillIntent(Intent)`，
   合約自 Solver 的流動性把 `userAmount` 經 `Vault.depositFor` 記給受益人、`platformFee` 經 `depositToTreasury` 記入國庫。
3. **報銷／直接入帳**：Circle 出具證明後，任何人呼叫 `settle(message, attestation)`。合約在同一筆交易內呼叫
   `MessageTransmitterV2.receiveMessage`（由 Circle 的合約驗證證明、防重放並鑄幣），以實際收到的 USDC：
   - 該 intent 已墊付（`FRONTED`）→ 補回墊付 Solver 的流動性（`SETTLED`）。
   - 其餘（未墊付，或內容相同的另一筆入金）→ 扣除平台費後的金額經 `Vault.depositFor` 存入受益人的 Vault 餘額，平台費經 `depositToTreasury` 記入國庫（`DIRECT`）。

跨鏈入金有兩條路：**墊付**（Solver 先用自己的流動性入帳，之後由 `settle` 報銷）與**直接入帳**（沒有人墊付，`settle` 直接入帳）。兩條路的起點相同，所以拆成三張圖：偵測，加上兩條路各一張。墊付與 `settle` 誰先上鏈都不會雙付。

**圖一：燒毀與偵測。** 這張圖回答：來源鏈的燒毀如何進入 Gateway 的視野。兩條路都從這裡開始。

```mermaid
sequenceDiagram
    autonumber
    participant U as "使用者"
    participant TM as "TokenMessengerV2"
    participant W as "cctpWatcher"

    U->>TM: depositForBurnWithHook
    W->>TM: 掃描 DepositForBurn
    Note over W: 寫入 CrossChainDeposit
```

1. `TokenMessengerV2` 在來源鏈；`depositForBurnWithHook` 的 `mintRecipient` 與 `destinationCaller` 都是目標鏈的 `Solver` 合約，`hookData` 帶受益人。
2. `cctpWatcher` 只掃到「來源鏈 head 減確認數」為止，把指向本部署的燒毀寫入 `CrossChainDeposit`，狀態 `DETECTED`。

**圖二：墊付路徑。** 這張圖回答：白名單 Solver 先墊付時，使用者何時入帳、Solver 何時拿回款項。

```mermaid
sequenceDiagram
    autonumber
    participant B as "solverBot"
    participant S as "Solver 合約"
    participant V as "Vault"
    participant IDX as "Indexer"
    participant C as "Circle 證明服務"
    participant R as "cctpRelayer"

    B->>S: fulfillIntent(intent)
    S->>V: depositFor(受益人, userAmount)
    S->>V: depositToTreasury(platformFee)
    Note over S: intent 為 FRONTED
    V-->>IDX: Deposit 事件
    Note over IDX: 達到 safe 後入帳
    C-->>R: 出具證明
    R->>S: settle(message, attestation)
    Note over S: intent 為 SETTLED
```

1. `solverBot` 確認燒毀達到設定的來源鏈確認數後呼叫 `fulfillIntent`；合約自 Solver 的流動性把 `userAmount` 記給受益人、`platformFee` 記入國庫。
2. 使用者的餘額在 Indexer 依 `safe` 區塊套用 Vault 的 `Deposit` 事件、寫入入金分錄後才增加（`AVAILABLE` 增加）。
3. Circle 出具證明後，`cctpRelayer` 送出 `settle(message, attestation)`。合約經 `MessageTransmitterV2` 驗證證明並鑄幣。
4. 該 intent 已是 `FRONTED`，所以補回 Solver 的流動性，intent 為 `SETTLED`；使用者不再入帳第二次。

**圖三：直接入帳路徑。** 這張圖回答：沒有人墊付時，款項如何入帳。

```mermaid
sequenceDiagram
    autonumber
    participant C as "Circle 證明服務"
    participant R as "cctpRelayer"
    participant S as "Solver 合約"
    participant V as "Vault"
    participant IDX as "Indexer"

    C-->>R: 出具證明
    R->>S: settle(message, attestation)
    Note over S: 驗證並鑄幣，intent 為 DIRECT
    S->>V: depositFor(受益人, 扣費後金額)
    S->>V: depositToTreasury(platformFee)
    V-->>IDX: Deposit 事件
    Note over IDX: 達到 safe 後入帳
```

1. `settle(message, attestation)` 時該 intent 還沒有墊付紀錄（或是內容相同的另一筆入金），所以記為 `DIRECT`。
2. 入帳金額是實收（`amount − feeExecuted`）扣掉平台費後的金額（`platformFee` 超過實收時以實收為上限）；不收價差。平台費經 `depositToTreasury` 記入國庫。
3. Indexer 依 `safe` 區塊套用 `Deposit` 事件，使用者 `AVAILABLE` 增加。

圖中省略：`intentId` 的重算與比對（§12.4）、來源鏈確認數與 Solver 的風控（§12.6）、最終性核對與重組處理（§12.6）、Circle 停止出證明或訊息已被他人接收的情形（§12.8）。

### 12.4 規則

- `intentId = keccak256(abi.encode(chainid, Solver 合約, sourceDomain, messageSender, beneficiary, amount, maxFee, salt))`。
  墊付時由 Solver 提供欄位，`settle` 時由已證明的訊息重算；兩者不完全相同就不會報銷（該筆入金改為直接入帳）。
  不使用 CCTP nonce：V2 的 nonce 由 Circle 在證明時指定，墊付當下未知。
- 金額由合約依費率計算：`platformFee = amount × platformFeeBps / 10000`、`spread = amount × solverSpreadBps / 10000`（皆捨去）。
  - 墊付：`userAmount = amount − maxFee − platformFee − spread`；Solver 墊出 `userAmount + platformFee`，之後收到 `amount − feeExecuted`。
    因 `feeExecuted ≤ maxFee`，報銷額不低於墊出額加價差。
  - 直接入帳：`userAmount = (amount − feeExecuted) − platformFee`，不收價差；`platformFee` 超過實收的 `amount − feeExecuted` 時以實收為上限。
- `maxFee` 與 `minFinalityThreshold` 寫在燒毀交易（或使用者的簽名）裡，送出後不能更改。三種付款方式（錢包燒毀、§13.2 免 gas、§14 Zap）的前端
  在簽名或送出前都核對：finality 依使用者選的入帳方式（1000 或 2000），不採信 Gateway 的回報；`maxFee` 不得超過燒毀金額的 0.25%
  （前端的核對，不是合約規則；Gateway 依 Circle 費率算出的上限約 0.01%）。這是為了在 Gateway 被入侵時，限制它能從入金中吃掉的金額。
  免 gas 的代送手續費目前沒有同樣的上限（使用者在簽名前看得到金額）。
- 一筆燒毀只入帳一次：CCTP 以 nonce 防重放；墊付以 `intentId` 去重。墊付與 `settle` 誰先上鏈都不會雙付——
  `settle` 先到則之後的 `fulfillIntent` revert；墊付先到則 `settle` 走報銷。
- `hookData` 不是恰好 64 bytes、或受益人為零地址／非 EVM 地址時，受益人為來源鏈的呼叫者（`messageSender`）、`salt = 0`。
  目前只支援 EVM 來源鏈：`messageSender` 本身為零或不是 EVM 地址時 `settle` revert（`Solver__NoBeneficiary`）；
  若該訊息改由他人直接在 MessageTransmitter 收取，USDC 會鑄給本合約而沒有入帳，需由 owner 以 `sweepUnaccounted` 處理。
  接入非 EVM 來源鏈前須先修改合約。
- `settle` 只接受：目標 domain 為本鏈、來源 domain 已啟用、訊息的 `sender` 是該來源鏈已登記的 TokenMessenger、`recipient` 是本鏈的 TokenMessenger、
  `mintRecipient` 是本合約；且本筆交易實際收到的 USDC 必須等於 `amount − feeExecuted`。

### 12.5 參數

| 參數 | 值 | 位置 |
|------|----|------|
| `platformFeeBps`／`solverSpreadBps` | 測試網 10／20；上限各 300 | Solver 合約（owner） |
| 來源鏈確認數 | 每條來源鏈各自設定；預設 2（測試網腳本：Ethereum Sepolia 2、Arbitrum Sepolia 240） | Gateway 設定 `CROSSCHAIN_SOURCE_<chainId>_CONFIRMATIONS`（舊格式 `CROSSCHAIN_SOURCE_CONFIRMATIONS`；參考 Solver 的風控，不是鏈上保證） |
| 啟用的來源 domain | 每條來源鏈一個；目前為 Ethereum Sepolia（0）、Arbitrum Sepolia（3） | Solver 合約（owner 以 `setSourceDomain` 登記；見 §12.10） |
| 參考 Solver 的單筆上下限、未報銷總額上限 | `SOLVER_MIN_AMOUNT`／`SOLVER_MAX_AMOUNT`／`SOLVER_MAX_PENDING` | Gateway 設定 |
| `minFinalityThreshold` | 2000（標準，Circle 不收費，證明需等來源鏈 finality）／1000（快速，Circle 收費） | 使用者於燒毀時指定 |

### 12.6 Gateway 的三個 worker

| worker | 工作 | 結果未知時 |
|--------|------|-----------|
| `cctpWatcher` | 每條來源鏈各自一個迴圈、各自一個游標：掃該鏈 TokenMessenger 的 `DepositForBurn`（只到 `head − 該鏈的確認數`），把指向本部署的燒毀寫入 `CrossChainDeposit`。一輪內的 head、`getLogs` 與區塊時間都問同一個端點（§10 的 RPC 端點規則） | 該條來源鏈的進度停在原地，下一輪重試（出 RPC 錯誤的端點冷卻、改用下一個）；其他來源鏈不受影響 |
| `solverBot`（參考 Solver；`SOLVER_KEY`） | 墊付前自行確認：燒毀指向本合約且 `destinationCaller` 是本合約、燒毀的是 USDC、已達確認數且區塊仍在主鏈、金額與曝險在上限內、`hookData` 格式正確、鏈上該 intent 尚未處理且同一 intent 只墊付最早的一筆、Circle 的證明還沒出來；預設不墊付快速轉帳（`SOLVER_FRONT_FAST_TRANSFERS=true` 才墊付） | 不改狀態；下一輪讀鏈上 intent 狀態，`FRONTED` 則補記，`NONE` 才再送 |
| `cctpRelayer`（送出者金鑰） | 向 Circle 查證明並送出 `settle`；只代送達到 `CROSSCHAIN_RELAY_MIN_AMOUNT`（預設 0.01 USDC）的未墊付入金，未達者由使用者自行送出 | 不改狀態；下一輪以 `usedNonces` 判斷。訊息已被別人接收時，以 Indexer 鏡像的事件結案。`settle` 連續無法送出（例如快速轉帳的證明過期）時，每三次丟棄保存的證明、請 Circle 重新出具並重查；重試間隔逐次拉長，第十次告警 |

**最終性核對**：墊付與 `settle` 的結果先依交易收據（1 個確認）記下，讓使用者儘快看到進度；等 Indexer 依 finality 掃過該區塊後，
轉送者以鏡像的事件核對（`frontFinal`／`settleFinal`）。鏡像不存在且鏈上也查不到（目標鏈重組掉該交易）時，該列退回前一個狀態，
由 bot 重新墊付或由轉送者重新 `settle`。使用者餘額不受這段影響：帳本只在 Indexer 套用 Vault 的 `Deposit` 事件時才增加。

`POST /crosschain/deposits` 只接受來源鏈交易雜湊，內容一律由 Gateway 向來源鏈 RPC 取得。
Solver 合約的事件由 Indexer 鏡像（`SolverEvent`、治理事件），不產生帳本分錄。

### 12.7 進度語意（`GET /crosschain/deposits/{id}` 的 `phase`）

| phase | 意義 |
|-------|------|
| `SOURCE_PENDING` | 已看到燒毀，來源鏈確認數不足 |
| `SOURCE_CONFIRMED` | 等待 Solver 墊付或 Circle 的證明 |
| `CREDITED_ON_CHAIN` | Vault 已在鏈上入帳；Gateway 帳本尚未反映（等該區塊達到 finality） |
| `CREDITED` | 帳本已反映，餘額可用於簽發；墊付的 Solver 尚未報銷 |
| `COMPLETED` | 帳本已反映且 CCTP 款項已到 |
| `REORGED`／`UNSUPPORTED`／`NEEDS_ATTENTION` | 來源鏈交易被重組／燒毀無法經本合約完成／訊息未經本合約被接收 |

**圖：跨鏈入金列的狀態（`CrossChainDeposit.status`）。** `phase` 是由這個狀態、確認數與帳本是否已反映（`ledgerApplied`）算出的顯示值，不是另一個狀態機：`DETECTED` 依確認數顯示為 `SOURCE_PENDING` 或 `SOURCE_CONFIRMED`，`FRONTED` 與 `COMPLETED` 在帳本尚未反映時顯示為 `CREDITED_ON_CHAIN`，反映後分別為 `CREDITED` 與 `COMPLETED`。

```mermaid
stateDiagram-v2
    [*] --> DETECTED : cctpWatcher 看到指向本部署的燒毀
    [*] --> UNSUPPORTED : 無法經本合約完成（例如 destinationCaller 指向別處）
    DETECTED --> FRONTED : solverBot 墊付（fulfillIntent）
    DETECTED --> COMPLETED : cctpRelayer settle，未墊付，直接入帳
    FRONTED --> COMPLETED : cctpRelayer settle，報銷 Solver
    DETECTED --> REORGED : 來源鏈的燒毀交易被重組掉
    REORGED --> DETECTED : 交易重新被納入
    FRONTED --> DETECTED : 墊付交易被目標鏈重組掉
    COMPLETED --> FRONTED : settle 交易被重組掉，鏈上 intent 仍為已墊付
    COMPLETED --> DETECTED : settle 交易被重組掉，鏈上 intent 未處理
```

圖中省略：`NEEDS_ATTENTION` 對應的是 `COMPLETED` 列的 `outcome = EXTERNAL`（訊息未經本合約被接收，需 owner 以 `sweepUnaccounted` 處理，§12.8）；最終性核對的旗標（`frontFinal`、`settleFinal`）不是狀態。

### 12.8 已知限制與殘餘風險

- **外部信任**：Circle 的 CCTP 合約與證明服務。Circle 停止服務時，在途的入金與 Solver 的未報銷款項無法完成；已入帳的 Vault 餘額不受影響。
- **Solver 承擔的風險**：來源鏈在墊付後重組、或訊息始終未被證明。損失的是該 Solver 自己的流動性；協議不補償。
- **`destinationCaller` 為零地址的燒毀**：Gateway 仍會代送 `settle` 並直接入帳，但任何人也可以先對 Circle 的合約完成接收。若有人搶先，USDC 進入 Solver 合約而不入帳（`NEEDS_ATTENTION`），
  需 owner 以 `sweepUnaccounted` 取回後人工轉交受益人——**這一段依賴 owner**。前端一律把 `destinationCaller` 設為本合約；參考 Solver 不墊付這類燒毀。
- **`destinationCaller` 指向其他地址、或燒毀的不是 USDC**：無法經本合約完成（`UNSUPPORTED`）。
- **Gateway 帳本的延遲**：Vault 鏈上入帳後，帳本要等該區塊達到 `safe`（Indexer 的 finality，§10）。Base Sepolia 曾量到 `safe` 落後 head 約 600～1100 個區塊（約 20～37 分鐘）；評估實驗（[實驗 README](../experiments/README.md) EXP-2）在另一個時段量到入帳到帳本可用只晚約 2～3 分鐘。落後程度隨 RPC 供應商與時段變動，兩者都不是保證值。不同 RPC 供應商對 `safe` 的落後程度不同（同一時間相差約 1000 個區塊），切換端點時 `safeBlock` 可能倒退，Indexer 當輪不前進；不影響正確性，重組偵測仍以保存的區塊 hash 為準。
- **費率變更**：owner 調整費率只影響之後的墊付與直接入帳；已墊付項目的報銷額只取決於實際鑄幣。
- **來源鏈手續費**：使用者自行送出燒毀時需要來源鏈的原生代幣支付 gas（Email 嵌入式錢包亦同）；也可改用 §13.2 的免 gas 代送燒毀（簽名授權，手續費從金額扣除）。不採用 ERC-4337 與第三方 Paymaster。
- **使用者不能拒絕墊付，也沒有最低實收的保護**：任何白名單 Solver 都可以在 `settle` 之前墊付（即使 Circle 的證明已經出來），
  使用者因此少收一筆價差。保證的下限是 `amount − maxFee − 平台費 − 價差`（以執行當下的費率計）。參考 Solver 的政策是不墊付快速轉帳、
  也不墊付證明已出的入金；白名單由 owner 管理。要由合約保證，需在 `hookData` 加入最低實收或不墊付的旗標——留待後續版本。
  墊付時使用者的實收已扣掉整個 `maxFee`，Circle 實際收取的 `feeExecuted` 較低時，差額 `maxFee − feeExecuted` 也歸墊付的 Solver，不退給使用者（已接受並揭露）。
- **實收金額的嚴格核對**：`settle` 要求實際鑄幣等於訊息的 `amount − feeExecuted`，不符即 revert。這是刻意的 fail-closed：
  兩者不符代表合約對訊息版面的理解與 Circle 的合約不一致，此時受益人與金額的解析同樣不可信。訊息不會被消耗，合約升級後可再次 `settle`；
  代價是在那之前該筆款項停住。兩條路徑（標準、快速）都已用 Circle 的真實訊息在測試網驗證相等成立。
- **依 1 個確認補記的墊付**：bot 在交易結果未知後由鏈上狀態補記的墊付沒有區塊高度，不經最終性核對；
  之後若該交易被重組掉，要等 `settle` 走直接入帳才自行修正，其間 API 會顯示為已墊付。
- **前端對 Gateway 回應的信任**：入金頁把 TokenMessenger、USDC 與 domain 與前端固定的 Circle 位址比對，並在目標鏈上讀取 Solver 合約的
  Vault／USDC／TokenMessenger／domain 加以核對。它無法分辨一個參照都正確、但邏輯被改過的仿冒 Solver 合約；
  要排除這種情況需在前端固定 Solver 位址。
- **後來才啟用跨鏈的部署**：Indexer 只鏡像它開始監看之後掃到的 Solver 事件；啟用前已掃過的區塊不回補（不影響帳本）。

### 12.9 推演檢查

| 情境 | 結果 |
|------|------|
| Solver 墊付後 Circle 出證明 | 受益人只入帳一次（墊付時）；Solver 收到 `amount − feeExecuted` |
| 沒有 Solver、或超過其上限 | Circle 證明後直接入帳，不收價差 |
| Gateway 全部停機 | 使用者向 Circle 取得證明後自行送 `settle`；Vault 入帳不需要 Gateway。Gateway 恢復後由 Indexer 入帳、轉送者依鏡像結案 |
| 重複送出同一則訊息 | Circle 的合約以 nonce 拒絕 |
| 偽造證明或竄改訊息 | Circle 的合約拒絕；沒有實際鑄幣就不會有任何入帳或報銷 |
| Solver 墊錯受益人或金額 | `intentId` 對不上：真正的受益人仍在 `settle` 時全額入帳，墊錯的款項由該 Solver 自負 |
| 墊付交易的回應遺失 | 不改狀態；下一輪由鏈上 intent 狀態補記，不會墊付第二次 |
| Solver 被移出白名單 | 不能再墊付或存入；仍可提走流動性，已墊付項目照常報銷 |
| 來源鏈重組掉尚未墊付的燒毀 | 標為 `REORGED`，不墊付；交易重新被納入後沿用同一列恢復（即使 log 序號改變） |
| 目標鏈重組掉墊付或 `settle` 交易 | Indexer 掃過該區塊後沒有鏡像：退回前一個狀態，重新墊付或重新 `settle`；受益人只入帳一次 |
| 保存的證明已失效 | 轉送者丟棄並請 Circle 重新出具；期間沒有交易上鏈 |
| Solver 事件的鏡像寫入失敗 | 成為死信、`/meta` 為 degraded，但不阻擋任何帳戶的簽發與出金（入帳由 Vault 事件決定） |
| owner 停用來源 domain | 該鏈在途訊息的 `settle` revert、訊息不被消耗；重新啟用後照常完成 |
| 兩條來源鏈各燒一筆 | 各自的游標與入金列；`intentId` 含 `sourceDomain`，兩筆互不相干；各只入帳一次 |
| 一條來源鏈的 RPC 停掉 | 只有那一條的監看與墊付停在原地；其他來源鏈照常（以交易雜湊登記該鏈的入金回 503）。有備援端點時下一輪改用備援端點掃描；範圍以該端點自己的 head 為上限（§10），落後的備援端點不會造成漏掃。恢復後補掃，不重複寫入（以來源鏈交易雜湊與 log 為鍵） |

### 12.10 多條來源鏈

目前的測試網來源鏈為 Ethereum Sepolia（chainId 11155111，domain 0）與 Arbitrum Sepolia（421614，domain 3），目標鏈為 Base Sepolia（84532，domain 6）。

合約不需要修改：`Solver` 以 mapping 記錄每個啟用的來源 domain 與其 TokenMessenger（owner 的 `setSourceDomain`），
`intentId` 含 `sourceDomain`；`SourceRouter` 每條來源鏈部署一份（`foundry/deployments/<來源 chainId>.source-router.json`）。
新增一條來源鏈的步驟：在該鏈部署 SourceRouter（選用，代送燒毀與跨鏈 Zap 需要）→ owner 在 Solver 登記該 domain
（`scripts/testnet/deploy-solver.js --add-source <鏈>`，同時寫入跨鏈 manifest 的 `sources[]`）→ Gateway 設定加入該鏈 → 重新啟動。
目標鏈的 Circle TokenMessengerV2 已登記各 domain 的對端，不需要也不能由本專案設定（腳本只唯讀確認）。

**Gateway 設定**（`Backend/src/core/crosschainSources.js`、`.env.example`）：

- 新格式：`CROSSCHAIN_SOURCES=11155111,421614`（順序即 API 列出的順序），每條以 `CROSSCHAIN_SOURCE_<chainId>_*` 各自設定
  RPC（`_RPC_URL` 為主要端點；選填的 `_RPC_URL_FALLBACKS` 為逗號分隔的備援端點，與目標鏈的 `RPC_URL_FALLBACKS` 同一個規則）、USDC、確認數、起始區塊、getLogs 範圍、瀏覽器、SourceRouter manifest、代送 gas 上限；domain 與 TokenMessenger 可省略
  （依跨鏈 manifest 的 `sources[]`、已知鏈的 domain、manifest 的 `source.tokenMessenger`）。
- 舊格式（`CROSSCHAIN_SOURCE_*`，含 `CROSSCHAIN_SOURCE_RPC_URL_FALLBACKS`、`SOURCE_ROUTER_MANIFEST`、manifest 的 `source`）仍可用，等同只有一條的清單。兩種格式不可混用。
- 啟動時拒絕（設定錯誤，行程不啟動）：chainId 重複或等於目標鏈；domain 重複或等於目標鏈的 domain；SourceRouter manifest 與該來源鏈或本部署不一致；
  **Solver 上沒有登記該 domain、或登記的 TokenMessenger 不同**（`getRemoteTokenMessenger`）；來源鏈 RPC 回報的 chainId 或 CCTP domain 與設定不符。
  選擇「拒絕啟動」而不是「停用該來源鏈」：這些都是部署設定錯誤，靜默停用會讓使用者以為可以入金而燒毀卻沒有人追蹤。
- 不擋啟動：來源鏈的 RPC 在啟動時**讀不到**。該來源鏈標為 `unverified`、暫不使用（不掃描、不墊付、不受理該鏈的登記與代送），
  每 `CROSSCHAIN_SOURCE_VERIFY_RETRY_MS` 重試核對；通過後恢復。重試核對時發現設定與鏈上不一致則標為 `disabled` 並告警，之後不自動恢復，須修正設定並重啟。核對通過（`ok`）後不會在執行期間重新核對。
  這樣一條來源鏈的節點故障不會阻斷其他來源鏈與核心功能。

**隔離**：每條來源鏈各自的游標（`CrossChainCursor.id = "<來源 chainId>:<solver>"`）、各自的監看迴圈、各自讀 head；
來源鏈 RPC 的單一請求有逾時（`CROSSCHAIN_SOURCE_RPC_TIMEOUT_MS`）。Solver 墊付都在目標鏈、由同一把 `SOLVER_KEY` 送出，
所以仍在同一個迴圈內依序送出，只是每條來源鏈各取一批、某一條讀不到 head 時只略過那一條。代送燒毀每條來源鏈一個佇列（各鏈的 nonce 互不相干）。
入帳仍只經 `Vault.depositFor`；一筆燒毀只入帳一次的保證（CCTP nonce、`intentId` 去重）與來源鏈的數量無關。

**API**（`Gateway_interface.yaml`；單一來源鏈時代的舊欄位仍回傳，標為 deprecated）：

| 端點 | 變更 |
|---|---|
| `GET /crosschain/config` | `sources[]` 每條加 `status`（`ok`／`unverified`／`disabled`）、`available`、`reason`、`sourceRouter`、`cctpFees`；頂層 `fees.cctp*` deprecated |
| `GET /crosschain/quote`、`POST /crosschain/deposits` | `sourceChainId`：只有一條來源鏈時可省略，多條時必填（40056）；未知的來源鏈 40055。`POST /crosschain/deposits` 另在該來源鏈不可用時回 50303；`GET /crosschain/quote` 不檢查來源鏈狀態 |
| `GET /gasless/config`、`POST /gasless/burn` | `burns[]`（每條有 SourceRouter 的來源鏈一筆；`burn` deprecated）；請求加 `sourceChainId`（`chainId` 為同義的舊欄位） |
| `GET /zap/config`、`GET /zap/quote` | `sources[]`（`source` deprecated）；報價可用 `sourceChainId` |
| `GET /meta` | `crosschain.sources[]`（各自的狀態與掃描進度；`source`、`watcher` deprecated）、`gasless.burnSourceChainIds`、`zap.sourceChainIds` |

**資料**：`CrossChainDeposit`、`CrossChainCursor`、`RelayRequest` 原本就以來源鏈 chainId 為鍵（代送燒毀的 `RelayRequest.chainId` 就是來源鏈），
不需要 migration；既有資料都屬於 11155111，舊的游標 id 也是 `11155111:<solver>`，換成新格式後沿用。

**限制**：來源鏈的「確認數」是 Gateway 的風控，不是最終性；Arbitrum 約 0.25 秒一個區塊，2 個確認不到 1 秒，測試網腳本設為 240（約 1 分鐘）。
排序器的軟確認之後仍可能因 L1 重組而改變，損失由墊付的 Solver 承擔（§12.8）。設計取捨：不等來源鏈的 `safe`／`finalized` 標籤，墊付速度優先，重組風險由 Solver 承擔。Circle 的費率依來源 domain 不同，報價與 `cctpFees` 各自查詢。

---

## 13. Gasless 代送（簽名授權加代送者）

使用者只簽名，交易由代送者送出並付 gas。實作在 `foundry/src/{RouterBase,DepositRouter,SourceRouter}.sol`、`Vault.sol` 的 `*WithdrawFor`、
`Backend/src/gasless/`、`Backend/src/workers/gaslessRelayer.js`。未設定 `GASLESS_ENABLED=true` 時不提供。

本專案不採用 ERC-4337 與第三方 Paymaster：只支援 EOA 簽名，而 EOA 加上「簽名授權＋代送者」就能達到使用者不持有 gas 代幣的效果。
Vault 的 `ROLE_PAYMENT_GATEWAY` 不授予；代送者與 Router 都不持有任何 Vault 角色。

### 13.1 原則

- 代送者沒有鏈上特權，也不能更改使用者簽過的任何條件。它付 gas，收取簽名中寫明的手續費，僅此而已。
- 帳本規則不變：入帳只來自 Vault 的 `Deposit` 事件，出金由 `UserWithdrawn`／`ProviderWithdrawn` 事件銷帳。代送流程的資料表（`RelayRequest`）只追蹤進度。
- 代送失敗或 Gateway 停機時，使用者的資金沒有變動：授權沒被使用就什麼都沒發生；出金的 proof 仍可由帳戶自行送出。

### 13.2 入金與跨鏈燒毀

使用者簽 USDC 的 EIP-3009 `ReceiveWithAuthorization{from, to, value, validAfter, validBefore, nonce}`，其中 `to` 是 Router。
`receiveWithAuthorization` 只有收款合約本身能呼叫，所以這份簽名只能經由 Router 使用。

`nonce` 不是隨機數，而是由 Router 依其餘條件重算：

| 合約 | nonce |
|---|---|
| DepositRouter（目標鏈） | `keccak256(abi.encode(DEPOSIT_TAG, chainid, router, beneficiary, fee, feeRecipient, salt))` |
| SourceRouter（來源鏈） | `keccak256(abi.encode(BURN_TAG, chainid, router, beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt))` |

送出交易的人更改其中任何一項，Router 算出的就不是使用者簽過的 nonce，USDC 會拒絕。金額與期限則在 EIP-3009 的簽名本身。

- Router 收款後把 `fee` 付給 `feeRecipient`，其餘存入 `Vault.depositFor(beneficiary)`，或在來源鏈以 CCTP 燒毀（之後同 §12；
  目標鏈看到的 salt 為 `keccak256(abi.encode(payer, salt))`，付款人取自 Router 的 `Burned` 事件）。
- 手續費付給簽名指定的收款人，不是「誰送出就給誰」。任何人都能送出這筆交易，但抄走交易搶先送出的人拿不到手續費，
  代送者也不會因此白付 gas 之外再損失收入。`feeRecipient` 為零地址時才付給 `msg.sender`（由使用者自己選擇開放給任何代送者）。經 Gateway 送件時，`feeRecipient` 必須是 `GET /gasless/config` 回報的代送者地址，零地址只在自行送交易給 Router 時有意義。
- 規則：`fee < amount`；跨鏈另有 `maxFee < amount − fee`。Gateway 另要求 `fee` 不低於設定的下限、扣費後不低於最低金額、`amount ≤ GASLESS_MAX_AMOUNT`、`validAfter` 已過、
  `validBefore` 至少比該鏈的時間晚 `GASLESS_MIN_VALIDITY_SECONDS`，且受理時鏈上授權未被使用、付款人錢包餘額足夠。
- Router 不可升級、沒有 owner、交易之間不留資金。誤轉進去的代幣無法取回（沒有任何管理函式）。
- 多條來源鏈（§12.10）：每條來源鏈各有一個 SourceRouter，nonce 含該鏈的 `chainid` 與 Router 位址，所以一份簽名只能在簽的那條來源鏈使用。
  `POST /gasless/burn` 以 `sourceChainId` 指定來源鏈；代送者在各來源鏈共用同一把金鑰（`GASLESS_SOURCE_RELAYER_KEY`，未設定時同目標鏈的代送者），
  但每條來源鏈一個佇列、各自的 gas 上限（`CROSSCHAIN_SOURCE_<chainId>_MAX_GAS_PRICE_GWEI`）與確認數。

使用者只簽 EIP-3009 授權，Gateway 的代送者付 gas 並收取簽名指定的手續費。同鏈入金與跨鏈燒毀只有最後一步不同，各畫一張圖；圖中的「Gateway」指 API 與 `gaslessRelayer`。

**圖一：Gasless 同鏈入金（DepositRouter）。** 這張圖回答：使用者不持有 gas 時，如何把 USDC 存入 Vault。

```mermaid
sequenceDiagram
    autonumber
    participant U as "使用者"
    participant GW as "Gateway"
    participant R as "DepositRouter"
    participant USDC as "USDC"
    participant V as "Vault"

    Note over U: 簽 ReceiveWithAuthorization
    U->>GW: POST /gasless/deposit
    Note over GW: 受理並排入 QUEUED
    GW->>R: depositWithAuthorization
    R->>USDC: receiveWithAuthorization
    USDC-->>R: 轉入 USDC
    Note over R: 付 fee 給 feeRecipient
    R->>V: depositFor(beneficiary, 金額減 fee)
    Note over V: Deposit 事件，由 Indexer 入帳
```

1. 使用者簽 `ReceiveWithAuthorization`，`to` 是 Router；`nonce` 由 Router 依其餘條件重算（算式見上表），條件被改動則 USDC 拒絕。
2. Gateway 受理檢查：手續費下限、期限、授權未使用、付款人錢包餘額，建立 `RelayRequest`（`QUEUED`）。
3. 代送者付 gas，呼叫 `depositWithAuthorization`。
4. Router 收款後把 `fee` 付給簽名指定的 `feeRecipient`（經 Gateway 送件時是代送者地址），其餘存入 `Vault.depositFor(beneficiary)`。
5. `RelayRequest` 依收據成為 `CONFIRMED`；這不代表鏈下帳本已更新，帳本只在 Indexer 套用 `Deposit` 事件後增加。

**圖二：Gasless 跨鏈燒毀（SourceRouter）。** 這張圖回答：使用者在來源鏈沒有 gas 時，如何燒毀 USDC 做跨鏈入金。

```mermaid
sequenceDiagram
    autonumber
    participant U as "使用者"
    participant GW as "Gateway"
    participant R as "SourceRouter"
    participant USDC as "USDC"
    participant TM as "TokenMessengerV2"

    Note over U: 簽 ReceiveWithAuthorization
    U->>GW: POST /gasless/burn
    Note over GW: 受理並排入 QUEUED
    GW->>R: burnWithAuthorization
    R->>USDC: receiveWithAuthorization
    USDC-->>R: 轉入 USDC
    Note over R: 付 fee 給 feeRecipient
    R->>TM: depositForBurnWithHook
    Note over TM: 之後的流程同 §12
```

1. 這條路在來源鏈上執行；`POST /gasless/burn` 以 `sourceChainId` 指定來源鏈，每條來源鏈各有一個 SourceRouter 與佇列。
2. 步驟 1 至 4 與圖一相同，差別在 `nonce` 含 `maxFee` 與 `minFinalityThreshold`。
3. Router 把扣費後的金額交給 `TokenMessengerV2` 燒毀；目標鏈看到的 salt 為 `keccak256(abi.encode(payer, salt))`，付款人取自 Router 的 `Burned` 事件。之後的流程同 §12。

圖中省略：代送交易的重送、被取代與放棄（§13.4、§17）、其他人搶先送出（記為 `external`）與授權被使用者取消的情形。

### 13.3 出金

沿用 §4 的 `WithdrawProof`。`Vault.userWithdrawFor`／`providerWithdrawFor` 與自行出金做相同的檢查（期限、nonce、簽署者、每日上限、可動用額、pause），
帳戶由參數指定，款項只付給該帳戶。

自行出金時「帳戶本人送出交易」就是同意。代送時改由 Vault 驗證帳戶對 `WithdrawRequest{account, amount, timestamp}`（domain A）的簽名，
也就是帳戶向 Gateway 申請出金時簽的那一份，且只在簽名後 `RELAY_CONSENT_WINDOW`（2 小時）內有效。
`timestamp` 不得超過區塊時間 `RELAY_CONSENT_MAX_SKEW`（300 秒，與 Gateway 的 `SIGNATURE_WINDOW_SECONDS` 一致）：
未來時間戳會讓有效期從未來才起算，等於長期有效。Gateway 對代送請求另以更嚴的上限（不得晚於伺服器時間 240 秒，留 60 秒給區塊時間落後於伺服器時鐘的餘裕）。
每份同意（`WithdrawRequest` 的 EIP-712 digest）只能用於一次出金（`isRelayConsentUsed`：記錄已用的同意，不改簽名格式）。
被 revert 的嘗試不會把同意標為已用。Gateway 每次代送出金本來就使用新的出金請求簽名，不受影響。
因此單有出金簽署金鑰不足以把任意帳戶的餘額推出 Vault；還需要該帳戶近期對同一金額簽過、且尚未用過的出金請求。
例外：帳戶以同一份請求自行出金後，該請求在合約中不算已用，持有出金簽署金鑰的一方（Gateway 本來就保存每份出金請求的簽名）可在有效期內再代送一次同額出金（§13.5）。

出金代送不收費，由 Gateway 補貼：每個帳戶在過去 24 小時內建立的代送出金有次數上限（預設 5），全體另有每個 UTC 日的總量上限（預設 1000；沒有上鏈的請求退還名額）。超過時不簽出 proof（整筆回滾），
帳戶可改為不要求代送、自行送出。

**圖：出金與代送出金。** 這張圖回答：帳戶如何取得並使用 `WithdrawProof`，以及代送與自行送出的差別。`WithdrawProof` 由 Gateway 出金簽署金鑰簽出；自行送出時帳戶本人送交易就是同意，代送時改由 Vault 驗證帳戶對 `WithdrawRequest` 的簽名。圖中的「Gateway」指 API 與 `gaslessRelayer`。

```mermaid
sequenceDiagram
    autonumber
    participant U as "帳戶本人"
    participant GW as "Gateway"
    participant V as "Vault"
    participant IDX as "Indexer"

    Note over U: 簽 WithdrawRequest
    U->>GW: POST .../withdraw
    GW-->>U: WithdrawProof
    alt 要求代送
        GW->>V: userWithdrawFor
    else 自行送出
        U->>V: userWithdraw
    end
    V-->>U: USDC 付給帳戶本人
    V-->>IDX: UserWithdrawn 事件
    Note over IDX: WITHDRAW_PENDING 銷帳
    opt proof 逾期未使用
        Note over GW: reclaimCron 回收
    end
```

1. 帳戶簽 `WithdrawRequest{account, amount, timestamp}`，送 `POST /user/{address}/withdraw` 或 `POST /provider/{address}/withdraw`；`relay` 欄位可選，為 `true` 時要求代送。
2. Gateway 檢查後把 `AVAILABLE` 轉入 `WITHDRAW_PENDING`，簽 `WithdrawProof`（金額、期限、nonce、簽名）回傳。
3. 要求代送（`relay` 為 `true`）：Gateway 呼叫 `userWithdrawFor`（供應商是 `providerWithdrawFor`），附帳戶的 `WithdrawRequest` 簽名。Vault 驗 proof、nonce、每日上限，並驗同意（簽名後 2 小時內有效、每份只能用一次）。
4. 自行送出：帳戶本人呼叫 `userWithdraw`（供應商是 `providerWithdraw`）。兩條路的款項都只付給帳戶本人。
5. Vault 發 `UserWithdrawn` 或 `ProviderWithdrawn` 事件，Indexer 套用 `withdrawn` 分錄，`WITHDRAW_PENDING` 銷帳。
6. proof 逾期未使用：`reclaimCron` 在 finality 區塊確認 nonce 未使用後，把 `WITHDRAW_PENDING` 退回 `AVAILABLE`。

圖中省略：帳戶有進行中的 Exit 時不簽發 proof、免費名額與每日預算、代送失敗後的重試（§13.4）、Vault 暫停時代送出金被拒（§13.6）。

### 13.4 代送者（`gaslessRelayer`）

每筆請求的處理一律先讀鏈上的「是否已使用」（`USDC.authorizationState` 或 `Vault.isNonceUsed`，與同一輪讀到的區塊高度一致地讀取）：

1. 已使用：不再送。依交易收據或 Router 的事件結案；送出者不是本服務時記為 `external`。
   授權已被使用但 Router 沒有事件，表示使用者在代幣合約上取消了授權：隔一段時間再確認後標為 `CANCELLED`。
2. 未使用：先處理已廣播的交易（查收據、原樣重播），再判斷是否過期（`EXPIRED`），最後才建立新的交易。
3. 未知（RPC 錯誤等）：不改狀態。

送出的方式是先簽名並保存交易、再廣播。廣播的回應遺失或等不到確認時，請求停在 `SENT` 並帶著交易雜湊；之後只會原樣重播同一筆已簽交易。
只有代送者帳戶的 nonce 已被別的交易用掉、而這筆交易沒有收據（依 §17 規則 5：等待期 `replacedGraceMs` 過後再查一次收據）時，才重新建立交易。
重送、節點回應的分類、放棄與被取代的判定依 §17；代送不加價。

| 狀態 | 意義 |
|---|---|
| `QUEUED` → `SENT` | 已受理 → 已簽名並廣播 |
| `CONFIRMED` | 交易有 1 個確認。`finalized = true` 才是已達 finality 並再次核對過收據；之前若被重組掉且授權仍未使用，退回 `QUEUED` 以同一份授權重送 |
| `FAILED` | 連續 `GASLESS_MAX_ATTEMPTS`（預設 3）次模擬或執行 revert，且鏈上確認授權未被使用；之前每次失敗都退回 `QUEUED`，重試間隔逐次拉長。資金沒有變動。入金與跨鏈燒毀可用同一份簽名重新送件（授權仍未使用時重新排入）；出金代送不會重新排入，之後只能由帳戶以 proof 自行送出 |
| `EXPIRED` | 期限已過而未使用。出金 proof 的帳本回收仍由 `reclaimCron` 在 finality 區塊確認 nonce 未使用後進行 |
| `CANCELLED` | 授權已被使用者取消 |

這些狀態都不改變帳本。`CONFIRMED` 也不代表帳本已更新：入金看 `credit.ledgerApplied`，跨鏈看對應的跨鏈入金，出金看 `withdrawal.status`。

### 13.5 已知限制與殘餘風險

- 手續費下限是營運者設定的固定金額，不隨 gas 價格調整。gas 價格高於 `GASLESS_MAX_GAS_PRICE_GWEI`（選填）時代送者暫不送出；
  未設定上限時，gas 高漲期間代送者可能虧損。代送的總支出沒有鏈上的上限，需以監控與金鑰內的餘額控制。
- 目標鏈的代送預設與結算共用送出者金鑰（同一條 nonce 序列，彼此會互相等待）；設定 `GASLESS_RELAYER_KEY` 可分開。
- 來源鏈的代送者地址在每條來源鏈都需要原生代幣付 gas；某一條來源鏈的 RPC 不可用時，只有那一條的代送燒毀停住（請求留在佇列，授權過期即 `EXPIRED`）。
- 同一把金鑰只應由一個行程使用。多個行程不會造成重複入帳或出金（鏈上的 nonce 只能用一次），但會多付 revert 的 gas。
- 使用者可以在送件後自己搶先使用或取消授權，讓代送者的交易 revert。損失只發生在交易已廣播之後授權才被使用或取消；受理時的授權與餘額檢查、送出前的模擬、手續費下限、每帳戶的排隊上限與簽名者限流共同限制這個風險。
- EIP-3009 只有支援它的代幣才能使用（Circle 的 USDC 支援；啟動時會核對 `DOMAIN_SEPARATOR`）。
- 代送出金（已接受並揭露）：帳戶簽過的出金請求若改走直接出金（`userWithdraw`／`providerWithdraw`），合約不會把它標記為已用；
  持有出金簽名金鑰的一方可在請求有效期內，以代送路徑（`*WithdrawFor`）配一份新的 `WithdrawProof` 再送一次，造成第二筆同額出金。
  款項只會付給帳戶本人，不會轉給第三方；影響是帳戶多出金一次。要由合約排除，需把請求的雜湊放進 `WithdrawProof`（型別變更，配合重新部署）。
- 每日出金上限是固定時間窗（自窗口內第一筆出金起算 24 小時後重設），不是滑動窗口；跨重設點最多可在短時間內出金約兩倍上限（已接受並揭露）。

### 13.6 推演檢查

| 情境 | 結果 |
|---|---|
| 代送者把手續費改高、把受益人或手續費收款人換成自己 | nonce 不符，USDC 拒絕（`invalid signature`） |
| 同一份簽名重送、回應遺失、等待逾時 | 只有一列請求；在途的交易只會被原樣重播，授權在鏈上只生效一次 |
| 別人抄走交易搶先送出 | 入金照常完成；手續費仍付給簽名指定的收款人；Gateway 記為 `external` |
| 使用者送件後把錢轉走或取消授權 | 模擬 revert，重試達上限後 `FAILED`；或 `CANCELLED`；沒有任何入帳 |
| 已確認的代送交易被重組掉 | finality 核對時發現收據不在且授權未使用 → 退回 `QUEUED` 重送；使用者不需要重新簽名 |
| 出金簽署金鑰外洩 | 沒有帳戶本人近期的出金請求簽名，不能代送任何帳戶的出金；例外是已用於自行出金、仍在 2 小時有效期內的請求，可再代送一次同額出金，款項仍付給帳戶本人（§13.5） |
| Vault 暫停 | 代送出金被拒，重試達上限後標為 `FAILED`（嘗試次數 `GASLESS_MAX_ATTEMPTS` 用完前恢復才會照常送出）；proof 不受影響，恢復後帳戶可自行送出，逾期由既有流程回收 |
| Vault 暫停時的入金與跨鏈燒毀 | 不受影響：`DepositRouter` 經 `Vault.depositFor` 入帳（不受 pause 影響，§3），代送入金照常完成；跨鏈燒毀在來源鏈進行，目標鏈的 Solver 也經 `depositFor` 入帳。只有自行呼叫 `Vault.deposit()` 被擋。款項要等恢復後才能出金，或走 Exit |
| Gateway 停機 | 沒有代送；已簽的授權逾期失效。入金可改為自行送交易，出金可自行送 proof 或走 Exit |

## 14. 原子化 Zap（Uniswap v3 → USDC → 入金或燒毀）

一筆交易完成「把其他代幣換成 USDC」與「入金」（同鏈，`DepositRouter.zapAndDeposit`）或「CCTP 燒毀」（跨鏈，`SourceRouter.zapAndBurn`）。
交易由使用者自己送出；Gateway 只提供唯讀的報價（`/zap/quote`，Uniswap QuoterV2 的 `eth_call`）。Vault 仍只持有 USDC。

- `swaps[]`：每筆 `{tokenIn, amountIn, path}`。`tokenIn` 為零地址表示 ETH（Router 先包成 WETH）；`tokenIn` 就是 USDC 時 `path` 留空、不換幣。
  可以有多筆輸入與多跳路徑，合併成一次入金或一次燒毀。
- Router 的檢查：路徑必須由輸入代幣開始、以 USDC 結束；`msg.value` 必須恰等於 ETH 輸入的總和；實收以餘額差計算；
  總產出不得低於 `minUsdcOut`；超過 `deadline` 即失敗。
- 輸入必須被完全用掉。池子的流動性不足時 Uniswap 只會成交一部分，而報價合約不會標示部分成交；這時 Router 讓整筆交易失敗
  （`Router__PartialFill`），不會把沒用掉的輸入留在合約裡。使用者應改用較小的金額或別的路徑。
- 跨鏈 Zap 的燒毀金額是實際換得的 USDC，送出前無法確知；`maxFee` 依報價估計：以試算產出與 Circle 回報的費率計算（快速與標準各用自己的費率，
  與 `/crosschain/quote` 相同），再加上該費用的 2% 與 1 個最小單位；費率為 0 時為 0。之後的流程同 §12。
- 多條來源鏈（§12.10）：每條部署了 SourceRouter（含 Uniswap 設定）的來源鏈都提供跨鏈 Zap（`GET /zap/config` 的 `sources[]`）；
  報價以 `chainId`（或 `sourceChainId`）指定來源鏈，Circle 費率依該鏈的 domain。各鏈 Uniswap 的位址與池子不同（Arbitrum Sepolia 的 WETH 由 SwapRouter02 的 `WETH9()` 讀出）。

**圖：Zap 的兩條路徑。** 兩條路徑共用 `RouterBase` 的換幣與檢查，差別只在最後一步是入金或燒毀。

```mermaid
flowchart TD
    U["使用者（自行送出交易）"] -->|"先取得報價（唯讀）"| Q["Gateway GET /zap/quote，QuoterV2 的 eth_call"]
    U -->|"同鏈：swaps、minUsdcOut、deadline、beneficiary"| DR["DepositRouter.zapAndDeposit（目標鏈）"]
    U -->|"跨鏈：swaps、minUsdcOut、deadline、BurnParams"| SR["SourceRouter.zapAndBurn（來源鏈）"]
    DR --> SW["RouterBase 逐筆 swap：收進輸入代幣（ETH 先包成 WETH），經 Uniswap v3 SwapRouter02.exactInput 換成 USDC"]
    SR --> SW
    SW --> CK["檢查：路徑以 USDC 結束、ETH 總和相符、輸入完全用掉、實收 USDC 不低於 minUsdcOut、未過 deadline"]
    CK -->|"同鏈"| VD["Vault.depositFor(beneficiary)，Deposit 事件由 Indexer 入帳"]
    CK -->|"跨鏈"| BN["TokenMessengerV2.depositForBurnWithHook，之後同 §12"]
```

圖中省略：輸入就是 USDC 時不換幣、直接轉入；任一檢查不符整筆交易 revert（例如 `Router__PartialFill`），Router 不留資金；跨鏈 Zap 的 `maxFee` 估算（上文）。

限制：報價只是試算，實際成交量以鏈上為準。測試網的池子價格是任意的、流動性也可能變動。轉帳時扣費的代幣可以使用，但產出以實收計算。
Router 沒有 owner，也沒有取回誤轉資金的函式。


## 15. 點對點會話協議（鏈下）

參考實作在 `Backend/sdk/common/session.js`、`sdk/provider/`、`sdk/agent/`。這一層只在使用者與供應商之間進行，合約與 Gateway 都不驗證這些簽名；
供應商不採用時，憑證退回單純的持有者憑證。

型別（EIP-712，domain A，以 Vault 為 `verifyingContract`；型別名稱與鏈上會驗證的型別不同，簽名不能互相冒用）：

| 型別 | 簽署者 | 內容 |
|---|---|---|
| `SessionKey{macaroonId, sessionKey, expiresAt}` | 這張憑證 `LockAuthorization` 的簽名者，簽一次（擁有者本人簽的憑證由擁有者簽；委派金鑰簽的憑證由同一把委派金鑰簽） | 授權一把臨時金鑰代表這張憑證發出請求 |
| `Voucher{macaroonId, seq, cumulativeAmount, requestHash}` | 會話金鑰，每次呼叫 | 序號必須恰為下一個；累計金額必須恰好增加這次的價格；綁定這次請求的方法、路徑與內容 |
| `Receipt{macaroonId, seq, cumulativeAmount, responseHash}` | 供應商，每次成功的呼叫 | 確認到這個序號為止的累計金額，並綁定回應的狀態碼與內容 |

HTTP 標頭：`PAYMENT-REQUIRED`（402 回應的付款條件）、`PAYMENT-SIGNATURE`（請求的支付憑證）、`PAYMENT-RESPONSE`（回應的付款處理結果）依 x402 v2（base64 的 JSON）；
`X402-SESSION`（請求：`SessionKey` 授權）、`X402-VOUCHER`（請求：`Voucher`）、`X402-RECEIPT`（回應：`Receipt`）是本專案的擴充。
SDK 解碼時，標頭值超過 16384 字元一律視為格式錯誤。

雜湊與驗證規則（`sdk/common/session.js`）：

- `requestHash = keccak256(UTF-8("{方法大寫}\n{路徑含查詢字串}\n") ‖ 線上傳送的內容)`；`responseHash = keccak256(UTF-8("{狀態碼}\n") ‖ 線上傳送的內容)`（已加密時為密文；`\n` 為換行字元）。
- `Voucher` 的驗證：簽署者必須是已授權的會話金鑰；`seq` 必須恰為上一個序號加 1（重放與跳號都拒絕）；`requestHash` 必須與供應商由收到的請求算出的相同；
  `cumulativeAmount` 必須恰好等於上一張的累計金額加這次呼叫的價格（多簽也不接受：402 的價格沒有簽名，轉送者可以把它改高，使用者依改過的價格簽出的 Voucher 會被拒絕，而不是照收）；累計金額不得超過憑證的 `maxCap`。
- `Receipt` 的驗證（使用者端）：簽署者必須是供應商；序號與累計金額必須與自己送出的 `Voucher` 相同；`responseHash` 必須與收到的回應相同。
- `SessionKey` 授權有 `expiresAt`；會話金鑰到期後的請求一律拒絕。

供應商中介層（`sdk/provider`，預設 `requireSession = true`）的處理：無憑證回 402 並附付款條件（§18.1 的 A 項）；憑證首次出現時依 §18.1 的 C 項先離線驗證、再讀鏈確認（順序見附錄 B.2），之後以憑證的 `macaroonId` 為鍵保存會話；
會話金鑰一旦綁定，之後每次呼叫都必須有 `Voucher`（即使供應商設定為也接受單純的持有者憑證），否則看得到憑證的轉送者可以不帶 `Voucher` 直接使用；
回應先緩衝，只有 2xx／3xx 才計費並回簽 `Receipt`（失敗的呼叫不計費，序號不前進）；用量與最新一張 `Voucher`、`Receipt` 在回應送出之前寫入 store（每次呼叫覆寫，不保存歷史）；憑證到期前 60 秒停止接單並簽 `UsageReport` 回報 Gateway，保存回傳的證據包；
Gateway 不可達時留在本地，之後可自行送鏈：有結算附署者階段一即可，沒有者要在 `E + 2 小時` 之後（§0.10.1、`sdk/provider/settle.js`）。
Exit 檢查：`exitManager` 設定時，新憑證首次出現讀鏈確認付款帳戶沒有進行中的 Exit（`payer_exit_active`），讀不到鏈時回 503 不接單。SDK 中是選填設定，但不信任 Gateway 的供應商應開啟：Gateway 在付款帳戶 Exit 期間仍簽發的憑證，若 Gateway 也不挑戰，供應商收不到款（附錄 B）。

**圖：會話協議中一次請求的往返。** 已簽發憑證並綁定會話金鑰（簽發見 §8.1）之後的呼叫；不帶憑證的第一次請求只會得到 402。

```mermaid
sequenceDiagram
    autonumber
    participant A as "代理端"
    participant P as "供應商中介層"
    participant V as "Vault"

    A->>P: 請求（不帶憑證）
    P-->>A: 402 與 PAYMENT-REQUIRED（付款條件）
    Note over A: 簽發憑證，主金鑰簽 SessionKey，會話金鑰簽 Voucher
    A->>P: 請求，帶 PAYMENT-SIGNATURE、X402-SESSION、X402-VOUCHER
    opt 這張憑證第一次出現
        P->>V: 讀鏈：附署者是否有效、是否已結算（可選：付款帳戶有無進行中的 Exit）
        Note over P: 驗證憑證，驗證 SessionKey（簽名者須等於憑證的簽名者）
    end
    Note over P: 驗證 Voucher（序號加 1、累計金額加這次價格、requestHash 相符、不超過 maxCap）
    Note over P: 執行服務，回應先緩衝
    alt 回應為 2xx 或 3xx
        Note over P: 簽 Receipt，用量與票根寫入 store 後才送出回應
        P-->>A: 回應、X402-RECEIPT、PAYMENT-RESPONSE
        Note over A: 驗證 Receipt（簽署者、序號、累計金額、responseHash）
    else 其他狀態碼
        P-->>A: 回應原狀態，不計費，序號不前進
    end
```

圖中省略：E2EE 的加解密（§16）、`session_expired`、`credential_expiring` 等拒絕原因、到期前停止接單並向 Gateway 回報用量（§8.2、§9）。

**簽名者規則（支出委託，§5.1）**：`SessionKey` 的簽名者**必須等於這張憑證 `LockAuthorization` 的簽名者**。供應商可以從 `userSignature` 還原出憑證的簽名者，不需要改型別；
`verifySessionKey(ctx, envelope, expect)` 以 `expect.signer`（憑證的簽名者）驗證，並回傳 `signer`（沒有 `signer` 時退回 `expect.payer`，兩者都沒有就拒絕，不會放行）。
委派金鑰因此不能替擁有者本人簽的憑證綁定會話。供應商以 `session_not_signed_by_payer` 拒絕簽名者不符的授權。

作用：

- 截取 `PaymentPayload` 的人沒有會話金鑰，無法發出請求。會話金鑰一旦綁定，之後沒有 Voucher 的請求一律拒絕。
- 供應商回報的金額有使用者（經會話金鑰）簽過的累計金額為憑；使用者有供應商簽過的票根為憑。
- 主金鑰只在開始時簽兩次（圈存授權、會話金鑰），之後的呼叫不需要主金鑰，也不經過 Gateway。
- 失敗的呼叫（4xx、5xx）不計費，沒有票根，序號不前進。

殘餘風險（如實）：

- 鏈上結算不驗證 Voucher。供應商仍可回報高於最後一張 Voucher 的金額（上限是 `maxCap`）；這時 Voucher 與 Receipt 是使用者在爭議中可出示的證據，
  而爭議的判定仍受 §6 的限制（協議看不到服務內容）。因此代理端的花費上限應以「開出的憑證的圈存額度總和」計算，不能只看已付金額；
  既有會話被供應商拒絕而自動換新憑證時也要計入。
- 公平交換無法完全保證：供應商收到第 N 張 Voucher 後可以不提供服務。損失上限是一次呼叫的價格。
- 402 回應沒有簽名，轉送者可以改動其中的價格。使用者依改過的價格簽出的 Voucher 會被誠實的供應商拒絕（金額不符），不會被多收；
  但會浪費一次圈存。代理端以每分鐘開新會話的上限限制這種干擾。
- 供應商的「同一張憑證只簽一份用量回報」靠持久的 store 保證（比較後寫入、回報只保存一份）。所有處理同一個供應商地址的行程必須共用同一個 store；
  store 遺失或各用各的時，同一張憑證可能被簽出第二份不同金額的回報，而雙簽是可被罰沒的（§6.4）。

代理端（`sdk/agent`；給 LLM 代理用的 MCP server 是營運方代管的 `Backend/agent-service`，不屬於協議）的信任起點是自己的設定與自己的 RPC，不是 Gateway：Vault 與 Registry 的位址由設定給定，USDC 由代理自己讀鏈上的 Vault；
補充餘額時要簽的授權與要送的交易都由代理自己組，Gateway 回傳的位址只用來核對，金額與手續費受預算政策的上限約束。

代管模式（協議與合約不變）：代理沒有擁有者的私鑰，建構時只給 `payer` 與唯讀的 `provider`（可選 `signer`；`wallet` 等同 signer + provider + payer）。
擁有者在主控台簽好 `LockAuthorization`、`SessionKey`（或 exact 的 EIP-3009），代理以 `adoptSession()`（匯入憑證與會話授權，本機驗證付款人、供應商、期限、SessionKey 的簽名者與期限）、
`buildExact()`＋`submitExact()`（組出要簽的 TransferWithAuthorization、送出已簽的授權）接手，之後只用會話金鑰簽 Voucher。沒有 signer 時，開新會話、`payExact()`、gasless／zap 補充餘額都拋 `signer_required`。
會話以 `macaroonId` 為鍵保存（`sdk/agent/store.js`），另有「(clientId, 供應商) → 目前使用的 macaroonId」索引，某個客戶端用不到別的客戶端的會話；送出 Voucher 前先寫入進行中紀錄，重啟時一律停用並標為 UNKNOWN（`recoverInFlight()`）。
Voucher、Receipt 與 SessionKey 授權另存於只增不減的證據紀錄，不隨會話被拒絕或被取代而刪除。`fetch` 只用於 Gateway，`providerFetch` 用於連往供應商的請求。

委託模式（支出委託，§5.1；協議與合約不變）：代理建構時另給獨立的 `delegate: { signer, mandateHash }`（已在 Vault 登記的委派金鑰，地址必須不同於 `payer`），沒有擁有者的 `signer`。規則：

- 委派簽名者**只**用在開新會話時的 `LockAuthorization`（`user` 必須是 `payer`）與 `SessionKey`（`_requireSessionSigner`：有擁有者的 `signer` 就用它，否則用 `delegate.signer`）。
  它包了一層，只接受這兩種 typed data（其餘一律拋 `DELEGATE_SCOPE`；domain 必須是這個部署的 Vault）。
- `payExact`、補充餘額（Gasless、Zap）仍走擁有者的 `signer`，沒有就拋 `signer_required`；委派簽名者永遠不會被這些路徑取用。
- 只對在 402 的 `extra.delegatedSigners` 宣告支援的供應商開委託憑證（沒宣告就拋 `DELEGATION_NOT_SUPPORTED`，停在簽發之前，不占用委託額度）；
  供應商以 `invalid_user_signature` 或 `session_not_signed_by_payer` 拒絕委派簽名的憑證時，**不自動重開**（同樣的委派簽名只會再被拒），改回報 `PAYMENT_REJECTED`，
  並在這個行程內一段時間不再對該供應商開委託憑證（`DELEGATION_REFUSED`）。其他原因（會話已關閉、即將到期）照常換一張憑證。
- `adoptSession` 預設只接受擁有者本人簽的憑證；有設定 `delegate` 時才接受委派簽名，此時簽名者必須是那把委派金鑰、供應商必須宣告 `delegatedSigners`；憑證的 `auth.user` 必須是這個代理的 `payer`，
  會話授權的簽名者必須等於憑證的簽名者；回傳 `payer`（= `auth.user`）、`signer`、`delegated`。

### 15.1 證據包（代管模式，`settle402-agent-evidence-v1`）

代管的代理服務（`Backend/agent-service`）對每張憑證輸出一份證據包，供擁有者在爭議時出示、匯出與備份，並讓第三方可以重算雜湊。合約與 Gateway 不驗證證據包，也不依賴它；它的可信度來自裡面每一項本身的簽名（見下）。證據包不含任何私鑰（會話金鑰的私鑰只在代理服務的加密儲存內，期限到就銷毀）。

**欄位**（`GET /console/credentials/:macaroonId/evidence` 的回應帶有這些欄位；以下十六個欄位構成證據包，順序僅為說明，序列化時依鍵名排序）：

| 欄位 | 型別 | 內容 |
|---|---|---|
| `version` | 字串 | 固定為 `settle402-agent-evidence-v1` |
| `chainId` | 整數（JSON 數字） | 憑證所在的鏈（簽名的 EIP-712 domain 用的鏈 ID） |
| `macaroonId` | 字串 | 憑證的 UUID（沒有 UUID 時是雜湊） |
| `macaroonIdHash` | 字串 | `keccak256(UTF-8(小寫 UUID))`，鏈上與 Voucher、Receipt 使用的 `macaroonId`（小寫、0x 開頭、32 位元組） |
| `owner`、`provider` | 字串 | 付款人與供應商地址（小寫） |
| `maxCap`、`price` | 字串 | 圈存上限與單次價格（USDC 最小單位，十進位字串） |
| `expiresAt` | 字串 | 憑證到期時間（ISO 8601，UTC，含毫秒） |
| `credential` | 物件或 `null` | 憑證本身：x402 的 `PaymentPayload`（擁有者的 `LockAuthorization` 簽名與 Gateway 的圈存附署）；服務沒有保存時是 `null` |
| `sessionKey` | 字串或 `null` | 會話金鑰的地址（只有地址） |
| `sessionKeyGrant` | 物件或 `null` | 擁有者簽的 `SessionKey` 授權（`{ grant, signature }`） |
| `vouchers` | 陣列 | 會話金鑰簽的每一張 Voucher，依序號遞增；每項 `{ seq, method, path, at, voucher }`。Voucher 內的 `requestHash` 就是這次請求（方法、路徑、內容）的雜湊 |
| `receipts` | 陣列 | 供應商簽的每一張票根，依序號遞增；每項是供應商回傳的 Receipt（內含 `responseHash`，綁定回應的狀態碼與內容）與它的簽名 |
| `invalidReceipts` | 陣列 | 驗證失敗而沒有採信的票根（`{ seq, reason, receipt, at }`），保留作為供應商行為的證據 |
| `events` | 陣列 | 狀態事件（`{ event, reason, seq }`，例如 `retired`、`unknown_in_flight`、`key_destroyed`），依發生順序；`at`（毫秒時間戳）只出現在經代理 SDK 寫入的事件（如 `unknown_in_flight`），服務直接寫入的 `retired`、`key_destroyed` 沒有這個鍵 |

請求與回應的雜湊不另設欄位：它們已經在 Voucher 的 `requestHash` 與 Receipt 的 `responseHash` 內，並受簽名保護。服務不保存請求與回應的內容原文（請求原文執行後即清除；結果只保留有限期限），所以證據包證明的是「簽署過的雜湊與累計金額」，不是內容。

回應裡另有不屬於證據包、不參與雜湊的欄位：`generatedAt`、`note`、`requestId`、`strict`、`state`、`calls`、`cumulative`、`keyDestroyedAt`（隨時間或服務內部狀態而變），以及 `bundleHash` 本身。回應一律輸出全部十六個欄位；沒有值時是 `null`（`credential`、`sessionKey`、`sessionKeyGrant`）或空陣列。欄位不存在與值是 `null` 是不同的證據包（雜湊不同）。

**序列化與雜湊**：

```
bundleHash = keccak256( UTF-8( JCS( 證據包 ) ) )
```

- JCS 是 RFC 8785（JSON Canonicalization Scheme）：物件成員依鍵名的 UTF-16 code unit 順序排序，不含空白；字串依 JSON 的最短跳脫（`\b \t \n \f \r \" \`，其餘小於 0x20 的控制字元用小寫的 `\u00xx`，斜線與非 ASCII 字元不跳脫，孤立的 surrogate 輸出成小寫 `\udXXX`）；數字依 ECMAScript `Number::toString`（RFC 8785 §3.2.2.3），NaN 與 Infinity 不合法。
- **金額一律是十進位字串**，不得使用 JSON 數字（超過 2^53 的整數無法在 JSON 數字中安全往返）。實作遇到 bigint 時先轉成十進位字串再輸出。證據包內的 JSON 數字只有：`chainId`、事件、Voucher 項目與 `invalidReceipts` 項目的 `at`（毫秒時間戳）、`credential` 內 PaymentPayload 原有的整數（`x402Version`、`accepted.maxTimeoutSeconds`），以及 v2 `mandate` 的時間欄位與 `registerBlock`（§15.2）；Voucher 與 Receipt 內的 `seq`、`cumulativeAmount` 也都是字串。
- 輸出的 UTF-8 位元組取 `keccak256`，結果是 `0x` 開頭、小寫的 64 個十六進位字元。證據包的字串逐位元組保留：不做 Unicode 正規化，不修剪空白。
- 雜湊只涵蓋上表的十六個欄位。驗證者從下載的 JSON 取出這十六個欄位、依 JCS 序列化、取 keccak256，應該等於回應的 `bundleHash`。證據包的內容會隨新的 Voucher、票根與事件而增加，所以同一張憑證在不同時間取得的 `bundleHash` 會不同；內容不變時，無論何時取得都相同。
- 共用向量（v1）：`Backend/test/fixtures/agent-evidence-vectors.json`（產生器 `gen-agent-evidence-vectors.js`，含 Unicode、鍵排序、空容器、數字邊界、大整數字串與完整證據包；v2 的向量見 §15.2）。代理服務的 `Backend/agent-service/src/payments/evidenceBundle.js` 與前端的 `frontend/libs/agent-evidence-hash.ts` 各自實作 JCS，都與同一份向量比對。

**與爭議頁的 `evidenceHashOf` 的關係**：`frontend/libs/protocol.ts` 的 `evidenceHashOf(text)` 把使用者輸入的一段文字做 NFC 正規化、去頭尾空白後取 `keccak256`，產生**上鏈用**的證據雜湊（`openDispute` 與供應商提交證據時的 `evidenceHash`，鏈上只存雜湊，原文由當事人保存並在仲裁時出示）。`bundleHash` 則是一整份結構化 JSON 的雜湊，用來證明匯出檔與代理服務的回應是同一份內容，**不上鏈**，也不做 NFC 或修剪。兩者用途不同、輸入不同，不能互相取代：要把證據包當作爭議證據時，保存證據包的 JCS 文字（或匯出檔）作為原文，再以 `evidenceHashOf` 對該文字取得鏈上雜湊；只有當該文字已是 NFC 且無頭尾空白時，兩種雜湊才會相等（JCS 的輸出通常如此，但這不是保證）。

**信任前提與限制**：

- 證據包是代理服務輸出的 JSON，`bundleHash` 只證明「內容與雜湊一致」，不證明內容真實。真實性來自各項的簽名：Voucher 是被授權的會話金鑰簽的，Receipt 是供應商簽的；第三方應逐項驗證，不應只比對 `bundleHash`。
  憑證與 `sessionKeyGrant` 的授權來源依憑證類型而不同：擁有者本人簽的憑證（v1）由擁有者簽 `LockAuthorization` 與 `SessionKey`；
  委託模式的憑證（v2，見下）則是**擁有者簽 `SpendingMandate`，再由已登記的委派金鑰簽憑證與會話授權**——擁有者沒有逐張簽名，所以「擁有者簽 `sessionKeyGrant`」這個前提不適用，
  驗證者要驗的是整條鏈：擁有者對委託的簽名、委派金鑰對 `DelegateAcceptance` 的簽名、登記交易（鏈上 `MandateRegistered`）、委派金鑰對憑證與會話授權的簽名。
  委託有效時，「擁有者沒有授權這張憑證」不構成退款理由（§6.2 的仲裁指引）。
- 代理服務持有會話金鑰，在金鑰銷毀之前可以補簽 Voucher：Voucher 單獨不能證明擁有者同意了那次呼叫，爭議中的主要證據是供應商簽的 Receipt。金鑰在 `expiresAt` 加上回報期限（`REPORT_GRACE`）後銷毀，之後證據包不會再增加 Voucher。
- 協議看不到服務內容，證據包也不含內容；爭議的判定限制見 §6。
- 擁有者取得證據不必經過代理服務：可以以 AuthQuery 向 Gateway 取得授權、附署與供應商的回報；證據包是代理服務保存的那一份。

### 15.2 證據包 v2（委託模式，`settle402-agent-evidence-v2`）

只有委派簽名的憑證使用 v2；擁有者本人簽的憑證與舊憑證維持 v1，歷史證據不動。v2 保留 v1 的欄位（`version` 改為 `settle402-agent-evidence-v2`），另加：

- `mandate`：`{ owner, delegate, maxPerLock, totalCap, validAfter, expiresAt, registerBy, salt, ownerSignature, delegateSignature, registerTxHash, registerBlock }`。
  位址為 EIP-55；`maxPerLock`、`totalCap` 是十進位字串；`validAfter`、`expiresAt`、`registerBy`（Unix 秒）與 `registerBlock` 是 JSON 數字（小整數，不超過 2^53）；兩份簽名是 `0x` 十六進位字串
  （兩份簽名由登記交易的 calldata 解出，Gateway Indexer 的 `SpendingMandate` 表保存；證據包中兩份簽名一定存在，Gateway 沒有簽名時不輸出證據包，見下文）；
  `registerTxHash`、`registerBlock` 在 Gateway 沒有記錄時為 `null`。資料來源是 Gateway 的 `GET /mandates/{hash}`；
  代理服務重算 `mandateHash`，與這張憑證綁定的不符時不輸出（502）；Gateway 還沒有這份委託的登記與簽名時也回錯誤（503），不輸出殘缺的證據包，因為沒有這些資料的 v2 無法讓第三方驗證委派簽名代表擁有者。
- `signer`：委派金鑰的地址（小寫）。

序列化與雜湊規則與 v1 相同（JCS 加 keccak256；金額一律是十進位字串），雜湊涵蓋 v1 的十六個欄位（`version` 為 `settle402-agent-evidence-v2`）加 `mandate` 與 `signer` 共十八個欄位。
供應商側的結算證據（§3、§9 使用的 `SettlementItem` 與離線提交資料）不變，不使用 v2。
v2 的欄位定義以代理服務的 `Backend/agent-service/src/payments/evidenceBundle.js` 與共用向量 `Backend/agent-service/test/fixtures/agent-evidence-v2-vectors.json`（產生器 `gen-agent-evidence-v2-vectors.js`；代理服務與前端的 `frontend/libs/agent-evidence-hash.ts` 都與它比對）為準；代理服務的使用方式見 [Backend/agent-service/README.md](../agent-service/README.md)。

## 16. 端對端加密（最小示範）

`Backend/sdk/common/e2ee.js`。不屬於核心支付協議；用來示範請求與回應的內容可以對中間的轉送者（API 聚合器、代理）保密。

- 供應商在 Registry 註冊時可登記 32 bytes 的 X25519 公鑰（`pubKey` 可為空；之後不能更新）。使用者必須從**鏈上**取得它，不採信 402 回應或轉送者提供的公鑰。
- 每次請求產生臨時 X25519 金鑰對，與供應商公鑰做 ECDH；以 HKDF-SHA256（salt 為臨時公鑰接供應商公鑰，info 分別為 `x402-e2ee-v1 request`、`x402-e2ee-v1 response`）衍生請求與回應各一把 AES-256-GCM 金鑰（隨機 96-bit IV）。密文信封為 JSON，`Content-Type` 為 `application/x402-e2ee+json`；供應商不支援時回 415，要求加密而請求未加密時回 400。
- 附加驗證資料（AAD）為 UTF-8 的 JSON 陣列 `[1, "<macaroonId 小寫>", "<seq 十進位字串>", "<方法大寫>", "<路徑，含查詢字串>"]`（無空白；回應的 AAD 再接 `\n` 與十進位狀態碼，不是 JSON）：密文不能被搬到另一張憑證、另一個序號或另一個端點重放。
- Voucher 與 Receipt 簽的是線上傳送的內容（密文），所以轉送者改動密文或回應都會被發現。

限制：只保護內容，不隱藏後設資料（大小、時間、端點、付款人與收款人、金額）；不取代 TLS；供應商的長期私鑰外洩時，錄下的請求與對應的回應都能被解開；
目前的 Registry 只在註冊時設定公鑰，更換需要重新註冊。

## 17. 交易的送出、重送、加價與放棄（共用規則）

供應商自行結算（`sdk/provider/settle.js`）、Gateway 的結算代送（`src/workers/settlementPoster.js`）與 Gasless 代送（`src/workers/gaslessRelayer.js`）都依本節處理已簽名的交易。
規則只實作在 `Backend/sdk/common/txpool.js`（純函式的狀態機，不呼叫 RPC、不讀時鐘）；`Backend/sdk/common/txrunner.js` 收集觀察、交給狀態機決定、執行動作並寫回紀錄。
Gateway 引用這兩個 sdk 模組；sdk 不引用 `Backend/src`。

### 17.1 在途紀錄

同一個付 gas 的帳戶、同一個 nonce 的所有已簽版本保存在一筆在途紀錄：

| 欄位 | 說明 |
|---|---|
| `nonce` | 這筆交易的 nonce |
| `versions[]` | 每個已簽版本：`hash`、`raw`（原始交易）、手續費（`maxFeePerGas`、`maxPriorityFeePerGas`，或 legacy 的 `gasPrice`）、`signedAt`、`broadcasts[]`。**版本只增不刪** |
| `versions[].broadcasts[]` | 廣播結果的摘要：**每一種分類結果一筆** `{result, count, first, last, error}`（次數、第一次與最後一次的時間、最後一次的節點訊息），依最後一次出現的先後排列，最近的在最後。大小的上限是分類的種數，不隨重送次數增長。舊格式的紀錄（同一種結果可能有多筆）在下一次記錄時合併 |
| `rejections` | 連續的「其他明確拒絕」次數（節點接受或回 already known 時歸零） |
| `belowMinimum` | 「低於節點最低價格」的累計次數（告警與觀察用） |
| `capAlerted` | 已發出「已達手續費上限」告警（每筆在途紀錄只發一次） |
| `absentSince` | 第一次觀察到「nonce 未用、所有版本都不在交易池」的時間（規則 4 的第一次檢查） |
| `nonceUsedSince` | 第一次觀察到「nonce 已用、所有版本都沒有收據」的時間（規則 5 的等待起點） |
| `settleBy` | 項目中最早的期限（Unix 秒：結算期限或授權期限）；規則 4 使用，沒有時為 null |

紀錄另有版本號（SDK store 的 `_v`；資料表的 `txRev`），用於比較後寫入（規則 6）。

**「曾被接受」**：任何一個版本的廣播結果出現過 `accepted` 或 `known`。它決定放棄與加價的條件（規則 1、4、7）。
沒有逐次廣播結果的舊資料：SDK 的舊紀錄依版本的 `status` 轉換（`accepted`→accepted、`underpriced`→replacement-underpriced、
`nonce-used`→nonce-used；`unsent` 與空白不算廣播過）；Gateway 的舊 `SettlementTx`／`RelayRequest` 列（沒有 `txState`）沒有任何結果，
第一版視為**可能已被接受**（一筆 `accepted`，`legacy: true`），所以期限之前不放棄。由舊資料推得的那一筆在之後的記錄中保留 `legacy` 標記。

**沒有 `settleBy` 的舊格式紀錄**：新紀錄建立時一定帶 `settleBy`，所以沒有 `settleBy`（且尚未處理過）的紀錄是舊格式；舊格式的「被接受」紀錄可能沒有 `legacy` 標記，不能靠標記辨認。
曾被接受、又沒有期限的紀錄永遠不會被放棄（規則 4），這個付 gas 的帳戶就不再送新批次，Gateway 的所有結算都會停住。所以讀到舊紀錄時先補上期限：

- Gateway 的 `SettlementTx`：所含項目（`SettlementTxItem` 對應的 ticket）的 `settleDeadline` 取最早的；`RelayRequest` 以授權的 `validBefore`。
- SDK：紀錄所含**每一張**憑證的 `expiresAt` + `SETTLEMENT_GRACE` + `SELF_SETTLE_WINDOW` 取最早的。`expiresAt` 先看這次呼叫的證據，找不到再由 `expiresAtOf`（provider 從 session store 讀取）補上；`SETTLEMENT_GRACE` 與 `SELF_SETTLE_WINDOW` 讀自 Vault，讀不到時這一輪不改。
  只要有一張查不到就不補：用查得到的算出來可能偏晚，而且一經保存就不再重算。
- 補不上時：移除所有「被接受」的廣播紀錄（不只是有 `legacy` 標記的），視為**從未被接受**，讓「連續被拒 N 次」的規則可以生效，並告警（Gateway：`legacy in-flight tx has no settlement deadline`；SDK：`legacy_inflight_without_deadline`）。
  放棄仍要先確認沒有任何版本在池中；就算判斷錯誤，新批次中已結算的項目也只會被合約以 `ALREADY_SETTLED` 拒絕，不會重複付款。
- 寫入衝突後重新讀到的紀錄也經過同樣的處理。
- 每筆舊紀錄只處理一次：處理後標記 `legacyChecked`，隨下一次寫回保存。補不上期限時移除「被接受」的紀錄只做一次，之後記錄的「被接受」照常採用
  （若每次讀取都再移除一次，這筆就永遠不加價、在池中也不會被放棄，結算又會停住），也不會每一輪都重新查詢項目、重複告警。補得上期限時，第一次寫回後紀錄就帶有 `settleBy`，之後不再推算。

**一輪**＝收集一次觀察 → 狀態機決定 → 執行動作（可能接連幾個，例如先重送、再依結果加價）→ 寫回紀錄。觀察的順序固定：
nonce（`getTransactionCount(from, "latest")`）→ 各版本的收據（同時查詢）→（狀態機要求時）鏈上時間、各版本是否在交易池
（`eth_getTransactionByHash` 不是 null）、目前的手續費行情。先讀 nonce 再查收據：若 nonce 是被我們自己的某個版本用掉的，查收據時它一定已經上鏈。
鏈上時間只在期限的放棄條件需要時讀；已到手續費上限（不論行情都建立不了新版本）時不讀行情。

簽名、保存或重新讀取紀錄的錯誤（逾時、磁碟 I/O；不是比較後寫入的衝突）不拋出：計入 `ioErrors`，這一輪以等待結束，下一輪重試。
已保存的版本不因此遺失；沒保存成功的新版本不廣播。

### 17.2 規則

1. **加價的基準是簽過的手續費最高的版本**（不論它是否被節點拒絕）。下一個版本的 maxFee 與 tip 都必須 ≥ 基準 ×（1 + bump%）（bump% 至少 10：Gateway 的設定低於 10 時拒絕啟動，SDK 靜默拉到 10），也 ≥ 目前行情，
   再截到上限（第一版的 `maxFeeMultiplier` 倍）。截到上限後 maxFee 或 tip 達不到基準的 +10%（節點替換交易的最低要求）時不建立新版本，
   並對這筆在途紀錄發出一次「已達手續費上限」告警（`fee_cap_reached`）。新版本一律先保存再廣播。
   **只在手續費可能是原因時加價**：有版本曾被接受（在交易池卻沒上鏈），或出現過「低於節點最低價格」，或出現過「替換交易出價過低」。
   最後一種代表池中有另一筆同 nonce、手續費不低於我們的交易佔住（例如節點回了落後的 pending nonce，或共用金鑰的另一筆交易）：
   不加價就永遠取代不了它，只能拖到期限。只得到餘額不足、可重試（沒有送達）或其他明確拒絕時不加價——補足餘額後上鏈的仍是原本的手續費，
   不會因為等待期間的計時而推到上限。
2. **每一輪重送手續費最高的版本**（同一個版本兩次廣播至少間隔 `rebroadcastMs`，避免公開 RPC 限流）。節點回 `replacement transaction underpriced`
   是正常的（池中已有同一個 nonce、手續費不低於它的交易），不標記、不排除；任何版本都不會被永久排除。
3. **節點回應的分類只在 `txpool.js`**（17.3）。「替換價格不足」與「低於節點最低價格」是兩條不同的規則。
4. **放棄**只有在以下全部成立時才可以：
   - nonce 沒有被用掉：`getTransactionCount(latest) ≤ nonce`，而且這一輪所有版本的收據都查得到（收據查詢有錯誤時，nonce 可能讀自落後的節點）；
   - 沒有任何版本在交易池：相隔至少 `absentRecheckMs` 的兩次檢查，所有版本的 `eth_getTransactionByHash` 都是 null；
     這一輪已經廣播過時不判定、也不記下第一次檢查的時間——交易池是在廣播之前觀察的；
   - **從未被接受**（所有廣播都被拒或沒有送達）：連續的明確拒絕達到 `maxRejections` 次，或項目中最早的期限只剩 `abandonMarginSeconds` 以內；
     **曾被接受**：項目中最早的期限已過（`chainNow > settleBy`）。被接受過的版本可能仍在別的節點的交易池、之後上鏈，所以期限之前
     不因拒絕次數或期限已近放棄，照常重送與加價；期限過後最早的項目已不可能上鏈，才放棄，由項目的重新預檢依 §7 的 `void` 規則判定。

   放棄時清除在途紀錄並告警，項目在下一輪重新預檢。任何一個版本仍在交易池時不放棄，照常加價。
5. **被取代**（nonce 已用、所有版本都沒有收據）：第一次觀察到時只記下時間並等待；經過至少 `replacedGraceMs`、而且之後一輪再查所有版本的收據仍沒有時，
   才判定被取代。供應商 SDK、Gateway 的結算、Gasless 代送，以及代送出金在 proof 已回收時的結案分支，都用同一個判定。
6. **多個行程共用的紀錄以版本號比較後寫入（CAS）**。寫入失敗代表別的行程已更新：重新讀取、重新判定，不依舊的資料行動；新版本保存失敗時不廣播它。
7. **每一輪最多建立一個新版本**。加價的計時從「最後一個版本的建立時間」與「第一次被接受的時間」中較晚者起算，等滿 `bumpAfterMs`
   （從未被接受、只出現過低於最低價格或替換交易出價過低時，從最後一個版本的建立時間起算）；
   本輪的廣播得到「低於節點最低價格」時可以不等計時立即加價，但最後一個版本本身就是被節點拒絕的加價版本時，仍要等滿 `bumpAfterMs`。

### 17.3 節點回應的分類

Base 的公開端點（`mainnet.base.org`、`sepolia.base.org`）的節點是 reth（`web3_clientVersion` 回報
`reth/v2.5.2-7134be3/x86_64-unknown-linux-gnu/base/v1.5.0`），所以以 reth 的字串為主，同時保留 geth 系（geth、op-geth、Arbitrum nitro）與 anvil 的字串。
每個字串的原文、來源檔案與版本見 `Backend/test/fixtures/node-errors.js`（原始碼位置或 anvil 1.7.1 的實測回應），單元測試逐筆核對分類。

| 類別 | 代表字串 | 處理 |
|---|---|---|
| `accepted` | 廣播成功 | 連續拒絕次數歸零 |
| `retryable` 可重試的連線錯誤 | 連線失敗、逾時、HTTP 429、5xx（ethers 的 `NETWORK_ERROR`、`TIMEOUT`、`SERVER_ERROR`）；geth `out of capacity`、`account limit exceeded`；nitro `sequencer temporarily not available` | 下一輪重試；計入 `rpcErrors`；不計入放棄；不加價 |
| `known` 已在交易池 | reth／geth `already known`；anvil `transaction already imported` | 視為接受 |
| `nonce-used` nonce 太低 | reth／geth `nonce too low: next nonce N, tx nonce M`；anvil `nonce too low` | 以收據判定（規則 5） |
| `replacement-underpriced` 替換價格不足 | reth／geth／anvil `replacement transaction underpriced` | 正常（規則 2） |
| `below-minimum` 低於節點最低價格 | reth `transaction underpriced`、`transaction priority fee below minimum required priority fee N`、`txpool is full`；geth `transaction underpriced`（交易池已滿且這筆最便宜）、`transaction gas price below minimum: gas tip cap X, minimum needed Y`；anvil 與 nitro sequencer 送交易時的 `max fee per gas less than block base fee`（字串即 geth `core/error.go` 的 `ErrFeeCapTooLow`，reth 同字串） | 依規則 1 立即加價（受規則 7 限制）；計數並告警 |
| `insufficient-funds` 付 gas 的帳戶餘額不足 | reth `insufficient funds for gas * price + value: have B want C`；geth `insufficient funds for gas * price + value: balance B, tx cost C, overshot D`；anvil `Insufficient funds for gas * price + value` | 告警並寫明帳戶與原因；繼續重試；不計入放棄；不加價 |
| `rejected` 其他明確拒絕 | 例：reth／geth `exceeds block gas limit`；reth `tx fee (X wei) exceeds the configured cap (Y wei)`；geth `tx fee (X ether) exceeds the configured cap (Y ether)`；anvil `intrinsic gas too high -- tx.gas_limit > env.block.gas_limit` | 計入放棄（規則 4） |

- 比對順序：`replacement transaction underpriced` 先於 `transaction underpriced`（後者是前者的子字串）。
- ethers v6 會把部分節點錯誤改包成自己的代碼與訊息（`REPLACEMENT_UNDERPRICED`、`NONCE_EXPIRED`、`INSUFFICIENT_FUNDS`）；分類同時看節點的原始訊息與這些代碼。
- reth 的 `txpool is full` 涵蓋「交易池已滿、這筆被擠掉」與「同一個帳戶的交易太多」。我們每個帳戶同時只有一筆在途，所以歸為價格問題；加價無效時仍受上限與規則 7 約束。
- 無法辨認的錯誤歸為 `rejected`：它只讓放棄的條件之一成立，nonce 未用與「所有版本兩次都不在交易池」仍要同時成立。
- anvil 1.7.1 的替換規則與 geth／reth 不同：只要新版本的 maxFee **嚴格大於**池中同 nonce 的交易就接受，沒有 +10% 的要求
  （`crates/anvil/src/eth/pool/transactions.rs`）。所以「+10% 以內被拒」只能以代理注入 reth／geth 的字串驗證；anvil 的
  `replacement transaction underpriced` 在池中已有不低於它的同 nonce 交易時出現。

### 17.4 狀態機

`txpool.step(record, observation, policy) → { action, record, alerts }`。純函式：同樣的輸入得到同樣的輸出，不讀時鐘、不呼叫 RPC。

observation：`now`、`chainNow`、`nonce`（null 為未知）、找到的收據、所有收據是否都查得到、`pool`（各版本是否在交易池；需要時才有）、
`market`（手續費行情；需要時才有）、本輪廣播的結果、本輪是否已建立新版本。

依序判斷：

1. 任何版本有收據 → `close`。
2. nonce 已用、沒有收據：收據查詢有錯誤 → `wait`；第一次觀察 → 記下 `nonceUsedSince`，`wait`；等待期（`replacedGraceMs`）滿 → `replaced`。
3. nonce 未用、收據都查得到、這一輪還沒有廣播結果，且 §17.2 規則 4 的第三個條件成立（需要時先要求 `chainNow`）→ 需要 `pool`：
   任何版本在池中 → 清除 `absentSince`；全部不在 → 第一次記下 `absentSince`，已相隔 `absentRecheckMs` → `abandon`。
4. 本輪尚未廣播，且最高版本距上次廣播已滿 `rebroadcastMs` → `rebroadcast`（最高版本）。
5. 加價到期（規則 1、7）→ 已到上限時直接第一次發 `fee_cap_reached` 後 `wait`；否則需要 `market`，算得出新的手續費 → `bump`。
6. 其餘 → `wait`。

`need`：需要額外的觀察（`chainNow`、`pool`、`market`）時回傳，由執行端收集後再呼叫一次。執行端的動作只有 `close`、`replaced`、`abandon`、`rebroadcast`、`bump`、`wait`。

**圖：`txpool.step` 每一輪的判斷順序（兩張）。** 這兩張圖回答：一輪觀察之後，執行端會得到哪個動作。與上面六條依序判斷相同。`rebroadcast`、`bump` 之後，執行端帶著這次廣播的結果在同一輪內再呼叫一次 `step`（內層最多 10 次，含補充觀察 `need`），最後多半以 `wait` 結束；`wait` 才把這一輪有變動的紀錄寫回並結束這一輪，下一輪重新觀察；`close`、`replaced`、`abandon` 直接回結果。圖中的 `wait` 都是「這一輪不動作」，原因寫在下表。

**圖一：規則 1 至 3，結案、被取代與放棄。**

```mermaid
flowchart TB
    C1{"有收據？"}
    C2{"nonce 已用？"}
    C2a{"收據都查得到？"}
    C2b{"等待期已滿？"}
    C3{"放棄條件成立？"}
    C3a{"全不在池且複查？"}
    CLOSE["close：結案"]
    REPL["replaced：被取代"]
    ABANDON["abandon：放棄"]
    WAIT["wait：這一輪不動作"]
    NEXT["繼續圖二"]

    C1 -->|"是"| CLOSE
    C1 -->|"否"| C2
    C2 -->|"是"| C2a
    C2a -->|"否"| WAIT
    C2a -->|"是"| C2b
    C2b -->|"否"| WAIT
    C2b -->|"是"| REPL
    C2 -->|"否"| C3
    C3 -->|"是"| C3a
    C3 -->|"否"| NEXT
    C3a -->|"是"| ABANDON
    C3a -->|"否"| NEXT
```

**圖二：規則 4 至 6，重送與加價。** `rebroadcast`、`bump` 之後會帶著廣播結果回到圖一的起點再判斷一次（見上），圖中不畫回邊。

```mermaid
flowchart TB
    ST["承接圖一"]
    C4{"該重送了？"}
    C5{"加價到期？"}
    C5a{"已達費用上限？"}
    REB["rebroadcast：重送最高版本"]
    BUMP["bump：建立新版本"]
    WAITF["wait：發 fee_cap_reached 告警"]
    WAIT["wait：這一輪不動作"]

    ST --> C4
    C4 -->|"是"| REB
    C4 -->|"否"| C5
    C5 -->|"是"| C5a
    C5 -->|"否"| WAIT
    C5a -->|"是"| WAITF
    C5a -->|"否"| BUMP
```

| 圖中的判斷或動作 | 完整條件 |
|---|---|
| 收據都查得到 | 所有版本的收據查詢都沒有錯誤。有錯誤時 nonce 可能讀自落後的節點，這一輪不判定（`wait`，原因 receipt-unknown） |
| 等待期已滿 | 第一次觀察到 nonce 已用時只記下 `nonceUsedSince` 並 `wait`；經過至少 `replacedGraceMs` 才判定 `replaced` |
| 放棄條件成立 | nonce 已確定未用、收據都查得到、本輪還沒有廣播結果，且：從未被接受者連續被拒達 `maxRejections` 次，或最早期限只剩 `abandonMarginSeconds` 以內；曾被接受者須最早期限已過（需要時先要求 `chainNow`） |
| 全不在池且複查 | 需要 `pool` 觀察：任何版本在池中則清除 `absentSince`、不放棄；全部不在則第一次只記下 `absentSince`，已相隔 `absentRecheckMs` 才 `abandon`；有版本查不到（RPC 錯誤）則不判定。不放棄時一律繼續圖二 |
| 該重送了 | 本輪尚未廣播也尚未建立新版本，且最高版本距上次廣播已滿 `rebroadcastMs` |
| 加價到期 | 計時已滿（規則 1、7），或本輪廣播得到「低於節點最低價格」 |
| 已達費用上限 | 到上限，或新手續費算不出比最高版本高 10% 以上的值：第一次發 `fee_cap_reached` 告警後 `wait`。未達上限時需要 `market`，讀不到行情則 `wait`（原因 market-unknown） |

圖中省略：需要額外觀察（`chainNow`、交易池、手續費行情）時回傳 `need`、由執行端收集後再呼叫一次；nonce 未知時略過取代與放棄的判斷；簽名或保存失敗時以等待結束（`ioErrors`）；各呼叫端放棄之後的處理見 §17.5。

### 17.5 各呼叫端

| | 供應商 SDK | Gateway 結算代送 | Gasless 代送 |
|---|---|---|---|
| 紀錄保存處 | `pendingTx` store（SDK 的 store 以 `_v` 比較後寫入；`provider-settle.js` 為行程內記憶體） | `SettlementTx.txState`（JSON）與 `txRev` | `RelayRequest.txState` 與 `txRev` |
| 加價 | 有（`limits.bumpAfterSeconds`、`feeBumpPercent`、`maxFeeMultiplier`） | 有（`SETTLEMENT_FEE_BUMP_AFTER_MS`、`SETTLEMENT_FEE_BUMP_PERCENT`、`SETTLEMENT_MAX_FEE_MULTIPLIER`） | 無：代送交易不加價。入金與燒毀的 gas 成本由使用者簽名的手續費支付；`exact`、出金（免費名額）與委託登記／撤銷由 Gateway 負擔。gas 價格超過上限時暫停送出（§13.5） |
| 放棄後 | 項目下一輪重新預檢；這一輪不送新的批次 | 交易標為 `DROPPED`（`error` 註明原因），項目回到 `QUEUED`。送出後等待中被放棄：這一輪不再送任何批次。一輪開始時判定上一輪留下的交易被取代、或因期限而被放棄：**只有那一批的項目**這一輪不送，其他項目照常送出；因節點連續明確拒絕而被放棄（可能是送出者或節點層面的原因）時，這一輪不再送任何批次 | 依「沒有在鏈上生效」處理：嘗試次數加一、清除交易欄位，回到 `QUEUED` 或 `FAILED` |
| 上鏈但執行失敗 | 各項目依事件標記，失敗的項目下一輪重新預檢 | 交易標為 `MINED`（`error: transaction reverted`），項目回到 `QUEUED` 並告警。同一輪送出而失敗：**這一輪不再送任何批次**（原因可能是系統性的，例如 gas 估計不足）；上一輪留下的交易在本輪開頭被判為失敗：只有那一批的項目這一輪不送，其他項目照常送出。規則見 `src/workers/revertTracker.js`：同一張憑證在 `SETTLEMENT_REVERT_WINDOW_MS`（3 小時）內第二次出現在失敗的批次中即可疑（以時間判定，Exit 的緊急結算不打斷計數）；可疑的憑證與其他憑證分開，正常批次送完後一批一批以上次的一半大小送出，任何一批失敗就停；已可疑或曾被暫停過的憑證單獨送出仍失敗時，暫停自動重送 `SETTLEMENT_REVERT_HOLD_MS`（2 小時，每次加倍、最多 8 倍）並告警，批次本來就只有 1 筆的第一次失敗不暫停；曾被暫停過的期滿後仍單獨送出，不回到一般批次。每筆交易的批次大小分開記錄；另有交易仍在途時也會記錄這次失敗。已不在佇列的憑證不再追蹤。狀態只存在行程內 | 依收據判定（`gasSpent`） |
| 簽名或保存失敗 | 結果帶 `ioErrors`、`ioError`；`autoSettle` 告警 `self-settle: io_errors`（每個行程每 5 分鐘最多一次） | 告警 `could not sign or save the in-flight tx`（附原因；依類別節流） | 告警 `could not sign or save the relay transaction record`（同左） |
| 被取代後 | 項目下一輪重新預檢 | `DROPPED`，項目回到 `QUEUED` | 清除交易欄位、回到 `QUEUED`；出金的 proof 已回收時以 `EXPIRED` 結案並退回免費名額 |
| 其他參數 | `limits.maxRejections`、`abandonMarginSeconds`、`replacedGraceMs`、`absentRecheckMs`、`rebroadcastMs` | `SETTLEMENT_MAX_REJECTIONS`、`SETTLEMENT_ABANDON_MARGIN_SECONDS`、`SETTLEMENT_REPLACED_GRACE_MS`、`SETTLEMENT_ABSENT_RECHECK_MS`、`SETTLEMENT_REBROADCAST_MS` | `GASLESS_MAX_REJECTIONS`、`GASLESS_ABANDON_MARGIN_SECONDS`、`GASLESS_REPLACED_GRACE_MS`、`GASLESS_ABSENT_RECHECK_MS`、`GASLESS_REBROADCAST_MS` |

不論哪一種結果，資金都只依鏈上判定：結算以 `macaroonId` 去重（`ALREADY_SETTLED`），代送的授權與出金 nonce 在鏈上只能使用一次。
放棄或被取代的版本即使之後在別的節點上鏈，也只會讓重送的項目被略過，不會重複扣款或入帳。


### 17.6 各類操作遇到結果未知或鏈重組時的處理

§17.1～§17.5 只講「已簽名交易」的重送與放棄；Gateway 其他需要讀鏈的操作（入帳、回收出金額度、跨鏈、`exact`）各自有「未知」與「重組」的處理，散在 §7、§9、§10、§12、§13、§18。審查或營運時要回答的是「這一類操作在 RPC 出錯、交易結果不明、區塊被重組時，狀態停在哪裡、誰在什麼條件下才下結論」，下表一次列出。共同原則：**資金效果只依鏈上事件或鏈上狀態判定；結果未知時不改狀態，下一輪重讀；「讀不到」不等於「沒有」、也不等於「失敗」。**

**圖：交易送出後結果不明時的判斷順序（簡化自 §17.4）。** 這張圖回答「廣播之後不知道有沒有上鏈，下一輪怎麼辦」；放棄的完整條件與各參數見 §17.2 規則 4。Gasless 代送只重送、不加價（§17.5）。

```mermaid
flowchart TB
    A["廣播後結果不明"] --> B{"有收據？"}
    B -->|"有"| C["結案，依收據與事件"]
    B -->|"沒有"| D{"nonce 已用？"}
    D -->|"已用"| E["等待期滿再查收據"]
    E --> F["仍無收據才算被取代"]
    D -->|"未用"| G["重送（結算與 SDK 可加價）"]
    G --> H["符合放棄規則才放棄"]
    D -->|"讀不到"| I["不判定，下一輪再試"]
```

**表一：未知時的狀態與成敗的判定**

| 操作 | 未知時的狀態 | 判定成功 | 判定失敗或放棄 |
|---|---|---|---|
| 鏈上事件入帳（Indexer） | RPC 讀不到、`safe` 區塊標籤不支援、區塊回傳 null：這一輪停在原地，`scannedBlock` 不前進；進度列帶錯誤，`/meta` 不回報 `synced`，簽發與出金停止 | 事件所在區塊已到 finality（預設 `safe`），且在同一個 PG 交易內套用並寫入事件紀錄 | 事件處理暫時性失敗嘗試 5 次仍失敗即記為死信（計數在行程內，重啟歸零）、永久性失敗立即記為死信；死信不阻擋後續事件，但 `appliedBlock` 停在它之前，涉及的帳戶（無法解碼者為全部帳戶）停止簽發與出金（§10） |
| 結算代送（`settlementPoster`、`expiryCron`） | 廣播後任何錯誤都保持 `SENDING`；項目維持 `SENDING`，不解除、不改帳本；有未判明的交易時不送新批次 | 任一版本有收據即 `MINED`；項目是否入帳只看 Indexer 套用的 `SettlementItemApplied` | 被取代（nonce 已用，寬限 30 秒後再查仍無收據）或放棄（§17.2 規則 4）→ `DROPPED`，項目回 `QUEUED`；上鏈但 revert 或逐筆被拒 → 項目回 `QUEUED` 並記原因。過 `settleDeadline`（以 finality 區塊時間）且該區塊上鏈上無紀錄：`LOCKED` → `EXPIRED`（全額釋放）、已回報者 → `VOID`（反向沖銷，供應商承擔，§7）；鏈上狀態讀不到時本輪不做 |
| 出金 proof 回收（`reclaimCron`） | finality 區塊標頭或 `isNonceUsed` 讀不到：本輪不回收，下一輪再試 | nonce 已在鏈上使用：Indexer 依 `UserWithdrawn`／`ProviderWithdrawn` 銷帳 | 同時成立才回收（`WITHDRAW_PENDING` 退回可用餘額，唯一 `opKey`）：finality 區塊時間減 300 秒已晚於 `deadline`，且在**同一個 finality 區塊**查到 nonce 未使用 |
| Gasless 代送（入金、跨鏈燒毀、出金、委託登記與撤銷） | 每輪先讀鏈上「是否已使用」（`authorizationState` 或 `isNonceUsed`，與同一輪取得的區塊高度一致）：讀不到就不改狀態；廣播結果不明時停在 `SENT` 並帶交易雜湊，之後只原樣重播同一筆已簽交易 | 收據有 1 個確認 → `CONFIRMED`（`finalized = false`）；在 finality 區塊再核對收據 → `finalized` | 模擬或執行 revert 且鏈上確認授權未使用 → 退回 `QUEUED`，連續 3 次 → `FAILED`；期限已過仍未使用 → `EXPIRED`；授權已被使用但沒有對應事件 → 隔 30 秒再確認 → `CANCELLED` |
| 跨鏈墊付與 `settle`（`solverBot`、`cctpRelayer`） | `fulfillIntent` 結果不明：不改狀態，下一輪讀鏈上 intent 狀態（`FRONTED` 補記、`NONE` 才再送）；`settle` 結果不明：以 CCTP `usedNonces` 判斷；Circle 證明服務不可用：不改狀態 | 收據（1 個確認）先記為已墊付或已完成；Indexer 依 finality 掃過該區塊後，以鏡像的 Solver 事件核對（`frontFinal`、`settleFinal`）。帳本只看 Vault 的 `Deposit` 事件 | `settle` 連續無法送出：每 3 次丟棄保存的證明、請 Circle 重新出具，第 10 次告警。訊息已被他人接收：等 Indexer 鏡像事件結案，超過 30 分鐘仍沒有鏡像才改以鏈上 intent 狀態判斷 |
| `exact` 代送（`/x402/settle`） | 等待最多 20 秒（`X402_EXACT_SETTLE_WAIT_MS`），逾時回 `settlement_pending`（已廣播）或 `settlement_queued`（未廣播），請求仍在佇列；鏈上讀取失敗一律回 `chain_unavailable`，不當成通過 | 請求為 `CONFIRMED`（**1 個確認**）就回 `success`，不等 finality | `settlement_failed`、`authorization_expired`、`authorization_cancelled`；同一份授權之後的 `settle` 一律回 `duplicate_settlement` |

**表二：重組時怎麼回退，與永遠不做的事**

| 操作 | 重組時 | 永遠不做 |
|---|---|---|
| 鏈上事件入帳（Indexer） | 每輪比對已保存的區塊 hash（保留 256 個）；不符則回溯到共同祖先，在同一個 PG 交易內依 `opKey` 產生反向分錄並還原鏡像資料，事件記為 `REVERTED`，`scannedBlock` 回到祖先。同一事件重新出現時以遞增的世代重新套用。回傳 null 的區塊視為「不知道」，不撤銷任何事件 | 不把 `safe` 降級為 `latest`（RPC 不支援時報錯；生產環境拒絕 `latest`）；不把讀不到區塊當作重組；重組深度超過保存範圍時停止並要求人工處理，不猜測；不讓死信把 `appliedBlock` 推過去 |
| 結算代送 | 交易的收據在重組後消失時，項目停在 `SENDING`；超過 `SETTLEMENT_STUCK_SWEEP_MS`（預設 2 分鐘）且沒有在途交易、鏈上確認無結算紀錄者，由 `sweepStuck` 放回 `QUEUED` 重送。Indexer 已套用的 `POSTED` 若被重組撤銷，帳本與憑證狀態一併還原 | 不把結果未知當失敗；不依本機時鐘判定期限（用 finality 區塊時間）；重送不會重複扣款（鏈上以 `macaroonId` 去重，`ALREADY_SETTLED`） |
| 出金 proof 回收 | 使用判定都在 finality 區塊上；Indexer 的出金銷帳若被重組撤銷，銷帳分錄與出金紀錄一併還原為待用 | 不把查詢失敗當作「未使用」而退款；回收後 proof 仍被使用時，Indexer 直接從可用餘額扣除並告警 `withdrawal_without_pending_proof`，不會讓同一筆錢留在兩處 |
| Gasless 代送 | `CONFIRMED` 之後在 finality 區塊再核對：收據仍在 → `finalized`；收據不見且授權仍未使用 → 退回 `QUEUED`，以同一份授權重送（使用者不需重簽）並告警 | 「是否已使用」未知時不建立新交易；不加價；結案時仍有已廣播而未判明的交易，不退還免費代送的名額 |
| 跨鏈墊付與 `settle` | 目標鏈：鏡像不存在且鏈上也查不到 → 退回前一個狀態（已墊付 → `DETECTED`；已完成 → `FRONTED` 或 `DETECTED`）並告警，由 bot 重新墊付或轉送者重新 `settle`。來源鏈：燒毀不在主鏈 → `REORGED`，不墊付；交易重新被納入後恢復為 `DETECTED` | 同一個 `intentId` 不墊付第二次（合約去重）；`usedNonces` 或 intent 狀態未知時不送交易；不以單次鏈上讀取推斷「訊息被他人接收」的結果（等鏡像）。已知缺口：結果不明後由鏈上狀態補記的墊付沒有區塊高度，不經最終性核對（§12.8） |
| `exact` 代送 | 與 Gasless 代送相同：`CONFIRMED` 後在 finality 區塊再核對，收據不見且授權未使用則退回 `QUEUED` 重送同一份授權。**注意**：`/x402/settle` 在 1 個確認時已回報 `success`，資源伺服器可能已交付服務；若之後交易被重組掉，重送可能因付款人餘額不足、已轉走資金或在代幣合約上取消授權而失敗，款項不一定付出（`exact` 沒有 Vault 與爭議保障，§18.2） | 同一份授權只回報一次結果（唯一鍵 `(chainId, kind, account, authNonce)`）；鏈上讀取失敗不當成通過 |

## 18. x402 互通

本專案採用 x402 v2 的傳輸格式與 facilitator 介面（`/x402/supported`、`/x402/verify`、`/x402/settle`），依 `paymentRequirements.scheme` 分流，支援兩個 scheme：

| scheme | 款項路徑 | 說明 |
|--------|----------|------|
| `settle402-batch`（本專案自訂；舊名 `batch-settlement` 在過渡期仍接受讀取） | Vault 帳戶加鏈下圈存，之後逐筆結算上鏈（§3～§9） | §18.1 |
| `exact`（x402 標準，`assetTransferMethod = eip3009`） | 付款人錢包直接轉給 `payTo`，不經過 Vault；Gateway 的代送者付 gas | §18.2；標準本身見 coinbase/x402 的 `specs/schemes/exact/scheme_exact_evm.md` |

scheme 名稱不在任何簽名內（合約與 EIP-712 都沒有它），改名不影響簽名與鏈上狀態；新簽發的憑證一律用新名。

**付款握手一覽。** 兩個 scheme 的 HTTP 外形相同（先拿 402、再帶 `PAYMENT-SIGNATURE` 重送），差別在代理端怎麼取得支付憑證、供應商怎麼驗證、款項何時移轉。下面兩張圖各畫一個 scheme，圖後的表比較兩者。細節見 §18.1、§18.2；會話協議的標頭見 §15。

**圖：`settle402-batch` 的付款握手。** 回答「代理端第一次付款要經過哪些步驟、供應商要不要問 Gateway」。代理端是 `sdk/agent` 或代理服務；供應商中介層是 `sdk/provider`。

```mermaid
sequenceDiagram
    autonumber
    participant A as 代理端
    participant P as 供應商中介層
    participant G as Gateway
    participant V as Vault
    A->>P: 請求（沒有付款）
    P-->>A: 402 與 PAYMENT-REQUIRED
    A->>G: prepare（取得要簽的授權）
    G-->>A: 授權內容（含 macaroonId）
    A->>G: issue（附使用者簽名）
    G-->>A: 憑證（含圈存附署）
    A->>P: 帶憑證重送請求
    P->>V: 讀鏈：附署者有效？已結算？
    V-->>P: 結果
    P-->>A: 200 與內容、票根
    Note over P: 憑證快到期才回報
    P->>G: 回報用量（供應商簽名）
    G-->>P: 證據包（含結算附署）
    G->>V: 每小時批次 postSettlement
```

- 1～2：代理端先不帶內容探測，取得 402 的付款條件（`PAYMENT-REQUIRED` 標頭，base64 的 JSON，`accepts[]`）。同一個 402 若同時列了 `exact`，代理端優先選 `settle402-batch`；只有 `exact` 時，只在代理端政策開啟 `exact` 才改走 §18.2。
- 3～6：代理端在餘額夠用後才呼叫 `prepare`；它不盲簽，會以自己的要求核對 Gateway 回傳的授權（使用者、供應商、`maxCap`、鏈、期限）才簽 `LockAuthorization`，再 `issue`；Gateway 在帳本圈存並附署（§8.1）。代理端接著在本機產生會話金鑰，並請使用者（或委派金鑰）簽 `SessionKey`（§15）。這四步每張憑證只做一次。
- 7：重送帶三個標頭：`PAYMENT-SIGNATURE`（`PaymentPayload`，x402 標準）、`X402-SESSION`、`X402-VOUCHER`（本專案的會話協議，不屬於 x402 標準）。`PaymentPayload.accepted` 已換成供應商 402 的那一項。
- 8～9：供應商離線驗兩個簽名與期限，再自己讀鏈確認附署者有效、憑證尚未結算；這一段不問 Gateway。同一張憑證的後續呼叫不再重跑 3～9 的驗證，只驗 `Voucher`。
- 10：回應帶 `X402-RECEIPT` 與 `PAYMENT-RESPONSE`；此時 `transaction` 是空字串，款項要等結算上鏈才移轉。
- 11～13：憑證到期前 60 秒、額度用盡，或（有設定時）閒置過久，供應商關閉會話並回報；Gateway 在 `E + 15 分鐘` 前接受回報（§3）。批次結算失敗或 Gateway 不配合時，供應商以保存的證據在結算寬限期後自行送鏈（§9）。

**圖：`exact` 的付款握手。** 回答「付款人不經 Gateway、款項直接轉給收款方時，供應商何時才交付內容」。圖中的 Gateway 是 facilitator，供應商中介層的 `exact.facilitatorUrl` 也可以指向第三方的 facilitator。

```mermaid
sequenceDiagram
    autonumber
    participant A as 代理端
    participant P as 供應商中介層
    participant G as Gateway
    participant U as USDC
    A->>P: 請求（沒有付款）
    P-->>A: 402 與 PAYMENT-REQUIRED
    Note over A: 自己簽 EIP-3009 授權
    A->>P: 帶授權重送請求
    P->>G: verify（只讀驗證）
    G-->>P: isValid
    Note over P: 執行服務並緩衝回應
    P->>G: settle（服務成功後）
    G->>U: 代送者送出轉帳
    U-->>G: 交易確認
    G-->>P: success 與 transaction
    P-->>A: 200 與內容
```

- 3：代理端用 USDC 的 EIP-3009 `TransferWithAuthorization` 簽名（圖中的備註，不佔編號），再帶授權重送；不呼叫 Gateway（只讀鏈取得 USDC 的 domain）。金額、收款方、期限與 nonce 都在簽名內。
- 3 的重送標頭只有 `PAYMENT-SIGNATURE`；沒有會話、`Voucher`、票根。
- 4～5：`verify` 通過才執行服務；中介層把回應緩衝起來。
- 6～9：服務回 2xx／3xx 才呼叫 `settle`；Gateway 的代送者呼叫 `USDC.transferWithAuthorization`（付 gas），款項直接轉給 `payTo`；9 是 Gateway 回報 `success`。
- 10：`settle` 成功才把回應送給代理端，否則回 402、不交付內容。
- `settle` 逾時回 `settlement_pending`／`settlement_queued`：代理端拿不到內容；一份授權只換一次交付，要再付就簽新的授權（§18.2）。

**表：兩種 scheme 對供應商與付款人的差異。**

| 項目 | `settle402-batch` | `exact` |
|---|---|---|
| 付款人事前要做 | 把 USDC 入金到 Vault | 錢包有 USDC 即可 |
| 付款人簽什麼 | `LockAuthorization`（domain A）與 `SessionKey`；每次呼叫另由會話金鑰簽 `Voucher` | 一份 `TransferWithAuthorization`（USDC 的 domain） |
| 付款人要連 Gateway 嗎 | 要：`prepare` 與 `issue` | 不要 |
| 供應商怎麼驗證 | 離線驗簽，加上讀 Vault | 呼叫 facilitator 的 `verify` |
| 供應商要做什麼 | 簽票根、共用持久 store、回報用量、保存證據、常駐自行結算 | 沒有會話、票根與 store；服務成功後呼叫 `settle` |
| 款項何時移轉 | 結算上鏈時（Gateway 每小時批次，或供應商自行送鏈） | `settle` 時直接轉給 `payTo` |
| 一份憑證涵蓋 | 多次呼叫 | 一份授權只換一次交付 |
| Exit、爭議與質押保障 | 有（§3、§6） | 沒有 |

### 18.1 Scheme `settle402-batch`

本節依 x402 官方的 scheme 範本（Summary、Use Cases、Appendix）編排。

**Summary**：`settle402-batch` 是「預存資金、鏈下圈存、批次結算」的付款方式：

1. 付款人先把 USDC 存入鏈上的 Vault（入金）。
2. 付款人簽一份 `LockAuthorization`（EIP-712；圈存上限 `maxCap`、收款的供應商、有效期），Gateway 在 PostgreSQL 帳本圈存這筆額度後，對同一個 digest 附署（`gatewayAttestation`）。兩個簽名組成 x402 v2 的 `PaymentPayload`。
3. 供應商（資源伺服器）**不經 Gateway 驗證**：在本機還原付款人簽名（離線），再讀鏈確認附署者在 Vault 的有效集合內（`Vault.isValidAttestationSigner`）、這張憑證尚未在鏈上結算，然後提供服務。同一張憑證可以涵蓋多次呼叫（搭配會話協議時，每次呼叫另有 Voucher 與 Receipt，§15）。
4. 供應商回報實際用量（`UsageReport`，同一張憑證只能簽一個金額），Gateway 每小時以有界批次把逐筆結算送上 Vault（以 `macaroonId` 去重）；Gateway 不配合時，供應商在階段二可用保存的證據自行送鏈。未用完的圈存在結算期限後釋放。

與 `exact` 不同，`settle402-batch` 的 `/settle` 不是轉帳，而是「圈存並附署」；價值在之後的批次結算上鏈時移轉。因此 `/settle` 回應的 `transaction` 恆為空字串、不回 `amount`。

信任前提（與 `exact` 不同的地方）：圈存在鏈下，供應商信任 Gateway 的附署代表額度已保留；鏈上結算遇付款人餘額不足時該筆會被跳過。
退路是付款人的 Exit 與供應商的自行結算；爭議由 Dispute 合約處理（仲裁者是 Dispute 的 owner）。

**Use Cases**：高頻、小額的 API 呼叫（例如 AI 推論）：一次圈存涵蓋多次呼叫，每次呼叫不需要鏈上交易；需要結算擔保與爭議途徑的服務：供應商有鏈上質押，付款人可對已結算的款項提出爭議；
付款人沒有原生代幣：入金可以用 Gasless（簽名授權，§13），圈存與呼叫只需要簽名。不適合：一次性的單筆付款給沒有登記在 Registry 的服務（用 `exact`）。

**A. PaymentRequirements**（402 的 `accepts[]` 項目；供應商中介層 `sdk/provider` 產生）：

| 欄位 | 值 |
|------|----|
| `scheme` | `settle402-batch`（過渡期內舊名 `batch-settlement` 也接受讀取） |
| `network` | `eip155:<chainId>`（目前的測試網為 `eip155:84532`） |
| `asset` | 該部署 Vault 的 USDC 位址 |
| `payTo` | 供應商在 Registry 登記的地址 |
| `amount` | 這次請求的價格（USDC 最小單位）。圈存上限必須 ≥ 它 |
| `maxTimeoutSeconds` | 供應商中介層預設 600 |
| `extra.vault` | Vault 位址（EIP-712 domain 的 `verifyingContract`） |
| `extra.commitmentModel` | `capital-backed` |
| `extra.pricePerCall` | 單次價格（與 `amount` 相同） |
| `extra.suggestedCommitment` | 建議的圈存額（單次價格 × 建議的呼叫次數，預設 10） |
| `extra.session` | `{ required }`：是否要求會話協議（§15） |
| `extra.delegatedSigners` | 選用，`true` 表示這個供應商接受**委派簽名**的憑證（支出委託，§18.3）。沒有宣告就是不接受：代理不會對它使用委託憑證 |
| `extra.e2ee` | `{ alg: "X25519-HKDF-SHA256-AES-256-GCM", publicKey, required }`，沒有設定 E2EE 金鑰時為 `null`（僅供參考；以 Registry 登記的公鑰為準，§16） |
| `extra.gateway` | Gateway 的 API URL（含 `/v1`）；供應商沒有設定時為 `null` |

**B. PaymentPayload**：

```json
{
  "x402Version": 2,
  "resource": { "url": "...", "description": "...", "mimeType": "application/json" },
  "accepted": { "scheme": "settle402-batch", "...": "客戶端選中的那一項 PaymentRequirements" },
  "payload": {
    "authorization": { "user": "0x…", "provider": "0x…", "macaroonId": "0x…(bytes32)", "maxCap": "…", "chainId": "…", "expiresAt": "…", "nonce": "…" },
    "signature": "0x…(付款人對 LockAuthorization 的 EIP-712 簽名)",
    "gatewayAttestation": "0x…(Gateway 附署者對同一個 digest 的簽名)"
  }
}
```

EIP-712 domain：`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`；型別 `LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)`。
`accepted` 不在任何簽名內：Gateway 簽發時填圈存上限（`amount = maxCap`、`maxTimeoutSeconds = 600`、`extra = { vault, commitmentModel }`），客戶端（`sdk/agent`）以供應商 402 的那一項取代。

**C. 驗證規則**（資源伺服器；下列 1 至 4 與第 5 點的簽名還原是離線的純函式 `sdk/common/credential.js` 的 `verifyPaymentPayload`，第 5 點的附署者有效性與結算狀態要讀鏈，由 `checkOnChain` 執行；實際執行順序與原因字串見附錄 B.2）：

1. `x402Version == 2`；`accepted.scheme` 是 `settle402-batch`（或舊名）；`accepted.network == eip155:<chainId>`；`payload` 含 `authorization`、`signature`、`gatewayAttestation`。
2. `authorization.chainId` 與 `provider` 是自己；`accepted.payTo == authorization.provider`。
3. `accepted.payTo`、`accepted.amount` 必須存在（缺漏為 `malformed_payload`），`0 < accepted.amount ≤ maxCap`；驗證端設定了資產時（供應商中介層一律設定）`accepted.asset` 必須存在且是 USDC；`accepted.extra.vault` 可省略，提供時必須是自己信任的 Vault。
4. `expiresAt > now`；`maxCap ≥` 這次請求的價格；供應商另應要求 `expiresAt ≤ now + 3600 秒 + 300 秒時鐘誤差`（`ttl_too_long`；SDK 中介層預設開啟）：期限更長的憑證，結算期限可能晚於付款帳戶 Exit 的 `claimableAt`，Exit 挑戰保護不到它（§3）。這項檢查是 Exit 保護成立的前提，不只是預設值。
5. 還原 `signature` 必須是 `authorization.user`（**預設**；供應商宣告 `delegatedSigners` 之後，也可以是已登記的委派金鑰，見 §18.3）；還原 `gatewayAttestation` 得到附署者，讀鏈確認 `Vault.isValidAttestationSigner(附署者)`，且 `Vault.isSettled(macaroonId) == false`。
   讀不到鏈上狀態時不接單（503），不當成通過。不信任 Gateway 的供應商應另讀 `ExitManager.getExit` 確認付款帳戶沒有進行中的 Exit（§15；SDK 中是選填設定）。

驗證結果的 `payer` 一律是 `authorization.user`（被扣款的帳戶），另有 `signer`（還原出的簽名者；擁有者本人簽時與 `payer` 相同）與 `delegated`。

**D. Facilitator 端點**（Gateway，`Backend/src/api/routes/index.js` 的 `/x402/*`）：

- `GET /x402/supported`：`kinds` 含 `{ x402Version: 2, scheme: "settle402-batch", network, extra: { vault, asset, commitmentModel } }`（`exact` 啟用時另有 `{ x402Version: 2, scheme: "exact", network }`）；
  `signers[network]` 含 Gateway 的附署者地址（`exact` 啟用時另含代送者地址）。
- `POST /x402/verify`：只讀。以請求中的 `paymentRequirements` 為準（不採信 payload 自述的 `accepted`）。檢查：`x402Version`、scheme、網路、`payTo`、`asset`、`amount` 格式；簽名者與 `authorization.user`；`chainId`、收款方（`recipient_mismatch`）、圈存涵蓋價格（`insufficient_amount`）、
  未過期（`expired`）、TTL 不超過 `MACAROON_MAX_TTL`（`ttl_too_long`）；供應商是有效供應商（`provider_inactive`）。已附署的憑證另驗：附署者是 Gateway 的附署者或 Vault 的有效附署者、帳本中仍為 `LOCKED` 且簽名相同（`credential_not_active`），
  回傳 `extra.commitmentId`；委派簽名的憑證另驗委託與撤銷（`mandate_revoked`、`mandate_invalid`），回傳的 `payer` 是 `authorization.user`，另加 `signer` 欄位（§18.3）。尚未簽發者（由 `/settle` 圈存）：ID 不得已存在（`duplicate_commitment`），且餘額須足夠（`insufficient_funds`，非鎖定檢查，最終以 `settle` 為準）。
  原因碼與供應商 SDK 不同：簽名者不符回 `invalid_signature`（SDK 為 `invalid_user_signature`）、`chainId` 不符回 `unsupported_network`（SDK 為 `wrong_chain`）、
  委派簽名但沒有 `gatewayAttestation` 回 `invalid_signature`、讀不到鏈上委託撤銷狀態回 `chain_unavailable`；委託憑證驗證通過時 `extra` 另含 `mandateHash`。完整對照見附錄 C.4。
- `POST /x402/settle`：對尚未簽發的 `LockAuthorization` 圈存並附署（冪等：已附署的憑證再次 `settle` 回傳同一結果）；委託憑證不由這裡簽發；回應 `{ success, transaction: "", network, payer, extensions: { commitmentId, lockedAmount, gatewayAttestation, paymentPayload, settleDeadline } }`；
  失敗時 `errorReason` 為簽發錯誤的小寫代碼。

**E. 與官方 `batch-settlement` 的差異**：官方 x402 的 `batch-settlement` EVM 綁定是逐通道的單向支付通道；本 scheme 是 Vault 單一帳戶加鏈下圈存，兩者的 payload、驗證與結算都不同、無法互通。
本專案原本也用 `batch-settlement` 這個名字，改名以避免泛用工具以官方語意解讀本專案的 payload；欄位語意照 x402 v2。

**F. 參考實作**：資源伺服器 `Backend/sdk/provider`（Express 相容中介層；同時可宣告 `exact`）；客戶端 `Backend/sdk/agent`；Facilitator 為 `Backend/src/api/routes/index.js` 的 `/x402/*` 與 `Backend/src/core/credential.js`。

### 18.2 Scheme `exact`

Gateway 的 `exact` facilitator（`Backend/src/x402/exact.js`；`X402_EXACT_ENABLED=true` 時才提供）驗證付款人對 USDC 的 EIP-3009 `TransferWithAuthorization`，由 Gateway 的代送者送出 `transferWithAuthorization` 並付 gas，款項直接從付款人轉給收款方（`payTo`），不經過 Vault。

信任與範圍：

- 代送者（`GASLESS_RELAYER_KEY`，未設定時為 `SETTLEMENT_POSTER_KEY`）沒有任何 Vault 角色（`ROLE_PAYMENT_GATEWAY` 不授予）。代送者只收部署鏈的 USDC。
- 收款方、金額、期限與 nonce 都在付款人的簽名內，代送者不能更改。同一份授權在鏈上只能使用一次（EIP-3009 nonce），Gateway 以 `(chainId, kind, account, authNonce)` 唯一鍵保證只建立一筆代送（`RelayRequest.kind = EXACT`）。
- `exact` 不寫 Vault 帳本，款項直接轉給收款方，**沒有 Exit 與爭議保障**；與 `settle402-batch` 的資金完全分開。
- 只支援 EOA 簽名與部署鏈的 USDC；只支援 `assetTransferMethod = eip3009`（`permit2`、`erc7710` 不支援）。
- **`success` 只代表 1 個確認，不代表 finality**：`settle` 在交易有 1 個確認後就回 `success`（`CONFIRMED`），資源伺服器因此可能已交付服務。之後若該交易被重組掉，`gaslessRelayer` 的 `verifyFinality` 會以同一份授權重送；重送可能失敗（付款人已把資金轉走、餘額不足，或在 USDC 上取消了授權），這時供應商已交付但款項不一定付出，`exact` 沒有 Vault 與爭議保障可以追回（§17.6）。
- Gateway 不收手續費，gas 由 Gateway 負擔，所以以單筆金額上下限（預設 0.001～100 USDC）、付款人與 IP 的限流、付款人的排隊上限（`GASLESS_MAX_PENDING_PER_ACCOUNT`）、每個 UTC 日的全體筆數預算（預設 2000，`RelayBudget`）與 gas 價格上限限制濫用。

供應商端的付款條件（402 的 `accepts[]` 項目）：`{ scheme: "exact", network, asset: USDC, payTo, amount, maxTimeoutSeconds（預設 300）, extra: { name, version } }`，其中 `name`、`version` 是 USDC 的 EIP-712 domain（供應商中介層讀鏈並以 `DOMAIN_SEPARATOR` 核對）。

**verify**（只讀，鏈上讀取失敗一律回 `chain_unavailable`，不當成通過）：依序檢查：`x402Version`、scheme 與網路、`asset` 是部署鏈的 USDC、`payTo`、`amount`；`accepted` 存在時其 `scheme` 與 `network` 必須與 `paymentRequirements` 相同（其他欄位不比對）；授權欄位格式；簽名還原者等於 `from`；
`extra.name`／`version` 有提供時與 USDC 的 domain 相符；`to == payTo`；`value ≥ amount`；金額在上下限內；`validAfter ≤ 鏈上最新區塊時間`、`validBefore > 區塊時間 + X402_EXACT_MIN_VALIDITY_SECONDS`（預設 15 秒，留給代送者送出的時間）；
授權在鏈上未使用（`authorizationState`）；付款人餘額足夠；最後以代送者的身分 `eth_call` 模擬 `transferWithAuthorization`。模擬之後另加本服務狀態的預檢：這份授權是否已受理過（`authorization_used`）、付款人的排隊上限（`payer_pending_limit`）與當日預算（`facilitator_budget_exhausted`），讓資源伺服器不會為一筆之後 `settle` 必定失敗的付款先執行服務。

**settle**：通過 verify 與付款人限流後，在同一個 PG 交易內原子地建立一列 `RelayRequest`（排隊上限與每日預算在帳戶鎖下重新檢查），由 `gaslessRelayer` 送出並等待結果最多 `X402_EXACT_SETTLE_WAIT_MS`（預設 20 秒）。
**一份授權只換一次交付**（x402 的語意）：只有建立那一列的那次 `settle` 回報結果；同一份授權之後的 `settle` 一律回 `duplicate_settlement`，`verify` 回 `authorization_used`；並行送出同一份授權的多個請求，最多只有一個能拿到 `success`。
逾時時回 `settlement_pending`（已廣播）或 `settlement_queued`（尚未廣播），請求仍在佇列中；客戶端拿不到內容，要取得內容必須簽一份新的授權（與官方 x402 的 authorization flow 相同；交易稍後確認時這筆款項已付出，這是取捨）。
其他結案原因：`settlement_failed`、`authorization_expired`、`authorization_cancelled`。

供應商中介層（`createProvider({ exact: { facilitatorUrl, … } })`）：facilitator verify 通過、執行服務（回應緩衝）、服務成功（2xx／3xx）才 `settle`；`settle` 成功才送出回應，否則回 402 且不交付內容；沒有會話、票根與 store。
代理端（`sdk/agent`）的 `exact` 預設關閉，由 `policy.exact`（`enabled`、`maxAmount`、`maxValiditySeconds`）控制；代管模式的 `buildExact()`／`submitExact()` 見 §15。

### 18.3 委派簽名對第三方驗證者的破壞性變更（支出委託）

`settle402-batch` 的 `payload.signature` 原本一定是 `authorization.user` 簽的（驗證規則：還原出的簽名者必須等於 `user`）。支出委託（§5.1）之後，簽名者也可以是 Vault 上登記給 `user` 的**委派金鑰**。
這對第三方的資源伺服器、facilitator 與其他驗證者是破壞性變更：

- **沒有更新的驗證者**會把委派簽名的憑證判為簽名者不符（SDK 為 `invalid_user_signature`）而拒絕。這是安全的失敗方向，不會誤收；不更新也不會有資金風險，只是接不到委託模式的付款。
- **不可以只放寬「簽名者 ≠ user」**：還原簽名永遠會得出某個地址，任何人隨便簽的憑證都會通過。必須讀鏈確認簽名者就是已登記的委派金鑰（`Vault.getDelegateMandate(簽名者) ≠ 0`）、委託屬於 `user`，
  並依 §5.1 的順序檢查：委託的 `owner == user`（`mandate_owner_mismatch`，11）、`maxCap ≤ maxPerLock`（`mandate_cap_per_lock`，12）、
  `expiresAt > validAfter` 且 `expiresAt ≤ 委託到期 + MAX_MACAROON_TTL`（`mandate_time_bound`，16）、已撤銷時 `expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE`（`mandate_revoked_bound`，14）、
  剩餘額度 `totalCap − mandateSpent > 0`（`mandate_total_exceeded`，15）；`validAfter` 尚未到（13）是暫時性的，驗證時可以接受。
- **402 宣告**：`accepts[].extra.delegatedSigners: true` 表示「這個供應商接受委派簽名」。代理只對有宣告的供應商開委託憑證；沒宣告的供應商不需要任何改動，也不會收到委託憑證。
- **這只是輔助判斷，不是保證**：額度可能在驗證之後被其他憑證用完，委託也可能在驗證之後才被撤銷。真正的保證是 Gateway 的附署（簽發前檢查委託、額度占用與撤銷）。
  結算失敗時（原因碼 11～16，其中只有 13 可重送）損失由供應商承擔（§7）。
- **會話協議**：`SessionKey` 的簽名者必須等於憑證的簽名者（`verifySessionKey` 以 `expect.signer` 驗證）。委派金鑰不能替擁有者本人簽的憑證綁定會話（§15）。
- **結算證據**：供應商側的證據包與 `SettlementItem` 格式不變；Gateway 停機時，供應商仍可自行結算委託憑證（Vault 從鏈上狀態解析委託）。
- **付款人身分**：`/x402/verify` 與 SDK 回傳的 `payer` 一律是 `authorization.user`，另有 `signer`。把 `payer` 當成「簽名者」的第三方實作要改。
- 一份委託只由一個 Gateway 帳本簽發（§5.1）。

第三方更新步驟：

1. 決定要不要支援。不支援就不改、不宣告。
2. 支援時，把 §18.1 C 項的第 5 步改為：簽名者是 `user` 或已登記的委派金鑰；後者要通過上述鏈上檢查。驗證結果的 `payer` 一律是 `auth.user`（被扣款的帳戶），另外保存 `signer`。
3. 會話協議（§15）：`SessionKey` 的簽名者要等於憑證的簽名者，不是 `payer`。
4. 結算（§5）：原因碼表增加 11～16；13 是暫時性，其餘永久（重送也不會成功）。供應商側的證據包與 `SettlementItem` 的格式不變。
5. 讀鏈只是輔助判斷：額度與撤銷在驗證之後可能改變，真正的保證是 Gateway 的附署。

參考實作：`Backend/sdk/common/credential.js` 的 `verifyPaymentPayload(…, { delegation: "allow" })`（預設 `"reject"`）與 `checkOnChain`、`Backend/sdk/provider` 的 `delegatedSigners` 選項、`Backend/scripts/provider-verify.js --allow-delegated`；
Gateway 的 `/x402/verify` 對委託憑證另驗委託與撤銷，回傳的 `payer` 是 `auth.user`，並加上 `signer` 欄位。

## 附錄 A 線上格式

本附錄補上既有章節沒有逐欄寫出的線上格式，讓非 JavaScript 的實作者（供應商的離線結算程式、會話協議的另一端、Router 的呼叫端）不必讀 SDK 原始碼就能互通。
簽名的型別與 domain 見 §4，簽名語意見 §3、§5；本附錄只寫「位元組與 JSON 長什麼樣」。原始碼是唯一的事實來源，附錄與原始碼不一致時以原始碼為準。

### A.1 共同約定

| 項目 | 約定 |
|---|---|
| 金額、時間、序號 | JSON 中一律是**十進位字串**（`"1000000"`），不得用 JSON 數字：超過 2^53 的值（例如 `nonce`，最大 2^62）無法在 JSON 數字中安全往返。例外是 `chainId`（證據包頂層，JSON 數字），以及 x402 格式原有的整數欄位（`x402Version`、`maxTimeoutSeconds`）與代理證據包中的毫秒時間戳（§15.1 列出）。讀取端多半以 `BigInt()` 解析，也會接受 JSON 數字與 `0x` 十六進位字串，但那不是格式的一部分，寫入端只輸出十進位字串 |
| 位元組與雜湊 | `0x` 開頭的十六進位；`bytes32` 為 64 個十六進位字元。輸出一律小寫（讀取端大小寫都接受） |
| 位址 | 輸出為 EIP-55 校驗和；全小寫也可讀。混合大小寫但校驗和錯誤的位址會被拒絕 |
| 簽名 | 寫入時一律是 65 bytes（`r ‖ s ‖ v`）、low-s、`v ∈ {27, 28}` 的 `0x` 十六進位字串（132 個十六進位字元）。**Vault 只接受 65 bytes**：長度不是 65 或 `s` 為 high-s 時還原結果為零地址，該筆以對應原因被跳過。Gateway 與 SDK 的入口也接受 64 bytes（EIP-2098）並在保存與上鏈前展開成 65 bytes，所以直接送進合約的資料必須先展開 |
| HTTP 標頭 | `PAYMENT-SIGNATURE`、`X402-SESSION`、`X402-VOUCHER`、`X402-RECEIPT`、`PAYMENT-REQUIRED`、`PAYMENT-RESPONSE`：值是**標準 base64**（RFC 4648 §4，含 `=` 補位）編碼的 UTF-8 JSON。SDK 解碼時值超過 16384 個字元、或解不出 JSON，或解出的不是物件（只檢查型別為 object 且非 null，JSON 陣列也會通過，之後的欄位檢查才拒絕），一律視為格式錯誤。SDK 的解碼器（Node `Buffer`）較寬鬆，也接受 URL-safe 字母與省略補位；其他實作的寫入端不應依賴這點 |

**寫入端與讀取端的嚴格度**：寫入端（Gateway、SDK、前端）一律輸出左欄的格式；讀取端（Gateway 的 `src/core/eip712.js` 與 SDK 的 `sdk/common/types.js` 各有一份相同的 `normalizeLockAuth`、`normalizeSignature`）實際接受中欄，拒絕右欄。第三方的**寫入端只輸出左欄**，這是互通的保證；第三方的讀取端若要接住 Gateway 與 SDK 產生的所有資料，需要接受左欄，中欄多出來的是 ethers 與 `BigInt()` 的寬鬆行為，不屬於格式，不要依賴。

| 項目 | 寫入端一律輸出 | Gateway 與 SDK 讀取端實際接受 | 讀取端拒絕 |
|---|---|---|---|
| 整數（`maxCap`、`chainId`、`expiresAt`、`nonce`、金額、`reportedAt`） | 十進位字串；證據包頂層 `chainId` 與 x402 原有的整數欄位為 JSON 數字 | `BigInt()` 能解析的值：十進位字串、JSON 整數、`0x` 十六進位字串；前後空白被忽略，空字串被解成 0；超過 2^53 的 JSON 數字在 JSON 解析時已失去精度，不可用 | 非整數的數字；負數與超過 `uint256` 的值在計算 digest 時才拋錯。Gateway 的 API 另有更窄的規則：`POST /auth/macaroon/prepare` 的 `maxCap` 必須是十進位數字字串（> 0 且不超過 2^63−1）；`POST /auth/macaroon` 先經 `BigInt()` 正規化，再檢查 0 < `maxCap` ≤ 2^63−1；回報的 `actualAmount` 轉成字串後必須是 1～19 位十進位數字（`INVALID_AMOUNT`），不接受 `0x` 與小數 |
| 位址 | EIP-55 校驗和 | 全小寫、全大寫（`0x` 之後）、校驗和正確的混合大小寫；省略 `0x` 也被 `ethers.getAddress` 接受（商家資料另要求 `0x`，§6.5） | 混合大小寫但校驗和錯誤；長度不是 40 個十六進位字元 |
| `bytes32`（`macaroonId` 等） | 小寫 `0x` 加 64 個十六進位字元 | 大小寫都可，內部轉成小寫 | 缺 `0x`、長度不符、非十六進位 |
| 簽名 | `0x` 加 130 個十六進位字元：65 bytes（`r ‖ s ‖ v`）、low-s、`v` 為 27 或 28、小寫 | `0x` 開頭的十六進位（大小寫都可）：65 bytes，或 64 bytes 的 EIP-2098 形式；一律展開成 65 bytes 小寫後才保存、驗證與上鏈。`v` 為 0 或 1 的 65 bytes 也會被 ethers 換成 27／28（實測，不屬於格式） | 其他長度（含 66 bytes）、high-s（`non-canonical s`）、`v` 不是 27、28、0、1、缺 `0x`、含非十六進位字元 |

### A.2 `Vault.postSettlement`

**函式**（`foundry/src/Vault.sol`；非 payable、`nonReentrant`、不受 pause 影響、任何人可呼叫）：

```solidity
function postSettlement(X402Types.SettlementItem[] calldata items)
    external returns (uint256 applied, uint256 skipped);
```

型別取自 `foundry/src/lib/X402Types.sol`（欄位順序即 ABI 編碼順序，也是 §4 的 EIP-712 欄位順序）：

```solidity
struct LockAuthorization {
    address user;        // 付款人（擁有者；委派簽名的憑證也是擁有者）
    address provider;    // 收款的供應商
    bytes32 macaroonId;  // keccak256(utf8(小寫 UUID))，見 §4 的「ID 映射」
    uint256 maxCap;      // 圈存上限（USDC 最小單位）
    uint256 chainId;     // 必須等於結算當下的 block.chainid
    uint256 expiresAt;   // 憑證到期（Unix 秒）
    uint256 nonce;       // 保留欄位，鏈上不用於防重放（§4）
}
struct UsageReport {
    bytes32 macaroonId;  // 必須等於 auth.macaroonId
    uint256 actualAmount;// 實際用量（最小單位）；0 或大於 maxCap 的項目被拒（INVALID_AMOUNT）
    uint256 reportedAt;  // 供應商簽名時的 Unix 秒，見 A.4
}
struct SettlementItem {
    LockAuthorization auth;
    bytes userSig;                // 使用者（或其委派金鑰）對 auth 的簽名，65 bytes
    bytes lockAttestation;        // Gateway 附署者對「同一個 auth digest」的簽名，65 bytes
    UsageReport report;
    bytes providerSig;            // 供應商對 report 的簽名，65 bytes
    bytes settlementAttestation;  // Gateway 附署者對 (macaroonId, actualAmount) 的簽名；階段二可為空
}
```

**ABI 簽名與選擇子**：

```
postSettlement(((address,address,bytes32,uint256,uint256,uint256,uint256),bytes,bytes,(bytes32,uint256,uint256),bytes,bytes)[])
selector = 0x473b59a4
```

**`settlementAttestation` 的傳法**：

| 階段（§3；`now` 為區塊時間） | 要傳什麼 |
|---|---|
| 階段一：`now ≤ expiresAt + SETTLEMENT_GRACE`（2 小時） | 必須是 Gateway 附署者對 `SettlementAttestation{macaroonId, actualAmount}` 的 65 bytes 簽名；缺少、長度不對或簽名者不在有效集合內，回原因碼 9 |
| 階段二：`expiresAt + SETTLEMENT_GRACE < now ≤ expiresAt + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`（再 2 小時） | 傳空 bytes `0x`。合約在階段二不讀這個欄位（傳了也不驗證） |
| 更晚 | 一律回原因碼 8 |

SDK 的作法：證據包的 `settlementAttestation` 為 `null` 時填 `0x`（`sdk/common/credential.js` 的 `toSettlementItem`）；沒有附署又尚在階段一的項目，SDK 在送出前就略過並說明要等到哪個時間（`sdk/provider/settle.js`）。

**回傳值與事件**：

- 回傳 `(applied, skipped)`：成功筆數與被跳過筆數，`applied + skipped == items.length`。`eth_call` 模擬只能拿到這兩個數字，**看不到每筆的原因**；逐筆原因只在事件裡。SDK 的 ABI 把第二個回傳值命名為 `rejected`，名稱不影響 ABI。
- 空陣列 revert（`Vault__EmptyBatch()`）。單筆失敗不 revert，只跳過並發事件。
- 事件（`foundry/src/interface/IVault.sol`）：

| 事件 | 簽名（topic0 為其 keccak256） | topic0 |
|---|---|---|
| `SettlementItemApplied` | `SettlementItemApplied(bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee)` | `0xb3fbd476d519321ea295f36c56e613f75108033c8c6ae01beb6a5641080d3ca4` |
| `SettlementItemRejected` | `SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason)`；`reason` 見 §5 的原因碼表 | `0xd686925a1afc998dd8ed23f8e49f6107e0fa024e96709363f9fba92565b0cad7` |
| `DelegatedSettlementApplied` | `DelegatedSettlementApplied(bytes32 indexed macaroonId, bytes32 indexed mandateHash, address indexed owner, uint256 amount, uint256 spentAfter)`；只在委派簽名的項目發出，先於同一筆的 `SettlementItemApplied` | `0x3dcebab583feeb998b7a4bc68205c5e547c7820ec304872242587d2b2c4a4181` |

`SettlementItemApplied.amount` 是毛額（含手續費），`fee` 是這筆的結算費；供應商實收 `amount − fee`（§5）。
同一批內同一個 `macaroonId` 出現兩次時，第二筆得到 `ALREADY_SETTLED`（原因碼 1）。

批次大小沒有合約層級的上限，限制來自區塊的 gas 與交易大小。SDK 預設每批估計 gas 不超過 14,000,000、calldata 不超過 100,000 位元組（`sdk/provider/settle.js` 的 `DEFAULTS`；這是 SDK 預設值，不是合約規則）。

### A.3 離線證據包 `x402-evidence-v3`

供應商保存、Gateway 停機後仍可據以呼叫 `postSettlement` 的資料（§9）。Gateway 的產生器是 `Backend/src/core/credential.js` 的 `buildEvidence`，供應商 SDK 的產生器是 `Backend/sdk/common/credential.js` 的 `buildEvidence`，兩者輸出同一種格式；讀取端是 `Backend/sdk/provider/evidence.js` 與 `Backend/scripts/provider-settle.js`。
內容全部是當事人簽名的公開資料，不含任何秘密。

**欄位**（十個頂層鍵）：

| 欄位 | JSON 型別 | 可為 `null` | 內容 |
|---|---|---|---|
| `version` | 字串 | 否 | 固定 `"x402-evidence-v3"`；讀取端對其他值拒絕 |
| `chainId` | **數字** | 否 | 憑證所在的鏈（EIP-712 domain 與 `LockAuthorization.chainId` 的鏈）。讀取端要求等於 RPC 回報的鏈 ID，否則整批拒絕 |
| `vault` | 字串（位址） | 否 | Vault 位址（EIP-712 的 `verifyingContract`，也是要呼叫的合約）。同一次提交的所有證據包必須相同 |
| `macaroonId` | 字串（`bytes32`） | 否 | 與 `authorization.macaroonId` 相同的值（鏈上識別，不是 UUID） |
| `authorization` | 物件 | 否 | `LockAuthorization` 的七個欄位，見下表 |
| `userSignature` | 字串（簽名） | 否 | 使用者（或其委派金鑰）對 `authorization` 的簽名 |
| `lockAttestation` | 字串（簽名） | 否 | Gateway 附署者對同一個 digest 的簽名 |
| `report` | 物件 | **是** | 供應商簽過的 `UsageReport`：`{ macaroonId, actualAmount, reportedAt }`，三個值都是字串（`macaroonId` 為 `bytes32`）。尚未回報（圈存中）時為 `null` |
| `providerSignature` | 字串（簽名） | **是** | 供應商對 `report` 的簽名；`report` 為 `null` 時為 `null` |
| `settlementAttestation` | 字串（簽名） | **是** | Gateway 附署者對 `(macaroonId, actualAmount)` 的簽名。供應商 SDK 自己組出而尚未取得附署時，以及回報金額為 0 時，為 `null`（階段一不能自行送鏈，見 A.2） |

`authorization` 的七個欄位與 §4 的 `LockAuthorization` 同名同序：`user`、`provider`（位址字串）、`macaroonId`（`bytes32`）、`maxCap`、`chainId`、`expiresAt`、`nonce`（皆為十進位字串）。
`expiresAt` 是 Unix 秒，Gateway 由憑證的到期時間取整數秒產生；`nonce` 是保留欄位，經 `prepare` 簽發的憑證為 `macaroonId` 的低 62 位元（§4）。

**讀取端的最低要求**（`parseEvidenceFile`、`selfSettle`）：`version` 正確；`authorization` 是物件；`macaroonId` 是 `bytes32`；`vault` 是位址；`chainId` 與 RPC 相符；同批證據包的 `vault` 相同。
`report` 為 `null` 或 `actualAmount` 為 `"0"` 的證據包不可結算（SDK 標記為沒有可結算的金額，不送鏈）。`report.macaroonId` 必須等於 `authorization.macaroonId`，否則合約回原因碼 2。
讀取端**不在本機驗證三份簽名**，驗證由合約在 `postSettlement` 時進行；SDK 以 `eth_call` 先模擬一次，被拒的項目不送出。
**格式嚴格度（寫入與讀取）**：寫入端只輸出上表的格式（`chainId` 為 JSON 數字；金額、時間與 `authorization` 內的數字都是十進位字串；簽名是 65 bytes、low-s 的小寫十六進位；`report`、`providerSignature`、`settlementAttestation` 沒有值時是 `null`）。讀取端（`parseEvidenceFile`、`toSettlementItem`）：`chainId` 以 `Number()` 與 RPC 回報的鏈比對，JSON 數字與十進位字串都能通過；數字欄位以 `BigInt()` 解析（接受範圍見 A.1 的嚴格度表）；簽名以 `ethers.Signature.from` 展開成 65 bytes，64 bytes 的 EIP-2098 形式可以、high-s 拒絕；`settlementAttestation` 為 `null`、缺少或空字串時一律以 `0x` 送進合約；多出來的頂層欄位不檢查、直接忽略。第三方的讀取端若不展開簽名，必須自己保證送進 Vault 的是 65 bytes、low-s。

**範例**（欄位齊全；位址、簽名與時間都是明顯的假資料，簽名無法通過驗證；`macaroonId` 是 `keccak256(utf8("00000000-0000-4000-8000-000000000001"))`）：

```json
{
  "version": "x402-evidence-v3",
  "chainId": 84532,
  "vault": "0x00000000000000000000000000000000000000a1",
  "macaroonId": "0x27df9e4f396b049a38fecd6237c650c5df3f372785585cd7ced3fae81d61e5cd",
  "authorization": {
    "user": "0x00000000000000000000000000000000000000b1",
    "provider": "0x00000000000000000000000000000000000000c1",
    "macaroonId": "0x27df9e4f396b049a38fecd6237c650c5df3f372785585cd7ced3fae81d61e5cd",
    "maxCap": "1000000",
    "chainId": "84532",
    "expiresAt": "1790000000",
    "nonce": "123456789"
  },
  "userSignature": "0x111111111111111111111111111111111111111111111111111111111111111122222222222222222222222222222222222222222222222222222222222222221b",
  "lockAttestation": "0x333333333333333333333333333333333333333333333333333333333333333344444444444444444444444444444444444444444444444444444444444444441b",
  "report": {
    "macaroonId": "0x27df9e4f396b049a38fecd6237c650c5df3f372785585cd7ced3fae81d61e5cd",
    "actualAmount": "400000",
    "reportedAt": "1789999000"
  },
  "providerSignature": "0x555555555555555555555555555555555555555555555555555555555555555566666666666666666666666666666666666666666666666666666666666666661b",
  "settlementAttestation": "0x777777777777777777777777777777777777777777777777777777777777777708080808080808080808080808080808080808080808080808080808080808081b"
}
```

圈存中、尚未回報的證據包（`Backend/test/fixtures/evidence-export-v1.json` 的第三筆）則是 `"report": null`、`"providerSignature": null`、`"settlementAttestation": null`，其餘欄位相同。

**證據包到 `SettlementItem` 的對應**（`toSettlementItem`）：

| `SettlementItem` | 取自 |
|---|---|
| `auth` | `authorization`；數字欄位以十進位字串轉成整數 |
| `userSig`、`lockAttestation`、`providerSig` | `userSignature`、`lockAttestation`、`providerSignature`，展開成 65 bytes |
| `report` | `report`；`macaroonId`、`actualAmount`、`reportedAt` 依序 |
| `settlementAttestation` | `settlementAttestation`；`null` 時為 `0x` |

**檔案外層**（`parseEvidenceFile` 接受的形狀；每個項目取其中的 `evidence`）：

| 形狀 | 來源 |
|---|---|
| 單一證據包 `{ "version": "x402-evidence-v3", ... }` | `POST /provider/report` 回應中的 `evidence` |
| 證據包的陣列，或元素為 `{ "evidence": ... }` 的陣列 | 自行彙整 |
| `{ "data": [{ "macaroonId", "status", "onChainStatus", "evidence" }], "pagination", "nextCursor"? }` | `GET /provider/{address}/evidence` 的一頁；頂層 `macaroonId` 是 UUID，`evidence.macaroonId` 才是鏈上的 `bytes32` |
| `{ "ticket": {...}, "evidence": {...}, "reports": [...] }` | `GET /macaroons/{id}/evidence`；`reports` 是收過的全部供應商回報（含被拒絕的衝突回報） |
| `{ "format": "settle402-evidence-export-v1", "exportedAt", "provider", "chainId", "vault", "filter", "count", "totalItems", "complete", "items": [{ "macaroonId", "status", "onChainStatus", "evidence" }] }` | 前端的整批匯出檔；讀取端核對檔頭的 `chainId`、`vault` 與每筆一致，`format` 存在而不是這個值時拒絕（缺少時也接受） |

`macaroonId` 由 UUID 推導的規則見 §4（`keccak256(utf8(小寫 UUID))`）；證據包內只有推導後的 `bytes32`，沒有 UUID。

### A.4 `UsageReport.reportedAt`

| 項目 | 內容 |
|---|---|
| 單位與型別 | Unix 時間，**秒**；EIP-712 型別 `uint256`；JSON 中為十進位字串。`POST /provider/report` 與 `POST /provider/report/batch` 的請求另接受 JSON 數字或數字字串 |
| 誰設定 | 供應商，簽名當下自行填入。供應商 SDK 填簽名時的 `Math.floor(Date.now()/1000)`，且同一張憑證只簽一份（`signOnce`） |
| Gateway 的約束 | 只要求解析後是**正的安全整數**（`> 0` 且 ≤ 2^53−1），否則回 `BAD_REQUEST`。不與伺服器時間、`expiresAt` 或回報期限比較；回報期限用的是伺服器自己的時鐘（`expiresAt + REPORT_GRACE`，§8.2） |
| 合約的約束 | 無。`Vault` 結算只用 `report.macaroonId` 與 `report.actualAmount`；`reportedAt` 只是簽名內容的一部分，`Dispute`、`ExitManager` 也不拿它比較 |
| 用途 | (1) 讓簽名的 digest 對每次簽出的回報可區分。(2) 雙簽罰沒（§6.4）的判準是**金額**不同：金額相同、只有 `reportedAt` 不同是合法重試，不構成衝突（`Dispute.sol` 的 `slashEquivocation` 註解）。(3) Gateway 以 `(macaroonId, 簽名)` 為鍵保存收過的每一份回報（`reportedAt` 隨簽名存入證據表）；憑證已結算且金額相同的重送回傳**既有的**那份證據，不換成新的 `reportedAt` |
| 不是什麼 | 不是時間證明：沒有任何元件驗證它接近真實時間，不能用它判斷回報是否在期限內 |

### A.5 會話協議（§15）

簽名型別使用 domain A（`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`），型別名稱與鏈上會驗證的型別不同，簽名不能互相冒用。這三個型別只在鏈下驗證，**沒有對應的 Solidity struct**。

| 型別 | EIP-712 型別字串 | typeHash（keccak256 of 型別字串） | 簽署者 |
|---|---|---|---|
| `SessionKey` | `SessionKey(bytes32 macaroonId,address sessionKey,uint256 expiresAt)` | `0xaafe2a110018c9983bf86f82729976ec5601ae9d8bfbc559eda086c1d41f82d5` | 這張憑證 `LockAuthorization` 的簽名者（§15） |
| `Voucher` | `Voucher(bytes32 macaroonId,uint256 seq,uint256 cumulativeAmount,bytes32 requestHash)` | `0x5199cede9d748cc5d7663192850bc39f0649cd9b4987b0d9996f842e6aeea3b1` | 會話金鑰（`SessionKey.sessionKey`） |
| `Receipt` | `Receipt(bytes32 macaroonId,uint256 seq,uint256 cumulativeAmount,bytes32 responseHash)` | `0xf4da5c17b91bc3bd9ae07555f9ccdeed27820ef515a5dc993947dd1493b51fcb` | 供應商（`authorization.provider`） |

三者的 `macaroonId` 都是鏈上的 `bytes32`。

**序號與累計金額**：每張憑證的 `seq` 從 **1** 開始，每次成功的呼叫加 1（供應商 store 的初值 `seq = "0"`、`used = "0"`，要求下一張 Voucher 的 `seq == 上一個 + 1`）；
`cumulativeAmount` 是這張憑證累計的金額，第一張等於第一次呼叫的價格，之後每張恰好增加該次呼叫的價格，且不得超過憑證的 `maxCap`。失敗的呼叫（非 2xx／3xx）不前進、不計費。

**標頭的封包**（A.1 的 base64 編碼；括號內為欄位型別，數值一律十進位字串）：

| 標頭 | 方向 | JSON 結構 |
|---|---|---|
| `PAYMENT-SIGNATURE` | 請求 | x402 v2 的 `PaymentPayload`，結構見 §18.1 的 B 項。每次呼叫都帶；供應商以憑證的 `macaroonId` 為鍵保存會話，之後的請求若 `payload.signature` 或 `payload.gatewayAttestation` 與保存的不同，回 `payment_mismatch` |
| `X402-SESSION` | 請求 | `{ "grant": { "macaroonId": "0x…", "sessionKey": "0x…(位址)", "expiresAt": "…" }, "signature": "0x…" }`；供應商只在會話金鑰尚未綁定時讀它（參考實作的代理每次都帶） |
| `X402-VOUCHER` | 請求 | `{ "voucher": { "macaroonId": "0x…", "seq": "1", "cumulativeAmount": "50000", "requestHash": "0x…" }, "signature": "0x…" }` |
| `X402-RECEIPT` | 回應 | `{ "receipt": { "macaroonId": "0x…", "seq": "1", "cumulativeAmount": "50000", "responseHash": "0x…" }, "signature": "0x…" }`；只在 2xx／3xx 的回應出現 |
| `PAYMENT-RESPONSE` | 回應 | `{ "success": true, "network": "eip155:<chainId>", "payer": "0x…", "transaction": "", "extra": { "macaroonId", "seq", "cumulativeAmount", "settlement": "deferred" } }`；`transaction` 恆為空字串（價值在之後的批次結算上鏈時移轉） |
| `PAYMENT-REQUIRED` | 402 回應 | 與 402 回應本文相同的 JSON：`{ "x402Version": 2, "error": "<原因>", "resource": { "url": "<req.originalUrl>", ... }, "accepts": [...] }`，`accepts` 項目見 §18.1 的 A 項 |

`SessionKey.expiresAt` 由簽署者自訂；供應商只要求它大於目前時間，會話金鑰到期後的請求一律拒絕。參考實作的代理把它設成憑證的到期時間。

**`requestHash` 與 `responseHash`**（`sdk/common/session.js`）：

```
requestHash  = keccak256( UTF-8("{METHOD}\n{path}\n") ‖ 請求內容的位元組 )
responseHash = keccak256( UTF-8("{status}\n")          ‖ 回應內容的位元組 )
```

`{METHOD}` 轉成大寫；`{status}` 是十進位的 HTTP 狀態碼；`\n` 是單一換行（0x0A）。範例（由 SDK 函式計算，不是獨立的向量檔）：

| 輸入 | 結果 |
|---|---|
| `requestHash("post", "/v1/infer?x=1", {"q":1})` | `0x80115452931b99c6e05c7cfa17a474ef7fe612523e11f88a262ed59dd7de3e42` |
| `responseHash(200, {"ok":true})` | `0x341a205ad2aac967350eec0d9a2396ced268d004ba63879925b3c580350ffb95` |

各輸入的取法（供應商中介層 `sdk/provider/index.js` 與代理端 `sdk/agent/index.js` 的實際行為；**規格以外的細節以此為準，兩端必須一致**）：

| 輸入 | 供應商端（驗證 Voucher、簽 Receipt） | 代理端（簽 Voucher、驗 Receipt） |
|---|---|---|
| 方法 | `req.method` | 呼叫時的方法，轉大寫 |
| `path` | `req.originalUrl`（沒有時 `req.url`）：**請求行上的原樣路徑加查詢字串**，含掛載前綴、不含主機、不解碼 | `new URL(...)` 的 `pathname + search`（WHATWG URL 規則：已正規化，不含 `#` 片段；查詢字串只有 `?` 時 `search` 為空字串）。經轉送者（`via`）時路徑不變。兩端的字串必須逐位元組相同，轉送者改寫路徑會使 `voucher_request_mismatch` |
| 請求內容 | 從連線讀到的位元組（`req.rawBody` 已是 Buffer 時用它）。Node 已移除 `Transfer-Encoding: chunked` 的分塊，**不解碼 `Content-Encoding`**；所以是「傳輸解碼之後、內容解碼之前」的位元組。中介層必須掛在 body parser 之前，否則回 500 | 送出的位元組：`JSON.stringify(body)` 的 UTF-8；沒有內容（含 GET、HEAD）時是零個位元組；E2EE 時是密文信封的 JSON 位元組（§16） |
| 回應內容 | 處理函式寫進回應的位元組（中介層先緩衝，E2EE 時是密文信封）；狀態碼取自 `res.statusCode` | `fetch` 回傳的 `arrayBuffer()`（Node 的 `fetch` 會先依 `Content-Encoding` 解壓縮 gzip／deflate／br）；狀態碼取自回應 |

`Content-Encoding` 的處理：SDK 沒有任何程式碼處理它，也沒有測試涵蓋。代理端的請求不壓縮；回應端的後果是：供應商若把壓縮中介層掛在付款中介層**之外**（在它之前），付款中介層看到並雜湊的是壓縮前的位元組，與代理端解壓縮後的位元組相同；
若壓縮發生在付款中介層**之內**（處理函式的下游），供應商雜湊壓縮後的位元組，代理端雜湊解壓縮後的位元組，會得到 `receipt_response_mismatch`。跨語言實作應避免對受會話保護的端點壓縮請求與回應，或明確以「解碼後」位元組計算兩端的雜湊。

**SDK 的拒絕原因字串**（`sdk/common/session.js` 與供應商中介層；除另註外為 HTTP 402，回應本文的 `error` 欄位。SDK 對憑證本身的原因見附錄 C.3.1）：

| 原因 | 來源 | 意義 |
|---|---|---|
| `session_required` | 中介層 | 會話金鑰尚未綁定，但 `X402-SESSION` 缺少或無法解碼 |
| `malformed_session` | `verifySessionKey` | `X402-SESSION` 結構不全、`macaroonId` 不是 `bytes32` 或 `sessionKey` 不是位址；解析例外時為 `malformed_session: <訊息>` |
| `session_wrong_credential` | `verifySessionKey` | `grant.macaroonId` 與這張憑證不同 |
| `signer_required` | `verifySessionKey` | 呼叫端沒有提供憑證的簽名者（內部防呆，不會放行） |
| `session_not_signed_by_payer` | `verifySessionKey` | 簽名者不是這張憑證 `LockAuthorization` 的簽名者（委派簽名的憑證須由同一把委派金鑰簽，§15） |
| `session_expired` | `verifySessionKey`、中介層 | `SessionKey.expiresAt ≤ 現在` |
| `voucher_required` | 中介層 | 需要 Voucher（要求會話，或會話金鑰已綁定）而 `X402-VOUCHER` 缺少或無法解碼 |
| `malformed_voucher` | `verifyVoucher` | 結構不全、`macaroonId` 或 `requestHash` 不是 `bytes32`；解析例外時為 `malformed_voucher: <訊息>` |
| `voucher_wrong_credential` | `verifyVoucher` | `voucher.macaroonId` 與這張憑證不同 |
| `voucher_not_signed_by_session_key` | `verifyVoucher` | 簽名者不是已授權的會話金鑰 |
| `voucher_replayed` | `verifyVoucher` | `seq ≤ 已接受的最後序號` |
| `voucher_out_of_order` | `verifyVoucher` | `seq > 最後序號 + 1`（跳號） |
| `voucher_request_mismatch` | `verifyVoucher` | `requestHash` 與供應商由收到的請求算出的不同 |
| `voucher_amount_mismatch` | `verifyVoucher` | `cumulativeAmount ≠ 上一張的累計 + 這次的價格`（多簽也拒絕） |
| `voucher_exceeds_cap` | `verifyVoucher` | 累計金額超過憑證的 `maxCap` |
| `cap_exhausted` | 中介層 | 沒有會話時（單純的持有者憑證），供應商自己累計的金額會超過 `maxCap` |
| `session_closed` | 中介層 | 這張憑證的會話已關閉（已回報或已逾期） |
| `credential_expiring` | 中介層 | 憑證將在 `closeBefore`（預設 60 秒）內到期，不再接單，留時間給用量回報 |
| `payment_mismatch` | 中介層 | 同一個 `macaroonId` 的 `PAYMENT-SIGNATURE` 內容與保存的不同 |
| `session_conflict`（HTTP 409） | 中介層 | 寫入 store 時發現另一個行程已動過這個會話；這次呼叫不計費、沒有 Receipt |
| `malformed_receipt`、`receipt_not_signed_by_provider`、`receipt_wrong_credential`、`receipt_mismatch`、`receipt_response_mismatch` | `verifyReceipt`（代理端） | 回應的 Receipt：結構不全（解析例外時為 `malformed_receipt: <訊息>`）、簽名者不是供應商、憑證不同、序號或累計金額與自己送出的 Voucher 不同、`responseHash` 與收到的回應不同。這些是代理端的判斷，不會出現在 HTTP 回應 |

### A.6 Gasless Router（`DepositRouter`、`SourceRouter`）

原則與流程見 §13、§14；這裡只列合約的實際常數與介面。

**常數**：

| 名稱 | 定義 | 值 |
|---|---|---|
| `DEPOSIT_TAG`（`DepositRouter`，private） | `keccak256("x402.DepositRouter.depositWithAuthorization")` | `0x0d998055f40f5c505bbb29d88df8151e52d17a83edf505498bc7c49afbf3adb1` |
| `BURN_TAG`（`SourceRouter`，private） | `keccak256("x402.SourceRouter.burnWithAuthorization")` | `0xe89983d1156053b48e7ffeeb47624fae927baf5608b73b7c6b6018633ec4cb91` |

**EIP-3009 的 `nonce`**（使用者簽 USDC 的 `ReceiveWithAuthorization{from, to, value, validAfter, validBefore, nonce}` 時填入；`to` 是 Router，`value` 是含手續費的總額）：

```
DepositRouter.depositNonce  = keccak256(abi.encode(bytes32 DEPOSIT_TAG, uint256 chainid, address router,
                                 address beneficiary, uint256 fee, address feeRecipient, bytes32 salt))
SourceRouter.burnNonce      = keccak256(abi.encode(bytes32 BURN_TAG, uint256 chainid, address router,
                                 address beneficiary, uint256 fee, address feeRecipient,
                                 uint256 maxFee, uint32 minFinalityThreshold, bytes32 salt))
```

`abi.encode` 是標準 ABI 編碼（每個欄位補成 32 bytes，不是 `encodePacked`）；`chainid` 與 `router` 是 Router 所在鏈與合約自己的位址，所以簽名只能在簽的那個部署使用。
USDC 的 EIP-712 domain 是 `{ name, version, chainId, verifyingContract: USDC }`（Gateway 讀 USDC 的 `name()`、`version()` 並以 `DOMAIN_SEPARATOR()` 核對；型別字串 `ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)`，typeHash `0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8`）。

**`hookSalt`**（跨鏈燒毀寫進 CCTP `hookData` 的 salt）：

```
SourceRouter.hookSaltOf(payer, salt) = keccak256(abi.encode(address payer, bytes32 salt))
hookData = abi.encode(address beneficiary, bytes32 hookSalt)      // 64 bytes
```

付款人不同、`salt` 相同時 `hookSalt` 不同，所以不同付款人的入金識別碼不會撞號。`payer` 是燒毀的付款人：Gasless 時是 `auth.from`，Zap 時是 `msg.sender`；目標鏈看到的 `messageSender` 是 Router（CCTP 訊息的呼叫者），付款人由 `Burned` 事件取得。

**合約提供的 view**（`foundry/src/DepositRouter.sol`、`SourceRouter.sol`、`RouterBase.sol`）：

| 合約 | 函式 | 說明 |
|---|---|---|
| `DepositRouter` | `depositNonce(address beneficiary, uint256 fee, address feeRecipient, bytes32 salt) view returns (bytes32)` | 同上式 |
| `DepositRouter` | `vault() view returns (address)`、`usdc()`、`swapRouter()`、`weth()` | immutable；`swapRouter`、`weth` 為零地址表示該部署沒有 Zap |
| `SourceRouter` | `burnNonce(BurnParams p, uint256 fee, address feeRecipient) view returns (bytes32)` | 同上式；`BurnParams = (address beneficiary, bytes32 salt, uint256 maxFee, uint32 minFinalityThreshold)` |
| `SourceRouter` | `hookSaltOf(address payer, bytes32 salt) pure returns (bytes32)` | 同上式 |
| `SourceRouter` | `tokenMessenger()`、`destinationDomain()`、`destinationSolver()`、`usdc()`、`swapRouter()`、`weth()` | immutable；`destinationSolver` 同時是 `mintRecipient` 與 `destinationCaller` |

**入口函式**：

```solidity
struct Authorization { address from; uint256 amount; uint256 validAfter; uint256 validBefore; uint8 v; bytes32 r; bytes32 s; }

DepositRouter.depositWithAuthorization(Authorization auth, address beneficiary, uint256 fee, address feeRecipient, bytes32 salt)
SourceRouter.burnWithAuthorization(Authorization auth, BurnParams p, uint256 fee, address feeRecipient)
```

`Authorization` 沒有 `nonce`：Router 依上式重算，簽名中的 `value` 是 `auth.amount`。`fee ≥ amount`、`amount == 0` 都 revert；`feeRecipient` 為零地址時手續費付給 `msg.sender`（§13.2）；跨鏈另要求 `maxFee < amount − fee`（`Router__MaxFeeTooHigh`）與 `beneficiary ≠ 0`。
事件：`GaslessDeposit(address indexed from, address indexed beneficiary, address indexed relayer, uint256 amount, uint256 fee, address feeRecipient, bytes32 nonce)`、
`GaslessBurn(address indexed from, address indexed relayer, uint256 amount, uint256 fee, address feeRecipient, bytes32 nonce)`、
`Burned(address indexed payer, address indexed beneficiary, uint256 amount, uint256 maxFee, uint32 minFinalityThreshold, bytes32 hookSalt)`、`ZapDeposit(address indexed payer, address indexed beneficiary, uint256 usdcOut)`。

Gateway 在啟動時以這些 view 核對自己的計算（`Backend/src/gasless/index.js`），不一致就判定合約版本不符。**沒有固定的跨語言向量**（見 A.8）。

### A.7 跨鏈 `intentId`

`foundry/src/Solver.sol` 的 `_intentId`（`computeIntentId(Intent)` 是它的 view）：

```
intentId = keccak256(abi.encode(
    uint256 block.chainid,     // Solver 所在的目標鏈
    address solver,            // Solver 合約自己的位址
    uint32  sourceDomain,      // CCTP 來源 domain
    bytes32 messageSender,     // 來源鏈上呼叫 depositForBurn 的帳戶，位址左補零成 bytes32
    address beneficiary,       // hookData 的第一個欄位
    uint256 amount,            // 燒毀金額（含 CCTP 費用）
    uint256 maxFee,            // 燒毀時指定的 CCTP 最高費用
    bytes32 salt               // hookData 的第二個欄位
))
```

```solidity
struct Intent {
    uint32  sourceDomain;
    bytes32 messageSender;
    address beneficiary;
    uint256 amount;
    uint256 maxFee;
    bytes32 salt;
}
```

墊付（`fulfillIntent(Intent)`）由 Solver 提供欄位；`settle(message, attestation)` 由已證明的 CCTP 訊息重算：`sourceDomain`、`messageSender`、`amount`、`maxFee` 取自訊息本體，`beneficiary` 與 `salt` 取自 `hookData`。
經 `SourceRouter` 燒毀時 `messageSender` 是 Router 的位址、`salt` 是 `hookSaltOf(付款人, 使用者的 salt)`；直接呼叫 `TokenMessengerV2` 燒毀時 `messageSender` 是呼叫者、`salt` 是使用者放進 `hookData` 的值。
`hookData` 不是恰好 64 bytes、或第一個欄位為零／不是 EVM 位址時，受益人改為 `messageSender`、`salt = 0`（§12.4）。規則與時序見 §12.4，欄位以 Solver 的 `Intent` struct 為準。

### A.8 跨語言向量

| 向量 | 路徑 | 涵蓋 | 驗證它的層 |
|---|---|---|---|
| Solidity 向量 | `foundry/test/X402TypesVector.t.sol` | domain A 的 domain separator；`LockAuthorization`、`UsageReport`、`SettlementAttestation`、`WithdrawRequest` 的 digest；Vault domain 與 `WithdrawProof` 的 digest；`SpendingMandate`、`DelegateAcceptance`、`RevokeMandate` 的 typeHash 與 digest | Solidity（常數寫死） |
| 後端對照 | `Backend/test/unit/eip712-vector.test.js`、`mandate-vector.test.js` | 與上列相同的常數（含不經 ethers 的手算核對） | 後端 |
| 代理付款型別 | `Backend/test/fixtures/agent-typed-data-vectors.json`（產生器 `gen-agent-typed-data-vectors.js`） | `LockAuthorization`（與 Solidity 同一組輸入）、`SessionKey`、USDC `TransferWithAuthorization` 的 domain、訊息、typeString、digest 與簽名 | 後端、SDK、前端（`LockAuthorization` 另含 Solidity） |
| 供應商商家資料 | `Backend/test/fixtures/provider-profile-vectors.json`（產生器 `gen-provider-profile-vectors.js`） | `ProviderProfile` 的 domain、訊息、typeString、typeHash、digest 與簽名；兩組：含中文、非 BMP 字元與換行，以及選填欄位為空字串；digest 另以不經 ethers 的手算核對 | 後端、SDK（`sdk/common/providerProfile.js`）、前端 |
| 代理政策 | `Backend/test/fixtures/agent-policy-vectors.json` | `AgentPolicy` 正規化與 `policyHash` | `Backend/sdk`（Gateway 與代理服務共用）、前端 |
| 代理證據包 | v1：`Backend/test/fixtures/agent-evidence-vectors.json`；v2：`Backend/agent-service/test/fixtures/agent-evidence-v2-vectors.json`（產生器 `gen-agent-evidence-v2-vectors.js`） | `settle402-agent-evidence-v1`、`v2` 各自的 JCS 與 `bundleHash`（§15.1、§15.2） | 代理服務、前端 |
| 供應商證據檔 | `Backend/test/fixtures/evidence-page-v3.json`、`evidence-export-v1.json`（產生器 `gen-evidence-fixtures.js`） | `x402-evidence-v3` 的一頁 Gateway 回應與前端整批匯出檔，內含以公開測試金鑰簽出的真實簽名；三筆涵蓋已回報且有附署、交易在途、圈存中尚未回報 | 後端讀檔與自行結算測試、前端匯出測試 |
| CCTP 訊息 | `Backend/test/fixtures/cctp-v2-messages.json` | CCTP V2 燒毀訊息的解析（`foundry/src/lib/CctpMessageV2.sol` 與 Gateway 的 `cctp.js`） | 後端 |

**沒有固定向量的格式**（跨語言實作者需自行以 SDK 函式交叉核對）：`Voucher`、`Receipt` 的 digest 與簽名；`requestHash`、`responseHash`（A.5 的兩個範例由 SDK 函式計算，不是獨立向量）；`X402-*` 標頭的封包；`DepositRouter.depositNonce`、`SourceRouter.burnNonce`、`hookSaltOf`；
`Solver` 的 `intentId`；`SettlementItem` 的 ABI 編碼（Gateway 與 SDK 各自的 ABI 與合約以測試對照，但沒有位元組級的向量檔）。

## 附錄 B 各角色的必要檢查

本附錄用「必須」「應」「可」對應 RFC 2119 的 MUST、SHOULD、MAY。「類別」欄區分兩種來源：**協議**表示不做就會讓協議的安全性質（§0.6 的 S1～S22）或資金安全失效；**預設**表示本專案參考實作的預設值或便利功能，其他實作可以用不同的值，但要自行確認等效。「依據」欄列出參考實作中對應的函式或設定。

### B.1 代理端（使用者本人或代理，`sdk/agent`）

| 級別 | 類別 | 檢查 | 依據 |
|---|---|---|---|
| 必須 | 協議 | Vault 與 Registry 位址來自自己的設定，USDC 由自己讀鏈上的 Vault；Gateway 回報的鏈與 Vault 與自己不一致即停止，不採用 Gateway 提供的位址 | `Agent.init` |
| 必須 | 協議 | 以自己的設定組 EIP-712 domain（鏈 ID 與 `verifyingContract` 為 Vault），不使用 Gateway 回傳的 domain | `_openSession` 的 `t.domain(this.ctx.chainId, this.ctx.vault)` |
| 必須 | 協議 | 簽 `LockAuthorization` 之前，以自己的請求核對 `prepare` 回傳：`user` 是付款人、`provider` 是目標供應商、`maxCap` 等於自己決定的額度、`chainId` 是部署鏈、`expiresAt` 不晚於現在加請求的 TTL 再加 120 秒；任一不符不簽。簽出後無法撤回，鏈上沒有取消函式 | `_openSession`（`AUTHORIZATION_MISMATCH`） |
| 必須 | 協議 | 供應商的 `payTo` 必須等於鏈上 Registry 登記的供應商地址；402 的 `extra.vault` 必須是自己的 Vault | `_readRequirements`（`PAYEE_MISMATCH`、`VAULT_MISMATCH`） |
| 必須 | 協議 | 以自己的 RPC 讀供應商的端點與 E2EE 公鑰，不採信 402 或轉送者提供的公鑰（§16） | `resolveProvider` |
| 必須 | 協議 | 每次成功呼叫驗證 `Receipt`（簽署者是供應商、序號與累計金額與自己送出的 `Voucher` 相同、`responseHash` 相符）；驗證失敗的票根保留為證據，不採信 | `_sendOn`（`INVALID_RECEIPT`） |
| 必須 | 協議 | 以會話金鑰簽 `Voucher` 時，序號恰為下一個、累計金額恰好加這次的價格，且不超過憑證的 `maxCap`（§15） | `session.js` |
| 應 | 協議 | 花費上限以「開出的憑證的圈存額度總和」計，不只看已付金額；被供應商拒絕而換新憑證時也要計入（§15） | `policy.maxCapPerSession`、`maxSessionsPerMinute` |
| 必須 | 協議 | 委託模式：委派金鑰只簽 `LockAuthorization`（`user` 必須是付款人）與 `SessionKey`，其他 typed data 一律拒簽；只對 402 宣告 `extra.delegatedSigners` 的供應商開委託憑證 | `_scopeDelegateSigner`；`DELEGATION_NOT_SUPPORTED` |
| 必須 | 協議 | 保存 `Voucher`、`Receipt` 與 `SessionKey` 授權，證據只增不減（爭議時是使用者的證據，§15.1） | `store.appendEvidence` |
| 應 | 協議 | 簽 `SessionKey` 之前，核對 `/auth/macaroon` 回傳的 `macaroonIdHash`、`expiresAt` 與剛簽的授權一致（SDK 目前直接採用回傳值，沒有交叉核對） | 無（建議；`_openSession` 未實作） |
| 應 | 預設 | 設定單次價格、單張圈存、TTL、最低供應商質押與開新會話頻率的上限：預設 `maxPricePerCall` 1 USDC、`maxCapPerSession` 5 USDC、`ttlSeconds` 600、`maxSessionsPerMinute` 4 | `DEFAULT_POLICY` |
| 應 | 預設 | 補充餘額的授權與交易由自己組，Gateway 的位址只用來核對；Zap 必須指定最低收到的 USDC（`minUsdcOut`）；Gasless 手續費設上限（`maxFee`） | `policy.topUp` |
| 應 | 協議 | 人手動簽署的錢包，在簽署畫面核對 `verifyingContract`、`chainId`、`maxCap`、`expiresAt`；不簽未知的 typed data | 錢包介面（不在 SDK） |
| 可 | 預設 | 啟用 `exact`（預設關閉，單次上限 1 USDC）；`exact` 沒有 Exit 與爭議保障，且不受委託額度限制 | `policy.exact` |
| 可 | 預設 | 以 `quote()` 詢價（不圈存、不簽名、不補充餘額）再決定是否開會話 | `Agent.quote` |

### B.2 供應商（`sdk/provider`）

**接單檢查的順序**：下表是供應商中介層（`sdk/provider/index.js` 的 `handle`、`sdk/common/credential.js` 的 `verifyPaymentPayload`、`checkOnChain`、`checkExit`）處理一個帶 `PAYMENT-SIGNATURE` 的請求時實際的檢查順序，第一個失敗的檢查決定回應。規則本身分散在 §0.6、§15、§18.1 C、C.3.1，這裡只排順序。便宜的離線檢查在前、讀鏈在後，格式不合或過期的請求不會觸發 RPC 呼叫。HTTP 402 的回應同時帶 `PAYMENT-REQUIRED` 標頭（付款條件）；原因字串的意義見 C.3.1、C.3.2。

| 步驟 | 檢查 | 讀鏈 | 失敗時：HTTP 與 `error` | 級別 |
|---|---|---|---|---|
| 1 | 請求帶 `PAYMENT-SIGNATURE` | 否 | 402 `payment_required` | 必須 |
| 2 | 標頭可解碼，且有 `bytes32` 的 `macaroonId`（scheme 為 `exact` 時改走 §18.2 的路徑） | 否 | 402 `malformed_payment` | 必須 |
| 3 | 讀請求內容，不超過 `maxBodyBytes`（預設 1 MiB） | 否 | 413 `request body too large` | 應 |
| 4 | 步驟 4 至 10 只在這張憑證**首次出現**（store 沒有這個 `macaroonId`）時做。格式：`x402Version` 為 2、scheme 是 `settle402-batch`（或舊名）、網路是 `eip155:<chainId>`、`payload` 含 `authorization`、`signature`、`gatewayAttestation`；任何解析例外（位址、數字、簽名格式不合）也歸這一類 | 否 | 402 `unsupported_version`、`unsupported_scheme`、`unsupported_network`、`malformed_payload`（依此順序；解析例外為 `malformed_payload: <訊息>`） | 必須 |
| 5 | 與自己對照：`authorization.chainId` 是這條鏈；`authorization.provider` 是自己；`accepted.payTo` 等於 `authorization.provider`，且 `0 < accepted.amount ≤ maxCap`；`accepted.asset` 是 USDC；`accepted.extra.vault` 有提供時必須是自己信任的 Vault | 否 | 402 `wrong_chain`、`wrong_recipient`、`accepted_mismatch`、`unsupported_asset`、`wrong_vault`（依此順序） | 必須 |
| 6 | 時間與額度：`expiresAt > now`；`expiresAt ≤ now + 3600 + 300 秒`（`maxCredentialTtlSeconds`，預設啟用）；`maxCap ≥` 這次價格 | 否 | 402 `expired`、`ttl_too_long`、`insufficient_cap` | 必須 |
| 7 | 簽名還原：還原者必須是 `authorization.user`；供應商宣告 `delegatedSigners` 時，還原者可以是別人，由步驟 9 確認它是已登記的委派金鑰（離線只還原，不證明） | 否 | 402 `invalid_user_signature` | 必須 |
| 8 | 還原附署者，並對照 `attestationSigners`（見下；呼叫端提供時才做，供應商中介層不提供） | 否 | 402 `invalid_attestation` | 可 |
| 9 | 讀鏈（`checkOnChain`）：附署者在 `Vault.isValidAttestationSigner`；`Vault.isSettled(macaroonId)` 為否；委派簽名者另讀委託：已登記的委派金鑰，且擁有者、單張上限、期限、撤銷界線、剩餘額度都通過（只是輔助判斷，§5.1） | 是 | 402 `invalid_attestation`、`already_settled`、`invalid_user_signature` 或 `mandate_*`（依此順序）；讀不到鏈：503 `chain_unavailable` | 必須 |
| 10 | 付款帳戶沒有進行中的 Exit（`checkExit`；設定 `exitManager` 才做，預設不設定，§0.6） | 是 | 402 `payer_exit_active`；讀不到鏈：503 `chain_unavailable` | 必須（需設定 `exitManager`） |
| 11 | 通過 4 至 10 才建立會話並存進 store；之後同一張憑證的呼叫從這裡開始。`signature` 或 `gatewayAttestation` 與已存的不同；會話已關閉；距離到期不足 `closeBeforeExpirySeconds`（預設 60 秒） | 否 | 402 `payment_mismatch`、`session_closed`、`credential_expiring` | 必須 |
| 12 | 會話金鑰與 `Voucher`（`requireSession` 預設開啟；金鑰一旦綁定，每次呼叫都須有 `Voucher`）；`requireSession: false` 且沒有 `Voucher` 時，由供應商自己累計並檢查 `maxCap` | 否 | 402 `session_required`、`session_*`、`session_expired`、`voucher_required`、`voucher_*`（A.5）；沒有會話金鑰、也沒有 `Voucher` 時另走一條路徑：402 `cap_exhausted` | 必須 |
| 13 | E2EE：請求若是 E2EE 內容，解密並核對脈絡；`requireE2ee` 時要求加密 | 否 | 415 `e2ee_not_supported`；400 `e2ee_decrypt_failed`、`e2ee_required`、`malformed_json` | 可 |
| 14 | 執行服務；只有 2xx／3xx 才計費、簽 `Receipt` 並寫入 store | 否 | 服務自己的狀態碼（失敗不計費）；逾時 504 `handler_timeout` | 必須 |

`attestationSigners`（`verifyPaymentPayload` 的 `expect.attestationSigners`）是呼叫端已知有效的附署者位址陣列，來源可以是 Gateway 的 `GET /x402/supported`（`signers[network]`，§18.1 D），或自己快取的 `Vault.isValidAttestationSigner` 結果。提供時，還原出的附署者不在陣列內就在離線階段以 `invalid_attestation` 拒絕（步驟 8）；省略時不做這項離線檢查，改由步驟 9 讀鏈。陣列只是快取：Vault 的有效附署者集合會因 owner 新增或撤銷而改變，它不能取代步驟 9；供應商中介層不傳這個欄位，一律讀鏈。

下表是逐項要求，含不在請求路徑上的項目：

| 級別 | 類別 | 檢查 | 依據 |
|---|---|---|---|
| 必須 | 協議 | 離線檢查憑證（不讀鏈；步驟 4 至 7）：`x402Version` 為 2、scheme 與網路相符、`authorization.chainId` 與 `provider` 是自己、`accepted.payTo` 等於 `authorization.provider`、`0 < accepted.amount ≤ maxCap`、`accepted.asset` 是 USDC、`expiresAt > now`、`maxCap` 不小於這次價格、簽名還原者是 `authorization.user`（或宣告 `delegatedSigners` 後的已登記委派金鑰） | `verifyPaymentPayload` |
| 必須 | 協議 | 讀鏈確認（步驟 9）附署者在 Vault 的有效集合（`isValidAttestationSigner`）且這張憑證尚未結算（`isSettled`）；讀不到鏈時回 503、不接單，不當成通過 | `checkOnChain`；`createProvider` 的 `chain_unavailable` |
| 必須 | 協議 | 憑證 TTL 檢查：`expiresAt ≤ 現在 + 3600 秒 + 300 秒時鐘誤差`（`ttl_too_long`）。期限更長的憑證，結算期限可能晚於付款帳戶 Exit 的 `claimableAt`，Exit 挑戰保護不到它 | `maxCredentialTtlSeconds`（預設 3600） |
| 必須 | 協議 | Exit 檢查：設定 `exitManager`，新憑證首次出現時讀鏈確認付款帳戶沒有進行中的 Exit（`payer_exit_active`）。預設不設定，所以不設定就沒有這道檢查；與 TTL 檢查合用才能使收款不依賴 Gateway 挑戰（§0.6「供應商對 Gateway 的信任」） | `credential.checkExit`；`o.exitManager` |
| 必須 | 協議 | 同一張憑證只簽一份 `UsageReport`：簽名前先關閉會話，由 store 的 `signOnce` 保證只保存一份；重試只重送同一份。簽出兩個不同金額是可被罰沒的雙簽（§6.4） | `signOnce`；`close()` |
| 必須 | 協議 | 所有處理同一個供應商地址的行程共用同一個持久 store；store 遺失或各用各的，同一張憑證可能被當成新會話而簽出第二份不同金額的回報。沒有 `store` 時 SDK 拒絕啟動（`allowMemoryStore` 只供測試） | `createProvider`；`FileStore` |
| 必須 | 協議 | 累計用量與最新一張 `Voucher`、`Receipt` 在回應送出之前寫入 store（每次呼叫覆寫，SDK 不保存歷史；需要逐次證據者自行另存，§0.9）；只有 2xx／3xx 才計費並簽 `Receipt`，失敗的呼叫不計費、序號不前進 | `createProvider`（回應緩衝與 `finalize`） |
| 必須 | 協議 | 會話金鑰綁定後，每次呼叫都須有 `Voucher`（即使設定為也接受單純的持有者憑證）；`SessionKey` 的簽名者必須等於憑證的簽名者 | `requireSession`；`session_not_signed_by_payer` |
| 必須 | 協議 | 取得並持久保存結算證據包（§9）：回報成功時採用 Gateway 回傳的結算附署，其餘欄位以本地依收到的憑證與自己簽的回報組出，不讓外部回應改寫收款依據 | `close()`／`_report`；`credential.buildEvidence` |
| 必須 | 協議 | 憑證到期前（預設 60 秒）停止接單並回報；回報要在 `E + 15 分鐘` 內，Gateway 才會接受並簽結算附署；之後只能自行送鏈 | `closeBeforeExpirySeconds`；`REPORT_GRACE_SECONDS` |
| 必須 | 協議 | Gateway 不可達或拒絕回報時保留本地證據，並在 `settleDeadline`（`E + 4 小時`）前自行送鏈：有結算附署時取得後即可（階段一，合約沒有下限），沒有時只能在 `E + 2 小時` 之後（嚴格晚於）、`E + 4 小時` 之前（階段二，窗口只有 2 小時，錯過即失去該筆款項） | `settle.js` 的 `selfSettle`；`scripts/provider-settle.js` |
| 必須 | 預設 | 自行結算需要**常駐行程**：設定 `autoSettle`（付 gas 的帳戶、重試間隔）並定期呼叫 `tick()`；SDK 預設不會自動送鏈，未設定時必須自己呼叫 `settleOnChain`。預設在 `SETTLEMENT_GRACE`（階段一）結束後 60 秒才開始送、每 300 秒重試，且重試間隔必須長於等待收據的逾時 | `autoSettle`；`_autoSettle` |
| 應 | 協議 | 接受委託憑證時（`delegatedSigners`）讀鏈確認簽名者是已登記的委派金鑰，且靜態檢查（擁有者、單張上限、期限）、撤銷界線與剩餘額度通過；這只是輔助判斷，額度與撤銷在驗證之後仍可能改變，結算失敗的損失由供應商承擔（§5.1、§18.3）。自訂 `checkOnChain` 時必須自己處理 `delegated`，否則任何人簽的憑證都會被接受 | `checkDelegation`；`delegatedSigners` |
| 應 | 協議 | 接受前讀 `Vault.getUserBalance(payer)`，要求不小於 `maxCap`（時點檢查，不能排除其他憑證同時動用）；限制單張 `maxCap` 與同一付款人同時未結清的憑證數 | 無（SDK 只有 `minCap`，未封裝餘額讀取與上限） |
| 應 | 協議 | 自行結算的付 gas 帳戶保持足夠的原生代幣，並設定手續費上限與告警；交易的重送、加價與放棄依 §17，同一個帳戶同一時間只有一筆在途批次 | `settle.js`（§17 的狀態機） |
| 應 | 協議 | 留意 Vault 的附署者事件（`AttestationSignerRevoked`）：被撤銷的附署者簽的憑證不能結算 | 合約事件；SDK 未封裝 |
| 應 | 預設 | 在 Registry 註冊並質押；解除質押（`completeUnstake`）的四個條件需同時成立，見 §6.5；證據雜湊在證據期內以 `submitEvidence` 提交 | `Registry`；`Dispute` |
| 可 | 預設 | E2EE（`e2eePrivateKey`）、`suggestedCalls`、`idleCloseSeconds`、`maxBodyBytes` 等便利設定；`exact`（`createProvider` 的 `exact` 選項）；`requireSession: false`（只收持有者憑證，不建議） | `createProvider` 的選項 |

### B.3 Facilitator（Gateway 的 `/x402/*`，或第三方實作）

| 級別 | 類別 | 檢查 | 依據 |
|---|---|---|---|
| 必須 | 協議 | `verify` 與 `settle` 以請求中的 `paymentRequirements` 為準，不採信 payload 自述的 `accepted`；`accepted` 存在時其 `scheme` 與 `network` 必須相同 | `/x402/verify`；`exact.js` |
| 必須 | 協議 | `settle402-batch`：還原簽名者（必須是 `authorization.user`，或已登記的委派金鑰，§18.3）、`chainId`、收款方、圈存涵蓋價格、未過期、TTL 不超過 `MACAROON_MAX_TTL`、供應商是有效供應商；已附署者另驗附署者有效、帳本中仍為 `LOCKED` 且簽名相同 | `Backend/src/core/credential.js`；`/x402/verify` |
| 必須 | 協議 | `exact`：`asset` 是部署鏈的 USDC、`assetTransferMethod` 為 `eip3009`、簽名還原者等於 `from`、`to == payTo`、`value ≥ amount`、`validAfter ≤ 區塊時間`、`validBefore` 晚於區塊時間加最短有效期、授權在鏈上未使用、付款人餘額足夠，最後以代送者身分模擬 | `Backend/src/x402/exact.js` |
| 必須 | 協議 | 鏈上讀取失敗一律回 `chain_unavailable`，不當成通過 | `exact.js` |
| 必須 | 協議 | 一份授權只換一次交付：以 `(chainId, kind, account, authNonce)` 唯一鍵只建立一筆代送；同一份授權之後的 `settle` 回 `duplicate_settlement`，`verify` 回 `authorization_used`；服務成功之後才 `settle`，`settle` 成功才交付 | `RelayRequest` 唯一鍵；供應商中介層的 `exact` 流程 |
| 必須 | 協議 | 代送者不持有任何 Vault 角色，只收部署鏈的 USDC；收款方、金額、期限與 nonce 都在付款人簽名內，不可更改 | `config.validate`、`chain.verifyDeployment` |
| 應 | 預設 | 以金額上下限（預設 0.001～100 USDC）、付款人與 IP 限流、付款人排隊上限（預設 3）、每個 UTC 日的全體筆數預算（預設 2000）與 gas 價格上限限制 gas 補貼的濫用 | `X402_EXACT_*`、`GASLESS_MAX_PENDING_PER_ACCOUNT` |
| 應 | 預設 | `settle` 等待確認的上限（預設 20 秒）逾時回 `settlement_pending` 或 `settlement_queued`；客戶端拿不到內容，需簽新的授權（與官方 x402 相同） | `X402_EXACT_SETTLE_WAIT_MS` |

### B.4 第三方驗證者（資源伺服器與其他 facilitator，委派簽名的處理，§18.3）

| 級別 | 類別 | 檢查 | 依據 |
|---|---|---|---|
| 必須 | 協議 | 不支援委託憑證時**不要改任何程式**：沒有更新的驗證者把委派簽名的憑證判為簽名者不符而拒絕，這是安全的失敗方向，只是接不到委託模式的付款 | §18.3 |
| 必須 | 協議 | 支援時**不可以只放寬「簽名者 ≠ user」**：還原簽名永遠得出某個地址，任何人隨便簽的憑證都會通過。必須讀鏈確認簽名者就是已登記的委派金鑰（`Vault.getDelegateMandate(簽名者) ≠ 0`）且委託屬於 `user` | `checkDelegation` |
| 必須 | 協議 | 依 §5.1 的順序檢查委託：擁有者相符（11）、`maxCap ≤ maxPerLock`（12）、`expiresAt` 落在委託期間內（16）、已撤銷時不超過撤銷界線（14）、剩餘額度大於 0（15）；`validAfter` 尚未到（13）是暫時性，驗證時可以接受。讀不到鏈時拒絕，不當成通過 | `mandate.js` 的 `classifyDelegated` |
| 必須 | 協議 | 驗證結果的 `payer` 一律是 `authorization.user`（被扣款的帳戶），另外保存 `signer`；把 `payer` 當成簽名者的實作要改 | `verifyPaymentPayload` 的回傳 |
| 必須 | 協議 | `SessionKey` 的簽名者必須等於憑證的簽名者，不是 `payer`；委派金鑰不能替擁有者本人簽的憑證綁定會話 | `session.js` 的 `verifySessionKey` |
| 必須 | 協議 | 把委託驗證當作輔助判斷，不當成保證：額度可能在驗證之後被其他憑證用完，委託也可能在驗證之後才被撤銷；結算失敗（原因碼 11～16，只有 13 可重送）的損失由供應商承擔 | §5.1、§18.3 |
| 應 | 協議 | 結算原因碼表增加 11～16，13 視為暫時、其餘視為永久（重送也不會成功）；供應商側的證據包與 `SettlementItem` 格式不變 | `REJECT_REASONS`／`FINAL_REASONS` |
| 可 | 預設 | 僅在 402 宣告 `extra.delegatedSigners: true`，表示接受委派簽名的憑證 | `createProvider` 的 `delegatedSigners` |

### B.5 Gateway 營運者

| 級別 | 類別 | 檢查 | 依據 |
|---|---|---|---|
| 必須 | 協議 | 附署金鑰、出金簽署金鑰、送出者金鑰互不相同；Solver 金鑰與代送者金鑰同樣不得與它們相同。程式在啟動時檢查，重複即拒絕啟動。代送者預設與結算共用送出者金鑰（同一條 nonce 序列），設定 `GASLESS_RELAYER_KEY` 可分開 | `config.validate` |
| 必須 | 協議 | 啟動核對部署：每個 RPC 端點的 chainId 正確；Vault 的 USDC 與設定一致且為 6 位小數；`ROLE_DISPUTE` 與 `ROLE_EXIT` 持有者是設定的合約；`ROLE_PAYMENT_GATEWAY` 與 `ROLE_CROSS_CHAIN` 必須是零地址；附署金鑰在 Vault 的有效集合內；出金簽署金鑰等於 Vault 的 `withdrawSigner`；`MACAROON_MAX_TTL` 不大於鏈上 `MAX_MACAROON_TTL`；`REPORT_GRACE_SECONDS` 小於鏈上 `SETTLEMENT_GRACE`；後端 ABI 與 manifest 的 `abiVersion` 相符。任一不符拒絕啟動。這些只在 API、worker 與 Indexer 行程啟動時核對，執行期間 owner 的變更不會被察覺 | `chain.verifyDeployment` |
| 必須 | 協議 | 一個資料庫的帳本只對應一個 Vault 部署，重新部署必須使用新的資料庫（不符即拒絕啟動）；一份委託只由一個 Gateway 帳本簽發 | `assertLedgerMatchesDeployment`；§5.1 |
| 必須 | 協議 | `INDEXER_FINALITY` 使用 `safe` 或 `finalized`；生產環境不得設定為 `latest`；RPC 不支援時不降級 | `config.validate` |
| 必須 | 協議 | Indexer 停滯、有死信缺口、帳本高於鏈上、或帳戶有進行中的 Exit 時，停止簽發與出金（受影響帳戶或全部） | `guards.js`；`reconciliation` worker |
| 必須 | 協議 | 簽發前以鏈下帳本檢查可用餘額、供應商曝險；出金 proof 簽出前扣除全部鏈下保留並核對鏈上可用餘額；讀不到鏈時停止 | `issuanceService.js`；`withdrawService.js` |
| 必須 | 協議 | 回報成功時交出完整證據包，供應商才能離線結算；回報期限（`REPORT_GRACE_SECONDS`，預設 900 秒）內接受，之後拒絕並保存證據 | `settlementService.js` |
| 必須 | 協議 | 附署者輪替：撤銷舊金鑰前，等它簽過的憑證全部超過 `settleDeadline`，且由這些憑證產生的 Exit 挑戰需求已結束（§4）。撤銷會讓舊金鑰附署過的憑證不能再結算或挑戰 | §4；`Vault.revokeAttestationSigner` |
| 應 | 預設 | 私鑰目前從環境變數載入，沒有 HSM 或 KMS 整合；金鑰洩漏的損失上界見 §0.6。營運者應以主機層級的存取控制與告警補足 | `signer/index.js` |
| 應 | 預設 | 代送者金鑰的原生代幣餘額監控與 gas 價格上限（`GASLESS_MAX_GAS_PRICE_GWEI`，選填）；未設定上限時 gas 高漲期間代送者可能虧損，代送的總支出沒有鏈上上限（§13.5） | §13.5 |
| 應 | 預設 | 備援 RPC（`RPC_URL_FALLBACKS`）只用於區塊掃描，每一輪固定同一個端點；送交易與一切資金判斷固定用主要端點，不使用 `FallbackProvider`（§10） | `chain/index.js`、`scanEndpoints.js` |
| 應 | 預設 | 每個 UTC 日的免費代送預算與每帳戶上限：出金代送預設每帳戶 24 小時 5 次、全體每日 1000 次；委託登記與撤銷各 500 次；每帳戶排隊上限 3 | §13.3、§5.1 |
| 應 | 預設 | `ADMIN_API_KEY` 只保護營運端點（指標、死信、對帳），沒有任何資金權力；未設定時這些端點一律不可用。告警 webhook 必須是 https（本機可用 http） | `requireAdmin`；`config.validate` |
| 可 | 預設 | 結算批次大小（預設 50，啟動時依單筆交易的 gas 與 calldata 上限檢查）、每輪最多批數（40）、結算間隔（每小時）、憑證 TTL（預設 600 秒、範圍 60～3600 秒；委派金鑰簽的上限 900 秒） | §2 |

### B.6 金鑰失效處置

§0.6 列了各金鑰被入侵時的損失上界；這一節補上「怎麼發現、怎麼止血、止血對誠實的使用者與供應商有什麼代價」。只列程式與合約支援的處置；沒有的偵測或處置明說「沒有」，不以營運慣例代替。

**共通事實**：

- Gateway 的 API、worker 與 Indexer 行程只在**啟動時**核對部署（`chain.verifyDeployment`）：附署金鑰必須在 Vault 的有效附署者集合內，出金簽署金鑰必須等於 Vault 的 `withdrawSigner`，不符就拒絕啟動。執行期間 owner 換掉或撤銷金鑰，執行中的行程**不會察覺**，也不會熱載入新金鑰（金鑰只在 `signer.init()` 讀一次）。所以更換金鑰的流程是「鏈上先換 → 更新環境變數 → 重啟」，重啟之前 Gateway 仍以舊金鑰簽名。
- 鏈上特權事件（`Paused`、`Upgraded`、`OwnershipTransferred`、`WithdrawSignerUpdated`、`AttestationSignerUpdated`、`AttestationSignerRevoked`、`AuthorizedContractUpdated`、`TreasuryWithdrawn`、各合約的參數設定事件）由 Indexer 記為治理事件並告警。限制：Indexer 只處理 finality 區塊（預設 `safe`，Base Sepolia 實測落後約 20～37 分鐘，§12.8）；webhook 只有設定 `ALERT_WEBHOOK_URL` 才送，且所有治理事件共用同一個節流類別（預設 300 秒內只送第一則，其餘只寫日誌）。
- Gateway 沒有凍結帳戶、供應商或憑證的營運 API（管理端點只有指標、死信與對帳，§B.5）。
- 私鑰目前從環境變數載入，沒有 HSM 或 KMS 整合（§B.5）。

| 金鑰 | 攻擊者能做什麼 | 損失上界 | 偵測 |
|---|---|---|---|
| Gateway 附署金鑰 | 對使用者已簽的任何 `LockAuthorization` 簽圈存附署，對任意金額簽結算附署，不受鏈下帳本約束。不能單獨扣款：每筆結算仍需使用者與供應商簽名 | 供應商：已接受而無法結算的憑證的 `Σ maxCap`（以餘額不足的 `INSUFFICIENT_BALANCE` 失敗）。使用者：其簽出的 `LockAuthorization` 的 `Σ maxCap`（§0.6） | 程式有：Indexer 的 `settlement_without_ticket`（鏈上結算了 Gateway 沒簽發過的憑證）、`equivocation_detected`、`settlement_after_release` 告警。**沒有**：超額附署的典型情形只在鏈上留下 `SettlementItemRejected`（`INSUFFICIENT_BALANCE`），Gateway 對未知憑證的這個事件直接略過、不告警；簽名服務也不記錄簽出的附署數量。供應商可自己讀 `Vault.getUserBalance`（SDK 沒有封裝，§0.6） |
| Gateway 出金簽署金鑰 | 簽任何帳戶、任何金額的 `WithdrawProof`（不扣鏈下圈存）。直接出金只有帳戶本人能送；代送出金另需帳戶 2 小時內對 `WithdrawRequest` 的簽名；款項只付帳戶本人（例外見 §13.5） | 與其配合的帳戶可提走已被圈存的餘額：該帳戶未結清憑證的 `Σ maxCap`；金額受鏈上可用餘額與（有設定時的）每日出金上限限制（§0.6） | 程式有：Indexer 的 `withdrawal_without_pending_proof`（鏈上出現 Gateway 沒有待用紀錄的出金，等 finality 才發）；簽名服務對**自己簽出**的 proof 有單筆（預設 10,000 USDC）與 24 小時累計（預設 100,000 USDC）閾值告警，因此偵測不到外部以洩漏金鑰自簽的 proof。**沒有**：執行中偵測 Vault 的 `withdrawSigner` 被換掉 |
| 結算送出者、代送者金鑰（`SETTLEMENT_POSTER_KEY`、`GASLESS_RELAYER_KEY`、`GASLESS_SOURCE_RELAYER_KEY`） | 無鏈上特權：只能花掉金鑰內的原生代幣、搶先送出已公開的簽名交易（結果與 Gateway 送出相同）、佔用 nonce 使 Gateway 的在途交易被判為被取代；使用者簽名內的手續費收款人就是代送者地址，持有該金鑰者可取走已收與之後收到的手續費 | 金鑰內的原生代幣加上已收的手續費。沒有任何資金權限（§0.6、§1） | 程式有：送出者或代送者餘額不足時 `insufficient_funds` 告警（只在耗盡之後）。**沒有**：餘額監控（§B.5 列為營運者的責任）、對異常外送的偵測 |
| 支出委託的委派金鑰 | 在擁有者簽的 `SpendingMandate` 額度內代簽 `LockAuthorization`（`user` 仍是擁有者）與 `SessionKey`；簽不出擁有者的出金請求或 EIP-3009 | 擁有者所有有效委託的 `totalCap` 加總（合約強制）；`exact` 付款不涵蓋（§5.1） | 程式有：Gateway 簽發時依政策限制（供應商允許清單、每小時簽發張數）、零回報憑證占用額度超過 50% 時告警（`MANDATE_ZERO_REPORT_ALERT_RATIO`）、額度對帳發現鏈上已用額度大於鏡像時暫停該委託並告警。**沒有**：偵測「委派金鑰在代理服務以外被使用」 |
| owner | 升級任何可升級合約、指派 Vault 角色、換掉附署者與出金簽署者、`pause`、`withdrawTreasury`、仲裁（§0.7） | 全部：測試網單一 EOA、無 timelock、無多簽，可即時取走資金（§0.6、§0.7）。DepositRouter、SourceRouter 沒有 owner、不可升級 | 程式有：上列治理事件的告警（有上述的延遲與節流限制）。**沒有**：任何在特權操作生效前讓使用者退出的延遲 |
| 供應商金鑰 | 簽 `UsageReport`（Gateway 在回報期限內接受）、向 Gateway 申請出金 proof、`Registry` 的 `updateProvider`、`initiateUnstake`、`completeUnstake`、對爭議 `submitEvidence` | 該供應商的 Vault 餘額與質押。攻擊者簽的另一份金額會與誠實供應商對同一憑證的簽名構成雙簽，任何人可舉證罰沒其質押（§6.4） | **沒有**。鏈上事件看起來與本人操作相同 |
| 使用者金鑰 | 簽 `LockAuthorization`、`WithdrawRequest`，`requestExit`、`cancelExit`、`finalizeExit`，撤銷委託 | 該帳戶的 Vault 餘額與錢包內的 USDC；已簽的授權不可撤回（§1） | **沒有** |

**止血步驟與對誠實方的影響**（順序即建議的執行順序；「建議順序」是依下列程式行為推得）：

| 金鑰 | 止血步驟 | 對誠實使用者與供應商的影響與持續時間 |
|---|---|---|
| 附署金鑰 | 1. owner `Vault.setAttestationSigner(新)`：新增並切換簽發者，舊金鑰**仍然有效**，攻擊者尚未被擋。必須先做：Gateway 啟動核對要求自己的金鑰在有效集合內，且 `revokeAttestationSigner` 不能撤銷使用中的金鑰（`Vault__SignerInUse`）。2. 把新金鑰設為 `ATTESTATION_SIGNER_KEY`，重啟 API 與 worker。3. 決定是否 `revokeAttestationSigner(舊)`，見下 | 步驟 1、2：無影響。步驟 3 的取捨見下表 |
| 出金簽署金鑰 | 1. （選用）owner `Vault.pause()`：立即擋下四個出金函式，Exit 不受影響（簽名服務的告警文字即建議此步）。2. owner `Vault.setWithdrawSigner(新)`：Vault 只認目前的簽署金鑰，舊金鑰簽出而尚未使用的 proof 立即失效。3. 把新金鑰設為 `WITHDRAW_SIGNER_KEY`，重啟 API。4. `Vault.unpause()`。（選用）`setDailyWithdrawLimit` 設小值可限流，但誠實帳戶同樣受限 | 所有尚未使用的 proof 立即失效（含誠實帳戶手上的）；帳本的 `WITHDRAW_PENDING` 在 proof 到期（簽發後 1 小時）加 5 分鐘、且 finality 區塊時間超過後由 `reclaimCron` 退回可用餘額，帳戶之後再申請新 proof。步驟 3 之前 Gateway 仍以舊金鑰簽出無效的 proof。暫停期間所有一般出金（含誠實帳戶）被擋，直接 `deposit` 與 `registerMandate` 也被擋；`depositFor`、`postSettlement`、Exit、`revokeMandate` 照常 |
| 結算送出者、代送者金鑰 | 換新金鑰並充值，重啟 worker；鏈上不需要任何動作。舊地址不能再當手續費收款人：新請求的收款人是新地址，已受理的請求其簽名內的收款人仍是舊地址 | Gateway 不結算、不代送 Gasless，直到新金鑰上線。供應商可自行結算（`E + 2 小時` 之後，§0.10.1）；使用者的入金可自行送交易。更換時若有在途交易，建議先讓它們結案（程式沒有專門處理換金鑰時的在途紀錄，未驗證） |
| 委派金鑰 | 1. 擁有者以新版本的 `AgentPolicy`（現行版本加 1）把允許清單改成空白：不需要 gas、立即擋下 Gateway 的新簽發，但只擋得住「只有代理服務被入侵」的情形。2. 擁有者自送 `revokeMandate`，或簽 `RevokeMandate` 交給任何人送 `revokeMandateFor`（不需要 Gateway，不需要 ETH）。3. 需要繼續使用代理時，以**新的委派金鑰**登記新委託：一把委派金鑰只能登記一次，撤銷也不能重用 | 撤銷界線內（`auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE`）的憑證仍可結算，最晚約撤銷後 5 小時 10 分；已用額度不回沖（§5.1）。代理在新委託登記前不能自主付款 |
| owner | 合約沒有補救：若合法持有人還控制著金鑰，可對五個可升級合約各自 `transferOwnership`（單步移轉）；金鑰已在攻擊者手上時沒有任何鏈上手段 | 使用者可 Exit（至少 13 小時），但 owner 可即時改寫角色或升級，來不及；見 §0.6、§0.7 |
| 供應商金鑰 | 合約沒有金鑰輪替，也沒有取消解質押的函式。能做的只有與攻擊者賽跑：1. 對 Gateway 申請出金 proof，或 `ExitManager.requestExit`（攻擊者以同一把金鑰可 `cancelExit`）。2. `Registry.updateProvider(…, false, …)` 下架，Gateway 不再對它簽發新憑證；`initiateUnstake` 之後 `updateProvider(…, true)` 會 revert（`Registry__InCooldown`）。3. 另以新地址註冊為供應商，並在鏈外通知使用者 | 質押 7 天冷卻後，誰先呼叫 `completeUnstake` 誰領走，合約不區分；進行中的結算與爭議照常 |
| 使用者金鑰 | 沒有輪替與凍結。唯一的賽跑手段是搶先領出：向 Gateway 申請出金 proof（最低 1 USDC，帳戶有進行中的 Exit 時不簽）或 Exit（攻擊者同樣可 `cancelExit`） | 無法保證 |

**附署金鑰：撤銷舊金鑰的取捨**（撤銷以金鑰為單位，沒有部分撤銷）：

| 選擇 | 攻擊者 | 誠實方 |
|---|---|---|
| 只 `setAttestationSigner`，不撤銷 | 舊金鑰繼續有效，可持續為使用者簽過的授權附署；損失上界仍在累積 | 無影響 |
| 換新後立即 `revokeAttestationSigner(舊)` | 立即不能再附署、結算或挑戰 | 舊金鑰附署過、尚未上鏈的**誠實**憑證全部不能結算，也不能用於 Exit 挑戰。供應商已回報但尚未上鏈的款項，過 `settleDeadline` 後由 `expiryCron` 反向沖銷，供應商承擔損失；未回報者的圈存到期後釋放，使用者資金不受影響。供應商 SDK 讀鏈驗證附署者，會立刻拒收舊金鑰簽的憑證。影響持續到這些憑證都過 `settleDeadline`（Gateway 簽發的憑證最晚簽發後 5 小時）。撤銷前可先等待每小時一批的結算把已回報的項目送完（§9） |
| 等舊憑證都過期再撤銷（§4 的輪替政策） | 攻擊者持續到那時 | 無影響 |

## 附錄 C 錯誤碼總表

### C.1 Gateway 業務錯誤碼

來源：`Backend/src/core/errors.js`。回應本文為 `{ "code": <數字碼>, "message": "<英文訊息>", "requestId": "<請求 ID>", ...附加欄位 }`，HTTP 狀態如表。
欄位定義見 [Gateway API 規格](Gateway_interface.yaml)。

「重試」欄的意義：**是**＝暫時性，等待後原樣重送可能成功；**否**＝原樣重送結果不會變，需要修改請求（例如重新簽名）；**視原因**＝取決於外部狀態（入金、Indexer 追上、營運方處理等），狀態改變後才可能成功。
含資金效果的請求（入金、出金、簽發、回報）在收到 `INTERNAL` 或逾時後，應先查詢狀態再決定是否重送，不要盲目重送。

**請求與簽名**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `BAD_REQUEST` | 40001 | 400 | 否 | 請求格式錯誤（缺欄位、JSON 無法解析、游標無效等） |
| `INVALID_ADDRESS` | 40010 | 400 | 否 | 位址不是合法位址（或不符 EIP-55 校驗和） |
| `INVALID_AMOUNT` | 40011 | 400 | 否 | 金額不是正的十進位整數字串（USDC 最小單位）或超出範圍 |
| `INVALID_SIGNATURE` | 40013 | 400 | 否 | EIP-712 簽名無法還原、格式錯誤，或簽名者與欄位中的位址不符（委託登記與撤銷、供應商商家資料） |
| `INVALID_PROVIDER_SIG` | 40014 | 400 | 否 | 供應商對 `UsageReport` 的簽名無效，或簽名者不是這張憑證的供應商 |
| `UNSUPPORTED_CHAIN` | 40016 | 400 | 否 | `chainId` 不是這個 Gateway 的部署鏈 |
| `INVALID_LOCK_AUTH` | 40017 | 400 | 視原因 | `LockAuthorization` 的簽名者不是 `user`（或不是已登記的委派金鑰），或欄位超出範圍。委派簽名而 Indexer 尚未鏡像委託登記時也回這個碼，鏡像追上後可成功；簽名本身錯誤則否 |
| `REPLAYED_REQUEST` | 40018 | 409 | 否 | 這份已簽名的請求（出金請求或 EIP-3009 授權）已使用過；需簽新的請求 |
| `PREPARE_NOT_FOUND` | 40019 | 400 | 否 | 找不到對應的 `prepare`（已過期、已簽發或參數不符）；需重新 `prepare` |

**餘額與額度**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `INSUFFICIENT_BALANCE` | 40012 | 402 | 視原因 | 可動用餘額不足（簽發圈存或出金）；入金到帳或圈存釋放後可成功 |
| `AMOUNT_EXCEEDS_CAP` | 40015 | 400 | 否 | 回報金額超過圈存上限；有效簽名仍被保存為證據 |
| `DAILY_LIMIT_EXCEEDED` | 40043 | 400 | — | 保留，目前沒有程式丟出（每日上限由 Vault 在鏈上強制） |
| `BELOW_MIN_WITHDRAW` | 40044 | 400 | 否 | 低於最低出金金額 |
| `EXCEEDS_ONCHAIN_BALANCE` | 40047 | 402 | 是 | 出金金額超過鏈上已結算的餘額（扣除已承諾的出金）；下一輪結算批次（每小時）後重試 |
| `ACCOUNT_DEFICIT` | 40048 | 409 | 視原因 | 帳戶的可動用餘額為負值，待對帳處理，這段期間資金操作被擋 |
| `EXIT_IN_PROGRESS` | 40049 | 409 | 視原因 | 帳戶有進行中的 Exit，暫停簽發與出金，直到 Exit 完成或取消 |
| `PROVIDER_EXPOSURE_LIMIT` | 40050 | 403 | 視原因 | 供應商的未結算曝險達到質押相關的上限；曝險下降或質押增加後可成功（回應帶額度資訊） |
| `FEE_TOO_LOW` | 40051 | 400 | 否 | Gasless 簽名中的手續費低於目前下限；回應帶 `minFee`，需以新手續費重簽 |
| `AUTHORIZATION_WINDOW` | 40052 | 400 | 視原因 | 授權尚未生效（`validAfter` 未到）或有效期太短來不及代送；出金請求的時間戳太新時亦同。前者等待後可成功，後者需重簽 |
| `INSUFFICIENT_WALLET_BALANCE` | 40053 | 402 | 視原因 | 付款人錢包的 USDC 少於授權金額（回應帶 `balance`）；補足後可成功 |
| `NO_ROUTE` | 40054 | 400 | 視原因 | 找不到這個代幣換成 USDC 的路徑；換代幣或等流動性改變 |
| `UNKNOWN_SOURCE_CHAIN` | 40055 | 400 | 否 | `sourceChainId` 不是已設定的跨鏈來源鏈（回應帶可用的 `sourceChainIds`） |
| `SOURCE_CHAIN_REQUIRED` | 40056 | 400 | 否 | 這個部署有多條來源鏈，必須帶 `sourceChainId` |

**供應商與爭議**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `PROVIDER_INACTIVE` | 40020 | 403 | 視原因 | 供應商未註冊、已停用或在解質押冷卻期；註冊或冷卻結束後可成功 |
| `PROVIDER_FROZEN` | 40031 | 403 | — | 保留，目前沒有程式丟出（爭議改為只保留爭議金額） |

**不存在**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `CREDENTIAL_NOT_FOUND` | 40401 | 404 | 否 | 找不到憑證（含尚未簽發的 `PREPARED` 與已取消者），或找不到爭議 |
| `PROVIDER_NOT_FOUND` | 40402 | 404 | 視原因 | 找不到供應商（尚未註冊或 Indexer 尚未追上） |
| `DEPOSIT_NOT_FOUND` | 40404 | 404 | 視原因 | 找不到跨鏈入金；來源鏈的燒毀尚未被 Gateway 偵測到時，稍後可查到 |
| `RELAY_NOT_FOUND` | 40405 | 404 | 否 | 找不到代送請求 |
| `MANDATE_NOT_FOUND` | 40406 | 404 | 視原因 | 找不到支出委託，或尚未登記（Indexer 尚未鏡像）；登記後可成功 |
| `POLICY_NOT_FOUND` | 40407 | 404 | 否 | 這份委託尚未上傳政策 |

**衝突與冪等**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `ALREADY_SETTLED` | 40901 | 409 | — | 保留，目前沒有程式丟出（重複結算由合約以 `macaroonId` 去重） |
| `NONCE_USED` | 40902 | 409 | 否 | 出金的鏈上 nonce 領先帳本，需人工檢視（回應文字即說明） |
| `CREDENTIAL_REPORT_CLOSED` | 40905 | 409 | 否 | 這張憑證的回報窗口已關閉（狀態不是 `LOCKED`，或已過 `expiresAt + REPORT_GRACE`）；有效簽名仍保存為證據 |
| `DUPLICATE_CREDENTIAL` | 40906 | 409 | 否 | 已有同 ID 的憑證（或並行簽發撞到唯一鍵） |
| `CONFLICTING_REPORT` | 40907 | 409 | 否 | 同一憑證已回報另一個金額；兩份簽名都保存，可用於雙簽罰沒（§6.4）。回應帶已接受的金額 |
| `LEGACY_CREDENTIAL` | 40908 | 409 | 否 | 這張憑證屬於舊部署，不能在這裡處理 |
| `RECONCILIATION_HOLD` | 40909 | 409 | 視原因 | 對帳發現帳本高於鏈上餘額（或讀不到鏈上值），簽發與出金暫停至對帳解除（回應帶 `reason`、`scope`） |

**支出委託與代理政策**（回應另帶 `error`：小寫蛇形的原因，通常等於名稱的小寫，例如 `mandate_revoked`；有些另帶 `reason`、`expected`、`remaining` 等欄位）

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `INVALID_MANDATE` | 40057 | 400 | 否 | 委託欄位或時間窗無效（含 `registerBy` 離現在太近而來不及代送）；`reason` 為細項 |
| `MANDATE_INVALID` | 40058 | 400 | 否 | 憑證超出委託的單張上限或時間界線，或委託已到期；`reason` 為 `cap_per_lock`、`time_bound`、`mandate_expired` |
| `INVALID_POLICY` | 40059 | 400 | 否 | 政策文件無效，或 `owner` 與委託的擁有者不符 |
| `ISSUED_IN_FUTURE` | 40060 | 400 | 否 | 政策或商家資料的 `issuedAt` 比伺服器時間晚太多（超過 300 秒）；修正時間後重簽 |
| `MANDATE_QUOTA_EXCEEDED` | 40306 | 403 | 視原因 | 委託的剩餘額度（扣除占用）小於這張憑證的 `maxCap`；占用釋放後可成功（回應帶 `remaining`） |
| `POLICY_MISSING` | 40307 | 403 | 否 | 委託沒有現行政策，拒絕簽發；需先上傳政策 |
| `PROVIDER_NOT_ALLOWED` | 40308 | 403 | 否 | 供應商不在政策的允許清單內（空清單即緊急停用）；需更新政策 |
| `MANDATE_REVOKED` | 40910 | 409 | 否 | 委託已撤銷（鏡像或鏈上） |
| `MANDATE_PAUSED` | 40911 | 409 | 視原因 | 這份委託的簽發因額度對帳暫停（回應帶 `reason`、`scope`），對帳解除後可成功 |
| `MANDATE_NOT_YET_VALID` | 40912 | 409 | 是 | 委託尚未生效（`validAfter` 未到）；到時間後可成功（回應帶 `validAfter`） |
| `DELEGATE_USED` | 40913 | 409 | 否 | 這把委派金鑰已登記在另一份委託，一把金鑰只能登記一次 |
| `VERSION_MISMATCH` | 40914 | 409 | 否 | 政策或商家資料的版本必須恰為現行版本加 1；以回應的 `expected` 重簽 |

**認證**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `UNAUTHORIZED` | 40100 | 401 | 否 | `AuthQuery` 標頭缺少、時間戳超出窗口或簽名無效；重新簽名並校正時鐘 |
| `FORBIDDEN` | 40300 | 403 | 否 | 帳戶不是這筆資源的當事人 |

**限流與系統**

| 名稱 | 碼 | HTTP | 重試 | 說明 |
|---|---|---|---|---|
| `RATE_LIMITED` | 42901 | 429 | 是 | 超過速率限制；依回應標頭 `Retry-After` 等待 |
| `RELAY_LIMIT_REACHED` | 42902 | 429 | 視原因 | 這個帳戶的代送名額用完，或全體當日預算用完；排隊清空或隔日後可成功，也可改為自行送交易 |
| `POLICY_RATE_LIMITED` | 42903 | 429 | 是 | 政策的每小時簽發張數已達上限（`scope` 為 `mandate` 或 `provider`）；下一個窗口後可成功 |
| `INTERNAL` | 50000 | 500 | 視原因 | 未預期的內部錯誤（細節不外洩）；含資金效果的請求先查狀態再重送 |
| `REDIS_UNAVAILABLE` | 50001 | 500 | 是 | 限流器不可用，寫入操作暫停；恢復後可成功 |
| `SIGNER_UNAVAILABLE` | 50002 | 500 | — | 保留，目前沒有程式丟出（金鑰未設定時丟出一般錯誤 50000） |
| `FEATURE_DISABLED` | 50003 | 501 | 否 | 這個部署沒有啟用該功能（Gasless 出金、跨鏈入金、委託代送、來源鏈沒有 SourceRouter） |
| `CHAIN_UNAVAILABLE` | 50301 | 503 | 是 | 鏈上狀態暫時讀不到，資金操作暫停 |
| `SYNC_DEGRADED` | 50302 | 503 | 視原因 | Indexer 停滯、最近一輪出錯，或有未解決的缺口涉及這個帳戶，資金操作暫停；Indexer 恢復後可成功 |
| `SOURCE_CHAIN_UNAVAILABLE` | 50303 | 503 | 視原因 | 這條來源鏈目前不可用（RPC 無法驗證或啟動時已停用）；回應帶 `status`、`reason` |
| `MANDATE_STATUS_UNAVAILABLE` | 50304 | 503 | 是 | 讀不到委託的鏈上撤銷狀態，委派簽發暫停 |

**不在 `errors.js` 表內的回應**：

| 碼 | HTTP | 說明 |
|---|---|---|
| 40400 | 404 | 路徑不存在（`Backend/src/api/server.js`） |
| 41300 | 413 | 請求本文超過 512 KB（`Backend/src/api/middlewares/index.js`） |

已移除、不要重新使用的碼：40030、40040、40041、40042、40045、40046、40403、40903、40904（`errors.js` 檔頭註記）。

### C.2 Facilitator（`/x402/verify`、`/x402/settle`）

兩個端點以 HTTP 200 回傳 x402 v2 的 `VerifyResponse` 與 `SettleResponse`；驗證失敗放在 `isValid: false` 與 `invalidReason`、`success: false` 與 `errorReason`，不是 HTTP 錯誤。
原因字串為 snake_case，與 C.1 的名稱不同命名空間。限流等在進入處理前被擋下的請求仍回 C.1 的 HTTP 錯誤（`RATE_LIMITED` 42901）。
`/x402/settle` 在 `exact` 受理階段另可能丟出 C.1 的 `RATE_LIMITED`（42901）與 `RELAY_LIMIT_REACHED`（42902），以 HTTP 429 回傳。

#### C.2.1 `settle402-batch`

| `invalidReason`／`errorReason` | 端點 | 重試 | 意義 |
|---|---|---|---|
| `unsupported_version` | verify | 否 | `x402Version` 不是 2 |
| `missing_payment_requirements` | verify | 否 | 請求沒有 `paymentRequirements` |
| `unsupported_scheme` | verify | 否 | scheme 不是 `settle402-batch`（或過渡期舊名 `batch-settlement`）或 `exact` |
| `unsupported_network` | verify | 否 | `network` 不是這個部署的 CAIP-2，或 `authorization.chainId` 不是部署鏈（SDK 對後者為 `wrong_chain`） |
| `invalid_payment_requirements` | verify | 否 | `payTo` 不是位址，或 `amount` 不是十進位整數字串 |
| `unsupported_asset` | verify | 否 | `asset` 不是這個部署的 USDC |
| `malformed_payload` | verify | 否 | 缺 `authorization` 或 `signature`，或欄位無法解析 |
| `invalid_signature` | verify | 否 | 簽名者不是 `authorization.user`，也不是登記給它的委派金鑰；委派簽名卻沒有 `gatewayAttestation` 亦同（SDK 為 `invalid_user_signature`） |
| `recipient_mismatch` | verify | 否 | `authorization.provider` 與 `paymentRequirements.payTo` 不同（SDK 為 `wrong_recipient`） |
| `insufficient_amount` | verify | 否 | 圈存上限小於 `paymentRequirements.amount`（SDK 為 `insufficient_cap`） |
| `expired` | verify | 否 | `expiresAt` 已過 |
| `ttl_too_long` | verify | 否 | `expiresAt` 比現在晚超過 `MACAROON_MAX_TTL` |
| `provider_inactive` | verify | 視原因 | 供應商未註冊、停用或在冷卻期（SDK 沒有這項，它不讀 Registry） |
| `invalid_attestation` | verify | 否 | 附署無法還原，或附署者既非 Gateway 的附署者、也不在 Vault 的有效集合 |
| `credential_not_active` | verify | 否 | 帳本中這張憑證不是 `LOCKED`、是舊部署的憑證、簽名與簽發紀錄不同，或（委託憑證）委託與簽名者不符（SDK 的 `already_settled` 是讀鏈判斷，語意不同） |
| `mandate_revoked` | verify | 否 | 委託已撤銷（鏡像或鏈上最新狀態） |
| `mandate_invalid` | verify | 否 | 委託憑證的期限不在委託的時間界線內 |
| `chain_unavailable` | verify | 是 | 讀不到委託的鏈上撤銷狀態 |
| `duplicate_commitment` | verify | 否 | 尚未簽發的憑證，但這個 ID 已存在 |
| `insufficient_funds` | verify | 視原因 | 尚未簽發的憑證，可動用餘額不足 |
| 簽發階段錯誤的小寫鍵名（例如 `insufficient_balance`、`provider_exposure_limit`、`invalid_lock_auth`、`exit_in_progress`） | settle | 依 C.1 | verify 通過後 `issuance.issue` 丟出的 `ApiError`，`errorReason` 是 C.1 名稱的小寫；重試語意同 C.1 對應列 |

#### C.2.2 `exact`（`Backend/src/x402/exact.js`）

`verify` 的 `invalidReason`（鏈上讀取失敗一律 `chain_unavailable`，不當成通過）：

| `invalidReason` | 重試 | 意義 |
|---|---|---|
| `unsupported_scheme` | 否 | 這個部署沒有啟用 `exact`，或 scheme 不符 |
| `unsupported_version`、`missing_payment_requirements`、`unsupported_network`、`unsupported_asset`、`invalid_payment_requirements` | 否 | 同 C.2.1 的意義（`unsupported_asset`：`asset` 不是部署鏈的 USDC） |
| `unsupported_asset_transfer_method` | 否 | `extra.assetTransferMethod` 不是 `eip3009` |
| `accepted_mismatch` | 否 | `accepted` 的 `scheme` 或 `network` 與 `paymentRequirements` 不同 |
| `malformed_payload` | 否 | 授權欄位缺少、位址或 `nonce` 格式錯誤、數值超出範圍 |
| `invalid_signature` | 否 | 簽名無法還原，或還原者不是 `from` |
| `asset_domain_mismatch` | 否 | `extra.name` 或 `extra.version` 與 USDC 的 EIP-712 domain 不符 |
| `recipient_mismatch` | 否 | 授權的 `to` 不是 `payTo` |
| `insufficient_amount` | 否 | 授權的 `value` 小於 `amount` |
| `amount_out_of_range` | 否 | 金額超出 Gateway 設定的單筆上下限 |
| `authorization_not_yet_valid` | 是 | `validAfter` 晚於鏈上最新區塊時間；到時間後可成功 |
| `authorization_expired` | 否 | `validBefore` 不晚於「區塊時間 + 最短有效期」；需簽新授權 |
| `authorization_used` | 否 | 授權已在鏈上使用，或本服務已受理過（同一份授權只換一次交付） |
| `insufficient_funds` | 視原因 | 付款人餘額小於授權金額 |
| `simulation_failed` | 視原因 | 以代送者身分模擬 `transferWithAuthorization` 會 revert |
| `facilitator_unavailable` | 視原因 | 沒有設定代送者金鑰 |
| `chain_unavailable` | 是 | 鏈上讀取失敗 |
| `payer_pending_limit` | 是 | 這個付款人排隊中的 `exact` 請求已達上限；排隊清空後可成功 |
| `facilitator_budget_exhausted` | 視原因 | 當日（UTC）`exact` 預算用完；隔日後可成功 |

`settle` 的 `errorReason`（`verify` 的任何原因都可能先出現）：

| `errorReason` | 重試 | 意義 |
|---|---|---|
| `duplicate_settlement` | 否 | 這份授權已由另一次 `settle` 受理；一份授權只換一次交付（回應附該筆的 `transaction`，尚未廣播時為空字串） |
| `settlement_pending` | 否 | 交易已廣播、等待逾時尚未確認（附 `transaction`）；同一份授權不可再 `settle`，要取得內容必須簽新的授權 |
| `settlement_queued` | 否 | 尚未廣播，等待逾時；處理同上 |
| `settlement_failed` | 否 | 交易失敗（授權未被使用時資金沒有變動；需新授權） |
| `authorization_expired` | 否 | 期限已過而未使用 |
| `authorization_cancelled` | 否 | 授權已被使用者在代幣合約上取消 |

### C.3 供應商 SDK 的驗證原因

#### C.3.1 憑證驗證（`sdk/common/credential.js`）

`verifyPaymentPayload`（純函式，離線）、`checkOnChain`（讀鏈）、`checkExit`（讀鏈）回傳 `{ ok: false, reason }`。供應商中介層把 `reason` 放進 402 回應的 `error`（HTTP 402；讀鏈失敗為 503）。

| `reason` | 來源 | 重試 | 意義 |
|---|---|---|---|
| `unsupported_version` | verify | 否 | `x402Version` 不是 2 |
| `unsupported_scheme` | verify | 否 | `accepted.scheme` 不是 `settle402-batch`（或舊名 `batch-settlement`） |
| `unsupported_network` | verify | 否 | `accepted.network` 不是 `eip155:<chainId>` |
| `malformed_payload` | verify | 否 | 缺 `authorization`、`signature` 或 `gatewayAttestation`，或 `accepted.payTo`／`accepted.amount` 缺漏；解析例外時為 `malformed_payload: <訊息>` |
| `wrong_chain` | verify | 否 | `authorization.chainId` 不是這條鏈（Gateway 為 `unsupported_network`） |
| `wrong_recipient` | verify | 否 | `authorization.provider` 不是這個供應商（Gateway 為 `recipient_mismatch`） |
| `accepted_mismatch` | verify | 否 | `accepted.payTo` 與 `authorization.provider` 不同，或 `accepted.amount` 不在 `(0, maxCap]` |
| `unsupported_asset` | verify | 否 | 驗證端設定了資產，而 `accepted.asset` 不是它 |
| `wrong_vault` | verify | 否 | `accepted.extra.vault` 與自己信任的 Vault 不同 |
| `expired` | verify | 否 | `expiresAt` 已過 |
| `ttl_too_long` | verify | 否 | `expiresAt` 晚於 `now + 3600 + 300` 秒（中介層預設啟用；Exit 保護的前提，§18.1） |
| `insufficient_cap` | verify | 否 | `maxCap` 小於這次請求的價格（Gateway 為 `insufficient_amount`） |
| `invalid_user_signature` | verify、checkOnChain | 否 | 簽名者不是 `authorization.user`（預設拒絕委派簽名），或簽名者不是已登記的委派金鑰（Gateway 為 `invalid_signature`） |
| `invalid_attestation` | checkOnChain（驗證端提供 `attestationSigners` 時 verify 也可能回） | 否 | 附署者不在 Vault 的有效附署者集合內 |
| `already_settled` | checkOnChain | 否 | `Vault.isSettled(macaroonId)` 為真 |
| `mandate_owner_mismatch`、`mandate_cap_per_lock`、`mandate_time_bound`、`mandate_revoked_bound`、`mandate_total_exceeded` | checkOnChain（委派簽名） | 否 | 對應合約原因碼 11、12、16、14、15（§5.1）；13（`mandate_not_yet_valid`）是暫時性，驗證時視為通過，以 `mandate.notYetValid` 標示 |
| `payer_exit_active` | checkExit | 視原因 | 付款帳戶有進行中的 Exit（選填的檢查）；Exit 結束後新的憑證可通過 |
| `chain_unavailable`（HTTP 503） | 中介層 | 是 | 讀不到鏈上狀態時不接單，不當成通過 |

#### C.3.2 會話與供應商中介層

會話協議的原因（`session_*`、`voucher_*`、`receipt_*`、`credential_expiring`、`cap_exhausted`、`payment_mismatch` 等）見 A.5。供應商中介層其餘的回應原因（本文 `error` 欄位；HTTP 402 者同時帶 `PAYMENT-REQUIRED` 標頭）：

| `error` | HTTP | 重試 | 意義 |
|---|---|---|---|
| `payment_required` | 402 | 否 | 沒有 `PAYMENT-SIGNATURE`；依 `accepts` 取得憑證 |
| `malformed_payment` | 402 | 否 | `PAYMENT-SIGNATURE` 無法解碼，或沒有 `bytes32` 的 `macaroonId` |
| `unsupported_scheme` | 402 | 否 | 客戶端選了 `exact`，但這個供應商沒有啟用 |
| `payer_exit_active` | 402 | 視原因 | 見 C.3.1 |
| `invalid_payment`（或 facilitator 的 `invalidReason`） | 402 | 視 facilitator 的原因 | `exact`：facilitator 驗證不通過（原因見 C.2.2）；沒有原因字串時為 `invalid_payment` |
| 結算失敗原因（`exact`） | 402 | 否 | `exact` 的 `settle` 沒成功，回應被扣留、不交付內容；`error` 是 `settle` 的 `errorReason`（C.2.2），並帶 `PAYMENT-RESPONSE`（`success: false`） |
| `facilitator_unavailable` | 503 | 是 | 連不上 facilitator（`exact`） |
| `e2ee_not_supported` | 415 | 否 | 請求是 E2EE，但供應商沒有設定金鑰 |
| `e2ee_decrypt_failed` | 400 | 否 | 密文、金鑰或脈絡（憑證、序號、方法、路徑）不符；不執行服務、不計費 |
| `e2ee_required` | 400 | 否 | 供應商要求 E2EE，請求沒有加密 |
| `malformed_json` | 400 | 否 | `Content-Type` 含 `json` 但內容不是合法 JSON |
| `request body too large` | 413 | 否 | 內容超過 `maxBody` |
| `request body was already consumed; mount the payment middleware before body parsers` | 500 | 否 | 中介層掛在 body parser 之後（設定錯誤） |
| `handler_timeout` | 504 | 視原因 | 下游處理函式逾時；沒有計費、沒有 Receipt |
| `session_conflict` | 409 | 視原因 | 見 A.5 |
| `internal_error` | 500 | 視原因 | 中介層未預期的錯誤；沒有 Receipt 就沒有計費 |

### C.4 命名不同的地方：Gateway facilitator 與供應商 SDK

同一種情況在兩處用不同的原因字串。第三方實作者若同時對接兩者，不能把其中一邊的字串當作另一邊的。

| 情況 | Gateway `/x402/verify` | 供應商 SDK |
|---|---|---|
| 付款人簽名不符（含委派簽名未被接受） | `invalid_signature` | `invalid_user_signature` |
| `authorization.chainId` 不是部署鏈 | `unsupported_network` | `wrong_chain`（`accepted.network` 不符時兩者都是 `unsupported_network`） |
| 收款方不是這個供應商 | `recipient_mismatch` | `wrong_recipient` |
| 圈存上限小於價格 | `insufficient_amount` | `insufficient_cap` |
| `accepted` 與已簽名內容矛盾 | 不檢查（以請求中的 `paymentRequirements` 為準） | `accepted_mismatch` |
| `accepted.extra.vault` 不符 | 不檢查 | `wrong_vault` |
| payload 缺 `gatewayAttestation` | 視為尚未簽發的憑證，進入圈存路徑 | `malformed_payload` |
| 無法解析的欄位 | `malformed_payload`（無細節） | `malformed_payload: <例外訊息>`（含冒號與訊息） |
| 附署者無效 | `invalid_attestation`（Gateway 附署者或 Vault 有效集合） | `invalid_attestation`（Vault 有效集合；讀鏈） |
| 憑證已結算／已不是有效圈存 | `credential_not_active`（Gateway 帳本非 `LOCKED` 等） | `already_settled`（讀鏈：`Vault.isSettled`） |
| 供應商未註冊或在冷卻期 | `provider_inactive` | 沒有這項（SDK 不讀 Registry） |
| 委託已撤銷 | `mandate_revoked`（鏡像或鏈上最新；任何撤銷即拒絕） | `mandate_revoked_bound`（僅當憑證期限超出撤銷界線；界線內的憑證仍可結算，§5.1） |
| 委託的期限不符 | `mandate_invalid` | `mandate_time_bound` |
| 委託的單張上限、額度、擁有者 | verify 不檢查（簽發時已檢查） | `mandate_cap_per_lock`、`mandate_total_exceeded`、`mandate_owner_mismatch` |
| 期限太長 | `ttl_too_long`（超過 `MACAROON_MAX_TTL`） | `ttl_too_long`（超過 `now + 3600 + 300`；中介層預設啟用，純函式預設不檢查） |
| 讀不到鏈上狀態 | `chain_unavailable`（只有委託撤銷狀態；以 HTTP 200 的 `invalidReason` 回報） | `chain_unavailable`（HTTP 503，中介層層級） |
| 重複的圈存 ID／餘額不足 | `duplicate_commitment`、`insufficient_funds` | 沒有這項（SDK 只驗已簽發的憑證） |

### C.5 合約事件

前面的 C.1 到 C.4 是 HTTP 與 SDK 的錯誤碼；這一節與 C.6 補上鏈上的兩份對照表：合約發出哪些事件、Gateway Indexer 怎麼處理，以及合約會 revert 的自訂錯誤。
讀者是要自行索引事件、解讀交易 revert 的人（供應商、第三方 Indexer、整合者）。事件參數的順序與型別以 ABI 為準（`Backend/src/chain/abis.generated.json`）；`name*` 表示該參數是 `indexed`。

「Indexer」欄指 Gateway 的 Indexer（`Backend/src/indexer/handlers.js`）：**帳本**＝改變 §7 的分桶，**鏡像**＝只更新 PostgreSQL 的業務資料列，**治理**＝只寫治理事件紀錄並告警（測試網沒有 timelock，特權操作要立即可見，§0.7），**稽核**＝只寫稽核紀錄，**否**＝不處理。
資金效果只來自 Vault 事件；其餘合約的事件只更新鏡像（原則見 §7）。Indexer 只監看 Vault、Registry、Dispute、ExitManager，以及啟用跨鏈入金時的 Solver；`DepositRouter`、`SourceRouter` 不在監看範圍（它們的入帳一律經 `Vault.depositFor`，以 Vault 的 `Deposit` 入帳）。

OpenZeppelin 繼承來的事件與錯誤（`Initialized`、`Upgraded`、`OwnershipTransferred`、`Paused`、`Unpaused`、`EIP712DomainChanged`、`Ownable*`、`ERC1967*`、`UUPS*`、`ECDSA*`、`ReentrancyGuard*`、`SafeERC20*`、`AddressEmptyCode`、`FailedCall`、`InvalidInitialization`、`NotInitializing`、`EnforcedPause`、`ExpectedPause`）不在表中；
其中 `Paused`、`Unpaused`、`Upgraded`、`OwnershipTransferred` 在 Indexer 同樣記為治理事件，`Initialized`、`EIP712DomainChanged`、`OwnershipTransferStarted` 直接略過。

#### C.5.1 Vault

| 事件 | 參數 | 何時發出 | Indexer 與帳本效果 |
|---|---|---|---|
| `Deposit` | `user*`、`token*`、`amount` | `deposit`、`depositFor`（含 Registry 質押補償、Solver 跨鏈入金、`DepositRouter` 入金） | 帳本：`AVAILABLE +amount`（§7「入金確認」）；`token` 不是 USDC 記為死信 |
| `TreasuryDeposited` | `from*`、`amount` | `depositToTreasury`（罰沒款、Solver 平台費） | 否：國庫不在帳戶帳本內 |
| `TreasuryWithdrawn` | `to*`、`amount`、`timestamp` | owner 呼叫 `withdrawTreasury` | 治理 |
| `UserWithdrawn` | `user*`、`amount`、`nonce` | `userWithdraw`、`userWithdrawFor` | 帳本：`WITHDRAW_PENDING −amount`，proof 已回收或鏈下沒有時改扣 `AVAILABLE` 並告警（§7「出金確認」） |
| `ProviderWithdrawn` | `provider*`、`amount`、`nonce` | `providerWithdraw`、`providerWithdrawFor` | 同 `UserWithdrawn` |
| `SettlementItemApplied` | `macaroonId*`、`user*`、`provider*`、`amount`、`fee` | `postSettlement` 一筆通過全部檢查並入帳（A.2） | 帳本：憑證轉為鏈上 `POSTED`；與鏈下不一致或沒有對應圈存時以鏈上為準並告警（§7 的 `posted`） |
| `SettlementItemRejected` | `macaroonId*`、`user*`、`reason` | `postSettlement` 一筆被跳過；`reason` 見 §5 的原因碼表 | 鏡像：記到憑證的 `lastRejectReason`；未知的 `macaroonId` 略過（不進死信） |
| `DelegatedSettlementApplied` | `macaroonId*`、`mandateHash*`、`owner*`、`amount`、`spentAfter` | 委派金鑰簽名的項目結算成功，先於同一筆的 `SettlementItemApplied`（§5.1） | 鏡像：委託的 `used = max(used, spentAfter)`；不動帳本 |
| `MandateRegistered` | `mandateHash*`、`owner*`、`delegate*`、`maxPerLock`、`totalCap`、`validAfter`、`expiresAt`、`registerBy`、`salt` | `registerMandate` 第一次成功（重送不再發出） | 鏡像：建立委託列並從交易 calldata 取兩份簽名 |
| `MandateRevoked` | `mandateHash*`、`owner*`、`revokedAt` | `revokeMandate`、`revokeMandateFor` 第一次撤銷（已登記或尚未登記皆可） | 鏡像：寫入撤銷時間；尚未登記者建立「未登記」列 |
| `ExitExecuted` | `account*`、`amount`、`exitManager*` | ExitManager 的 `finalizeExit` 經 `Vault.executeExit` 放款 | 帳本：`AVAILABLE −amount`；不足時保留為負值並告警（§7「Exit 放款」） |
| `DisputeBondReserved` | `disputeId*`、`payer*`、`amount` | `openDispute` 自付款人錢包收取保證金 | 帳本：`BOND_HELD +amount`（§7） |
| `DisputeBondReleased` | `disputeId*`、`recipient*`、`amount` | 爭議結案時保證金退還使用者或歸供應商 | 帳本：付款人 `BOND_HELD −amount`、收款對象 `AVAILABLE +amount` |
| `DisputeReserveChanged` | `provider*`、`reserved` | `openDispute` 保留、結案釋放供應商的爭議保留額；`reserved` 是變更後的總額 | 鏡像：`Account.disputeReserved` 設為 `reserved`（§7） |
| `DisputeRefundExecuted` | `disputeId*`、`user*`、`provider*`、`paid` | 爭議退款或雙簽補償自供應商 Vault 餘額支付；`paid` 可小於應退額（`disputeId` 在雙簽補償時是 `macaroonId`） | 帳本：供應商 `AVAILABLE −paid`、使用者 `+paid`；`paid = 0` 略過（§7「爭議退款」） |
| `BalanceAdjusted` | `user*`、`amount`、`isCredit`、`caller*` | `creditUser`、`creditTreasury`、`debitUserToTreasury`；這三個函式只有被授予 `ROLE_CROSS_CHAIN`、`ROLE_PAYMENT_GATEWAY` 的地址能呼叫，這兩個角色本部署不授予 | 帳本：依事件調整 `AVAILABLE` 並告警與記稽核（正常不會出現；出現代表治理啟用了停用的角色，§1） |
| `AuthorizedContractUpdated` | `role*`、`contractAddress*` | owner 呼叫 `setAuthorizedContract` 指派或清除 Vault 角色 | 治理 |
| `WithdrawSignerUpdated` | `oldSigner*`、`newSigner*` | owner 更換出金簽署者 | 治理 |
| `AttestationSignerUpdated` | `oldSigner*`、`newSigner*` | owner 新增並切換 Gateway 附署者（舊的仍有效，直到撤銷） | 治理 |
| `AttestationSignerRevoked` | `signer*` | owner 撤銷附署者（使用中的不可撤銷） | 治理 |
| `SettlementFeeUpdated` | `oldBps`、`newBps` | owner 呼叫 `setSettlementFeeBps`（上限 1000） | 治理 |
| `DailyWithdrawLimitUpdated` | `oldLimit`、`newLimit` | owner 呼叫 `setDailyWithdrawLimit` | 治理 |

#### C.5.2 Registry

| 事件 | 參數 | 何時發出 | Indexer 與帳本效果 |
|---|---|---|---|
| `ProviderRegistered` | `provider*`、`endpointUrl`、`pubKey`、`stakeToken`、`stakeAmount`、`openapiURI` | `registerProvider` | 鏡像：建立或更新供應商列（啟用、質押額、端點） |
| `ProviderUpdated` | `provider*`、`endpointUrl`、`isActive`、`openapiURI` | `updateProvider`；質押被罰沒或補償到低於 `minStake` 而自動下架時也發出（§6.4） | 鏡像：端點、啟用旗標、`openapiURI` |
| `ProviderUnstakeInitiated` | `provider*`、`stakeAmount`、`cooldownEndTimestamp` | `initiateUnstake`：開始 7 天冷卻並下架 | 鏡像：停用並記冷卻結束時間 |
| `ProviderUnstaked` | `provider*`、`amount` | `completeUnstake`：取回剩餘質押並刪除註冊 | 鏡像：停用、質押歸零 |
| `ProviderSlashed` | `provider*`、`slashedAmount`、`evidenceHash`、`disputeId*` | Dispute 經 `Registry.slash` 罰沒，款項進 Vault 國庫（`disputeId` 在雙簽罰沒時是 `macaroonId`） | 鏡像：質押額減 `slashedAmount`（少於質押記為死信）；不動帳本 |
| `ProviderCompensated` | `provider*`、`user*`、`amount`、`disputeId*` | Dispute 經 `Registry.compensate` 以質押補償使用者，款項經 `Vault.depositFor` 入帳 | 鏡像：質押額減 `amount`；使用者的入帳由 Vault 的 `Deposit` 記，不重複記 |
| `MinStakeUpdated` | `oldMinStake`、`newMinStake` | owner 呼叫 `setMinStake` | 治理 |
| `MaxSlashPercentageUpdated` | `oldBps`、`newBps` | owner 呼叫 `setMaxSlashPercentage` | 治理 |
| `DisputeContractUpdated` | `dispute*` | owner 呼叫 `setDisputeContract` | 治理 |
| `VaultUpdated` | `vault*` | owner 呼叫 `setVault` | 治理 |

#### C.5.3 Dispute

| 事件 | 參數 | 何時發出 | Indexer 與帳本效果 |
|---|---|---|---|
| `DisputeOpened` | `disputeId*`、`macaroonId*`、`user*`、`provider`、`reason`、`amount`、`bond`、`evidenceDeadline` | `openDispute`（§6.1） | 鏡像：建立爭議列；Gateway 沒有這張憑證時只告警 |
| `EvidenceSubmitted` | `disputeId*`、`submitter*`、`evidenceHash` | `submitEvidence`（證據期內，雙方各可提交；鏈上只存雜湊） | 鏡像：新增證據列，標明提交者是供應商或使用者 |
| `DisputeClosed` | `disputeId*`、`status`、`resolution`、`refundAmount`、`paidFromBalance`、`paidFromStake`、`unpaid`、`slashAmount` | `resolveDispute`、`autoResolve`、`resolveByTimeout` 結案（§6.2）；`slashAmount` 是實際罰沒額 | 鏡像：狀態、裁決與各項金額；`unpaid > 0` 告警；退款本身由 Vault 事件記帳 |
| `EquivocationSlashed` | `macaroonId*`、`provider*`、`slashAmount`、`compensation`、`reporter*` | `slashEquivocation`（§6.4）；`provider` 是兩份簽名的簽署者，罰沒額可為 0，重複舉證會再發出 | 稽核；簽署者正是憑證的供應商時另把憑證標記為衝突 |
| `EquivocationCompensated` | `macaroonId*`、`provider*`、`user*`、`amount` | 雙簽補償付出款項（舉證、`claimEquivocationCompensation` 或爭議結案時） | 稽核：款項由 `DisputeRefundExecuted` 與 `ProviderCompensated` 記帳 |
| `StakeCompensationDeferred` | `macaroonId*`、`provider*` | 補償的質押部分因條件未成立而延後（此時供應商不能 `completeUnstake`，§6.4） | 稽核並告警 |
| `EvidencePeriodUpdated` | `oldPeriod`、`newPeriod` | owner 呼叫 `setEvidencePeriod`（1 到 7 天） | 治理 |

#### C.5.4 ExitManager

| 事件 | 參數 | 何時發出 | Indexer 與帳本效果 |
|---|---|---|---|
| `ExitRequested` | `account*`、`exitId*`、`amount`、`claimableAt` | `requestExit`（§3） | 鏡像：建立 Exit 列（進行中） |
| `ExitChallengeRecorded` | `account*`、`exitId*`、`macaroonId*`、`cap`、`settleDeadline` | `challenge` 每記下一筆被挑戰的圈存發出一次，先於同一筆交易的 `ExitChallenged` | 鏡像：仍有效的被挑戰上限加 `cap` |
| `ExitChallenged` | `account*`、`exitId*`、`challengedAmount`、`remainingClaimable`、`challenger*` | `challenge` 交易結束時發出一次 | 鏡像：`claimable = remainingClaimable`（僅供顯示） |
| `ChallengeReleased` | `account*`、`exitId*`、`macaroonId*`、`amount` | `releaseChallenges`、`finalizeExitWithRelease` 釋放已結算或過期的挑戰 | 鏡像：仍有效的被挑戰上限減 `amount`；超過鏡像值記為死信 |
| `MandateChallengeSkipped` | `account*`、`exitId*`、`macaroonId*`、`mandateHash`、`why` | `challenge` 略過委託憑證：`why` 1 撤銷超出界線、3 額度已用完（2 已停用，§3） | 稽核並告警 |
| `ExitFinalized` | `account*`、`exitId*`、`payout` | `finalizeExit`、`finalizeExitWithRelease` 放款完成 | 鏡像：Exit 狀態完成、記放款額；餘額扣款由 Vault 的 `ExitExecuted` 記 |
| `ExitCancelled` | `account*`、`exitId*` | `cancelExit`（本人取消） | 鏡像：Exit 狀態取消 |
| `ChallengePeriodUpdated` | `oldPeriod`、`newPeriod` | owner 呼叫 `setChallengePeriod`（只影響之後發起的 Exit） | 治理 |

#### C.5.5 Solver（跨鏈入金，§12）

Indexer 只在啟用跨鏈入金時監看。Solver 的事件只寫入鏡像（`SolverEvent`）；入帳由 Vault 的 `Deposit`、`TreasuryDeposited` 記。

| 事件 | 參數 | 何時發出 | Indexer 與帳本效果 |
|---|---|---|---|
| `IntentFulfilled` | `intentId*`、`solver*`、`beneficiary*`、`sourceDomain`、`amount`、`userAmount`、`platformFee`、`solverSpread` | 白名單 Solver 呼叫 `fulfillIntent` 墊付 | 鏡像（`FULFILLED`） |
| `IntentSettled` | `intentId*`、`solver*`、`reimbursed`、`cctpNonce` | `settle` 收到 CCTP 的款項並報銷先前墊付的 Solver | 鏡像（`SETTLED`） |
| `DirectDeposited` | `intentId*`、`beneficiary*`、`sourceDomain`、`received`、`userAmount`、`platformFee`、`cctpNonce` | `settle` 時沒有人墊付，款項直接入帳 | 鏡像（`DIRECT`） |
| `LiquidityDeposited` | `solver*`、`amount` | Solver 存入流動性 | 鏡像（`LIQUIDITY_IN`） |
| `LiquidityWithdrawn` | `solver*`、`amount` | Solver 提領流動性 | 鏡像（`LIQUIDITY_OUT`） |
| `SolverAdded` | `solver*` | owner 加入白名單 | 治理 |
| `SolverRemoved` | `solver*` | owner 移出白名單（只停止新的墊付） | 治理 |
| `SourceDomainUpdated` | `sourceDomain*`、`remoteTokenMessenger` | owner 設定或停用（設為 0）來源 domain | 治理 |
| `FeesUpdated` | `platformFeeBps`、`solverSpreadBps` | owner 呼叫 `setFees`，或初始化（各上限 300） | 治理 |
| `UnaccountedSwept` | `to*`、`amount` | owner 取走不屬於任何 Solver 流動性的帳外餘額 | 治理 |

#### C.5.6 DepositRouter 與 SourceRouter

兩個 Router 的事件都不由 Indexer 處理。Gateway 的 Gasless 模組以授權 nonce 比對 `GaslessDeposit`、`GaslessBurn` 確認代送結果；跨鏈模組以同一交易中的 `Burned` 取得實際付款人（A.6、§13）。

| 合約 | 事件 | 參數 | 何時發出 |
|---|---|---|---|
| `DepositRouter` | `GaslessDeposit` | `from*`、`beneficiary*`、`relayer*`、`amount`、`fee`、`feeRecipient`、`nonce` | `depositWithAuthorization` 成功；`amount` 含手續費 |
| `DepositRouter` | `ZapDeposit` | `payer*`、`beneficiary*`、`usdcOut` | `zapAndDeposit` 成功；`usdcOut` 是實際換到並入金的 USDC |
| `SourceRouter` | `Burned` | `payer*`、`beneficiary*`、`amount`、`maxFee`、`minFinalityThreshold`、`hookSalt` | `zapAndBurn`、`burnWithAuthorization` 在來源鏈燒毀後 |
| `SourceRouter` | `GaslessBurn` | `from*`、`relayer*`、`amount`、`fee`、`feeRecipient`、`nonce` | `burnWithAuthorization` 成功，晚於同一交易的 `Burned` |

### C.6 合約自訂錯誤

自訂錯誤的名稱格式是 `合約__錯誤`；括號內是錯誤攜帶的參數。「函式」欄列出會丟出該錯誤的入口。簽名無法解析（長度不對、值不合法）時丟出的是 OpenZeppelin 的 `ECDSA*` 錯誤，不在表中（排除範圍見 C.5）。
兩個 Router 共用的 `Router__*` 在最後一個小節合併列出。USDC 合約本身的 revert（EIP-3009 授權過期、nonce 已用、簽名不符）由 USDC 丟出，也不在表中。
結算（`postSettlement`）的單筆失敗不 revert，只發 `SettlementItemRejected`，原因碼見 §5。

#### C.6.1 Vault

| 錯誤 | 函式 | 意義 |
|---|---|---|
| `Vault__ZeroAddress` | `initialize`、`depositFor`、`withdrawTreasury`、`setWithdrawSigner`、`setAttestationSigner`、`executeDisputeRefund`、`releaseDisputeBond`、`creditUser`、`debitUserToTreasury`、`executeExit` | 必要的位址是零地址 |
| `Vault__ZeroAmount` | 入金、出金、`depositToTreasury`、`withdrawTreasury`、`creditUser`、`creditTreasury`、`debitUserToTreasury`、`executeExit`、`reserveDisputeBond` | 金額為 0；`reserveDisputeBond` 另在金額超過 `uint96` 時丟出 |
| `Vault__InsufficientBalance(available, required)` | 四個出金函式、`withdrawTreasury`、`debitUserToTreasury`、`executeExit` | 可動用餘額（扣除爭議保留額；國庫出金為國庫餘額）不足 |
| `Vault__SignatureExpired(deadline)` | 四個出金函式 | 出金 proof 已過 `deadline` |
| `Vault__NonceAlreadyUsed(account, nonce)` | 四個出金函式 | 該帳戶的這個出金 nonce 已使用 |
| `Vault__InvalidSignature` | 四個出金函式 | proof 的簽署者不是目前的出金簽署者 |
| `Vault__DailyLimitExceeded(dailyUsed, limit)` | 四個出金函式 | 超過每帳戶的每日出金上限（Exit 不受限，§2） |
| `Vault__RelayConsentFromFuture(requestTimestamp)` | `userWithdrawFor`、`providerWithdrawFor` | 帳戶的出金請求時間戳晚於區塊時間超過 300 秒（§13.3） |
| `Vault__RelayConsentExpired(requestTimestamp)` | 同上 | 出金請求已超過 2 小時視窗 |
| `Vault__RelayConsentInvalid` | 同上 | 出金請求簽名不是該帳戶本人所簽 |
| `Vault__RelayConsentUsed(digest)` | 同上 | 這份出金請求已用於一次代送出金 |
| `Vault__EmptyBatch` | `postSettlement` | 傳入空陣列 |
| `Vault__Unauthorized(caller, requiredRole)` | 角色限定的函式；`revokeMandate` | 呼叫者不是該 Vault 角色被指派的地址；`revokeMandate` 的呼叫者不是委託擁有者（`requiredRole` 為 0） |
| `Vault__MandateSigInvalid` | `registerMandate`、`revokeMandateFor` | 擁有者或委派金鑰的簽名不符（§5.1） |
| `Vault__MandateInvalid` | `registerMandate` | 欄位或時間不合：擁有者與委派金鑰為零或相同、額度為 0 或不合比例、已過 `registerBy`、期間倒置、已到期、到期日超過 30 天 |
| `Vault__MandateRevoked(mandateHash)` | `registerMandate` | 這份委託已被撤銷（先撤銷再登記） |
| `Vault__MandateDelegateUsed(delegate)` | `registerMandate` | 這把委派金鑰已登記過另一份委託（一把金鑰只能登記一次） |
| `Vault__FeeTooHigh(bps)` | `setSettlementFeeBps` | 費率超過 1000 bps |
| `Vault__SignerInUse(signer)` | `revokeAttestationSigner` | 不可撤銷目前使用中的附署者 |
| `Vault__BondExists(disputeId)` | `reserveDisputeBond` | 這筆爭議已收過保證金 |
| `Vault__BondNotFound(disputeId)` | `releaseDisputeBond` | 這筆爭議沒有保證金可釋放 |
| `Vault__ReserveUnderflow(reserved, release)` | `releaseDisputeAmount` | 要釋放的保留額大於目前保留額 |

#### C.6.2 Registry

| 錯誤 | 函式 | 意義 |
|---|---|---|
| `Registry__ZeroAddress` | `initialize`、`compensate`、`setDisputeContract`、`setVault` | 必要的位址是零地址 |
| `Registry__ZeroAmount` | `slash` | 罰沒額為 0 |
| `Registry__InvalidBps` | `initialize`、`setMaxSlashPercentage` | 比例超過 10000 |
| `Registry__InvalidPubKeyLength` | `registerProvider` | 公鑰不是空，也不是 32 bytes |
| `Registry__StakeTooLow(provided, minimum)` | `registerProvider`、`updateProvider` | 質押低於 `minStake`；`updateProvider` 是啟用時質押不足 |
| `Registry__AlreadyRegistered` | `registerProvider` | 此地址已註冊 |
| `Registry__NotRegistered` | `updateProvider`、`initiateUnstake`、`slash` | 此地址沒有註冊 |
| `Registry__InCooldown` | `updateProvider` | 冷卻期內不得重新啟用 |
| `Registry__AlreadyInCooldown` | `initiateUnstake` | 已在冷卻期 |
| `Registry__CooldownNotStarted` | `completeUnstake` | 尚未呼叫 `initiateUnstake` |
| `Registry__CooldownNotFinished(cooldownEnd)` | `completeUnstake` | 冷卻期未滿 |
| `Registry__HasActiveDisputes(count)` | `completeUnstake` | 還有進行中的爭議 |
| `Registry__PendingCompensation(count)` | `completeUnstake` | 還有延後中的雙簽質押補償（§6.4） |
| `Registry__DisputeWindowOpen(unlockAt)` | `completeUnstake` | 最後一筆結算的爭議窗口尚未結束 |
| `Registry__NotConfigured` | `completeUnstake`、`slash`、`compensate` | Vault 或 Dispute 位址尚未設定 |
| `Registry__UnauthorizedCaller` | `slash`、`compensate` | 呼叫者不是 Dispute 合約 |
| `Registry__SlashExceedsLimit(requested, maxAllowed)` | `slash` | 罰沒額超過質押乘以 `maxSlashBps` |

#### C.6.3 Dispute

| 錯誤 | 函式 | 意義 |
|---|---|---|
| `Dispute__ZeroAddress` | `initialize` | 必要的位址是零地址 |
| `Dispute__ZeroHash` | `openDispute`、`submitEvidence` | 證據雜湊為零 |
| `Dispute__ZeroAmount` | `openDispute` | 爭議額為 0 |
| `Dispute__InvalidEvidencePeriod(period)` | `initialize`、`setEvidencePeriod` | 證據期不在 1 到 7 天 |
| `Dispute__NotSettled(macaroonId)` | `openDispute`、`claimEquivocationCompensation` | 鏈上沒有這筆結算紀錄 |
| `Dispute__NotSettlementUser(caller, user)` | `openDispute` | 呼叫者不是這筆結算的使用者 |
| `Dispute__AmountExceedsSettled(requested, maxDisputable)` | `openDispute` | 爭議額超過結算額扣除已補償額 |
| `Dispute__DisputeWindowPassed(postedAt, deadline)` | `openDispute` | 已超過結算後 72 小時的爭議窗口 |
| `Dispute__MacaroonAlreadyDisputed(macaroonId)` | `openDispute` | 這張憑證已開過爭議（每張只能一次） |
| `Dispute__DisputeNotFound(disputeId)` | `submitEvidence`、`resolveDispute`、`autoResolve`、`resolveByTimeout`、`previewResolution` | 沒有這筆爭議 |
| `Dispute__InvalidStatus(current)` | `submitEvidence`、`resolveDispute`、`autoResolve`、`resolveByTimeout` | 爭議已結案，不在證據期 |
| `Dispute__NotParticipant(caller)` | `submitEvidence` | 呼叫者不是這筆爭議的使用者或供應商 |
| `Dispute__EvidenceDeadlinePassed` | `submitEvidence` | 已過證據期限 |
| `Dispute__EvidenceDeadlineNotPassed` | `autoResolve` | 證據期尚未結束 |
| `Dispute__ProviderHasResponded` | `autoResolve` | 供應商已提交證據，不能自動全額退款 |
| `Dispute__ProviderHasNotResponded` | `resolveByTimeout` | 供應商未提交證據（應走 `autoResolve`） |
| `Dispute__ArbitrationPeriodNotPassed(deadline)` | `resolveByTimeout` | 仲裁期（證據期結束後 7 天）未滿 |
| `Dispute__InvalidResolution` | `resolveDispute` | 裁決類型與退款、罰沒金額不一致（§6.2） |
| `Dispute__ReportsNotConflicting` | `slashEquivocation` | 兩份回報不是同一 `macaroonId`，或金額相同 |
| `Dispute__SignerMismatch` | `slashEquivocation` | 兩份簽名不是同一簽署者 |
| `Dispute__NoProvenEquivocation(macaroonId, provider)` | `claimEquivocationCompensation` | 這筆結算的供應商沒有已證明的雙簽 |
| `Dispute__DisputeActive(disputeId)` | `claimEquivocationCompensation` | 這張憑證的爭議仍在證據期，結案後再領 |

另有三個錯誤在合約中已宣告但沒有任何路徑丟出（`Dispute__AlreadyPunished`、`Dispute__NotSettlementProvider`、`Dispute__ProviderNotRegistered`）；重複舉證與簽署者未註冊都改為不 revert（§6.4），不要把它們當成會出現的 revert 處理。

#### C.6.4 ExitManager

| 錯誤 | 函式 | 意義 |
|---|---|---|
| `Exit__ZeroAddress` | `initialize` | 必要的位址是零地址 |
| `Exit__ZeroAmount` | `requestExit` | 申報額為 0 |
| `Exit__AmountExceedsBalance(amount, available)` | `requestExit` | 申報額超過可用餘額（扣除爭議保留額） |
| `Exit__ExitAlreadyActive(account)` | `requestExit` | 已有進行中的 Exit |
| `Exit__NoActiveExit(account)` | `challenge`、`cancelExit`、`finalizeExit`、`releaseChallenges`、`finalizeExitWithRelease` | 該帳戶沒有進行中的 Exit |
| `Exit__ChallengePeriodEnded(claimableAt)` | `challenge` | 已到可領取時間，不能再挑戰 |
| `Exit__ChallengePeriodNotPassed(claimableAt)` | `finalizeExit`、`finalizeExitWithRelease` | 挑戰期未滿，還不能領取 |
| `Exit__NothingToClaim(account)` | `finalizeExit`、`finalizeExitWithRelease` | 扣除仍有效的挑戰後可領取額為 0 |
| `Exit__ArrayLengthMismatch` | `challenge` | 圈存、使用者簽名、附署三個陣列長度不同 |
| `Exit__NotAuthUser(authUser, account)` | `challenge` | 圈存的使用者不是被挑戰的帳戶 |
| `Exit__WrongChain(chainId)` | `challenge` | 圈存的 `chainId` 不是本鏈 |
| `Exit__DebtResolvesBeforeClaim(macaroonId, settleDeadline, claimableAt)` | `challenge` | 這張圈存的結算期限早於可領取時間，不構成需要保留的債務（§3） |
| `Exit__InvalidUserSignature(macaroonId)` | `challenge` | 簽名不是本人，也不是其登記的委派金鑰 |
| `Exit__InvalidGatewaySignature(macaroonId)` | `challenge` | 圈存附署不是有效的 Gateway 附署者所簽 |
| `Exit__MandateRejected(macaroonId, reason)` | `challenge` | 委託憑證未通過委託的靜態檢查（`reason` 11、12、16，§3） |
| `Exit__TooManyItems(count)` | `releaseChallenges`、`finalizeExitWithRelease` | 一次釋放超過 500 筆 |
| `Exit__InvalidChallengePeriod(period)` | `initialize`、`setChallengePeriod` | 挑戰期不在 12 小時到 7 天，或不大於結算寬限期加自行結算窗口 |

#### C.6.5 Solver（跨鏈入金，§12）

| 錯誤 | 函式 | 意義 |
|---|---|---|
| `Solver__ZeroAddress` | `initialize`、`addSolver`、`fulfillIntent`、`sweepUnaccounted` | 必要的位址是零地址 |
| `Solver__ZeroAmount` | `depositLiquidity`、`withdrawLiquidity`、`sweepUnaccounted` | 金額為 0，或沒有帳外餘額可取 |
| `Solver__NotAuthorized(solver)` | `removeSolver`、`depositLiquidity`、`fulfillIntent` | 不在白名單 |
| `Solver__AlreadyAuthorized(solver)` | `addSolver` | 已在白名單 |
| `Solver__InvalidFeeRate(bps)` | `initialize`、`setFees` | 平台費或 Solver 價差超過 300 bps |
| `Solver__InsufficientLiquidity(available, required)` | `withdrawLiquidity`、`fulfillIntent` | Solver 的流動性不足 |
| `Solver__UnsupportedSourceDomain(sourceDomain)` | `fulfillIntent`、`settle` | 該來源 domain 未啟用 |
| `Solver__AmountTooSmall(amount, deductions)` | `fulfillIntent`、`quote` | 金額不大於 `maxFee` 加平台費加價差 |
| `Solver__AmountTooLarge(amount)` | `fulfillIntent` | 墊付額超過 `uint96` |
| `Solver__IntentAlreadyProcessed(intentId)` | `fulfillIntent` | 這筆入金識別碼已墊付或已處理 |
| `Solver__WrongDestination(destinationDomain)` | `settle` | 訊息的目標 domain 不是本鏈 |
| `Solver__NotBurnMessage` | `settle` | 訊息不是來源鏈 TokenMessenger 發給本鏈 TokenMessenger 的燒毀訊息 |
| `Solver__WrongMintRecipient(mintRecipient)` | `settle` | 鑄幣對象不是 Solver 合約 |
| `Solver__ReceiveFailed` | `settle` | Circle 的 `receiveMessage` 回傳失敗 |
| `Solver__UnexpectedMintAmount(minted, expected)` | `settle` | 實際鑄出額與訊息解析的 `amount − feeExecuted` 不同（整筆 revert，訊息仍可之後再 settle） |
| `Solver__NoBeneficiary` | `settle` | hookData 沒有有效受益人，且 `messageSender` 為零或不是 EVM 地址（§12.4） |
| `CctpMessage__TooShort(length)` | `settle` | CCTP 訊息短於燒毀訊息的最小長度 |

#### C.6.6 DepositRouter 與 SourceRouter

| 錯誤 | 函式 | 意義 |
|---|---|---|
| `Router__ZeroAddress` | 建構子、`depositWithAuthorization`、`zapAndDeposit`、`zapAndBurn`、`burnWithAuthorization` | 必要位址為零；受益人為零地址；沒有設定 `weth` 或 `swapRouter` 卻要用 ETH 或換幣（該部署沒有 Zap） |
| `Router__ZeroAmount` | `depositWithAuthorization`、`burnWithAuthorization`、`zapAndDeposit`、`zapAndBurn` | 授權金額為 0；某筆換幣的輸入為 0 |
| `Router__FeeTooHigh(fee, amount)` | `depositWithAuthorization`、`burnWithAuthorization` | 手續費不小於授權金額 |
| `Router__MaxFeeTooHigh(maxFee, amount)` | 僅 `SourceRouter`：`zapAndBurn`、`burnWithAuthorization` | CCTP 的 `maxFee` 不小於要燒毀的金額 |
| `Router__DeadlinePassed(deadline)` | `zapAndDeposit`、`zapAndBurn` | 已過 Zap 的 `deadline` |
| `Router__NoSwaps` | `zapAndDeposit`、`zapAndBurn` | 沒有任何輸入 |
| `Router__InvalidPath` | `zapAndDeposit`、`zapAndBurn` | Uniswap v3 路徑格式不對、不是由輸入代幣起頭或不是以 USDC 結尾，或輸入已是 USDC 卻帶了路徑（§14） |
| `Router__EthMismatch(sent, required)` | `zapAndDeposit`、`zapAndBurn` | 送入的 ETH 與各筆 ETH 輸入的總和不同 |
| `Router__InsufficientOutput(usdcOut, minUsdcOut)` | `zapAndDeposit`、`zapAndBurn` | 換得的 USDC 為 0 或低於 `minUsdcOut`（滑價保護） |
| `Router__PartialFill(tokenIn)` | `zapAndDeposit`、`zapAndBurn` | 輸入沒有被完全用掉（池子流動性不足），整筆 revert 以免資金滯留 Router（§14） |

## 附錄 D 文件版本與變更

- 本文件是協議第 3 版（v3）規格，描述 repo 目前的原始碼；修訂紀錄以 git 歷史為準。
- 與程式不一致時以程式為準，並應修正本文件。
- 過渡中的相容項目：舊 scheme 名稱 `batch-settlement` 仍接受讀取（§18），目前沒有設定移除日期；§17.1 的舊在途紀錄格式仍可讀取。
