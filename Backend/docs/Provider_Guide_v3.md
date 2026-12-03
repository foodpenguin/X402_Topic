# 供應商整合指南（v3）

供應商只需要做四件事：註冊、驗證憑證、回報用量並**保存證據**、領取收入。
服務內容與資料傳輸不經過 Gateway，由你與客戶自行處理。規則細節見 [Protocol_Spec_v3.md](./Protocol_Spec_v3.md)，
端點見 [Gateway_interface.yaml](./Gateway_interface.yaml)。

## 1. 註冊（無須許可）

1. 對 Registry 合約 `approve` USDC 質押額（不低於 `getMinStake()`）。
2. 呼叫 `Registry.registerProvider(endpointUrl, pubKey, openapiURI, stakeAmount)`。
3. Indexer 鏡像事件後，你會出現在 `GET /v1/providers`。沒有人工審核。

Gateway 對每個供應商有曝險上限（風控，非鏈上保證）：尚未上鏈的應收（有效圈存上限＋已回報未上鏈）
不超過質押 × `providerExposureMultiplier`（`GET /v1/meta`）。超過時新的簽發回 `40050`。

## 2. 驗證客戶出示的憑證

客戶在請求中帶 x402 v2 `PaymentPayload`（Gateway 簽發的持有者憑證）。驗證不需要任何 Gateway 秘密，也不需要 Gateway 在線：

```bash
node scripts/provider-verify.js --rpc $RPC_URL --payment payload.json --provider 0x你的地址 --min-cap 1000000
```

驗證內容：使用者簽名、Gateway 圈存附署（附署者是否在 `Vault.isValidAttestationSigner`）、收款對象是你、
鏈與 Vault、上限不低於本次預估費用、尚未到期、尚未在鏈上結算。純函式版本在 `src/core/credential.js` 的 `verifyPaymentPayload`。

憑證是持有者憑證：被截取者可在上限與有效期內使用。請以 TLS 傳輸，並對同一 `macaroonId` 只服務一次。

## 3. 回報用量並保存證據

服務完成後，簽 `UsageReport{macaroonId, actualAmount, reportedAt}`（EIP-712，domain `X402`／`1`／chainId／Vault）並回報：

```
POST /v1/provider/report
{ "macaroonId": "…", "actualAmount": "450000", "reportedAt": 1790000000, "providerSignature": "0x…" }
```

- `0 ≤ actualAmount ≤ maxCap`。回報期限：憑證到期後 15 分鐘內。
- 回應的 `evidence` 是完整的結算證據包（含 Gateway 的結算附署）。**請立刻保存到自己的儲存**。
  也可以用 `GET /v1/provider/{address}/evidence`（`AuthQuery` 簽名，`macaroonId = "*"`）整批匯出。
- 一張憑證只能有一個金額。相同金額重送是冪等的。**不要對同一張憑證簽兩個不同金額**：
  兩份簽名構成雙簽，任何人都可以憑此罰沒你 10% 的質押，並補償使用者被多收的部分（先用你的 Vault 可用餘額；質押的部分須在你沒有進行中的爭議、且最後一筆結算已過爭議窗口後才支付，規格 §6.4）。

Gateway 每小時把已回報的項目送上鏈；上鏈後收入進入你的 Vault 餘額（`GET /v1/provider/{address}/balance` 的 `withdrawableBalance`）。

## 4. Gateway 不可用時自行結算

結算是無須許可的：任何人都可以把已簽名的項目送上鏈，合約逐筆驗證簽名。

```bash
PROVIDER_KEY=0x… node scripts/provider-settle.js --rpc $RPC_URL --evidence evidence.json
```

| 時間（E = 憑證到期時間） | 需要的簽名 |
|---|---|
| `now ≤ E + 2h` | 使用者簽名、Gateway 圈存附署、你的用量簽名、**Gateway 結算附署**（回報回應中已提供） |
| `E + 2h < now ≤ E + 4h` | 使用者簽名、Gateway 圈存附署、你的用量簽名（不需結算附署） |
| `now > E + 4h` | 不能再結算，該筆收入消滅 |

從未向 Gateway 回報的憑證，可用收到的 `PaymentPayload` 自簽用量後在第二階段送鏈：

```bash
PROVIDER_KEY=0x… node scripts/provider-settle.js --rpc $RPC_URL --from-payment payload.json --amount 300000
```

腳本只需要 RPC 與付 gas 的金鑰，不依賴 Gateway 的任何服務。加 `--dry-run` 只模擬。

`--evidence` 接受的檔案格式（讀檔邏輯在 `sdk/provider/evidence.js`，自己的程式也可以直接使用 `loadEvidenceFile`）：

| 來源 | 形狀 |
|---|---|
| 前端「結算證據」頁的整批匯出 | `{ format: "settle402-evidence-export-v1", chainId, vault, totalItems, complete, items: [{ macaroonId, status, onChainStatus, evidence }] }`；檔頭的 `chainId`、`vault` 必須與每一筆一致 |
| `GET /v1/provider/{address}/evidence` 的回應 | `{ data: [{ evidence }], pagination, nextCursor? }` |
| 單張下載、`GET /v1/macaroons/{id}/evidence` 的回應 | `{ ticket, evidence }` |
| 回報回應的 `evidence`、自己保存的證據包 | 單一證據包，或證據包的陣列 |

整批匯出時請用游標分頁（`cursor=` 開始、之後帶回應的 `nextCursor`，每頁最多 200 筆），並把 `onChainStatus` 設為 `QUEUED,SENDING`：
交易在途或結果未知（`SENDING`）的憑證，正是 Gateway 停機時最需要的證據。前端匯出的檔案 `complete` 為 `false` 時代表沒有取完，請重新匯出。

項目很多時（Gateway 長時間停機），腳本依交易的上限分成多筆交易：單筆交易有 gas 上限（Base 為 16,777,216）與大小上限（約 128 KiB），
每筆項目約 1 KB、87k～137k gas，約 120～145 筆就送不出去。預設每批不超過 14,000,000 gas 與 100,000 bytes，期限早的先送，逐批送出、逐批等待。
在途交易的重送、加價、放棄與「被取代」的判定與 Gateway 共用同一套規則（[協議規格 §17](Protocol_Spec_v3.md)；`sdk/common/txpool.js`）：

- 先簽名並保存原始交易再廣播；同一個付 gas 的帳戶一次只有一筆在途。每一輪重送**手續費最高的版本**（同一版本兩次廣播至少相隔 `limits.rebroadcastMs`，預設 15 秒）。
- 節點接受了交易，卻在最後一個版本建立（或第一次被接受）後等滿 `limits.bumpAfterSeconds`（預設 180 秒）仍未上鏈：以同一個 nonce、以**簽過的手續費最高的版本**為基準提高手續費
  （maxFee 與 tip 都至少 +`feeBumpPercent`%，預設 20%，也不低於當下行情），最多第一版的 `maxFeeMultiplier` 倍（預設 5 倍）。
  被上限截住後不足前一版 +10%（節點替換交易的最低要求）時不再建立新版本，`alerts` 出現一次 `fee_cap_reached`。每一輪最多建立一個新版本。
  只得到餘額不足、連線錯誤或其他明確拒絕時**不加價**（手續費不是原因）：補足 ETH 後上鏈的是原本的手續費，不會被等待的時間推到上限。
- 共用同一個 store 的多個行程（例如 SDK 的 `autoSettle` 跑在多台機器上）：在途紀錄以版本號比較後寫入，寫入失敗的一方重新讀取、重新判定，不會各自加價。

節點對廣播的回應與腳本／SDK 的處理（字串出處見 `test/fixtures/node-errors.js`；Base 的節點是 reth）：

| 節點回應（例） | 意義 | 處理 |
|---|---|---|
| 連線失敗、逾時、HTTP 429、5xx | 沒有得到節點的判斷 | 下一輪重試；計入 `rpcErrors`（連續 `--max-rpc-errors` 輪都有就停止） |
| `already known`、`transaction already imported` | 已在交易池 | 視為接受 |
| `nonce too low` | 這個 nonce 已上鏈 | 查收據：是自己的版本就結案；都沒有收據時等 `limits.replacedGraceMs`（預設 30 秒）再查一次，仍沒有才判定被取代，各筆下一輪重新預檢 |
| `replacement transaction underpriced` | 池中已有同一個 nonce、手續費不低於它的交易 | 正常，照常等待；不排除任何版本 |
| `transaction underpriced`、`transaction priority fee below minimum …`、`txpool is full`、`max fee per gas less than block base fee` | 低於節點要求的最低價格 | 立即以規則提高手續費（最後一個版本本身就是被拒的加價版本時仍等滿間隔），`alerts` 出現 `below_minimum_price` |
| `insufficient funds for gas * price + value …` | 付 gas 的帳戶餘額不足 | `alerts` 出現 `insufficient_funds`（寫明帳戶）；繼續重試，不會因此放棄，也不加價。補足 ETH 後下一輪即以原本的手續費送出 |
| 其他明確拒絕（例如 `exceeds block gas limit`、`tx fee (…) exceeds the configured cap (…)`） | 節點不接受這筆交易 | 交易從未被接受時計入放棄的條件；不加價 |

**放棄**在途交易只在以下全部成立時：nonce 確定沒有被用掉（而且這一輪的收據都查得到）、相隔 `limits.absentRecheckMs`（預設 30 秒）的兩次檢查
所有版本都不在交易池，而且：
- 交易**從未被節點接受**（所有廣播都被拒或沒有送達）：節點連續明確拒絕 `limits.maxRejections`（預設 5）次，或批次中最早的結算期限只剩
  `limits.abandonMarginSeconds`（預設 900 秒）以內；
- 交易**曾被接受**：批次中最早的結算期限已經過了。被接受過的交易可能仍在別的節點的交易池、之後上鏈，所以期限之前不放棄，照常重送與加價。

放棄時 `alerts` 出現 `inflight_abandoned`，各筆憑證在下一輪重新預檢並分批；任何一個版本仍在交易池時不放棄。
`pendingTx` store 寫入失敗（例如磁碟 I/O 錯誤）或簽名失敗時 `selfSettle` 不拋錯：在途交易留到下一次呼叫，次數記在結果的 `ioErrors`。
以上設定都是 `selfSettle({ limits })` 與 `autoSettle.limits` 的選項，不是環境變數。付 gas 的帳戶需要支援簽名交易（例如 ethers 的 `Wallet`）。

腳本一直重試到每張憑證都有**最終結果**，最多等 `--max-wait-minutes`（預設 30）分鐘；每輪之間的間隔由 5 秒起加倍到 60 秒。
最終結果只有三種：已在鏈上結算、沒有可結算的金額、結算期限已過。在途、被放棄、被取代、模擬被拒（例如使用者鏈上餘額不足）、
仍需 Gateway 結算附署（寬限期內）的憑證都不是：輸出的每一筆有 `final` 與 `reason`。結束狀態：

| 狀態 | 意義 |
|---|---|
| `0` | 每張憑證都有最終結果（`--dry-run` 一律為 0） |
| `1` | 證據或設定錯誤（鏈不符、缺 authorization、混了不同 Vault 的證據），或其他非 RPC 的錯誤；不重試，顯示原始訊息 |
| `2` | 用法錯誤 |
| `3` | 等待超過 `--max-wait-minutes` 仍有憑證沒有最終結果（`stopped.reason` 說明；可再執行一次，或以 `--max-wait-minutes 0` 只跑一輪） |
| `4` | 連續 `--max-rpc-errors`（預設 5）輪都遇到 RPC 錯誤（以 `selfSettle` 回報的 `rpcErrors` 計數，包含在途交易的查收據、查 nonce 與重送） |

你承擔的風險（D22）：若一筆已回報的款項在 `E + 4h` 前始終無法上鏈（例如使用者鏈上餘額不足），
Gateway 會在期限後沖銷該筆鏈下收入。Gateway 以圈存、Exit 挑戰與曝險上限降低這個情況，但不是鏈上保證。

## 5. 領取收入

1. 簽 `WithdrawRequest{account, amount, timestamp}`，`POST /v1/provider/{address}/withdraw` 取得 proof。
2. 以 proof 呼叫 `Vault.providerWithdraw(amount, deadline, nonce, signature)`。

Gateway 不可用時改用 `ExitManager.requestExit(amount)`，等待期滿後 `finalizeExit()`。
有進行中的爭議時，只有被爭議的金額被保留，其餘仍可提領或退出。

## 6. 爭議

使用者可在結算上鏈後 72 小時內對該筆結算開爭議（金額不超過實付額，並由錢包繳保證金）。
你必須在證據期（預設 2 天）內呼叫 `Dispute.submitEvidence(disputeId, evidenceHash)`，否則任何人可觸發全額退款。
退款先由你的 Vault 可用餘額（扣除其他爭議的保留額）支付，不足由質押補足。你已回應而仲裁者 7 天內未裁決時，爭議以不退款結案。
解除質押需等冷卻期滿、沒有進行中的爭議，且最後一筆結算已過爭議窗口。

## 7. 參考實作：付款中介層（`Backend/sdk/provider`）

`sdk/` 是獨立的參考實作：只依賴 ethers 與 Node 內建模組，不使用 Gateway 的任何程式或秘密。`examples/provider-server.js` 是一個完整的示範服務。

```js
const { createProvider, FileStore } = require("./sdk/provider");
const provider = createProvider({
  wallet,                       // 供應商金鑰：簽票根與用量回報
  chainId, vault, usdc, rpc,    // Vault 與 USDC 的位址用自己的設定；rpc 用來讀鏈上的 Vault
  gatewayUrl,                   // 用量回報的對象
  price: 50000n,                // 每次呼叫的價格（USDC 最小單位）
  store: new FileStore("./provider-store"),
});
app.post("/v1/images/generate", provider.middleware, handler);   // 掛在 body parser 之前
provider.reporter.start();      // 憑證到期前自動回報用量；有設定 autoSettle 時也負責期限前的自行結算
```

中介層做的事：沒有憑證時回 402 與付款條件；有憑證時離線驗證（附署者是否有效直接讀鏈上的 Vault），驗證會話金鑰與 Voucher（規格 §15），
成功的呼叫才計費並回簽票根；到期前簽一份用量回報送給 Gateway，並保存結算證據。

必須遵守的事項：

- **所有處理同一個供應商地址的行程共用同一個持久的 store。** 同一張憑證只能簽一份用量回報；對它簽出兩個不同金額是可被罰沒的雙簽（規格 §6.4）。
  store 以「比較後寫入」與「回報只保存一份」防止多個行程互相覆寫；store 遺失或各用各的時這個保護不存在。
- 用量與票根在回應送出之前寫入 store。備份這個目錄：Gateway 停機時，它是自行結算的唯一依據。
- Gateway 接受回報後若一直沒有把結算送上鏈，供應商必須在結算期限前自己送：`provider.settleOnChain(gasWallet)` 會處理沒送成回報的與已回報但尚未上鏈的憑證
  （鏈上已結算的會被略過）。寬限期（2 小時）內需要 Gateway 的結算附署，之後不需要；結算視窗結束（再 2 小時）後就不能再結算。
- **建議開啟自動自行結算**：`createProvider({ ..., autoSettle: { wallet: gasWallet } })`（`gasWallet` 是連上 RPC、有少量原生代幣的帳戶，不必是供應商本人）。
  巡檢在寬限期結束 60 秒後檢查每一張還沒確認上鏈的憑證：鏈上已結算的只做標記；還沒結算的自己送出。寬限期內不送，那段時間留給 Gateway 的批次結算。
  沒有開啟時，Gateway 停機超過寬限期就要有人在 2 小時內手動執行 `settleOnChain` 或 `scripts/provider-settle.js`，否則這筆款項收不到（D22）。
  `examples/provider-server.js` 預設開啟（`AUTO_SETTLE=0` 關閉；`SETTLE_KEY` 指定付 gas 的金鑰）。
- 自動結算的限制：供應商的行程必須在自行結算時段（2 小時）內至少執行一次巡檢；整段時間都沒有執行的話，該憑證會被標為 `LAPSED` 並記一筆錯誤日誌。
  送出失敗或結果未知時 5 分鐘後重試；多個行程共用 store 時同一張憑證只有一個行程送。與 Gateway 同時送出時，後到的那筆被合約以 `ALREADY_SETTLED` 拒絕，只多付 gas。
  同一個付 gas 的帳戶一次只有一筆在途的批次；在途的交易保存在 store 中，巡檢時先查收據並重送最新一個沒有被節點拒絕的版本，等了 3 分鐘仍未上鏈就以同一個 nonce 提高手續費
  （maxFee 與 tip 都至少比前一版高 10%，做不到時改以 `warn` 記錄 `self-settle: fee_cap_reached`）。重送只送手續費最高、沒有被節點拒絕的版本；
  提高手續費的基準與計時起點也是這個版本。節點一直明確拒絕、而交易從未被接受時，依上一段的規則放棄並記錄 `self-settle: inflight_abandoned`。
  巡檢不會重入：上一輪還在等收據時，新的一輪直接略過。`autoSettle.retrySeconds`（認領期限）必須長於等待收據的逾時（`autoSettle.limits.waitTimeoutMs`，預設 60 秒）。
- FileStore 的鎖：持有期間定期更新鎖檔的 mtime，只有崩潰的持有者留下的鎖會在 30 秒後過期並被清除；等待上限（預設 45 秒）大於過期時間。
- 回應會先緩衝再送出（票根要簽完整的內容），不支援串流回應。
- 中介層不檢查服務內容；4xx／5xx 的回應不計費。
- **不必信任 Gateway 的兩項憑證檢查**：Exit 挑戰只保護結算期限（`expiresAt` + 寬限期 + 自行結算時段）不早於 Exit 的 `claimableAt` 的憑證（規格 §3），
  而誠實的 Gateway 不會對有進行中 Exit 的帳戶簽發憑證，簽發的期限也不超過 `MAX_MACAROON_TTL`（3600 秒）。中介層因此預設離線拒絕 `expiresAt` 晚於 `now + 3600 + 300`（時鐘誤差）的憑證（`ttl_too_long`，
  `maxCredentialTtlSeconds` 可調整或設為 `null` 關閉）；另可選填 `exitManager`（ExitManager 位址，與 `vault` 一樣由自己的設定提供），憑證首次出現時讀鏈，付款帳戶有進行中的 Exit 就拒絕
  （`payer_exit_active`；讀不到鏈回 503）。不設定 `exitManager` 就不讀鏈。這兩項只是降低對 Gateway 誠實的依賴：檢查通過之後才發起的 Exit，仍靠憑證在 Exit 窗口內結算或被挑戰來保護。

端對端加密（選用，規格 §16）：註冊時在 Registry 登記 X25519 公鑰，把私鑰交給 `e2eePrivateKey`。目前的 Registry 只在註冊時設定公鑰，更換需要重新註冊。
