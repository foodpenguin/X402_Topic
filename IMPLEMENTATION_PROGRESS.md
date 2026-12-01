# 實作進度（本機單鏈 USDC MVP；第二階段：Base Sepolia 與跨鏈入金）

本檔是長任務的續接與證據紀錄。恢復 session 時先讀本檔，再核對 `git status`／`git diff`。
逐任務的勾選與未完成原因見 [TODO.md](TODO.md) §13（第一階段）與 §14（第二階段）。
**第二階段（測試網部署、跨鏈入金、入金頁）的紀錄在本檔後半**；前半各節是第一階段當時的紀錄，保留原文。

## 基準

- 期間：2026-10-03～2026-10-04。分支 `FP`，HEAD `34c1997`；本輪所有變更都未提交、未 push。
- 開始時既有的未提交變更：`M AGENTS.md`、`?? TODO.md`（使用者的規範與任務清單）。`AGENTS.md` 本輪未修改；`TODO.md` 只勾選與附加 §13。
- 授權：本機實作、測試、migration、部署腳本、設定與文件；本機 Docker 隔離測試環境。不 push、不 merge、不做公開網路部署或交易。
- 工具：node 22.12.0、forge／anvil 1.7.1、Docker 29.8.1、Compose v5.5.1、Prisma 7.8。

## 測試環境

| 項目 | 值 |
|------|----|
| Compose project | `x402-mvp-test`（`Backend/docker-compose.test.yml`） |
| PostgreSQL | `postgres:16.6-alpine`，127.0.0.1:15432，DB／使用者 `x402_test`（本機測試專用帳密寫在 compose），healthcheck `pg_isready` |
| Redis | `redis:7.4-alpine`（AOF 開啟），127.0.0.1:16379，healthcheck `redis-cli ping` |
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

公開測試網（Base Sepolia）與主網：第一階段**未執行任何部署或交易**。測試網的部署與驗收在第二階段進行，見本檔後半。主網未執行。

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

---

# 第二階段：Base Sepolia 核心驗收與跨鏈入金（2026-10-04）

本節是第二階段（核准的計畫：Base Sepolia 核心驗收、跨鏈入金與 Solver 墊付、入金頁）的續接與證據紀錄。
逐任務狀態見 [TODO.md](TODO.md) §14。上方各節是第一階段（本機 MVP）的紀錄，保留原文。

## 基準與授權

- 分支 `FP`，基準 `af0faf2`（PR #13、#14 已合併）。本階段所有變更都未提交、未 push（等使用者指示）。
- 使用者決定：USDC 用 Base Sepolia 的 `0x036CbD53842c5426634e7929541eC2318f3dCF7e`；先測核心再做跨鏈；來源鏈先做 Ethereum Sepolia；
  Solver 必做、採官方白名單；要有前端頁面；授權我在 Base Sepolia（84532）與 Ethereum Sepolia（11155111）部署與送交易；舊的 v2 `Backend/.env` 可覆寫；Gas 代付這一期不做。
- 界線：主網 RPC 不使用；不讀出、不輸出、不提交私鑰與完整 RPC 網址；Vault 與核心合約邏輯不動（例外見下一段，經使用者同意）。
- 金鑰：`foundry/.env` 的三把（owner 兼部署者、出金簽署、附署）＋ `Backend/.env.testnet-keys` 內本機產生的五把一次性金鑰（結算送出者、Solver、兩個使用者、供應商）。兩個檔案都被 git 忽略。

## 部署前的第二輪審查與 Exit 規則修正

部署前對三項後來才改的合約規則做唯讀審查。結論與處理：

- **Exit 領取額過度扣減**（使用者選擇「先改再部署」）：挑戰原本可指向在領取前就會結清的圈存。改為只有 `settleDeadline ≥ claimableAt` 的圈存可挑戰，
  已上鏈結算者略過。`ExitManager.sol`（新錯誤 `Exit__DebtResolvesBeforeClaim`）、`exitChallenger.js`、`e10-exit.test.js`、規格 Exit 段落同步更新。
- **爭議保留額可經預先附署的自我圈存移出**：記為殘餘風險（規格 §6），合約不改。

## 測試網部署

| 項目 | 值 |
|------|----|
| 核心合約（Base Sepolia，部署區塊 47659833） | Vault `0x91d08EDafCA09bE0a970eFa2de3F3BED71cf6500`、Registry `0xf03B914CbF8f31b71e8f7d94B32a076734f18060`、Dispute `0x4ca4e412078858AA0f63EC104A87B226e53e0e5d`、ExitManager `0x8E548F8c7d520E4ea161baC70ee709FC27671FD9` |
| 參數 | 最低質押 10 USDC、證據期 1 天、挑戰期 12 小時、結算費 0；`ROLE_CROSS_CHAIN` 與 `ROLE_PAYMENT_GATEWAY` 皆為零地址 |
| Solver（Base Sepolia，部署區塊 47661431） | `0x3e67910607f5c5318565C5f3359e2d5a9A0d30D3`（實作 `0x9B8093ECaAA6f32294B3c1F6d2D0Ac08138E8B44`）；平台費 10 bps、價差 20 bps；來源 domain 0（Ethereum Sepolia） |
| Circle CCTP V2 | TokenMessengerV2 `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA`、MessageTransmitterV2 `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275`（兩條測試網相同；部署前以鏈上讀取核對 domain 與互為對端） |
| owner | `0x111cF245355BDe9633C530f701B6B64D71a22BCA`（單一 EOA，無 timelock，D17） |
| manifest 與廣播紀錄 | `foundry/deployments/84532.json`、`84532.crosschain.json`；`foundry/broadcast/*/84532/`（已掃描，不含金鑰或 RPC 網址） |
| Gateway 資料 | 本機測試 PG 容器內的資料庫 `x402_base_sepolia`、Redis DB 15。Gateway 行程只在執行驗收腳本時存在 |

Solver 合約部署後，`Solver.sol` 只再改過註解（治理權限的說明更精確），邏輯與已部署的版本相同；註解變更會改變 bytecode 的 metadata 雜湊，
要在區塊瀏覽器驗證原始碼需使用部署當時的檔案，或重新部署（D21：測試網變更採重新部署）。

預檢結果：Base Sepolia 的 RPC 支援 `safe`，落後 head 約 10～250 個區塊（數十秒到 8 分鐘，隨 L1 批次跳動）；`eth_getLogs` 一次 10000 個區塊可用。

## 測試網驗收

腳本在 `Backend/test/testnet/`，證據在 `Backend/test/testnet/evidence/`（只含公開資料）。Gateway（API、Indexer、workers）在本機行程內執行，
連到真實的測試網 RPC（經故障注入代理）；資料庫與 Redis 是本機測試容器。

### T01 核心（`t01-core.js`，通過）

涵蓋 E1（註冊、入金、簽發、離線驗證憑證、回報、上鏈、出金）、E2（0 元）、E3（重送冪等、並行簽發不超過餘額）、
E4（廣播回應遺失後以收據結案、只扣款一次）、E6（死信可見、修復後只入帳一次）、E7（Redis 清空後由 PG 重建）、E8（`safe` 不可用時不前進、不降級）；最後三方對帳無差異。

實測：結算 8 筆共 738,915 gas（每筆約 92k；50 筆約 4.6M）；供應商註冊 334,991；入金 67,822～121,922；出金約 108,500。

過程中的兩次重跑都不是系統缺陷：一次是測試在供應商註冊達到 `safe` 前就檢查簽發被擋的原因（改為入帳後再測 E8）；一次是公開 RPC 的節點讀取落後
（剛確認的交易，另一個節點估算 gas 時還看不到）——測試改為等 2 個確認並在估算失敗時重試。

### T02 跨鏈（`t02-crosschain.js`，通過；Ethereum Sepolia → Base Sepolia，Circle 的真實合約與 sandbox 證明服務）

| 情境 | 結果 | 交易 |
|------|------|------|
| A　Solver 墊付（5 USDC，標準 finality） | 開始操作後 89 秒（含 approve 與燒毀各等 2 個確認）Vault 入帳 4.985；約 10 分鐘後 Gateway 帳本反映；約 17.6 分鐘後 Circle 出證明、Solver 收到 5.000000（淨賺價差 0.01） | 燒毀 `0x6dc78b49…a4d9`、墊付 `0x645fec49…ea1b`、報銷 `0x1c4fa531…3a6c` |
| B　Circle 快速轉帳（3 USDC，不墊付） | Circle 收 0.0003；Gateway 的轉送者送出 `settle`，入帳 2.9967 | 燒毀 `0xaa0c116d…7798`、`settle` `0x653e1225…59b1` |
| C　轉送者停止（2 USDC） | 證明數秒內可取得；使用者以自己的錢包送出 `settle`（279,402 gas），入帳 1.9978；Gateway 恢復後依鏡像結案，送出者金鑰沒有送任何交易 | 燒毀 `0xfd020a76…9ecb`、`settle` `0xeefb9254…d7b2` |

結束時：Solver 合約持有的 USDC 等於流動性總和、沒有帳外餘額；Vault 的 `ROLE_CROSS_CHAIN` 為零地址；三方對帳無差異（區塊 47662259）。

第一輪在 B 之後停下：鏈上已入帳，但測試在 `settle` 確認後立刻讀到另一個節點的舊餘額。測試改為可續跑（`.state/t02.json`）並以輪詢讀取鏈上餘額；
A、B 兩筆燒毀沿用第一輪的交易，沒有重送。

A、B 兩則 Circle 的真實訊息已收為測試向量（`Backend/test/fixtures/cctp-v2-messages.json`），後端與 Solidity 的解析測試都以它驗證。

### T03 需要真實等待的情境（`t03-timed.js start`／`check`）

五個情境全部通過，最後的三方對帳無差異（2026-10-05 10:16 UTC，區塊 47713515）。起點建立於 2026-10-04 09:15 UTC；start 與各次 check 之間沒有任何 Gateway 行程在執行。

| 情境 | 到期（UTC） | 狀態 |
|------|-------------|------|
| S1　出金 proof 逾期未使用 → 回收（E5） | 10-04 09:20 | **已驗證**：finality 區塊 47669096 時回收，鏈上 nonce 未使用，逾期的 proof 在鏈上無法執行 |
| M1　供應商在寬限期後憑收到的憑證自行送鏈（E11 階段二） | 10-04 11:17，須在 13:16 前執行 | **已驗證**（11:23）：start 之後沒有任何 Gateway 行程；供應商以 `provider-settle.js`（只有 RPC 與自己的私鑰）送出，交易 `0xd53d93b5…99fe`，鏈上入帳 0.4 USDC；Gateway 恢復後 Indexer 依鏈上事實將該憑證記為 POSTED |
| M2　從未回報的圈存在結算期限後釋放（E2） | 10-04 13:17 | **已驗證**（15:09）：憑證轉為 EXPIRED，1 USDC 由圈存回到可用餘額；鏈上沒有該憑證的結算紀錄 |
| L1　Exit：挑戰期後 `finalizeExit`（E10） | 10-04 22:16 | **已驗證**（10-05 02:11）：`requestExit` 後 13 小時內沒有任何 Gateway 行程；使用者自行送出 `finalizeExit`，交易 `0x9f8245cd…b598`，錢包收到 9.1945 USDC（全額，沒有被挑戰的金額）；Gateway 恢復後鏡像為 FINALIZED |
| L2　爭議：供應商未回應 → 自動結案全額退款（E9） | 10-05 09:16 | **已驗證**（10-05 10:13）：證據期內供應商沒有回應；由沒有任何特權的帳戶送出 `autoResolve`，交易 `0x4b15646b…21e4`；使用者的 Vault 餘額增加 0.6 USDC（全額退款 0.5 加退還的保證金 0.1）；鏡像為 AUTO_RESOLVED |

M1 若在 13:16 之後才檢查會錯過自行送鏈的期限（屆時該圈存依 M2 的規則釋放），腳本會如實記為 missed。

## 第二階段的主要變更

### 合約（`foundry/`）

- `src/Solver.sol`、`src/interface/ISolver.sol` 重寫；新增 `src/lib/CctpMessageV2.sol`、`src/interface/ICctpV2.sol`。
  移除 `CrossChainSettlement.sol`、其介面與測試。Vault 不變。
- `script/DeploySolver.s.sol`（對既有 Vault 部署 Solver；本機鏈另部署模擬的 Circle 合約）；`test/mocks/`；`test/helpers/SolverFixture.sol`。
- `ExitManager.sol` 的挑戰規則（見上）。storage layout 快照新增 Solver。

### 後端（`Backend/`）

- `src/crosschain/`（`cctp.js`、`index.js`、`service.js`）；workers `cctpWatcher`、`solverBot`、`cctpRelayer`；Indexer 的 Solver 鏡像處理器。
- migration `0003_crosschain`（`CrossChainDeposit`、`CrossChainCursor`、`SolverEvent`）、`0004_crosschain_finality`。
  與計畫的差異：沒有沿用舊的 `Solver`／`SolverIntent` 資料表（非空外鍵、整數 nonce、唯一的 intentId 都與新設計不合），舊表保留為歷史資料。
- API：`/crosschain/config`、`/quote`、`/deposits`（POST、GET）、`/user/{address}/crosschain/deposits`；`/meta.crosschain`。OpenAPI 同步。
- 設定：`CROSSCHAIN_*`、`CCTP_*`、`SOLVER_*`（`.env.example`）；`X402_ENV_FILE`（測試不受本機 `.env` 影響）。
- 測試網工具：`scripts/testnet/`、`test/testnet/`。

### 前端（`frontend/`）

- `/deposit` 入金頁與其函式庫、測試（`frontend/docs/INTEGRATION_STATUS.md` §8）。

## 跨鏈部分的獨立審查（唯讀子代理）與處理

結論：沒有 Critical 或 High。七項 Medium、數項 Low 與測試缺口：

| # | 發現 | 處理 |
|---|------|------|
| M1 | 目標鏈重組掉 `settle`／墊付交易後，列停在已完成而實際沒入帳 | 已修：最終性核對（`frontFinal`／`settleFinal`），以 Indexer 的鏡像為準，查不到時退回重做。回歸測試兩項（x01） |
| M2 | 快速轉帳的證明過期後持續用舊證明重試 | 已修：連續失敗時丟棄並請 Circle 重新出具、重試間隔遞增、第十次告警；前端優先向 Circle 取最新的證明。回歸測試（x01） |
| M3 | owner 可凍結在途款項，超出註解的說法 | 註解與規格修正為實際權限並列為已揭露的信任假設；補測試（停用 domain 後訊息不被消耗、重新啟用後完成）。把「接受新墊付」與「接受 settle」分開需要改合約，留待後續 |
| M4 | 實收金額的嚴格相等可能使訊息無法 settle | **不採納放寬**：不符代表合約對訊息版面的理解與 Circle 不一致，此時受益人的解析同樣不可信，維持 fail-closed（訊息不被消耗，可升級後再 settle）。理由寫入合約註解與規格；兩條路徑已用真實訊息驗證相等成立；補測試 |
| M5 | Solver 鏡像事件的死信會阻擋帳戶；費率為 0 時白名單 Solver 可主動觸發 | 已修：Solver 事件的死信不指名任何帳戶；鏡像金額超出欄位範圍時留空並告警。回歸測試（x01） |
| M6 | 前端送交易的位址全部來自 Gateway | 已修：固定 Circle 的 TokenMessenger／USDC／domain 並比對；送出前在目標鏈上核對 Solver 合約的參照。殘餘風險（仿冒但參照正確的合約）寫入規格 |
| M7 | 啟動核對沒有驗證來源鏈的 CCTP domain | 已修：讀來源鏈自己回報的 domain。回歸測試（x01） |
| L1 | 使用者不能拒絕墊付、沒有最低實收 | 記為限制（規格 §12.8）；需改 hookData 格式與合約 |
| L2 | 來源鏈重組後重新納入產生重複列 | 已修：沿用原本的列；前端把 `REORGED` 視為可恢復。回歸測試（x01） |
| L3 | 轉送者替任意金額代付 gas | 已修：最低代送金額（`CROSSCHAIN_RELAY_MIN_AMOUNT`） |
| L4 | bot 不處理的列被重組後永遠 pending | 已修：轉送者對久未取得證明的列檢查是否仍在主鏈 |
| L5 | 重複 salt 時 bot 的補記可能標錯 | 未修（只影響自行組交易且重複使用 salt 的人；前端每筆用隨機 salt）。記為限制 |
| L6 | 錢包加速或取消交易後沿用舊雜湊 | 已修：以實際上鏈的雜湊接續；被取消或取代時回報未完成 |
| L7 | 預設 2 個確認就墊付 | 維持（測試網）；風險由 Solver 承擔並受 `SOLVER_MAX_PENDING` 限制，主網前應提高 |
| L8 | 內部錯誤字串經公開端點回傳等 | 已修：API 不再回傳 `lastError`；其餘寫入文件 |
| 測試 | invariant 的白名單切換從未執行（`vm.prank` 被 view 呼叫消耗） | 已修，並加測試確認該動作會執行；其餘缺口補了合約測試 8 項、真實訊息向量、後端回歸 6 項 |

未補的測試缺口：前端送交易流程（切鏈、approve、燒毀、登記、自行入帳）沒有自動化測試，需以真實錢包驗收；同一交易內多筆相同燒毀的證明分配。

## 測試證據（第二階段最終程式）

| 命令 | 結果 |
|------|------|
| `cd foundry && forge test` | 235 通過（Solver 34、SolverSecurity 35、SolverInvariant 4、CctpMessageV2 5，其餘為核心合約） |
| `node foundry/scripts/check-storage-layout.js` | 五個合約與快照一致 |
| `cd Backend && npm test` | ABI 與編譯產物一致；路由與 OpenAPI 一致（35 個端點）；單元測試 22 |
| `cd Backend && npm run test:int` | 79 通過（第一階段 59＋跨鏈 x01 19、x02 1） |
| `cd frontend && npm run build`／`npm test` | 建置通過；90 通過 |
| `cd frontend && npm run test:gateway`（`DEV_STACK_CROSSCHAIN=1` 的 dev-stack） | 14 通過，1 項依設計略過 |
| `node Backend/test/testnet/t01-core.js`（Base Sepolia） | 通過 |
| `node Backend/test/testnet/t02-crosschain.js`（Ethereum Sepolia → Base Sepolia） | 通過 |
| `node Backend/test/testnet/t03-timed.js check` | 五個情境全部通過；最後三方對帳無差異 |

一次未重現的失敗：新增 migration 後第一次執行 x01 時，第 2、3 項各有一個計數斷言不符（期望 1，實際 0／2），當時沒有保留完整輸出。
之後同一份程式連續四次（含一次完整的 `test:int`）全部通過。原因未查明，不能排除與時序有關；再次出現時 `/tmp` 下的輸出會有該輪 worker 的回傳值可供判讀。

## 已知限制與未驗證項目（第二階段）

1. **前端的錢包流程未驗收**：我不能代為登入 Privy 或操作錢包。清單在 `frontend/docs/INTEGRATION_STATUS.md` §8.4。
2. **既有頁面的樣式**：dashboard、provider-dashboard、login 與導覽列的錢包按鈕使用樣式表已不再定義的類別，卡片與按鈕沒有底色與邊框。不是本階段造成，未處理。
3. **Gateway 帳本的延遲**：Base Sepolia 上 Vault 入帳後，帳本要等 `safe`（實測數十秒到 8 分鐘）。「一分鐘內 dashboard 餘額增加」不成立；入金頁分開顯示鏈上入帳與帳本同步。
4. **未在公開鏈驗證的情境**：鏈重組、仲裁逾時（7 天）、Exit 期間有未結清圈存而需要 Gateway 送出挑戰的情況；維持本機證據。T03 的五個情境已全部在測試網驗證。
5. 跨鏈的設計限制見規格 §12.8（Circle 為外部信任依賴、Solver 承擔來源鏈重組風險、owner 權限、沒有最低實收保護、`destinationCaller` 未設定的燒毀需 owner 處理）。
6. Gateway 行程沒有在測試網上長時間連續運轉過（只在驗收腳本執行期間存在）；告警仍只有結構化日誌。（2026-10-07 更新：已做 14 小時的連續運轉，見第三階段的「長時間運轉」；告警的部分不變。）
7. 測試網只有一個參考 Solver、流動性 25 USDC、單筆上限 10 USDC。

## 續接（第二階段）

- 沒有進行中的背景行程；測試容器仍在執行。測試網的驗收腳本全部跑完，沒有待到期的情境。
- 待使用者：以真實錢包驗收入金頁；是否提交與開 PR；既有頁面的樣式問題是否處理。
- 測試網資金（一次性帳戶）：Solver 的流動性 25.01 USDC 在 Solver 合約內；user2 的 Vault 餘額正在 Exit。

---

# 第三階段：Gasless、Zap、無頭代理與 Provider middleware、會話協議、E2EE 示範、評估實驗（2026-10-05）

分支 `phase3`（由 `FP` 的 `68402ce` 分出），全部未提交。計畫：補齊國科會計畫書的五個項目；前端介面不在範圍內。

## 主要變更

### 合約（`foundry/`）

- `Vault.sol`：`userWithdrawFor`／`providerWithdrawFor`（代送既有的 WithdrawProof；另驗證帳戶對 `WithdrawRequest` 的簽名，`RELAY_CONSENT_WINDOW` = 2 小時）。storage layout 不變。
- 新增 `RouterBase.sol`、`DepositRouter.sol`、`SourceRouter.sol`、`interface/IRouterDeps.sol`、`script/DeployRouters.s.sol`。
- 測試：`DepositRouter.t.sol`、`SourceRouter.t.sol`、`fork/RoutersFork.t.sol`、`GasBenchmark.t.sol`、`Vault.t.sol` 的代送出金；`MockUSDC` 實作 EIP-3009。

### 後端（`Backend/`）

- `src/gasless/`、`src/zap/`、worker `gaslessRelayer`；`withdrawService` 的 `relay`；`cctp.attachPayers`（經 Router 的燒毀的付款人）。
- migration `0005_gasless_relay`（`RelayRequest`、`CrossChainDeposit.payer`）、`0006_relay_finality`。
- 設定：`DEPOSIT_ROUTER_MANIFEST`、`SOURCE_ROUTER_MANIFEST`、`GASLESS_*`、`ZAP_*`、`RPC_BATCH_MAX_COUNT`（`.env.example`）。
- `sdk/`（common、provider、agent）、`examples/`、`experiments/`。`scripts/provider-verify.js`、`provider-settle.js` 改用 `sdk/`（CLI 行為不變）。
- 測試網工具：`scripts/testnet/deploy-routers.js`；`deploy.js --force` 會留存舊的 manifest；`setup-env.js` 依部署區塊決定資料庫名稱。

## 獨立審查（唯讀子代理）與處理

鏈上的 nonce 綁定、代送出金的款項去向、代送者不寫帳本、E2EE 的構造經審查確認無誤。指出並已修正的問題：

| 編號 | 問題 | 處理 |
|---|---|---|
| C1 | Uniswap 部分成交時，沒用掉的輸入會留在 Router（沒有人能取回），報價也不會標示 | 輸入必須被完全用掉，否則整筆失敗（`Router__PartialFill`） |
| B1 | 手續費付給送出交易的人：可被抄走交易的人搶走，Gateway 白付 gas | 手續費付給簽名指定的收款人（綁進 nonce） |
| C2 | 代送出金拿掉了「帳戶本人送出交易」這個同意；出金簽署金鑰外洩時可把任何帳戶的餘額推出 Vault | `*WithdrawFor` 另驗證帳戶對出金請求的簽名（2 小時內有效） |
| B2 | 廣播回應遺失且交易仍在途時，代送者每一輪都會再送一筆 | 先簽名並保存再廣播；之後只原樣重播，nonce 被別的交易用掉才重建 |
| B3 | 終態由不一致的讀取決定且不再檢查；一個確認就視為完成 | 以同一個區塊高度讀狀態；FAILED 前再確認鏈上未使用；CONFIRMED 之後在 finality 再核對，重組則退回重送；終態不會被覆寫 |
| B4、B5 | 佇列被未知狀態的請求卡住；排隊上限可被並行請求繞過；免費出金沒有全體上限 | 各種請求各取一批並輪轉；受理在帳戶層級串行化；新增全體每日上限與 gas 價格上限 |
| S1 | 供應商端在多行程或 store 遺失時，可能對同一張憑證簽出兩份不同金額的回報（可被罰沒） | store 改為比較後寫入、回報只保存一份；必須明確指定持久的 store |
| S2～S4 | 代理端以 Gateway 提供的位址、domain、型別組出要簽的授權與要送的交易 | 合約位址來自代理自己的設定與鏈上資料；型別與 nonce 的算法固定；補充金額與手續費受政策上限約束；Zap 交易由代理自己組 |
| S5～S8 | 已回報但 Gateway 沒送上鏈的憑證不會被自行結算；回應處理的邊界情況；綁定會話後仍可當持有者憑證；402 的價格可被轉送者改高 | 已回報的也納入自行結算；修正 writeHead 與逾時的處理；綁定後一律要求 Voucher；累計金額必須恰好增加這次的價格 |

沒有處理、列為已知限制的：手續費下限不隨 gas 價格調整；多個代送行程同時執行會多付 revert 的 gas；鏈上不驗證 Voucher。

## 測試網部署（重新部署，Base Sepolia deployBlock 47719129）

| 合約 | 位址 |
|---|---|
| Vault | `0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5` |
| Registry | `0x1dbd73643d4F0874F8Bca92c89e133583b0CB5F6` |
| Dispute | `0x5cE7d5D4d939096D96A6f7Cbc2AbE25d7fD3706D` |
| ExitManager | `0x36317f633D2c500c1cD0F2be7C3Cc3dD6c2916A3` |
| Solver | `0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23` |
| DepositRouter | `0x1a906F440041be6FeD7e388470cBe1A279B7a5Df` |
| SourceRouter（Ethereum Sepolia） | `0x1f256ae0941f9Ba3DBC22823034D745B7318Dec1` |

舊部署（Vault `0x91d08EDa…6500`）的收尾：Solver 提回流動性 25.01 USDC（`0x3ce9c889…d93b`）、user 出金 20.685（`0x8b95967c…2ed2`）、provider 出金 2.2（`0xe69aa417…5ef8`），最後對帳無差異。

## 測試網驗收（新部署）

| 腳本 | 結果 | 重點 |
|---|---|---|
| `t01-core.js` | 通過 | 核心流程；結算 3 張憑證 332,628 gas；最後對帳無差異 |
| `t02-crosschain.js` | 通過 | Solver 墊付 44 秒入帳、報銷 825 秒；快速轉帳 46 秒；使用者自行 settle 後 Gateway 只結案不重送 |
| `t04-gasless.js` | 通過 | 代送入金 8 秒確認；代送跨鏈燒毀 41 秒後 Vault 入帳；代送出金 9 秒確認；使用者帳戶在兩條鏈都沒有送出交易 |
| `t05-zap.js` | 通過 | 跨鏈 Zap 單筆交易 245,397 gas，43 秒後入帳；同鏈 Zap 單筆交易 212,536 gas |
| `t06-agent.js` | 通過 | 沒有 ETH 的代理帳戶：Gasless 入金、憑證、三次 E2EE 呼叫（轉送代理只看到密文）、結算上鏈、對帳無差異 |

| `t03-timed.js`（2026-10-06～07 重跑） | 通過 | 五個情境：出金 proof 到期回收；Gateway 不在線時供應商在寬限期後自行結算（`0x128f8b7c…2c41`）；未回報的圈存釋放；Exit 在挑戰期後完成（`0x027df250…d6d2`）；供應商未舉證的爭議自動結案（`0x9f7e5a8a…34e0`）。最後對帳無差異（區塊 47797843） |

證據：`Backend/test/testnet/evidence/`（前一個部署的 t03 證據保留在 `evidence/deploy-47659833/`）。

t03 這次重跑的調整（只改驗收腳本，不改產品程式）：

- 新增 `rearm-m1`：M1 的自行結算時段（簽發後約 2～4 小時）沒有人在場時，重新簽發一張憑證作為新的起點。這次第一張 M1 憑證錯過時段，
  改由第二張完成；第一張與 M2 一樣在結算期限後由到期流程釋放圈存（證據檔的 `superseded`）。
- 新增 `watch`：依各情境的到期時間自動執行 `check`。
- `X402_EXTERNAL_GATEWAY=1`：與常駐的 Gateway 並行時不自己推進 Indexer。L1、L2 是在長時間運轉期間由常駐的 Gateway 處理事件後驗證的。
- L2 的 `autoResolve` 改由與爭議無關的帳戶送出（原本用結算送出者的金鑰，會與常駐的 Gateway 搶 nonce）。

### 長時間運轉（`soak.js`，2026-10-06 16:27 UTC～10-07 10:17 UTC）

以真正的進入點啟動 API、Indexer、workers 與示範供應商，另一個行程持續產生少量真實的流量。完整的結果與觀察見[評估報告 §8](Backend/docs/Evaluation_Report.md)。

| 項目 | 結果 |
|---|---|
| 實際運轉 | 14.25 小時，兩段（5.78 與 8.47 小時），中間 3.5 小時非預期中斷 |
| 流量 | 代理呼叫 88 輪（264 次）、Gasless 入金 15 筆、跨鏈入金 5 筆、代送出金 3 筆，全部成功 |
| 每小時結算 | 13 筆交易、27 張憑證，全部上鏈 |
| 監測 | 171 次中 170 次正常；沒有死信、缺口或卡住的請求；記憶體沒有成長 |
| 三方對帳 | 30 次，全部無差異 |
| 中斷的復原 | 所有行程與資料庫容器被一次全部結束；重啟後對帳無差異，Indexer 30 秒內追上。2 張跨過結算寬限期的憑證由供應商自行結算（`0xcf42ca38…8c51`） |
| 停止與收尾 | 停止流量時未結清的 2 張憑證由 Gateway 與供應商在不產生新流量的情況下處理完（`0x4ac13666…9c25`）；期間簽發的 31 張憑證全部上鏈，最後對帳無差異；所有行程已停止 |

紀錄的副本：`Backend/test/testnet/evidence/soak/`；`node test/testnet/soak.js report --from test/testnet/evidence/soak` 可重現統計。

## 測試證據（第三階段最終程式）

| 命令 | 結果 |
|---|---|
| `cd foundry && forge test` | 295 通過，4 略過（fork 測試未設定 RPC 時略過；設定後 4 項通過） |
| `node scripts/check-storage-layout.js` | 與快照一致 |
| `cd Backend && npm test` | ABI 與 OpenAPI 檢查通過；單元 40 通過 |
| `npm run test:int` | 118 通過（含 x03 19、x04 9、x05 11） |

2026-10-07 長時間運轉後的修正（`autoSettle`、workers 的第一輪、`FileStore` 的鎖）之後重跑：

| 命令 | 結果 |
|---|---|
| `cd Backend && npm test` | ABI 與 OpenAPI 檢查通過；單元 48 通過（連續 5 次） |
| `npm run test:int` | 119 通過（x05 12 項）。這一次執行在 `FileStore` 的修正之前；修正後重跑 x05 與 e11 共 17 項通過 |

合約沒有變更，`forge test` 沒有重跑。

評估實驗的資料與結論見 `Backend/docs/Evaluation_Report.md`。

## 已知限制與未驗證項目（第三階段）

- 前端沒有串接 Gasless、Zap 與代理相關的功能；只有 API 契約文件。
- EXP-6（抖動與故障注入下的延遲量測）未執行。
- 跨鏈入金沒有達到計畫書的 10 秒；gas 節省 90% 只在一張憑證涵蓋多次呼叫時成立。
- 代理的跨鏈自動補充（gasless-burn）沒有端對端測試。
- 公開 RPC 節流時的行為只以 `RPC_BATCH_MAX_COUNT=1` 因應，沒有備援 RPC。
- 長時間運轉只有 14 小時、低流量、單機；以天為單位的問題（資料成長、RPC 每日額度）沒有觀察到。其中 1 次監測連不上 API，原因未查明。
- 長時間運轉中發現的兩點已於 2026-10-07 修正，但修正後沒有再做長時間運轉（驗證來自單元與整合測試）：
  - `sdk/provider` 新增 `autoSettle`：寬限期結束後由巡檢自動自行結算（多行程只送一次、失敗重試、逾期標為 `LAPSED`）；示範供應商預設開啟（`AUTO_SETTLE=0` 關閉）。
    沒有開啟、或供應商的行程在整個 2 小時的自行結算時段都沒有執行時，款項仍會收不到。
  - workers 啟動約 5 秒後跑各自的第一輪（`WORKER_FIRST_RUN_DELAY_MS`），不再等滿一個間隔。
  - 另外修正測試時發現的既有問題：`FileStore` 的鎖檔在 Windows 上被多個行程同時搶用時，建立鎖檔會得到 EPERM 而不是 EEXIST，原本會直接丟出錯誤
    （壓力測試 600 次取鎖中約 400 次失敗）；現在視為鎖被佔用並重試。
- 告警仍只有結構化日誌；長時間運轉中的那次中斷沒有任何通知。

## 續接（第三階段）

- 沒有進行中的背景行程；測試容器仍在執行。
- 第三階段的六個 commit 已合併（PR #16）。之後的變更在分支 `phase3-soak`（四個 commit）：workers 的第一輪、`sdk/provider` 的自動自行結算與鎖的修正、
  t03 重跑與長時間運轉的工具和證據、文件。
- 待使用者：是否執行 EXP-6；前端串接的時程。
- 測試網資金：Solver 的流動性約 25 USDC 在新的 Solver 合約內；各測試帳戶的餘額見最後一次對帳。
