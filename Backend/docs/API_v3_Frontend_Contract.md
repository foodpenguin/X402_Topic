# Gateway v3 讀取 API 契約（前端 A1～A7 使用）

> 本文件是前端串接與後端實作共同遵守的契約；完整規格以 `Gateway_interface.yaml` 為準（實作完成後同步）。
> Base URL：`http://localhost:3001/v1`（開發預設；Gateway 3001、Next.js 3000）。
> 所有金額為 USDC 最小單位（6 位小數）的**十進位字串**；不得以浮點處理。讀取端點皆為公開、有限流。

## 共通

- 錯誤回應：HTTP 狀態碼＋`{ "code": number, "message": string, "requestId": string }`。
  常見：`40010` 地址格式錯誤（400）、`40402` Provider 不存在（404）、`42901` 限流（429，帶 `Retry-After` 秒數標頭）、`50000` 內部錯誤、`50301` 服務暫時不可用（503）。
- 回應標頭：`X-Request-Id`、`X-RateLimit-Limit`、`X-RateLimit-Remaining`、`Retry-After`（429 時）。CORS 會暴露這四個標頭。
- 限流（每地址或每 IP，每 60 秒）：balance 30、macaroons 30、providers 30、meta 60。
- 地址參數需為合法 EVM 地址；回應中的地址為 EIP-55 checksum 格式。

## `GET /meta`

```json
{
  "protocolVersion": "v3",
  "chainId": 31337,
  "caip2": "eip155:31337",
  "deployment": {
    "deployBlock": 0,
    "contracts": { "vault": "0x…", "usdc": "0x…", "registry": "0x…", "dispute": "0x…", "exitManager": "0x…" }
  },
  "usdcDecimals": 6,
  "params": {
    "maxMacaroonTtl": 3600, "reportGrace": 900, "settlementGrace": 7200, "selfSettleWindow": 7200,
    "disputeWindow": 259200, "challengePeriod": 43200, "settlementIntervalSec": 3600, "settlementFeeBps": 0
  },
  "indexer": {
    "status": "synced",
    "reason": null,
    "finality": "safe",
    "headBlock": 120,
    "safeBlock": 118,
    "scannedBlock": 118,
    "appliedBlock": 118,
    "lagBlocks": 0,
    "gaps": { "count": 0, "lowestBlock": null },
    "updatedAt": "2026-10-03T12:00:00.000Z"
  },
  "serverTime": 1790000000
}
```

`indexer.status`：

| 值 | 意義 | 前端呈現 |
|----|------|---------|
| `synced` | `appliedBlock` 已追上 `safeBlock`（容許少量落後）且沒有缺口 | 正常 |
| `lagging` | 沒有缺口，但 `appliedBlock` 落後 `safeBlock` 超過容許值；`lagBlocks` 為落後區塊數 | 「同步中，落後 N 個區塊」；數值可能過期 |
| `degraded` | 有未處理的事件缺口（`gaps.count > 0`），或 RPC／`safe` 區塊不可用；`reason` 說明原因 | 「資料不完整」；不得顯示為已同步 |
| `unknown` | Indexer 尚未回報任何進度 | 「同步狀態未知」 |

`headBlock`、`safeBlock`、`lagBlocks` 在 RPC 不可用時為 `null`。`scannedBlock` 是已取回事件的最高區塊；`appliedBlock` 是連續完整套用的最高區塊，兩者不可混用。

## `GET /user/{address}/balance`

```json
{
  "address": "0x…",
  "availableBalance": "1000000",
  "lockedBalance": "0",
  "spentUnposted": "0",
  "withdrawPending": "0",
  "bondHeld": "0",
  "disputeReserved": "0",
  "totalBalance": "1000000",
  "onChainBalance": "1000000",
  "activeMacaroons": 0,
  "deficit": false,
  "asOf": { "appliedBlock": 118, "updatedAt": "2026-10-03T12:00:00.000Z" }
}
```

- `availableBalance`：可簽發、可出金的鏈下可用餘額。`lockedBalance`：圈存中。`totalBalance = available + locked`。
- `spentUnposted`：已消費、尚未上鏈扣款。`withdrawPending`：已簽出金憑證、尚未確認。
- `onChainBalance`：Vault 鏈上餘額；RPC 不可用時為 `null`（**不是 0**）。
- `activeMacaroons`：狀態為 `LOCKED` 的憑證數。
- 從未出現過的地址回傳全 0（HTTP 200），不代表「從未入金」以外的任何事。
- `asOf.appliedBlock`：此餘額反映到哪個已套用區塊。

## `GET /user/{address}/macaroons?page=1&pageSize=20&status=LOCKED`

```json
{
  "data": [
    {
      "macaroonId": "uuid", "macaroonIdHash": "0x…", "providerAddress": "0x…",
      "maxCapAmount": "500000", "actualAmount": null, "refundedAmount": null,
      "status": "LOCKED", "onChainStatus": "NONE", "chainId": 31337,
      "expiresAt": 1790003600, "settledAt": null, "createdAt": "2026-10-03T12:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "pageSize": 20, "totalItems": 1, "totalPages": 1 }
}
```

- 預設只列出已簽發的憑證（`LOCKED`、`SETTLED`、`EXPIRED`、`VOID`）；`pagination.totalItems` 即「憑證總數」。
- `status` 可能出現未來新增的值，前端型別需容許未知字串。`pageSize` 上限 100。

## `GET /providers?page=1&pageSize=24`

```json
{
  "data": [
    {
      "address": "0x…", "endpointUrl": "https://api.example.com", "pubKey": null, "openapiURI": null,
      "stakeAmount": "100000000", "isActive": true, "tags": [], "supportedChains": [31337], "cooldownEnd": null
    }
  ],
  "pagination": { "page": 1, "pageSize": 24, "totalItems": 1, "totalPages": 1 }
}
```

- 只回傳 `isActive = true` 的供應商，依質押額由大到小。`isActive` 表示「已質押註冊且可接受新憑證」，不代表服務健康或經人工審核。
- `tags` 目前恆為空陣列；`endpointUrl` 由供應商自填，可能不是合法 URL。

## `GET /providers/{address}`

同上單筆欄位，另加：`"registeredAt": 1790000000`、`"totalEarned": "0"`、`"activeDisputeCount": 0`、`"openapiSpec": null`。
未註冊回 404 `{ "code": 40402, … }`。已發起解質押者 `isActive = false` 且 `cooldownEnd` 為 Unix 秒。

## `GET /provider/{address}/balance`

```json
{
  "address": "0x…",
  "totalEarned": "400000",
  "pendingBalance": "400000",
  "availableBalance": "0",
  "disputeReserved": "0",
  "withdrawableBalance": "0",
  "onChainBalance": "0",
  "awaitingSettlement": "400000",
  "nextBatchEta": 1790003600,
  "activeMacaroons": 0,
  "isFrozen": false,
  "asOf": { "appliedBlock": 118, "updatedAt": "2026-10-03T12:00:00.000Z" }
}
```

- `totalEarned`：累計收益（含尚未上鏈部分；爭議退款後會扣減）。
- `pendingBalance`＝`awaitingSettlement`：已鏈下入帳、尚未上鏈的收益。
- `availableBalance`：已上鏈入帳的鏈下可用餘額。`disputeReserved`：爭議保留額。
- `withdrawableBalance = max(0, availableBalance − disputeReserved)`：後端已扣除保留額的可提領值；前端可標示為「鏈上可提領」。
- `onChainBalance`：Vault 鏈上餘額，RPC 不可用時為 `null`。
- `isFrozen`：`disputeReserved > 0`（僅保留爭議金額，不是全額凍結）。
- 未註冊的地址也回 200 與全 0；是否註冊以 `GET /providers/{address}` 的 404 判斷。

## 跨鏈入金（`/crosschain/*`，規格 §12）

這組端點不經手資金、不要求簽名；完整欄位見 `Gateway_interface.yaml` 的 `CrossChainConfig`、`CrossChainQuote`、`CrossChainDeposit`。

| 端點 | 用途 |
|------|------|
| `GET /crosschain/config` | 是否啟用、來源鏈與合約位址、費率、參考 Solver 的可用流動性、Circle 證明服務位址。未啟用時為 `{ "enabled": false }` |
| `GET /crosschain/quote?amount=&mode=solver|fast` | 報價與來源鏈交易要用的 `maxFee`、`minFinalityThreshold`。`fronted` 為 Solver 墊付時的入帳，`direct` 為未墊付時的入帳 |
| `POST /crosschain/deposits` `{ sourceChainId, txHash }` | 登記剛送出的來源鏈交易。內容由 Gateway 向來源鏈取得；`found=false` 表示 RPC 尚未看到，稍後重試 |
| `GET /crosschain/deposits/{id}` | 單筆進度，含 Circle 的訊息與證明（供自行送出 `settle`） |
| `GET /user/{address}/crosschain/deposits` | 帳戶的入金清單（不含證明） |

前端必須分開呈現的四件事（`phase` 與 `credit` 欄位）：

1. 來源鏈交易達確認數：`phase` 離開 `SOURCE_PENDING`。
2. Vault 在目標鏈入帳：`credit.onChain = true`（`path` 為 `SOLVER` 或 `DIRECT`）。
3. Gateway 帳本已反映：`credit.ledgerApplied = true`。此後餘額才能用於取得憑證；在此之前 `/user/{address}/balance` 的可用餘額不含這筆入金。
4. Solver 取回資金：`settlement.outcome = "REIMBURSED"`。只與墊付的 Solver 有關，不影響使用者餘額。

不認得的 `phase` 值一律當成尚未完成。金額皆為最小單位的十進位字串；`null` 代表未知。
未啟用時其餘端點回 501（`code` 50003）。來源鏈 RPC 不可用時登記回 503（`code` 50301）。
