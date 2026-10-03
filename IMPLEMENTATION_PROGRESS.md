# 實作進度（本機單鏈 USDC MVP）

本檔是長任務的續接與證據紀錄。恢復 session 時先讀本檔，再核對 `git status`／`git diff`。
逐任務的勾選與未完成原因見 [TODO.md](TODO.md) §13。

## 基準

- 期間：2026-10-03～2026-10-04。分支 `FP`，HEAD `34c1997`；本輪所有變更都未提交、未 push。
- 開始時既有的未提交變更：`M AGENTS.md`、`?? TODO.md`（使用者的規範與任務清單）。`AGENTS.md` 本輪未修改；`TODO.md` 只勾選與附加 §13。
- 授權：本機實作、測試、migration、部署腳本、設定與文件；本機 Docker 隔離測試環境。不 push、不 merge、不做公開網路部署或交易。
- 工具：node 22.12.0、forge／anvil 1.7.1、Docker 29.8.1、Compose v5.5.1、Prisma 7.8。

## 測試環境

| 項目 | 值 |
|------|----|
| Compose project | `x402-mvp-test`（`Backend/docker-compose.test.yml`） |
| PostgreSQL | `postgres:16.6-alpine`，127.0.0.1:55432，DB／使用者 `x402_test`（本機測試專用帳密寫在 compose），healthcheck `pg_isready` |
| Redis | `redis:7.4-alpine`（AOF 開啟），127.0.0.1:56379，healthcheck `redis-cli ping` |
| anvil | 由測試 harness 啟動（每個測試檔一個行程、隨機埠、`--slots-in-an-epoch 1` 使 `safe` 標籤可用） |
| 啟動 | `cd Backend && npm run test:env:up` |
| 停止 | `npm run test:env:down`（保留 volume）；連 volume 一起清除：`docker compose -p x402-mvp-test -f docker-compose.test.yml down -v` |

本任務只建立上述兩個容器、兩個 volume 與一個 network；開始時本機沒有其他容器。
每個測試檔由範本資料庫（`x402_it_tpl_<migration 指紋>`）複製出自己的資料庫 `x402_it_*`，結束時刪除；
harness 只會刪除自己建立、名稱符合 `x402_it_*` 的資料庫。目前容器內留有 `x402_test` 與一個範本資料庫。

## 里程碑

| # | 里程碑 | 狀態 |
|---|--------|------|
| M0 | 規格整合（TASK-PLAN-01） | 完成：`Backend/docs/Protocol_Spec_v3.md` |
| M1 | 合約 v3 | 本機已驗證：`forge test` 182 通過 |
| M2 | Schema、migration、PG 權威帳本 | 本機已驗證 |
| M3 | 後端服務、Indexer、workers、腳本 | 本機已驗證 |
| M4 | E1～E12 | E1～E11 本機通過；E12（前端）部分：需錢包登入的項目未驗收 |
| M5 | 前端 A1～A7 | 程式完成；資料面與未登入畫面已對真實後端驗證；登入相關未驗收 |
| M6 | 獨立審查、文件、TODO | 完成（審查發現已修正並補回歸測試） |

公開測試網（Base Sepolia）與主網：**未執行任何部署或交易**，相關驗收全部未完成。

## 主要變更

### 合約（`foundry/`）
- `Vault.sol`：逐筆三方簽名結算 `postSettlement`（階段一需 Gateway 結算附署；任何人可代送；不受 pause）、`SettlementRecord`、附署者集合、
  `depositFor`／`depositToTreasury`、爭議保留額、保證金（由付款人錢包轉入）、手續費上限。移除批次結算、多幣與 `ROLE_SETTLEMENT`。
- `Dispute.sol`：綁定鏈上結算紀錄、72 小時窗口、保證金、`resolveByTimeout`、裁決一致性、`slashEquivocation`（以憑證＋簽署者為鍵）。
- `Registry.sol`：`compensate`、罰沒進國庫、解質押需過最後結算的爭議窗口、質押不足自動下架。
- `ExitManager.sol`：申報額不得超過可用餘額；挑戰需未結算且在結算期限內；領取額＝min(claimable, 可用餘額 − 已挑戰總額)；已結算項目略過。
- `script/Deploy.s.sol`、`storage-layout/` 快照與 `scripts/check-storage-layout.js`、`foundry.toml`（`extra_output = ["storageLayout"]`）。
- 測試：`Settlement.t.sol`（新）、`Vault`／`Dispute`／`Registry`／`ExitManager`／`VaultInvariant`／`X402TypesVector` 改寫。

### 後端（`Backend/`）
- Prisma：`0000_baseline`（v2）、`0001_check_constraints`、`0002_v3_ledger`；`prisma.config.ts` 改為 Prisma 7 格式。
- `core/`：`ledger.js`（PG 權威帳本，唯一 `opKey`）、`eip712.js`、`credential.js`、`clock.js`、`deployment.js`、`config.js`、`errors.js`。
- `api/`：`issuanceService`、`settlementService`、`withdrawService`、`guards`、`routes`、`middlewares`、`server`。
- `indexer/`：`index.js`（finality 掃描、重組撤銷、死信）、`handlers.js`、`status.js`。
- `workers/`：`outboxWorker`、`expiryCron`、`reclaimCron`、`settlementPoster`、`exitChallenger`、`reconciliation`、`loop`。
- `redis/`：只剩帳戶投影與限流。`core/macaroon.js`、`redis/services/*`、`redis/recovery.js` 已移除。
- `scripts/`：`gen-abis`、`check-openapi`、`provider-verify`、`provider-settle`、`rebuild-redis`、`dead-letters`、`migrate-v3`。
- `test/`：`unit/`（2 檔）、`integration/`（harness、13 個測試檔、`dev-stack.js`、`schema-paths.check.js`）。舊的 v2 測試（4 檔）已刪除。
- 文件：`Protocol_Spec_v3.md`、`Gateway_interface.yaml`（v3）、`Redis_key_struct.txt`（v3）、`Runbook_v3_Cutover.md`、`Provider_Guide_v3.md`、
  `API_v3_Frontend_Contract.md`；`X402_Interface_Design.md` 加上 v3 狀態說明；`.env.example`。

### 前端（`frontend/`，由子代理實作）
- React Query、Privy 橋接、API client 與回應驗證、環境判定、三個頁面的真實資料元件與狀態提示；移除 mock 供應商資料。
- 本輪另加 `libs/__tests__/gateway.integration.mjs` 與 `npm run test:gateway`；`docs/INTEGRATION_STATUS.md` §7。

### 其他
- `.claude/launch.json`：瀏覽器預覽用的啟動設定（以環境變數覆寫 API 位址與 chainId 啟動 `next dev`）。可刪除。

## 實作決策備忘

- 鏈上事件的 `opKey` 與 `ProcessedEvent` 唯一鍵都含 blockHash；重組後同一交易落在新區塊是另一個事件。
- 資金效果只由 Vault 事件產生；Registry／Dispute／ExitManager 事件只鏡像。質押補償以 `Deposit(beneficiary)` 入帳。
- 「期限已過」一律以 finality 區塊時間判定，並在同一區塊查詢鏈上狀態；RPC 未知時不動作。
- 一個資料庫只對應一個 Vault 部署；v2→v3 不搬移餘額，舊憑證標記 `LEGACY` 且 v3 不處理。
- 餘額讀取端點先讀 Redis 投影（延遲約一個 Outbox 輪詢週期），未命中讀 PG。資金判斷只讀 PG。
- 結算批次預設 50 筆（實測每筆約 78k gas）。

## 測試證據（最終程式）

| 命令（目錄） | 結果 |
|------|------|
| `forge test`（`foundry/`） | 12 suites，182 通過，0 失敗（含 4 項 invariant） |
| `node scripts/check-storage-layout.js`（`foundry/`） | 四個合約與快照一致（ExitManager 附加 `_challengedTotal` 後已更新快照） |
| `npm test`（`Backend/`） | ABI 與編譯產物一致；路由與 OpenAPI 一致（30 個端點）；單元測試 17／17 |
| `npm run test:int`（`Backend/`；真實 anvil＋PG＋Redis） | 見下方「最終整合測試」 |
| `node test/integration/schema-paths.check.js`（`Backend/`） | 空庫建置與 v2 升級兩條路徑的 schema 相同（747 行） |
| `npm run build`（`frontend/`） | 通過，14 個靜態頁面 |
| `npm test`（`frontend/`） | 78／78（純函式） |
| `npm run test:gateway`（`frontend/`；對 `dev-stack.js` 的真實 Gateway） | 11／11 |
| 瀏覽器（`next dev`＋dev-stack） | `/providers`、`/dashboard`、`/provider-dashboard` 在同步、Indexer 停止、事件缺口、Gateway 停機四種狀態下的畫面符合預期（未登入） |

### 最終整合測試

`cd Backend && npm run test:int`：13 個測試檔、59 個測試。**結果：59／59 通過，0 失敗，209 秒（2026-10-04，最終程式）。**

| 檔案 | 測試數 | 涵蓋 |
|------|--------|------|
| `e01-happy-path` | 2 | 註冊→入金→簽發→供應商離線驗證→回報→上鏈→查詢→出金；1% 費率；三方一致 |
| `e02-zero-expiry-boundaries` | 4 | 0 元不上鏈；無回報保留至 E+4h 單次釋放；回報期限與上限邊界；D22 沖銷 |
| `e03-idempotency-concurrency` | 7 | 重複 ID、並行簽發／回報、簽發中途失敗回滾、Outbox 重放、兩個 worker 行程 |
| `e04-unknown-broadcast` | 4 | 廣播回應遺失、請求未送達、同 nonce 替換、判定時 RPC 中斷 |
| `e05-withdraw-reclaim` | 5 | proof 重送、逆序使用、回收一次、RPC 未知不回收、並行 nonce |
| `e06-indexer-gaps-scale` | 3 | 無 User 列的 Provider Exit、毒化事件死信與重放、120 筆多批次 |
| `e07-redis-loss-pg-restore` | 4 | Redis 遺失／重建／不可用；`pg_dump`→`pg_restore` 後自斷點重放 |
| `e08-reorg-finality` | 4 | 入金／結算／爭議退款重組撤銷與重放；`safe` 不可用不降級 |
| `e09-disputes-equivocation` | 8 | 爭議限制、質押補足、仲裁逾時、駁回、雙簽罰沒、曝險上限、兩項審查回歸 |
| `e10-exit` | 3 | Exit 與未上鏈債務、pause、600 筆挑戰 |
| `e11-provider-offline-settle` | 5 | Gateway 停機後以獨立腳本驗證與自行送鏈；階段一／二／逾期 |
| `rel01-migration` | 4 | v2 資料庫盤點、`migrate resolve`＋`deploy`、資料遷移、v3 在新部署啟動 |
| `rev01-hardening` | 6 | 無效 UTF-8 事件、Indexer 停滯停簽、限流、輸入驗證、帳本／部署核對、啟動核對 |

## 獨立審查（唯讀子代理）與處理

| # | 發現 | 處理 | 回歸測試 |
|---|------|------|---------|
| 1 | 爭議保證金自 Vault 餘額扣除、保留額阻擋結算：可抽走已圈存資金的擔保，損失由供應商承擔 | 保證金改由錢包 `transferFrom`；結算以帳戶餘額判斷、不扣保留額；出金的鏈上檢查扣除全部鏈下保留 | `Dispute.t.sol::test_bond_paidFromWallet_vaultBalanceUntouched`；e09 兩項回歸 |
| 2 | `requestExit` 金額無上限使挑戰扣減失效 | 申報額不得超過可用餘額；領取額自當下餘額扣除已挑戰總額 | `ExitManager.t.sol` 兩項；e10 |
| 3 | 無效 UTF-8 的註冊事件可使 Indexer 停住；停滯時仍簽發 | 逐欄容錯解碼、移除 NUL；處理例外不穿出；Indexer 停滯或最近一輪失敗時停止簽發與出金 | rev01 |
| 4 | `slashEquivocation` 的罰沒旗標可被無關供應商佔用 | 以（憑證、簽署者）為鍵 | `Dispute.t.sol::test_D14_unrelatedSignerCannotBurnPunishment` |
| 5 | 帳本沒有依部署區隔 | 啟動時核對，資料庫屬於另一部署即拒絕啟動 | rev01 |
| 6 | 限流鍵可藉更換地址繞過 | 帶地址的請求同時受來源 IP 總量上限限制 | rev01 |
| 7 | 挑戰批次中一筆已結算即整批 revert | 合約略過已結算項目 | `ExitManager.t.sol::test_F19_challenge_skipsAlreadySettled` |
| 8 | 數種輸入回 500 | 入口驗證範圍與格式 | rev01 |
| 9a | `AuthQuery` 規格與實作型別不同 | 更新規格（`string macaroonId`） | — |
| 9b | 重組後再出現的死信重試時沿用舊世代 | 死信保存當次世代 | **沒有回歸測試**（情境難以在本機重現；僅由程式檢視確認） |

回歸測試都是修正後才寫的；沒有保存「修正前失敗」的執行紀錄（第 1、2 項的攻擊情境在測試註解中說明修正前的結果）。
審查未涵蓋：`schema.prisma` 本身、`abis.js`、`server.js`、`loop.js`、Redis client、前端、foundry 測試、OpenZeppelin 版本與 gas 上限。
審查後的修正本身沒有再經過第二輪獨立審查。

## 整合測試期間自行發現並修正的缺陷

- `ledger.revertOp` 未還原 `totalEarned` → `LedgerOp.earned` 保存並反向套用。
- `SettlementTx (chainId, from, nonce)` 全域唯一使重組後同一 nonce 無法再用 → 只對在途交易唯一的部分索引。
- 對帳無法修復「同版本但內容不符」的 Redis 快照 → `projection.repairSnapshot`。
- `lockNonce` 超出 PG BIGINT → 取 62 位元。
- 供應商存在性檢查未限定本鏈 → 舊部署遺留的 Provider 列不能用於簽發。

## 已知限制與未驗證項目

1. 公開測試網未執行：Base Sepolia 的 `safe` 標籤、真實 USDC、gas 成本與批次大小、長時間運轉、Privy 允許來源。
2. 前端：錢包／Email 登入、帳戶與網路切換、登入後的卡片畫面未驗收（需要使用者操作真實錢包）。`frontend/.env` 需補 `/v1` 與 `NEXT_PUBLIC_CHAIN_ID`。
3. Exit 的保守性：被挑戰的圈存上限在領取時一律保留，即使該憑證之後已過期或以較低金額結算；差額留在帳戶餘額，可再次出金或 Exit。
4. 爭議保證金需要使用者先對 Vault `approve` USDC；退還或沒收的保證金記入 Vault 餘額而不是錢包。
5. PostgreSQL 由備份還原時，備份後簽發且尚未上鏈的憑證會遺失；供應商仍可憑證據上鏈，使用者帳戶可能出現負餘額待人工處理（`Runbook_v3_Cutover.md` §4.2）。
6. 沒有專門測試的路徑：兩個結算代送行程同時執行、供應商與 Gateway 同時代送同一筆、附署者輪替後各合約的一致性、
   1,200 筆以上積壓、到期與回報在同一張憑證上的競態、審查 9b。
7. 告警只有結構化日誌（`level: "alert"`），未接到實際接收端。主網子項（timelock、KMS、HA）未做。
8. x402：自訂的 `batch-settlement` 綁定；未對照現行正式規格版本、未綁定 resource。
9. 測試過程中曾執行一次 `taskkill /F /IM anvil.exe`（範圍過大的指令）。執行前的行程清單只有本任務的一個 anvil（且已依 PID 結束），該指令的輸出被我隱藏、沒有另外確認；之後一律只依 PID 結束。

## 續接

- 沒有進行中的背景行程；測試容器仍在執行（`npm run test:env:down` 可停止）。
- 待使用者決定：是否提交本輪變更；是否進行 Base Sepolia 部署；前端登入驗收。
