# v3 切換、部署與恢復 Runbook

> 適用範圍：本機（anvil）與測試網（Base Sepolia）。主網另需 timelock、KMS／HSM 與治理演練（未完成，見 `TODO.md` 主網 gate）。
> 本文件的每個程序都對應一個已在本機真實環境執行過的測試；測試檔名列在各節末。公開測試網尚未執行。

## 0. 原則

- 一個資料庫只對應一個 Vault 部署。Gateway、Indexer、workers 啟動時核對，不符即拒絕啟動（`src/core/deployment.js`）。
- 重新部署合約 = 新的資料庫。舊資料庫保留為舊部署的紀錄；舊部署的資產不搬移、不在新帳本重記。
- 鏈下帳本只由鏈上事件與已簽名的請求產生。不以清庫、手動改餘額或重跑舊 writer 來「修復」差異。
- RPC 錯誤或交易結果未知時，程序是「等待並重查」，不是退款或重送新交易。

## 1. 全新部署（測試網）

1. 準備三把互不相同的金鑰：出金簽署、附署、結算送出者（後者只需少量 gas，沒有鏈上特權）。
2. 部署合約（只部署 Registry、Vault、Dispute、ExitManager；不授予 Gas 代付與跨鏈角色）：
   ```bash
   cd foundry
   WITHDRAW_SIGNER=0x… ATTESTATION_SIGNER=0x… USDC_ADDRESS=0x… \
     forge script script/Deploy.s.sol --rpc-url $RPC_URL --broadcast --private-key $DEPLOYER_KEY
   ```
   腳本會讀回全部角色與參數並 `require`；產出 `foundry/deployments/<chainId>.json`。
3. 建立新的資料庫並套用 migration：`cd Backend && npx prisma migrate deploy`。
4. 設定 `.env`（見 `.env.example`）：`DEPLOYMENT_MANIFEST` 指向上一步的 manifest。
5. 啟動順序：Indexer → workers → API。
   ```bash
   npm run start:indexer   # 自 manifest 的 deployBlock 開始；RPC 必須支援 safe 區塊標籤
   npm run start:workers
   npm run start:api
   ```
   三者啟動時都會核對 chainId、合約間參照、簽署者是否為鏈上設定值、凍結模組未被授權、協議常數。
6. 檢查：`GET /v1/meta` 的 `indexer.status` 為 `synced`；`GET /v1/health` 為 `healthy`。

## 2. 由 v2 資料庫升級（保留歷史資料）

前提：v3 合約是重新部署（D21）。v2 的鏈下餘額不會帶入 v3。

1. **盤點（唯讀，切換前）**：
   ```bash
   node scripts/migrate-v3.js --report > v2-obligations.json
   ```
   列出舊部署尚未了結的義務：有效圈存、已鏈下結算但未上鏈的款項（依供應商）、未完成或失敗的結算批次、
   進行中的爭議、未處理的 Outbox、已簽出的出金 proof 數量、鏈下餘額快照。保存此檔。
2. **在舊部署上了結義務**：停止 v2 的簽發入口；讓 v2 的回報、結算代送與到期流程把佇列排空；
   無法排空的項目留在盤點報告中。v2 的代送者與 Indexer 在排空期間必須仍在運作。
   使用者與供應商在舊 Vault 的資產以舊合約的出金或 Exit 取回；v3 不接手。
3. **停止 v2 的所有寫入者**（API、workers、Indexer）。備份資料庫（`pg_dump -Fc`）。
4. **升級 schema**（既有資料庫沒有 Prisma migration 歷史時，先把現有結構標記為基準）：
   ```bash
   npx prisma migrate resolve --applied 0000_baseline
   npx prisma migrate resolve --applied 0001_check_constraints
   npx prisma migrate deploy          # 套用 0002_v3_ledger
   ```
   `0002` 只新增資料表、欄位與 enum 值；`AuditLog.action` 由 enum 就地轉為文字。不刪除任何資料列。
5. **資料遷移**（可重複執行）：
   ```bash
   node scripts/migrate-v3.js --apply --dry-run   # 先看筆數
   node scripts/migrate-v3.js --apply
   ```
   標記舊憑證（`settleSource = 'LEGACY'`）、補齊 bytes32 ID、把保存的簽名正規化為 65-byte。不改動金額與狀態。
6. 依 §1 的步驟 2、4、5 部署並啟動 v3。新帳本從 0 開始。
7. 驗證：舊憑證在清單端點標示 `legacy: true`；對舊憑證回報或取證回 `40908`；舊的供應商紀錄不在 `/providers`，
   需在新部署重新質押註冊。

回退：步驟 4 之前可直接重啟 v2。步驟 4 之後不要重啟 v2 的寫入者（v2 以 Redis 為帳本，重啟會重建出與 v3 不相容的狀態）；
發生問題時向前修復，或以步驟 3 的備份還原到新的資料庫再重做。

演練紀錄：`test/integration/rel01-migration.test.js`。

## 3. 合約重新部署（v3 → v3'）

依 §1 建立**新的資料庫**。不可沿用舊資料庫：啟動檢查會因 `IndexerState` 屬於另一個部署而拒絕啟動。
Redis 以 Vault 地址為命名空間，自動分開。舊部署的未了結義務同 §2 步驟 2：在舊部署上以結算或 Exit 了結。

### 3.1 主網：以 UUPS 升級既有部署（阻擋項，尚未有可用的程序）

測試網依 D21 一律重新部署（本節不適用）。主網若要以 UUPS 原地升級套用 2026-10 的合約修正（FIX_PLAN 階段 3），
`check-storage-layout.js` 通過只代表 storage 不會錯位，**不代表升級後的邏輯會正確處理升級前就存在的資料**：

| 合約 | 升級前的資料 | 升級後的邏輯 | 不處理的後果 |
|---|---|---|---|
| ExitManager | 進行中 Exit 的挑戰只記在 `_challengedTotal`、`claimable`；`_challenged` 已為 true | `_finalize` 只看 `_outstandingChallenged`（從 0 開始），同一 macaroonId 不能再挑戰 | 仍可能結算的債務不再保留，Exit 領取時多付；之後供應商的結算因餘額不足被拒 |
| Dispute | 已結案爭議的退款 | 雙簽補償以 `_disputeRefunded`（從 0 開始）扣除已退款 | 使用者由爭議退款加雙簽補償取回的總額可能超過結算額 |

升級前必須完成其中一項，並在主網演練通過；**未完成就不得升級（阻擋項）**：

1. 資料遷移：以 `reinitializer` 函式（只能由 owner／timelock 呼叫一次）依鏈上事件重建 `_outstandingChallenged`、`_challengeInfo`、`_challengedIds`
   與 `_disputeRefunded`，並以對帳腳本核對；或
2. 相容邏輯：新邏輯同時讀舊的計數（例如 `exitId` 早於升級時以舊公式處理）；或
3. 前置條件：升級當下沒有進行中的 Exit，且沒有可能再收到雙簽補償的已結案爭議，並在升級交易前於鏈上確認。

追蹤：`TODO.md` TASK-SC-12；背景：FIX_PLAN §7.6 第 5 點、協議規格 §6.4「升級限制」。

## 4. 恢復程序

### 4.1 Redis 資料遺失或不一致
```bash
node scripts/rebuild-redis.js            # 由 PostgreSQL 重建並驗證
node scripts/rebuild-redis.js --verify   # 只比對
```
不需停機。對帳 worker 每 10 分鐘也會自動以 PostgreSQL 修復 Redis。
演練：`e07-redis-loss-pg-restore.test.js`。

### 4.2 PostgreSQL 由備份還原
1. 停止 API、workers、Indexer。
2. 還原備份到資料庫（`pg_restore`）。
3. `node scripts/rebuild-redis.js`（Redis 內的版本可能比還原後的帳本新，必須重建）。
4. 啟動 Indexer：自備份時的掃描進度重放之後的鏈上事件。
5. `POST /v1/admin/reconcile`，確認 `chainMismatches` 為空。

備份之後才產生的鏈下資料會遺失，後果如下（差額都可由稽核紀錄解釋）：
- 備份後簽發並已上鏈的憑證：依鏈上事件入帳，稽核紀錄 `UNKNOWN_SETTLEMENT_POSTED`。
- 備份後簽出並已使用的出金 proof：依鏈上事件扣款，稽核紀錄 `WITHDRAWAL_WITHOUT_PENDING_PROOF`；nonce 起點自動前推。
- 備份後簽發但尚未上鏈的憑證：Gateway 不再知道它們。供應商持有證據，仍可在期限內自行送鏈；
  屆時依鏈上事實入帳，使用者可用餘額可能為負並被停止簽發，需人工處理。**備份頻率決定這個風險窗口。**

演練：`e07` 第 4 個測試（`pg_dump`／`pg_restore` 到新資料庫後重放）。

### 4.3 Indexer 死信（`/meta.indexer.status = degraded`、`gaps.count > 0`）
```bash
node scripts/dead-letters.js list
node scripts/dead-letters.js retry <id>     # 排除原因後
```
或 `GET /v1/admin/dead-letters`、`POST /v1/admin/dead-letters/{id}/retry`。
死信涉及的帳戶在修復前不能簽發與出金；其他帳戶不受影響。沒有「略過」：鏈上事件代表真實的資金變動。
無法解碼的事件表示合約與 ABI 不符：`npm run abis:gen` 後重試。
演練：`e06-indexer-gaps-scale.test.js`。

### 4.4 結算或代送交易卡住、結果未知（規格 §17）

結算代送（`SettlementTx`）、Gasless 代送（`RelayRequest`）與供應商的自行結算都依同一套規則處理已廣播的交易；判明前不送新批次，
**不需要、也不要手動把項目改回 `QUEUED` 或改交易的狀態**。資金只依鏈上判定（`macaroonId` 去重、授權與出金 nonce 只能用一次），
規則保證重送、加價或另一個版本上鏈都不會重複扣款。

**怎麼看**：`SettlementTx.txState`（`RelayRequest.txState` 相同格式）保存這筆交易的所有已簽版本，與每個版本每一種廣播結果的摘要
（次數、第一次與最後一次的時間、最後一次的節點訊息）。「曾被接受」＝任何版本出現過 `accepted` 或 `known`；第三輪之前寫入的舊列
第一版有一筆 `legacy: true` 的 `accepted`（視為可能已被接受）。

```sql
SELECT id, status, "txNonce", "txHash", error, "sentAt", "txRev",
       jsonb_array_length("txState"->'versions') AS versions,
       "txState"->'rejections' AS rejections, "txState"->'absentSince' AS absent_since, "txState"->'nonceUsedSince' AS nonce_used_since
FROM "SettlementTx" WHERE status IN ('PENDING','SENDING') ORDER BY "txNonce";
-- 各版本每一種廣播結果的摘要
SELECT v->>'hash' AS hash, v->>'maxFeePerGas' AS max_fee, b->>'result' AS result, b->>'error' AS error, b->>'count' AS count, to_timestamp((b->>'last')::bigint/1000) AS last
FROM "SettlementTx" s, jsonb_array_elements(s."txState"->'versions') v, jsonb_array_elements(v->'broadcasts') b
WHERE s.id = '<id>';
```

| 看到的狀況（`broadcasts[].result`、日誌） | 原因 | 系統的處理 | 需要人做的事 |
|---|---|---|---|
| `retryable` 連續出現 | RPC 連不上、逾時、限流 | 每一輪重試 | 檢查 `RPC_URL` 的可用性與額度 |
| `replacement-underpriced` | 池中已有同一個 nonce、手續費不低於它的交易（自己的高版本或同一把金鑰的其他交易） | 正常；照常等待，到時間再以最高版本為基準加價 | 若是同一把金鑰的其他交易（不該發生），找出來源；同一把金鑰只應由一個 Gateway 部署使用 |
| `below-minimum` 與 `below_minimum_price` 告警 | 手續費低於節點的最低價格（base fee 上漲、交易池滿） | 立即加價（受上限與加價間隔限制） | 持續出現時檢查 `SETTLEMENT_MAX_FEE_MULTIPLIER` 是否太低 |
| `fee_cap_reached` 告警（每筆交易一次） | 手續費已到上限（第一版的 `SETTLEMENT_MAX_FEE_MULTIPLIER` 倍），不再加價 | 每輪重送最高版本，等行情回落 | 行情長期高於上限時，提高上限後重啟 workers（下一次加價即使用新上限） |
| `insufficient-funds` 與 `settlement sender cannot pay for gas` 告警 | 送出者（或代送者）沒有足夠的原生代幣 | 繼續重試，不會因此放棄，也不加價（補足後以原本的手續費送出） | 補足 gas；下一輪自動送出 |
| `rejected` 連續出現、交易**從未被接受** | 節點明確拒絕（例如 gas 上限、RPC 的手續費上限） | 連續 `SETTLEMENT_MAX_REJECTIONS` 次、或最早的結算期限只剩 `SETTLEMENT_ABANDON_MARGIN_SECONDS`，而且 nonce 未用、收據都查得到、相隔 `SETTLEMENT_ABSENT_RECHECK_MS` 的兩次檢查都不在交易池時放棄：標為 `DROPPED`（`error` 以 `abandoned:` 開頭），項目回到佇列重新預檢；這一輪不再送新的批次 | 依 `error` 的訊息排除原因（例如 RPC 節點的 `--rpc.txfeecap`） |
| `rejected` 連續出現、交易**曾被接受**（例如被節點移出交易池後重送被拒） | 被接受過的版本可能仍在別的節點的交易池 | 期限之前不放棄、不另送一批，照常重送與加價；最早的結算期限過了、兩次檢查都不在交易池時才放棄（`error` 為 `abandoned: the earliest deadline has passed …`），項目依 D22 重新預檢 | 依 `error` 的訊息排除拒絕的原因；排除後同一筆交易照常上鏈 |
| `nonceUsedSince` 有值、狀態仍是 `SENDING` | nonce 已被用掉而查不到收據：可能是節點的收據落後，或被同一把金鑰的其他交易取代 | 等 `SETTLEMENT_REPLACED_GRACE_MS` 後再查一次收據；仍沒有才標為 `DROPPED`（`nonce consumed by another transaction`）並放回佇列 | 不需要；若常發生，檢查是否有其他程式使用同一把金鑰 |
| 有版本在交易池、但一直被拒 | 負載平衡後面不同的節點看到不同的交易池 | 不放棄（規則 4），照常加價 | 確認 RPC 是否指到一致的節點群 |
| 每一版都是 `replacement-underpriced`、從未被接受 | 池中有另一筆同 nonce、手續費不低於它的交易（節點回了落後的 pending nonce，或同一把金鑰的其他交易） | 依計時加價，直到取代它（第五輪審查 V-5） | 若是同一把金鑰的其他交易，找出來源 |
| `MINED` 但 `error` 為 `transaction reverted`，告警 `settlement batch reverted on-chain; no more batches this run` | 預檢逐筆通過，整批上鏈後執行失敗（例如 gas 估計不足） | 這一輪不再送任何批次；3 小時內再次失敗的憑證與其他憑證分開、以一半的大小送出，逐次縮小找出原因（V-7） | 依交易的 gasUsed／gasLimit 與節點日誌排除原因；多批都失敗多半是系統性的原因 |
| 告警 `a settlement item reverted even when sent alone; automatic resends are paused for it` | 這一張憑證單獨送出仍執行失敗 | 暫停自動重送 `SETTLEMENT_REVERT_HOLD_MS`（預設 2 小時，再失敗時加倍，最多 8 倍），其他憑證照常送出；Gateway 重啟後會再試一次 | 以告警中的 macaroonId 與 txHash 檢查這筆的簽名、金額與使用者餘額；期限前處理不了的依 D22 |
| 告警 `legacy in-flight tx has no settlement deadline` | 沒有 `settleBy` 的在途交易（第三輪之前寫入的，或被第四輪的程式存回過的），其項目沒有 `settleDeadline` | 視為從未被接受，依「連續被拒 N 次」的規則處理（V-4）；有期限時以項目中最早的期限處理 | 確認這些舊項目的狀態；必要時人工核對鏈上結果 |
| 告警 `could not sign or save the in-flight tx`／`relay transaction record` | 簽名或寫回 PostgreSQL 失敗（`error` 附原因） | 交易保持在途，下一輪重試（V-9） | 檢查資料庫的可用性與磁碟 |

Gasless 代送不加價（成本由使用者簽名的手續費支付）；其餘判定相同，設定為 `GASLESS_REBROADCAST_MS`、`GASLESS_REPLACED_GRACE_MS`、
`GASLESS_MAX_REJECTIONS`、`GASLESS_ABANDON_MARGIN_SECONDS`、`GASLESS_ABSENT_RECHECK_MS`（拒絕次數與期限已近只對從未被接受的交易成立，同上）。代送交易被放棄時依「沒有在鏈上生效」處理
（嘗試次數加一、清除交易欄位，回到 `QUEUED` 或 `FAILED`）。出金 proof 已回收時，代送者等寬限期過後再查一次收據才結案：
有收據（即使執行失敗）記為 `gasSpent`、不退免費名額；確定被取代才退。

多個 Gateway worker 同時處理同一筆交易時，`txRev` 比較後寫入：只有一方能建立新版本或結案，另一方重新讀取後重新判定。

演練：`e04-unknown-broadcast.test.js`、`e14-txpool-real-node.test.js`（anvil 的真實交易池：base fee 上漲、替換被拒、被移出交易池、nonce 被取代、
節點收據落後、從未被接受而持續被拒時放棄、曾被接受後被拒時不放棄、餘額不足時不加價、兩個 worker 同時加價、代送出金的回收分支）。

### 4.5 RPC 不支援 `safe` 或暫時不可用
Indexer 停在原地並回報 `degraded`；到期釋放、出金回收也停止；簽發與出金回 `50302`／`50301`。
不要把 `INDEXER_FINALITY` 改成 `latest` 來繞過（production 會拒絕啟動）。換用支援 `safe` 的 RPC。
演練：`e08-reorg-finality.test.js`。

### 4.6 鏈重組
Indexer 自動偵測（比對已保存的區塊 hash）、回溯到共同祖先、以反向分錄撤銷其後的事件，再重放新鏈。
重組深度超過 `INDEXER_REORG_WINDOW`（256 個區塊）時停止並告警，需人工確認。
演練：`e08`。

### 4.7 Gateway 長時間不可用
- 供應商：以先前保存的證據自行送鏈（`scripts/provider-settle.js`）。含結算附署者可立即送；
  其餘在憑證到期 2 小時後、4 小時內可送。演練：`e11-provider-offline-settle.test.js`。
  使用 `sdk/provider` 並開啟 `autoSettle` 的供應商會在寬限期結束後自動送出（供應商指南 §7）；沒有開啟的要在期限前手動執行。
- workers 重新啟動後，各個 worker 的第一輪在啟動約 5 秒後執行（`WORKER_FIRST_RUN_DELAY_MS`），不等滿一個間隔：
  停機前已回報、還沒上鏈的憑證會在重啟後立刻送出，只要還在結算期限（到期後 4 小時）內就由 Gateway 完成，不需要供應商介入。
- 使用者與供應商：`ExitManager.requestExit` → 等待 `claimableAt` → `finalizeExit`。不需要 Gateway 簽名，也不受 pause 影響。
- Gateway 恢復後：Indexer 依鏈上事件對齊帳本，不需額外操作。

## 4.8 跨鏈入金（規格 §12）

部署與啟用（對著既有的 Vault，不需重新部署核心合約，也不需要換資料庫）：

1. `forge script script/DeploySolver.s.sol:DeploySolver`（測試網：`node scripts/testnet/deploy-solver.js`，送交易前會以鏈上讀取核對 Circle 合約的 domain 與對端）。
   產出 `foundry/deployments/<chainId>.crosschain.json`；腳本最後讀回確認 `ROLE_CROSS_CHAIN` 仍為零地址。
2. 設定 `CROSSCHAIN_*`（見 `.env.example`）後**再**啟動 Indexer：Indexer 只鏡像它開始監看之後掃到的 Solver 事件。
   先讓 Indexer 掃過部署區塊才設定 `CROSSCHAIN_MANIFEST`，會漏掉那段期間的鏡像（不影響帳本，入帳仍由 Vault 的 `Deposit` 事件記錄）。
3. 參考 Solver 存入流動性（`node scripts/testnet/deploy-solver.js --liquidity <USDC>`），啟動 workers（`cctpWatcher`、`solverBot`、`cctpRelayer`）。

故障時：

| 現象 | 處理 |
|------|------|
| Circle 證明服務不可用 | 轉送者只重查，不改狀態。已墊付的入金不受影響；未墊付的入金與 Solver 的報銷要等服務恢復 |
| 來源鏈 RPC 不可用 | `/meta.crosschain.watcher.lastError` 有值，掃描停在原地；恢復後自動補掃。使用者可用 `POST /crosschain/deposits` 登記（同樣需要來源鏈 RPC） |
| 轉送者或整個 Gateway 停機 | 使用者向 Circle 取得訊息與證明後自行呼叫 `Solver.settle`（前端入金頁的「自行送出入帳交易」）。Gateway 恢復後由 Indexer 入帳、轉送者依鏡像結案 |
| 入金停在 `NEEDS_ATTENTION` | 訊息未經 Solver 合約就被接收（燒毀時沒有把 `destinationCaller` 設為 Solver 合約）。USDC 在合約內但未入帳：owner 以 `sweepUnaccounted` 取回後轉交受益人，並留存紀錄 |
| 入金停在 `UNSUPPORTED` | `destinationCaller` 指向其他地址或燒毀的不是 USDC；本合約無法完成，需由該 `destinationCaller` 處理 |
| 參考 Solver 流動性不足 | `GET /crosschain/config` 的 `solver.available=false`；入金改走直接入帳。補充流動性即可恢復 |
| 需要停止某個 Solver | owner 呼叫 `removeSolver`：該 Solver 不能再墊付或存入，但仍可提款並收到已墊付項目的報銷 |
| 日誌出現 `settle keeps failing` | 轉送者已連續十次無法送出某筆 `settle`（每三次會丟棄保存的證明並請 Circle 重新出具）。檢查該筆的 `lastError`（資料庫 `CrossChainDeposit`）：證明服務、來源 domain 是否被停用、送出者的 gas |
| 日誌出現 `reorged out; deposit reopened` | 目標鏈重組掉了墊付或 `settle` 交易；該筆已自動退回並重做，不需人工處理。頻繁出現時檢查 RPC 與 finality 設定 |
| 入金停在 `lastError = BELOW_RELAY_MINIMUM` | 金額低於 `CROSSCHAIN_RELAY_MIN_AMOUNT`，Gateway 不代付 gas；使用者可自行送出 `settle` |

## 5. 監控要點

`GET /v1/admin/metrics`：`deadLetters`、`deficitAccounts`、`conflictingTickets`、`settlementTxInFlight`、
`awaitingSettlementTotal`、`outboxLagSeconds`、`lastReconciliation`。
日誌中 `level: "alert"` 的事件（治理操作、雙簽、未知結算、對帳不一致、死信）應接到告警。

## 6. 尚未在公開測試網驗證

- Base Sepolia RPC 的 `safe` 標籤可用性與落後幅度、實際 gas 成本與批次大小（本機估計每筆約 78k gas）。
- 真實 USDC 合約（本機使用 MockUSDC）、Privy 與前端部署環境。
- 長時間運轉：已在 Base Sepolia 連續運轉 14 小時（評估報告 §8）；更長的時間、較高的流量與 RPC 每日額度仍未驗證。

## 7. 入金周邊合約、Gasless 代送與 Zap（規格 §13、§14）

部署（測試網）：

```bash
node scripts/testnet/deploy-routers.js --check    # 唯讀：核對 Uniswap v3 的合約與 WETH/USDC 池
node scripts/testnet/deploy-routers.js            # Base Sepolia 的 DepositRouter、Ethereum Sepolia 的 SourceRouter
node scripts/testnet/fund.js --chain ethereumSepolia   # 來源鏈的代送者需要 gas
node scripts/testnet/setup-env.js                 # 寫入 manifest 與 GASLESS_ENABLED=true
```

Router 不可升級、沒有 owner、不持有任何 Vault 角色。核心合約或 Solver 重新部署後，舊的 Router 仍在鏈上且指向舊的 Vault／Solver：
必須重新部署 Router，並確認前端與代理端設定的 Router 位址已更新（`deploy.js --force` 會把舊的 manifest 搬到 `deployments/archive/`）。

啟動時的核對（不符即拒絕啟動）：Router 的 Vault、USDC、TokenMessenger、目標 Solver 與 manifest 相同；本服務計算的 nonce 與合約的 view 相同；
USDC 的 `DOMAIN_SEPARATOR` 可由 name／version／chainId 重建；啟用出金代送時 Vault 的實作含有 `*WithdrawFor`（含帳戶同意的版本）。

監控：

| 項目 | 處置 |
|---|---|
| 代送者錢包的原生代幣（兩條鏈） | 不足時請求停在 `QUEUED`／`SENT` 並出現 `relayer cannot pay gas` 告警；補充後自動繼續 |
| `RelayRequest` 長時間停在 `SENT` | 交易在途或被丟棄；代送者每 `GASLESS_REBROADCAST_MS` 原樣重播。看 `txState` 的廣播結果判斷原因（見 §4.4 的表）；持續不上鏈時檢查 gas 價格與該金鑰的 nonce 是否被其他交易卡住 |
| `confirmed relay transaction was reorged out` 告警 | 已自動退回重送；確認之後有新的交易上鏈 |
| `FAILED` 比例升高 | 多半是使用者在送件後把錢轉走或自行使用授權；持續升高時調高手續費下限或暫停受理 |
| 免費出金代送的用量 | 受 `GASLESS_WITHDRAW_DAILY_LIMIT`（每帳戶）與 `GASLESS_WITHDRAW_GLOBAL_DAILY_LIMIT`（全體）限制 |

停用：把 `GASLESS_ENABLED` 設為 false 並重啟。已受理而未送出的請求不會再處理（授權逾期失效，資金沒有變動）；已簽出的出金 proof 仍可由帳戶自行送出。
代送者金鑰外洩時的影響僅限該錢包內的原生代幣與已收到的手續費；它沒有任何鏈上特權。

公開 RPC 有流量限制時設定 `RPC_BATCH_MAX_COUNT=1`：合併的 JSON-RPC 請求在節流時會整批失敗，逐筆送出才能依 429 退避重試。
