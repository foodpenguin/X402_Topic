# x402 官方 SDK 互通測試（2026-11-04）

本目錄是審查用的腳本，不屬於產品程式。腳本不修改 `Backend/`、`foundry/`、`frontend/` 的任何檔案，不送公開鏈交易，
不讀 `.env`；簽名用的金鑰是執行時臨時產生的隨機錢包，或 anvil 公開的預設測試金鑰。

## 版本

| 項目 | 版本 |
|---|---|
| 官方 SDK（npm） | `@x402/core`、`@x402/evm`、`@x402/fetch`、`@x402/express`、`@x402/extensions` 皆 `2.29.0`（npm 2026-10-28 發布） |
| 官方規格 | `github.com/x402-foundation/x402` commit `58e667ff`（2026-11-03） |
| 本專案 | `X402_Topic` commit `3c34640`（origin/FP） |
| Node | 22.22.0 |

## 準備

```bash
cd review/2026-11-x402/interop
npm install                       # 只安裝在這個目錄（node_modules 已由 ../.gitignore 排除）
```

腳本會直接 `require` `Backend/sdk`、`Backend/examples`、`Backend/src/core/credential.js` 與
`Backend/test/integration/harness.js`，所以 `Backend/node_modules` 必須已安裝（`npm ci`）。
T2、T3 需要 `anvil`（T3 另需 `forge`）在 `PATH`。

## 執行

```bash
node t1-official-client-vs-project-provider.js     # 不需要鏈與資料庫
node t2-project-agent-vs-official-server.js         # 需要 anvil（以 chainId 84532 啟動，只讀，不送交易）
# T3 需要測試用 PostgreSQL／Redis：
(cd ../../../Backend && npm run test:env:up)
node t3-official-facilitator-client-vs-gateway.js   # harness：本機 anvil＋部署合約＋Gateway
node run-all.js [--full]                            # 依序執行（--full 含 T3）
```

輸出中 `[符合預期]` 是有明確預期且成立的項目；`[觀察]` 是記錄實際行為、由審查報告判讀的項目；`[不符預期]` 才算失敗。

## 各腳本

| 腳本 | 方向 | 內容 |
|---|---|---|
| `t1-official-client-vs-project-provider.js` | 官方 client → 本專案供應商 | 402 解析與官方 zod schema；只註冊 `exact` 時的錯誤；註冊官方 `batch-settlement` 時撞名的行為；Gateway 的 PaymentPayload 能否過官方 schema；`PAYMENT-RESPONSE` 的語意；格式錯誤時的狀態碼。附署者有效性的鏈上檢查以替身略過（只影響 1-5） |
| `t2-project-agent-vs-official-server.js` | 本專案代理 → 官方 server | 官方 `@x402/express`＋本機官方 facilitator（`exact` 與官方 `batch-settlement`）；代理是否拒絕、是否誤付、錯誤訊息。代理的 `init()` 以直接設定欄位略過 |
| `t3-official-facilitator-client-vs-gateway.js` | 官方 facilitator client／resource server → Gateway | `/v1/x402/supported`、`/verify`、`/settle` 經官方 `HTTPFacilitatorClient` 的解析；settle 的實際效果（帳本、鏈上）；重送；錯誤代碼；官方 resource server 以 Gateway 為 facilitator（腳本內自訂的轉接器）連續三次請求 |
| `lib.js`、`run-all.js` | — | 共用工具與批次執行 |

## 未實測

- 官方 facilitator 的 `/verify`、`/settle` 對真實 `exact` 付款（需要鏈上的 USDC 與 EIP-3009）：只做到 402 協商與 `/supported`。
- 官方 `batch-settlement` 的 `x402BatchSettlement` 合約：沒有部署到本機 anvil，只確認 client 端在簽名前／簽名後的行為（1-3、1-3b，只在本機簽名，未送出）。
- MCP、A2A 傳輸：本專案沒有實作，未測。
- 瀏覽器（CORS）情境。

執行結果摘要見審查報告（scratchpad 的 `findings-B.md`）。
