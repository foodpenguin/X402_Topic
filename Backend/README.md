# Backend

Settle402 的後端：Gateway（API、Indexer、背景 workers）、供應商與代理端的參考實作（`sdk/`），以及示範、實驗與互通驗證。
USDC 微支付的資金託管在鏈上 Vault，Gateway 負責鏈下帳本、憑證簽發、用量結算與資料同步。

本文件以程式碼為準。協議規則（時間窗、簽名、狀態機、跨鏈、Gasless、Zap、會話協議）不在這裡重寫，見
[協議規格 v3](docs/Protocol_Spec_v3.md)；API 欄位見 [Gateway_interface.yaml](docs/Gateway_interface.yaml)。
合約見 [foundry/README.md](../foundry/README.md)，前端見 [frontend/README.md](../frontend/README.md)，專案總覽見[根目錄 README](../README.md)。

需要 Node.js 22 以上（`package.json` 的 `engines`）。

## 快速開始

`npm ci` 會執行 `prisma generate`，需要 `DATABASE_URL` 能被解析：先 `cp .env.example .env`（或自行設定該環境變數）。

本機完整環境：不需要真實的鏈與金鑰（金鑰是 anvil 公開的測試金鑰），需要 Docker，以及在 PATH 上的 `anvil` 與 `forge`。

```bash
npm ci
npm run test:env:up                  # PostgreSQL 與 Redis 容器（只綁 127.0.0.1）
node test/integration/dev-stack.js   # anvil、合約、API、Indexer、workers 與示範資料；API 在 http://127.0.0.1:3001/v1
```

連到測試網或自己的部署：在 `.env` 填入 `DATABASE_URL`、`REDIS_URL`、`RPC_URL`、`DEPLOYMENT_MANIFEST` 與三把 Gateway 金鑰（第 4 節），再依序執行：

```bash
npm run db:migrate:deploy            # 套用 prisma/migrations
npm run start:indexer
npm run start:api
npm run start:workers
```

## 1. 組成

| 路徑 | 內容 |
|---|---|
| `src/api` | Gateway HTTP API（Express 5）：路由、服務層、限流與驗證中介層。進入點 `src/api/server.js` |
| `src/indexer` | 鏈上事件 → PostgreSQL 的 Indexer。進入點 `src/indexer/index.js` |
| `src/workers` | 背景 workers，進入點 `src/workers/index.js`（見第 2 節） |
| `src/core` | 設定、PostgreSQL 帳本（`ledger.js`）、EIP-712、憑證、錯誤碼、告警、部署與帳本的對應檢查 |
| `src/chain` | 鏈上讀取（失敗一律回 `null` 表示未知）、部署核對、掃描端點選擇、由 foundry 產生的 ABI |
| `src/redis` | Redis 投影、限流與 Lua 腳本 |
| `src/signer` | 三把 Gateway 金鑰的簽名服務（出金 proof、附署、送出者） |
| `src/crosschain` | 跨鏈入金（Circle CCTP V2 加白名單 Solver 墊付）的鏈上存取、API 服務與 Circle 證明服務用戶端 |
| `src/gasless` | Gasless 代送（入金、跨鏈燒毀、出金）的受理與鏈上存取 |
| `src/x402` | x402 標準 `exact` scheme 的 facilitator |
| `src/zap` | 原子化 Zap 的唯讀設定與報價 |
| `prisma/` | `schema.prisma`、`migrations/`、`seed.js`（v3 沒有種子資料，執行只印出說明） |
| `scripts/` | 營運與驗證腳本（第 8 節）；`scripts/testnet/` 是測試網部署與資金腳本 |
| `sdk/` | 供應商與代理端的參考實作（第 7 節） |
| `examples/` | 示範程式：`provider-server.js`、`agent-demo.js`、`logging-proxy.js` |
| `experiments/` | 評估實驗的腳本與原始資料，見 [experiments/README.md](experiments/README.md) |
| `agent-service/` | 營運方代管的代理服務（MCP 加 OAuth、主控台 API、待簽付款），獨立的 package 與資料庫，見 [agent-service/README.md](agent-service/README.md)；不引用 `src/`，只引用 `sdk/` |
| `interop/` | 與官方 x402 SDK（`@x402/*`）的互通驗證；官方套件只安裝在這個目錄（自己的 `package.json`），以 `npm run local` 執行 `run-local.mjs` |
| `test/` | 單元測試、整合測試、測試網驗收腳本（第 8 節） |
| `docker-compose.test.yml` | 整合測試用的 PostgreSQL 與 Redis |

`sdk/` 只依賴 `ethers` 與 Node 內建模組，`examples/` 另用 `express`（`provider-server.js`）；兩者都不引用 `src/`（`agent-service` 另有自己的相依）。
Gateway 反過來引用 `sdk/common` 的共用規則（交易重送狀態機、錯誤訊息遮蔽、委託原因碼、政策格式、商家資料格式）。

## 2. 行程與背景 workers

Gateway 由三種行程組成，各自啟動時都會核對部署（RPC 的 `chainId`、合約是否存在、合約間參照、簽署者、協議常數、ABI 版本），不一致即拒絕啟動：

| 指令 | 行程 |
|---|---|
| `npm run start:api` | API（預設 3001，路徑前綴 `/v1`） |
| `npm run start:indexer` | Indexer |
| `npm run start:workers` | workers；`WORKERS=outbox,expiry` 之類的環境變數可選擇性啟動 |

`src/workers/index.js` 註冊的 workers（間隔為設定預設值，括號內是對應環境變數）：

| worker | 間隔 | 職責 |
|---|---|---|
| `outbox` | 500 ms（`OUTBOX_POLL_MS`） | 消費 `OutboxEvent` 的 `ACCOUNT_PROJECTION`，以版本號把 PostgreSQL 的帳戶列寫成 Redis 快照；以資料庫列鎖取得租約，可多行程並行 |
| `settlement` | 1 小時（`SETTLEMENT_INTERVAL_MS`） | 把已鏈下結算的憑證分成有界批次，以 `Vault.postSettlement` 送上鏈；先保存簽名交易再廣播，結果未知時保持 `SENDING`，只以收據與 nonce 判定；入帳由 Indexer 依鏈上事件決定 |
| `expiry` | 60 秒（`EXPIRY_CRON_MS`） | 憑證到期處理：`PREPARED` 逾時取消；`LOCKED` 超過結算期限（`settleDeadline`）仍未回報者釋放圈存；`SETTLED` 但期限過後仍未上鏈者反向沖銷（供應商承擔）；委託憑證回報 0 的額度釋放。「期限已過」與「鏈上沒有紀錄」都以 finality 區塊判定，狀態未知時不動作 |
| `reconciliation` | 10 分鐘（`RECONCILIATION_MS`） | 鏈上、PostgreSQL、Redis 三方對帳：Redis 不符就以 PostgreSQL 重寫；帳本高於鏈上的帳戶寫入 `ReconciliationHold` 並停止簽發與出金；結果寫入 `ReconciliationRun` |
| `mandateReconciler` | 5 分鐘（`MANDATE_RECONCILER_MS`） | 核對支出委託已用額度（`SpendingMandate.used`）與鏈上 `mandateSpent`，不符則暫停該委託的簽發並告警；偵測到帳本落後鏈時為擁有者開 hold |
| `reclaim` | 60 秒（`RECLAIM_CRON_MS`） | 回收逾期未使用的出金 proof；只在 finality 區塊時間已過 deadline 且鏈上確認 nonce 未使用時才退回可用餘額 |
| `exitChallenger` | 30 秒（`EXIT_CHALLENGER_MS`） | 帳戶發起 Exit 後，把尚未上鏈的債務反映到鏈上：已回報的憑證立即結算，期限不早於可領取時間的憑證以使用者簽名的授權挑戰 |
| `cctpWatcher` | 4 秒（`CROSSCHAIN_WATCHER_POLL_MS`） | 跨鏈：掃描每條來源鏈 `TokenMessengerV2` 的 `DepositForBurn`，把指向本部署 Solver 的燒毀寫入 `CrossChainDeposit`（每條來源鏈各一個迴圈與游標），不動帳本 |
| `solverBot` | 3 秒（`CROSSCHAIN_BOT_POLL_MS`） | 跨鏈：參考 Solver，對已達確認數的燒毀以自己的流動性墊付（`SOLVER_KEY`；未設定時不墊付） |
| `cctpRelayer` | 5 秒（`CROSSCHAIN_RELAYER_POLL_MS`） | 跨鏈：向 Circle 取得證明並送出 `Solver.settle`；無須許可，送出者沒有特權；核對墊付與 settle 的最終性 |
| `gaslessRelayer` | 3 秒（`GASLESS_POLL_MS`） | 代送者：Gasless 入金、跨鏈燒毀、出金，x402 `exact` 的 `transferWithAuthorization`，以及支出委託的登記與撤銷；先簽名保存再廣播，只重播同一筆已簽交易 |

預設啟動的集合（`WORKERS` 未設定時）：跨鏈三個 worker 只在設定了 `CROSSCHAIN_MANIFEST` 時啟動；`gaslessRelayer` 只在
`GASLESS_ENABLED`、`X402_EXACT_ENABLED`、`MANDATE_RELAY_ENABLED` 任一為真時啟動（`MANDATE_RELAY_ENABLED` 在設定了 `GASLESS_RELAYER_KEY` 或 `SETTLEMENT_POSTER_KEY` 時預設為真）。
明確指定 `WORKERS` 時，列出未啟用功能的 worker 會直接拒絕啟動。

多行程注意：`outbox`、`expiry`、`reclaim`、`reconciliation`、`mandateReconciler` 以資料庫列鎖與唯一 `opKey` 保護，可多行程並行；
`settlement`、`exitChallenger`、`cctpRelayer`（以及未設定 `GASLESS_RELAYER_KEY` 時的 `gaslessRelayer`）共用送出者金鑰，同一把金鑰只應由一個行程使用（並行不會重複扣款，但會互搶 nonce）。
`sdk/common/txpool.js`（狀態機）與 `txrunner.js`（執行）是結算代送、Gasless 代送與供應商自行結算共用的重送、加價與放棄規則，見協議規格 §17。

其他不在 `ALL` 內的檔案：`settlementTx.js`（結算交易的資料列與狀態轉移）、`revertTracker.js`（上鏈後執行失敗的批次追蹤，決定可疑憑證與批次大小）、`loop.js`（不重疊、錯誤不終止行程的共用迴圈與 JSON 日誌）。

### Indexer

每輪：取得 head 與 finality 區塊（預設 `safe`，RPC 不支援時停在原地並回報 degraded，不降級為 `latest`）→ 以保存的區塊 hash 偵測重組並撤銷其後已套用的事件 →
取回新區塊的 log，每個事件在一筆 PostgreSQL 交易內同時寫入業務效果與 `ProcessedEvent`（永久去重）。

- 監看 Vault、Registry、Dispute、ExitManager，啟用跨鏈時另含 Solver。**只有 Vault 事件改變帳本**；其他合約的事件只更新鏡像表。
- 進度分成兩個值：`IndexerState.scannedBlock`（已取回 log 的最高區塊）與衍生的 `appliedBlock`（其下沒有死信的最高區塊，由 `src/indexer/status.js` 計算）。無法處理的事件記為死信（`ProcessedEvent.status = DEAD`），不阻擋後續事件，但涉及的帳戶停止簽發與出金，`GET /v1/meta` 與 `GET /v1/health` 不回報 synced。
- 鏈上事實與鏈下帳不符時以鏈上為準入帳並告警，可用餘額因此可能為負，不截斷。
- 起點必須明確：`DEPLOYMENT_MANIFEST` 的部署區塊，或 `INDEXER_START_BLOCK`；不會自動從最新區塊開始。
- 進度超過 `INDEXER_STALE_MS` 未更新，或最近一輪有錯誤，視為停滯：簽發與出金停止（`src/indexer/status.js` 的 `indexerHealth` 是唯一判斷）。

## 3. 資料與帳本

權威層級：鏈上資產與已確認的合約狀態 > PostgreSQL（鏈下帳本）> Redis（可重建的投影）。
所有資金判斷（簽發、回報、出金、到期、回收）只讀 PostgreSQL 並以列鎖鎖定帳戶，不讀 Redis。

### 3.1 PostgreSQL（Prisma）

資金效果一律是一筆 `LedgerOp`（唯一 `opKey`，同一個 `opKey` 第二次套用為無動作）加若干 `LedgerEntry`，與 `Account` 彙總、業務狀態、`OutboxEvent` 在同一個交易提交（`src/core/ledger.js`）。
一個資料庫只對應一個 Vault 部署：啟動時 `assertLedgerMatchesDeployment` 發現資料庫帳本屬於另一個部署就拒絕啟動，重新部署合約後必須使用新的資料庫。

| model | 用途 |
|---|---|
| `Account` | 每個地址一列的餘額彙總：`available`、`locked`、`spentUnposted`、`withdrawPending`、`earnedUnposted`、`bondHeld`、`disputeReserved`、`totalEarned`、最後配發的出金 `withdrawNonce`，帶遞增的 `version`。`available` 允許為負，其餘各桶由資料庫 CHECK 保證非負 |
| `LedgerOp`、`LedgerEntry` | 帳本的操作與雙邊分錄；重組以反向分錄撤銷（`revertOf`） |
| `MacaroonTicket` | 支付憑證（macaroon）：使用者與供應商、圈存上限、實際用量、鏈下生命週期 `status` 與鏈上結算進度 `onChainStatus`（`NONE／QUEUED／SENDING／POSTED／VOID`）、簽名與附署 |
| `UsageReportEvidence` | 供應商用量回報的每一份有效簽名，包含被拒絕的衝突回報（雙簽證據） |
| `SettlementTx`、`SettlementTxItem` | 結算代送交易（`PENDING／SENDING／MINED／DROPPED`）與其項目；廣播前先保存簽名交易 |
| `Withdrawal` | 出金 proof：nonce 於同一個交易內配發並與扣款一起提交 |
| `OutboxEvent` | Redis 投影的待處理事件（租約、重試次數） |
| `ProcessedEvent`、`IndexedBlock`、`IndexerState` | Indexer 的去重紀錄與死信、重組偵測用的區塊 hash、掃描與套用進度 |
| `Provider` | Registry 事件的鏡像（只由 Indexer 寫入；供應商不經人工建檔） |
| `User` | 使用者活動紀錄（簽發與 Indexer 套用事件時建立） |
| `Dispute`、`ExitRequest` | 爭議與 Exit 的鏈上鏡像（Indexer 維護） |
| `OnChainTransaction` | Indexer 套用的鏈上事件紀錄，供 `/user/{address}/transactions` 與跨鏈、Gasless 查詢 |
| `GovernanceEvent` | 治理與設定變更事件的紀錄 |
| `CrossChainDeposit`、`CrossChainCursor`、`SolverEvent` | 跨鏈入金的流程追蹤、各來源鏈的掃描游標、Solver 合約事件鏡像；**不是帳本**，入帳只來自 Vault 的 `Deposit` 事件 |
| `RelayRequest`、`RelayBudget` | 代送請求（Gasless、x402 `exact`、委託登記與撤銷；以鏈、種類、帳戶、授權 nonce 唯一）與免費代送的每日全體預算 |
| `ReconciliationHold`、`ReconciliationRun` | 對帳發現的資金差異（停止受影響帳戶的簽發與出金）與最近一次對帳結果 |
| `SpendingMandate`、`AgentPolicy` | 支出委託的鏈上鏡像（`used` 鏡像鏈上 `mandateSpent`）與擁有者簽名的代理政策（版本必須恰為現行版本加 1） |
| `ProviderProfile` | 供應商簽名的商家資料（名稱、說明、參考單價、網站；版本必須恰為現行版本加 1，每個版本一列）。不是鏈上資料，Gateway 只保存與回傳簽名者送來的原字串 |
| `AuditLog` | 稽核紀錄 |
| `Solver`、`SettlementBatch`、`IndexerCursor`、`SolverIntent`、`TreasuryLedger`、`BalanceSnapshot`、`DisputeEvidence` | 舊版資料表或欄位。目前程式只有 `scripts/migrate-v3.js` 讀取其中一部分（`DisputeEvidence` 仍由 Indexer 寫入），保留以免遺棄既有部署的歷史資料 |

資料庫指令：`npm run db:generate`、`db:migrate:deploy`（依序套用 `prisma/migrations/`，既有環境不要用 `db:migrate` 重建）、`db:seed`、`db:studio`。
舊版（v2）資料庫另需 `node scripts/migrate-v3.js --report`／`--apply`：標記舊憑證、補齊 bytes32 ID、正規化簽名；不建立帳戶、不搬移餘額、不刪資料。

### 3.2 Redis

Redis 只保存三類資料，全部遺失不影響資金正確性：讀取端點在快取未命中時改讀 PostgreSQL 並回填。
鍵前綴 `x402:v3:{chainId}:{Vault 地址前 8 個 hex}`（`src/redis/keyBuilder.js`）：重新部署合約後自動換到新的命名空間。

| 鍵 | 型別 | 內容 |
|---|---|---|
| `{prefix}:acct:{address 小寫}` | Hash | 帳戶餘額快照：`version`、`available`、`locked`、`spentUnposted`、`withdrawPending`、`earnedUnposted`、`bondHeld`、`disputeReserved`、`totalEarned`、`updatedAt`；金額為最小單位的十進位字串 |
| `{prefix}:rl:{routeId}:{鍵 小寫}` | String（整數） | 限流計數，TTL 60 秒 |
| `{prefix}:alert:withdraw-window` | Sorted Set | 出金告警的滑動窗，成員 `毫秒:隨機:金額`，只用於告警，不阻擋出金 |

Lua 腳本（`src/redis/luaScripts.js`）：

- `setSnapshotIfNewer`：現有 `version` 不小於傳入值就不寫；否則先 `DEL` 整個 hash 再 `HSET`，重複或亂序投遞都不會讓投影倒退。
- `rateLimit`：原子 `INCR` 加首次 `EXPIRE`，回傳 `[count, ttl, allowed]`。
- `withdrawWindow`：加入成員、移除窗外成員、回傳窗內全部成員；金額加總在呼叫端。

帳戶快照有三處寫入：`outbox` worker、讀取端點未命中時的回填（同樣只在版本較新時寫入），以及修復／重建（`reconciliation` worker、`scripts/rebuild-redis.js`）。

限流（`src/redis/rateLimiter.js`，`src/api/middlewares`）：

- 每路由每 60 秒一個上限（`LIMITS`，未列出者 30）。路徑上帶地址的列表與餘額讀取（`/user/{address}/*`、`/provider/{address}/balance｜macaroons`）同時計入地址桶與 IP 桶（IP 桶上限為路由上限乘 5）；其餘公開讀取端點（`/meta`、`/providers*`、`/settlements*`、`/settlement/txs`、`/disputes*`、`/x402/*`、`/crosschain/*`、`/gasless/*`、`/zap/*`、`/mandates*`、`/policies*`）只計 IP 桶，上限不乘 5。
- 擁有者自己要用的寫入端點（`auth_prepare`、`auth_macaroon`、`user_withdraw`、`provider_withdraw`、`gasless_submit`、`mandate_write`、`policy_write`、`provider_profile_write`）與供應商的證據匯出與中介層下載（`provider_evidence` 的 `GET /provider/{address}/evidence`、`provider_sdk` 的 `GET /provider/{address}/sdk`）在驗簽之前只計 IP 桶（上限乘 5），因為請求中的地址只是宣稱；驗簽之後另以 `verified:{簽名者}` 的桶限流（寫入端點在服務層的 `assertVerified`，證據匯出與中介層下載在路由上的 `rateLimitSigner`；`auth_prepare` 本身不驗簽，只計 IP 桶）。`exact` 的 settle 以驗證後的付款人限流。
- 上限可用 `RATE_LIMIT_MULTIPLIER` 整體調整；`AGENT_LOOPBACK_IP_FACTOR` 只對「來源是 loopback 且沒有 `X-Forwarded-For`、`Forwarded`、`CF-Connecting-IP`」的請求放寬 IP 桶（預設 1，即關閉）。
- Redis 不可用時：GET 放行；寫入端點回 `REDIS_UNAVAILABLE`（HTTP 500、code 50001），不在沒有濫用防護的情況下簽發。

重建：`node scripts/rebuild-redis.js` 清除本命名空間的帳戶快照後由 PostgreSQL 重寫並驗證；`--verify` 只比對，有差異時結束碼為 1。只讀 PostgreSQL、只寫本命名空間，不清除限流與告警窗。

## 4. 設定

設定集中在 `src/core/config.js`，由 `.env` 載入（`X402_ENV_FILE` 指定其他檔案，設為 `none` 則不載入）。範本是 `.env.example`；`.env` 與金鑰檔不進版控。
缺少必要設定時啟動即失敗，訊息列出缺項。下表依用途分組，預設值與完整說明見 `.env.example` 與 `config.js`。

| 分組 | 主要變數 | 說明 |
|---|---|---|
| 資料庫 | `DATABASE_URL`、`REDIS_URL` | 所有行程必填 |
| 服務 | `PORT`、`PUBLIC_URL`、`CORS_ORIGINS`、`TRUST_PROXY`、`RATE_LIMIT_MULTIPLIER`、`AGENT_LOOPBACK_IP_FACTOR` | `CORS_ORIGINS` 為完整 origin 白名單，空表示不允許跨來源；只有設定 `TRUST_PROXY` 才採信 `X-Forwarded-For` |
| 鏈與部署 | `RPC_URL`、`RPC_URL_FALLBACKS`、`DEPLOYMENT_MANIFEST`、`RPC_BATCH_MAX_COUNT`、`RPC_TIMEOUT_MS`、`RPC_SCAN_COOLDOWN_MS`、`CHAIN_READ_TIMEOUT_MS` | 建議以 manifest（foundry 部署腳本產生）提供 `chainId`、合約地址、部署區塊與 ABI 版本；不用 manifest 時改設 `CHAIN_ID` 與各合約地址，並必須設 `INDEXER_START_BLOCK`。備援端點是可用性的一部分：主要端點額度用盡會讓 Indexer 停住並連帶暫停資金操作。區塊掃描每輪固定用同一個端點，出錯才冷卻並換下一個。鏈上唯讀呼叫逾時（`CHAIN_READ_TIMEOUT_MS`）視為未知並停止資金動作；`/meta` 與 `/health` 的鏈上探測另用較短的 `CHAIN_STATUS_READ_TIMEOUT_MS` |
| 金鑰 | `WITHDRAW_SIGNER_KEY`、`ATTESTATION_SIGNER_KEY`、`SETTLEMENT_POSTER_KEY` | 出金 proof 簽署者、圈存與結算附署者、付 gas 的送出者（沒有任何鏈上特權）。啟動時檢查與 `SOLVER_KEY`、`GASLESS_RELAYER_KEY`、`GASLESS_SOURCE_RELAYER_KEY` 彼此不得相同。目前以環境變數提供，未接 KMS／HSM |
| 憑證與結算 | `MACAROON_MAX_TTL`、`MACAROON_DEFAULT_TTL`、`MACAROON_PREPARE_TTL`、`MACAROON_DELEGATED_MAX_TTL`、`REPORT_GRACE_SECONDS`、`PROVIDER_EXPOSURE_MULTIPLIER`、`SETTLEMENT_*` | TTL 上限不得大於鏈上 `MAX_MACAROON_TTL`（啟動時核對）；`REPORT_GRACE_SECONDS` 必須小於鏈上結算寬限期；供應商曝險上限是質押乘倍數（Gateway 風控，不是鏈上保證）；`SETTLEMENT_BATCH_SIZE` 超過單筆交易 gas 或大小上限時拒絕啟動；其餘 `SETTLEMENT_*` 控制批次數、重送、加價與放棄 |
| 出金 | `WITHDRAW_PROOF_TTL`、`WITHDRAW_MIN_AMOUNT`、`WITHDRAW_RECLAIM_MARGIN`、`WITHDRAW_ALERT_*` | proof 有效期、最小金額、逾期回收的額外等待、出金告警門檻 |
| Indexer | `INDEXER_FINALITY`、`INDEXER_POLL_MS`、`INDEXER_MAX_RANGE`、`INDEXER_START_BLOCK`、`INDEXER_REORG_WINDOW`、`INDEXER_LAG_TOLERANCE`、`INDEXER_STALE_MS` | `INDEXER_FINALITY` 為 `safe`（預設）、`finalized`、`latest`；`NODE_ENV=production` 拒絕 `latest` |
| Workers | `WORKERS`、`WORKER_FIRST_RUN_DELAY_MS`、`WORKER_SCAN_BATCH_SIZE`、各 worker 的 `*_MS` | 選擇性啟動與間隔，見第 2 節 |
| 營運 | `ADMIN_API_KEY`、`SIGNATURE_WINDOW_SECONDS`、`ALERT_WEBHOOK_URL`、`ALERT_THROTTLE_SECONDS` | `ADMIN_API_KEY` 未設定時 `/v1/admin/*` 一律不可用；簽名時間戳容許誤差，代送出金另有較小的未來時間上限；告警 webhook 必須是 https（本機可用 http），同一類事件節流 |
| 跨鏈入金 | `CROSSCHAIN_MANIFEST`、`CROSSCHAIN_SOURCES`、`CROSSCHAIN_SOURCE_<chainId>_*`、`CCTP_ATTESTATION_API`、`CROSSCHAIN_RELAY_MIN_AMOUNT`、`SOLVER_*` | 設定 manifest 即啟用跨鏈，未設定時 `/crosschain/*` 回報未啟用。來源鏈有多條（新格式）與單一（舊格式）兩種寫法，不可混用。每條來源鏈必填 RPC 與 USDC，worker 另必填掃描起點，確認數預設 2；其 CCTP domain 須已在 Solver 合約登記。來源鏈 RPC 啟動時讀不到不擋啟動，該來源鏈暫不可用並定期重試核對 |
| Gasless 與 Zap | `DEPOSIT_ROUTER_MANIFEST`、`GASLESS_*`、`ZAP_*`、來源鏈的 `*_ROUTER_MANIFEST` | 設定 Router manifest 即提供 Zap 的設定與報價；代送另需 `GASLESS_ENABLED=true`。`GASLESS_RELAYER_KEY` 未設定時與結算共用 `SETTLEMENT_POSTER_KEY`（同一個 nonce 序列，會互相等待） |
| x402 `exact` | `X402_EXACT_ENABLED`、`X402_EXACT_MIN_AMOUNT`、`X402_EXACT_MAX_AMOUNT`、`X402_EXACT_DAILY_TX_BUDGET`、`X402_EXACT_MIN_VALIDITY_SECONDS`、`X402_EXACT_SETTLE_WAIT_MS` | 預設關閉；Gateway 不收手續費，以金額上下限、限流與每日筆數預算限制濫用 |
| 支出委託 | `MANDATE_RELAY_ENABLED`、`MANDATE_RELAY_DAILY_TX_BUDGET`、`MANDATE_RELAY_MIN_VALIDITY_SECONDS`、`MANDATE_ZERO_REPORT_ALERT_RATIO`、`MANDATE_RECONCILER_MS` | 委託登記與撤銷的代送預算與對帳間隔；這組變數以註解列在 `.env.example` |

## 5. API

路徑前綴 `/v1`，路由全部在 `src/api/routes/index.js`；請求與回應欄位以 [Gateway_interface.yaml](docs/Gateway_interface.yaml) 為準。
`npm run openapi:check` 解析整份 YAML（語法錯誤即失敗），並比對 Express 路由與 YAML 的路徑與方法；它只比對「有哪些端點」，欄位一致性由測試負責。
BigInt 一律以十進位字串回傳。錯誤碼表在 `src/core/errors.js`（新增時需同步 YAML 的錯誤說明與前端的訊息表）。

| 群組 | 路由 | 說明 |
|---|---|---|
| 系統 | `GET /meta`、`GET /health` | 部署、協議參數、簽署者、Indexer 狀態與跨鏈、Gasless、Zap 摘要；健康檢查（PostgreSQL 不可用為 unhealthy，Redis、鏈或 Indexer 缺口為 degraded） |
| 憑證簽發 | `POST /auth/macaroon/prepare`、`POST /auth/macaroon` | 兩段式：prepare 由伺服器配發 ID 並產生待簽的 `LockAuthorization`（無資金效果，逾時取消）；issue 驗簽後在單一交易內鎖帳戶、檢查可動用額與曝險、寫入圈存並回傳憑證 |
| 用量回報 | `POST /provider/report`、`POST /provider/report/batch` | 供應商簽 `UsageReport` 回報；同一張憑證只接受一個金額，不同金額的衝突簽名保存為證據；回應含完整結算證據包 |
| 結算證據 | `GET /macaroons/{id}/evidence`、`GET /provider/{address}/evidence` | 需 `X-Auth-Account`、`X-Auth-Timestamp`、`X-Auth-Signature`（`AuthQuery` 簽名）。後者整批匯出，支援游標分頁與 `onChainStatus` 多值篩選 |
| 使用者 | `GET /user/{address}/balance｜macaroons｜transactions｜exit`、`POST /user/{address}/withdraw` | 餘額（先讀 Redis，未命中讀 PostgreSQL 並回填）、憑證、鏈上活動、Exit 狀態；出金（簽 `WithdrawRequest`，回傳 `WithdrawProof`，`relay: true` 時由 Gateway 免費代送） |
| 供應商 | `GET /providers`、`GET /providers/{address}`、`GET /providers/{address}/profile`、`POST /providers/{address}/profile`、`GET /provider/{address}/balance｜macaroons`、`POST /provider/{address}/withdraw` | 供應商發現（來自 Indexer 鏡像；每列帶供應商簽名的商家資料 `profile`，`q` 依名稱搜尋）、現行商家資料與簽名（`GET …/profile`，不依賴鏡像，沒有資料回 `profile: null`）、提交商家資料（供應商簽 `ProviderProfile`，規格 §6.5）、餘額（含 `withdrawableBalance`）、憑證、出金 |
| 結算與爭議 | `GET /settlements/{id}`、`GET /settlement/txs`、`GET /disputes`、`GET /disputes/{id}` | 公開讀取；開爭議與提交證據由使用者與供應商直接呼叫合約，沒有對應的寫入 API |
| 支出委託 | `GET /mandates`、`GET /mandates/{mandateHash}`、`POST /mandates/register｜revoke`、`POST /policies`、`GET /policies/{mandateHash}` | 委託鏡像查詢；登記與撤銷把擁有者簽名的內容交給代送者上鏈（進度以 `GET /gasless/requests/{id}` 查）；代理政策上傳與讀回 |
| x402 facilitator | `GET /x402/supported`、`POST /x402/verify`、`POST /x402/settle` | 見第 6 節 |
| 跨鏈入金 | `GET /crosschain/config｜quote`、`POST /crosschain/deposits`、`GET /crosschain/deposits/{id}`、`GET /user/{address}/crosschain/deposits` | 不經手資金也不要求簽名；登記只接受來源鏈交易雜湊，內容由 Gateway 自己向來源鏈取得；回應的 `phase` 把來源鏈確認、Vault 入帳、Gateway 帳本同步分開 |
| Gasless | `GET /gasless/config`、`POST /gasless/deposit｜burn`、`GET /gasless/requests/{id}`、`GET /user/{address}/gasless/requests` | 受理使用者簽的 EIP-3009 授權，由 `gaslessRelayer` 送出；不改帳本 |
| Zap | `GET /zap/config｜quote` | 唯讀設定與報價（QuoterV2 的 `eth_call`）；交易由使用者自己送出 |
| 營運 | `GET /admin/metrics`、`GET /admin/dead-letters`、`POST /admin/dead-letters/{id}/retry`、`POST /admin/reconcile` | 需標頭 `X-Admin-Api-Key`；指標、Indexer 死信檢視與重試、立即對帳 |

讀取端點為公開，內容都是鏈上可得或可由鏈上推導的資料；含簽名的結算證據需當事人簽名。
簽發、出金與委託的資金判斷前置檢查在 `src/api/services/guards.js`：Indexer 停滯或有缺口、帳戶可用餘額為負、對帳 hold、進行中的 Exit、供應商曝險上限，都會拒絕新的資金操作。

規則與時間窗（憑證 TTL、回報期限、結算寬限期與自行結算窗口、爭議窗口、Exit 挑戰期）見協議規格 §2、§3；簽名型別見 §4；帳本與狀態機見 §7、§8；結算代送見 §9；`/meta` 的 Indexer 語意見 §10。

## 6. x402 facilitator 與 scheme

Gateway 採用 x402 v2 的傳輸格式與 facilitator 介面，支援兩個 scheme（互通範圍見協議規格 §18）：

| scheme | 款項路徑 | 備註 |
|---|---|---|
| `settle402-batch` | Vault 帳戶加鏈下圈存，之後逐筆結算上鏈 | 本專案的 scheme（舊名 `batch-settlement` 仍接受讀取）。`/x402/settle` 是「圈存並附署」，不廣播交易，回應的 `transaction` 恆為空字串 |
| `exact` | 付款人的 USDC `transferWithAuthorization` 由 Gateway 代送者送出並付 gas，款項直接轉給 `payTo` | 只在 `X402_EXACT_ENABLED` 開啟時提供；不經 Vault，沒有 Exit 與爭議保障；代送者沒有任何 Vault 角色 |

`settle402-batch` 的資料格式（`sdk/common/types.js`、`sdk/common/credential.js`、`src/core/credential.js`）：

- 付款條件（402 的 `accepts[]`）：`scheme`、`network`（`eip155:<chainId>`）、`asset`（USDC）、`payTo`（供應商）、`amount`（單次價格）、`maxTimeoutSeconds`，
  `extra` 含 `vault`、`commitmentModel: "capital-backed"`、`pricePerCall`、`suggestedCommitment`、`session`、選填的 `delegatedSigners`、`e2ee`、`gateway`。
- `PaymentPayload.payload`：`authorization`（`user`、`provider`、`macaroonId`、`maxCap`、`chainId`、`expiresAt`、`nonce`）、`signature`（付款人對 `LockAuthorization` 的 EIP-712 簽名，domain 以 Vault 為 `verifyingContract`）、`gatewayAttestation`（Gateway 對同一 digest 的附署）。
- 驗證（資源伺服器離線進行，`verifyPaymentPayload`）：版本與 scheme、網路與 `chainId`、`payTo` 即供應商、`amount ≤ maxCap`、未過期、還原的付款人簽名、附署者在 `Vault.isValidAttestationSigner` 內（`checkOnChain` 讀鏈）、尚未在鏈上結算。
  `payer` 一律是 `authorization.user`；委派簽名（支出委託）的憑證另回 `signer`，供應商必須宣告 `delegatedSigners` 並讀鏈確認委託，不可只放寬「簽名者必須是 user」。
- `GET /x402/supported` 回報可用的 scheme 與簽署者（附署者、`exact` 的代送者）；`/x402/verify` 只讀，以請求中的 `paymentRequirements` 為準；`/x402/settle` 對尚未簽發的授權圈存並附署（冪等）。
  未經 prepare 的授權只在這個端點被接受，且不簽發委託憑證。

## 7. 供應商整合

供應商要做四件事：註冊、驗證憑證、回報用量並**保存證據**、領取收入。服務內容與資料傳輸不經過 Gateway。

### 7.1 註冊（無須許可）

對 Registry 合約 `approve` USDC 質押額（不低於 `getMinStake()`），呼叫 `Registry.registerProvider(endpointUrl, pubKey, openapiURI, stakeAmount)`。
Indexer 鏡像事件後即出現在 `GET /v1/providers`，沒有人工審核。Gateway 對供應商有曝險上限（質押乘 `providerExposureMultiplier`，見 `GET /v1/meta`），
尚未上鏈的應收超過時新的簽發回 `40050`。

### 7.2 付款中介層（`sdk/provider`）

外部的供應商不需要這個 repo：已註冊的供應商在主控台的「供應商整合」頁用錢包簽名下載 npm 套件 `settle402-provider`（`GET /v1/provider/{address}/sdk`，簽名內容 `AuthQuery.macaroonId = "sdk"`；未註冊回 `40402`），
以 `npm install ./settle402-provider-<版本>.tgz` 安裝後 `require("settle402-provider")`。套件是 `sdk/provider` 加上它依賴的 `sdk/common`（不含 `sdk/agent`），由 Gateway 於第一次請求時在記憶體產生，同一版程式的內容固定（`src/api/services/providerSdkPackage.js`）。以下範例在 repo 內直接引用原始碼：

```js
const { createProvider, FileStore } = require("./sdk/provider");
const provider = createProvider({
  wallet,                       // 供應商金鑰：簽票根與用量回報（不需要連 RPC）
  chainId, vault, usdc, rpc,    // 位址取自自己的設定；rpc 用來讀鏈上的 Vault
  gatewayUrl,                   // 用量回報的對象（含 /v1）；省略時不回報，全部走自行結算
  price: 50000n,                // 每次呼叫的價格（USDC 最小單位）
  store: new FileStore("./provider-store"),
  autoSettle: { wallet: gasWallet },
});
app.post("/v1/images/generate", provider.middleware, handler);   // 掛在 body parser 之前
provider.reporter.start();      // 憑證到期前自動回報用量；有 autoSettle 時也負責期限前的自行結算
```

`createProvider` 回傳 `middleware`、`requirements`、`close`、`reporter`、`pendingEvidence`、`settleOnChain`、`store`、`address`、`e2eePublicKey`。
完整選項見 `sdk/provider/index.js` 的 JSDoc（例如 `exitManager`、`maxCredentialTtlSeconds`、`delegatedSigners`、`exact`、`e2eePrivateKey`、`closeBeforeExpirySeconds`）。
`examples/provider-server.js` 是完整示範（環境變數見檔頭；`AUTO_SETTLE=0` 可關閉自動自行結算，`SETTLE_KEY` 指定付 gas 的金鑰）。

中介層的行為：

- 沒有憑證回 402 與付款條件；有憑證時離線驗證使用者簽名與 Gateway 附署（附署者是否有效直接讀鏈上的 Vault，不問 Gateway），再驗證會話金鑰與每次呼叫的 Voucher（協議規格 §15），成功的呼叫才計費並回簽票根。
- 憑證快到期（預設到期前 60 秒）、額度用盡或閒置時，簽一份 `UsageReport` 回報 Gateway 並保存回傳的結算證據包。4xx、5xx 的回應不計費。
- 回應會先緩衝再送出（票根要簽完整內容），不支援串流回應；必須掛在 body parser 之前。

必須遵守：

- **所有處理同一個供應商地址的行程共用同一個持久的 store。** 同一張憑證只能簽一份用量回報，對它簽出兩個不同金額是可被罰沒的雙簽（協議規格 §6.4）。
  store 以「比較後寫入」與「回報只保存一份」防止多行程互相覆寫；store 遺失或各用各的時這個保護不存在。`FileStore` 的鎖檔由持有者定期更新，崩潰留下的鎖 30 秒後失效，等待上限預設 45 秒。
- 用量與票根在回應送出**之前**寫入 store。備份這個目錄：Gateway 停機時它是自行結算的唯一依據。
- 憑證離線檢查：預設拒絕 `expiresAt` 晚於 `now + 3600 + 300` 的憑證（`ttl_too_long`，`maxCredentialTtlSeconds` 可調或設 `null` 關閉）；可選填 `exitManager`，憑證首次出現時讀鏈，付款帳戶有進行中的 Exit 就拒絕（`payer_exit_active`，讀不到鏈回 503）。
  憑證是持有者憑證，請以 TLS 傳輸；搭配會話協議時，截取憑證本身不足以使用。
- 接受委派簽名的憑證（支出委託）必須明確開啟 `delegatedSigners: true`；注入自己的 `checkOnChain` 時要自己處理委派的分支，否則任何人簽的憑證都會被接受。
- 另可接受 x402 `exact`：`createProvider({ exact: { facilitatorUrl } })`，款項直接轉給收款地址。

只驗證憑證、不使用中介層時：

```bash
node scripts/provider-verify.js --rpc $RPC_URL --payment payload.json --provider 0x你的地址 --min-cap 1000000 [--allow-delegated]
```

輸出 JSON：`ok`、`reason`、`payer`、`signer`、`delegated`、`macaroonId`、`maxCap`、`expiresAt`、`attester`、`alreadySettled`（委派簽名時另有 `mandate`）。邏輯在 `sdk/common/credential.js`。

### 7.3 回報用量與保存證據

供應商簽 `UsageReport{macaroonId, actualAmount, reportedAt}`（EIP-712）並 `POST /v1/provider/report`。`0 ≤ actualAmount ≤ maxCap`；
回報期限為憑證到期後 `REPORT_GRACE_SECONDS`（預設 900 秒）。回應的 `evidence` 是完整結算證據包（含 Gateway 的結算附署），**請立刻保存**；
也可用 `GET /v1/provider/{address}/evidence`（`macaroonId` 為 `*` 的 `AuthQuery` 簽名）整批匯出，使用游標分頁（每頁最多 200 筆）並把 `onChainStatus` 設為 `QUEUED,SENDING`：
交易在途或結果未知的憑證正是 Gateway 停機時最需要的證據。

回報 0 是合法的：鏈下全額釋放圈存，不送鏈上結算。相同金額重送是冪等的。Gateway 把已回報的項目分批送上鏈，上鏈後收入進入 Vault 餘額（`withdrawableBalance`）。

### 7.4 Gateway 不可用時自行結算

結算是無須許可的：任何人都能把已簽名的項目送上鏈，合約逐筆驗證簽名。時間窗（E 為憑證到期時間，常數見協議規格 §2、§3）：

| 時間 | 需要的簽名 |
|---|---|
| `now ≤ E + 結算寬限期` | 使用者簽名、Gateway 圈存附署、供應商用量簽名、Gateway 結算附署（回報回應中已提供） |
| 其後到 `E + 結算寬限期 + 自行結算窗口` | 使用者簽名、圈存附署、供應商用量簽名（不需結算附署） |
| 更晚 | 不能再結算，該筆收入消滅 |

```bash
PROVIDER_KEY=0x… node scripts/provider-settle.js --rpc $RPC_URL --evidence evidence.json [--dry-run]
PROVIDER_KEY=0x… node scripts/provider-settle.js --rpc $RPC_URL --from-payment payload.json --amount 300000   # 從未回報的憑證：自簽用量
```

腳本只需要 RPC 與付 gas 的金鑰（送出者不必是供應商本人），不依賴 Gateway。`--evidence` 接受的格式由 `sdk/provider/evidence.js` 解析
（自己的程式可直接用 `loadEvidenceFile`）：單一證據包或陣列、`GET /provider/{address}/evidence` 的回應、`{ ticket, evidence }`、前端整批匯出（`settle402-evidence-export-v1`，檔頭 `chainId`、`vault` 須與每筆一致）。

SDK 內以 `provider.settleOnChain(gasWallet)` 或 `autoSettle` 做同樣的事：

- `autoSettle` 的巡檢在結算寬限期結束 `delaySeconds`（預設 60）秒後檢查每張尚未確認上鏈的憑證：鏈上已結算的只做標記，其餘自己送出；結算寬限期內留給 Gateway。
  送出失敗或結果未知時 `retrySeconds`（預設 300，必須大於收據等待逾時）後重試；多行程共用 store 時同一張憑證只有一個行程送；與 Gateway 同時送出時後到者被合約以 `ALREADY_SETTLED` 拒絕，只多付 gas。
  沒有開啟時，Gateway 停機超過結算寬限期就要有人在自行結算窗口內手動執行，否則收入消滅。供應商行程必須在自行結算窗口內至少巡檢一次，否則該憑證標為 `LAPSED` 並記錄錯誤。
- 項目很多時依單筆交易上限切批（預設每批不超過 14,000,000 gas 與 100,000 bytes，期限早的先送，逐批等待）。
- 在途交易依協議規格 §17：先簽名並保存原始交易再廣播；同一個付 gas 的帳戶一次只有一筆在途；每輪重送手續費最高的版本；
  節點接受卻久未上鏈時以同一個 nonce 加價（預設等 180 秒、每次至少 +20%、最多第一版的 5 倍）；餘額不足或連線錯誤不加價；放棄只在 nonce 確定未用、所有版本不在交易池且滿足期限條件時發生。
  預設值在 `sdk/provider/settle.js` 的 `DEFAULTS`，以 `selfSettle({ limits })` 與 `autoSettle.limits` 覆寫（不是環境變數）。

`provider-settle.js` 重試到每張憑證都有最終結果（已在鏈上結算、沒有可結算的金額、結算期限已過），最多等 `--max-wait-minutes`（預設 30）：

| 結束碼 | 意義 |
|---|---|
| 0 | 每張憑證都有最終結果（`--dry-run` 一律為 0） |
| 1 | 證據或設定錯誤（鏈不符、缺 authorization、混了不同 Vault），不重試 |
| 2 | 用法錯誤 |
| 3 | 超過等待時間仍有憑證沒有最終結果 |
| 4 | 連續 `--max-rpc-errors`（預設 5）輪都遇到 RPC 錯誤 |

風險：已回報的款項若在結算期限前始終無法上鏈（例如使用者鏈上餘額不足），Gateway 在期限後沖銷該筆鏈下收入，損失由供應商承擔。
Gateway 以圈存、Exit 挑戰與曝險上限降低這個情況，但不是鏈上保證。

### 7.5 領取收入、爭議與 Exit

- 出金：簽 `WithdrawRequest{account, amount, timestamp}`，`POST /v1/provider/{address}/withdraw` 取得 proof，再呼叫 `Vault.providerWithdraw`；或以 `relay: true` 由 Gateway 代送。
  Gateway 不可用時改用 `ExitManager.requestExit(amount)`，等待期滿後 `finalizeExit()`。
- 爭議：使用者在結算上鏈後的爭議窗口內可對該筆結算開爭議；供應商須在證據期內呼叫 `Dispute.submitEvidence`，否則任何人可觸發全額退款。賠付來源、雙簽罰沒與解除質押條件見協議規格 §6。

### 7.6 代理端（`sdk/agent`）

`Agent` 是無頭代理：從鏈上 Registry 發現供應商 → 取得 402 付款條件 → 依預算政策決定圈存額度 → 餘額不足時自動補充（Gasless 入金、Zap、跨鏈）→ 簽發憑證並建立會話金鑰 → 帶憑證與 Voucher 呼叫 → 核對票根。
信任起點是代理自己的設定（Vault、Registry 位址）與自己的 RPC，不是 Gateway。支援自架、代管（擁有者在主控台簽名）與委託（委派金鑰）三種模式。`examples/agent-demo.js` 是示範。

### 7.7 `sdk/common`

| 檔案 | 內容 |
|---|---|
| `types.js` | x402 憑證的共用常數、標頭名稱與 EIP-712 型別（須與 `foundry/src/lib/X402Types.sol`、`src/core/eip712.js` 一致） |
| `credential.js` | 憑證離線驗證、鏈上核對（附署者、已結算、Exit、委託）、用量回報簽名、結算證據包，以及證據轉成鏈上結算項目（`toSettlementItem`） |
| `session.js` | `SessionKey`、`Voucher`、`Receipt` 的簽署與驗證（協議規格 §15） |
| `eip3009.js` | USDC EIP-3009 簽名（`ReceiveWithAuthorization`、`TransferWithAuthorization`） |
| `e2ee.js` | 最小端對端加密示範：X25519、HKDF-SHA256、AES-256-GCM（協議規格 §16；不屬於核心支付協議，合約與 Gateway 不依賴） |
| `txpool.js`、`txrunner.js` | 在途交易的重送、加價、放棄規則（純函式狀態機）與一輪執行 |
| `mandate.js`、`agentPolicy.js`、`jcs.js` | 支出委託的原因碼歸類、代理政策的格式與簽名、RFC 8785 序列化 |
| `providerProfile.js` | 供應商商家資料（`ProviderProfile`，協議規格 §6.5）：欄位驗證 `validateProviderProfile`、EIP-712 型別、`providerProfileDigest`、`verifyProviderProfile` |
| `redact.js` | 錯誤訊息中的網址遮蔽（RPC 網址可能帶金鑰） |

## 8. 開發與測試

```bash
npm ci                    # postinstall 會執行 prisma generate
npm test                  # abis:check + openapi:check + test:unit
npm run test:unit         # node --test test/unit/*.test.js
```

- `abis:check` 比對 `../foundry/out` 的編譯產物與已提交的 `src/chain/abis.generated.json`，因此需先在 `foundry/` 執行 `forge build`。
- 後端不手寫事件 ABI：修改合約後執行 `forge build`，再 `npm run abis:gen` 重新產生；產物涵蓋 Vault、Registry、Dispute、ExitManager、Solver、DepositRouter、SourceRouter。
  ABI 檔的 keccak256 會寫進部署 manifest（`abiVersion`），啟動時核對。
- 修改簽名格式、錯誤碼、API 時，同步 `src/core/eip712.js` 與 `X402Types.sol`、`docs/Gateway_interface.yaml`、前端的對應檔案，並重跑跨語言向量測試（`test/unit/eip712-vector.test.js`、`test/fixtures/*-vectors.json`）。

整合測試使用真實的 anvil、PostgreSQL 與 Redis，不 mock 鏈與資料庫：

```bash
npm run test:env:up       # docker compose：PostgreSQL（127.0.0.1:15432）與 Redis（127.0.0.1:16379），只綁本機
npm run test:int          # node --test --test-concurrency=1，逾時 600 秒
npm run test:env:down
```

- 需要 Docker，以及在 PATH 上的 `anvil` 與 `forge`（版本一致）。`test/integration/harness.js` 為每個測試檔建立自己的資料庫（由已套用全部 migration 的範本複製）、啟動自己的 anvil 並以 `foundry/script/Deploy.s.sol` 部署，
  Gateway 的服務、Indexer 與 workers 在測試行程內以真實程式執行；金鑰是 anvil 公開的預設測試金鑰。
- 測試檔涵蓋主流程、重送與並行、未知廣播、出金回收、Indexer 缺口與重組、爭議與雙簽、Exit、供應商離線結算、風控、跨鏈（含多來源鏈）、Gasless、Zap、x402 `exact`、支出委託與代理閉環。
- `node test/integration/dev-stack.js` 啟動完整本機環境（anvil、合約、API、Indexer、workers 與示範資料），並提供本機控制端點（`127.0.0.1:3999`）製造狀態，供前端串接與手動驗收；`DEV_STACK_CROSSCHAIN=1` 另起來源鏈與模擬的 Circle 證明服務。

測試網驗收（`test/testnet/t01`～`t07`、`soak.js`）與 `scripts/testnet/*` 會**送出真實的測試網交易**，只允許 Base Sepolia（部分另用 Ethereum Sepolia、Arbitrum Sepolia），需要 `foundry/.env` 的金鑰與 RPC、`Backend/.env.testnet-keys`（被 git 忽略）；
一般開發與 CI 不需要執行。CI（`.github/workflows/ci.yml`）執行合約的 build、測試與 storage layout 檢查，後端的 `npm test` 與整合測試（Linux 與 Windows），以及前端的測試與 build；`agent-service` 的測試不在 CI 中。

### 部署資訊來源

`src/core/config.js` 在載入時讀取 manifest（路徑以環境變數給定，檔案由 foundry 部署腳本產生，放在 `foundry/deployments/`）：

| 變數 | 內容 |
|---|---|
| `DEPLOYMENT_MANIFEST` | 核心合約（Vault、Registry、Dispute、ExitManager、USDC）、`chainId`、部署區塊、`protocolVersion`（必須為 `v3`）、`abiVersion` |
| `CROSSCHAIN_MANIFEST` | Solver、CCTP 的 MessageTransmitter 與 TokenMessenger、本鏈 domain、來源鏈清單；需與核心 manifest 一致 |
| `DEPOSIT_ROUTER_MANIFEST`、各來源鏈的 `*_ROUTER_MANIFEST` | DepositRouter 與 SourceRouter；其 Vault、USDC、`chainId` 必須屬於同一個部署，否則拒絕啟動 |

目前的測試網（Base Sepolia，`chainId` 84532）部署在 `foundry/deployments/`：`84532.json`（核心合約）、`84532.crosschain.json`（Solver 與 CCTP）、`84532.deposit-router.json`（DepositRouter 與 Uniswap 位址）、
`11155111.source-router.json` 與 `421614.source-router.json`（Ethereum Sepolia 與 Arbitrum Sepolia 的 SourceRouter）。`.env.example` 的 `DEPLOYMENT_MANIFEST` 預設指向 `84532.json`；位址與部署區塊以這些檔案為準，舊部署封存在 `archive/`。

`src/core/deployment.js` 確保資料庫帳本與目前部署對應。測試網部署腳本（`scripts/testnet/deploy.js`、`deploy-solver.js`、`deploy-routers.js`、`fund.js`、`preflight.js`、`setup-env.js`）
透過 foundry 部署並寫出 manifest 與 `.env`；`deploy.js --force` 重新部署前會把舊 manifest 搬到 `deployments/archive/`，重新部署後必須換新的資料庫。

## 9. 腳本與營運

| 腳本 | 用途 |
|---|---|
| `scripts/provider-verify.js`、`provider-settle.js` | 供應商離線驗證憑證與自行結算（第 7 節） |
| `scripts/revoke-mandate.js` | 擁有者撤銷支出委託的退路：產生要簽的 typed data（`--print-typed-data`），或憑簽名由任何代送者呼叫 `Vault.revokeMandateFor`；不需要 Gateway 或擁有者的 gas |
| `scripts/dead-letters.js` | Indexer 死信 `list`、`retry <id>`、`retry-all`；沒有略過指令（鏈上事件代表真實的資金變動）；無法解碼代表合約與 ABI 不符，更新 ABI 後再重試 |
| `scripts/rebuild-redis.js` | 由 PostgreSQL 重建 Redis 帳戶快照（第 3.2 節） |
| `scripts/migrate-v3.js` | v2 到 v3 的資料遷移（第 3.1 節） |
| `scripts/gen-abis.js`、`check-openapi.js` | ABI 產生與檢查、OpenAPI 路由比對（第 8 節） |

營運重點：

- 一般啟動順序為 `db:migrate:deploy`，再啟動 Indexer、API、workers。三種行程啟動時都會核對資料庫帳本與目前部署相符（`assertLedgerMatchesDeployment`）。
- 觀察入口：`GET /v1/health`（無驗證）、`GET /v1/admin/metrics`（待結算數量與金額、在途交易、死信、負餘額帳戶、衝突憑證、Outbox 落後秒數、最近一次對帳）。
  `level: "alert"` 的日誌事件會另外 POST 到 `ALERT_WEBHOOK_URL`（有設定時；同一類節流）。日誌為單行 JSON，並遮蔽網址。
- `ReconciliationHold` 與 Indexer 死信都會停止受影響帳戶的簽發與出金：先查明原因（死信用 `dead-letters.js`，對帳差異不會自動調整帳本），不要繞過。
- 在 Windows 主機上以常駐服務執行測試網 Gateway（PostgreSQL、Redis 相容服務、Indexer、API、workers、示範供應商、前端、Tunnel）的安裝、備份與遷移，見 [ops/windows/README.md](../ops/windows/README.md)。

信任假設與限制：Gateway 金鑰目前由環境變數提供；三把核心金鑰洩漏的後果與應變見 `src/signer/index.js` 檔頭；
測試網的合約沒有 timelock（`GET /v1/meta` 的 `governance.timelock` 為 `false`）；只支援 EOA 簽名與部署鏈的 USDC。
