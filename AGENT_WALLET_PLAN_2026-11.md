# 代理錢包規劃：MCP server 與主控台「代理錢包」頁（2026-11-08）

> 本文件是給實作者（opencode）的規格與驗收標準，也是審查 diff 的依據。
> 基準：`FP` 分支 `4c6ca52`（與 main 相同）。產品原則與決策見 [AGENTS.md](AGENTS.md)；協議規則以 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) 為準。
> 這份規劃只新增代理端的參考實作與前端頁面，**不修改合約、Gateway、API、簽名格式或資料庫**。

---

## 0. 背景

目前代理（AI agent）能做的事都在 `Backend/sdk/agent`（無頭代理）：以一把 EOA 私鑰在本機簽名，從鏈上 Registry 找供應商、
讀 402 的價格、依預算政策圈存並簽發憑證、帶著 Voucher 呼叫、核對供應商回簽的票根，餘額不足時依政策自動補充（Gasless 入金、Zap、跨鏈）。
用法只有 `Backend/examples/agent-demo.js` 這支命令列示範。

缺少的有兩塊：

1. **代理自己用的介面**：Claude、opencode 這類 LLM 代理沒辦法直接使用 SDK；需要一個 MCP server，把「查餘額、找供應商、問價、付費呼叫、補充餘額、查花費與票根」包成工具，並且由程式（不是 LLM）強制執行預算上限。
2. **人管理代理的介面**：網站上沒有任何代理相關的頁面。擁有者（用瀏覽器錢包的人）需要一頁來登記自己的代理、替代理入金、產生預算政策檔、查看每個代理的餘額、憑證與活動。

名詞：

| 名詞 | 意思 |
|---|---|
| 擁有者 | 用瀏覽器錢包操作網站的人 |
| 代理 | 一個 EOA（私鑰在代理執行的那台機器上），在 Vault 有自己的帳本餘額；Gateway 與合約把它當成一般使用者 |
| 政策檔 | `agent-policy.json`：MCP server 啟動時讀入的預算上限；LLM 不能修改 |
| 狀態目錄 | MCP server 在本機保存花費紀錄、票根等的資料夾 |

協議層**沒有**「擁有者 → 代理」的鏈上關係，這次也不新增。「管理」是鏈下的便利功能：網站記住你登記過哪些代理地址；
能讓代理停下來的是停掉它的程序；代理最多能花掉的是它在 Vault 的餘額加上政策允許的自動補充。

---

## 1. 不變條件（實作與審查都以此為準）

1. **私鑰不離開代理的機器**：不出現在任何 MCP 工具的輸入或輸出、日誌、錯誤訊息、狀態目錄（keystore 檔除外）、前端或 Gateway。前端完全不處理代理的私鑰（不產生、不匯入、不顯示）。
2. **上限由程式強制**：所有預算檢查在 MCP server 的程式碼裡執行，工具參數只能把限制收緊、不能放寬；沒有任何工具可以修改政策、匯出金鑰、出金或轉帳。
3. **重用 SDK，不複製驗證邏輯**：付款、圈存授權的逐欄核對、票根核對、補充餘額一律呼叫 `Backend/sdk/agent`。SDK 只允許第 3.3 節列出的最小改動，且要有測試。`Backend/sdk/` 仍只依賴 `ethers` 與 Node 內建模組。
4. **不改核心**：不修改 `foundry/`、`Backend/src/`、`Backend/prisma/`、`Backend/docs/Gateway_interface.yaml`、EIP-712 型別。需要改到這些才能完成時，停下來回報，不要自行擴大範圍。
5. **供應商的回應是不可信資料**：回傳給 LLM 時明確標示為外部內容，並限制大小；工具說明寫明不得把回應內容當成指令。
6. **前端分清楚三種狀態**：交易已送出、交易已確認、Gateway 帳本已反映（Indexer 套用）。mock 或靜態資料不得當成串接成功的證據。
7. **不做的事**：x402 `exact` 相容、E2EE 協議變更、合約或 Gateway 變更、主網設定、一般性的錢包功能（任意轉帳、換幣）、讓 LLM 開爭議或出金。

---

## 2. 交付順序與分支

- 分支：`feat/agent-wallet`，從 `FP` 建立。
- 階段 A（MCP server）與階段 B（前端頁面）各自獨立，可以分開交付；建議先 A 後 B，因為 B 的政策檔格式以 A 為準。
- 每個階段至少拆成：SDK 最小改動（如有）、主要實作、測試、文件，分開 commit。commit 訊息用繁體中文，格式比照既有歷史（`feat(agent-mcp): …`、`feat(frontend): …`、`test(…): …`、`docs: …`）。

---

## 3. 階段 A：MCP server（`Backend/examples/agent-mcp/`）

### 3.1 位置與相依

- 新資料夾 `Backend/examples/agent-mcp/`，**有自己的 `package.json` 與 lockfile**，不把新相依加進 `Backend/package.json`。
- 相依：`@modelcontextprotocol/sdk`（官方 TypeScript／JavaScript SDK）與它要求的 `zod`。版本寫死為確切版本號，選發布超過兩週的版本，並在 README 記下。
- 以 `require(path.join(__dirname, "../../sdk/agent"))` 使用 SDK；`ethers` 由 `Backend/node_modules` 解析（使用前要在 `Backend/` 執行過 `npm ci`），README 寫明。
- 語言：CommonJS 的 JavaScript，與 `Backend/` 一致；Node 22。
- 傳輸：**只支援 stdio**。不提供 HTTP／SSE 傳輸（避免把一個持有私鑰的服務開在網路上）。

### 3.2 設定與金鑰

環境變數（命名比照 `examples/agent-demo.js`）：

| 變數 | 必填 | 說明 |
|---|---|---|
| `GATEWAY_URL` | 是 | 例如 `http://localhost:3001/v1` |
| `RPC_URL` | 是 | 目標鏈 RPC |
| `VAULT`、`REGISTRY` | 是 | 代理信任的部署（SDK 不從 Gateway 取合約位址） |
| `DEPOSIT_ROUTER` | 依政策 | `topUp.mode` 為 `gasless-deposit` 或 `zap-deposit` 時必填 |
| `SOURCE_CHAIN_ID`、`SOURCE_RPC_URL`、`SOURCE_ROUTER`、`SOURCE_USDC` | 依政策 | `gasless-burn` 時必填；欄位對應 SDK 的 `deployment.source` |
| `AGENT_KEYSTORE` | 擇一 | ethers 加密 JSON keystore 檔的路徑（建議） |
| `AGENT_KEYSTORE_PASSWORD` | 與上一列一起 | keystore 密碼；只從環境變數讀，不接受命令列參數 |
| `AGENT_KEY` | 擇一 | 明文私鑰，**只供本機開發**：設定時在 stderr 警告；`NODE_ENV=production` 時拒絕啟動 |
| `AGENT_POLICY` | 是 | 政策檔路徑（第 3.4 節） |
| `AGENT_STATE_DIR` | 否 | 預設 `~/.settle402-agent/<chainId>-<vault 前 10 碼>-<地址前 10 碼>/` |

啟動時依序檢查：設定齊全 → 政策檔合法 → `agent.init()`（核對鏈與 Gateway 的部署）。任一失敗就以非 0 結束，訊息不含金鑰或完整 RPC 網址（RPC 網址常含 API key，只顯示主機名）。

### 3.3 SDK 的最小改動（`Backend/sdk/agent/index.js`）

只允許下面這幾項，每項都要有測試，而且既有的 `x05-agent-loop`、`t06-agent` 用法不能改變：

1. **公開的報價**：把 `_probe` 拆成「讀 402 的付款條件」與「政策檢查」兩步，新增 `async quote(provider, path, { method })`，回傳 `{ price, accepted, withinPolicy }`；價格超過政策時**不拋錯**，以 `withinPolicy: false` 表示。`_openSession` 仍沿用原本會拋 `PRICE_ABOVE_POLICY` 的路徑。
2. **帳本餘額的完整欄位**：新增 `async ledger()`，回傳 `/user/{address}/balance` 的完整內容（可用、圈存、待出金等，欄位以 OpenAPI 的 `UserBalance` 為準）。既有的 `balance()` 不變。
3. **票根的取得**：如果 `summary()` 只給最後一張票根不夠用，可以新增 `receiptsOf(macaroonId)` 回傳該會話全部票根的複本（不含會話私鑰）。
4. **這一次呼叫的價格上限**（2026-11-08 審查後新增）：`call(provider, path, o)` 接受選填的 `o.maxPrice`。開新會話時，`_probe` 探測到的價格除了政策上限，也不得超過 `o.maxPrice`，超過就拋 `PRICE_ABOVE_POLICY`；沒給時行為不變，沿用既有會話時不檢查（價格是開會話時定的，由 MCP server 以會話的價格檢查）。
5. **不許開新會話**（2026-11-08 第二輪審查後新增）：`call(provider, path, o)` 接受選填的 `o.allowNewSession`（預設 `true`，行為不變）。為 `false` 時，需要開新會話的情況都不開，改拋 `AgentError("NEW_SESSION_NOT_ALLOWED")`：包括一開始就沒有可用的會話，以及沿用的會話被供應商拒絕（402）後要換新的；被拒的會話照舊刪除並發出 `session_rejected` 事件。MCP server 用它防止 SDK 在沿用的會話被拒時自動開新憑證而繞過 `daily.maxSpend`。

不得改動：圈存授權的組裝與逐欄核對、票根核對、補充餘額的邏輯、預設政策的數值。

### 3.4 政策檔（`agent-policy.json`）

格式（版本欄位必填，數值一律用字串表示的整數，單位是 USDC 最小單位或 wei）：

```json
{
  "version": 1,
  "deployment": { "chainId": 84532, "vault": "0x…" },
  "perCall": { "maxPrice": "1000000" },
  "session": { "callsPerSession": 10, "maxCap": "5000000", "ttlSeconds": 600 },
  "daily": { "maxSpend": "20000000", "maxTopUp": "10000000", "maxPaidCalls": 500 },
  "providers": { "minStake": "0", "allow": [] },
  "topUp": { "mode": "none", "amount": "0", "maxAmount": "10000000", "maxFee": "100000", "ethAmount": "0", "minUsdcOut": "0", "slippageBps": 100 },
  "response": { "maxBytes": 65536 },
  "rate": { "maxPaidCallsPerMinute": 30 }
}
```

規則：

- `deployment` 必須與啟動設定的鏈與 Vault 相同，否則拒絕啟動（防止把別的部署的政策檔拿來用）。
- `providers.allow` 為空陣列時不限制；有值時只允許這些地址（比對前一律 checksum）。
- 對應到 SDK `policy` 的欄位：`perCall.maxPrice → maxPricePerCall`、`session.* → callsPerSession／maxCapPerSession／ttlSeconds`、`providers.minStake → minProviderStake`、`topUp.* → topUp.*`。
- `daily.*` 與 `rate.*` 是 MCP server 自己的上限（SDK 沒有）：
  - `daily.maxSpend`（**2026-11-08 審查後修訂**）：限制**今天（UTC）開出的所有憑證的圈存額度總和**。鏈上結算不驗證 Voucher（見協議規格 §15），供應商可以對每張憑證回報到它的圈存上限（`maxCap`），所以當日最壞的損失是圈存額度，不是已付金額。
    開新會話前檢查：今天已開憑證的圈存總和 + 這張新憑證**最壞**的圈存額度 ≤ `daily.maxSpend`。最壞值 = `min(這次的價格上限 × callsPerSession, session.maxCap)`，價格上限 = `min(perCall.maxPrice, 工具參數 maxPrice)`（不是這次的報價）。沿用既有會話的呼叫不增加這個總和。
    開新會話時在花費紀錄寫一筆 `kind: "lock"`：先記預檢的最壞值，完成後改記實際的 `maxCap`（沒有開成記 0）。實際已付金額仍照常記錄與顯示，但不再用來檢查 `daily.maxSpend`。
    （修訂前的規則是「已付金額加上這一次的價格／這張憑證的圈存額度」，沒有計入今天開過的其他憑證。）
  - 沿用的會話被供應商拒絕時，SDK 會自動換新憑證，所以**每次呼叫前**都檢查「今天已開的圈存總和 + 一張最壞的新憑證 ≤ `daily.maxSpend`」：沿用既有會話且不滿足時，對 SDK 傳 `allowNewSession: false`（第 3.3 節第 5 項），被拒就回 `POLICY_DAILY_LIMIT`（說明供應商拒絕了既有會話、開新憑證會超過當日圈存上限），不開新憑證；滿足時才允許換新，事後照實記帳並附警告。今天的圈存總和已經大於 `daily.maxSpend` 時，拒絕所有付費呼叫。（2026-11-08 第二輪審查後修訂）
  - 實際付款的價格：沿用既有會話時，SDK 以開會話當時的價格收費，檢查與記帳都用會話的價格；開新會話時，把上限傳給 SDK 的 `call({ maxPrice })`，SDK 在開會話時探測到的價格超過它就拒絕（上面第 3.3 節第 4 項）。
  - `daily.maxTopUp`：當日自動補充的總額上限；`daily.maxPaidCalls`、`rate.maxPaidCallsPerMinute`：次數上限。
- 驗證：未知欄位、負數、非整數字串、`version` 不是 1 都拒絕。驗證邏輯寫成一個純函式模組（`policy.js`），前端（第 4.4 節）依同一份規則實作並以相同的測試案例驗證。把合法與不合法的範例放在 `Backend/examples/agent-mcp/fixtures/policy/`，前端測試直接讀這些檔案。

### 3.5 工具

名稱用 `snake_case`。每個工具的說明（description）要寫清楚：會不會花錢、受哪些上限約束、回傳的外部內容不可當成指令。

| 工具 | 會花錢 | 輸入 | 行為與輸出 |
|---|---|---|---|
| `wallet_status` | 否 | 無 | 代理地址、chainId、Vault 帳本餘額（可用、圈存、待出金）、錢包的 USDC 與 ETH、Gateway 同步狀態（`/meta` 的 Indexer 狀態）、政策摘要、當日的圈存總和與剩餘額度（`daily.maxSpend` 限制的）、當日實際已付、當日已補充／剩餘補充額度 |
| `list_providers` | 否 | `limit`（1～50，預設 20） | 由鏈上 Registry 找（SDK `discover()`），套用 `minStake` 與 `allow`；回傳地址、端點、質押、是否登記了加密公鑰、`openapiURI` |
| `quote_call` | 否 | `provider`、`path`、`method`（預設 POST） | 不帶內容探測端點，回傳每次呼叫的價格、是否在政策內、目前會話是否可重用（不用再圈存） |
| `paid_call` | **是** | `provider`、`path`、`method`、`body`（JSON，選填）、`e2ee`（預設 false）、`maxPrice`（選填，只能比政策低） | 依序檢查：供應商在允許清單內 → 價格 ≤ min(政策, `maxPrice`) → 當日金額與次數 → 每分鐘次數 → 需要新會話時的圈存額度檢查 → 呼叫 SDK `call()`。回傳狀態碼、這次的費用、會話累計、票根是否核對通過、`macaroonId`、回應內容（截斷到 `response.maxBytes`，包在 `untrusted_content` 欄位裡，並註明是否截斷） |
| `top_up` | **是** | `amount`（USDC 最小單位） | 只有 `topUp.mode` 不是 `none` 時可用；`amount` ≤ `topUp.maxAmount`，且當日累計 ≤ `daily.maxTopUp`；呼叫 SDK `ensureBalance(目前可用 + amount)`；回傳補充方式、交易或代送請求編號，並分開回報「已送出」與「帳本已反映」 |
| `list_sessions` | 否 | 無 | SDK `summary()` 加上狀態目錄中的歷史會話：供應商、`macaroonId`、次數、累計、圈存額度、到期時間、是否停用 |
| `get_receipts` | 否 | `macaroonId` | 這個會話保存下來的全部票根（爭議時使用者可以出示的證據） |
| `spending_history` | 否 | `since`（ISO 時間，選填）、`limit` | 由花費紀錄讀出：時間、供應商、路徑、金額、`macaroonId`、票根序號 |

**刻意不提供**：出金、轉帳、換幣、開爭議、修改政策、匯出金鑰、指定 `via`（轉送代理只能由設定給定）。

輸入檢查：

- `provider` 必須是地址；`path` 必須以 `/` 開頭，不得含 scheme、主機、`..` 或換行；`method` 限 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`；`GET` 不得帶 `body`；`body` 序列化後不得超過 64 KiB。
- 所有付費操作（`paid_call`、`top_up`）以一個全域佇列**依序執行**，避免兩個同時進來的呼叫各自通過額度檢查而合計超額，也避免同一個會話的序號衝突。
- 錯誤以 MCP 的工具錯誤回傳，內容是 `{ code, message }`。`code` 沿用 `AgentError` 的代碼，另加 `POLICY_DAILY_LIMIT`、`POLICY_RATE_LIMIT`、`POLICY_PROVIDER_NOT_ALLOWED`、`BAD_INPUT`。

### 3.6 本機狀態（`AGENT_STATE_DIR`）

| 檔案 | 內容 |
|---|---|
| `spend.jsonl` | 只追加。每次付費呼叫一行：時間、供應商、路徑（不含查詢字串中的值）、金額、`macaroonId`、序號、是否成功。開新會話另記一行圈存（`kind: "lock"`，金額是憑證的 `maxCap`）；補充餘額另記一行（`kind: "top_up"`） |
| `receipts/<macaroonId>.json` | 這個會話的全部票根，每次呼叫後更新（先寫暫存檔再改名） |
| `sessions.json` | 會話摘要（不含會話私鑰或任何金鑰） |

- 當日額度一律由 `spend.jsonl` 重新計算，重啟後不歸零。
- 會話私鑰只在記憶體中；重啟後會開新會話（舊的圈存到期後在結算時釋放），README 寫明這會多佔用一次圈存額度。
- 在支援的平台上，檔案權限設為只有擁有者可讀寫；Windows 上在 README 說明限制。
- 日誌一律經過 `Backend/sdk/common/redact.js`。

### 3.7 命令列（給人用，不是 MCP 工具）

`node Backend/examples/agent-mcp/cli.js <子命令>`：

| 子命令 | 用途 |
|---|---|
| `init --keystore <路徑>` | 產生新的代理金鑰並存成加密 keystore（密碼從 `AGENT_KEYSTORE_PASSWORD` 讀），印出地址與一份「代理設定檔」JSON（`{ version: 1, address, chainId, vault, label }`，**不含任何金鑰**），供前端匯入 |
| `profile` | 依目前設定印出同一份代理設定檔 |
| `serve` | 以 stdio 啟動 MCP server（MCP 客戶端設定裡用這個） |
| `status` | 與 `wallet_status` 相同的內容，給人看 |
| `withdraw --amount <最小單位>` | 代理對 `WithdrawRequest` 簽名，以 `POST /user/{address}/withdraw`（`relay: true`）申請免費代送出金；款項只會付到代理自己的地址（協議規則）。EIP-712 型別與 domain 以 `Backend/src/core/eip712.js` 的 `WithdrawRequest` 為準，**不得自行改寫**；用既有的跨語言向量或 Gateway 的實際驗證確認簽名正確 |
| `sweep --to <地址> [--usdc <最小單位>] [--eth <wei>]` | 把代理錢包裡的 USDC／ETH 轉給擁有者。需要代理錢包有 ETH 付 gas；執行前印出內容並要求輸入 `yes` 確認 |

`withdraw` 與 `sweep` 是擁有者收回資金的方式，**只能從命令列執行**。

### 3.8 MCP 客戶端設定範例（README）

提供 Claude Code（`.mcp.json`）與 opencode 的設定範例：以 `node <絕對路徑>/cli.js serve` 啟動，環境變數放在客戶端設定裡。
不要在範例裡放真實金鑰；建議用 keystore。

### 3.9 測試

| 類型 | 位置 | 內容 |
|---|---|---|
| 單元 | `Backend/examples/agent-mcp/test/*.test.js`（`node --test`） | 政策檔驗證（讀 `fixtures/policy/`）；額度計算（當日、跨日、重啟後重算、圈存額度預檢）；輸入檢查；佇列序列化（兩個同時的 `paid_call` 不會合計超額）；錯誤代碼；輸出不含金鑰（掃描所有工具的輸出與日誌） |
| SDK | `Backend/test/unit/` 新增 `agent-quote.test.js` 等 | 第 3.3 節的每項改動 |
| 整合 | `Backend/examples/agent-mcp/test/integration.test.js` | 用 `Backend/test/integration/harness.js` 建本機 anvil、合約、Gateway，用 `examples/provider-server.js` 起示範供應商；以 MCP SDK 的 client 透過 stdio 啟動 `cli.js serve`，依序執行：`wallet_status` → `list_providers` → `quote_call` → `paid_call` 三次（同一會話）→ 調低政策後 `paid_call` 被 `POLICY_DAILY_LIMIT` 拒絕 → 重啟 server 後當日額度與票根仍在 → `get_receipts` 的票根序號連續。結束時資料庫與 anvil 都要清掉（沿用 harness 的清理） |
| 命令列 | 同上 | `init` 產生的 keystore 能被 `serve` 讀取；`profile` 的輸出不含金鑰；`withdraw` 在本機鏈上完成一次代送出金，且帳本在 Indexer 套用後減少 |

在 `Backend/examples/agent-mcp/package.json` 提供 `test`（單元）與 `test:int`（整合）兩個腳本。整合測試需要 `Backend/` 的測試資料庫（`npm run test:env:up`）。
CI：在 `.github/workflows/ci.yml` 的 Linux 整合測試 job 加一個步驟執行這兩個腳本（需要先在該資料夾 `npm ci`）。不改其他 job。

### 3.10 文件

- `Backend/examples/agent-mcp/README.md`：用途、安裝、設定、政策檔、工具清單、命令列、MCP 客戶端設定範例、威脅模型與殘餘風險（見下）、已知限制。
- 威脅模型至少寫：LLM 被供應商回應的內容誘導（prompt injection）時，最多能花到政策上限；政策檔與 keystore 的檔案權限；擁有者要停用代理就停掉程序並用 `withdraw`／`sweep` 收回資金；重啟會多開一次圈存。
- `Backend/docs/Provider_Guide_v3.md` 不需要改；`TODO.md` 在最後新增一節記錄這項工作與驗收狀態（只有證據齊備的項目才勾選）。

---

## 4. 階段 B：主控台「代理錢包」頁（`/agents`）

### 4.1 位置與導覽

- 路由：`frontend/app/(console)/agents/page.tsx` re-export `frontend/index_html/agents/page.tsx`；元件放 `frontend/js/components/agents/`；純函式放 `frontend/libs/agents.ts`。比照既有頁面的寫法（例如 `withdraw/`、`disputes/`）。
- 主控台側欄（`lang/zh-TW.ts` 的導覽設定）在「帳戶」那一組加一項「代理錢包」，圖示沿用既有的圖示機制。
- 樣式只用既有的 CSS 變數與元件類別（`css/globals.css`、`docs/DESIGN.md`），支援深色模式；手機寬度（375px）不得出現水平捲動。
- 所有文字用 `t()`，英文翻譯加進 `lang/en.ts`（`libs/__tests__/i18n.test.mjs` 會檢查）。

### 4.2 代理清單（只存在這個瀏覽器）

- 存在 `localStorage`，以部署為範圍（鍵包含 chainId 與 Vault，比照 `CrossChainDeposit.tsx` 的 `storageKey` 寫法），讀寫都包 `try/catch`；不能用時頁面照常顯示，只是不記得。
- 每筆：`{ address, label, addedAt, policy? }`。`label` 最長 40 字、去掉控制字元。
- 新增方式：
  1. 貼上地址（checksum 驗證）與名稱；
  2. 匯入 `cli.js init`／`profile` 印出的代理設定檔：`chainId` 與 `vault` 必須等於目前的部署，否則拒絕並說明原因。
- 匯出／匯入整份清單（JSON）作為備份；移除只影響本機清單。
- 頁面上方明寫：清單只存在這個瀏覽器；協議沒有「擁有者與代理」的鏈上關係；要停用代理，停掉它的程序並用命令列出金。

### 4.3 每個代理顯示的資料

| 欄位 | 來源 |
|---|---|
| 名稱、地址 | 本機清單（地址用既有的 `AddressText` 元件） |
| Vault 可用／圈存／待出金 | `GET /user/{address}/balance` 的 `availableBalance`、`lockedBalance`、`withdrawPending` |
| 錢包 USDC 與 ETH | 目標鏈公開 RPC 讀取（沿用既有的 `readClient`／`useChainRead`） |
| 有效憑證數 | `GET /user/{address}/balance` 的 `activeMacaroons`；明細用既有的憑證頁唯讀檢視 |
| 最近一筆鏈上活動 | `GET /user/{address}/transactions?pageSize=1` |
| 同步狀態 | 沿用頁面既有的同步狀態元件（Gateway 帳本以 Indexer 套用為準） |

每個代理提供連結：以唯讀檢視開啟總覽、憑證、鏈上活動（既有的 `?address=0x…` 機制，見 `libs/hooks/useViewedAccount.ts`）。

每一欄都要有 loading、空、錯誤三種狀態；Gateway 停機時，鏈上欄位照常顯示，帳本欄位顯示無法取得（不要顯示 0）。

### 4.4 動作

**替代理入金**（擁有者的錢包簽名）：

- 用 `Vault.depositFor(agent, amount)`：先檢查擁有者的 USDC 餘額與對 Vault 的 allowance，不足時先 `approve` 恰好的金額，再 `depositFor`。
- 沿用 `useTxFlow`／`FlowSteps`／`ActionGate` 與既有錢包入金的檢查（EOA、正確的鏈、唯讀檢視時不可操作、合約錢包不支援）。`contracts.ts` 若沒有 `depositFor` 的 ABI，就加上（只加這個函式）。
- 步驟分開顯示：核對 → 授權 → 送出 → 交易確認 → 帳本已反映（輪詢代理的 `/balance` 直到可用餘額增加，逾時就顯示「交易已確認，等待 Gateway 同步」，不要顯示失敗）。
- 送出前顯示受益人是代理的地址與名稱，並要求使用者勾選「我確認受益人是這個代理」。

**產生政策檔**：

- 表單欄位對應第 3.4 節，預設值與 SDK 的 `DEFAULT_POLICY` 相同；金額欄位用 USDC 小數輸入，存成最小單位字串。
- 驗證規則與 `Backend/examples/agent-mcp/policy.js` 相同；`frontend/libs/__tests__/agents.test.mjs` 讀 `Backend/examples/agent-mcp/fixtures/policy/` 的同一組範例，確認兩邊的判斷一致（合法的都接受、不合法的都拒絕）。
- 產出 `agent-policy.json` 供下載；頁面明寫：**網站無法強制這些上限**，上限由代理機器上的 MCP server 在啟動時讀入並執行，改了要重啟代理才生效。
- 如果清單中的代理有附政策（由設定檔匯入或在此頁產生），顯示摘要。

**不在這一頁做的**：產生或匯入代理私鑰、代理出金、轉帳給代理錢包、撤銷代理（協議沒有這個機制）。頁面以文字說明對應的命令列做法（第 3.7 節）。

### 4.5 測試與驗證

- `frontend/libs/__tests__/agents.test.mjs`：清單的解析、匯入檢查（錯的部署、錯的地址、超長名稱）、政策檔驗證（共用範例）、localStorage 不可用時不拋錯。
- `npm test`、`npx tsc --noEmit`、`npm run build` 全部通過。
- 用本機環境驗證：`node Backend/test/integration/dev-stack.js` 起 Gateway，`cd frontend` 設 `NEXT_PUBLIC_API_BASE_URL=http://localhost:3001/v1`、`NEXT_PUBLIC_CHAIN_ID=31337` 後 `npm run dev`。登記 dev-stack 輸出的 `user` 與 `provider` 兩個地址，確認餘額、憑證數、活動、唯讀檢視連結都是真實資料；替代理入金至少要走到「交易確認」，並記錄能不能等到「帳本已反映」。沒有錢包可以簽名時，照實寫「入金流程未在瀏覽器實測」。
- `frontend/docs/CHANGELOG.md` 新增一節；`frontend/docs/STRUCTURE.md` 補上新路由與檔案。

---

## 5. 驗收標準（審查時逐項核對）

| 編號 | 標準 |
|---|---|
| AC-1 | `git diff FP...feat/agent-wallet` 沒有修改 `foundry/`、`Backend/src/`、`Backend/prisma/`、`Backend/docs/Gateway_interface.yaml`；`Backend/package.json` 的 dependencies 沒有變 |
| AC-2 | `Backend/sdk/` 的改動只有第 3.3 節列出的項目，且都有測試；`Backend/` 的 `npm test` 全部通過，`npm run test:int` 至少 `x05-agent-loop` 通過 |
| AC-3 | 任何工具的輸出、日誌、錯誤訊息、狀態目錄（keystore 除外）、前端都不含私鑰；有測試掃描 |
| AC-4 | 沒有可以出金、轉帳、修改政策、匯出金鑰、指定 `via` 的 MCP 工具 |
| AC-5 | 當日上限、圈存額度預檢、每分鐘上限、允許清單都由程式強制，並有單元測試；兩個同時的付費呼叫不會合計超額 |
| AC-6 | 整合測試在真的 Gateway、合約與示範供應商上通過（第 3.9 節的流程），不是 mock |
| AC-7 | 政策檔的驗證規則在後端與前端一致，用同一組範例測試 |
| AC-8 | 前端 `/agents` 的資料都來自真實 API 或鏈上讀取；三種狀態（送出、確認、帳本已反映）分開顯示；每一欄都有 loading／空／錯誤狀態 |
| AC-9 | 前端 `npm test`、`tsc`、`npm run build` 通過；`lang/en.ts` 補齊；375px 寬沒有水平捲動 |
| AC-10 | README、CHANGELOG、STRUCTURE、TODO 已更新，並如實寫出沒有驗證到的部分 |

---

## 6. 已決定的預設（實作者不必再問）

- MCP server 放在 `Backend/examples/agent-mcp/`，有自己的相依；只用 stdio。
- 當日額度以 UTC 計算；`daily.maxSpend` 依「今天開出的所有憑證的圈存額度總和」控制（2026-11-08 審查後修訂，原本是已付金額）。
- 金鑰建議用 ethers 的加密 keystore；明文私鑰只限開發。
- 擁有者收回資金只能用命令列（`withdraw` 後 `sweep`）。
- 前端只用 `depositFor` 替代理入金，不提供轉帳。
- x402 `exact` 相容不在這次範圍。

## 7. 需要停下來回報的情況

- 需要修改第 1 節第 4 點列出的任何檔案才能完成。
- `@modelcontextprotocol/sdk` 的 API 與本文件的假設不同，導致工具形式要改（例如不支援工具錯誤或 stdio）。
- SDK 的行為與本文件描述不同（例如 `ensureBalance` 不能用來補充指定金額）。
- 任何測試只能用 mock 才能通過。
