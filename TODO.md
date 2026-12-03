# X402_Topic 完整實作 TODO

更新：2026-10-03（計畫）；2026-11-14 依程式與交付紀錄核對勾選狀態；2026-11-19 頁首狀態改為 2026-11-18 的重新部署。

狀態：本機真實環境與 Base Sepolia 已有交付紀錄（§13～§19），勾選狀態以各項與交付紀錄為準。Base Sepolia 上的合約已於 2026-11-18 重新部署（核心部署區塊 60264519），包含 2026-10-27 的合約修正；Ethereum Sepolia 與 Arbitrum Sepolia 兩條來源鏈都已完成測試網驗收（§18「測試網部署與驗收（2026-11-18）」）。新部署上需要真實等待的 t03 情境只完成出金證明回收與圈存到期釋放（§19.9），Exit 挑戰釋放與雙簽補償沒有測試網驗收；前端的錢包簽名流程尚未以真實錢包驗收；主網未開放，REL-02 的各 gate 都還沒通過。

2026-11-14 的核對：逐項對照程式、測試與 §13～§17，結果寫在各項下方的「2026-11-14 核對」。證據齊備的才改為勾選；部分完成與未完成的寫明已完成與尚缺的部分；因決策（多半是 D21 重新部署、D10 修訂）或改版而不再適用的維持不勾，並寫明原因。

2026-10-03 的原始說明：使用者已採納審查中的推薦決策。當次只更新本文件與 [AGENTS.md](AGENTS.md)，未授權修改系統。後續依當次實作任務推進，不能把「已採納方案」當成「已修復」或部署授權。

## 1. 基準、範圍與使用方式

- 工作目錄基準：`34c1997`；系統審查記載的程式基準：`a46261f`。開始實作時記錄新的 HEAD、未提交變更與相關差異。
- 來源：[後端與合約審查](Backend/docs/System_Review_and_Plan.md) §6～§14、[前端串接規劃](frontend/docs/INTEGRATION_PLAN.md) §1～§7、[歷史修正草案](Backend/docs/Defect_Fix_Plan.md)。保留原文件作為審查紀錄；相同議題的決策以 AGENTS 的 2026-10-03 採納紀錄為準。
- 保留原始 **40 項後端／合約／測試／維運任務**，加入 **7 項前端 A 任務**，以及 **3 項規格整合／遷移／總驗收任務**，共 **50 項可追蹤任務**。後續功能另列，不混入本階段完成數。
- 前端只連接既有介面；全系統仍涵蓋支付、爭議、Exit、恢復與安全修正。Gas 代付與跨鏈採停用／凍結分支；主網專屬工作另設門檻。
- 本文件的路徑是預計影響範圍，不代表檔案已存在；標示「新增／提案」者於實作時建立。改動前仍須追查實際呼叫者及資料使用者。
- 每個任務列出的「依賴」是**完成／驗收前置**。可先寫規格、搭建骨架或建立會失敗的回歸案例；不得在依賴未完成時宣稱任務完成。跨任務共用檔案需協調順序，不以階段編號取代相依關係。
- 預設所有任務狀態為「未開始」，負責人未指派。執行時補上：負責人、狀態、commit／PR、實際修改檔案、命令與輸出、環境／chainId／合約版本、遷移結果、剩餘限制。外部環境阻塞要寫原因，不能用 mock 勾選完成。
- 原 40 項任務的問題證據、替代方案與詳細欄位保留於來源 §10.3；本清單將已選方案、相依、執行步驟及驗收集中。若細節互斥，先依 TASK-PLAN-01 解決，不盲抄草案。

## 2. 執行順序與階段門檻

| 階段 | 工作 | 離開階段的條件 |
|---|---|---|
| 0 | 統一規格、DB baseline、部署與測試環境、跨層檢查；落實停用代付／跨鏈 | 真實 PG／Redis／本機鏈能重現缺陷；角色與資產限制可驗證 |
| 1 | 修復重複記帳、UUID 覆寫、批次重送、出金回收、爭議狀態、Indexer 停擺；保存證據 | 對應 P0 回歸及故障注入通過；不再新增錯帳 |
| 2 | PG 權威帳本、Redis 重建、三方對帳、reorg、完整事件、x402 與 Exit workers | 重建不加回已花款項；資料缺口可識別、回放與阻擋不安全資金操作 |
| 3 | F16～F20、USDC 限制及後端配套，同一新版測試網部署驗證 | 逐筆授權、離線代送、爭議、pause／Exit 等跨層流程通過 |
| 前端 A | 設定／登入／查詢 → Provider 清單 → dashboards → 同步狀態 | A1～A7 與必要 B 相依通過真實串接；新版合約切換後重驗 |
| 4 | 排程、治理可見性、金鑰、監控、文件、切換與恢復演練 | 測試網交付證據完整；主網專屬門檻仍單獨追蹤 |

前端可在相依就緒後與後端工作並行，但餘額與同步語意未修正時只能算開發中。先修資金正確性，再讓畫面顯示真實金額。所有部署與遷移步驟是未來執行清單，本次不操作環境。

優先處理來源標為 P0 的 TASK-BE-01／03／04／05／07、TASK-IX-02 及其必要前置。TASK-SC-01 的未授權扣款與 TASK-SC-05 的未付款求償同樣是交付阻擋；安排在階段 3 是相依順序，不代表可以帶著缺陷上線。其餘嚴重度及原始發現 ID 依來源 §6、§10 的同名任務追溯。

## 3. 決策落點

完整決策文字見 [AGENTS.md](AGENTS.md)。以下每項均為已採納，無須把同一選擇再次列為等待使用者決定。

| 決策 | 已選內容摘要 | 任務 |
|---|---|---|
| D1 | 仲裁逾時不退款、退保證金 | TASK-SC-03、TASK-BE-17 |
| D2 | 保證金取 0.1 USDC 與 10% 爭議額較大者 | TASK-SC-03、TASK-BE-17 |
| D3 | 上鏈後 72 小時爭議窗口 | TASK-SC-05、TASK-SC-03 |
| D4 | 結算寬限 2 小時 | TASK-PLAN-01、TASK-SC-01、TASK-SC-04、TASK-BE-15 |
| D5 | 仲裁 7 天 | TASK-SC-03 |
| D6 | Gateway 曝險風控優先 | TASK-BE-15 |
| D7 | L2／Base Sepolia | TASK-OPS-02、TASK-SC-09、TASK-SC-01 |
| D8 | PG 權威、Redis 投影 | TASK-BE-02、TASK-BE-12 |
| D9 | 僅 USDC | TASK-SC-07、TASK-SC-09 |
| D10 | 停用 Gas 代付 | TASK-SC-06、TASK-SC-09 |
| D11 | （2026-10-04 修訂）跨鏈入金以 CCTP V2 加白名單 Solver 重啟，不授予 Vault 跨鏈角色 | §14 的 TASK-XC-01～05；TASK-SC-10 為修訂前的凍結紀錄 |
| D12 | EOA，暫不支援 ERC-1271 | TASK-BE-06、TASK-BE-16、TASK-FE-A2 |
| D13 | 鏈上逐筆結算紀錄 | TASK-SC-01、TASK-SC-05、TASK-BE-15、TASK-BE-17 |
| D14 | 兩階段代送＋衝突雙簽罰沒 | TASK-PLAN-01、TASK-SC-01、TASK-SC-03、TASK-BE-18、TASK-BE-15 |
| D15 | 0 元合法、鏈下釋放 | TASK-BE-04、TASK-BE-15 |
| D16 | 新版逐筆結算不受 pause | TASK-SC-01、TASK-SC-04 |
| D17 | 主網 timelock ≥ Exit 窗口＋寬限 | TASK-SC-08、TASK-REL-02 |
| D18 | 既有公開查詢維持公開 | TASK-BE-03、TASK-BE-10、TASK-DOC-01 |
| D19 | 每小時觸發、多批處理積壓 | TASK-BE-14 |
| D20 | safe＋reorg 偵測 | TASK-IX-03、TASK-BE-09、TASK-FE-A7 |
| D21 | 測試網重部署；主網 UUPS 升級 | TASK-SC-09、TASK-SC-08、TASK-REL-01 |
| D22 | 永久失敗由供應商承擔、反向沖銷 | TASK-BE-04、TASK-BE-15、TASK-BE-02 |

## 4. 階段 0：規格與驗證基礎

### TASK-PLAN-01 — 統一時間窗、簽名與帳本不變式（新增）

依賴：無。範圍：文件；應先於新版合約與帳本設計定案。
檔案：[介面設計](Backend/docs/X402_Interface_Design.md)、[OpenAPI](Backend/docs/Gateway_interface.yaml)、後續新增的狀態機／簽名向量規格。

- [x] 將 D1～D22 轉成可驗證條件；列清使用者、供應商、Gateway、治理角色的權限與失效後果。
- [x] 統一 `expiresAt`、回報期限、2 小時寬限、供應商自行提交期限、可釋放圈存時間、Exit 挑戰／執行時間。給出時間線及邊界規則，解決舊草案「到寬限即拒絕結算／釋放」與 D14 的衝突。不得留下無限期可扣款或債務未解除先退款的情況。
- [x] 定義每種簽名的完整 EIP-712 domain、type、欄位／單位、nonce、deadline、簽署者、重放範圍；區分圈存附署與新增結算附署。統一 UUID 與 bytes32 ID 的映射。
- [x] 定義逐筆 SettlementRecord 足夠綁定使用者、供應商、金額、結算時間與部署 domain；定義雙簽的「衝突」及可罰沒證據，避免把合法重試當雙簽。
- [x] 建立金額分桶／帳本分錄表，涵蓋圈存、消費、待上鏈、鏈上入帳、退款、爭議保留、出金、Exit 與永久失敗沖銷；明定權威來源、並行鎖定、唯一鍵與補償。
- [x] 定義 `/meta` 的掃描／已套用／safe 進度及 gaps，並確認前端金額與 Provider 狀態標籤不誇大 API 語意。
- [x] 驗收：時間窗與狀態轉移表能逐步推演正常、Gateway 失聯、重送、未知交易、Exit／結算競態；沒有互斥規則。若必須改變已採納方向，列出具體反例與最小選項再請使用者決定，不自行推翻決策。

### TASK-OPS-01 — Prisma baseline 與可重現遷移

依賴：無。檔案：`Backend/prisma/schema.prisma`、`Backend/prisma/migrations/`、`setup_db.bat`、`setup_db.sh`。

- [x] 盤點空 DB、既有 DB、原始 SQL constraints 與 Prisma schema 的差異，保留資料與備份。
- [x] 依已安裝 Prisma 版本建立可用的 baseline／增量 migration；整理原有 SQL，避免重複建表或遺漏 check constraints。
- [x] 分別演練空庫建置與既有資料套用；新增欄位採相容的擴充、回填、驗證、再收緊約束。
- [x] 驗收：兩種路徑得到一致 schema，歷史資料、索引、外鍵與金額約束保留；不使用 reset 代替遷移。

### TASK-SC-09 — 部署腳本、角色與 manifest

依賴：無。檔案：`foundry/script/Deploy.s.sol`、角色配置腳本、部署 manifest（均新增／提案）。

- [ ] 建立本機 anvil 與 Base Sepolia 部署流程，記錄 proxy／implementation、ABI 版本、chainId、USDC decimals、部署區塊及協議參數。
  - 2026-11-14 核對：已完成：anvil 與 Base Sepolia 都以 `Deploy.s.sol` 部署，manifest 記錄 proxy／implementation、chainId、decimals、部署區塊與參數，廣播紀錄已進版控；尚缺：`84532.json` 沒有 abiVersion（2026-10-27 才加入），而且 10-27 之後的合約未在測試網重新部署。
- [x] 明確設定 Vault、Registry、Dispute、ExitManager 的角色與附署者；不授權 PaymentGateway、跨鏈角色或 solver，不開第二種資產。
- [x] 產出供 Gateway 載入的 manifest；提供角色讀回驗證及重跑檢查。部署腳本不得把停用模組接成可用路徑。
- [x] 初版供測試 harness 使用；F16～F20 完成後更新同一流程並重新驗證。測試私鑰只來自隔離測試帳號或環境，禁止寫入版控。
- [ ] 驗收：全新測試環境可重現，角色／參數與 D1～D22 一致，未授權帳戶被拒絕；保存部署交易與 manifest 證據。
  - 2026-11-14 核對：已完成：本機整合測試每次以 `Deploy.s.sol` 全新部署並讀回角色，越權測試在 `Vault.t.sol`（`test_frozenRoles_notGrantedByDefault` 等）與 `rev01-hardening`；尚缺：現行合約版本在測試網全新部署並保存證據（FIX_PLAN §7.6）。

### TASK-OPS-02 — Base Sepolia 與環境隔離

依賴：TASK-SC-09。檔案：`Backend/src/core/config.js`、後端環境範例、部署文件。

- [x] 統一測試網 `84532`／`eip155:84532`，支援明確獨立的 anvil 設定，不把本機鏈誤標測試網。
- [x] 啟動時比對 RPC chainId、manifest、地址與 USDC decimals；錯配時停止服務並說明原因。
- [x] DB／Redis 資料以鏈與部署版本隔離，定義重新部署後 cursor／資料命名空間；避免新舊合約狀態混用。
- [x] 驗收：正確環境可啟動；錯鏈、錯 manifest、缺地址與舊部署資料不能靜默被採用。

### TASK-TST-01 — 真實 PostgreSQL／Redis／鏈整合環境

依賴：TASK-OPS-01、TASK-SC-09。檔案：`Backend/docker-compose.test.yml`、`Backend/test/integration/`、CI 工作流程（新增／提案）、`Backend/package.json`。

- [x] 建立獨立 PG 16、Redis 7（AOF）與 anvil 環境；先確認可用 Docker／WSL／CI，記錄版本與啟停方法。
- [x] 建立 migration、部署、帳戶、USDC、Provider 與 Gateway 測試 fixture；真實執行 SQL、Lua 與鏈上交易，不以 in-memory fake 替代。
- [x] 加入多 worker、交易／進程中斷、RPC 逾時、重放與可控制時間的 harness；隔離 fixture 命名空間。
- [ ] 建立 B4 `Backend/scripts/demo-activity.js`，完成 prepare → 使用者簽名 → 簽發 → Provider 簽回報，供前端驗收。新版簽名完成後由 BE-15／16 更新。
  - 2026-11-14 核對：已完成：`test/integration/dev-stack.js` 以真實交易完成 prepare → 使用者簽名 → 簽發 → Provider 回報，供前端驗收；尚缺：沒有獨立的 `scripts/demo-activity.js`，dev-stack 也只能在本機 anvil 使用。
- [x] 驗收：新環境可一條已記錄命令啟動並重現指定缺陷；不存在環境即明確失敗，不自動跳過。清理只可作用於專用測試資料庫／容器，禁止對使用者服務執行 FLUSHALL。

### TASK-TST-02 — PoC 轉為修復回歸

依賴：TASK-TST-01。性質：隨各修正維護，最終結果於 TASK-REL-02 核對。檔案：`foundry/test/`、`Backend/test/integration/`。

- [x] 從審查附錄保存 18 個合約 PoC、13 個後端隔離案例的來源與缺陷 ID，避免暫存目錄遺失。
- [ ] 把「漏洞存在時通過」改成驗證正確行為的回歸，保留修復前失敗與修復後通過的證據；在隔離基準執行，不回退使用者工作目錄。
  - 2026-11-14 核對：已完成：原始缺陷案例已改寫為 e01～e11、rev01 的正確行為回歸；§16 之後的各輪修正都記錄了修正前失敗與修正後通過；尚缺：原始合約 PoC 與後端案例沒有逐項的修復前失敗紀錄。
- [x] 將金額、SQL 唯一性、Lua 原子性及多 worker 案例移入真實整合測試；新增競態與故障注入，避免只複製實作的單元斷言。
- [ ] 驗收：每個修復任務能對應測試名稱與預期結果；未修項目明列，不能把「PoC 全綠」解讀成安全。
  - 2026-11-14 核對：已完成：§16 各輪修正都有測試名稱與修正前後結果；尚缺：原始審查缺陷 ID（`System_Review_and_Plan.md` 的 CR-*）對測試名稱的完整對照，以及未修項目清單。

### TASK-TST-03 — ABI、EIP-712、OpenAPI 與 storage 自動檢查

依賴：無。檔案：`Backend/scripts/`、`foundry/storage-layout/`、跨語言向量測試與 CI（新增／提案）。

此任務的前期交付是檢查工具與基準，讓後續任務能使用；當前差異保留為已知失敗。新格式的向量與最終全部檢查通過由對應修改任務及 REL-02 負責，避免形成「修復依賴檢查、檢查又等待修復」的循環。

- [x] 建立合約產物與後端事件 ABI 比對，涵蓋事件名稱、型別、欄位次序及 indexed。
- [x] 建立 Solidity／JS／前端共用簽名向量與 API 路由／OpenAPI 差異檢查；新附署格式完成後更新向量。
  - 2026-11-19 補上 WithdrawProof（domain B）的向量：`Backend/test/unit/eip712-vector.test.js` 與 `foundry/test/X402TypesVector.t.sol` 斷言同一組常數；Solidity 端另把 Vault 部署在向量的固定位址，以出金簽署金鑰對該 digest 簽名並實際執行 `userWithdraw`。OpenAPI 檢查另加上整份 YAML 解析（`scripts/check-openapi.js`）與 `/meta` 鍵名比對（`test/unit/openapi-meta.test.js`）。
- [x] 保存現有合約 storage layout，對新版新增／刪除／重排與型別變更報錯；只允許有理由、可追蹤的預期差異。
- [ ] 驗收：故意變更事件 indexed、typehash 或 storage 順序會失敗；已知錯誤納入修復追蹤，不建立永久忽略全部差異的白名單。
  - 2026-11-14 核對：已完成：`gen-abis.js --check`、OpenAPI 檢查、EIP-712 跨語言向量、`check-storage-layout.js` 都已納入 CI，沒有忽略全部差異的白名單；尚缺：故意改壞 indexed、typehash、storage 順序後檢查會失敗的示範或測試。

### TASK-SC-06 — 停用 PaymentGateway Gas 代付

依賴：TASK-SC-09。檔案：`foundry/src/PaymentGateway.sol`、Vault 角色配置、部署與設定文件。

- [x] 採停用分支，驗證新部署沒有 `ROLE_PAYMENT_GATEWAY` 持有人；移除可意外重新啟用的預設配置。
- [ ] 盤點是否已有 Gas 代付義務／資料，訂明保留及對帳方式；不得因停用入口遺棄歷史義務。
  - 2026-11-14 核對：已完成：所有 v3 部署（現行與封存的 manifest）的 Gas 代付角色都是零地址；尚缺：v2 的 Gas 代付紀錄（`GAS_REIMBURSE`）盤點與對帳方式，`migrate-v3.js --report` 也還不涵蓋這類資料。
- [x] 驗收：paymaster 不能透過此路徑扣使用者款項；本階段不實作新的 Gas 授權產品。

### TASK-SC-10 — 凍結跨鏈 Solver

> 2026-10-04：D11 已修訂。舊的 `Solver`／`CrossChainSettlement` 已移除，跨鏈改以不需要 Vault 角色的新設計實作（§14）。
> 以下為修訂前的紀錄；「不可藉跨鏈路徑改動 Vault 餘額」在新設計下仍成立：`ROLE_CROSS_CHAIN` 在 Base Sepolia 的部署上為零地址（部署腳本與 `t02` 皆讀回確認）。

依賴：TASK-SC-09。檔案：`foundry/src/Solver.sol`、`CrossChainSettlement.sol`、部署設定與後端對應設定。

- [x] 採凍結分支，不授予跨鏈角色／註冊 solver，不接受新跨鏈意圖；對外文件標明本階段單鏈。
- [ ] 若有歷史流動性或未完成意圖，先盤點並提供可驗證的取回／結清路徑，再停用相關入口。
  - 2026-11-14 核對：已完成：`migrate-v3.js --report` 會列出未了結的 SolverIntent；測試網前一個 Solver 部署已提回流動性並對帳無差異；尚缺：在實際 v2 資料上執行盤點並保存結果。
- [x] 將移除 solver 後無法取款、CCTP 到帳驗證與帳務規格修正記錄於後續解凍門檻。
- [ ] 驗收：新部署不可藉跨鏈路徑改動 Vault 餘額，既有義務沒有被配置變更鎖死；不以凍結宣稱跨鏈缺陷已修復。
  - 2026-11-14 核對：已完成：Base Sepolia 部署的 `ROLE_CROSS_CHAIN` 為零地址，越權呼叫 `creditUser` 會被拒（`Vault.t.sol`）；尚缺：「既有義務沒有被配置變更鎖死」需要上一項的 v2 盤點才能證明。

## 5. 階段 1：資金正確性與事件處理

### TASK-BE-01 — 熱帳本只套用一次

依賴：TASK-TST-01、TASK-OPS-01。檔案：`Backend/src/redis/luaScripts.js`、`redis/services/`、`indexer/handlers.js`、`workers/outboxWorker.js`、`expiryCron.js`、`reclaimCron.js`、`api/services/settlementService.js`（後列路徑均以 `Backend/src/` 為根）。

- [x] 將入金、釋放圈存與出金回收統一為單一資金效果路徑，Outbox 只執行具冪等鍵的 Lua；消除直接更新與 Outbox 重複更新。
- [x] 區分 user／provider 資金桶；Outbox 原子 claim、租約與重試可在多 worker／崩潰後恢復，過期 worker 不能重複提交效果。
- [x] 圈存資料壽命覆蓋必要補償／結算期間；拒絕超出回報期限的 usage，正確處理 Redis hash 已過期但 PG 尚 LOCKED 的情況。
- [ ] 驗收：入金 1 USDC 僅增加 1,000,000 最小單位；三個 worker、重複事件、重啟及 expiry／report 競態後金額守恆，不出現負 locked 或永久卡住圈存。
  - 2026-11-14 核對：已完成：入金金額正確（e01）、兩個 worker 與兩個行程並行、重放與重啟後金額守恆（e03）；尚缺：三個 worker 的測試，以及同一張憑證到期與回報競態的專門測試。

### TASK-BE-03 — 憑證 ID 的唯一性與所有權

依賴：TASK-TST-01、TASK-BE-01。檔案：`Backend/src/api/services/issuanceService.js`、`redis/services/macaroonService.js`、`redis/luaScripts.js`。

- [x] 建立 server-issued ID／prepare 資料與使用者、供應商、授權參數的綁定，配合 PG 唯一性及 Redis 原子 create-if-absent。
- [x] 補償只能操作本次成功建立且可證明持有的圈存；禁止覆寫或刪除既有 UUID 的 hash。
- [x] 保持既有公開查詢，安全性不依賴 ID 保密；盤點歷史衝突與孤兒圈存。
- [x] 驗收：攻擊者使用他人 ID、同一 ID 並行簽發、PG 衝突或簽發中斷，均不能改動受害者圈存；合法重試不重複扣款。

### TASK-BE-04 — 結算批次、未知交易與零額回報

依賴：TASK-TST-01、TASK-OPS-01、TASK-BE-01。檔案：`Backend/src/workers/settlementPoster.js`、`api/services/settlementService.js`、`chain/index.js`、`Backend/prisma/schema.prisma`。

- [x] 0 元回報合法，單次全額釋放且不入鏈上批次；隔離會 revert 的項目，禁止單筆毒化後續全部批次。
- [x] 組批 membership 及多實例鎖持久化；廣播前保存 signed transaction／hash／nonce 與狀態，明確區分 PENDING、SENDING、POSTED、REVERTED、DROPPED。
- [x] 廣播後 RPC 逾時保留原批次並查回交易／替換交易；nonce 已使用不等於可安全重組或退款。判明未執行前不得以新批次再收款。
- [ ] 對既有 FAILED 批次以鏈上事件、交易內容與 batch 記錄對帳，列出重複／待查項；永久失敗按 D22 反向沖銷，未知結果保持待查。
  - 2026-11-14 核對：已完成：v3 的永久失敗依 D22 只沖銷一次（e02）；尚缺：既有 v2 FAILED 批次以鏈上事件與交易內容逐筆對帳（`migrate-v3.js` 只按狀態計數）。
- [ ] 驗收：0 元、餘額不足、回應遺失、worker 崩潰及兩個 poster 同時執行，都不重複付款；正常項目繼續處理。
  - 2026-11-14 核對：已完成：0 元（e02）、回應遺失與 RPC 未知（e04）、並行 reconcile 與上鏈後失敗的隔離（e14，真實節點）；尚缺：兩個 poster 同時完整執行一輪、鏈上餘額不足被拒的專門測試。

### TASK-BE-05 — 出金 nonce、簽章與回收

依賴：TASK-TST-01、TASK-OPS-01、TASK-BE-01。檔案：`Backend/src/api/services/withdrawService.js`、`workers/reclaimCron.js`、`indexer/handlers.js`、`Backend/prisma/schema.prisma`。

- [x] 每筆出金持久化帳戶、角色、鏈、nonce、deadline；PG 交易內配置 nonce、扣款、記錄 proof 與稽核，提交成功前不交付可用簽章。
- [x] 以該筆 proof 的 nonce 判斷是否使用，事件以 nonce 配對；RPC 錯誤視為未知，禁止回收。
- [x] 回收使用正確角色且單次執行；PG 已提交後不得由額外補償再退一次。
- [ ] 歷史 nonce 從可信 Outbox／交易資料回填，無法唯一對應者標記 NEEDS_REVIEW 並停用自動退款。
  - 2026-11-14 核對：不適用。依 D21 重新部署，新 Vault 的 nonce 從 0 開始；v2 的出金 proof 屬於舊 Vault，v3 不會對它們自動退款，所以不需要回填。`NEEDS_REVIEW` 狀態已定義但沒有寫入者。日後若改成原地升級，需重新評估。
- [x] 驗收：兩筆同額出金逆序確認、proof 已用但 Indexer 落後、RPC 失敗、nonce 並行與過期未用，各自只產生正確一次效果。

### TASK-BE-06 — ECDSA 簽名正規化

依賴：TASK-TST-03。檔案：`Backend/src/core/eip712.js`、API 驗簽入口、`workers/exitChallenger.js`、歷史簽章轉換腳本（新增）。

- [x] 所有入口統一驗證與保存 65-byte、low-s ECDSA；正確展開合法 64-byte compact signature，拒絕錯誤長度與無效 signer。
- [x] 無損轉換歷史可轉換簽章，對 null／不合法資料保留待查，不偽造缺失證據；確認 EOA 支援邊界。
- [x] 驗收：同一訊息 compact／標準簽名得到同一 signer，後端接受者也能在合約挑戰；錯鏈／錯 domain／高 s 或無效簽名被拒絕。

### TASK-BE-07 — 爭議與結算生命週期分離

依賴：TASK-OPS-01、TASK-BE-01、TASK-IX-02。檔案：`Backend/prisma/schema.prisma`、`Backend/src/indexer/handlers.js`、`workers/expiryCron.js`、`workers/settlementPoster.js`。

- [x] 爭議作獨立狀態，不把 LOCKED／SETTLED 改成會失去到期／上鏈資格的狀態；遷移既有 DISPUTED 憑證。
- [x] 退款同一交易處理使用者與供應商分錄、Outbox；重複事件不再退款，不以歸零掩蓋帳本不足。
- [x] 驗收：有爭議的已結算項仍正確上鏈；未結算圈存仍依有效規則處理；退款、重放及崩潰後雙方帳一致。

### TASK-BE-18 — 即時保存 Provider 結算證據

依賴：TASK-OPS-01、TASK-BE-06。檔案：`Backend/prisma/schema.prisma`、`Backend/src/api/services/settlementService.js`、證據匯出介面（新增）。

- [x] 收到回報即保存 UsageReport、signature、reportedAt、ID、provider 及 domain；建議獨立證據表保存衝突簽署，避免更新憑證時覆蓋。
- [x] 拒絕第二次用量更新時仍依明確規則保留可驗證的衝突證據，避免交易 rollback 一併抹掉證據。
- [x] 提供供應商正常運作時取得／保存自己證據的方法；舊資料缺簽名不得推算或偽造，列為遷移限制。
- [x] 驗收：進程重啟、重複回報、衝突回報後證據可驗簽；Provider 保存的資料足供後續 BE-15 離線結算。

### TASK-IX-01 — 由編譯產物生成事件 ABI

依賴：TASK-TST-03。檔案：`Backend/src/chain/abis.js`、ABI 生成腳本、`Backend/src/indexer/index.js`。

- [x] 以對應部署版本的合約產物產生 ABI，修復 ProviderSlashed 定義與 indexed 不一致。
- [x] 區分無關 topic 與已知 topic 解碼錯誤；後者保留原 log 並告警，不靜默略過。
- [ ] 對已漏事件按部署區塊回填或鏈上讀回質押數據，留下校正紀錄。
  - 2026-11-14 核對：不適用。v3 每次部署都以編譯產物生成的 ABI、從部署區塊開始掃描（IX-05），沒有因 ABI 錯誤漏掉的歷史事件；v2 的質押鏡像不帶入 v3。
- [x] 驗收：真實罰沒交易可解碼並更新 Provider 質押；錯 ABI 造成可見失敗且能重放。
  - 2026-11-14 核對：`e09-disputes-equivocation` 在本機送出真實的 `slashEquivocation`，斷言 PG 的質押等於鏈上值且沒有死信；`e13-risk-controls`「E13 非 Vault 合約的事件無法解碼」驗證解碼失敗會成為可見的死信、修正後可重放。限制：只有本機證據；e13 以 ExitRequested 模擬，不是 ProviderSlashed。

### TASK-IX-02 — 事件原子處理、永久去重與死信

依賴：TASK-OPS-01、TASK-BE-01、TASK-IX-01。檔案：`Backend/prisma/schema.prisma`、`Backend/src/indexer/index.js`、`indexer/handlers.js`。

- [x] 建立持久 ProcessedEvent，事件、業務更新與 Outbox 同一 PG transaction；正確處理同一 log 的多實例競態及長時間後重掃。
- [x] Provider 沒有 User 列仍可處理 Exit；依角色扣正確帳本，不因外鍵失敗阻塞所有入金。
- [x] 區分暫時錯誤重試與永久失敗 DEAD，提供告警、修復後重放與缺口追蹤；掃描游標前進不代表業務同步完成。
- [x] 定義 gaps 期間資金操作阻擋範圍及最小連續套用進度，供 `/meta` 與資金驗證使用。
- [x] 驗收：永久壞事件不令掃描無限卡住，也不被宣稱已套用；修復回放後恢復完整，重放 24 小時前的事件無重複記帳。

### TASK-IX-05 — 部署起始區塊與歷史回填

依賴：TASK-SC-09、TASK-IX-02。檔案：`Backend/src/indexer/index.js`、`core/config.js`、cursor 初始化／回填腳本（新增）。

- [x] manifest 記錄每個合約部署區塊；定義「上一已處理區塊」與 inclusive start，避免漏掉部署同區塊事件。
- [x] 提供可重入歷史掃描；空 DB、舊 cursor、換部署各自明確初始化，不以最新區塊直接開始。
- [x] 驗收：啟動前已有入金／註冊仍被納入；重掃不重記；區塊邊界無遺漏。

### TASK-BE-09 — CORS、環境 meta 與連線設定（前端 B1～B3）

依賴：TASK-OPS-02、TASK-IX-02。檔案：`Backend/src/api/server.js`、`api/routes/index.js`、`core/config.js`、環境範例與 OpenAPI。

- [x] 配置明確來源 CORS、必要 request／response headers 與 OPTIONS；若有可信代理，限制 trust proxy 範圍，禁止盲信任任意 forwarded IP。
- [x] 新增公開限流的 `GET /v1/meta`：chainId／caip2、部署版本與合約地址、USDC decimals、結算參數、safe／掃描／連續套用區塊、gaps、更新時間及服務狀態。
- [x] 開發預設 Gateway 3001、Next.js 3000，API base 包含 `/v1`；保持實際設定與範例一致。
- [x] IX-03 完成後補驗 safe／重組語意；只提供單一 indexedBlock 不足以代表資料完整。
- [ ] 驗收：瀏覽器跨來源 GET／POST／OPTIONS 可用；不允許來源被拒，代理後限流不錯認所有人為同一 IP，meta 可定位實際部署且缺口可見。
  - 2026-11-14 核對：已完成：CORS 白名單、`TRUST_PROXY` 設定，真實瀏覽器的跨來源 GET 與 `/meta`；尚缺：瀏覽器 POST／OPTIONS、不允許的來源被拒、代理後限流的測試或實測紀錄。

## 6. 階段 2：權威帳本、同步與協議介面

### TASK-BE-02 — PostgreSQL 權威帳本

依賴：TASK-PLAN-01、TASK-BE-01、TASK-BE-04、TASK-BE-05、TASK-BE-07、TASK-OPS-01。檔案：`Backend/prisma/schema.prisma`、API services、Indexer handlers、workers、Redis projection。

- [x] 新增可稽核的 LedgerEntry／AccountBalance 或等效結構；每項分錄含唯一操作鍵、帳戶角色、來源與金額桶，與業務狀態／Outbox 同交易提交。
- [x] 簽發改為 PG 原子檢查／保留資金後投影 Redis，避免 Redis 成功但 PG 沒留下債務；所有消費、費用、到期、退款、出金及 Exit 都有對應分錄。
- [x] 對同一地址兼任 user／provider 分別核算且不重複計資產；結算失敗／到期競態使用已保存的實際金額反向沖銷。
- [ ] 以固定區塊的鏈上餘額加未完成義務建立開帳差異報告；涵蓋已送未確認交易、爭議與 pending withdrawal，不直接信任舊 PG.availableBalance 或簡化減法公式。
  - 2026-11-14 核對：不適用。依 D21 重新部署，v3 帳本只由新 Vault 的事件產生、從 0 開始，沒有舊餘額要開帳；舊部署的義務由 `migrate-v3.js --report` 盤點、在舊部署上了結（Runbook §2）。
- [ ] 先 shadow 比對，再切換所有寫入者與重建來源；未解差異隔離，保留原資料、分錄及校正依據。
  - 2026-11-14 核對：不適用。重新部署並換新資料庫，沒有新舊帳本並行、需要 shadow 比對的階段；舊資料庫保留不動。
- [x] 驗收：多次簽發／消費／到期／退款／出金／Exit 後各桶一致；PG 或 Redis 在任意步驟中斷可恢復，清除專用測試 Redis 後不增加可支出餘額。

### TASK-BE-12 — Redis 恢復與鏈上／PG／Redis 三方對帳

依賴：TASK-BE-02。檔案：`Backend/src/redis/recovery.js`、`workers/reconciliation.js`、`core/db.js`、`Backend/prisma/seed.js`。

- [x] recovery／seed 使用正確 Prisma adapter；**不得單獨修好執行入口後仍從錯誤舊餘額重建**。測試 fixture 如需 seed，先使用最小且正確的 DB adapter。
- [x] 由 PG 分錄／快照重建 balance、holds、pending、去重所需狀態及 Exit 凍結；使用可驗證的重建版本和切換方法。
- [x] 固定鏈上區塊對帳，解釋尚未上鏈／未同步的合法差額；只自動修復 Redis 投影，不用它反向覆寫 PG 或鏈上事實。
- [x] 驗收：已有歷史消費、進行中爭議／出金／Exit 的 fixture 重建前後相同；腳本可重跑，未知差異會告警並阻擋不安全操作。
  > 2026-10-27 更正（FIX_PLAN BP-1、B-8）：此項原本勾選時，鏈上與 PG 不符只告警、不阻擋。現在「帳本高於鏈上」的帳戶寫入 `ReconciliationHold`，
  > 在解除前停止簽發與出金（`RECONCILIATION_HOLD`，40909）；無法讀取鏈上餘額時以 `'*'` 全部停止（決策 D-h）；對帳快照以 REPEATABLE READ
  > 對齊 scannedBlock，Indexer 一輪的中途不比對。證據：`Backend/test/integration/e13-risk-controls.test.js`（本機 anvil）。

### TASK-IX-03 — L2 safe 與重組恢復

依賴：TASK-IX-02、TASK-BE-02。檔案：`Backend/src/indexer/index.js`、`chain/index.js`、`Backend/prisma/schema.prisma`、`/meta` 回應。

- [x] L2 使用 `safe` 掃描，儲存 IndexedBlock hash／parentHash 與足夠回溯資訊；RPC 不支援時報錯，不靜默改讀 latest。
- [x] 重組時找共同祖先，以可追溯的反向分錄撤銷孤塊效果及投影，再依 canonical logs 重放；不只倒退 cursor。
- [x] 與結算、退款及出金交易追蹤協調，避免孤塊收據被當最終完成；缺口／回放期間 meta 與資金操作反映不確定性。
- [x] 驗收：模擬已處理入金／結算／退款被重組，各層金額回到 canonical 狀態；本機 safe 模擬的限制和 Base Sepolia RPC 實測分開記錄。
  - 2026-11-14 核對：`e08-reorg-finality`「E8 入金、結算、爭議退款所在的區塊被重組：全部撤銷；新鏈上的事件各入帳一次」以 `assertReconciled` 比對鏈上、PG、Redis，另測連續重組與 safe 不可用時不降級；本機的限制（anvil safe = head − 1）記在 IMPLEMENTATION_PROGRESS，Base Sepolia 的 safe 實測在 `evidence/t01-core.json`。

### TASK-IX-04 — 完整事件、鏈上欄位與雜湊索引

依賴：TASK-IX-01、TASK-IX-02、TASK-OPS-01、TASK-BE-02。檔案：`Backend/src/indexer/handlers.js`、`chain/abis.js`、`Backend/prisma/schema.prisma`。

- [x] 補齊 BalanceAdjusted、退款／罰沒、Exit 與治理事件；同一退款由多事件描述時只記一次資金效果。
- [x] 鏡像 ExitRequest，爭議期限、凍結及 Provider 冷卻狀態取鏈上真值；冷卻／未啟用狀態不得回寫 active。
- [x] 新增可索引且一致的 macaroonIdHash，回填歷史資料；移除只搜尋前 10,000 筆等可能漏事件的捷徑。
- [x] 停用模組相關事件只保留必要歷史相容／測試 fixture，不藉補事件而啟用 Gas 或跨鏈。
- [x] 驗收：大量資料仍能命中正確憑證，治理事件可查，鏈上爭議期限與 API 相同，重播多事件不重複退款。

### TASK-BE-08 — x402 facade 與 PaymentRequirements 一致性

依賴：TASK-BE-03、TASK-BE-06、TASK-IX-04。檔案：`Backend/src/api/routes/index.js`、`api/services/issuanceService.js`、x402 驗證邏輯與 OpenAPI。

- [ ] 驗證 resource、recipient／provider、amount 上限、asset、network、時效與簽名內容，拒絕 client 用外層 payload 覆蓋已授權參數。
  - 2026-11-14 核對：已完成：`_x402Verify` 檢查 scheme、network、收款人、資產、金額上限、簽名、chainId 與時效，以請求中的 requirements 為準；尚缺：resource 綁定（LockAuthorization 沒有 resource 欄位，`/x402/verify` 不檢查）。
- [x] 統一 UUID／bytes32 及 EIP-712 domain，使用真實部署資訊回答 supported／verify／settle。
- [ ] 依實作時核對的正式版本與支援 scheme 定義相容範圍；專案自訂格式明確標記，不能僅因路由名相同就宣稱標準相容。
  - 2026-11-14 核對：已完成：總設計文件 §10 聲明不宣稱與官方 batch-settlement 相容，並列出已知互通差異；尚缺：對照官方正式版本確認相容範圍，以及處理 scheme 撞名（程式仍用 `batch-settlement`，OpenAPI 沒有標明不相容）。
- [ ] 驗收：跨資源、換收款人、換幣／鏈／金額及過期請求被拒；合法 prepare → issue → report → settle 能追溯同一授權。
  - 2026-11-14 核對：已完成：供應商端驗證器的換收款人、鏈、資產、金額、過期與外層竄改的單元測試，e01 的合法流程；尚缺：跨資源被拒（resource 未綁定），以及 `/x402/verify` 逐項拒絕的整合測試。

### TASK-BE-10 — 寫入重放防護、限流與 API 細節

依賴：TASK-BE-05、TASK-BE-06。檔案：`Backend/src/api/middlewares/index.js`、`api/routes/index.js`、`redis/services/rateLimiter.js`、OpenAPI。

- [x] 對出金簽名請求建立具期限的原子防重放，鍵使用 canonical message digest／nonce，避免 compact／標準簽名繞過；Redis 不可用時寫入 fail closed。
- [x] 定義重試是返回同一結果還是拒絕，避免失敗請求永久耗盡合法重試；和 BE-05 的持久 nonce／交易紀錄協調。
- [x] 以驗證後身份作限流，避免可偽造地址繞過；清除未實際驗證的 batchSignature 要求，admin key 比對改為安全固定時間方式。
  > 2026-10-27 更正（FIX_PLAN BP-5）：此項原本勾選時，中介層用的是**未驗證**的地址加來源 IP 總量上限，只是緩解。現在簽發（`auth_macaroon`、`x402_settle`）、
  > 出金與 Gasless 送出在簽名驗證通過後另以 `rateLimiter.assertVerified(routeId, 已驗證地址)` 限流；中介層的未驗證限流保留為第一道總量上限。
  > 其餘只讀端點仍以 IP／未驗證參數限流（不涉及資金）。
- [x] 保持既有公開讀取；證據下載、管理與寫入接口按各自授權保護，不把 D18 擴大解讀。
- [x] 驗收：重送、換簽名編碼、偽造地址、並行請求與 cache 故障不繞過規則；429 可被前端理解且能合理重試。

### TASK-BE-11 — 完整 Exit 挑戰服務

依賴：TASK-IX-04、TASK-BE-04、TASK-BE-06、TASK-BE-07。檔案：`Backend/src/workers/exitChallenger.js`、`Backend/prisma/schema.prisma`、相關鏈上讀取／挑戰介面。

- [x] 以持久 ExitRequest 和分頁遍歷所有進行中 Exit，不只掃前 500 筆；處理未上鏈結算義務與尚在有效期的授權。
- [x] 每項證據先正規化、staticcall／模擬，隔離無效項目；挑戰或緊急結算須符合 PLAN-01 時間窗並優先於一般排程。
- [ ] 保存重試狀態、deadline、tx hash 及最後失敗原因；RPC 錯誤或一筆壞證據不阻斷其他 Exit。
  - 2026-11-14 核對：已完成：持久化 deadline、最後失敗原因與檢查時間，每個 Exit 各自處理，RPC 錯誤或壞證據不阻斷其他 Exit；尚缺：挑戰交易的 tx hash 與重試次數只寫進日誌，沒有存進資料庫。
- [x] 驗收：600 筆 Exit 全部被處理；compact 簽名與待上鏈欠款不能繞過；Gateway 正常情境不讓使用者帶走已授權且應付供應商的款項。

## 7. 階段 3：合約與後端共同改版

本階段以同一版本的 ABI、簽名向量、migration、部署 manifest 與後端驗收。禁止只部署其中一層就宣稱 F16～F20 完成。

### TASK-SC-01 — F16 逐筆授權與鏈上結算紀錄

依賴：TASK-PLAN-01、TASK-BE-02、TASK-BE-06、TASK-BE-18。檔案：`foundry/src/Vault.sol`、`lib/X402Types.sol`、`interface/IVault.sol`、對應測試與後端 ABI／EIP-712 定義。

- [x] 每筆驗證使用者授權、Gateway 圈存附署、Provider UsageReport；前期額外驗證 Gateway 結算附署，後期按 D14 與定案時間窗允許供應商自行提交。
- [x] 寫入以 macaroonId 為鍵的逐筆結算紀錄，保存 F20 所需 user／provider／amount／postedAt 等綁定；限制授權上限、正確收款人、鏈及部署、防重放。
- [x] 費用由合約規則核算；0 元不上鏈；定義逐筆拒絕／跳過事件與回傳，避免一筆錯誤令整批失敗，不能對已結算項再扣款。
- [x] 新版授權結算不受 pause 阻擋，更新 lastSettledAt 與 Exit 所需查證；不保留可繞過逐筆授權的舊角色扣款入口。
- [x] 實測不同 batch 大小、重複／錯簽比例與 gas 上限；提供前後端共用的 SettlementAttestation 向量。
- [x] 驗收：金額守恆且收付款對象正確；錯簽、超額、跨鏈／部署重放、惡意 Gateway、並行代送、pause 與窗口邊界都有反例測試，合法逐筆結算仍可完成。

### TASK-SC-02 — F17 附署者集中管理

依賴：TASK-SC-01。檔案：`foundry/src/Vault.sol`、`ExitManager.sol`、`Dispute.sol`、interfaces 與部署腳本。

- [x] 將 Gateway 附署者判斷統一至設計指定的 Vault 管理來源，避免各合約信任集合分歧。
- [x] 定義新舊 signer 輪替、撤銷、舊憑證有效期與緊急撤銷後義務處理；不能無條件接受所有歷史 key。
- [x] 保留 storage 相容需求，與 BE-16 共用正式憑證格式及向量。
- [ ] 驗收：輪替前後有效憑證在 Vault／Exit／Dispute 得到一致結論；未授權 signer 及不符輪替政策者被拒絕。
  - 2026-11-14 核對：已完成：Vault 與 ExitManager 的輪替、撤銷測試（`test_attestationSigner_rotationKeepsOldValid`、`test_F17_rotatedSigner_oldAttestationStillChallengeable` 等），結算在撤銷後被拒；尚缺：輪替後、撤銷前舊附署仍可結算的測試，以及跨合約一致性的專門測試（Dispute 已不驗附署）。

### TASK-SC-05 — F20 爭議綁定實際結算

依賴：TASK-SC-01。檔案：`foundry/src/Dispute.sol`、`Vault.sol`、interfaces、合約測試。

- [x] 爭議只能針對存在的逐筆結算，檢查提交者、Provider、實付金額與 postedAt；不得憑尚未付款的憑證求償。
- [x] 退款／爭議上限不超過實際結算額，窗口為上鏈後 72 小時；同一項目的重複爭議政策明確且防重複賠付。
- [x] D13 已選逐筆紀錄，不建立 Merkle 證明服務或要求 Provider 取得不存在的 proof。
- [x] 驗收：未付款、錯 user／provider、超額、超時及重複請求被拒；有效小額付款可在邊界內提出爭議。

### TASK-SC-03 — F18 爭議賠付、期限、保證金與雙簽

依賴：TASK-SC-01、TASK-SC-05。檔案：`foundry/src/Dispute.sol`、`Registry.sol`、`Vault.sol`、interfaces 與測試。

- [x] 退款依可用 Provider 餘額再到質押的順序處理；不足部分如實記錄已付／未付與可追蹤結果，不讓爭議永久卡住。
- [x] 保證金 `max(100000, 爭議額最小單位 × 10%)`，明確整數取整；仲裁期 7 天，逾時不退款且退保證金，駁回不得附退款，罰沒款流向可核對。
- [x] 只保留爭議必要金額，處理多筆同時爭議的總保留；解質押期限涵蓋最後結算後的爭議窗口，冷卻中不可恢復 active 繞過限制。
- [x] 實作 D14 衝突雙簽證據驗證／罰沒及防重複罰沒；此項已採納，不能列為可選。
- [x] 驗收：餘額不足、質押不足、仲裁缺席、多爭議、最後一刻結算／解質押、雙簽與證據重放皆有可重現結果；使用者與 Provider 金額相符。

### TASK-SC-04 — F19 Exit、pause 與結算時間窗

依賴：TASK-PLAN-01、TASK-SC-01、TASK-SC-02、TASK-SC-03。檔案：`foundry/src/ExitManager.sol`、`Vault.sol`、`lib/X402Types.sol`、對應測試。

- [x] 按定案時間線處理到期授權、寬限、晚期自行結算及 Exit；避免只用「超過 2 小時」就推論全部義務已解除。
- [x] 正確查驗逐筆結算／challenge 的消耗狀態，防止同一授權重複阻擋退出或已結算仍重複扣款。
- [x] pause 時保留新版授權結算與必要 Exit 路徑，驗證兩者競態以及使用者／供應商權益。
- [x] 驗收：窗口前後一秒、settle／challenge／exit 各種排序、Gateway 失聯、pause／unpause，均不能帶走應付款，也不會永久鎖死無義務資金。

### TASK-SC-07 — USDC 單一資產

依賴：TASK-SC-09、TASK-TST-03。檔案：`foundry/src/Vault.sol`、`interface/IVault.sol`、部署腳本與測試。

- [x] 階段 0 先以部署配置只接受 USDC；合約階段封住加入其他代幣及以錯誤資產入金的路徑。
- [x] 保留必要 storage slots，不能為刪除舊多幣欄位破壞升級布局；若有歷史非 USDC 資料先盤點而非混入同帳。
- [x] 驗收：其他 token 不能換取 USDC 帳面信用或提出 USDC；6 位 decimals 與 API、資料庫、前端一致。

### TASK-BE-15 — F16／F19 後端配套、離線代送與風控

依賴：TASK-PLAN-01、TASK-SC-01、TASK-SC-04、TASK-BE-02、TASK-BE-18、TASK-IX-04、TASK-BE-11。檔案：`Backend/src/workers/settlementPoster.js`、`exitChallenger.js`、API services／routes、`core/eip712.js`、schema、參考提交工具（新增）。

- [x] 編碼新版逐筆結算及前期 Gateway settlement attestation；nonce／簽章持久化，按每筆鏈上紀錄與事件結案，Provider 自行送出也能被識別。
- [x] 區分零額釋放、未回報到期、有效待結算與永久失敗；只有明確永久不能上鏈者按 D22 反向沖銷，暫時 RPC 錯誤不得扣 Provider 損失。
- [x] Gateway 實施 Provider 曝險上限及 Exit 期間停簽／凍結，參數、例外與可重試條件公開；不把風控宣稱為完全無信任。
- [x] 提供受適當 AuthQuery／簽名保護的 Provider 證據匯出與最小參考 CLI。Gateway 正常時下載並持久保存全部證據，再停止 Gateway，供應商按時間窗自行提交。
- [ ] 更新 demo fixture、三方帳本投影與永久失敗恢復流程；對缺歷史 Provider 簽章的舊義務提供可行結清方案。
  - 2026-11-14 核對：已完成：D22 永久失敗的沖銷與測試（e02）、dev-stack 示範資料；尚缺：缺歷史 Provider 簽章的舊義務的結清方案與演練（目前只有 Runbook「在舊部署上了結」的說明）。
- [ ] 驗收：Gateway 離線仍可用預存證據完成合法結算；前後期、雙方同時代送、零額、Exit 及永久拒絕都只產生一次正確帳本效果。
  - 2026-11-14 核對：已完成：離線結算與前後期（e11、e12）、零額（e02）、Exit（e10）、永久拒絕（e02）各自的整合測試；尚缺：供應商與 Gateway 同時代送同一筆、只產生一次帳本效果的測試。

### TASK-BE-16 — F17 ECDSA 支付憑證與遷移

依賴：TASK-SC-02、TASK-BE-08、TASK-BE-06。檔案：`Backend/src/core/macaroon.js`、`core/eip712.js`、issuance／x402 介面、OpenAPI、Provider 參考驗證器。

- [x] 實作正式 ECDSA PaymentPayload 與驗證規格，使 Provider 無须共享 Gateway 秘密即可驗證；區分 Privy 登入與協議逐次簽名。
- [x] 對齊 scheme、欄位、bytes32 ID、domain 與 SC-02 signer 輪替政策，明示本階段 EOA 限制。
- [x] 停止發行舊格式前盤點未完成義務；HMAC root 的移除依實際到期、結算、爭議與 Exit 證據保留需求，不僅等待一小時就刪除。
- [x] 驗收：第三方參考程式能驗證合法憑證；竄改或跨部署重放失敗；舊格式退出／結清與新格式並行切換有測試和範例。

### TASK-BE-17 — F18／F20 爭議 API 與帳本配套

依賴：TASK-SC-03、TASK-SC-05、TASK-BE-07、TASK-BE-15。檔案：`Backend/src/api/routes/index.js`、爭議 service（新增）、Indexer handlers、schema、OpenAPI。

- [x] 補齊結算紀錄、可爭議額、鏈上期限、證據、bond、處理結果的讀取 API，金額以字串最小單位回傳。
- [x] 提供必要的 calldata／參數準備規格，使用者可自行送鏈；治理裁決依既有治理權限直接操作，不新增 Gateway 必經信任依賴。
- [x] 準確鏡像 paid／unpaid、退款、罰沒及爭議保留；多個事件及多筆爭議不能重複扣除可用額。
- [x] 驗收：API 與鏈上紀錄／時間戳一致；仲裁逾時、部分賠付、餘額不足及出金與爭議競態皆能結案並對帳。

## 8. 前端 A：既有介面串接

保留頁面結構、排版、視覺與元件風格；不做設計系統、動畫或行銷改版，不增加本來不存在的交易功能頁面。登入、錢包識別、真實數據與必要的失敗／等待狀態是本階段工作。每個任務以原前端計畫的對應 A 編號追蹤。

| 前端相依 | 統一任務 | 範圍 |
|---|---|---|
| B1 CORS | TASK-BE-09 | 必要 |
| B2 meta | TASK-BE-09、TASK-OPS-02、TASK-SC-09、TASK-IX-03 | 必要，包含真實同步語意 |
| B3 port／環境 | TASK-BE-09、TASK-FE-A1 | 必要 |
| B4 部署與示範活動 | TASK-SC-09、TASK-TST-01；新版由 TASK-BE-15／16 更新 | 必要，證明資料來源 |
| B5 月份統計 | 後續清單 | 本階段不納入 |
| B6 Provider metadata | 後續清單 | 本階段不納入 |

### TASK-FE-A1 — 環境與鏈設定

依賴：TASK-BE-09、TASK-OPS-02。檔案：`frontend/libs/config.ts`、`libs/chains.ts`（新增）、`config/env.example`、前端環境範例。
對照：前端設定 → `GET /v1/meta` → 部署 manifest／Gateway chain config。

- [ ] API base 設為包含 `/v1` 的實際地址；Base Sepolia 預期 chainId 84532；驗證 Privy App ID 設定，公開環境變數不放秘密。
  - 2026-11-14 核對：已完成：`libs/config.ts` 與範例設定都含 `/v1`、預設 84532，註明公開變數不放秘密，`config.test.mjs` 有對應測試；使用者 2026-11-14 已在開發機設定 Privy App ID 並實際登入，確認可用；尚缺：實際部署的 Gateway 位址。
- [x] 地址與部署版本由 meta 取得；啟動比對鏈、USDC decimals 與部署資訊，不硬編碼合約地址。
- [x] 缺參數／錯鏈／meta 不可用時顯示明確狀態並暫停業務數據，避免顯示另一環境餘額；這是必要串接提示。
  - 2026-11-14 核對：`libs/environment.ts` 判定設定錯誤、無法連線、錯鏈、meta 無效、部署不符與離線，只有 ready 時才送業務查詢（`useConsole.ts`），`EnvironmentNotice` 有原因與重試鈕；單元測試在 `config.test.mjs`、`deployment.test.mjs`，Gateway 停機畫面已在瀏覽器實看。
- [ ] 驗收：正確設定可讀 meta；換錯 chainId、漏 URL、後端停機與重新部署均有可預期結果，修正後可重試。
  - 2026-11-14 核對：已完成：真實 meta 讀取與函式層的錯鏈判定（`gateway.integration.mjs`「A1 /meta…」），Gateway 停機畫面；尚缺：錯 chainId、漏 URL、重新部署在瀏覽器上的實看與重試。

### TASK-FE-A2 — Wallet／Email 登入與帳戶、網路切換

依賴：TASK-FE-A1。檔案：`frontend/js/components/AppProviders.tsx`、`libs/hooks/useActiveWallet.ts`（新增）、`index_html/layout.tsx`、`js/components/Navbar.tsx`、`index_html/login/page.tsx`。
對照：既有登入／導覽列按鈕 → Privy／EOA wallet → active address／chain；本階段不新增 Gateway session 認證。

- [ ] 依實際安裝 Privy 版本接 Wallet＋Email，驗證允許來源及嵌入式錢包；App ID「已有設定」仍需實測。必要時將 viem 列為直接依賴。
  - 2026-11-14 核對：已完成：`AppProviders.tsx` 設定 Wallet＋Email 登入與只允許 EOA，viem 已列為直接依賴；使用者 2026-11-14 已以實際的 Privy App ID 登入，確認可用；尚缺：Wallet 與 Email 兩種登入、允許來源與嵌入式錢包逐項實測並留下紀錄。
- [x] 明確取得使用者目前選用錢包；不在未驗證排序語意時假設 `wallets[0]` 永遠是當前帳戶。對 ERC-1271／不支援錢包清楚說明限制。
  - 2026-11-14 核對：`libs/wallet-select.ts` 依 Privy 1.99.1 原始碼定出選擇順序，不依賴 `wallets[0]`（`wallet-select.test.mjs`）；合約錢包的限制說明由 `WalletNotice`、`WalletControl` 顯示。真實錢包下的行為屬於本任務的驗收項。
- [x] 綁定連線、中斷、切鏈；顯示地址／網路、pending 防重複觸發。取消登入留在原頁，拒絕切鏈維持可理解狀態。
  - 2026-11-14 核對：`useActiveWallet.ts` 處理登入、切鏈、中斷的 pending 與防重複，取消登入不算錯誤，拒絕切鏈標為 rejected；`WalletControl` 顯示地址、網路與這些狀態。真實錢包的切鏈與拒絕屬於本任務的驗收項。
- [x] 快取鍵包含鏈、部署與地址；切換／登出取消舊請求、清空相關資料，不以舊地址 placeholder 顯示新帳戶。
  - 2026-11-14 核對：`libs/query-keys.ts` 的帳戶資料鍵含 chainId、Vault 與地址；換帳戶時 `cancelQueries` 加 `removeQueries`（`useActiveWallet.ts`），前端沒有使用 `placeholderData`／`keepPreviousData`；測試在 `query.test.mjs`。
- [ ] 驗收：Wallet、Email、取消、兩帳戶來回、錯鏈／拒絕切鏈、登出重登；刻意延遲舊回應也不能污染新帳戶畫面。
  - 2026-11-14 核對：未完成：還沒有以真實錢包或 Email 走過任何一項（BACKLOG FE-ACC-02、03）。

### TASK-FE-A3 — API client、型別、金額與 React Query

依賴：TASK-FE-A1。檔案：`frontend/libs/api/{client,types,errors}.ts`、`libs/format.ts`、`libs/hooks/`（新增）、`package.json`。
對照：各頁 hooks → OpenAPI 中實際 GET endpoints → 後端已確認的 PG／Redis 投影／鏈上來源。

- [x] 接入 React Query，定義 request／response、錯誤 `{ code, message, requestId }`、10 秒 timeout、AbortController、429 Retry-After 與有限重試。
- [x] 金額 JSON 使用字串，計算用 BigInt；USDC 6 decimals，處理超大值、精度、0、null、秒級時間戳與 ISO。禁止浮點計算資金或把未知當 0。
- [x] 建立 meta、user balance／credential count、providers、provider profile／balance hooks，驗證分頁結構與地址格式。
- [x] 設定符合限流的輪詢／焦點刷新（初始可用 balance 15 秒、meta／providers 60 秒），隱藏分頁暫停非必要輪詢，估算整頁總請求數。
- [ ] 驗收：真實 API 成功、404、429、500、斷網、超時、非預期回應都有預期結果；重試不形成請求風暴，精度與快取隔離通過。
  - 2026-11-14 核對：已完成：真實的成功、404（少了 `/v1`）、429（帶 Retry-After），重試上限與請求預算的單元測試；尚缺：真實的 500、逾時、斷網與非預期回應。

### TASK-FE-A4 — 使用者 dashboard 真實資料

依賴：TASK-FE-A2、TASK-FE-A3、TASK-BE-01、TASK-IX-02、TASK-IX-05、TASK-TST-01。檔案：`frontend/index_html/dashboard/page.tsx`、對應 `lang/` 文案。
對照：可用餘額／圈存 → `GET /v1/user/{addr}/balance`；憑證總數 → `GET /v1/user/{addr}/macaroons?pageSize=1`；進行中憑證 → balance.activeMacaroons。

- [ ] 替換三張卡片靜態數字：「錢包餘額」改「可用餘額」、「本月 API 呼叫」改「憑證總數」、「有效 API Key」改「進行中憑證」。不新建 API Key 系統。
  - 2026-11-14 核對：不適用。2026-10-14 改版後，三張卡片改為四格的「Vault 餘額」（`BalanceOverview.tsx`）：可用餘額是主數字，進行中與累計憑證數是小字，都取自真實 API；「本月 API 呼叫」「有效 API Key」已不存在，也沒有建立 API Key 系統。
- [ ] 必要小字呈現圈存／鏈上餘額與資料狀態；區分未登入、loading、empty、error、合法零餘額。不能由 balance=0 推論從未入金。
  - 2026-11-14 核對：已完成：圈存與鏈上餘額各一格，未登入、載入、錯誤、未知（顯示「暫時無法取得」）與合法 0 都有區分，沒有從 0 推論「從未入金」；尚缺：憑證總數查詢失敗時小字直接消失，沒有錯誤提示。
- [ ] 以 B4 fixture 驗證入金、簽發、回報、到期導致的數值變化；先確認資料來源帳本已修正，再接受畫面結果。
  - 2026-11-14 核對：已完成：`gateway.integration.mjs`「A4 入金 → 簽發 → 回報」驗證資料層的數值隨 Indexer 套用而更新；尚缺：到期情境，以及卡片畫面的實看。
- [ ] 驗收：入金 1 USDC、圈存與回報後各卡片符合帳本；Indexer 尚未套用不提前增加；換帳戶、API 失敗及重試均無靜態成功數字。
  - 2026-11-14 核對：已完成：資料層的帳本一致、Indexer 套用前不提前增加；尚缺：登入後的卡片畫面、換帳戶與 API 失敗的實際驗收。

### TASK-FE-A5 — Provider 清單真實資料

依賴：TASK-FE-A3、TASK-IX-01、TASK-IX-05、TASK-TST-01。檔案：`frontend/index_html/providers/page.tsx`、`js/data/providers.ts`、對應文案。
對照：既有卡片 → `GET /v1/providers` → Registry／Indexer Provider 投影。

- [x] 移除頁面對 mockProviders 的業務依賴；名稱顯示有效 endpoint hostname 及縮寫地址，tags 有值才顯示，不捏造名稱／分類。
  - 2026-11-14 核對：`js/data/` 與 mockProviders 已移除；`ProvidersView.tsx` 名稱用 endpoint hostname，取不到時用縮寫地址，壞的端點顯示「端點格式無效」；tags 依 2026-10-27 的決定不顯示，留待 B6。
  > 2026-10-27 改回未勾（FIX_PLAN FP-8）：mock 依賴已移除、名稱與地址照常顯示，但後端沒有任何寫入 `tags` 的來源（Registry 沒有此欄位），
  > 因此決定**不顯示**標籤，而不是「有值才顯示」。要顯示標籤需先有 B6 Provider metadata 的規格與安全抓取。
- [x] 價格欄改「質押」並按 USDC 格式顯示，鏈取實際 chainId；isActive 表示註冊／支付可用狀態，不宣稱服務端健康或人工審核。
- [x] 保留既有卡片與版面；若僅顯示前 24 筆，正確提示總數及顯示範圍，不以新分頁頁面擴張範圍。空清單與失敗分開，錯誤不得回退 mock。
- [ ] 驗收：鏈上註冊、罰沒、停用後，在 Indexer 同步加一個輪詢週期內反映；無錢包也能查詢，壞 URL 不致整頁崩潰。
  - 2026-11-14 核對：已完成：瀏覽器實看過真實註冊與解質押後移除，無錢包也能查詢；尚缺：罰沒、暫停後的畫面，真實環境的壞 URL，以及反映時間的量測。

### TASK-FE-A6 — Provider dashboard 真實資料

依賴：TASK-FE-A2、TASK-FE-A3、TASK-BE-01、TASK-IX-02、TASK-IX-05、TASK-TST-01。檔案：`frontend/index_html/provider-dashboard/page.tsx`、`lang/pages.ts`、相關語系。
對照：profile → `GET /v1/providers/{addr}`；收益／餘額／憑證 → `GET /v1/provider/{addr}/balance`。

- [x] 「本月收益」改累計收益並標示含待上鏈；「活躍用戶」改進行中憑證；「註冊服務」改為鏈上資金資訊，不把單地址註冊捏造成服務數。
  - 2026-11-14 核對：`ProviderDashboardView.tsx` 的四格是可提領（或鏈上餘額）、待上鏈收益、累計收益（小字「含待上鏈收益；爭議退款後扣減」）、進行中憑證，沒有把註冊捏造成服務數。
- [x] 實作時若來源只有 onChainBalance，標籤用「鏈上餘額」；只有後端已扣除圈存／爭議保留等限制並明確給出可提領值，才用原前端草案的「鏈上可提領」。這是資料語意修正，不增加功能。
  - 2026-11-14 核對：後端回傳 `withdrawableBalance`（available 減 disputeReserved）時標籤用「可提領」，否則用「Vault 鏈上餘額」（`ProviderDashboardView.tsx`）。
- [x] profile 404 顯示未註冊空狀態，與 API 失敗區分；冷卻中顯示實際期限，移除描述中的 API Key。
  - 2026-11-14 核對：`libs/api/errors.ts` 要求 404 且 `code=40402` 才判為未註冊，其他錯誤另外顯示，冷卻顯示實際期限，描述中已沒有 API Key；真實的 404＋40402 由 `gateway.integration.mjs` 驗證。
- [ ] 驗收：未註冊、註冊零收益、0.4 USDC 回報未上鏈／已上鏈及退款都正確；BE-17 完成後重驗收益、保留額與標籤，換帳戶不殘留。
  - 2026-11-14 核對：已完成：資料層的未註冊、上鏈前後的可提領與冷卻（`gateway.integration.mjs`）；尚缺：退款情境、卡片畫面實看、換帳戶，以及 BE-17 之後的重驗。

### TASK-FE-A7 — 同步、失敗與重試狀態

依賴：TASK-FE-A3、TASK-BE-09、TASK-IX-03。檔案：現有 dashboard／Provider 頁與必要最小狀態元件、meta hook。
對照：既有頁面狀態 → `GET /v1/meta`＋query 更新時間 → safe／連續套用進度及 gaps。

- [x] 顯示資料所屬鏈／部署、已套用區塊、safe 進度、落後／缺口／服務不可用及最後更新時間；不同來源進度不可混成已同步。
- [x] 區分請求送出、交易已確認、後端已套用與畫面已更新；本階段交易由測試腳本發出，不因此新增交易 UI。
  - 2026-11-14 核對：讀取頁的 `SyncStatus` 分開顯示已套用區塊、safe、Indexer 回報時間與畫面取得時間；改版後的交易流程由 `useTxFlow` 把簽名、交易確認、Gateway 同步分成不同步驟。真實錢包尚未實測（見本任務的驗收項）。
- [x] 斷網或 RPC 未知不能顯示 0／完成，舊資料若保留須明確標為過期；提供合理重試並防止重複請求。
  - 2026-11-14 核對：未知值顯示「暫時無法取得」而不是 0（`BalanceOverview.tsx`），舊資料由 `data-view.ts` 與 `QueryFootnote` 標示過期，重新整理用 `cancelRefetch:false` 避免重複請求（`query.test.mjs`）；RPC 中斷時為 null 由 `gateway.integration.mjs` 驗證。
- [ ] 驗收：暫停 Indexer、注入死信缺口、Gateway 停機、RPC 出錯、重組、恢復追上後，每種狀態可識別；數值更新必須等實際資料已到達。
  - 2026-11-14 核對：已完成：Indexer 停止、事件缺口、Gateway 停機的畫面已在瀏覽器實看；尚缺：重組、RPC 出錯與恢復追上後的畫面實看（目前只在 API 層驗證）。

## 9. 階段 4：營運、治理與文件

### TASK-SC-08 — 治理可見性與升級門檻

依賴：TASK-TST-03、TASK-IX-04。檔案：各合約 `_authorizeUpgrade`／owner／角色管理、storage 快照、治理文件與部署配置。

- [x] 本階段：列清 owner、升級者、仲裁者、signer、角色管理及其對資金的影響；Index／告警能觀察升級與權限變更。
- [x] 本階段：新版 storage layout 與基準比對，記錄因測試網重新部署可接受的差異；不可由此推論主網可安全升級。
- [ ] 主網門檻：部署並驗證 timelock ≥ 實際 Exit 窗口＋2 小時寬限，驗證治理交接／緊急路徑無旁路；決定的多簽／兩步 owner 交接策略須演練。
  - 2026-11-14 核對：未完成：沒有 timelock 合約或部署腳本，`/meta` 回報 `governance.timelock: false`；多簽或兩步 owner 交接也沒有演練。
- [ ] 驗收：測試網明確揭露治理信任且變更可見；主網子項未完成就保留未完成，不以測試網豁免勾掉整項主網要求。
  - 2026-11-14 核對：未完成：測試網的揭露（`/meta.governance`）與治理事件鏡像、告警已有，但沒有讀取治理事件的 API；依原文，主網子項（上一項）沒完成就不勾。

### TASK-SC-12 — 主網 UUPS 升級的資料遷移（2026-10-29 審查 R-8；主網阻擋項）

依賴：TASK-SC-08、FIX_PLAN 階段 3（596b91d、9ce1d5e）。檔案：`foundry/src/ExitManager.sol`、`Dispute.sol`（reinitializer 或相容邏輯）、升級腳本與演練紀錄、`Backend/docs/Runbook_v3_Cutover.md` §3.1。

- [ ] 決定作法：資料遷移（reinitializer 依事件重建 `_outstandingChallenged`、`_challengeInfo`、`_challengedIds`、`_disputeRefunded`）、相容邏輯，或升級前置條件（沒有進行中的 Exit 與相關的已結案爭議）。
  - 2026-11-14 核對：未完成：三種作法已列在 Runbook §3.1，還沒選定；合約裡沒有 reinitializer 或遷移邏輯。
- [ ] 實作並以 fork 或測試網演練：升級前建立進行中的 Exit（含挑戰）與已結案的爭議，升級後領取與雙簽補償的金額與升級前規則一致、不多付。
  - 2026-11-14 核對：未完成：沒有升級腳本，也沒有演練紀錄。
- [ ] 驗收：未完成前不得以 UUPS 升級主網既有部署；測試網依 D21 重新部署，不以本項豁免。
  - 2026-11-14 核對：未完成：依賴上兩項；這是要持續遵守的限制。

### TASK-BE-13 — 簽名金鑰與角色分離

依賴：TASK-SC-02、TASK-BE-16。檔案：`Backend/src/signer/index.js`、`core/config.js`、密鑰設定與輪替 runbook。

- [x] 本階段：區分結算／出金／附署等角色，檢查環境禁用不合理共用 key，log 不含秘密，簽署內容可稽核。
- [ ] 本階段：建立新舊 signer 輪替與應急撤銷演練，等待實際未完成憑證、爭議及 Exit 證據義務，不能只等憑證 TTL。
  - 2026-11-14 核對：未完成：合約層有輪替與撤銷的單元測試，但 Runbook 沒有輪替與應急撤銷的程序，也沒有演練；後端只有一把附署金鑰。
- [ ] 主網門檻：獨立簽名服務／KMS 等隔離方案、最小權限、存取審計與 key 遺失／外洩處置完成並驗證；普通 env 私鑰不作最終主網方案。
  - 2026-11-14 核對：未完成：`signer/index.js` 從環境變數讀三把私鑰，沒有 KMS 或隔離的簽名服務。
- [ ] 驗收：未授權請求不能簽名；輪替不讓舊合法義務失效或新簽章被拒；秘密不進版控與輸出。
  - 2026-11-14 核對：已完成：三把金鑰角色分離並在啟動時檢查，秘密沒有進版控；尚缺：輪替演練（舊義務不失效、新簽章不被拒），以及「未授權請求不能簽名」的驗收紀錄。

### TASK-BE-14 — 每小時多批結算與吞吐

依賴：TASK-BE-04、TASK-BE-15。檔案：`Backend/src/workers/settlementPoster.js`、`workers/index.js`、排程配置與 metrics。

- [x] 維持每小時觸發；一次執行用多批處理當輪可處理的積壓，batch size 由新版實測 gas 決定，不假定固定 500 筆可行。
- [x] 以穩定排序／游標、執行時間與重試上限防止無限迴圈；壞項目不反覆擋住隊首，並行排程只能由一個有效 owner 處理。
- [ ] 提供 backlog 數量／最老時間、處理速率、失敗原因、unknown transaction 及續跑位置。
  - 2026-11-14 核對：已完成：`/admin/metrics` 有待結算數量與總額、送出中、在途交易、死信與上次上鏈時間；尚缺：最老待結算時間、處理速率、失敗原因統計與續跑位置。
- [ ] 驗收：建立 1,200 筆以上積壓，當輪分批處理；中途重啟可續跑且不重扣，永久壞項有獨立狀態，緊急 Exit 不等待下一小時。
  - 2026-11-14 核對：已完成：120 筆分批（e06）、緊急 Exit 立即上鏈（e10、`urgentOnly`）、永久壞項有獨立狀態；尚缺：1,200 筆以上的積壓，以及中途重啟續跑不重扣的測試。

### TASK-OPS-03 — 監控、備份與故障操作

依賴：TASK-IX-02、TASK-IX-03、TASK-BE-12、TASK-BE-14。檔案：workers／Indexer metrics、維運配置與 runbook（新增／調整）。

- [ ] 本階段：建立可被實際接收的告警，涵蓋 Indexer lag／gaps、Outbox 死信、未知交易、對帳差額、Exit／仲裁 deadline、治理變更與結算積壓。
  - 2026-11-14 核對：已完成：`core/alerts.js` 把 alert 級事件送到 `ALERT_WEBHOOK_URL`，涵蓋死信、重組、對帳差額、治理事件、結算未知或被拒；尚缺：Indexer 落後、Exit／仲裁期限、結算積壓的告警。
  > 2026-10-27（FIX_PLAN BP-6）：已有接收端：`ALERT_WEBHOOK_URL`（`src/core/alerts.js`，依 `ALERT_THROTTLE_SECONDS` 節流），涵蓋 worker／Indexer 的 alert 級日誌、
  > 對帳差額與暫停、Exit 放款超過帳本、出金滑動窗（改存 Redis，多行程共享、重啟不歸零）。Exit／仲裁 deadline 的主動提醒與治理事件的讀取 API 仍未做，此項維持未勾。
- [x] 本階段：提供死信查詢／安全重放工具、RPC 故障判斷、Redis AOF／備份設定、PG 備份與恢復演練；設定明確告警與恢復條件。
  > 2026-10-27 更正（FIX_PLAN BP-6）：此項勾選時「告警」只是 `console.error` 的 JSON、沒有接收端；接收端見上一項的說明。
- [ ] 主網門檻：HA、備援 RPC、權限隔離、容量與 RPO／RTO 指標，演練切換過程不降級 finality 或重送資金效果。
  - 2026-11-14 核對：未完成：沒有 HA、備援 RPC 或 RPO／RTO 的實作與演練。
- [ ] 驗收：刻意製造停擺／死信／差額能收到可追查告警，修復後回復正常；備份實際還原並對帳，不只確認檔案存在。
  - 2026-11-14 核對：已完成：PG 備份實際還原後對帳（e07），對帳差額與死信的暫停與恢復（e13），BP-4 告警實際送到 webhook（e13）；尚缺：停擺告警，以及死信與差額的告警被接收端收到的驗證。

### TASK-DOC-01 — 同步規格、狀態與對外說明

依賴：無。性質：隨各任務維護，最終由 TASK-REL-02 驗收。檔案：`Backend/docs/`、`frontend/docs/`、README、環境與部署文件。

- [ ] 更新 OpenAPI、Redis schema、EIP-712 向量、架構／介面、純支付計畫、F1～F20 狀態與 Provider 參考流程，補 F5 遺漏。
  - 2026-11-14 核對：已完成：OpenAPI、Redis 結構、EIP-712 向量、總設計文件與 F16～F20 狀態（2026-11-08～11-14）；總設計文件 §12.0、§15.2 的 F5 條目已於 2026-11-14 補上；尚缺：純支付改版規劃的更新。
- [ ] 區分已實作／已驗證／待做／停用，記錄 D1～D22 已採納；原審查作歷史證據，增列實作解決位置，不覆寫舊證據成「本次已驗證」。
  - 2026-11-14 核對：已完成：總設計文件逐節標示狀態，協議規格記錄 D1～D22；`System_Review_and_Plan.md` 已於 2026-11-14 註記 D1～D22 已採納並指向 TODO 的交付紀錄；尚缺：在各發現旁增列實作解決位置。
- [x] 說明 EOA／USDC／單 L2、公開資料隱私、治理權限、Gateway 風控／仲裁信任及 Gateway 失聯路徑的限制。
- [ ] 對照 F1～F15 再驗證受此次修改影響的部分；F16～F20 以合約和後端共同證據更新。前端既有行銷／白皮書誇大文案另外列為後續內容工作。
  - 2026-11-14 核對：已完成：總設計文件的 F1～F20 現況欄，F16～F20 附合約與後端證據，前端文案另列後續；F5 條目已於 2026-11-14 補上；尚缺：F1～F15 受影響部分的實測證據（目前是讀程式判斷）。
- [ ] 驗收：文件範例能在指定測試環境執行，API／ABI／簽名與程式一致；不存在把已凍結跨鏈、Gas 或未完成 UI 標成可用的交付說明。
  - 2026-11-14 核對：已完成：`npm test` 檢查 ABI 與 OpenAPI 一致，有跨語言 EIP-712 向量，總設計文件揭露測試網合約版本；尚缺：文件範例在指定測試環境實際執行的證據。

## 10. 遷移、切換與總驗收

### TASK-REL-01 — 資料遷移與測試網切換 runbook（新增）

依賴：TASK-BE-02、TASK-BE-05、TASK-BE-07、TASK-BE-12、TASK-BE-15、TASK-BE-16、TASK-BE-17、TASK-IX-03、TASK-SC-07、TASK-SC-09。檔案：版本化 migration／對帳／切換腳本與部署 runbook（新增）。

- [x] 盤點舊鏈／部署／PG／Redis、未完成憑證、缺失簽名、pending withdrawals、unknown／FAILED batches、爭議、Exit、跨鏈或代付歷史義務；定義每一類遷移／結清／保留處理。
- [x] 備份並生成只讀 dry-run 差異報告，固定區塊與停止寫入的邊界。不能假設資料庫可清空，也不能假設舊憑證等 TTL 就沒有後續義務。
- [ ] 切換順序：停止新增操作的 producer → 在可驗證的 consumer 正常工作時排空／查清隊列 → 記錄剩餘未知項 → 停止舊寫入者 → 遷移／校正 → 啟動新版本驗證。不能先停所有 worker 再宣稱已排空。
  - 2026-11-14 核對：已完成：Runbook §2 寫明切換順序，`rel01-migration` 涵蓋盤點、schema 升級、遷移與 v3 從 0 啟動，測試網換部署時舊部署以正常流程收尾；尚缺：在帶未完成項目的資料上依此順序演練並留下紀錄（含 consumer 仍在運作時排空）。
- [ ] 測試網重新部署並產出新 manifest／DB 範圍；保留舊部署供原義務結清或依既定 Exit 取回。新舊資產不自動搬移、不憑空重記入金。
  - 2026-11-14 核對：已完成：2026-10-05 依此原則重新部署，舊 manifest 與證據封存、新資料庫名稱帶部署區塊；尚缺：把 2026-10-27 之後的合約部署上去（FIX_PLAN §7.6），產出新 manifest 與資料庫範圍。
- [ ] 新版各層一起切換，重跑 demo 與前端 A 驗收；恢復方案明確區分向前修復、唯讀／停寫及可安全回退的相容部分。禁止重啟已知會重複記帳的舊 writer 作為通用 rollback。
  - 2026-11-14 核對：已完成：Runbook §2 的回退規則（向前修復、以備份還原到新資料庫、禁止重啟 v2 寫入者）；尚缺：新版合約部署後各層一起切換，並重跑 demo 與前端 A 驗收。
- [ ] 驗收：帶歷史資料及未完成交易的副本演練完整流程，逐帳戶差異能解釋且恢復後守恆；保存 dry-run、遷移輸出、部署 manifest 與測試結果。
  - 2026-11-14 核對：已完成：本機以模擬的 v2 資料演練盤點、遷移與新帳本從 0 起算（`rel01-migration`），e07 演練備份還原；尚缺：以真實歷史資料副本演練、逐帳戶差異說明，以及保存 dry-run 與遷移輸出。

### TASK-REL-02 — 分範圍交付與驗收證據（新增）

依賴：TASK-REL-01、TASK-TST-02、TASK-TST-03、TASK-SC-06、TASK-SC-10、TASK-SC-08、TASK-BE-13、TASK-BE-14、TASK-OPS-03、TASK-DOC-01、TASK-FE-A4、TASK-FE-A5、TASK-FE-A6、TASK-FE-A7。
說明：上述含主網子項的任務，測試網 gate 只要求其「本階段」子項；其餘明列未完成。主網 gate 必須補齊全部主網子項，不可合併標為已完成。

- [ ] **後端／合約 gate**：原 40 項任務的本階段內容逐項核對證據，沒有遺漏 P0／未處理高風險義務；所有簽名、生產者／使用者、事件及狀態機一致。
  - 2026-11-14 核對：已完成：大部分任務有本機整合測試，部分有測試網證據；尚缺：§4～§9 仍有未勾選的本階段子項，而且要在新版合約上取得證據。
- [ ] **真實流程 gate**：完成下表 E1～E12，包含 Gateway 不可用及重新啟動，不僅正常流程；結果能對照鏈／PG／Redis。
  - 2026-11-14 核對：已完成：E1～E11 本機通過，大部分在 Base Sepolia（舊版合約）重現並有三方對帳，t03 驗過 Gateway 不在線時供應商自行結算；尚缺：E12，重組、仲裁逾時、Exit 期間由 Gateway 送挑戰的測試網證據，以及在新版合約上重跑。
- [ ] **前端 gate**：A1～A7＋必要 B1～B4 通過真實環境驗收；新版部署後重測 A4／A6／A7。B5／B6、新交易頁與主網條件不列為前端 A 的完成要求。
  - 2026-11-14 核對：未完成：A1～A7 的真實錢包與真實 Gateway 驗收（BACKLOG FE-ACC-01～04），以及新版部署後重測 A4／A6／A7。
- [ ] **切換／恢復 gate**：REL-01 演練通過，沒有以未知交易直接退款或以清庫處理帳本差異；已確認簽名、角色、私鑰與公開變數界線。
  - 2026-11-14 核對：已完成：Runbook 禁止清庫與以未知交易退款，服務啟動時核對三把金鑰不同、角色與凍結模組；尚缺：REL-01 演練通過，以及 signer 輪替演練。
- [ ] **證據 gate**：保存版本、環境、日期、精確命令、通過／失敗／未執行結果及限制；未驗證項不得標通過。交付說明區分「前端 A 完成」「測試網全系統完成」「主網尚未開放」。
  - 2026-11-14 核對：已完成：§13～§17 每輪都記錄 HEAD、命令、結果與限制，測試網證據在 `Backend/test/testnet/evidence/`；尚缺：依三個範圍分開寫的最終交付說明，以及新版部署後的證據。
- [ ] **主網 gate（後續）**：SC-08 timelock／storage 升級、BE-13 隔離簽名、OPS-03 HA／恢復、治理與遷移演練全部完成，再依當次授權規劃正式上線。本次採納不授權主網操作。
  - 2026-11-14 核對：未完成：timelock、storage 升級遷移（SC-12）、隔離簽名、HA 與治理演練都還沒做。

### 必要端到端與故障驗收矩陣

| 編號 | 情境 | 預期結果／主要任務 |
|---|---|---|
| E1 | 註冊 → 入金 → 簽發 → 用量回報 → 上鏈 → 查詢／出金 | 款項、費用與收付款對象正確；BE-01～05、BE-15／16、SC-01、前端 A |
| E2 | 0 元、無回報到期、期限邊界 | 圈存依定案規則單次釋放；零額不上鏈，不卡其他項；PLAN-01、BE-01／04／15 |
| E3 | 重複 UUID、多 worker、Outbox 重放、進程中斷 | 不破壞他人 hold、不重記且可恢復；BE-01／02／03、IX-02 |
| E4 | 已廣播但 RPC 回應遺失／交易替換 | 保留待查／追蹤原交易，不另組批重收；BE-04／15 |
| E5 | 同額出金逆序、nonce 回收、RPC 未知 | 配對該筆 nonce，只回收確定未用者一次；BE-05／10 |
| E6 | 無 User 列的 Provider Exit、毒化事件、大量憑證 | 不永久停擺；缺口可見、修復回放不重記；IX-01／02／04／05 |
| E7 | Redis 遺失、PG 恢復、重建三方帳本 | 歷史已消費不加回，持續義務保留，差額可解釋；BE-02／12、REL-01 |
| E8 | 入金／結算／退款重組，safe 不可用 | 正確撤銷重放，不靜默降低確定性；IX-03、FE-A7 |
| E9 | 超額／未付款爭議、供應商不足、仲裁逾時、雙簽 | 不超付、不永久卡住，保證金與罰沒一致；SC-03／05、BE-17 |
| E10 | 使用者 Exit 與待結算競態、pause、600 筆 Exit | 應付債務不可帶走、合法退出可完成；BE-11、SC-01／04 |
| E11 | Provider 先下載證據 → Gateway 停機 → 寬限後自行送鏈 | 無在線 Gateway 仍可驗簽與完成；BE-18／15、SC-01／03／04 |
| E12 | 錢包切換、錯鏈、斷線、Indexer 缺口、部署切換 | 無跨帳戶殘留，未知不顯示 0 或成功；FE-A1～A7 |

2026-11-14 的狀態（結果見 §13「E1～E12（本機）」與 §14）：

- E1～E11 本機通過；E1～E8、E9 的自動結案、E10 的無挑戰 Exit、E11 已在 Base Sepolia 驗證，但都是 2026-10-05 的舊版合約。
- 重組、仲裁逾時、Exit 期間由 Gateway 送挑戰，只有本機證據。
- E12 部分完成：缺錢包切換、錯鏈與登入後的畫面。
- 本機另有 e12～e14（分批自行結算、風控、真實節點的交易池），補充 E3、E4、E11，不在上表中。
- 2026-10-27 之後的合約修正尚未在測試網重跑。
- 2026-11-19 補註：2026-11-18 已以含修正的合約重新部署並重跑 t01、t02、t04～t06（§18）與部分 t03（§19.9）；上面各項的測試網缺口仍以 §18、§19.9 為準。

### 實際執行時的命令與證據規則

- 後端：先核對 `Backend/package.json`，執行適用的 `npm test`；新增真實整合入口後記錄確切 `npm run …` 指令及資料庫／Redis／鏈版本。現有 mock 測試結果單獨列出。
- 合約：在 `foundry/` 執行適用的 `forge test`、gas／coverage／不變式測試，保存針對資金與競態的測試結果；歷史測試數量與覆蓋率不能代替本次結果。
- 前端：在 `frontend/` 執行 `npm run build` 及真實瀏覽器串接案例；記錄帳戶、chainId、部署版本、交易 hash、meta／API 及畫面預期。build 通過只代表建置成功。
- 文件任務：檢查任務覆蓋、相依、相對連結與決策一致性即可；本次不要求啟動系統或執行整套產品測試。

## 11. 後續階段清單（不混入本階段前端驗收）

以下是保留的產品工作，不因「採納推薦」自動取得實作授權。各項的實際進度見下方的「2026-11-14 核對」。

> 2026-10-27 註（FIX_PLAN「文件過時」）：下列前四項的頁面已在 2026-10-14 的前端改版中實作（同鏈與 Gasless 入金、Zap、出金、供應商註冊、
> 支付爭議、Exit、支付憑證與鏈上活動頁；見 [前端改版說明 §7](frontend/docs/REDESIGN_2026-10.md)），其中的「依賴」說明保留為歷史紀錄。
> 這些頁面只有 mock／單元測試與建置驗證，**尚未以真實錢包在測試網走過**，因此不勾選。

- [ ] **前端入金／使用者出金**（2026-10-04：跨鏈入金頁 `/deposit` 已實作，見 §14；同鏈入金與出金頁仍未做）：新增必要 approve／deposit／proof／withdraw 操作及狀態，依賴 BE-05／10、SC-07、完整帳本與 Indexer。原頁面沒有入口，另行安排。
  - 2026-11-14 核對：原文「同鏈入金與出金頁仍未做」已過時。已完成：同鏈、免 gas、Zap、跨鏈入金頁與出金頁（含 proof 續送）；尚缺：以真實錢包在測試網走過（FE-ACC-02），以及新版合約部署。
- [ ] **前端 Provider 註冊／更新／解質押／出金**：處理 stake、冷卻與爭議保留；依賴 SC-03、BE-17 及 Registry 真實狀態。
  - 2026-11-14 核對：已完成：`ProviderSettingsView` 的質押註冊、更新端點、暫停／恢復、解質押，後台顯示冷卻與爭議保留，供應商出金走出金頁；尚缺：以真實錢包與 Registry 實測。
- [ ] **前端憑證管理與簽發流程**：依最終 ECDSA 格式提供 prepare／簽名／簽發及憑證明細，依賴 BE-03／08／15／16。
  - 2026-11-14 核對：已完成：憑證清單、明細、時間線與證據下載（`js/components/credentials/`）；尚缺：前端的 prepare／簽名／簽發流程（目前只在 SDK 與代理裡），以及真實錢包驗收。
- [ ] **前端爭議與 Exit 流程**：新增證據、保證金、期限、challenge／execute 狀態；依賴 SC-01～05、BE-11／17，包含 Gateway 失聯時的使用路徑。
  - 2026-11-14 核對：已完成：爭議、Exit、Exit 挑戰與雙簽舉證的介面，以及 Gateway 停機時用釘選位址的鏈上退路；尚缺：真實錢包實測、Gateway 停機時開新爭議（BACKLOG FE-FIX-11）、領取雙簽補償（FE-REQ-13，要等重新部署）。
- [ ] **B5 月份／區間統計**：產品確認需要後再設計摘要與時間篩選 API，不能拿憑證數假裝服務 API 呼叫數。
  - 2026-11-14 核對：未完成：BACKLOG FE-REQ-08，需要產品確認與後端的區間統計 API。
- [ ] **B6 Provider metadata**：規格確認後實作安全抓取／快取，處理 SSRF、私網、redirect、大小與逾時；名稱／類別／定價約定另定。
  - 2026-11-14 核對：未完成：BACKLOG FE-REQ-09，`openapiURI` 慣例與安全抓取規則還沒決定。
- [ ] **鏈上 Provider 收入延遲提領**：D6 後續方向，需時間分桶、曝險與提領規則測試。
  - 2026-11-14 核對：未完成：協議規格寫明列為後續；合約沒有收入延遲提領的實作。
- [ ] **Gas 代付重新開放**：使用者明確授權、費用上限、防重放、退款與對帳完整後再評估授予角色。
  - 2026-11-14 核對：不適用。D10 修訂後不再重開 `PaymentGateway` 與其角色；免 gas 已改由沒有鏈上特權的周邊合約與代送出金實作（§15 的 GL-01～03）。
- [x] **跨鏈 Solver 解凍**（2026-10-04 完成，見 §14；以新設計重寫而非解凍舊合約）：先修 solver 移除與流動性取回、真實 CCTP 到帳驗證、跨鏈事件／帳本與故障補償，再做完整整合測試。
- [ ] **ERC-1271**：另行評估後端與合約驗簽、簽名可撤銷語意及錢包相容性。
  - 2026-11-14 核對：未完成：依 D12 本階段只支援 EOA，前端會擋下合約錢包；評估與實作都還沒開始。
- [ ] **內容與行銷事實校正**：檢查跨鏈數量、延遲／節省比例、免信任、PoC 示範、白皮書與審計頁宣稱；按實際能力更新，不混入 A 階段視覺改版。
  - 2026-11-14 核對：已完成：首頁、關於、審查頁與白皮書的主要宣稱已依實測與合約修正改寫（frontend CHANGELOG 2026-11-05）；尚缺：重新部署後再改一次版本說明，以及 BACKLOG 的文案複查。
- [ ] **主網交付**：完成 REL-02 主網 gate；以真實 storage layout、治理與未完成義務演練 UUPS 升級及恢復，不沿用測試網清空重部署策略。
  - 2026-11-14 核對：未完成：主網 gate 全部條件與 UUPS 升級演練。

## 12. 任務交付紀錄模板

開始處理某項時，在其下方補紀錄，保留 ID 不改名；需要拆分可加子項但不可丟失原任務範圍。

```text
任務 ID／負責人：
狀態：未開始／進行中／阻塞／完成（主網子項可另列）
基準 commit、既有未提交變更與執行環境：
實際修改檔案／commit／PR：
相依任務完成證據：
API／ABI／簽名／schema 相容性：
歷史資料與未完成義務處理：
測試命令、時間、結果與證據位置：
遷移／恢復演練結果：
剩餘限制、阻塞原因與下個動作：
```

只有相關執行步驟及驗收都完成才勾選對應項目；單次交付可以只完成部分任務，但必須如實列出未完成相依與剩餘工作。

## 13. 交付紀錄：本機單鏈 USDC MVP（2026-10-04）

勾選規則：只有「實作完成且已在本機真實環境（anvil＋PostgreSQL 16＋Redis 7）取得驗收證據」的項目才勾選。
涉及公開測試網（Base Sepolia）、主網、真實錢包登入，或證據不完整的項目保持未勾選，原因列於下表。
完整命令、結果與環境見 [IMPLEMENTATION_PROGRESS.md](IMPLEMENTATION_PROGRESS.md)。

**狀態代號**：本機已驗證＝實作完成並有本機真實整合測試；部分＝有未完成或未驗證的子項；未做＝本輪未實作。
**本輪全部任務皆「待公開測試網驗證」**：沒有在 Base Sepolia 部署或執行任何交易。

| 任務 | 狀態 | 證據（`Backend/test/integration/` 除非另註） | 未完成／限制 |
|------|------|------|------|
| PLAN-01 | 本機已驗證 | `Backend/docs/Protocol_Spec_v3.md`；各情境由 e01～e11 推演為測試 | — |
| OPS-01 | 本機已驗證 | `schema-paths.check.js`（兩路徑 schema 相同）；`rel01-migration` | — |
| SC-09 | 部分 | `foundry/script/Deploy.s.sol`；每個測試檔皆以它部署並讀回驗證 | 未在 Base Sepolia 執行；未保存測試網部署證據 |
| OPS-02 | 本機已驗證 | `rev01-hardening`（錯鏈、錯簽署者、無合約、凍結角色被授權、帳本屬於另一部署 → 拒絕啟動） | — |
| TST-01 | 部分 | `docker-compose.test.yml`、`harness.js`、`npm run test:int` | B4 以 `test/integration/dev-stack.js` 提供，未另建 `scripts/demo-activity.js` |
| TST-02 | 部分 | 缺陷案例已改寫為真實整合回歸（e01～e11、rev01） | 未逐項保存「修復前失敗」的執行紀錄；未建立缺陷 ID → 測試名稱對照表 |
| TST-03 | 部分 | `npm test`（ABI 檢查、路由／OpenAPI 檢查、EIP-712 向量）；`foundry/scripts/check-storage-layout.js` | 未以「故意改壞」逐一示範檢查會失敗 |
| SC-06／SC-10 | 部分 | 部署腳本與 `verifyDeployment` 確認兩個凍結角色為 0 位址；`rev01` | 未盤點既有 Gas 代付／跨鏈歷史義務（本機無此資料） |
| BE-01 | 部分 | e01、e02、e03、e07 | 驗收條列的「三個 worker」「expiry／report 同一張憑證競態」未以專門測試覆蓋（測了兩個行程與各自並行） |
| BE-03 | 本機已驗證 | e03 | — |
| BE-04 | 部分 | e02、e04、e06 | 兩個代送行程同時執行、鏈上餘額不足被拒的路徑沒有專門測試；既有 v2 FAILED 批次只盤點、未逐筆對帳 |
| BE-05 | 部分 | e05、e07 | v2 歷史 nonce 回填不適用（新部署從 0 開始；還原後由鏈上事件前推） |
| BE-06／BE-07／BE-18 | 本機已驗證 | `test/unit`；`foundry/test/ExitManager.t.sol`（compact 簽名）；e03、e09、e11 | — |
| IX-01 | 部分 | `scripts/gen-abis.js --check`；e09（罰沒事件更新質押鏡像） | 錯誤 ABI 的可見失敗與重放未測；歷史漏事件回填不適用 |
| IX-02／IX-05 | 本機已驗證 | e06、e07、rev01 | — |
| BE-09 | 部分 | `GET /meta`、CORS 白名單；真實瀏覽器跨來源 GET | 瀏覽器 POST／OPTIONS、不允許來源、代理後限流未實測 |
| BE-02／BE-12 | 部分 | e01～e10、e07 | 未做 shadow 比對與開帳差異報告（新部署帳本從 0 開始，無舊餘額可比） |
| IX-03 | 部分 | e08 | Base Sepolia 的 safe 行為未驗證 |
| IX-04 | 本機已驗證 | e06、e09、e10 | 治理事件存於 `GovernanceEvent` 表與告警日誌，沒有讀取 API |
| BE-08 | 部分 | e03（x402 settle）；`routes/_x402Verify` | 未綁定 resource；未對照 x402 現行正式規格版本 |
| BE-10 | 本機已驗證 | e05、e07、rev01 | — |
| BE-11 | 部分 | e10（含 600 筆） | 挑戰交易 hash 未持久化（只存最後檢查時間與錯誤） |
| SC-01～SC-05、SC-07 | 本機已驗證 | `cd foundry && forge test`（182 通過）；e01、e09、e10、e11 | SC-02 輪替後 Vault／Exit／Dispute 一致性沒有專門測試 |
| BE-15 | 部分 | e02（VOID）、e09（曝險上限）、e10、e11 | 供應商與 Gateway 同時代送同一筆沒有專門測試 |
| BE-16／BE-17 | 本機已驗證 | `test/unit/credential.test.js`、e01、e09、e11、rel01 | — |
| FE-A1 | 部分 | `frontend`：`npm run test:gateway`（對真實 Gateway）；瀏覽器實看 Gateway 停機狀態 | 鏈不一致的畫面只在函式層以真實 meta 驗證；`frontend/.env` 需補 `/v1` 與 `NEXT_PUBLIC_CHAIN_ID` |
| FE-A2 | 未驗證 | 程式已完成（子代理），僅 Privy 初始化煙霧測試 | **需使用者以真實錢包／Email 登入驗收**（我不能代為登入或建立帳號） |
| FE-A3 | 部分 | `npm test`（78）、`npm run test:gateway`（11，含真實 404／429） | 500 與逾時只有 stub 驗證 |
| FE-A4／FE-A6 | 部分 | 資料面由 `test:gateway` 對真實帳本驗證 | 卡片畫面需登入錢包才顯示，未實看 |
| FE-A5 | 部分 | 瀏覽器實看真實鏈上註冊的供應商、質押、同步狀態；解質押後移除 | 罰沒後的畫面未實看 |
| FE-A7 | 部分 | 瀏覽器實看：同步、Indexer 停止（落後）、事件缺口（資料不完整）、Gateway 停機 | 重組與 RPC 中斷只在 API 層驗證 |
| SC-08／BE-13／OPS-03 | 部分（本階段子項） | 角色與信任假設見規格 §1；治理事件鏡像與告警日誌；三把金鑰不得相同；死信工具、Redis／PG 恢復演練 | 主網子項（timelock、KMS、HA）未做；signer 輪替未演練；告警只有結構化日誌，未接到實際接收端 |
| BE-14 | 部分 | e06（120 筆、3 個批次） | 未做 1,200 筆以上積壓與中途重啟 |
| DOC-01 | 部分 | `Gateway_interface.yaml`、`Redis_key_struct.txt`、`Protocol_Spec_v3.md`、`Runbook_v3_Cutover.md`、`Provider_Guide_v3.md` | 未逐項更新 F1～F15 狀態、純支付改版規劃與前端行銷文案 |
| REL-01 | 部分 | `rel01-migration`、e07（備份還原） | 切換順序只有 runbook，未在帶真實 v2 資料的環境演練；未在測試網重新部署 |
| REL-02 | 未完成 | 見下方 E 矩陣 | 測試網與主網 gate 未執行 |

### E1～E12（本機）

| # | 結果 | 測試 |
|---|------|------|
| E1 | 通過 | `e01-happy-path`（2） |
| E2 | 通過 | `e02-zero-expiry-boundaries`（4） |
| E3 | 通過 | `e03-idempotency-concurrency`（7） |
| E4 | 通過 | `e04-unknown-broadcast`（4） |
| E5 | 通過 | `e05-withdraw-reclaim`（5） |
| E6 | 通過 | `e06-indexer-gaps-scale`（3） |
| E7 | 通過 | `e07-redis-loss-pg-restore`（4） |
| E8 | 通過 | `e08-reorg-finality`（4） |
| E9 | 通過 | `e09-disputes-equivocation`（8） |
| E10 | 通過 | `e10-exit`（3） |
| E11 | 通過 | `e11-provider-offline-settle`（5） |
| E12 | **部分** | 前端資料面 `frontend npm run test:gateway`（11）＋瀏覽器實看公開頁面；錢包切換、錯鏈切換、登入後的卡片畫面未驗證 |

另有 `rel01-migration`（4）、`rev01-hardening`（6，獨立審查發現的回歸）。

## 14. 交付紀錄：Base Sepolia 核心驗收與跨鏈入金（2026-10-04）

範圍：使用者核准的計畫——Base Sepolia 核心驗收、跨鏈入金（Circle CCTP V2＋白名單 Solver 墊付，Ethereum Sepolia → Base Sepolia）、入金頁。
完整命令、交易雜湊、審查結論與限制見 [IMPLEMENTATION_PROGRESS.md](IMPLEMENTATION_PROGRESS.md) 的「第二階段」。規則見 [協議規格 §12](Backend/docs/Protocol_Spec_v3.md)。

```text
任務 ID／負責人：TASK-XC-01～05、TASK-TN-01～02（本節新增）／Claude
狀態：見下表。未提交、未 push。
基準 commit、既有未提交變更與執行環境：分支 FP，基準 af0faf2；本機 Docker 測試容器（PostgreSQL 16、Redis 7）、anvil；Base Sepolia 與 Ethereum Sepolia（Infura RPC）
相依任務完成證據：§13（本機 MVP）
API／ABI／簽名／schema 相容性：既有端點與簽名不變；新增 /crosschain/* 與 /meta.crosschain；ABI 新增 Solver；migration 0003、0004 只新增資料表與欄位
歷史資料與未完成義務處理：舊的 Solver／SolverIntent 資料表保留不動；舊跨鏈合約從未在本專案的測試網部署上啟用
遷移／恢復演練結果：測試網資料庫曾整個重建一次，帳本由鏈上事件重新掃出後與鏈上一致（t01）
```

| 任務 | 內容 | 狀態 | 證據 | 未完成／限制 |
|------|------|------|------|------|
| TN-01 | Base Sepolia 部署與核心驗收（當下可驗） | 測試網已驗證 | `Backend/test/testnet/t01-core.js`、`evidence/t01-core.json`；`foundry/deployments/84532.json` | Gateway 的長時間運轉見 §15 的 TN-04（14 小時）；重組與仲裁逾時只有本機證據 |
| TN-02 | 需要真實等待的情境（出金 proof 回收、供應商自行送鏈、圈存釋放、Exit、爭議自動結案） | 測試網已驗證 | `t03-timed.js`、`evidence/deploy-47659833/t03-timed.json`（前一個部署）：五個情境全部通過，最後三方對帳無差異（區塊 47713515）；新部署的重跑見 §15 的 TN-03 | Exit 期間需要 Gateway 送出挑戰的情況、仲裁逾時只有本機證據 |
| XC-01 | Solver 合約（重寫）、CCTP 訊息解析、部署腳本 | 測試網已驗證 | `cd foundry && forge test`（235）；`foundry/deployments/84532.crosschain.json`；真實 Circle 訊息向量 | 把「接受新墊付」與「接受 settle」分開、最低實收保護需改合約，未做 |
| XC-02 | 後端：來源鏈監看、參考 Solver、轉送、Indexer 鏡像、API | 測試網已驗證 | `npm run test:int`（79，含 x01 的 19 項、x02）；`t02-crosschain.js`、`evidence/t02-crosschain.json` | 只有一個來源鏈；同一交易多筆相同燒毀的證明分配沒有專門測試 |
| XC-03 | 前端入金頁 `/deposit` | 部分 | `frontend`：`npm run build`、`npm test`（90）、`npm run test:gateway`（14）；未登入狀態瀏覽器實看 | **錢包流程未驗收**（需使用者操作，清單見 `frontend/docs/INTEGRATION_STATUS.md` §8.4） |
| XC-04 | 跨鏈在測試網實跑（墊付、直接入帳、使用者自行 settle） | 測試網已驗證 | `evidence/t02-crosschain.json`（三個情境的交易雜湊、金額與耗時；最後三方對帳無差異） | 經由程式送交易，不經前端頁面 |
| XC-05 | 獨立審查、修正、文件 | 完成 | 無 Critical／High；Medium 7 項、Low 8 項的處理見 IMPLEMENTATION_PROGRESS；規格 §12、Runbook §4.8、`AGENTS.md` D11 | M3 的合約層改動、L1、L5 記為限制 |

對 §13 的更新（測試網證據補上後的狀態變化）：

- SC-09：已在 Base Sepolia 以 `Deploy.s.sol` 部署並保存 manifest 與廣播紀錄。
- IX-03：Base Sepolia 的 `safe` 行為已實測（落後 head 約 10～250 個區塊；`safe` 不可用時不降級，t01 的 E8）。
- BE-14：結算實測每筆約 92k gas（8 筆一批）；1,200 筆以上的積壓仍未測。
- E1～E4、E6～E8：已在 Base Sepolia 重現（t01）。E5、E9（自動結案）、E10（無挑戰的 Exit）、E11（階段二自行送鏈）與 E2 的圈存釋放：已在 Base Sepolia 驗證（t03）。E12 仍為部分。

## 15. 交付紀錄：Gasless、Zap、無頭代理與 Provider middleware、會話協議、E2EE 示範、評估實驗（2026-10-05）

範圍：使用者核准的計畫——補齊國科會計畫書的五個項目（前端介面不在其中）。
完整命令、交易雜湊、審查結論與限制見 [IMPLEMENTATION_PROGRESS.md](IMPLEMENTATION_PROGRESS.md) 的「第三階段」。
規則見[協議規格 §13～§16](Backend/docs/Protocol_Spec_v3.md)；量測結果見[評估報告](Backend/docs/Evaluation_Report.md)。

```text
任務 ID／負責人：TASK-GL-01～03、TASK-ZAP-01、TASK-SDK-01～03、TASK-EXP-01、TASK-TN-03～05（本節新增）／Claude
狀態：見下表。TN-04、TN-05 與 TN-03 的 t03 重跑（2026-10-06～07）在分支 phase3-soak；其餘已合併（PR #16）。
基準 commit、既有未提交變更與執行環境：分支 phase3，基準 68402ce；本機 Docker 測試容器、anvil；Base Sepolia 與 Ethereum Sepolia（Infura RPC）
相依任務完成證據：§13、§14
API／ABI／簽名／schema 相容性：既有端點與簽名不變。新增 /gasless/*、/zap/*、/user/{address}/gasless/requests、/meta.gasless、/meta.zap；
  withdraw 端點新增選填的 relay 欄位（回應多一個 relay 欄位）；/crosschain 的入金資料多一個 payer 欄位。
  ABI：Vault 新增 userWithdrawFor／providerWithdrawFor 與 RELAY_CONSENT_WINDOW（storage layout 不變）；新增 DepositRouter、SourceRouter。
  新的鏈上驗證型別：WithdrawRequest（與既有的鏈下出金請求是同一個型別）。migration 0005、0006 只新增資料表與可空欄位。
歷史資料與未完成義務處理：測試網核心合約重新部署（D21）。舊部署已收尾：Solver 流動性與測試帳戶的 Vault 餘額經正常流程提回，對帳無差異；
  舊的 manifest 在 foundry/deployments/archive/，舊的驗收證據在 Backend/test/testnet/evidence/deploy-47659833/，舊資料庫保留。
遷移／恢復演練結果：新部署使用新的資料庫（名稱帶部署區塊），帳本由鏈上事件掃出後與鏈上一致（t01、t02、t04～t06 結束時的三方對帳）
```

| 任務 | 內容 | 狀態 | 證據 | 未完成／限制 |
|------|------|------|------|------|
| GL-01 | 合約：`Vault.*WithdrawFor`（含帳戶同意）、`RouterBase`／`DepositRouter`／`SourceRouter`、部署腳本 | 測試網已驗證 | `cd foundry && forge test`（295）；fork 測試 4 項（真實的 Uniswap、USDC、CCTP）；`foundry/deployments/84532.deposit-router.json`、`11155111.source-router.json` | Router 沒有 owner，也沒有取回誤轉資金的函式（設計如此） |
| GL-02 | 後端：受理、代送者、出金 `relay`、設定與啟動核對 | 測試網已驗證 | `npm run test:int` 的 x03（19 項）；`test/testnet/t04-gasless.js`、`evidence/t04-gasless.json` | 手續費下限為固定金額，不隨 gas 價格調整；代送者的連續運轉只有 14 小時（TN-04） |
| GL-03 | 審查後的修正：手續費收款人綁定、先簽後播、finality 核對、終態保護 | 完成 | x03 的「在途的交易不會被重複送出」「重組」等測試；合約測試的 `feeGoesToSignedRecipient`、`revert_withoutAccountConsent` | 多個代送行程同時執行仍會多付 revert 的 gas（不影響資金） |
| ZAP-01 | 原子化 Zap（同鏈與跨鏈）與報價 | 測試網已驗證 | x04（9 項）；`t05-zap.js`、`evidence/t05-zap.json`（兩條鏈各一筆真實的 Uniswap 交易） | 測試網池子的價格任意；只實跑 ETH 輸入（ERC-20 與多跳在本機與 fork 驗證） |
| SDK-01 | `sdk/common`（型別、憑證、會話、E2EE）、`sdk/provider`（middleware、store、自行結算） | 測試網已驗證 | `npm test` 的 sdk（18 項）；x05（11 項）；`t06-agent.js` | 不支援串流回應；所有行程必須共用同一個持久的 store |
| SDK-02 | `sdk/agent`（無頭代理）與範例 | 測試網已驗證 | x05；`evidence/t06-agent.json`（沒有 ETH 的帳戶完成入金、憑證、三次加密呼叫、結算） | 跨鏈的自動補充（gasless-burn）只有程式，沒有端對端測試 |
| SDK-03 | 會話協議與 E2EE 最小示範 | 測試網已驗證 | x05 的會話與 E2EE 測試；t06（轉送代理只看到密文） | 鏈上不驗證 Voucher；E2EE 不隱藏後設資料；Registry 的公鑰更換需重新註冊 |
| EXP-01 | 評估實驗 EXP-1～5 與報告 | 完成 | `Backend/experiments/`（腳本、原始資料、圖）；`Backend/docs/Evaluation_Report.md` | EXP-6 未執行；樣本數小；沒有主網費用與多機擴展 |
| TN-03 | 測試網重新部署與重跑 | 測試網已驗證 | `evidence/t01-core.json`、`t02-crosschain.json`、`t03-timed.json`（新部署；t03 五個情境於 2026-10-06～07 重跑通過，最後對帳無差異，區塊 47797843） | 鏈重組、仲裁逾時（7 天）、Exit 期間需要 Gateway 送出挑戰的情況仍只有本機證據 |
| TN-04 | Gateway 在測試網上的長時間運轉（真正的進入點、各自的排程、持續的少量流量） | 測試網已驗證 | `Backend/test/testnet/soak.js`、`evidence/soak/`；[評估報告 §8](Backend/docs/Evaluation_Report.md)：實際運轉 14.25 小時，代理呼叫 264 次、Gasless 入金 15、跨鏈入金 5、代送出金 3 全部成功，13 筆每小時結算上鏈，30 次三方對帳無差異；一次整機中斷後復原且對帳無差異 | 只有 14 小時、低流量、單機；1 次監測連不上 API 原因未查明；沒有告警。運轉中發現的兩點見 TN-05 |
| TN-05 | TN-04 發現的修正：供應商在期限前自動自行結算（`sdk/provider` 的 `autoSettle`）；workers 啟動後約 5 秒跑第一輪（`WORKER_FIRST_RUN_DELAY_MS`）；`FileStore` 的鎖在 Windows 高競爭下的 EPERM | 完成（本機驗證） | `npm test`：單元 48 項（新增 `sdk.test.js` 5 項、`loop.test.js` 3 項）；`npm run test:int` 119 項（新增 x05 第 12 項：Gateway 接受回報後停機，供應商在寬限期後自動送鏈，Gateway 恢復後帳本對齊且不重送） | 修正後沒有重做長時間運轉，也沒有在測試網上重現「中斷跨過寬限期」來驗證；`autoSettle` 需要供應商的行程在 2 小時的自行結算時段內至少巡檢一次，且付 gas 的帳戶有餘額 |

與計畫的差異：

- 代送手續費改付給使用者簽名指定的收款人（原計畫為送出交易的人）；代送出金在鏈上另驗證帳戶對出金請求的簽名。兩者都是獨立審查後的修正。
- 實驗腳本放在 `Backend/experiments/`（需要後端的相依套件），不是 repo 根目錄。
- 計畫書的兩項預期沒有照原樣成立：跨鏈入金 10 秒內可用（實測 22～33 秒到 Vault 入帳）、批次結算節省 90%（要一張憑證涵蓋約 14～22 次以上的呼叫）。見評估報告 §1。

待使用者決定：是否執行 EXP-6；前端何時串接 Gasless 與 Zap（契約見 `API_v3_Frontend_Contract.md`）；是否提交與開 PR。

## 16. 交付紀錄：依審查與修正規劃修正三層（2026-10-27）

範圍：[FIX_PLAN_2026-10-27.md](FIX_PLAN_2026-10-27.md) 的階段 0～4（審查原文見 [CODE_REVIEW_2026-10-27.md](CODE_REVIEW_2026-10-27.md)）。
決策 D-a～D-i 採規劃的建議選項；D-a（C-8 手續費與爭議退款）在 `settlementFeeBps > 0` 前才需要實作，本次未改。
**本次沒有部署、沒有送出任何測試網交易**：合約修正（階段 3）要在測試網重新部署後才生效（規劃 §7.6），之前測試網上的仍是舊合約。

```text
任務 ID／負責人：FIX_PLAN 階段 0～4／Claude
狀態：本機驗證完成；測試網重新部署與重跑（§7.6）未執行
基準 commit：ea119c5（規劃）；分支 claude/lucid-thompson-gnaym6
API／ABI／簽名／schema 相容性：簽名型別不變。ABI 新增 ExitManager.releaseChallenges／finalizeExitWithRelease／getOutstandingChallenged／
  getChallengeInfo／getChallengedIds 與事件 ExitChallengeRecorded、ChallengeReleased；Dispute.claimEquivocationCompensation／
  owedEquivocationCompensation／getProvenLowerAmount／getDisputeRefunded／previewResolution 與事件 EquivocationCompensated；
  Vault.isRelayConsentUsed、RELAY_CONSENT_MAX_SKEW。ExitChallenged.remainingClaimable 的語意改為 amount − 仍有效的挑戰。
  新狀態變數都附加在既有變數之後（check-storage-layout）。migration 0007、0008 只新增資料表與有預設值的欄位。
  API：/provider/{address}/evidence 增加 cursor／nextCursor 與多值 onChainStatus；/user/{address}/exit 增加 outstandingChallenged；新錯誤碼 40909。
歷史資料與未完成義務處理：測試網依 D21 重新部署（§7.6 的舊部署收尾步驟）；舊 manifest 若無 abiVersion，Gateway 不核對。
```

| 階段 | 項目 | 狀態 | 證據 | 未完成／限制 |
|------|------|------|------|------|
| 0 | C-12／CP-14 OZ submodule、N-1 根目錄 CI、N-2、package.json、README | 完成 | commit 41dae98；以 v5.6.1 編譯的 ABI 與 layout 與既有相同 | CI 尚未在 GitHub 上實際跑過；`forge fmt --check` 未啟用（41 個檔案不符） |
| 1 | B-1／N-3 自行結算分批、B-4／B-7、B-6／N-5、FP-1 讀檔器、F-4／F-7 游標、B-3 | 完成（本機） | commit 7824c12；unit `selfsettle`、`sdk`；整合 e12（區塊上限 3M 下 61 張分多筆上鏈）、e08 | 沒有在測試網上重現「中斷跨過寬限期」 |
| 2 | B-2、B-9／B-10、B-8／BP-1、BP-2／4／5／6／7、BP-8、N-4、B-5、N-13 | 完成（本機） | commit 5f40409；e13（9 項）、e09、x03 | 告警接收端只有 webhook；B-5 的回歸測試在舊程式上也會通過（舊程式每頁固定 200） |
| 1、2 前端 | FP-1～3、FP-7～10、F-1～9、N-6～11 | 完成（單元與建置） | commit d6dc5ed；`npm test` 170、tsc、build；兩輪獨立審查 | 沒有以真實錢包走過；Gateway 停機模式未對真實 Gateway 驗證 |
| 3 | C-1／C-2、C-3／C-4／CP-5／CP-6、C-6、C-7、C-11、CP-7、CP-8、CP-12、CP-13、N-12 | 完成（本機） | commit 596b91d，以及獨立審查後的修正（雙簽先補償再罰沒；挑戰的結算期限超過 uint64 時截到上限，兩項回歸測試在修正前失敗）；forge 317 通過；e09（含 N-12）、e10（600 筆挑戰分批釋放後全額領取） | **未部署**；C-9 實測最多省 1.8%，依規劃不做；CP-12 的 Vault 凍結入口保留（三份 manifest 的凍結角色皆為零地址），測試網資料庫的歷史 `FROZEN_MODULE_BALANCE_ADJUSTED` 稽核紀錄未查（本機無此資料庫） |
| 4 | CP-1、CP-2、CP-9、FP-4～6、FP-9、文件過時、TODO 勾選更正、F5 | 完成 | CP-1／CP-2／CP-9 與 F5 在 commit 596b91d（與合約同檔）；FP-4～6、FP-9 在 d6dc5ed；TODO 更正與本節在其後的文件 commit。CP-9 以 chainId 1 的 anvil 確認缺少參數時部署失敗 | — |
| 5 | C-5、C-8、CP-3、CP-4、CP-10、CP-11、BP-9～14、FP-11～18 | 未開始 | — | 主網門檻與待決策事項，依規劃 §9 |

驗證命令與結果（本機；不是測試網）：

| 命令 | 結果 |
|------|------|
| `cd foundry && forge test` | 317 通過、4 略過（fork 測試需要 RPC） |
| `cd foundry && node scripts/check-storage-layout.js` | 五個合約與快照一致（Vault、Dispute、ExitManager 只附加新變數） |
| `cd Backend && npm test` | ABI、OpenAPI 一致；單元 64 通過 |
| `cd Backend && npm run test:int` | 135／136 通過；E7 需要 `docker exec pg_dump`，本環境沒有 Docker daemon（以本機 PostgreSQL 16 與 Redis 代替 docker-compose） |
| `cd frontend && npm test && npx tsc --noEmit && npm run build` | 170／170；通過；通過 |

Foundry 以 npm 套件 `@foundry-rs/forge`、`@foundry-rs/anvil` 1.7.1 取得（本環境不允許執行 foundryup 安裝腳本）。

待執行：規劃 §7.6 的測試網重新部署（舊部署收尾、新資料庫、t01～t06 與 t03 定時情境重跑、至少 3 小時運轉並刻意停掉 Gateway 超過寬限期）；
前端以真實錢包在測試網走過入出金、Exit（含釋放挑戰）、爭議與證據匯出。
主網若以 UUPS 原地升級套用階段 3，須先處理進行中 Exit 的舊挑戰與已結案爭議的退款紀錄（規格 §6.4「升級限制」）。

### 16.1 審查後修正（R-1～R-10，2026-10-29）

對整個分支（41dae98～9ce1d5e）的審查找到 R-1～R-10。每項修正都先寫回歸測試，在修正前的程式上確認失敗，再修正。
**本次沒有修改合約**（`foundry/` 無變更）、沒有部署、沒有送出任何測試網或主網交易。

| R | 狀態 | 修正 | 證據（回歸測試） | 修正前 | 未完成／限制 |
|---|------|------|------------------|--------|------|
| R-1（高） | 完成（本機） | SDK 自行結算每一輪重送最新一個沒有被節點拒絕的在途版本；第一次廣播失敗時同一次呼叫先重送；already known、nonce too low 視為正常 | `selfsettle.test.js`：「R-1：第一次廣播失敗…」「R-1：手續費已到上限、交易被移出交易池…」 | 失敗（0／3 結算；仍在途） | 替身節點；沒有在公開測試網重現交易被移出交易池 |
| R-2（中） | 完成（本機） | `EquivocationSlashed` 只在簽名者等於 ticket 的供應商時標 conflict，其他只寫稽核（`signerIsTicketProvider`） | e09「R-2 任何人以自己的金鑰對別人的憑證簽兩份回報…」 | 失敗（conflict 被設為 true） | 其他 `conflict: true` 的寫入來自鏈上結算紀錄（供應商即 rec.provider），已核對不受影響 |
| R-3（中） | 完成（本機） | Gateway `bumpFee` 與 SDK `_bump`：maxFee 與 tip 都必須 ≥ 前一版 × 1.10，做不到不建立新版本並發 alert；REPLACEMENT_UNDERPRICED 記為 underpriced，重送改用較早被接受的版本 | `settlement-poster.test.js` 兩項；`selfsettle.test.js` 兩項 R-3 | 失敗（建立了 +8% 的版本；沒有 underpriced 紀錄） | 節點以替身模擬（+10%／+25% 的替換規則）；anvil 的交易池規則未測 |
| R-4（中） | 完成（本機） | 免費代送名額只在沒有任何交易上鏈時退回：新增 `RelayRequest.gasSpent`（migration 0009）；有收據（即使執行失敗）或結果未判明時不退 | x03「R-4 代送出金的交易上鏈但執行失敗…」；「從未廣播退一次」由既有的 B-9 測試涵蓋 | 失敗（budgetRefunded 為 true） | 遷移前就在進行中、曾有交易上鏈後 revert 的請求無法回溯判定（只影響名額計數） |
| R-5（中） | 完成（本機） | `relay: true` 的出金請求，時間戳不得晚於伺服器時間 + 240 秒（Vault 300 − 60）；回 40052 並帶 `maxFutureSeconds`；`SIGNATURE_WINDOW_SECONDS` > 300 時啟動警告；啟動核對比對 Vault 的 `RELAY_CONSENT_MAX_SKEW` | x03「R-5 代送出金的時間戳…」 | 失敗（+290 秒被受理） | 合約不改（依要求） |
| R-6（中） | 完成（本機） | `reconcileTx` 在 nonce 已被用掉時，判為 DROPPED 之前再查一次所有版本的收據 | e04「R-6 判定結果時第一次查不到收據…」（RPC 代理讓第一次查詢回 null） | 失敗（判為 DROPPED） | — |
| R-7（低） | 完成 | `provider-settle.js` 的重試迴圈改為 `settleUntilDone`：5 秒起加倍到 60 秒；連續 `--max-rpc-errors`（預設 5）輪 RPC 錯誤即以非零結束 | `provider-settle-script.test.js` 兩項 | 失敗（舊腳本在 require 時就執行 main，迴圈不可測，也沒有間隔） | — |
| R-8（中，文件） | 完成（文件） | FIX_PLAN §7.6 第 5 點、Runbook §3.1、TASK-SC-12：主網 UUPS 升級前必須補資料遷移或相容邏輯，否則為阻擋項 | 文件 | — | 遷移本身未實作（TASK-SC-12 未勾） |
| R-9（低） | 完成（單元） | 前端 Exit 頁以 Multicall3 每 100 個項目合併讀取；沒有 Multicall3 或失敗時逐筆讀取、同時最多 4 個 | `frontend/libs/__tests__/exit-read.test.mjs` 兩項 | 失敗（模組不存在；舊程式每項兩次讀取、同時 10 個） | Base Sepolia 上的 Multicall3 未實測 |
| R-10（低） | 完成 | SDK 依位元組切批改為逐筆累加 ABI 編碼長度 | `selfsettle.test.js`「R-10：…每筆只編碼一次」 | 失敗（60 筆編碼了 865 筆次） | — |

驗證命令與結果（本機；Docker 測試環境以 `npm run test:env:up` 啟動）：見下方「16.2」。

### 16.2 審查後修正的驗證（2026-10-29，本機）

| 命令 | 結果 |
|------|------|
| `cd foundry && forge test` | 317 通過、4 略過（fork 測試需要 RPC）；本次沒有修改合約 |
| `cd foundry && node scripts/check-storage-layout.js` | 五個合約與快照一致 |
| `cd Backend && npx prisma generate && npm test` | ABI、OpenAPI 一致；單元 73 通過 |
| `cd Backend && npm run test:env:up && npm run test:int` | 140／140 通過（含 E7 的 pg_dump 還原；這次的環境有 Docker） |
| `cd frontend && npm test && npm run build` | 172／172；建置通過（`NEXT_PUBLIC_API_BASE_URL=https://gateway.invalid/v1`、`NEXT_PUBLIC_CHAIN_ID=84532`） |

第一次整套 `test:int` 為 139／140：R-5 的測試假設 provider2 沒有任何代送請求，但同檔前面的 B-9 測試已建立過一筆（單獨執行時通過）。
已改為比較前後差，x03 整檔 23／23，之後重跑整套 140／140。

仍未驗證：公開測試網上的行為（交易被移出交易池、替換規則、Multicall3、Vault 暫停時的代送）；合約修正仍待 §7.6 重新部署。

### 16.3 第二輪審查後修正（S-0～S-10，2026-10-29）

對 R-1～R-10 修正（36493bb～04dde0f）的審查與本機重跑找到 S-0～S-10。每項修正都先寫回歸測試、在修正前的程式上確認失敗，再修正。
**本次沒有修改合約**（`foundry/` 無變更）、沒有部署、沒有送出任何測試網或主網交易。

**S-0 的原因**：`e13-risk-controls.test.js`「E13 /meta 與資金操作對 Indexer 健康的判斷一致」以資料庫的時鐘寫入 `updatedAt = now() − 1 小時`，
而產品以 Gateway 行程的 `Date.now()` 判斷停滯（`Date.now() − updatedAt > INDEXER_STALE_MS`；正式環境的 `updatedAt` 由 Prisma 的 `@updatedAt`
以同一種時鐘寫入）。測試環境的 `INDEXER_STALE_MS` 恰好是 1 小時（`harness.js`），所以兩邊的差只剩寫入到讀取之間的幾毫秒，
再加上 `timestamptz(3)` 的捨入與 `now()` 取交易開始時間：本機量測這個餘裕在 −1.00～+5.00 毫秒之間，可能為負。資料庫的時鐘只要比 Node 快幾毫秒
（例如 Docker Desktop 的 VM），就判為未停滯、回報 synced。
證據：以 `NODE_OPTIONS=--require <把 Date.now 減 20 毫秒的預載檔>` 執行舊測試（模擬資料庫時鐘較快），必定在同一個斷言失敗；不偏移時通過。
餘裕的量測方式：以 pg 連線反覆執行 `SELECT clock_timestamp(), (now() - interval '1 hour')::timestamptz(3)`，與 Node 的 `Date.now()` 比較。產品本身沒有混用時鐘（Indexer 寫入與 Gateway 判斷都用行程的時鐘），
所以修的是測試：以產品判斷時用的時鐘、依設定的門檻設定 `updatedAt`（門檻內 1 分鐘 → synced、門檻外 1 分鐘 → 非 synced），沒有放寬斷言、重試或 sleep。
修正後在時鐘偏移 0、±20 毫秒、±5 秒下都通過；單獨執行連續 10 次通過。

| S | 狀態 | 修正 | 證據（回歸測試） | 修正前 | 未完成／限制 |
|---|------|------|------------------|--------|------|
| S-0（高） | 完成 | 見上：測試改用產品的時鐘並與門檻保持明確距離 | e13「E13 /meta 與資金操作對 Indexer 健康的判斷一致」；單獨 10／10；整套 2 次 | 失敗（時鐘偏移 20 毫秒時必定失敗；原報告 3 次失敗 2 次） | 原報告的環境未能取得；以時鐘偏移重現 |
| S-1（中） | 完成 | SDK 區分可重試（連線、逾時、限流）與節點明確拒絕；明確拒絕連續 `maxRejections`（預設 5）次、或被拒且最早的結算期限只剩 `abandonMarginSeconds`（預設 900）以內，且 nonce 確定未被用掉時，放棄在途紀錄並發 `inflight_abandoned`；餘額不足另發 `insufficient_funds`（reason 寫明帳戶）；放棄後這一輪不再送後面的批次 | `selfsettle.test.js`「S-1：節點一直明確拒絕…」「S-1：被明確拒絕、且…安全邊際…」「S-1：同一輪的批次被放棄後…」 | 失敗（不放棄） | 「S-1：連線錯誤不會觸發放棄」在修正前也通過（守住不誤放棄） |
| S-2（中） | 完成 | `settleSent` 判定「被取代且沒有收據」後讓同一輪繼續判斷（到期就結束並依規則退名額）；`RECLAIMED` 分支結案前先判定在途交易（不重送過期的 proof）：被取代沒有收據 → 退一次；有收據 → 不退；仍可能在池中 → 不退 | x03「S-2 代送出金的交易沒有上鏈、代送者的 nonce 被其他交易用掉…」 | 失敗（未退名額） | — |
| S-3（中） | 完成 | `finish` 在同一個交易內以 `SELECT … FOR UPDATE` 鎖住該列後判斷；另一個行程的 SENT 更新會等到結案後因終態而更新不到（不會廣播） | x03「S-3 判斷要不要退名額時鎖住該列…」（以 Proxy 在第一次讀取後讓另一個行程更新） | 失敗（另一個行程改成 SENT 後仍退了名額） | — |
| S-4（中） | 完成 | Gateway 與 SDK 的重送只送手續費最高、沒有被明確拒絕的版本；送不出去或回 underpriced 時不往下退回，也不標記較低的版本；更正錯誤的註解 | `settlement-poster.test.js`「S-4（Gateway）…」；`selfsettle.test.js`「S-4：…」 | 失敗（v1 被標為 underpriced） | — |
| S-5（低） | 完成 | Gateway 的替換被拒時，這一輪實際重送先前被接受的版本；被拒的版本不作為下一次提高的基準與計時起點；與基準算出相同交易時不重複建立。SDK 採同一套規則 | `settlement-poster.test.js`「S-5（Gateway）…」；`selfsettle.test.js`「R-3：節點以 REPLACEMENT_UNDERPRICED 拒絕…」（改為行情上漲後由被接受的版本提高、不必再等一輪） | 失敗（這一輪沒有重送；下一次提高要再等 feeBumpAfterMs） | 節點要求的替換漲幅高於 `feeBumpPercent` 而行情不變時，不會再提高（等行情或上限改變；geth／op-geth 為 10%，預設 20%） |
| S-6（低） | 完成 | 證據與設定的錯誤（`INVALID_EVIDENCE`）與其他非連線類錯誤立即以非零結束並顯示原始訊息；只有連線、逾時、限流才重試 | `provider-settle-script.test.js`「S-6：證據與設定的錯誤（鏈不符）立即以非零結束…」 | 失敗（重試 5 輪後誤報 rpc-errors） | — |
| S-7（低） | 完成 | `selfSettle` 的結果帶出這一輪的 `rpcErrors`（含在途交易的查收據、查 nonce、重送）；腳本以它累計，不比對原因字串 | `provider-settle-script.test.js`「S-7：交易在途而 RPC 完全斷線時…」 | 失敗（一路等到逾時） | — |
| S-8（低） | 完成 | 所有批次與逐筆補讀以同一個 blockNumber 讀取（ExitView 傳入讀到的區塊）；只把失敗的那一批改成逐筆；逐筆時兩個呼叫並行、同時 10 個項目；`hasMulticall` 依 chainId 快取 | `frontend/libs/__tests__/exit-read.test.mjs` 的四項 S-8 | 失敗（4 項） | Base Sepolia 上的 Multicall3 仍未實測 |
| S-9（低） | 完成 | 節點錯誤的分類、+10% 替換規則、替換手續費計算與「最後一個沒被拒的版本」抽成 `sdk/common/txpool.js`；Gateway 引用 sdk（sdk 不引用 src 的單元測試仍通過） | `txpool.test.js` 三項（含「Gateway 與 SDK 都使用共用的規則」） | 失敗（模組不存在） | — |
| S-10（低） | 完成 | provider-settle.js 的 rpcErrors 只在一處重置（S-7 改寫）；`finish` 不再重複判斷 gasSpent，由 `refundBudget` 的條件把關（S-3 改寫） | 由 S-3、S-7 的測試涵蓋 | — | — |

S-1 新增的設定是 SDK 的 `limits.maxRejections`、`limits.abandonMarginSeconds`（`selfSettle` 與 `autoSettle.limits` 的選項），不是環境變數，
已寫入 `Backend/docs/Provider_Guide_v3.md`；`Backend/.env.example` 是 Gateway 的設定，沒有對應的項目，不需修改。

### 16.4 第二輪審查後修正的驗證（2026-10-29，本機；HEAD e8a76bc 的程式）

| 命令 | 結果 |
|------|------|
| `cd Backend && npx prisma generate && npm test` | ABI、OpenAPI 一致；單元 85 通過（含「sdk 不引用 Gateway 的程式」） |
| `cd Backend && npm run test:env:up && npm run test:int`（連續 2 次） | 142／142、142／142（整合測試由 140 增為 142：x03 的 S-2、S-3） |
| `node --test --test-concurrency=1 --test-name-pattern="BP-7" test/integration/e13-risk-controls.test.js`（單獨 10 次） | 10／10 通過 |
| 同上，以 `Date.now()` 偏移 0、±20 毫秒、±5 秒 | 皆通過（修正前偏移 20 毫秒即失敗） |
| `cd frontend && npm test && npm run build` | 175／175；建置通過 |
| `cd foundry` | 沒有修改合約，本輪未重跑 forge（上一輪 317 通過、4 略過） |

另：修改途中跑過一次整套（中途換了 SDK 的程式，不計入驗收）為 142／142。

### 16.5 第三輪：交易重送與加價的重新設計（T-1～T-10，2026-10-29）

依第三輪審查，這一輪不再逐條修補：先把規則寫進 [協議規格 §17](Backend/docs/Protocol_Spec_v3.md)，實作成單一模組，三個呼叫端都改用它，
再以 anvil 的真實交易池驗證。沒有修改合約（`foundry/src`）。

**設計摘要**

- `Backend/sdk/common/txpool.js`：純函式的狀態機。`step(紀錄, 這一輪的觀察, 參數) → { action, record, alerts }`；觀察包括 nonce、各版本的收據、
  （需要時）是否在交易池與手續費行情、本輪廣播的結果；動作只有 close、rebroadcast、bump、replaced、abandon、wait（與要求額外觀察的 need）。不呼叫 RPC、不讀時鐘。
  節點回應的分類也只在這裡（`classifyBroadcastError`，§17.3 的表）。
- `Backend/sdk/common/txrunner.js`：一輪「先查 nonce、再查收據 → 狀態機 → 執行 → 比較後寫回」；寫入衝突時重新讀取、重新判定，保存失敗的新版本不廣播。
- 在途紀錄保存同一個 nonce 的所有已簽版本（hash、原始交易、手續費、簽名時間、每次廣播的分類與節點訊息），只增不刪。
  SDK 存在 `pendingTx` store（`_v` 比較後寫入）；Gateway 存在新欄位 `SettlementTx.txState`／`txRev`、`RelayRequest.txState`／`txRev`（migration 0010；
  既有的列沒有 txState 時由舊欄位組出，不需要搬移）。
- 三個呼叫端改為「觀察 → 狀態機 → 執行」並刪除各自的分支：SDK 的 `_resolveInflight`／`_bump`／`_rebroadcast`／`_send`；Gateway 的 `bumpFee`／
  `markReplacement`／`findReceipt` 與 `sendBatch` 的直接廣播；Gasless 代送 `settleSent` 與 proof 已回收分支的「被取代」判定。Gateway 引用 sdk 的模組，sdk 不引用 `src`。
- `scripts/provider-settle.js`：每張憑證都有最終結果（已在鏈上結算、沒有可結算的金額、期限已過）才以 0 結束；等待超過上限 3、連續 RPC 錯誤 4（Provider_Guide §4）。
- 前端 Exit 頁：所有鏈上讀取同一個區塊；節點沒有那個區塊時退到 head − 2，再退到 latest 並提示；逐筆讀取同時最多 4 個 eth_call。

**與規則的差異或詮釋（理由）**

1. 規則 2「每一輪重送」：同一個版本兩次廣播至少相隔 `rebroadcastMs`（預設 15 秒）。SDK 與 Gateway 的等待迴圈每 0.5～1 秒一輪，每輪都廣播會被公開 RPC 限流。
2. 規則 4 的「明確拒絕達到 N 次」以**連續**計（節點接受或回 already known 時歸零），與第二輪 S-1 相同；期限條件成立時不要求拒絕次數（依原文的「或」）。
3. 規則 7 的「被拒的加價」定義為：最後一個版本是加價版本、廣播過、從沒被接受、而且被節點拒絕過。只有這時「低於最低價格」的立即加價才要等滿間隔；計時一律從最後一個版本的建立時間起算。
4. reth 的 `txpool is full` 歸為「低於節點最低價格」（它涵蓋交易池滿被擠掉；我們每個帳戶只有一筆在途，不會是帳戶過多）。無法辨認的錯誤歸為「其他明確拒絕」（只滿足放棄的三個條件之一）。
5. Gasless 代送不加價（`bump: false`；成本由使用者簽名的手續費支付，過高的 gas 由 `GASLESS_MAX_GAS_PRICE_GWEI` 暫停送出）；proof 已回收的分支不重送、不放棄，只判定結果。
6. anvil 1.7.1 的替換規則與 geth／reth 不同：只要 maxFee 嚴格較高就接受（`crates/anvil/src/eth/pool/transactions.rs`），沒有 +10%。所以情境 B 用「池中已有同 nonce、手續費更高的交易」
   取得 anvil 真實的 `replacement transaction underpriced`；「+10% 以內被拒」只在單元測試以 geth／reth 的規則驗證。
7. `SettlementTx.txHash` 的唯一性改為只限在途的列：放棄（nonce 未用）後重新預檢組出的交易可能與放棄的那一筆逐位元組相同（同項目、同 nonce、同行情），原本的唯一索引會讓它永遠送不出去（e14 E 發現）。
8. 規則 5 的寬限期讓 Gateway 判定 DROPPED 至少要兩輪；`sendBatch` 的等待迴圈內兩輪相隔 0.5 秒，之外是每小時一輪（D19），最多晚一小時把項目放回佇列。

**T 項目的處理**

| T | 怎麼處理 | 測試 | 修正前 |
|---|---|---|---|
| T-1 被拒一次後以較舊的版本為基準，算出重複的交易並停止加價 | 規則 1：基準是簽過的手續費最高的版本（`highestVersion`），新版本一定比所有既有版本高 ≥10% | e14「B SDK（T-1）」「B Gateway（T-1）」；單元「規則 1：T-1 基準是…」「規則 1：新版本的雜湊不會與既有版本重複」 | e14 兩項失敗（版本停在 2 個）；單元測試針對新的函式，舊程式沒有這個 API |
| T-2 放棄後腳本以 0 結束 | 迴圈只在所有項目 `final` 時結束；結束狀態 0／1／2／3／4 | 單元「T-2：在途交易被放棄後不結束…」「T-2：等待超過上限…（3）」「T-2：結束狀態…」；e11 的 s2 改為斷言結束狀態 3 | 前兩項在舊腳本上失敗（只跑 1 輪就 done）；第三項舊腳本沒有 `exitCodeOf` |
| T-3 `transaction underpriced` 被當成替換價格不足 | 分類分開；替換價格不足先比對；每個類別對應有出處的字串 | 單元「規則 3（T-3）…」「規則 3：每一筆有出處的真實節點字串…」（34 筆）；e14「B2 SDK（T-3）」「B2 Gateway（T-3）」（注入 reth 字串） | e14 兩項失敗（沒有立即加價）；舊的分類函式把它歸為 underpriced |
| T-4 放棄時沒有考慮仍在交易池的版本 | 規則 4：nonce 未用＋兩次相隔的檢查所有版本都不在池中＋拒絕或期限 | e14「E SDK」「E2 SDK（T-4）」「E Gateway」「E2 Gateway（T-4）」「E3 SDK」（餘額不足不計入）；單元 RULE4 十列、「S-1：期限已近但版本仍在交易池時不放棄」 | E SDK、E2 SDK、E3 SDK、E Gateway 失敗（舊 SDK 版本仍在池中就放棄、餘額不足也放棄；舊 Gateway 從不放棄）；E2 Gateway 舊程式也通過 |
| T-5 代送出金的回收分支沒有寬限期與第二次收據查詢 | 規則 5：所有呼叫端都用 `step` 的同一個判定；回收分支在寬限期內回 pending | e14「G …（T-5）」；也見「D／D2 SDK」「D／D2 Gateway」；x03 S-2 依寬限期改為兩輪；單元 RULE5 六列 | e14 G 失敗（收據落後時退回名額）；D、D2 的 SDK 與 Gateway 共四項失敗（立即判定被取代／DROPPED） |
| T-6 Gateway 被拒的加價每一輪都建立新版本 | 規則 7：計時從最後一個版本的建立時間起算；每輪最多一個新版本 | e14「T-6 SDK」「T-6 Gateway」（行情在被拒之後上漲）；單元 RULE7 七列 | e14 兩項失敗（被拒之後立刻又建立新版本） |
| T-7 Exit 頁釘選的區塊在落後的公開 RPC 上讀不到 | 整組改讀 head − 2；仍失敗讀 latest 並提示「資料可能不在同一個區塊」 | 前端「T-7：…（header not found／block not found: …／unknown block）」三項、「head − 2 也沒有時改讀 latest…」、「其他錯誤…不觸發退回」 | 舊模組沒有這個函式；以舊的 `readChallengeItems` 重現：落後的節點上直接拋出 `header not found`（頁面顯示讀取失敗） |
| T-8 只有項目釘在同一個區塊 | `readExitSnapshot`：Exit、視窗、可用餘額、挑戰上限與清單、MAX_RELEASE_ITEMS、項目與鏈上時間都在同一個區塊 | 前端「T-8：…都以同一個區塊讀取」 | 舊程式的 `ExitView.readExitState` 以 latest 讀取這些欄位（52a7edc 的 `ExitView.tsx`）；測試針對新的函式 |
| T-9 `markReplacement` 的寫入衝突後重送被拒的版本 | 規則 6：衝突就重新讀取、重新判定；版本不再有「被拒」標記，重送一律是最高版本 | e14「F SDK（T-9）」「F Gateway（T-9）」；單元「規則 6（T-9）：新版本保存失敗…不廣播」「規則 6：寫入衝突用完重試…」 | F SDK 失敗（兩個行程都看到收據時，後清除的一方拋出 STORE_CONFLICT）；F Gateway 舊程式也通過 |
| T-10 逐筆讀取同時 20 個 eth_call | 所有呼叫排成一列，同時最多 4 個 | 前端「T-10：沒有 Multicall3…最多 4 個」「T-10：某一批合併呼叫失敗…」 | 舊模組實測同時 20 個；第二輪的測試本身斷言「≤ 20」，已改寫 |

**真實節點的情境（`Backend/test/integration/e14-txpool-real-node.test.js`，anvil 1.7.1，關閉自動出塊）**

| 情境 | 供應商 SDK | Gateway | 修正前（同一份測試在 52a7edc 的程式上） |
|---|---|---|---|
| A base fee 上漲、版本被移出交易池 → 加價 → 只有一個版本上鏈 | 通過 | 通過 | 兩者皆通過 |
| B 替換被 anvil 以 `replacement transaction underpriced` 拒絕 → 之後以最高版本為基準（T-1） | 通過 | 通過 | 兩者皆失敗 |
| B2 重送得到 reth 的 `transaction underpriced`（注入）→ 立即加價（T-3） | 通過 | 通過 | 兩者皆失敗 |
| C 最高版本從交易池消失 → 重送最高版本 → 上鏈 | 通過 | 通過 | 兩者皆通過 |
| D nonce 被同一把金鑰的另一筆交易用掉 → 寬限期後才判定、項目重新預檢、不重複付款 | 通過 | 通過 | 兩者皆失敗 |
| D2 自己的版本已上鏈但收據落後 → 寬限期內不判定被取代 | 通過 | 通過 | 兩者皆失敗 |
| E 持續明確拒絕（anvil 的 `intrinsic gas too high -- tx.gas_limit > env.block.gas_limit`）、兩次都不在池中 → 放棄 → 下一批上鏈 | 通過 | 通過 | 兩者皆失敗 |
| E2 一直被拒（注入 reth 的 `exceeds block gas limit`／`tx fee … exceeds the configured cap`）但版本在池中 → 不放棄（T-4） | 通過 | 通過 | SDK 失敗；Gateway 通過（舊 Gateway 不會放棄） |
| E3 付 gas 的帳戶沒有 ETH（anvil 的 `Insufficient funds for gas * price + value`）→ 告警、不放棄、補足後上鏈 | 通過 | — | 失敗 |
| F 兩個行程共用紀錄、同時判定要加價 → 只有一個新版本、只有一筆上鏈（T-9） | 通過 | 通過 | SDK 失敗；Gateway 通過 |
| T-6 被拒的加價之後行情上漲 → 仍等滿間隔 | 通過 | 通過 | 兩者皆失敗 |
| G 代送出金的交易上鏈但 revert，proof 回收時收據落後 → 寬限期後查到收據：EXPIRED、`gasSpent`、不退名額（T-5） | — | 通過 | 失敗 |

合計：新程式 22／22 通過；修正前的程式 16 項失敗、6 項通過（A×2、C×2、E2 Gateway、F Gateway）。要求在舊程式上失敗的 B、D、E（SDK 與 Gateway 各一）全部失敗。
注入的字串都取自 `Backend/test/fixtures/node-errors.js`（reth v2.5.2——Base 公開端點 `web3_clientVersion` 回報的版本——的
`crates/rpc/rpc-eth-types/src/error/mod.rs`；geth v1.17.10 的 `core/txpool/errors.go`、`core/error.go`、`core/txpool/validation.go`、`internal/ethapi/api.go`；
op-geth v1.101702.3 的同名檔案；nitro v3.12.2 的 `execution/gethexec/sequencer.go`；anvil 1.7.1 的實測回應）。

**改寫或刪除的替身測試**

| 測試 | 處理 | 原因 |
|---|---|---|
| `test/unit/settlement-poster.test.js`（R-3 兩項、S-4、S-5） | 刪除（誤併入 commit d3681b3） | 替身節點沒有交易池查詢、nonce 固定；S-4／S-5 斷言「重送最後一個被接受的版本」「被拒的版本不是加價的基準」，與規則 1、2 相反。改由狀態機的表格測試與 e14 的 Gateway 情境涵蓋 |
| selfsettle「R-3：節點以 REPLACEMENT_UNDERPRICED 拒絕替換時，該版本標為被拒…重送改用前一個被接受的版本」 | 刪除 | 與規則 1、2 相反；對真實節點重送較低的版本只會得到 underpriced。e14 B 涵蓋 |
| selfsettle「S-1：節點一直明確拒絕（付 gas 的帳戶沒有餘額）…放棄」 | 刪除 | 餘額不足不計入放棄（§17.3）。e14 E3 以 anvil 的真實回應涵蓋 |
| selfsettle「S-1：…最早的結算期限只剩不到安全邊際時立即放棄」 | 改寫 | 放棄要求兩次相隔的檢查都不在交易池；錯誤字串改用 geth 的 `tx fee (…) exceeds the configured cap (…)` |
| selfsettle「S-1：期限已近但版本仍在交易池時不放棄」 | 新增 | T-4 的替身版本 |
| selfsettle「S-1：同一輪的批次被放棄後，後面的批次這一輪不再送」 | 改寫 | 拒絕原因由餘額不足改為 reth 的 `exceeds block gas limit` |
| selfsettle「S-4」 | 改寫 | 不再有 `status` 標記；斷言重送的是最高版本、廣播結果有記錄 |
| selfsettle「等待逾時保留在途紀錄…」 | 改寫斷言 | 等待期間依規則 2 重送同一筆，斷言改為「只有一筆交易」 |
| 替身鏈 `fakeChain` | 新增 `getTransaction` | 規則 4 需要查詢是否在交易池 |
| `test/unit/txpool.test.js`（S-9 三項） | 改寫為表格測試（46 項） | 舊的測試斷言 `transaction underpriced` 屬於 underpriced（T-3）；`broadcast()` 已移除 |
| e04「逾時後重送同一筆」 | 改寫 | 重送的間隔改由 `SETTLEMENT_REBROADCAST_MS` 控制 |
| e04「被同 nonce 的其他交易替換」、x03 S-2 | 改寫 | 規則 5：第一輪只記下時間，下一輪才判定 |
| e11「沒有結算附署者不能送」 | 改寫 | 這張憑證不是最終結果：`--max-wait-minutes 0`、斷言結束狀態 3 |
| 前端 exit-read「S-8：…同時處理 10 個項目」 | 改寫為 T-10 | 原本斷言最多 20 個呼叫同時進行，正是 T-10 |

**限制與未驗證**

- 沒有在公開測試網或主網送任何交易；reth、geth、nitro 的回應以原始碼中的字串注入驗證，只有 anvil 的回應是實測。Base 的公開端點只做了 `web3_clientVersion` 的唯讀查詢。
- anvil 沒有 +10% 的替換規則，也不會回 `transaction underpriced`、`txpool is full`、priority fee 下限；這些只以注入或替身驗證。
- 放棄會重用未用掉的 nonce。被放棄的版本若其實還在別的節點的交易池而之後上鏈，重送的批次會變成「被取代」、項目重新預檢後以 `ALREADY_SETTLED` 略過：不會重複付款，但多付一筆 gas。
- Gasless 代送跨行程時只有在途紀錄以版本號比較後寫入；既有的「兩個行程同時把 QUEUED 改成 SENT」不是原子的（§13.5：同一把金鑰只應由一個行程使用）。
- 單元測試針對新的純函式，無法在舊程式上執行；修正前的行為以 e14 與上表的重現（T-7、T-10）為準。
- commit 順序：e14（0e6e4d4）在實作（7689a2f）之前，兩者之間的 commit 上 e14 會失敗；`settlement-poster.test.js` 的刪除誤併入規格的 commit（d3681b3）。依「不做 reset」沒有改寫歷史。

### 16.6 第三輪的驗證（2026-10-29，本機；HEAD 7689a2f 的程式）

| 命令 | 結果 |
|------|------|
| `cd Backend && npx prisma generate && npm test` | ABI、OpenAPI 一致（42 個端點）；單元 126／126 通過（含「sdk 不引用 Gateway 的程式」） |
| `cd Backend && npm run test:env:up && npm run test:int`（連續 2 次） | 164／164、164／164（新增 e14 的 22 項） |
| `node --test --test-concurrency=1 test/integration/e14-txpool-real-node.test.js`（單獨 5 次） | 22／22 × 5（每次約 43 秒） |
| 同一份 e14 在修正前的程式（52a7edc 的 worktree，只換入測試檔、harness 與 fixture） | 6 通過、16 失敗，失敗原因見 §16.5 |
| `cd frontend && npm test && npm run build` | 182／182；建置通過 |
| `prisma migrate diff`（全部 migration 對 schema） | 只有既有的兩個 GIN 索引（Prisma 不管理）；0010 沒有造成差異 |
| `cd foundry` | 沒有修改合約，本輪未重跑 forge |

另：實作途中跑過一次整套整合測試（中途修改了代送錯誤訊息的文字，不計入驗收）為 163／164，失敗的是 x03 斷言 `lastError` 含 `outcome unknown`；已改回原本對外的文字後 x03 25／25。

### 16.7 第四輪：修正與減法（U-0～U-10，2026-10-30）

第一部分修正第四輪審查的 U-0～U-10；第二部分在不改行為的前提下做減法。規格見 [協議規格 §17](Backend/docs/Protocol_Spec_v3.md)
（2026-10-30 的修訂：規則 1、4、7、§17.1 的廣播紀錄與「曾被接受」、§17.3、§17.4）。

#### 第一部分：U-0～U-10

| U | 原因 | 修了什麼 | 回歸測試 | 修正前是否失敗 |
|---|------|----------|----------|----------------|
| U-0（高） | 測試的時間戳碰撞，不是產品程式的錯：出金請求以 (帳戶, 金額, 時間戳) 識別，E7 第二次請求用 `nowSec() - 5`，與 before 的請求剛好相隔約 5 秒時兩者相同，Gateway 正確地回傳同一張 proof（`replay: true`、nonce 1），再執行就 revert `Vault__NonceAlreadyUsed`。第三輪讓 `settlement.runOnce` 多等一次輪詢，兩次請求的間隔落到 4～4.5 秒，碰撞因此常常發生 | 測試由第一張的時間戳加 1、2 秒決定之後的請求，並斷言 `replay` 為 false（`e07-redis-loss-pg-restore.test.js`） | E7「PG 由較舊的備份還原…」 | 是，不定期：fafaca1 的程式 3 次中 2 次失敗（見下方證據） |
| U-1（高） | 兩個機制。① `forge script` 沒有 `--slow` 時同時送出同一個帳戶的多筆交易，anvil 1.7.1 偶爾把 nonce 已補齊的交易永遠留在 queued，forge 一直等收據；② 建立環境失敗時已啟動的伺服器與 anvil 沒有關閉，測試行程結束不了，只能等到 600 秒的檔案逾時，被執行器以信號結束時沒有 hook 收掉 anvil | harness：每一步有上限（「等待 X 超過 N 秒」），forge 逾時附上 anvil 的 `txpool_status`；forge 一律 `--slow`；建立環境失敗時依相反順序收掉已啟動的資源；子行程登記並在 exit／SIGTERM／SIGINT／SIGHUP 時結束；anvil 由看守的 shell 啟動，測試行程被 SIGKILL 時 1 秒內結束 anvil | `h01-harness-cleanup.test.js`（4 項） | 是：舊 harness 上建立環境失敗時等到檔案逾時並留下 2 個 anvil；逾時與 SIGKILL 都留下 anvil；沒有 `runSync` |
| U-2（中） | 放棄只看拒絕次數或期限，不看交易是否曾被節點接受；被接受過的版本可能仍在別的節點的交易池、之後上鏈 | 拒絕次數與「期限已近」只對從未被接受的紀錄成立；曾被接受的紀錄在期限過了（`chainNow > settleBy`）之前不放棄。沒有逐次結果的舊資料：SDK 依版本的舊 `status` 轉換；Gateway 第三輪之前的列第一版視為可能已被接受 | `txpool.test.js` 規則 4（第四輪）U-2 五列；`settlement-tx.test.js`「U-2：舊資料列…」；e14「E SDK（U-2）」「E Gateway（U-2）」 | 是：曾被接受的三列與兩個 e14 情境在舊程式放棄；舊資料列那項在舊程式放棄 |
| U-3（中） | `_runOnce` 只在 pending 或 contended 時結束；批次在等待中被放棄（DROPPED）後，同樣的項目立刻組成新批次再被拒，一輪內重建 `maxBatchesPerRun` 次 | sendBatch 的結果不是 mined 時結束這一輪（與 SDK 相同） | e14「U-3 Gateway：…一次執行只建立一筆在途紀錄」 | 是：舊程式一輪建立 4 筆 |
| U-4（中） | 同一輪廣播之後再呼叫狀態機時，沿用廣播前觀察的交易池：被接受而清除的 `absentSince` 又被記上 | 這一輪已有新的廣播結果時不判定放棄、不更新 `absentSince`（放棄的判斷在每一輪廣播之前做） | 規則 4（第四輪）U-4 兩列 | 是 |
| U-5（中） | 計時到期就加價，不論版本是否被接受：餘額不足的期間每 `bumpAfterMs` 加一次價，補足後上鏈的是上限的手續費 | 只在有版本被接受過或出現低於最低價格時加價；計時從最後一個版本與第一次被接受中較晚者起算 | 規則 1、7（第四輪）U-5 五列；「U-5 餘額不足一段時間後補足：上鏈的是第一版的手續費」；e14「E3 SDK」 | 是：舊程式上鏈的是加價到上限的版本；e14 舊程式建立了多個版本 |
| U-6（中） | 收據查詢有錯誤時仍判定放棄：nonce 可能讀自落後的節點 | `receiptsKnown === false` 的一輪不判定放棄 | 規則 4（第四輪）U-6 | 是 |
| U-7（中） | `io.sign` 與非衝突的 `io.save` 錯誤直接拋出：SDK 整個 `selfSettle` 失敗，這一輪的結果遺失 | txrunner 計入 `ioErrors`、以 pending（`sign-failed`／`save-failed`／`load-failed`）結束；沒保存成功的新版本不廣播。SDK 的 `out.ioErrors`；結案清除失敗也照常回報 | 「U-7 簽名逾時…」「U-7 保存失敗（EIO）…」「U-7 只是等待時的保存失敗」；selfsettle「U-7：pendingTx store 寫入失敗…」 | 是：四項在舊程式拋錯 |
| U-8（低） | `broadcasts` 只合併連續相同的結果：結果交替時每次廣播多一筆，紀錄無限增長 | 每一種結果一筆（次數、第一次與最後一次的時間、最後一次的訊息），最近的排在最後；舊紀錄在下一次記錄時合併 | 「U-8 廣播紀錄的大小有上限：KNOWN／RETRYABLE 交替 1000 次」「U-8 第四輪之前的紀錄…合併」 | 是：舊程式 1000 筆 |
| U-9（低） | 每一輪都讀鏈上時間、逐一查收據、到上限仍讀行情；Gateway 送出後每 500ms 輪詢 | 鏈上時間由狀態機要求時才讀；各版本的收據同時查；已到上限不讀行情；Gateway 的輪詢改為 1 秒（Base 約 2 秒一個區塊）。SDK 的 1 秒維持（見下） | 「U-9 一輪的 RPC 次數…」；規則 4（第四輪）U-9 兩列；規則 1、7（第四輪）U-9 | 是 |
| U-10（低） | Gateway 專屬的轉換與比較後寫入只在整合測試中被執行 | `recordOf`（含舊資料列）、保存的 where／data、DROPPED 的 txRev 條件、MINED 時 txHash／replacements 的改寫抽到 `src/workers/settlementTx.js` | `settlement-tx.test.js`（6 項） | 抽出之前沒有這些函式（測試無法載入）；行為由整合測試涵蓋，抽出時逐一保持 |

**U-0 的根因與證據**：以除錯版的 E7 量測（5／5 次）：第二次請求回應 `"nonce":1,"replay":true`，兩次請求的時間戳相同。

| 程式 | `settlement.runOnce`（一批） | before 的請求到測試 4 的請求 | 時間戳 | 結果 |
|---|---|---|---|---|
| 52a7edc（第三輪之前） | 約 176～189 ms | 3.0～3.3 秒 | 第二次早 1～2 秒 | 3／3 通過 |
| fafaca1 | 約 750～769 ms（第一輪廣播後等 500 ms 再查收據） | 4.0～4.5 秒 | 3 次中 2 次相同 | 2／3 失敗 |

產品的行為正確（同一個請求重送得到同一張 proof 是冪等設計）；e01 的 `early` 請求回 402、不寫入資料，不受影響。

**U-1 的根因與證據**：
- 卡住的位置：harness 加上每一步的上限與追蹤後，整套測試的第 2 次執行在 e14 的建立環境中以「等待 forge script script/DeployRouters.s.sol:DeployDepositRouter 超過 180 秒」失敗（同一個腳本平常約 1 秒）。之前回報的 x03（兩次）與 e05（一次）都卡在建立環境，而 x03 的建立環境同樣執行這個腳本，e05 執行 Deploy.s.sol。
- forge 的送出方式：在 forge 與 anvil 之間放記錄的代理量測 DeployDepositRouter 的 7 筆交易：沒有 `--slow` 時同一個帳戶的 `eth_sendRawTransaction` 最多 2 筆同時在途，`--slow` 時 1 筆（各 3 次，結果相同）。
- anvil 的行為：同一個帳戶並行、亂序送出 8 筆，200 輪中有 1 輪只上鏈 2 筆、6 筆永遠留在 `queued`（`txpool_status` 為 `queued: 0x6`），即使 nonce 已補齊。按順序同時送 2 筆的 1000 輪沒有重現；所以 forge 卡住的確切狀態（是否就是留在 queued）沒有在真正卡住的那一次被記下——之後若再發生，錯誤訊息會附上 anvil 的 `txpool_status`。測試網的部署腳本本來就加 `--slow`。
- 卡住之後的第二個問題：e14 的 before 失敗後，行程又停了 4 分鐘以上沒有結束（已啟動的證明服務、RPC 代理與 anvil 沒有關閉），舊程式會一直等到 600 秒的檔案逾時；舊 harness 在逾時時以 SIGTERM 結束、沒有 hook，留下 anvil。
- 修正後：不加 `--slow` 的整套測試（為了觀察而暫時關閉）與加上的整套測試都沒有再卡住；H01 驗證失敗或卡住時行程在幾秒內結束、不留下 anvil。

**U-9 的 RPC 次數**（`txpool.test.js`「U-9 一輪的 RPC 次數」）：

| 一輪 | 修正前 | 修正後 |
|---|---|---|
| 有收據（上鏈），1 個版本 | nonce、收據、鏈上時間：3 次 | nonce、收據：2 次 |
| 2 個版本、加價到期、已到上限 | nonce、收據 ×2（依序）、鏈上時間、行情：5 次 | nonce、收據 ×2（同時）、鏈上時間：4 次 |
| 在途、有期限（settleBy） | nonce、收據 ×n、鏈上時間 | 相同（期限條件需要鏈上時間） |

輪詢間隔：Gateway 送出後等待收據由 500ms 改為 1 秒（`POLL_MS`；每輪 2＋n 次呼叫，Base 約 2 秒一個區塊，500ms 有一半以上是空查）。
SDK 的 `pollMs` 預設 1 秒維持：自行結算在 Gateway 停機時才用、`waitTimeoutMs` 預設 60 秒，每輪 2～3 次呼叫，在公開 RPC 的限流內；可由 `limits.pollMs` 調整。

**行為改變的影響**：曾被接受的在途交易在期限前不再因為一直被拒而放棄；拒絕的原因（例如節點的手續費上限設定）排除之前，同一個付 gas 的帳戶不送新批次。
Runbook §4.4 與供應商指南 §4 已寫明如何辨認（「曾被接受」看 `broadcasts[].result` 是否出現 `accepted`／`known`）。

#### 第二部分：減法與整理

不改 API、ABI、OpenAPI、資料庫 schema、簽名格式、錯誤碼與對外的錯誤訊息；沒有修改 `foundry/src`；`Vault` 的 `creditUser`、`creditTreasury`、
`debitUserToTreasury` 未動（FIX_PLAN CP-12）；`Backend/sdk/` 仍不引用 `Backend/src/`（單元測試「sdk 不引用 Gateway 的程式」）。

| 項目 | 刪除／合併 | 證據 |
|---|---|---|
| 在途紀錄的欄位 | `recordOf`、`relayRecord`、SDK `_normalize` 各寫一份的 §17.1 欄位預設值 → `txpool.normalizeRecord` | 三處的欄位與預設值逐一相同；nonce 為 null（Gasless 舊列）時保持 null |
| 紀錄 → txState | `stateOf` 與 `relayState` → `src/chain/txversion.js` 的 `stateOf` | 兩個函式內容相同 |
| `ACCEPTED_LIKE` | 兩個 worker 各一份 → `txpool.ACCEPTED_LIKE` | 同一個集合（accepted、known） |
| 最近一次的廣播結果 | 各處取 `broadcasts` 最後一筆 → `txpool.latestBroadcast` | 第四輪的格式最近的在最後；舊格式合併後最後一筆相同 |
| 遮掉網址 | 七處相同的正規式（txrunner、SDK settle 與 index、provider-settle、gaslessRelayer 兩處、alerts）→ `sdk/common/redact.js` | 只合併「網址換成 `<url>`」這一步；各處的文字來源、長度與空白處理不變（這些訊息出現在 API 與 SDK 的結果中，所以三個 `shortError`／`errText`／`_short` 不合成一個） |
| 沒有呼叫者的函式 | `settlementService.invalidateFeeCache`、`alerts._resetThrottle`、`eip712.recoverSettlementAttestationSigner`、`ledger.lockAccounts`、`indexer/handlers.resetInterfaces`、`reconciliation.lastResult`（與 `_last`）、`abis.EXIT_STATUS`、`chain.getRegistry`；`txrunner` 的 `shortError` 從匯出移除 | 以名稱搜尋整個 repo（Backend 的 src、sdk、scripts、test、examples、experiments，frontend，文件）：除了定義與匯出之外沒有引用 |
| 測試輔助 | e11／e12 的 `providerRun` → `env.providerRun`；x03／e14 的 `withdraw` → `env.requestWithdraw`（加 `extra`）；x03／e14 的 `todayBudget` → `xc.relayWithdrawBudgetUsed()` | 送出的請求內容、時間戳的預設值與錯誤處理逐一相同（e12 以 `expectFail: true` 保持不拋錯） |
| 過時的註解 | settlementPoster、SDK settle、gaslessRelayer 開頭與 SDK 預設值的放棄條件；provider-settle 的字面值 `"retryable"` → `txpool.CLASS.RETRYABLE` | 第三輪的說明與第四輪的規則不符 |

行數（不含 `abis.generated.json`；`src`、`sdk`、`scripts` 不含測試，`test` 另計）：

| | fafaca1（開始） | 第一部分之後（bd0eced） | 第二部分之後 | 第二部分的變化 |
|---|---|---|---|---|
| `Backend/src` | 10,802 | 10,857 | 10,798 | −59 |
| `Backend/sdk` | 3,365 | 3,511 | 3,545 | +34（新增共用的 `redact.js` 與 `normalizeRecord`，取代 src 與 sdk 中的重複） |
| `Backend/scripts` | 1,653 | 1,653 | 1,654 | +1 |
| `Backend/test` | 13,595 | 14,310 | 14,291 | −19（之後另加 H01 與其測試對象 128 行，最後為 14,419） |

**沒有處理的候選與原因**：
- `provider-settle.js` 與 `settle.js` 的重試／計數：兩者在不同層——`settle.js` 回報一次呼叫內的 `rpcErrors`／`ioErrors`，腳本計算連續失敗的輪數並退避；最終狀態由 `settle.js` 的 `items[].final` 決定、腳本只彙整。沒有找到重複的邏輯，不合併。
- 三個錯誤文字函式（`txrunner.shortError`、gaslessRelayer `errText`、SDK `_short`）：輸出不同（來源、300／160 字、是否壓縮空白），合成一個會改變對外的訊息；只合併了遮掉網址的規則。
- 只在檔內使用、但仍被匯出的名稱（例如 `ledger.COLUMN`、`indexer.processLog`、`expiryCron.expireLocked`、`luaScripts.*`、`scripts/testnet/lib.js` 的 `KEYS_FILE` 等）：刪掉匯出不減少任何邏輯，部分供維運時手動呼叫；SDK 對外的 `AgentError`、`e2ee.VERSION`、`EXPORT_FORMAT`、`REJECT_REASONS` 屬於參考實作的介面，保留。
- `.env.example`：逐一搜尋每個鍵，全部仍被程式讀取，沒有可刪的設定。
- 超過 150 行的函式：`selfSettle`（約 180 行）與 `runRound`（約 150 行）。拆分需要搬動在途紀錄與項目狀態的共用變數，風險大於收益，本輪不拆。
- 測試中的一行常數與小函式（`USDC`、`sleep`、`newSalt`）：各檔一行，合併不減少邏輯。
- 單元測試中三個 `fakeChain`（selfsettle、provider-settle-script、txpool）：模擬的對象不同（ethers provider、腳本的 run、txrunner 的 io），不是重複。

### 16.8 第四輪的驗證（2026-10-30，本機；HEAD adb717c 的程式）

| 命令 | 結果 |
|------|------|
| `cd Backend && npx prisma generate && npm test` | ABI 與編譯產物一致、OpenAPI 一致（42 個端點）；單元 156／156 通過（含「sdk 不引用 Gateway 的程式：sdk/ 與 examples/ 內沒有對 src/ 的 require」） |
| `cd Backend && npm run test:env:up && npm run test:int`（連續 3 次，每次後列出 anvil 行程） | 171／171、171／171、171／171；沒有逾時；每次結束後 anvil 行程 0 個（每次約 8 分鐘） |
| E7 單獨連續 10 次 | 4／4 × 10（每次 17～18 秒），anvil 0 個 |
| x03 單獨 1 次 | 25／25（36 秒），anvil 0 個 |
| e14 單獨 5 次 | 25／25 × 5（每次 52～56 秒），anvil 0 個 |
| 新的 e14 在修正前的產品程式上（暫時換回 fafaca1 的 `Backend/sdk`、`Backend/src`，測試與 harness 用新的；跑完還原） | 21 通過、4 失敗：E SDK（U-2）被放棄；E3 SDK（U-5）餘額不足期間簽了 7 個版本；E Gateway（U-2）被標為 DROPPED；U-3 一次執行建立 4 筆 DROPPED |
| 新的單元測試在修正前的程式上（txpool.test.js、selfsettle.test.js） | txpool：18 項失敗（U-2、U-4、U-5、U-6、U-7、U-8、U-9 各列）；selfsettle：U-7 失敗 |
| H01 在修正前的 harness 上（fafaca1 的 harness.js、crosschain-harness.js） | 4／4 失敗：建立環境失敗時等到 120 秒的檔案逾時；逾時與 SIGKILL 後留下 anvil（這次共 6 個，事後清除）；沒有 `runSync` |
| `cd frontend && npm test && npm run build` | 182／182；建置通過 |
| 第一部分加上前兩項減法（c26230e）之後的整套整合測試 | 167／167（之後的減法：刪除沒有呼叫者的函式、合併測試輔助、註解，由上面 3 次整套測試涵蓋；每一項減法後都跑過單元測試） |

觀察 U-1 時的額外紀錄：加上每一步的上限後，第 2 次整套測試在 e14 的 DeployDepositRouter 卡住 180 秒（見 §16.7）；為了觀察而暫時拿掉 `--slow` 的
一次整套測試 164／164 沒有卡住（卡住是偶發的）；加上 `--slow` 之後的 4 次整套測試都沒有卡住。合約沒有修改，本輪未重跑 forge test。

另：整理期間在工作用的 git worktree 中以 `git add -A` 誤把 `Backend/node_modules` 的符號連結一併提交（058fb3a），cherry-pick 回主要的工作目錄時
把本機的 `node_modules` 換成了連結；已以 877e6c7 從版本庫移除，並以 `npm ci` 依 package-lock 重新安裝。依「不做 reset」的規則，沒有改寫歷史。


### 16.9 第五輪：Windows 與 CI、舊格式紀錄、加價與重組（V-0～V-11，2026-11-02）

範圍鎖定在第五輪審查的 V-0～V-11，不加新功能；目標是 PR #22 的 CI 全綠。規格見 [協議規格 §17](Backend/docs/Protocol_Spec_v3.md)
（2026-11-02 的修訂：17.1 舊格式紀錄的期限、規則 1 與 7 的加價條件、17.5 的放棄後與執行失敗）。

| V | 原因 | 修了什麼 | 回歸測試 | 修正前是否失敗 |
|---|------|----------|----------|----------------|
| V-0 | CI 第一次執行（[run 41384061202](https://github.com/foodpenguin/X402_Topic/actions/runs/41384061202)，HEAD d5360e8）四個 Linux 工作全部通過（整合測試 171／171）。之後 [run 41388101177](https://github.com/foodpenguin/X402_Topic/actions/runs/41388101177) 的 Linux 單元測試偶發失敗：「FileStore：同一個基準版本的 put 只有一個成功」第 18 輪兩個 put 都成功。原因是 FileStore 的心跳間隔為 `max(1000, staleLockMs/3)`：staleLockMs 小於 3 秒時，活著的持有者在臨界區內停留超過 staleLockMs（CI 的 fsync 較慢）就被判定過期並被清除，被清除的持有者之後仍照常寫入 | 鎖與破鎖鎖的心跳都依 `staleLockMs/3`（下限 5ms）；`put` 在資料落盤後、取代檔案前確認鎖仍是自己的，不是就以 StoreConflict 失敗並刪除暫存檔，不覆蓋別人寫入的版本；失敗的 put 不改呼叫端的 `_v`。殘餘的時間假設（在「確認」與「改名」之間停住超過 staleLockMs）寫在 store.js 的註解 | sdk「FileStore：活著的持有者在臨界區內停留超過 staleLockMs 時，鎖不會被判定過期…」「持有者停住、鎖被別人清除並取得後，它的 put 不寫入…」 | 是：兩項在修正前都失敗。原 50 輪測試在本機持續磁碟負載（dd＋fsync）下：修正前 6 次中 5 次失敗，修正後 12 次（每次 6 個 FileStore 測試）全部通過 |
| V-1 | CI 沒有 Windows 執行環境，使用者電腦上的 Windows 問題沒有被測到 | 新增 `backend-windows`：後端單元測試與整合測試全部。PostgreSQL 用映像內建的 17（服務預設停用，這裡啟動），Redis 用 Redis 7 相容的 Memurai Developer；E7 的備份還原用內建的 pg_dump／pg_restore（`TEST_PG_BIN`）；forge／anvil 用 foundry-toolchain（在 windows-latest 上安裝原生的 forge.exe／anvil.exe，已確認可用，所以沒有保留 npm 備援；需要時可改用 `@foundry-rs/forge`、`@foundry-rs/anvil`，harness 會以 node 執行 `.cmd` 指向的進入點）。第一次執行時 `resolveCommand` 把絕對路徑（node.exe、PGBIN 下的 pg_dump）當成命令名稱，整合測試 172 項中 3 項失敗（[run 41385604417](https://github.com/foodpenguin/X402_Topic/actions/runs/41385604417)），2d2d673 修正 | 整個 Windows 工作 | 見 V-2、V-3 |
| V-2 | Windows 上 anvil 由 `shell: true` 直接啟動，沒有看守；測試行程被強制結束（TerminateProcess）時不會執行任何 hook，每次逾時都留下 anvil；SIGKILL 的情境在 Windows 上被略過 | anvil 改由 node 的看守行程（`anvil-watchdog.js`）啟動：每 500ms 確認測試行程還在，不在就結束 anvil；Linux、macOS、Windows 相同。H01 不再略過 Windows | H01「測試執行器因逾時結束測試檔」「測試行程被強制結束」 | 是：Windows 的 CI 上以第五輪之前的 harness 執行 H01：「測試執行器因逾時結束測試檔」失敗（anvil still running on 61332, 61335），強制結束的情境被略過，結束後留下 2 個 anvil（見下方 CI）；與使用者電腦上的結果相同 |
| V-3 | `runSync` 在 Windows 上 `shell: true`，參數經過 cmd.exe：`>` 被當成重新導向，在 repo 內產生 `Backend/{}`；逾時只結束 cmd.exe，真正的子行程佔著輸出管道，`execFileSync` 不會返回 | 外部命令改由 `proc.run`：不經過 shell；Windows 上 npm 的 `.cmd` 包裝改以 node 執行它指向的 .js 進入點，prisma 直接執行 `prisma/build/index.js`；逾時時結束整個行程樹（Windows：`taskkill /T /F`；其他平台：行程群組），不等輸出管道 | H01「外部命令逾時…並結束整個行程樹」（子行程再啟動孫行程）、「參數含 > & \| ^ \" 時原樣傳給子行程，而且沒有產生任何檔案」 | 是：Windows 的 CI 上以第五輪之前的 harness 執行 H01：「每一步有上限」失敗，結束後 `git status` 出現 `?? Backend/{}`（見下方 CI） |
| V-4 | 0010 之前的 `SettlementTx`（txState 為 `{}`）與第三輪之前的 SDK 在途紀錄沒有 `settleBy`；第一版被當成「可能已被接受」，`abandonReason` 在 `settleBy == null` 時一律回 null，永遠不放棄，Gateway 的結算全部停住 | Gateway：由所含項目的 ticket 的 `settleDeadline` 取最早的；SDK：由證據中對應憑證的 expiresAt + 寬限期 + 自行結算時段取最早的。算不出來時視為從未被接受（連續被拒的規則可以生效）並告警 | settlement-tx「V-4 舊資料列…」（3 項）；selfsettle「V-4：舊格式的在途紀錄…」（2 項）；e14「V-4 Gateway」 | 是：單元 4＋2 項、e14 1 項在修正前失敗 |
| V-5 | U-5 之後，從未被接受、也沒有低於最低價格時不啟動加價計時；池中有同 nonce 的其他交易時每一版都得到 replacement transaction underpriced，永遠推不進去 | 從未被接受、但出現過替換交易出價過低時，與低於最低價格相同，從最後一個版本的建立時間起計時加價 | txpool「V-5」3 列；e14「V-5 Gateway：同一把金鑰、同一個 nonce 的交易佔住交易池…」 | 是：單元 2 列、e14 在修正前失敗（一直不加價） |
| V-6 | 上一輪的在途交易在 `reconcileOutstanding` 被判為放棄或被取代時算成 dropped，`inFlight = 0`，同一輪立刻以同樣的項目送出新批次（與 SDK、與註解不一致） | `reconcileOutstanding` 回傳 `{pending, dropped, reverted}`；有放棄或被取代時這一輪不送新批次 | e14「E Gateway（V-6）」「D Gateway」；e04「交易被同 nonce 的其他交易替換」 | 是：e14 兩項在修正前失敗（同一輪建立了新的交易） |
| V-7 | `finishMined` 在 `receipt.status !== 1` 時也回 mined，項目回到 QUEUED、不在 exclude 中，同一輪最多重組 `maxBatchesPerRun` 次、每次都付 gas | 執行失敗回報 reverted：這些項目在這一輪剩下的迭代中排除並告警；同一張憑證連續兩輪都失敗時，下一輪以上次的一半大小送出（逐次對半；狀態存在行程內） | e14「V-7 Gateway：預檢通過、上鏈後執行失敗的批次…」（以 RPC 代理讓 gas 估計不足） | 是：修正前一輪送出 4 次 |
| V-8 | harness 載入時登記的 SIGINT／SIGTERM 處理先呼叫 `process.exit()`，dev-stack 自己的清理（等 1.6 秒、刪資料庫、關 Redis）永遠來不及執行 | `onShutdown()` 登記清理，收到信號時依相反順序執行完（每項最多 15 秒）才結束子行程與行程；dev-stack 改用它 | `test/integration/dev-stack-shutdown.check.js`（啟動 dev-stack、送 SIGINT、檢查資料庫已刪除、Redis 已關閉、anvil 已結束） | 是：舊 harness 上 `databaseDropped: false`、`redisClosed: false` |
| V-9 | U-7 之後 txrunner 不再拋出簽名與保存錯誤，改回傳 ioErrors；gaslessRelayer 與 SDK 的 `_autoSettle` 沒有讀取，PostgreSQL 寫入失敗時沒有任何訊號 | txrunner 另回傳最後一次的訊息 `ioError`；gaslessRelayer、settlementPoster 在 ioErrors > 0 時發 alert（附原因；依類別節流）；SDK 的 `autoSettle` 告警 `self-settle: io_errors`（每個行程每 5 分鐘最多一次） | io-error-alerts「V-9 Gasless 代送…」；sdk「V-9 供應商…」 | 是：兩項在修正前失敗 |
| V-10 | `step()` 與 `runSync` 在 finally 寫 done，失敗的步驟也顯示完成；廣播紀錄在每一步重新整理多次，`wasRefused`、`lastBroadcastAt` 讀原始清單；`legacy` 標記在第一次整理時遺失 | 步驟成功寫「done（N ms）」、失敗寫「failed（N ms）：原因」；廣播紀錄在 `normalizeRecord`（SDK 的 `_normalize` 也經過它）整理一次，所有讀取用同一個結果，並保留 `legacy` 標記。行為不變 | txpool「V-10 廣播紀錄在 normalizeRecord 整理一次…」；既有測試全部通過 | 是（legacy 標記與整理） |
| V-11 | 使用者電腦上 E7 單獨 22 次失敗 1 次（當時沒有保留輸出） | CI 的 Linux 工作暫時以迴圈單獨執行 E7 30 次並保留每次的輸出（共 3 次 CI 執行）；沒有重現，迴圈已移除 | — | 沒有重現（見下方） |

**V-11 的結果**：沒有重現。CI 的 Linux 工作在 [run 41385604417](https://github.com/foodpenguin/X402_Topic/actions/runs/41385604417)、[run 41388101177](https://github.com/foodpenguin/X402_Topic/actions/runs/41388101177)、
[run 41388464365](https://github.com/foodpenguin/X402_Topic/actions/runs/41388464365) 各單獨執行 E7 30 次，共 90 次，失敗 0 次（每次的輸出存為 artifact `e07-runs`，保留 7 天）；
另外兩個平台的整套整合測試中 E7 也都通過（Windows 上使用內建的 pg_dump／pg_restore）。沒有修改 E7 或產品程式，也沒有加重試或放寬斷言；
暫時的迴圈與 artifact 已在 f70e489 移除。
可能的方向（未證實）：使用者的電腦是 Windows，第四輪的 harness 在 Windows 上經過 cmd.exe 執行外部命令、逾時無效（V-3），
E7 是唯一以 docker exec 執行 pg_dump／pg_restore 的測試；第五輪改為不經過 shell 之後，Windows 的 CI 上 E7 通過。

**V-8 的驗證**：`node test/integration/dev-stack-shutdown.check.js`（本機，Linux；f70e489 起也在 CI 的 Linux 整合工作執行）：
新程式 `{ exit: 130, databaseDropped: true, redisClosed: true, cleanupLogged: true, anvilStopped: true }`；
第五輪之前的 harness 與 dev-stack：`{ databaseDropped: false, redisClosed: false, cleanupLogged: false, anvilStopped: true }`。
Windows 無法對其他行程送 SIGINT，這個檢查只在其他平台執行；Windows 以 `POST /shutdown`（同樣經由 `harness.shutdown`）結束。

**CI（PR #22，GitHub Actions）**

| 執行 | HEAD | 結果 |
|------|------|------|
| [41384061202](https://github.com/foodpenguin/X402_Topic/actions/runs/41384061202) | d5360e8（第五輪之前） | 四個 Linux 工作全部通過；沒有 Windows 工作 |
| [41385604417](https://github.com/foodpenguin/X402_Topic/actions/runs/41385604417) | 第五輪的 harness 與 Windows 工作 | Windows 整合測試 3 項失敗（`resolveCommand` 的絕對路徑，見 V-1）；E7 ×30：0 次失敗 |
| [41388101177](https://github.com/foodpenguin/X402_Topic/actions/runs/41388101177) | 333cf67 | Windows 工作通過（單元 167／167；整合 175／175，略過 0 項；沒有留下 anvil）。同一個工作的暫時步驟以第五輪之前的 harness 執行 H01（[job 125093310439](https://github.com/foodpenguin/X402_Topic/actions/runs/41388101177/job/125093310439)）：1 通過、2 失敗、1 略過，留下 2 個 anvil，產生 `Backend/{}`。Linux 單元測試 FileStore 偶發失敗（V-0，39559d2 修正）；E7 ×30：0 次失敗 |
| [41388464365](https://github.com/foodpenguin/X402_Topic/actions/runs/41388464365) | e01e154 | 五個工作全部通過；E7 ×30：0 次失敗 |
| [41392488682](https://github.com/foodpenguin/X402_Topic/actions/runs/41392488682) | f70e489（FileStore 修正與移除暫時步驟之後） | 五個工作全部通過：合約 317 通過、4 略過；Linux 單元 169／169；Linux 整合 175／175，dev-stack 清理檢查 `databaseDropped／redisClosed／cleanupLogged／anvilStopped` 皆為 true；Windows 單元 169／169、整合 175／175（略過 0 項），沒有留下 anvil；前端 182 項中 178 通過、4 略過 |

本紀錄所在的文件提交另有一次 CI 執行，結果見本輪的交付回覆。前端工作的 4 項略過是第五輪之前就有的：跨語言簽名向量測試需要 `Backend/node_modules`，前端工作沒有安裝後端套件（本機 182／182 通過）；不在本輪範圍，列為後續。

**Windows 工作的涵蓋範圍**：後端 ABI 與 OpenAPI 一致性、單元測試全部；整合測試全部（`npm run test:int`：E1～E14、X 系列、H01，略過 0 項）。
PostgreSQL 是映像內建的 17（Linux 工作是 docker-compose.test.yml 的容器），Redis 換成 Redis 7 相容的 Memurai Developer。
不涵蓋：`schema-paths.check.js`（手動檢查用，不在 test:int 中，兩個平台的 CI 都沒有執行）、`dev-stack-shutdown.check.js`
（Windows 無法對其他行程送 SIGINT；在 Linux 工作執行）、合約與前端（只在 Linux 工作）。

### 16.10 第五輪的驗證（2026-11-02，本機；HEAD f70e489 的程式）

| 命令 | 結果 |
|------|------|
| `cd Backend && npx prisma generate && npm test` | ABI 與編譯產物一致、OpenAPI 一致（42 個端點）；單元 169／169 通過（含「sdk 不引用 Gateway 的程式」） |
| `cd Backend && npm run test:env:up && npm run test:int`（連續 2 次，每次後列出 anvil 行程） | 175／175、175／175（各約 8.5 分鐘）；略過 0 項；每次結束後 anvil 行程 0 個 |
| `node test/integration/dev-stack-shutdown.check.js` | 新程式：資料庫已刪除、Redis 已關閉、清理已記錄、anvil 已結束（結束碼 130）；第五輪之前的 harness：資料庫與 Redis 都沒有清理 |
| 新的 e14 在修正前的產品程式上（暫時換回 d5360e8 的 `Backend/sdk`、`Backend/src`，測試與 harness 用新的；跑完還原） | 5 項失敗：D Gateway、E Gateway（V-6 同一輪建立新交易）、V-4 Gateway（舊資料列永不放棄）、V-5 Gateway（一直不加價）、V-7 Gateway（一輪送出 4 次）；新程式 28／28 |
| 新的單元測試在修正前的程式上 | txpool：V-5 2 列、V-10 1 項失敗；settlement-tx：V-4 4 項失敗；selfsettle：V-4 2 項失敗；V-9 2 項失敗；FileStore（V-0）2 項失敗 |
| `cd frontend && npm test && npm run build` | 182／182；建置通過 |

合約（`foundry/src`）沒有修改；沒有部署、沒有送任何測試網或主網交易。

### 16.11 第五輪審查之後的後續修正（2026-11-02，本機 FP 分支）

第五輪合併（PR #22）之後，對第五輪的 `/code-review` 找到的 10 項的修正。編號沿用當時的清單（第 1～10 項）。
合約（`foundry/src`）、API、資料庫 schema 都沒有修改；沒有部署、沒有送任何測試網或主網交易。

| 項目 | 原因 | 修正 | 回歸測試 | 修正前 |
|------|------|------|----------|--------|
| 1 | Gateway 以「有沒有 versions」判斷舊列；被第四輪存回過的舊列有 versions、沒有 settleBy，永遠不會被放棄，結算停住 | `isLegacy` 改為「沒有 settleBy」；這類列由項目補上期限，補不上時移除所有「被接受」的紀錄 | `settlement-tx`「後續第 1 項」3 項 | 2 項失敗（第 3 項是新列不受影響的防護） |
| 2 | SDK 期限補不上時只移除有 `legacy` 標記的紀錄；第四輪存回的沒有標記。寫入衝突後重新讀取時又回到沒有期限的狀態 | 移除所有「被接受」的紀錄；重新讀取也經過同樣的處理 | `selfsettle`「後續第 2 項」2 項 | 2 項失敗 |
| 3 | 「連續兩輪」以輪次計數，Exit 的緊急結算會打斷，對半切永遠不啟動 | 新增 `src/workers/revertTracker.js`，以時間窗（`SETTLEMENT_REVERT_WINDOW_MS`）判定 | `revert-tracker` | （新模組） |
| 4 | 切到 1 筆之後沒有終止狀態，那一筆每輪都送、都失敗；可疑項目佔第一個批次名額 | 已可疑或曾被暫停的憑證單獨送出仍失敗時暫停（`SETTLEMENT_REVERT_HOLD_MS`，加倍、最多 8 倍）並告警；可疑項目在正常批次送完後才送 | `revert-tracker`；e14 V-7（暫停設為 0 以看到恢復） | （新模組） |
| 5 | 一輪中一批執行失敗後仍繼續組下一批，系統性的失敗會讓每一批都失敗 | 出現執行失敗即結束這一輪 | e14「後續第 5 項」 | 失敗 |
| 6 | 一輪開始時判定的多筆失敗交易，批次大小被加總；有被放棄的交易時這次失敗不計入 | 每筆交易分開記錄，且不再因放棄而提早返回 | `revert-tracker`「第 6 項」 | （新模組） |
| 7 | 一輪開始時放棄或被取代上一輪的交易，整輪都不送，期限近的其他項目多等一小時 | 只排除那一批的項目，其他照常送出 | e14「後續第 7 項」 | 失敗 |
| 8 | 等待者發現破鎖鎖過期時直接刪除，可能刪掉另一個等待者剛重新建立的；Windows 上讀鎖檔的暫時錯誤被當成沒有鎖 | 破鎖鎖以改名並核對內容移除；讀鎖檔遇到 EPERM／EBUSY 時重試 | `sdk`「後續第 8 項」3 項 | 確定時序與 EPERM 2 項失敗；300 次的壓力測試修正前後都通過（舊程式上沒有重現，保留作防護） |
| 9 | SDK 只用這次證據中找得到的憑證算期限，可能偏晚且一經保存不再重算 | 每一張都要查得到（證據或 `expiresAtOf`），否則不補期限、視為從未被接受 | `selfsettle`「後續第 9 項」2 項 | 2 項失敗 |
| 10 | dev-stack 的清理在建立完成後才登記；建立途中按 Ctrl-C 留下資料庫。刪除資料庫的清理在建立之後才登記，中間有空檔 | setup 期間登記清理、完成後取消；刪除資料庫的清理在建立的同一步登記 | H01「後續第 10 項」（以 `HARNESS_SHUTDOWN_AFTER_STEP` 走與 SIGINT 相同的結束流程）；`dev-stack-shutdown.check.js` 加上建立途中的情境（Linux CI） | 失敗（資料庫留下） |

新設定：`SETTLEMENT_REVERT_WINDOW_MS`（預設 3 小時）、`SETTLEMENT_REVERT_HOLD_MS`（預設 2 小時），見 `.env.example`。
規格 §17.1、§17.5 與 Runbook 的判讀表已更新。

限制：第 1、2、9 項的舊資料路徑在測試網上驗證不到（重新部署會用新的資料庫），只由模擬舊資料的測試驗證。
第 8 項的競態在舊程式上的壓力測試沒有重現，改以確定時序的測試驗證。執行失敗的批次的追蹤狀態只存在行程內，Gateway 重啟後重新累計。

#### 16.11.1 對上述修正的 /code-review 與處理

| 發現 | 處理 | 回歸測試 | 修正前 |
|------|------|----------|--------|
| 期限補不上的舊紀錄每次讀取都移除「被接受」的紀錄（Gateway 與 SDK），之後真的被接受也被移除：永遠不加價、不放棄，結算停住；Gateway 每一輪都重查項目並告警 | 新增 `legacyChecked`：每筆舊紀錄只處理一次，隨下一次寫回保存 | `settlement-tx`、`selfsettle` 各 1 項「審查後：…只處理一次」 | 都失敗 |
| 曾被暫停過的憑證，暫停時間加倍到超過時間窗後回到一般批次，整批又失敗 | `suspects` 對曾被暫停過的不看時間窗 | `revert-tracker` 1 項 | （新模組） |
| 追蹤的紀錄只在上鏈成功時清除，會一直累積；用的是 `Date.now()` 而不是 `clock` | 新增 `prune`、`forget`（已不在佇列的可疑憑證不再追蹤）；改用 `clock.nowMs()` | `revert-tracker` 1 項 | （新模組） |
| 另有交易仍在途時提早返回，這一輪判定的執行失敗沒有被記錄 | 先記錄再判斷是否提早返回 | 無（以程式核對） | — |
| 一輪開始時因節點連續拒絕而放棄上一輪的交易，仍繼續送其他項目（原因可能是系統性的） | 因連續拒絕而放棄時這一輪不再送（V-6 的行為）；被取代或因期限放棄時才只排除那一批 | e14「E Gateway（V-6）」既有情境 | — |
| harness 建立途中的清理在進行中的那一步完成前就跑完，之後才建好的資料庫留下 | 清理先等進行中的那一步結束（最多 10 秒） | H01「審查後」1 項（防護：這個觸發點在舊程式上碰不到該時間窗，修正前後都通過） | 通過 |
| dev-stack 在 setup 完成後、示範資料建好之前沒有任何清理 | setup 完成後立刻登記簡單的清理，之後換成完整的 | 無（Windows 無法送 SIGINT；Linux CI 的 `dev-stack-shutdown.check.js`） | — |
| FileStore 放回搬走的檔案時若又有人建立了同名檔案，仍可能兩個持有者 | 不改；註解寫明殘餘的競態（需三個等待者在兩個連續檔案操作之間交錯） | — | — |
| （2026-11-14）「清除者也崩潰」的 300 次壓力測試在 Windows 偶發失敗：只有一個持有者，但留下 `.lock.break`（並行執行全部單元測試 10 次中 2 次） | 原因：等待者以過時的觀察（已被清除的舊破鎖鎖）改名，搬走的是另一個等待者剛建立、活著的破鎖鎖；核對不符要放回之前，那個等待者已經釋放（原處不存在，或已是第三個等待者的，就直接返回），放回的破鎖鎖沒有人刪除。同一類時序另有一個會影響互斥的：釋放時讀到自己的、刪除之前被搬走並換成別人新建立的，直接刪除刪掉的是別人活著的鎖（主鎖也一樣）。修正（`sdk/provider/store.js`）：釋放改為改名並核對內容（`_moveAndCheck`，與清除過期的鎖同一段）；原處不是自己的時，先刪掉自己被搬走、還沒放回的那一份（`_dropMovedCopies`，放回因而失敗），再讀一次原處 | `sdk`「後續第 8 項壓力測試」2 項（三種放回時序；釋放時被換成別人的） | 2 項都失敗；壓力測試本身單檔執行 25 次在舊程式上都通過（只在並行執行全部單元測試的負載下出現），改以確定時序的測試驗證。另以同一個壓力測試的重現程式（隨機放大破鎖鎖檔案操作的延遲，最多 30 ms）各跑 900 次：舊程式 86 次留下破鎖鎖（都只有一個持有者），修正後 0 次；修正後 `sdk.test.js` 連續 20 次、並行執行全部單元測試連續 10 次都全部通過 |
| （同上）Windows 上同時對同一個檔案改名，常常每一個都成功（同一個檔案被依序改名；本機 4 個同時改名，2000 次中 1926 次 4 個都成功），註解原本寫「只有一個行程會成功」 | 更正註解；程式的結論本來就取決於改名之後讀到的內容（讀不到就不刪除、放不回），多個都回報「已移除」只讓等待者多重試一次 | — | — |
| 仍殘餘 | (1) 上一列的 EEXIST：放回之前有人建立同名檔案，仍可能兩個持有者。(2) 持有者釋放時讀不到自己的鎖（被第一個等待者搬走），去找搬走的檔案時第一個等待者已放回並刪掉搬走的那一份，再讀原處之前第二個等待者又把它搬走、之後才放回：放回的鎖沒有人釋放，留到過期（staleLockMs）後被清除；不影響互斥。兩者都需要兩個以上的等待者各自持有過時的觀察並在連續的檔案操作之間交錯 | — | — |

## 17. 交付紀錄：代理錢包（2026-11-08）

範圍：[AGENT_WALLET_PLAN_2026-11.md](AGENT_WALLET_PLAN_2026-11.md)（規格與驗收標準）。分支 `feat/agent-wallet`，基準 `FP` 的 `1253dff`。
階段 A（MCP server）在這一節；階段 B（主控台「代理錢包」頁）在 §17.2。

```text
任務 ID／負責人：AGENT-A（本節新增）／opencode
狀態：階段 A 完成（本機驗證）；沒有部署、沒有送任何測試網或主網交易
基準 commit、既有未提交變更與執行環境：FP 1253dff；工作區乾淨（只有被 .git/info/exclude 排除的 .claude/）；本機 Docker 測試容器（x402-mvp-test）、anvil 1.7.1、Node 22.12
相依任務完成證據：SDK-02（sdk/agent）、X05（無頭代理的整合測試）
API／ABI／簽名／schema 相容性：沒有修改 foundry/、Backend/src/、Backend/prisma/、Gateway_interface.yaml、EIP-712 型別；Backend/package.json 的相依沒有變。
  sdk/agent 只新增 quote()、ledger()、receiptsOf() 三個方法與 call() 的選填參數 maxPrice、allowNewSession（審查後新增，§17.3；既有行為不變；_probe 拆成 _readRequirements 加價格檢查，錯誤訊息不變）
歷史資料與未完成義務處理：不適用（新增的參考實作；不碰資料庫與合約）
遷移／恢復演練結果：不適用。狀態目錄（spend.jsonl 等）可由備份還原；當日額度由 spend.jsonl 重新計算
```

### 17.1 階段 A：MCP server（`Backend/examples/agent-mcp/`）

| 項目 | 內容 | 狀態 | 證據 | 未完成／限制 |
|------|------|------|------|--------------|
| A-SDK | `sdk/agent`：`quote()`（價格超過政策不拋錯）、`ledger()`、`receiptsOf()` | 完成（本機驗證） | `Backend/test/unit/agent-quote.test.js` 7 項（真實 HTTP 伺服器；init 的鏈上部分以預先填好的結果代替）；`x05-agent-loop` 12／12 | 會話被取代後 `receiptsOf` 找不到（票根由 MCP server 每次呼叫後存進狀態目錄） |
| A-MCP | 八個工具、政策檔驗證、上限由程式強制、全域佇列、狀態目錄、命令列（init、profile、serve、status、withdraw、sweep） | 完成（本機驗證） | `Backend/examples/agent-mcp`：`npm test` 68 項通過、1 項在 Windows 跳過（檔案權限）；`npm run test:int` 11／11（真實 anvil、合約、Gateway、示範供應商；MCP client 經 stdio 啟動 `cli.js serve`） | 見下方限制 |
| A-POLICY | 政策檔範例（`fixtures/policy/`，7 合法、39 不合法，含預期錯誤的 path 與順序）供前端測試共用 | 完成 | `policy.unit.test.js` | 前端的 gents.test.mjs 讀同一組範例（階段 B） |
| A-CI | `.github/workflows/ci.yml` 的 Linux 整合工作加一個步驟 | 完成（未在 CI 執行） | — | 這次只在本機驗證，沒有推送，CI 尚未實際跑過 |

與計畫的差異：

- 單元測試檔名是 `test/*.unit.test.js`（不是 `test/*.test.js`）：計畫指定整合測試為 `test/integration.test.js`，若單元測試也叫 `*.test.js`，`npm test` 會一併跑到它。
- `withdraw` 簽名與 Gateway 一致的交叉比對放在 `Backend/test/unit/agent-mcp-withdraw.test.js`：`Backend/test/unit/sdk.test.js` 規定 `examples/` 不得引用 `src/`。
- `zod` 用 4.6.7 而不是 3.x：3.25.76 有 `npm audit` 的高風險通報。`package.json` 加了 `overrides` 把七個近兩週才發布的間接相依釘在較舊的版本（見 README）。
- 補充餘額的當日額度檢查採保守規則（今天已補的 + `topUp.maxAmount` ≤ `daily.maxTopUp`），因為單次補充的實際金額由 SDK 與 Gateway 的設定決定（SDK 只保證不超過 `maxAmount`）。政策驗證相應加一條「補充開啟時 `topUp.maxAmount ≤ daily.maxTopUp`」。
- 每次 `paid_call` 先做一次不帶憑證的探測（`quote`）取得價格，所以每次付費呼叫對供應商有兩個請求。

限制與殘餘風險（詳見 README「威脅模型」）：

- ~~`daily.maxSpend` 只比對已付金額加上單張新憑證的圈存額度，不累計當日已開出的其他憑證~~ **已處理（§17.3 F2）**：`daily.maxSpend` 改為限制今天開出的所有憑證的圈存額度總和。
- 上限只擋得住經由 MCP 工具的操作；LLM 若同時有 shell 或檔案存取，可以讀 keystore 與密碼、改政策檔。
- 沒有驗證到：`top_up` 與自動補充在真實鏈與 Gateway 上的流程（MCP 的整合測試沒有涵蓋；單元測試以替身驗證記帳與上限，SDK 的補充流程由 x05 驗證）；`gasless-burn`；Windows 上的檔案權限；`.github/workflows/ci.yml` 的新步驟。
- `Backend/test/unit/sdk.test.js` 會走訪 `examples/` 底下所有 `.js`，包含 `agent-mcp/node_modules`；目前通過，但相依更新後可能因為相依套件內的 `require('…/src/…')` 失敗。

### 17.2 階段 B：主控台「代理錢包」頁（`/agents`）

| 項目 | 內容 | 狀態 | 證據 | 未完成／限制 |
|------|------|------|------|--------------|
| B-PAGE | 代理清單（localStorage，以部署為範圍）、貼上地址或匯入代理設定檔、備份匯出匯入、每個代理的帳本與鏈上資料、唯讀檢視連結、預算政策檔產生與附加、命令列說明 | 完成（本機驗證） | `frontend`：`npm test` 257／257（新增 `agents.test.mjs` 22 項）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過；dev-stack ＋ `npm run dev`，Edge（headless）實測：兩個代理的可用、圈存、憑證數、最近活動與 API 一致；Gateway 停機且有釘選位址時帳本欄位顯示「無法取得」、鏈上欄位照常；375px 無水平捲動；深色與英文介面可用 | 沒有在 Base Sepolia 或 Privy 上驗證 |
| B-FUND | 替代理入金（`Vault.depositFor`）：核對 → 授權 → 送出 → 交易確認 → 帳本已反映，逾時顯示等待而不是失敗 | 程式與單元測試完成；**入金流程未在瀏覽器實測** | `waitForLedger`／`depositApplied` 的單元測試（逾時、讀取失敗、已反映、同時有結算）；Backend 整合測試以 owner 錢包 `depositFor` 後 Indexer 套用的路徑 | 沒有可簽名的錢包（Privy 未設定），沒有走過真實的錢包簽名、授權與送出 |
| B-PARITY | 政策檔驗證與後端同一份規則，以 `fixtures/policy/` 的同一組範例測試 | 完成 | `agents.test.mjs`：7 合法、39 不合法，錯誤的 path、代碼與順序都相同；寫位址規則時發現前端用的 viem 對全大寫位址與 ethers 不同，改成自己的檢查並新增範例 `valid-allowlist-uppercase.json` | 兩邊是各自的實作，靠範例維持一致；新增規則時兩邊與範例要一起改 |

與計畫的差異：

- 代理設定檔另外接受選填的 `policy` 欄位（同政策檔格式，不合法或屬於另一個部署就拒絕）：計畫在 §4.3 說「由設定檔匯入」的代理可附政策，但 §3.7 的設定檔格式沒有政策欄位；`cli.js` 不產生它，備份檔會帶。
- 入金表單是頁面上單一的卡片（用下拉選代理，代理卡片的「入金」按鈕只是選定並捲到那裡），不是每個代理各一個表單：避免兩個入金流程同時操作同一個錢包。
- 「帳本已反映」原本以代理 `/balance` 的總額增加判斷，審查後（§17.3 S1）改為在代理的 `/transactions` 找到這筆 `depositFor` 的交易雜湊：餘額可能被同時的結算或出金抵銷。

驗證時的環境：dev-stack 的 anvil 在隨機埠，前端的本機鏈 RPC 固定是 `127.0.0.1:8545`，驗證時以本機的 TCP 轉送接起來（不在 repo 內）；瀏覽器驅動用 puppeteer-core 25.14.0（以 `npm --before=2026-10-25` 安裝在 repo 外的暫存資料夾，只用來看畫面，沒有加進任何 package.json）。

限制與沒有驗證到：

- 替代理入金的真實流程（見 B-FUND）；Privy 與 Base Sepolia 上的行為。
- 沒有釘選位址且 Gateway 停機時，頁面不知道部署，清單與資料都不顯示（與其他主控台頁相同）。
- 清單存在瀏覽器，沒有跨裝置同步；沒有「撤銷代理」（協議沒有這個機制）。
- 自動化的瀏覽器操作只做了一次性的驗證，沒有加進 repo 的測試。

### 17.3 審查後修正（2026-11-08）

審查找到兩項必修（F1、F2）與兩項小修（S1、S2）；界線不變（沒有改 `foundry/`、`Backend/src/`、`Backend/prisma/`、OpenAPI、`Backend/package.json`；沒有 push、merge）。

| 項目 | 問題 | 修正 | 回歸測試 |
|------|------|------|----------|
| F1 | 沿用既有會話時，SDK 以開會話當時的價格 `s.price` 收費，但 `maxPrice` 與當日額度用新的報價檢查；開新會話時 SDK 在 `_openSession` 再探測一次價格，只受政策上限約束，不受 `maxPrice` 與 MCP 預先算的圈存額度限制 | 沿用會話時以 `s.price` 檢查價格與計額；SDK 新增 `call(…, { maxPrice })`（第四項最小改動，本次授權）：開新會話時探測的價格超過它就拋 `PRICE_ABOVE_POLICY`；`paid_call` 把 `min(政策, maxPrice)` 傳給它，預檢改用最壞圈存額度 `min(上限 × callsPerSession, session.maxCap)`；開完後核對新會話實際的 `maxCap` 與價格沒有超過預檢值，超過就記錄並回報錯誤 | `Backend/test/unit/agent-quote.test.js` 2 項（開新會話超過 maxPrice 被拒且只探測一次；沒給或不超過照舊；沿用會話不檢查）；`tools.unit.test.js` 5 項（最壞值預檢、第二次探測漲價被拒且沒有圈存、既有會話價格高於 maxPrice 被拒且沒有收費、額度以會話價格計、實際圈存超過最壞值時防禦） |
| F2 | 鏈上結算不驗證 Voucher，供應商可以回報到每張憑證的 `maxCap`；舊規則只算「已付金額＋這一張新憑證的圈存」，今天開過的其他憑證沒有計入，當日最大損失可以超過 `daily.maxSpend` | `daily.maxSpend` 限制「今天（UTC）開出的所有憑證的圈存額度總和」：開新憑證前檢查今天已開的總和＋這張最壞的圈存 ≤ 上限；沿用既有會話的呼叫不增加。開新會話時在 `spend.jsonl` 寫 `kind: "lock"`（先記最壞值，完成後改記實際 `maxCap`；沒開成記 0；不確定有沒有簽發時照最壞值記）。已付金額照記並顯示，不再用來檢查。`wallet_status`、`quote_call` 顯示 `locked`、`remainingLock`、`newSessionWorstLock`。重啟後由 `spend.jsonl` 重算 | `tools.unit.test.js`：同一天依序開兩張憑證第二張被拒（已付金額只有 50000）、邊界、沿用不增加、跨日重算、重啟保留、開不成記 0、不確定記最壞值、沿用被拒而換新會話時新憑證仍記入；整合測試的調低政策情境改為圈存總和 0.25＋0.5 > 0.7 |
| S1 | 前端「帳本已反映」以代理的總額增加判斷：代理同時有結算或出金時總額被抵銷，會誤判 | 改輪詢 `GET /user/{agent}/transactions`，找到這筆 depositFor 的交易雜湊（不分大小寫、類型 DEPOSIT、受益人是代理、狀態 SUCCESS）才算已反映；找不到照舊逾時顯示等待中 | `agents.test.mjs`：`depositApplied` 的各種不符、代理同時有結算與出金時不影響、讀取失敗繼續等、逾時；`agent-mcp` 整合測試確認真實 Gateway 回傳的入金列長這樣 |
| S2 | `package.json` 的 `overrides` 只是為了符合「發布超過兩週」 | 七個新版本沒有已知問題（`npm audit` 為 0），移除 `overrides`；lockfile 仍是原本的版本；README 寫明更新相依時怎麼處理 | `npm ci`、`npm audit`（0）、單元與整合測試通過 |

文件：README（政策檔、上限怎麼算、威脅模型第 2 點）、`AGENT_WALLET_PLAN_2026-11.md` §3.3、§3.4、§3.5、§3.6、§6（標明 2026-11-08 審查後修訂）、前端 `PolicyCard` 對 `daily.maxSpend` 的說明與欄位名稱（「每日圈存總額上限」）。

殘餘（詳見 README）：
- ~~沿用的會話被供應商拒絕、SDK 內部換新憑證時，新憑證事先沒有檢查~~ **已處理（§17.4 F3）**：餘裕不夠時不許換新；餘裕夠時才換，事後照實記帳並附警告；
- 昨天開的憑證若在今天結算，它的圈存不計入今天（憑證最長 3600 秒，只影響午夜前後）；
- 要不要補充餘額以這次報價算出的預期圈存額度判斷（最壞值只用於 `daily.maxSpend`）；開會話時價格又漲而讓 SDK 補得更多時，金額仍受 `topUp.maxAmount` 約束，但那一次沒有事先檢查 `daily.maxTopUp`。

重跑的結果（本機）：Backend `npm test` 199／199；`x05-agent-loop` 12／12；`agent-mcp` `npm test` 68 通過、1 跳過（Windows 檔案權限）、`npm run test:int` 11／11；frontend `npm test` 258／258、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過（第一輪修正後；F3 之後的結果見 §17.4）。

### 17.4 第二輪審查後修正（2026-11-08）

| 項目 | 問題 | 修正 | 回歸測試 |
|------|------|------|----------|
| F3 | 沿用的會話收到 402 時，SDK 刪掉會話並自動 `_openSession` 開新憑證；`paidCall` 對沿用的會話只做 `checkDaily({})`，新憑證是事後才記進圈存總和。惡意供應商每次都拒絕時，每次 `paid_call` 都多開一張憑證，上限只剩 `maxSessionsPerMinute` 與 `daily.maxPaidCalls`，遠超過 `daily.maxSpend`（被拒的舊憑證仍可被回報到 `maxCap`） | SDK 第五項最小改動（本次授權）：`call(…, { allowNewSession })`，預設 `true`；`false` 時需要開新會話的情況（一開始沒有可用的會話、沿用的會話被拒後要換新）都改拋 `NEW_SESSION_NOT_ALLOWED`，被拒的會話照舊刪除並發出 `session_rejected`。`paidCall` 每次呼叫前算 `今天已開的總和 + 最壞的新憑證 ≤ daily.maxSpend`：沿用的會話且不滿足時傳 `allowNewSession: false`，被拒就回 `POLICY_DAILY_LIMIT`（訊息說明供應商拒絕了既有會話、開新憑證會超過當日上限）；滿足時維持現狀（可換新，事後記帳並附警告）。今天的圈存總和已經大於 `daily.maxSpend` 時拒絕所有付費呼叫 | `agent-quote.test.js` 2 項（沒有可用會話時不連線就拋；沿用的會話被拒時刪除會話、發出事件、不探測不 prepare；預設照舊）；`tools.unit.test.js` 3 項（惡意供應商每次都拒絕：連續 8 次後圈存總和不超過上限、超過的那次被拒且只開過兩張憑證；餘裕夠時換新成功並記入總和；總和已超過上限時拒絕沿用的呼叫，等於上限時不算超過）；`integration.test.js` 1 項（真實的 SDK、Gateway 與供應商：供應商關閉會話後，餘裕不夠 → `POLICY_DAILY_LIMIT`，Gateway 沒有新憑證；餘裕夠 → 換新並記入）。把 `allowNewSession` 的傳遞拿掉時 3 項單元測試失敗 |

文件：README（上限怎麼算、威脅模型第 2 點）、`AGENT_WALLET_PLAN_2026-11.md` §3.3 第 5 項、§3.4、TODO §17.1 與 §17.3 的殘餘。

後端單元測試偶發失敗的調查（只回報，沒有改任何測試）：在 `Backend/` 連跑 10 次 `node --test "test/unit/*.test.js"`（Windows），8 次 199／199，2 次（第 2、7 次）各有 1 項失敗，都是同一項：`sdk.test.js` 的「FileStore（後續第 8 項）：清除者也崩潰、留下過期的破鎖鎖時，多個等待者同時處理仍只有一個進入臨界區，不留下任何鎖檔（300 次）」，錯誤是最後一個斷言 `no lock, breaker or moved file is left behind`：留下 `<憑證雜湊>.lock.break` 一個檔案（「同時只有一個進入臨界區」的斷言通過了）。兩次留下的是不同的雜湊，也就是 300 次迭代中不同的一次。這是 FileStore 的鎖壓力測試，與這次的改動無關（之前在這個分支也看到過一次 sdk.test.js 失敗 1 項，當時沒看是哪一項，很可能就是它）。原因沒有查，也沒有修。

重跑的結果（本機，F3 之後）：Backend `npm test` 201／201；`x05-agent-loop` 12／12；`agent-mcp` `npm test` 71 通過、1 跳過（Windows 檔案權限）、`npm run test:int` 12／12；frontend `npm test` 258／258。

## 18. 交付紀錄：跨鏈入金支援多條來源鏈（2026-11-18）

範圍：使用者決定的方向——跨鏈入金除 Ethereum Sepolia（11155111，CCTP domain 0）外加上 Arbitrum Sepolia（421614，domain 3），兩條同時可用；目標鏈仍是 Base Sepolia。規則見[協議規格 §12.10](Backend/docs/Protocol_Spec_v3.md)。另依協調者回報的測試網部署問題修正 `deploy-routers.js`（gas 低估、模擬階段寫出的 manifest、Arbitrum 的 `block.number`）。

```text
任務 ID／負責人：TASK-XC-06（本節新增）／Claude
狀態：本機已驗證；測試網已實跑（2026-11-18，Arbitrum Sepolia 的入金、代送燒毀、跨鏈 Zap 都通過，見本節末「測試網部署與驗收」）。a4a0b31 已 commit，未 push、未合併。
基準 commit、既有未提交變更與執行環境：分支 worktree-agent-a236340fc40dd6b1d，基準 6509050；本機 Docker 測試容器（x402-mvp-test）、anvil（31337、31338、31339）
相依任務完成證據：§14（TASK-XC-01～05）、§15（Gasless、Zap）
API／ABI／簽名／schema 相容性：合約、ABI、簽名、DB schema 都不變；API 只新增欄位與選填參數，舊欄位保留一個版本並標為 deprecated；新增錯誤碼 40055、40056、50303
歷史資料與未完成義務處理：CrossChainDeposit、CrossChainCursor、RelayRequest 原本就以來源鏈 chainId 為鍵，既有資料都屬於 11155111；舊游標 id（11155111:<solver>）在新格式下沿用；不需要 migration
遷移／恢復演練結果：舊格式的設定不改即可啟動（x01～x05 以舊格式執行）；改成新格式後沿用同一個資料庫
```

| 項目 | 內容 | 狀態 | 證據 | 未完成／限制 |
|------|------|------|------|------|
| XC-06a | 設定：來源鏈清單（`CROSSCHAIN_SOURCES` ＋ `CROSSCHAIN_SOURCE_<chainId>_*`），舊格式對應成一條；啟動驗證 | 本機已驗證 | `Backend/src/core/crosschainSources.js`；`test/unit/crosschain-sources.test.js`（8 項：舊格式、新格式、各種錯誤） | — |
| XC-06b | workers：每條來源鏈各自的游標、監看迴圈；Solver 墊付與代送燒毀依來源鏈分批；來源鏈 RPC 逾時；啟動時 RPC 讀不到的來源鏈暫停使用並重試 | 本機已驗證 | `x06-crosschain-multi-source.test.js`（4 項）：兩條來源鏈各燒一筆只入帳一次、游標分開、一條 RPC 停掉另一條照常、啟動時 RPC 讀不到不擋啟動、Solver 未登記 domain 拒絕啟動 | 代送燒毀與跨鏈 Zap 在第二條來源鏈沒有整合測試（harness 只在第一條部署 SourceRouter）；cctpRelayer 仍是單一迴圈（只在少數重組檢查讀來源鏈） |
| XC-06c | API 與 OpenAPI：`sources[]` 的狀態與費率、`burns[]`、`zap.sources[]`、`/meta` 的來源鏈清單；`sourceChainId` | 本機已驗證 | `npm run openapi:check`；x06 的設定與錯誤碼測試；x01～x05 在舊格式下通過 | `Gateway_interface.yaml` 第 447 行有一個既有的 YAML 語法問題（flow mapping 內的 `{address}`），不是這次造成的，沒有修 |
| XC-06d | 前端：入金頁選擇來源鏈、錢包切換到所選來源鏈、釘選多條來源鏈（舊格式仍可讀）、Arbitrum Sepolia | 本機已驗證（單元測試與建置） | `frontend`：`npm test` 293／293、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過；見 `frontend/docs/CHANGELOG.md` 2026-11-18 | 沒有瀏覽器實看、沒有錢包實測、沒有對新版 Gateway 執行 `npm run test:gateway` |
| XC-06e | 腳本：`lib.js` 加 `arbitrumSepolia`；`deploy-routers.js --source`；`deploy-solver.js --add-source`；`setup-env.js` 產生多來源設定；`preflight.js`、`fund.js` 支援 Arbitrum Sepolia；`deploy.js` 封存每條來源鏈的 Router manifest | 部分實跑 | `node --check`；`test/unit/forge-deploy.test.js`（4 項）；2026-11-18 的部署用了 `deploy.js`、`setup-env.js --new-deployment`、`preflight.js` | Arbitrum 的 Solver 登記與 SourceRouter 部署，是協調者以等效的臨時腳本（相同的 forge 指令與 `setSourceDomain` 呼叫）在子代理的修正合入前完成的；repo 中 `deploy-solver.js --add-source` 與 `deploy-routers.js --source arbitrumSepolia` 的送交易模式本身仍未實跑 |
| XC-06f | 部署流程修正：forge 低估 gas → 以節點的 `eth_estimateGas` 算 `--gas-estimate-multiplier`（或 `--gas-multiplier`）；廣播後以收據確認合約有程式碼，`deployBlock` 改為收據的區塊號（L2），失敗即刪除 manifest；既有 manifest 指向沒有程式碼的位址時不略過 | 單元測試 | `Backend/scripts/testnet/forge-deploy.js`；`forge-deploy.test.js` | 沒有在測試網實跑；DeploySolver 的 manifest 仍用 `block.number`（只部署在 Base，L2 區塊號正確） |
| XC-06g | testnet 驗收腳本 t02、t04、t05 可用 `--source arbitrumSepolia` 指定來源鏈（續跑紀錄與證據檔依來源鏈分開） | 測試網已驗證 | 2026-11-18：t02、t04、t05 在兩條來源鏈都通過（t02 的 Arbitrum 情境 C 見本節末）；`soak.js` 改為跨鏈入金輪流使用 Solver 已登記的來源鏈 | t02 情境 C 原本向 Circle 查證明時 domain 寫死 0，Arbitrum 必定逾時；已改用 `xc.source.domain`。t02 的續跑以餘額差額斷言，中間跑過其他驗收腳本後不能續跑（只能重新跑一輪） |
| XC-06h | 參考 SDK 的代送燒毀：依 `deployment.source.chainId` 取 `burns[]` 並送 `sourceChainId` | 未測 | — | 沒有測試涵蓋 SDK 的 gasless-burn |

重跑的結果（本機）：Backend `npm test` 224／224（含 abis:check、openapi:check；新增單元測試 12 項）；`npm run test:int` 183／183（含 x01～x05 在舊的單一來源設定下全部通過，與新增的 x06 雙來源 4 項）；frontend `npm test` 293／293、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過；`forge build` 通過（只改了腳本註解）。x03 與 x04 各有一個 `/meta` 的 deepEqual 斷言因新增欄位（`burnSourceChainIds`、`sourceChainIds`）而更新。

風險與待決定：

- Arbitrum 的「確認數」：`setup-env.js` 寫 240（約 1 分鐘）。這是 Gateway 參考 Solver 的風控，不是最終性；排序器軟確認之後仍可能因 L1 重組改變，損失由墊付的 Solver 承擔。**已決定（2026-11-18，使用者）**：維持 240 個確認，不改用 `safe`／`finalized` 標籤（Arbitrum Sepolia 的 safe 落後約 12 分鐘）；來源鏈重組造成的墊付損失由 Solver 承擔，使用者與 Vault 不受影響。
- 啟動驗證的選擇：設定錯誤與 Solver 未登記 domain 一律拒絕啟動；只有「來源鏈 RPC 讀不到」不擋啟動（該來源鏈 unverified、暫停使用、定期重試）。
- `AGENTS.md` D11 的測試網路徑已補上 Arbitrum Sepolia（2026-11-18，使用者決定 Arbitrum Sepolia 作為額外的來源鏈）。

### 測試網部署與驗收（2026-11-18）

使用者授權在 Base Sepolia（84532）、Ethereum Sepolia（11155111）、Arbitrum Sepolia（421614）部署與送交易（主網不使用）。Arbitrum 的 gas 由 Ethereum Sepolia 經官方 Inbox 轉入。

舊部署（核心 deployBlock 47719129）的收尾：Gateway 停止後，以出金簽署者簽的 WithdrawProof 讓每個帳戶自行 `userWithdraw`；Vault、Solver 流動性、國庫都歸零。兩個 provider 的質押各 10 USDC 在 7 天解除質押冷卻中，**2026-11-25 之後要 `completeUnstake`**（未完成）。證據 `Backend/test/testnet/evidence/deploy-47719129/winddown.json`；舊 manifest 在 `foundry/deployments/archive/*.47719129.json`，舊證據與續跑狀態在 `evidence/deploy-47719129/`、`.state/deploy-47719129/`。

新部署：

| 合約 | 鏈 | 位址 | 部署區塊 |
|------|----|------|----------|
| Vault（核心，含 Registry、Dispute、ExitManager） | Base Sepolia | `0x831B232fd3f854Df82911b45BA5C001816bEf71C` | 60264519 |
| Solver（登記 domain 0、3） | Base Sepolia | `0x1a567862cee3DEbE98b9c291258af1b5bF1348ab` | 60264823 |
| DepositRouter | Base Sepolia | `0xA991cB8c8Fb84534f352144dA0e68C2c088831F7` | 60265047 |
| SourceRouter | Ethereum Sepolia | `0xe226fd1Da75Cd5fEf2a555f58511F6995BcBd37A` | 12159027 |
| SourceRouter | Arbitrum Sepolia | `0x4B03cE5BcD1A399aBef09b29D50D6A201337E3CA` | 330305883（L2 區塊號） |

完整位址見 `foundry/deployments/`。資料庫 `x402_base_sepolia_60264519`（本機測試容器）。

部署時遇到的問題（已修正或繞過）：Ethereum Sepolia 的 SourceRouter 建立合約實際用了約 9.85M gas，forge 估 1.4M，前兩次 gas 用盡；以 `--gas-estimate-multiplier 800` 重新部署成功（之後 XC-06f 改為由節點的 `eth_estimateGas` 算倍數）。失敗的部署曾寫出指向沒有程式碼位址的 manifest，已手動刪除。Arbitrum 的 manifest deployBlock 一度寫成 `block.number`（L1 區塊號），已改為收據的 L2 區塊號。

驗收結果（證據在 `Backend/test/testnet/evidence/`）：

| 驗收 | Ethereum Sepolia 來源 | Arbitrum Sepolia 來源 |
|------|------|------|
| t01 核心（E1～E4、E6～E8，對帳無差異） | 通過（`t01-core.json`） | — |
| t02 跨鏈入金 A 墊付後報銷／B 快速轉帳直接入帳／C 轉送者停止、使用者自行結算 | 通過（`t02-crosschain.json`） | A、B 通過；C 見下（`t02-crosschain-421614.json` 記錄的是失敗的那一輪；`t02-crosschain-421614-scenario-c.json`） |
| t04 Gasless 入金與代送燒毀 | 通過（`t04-gasless.json`） | 通過（`t04-gasless-421614.json`） |
| t05 Zap（同鏈與跨鏈） | 通過（`t05-zap.json`） | 通過（`t05-zap-421614.json`） |
| t06 無頭代理與 E2EE 示範 | 通過（`t06-agent.json`） | — |

Arbitrum 的情境 C：t02 向 Circle 查證明時 domain 寫死 0，Arbitrum 的證明查不到而逾時（已修正）。續跑時中間跑過 t04～t06，餘額差額的起點失效；Arbitrum 的 user2 已無 USDC，不能整輪重跑。因此以相同步驟單獨重現：Gateway 全停時燒毀 2 USDC（快速轉帳）→ 8 秒後直接向 Circle（domain 3）取得證明 → 使用者在 Base 自行送 `Solver.settle`（入帳 1,997,740 = 2 USDC − CCTP 手續費 260 − 平台費 2,000）→ 以 `soak.js start --no-driver` 啟動 Gateway，它從鏡像事件以 DIRECT 結案，`settleTxHash` 就是使用者的交易，relayer 沒有重送 → `/admin/reconcile` 鏈上 0 差異、Redis 0 差異、未知 0。上一輪的那筆 C 燒毀之後由 Gateway 的 relayer 以 DIRECT 結案，沒有遺留。資料庫中這次部署的 11 筆跨鏈入金全部 COMPLETED。

未做：t03 定時情境（2 小時～1 天的真實時間）沒有在這次部署重跑，改由伺服器長時間運轉觀察；前端沒有對新部署以真實錢包實測；本機重跑單元與整合測試的結果見上方（Backend 224／224、整合 48／48 的 x06＋x01＋x03、frontend 293／293、`tsc` 0 錯誤）。

## 19. 交付紀錄：RPC 可用性與錯誤訊息外洩（2026-11-18）

起因：測試網 soak 運轉中 `GET /v1/health` 回 `degraded`，Indexer 停在原地，`ReconciliationHold`（`account='*'`、`kind=CHAIN_UNKNOWN`）以約每小時一次的頻率開啟並在約 10 分鐘後自解 —— 也就是簽發與出金被反覆暫停。追查時發現三件獨立的問題。

### 19.1 根本原因（實測確認）

| # | 問題 | 證據 |
|---|---|---|
| 1 | **Infura 免費額度用盡**：三條鏈全部回 `402 Payment Required`（`code -32005`）。先前看到的 `429 Too Many Requests` 是額度將盡時的節流，不是暫時尖峰 | 逐一端點探測：`base-sepolia`、`sepolia`、`arbitrum-sepolia` 的 `eth_blockNumber` 與 `safe` 標籤都失敗 |
| 2 | **dRPC 免費方案不提供 `eth_getLogs`**：回 `code 30 Request timeout on the free plan, please upgrade to paid plan`，連查 1 個區塊或 `latest` 都一樣。`eth_blockNumber` 與 `safe` 可用 | 直接以 JSON-RPC 呼叫比對：`eth_blockNumber` → 200；`eth_getLogs`（10 區塊、1 區塊、`latest`）→ 408 |
| 3 | **只有一個端點時沒有退路**：設定只收單一 `RPC_URL`，供應商失效即 Indexer 停擺，連帶 `blocksFundOps = true` | `src/indexer/status.js` 的 `indexerHealth()`；`src/core/config.js` 原本只有 `optional("RPC_URL")` |

兩個放大問題的缺陷：

| # | 缺陷 | 影響 |
|---|---|---|
| 4 | **鏈上唯讀呼叫沒有逾時**：`src/chain/index.js` 的 `_read()` 只有 catch，provider 也沒設 `FetchRequest.timeout`（ethers 預設 300 秒，且遇 429 會自行退避重試） | `GET /v1/meta` 實測超過 60 秒不回，而同時 `GET /v1/providers` 正常 200。`GET /v1/health` 走同一條路且**沒有驗證也沒有限流**，等於 RPC 壞掉時健康檢查也壞掉，並且可被少量請求佔住連線 |
| 5 | **錯誤訊息把含 API key 的 RPC 網址寫出去**：ethers 的錯誤內嵌 `requestUrl`。`IndexerState.lastError` 原樣存入，再由 `GET /v1/health`、`GET /v1/meta` 的 `indexer.reason` 原樣回傳。`sdk/common/redact.js` 的 `redactUrls()` 早已存在，但只有 4 處在用 | 全系統約 45 處把 ethers 錯誤原文寫進日誌或資料庫。`CrossChainCursor.lastError` 同樣會由 `/v1/meta` 回傳。測試網腳本的失敗輸出與 `evidence/*.json`（會進版控）也在這條路上 |

### 19.2 修正

- **多端點**：`RPC_URL_FALLBACKS`（逗號分隔，依序嘗試）與每條來源鏈的 `CROSSCHAIN_SOURCE_<id>_RPC_URL_FALLBACKS`。有多個端點時 `src/chain/index.js` 與 `src/crosschain/index.js` 改用 `ethers.FallbackProvider`，`quorum: 1`、依設定順序的 `priority`、`stallTimeout` 由 `RPC_STALL_TIMEOUT_MS` 控制（預設 2500ms；ethers 預設 400ms 會讓每個稍慢的呼叫都去打備援端點，等於同時燒兩邊額度）。備援刻意放在另一個變數而不是讓 `RPC_URL` 收清單：`examples/` 與 `sdk/` 會把 `process.env.RPC_URL` 原樣交給 `JsonRpcProvider`。
- **逾時**：`RPC_TIMEOUT_MS`（單一請求，預設 15000）、`CHAIN_READ_TIMEOUT_MS`（一次唯讀呼叫的總上限含重試，預設 20000）、`CHAIN_STATUS_READ_TIMEOUT_MS`（`/v1/health`、`/v1/meta` 內的鏈上探測，預設 2000）。逾時一律回 `null`（未知），維持 fail-closed：呼叫端停止資金動作，不會把逾時當成「餘額為 0」。
- **遮蔽**：`src/indexer/index.js` 與 `src/workers/loop.js` 的 `log()` 整行套 `redactUrls()`（一處覆蓋 Indexer 與 10 個 worker 的所有日誌）；所有寫進資料庫的錯誤欄位改用 `redactUrls()`／`shortMessage()`（`IndexerState.lastError`、`CrossChainCursor.lastError`、`CrossChainDeposit.lastError`、`ExitRequest.lastError`、`ProcessedEvent.error`、`OutboxEvent.error`）；`indexer/status.js` 與 `crosschain/service.js` 在輸出端再遮一次，擋住修正前就寫下的舊資料列；`test/testnet/*` 與 `scripts/testnet/*` 的失敗輸出與 evidence 欄位一併改用共用規則（`forge-deploy.js` 原本只比對當次的 `rpcUrl`，改為再套 `redactUrls`，否則備援端點的網址會漏掉）。
- **測試支援**：`test/integration/harness.js` 的 `startRpcProxy` 接受多個上游並在 429／逾時時依序改用下一個（測試網 soak 以外的情境測試走這個代理）；同一處明確清掉 `RPC_URL_FALLBACKS` 與 `CROSSCHAIN_SOURCE_*_RPC_URL_FALLBACKS`，避免殘留的環境變數把整合測試送到真實網路並繞過故障注入。`test/testnet/env.js` 把備援清單一起交給代理。

### 19.3 端點盤點（2026-11-18 實測，唯讀）

判準是 Gateway 真正需要的三件事：`eth_blockNumber`、`safe` 區塊標籤（D20 不接受降級為 `latest`）、`eth_getLogs` 2000 區塊（`INDEXER_MAX_RANGE`）。

| 鏈 | 端點 | `safe` | `getLogs` 2000 | 採用 |
|---|---|---|---|---|
| Base Sepolia | `base-sepolia-rpc.publicnode.com` | ✓ | ✓ 303ms | **主要** |
| Base Sepolia | `base-sepolia.gateway.tenderly.co` | ✓ | ✓ 326ms | 備援 1 |
| Base Sepolia | `sepolia.base.org` | ✓ | ✗ 413 Payload Too Large | 未採用（2000 區塊超出上限） |
| Base Sepolia | `1rpc.io/base-sepolia` | ✗ 400 | — | 未採用 |
| Ethereum Sepolia | `ethereum-sepolia-rpc.publicnode.com` | ✓ | ✓ 22,761 筆／6.4s | **主要** |
| Ethereum Sepolia | `rpc.sepolia.org` | ✗ 404 | — | 未採用 |
| Ethereum Sepolia | `1rpc.io/sepolia` | ✓ | ✗ | 未採用 |
| Arbitrum Sepolia | `sepolia-rollup.arbitrum.io/rpc` | ✓ | ✓ | **主要** |
| Arbitrum Sepolia | `arbitrum-sepolia-rpc.publicnode.com` | ✓ | ✓ | 備援 1 |
| Arbitrum Sepolia | `1rpc.io/arb-sepolia` | ✗ 400 | — | 未採用 |

dRPC 與 Infura 留在各鏈的備援末端：它們仍能服務 `eth_call` 與 `getBlock`（API 的餘額與參數讀取），只是不能供 Indexer 掃描。

### 19.4 未完成與殘留風險

- **soak 需要重啟才會套用**：目前運轉的五個行程啟動於 17:00，讀的是舊設定。依第九節只能用 `soak.js stop` 停止，且要先確認沒有未結清憑證。
  - 2026-11-19 補註：已於 2026-11-18 22:49 以修正後的程式重啟（`soak.js start --no-driver`），見 §19.7。
- **已外洩的 Infura key 建議作廢**：`Backend/.soak/indexer.log` 有 55 行、`workers.log` 有 13 行含完整網址（兩者都被 git 忽略，未對外）。`IndexerState.lastError` 的舊值在重啟後會被覆寫，輸出端也已遮蔽。該額度已用盡，但金鑰本身仍應在 Infura 後台撤換。
- **混用端點的 `safe` 落差**：不同供應商對 `safe` 的定義與落後程度不同（實測同一時間 `sepolia.base.org` 60423348 與 publicnode 60422371，差約 1000 區塊）。切換端點時 `safeBlock` 可能往回跳，Indexer 當輪變成 idle（`to < from`），不影響正確性但會讓進度曲線不平滑。重組偵測仍以保存的區塊 hash 為準。
- **免費公開端點有共用流量限制**：`INDEXER_POLL_MS=3000` 沒有調整。`safe` 本身落後約 600～1100 區塊（約 20～37 分鐘），輪詢頻率對實際落後幾乎沒有影響，若再遇到節流可以直接調高。
- **告警仍未接通**：`ALERT_WEBHOOK_URL` 沒有設定，所以這次資金操作被暫停三次都沒有任何通知送出（`src/core/alerts.js` 的機制本身可用）。對應 TASK-OPS-03，不在本次修正範圍。

### 19.5 驗證（2026-11-18，本機；FP 分支未提交的程式）

實際執行的命令與結果：

| 命令 | 結果 |
|---|---|
| `cd foundry && forge build --force` | 成功。原本 `foundry/out` 是過時產物（缺 `claimEquivocationCompensation`、`finalizeExitWithRelease`、`getChallengedIds`、`isRelayConsentUsed` 等現有介面），導致 `abis:check` 失敗；重新編譯後一致 |
| `cd Backend && npm test`（`abis:check` ＋ `openapi:check` ＋ 224 單元） | **全部通過** |
| `node --test test/unit/rpc-fallback-and-redaction.test.js` | **10／10**（備援清單解析、`validate` 缺 RPC_URL、來源鏈 fallback、逾時回 null、逾時不含網址、`redactUrls`／`shortMessage`、`getStatus` 的 reason 遮蔽） |
| `node --test test/unit/rpc-proxy-failover.test.js` | **7／7**（主要上游 402／429 時切換、字串與陣列等價、全失敗時原樣回傳狀態碼、單一上游行為不變、故障注入優先於轉送、空清單立即拒絕） |
| `npm run test:int` | **183 項，182 通過，0 fail，1 cancelled**；耗時 20 分鐘 |
| 真實鏈上讀取（新端點，唯讀） | `getFinalityBlocks` 以 `safe` 標籤成功（head 60423950／final 60423348）；`getLogs` 2000 區塊成功；`getSettlementFeeBps` = 0 bps；`getUserBalance(user2)` = 11,368,850 |

那 1 個 cancelled 是 `h01-harness-cleanup.test.js` 的「測試執行器因逾時結束測試檔：它啟動的 anvil 一併結束」，卡在自己的 `{ timeout: 120_000 }`，錯誤內容只有 `test timed out after 120000ms`（沒有任何斷言失敗，表示嵌套的測試執行本身沒跑完）。**以 `git show HEAD:` 的原始 `harness.js` 重跑一樣失敗（120008ms vs 120014ms），確認是既有問題，與本次修改無關。** 成因推測是這台機器上 `setup()` 單次約 37～40 秒（同檔其他三項分別 39.8s／40.2s／37.8s），而這支測試只給嵌套執行 120 秒。待獨立處理，不在本次修正範圍。

**未驗證**：

- 修正後的程式**還沒在測試網實際運轉**。目前 soak 的五個行程啟動於 17:00，讀的是舊設定（仍連著已 402 的 Infura），必須 `soak.js stop` 後重啟才會套用。
- FallbackProvider 在「主要端點回 402 時自動改用備援」這條路徑只有人工端點盤點（§19.3），沒有自動測試（見 §20.5）。
- 新的公開端點在長時間高頻輪詢下是否會被節流，沒有長跑資料。

### 19.6 第二輪修正：provider 分工（2026-11-18 22:22 之後）

**第一輪的錯誤**：commit `f3361ac` 把 `ethers.FallbackProvider` 當成全系統共用的 provider。soak 以修正後的程式重啟時，Gateway 三個行程（api、indexer、workers）全部在啟動的部署核對 fatal 退出：`verifyDeployment` 以 `provider.send("eth_chainId", [])` 核對節點實際上是哪條鏈，而 `FallbackProvider` 沒有 `send()`。§19.5 的驗證漏掉了它：真實鏈上讀取只測了 `getFinalityBlocks`、`getLogs`、`getSettlementFeeBps`、`getUserBalance`，沒有測啟動時才跑的 `verifyDeployment`；單元與整合測試都只給單一端點（走 `JsonRpcProvider`），所以沒有測到多端點的路徑。

追查時發現更深的**設計缺陷**：`FallbackProvider` 的模型是每次呼叫在多個節點間切換或同時送出。這對唯讀掃描無害，但不能放在送交易的路徑上 —— `sdk/common/txpool.js` 的規則（規則 1～7、T-6、U-5、V-5）依「同一個節點的一致視角」設計與測試，而交易池與 pending nonce 是節點各自的：

- `broadcastTransaction` 會同時送給所有節點；全部失敗時以 quorum 從各節點的錯誤中**挑一個**拋出（ethers 原始碼註解自己就提到節點會回 already seen、NONCE_EXPIRED、REPLACEMENT_UNDERPRICED 這類誤導性的錯誤），`classifyBroadcastError` 的分類依據跟著改變。
- `inPool`（`getTransaction(hash)`）可能問到從沒看過這筆交易的節點而得到 null，被判讀成交易已離開交易池。

**修正後的分工**（`src/chain/index.js`、`src/crosschain/index.js` 的檔頭有完整說明）：

| 用途 | provider | 理由 |
|---|---|---|
| 送交易與一切資金判斷：結算、Gasless 代送、Exit 挑戰、Solver、API 的餘額與 nonce 檢查、gasless 的 finality 判斷 | `getProvider()`／`getSourceProvider()`：**主要端點的單一 `JsonRpcProvider`** | 語意與修改前只有單一端點時完全相同 |
| Indexer 的區塊掃描（finality、`getLogs`、區塊標頭、重組偵測、死信重放的正規鏈核對）、跨鏈監看（`cctpWatcher`） | `getReadProvider()`／`getSourceReadProvider()`：有備援時是 `FallbackProvider` | 這正是 §19.1 停擺的元件；安全前提是 `safe` 標籤與 log／區塊標頭的 blockHash 一致性核對，節點不一致只會變成重試 |

採「選擇加入」而非「選擇排除」：只有逐一審查過的掃描路徑改用 read provider，其餘全部維持單一節點。沒審查到的地方保持修改前已測過的行為。

**啟動核對**（`checkEndpointChainIds`）：逐一對每個端點送原始 `eth_chainId`（不能用 `getNetwork()`：設了 `staticNetwork` 時它直接回傳設定值、不會問節點，核對會變成恆真）。結果依輸入順序回傳，主要端點就是 `results[0]`（不以主機名比對：兩把不同金鑰的 `lb.drpc.live` 主機名相同）。

- 主要端點讀不到或是錯的鏈 → 目標鏈拒絕啟動；來源鏈記為 unverified 並稍後重試（兩者都與修改前相同）
- 任何備援讀得到但是錯的鏈 → 拒絕（它會在主要端點逾時時餵資料給 Indexer）
- 備援讀不到 → 只記警告、不擋（額度用盡的備援不該讓整個服務起不來）

**取捨**：主要端點在執行期間掛掉時，送交易會失敗並被歸類為「結果未知、下一輪重試」（安全的方向），API 的資金相關讀取回 null（fail-closed）；Indexer 與跨鏈監看則會改用備援繼續前進。送交易路徑的自動切換需要另外設計（一次只用一個節點、只在硬性失敗時才整體切換，等同於「節點重啟」這個 txpool 本來就要承受的情境），並以 txpool 的既有測試驗證，不在本次範圍。

**驗證（第二輪）**：

| 命令 | 結果 |
|---|---|
| `node --test test/unit/rpc-provider-roles.test.js`（新增） | **4／4**：有備援時 `getProvider()` 仍是 `JsonRpcProvider` 且只打主要端點；`getReadProvider()` 是 `FallbackProvider`、單一端點時與 `getProvider()` 是同一物件；`checkEndpointChainIds` 真的問節點、依順序回傳、不洩漏金鑰；同主機的兩個端點不會被混淆 |
| `npm test`（abis＋openapi＋單元） | **245／245** |
| `require('./src/api/server').init()`，真實 `.env`、真實端點（只核對、不綁埠） | **成功，12.4 秒**。這正是崩潰的那條路徑。三個 402 的 Infura 記為警告、不擋啟動，警告只有主機名；兩條來源鏈的跨鏈與 gasless 核對都是 `ok` |
| `node --test` e01、e06、e08、x01、x03、x06（Indexer 掃描、重組與 finality、跨鏈監看、Gasless 代送 —— 這次改動直接涉及的整合測試） | **58／58**，耗時 4.5 分鐘 |

整合測試只給單一端點，所以 `getReadProvider()` 與 `getProvider()` 是同一個物件，驗證的是「單一端點時行為與修改前完全相同」；多端點的切換由上面的單元測試與真實端點的 `server.init()` 涵蓋。

### 19.7 以修正後的程式重啟 soak，並開放前端與 API（2026-11-18 22:49）

`restart_soak.ps1`（`soak.js stop` → `soak.js start --no-driver`）以系統管理員身分執行。四個行程（indexer、api、workers、provider）啟動後存活，`/v1/health` 回 `healthy`、`indexer=synced`、`blockchain=up`，回應中沒有網址。

重啟前後（資料庫實測）：

| 項目 | 重啟前（22:15） | 重啟後（22:52） |
|---|---|---|
| Indexer | scanned 60398115，落後 9,522，`rpc:` 錯誤，凍結 | scanned 60457152 = safe，落後 0，無錯誤（約 2.5 分鐘掃過約 59,000 區塊） |
| 跨鏈監看（兩條來源鏈） | 逾時錯誤 | 最新、無錯誤 |
| `ReconciliationHold` 未解除 | 1（`*`／`CHAIN_UNKNOWN`） | 0 |
| 已套用事件／死信 | 90／0 | 95／0 |
| LOCKED 憑證 | 3 | 1（driver 20:35 簽發的那張，`settleDeadline` 01:00，依協議等到期限才釋放） |
| QUEUED → POSTED | 2 → — | 0，POSTED 8 → 10 |

t03 的 M1、M2 憑證在 22:49:46～47 由到期流程釋放為 EXPIRED，正是 M2 情境要驗證的行為。

更正：§19 之前把 4 筆 `SettlementTx` 的 `MINED` 說成「等 Indexer 確認」，是錯的。這個 enum 只有 `PENDING → SENDING → MINED → DROPPED`，`MINED` 就是成功的終態；那 4 筆是 13:37、15:59、18:15、19:39 已完成的每小時結算。

**對外路由**（`C:\Users\USER\.cloudflared\config.yml`，同一個主機名依路徑分流，不需要新的 DNS 記錄，前端與 API 同源）：

| 路徑 | 去向 |
|---|---|
| `/v1/admin/*` | 404（營運端點只留本機直連） |
| `/v1/*` | `localhost:3001`（測試網 Gateway） |
| 其餘 | `localhost:3000`（前端） |
| 其他主機名 | 404 |

22:01～22:53 之間 `/v1` 曾暫時關閉：接上通道後實測，當時運轉的 17:00 版 Gateway（遮蔽修正之前的程式）的 `/v1/health` 與 `/v1/meta` 會回傳含 Infura API key 的完整網址，暴露約 2.5 分鐘（22:00:30～22:03）後關閉。使用者決定不撤換該金鑰（額度已用盡）。

Gateway 設定同時更新：`CORS_ORIGINS` 加入 `https://x402.foodpenguin.space`；`TRUST_PROXY=loopback`（cloudflared 從 127.0.0.1 連入，只信任 loopback 才能從 `X-Forwarded-For` 取得真正的用戶端 IP）；`PUBLIC_URL=https://x402.foodpenguin.space`。

**前端**（`frontend/.env.local`，被 git 忽略）：`NEXT_PUBLIC_CHAIN_ID=84532`、`NEXT_PUBLIC_API_BASE_URL=https://x402.foodpenguin.space/v1`、`NEXT_PUBLIC_DEPLOYMENT`（由 `foundry/deployments/` 以程式組出並核對三份 manifest 的 Vault 一致）、`NEXT_PUBLIC_PRIVY_APP_ID`（使用者提供；原本放在 `frontend/.env`，但 `.env.local` 的空值會蓋掉它）。

**驗證**：

| 項目 | 結果 |
|---|---|
| 公開端點掃描（`/v1/health`、`/meta`、`/providers`、`/crosschain/config`、`/gasless/config`、`/zap/config` 等，經通道） | 全部沒有網址或金鑰 |
| `/v1/admin/metrics`、`/v1/admin/reconcile` 經通道 | 404，回應大小 0（cloudflared 的 404，請求沒有到達 Gateway） |
| 限流是否區分用戶端（經通道與直連本機交錯呼叫 `/v1/meta`） | 兩個獨立的桶，各自只減 1：`TRUST_PROXY` 生效 |
| 前端 `/providers`（真實瀏覽器） | 顯示兩個已質押的供應商與累計收益；「合約位址已與建置時的釘選值核對」；「已同步 · 已套用區塊 = safe 區塊」 |
| Privy | 主控台出現「錢包登入」「Email 登入」，登入視窗正常開啟。使用者已在 Privy 後台加入允許網域；尚未以真實帳號完成一次登入（`FE-ACC-02`） |

`/v1` 關閉期間，前端顯示「Gateway 停機中：只開放不需要 Gateway 的鏈上操作」並列出仍可用的鏈上退路——這驗證了釘選部署與降級狀態的行為。

### 19.8 第二條 RPC 設定路徑：測試網腳本（2026-11-18 22:56）

§19 只修了 Gateway 讀的 `Backend/.env`。測試網腳本走另一條路徑：`scripts/testnet/lib.js` 的 `rpcUrl()`／`provider()` 從 **`foundry/.env`** 的 `BASE_SEPOLIA`、`ETHEREUM_SEPOLIA`、`ARBITRUM_SEPOLIA` 讀取，三個都還是 402 的 Infura。使用者：

- `test/testnet/env.js`（t01～t06、t03 的環境）
- **soak 的 driver**（`soak.js:277-278, 394`）—— 若直接以完整模式重啟 soak，driver 的每個動作都會因 402 失敗。§19.7 先以 `--no-driver` 排空，剛好擋住了這個問題
- t03 的 M1（`t03-timed.js:54` 把 `lib.rpcUrl("baseSepolia")` 交給 `provider-settle.js`）

發現經過：以修正後的 Gateway 執行 `t03 check` 與 `rearm-m1`，兩者都在 `environment ready` 之後第一次讀鏈就以 402 失敗；`t03.json` 沒有被修改（`check` 的第一步 `env.sync()` 就失敗了）。

修正：只改 `foundry/.env` 的這三個變數，指向與 `Backend/.env` 相同的主要端點（publicnode／Arbitrum 官方）；使用者自己加的 `*_2`（dRPC）不動，原值留在 `foundry/.env.bak-before-rpc-fix`（被 git 忽略）。其餘每一行（含私鑰與主網設定）以 diff 核對與備份相同。

刻意**不**在 `lib.js` 加「`Backend/.env` 優先」的規則：`lib.js` 檔頭與 `setup-env.js` 都以 `foundry/.env` 為來源，加一條優先順序會讓使用者之後改 `foundry/.env` 的 RPC 時被默默忽略。代價是現在兩個檔案各自記一份測試網的主要端點，換供應商時要兩邊一起改。`lib.provider()` 維持單一 `JsonRpcProvider`（測試錢包會送交易，與 §19.6 的分工一致）。

驗證：以 `lib.provider()` 讀取三條鏈上五個角色的 ETH 與 USDC 餘額全部成功。sender 在 Arbitrum Sepolia 為 0.01000 ETH（高於 0.005 的回報門檻）。

### 19.9 t03 的檢查與重建（2026-11-18 23:12）

以外部 Gateway 模式（`X402_EXTERNAL_GATEWAY=1`）執行 `check` 與 `rearm-m1`：

| 情境 | 結果 |
|---|---|
| S1 出金 proof 逾期回收 | **通過**：`RECLAIMED`，finality 區塊 60460868 |
| M1 寬限期後供應商自行結算 | 原起點錯過 `mustRunBefore`（21:03，RPC 中斷期間）→ 依設計記為 missed；`rearm-m1` 以新憑證 `971d043f…` 重建，執行時段 **11/19 01:07～03:06（台北）** |
| M2 未回報圈存到期釋放 | **通過**（修正檢查方法後）：由 soak 常駐的到期 worker 於 22:49:47 釋放，晚於 `settleDeadline` 21:03；剛好 1,000,000；`expire:5f9b37d7…` 一筆 |
| L1 Exit finalize | 等待，11/19 06:02 |
| L2 爭議自動結案 | 等待，11/19 17:02 |

**M2 的檢查方法修正**（`test/testnet/t03-timed.js`）：舊版要求「這一輪自己跑到期流程、親眼看到 LOCKED → EXPIRED」，再以使用者前後餘額差計算釋放量。外部 Gateway 模式下兩者都不可靠：常駐 worker 會先釋放（實際發生：重啟後立刻釋放，比 check 早 13 分鐘），driver 的並行流量也會混入餘額差。更嚴重的是 `check` 依序處理 S1→M1→M2→L1→L2、在 M2 拋錯即中止，M2 沒有存下結果，所以之後每次 `check` 都會卡在 M2，L1 與 L2 永遠不會被檢查。

新的檢查以帳本操作為準（不論由誰釋放）：這張憑證恰好一筆 `lock` 與一筆 `expire` 操作（`<kind>:<macaroonId>` 為唯一鍵，保證不會重複釋放）、沒有被撤銷；`expire` 的分錄只動使用者自己的 LOCKED −cap／AVAILABLE +cap，並與 `lock` 互相抵銷；釋放時間不早於 `settleDeadline`；鏈上 `isSettled` 為 false。舊版的餘額差斷言保留，只在「這一輪自己釋放且沒有常駐 Gateway 並行」時執行。這比舊版嚴格：舊版只看總額，不看分錄的對象、次數與時間。

## 20. 完整生命週期的測試規劃（2026-11-18）

這一節回答「完整的 lifecycle 要怎麼測」。現有資產已經不少（單元 224、整合 23 支、測試網情境 6 支、長跑 1 支），缺的是**把它們串成一個有順序、有時間預算、有證據要求的流程**，以及明確標出哪些階段只能人工。

### 20.1 四個層級，各自回答不同的問題

| 層級 | 環境 | 回答的問題 | 時間 | 入口 |
|---|---|---|---|---|
| **L1 單元** | 純函式，無 I/O | 規則算得對不對（時間窗、手續費、加價、簽名、設定解析） | 約 4 分 | `npm run test:unit` |
| **L2 整合** | 真實 anvil ＋ PostgreSQL ＋ Redis ＋ Gateway，可注入 RPC 故障、可控出塊 | 跨層行為對不對：並行、重送、重組、缺口、Redis 遺失、Gateway 離線、pause、競態 | 約 30～60 分 | `npm run test:int` |
| **L3 測試網情境** | 真實 Base Sepolia ＋ 真實 CCTP ＋ 真實 Uniswap ＋ 真錢 | 真實節點、真實外部服務與真實 gas 下走得通 | 每支 25～50 分 | `t01`～`t02`、`t04`～`t06` |
| **L4 真實時間與長跑** | 同 L3，加上真實等待 | 必須等真實時間才會發生的邊界；以及連續運轉下的對帳與資源 | t03 最長 24 小時；soak 不限 | `t03 watch`、`soak` |

L2 是唯一能在一次執行裡走完整條金流又能注入故障的層級；L3／L4 是「同樣的流程在真實世界也成立」的證據。兩者不能互相取代。

### 20.2 生命週期階段 × 覆蓋矩陣

| 階段 | L2 整合 | L3 測試網 | L4 時間／長跑 | 缺口 |
|---|---|---|---|---|
| 同鏈入金（錢包自送） | `e01` | `t01` | soak | — |
| 同鏈入金（Gasless，EIP-3009 經 DepositRouter） | `x03` | `t04` | soak `gasless_deposit` | — |
| 同鏈 Zap（其他代幣 → USDC） | `x04` | `t05` | — | 長跑未涵蓋 |
| 跨鏈入金（CCTP：Solver 墊付／快速轉帳／使用者自行結算） | `x01`、`x06` | `t02` | soak `crosschain_deposit` | — |
| 跨鏈 Gasless 燒毀、跨鏈 Zap | `x03`、`x04` | `t04`、`t05` | — | 長跑未涵蓋 |
| 憑證簽發（prepare → 使用者簽名 → issue） | `e01`、`e13` | `t01`、`t06` | soak `agent_calls` | 前端真實錢包簽名未實測（`FE-ACC-02`） |
| 代理呼叫供應商、供應商驗證憑證 | `x05` | `t06` | soak `agent_calls` | — |
| 用量回報（含 0 元回報鏈下全額釋放，D15） | `e02` | `t01` | soak | — |
| 圈存到期釋放 | `e02` | — | **t03 M2**（等 4 小時） | — |
| 結算（每小時批次、兩階段附署，D14） | `e01`、`e04`、`e12` | `t01` | soak 每小時 | — |
| 結算寬限期後供應商自行送出 | `e11`、`e12` | — | **t03 M1**（等 2 小時，須 4 小時內執行） | — |
| 支付爭議（保證金、證據期、autoResolve） | `e09` | — | **t03 L2**（等 1 天） | 前端開爭議未實測 |
| 雙簽罰沒與補償 | `e09` | — | — | 測試網未驗證；前端有入口但未實測 |
| 出金（自送、代送、proof 逾期回收） | `e05`、`x03` | `t01`、`t04` | soak `relayed_withdraw`；**t03 S1**（等 10～15 分） | — |
| Exit（發起、挑戰、finalize） | `e10` | — | **t03 L1**（等 12 小時） | 測試網未以真實錢包走過 |
| 供應商質押／註冊／解質押冷卻 | `e13` | `t06` | — | `completeUnstake` 需等冷卻期；見 §18 的一次性工作 |
| 三方對帳（鏈上／PG／Redis） | `e07`、`e13` | 各情境結尾 | soak 每 30 分 | — |
| Indexer 缺口、死信、重組、finality | `e06`、`e08`、`rev01` | — | soak | — |
| RPC 故障與額度耗盡 | `e08`、代理注入 | — | 2026-11-18 實戰（見 §19） | 多端點切換尚未納入自動測試 |
| Gateway 離線期間的離線退路 | `e11`、`e12` | `t02` 情境 C | t03 的 start→check 之間 | — |
| 遷移與切換 | `rel01` | — | — | 真實資料副本的演練未做（`REL-01`） |

### 20.3 建議的執行順序

- [ ] **L0 前置檢查（每次，約 5 分）**：`node scripts/testnet/preflight.js`（餘額、合約、`safe` 標籤、`getLogs` 範圍）＋ 端點盤點（§19.3 的三項判準）＋ `npm run abis:check && npm run openapi:check`。任一項失敗就停下，不要往後跑。
- [ ] **L1＋L2 本機全流程（約 1 小時）**：`npm test` 然後 `npm run test:int`。這一步不花真錢、可重複、會注入故障，所以每次改動後先過這一關。
- [ ] **L2 補強：互動式確認（視需要）**：`npm run test:env:up` 後 `node test/integration/dev-stack.js`，用它的控制端點手動推進與製造狀態（`/deposit`、`/issue`、`/report`、`/settle`、`/indexer?run=0`、`/mining?run=0`、`/gap`、`/rpc?down=0|1`、`/unstake`）。這是重現「RPC 掛掉」「Indexer 停住」「死信缺口」最快的方式，不必等真實網路。
- [ ] **L3 測試網單輪（約 3 小時）**：依序 `t01` → `t02` → `t04` → `t05` → `t06`。每支之間確認餘額起點與 nonce，不要併發。
- [ ] **L4a 定時邊界（最長 24 小時）**：`node test/testnet/t03-timed.js start` 建立五個起點，然後 `watch` 留在前景自動 check。**M1 必須在簽發後 2～4 小時之間執行**，趕不上用 `rearm-m1` 重新建立起點。這段期間電腦不能休眠。
- [ ] **L4b 長跑（不限時）**：`node test/testnet/soak.js start`。driver 的四種動作、每小時結算與每 30 分對帳會持續產生生命週期事件；以第八節的監控項目定期回報。
- [ ] **收尾**：每一輪把 evidence 檔、實際命令、通過／失敗／未執行與限制寫進交付紀錄。未驗證的項目明列，不以 build 通過或 mock 測試代替。

### 20.4 排程限制（會互相破壞，不可同時）

- **soak 運轉時不可跑 t01～t06**：共用同一個資料庫、Indexer 進度與送交易的 nonce。要跑 L3 必須先 `soak.js stop`（並先確認沒有未結清憑證）。
- **t03 的 start 與 check 之間需要 Gateway 停機**：M1 的情境定義就是「Gateway 不在線時供應商自行結算」。
- **L2 不會影響 soak**：整合測試用自己的 anvil、自己的資料庫（`x402_it_*`）與 Redis DB 1～14，soak 用 DB 15；但兩者共用同一個 Docker 容器與 CPU，長跑期間一起跑會讓時間相關的斷言變得不穩。
- **L3 與 L4 都會花掉測試網的真錢**：排程前先確認三條鏈的 ETH 與 USDC（特別是 sender 在 Arbitrum Sepolia 的 ETH）。

### 20.5 已知缺口（規劃本身不能掩蓋）

- **前端沒有任何一筆真實的錢包簽名或交易**（`FE-ACC-01`～`04`）。所有需要簽名的頁面只驗證到畫面與鏈上讀取。這是目前離「完整生命週期」最遠的一塊。
- **沒有端對端自動測試**（`FE-ACC-05`）：畫面互動靠人工與假 Gateway。
- **雙簽罰沒與補償**在測試網沒有實際發生過（`e09` 有整合測試；`claimEquivocationCompensation` 的前端入口受阻於部署）。
- **Exit 在測試網沒有以真實錢包走完**（`e10` 有整合測試，`t03 L1` 是腳本驅動）。
- **RPC 備援的切換**：2026-11-19 起區塊掃描不再使用 FallbackProvider，改為每輪固定一個端點、出錯冷卻（§21 X4-02），選擇與冷卻規則及落後節點的範圍上限有單元測試（`test/unit/rpc-scan-endpoints.test.js`）；代理層的切換另有回歸測試（`test/unit/rpc-proxy-failover.test.js`）。尚缺以真實的多個公開端點長時間運轉的驗證。
- **遷移演練（`REL-01`）** 沒有以帶歷史資料與未完成交易的副本做過。


## 21. 交付紀錄：設計文件對齊源碼與 x402 互通（2026-11-19）

起因：兩份唯讀核對（計畫書 vs 實際交付、設計文件 vs 源碼；FP 分支 HEAD 1c2099a）。使用者決策（2026-11-19）：

- 設計文件一律以源碼為準。
- 必須做到與外部 x402 互通。
- 自訂 scheme 改名為 `settle402-batch`。
- Gateway 自己實作 `exact` facilitator。
- RPC 掃描可能漏事件的問題連程式一起修。

決策記錄見 AGENTS.md 的 D23。這一輪只在本機驗證，沒有部署到伺服器，也沒有送任何測試網交易。伺服器上的 soak 與 t03 仍在跑舊程式。

### 21.1 任務與驗收

- [x] **X4-01 設計文件對齊源碼**：
  - 涵蓋範圍：部署現況（README、介面設計 §0.5、前端文案）、規格 §4／§5／§10／§12.8／§12.10、OpenAPI（YAML 語法、`Meta` 的 `gasless`／`zap`／`params`）、Redis 結構、`STRUCTURE.md`、Prisma 與 `eip712.js` 的註解、評估報告的事實敘述（數字不動，標明量測於 2026-10-05 的部署）、本文件頁首與章節順序。
  - 防止再落後：`scripts/check-openapi.js` 改為先以 `yaml` 套件解析整份文件；新增 `test/unit/openapi-meta.test.js`，比對 `/meta` 實際回傳與 OpenAPI `Meta` 的鍵名（雙向）。
  - 補上 `WithdrawProof`（domain B）的跨語言向量：`test/unit/eip712-vector.test.js`、`foundry/test/X402TypesVector.t.sol`。後者另以真正的 Vault 對固定 digest 的簽名做一次 `userWithdraw`。
- [x] **X4-02 區塊掃描每輪固定用同一個端點**：
  - 新增 `src/chain/scanEndpoints.js`，取代 Indexer 與 `cctpWatcher` 的 ethers `FallbackProvider`。一輪內的 finality、重組檢查、`getLogs`、區塊標頭都問同一個節點；出 RPC 錯誤就冷卻 `RPC_SCAN_COOLDOWN_MS`（預設 60 秒）。
  - `RPC_STALL_TIMEOUT_MS` 已移除。
  - 規則與殘餘風險寫在規格 §10、§12.6、§12.9。
  - 測試 `test/unit/rpc-scan-endpoints.test.js` 涵蓋：選擇與冷卻規則；落後節點的範圍上限；修正前逐請求切換會漏事件的對照；主要端點回 402 時改用備援。
- [x] **X4-03 自訂 scheme 改名並照 x402 v2 調整欄位**：
  - `SCHEME = "settle402-batch"`。`LEGACY_SCHEMES = ["batch-settlement"]` 在過渡期仍接受讀取，Gateway、供應商、代理、`scripts/provider-verify.js` 四處都是。
  - 402 的 `amount` 改為單次價格，建議圈存額移到 `extra.suggestedCommitment`。
  - 驗證規則由 `accepted.amount == maxCap` 改為 `0 < accepted.amount ≤ maxCap`；代理以供應商 402 的那一項取代 `accepted`；Gateway 組的 `accepted` 補上 `maxTimeoutSeconds`。
  - `/verify` 的 `commitmentId` 移到 `extra`；`/settle` 不再回頂層 `amount`，改為 `extensions.lockedAmount`。
  - scheme 規格：`Backend/docs/x402_scheme_settle402_batch.md`。
- [x] **X4-04 Gateway 的 exact facilitator**：
  - 實作：`src/x402/exact.js`；`RelayRequest.kind = EXACT`，migration `0011_x402_exact` 只放寬 kind 的檢查條件；`gaslessRelayer` 的 EXACT 分支；以 USDC 的 `AuthorizationUsed` 事件結案。
  - 設定：`X402_EXACT_*`，見 `.env.example`；付款人限流 `x402_exact_settle`；每日預算 `RelayBudget`（kind = EXACT），沒有上鏈的請求退回名額。
  - 移除 `/x402/external-pay`，路徑由 42 條變為 41 條。
- [x] **X4-05 SDK 雙向支援 exact**：
  - `sdk/common/eip3009.js`：Transfer／Receive 型別、domain 讀取與核對、`signTransfer`。
  - 供應商中介層的 `exact` 選項：verify → 服務 → 成功才 settle，settle 失敗回 402 並且不交付內容；共用的回應緩衝抽成 `runBuffered`。
  - 代理的 `payExact()`；`call()` 遇到只接受 exact 的供應商時，依 `policy.exact` 改用 `payExact()`。
  - 範例：`examples/provider-server.js` 的 `EXACT_FACILITATOR_URL`。
- [x] **X4-06 與官方 SDK 的本機互通**：
  - `Backend/interop/` 有獨立的 `package.json`，版本精確鎖定 `@x402/core`、`@x402/evm`、`@x402/express`、`@x402/fetch` 2.28.0 與 viem 2.48.11。
  - 腳本 `run-local.mjs`，結果寫在 `results/local.json`。I1、I2、I3 都通過（見 21.2）。
- [x] **X4-07 x402 相關文件**：介面設計 §10 依程式改寫（§10.4 為 exact 的規則與殘餘風險，§10.5 為相容性總結）；規格 §18；OpenAPI 的 `/x402/*`；前端 API 文件頁的說明。
- [x] **X4-08 測試網驗收（Base Sepolia）**：2026-11-20 通過，見 §22。
  - 等伺服器上的 t03 跑完、soak 停下後，再把新程式部署到伺服器：先執行 `npm run db:migrate:deploy`，套用 0011。
  - 部署後，在 Base Sepolia 上跑三項：
    1. I1、I2 兩個情境。
    2. 供應商的 exact 指向 `https://x402.org/facilitator`，用官方客戶端付款。
    3. 新增 `test/testnet/t07-x402-interop.js`，證據寫到 `evidence/t07-x402-interop.json`。
  - Base Sepolia 的 USDC 是官方客戶端的預設資產，所以不需要像本機那樣設定 `spendControls`。
- [ ] **X4-09 移除舊名 `batch-settlement` 的讀取相容**：伺服器換版之後，至少等過一個憑證壽命（3600 秒），而且確認沒有舊名的 payload 還在使用，才移除 `LEGACY_SCHEMES`。

### 21.2 驗證（2026-11-19，本機；FP 分支未提交的程式）

| 命令 | 結果 |
|---|---|
| `Backend/ npm test`（abis:check、openapi:check 含 YAML 解析、test:unit） | 270／270；OpenAPI 與路由一致（41 個端點） |
| `Backend/ npm run test:int`（全部，含新的 x06） | 第一次 194 項中 192 項通過。失敗的是 E11 的兩項：`scripts/provider-verify.js` 呼叫了不存在的 `credential.isSettleScheme`，已修正，重跑 e11 5／5。之後再跑 x05、x06、e01、e03，32／32 |
| `node --test test/integration/x06-x402-exact.test.js` | 11／11（審查後修正為 12 項，12／12，見 21.4） |
| `Backend/interop/ node run-local.mjs` | I1、I2、I3 都通過，詳見下表 |
| `frontend/ npm run build`、`npm test` | 建置通過；293／293 |
| `foundry/ forge test --match-contract X402TypesVector` | 9／9（執行者為階段 1 的工作者） |

x06 涵蓋的情境：

- supported：列出 exact 與代送者。
- verify 只讀。
- 代送轉帳，Vault 與帳本不變。
- 重送與 6 個並行的 settle 只建立一筆、只轉一次。
- 別人搶先送出時記為 `external`。
- 付款人自行取消時結案為 CANCELLED。
- 重組後以同一份授權重送，只轉一次。
- 餘額與時間窗的檢查。
- 每日預算，被取消的那一筆有退回名額。
- settle402-batch 的新回應格式，以及舊名仍被接受。
- 三方對帳一致。

本機互通的三個情境（anvil 31337、MockUSDC）：

| 情境 | 說明 | 結算交易 |
|---|---|---|
| I1 | 官方 `@x402/fetch` 客戶端付款給本專案的供應商；facilitator 是本專案 Gateway | 0xbf2d26b427b8d5cdf332a87f26ff93aeaac1b1db8cf12edfff1c5e75496e9d94 |
| I2 | 本專案代理的 `payExact` 付款給官方 `@x402/express` 服務；facilitator 經 `HTTPFacilitatorClient` 指向本專案 Gateway | 0xc36a7712746e79b86603fc8f3cd3ce9996581af1168562dbb1613fd002f959db |
| I3 | 官方客戶端連到只提供 settle402-batch 的供應商：回報「沒有符合的 scheme」並放棄，沒有任何資金變動 | — |

I1、I2 都核對了三件事：付款人與收款人的 USDC 各剛好變動一次價格（0.05 USDC）、交易由 Gateway 的代送者送出、`PAYMENT-RESPONSE` 帶有交易雜湊。

### 21.3 未完成與殘餘風險

- **測試網尚未驗收**（X4-08）：
  - 本機的 USDC 是 MockUSDC，官方客戶端要以 `spendControls.allowedAssets` 明確允許。
  - 與真正的 Circle USDC（FiatToken v2.2）以及 `x402.org/facilitator` 的互通都還沒實測。
- **結算逾時時不交付內容**：`settlement_pending`／`settlement_queued` 時交易可能稍後才確認，這次請求拿不到內容；要取得內容必須簽新的授權再付一次。
  這是 x402 authorization flow 本身的取捨（一份授權只換一次交付，見 21.4 的 R1）。代理的錯誤附有交易雜湊，可用來查證款項。
- **exact 的 gas 由 Gateway 負擔**：每日預算預設 2000 筆，金額下限 0.001 USDC。在主網要另外評估成本與限流。
- **節點自己回傳不完整的 logs**：這種情況不在 X4-02 的處理範圍；目標鏈靠對帳事後擋下，來源鏈靠使用者以交易雜湊登記（規格 §10）。
- **需要部署注意的變更**：migration 0011；新的環境變數 `X402_EXACT_*`、`RPC_SCAN_COOLDOWN_MS`；`RPC_STALL_TIMEOUT_MS` 已不再讀取。
- **結案報告的措辭建議**：「採用 x402 v2 的傳輸格式與 facilitator 介面；以 x402 的 scheme 擴充機制定義 `settle402-batch`；同時支援標準 `exact` scheme，已在本機與官方 SDK 互通驗證」。「已在測試網驗證」要等 X4-08 完成才能寫。

### 21.4 審查後修正（2026-11-19，`/code-review` 針對未提交的 diff）

審查共提出 10 項候選，逐項對照源碼確認後處理如下。

| # | 問題 | 處理 |
|---|---|---|
| R1 | 一份 exact 授權可以換到多次交付：verify 不看本服務已受理的授權；settle 對已存在的那一列（含並行建立失敗 P2002 的分支）照樣回報 `success`。並行 N 個帶同一份授權的請求，付一次就拿到 N 次內容 | **已修**。`_enqueue` 回傳 `{ row, created }`，只有建立那一列的 settle 回報結果，其餘回 `duplicate_settlement`（附交易雜湊）；verify 對已受理的授權回 `authorization_used`（`src/x402/exact.js`） |
| R2 | 文件與程式註解寫「`settlement_pending` 後以同一份 payment 重送即可拿到內容」，實際上 verify 會先回 `authorization_used`，這條退路不存在 | **已修**。改為與官方 x402 一致：要取得內容必須簽新的授權。介面設計 §10.4、OpenAPI、代理與供應商的註解一併改寫 |
| R3 | 付款人的排隊上限與每日預算只在 settle 檢查，資源伺服器已先執行了服務 | **已修**。新增 `verifyWithState()`，以只讀方式預檢排隊上限（`payer_pending_limit`）與預算（`facilitator_budget_exhausted`）；`/x402/verify` 與 settle 都用它，settle 仍在 PG 交易內原子地重新檢查。限流計數仍只在 settle（verify 必須只讀） |
| R4 | exact 與 Gasless 共用每個帳戶的排隊上限（3），兩者互相阻擋 | **已修**。exact 只計 `kind = EXACT`；Gasless 的入金、燒毀、出金排除 EXACT（`src/gasless/service.js`） |
| R5 | `call()` 遇到只接受 exact 的供應商時改用 `payExact()`，繞過了 `maxPricePerCall` | **已修**。改用 `maxPricePerCall` 與呼叫端 `maxPrice` 中較小者 |
| R6 | 上述情況會多探測一次 402，而且佔用「每分鐘開新會話」的名額 | **已修**。`EXACT_ONLY` 錯誤帶出已讀到的付款條件，`payExact()` 直接沿用；名額改在探測成功之後才計入 |
| R7 | 新版供應商的 402 只列出新名稱，舊版代理（只認 `batch-settlement`）付不了 | **不改**。部署方式是 Gateway、供應商、代理一起換版；舊名只在讀取端相容。混用版本的部署要先換代理 |
| R8 | 新版代理把 `accepted.amount` 換成單次價格，舊版供應商（要求等於 `maxCap`）會拒絕 | **不改**，理由同 R7。混用版本的部署要先換供應商 |
| R9 | 失敗、過期或取消的 exact 請求，同一份授權不能再 settle | **不改**。這與「一份授權只換一次交付」一致；客戶端改簽新的授權 |
| R10 | settle 等結果時每 0.5 秒查一次資料庫，最多 20 秒 | **記錄，暫不改**。測試網的量級沒有問題；主網或高併發前改用 LISTEN/NOTIFY，或在受理時直接觸發代送 |

回歸測試：
- `test/integration/x06-x402-exact.test.js`（12 項）：
  - 並行 6 個帶同一份授權的 settle，只有一個回 `settlement_queued`，其餘回 `duplicate_settlement`；受理後 verify 回 `authorization_used`；確認後再 settle 仍回 `duplicate_settlement`，而且只轉一次。
  - 排隊上限與預算在 verify 就擋下。
- `test/unit/sdk-exact.test.js`：只接受 exact 的供應商沿用 `maxPricePerCall`、只探測一次、不佔會話名額。

驗證（本機）：

| 測試 | 結果 |
|---|---|
| `node --test` 跑 `sdk-exact`、`agent-quote`、`x402-exact` | 28／28 |
| x06 | 12／12 |
| x03、x05、e03 | 44／44 |
| `interop/run-local.mjs` | I1、I2、I3 都通過 |

## 22. 交付紀錄：斷電後重新部署與測試網全面回歸（2026-11-19～20）

起因：2026-11-19 06:26:57 伺服器斷電（台電），18:54 恢復供電開機。斷電前 soak（`f200637`＋`1c2099a` 的程式）與 t03 watch 都在跑；同一天另在別處推上 `6aec645`（§21）。使用者決定：服務重架、更新到 `6aec645`、測試全部重跑。

### 22.1 斷電的影響

- **t03 在斷電前已完成 M1（01:13）與 L1（06:12）**，斷電只錯過 L2 的到期（17:02），L2 沒有 `mustRunBefore`，事後補跑即可。
- PostgreSQL 的資料存在 named volume，crash recovery 後完好：Indexer 停在 06:28:40、已套用事件 133、死信 0、斷電前最後一次對帳（06:21）`consistent=true`；整晚的每小時結算正常進行（SETTLED 由 11 增為 26）。
- Redis 開了 AOF，投影保住了：`scripts/rebuild-redis.js --verify` 4 個帳戶 0 筆差異，不需重建。
- 開機後只有前端與 Cloudflare 通道由排程自動起來；Docker Desktop 與 soak 沒有。

### 22.2 重新部署

| 步驟 | 結果 |
|---|---|
| 啟動 Docker Desktop | 容器以 `unless-stopped` 自動起來，healthy |
| `git merge --ff-only origin/FP`（`1c2099a` → `6aec645`） | 快轉；本地未提交的 `evidence/t03-timed.json`（斷電前 watch 寫的 M1、L1 結果）不受影響 |
| `npm ci`（Backend、`Backend/interop`、frontend） | 完成 |
| migration 0011 | 先以 `pg_dump -Fc` 備份到 `Backend/.soak/backup-before-0011-*.dump`（34 張表，被 git 忽略），再 `prisma migrate deploy`：12 個 migration，`RelayRequest_kind_valid` 含 `EXACT`，既有 18 筆 `RelayRequest` 不變 |
| `npm test` | **271／271**；ABI 一致；OpenAPI 與路由一致（41 個端點） |
| `npm run test:int` | 195 項，**194 通過，0 fail**，1 cancelled（`h01-harness-cleanup` 的既有問題，見 §19.5） |
| 前端重新建置並上線 | `3cOJkPelz6YiM4EzNv25N` |

### 22.3 測試網全面回歸（新程式，soak 停著時依序執行）

| 腳本 | 結果 | 耗時 | 說明 |
|---|---|---|---|
| t03 check（L2） | **通過** | 9 分（第二次） | 第一次在 `env.sync` 的 25 分鐘上限前沒追完：斷電期間 Indexer 落後約 30 萬區塊（Base Sepolia 約每秒 5 個區塊），25 分鐘追了約 28 萬；進度存在資料庫，第二次接續追上。L2：`autoResolve` 全額退款 500,000、保證金 100,000 退還、`AUTO_RESOLVED`。**t03 五個情境全部完成**，最終對帳通過 |
| t01 核心 | **通過** | 12.5 分 | E1～E4、E6（刻意注入的毒化事件 → 死信 → 重放）、E7（Redis 清空重建）、E8（`safe` 不可用 → degraded，不降級為 latest）；最終對帳無差異 |
| t02 跨鏈入金 | **通過** | 19.6 分 | A Solver 墊付後報銷、B 快速轉帳直接入帳、C relayer 停機時使用者自行結算且 Gateway 不重送；跨鏈監看在新的掃描方式下 `lastError` 為 null |
| t04 Gasless | **通過** | 24 分 | 代送入金、代送燒毀（Solver 墊付後 CCTP 報銷）、代送出金 6 秒確認；使用者兩條鏈都沒有自己送交易；鏈上差異 0 |
| t05 Zap | **通過** | 26 分 | 跨鏈 zapAndBurn、同鏈 zapAndDeposit 各一筆交易完成；鏈上差異 0 |
| t06 無頭代理 | **通過** | 10.6 分（第二次） | 第一次失敗，見 22.4。第二次以新的代理帳戶：帳本 0 → 只靠簽名的 Gasless 補 1 USDC → 憑證 → E2EE 會話 → 重用會話的呼叫 36～39 ms → 供應商回報 0.15 → 批次結算 → 鏈上差異 0 |
| **t07 x402 互通（新增，X4-08）** | **通過** | 35 秒 | 見下表 |

t07 的四個情境（Base Sepolia、真的 Circle USDC、不設 `spendControls`，每次 0.05 USDC）：

| 情境 | 交易 | gas 由誰付 |
|---|---|---|
| I1 官方 `@x402/fetch` → 本專案供應商（facilitator = 本專案 Gateway） | `0xdf6b2aeedea05a43c23a877968df7681cff893498efbc3f8a711cbaea1bb181f` | 本專案代送者 `0x4b828b6f…` |
| I2 本專案代理 `payExact` → 官方 `@x402/express`（facilitator = 本專案 Gateway） | `0x5175f3f922ae0c9cb860f9a6f22b56a3c2211872ed78f8a8fa802365185b9bfd` | 本專案代送者 |
| I3 官方客戶端 → 只收 `settle402-batch` 的供應商 | — | 客戶端回報沒有符合的 scheme 並放棄，沒有資金移動 |
| I4 官方客戶端 → 本專案供應商（facilitator = `https://x402.org/facilitator`） | `0x771307ff3112bfef54e8d43818167bf0f024d1e37e928961ad0a034ce31c29ed` | 官方 facilitator `0xd407e409…`（不是本專案） |

每個付款情境都核對了付款人與收款人的錢包各剛好變動一次價格、付款人的 Vault 餘額不變；本專案 Gateway 只代送了 I1、I2 兩筆且都已確認，I4 沒有經過它。與本機版的差異：真實 USDC 的 EIP-712 domain 名稱是 `"USDC"`（本機 MockUSDC 是 `"USD Coin"`），I2 的 `extra.name` 依鏈上 `DOMAIN_SEPARATOR` 核對後填入。

### 22.4 這一輪發現的測試流程問題

- **續跑檔會讓重跑變成重放舊結果**：`test/testnet/util.js` 的 `runState().once(key)` 在狀態檔已有該 key 時直接取回舊結果，而各腳本通過後不會清掉狀態檔。重跑 t02、t04、t05、t06 前必須先把 `.state/t0N.json` 移開，否則送交易的步驟會被跳過、拿 11/18 的結果冒充新的驗收。本輪已把舊檔歸檔到 `.state/archive-20261118/`（被 git 忽略）。改善方向（未做）：腳本通過後自動歸檔狀態檔，或在開頭偵測「上一輪已通過」並要求明確的旗標才續跑。
- **t06 的代理必須是全新帳戶**：沿用 `.state/t06-agent-key.json` 時，那個代理在帳本上還有上一輪的餘額（available 410,000、locked 262,000），「只靠簽名補錢」的前提不成立而失敗。重跑 t06 要連同代理金鑰一起歸檔；`t06-provider-e2ee.json` 則必須保留（soak 用它當供應商的 E2EE 金鑰，且鏈上登記的公鑰要一致）。失敗那一輪留下一張 LOCKED 憑證 `b0f0cda1…`（上限 0.25 USDC），結算期限 2026-11-20 05:42 後由到期流程釋放。
- **斷電後 Indexer 的追趕時間**：Base Sepolia 約每秒 5 個區塊，停機 16 小時約落後 30 萬區塊，本機實測追趕速度約每秒 190 個區塊（`INDEXER_MAX_RANGE=2000`）。`env.sync` 的 25 分鐘上限不夠一次追完，但進度會保存，重跑即可接續。

## 23. 規劃：代理付款（2026-12-01，拆成兩份）

第三版經兩份審查（合約、系統接縫）後拆成兩份。23.1 的程式已在 `FP` 分支完成（提交 `4031117`，2026-12-03），等待手機實測與 A3；23.2 尚未實作。

### 23.1 代管的代理服務與每張憑證確認

規格：[AGENT_APPROVAL_PLAN_2026-12.md](AGENT_APPROVAL_PLAN_2026-12.md)（第五版，2026-12-02）。不改合約與協議。先做 A0，結果回填規劃後再開工 A1；待決事項見該規劃第 11 節。部署在使用者自己的閒置主機，經 Cloudflare Tunnel 的子網域對外。

- [ ] A0 原型驗證：(1) 子網域經 Tunnel 的 MCP + OAuth（只做 DCR），claude.ai、Desktop、Claude Code 實際連線；(2) 手機簽名：iOS／Android PWA 推播、WalletConnect、Email 錢包加 Privy passkey MFA（1.99.1 是否支援、App 能否略過、15 分鐘免驗證）；(3) SDK `adoptSession` 與以 `macaroonId` 為鍵的存放、資料庫鎖、進行中紀錄；(4) SSRF 防護；(5) 選做：MCP tasks
  - 進度（2026-12-03）：(1) 已完成：claude.ai、Claude Desktop（Chat 分頁）、Claude Code CLI 經 named tunnel 實際連線，結果見規劃 §10；(3) 已完成：`sdk-adopt.test.js` 與 agent-service 的 Prisma 測試（巢狀 advisory lock、進行中紀錄、當機恢復）；(4) 已完成：`src/net/safeFetch.js` 與 `test/net-safe-fetch.test.js`；(5) 結論：SDK 1.32.2 不支援 tasks，改用等待約 90 秒加 SSE keepalive（規劃 §10、§11 第 6 點）。**未完成：(2) 手機簽名**；Privy 後台已啟用 Transaction MFA（只有 Passkey、快取 15 分鐘），使用者登記 passkey、PWA 推播與 WalletConnect 尚待手機實測。
- [x] A1a SDK 介面（`payer`、可選 `signer`、`adoptSession`、`buildExact`／`submitExact`、會話存放、證據不隨會話刪除）與執行工作
  - 證據：`Backend/sdk/agent/index.js`、`store.js`（代管模式 `payer`＋可選 `signer`、`adoptSession`／`promoteSession`、每筆請求獨立的 clientId slot、刪除會話時證據保留）；`Backend/test/unit/sdk-adopt.test.js`；agent-service 的 `src/payments/service.js`（待簽請求狀態機、依證據判定結果、當機恢復）。2026-12-03：Backend unit 316/316、integration 196/196；agent-service 記憶體 327 通過／7 跳過、Prisma（`--test-concurrency=1`）402 通過／1 跳過；本機端對端 `test/e2e/local-e2e.mjs` 7/7（真實 Gateway、Vault 與供應商範例；settle402 非嚴格／嚴格、exact）。真實測試網串接由 A3 驗收。
- [x] A1b OAuth 授權伺服器（DCR、401 + `resource_metadata`、不透明權杖與輪替）、SIWE、撤銷、客戶端清單；憑證只限提出請求的客戶端
  - 證據：`Backend/agent-service/src/oauth/`（DCR、PKCE、不透明權杖與輪替、家族撤銷持久化於 `OAuthRevokedFamily`，migration 0003）、`src/siwe/`、`src/console/`；測試 `oauth-*.test.js`；A0(1) 三種 Claude 客戶端實際連線；端對端 S1（連線）與 S6b（撤銷後 MCP 401、家族會話全部停用）。
- [ ] A1c Web Push（manifest、service worker、VAPID）、證據保存期限與會話金鑰銷毀
  - 進度（2026-12-03）：程式與測試完成（`src/push/`、`frontend/public/sw.js`、`app/manifest.ts`；`SESSION_KEY_GRACE_SECONDS`、`RESULT_RETENTION_SECONDS`、`REQUEST_RETENTION_SECONDS`；`push-*.test.js`）。**未勾選原因：實機推播（iOS／Android PWA）尚未測試**，待 A0(2)。
- [ ] A1d SSRF 防護、Windows 服務 `X402-Agent`（`ops/windows`）、Tunnel 子網域、主金鑰與資料庫分開備份、監控
  - 進度（2026-12-03）：SSRF 防護完成並有測試；`ops/windows` 已有 `install.ps1`（服務 `X402-Agent`）、`agent-firewall.ps1`、`backup-agent.ps1`、`setup-agent-db.ps1`、`update-agent.ps1` 與 `agent.env.example`。**未完成：在閒置主機實際安裝、Tunnel 子網域 ingress、備份還原演練、監控。**
- [ ] A2 主控台：SIWE 登入、代理設定檔、待簽付款（倒數、嚴格模式、鎖定、價格變動、強警示、passkey）、白名單（2026-12-03 改存代理服務，取代瀏覽器本機清單）、typed data 與向量、證據同步與匯出、舊的自架頁（`/agents`）刪除
  - 進度（2026-12-03）：`/agent`、`/agent/authorize`、`/approvals` 已完成（SIWE、待簽付款的倒數／嚴格模式／鎖定／價格變動與漂移偵測、簽完即登出錢包、白名單（代理服務 `/console/allowlist`，地址或網址加暱稱；2026-12-03 取代本機清單，`/agents` 自架頁已刪除）、證據同步與 bundleHash 驗證）；前端 554/554、`tsc` 與 build 通過，端對端 S2～S5 以 `ApprovalFlow` 實際簽署。**未勾選原因：WalletConnect 與 Email 錢包 passkey 的實機簽名尚未測試**，待 A0(2)。
- [x] G1 Gateway 限流修正（A3 的前置條件）：`/auth/macaroon/prepare` 與 `/auth/macaroon` 驗簽前只以 IP 為鍵，驗簽後以簽名者為鍵（`middlewares/index.js:86-95`）；附回歸測試
  - 證據：`Backend/src/api/middlewares/index.js`（驗簽前 `keyExtractor: () => null`＋`ipFactor` 只用來源 IP；驗簽後以簽名者為鍵）、`routes/index.js` 的 `auth_macaroon` 路由；回歸測試 `Backend/test/unit/rate-limit-auth.test.js`（攻擊者以擁有者地址打滿不影響擁有者、換地址繞不過 IP 上限、驗簽後的簽名者桶）。2026-12-03 Backend unit 316/316。
- [x] 另案（G1 盤點時發現）：出金 `POST /user/:address/withdraw`、`/provider/:address/withdraw`（每分 5 次）與 `gasless_submit`（以 `body.from` 為鍵）同樣以宣稱的地址限流，第三方可以讓擁有者在 60 秒內無法出金或免 gas 入金；比照 G1 改成驗簽前只看 IP、驗簽後以簽名者限流。
  - 證據（2026-12-03）：`Backend/src/api/routes/index.js` 兩條 withdraw 與 `/gasless/deposit`、`/gasless/burn` 改用 `byIpAuth`（移除 `byFrom`）；驗簽後的簽名者桶沿用服務層 `assertVerified`（`withdrawService.js:92`、`gasless/service.js:314`，簽名無效只計入 IP 桶）。回歸測試 `Backend/test/unit/rate-limit-owner-writes.test.js` 23 個，套在修正前的路由上 12 個失敗（重現漏洞）；Backend unit 339/339、integration 196/196；OpenAPI 與 `Redis_key_struct.txt` 已同步。殘餘：同一 NAT 共用 IP 桶（上限為單一地址的 5 倍，與 G1 相同）；部署須設定 `TRUST_PROXY`。
- [ ] 另案（G1 盤點時發現）：`CANCELLED` 的 PREPARED 列從不刪除，prepare 也會為任意地址建立 `User` 列，需要定期清理
- [ ] A3 測試網驗收：真正的 Claude Code、Desktop、claude.ai 連線，擁有者在手機簽名；外部錢包與 Email 錢包（含 passkey）都要測試；規劃的 AC-1～AC-12（不需要重新部署）
  - 進度（2026-12-03）：使用者回報測試網已跑通，並同意依規劃開始 23.2。本 repo 尚未收到逐項的驗收紀錄（AC-1～AC-12、各錢包與客戶端），所以先不勾選；紀錄補齊後再勾。

### 23.2 支出委託與自主付款

規格：[AGENT_MANDATE_PLAN_2026-12.md](AGENT_MANDATE_PLAN_2026-12.md)。**設計已定案（2026-12-03）**：第四輪審查（該規劃 §11.1：高 2、中 9、低 9）的功能性問題已改文，R4-H-1、R4-H-2 依決定 8 不處理；§10 七項依建議定案（決定 9）；編譯原型確認不需要 `via_ir`、Vault 22,486 bytes（§4.7）。開工前提仍是 23.1 完成並通過 A3；§10 第 1、2 點的數值於實作時實測確認。需要修改合約（Vault、ExitManager）、會話協議 §15 與 Gateway，並重新部署測試網。
- 進度（2026-12-03）：依使用者指示開工（A3 由使用者回報通過）。第一階段：合約（Vault、ExitManager，第 4 節）與共用型別、`AgentPolicy`、原因碼分類、跨語言向量；第二階段：Gateway、SDK、代理服務、主控台。測試網重新部署（第 8 節）在伺服器上進行，不在本機執行。
- 進度（2026-12-03，合約審計）：AI 審計報告的判定與修法見 [AUDIT_TRIAGE_2026-12-03.md](AUDIT_TRIAGE_2026-12-03.md)。依使用者決定修了委託挑戰（第 2、3 項，選項 A）與爭議（第 1、4、5 項，另含第 10、13 項），第 6 項寫進規格 §6.3。第二輪依建議處理其餘項目（解除質押須無延後中的質押補償、分頁溢位、第 17／18／21／22 項揭露、供應商 SDK 拒收過長期限與 Exit 中付款人的憑證）。本機驗證：`forge test` 418 通過（4 略過）、後端單元 483、整合 230、agent-service 441（10 略過）、委託端對端 14 全數通過。尚未提交，測試網尚未重新部署。
