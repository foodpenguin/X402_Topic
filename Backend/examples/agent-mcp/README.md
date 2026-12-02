# 代理錢包的 MCP server（`Backend/examples/agent-mcp/`）

把 [`Backend/sdk/agent`](../../sdk/agent/index.js)（無頭代理）包成 MCP 工具，讓 Claude、opencode 這類 LLM 代理能「查餘額、找供應商、問價、付費呼叫、補充餘額、查花費與票根」，
而且**預算上限由這裡的程式強制執行，不是由 LLM 自律**。規格見 [AGENT_WALLET_PLAN_2026-11.md](../../../AGENT_WALLET_PLAN_2026-11.md)。

這是**參考實作**：範圍限於支付流程所需，不是通用 SDK。它不改合約、Gateway、API、簽名格式或資料庫；
協議層沒有「擁有者 → 代理」的鏈上關係，代理對 Vault 與 Gateway 來說就是一般使用者（一個 EOA）。
付款、圈存授權的逐欄核對、票根核對與補充餘額一律由 SDK 執行，這裡不複製那些驗證邏輯。

| 名詞 | 意思 |
|---|---|
| 擁有者 | 用瀏覽器錢包操作主控台的人 |
| 代理 | 一個 EOA；私鑰在執行 MCP server 的那台機器上；在 Vault 有自己的帳本餘額 |
| 政策檔 | `agent-policy.json`：啟動時讀入的預算上限；LLM 的工具不能修改 |
| 狀態目錄 | 本機保存花費紀錄、票根與會話摘要的資料夾 |

## 安裝

需要 Node 22。SDK 的 `ethers` 由 `Backend/node_modules` 解析，所以**要先在 `Backend/` 執行 `npm ci`**，再在本資料夾執行：

```bash
cd Backend && npm ci
cd examples/agent-mcp && npm ci
```

本資料夾有自己的 `package.json` 與 lockfile，不影響 `Backend/package.json` 的相依。

| 相依 | 版本（確切版本，發布超過兩週） |
|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2（2026-10-23） |
| `zod` | 4.6.7（2026-10-12；3.x 的 3.25.76 有 `npm audit` 的高風險通報 GHSA-mrhx-c7xc-m3w5，4.6.6 起修正） |

間接相依由 `package-lock.json` 固定；`npm ci` 只裝 lockfile 裡的版本。初次建立 lockfile 時，這 99 個套件都已發布超過兩週，且 `npm audit` 為 0。
之前曾在 `package.json` 加 `overrides`，把七個當時近兩週才發布的間接相依（`hono`、`@hono/node-server`、`express-rate-limit`、`ip-address`、`jose`、`qs`、`encodeurl`）釘在較舊的版本；
那些新版本沒有已知問題，只是為了符合「發布超過兩週」，所以已移除（lockfile 仍是原本的版本）。
**更新相依時**：`npm update` 之後用 `npm audit` 檢查；若新版本有通報，改用 `overrides` 釘在沒有通報的版本，並在這裡寫下原因與移除的條件（上游修正後）；`overrides` 不要只為了版本的新舊而加。
這些間接相依在 stdio 模式下大多不會被載入（`hono` 等屬於 MCP SDK 的 HTTP 傳輸）。

## 設定

只支援 **stdio** 傳輸；不提供 HTTP／SSE（不把一個持有私鑰的服務開在網路上）。環境變數（命名比照 `examples/agent-demo.js`）：

| 變數 | 必填 | 說明 |
|---|---|---|
| `GATEWAY_URL` | 是 | 例如 `http://localhost:3001/v1` |
| `RPC_URL` | 是 | 目標鏈 RPC |
| `VAULT`、`REGISTRY` | 是 | 代理信任的部署（SDK 不從 Gateway 取得合約位址） |
| `DEPOSIT_ROUTER` | 依政策 | `topUp.mode` 為 `gasless-deposit` 或 `zap-deposit` 時必填 |
| `SOURCE_CHAIN_ID`、`SOURCE_RPC_URL`、`SOURCE_ROUTER`、`SOURCE_USDC` | 依政策 | `gasless-burn` 時必填，對應 SDK 的 `deployment.source`；啟動時讀來源鏈上 USDC 的 domain 並與 `DOMAIN_SEPARATOR` 核對 |
| `AGENT_KEYSTORE` | 擇一 | ethers 加密 JSON keystore 檔的路徑（建議） |
| `AGENT_KEYSTORE_PASSWORD` | 與上一列一起 | keystore 密碼；只從環境變數讀，不接受命令列參數 |
| `AGENT_KEY` | 擇一 | 明文私鑰，**只供本機開發**：設定時在 stderr 警告；`NODE_ENV=production` 時拒絕啟動 |
| `AGENT_POLICY` | 是（serve、status） | 政策檔路徑 |
| `AGENT_STATE_DIR` | 否 | 預設 `~/.settle402-agent/<chainId>-<vault 前 10 碼>-<地址前 10 碼>/` |
| `RPC_BATCH_MAX_COUNT` | 否 | 單一請求內合併的 JSON-RPC 呼叫數，預設 1（有流量限制的公開 RPC 在節流時會讓合併的請求整批失敗） |

啟動時依序檢查：設定齊全 → 政策檔合法 → 連上 RPC 並核對政策檔的 `deployment.chainId` → `agent.init()`（核對鏈與 Gateway 的部署）→ 取得狀態目錄的鎖。
任一失敗就以非 0 結束；訊息不含金鑰或完整的 RPC 網址（RPC 網址常含 API key，只顯示主機名）。**Gateway 在啟動時必須可連線**（`agent.init()` 要讀 `/meta`）。

## 政策檔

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

- 金額一律用**字串表示的整數**（USDC 最小單位：`1000000` = 1 USDC；`ethAmount` 是 wei）；次數、秒數、`chainId`、`slippageBps`、`maxBytes` 是 JSON 整數。
- 只有 `version`（必須是 1）與 `deployment` 必填；缺少的區與欄位用預設值（與 SDK 的 `DEFAULT_POLICY` 相同；測試會核對）。
- `deployment` 必須與啟動設定的鏈與 Vault 相同，否則拒絕啟動（防止把別的部署的政策檔拿來用）。
- 未知欄位、負數、非整數字串、型別錯誤、超出範圍都拒絕。`providers.allow` 為空時不限制；有值時只允許這些地址（比對前一律 checksum）。
- 一致性：`session.maxCap ≥ perCall.maxPrice`；`zap-deposit` 要有 `ethAmount` 與 `minUsdcOut`；gasless 的 `amount ≤ maxAmount`；補充餘額開啟時 `topUp.maxAmount ≤ daily.maxTopUp`。
- 對應到 SDK `policy`：`perCall.maxPrice → maxPricePerCall`、`session.* → callsPerSession／maxCapPerSession／ttlSeconds`、`providers.minStake → minProviderStake`、`topUp.* → topUp.*`。
  `daily.*`、`rate.*`、`response.*` 是 MCP server 自己的上限（SDK 沒有）。

驗證邏輯在 [`policy.js`](policy.js)（純函式）。[`fixtures/policy/`](fixtures/policy/) 有合法與不合法的範例與 `manifest.json`（每個不合法的範例的預期錯誤 path 與順序）；
前端的「代理錢包」頁（曾依同一份規則實作）已於 2026-12-03 移除；規則與這些範例由 `test/policy.unit.test.js` 驗證。

### 上限怎麼算

| 上限 | 規則 |
|---|---|
| `daily.maxSpend` | 限制**今天（UTC）開出的所有憑證的圈存額度總和**。協議不驗證鏈下的 Voucher 與票根，供應商可以回報到每張憑證的圈存上限，所以最壞的損失是圈存額度，不是已付金額。**開新會話前**：今天已開憑證的圈存總和 + 這張新憑證**最壞**的圈存額度 ≤ `daily.maxSpend`；最壞值 = `min(這次的價格上限 × callsPerSession, session.maxCap)`，價格上限是 `min(perCall.maxPrice, 工具參數 maxPrice)`（不是這次的報價）。沿用既有會話的呼叫不增加這個總和（若供應商拒絕了既有會話，換新憑證會超過上限時不換，見威脅模型第 2 點）；實際已付金額照常記錄與顯示，但不再用來檢查它 |
| `daily.maxPaidCalls`、`rate.maxPaidCallsPerMinute` | 次數上限；計的是「送到 SDK 的付費呼叫嘗試」（沒被收費的失敗也算一次） |
| `daily.maxTopUp` | 當日補充餘額的總額。補充一次最多多少由 SDK 保證不超過 `topUp.maxAmount`，所以**要補充時先檢查「今天已補的 + `topUp.maxAmount` ≤ `daily.maxTopUp`」**（寧可保守）；實際補了多少照實記帳。`maxAmount` 請設成你願意接受的單次最大補充額 |
| 價格 | 實際付款的價格 `≤ min(perCall.maxPrice, 工具參數 maxPrice)`；工具參數只能把限制收緊，不能放寬。**沿用既有會話時**，SDK 以開會話當時的價格收費，所以檢查的是會話的價格，不是這次的報價；**開新會話時**，上限傳給 SDK 的 `call({ maxPrice })`，SDK 在開會話時再探測的價格超過它就拒絕（供應商在詢價之後漲價也過不了）。開完之後再核對新會話的圈存額度與價格沒有超過預檢的最壞值，超過就記錄並回報錯誤 |
| 供應商 | 必須在 Registry 啟用、質押不低於 `minStake`、端點是 http(s)；`allow` 非空時必須在清單內 |

當日額度**一律由 `spend.jsonl` 重新計算**，重啟後不歸零。花費先寫一行 `pending`（以預留的金額計），完成後再追加同一個 id 的 `done`（實際金額）；
行程在呼叫途中被強制結束時，pending 的那一行仍計入額度（寧可多算）。傳輸層的失敗（連線中斷、逾時）無法確定供應商有沒有計入這次呼叫，一律照價格計入。
開新會話時另寫一行 `kind: "lock"`：先預留最壞的圈存額度，完成後改記實際的 `maxCap`（沒有開成記 0；傳輸層失敗而不知道憑證有沒有簽發時照最壞值記）。`daily.maxSpend` 檢查的就是這些 `lock` 的當日總和。

## 工具

名稱用 `snake_case`。每個工具的說明都寫明會不會花錢、受哪些上限約束，以及回傳的外部內容不可當成指令。

| 工具 | 會花錢 | 輸入 | 行為 |
|---|---|---|---|
| `wallet_status` | 否 | 無 | 代理地址、chainId、Vault 帳本餘額（可用、圈存、待出金…）、錢包的 USDC 與 ETH、Gateway 的 Indexer 同步狀態、政策、當日（`today`）的圈存總和 `locked`／剩餘 `remainingLock`（`daily.maxSpend` 限制的）、實際已付 `spent`、當日已補充／剩餘補充額度。讀不到的欄位顯示 `error`，不顯示 0 |
| `list_providers` | 否 | `limit`（1～50，預設 20） | 由鏈上 Registry 找（SDK `discover()`），套用 `minStake` 與 `allow`；地址、端點、質押、是否登記了加密公鑰、`openapiURI`（供應商填的文字，截斷並去掉控制字元） |
| `quote_call` | 否 | `provider`、`path`、`method`（預設 POST） | 不帶內容探測端點：價格、是否在政策內、目前會話是否可重用、新會話預期要圈存多少（`newSessionLock`）與開新會話前檢查 `daily.maxSpend` 用的最壞值（`newSessionWorstLock`）、當日額度 |
| `paid_call` | **是** | `provider`、`path`、`method`、`body`（JSON，選填）、`e2ee`（預設 false）、`maxPrice`（選填，只能比政策低） | 檢查依序：允許清單 → 價格（沿用會話時是會話的價格）→ 當日付費呼叫次數 → 每分鐘次數 → 新會話的圈存總額（`daily.maxSpend`，最壞值）與必要時的補充額度 → SDK `call()`。回傳狀態碼、這次的費用、會話累計、票根是否核對通過、`macaroonId`、回應內容（截斷到 `response.maxBytes`，放在 `untrusted_content`，註明是否截斷） |
| `top_up` | **是** | `amount`（USDC 最小單位） | 只有 `topUp.mode` 不是 `none` 時可用；`amount ≤ topUp.maxAmount`；呼叫 SDK `ensureBalance(目前可用 + amount)`；分開回報「已送出」「已確認」「帳本已反映」。已送出但帳本尚未反映（逾時）不是失敗 |
| `list_sessions` | 否 | 無 | 目前持有的會話加上狀態目錄中的歷史：供應商、`macaroonId`、次數、累計、圈存額度、到期時間、是否停用 |
| `get_receipts` | 否 | `macaroonId`（UUID 或 bytes32 雜湊） | 這個會話保存下來的全部票根（供應商簽的 EIP-712 `Receipt`，爭議時使用者可以出示） |
| `spending_history` | 否 | `since`（ISO 時間）、`limit` | 由花費紀錄讀出：時間、供應商、路徑（不含查詢字串的值）、金額、`macaroonId`、票根序號 |

**刻意不提供**：出金、轉帳、換幣、開爭議、修改政策、匯出金鑰、指定 `via`（轉送代理只能由設定給定）。

輸入檢查：`provider` 必須是地址（checksum 要正確）；`path` 必須以 `/` 開頭，不得含 scheme、主機（含 `//` 開頭）、`..`（含百分比編碼）、空白、換行、控制字元、反斜線或 `#`；
`method` 限 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`；`GET` 不得帶 `body`；`body` 序列化後不得超過 64 KiB。

所有付費操作（`paid_call`、`top_up`）經同一個全域佇列**依序執行**：兩個同時進來的呼叫不會各自通過額度檢查而合計超額，同一個會話的序號也不會衝突。

錯誤以 MCP 的工具錯誤回傳，內容是 `{ code, message }`：`code` 沿用 SDK 的 `AgentError`（`PRICE_ABOVE_POLICY`、`INSUFFICIENT_BALANCE`、`INVALID_RECEIPT`、`PAYMENT_REJECTED`、`TOPUP_*`…），
另有 `POLICY_DAILY_LIMIT`、`POLICY_RATE_LIMIT`、`POLICY_PROVIDER_NOT_ALLOWED`、`BAD_INPUT`；不認得的例外是 `INTERNAL`，訊息中的網址已遮掉。
票根無效時（`INVALID_RECEIPT`）供應商已把這次呼叫計入用量：照價格計入已付金額、停用該會話、證據留在狀態目錄。

## 本機狀態（`AGENT_STATE_DIR`）

| 檔案 | 內容 |
|---|---|
| `spend.jsonl` | 只追加。每次付費呼叫一行（`kind: "paid_call"`）：時間、供應商、路徑（只留查詢字串的欄位名稱）、金額、`macaroonId`、序號、是否成功。開新會話另記一行圈存（`kind: "lock"`，金額是憑證的 `maxCap`），補充餘額另記一行（`kind: "top_up"`） |
| `receipts/<macaroonIdHash>.json` | 這個會話的全部票根，每次呼叫後更新（先寫暫存檔再改名） |
| `sessions.json` | 會話摘要（不含會話私鑰或任何金鑰；保留最近 500 筆） |
| `server.lock` | 同一個狀態目錄同時只有一個 server（額度檢查與序列化只在單一行程內成立）；行程沒有正常結束時，下次啟動會接手 |

- 會話私鑰只在記憶體中。**重啟後會開新會話**：舊的圈存到期後在結算時釋放，所以重啟會**多佔用一次圈存額度**（`session.maxCap` 以內）直到舊憑證到期。
- 檔案權限在支援的平台上設為只有擁有者可讀寫（目錄 0700、檔案 0600）。**Windows 不支援這樣的權限位元**：請把狀態目錄、keystore 與政策檔放在只有該使用者可存取的位置（NTFS ACL）。
- 日誌一律寫到 stderr（stdout 是 MCP 的通道），經過 `sdk/common/redact.js`（網址）與秘密遮蔽（私鑰、keystore 密碼、會話私鑰）。

## 命令列（給人用，不是 MCP 工具）

`node Backend/examples/agent-mcp/cli.js <子命令>`（stdout 只輸出結果 JSON，說明寫到 stderr）：

| 子命令 | 用途 |
|---|---|
| `init --keystore <路徑> [--label <名稱>]` | 產生新的代理金鑰，存成加密 keystore（密碼從 `AGENT_KEYSTORE_PASSWORD` 讀；不覆蓋既有檔案）；stderr 印地址，stdout 印「代理設定檔」`{ version: 1, address, chainId, vault, label }`（**不含任何金鑰**，供前端「代理錢包」頁匯入）。需要 `RPC_URL` 與 `VAULT` |
| `profile [--label <名稱>]` | 依目前設定印出同一份代理設定檔（只讀 keystore 內的明文地址，不需要密碼） |
| `serve` | 以 stdio 啟動 MCP server（MCP 客戶端設定裡用這個） |
| `status` | 與 `wallet_status` 相同的內容，給人看（不取得狀態目錄的鎖，可與 server 同時執行） |
| `withdraw --amount <最小單位>` | 代理對 `WithdrawRequest` 簽名（EIP-712 型別與 domain 同 `Backend/src/core/eip712.js`，`Backend/test/unit/agent-mcp-withdraw.test.js` 逐項比對），以 `POST /user/{address}/withdraw`（`relay: true`）申請免費代送出金；款項只會付到代理自己的地址（協議規則）。等待代送完成最多 120 秒；Gateway 在啟動時要可連線 |
| `sweep --to <地址> [--usdc <最小單位>] [--eth <wei>]` | 把代理**錢包**裡（不是 Vault 裡）的 USDC／ETH 轉給擁有者；沒有任何旗標時轉出全部 USDC。需要錢包有 ETH 付 gas；執行前印出內容並要求輸入 `yes`（沒有略過確認的旗標） |

`withdraw` 與 `sweep` 是擁有者收回資金的方式，**只能從命令列執行**，MCP 工具沒有對應的功能。收回的順序：先停掉 MCP server 的程序，`withdraw` 把 Vault 帳本的餘額提到代理的錢包，再 `sweep` 轉給擁有者。

## MCP 客戶端設定範例

以 `node <絕對路徑>/cli.js serve` 啟動，環境變數放在客戶端設定裡。範例不放真實金鑰；用 keystore，密碼從啟動客戶端的環境變數展開，不要寫進設定檔。

Claude Code（專案的 `.mcp.json`）：

```json
{
  "mcpServers": {
    "settle402-agent": {
      "command": "node",
      "args": ["/abs/path/to/Backend/examples/agent-mcp/cli.js", "serve"],
      "env": {
        "GATEWAY_URL": "http://localhost:3001/v1",
        "RPC_URL": "http://127.0.0.1:8545",
        "VAULT": "0x…",
        "REGISTRY": "0x…",
        "AGENT_KEYSTORE": "/abs/path/to/agent-keystore.json",
        "AGENT_KEYSTORE_PASSWORD": "${AGENT_KEYSTORE_PASSWORD}",
        "AGENT_POLICY": "/abs/path/to/agent-policy.json"
      }
    }
  }
}
```

opencode（`opencode.json`）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "settle402-agent": {
      "type": "local",
      "command": ["node", "/abs/path/to/Backend/examples/agent-mcp/cli.js", "serve"],
      "enabled": true,
      "environment": {
        "GATEWAY_URL": "http://localhost:3001/v1",
        "RPC_URL": "http://127.0.0.1:8545",
        "VAULT": "0x…",
        "REGISTRY": "0x…",
        "AGENT_KEYSTORE": "/abs/path/to/agent-keystore.json",
        "AGENT_KEYSTORE_PASSWORD": "{env:AGENT_KEYSTORE_PASSWORD}",
        "AGENT_POLICY": "/abs/path/to/agent-policy.json"
      }
    }
  }
}
```

（`${VAR}` 與 `{env:VAR}` 的展開語法依各客戶端的文件；改設定前請以該客戶端目前的版本為準。）

## 威脅模型與殘餘風險

**這個 server 防的是**：LLM 被供應商回應的內容誘導（prompt injection）、或自己判斷錯誤時，**透過 MCP 工具**最多能花多少錢。

1. **prompt injection**：供應商的回應是不可信資料，包在 `untrusted_content` 並限制大小；工具說明要求不得把它當成指令。但這只是提示，**不是保證**：真正的防線是上面的政策上限。
   被誘導的 LLM 最多能花到政策上限：每次價格、當日的圈存總額、當日次數、每分鐘次數、允許清單、補充額度；沒有任何工具能出金、轉帳、修改政策、匯出金鑰或指定轉送者。
2. **當日最壞的損失就是 `daily.maxSpend`**（2026-11-08 審查後修訂）：協議不驗證鏈下的 Voucher 與票根，不誠實的供應商可以對每張憑證回報到它的圈存上限（`maxCap`），所以損失的上限是圈存額度，不是已付金額。
   `daily.maxSpend` 因此限制「今天開出的所有憑證的圈存額度總和」：開新憑證前，今天已開的加上這張最壞的圈存額度不得超過，沿用既有憑證的呼叫不增加。
   還沒涵蓋的：
   - 同一天的上限只算今天（UTC）開出的憑證；昨天開的憑證若在今天結算，它的圈存不計入今天。憑證最長 `session.ttlSeconds`（至多 3600 秒），所以跨日只影響午夜前後；
   - 沿用的會話被供應商拒絕時，SDK 會自動換一張新憑證，這會繞過開新會話前的檢查。所以每次呼叫前都算「今天已開的總和 + 一張最壞的新憑證」：超過 `daily.maxSpend` 時，對 SDK 傳 `allowNewSession: false`，
     被拒就停在 `POLICY_DAILY_LIMIT`（訊息說明供應商拒絕了既有會話、開新憑證會超過當日圈存上限），不開新憑證，也沒有收費；不超過時才允許換新，事後照實記進總和並附警告。
     惡意供應商每次都拒絕時，當日開出的憑證因此不會超過 `daily.maxSpend`（被拒的舊憑證已計入）。總和已經大於 `daily.maxSpend`（政策調低）時，拒絕所有付費呼叫，包括沿用既有會話的；
   - 最終的上限仍是代理在 Vault 的餘額加上政策允許的自動補充；**只替代理入你願意損失的金額**。
   - 回報超過 Voucher 金額的供應商，使用者的證據是 `get_receipts` 的票根與會話金鑰簽過的 Voucher，爭議流程見協議規格 §15。
3. **政策檔與 keystore 的檔案權限**：這個 server 只能擋住「經由 MCP 工具」的越權。如果執行 MCP 客戶端的 LLM 同時有 shell 或檔案存取，它可以讀 keystore 與環境變數裡的密碼、改政策檔、直接簽名，上限就不存在。
   請讓 LLM 沒有這些權限：用另一個作業系統使用者或容器執行 server，政策檔唯讀，keystore 與狀態目錄只有該使用者可讀寫，密碼不要放進 LLM 看得到的檔案或環境。
   `AGENT_KEY`（明文私鑰）只供本機開發。
4. **停用代理**：停掉它的程序（協議沒有「撤銷代理」的機制），然後 `withdraw` 與 `sweep` 收回資金。已簽發的憑證在到期前仍有效，未用完的圈存在結算時釋放。
5. **重啟會多開一次圈存**：會話私鑰只在記憶體，重啟後開新憑證，舊憑證的圈存到期後才釋放。
6. **供應商端點的網路請求**：端點是供應商自己登記在鏈上的 URL（只檢查是 http(s)），`path` 不能改變主機；但供應商可以登記指向內網位址的 URL，MCP server 會送出未帶憑證的探測請求與（付費時）帶憑證的請求。
   在敏感網路中執行時，請用 `providers.allow` 只允許你信任的供應商，並以網路層限制 server 的出站連線。

## 已知限制

- 只支援 stdio；不支援 x402 `exact` 相容、HTTP／SSE 傳輸。
- SDK 把供應商的回應完整讀進記憶體後才由這裡截斷：`response.maxBytes` 限制的是回給 LLM 的大小，不是下載的大小。
- 每次 `paid_call` 會先對端點做一次**不帶憑證、不計費**的探測（`quote`）來取得價格，所以每次付費呼叫對供應商有兩個請求。
- `zap-deposit` 補充的 USDC 數量是市場成交結果；記帳與當日補充額度用保證的下限（`minUsdcOut`），實際入帳不會更少。
- 當日額度以 UTC 日界線計算；時鐘錯誤會影響日界線與每分鐘上限。
- 要不要補充餘額，以這次報價算出的預期圈存額度判斷（最壞值只用在 `daily.maxSpend`）；若開會話時價格又漲、圈存額度變大，SDK 的補充金額仍受 `topUp.maxAmount` 約束，但那一次補充事先沒有檢查 `daily.maxTopUp`，事後照實記帳。
- `gasless-burn`（來源鏈跨鏈補充）只有設定與程式，沒有端對端測試（SDK 本身也沒有，見 TODO SDK-02）。`top_up` 與自動補充的整合測試也沒有（單元測試以替身驗證記帳與上限；SDK 的補充流程由 `Backend/test/integration/x05-agent-loop.test.js` 驗證）。
- 狀態目錄權限在 Windows 上沒有驗證（對應的測試只在支援的平台執行）。

## 測試

```bash
cd Backend && npm ci                      # SDK 的 ethers
cd examples/agent-mcp && npm ci
npm test                                  # 單元：政策檔範例、額度與佇列、輸入檢查、狀態目錄、設定、輸出不含金鑰（替身 Agent，不需要資料庫與鏈）
cd ../.. && npm run test:env:up           # 整合測試需要 Backend 的測試用 PostgreSQL 與 Redis（Docker project x402-mvp-test）
cd examples/agent-mcp && npm run test:int # 整合：真實的 anvil、合約、Gateway、示範供應商；MCP client 經 stdio 啟動 `cli.js serve`
```

單元測試檔名是 `test/*.unit.test.js`（讓 `npm test` 不會跑到 `test/integration.test.js`）。SDK 三項改動的測試在 `Backend/test/unit/agent-quote.test.js`，
`withdraw` 簽名與 Gateway 一致的交叉比對在 `Backend/test/unit/agent-mcp-withdraw.test.js`（`examples/` 不能引用 `src/`，所以放在那裡）。
整合測試涵蓋：`init` → `serve` 讀得到 keystore → `wallet_status` → `list_providers` → `quote_call` → `paid_call` 三次（同一會話，其中一次 E2EE）→
調低政策並重啟後 `POLICY_DAILY_LIMIT` → 重啟後當日額度與票根仍在、票根序號連續且簽名是供應商的 → `profile` 不含金鑰 → `withdraw` 在本機鏈上完成代送出金且帳本減少 →
`sweep` → 全程掃描私鑰與密碼。CI：`.github/workflows/ci.yml` 的 Linux 整合工作執行這兩個腳本。
