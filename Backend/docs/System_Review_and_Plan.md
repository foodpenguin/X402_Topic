# 後端與合約：完整審查與實作計畫

> **文件狀態：審查與計畫已完成（2026-10-03，第二輪）**。約定範圍皆已分析，重要發現與功能缺口皆有對應任務，驗證限制列於 §15。§14.2 的 D1～D22 已於 2026-10-03 採納推薦選項，D10、D11 之後另有修訂，以 [AGENTS.md](../../AGENTS.md) 為準；各項的實作進度見 [TODO.md](../../TODO.md)。
>
> 本文件描述的是 2026-10-03 的程式；之後的修正與驗證見 [TODO.md](../../TODO.md) §13～§17。
>
> 本文件是審查與規劃成果，**不是**修復紀錄。文中所有新增檔案、函式、欄位、事件、端點與參數皆為**提案**，
> 目前不存在於程式中，除非明確寫「現有」。本文件撰寫期間沒有修改任何產品程式碼。

---

## 0. 文件狀態、追蹤清單與審查基準

### 0.1 本輪紀錄

| 項目 | 內容 |
|------|------|
| 第一輪（上一輪） | 2026-10-03，產出 CR 清單、F16~F20 稽核摘要與 P0 任務草案；因額度中斷 |
| 第二輪（本輪） | 2026-10-03，核實高風險發現、補完其餘章節 |
| 審查基準 | Git HEAD `a46261f`（分支 `FP`）；產品程式碼與上一輪相同（見 §0.3） |
| 適用規範 | repo 根目錄 `AGENTS.md`（唯一一份） |

### 0.2 追蹤清單

上一輪草稿末尾列出的 8 項未完成工作，與本輪任務要求的 12 項合併追蹤如下。

| # | 工作 | 狀態 | 位置 |
|---|------|------|------|
| 1 | 恢復工作狀態、確認程式是否變動 | 已完成 | §0.3 |
| 2 | 高風險發現核實（9 項指定項目）與完整發現清單 | 已完成 | §1.3、§6 |
| 3 | 核心問題回答與功能狀態矩陣 | 已完成 | §2、§3 |
| 4 | 完整支付流程追蹤 | 已完成 | §4.2 |
| 5 | 各類事實的權威來源 | 已完成 | §4.3 |
| 6 | 失敗、重試、冪等與補償對照表 | 已完成 | §4.4（另含 §4.1 API、§4.5 Indexer／workers、§4.6 維運） |
| 7 | 合約安全不變式、前提與反例 | 已完成 | §5.3（另含 §5.1 資金入口、§5.2 簽章） |
| 8 | 治理、升級授權、storage layout | 已完成 | §5.4（另含 §5.5 跨鏈） |
| 9 | F1~F15 重新核實 | 已完成 | §7 |
| 10 | F16~F20 修正草案完整審查 | 已完成 | §8 |
| 11 | 跨層一致性對照 | 已完成 | §9 |
| 12 | 全部任務 13 欄位規劃與相依關係 | 已完成（40 個任務） | §10 |
| 13 | 測試、遷移、部署切換、恢復、驗收計畫；後端與合約完成條件 | 已完成 | §11、§12 |
| 14 | 前端串接依賴（A/B/C） | 已完成 | §13 |
| 15 | 待決策事項與推薦 | 已完成 | §14 |
| 16 | 審查限制與未驗證假設 | 已完成 | §15 |
| 17 | PoC 與重現腳本原始碼保存 | 已完成 | 附錄 A、B |

**待驗證**（需真實環境，本輪無法執行）：Lua 腳本在真實 Redis 的行為；實際資料庫是否具備 `schema.prisma` 定義的外鍵（CR-LED-05 的前提）；`FOR UPDATE SKIP LOCKED` 在自動提交下的多實例行為（CR-WK-01）；後端與合約在 anvil 上的端到端互動；Base Sepolia 的重組與確定性；F16 的 gas 實測。詳見 §11.5、§15。

§14.2 的 22 項（D1～D22）已全部採納推薦選項，見 AGENTS.md。

### 0.3 審查基準與程式變動確認

| 檢查 | 結果 |
|------|------|
| `git log -1` | `a46261f 更新技術文件`，與上一輪相同 |
| `git status --short` | `M Backend/docs/X402_Interface_Design.md`；未追蹤 `AGENTS.md`、`Backend/docs/Defect_Fix_Plan.md`、`Backend/docs/System_Review_and_Plan.md`、`frontend/docs/INTEGRATION_PLAN.md` |
| `git diff --stat` | 只有 `X402_Interface_Design.md`（12 行新增、2 行刪除，屬上一階段的文件登記） |
| 結論 | `foundry/src`、`Backend/src`、`Backend/prisma`、`frontend` 的程式自上輪後**沒有變動**；上一輪引用的行號仍有效，本輪逐一重新開檔確認 |

以上未提交變更皆為使用者或先前階段的文件，本輪保留，除本文件外不修改。

### 0.4 閱讀方式與定義

**嚴重度**（描述「若發生會怎樣、多容易發生」，與何時實作無關）：

| 等級 | 定義 |
|------|------|
| P0 | 誠實營運下（含一般故障）即可造成重複扣款／入帳、他人資金受影響，或核心流程永久停擺 |
| P1 | 信任模型的核心缺口、Exit／爭議路徑不可靠、需特權角色或治理操作才觸發的資金風險，或串接必需的正確性 |
| P2 | 帳本或顯示漂移但不影響資金移動、可觀測性、效能、文件一致性 |
| P3 | 清理與小幅改善 |

**實作階段**（描述「何時做」，取決於相依與決策，與嚴重度無關）：見 §10.1。例如 F16 嚴重度高，但因需先決策且需合約重新部署，排在階段 3。

**證據狀態**：

| 狀態 | 意義 |
|------|------|
| 已重現（合約 PoC） | 以 forge 在真實合約程式碼上執行攻擊／故障情境，測試通過即代表缺陷行為成立 |
| 已重現（隔離） | 以真實後端程式碼執行，只把 Redis 與 Prisma 換成記憶體替身。替身刻意模擬 PostgreSQL 主鍵、唯一鍵、外鍵，以及 `luaScripts.js` 的腳本語意。**不代表真實 PG／Redis 整合已驗證** |
| 已重現（實際執行） | 直接執行 repo 中的腳本或函式，無替身 |
| 靜態確認 | 讀碼追蹤完整呼叫路徑，確認沒有其他層阻擋，但未執行 |
| 待驗證 | 推論成立但需真實環境或外部條件才能確認 |
| 已排除 | 經核實不成立 |

---

## 1. 驗證紀錄

### 1.1 上一輪結果（僅供對照，非本輪證據）

| 命令 | 上一輪結果 |
|------|-----------|
| `npm test`（Backend） | 67 通過 |
| `forge test`（foundry） | 130 通過 |
| `forge coverage --report summary --no-match-contract Invariant` | lines 74.32%、statements 69.88%、branches 42.68%、funcs 70.66%；Vault branches 32.50%、Solver 30.43% |
| 事件 ABI 比對腳本 | topic hash 全部一致；`Registry.ProviderSlashed.disputeId` indexed 旗標不一致 |

覆蓋率本輪未重跑，引用時一律標為上一輪數字。

### 1.2 本輪實際執行的檢查

| # | 命令或動作 | 位置 | 結果 | 性質 |
|---|-----------|------|------|------|
| V1 | `git log`、`git status --short`、`git diff --stat` | repo 根目錄 | 見 §0.3 | 狀態確認 |
| V2 | `npm test` | `Backend/` | EIP-712 向量 9、單元 28、流程 15、Indexer/Exit 15，共 **67 通過、0 失敗** | 全部使用記憶體替身；不涵蓋 Lua、SQL、真實 RPC |
| V3 | `forge test` | `foundry/` | 11 個 suite，**130 通過、0 失敗** | 合約單元、fuzz、invariant |
| V4 | `npm run build`（`NEXT_TELEMETRY_DISABLED=1`） | `frontend/` | **成功（exit 0）**，14 個靜態路由；輸出顯示 `Skipping linting` | 只證明可建置；前端串接尚未開始，不代表任何流程已驗證 |
| V5 | 合約 PoC：`forge test --match-contract PoC -vv`（隔離專案，見附錄 A） | session scratchpad 的 `poc/`，`src` 與 repo `foundry/src` 以 `diff -r` 確認完全相同，lib 指向 repo 的 `foundry/lib` | **18 個 PoC 全數通過**（即 18 個缺陷行為成立） | 已重現（合約 PoC） |
| V6 | 後端隔離重現腳本（見附錄 B） | session scratchpad，於 `Backend/` 下執行 `node <scratchpad>/repro-backend.js` | **13 個情境全部重現** | 已重現（隔離） |
| V7 | `node src/redis/recovery.js --dry-run` | `Backend/` | 載入即拋出 `PrismaClientInitializationError: PrismaClient needs to be constructed with a non-empty, valid PrismaClientOptions` | 已重現（實際執行） |
| V8 | `new PrismaClient()`（無 adapter） | `Backend/` node | 同 V7 錯誤；`@prisma/client` 版本 7.8.0 | 已重現（實際執行） |
| V9 | `forge inspect <Contract> storageLayout` × 7 | 隔離專案 | 見 §5.4 | 靜態檢查 |
| V10 | OpenAPI 路徑與 Express 路由比對 | `Backend/docs/Gateway_interface.yaml`、`Backend/src/api/routes/index.js` | YAML 共 32 條路徑、33 個操作；沒有實作的路徑 10 條（`/internal/webhook/*` 2、`/disputes*` 5、`/admin/solvers*` 3），`/x402/external-pay` 有路由但固定回傳 `FEATURE_DISABLED` | 靜態檢查 |

本輪**未執行**：真實 PostgreSQL／Redis 整合測試（Docker daemon 需提權無法連線；WSL Ubuntu 存在但未安裝 redis-server 與 psql，本輪不安裝系統套件）、`Backend/src/redis/test.js`（需真實 Redis）、anvil 端到端（anvil 可用，但 repo 沒有部署腳本）、測試網 RPC、`forge coverage`。影響與日後重現方式見 §11.4、§15。

### 1.3 指定高風險發現的核實結論

| 指定項目 | 對應 ID | 證據狀態 | 原級別 → 本輪級別 | 結論摘要 |
|----------|---------|----------|------------------|----------|
| Redis 入金與到期退款重複套用 | CR-LED-01 | 已重現（隔離） | P0 → **P0** | 入金 1,000,000 後 Redis 可用餘額變 2,000,000；到期後 locked 變 −300,000、可用多出 300,000。出金受鏈上餘額限制，不會直接從 Vault 多領；但使用者可用虛增額度簽發無資金支撐的憑證，供應商收不到款，且上鏈扣款失敗會卡死批次 |
| Redis 重建時未扣除已消費金額 | CR-LED-02 | 靜態確認＋重建腳本無法執行（已重現） | P0 → **P1** | 資料來源錯誤成立，但 `recovery.js` 目前載入即失敗（新發現 CR-OPS-02），觸發前提是 Redis 遺失**且**修好建構式後執行。單獨修好建構式會讓它升回 P0，因此 CR-OPS-02 不得獨立修復 |
| 憑證 ID 衝突與他人圈存被刪除 | CR-ISS-01 | 已重現（隔離） | P0 → **P0** | 攻擊者只需 1 單位餘額；受害者 lock key 被刪，供應商回報得到 `40901 Macaroon expired before settlement was applied`，受害者 locked 500,000 不會被釋放；攻擊者無損失 |
| 零金額回報造成結算批次持續失敗 | CR-SET-01 | 已重現（合約 PoC＋隔離） | P0 → **P0** | 後端接受 `actualAmount="0"`，組批產生 0 扣款與 0 入帳；Vault 對任一 0 值或任一餘額不足整批 revert |
| 上鏈結果不明時重新組批而重複扣款 | CR-SET-02 | 已重現（合約 PoC＋隔離） | P0 → **P0** | 交易已廣播但 `wait()` 失敗時批次標 FAILED、成員解除；Vault 只擋相同 root，同內容不同 root 會再扣一次 |
| 出金 reclaim 用錯 nonce 或把 RPC 錯誤視為未使用 | CR-WD-01 | 已重現（隔離＋本機 RPC 模擬） | P0 → **P0（附條件）** | 查詢的是帳戶最新 nonce；RPC 回錯時 `isNonceUsed` 回傳 `false`；回收 10 會在 Redis 入帳 20。成立條件是該筆 proof 已上鏈但 Indexer 尚未標記完成（Indexer 停擺時必然成立，見 CR-IDX-02）。影響修正為「熱帳本超額入帳」而非直接從 Vault 盜領 |
| 64-byte 簽名在後端與合約間的接受差異 | CR-SIG-01 | 已重現（合約 PoC＋隔離） | P0 → **P1** | 後端接受並原樣存入 64 bytes；ExitManager 挑戰與 Dispute 開啟對它 revert，同批其他合法挑戰一併失敗；展開成 65 bytes 後即成功。現行角色制結算下，poster 只要在挑戰期（至少 13 小時）內正常上鏈就會先扣款，因此只有 poster 停擺時才造成損失。**F16 實作前必須修**，否則逐筆驗簽會讓這類憑證永遠無法結算 |
| 單一失敗事件造成 Indexer 停滯 | CR-IDX-02 | 已重現（隔離） | P1 → **P0** | 未以使用者身分入金的帳戶（如 provider）執行 Exit，`ExitExecuted` 寫入觸發外鍵錯誤；三輪掃描水位都停在 100，後續區塊的 Deposit 永遠不入帳。觸發者是協議支援的正常操作 |
| ProviderSlashed 事件 ABI 不一致 | CR-IDX-01 | 已重現（實際執行解碼＋`processLog` 回傳 `unhandled`） | P1 → **P2** | 事件被靜默略過成立；但 `Registry.slash` 不改變 `isActive`，資金流程不依賴後端質押數字，影響限於服務發現顯示的質押額與稽核紀錄 |

另外本輪新發現 CR-DSP-02（P0）、CR-LED-07（P1）、CR-WD-04（P1）、CR-OPS-02（P1）、CR-TST-01（P1）、CR-REG-03（P2）、CR-SET-05（P3），以及 7 項已排除的疑點，見 §6。

---

## 2. 核心問題回答

### Q1：核心流程能否完成？

**程式路徑大致存在，但目前不能宣稱可完成。** 理由分三層：

1. **從未在真實環境端到端執行過。** `foundry/script/` 是空的，沒有部署與角色設定腳本；後端 67 項測試全部使用記憶體替身；
   Lua 腳本與 SQL 從未對真實 Redis／PostgreSQL 執行。歷史文件中的「197 項通過」是單元與替身測試的總和，不是整合證據。
2. **流程中有會直接出錯的步驟**（以替身或合約 PoC 重現）：

   | 流程 | 可否走完 | 阻擋點 |
   |------|---------|--------|
   | 入金 → 熱帳本 | 可走完但數字錯 | Redis 入帳兩次（CR-LED-01） |
   | 圈存與簽發 | 可走完 | 他人可刪除你的圈存（CR-ISS-01）；接受 64-byte 簽名（CR-SIG-01） |
   | 供應商驗證憑證 | 部分 | `/auth/macaroon` 簽出的 HMAC Macaroon 無法被供應商驗證：本地驗證需要 root key，Gateway 也沒有驗證端點（`core/macaroon.js` 的 `verify` 在 `src/` 內沒有呼叫者）（F17）。x402 路徑可經 `/x402/verify`、`/x402/settle` 間接驗證，但 verify 不比對收款方與金額（CR-API-01），settle 需要標準 payload 沒有的 `macaroonUuid` |
   | 用量回報 | 可走完 | 0 元回報被接受（CR-SET-01 的起點） |
   | 過期退款 | 可走完但數字錯 | 釋放兩次（CR-LED-01） |
   | 結算上鏈 | 條件式 | 任一 0 元或餘額不足項目使批次永久失敗（CR-SET-01）；結果不明時重複扣款（CR-SET-02） |
   | 供應商／使用者出金 | 可走完 | 上鏈額度受結算上鏈進度限制；回收邏輯有重複入帳（CR-WD-01） |
   | Exit | 合約可走完 | 後端 Indexer 處理 `ExitExecuted` 可能永久停擺（CR-IDX-02）；挑戰服務只看 LOCKED（CR-WK-02） |
   | 爭議 | 合約可走完 | 沒有 API；後端把爭議中的憑證移出結算與到期流程（CR-DSP-02）；賠付可能 revert 卡死（CR-VLT-02） |

3. **故障恢復不可用**：Redis 重建腳本載入即失敗（CR-OPS-02）；Indexer 沒有重組處理（CR-IDX-03）。

### Q2：哪些行為錯誤，或信任假設不合理？

**錯誤行為**（誠實營運下即會發生，P0）：CR-LED-01、CR-ISS-01、CR-SET-01、CR-SET-02、CR-WD-01、CR-IDX-02、CR-DSP-02。

**不合理或未揭露的信任假設**（P1，需特權角色或治理操作）：

| 角色 | 實際能力 | 文件宣稱 | 證據 |
|------|---------|---------|------|
| `ROLE_SETTLEMENT`（settlementPoster 金鑰） | 扣任意使用者任意金額，入帳給任意地址，再經 Exit 領出 | `signer/index.js:8` 稱「無法偽造金額，最多 DoS 入帳」 | F16，合約 PoC `test_F16_*` |
| owner | 即時更換任何角色合約為 EOA → `creditUser` 無背書入帳 → Exit 領走全部 USDC；即時升級；即時換出金簽署者 | 測試網暫緩 timelock（使用者決策） | CR-VLT-03 PoC |
| paymaster（owner 即時設定） | 對任意使用者扣任意金額入國庫 | 「ERC-4337 Gas 代付」 | CR-PGW-01 PoC |
| owner 作為仲裁者 | 唯一裁決者、無期限；可把「駁回」裁決附帶退款 | — | CR-DSP-01 PoC |
| 報銷見證者 | 不需證明 USDC 已到帳即可增加 solver 流動性 | 「有界風險」 | CR-XC-02 |
| Gateway 附署金鑰 | 可為任意使用者簽發的圈存附署；與使用者簽名合用即構成挑戰與爭議證據 | 正確揭露 | — |
| Gateway 出金簽署金鑰 | 熱帳本決定可領金額；受鏈上每帳戶餘額限制 | 正確揭露（§12.1） | — |

另外，使用者可以不經 Gateway 配合就對供應商開爭議並在證據期後由任何人觸發全額退款，退款上限是 `maxCap` 而不是實付額（F20，合約 PoC 重現）。
這是免審核前提下對供應商最直接的風險。

### Q3：哪些功能只有文件或只完成一部分？

| 類別 | 項目 |
|------|------|
| 只有規格 | 爭議 API（YAML 5 條路徑）、`/internal/webhook/*`、`/admin/solvers*`、`/exit/*` API、WebSocket（設計文件 §7）、供應商本地驗證憑證（設計文件 §6.1）、`/meta`（前端計畫 B2 提案） |
| 部分實作 | 跨鏈 Solver（合約有，後端未處理 `SolverFunded`）、Gas 代付（合約有，後端無，且缺授權）、對帳（只偵測，且資料來源錯）、Redis 災難重建（程式存在但無法執行）、Exit 挑戰（只涵蓋 LOCKED）、x402 facade（verify 不比對 requirements） |
| 未實作 | 部署腳本、Prisma baseline migration、Indexer 重組處理、治理 timelock（測試網刻意延後）、KMS 簽署、多 RPC 備援 |

完整分類見 §3。

### Q4：前端串接前必須先修什麼？

前端本階段（A）只做既有頁面的讀取顯示與錢包連線（見 `frontend/docs/INTEGRATION_PLAN.md`）。依「畫面上的數字必須是真的」這個完成條件：

| 必須先完成 | 理由 | 任務 |
|-----------|------|------|
| CORS、`/meta`、port、部署腳本（前端計畫 B1~B4） | 沒有它們前端無法連線、無法驗證網路、無法建立測試環境 | TASK-BE-09、TASK-SC-09、TASK-OPS-02 |
| Redis 入金不得重複入帳 | A4 使用者 dashboard 會直接顯示錯誤的可用餘額 | TASK-BE-01 |
| Indexer 不得因單一事件停擺；起始區塊必須設定 | A4/A5/A7 依賴 Indexer 同步；停擺會讓畫面永遠停在舊值 | TASK-IX-02、TASK-IX-05 |
| 罰沒事件正確解碼 | A5 Provider 清單顯示質押額 | TASK-IX-01 |

其餘 P0（結算、出金回收、爭議狀態）不影響 A 的唯讀畫面，但影響 C 階段（入金、出金、Exit、爭議操作 UI）。C 階段開始前須完成 §10 的階段 1 與階段 2。

### Q5：即使沒有前端，後端與合約仍必須具備哪些能力？

1. **資金正確性**：熱帳本每筆變動恰好套用一次；結算上鏈冪等且不會被單筆毒化；出金回收以該筆 nonce 判斷；爭議不改變結算資格。
2. **可恢復性**：Redis 可由權威來源重建；Indexer 能從故障與重組中恢復；Outbox 可安全重放。
3. **降低信任的路徑真的可用**：Exit 挑戰涵蓋所有未結清義務；爭議賠付不會卡死；結算扣款綁定使用者授權（F16）；爭議金額綁定實付額（F20）。
4. **可部署與可驗證**：部署腳本、角色設定、DB migration、真實整合測試、監控告警。

這些都獨立於前端，見 §12.5 的後端與合約完成條件。

### Q6：修正對既有資料、憑證、交易與資金的影響

| 修正 | 影響的既有狀態 | 處理方式摘要 |
|------|---------------|-------------|
| 熱帳本冪等化、PG 權威化（TASK-BE-01/02） | 既有 Redis 餘額已含重複入帳；PG 的 `User.availableBalance` 未反映消費 | 停寫 → 以鏈上餘額＋PG 憑證狀態重算 → 比對差異報告 → 人工確認後覆寫，見 §12.2 |
| 憑證 UUID 綁定（TASK-BE-03） | 進行中的 LOCKED 憑證（TTL 最長 1 小時） | 新規則只套用於新簽發；舊憑證自然到期 |
| 結算組批修正（TASK-BE-04） | 已 FAILED 的批次、可能已重複上鏈的批次 | 以 `SettlementPosted` 事件與鏈上 `isBatchPosted` 對帳，列出重複扣款明細 |
| 出金 nonce 欄位（TASK-BE-05） | PENDING 出金列沒有 nonce | 從同一交易寫入的 `WITHDRAW_SIGNED` Outbox 事件回填，無法對應者停用自動回收、人工處理 |
| 簽名正規化（TASK-BE-06） | 已存的 64-byte `userLockSignature` | 原地展開為 65 bytes（無損轉換） |
| 爭議狀態分離（TASK-BE-07） | 狀態為 DISPUTED 的憑證 | 依鏈上爭議結果與是否已上鏈，還原為 SETTLED（待上鏈）或 EXPIRED（已退款）並補做上鏈 |
| F16~F20 合約變更（TASK-SC-01~05） | 鏈上餘額、已結算未上鏈項目、進行中 Exit 與爭議 | 升級前排空：停簽發 → 等 TTL＋寬限 → 舊流程上鏈 → 等進行中爭議結案；或重新部署並讓使用者 Exit。取捨見 §12.3 與 D21 |

---

## 3. 功能狀態矩陣

分類採六種：**已實作且驗證**、**已實作但未驗證**、**部分實作**、**只有規格**、**未實作**、**刻意不支援**。
「驗證」指有測試或 PoC 斷言其正確行為；以替身驅動的後端測試只算單元層驗證，表中另註。一列跨多層時取最弱的一層作為整體分類。

| # | 能力 | 合約層 | 後端層 | 整體分類 | 主要缺口 |
|---|------|--------|--------|---------|---------|
| 1 | USDC 入金與入帳 | 已實作且驗證（`Vault.t.sol`） | 部分實作（Indexer 入帳兩次） | 部分實作 | CR-LED-01、CR-IDX-02、CR-IDX-07 |
| 2 | 非 USDC 代幣入金 | 部分實作（`depositToken` 記入同一 USDC 餘額） | 不處理代幣種類 | 部分實作（建議改為刻意不支援） | CR-VLT-01、D9 |
| 3 | 供應商註冊、更新、解質押 | 已實作且驗證 | 已實作但未驗證（Indexer handler，替身測試） | 已實作但未驗證 | CR-REG-02、CR-REG-03、CR-IDX-06 |
| 4 | 服務發現（`/providers`） | — | 已實作但未驗證 | 已實作但未驗證 | 罰沒後質押額不更新（CR-IDX-01）；`tags` 與 OpenAPI 未抓取（前端 B6，選配） |
| 5 | 憑證 prepare／issue（圈存＋附署） | — | 部分實作（替身測試通過） | 部分實作 | CR-ISS-01、CR-ISS-02、CR-SIG-01 |
| 6 | 供應商驗證憑證 | — | HMAC 路徑未實作；x402 路徑部分實作 | 只有規格（本地驗證）／部分實作（x402） | F17、CR-API-01 |
| 7 | 用量回報（單筆、批次） | — | 已實作但未驗證 | 部分實作 | 0 元回報（CR-SET-01）；批次簽名未驗（CR-SET-05 附註）；未檢查到期時間（CR-SET-05） |
| 8 | 過期退款 | — | 部分實作 | 部分實作 | CR-LED-01 |
| 9 | 結算上鏈 | 已實作且驗證（角色制） | 部分實作 | 部分實作 | F16、CR-SET-01、CR-SET-02、CR-SET-03 |
| 10 | 供應商出金 | 已實作且驗證 | 已實作但未驗證 | 已實作但未驗證 | 凍結語意為全部（F18-3） |
| 11 | 使用者出金 | 已實作且驗證 | 已實作但未驗證 | 已實作但未驗證 | CR-WD-03 |
| 12 | 出金 proof 逾期回收 | — | 部分實作 | 部分實作 | CR-WD-01、CR-WD-02 |
| 13 | Exit 發起／挑戰／領取 | 已實作且驗證（`ExitManager.t.sol`），但有 CR-SIG-01、CR-VLT-04 | Indexer 處理部分實作 | 部分實作 | CR-IDX-02、CR-LED-05 |
| 14 | Exit 挑戰服務 | — | 部分實作（替身測試） | 部分實作 | CR-WK-02、CR-SIG-01 |
| 15 | Exit API（`/exit/*`） | — | 只有規格（設計文件 §14.4） | 只有規格 | — |
| 16 | 爭議（鏈上） | 部分實作 | — | 部分實作 | F18、F20、CR-VLT-02、CR-DSP-01 |
| 17 | 爭議 API | — | 只有規格（YAML 5 條路徑） | 只有規格 | — |
| 18 | 爭議同步（Indexer） | — | 部分實作 | 部分實作 | CR-DSP-02、CR-IDX-05、CR-LED-06 |
| 19 | Gas 代付（PaymentGateway） | 部分實作（無使用者授權與上限） | 未實作 | 部分實作 | CR-PGW-01、CR-IDX-04 |
| 20 | 跨鏈入金（CCTP Solver） | 部分實作（無到帳驗證） | 未實作（`SolverFunded` 未處理） | 部分實作 | CR-XC-01~03 |
| 21 | Indexer 同步 | — | 部分實作 | 部分實作 | CR-IDX-01~07 |
| 22 | Outbox | — | 部分實作 | 部分實作 | CR-WK-01、CR-LED-01 |
| 23 | 對帳（reconciliation） | — | 部分實作（只偵測，資料來源錯） | 部分實作 | CR-LED-02 |
| 24 | Redis 災難重建 | — | 部分實作（載入即失敗） | 部分實作 | CR-OPS-02、CR-LED-02 |
| 25 | 結算批次公開查詢 API | — | 已實作但未驗證 | 已實作但未驗證 | — |
| 26 | x402 `/supported` | — | 已實作但未驗證 | 已實作但未驗證 | 預設 chainId 與前端決策的 Base Sepolia 不同（TASK-OPS-02） |
| 27 | 健康檢查、`/admin/metrics` | — | 已實作但未驗證 | 已實作但未驗證 | 無 chainId 與 Indexer 進度（前端 B2） |
| 28 | `/meta`、CORS | — | 未實作 | 未實作 | 前端 B1、B2 |
| 29 | 部署腳本與角色設定 | 未實作 | — | 未實作 | CR-GOV-01、前端 B4 |
| 30 | DB migration | — | 部分實作（無 baseline） | 部分實作 | CR-OPS-01 |
| 31 | Indexer 重組處理 | — | 未實作 | 未實作 | CR-IDX-03 |
| 32 | 治理 timelock | 未實作 | — | 未實作（測試網刻意延後，使用者決策） | F4、CR-VLT-03 |
| 33 | KMS／獨立簽署服務 | — | 未實作 | 未實作（主網門檻） | CR-SIG-03 |
| 34 | ERC-1271 智慧錢包 | 未實作 | 未實作 | 未實作（D12：本階段只支援 EOA） | CR-SIG-02、D12 |
| 35 | WebSocket 推播 | — | 只有規格 | 只有規格（前端計畫判定本階段不需要） | — |
| 36 | x402 `exact` scheme 付款（`external-pay`） | 已移除 | 固定回傳 501 | 刻意不支援 | F6 |
| 37 | 資料傳輸代理、E2EE、內容處理 | — | — | 刻意不支援（產品範圍外） | `AGENTS.md` 產品範圍 |
| 38 | Macaroon 委派（attenuation） | — | 未實作 | 刻意不支援（F17 改採 ECDSA 憑證） | F17 |

---

## 4. 後端審查

### 4.1 API 與認證

所有路由掛在 `/v1`（`src/api/server.js:27`）。JSON 上限 512 KB；有 requestId 與統一錯誤處理；**沒有 CORS、沒有設定 `trust proxy`**。
限流以 Redis 計數（`src/redis/services/rateLimiter.js`），鍵依序取 `req.params.address`、`req.body.userAddress`、`req.body.lockAuthorization.user`，都沒有時退回 IP；未列在 `DEFAULT_LIMITS` 的路由使用 30 次／60 秒。

| 端點 | 認證方式 | 限流鍵 | 審查結果 |
|------|---------|--------|---------|
| `POST /auth/macaroon/prepare` | 無（無狀態，只回傳待簽資料） | body `userAddress` | 產生的 UUID 沒有被伺服器記住，`issue` 無法確認 UUID 出自 prepare（CR-ISS-01） |
| `POST /auth/macaroon` | 使用者 EIP-712 `LockAuthorization` 簽名 | `lockAuthorization.user` | 接受 64-byte 簽名（CR-SIG-01）；UUID 由請求提供（CR-ISS-01）；`auth.nonce` 不檢查（F16 需改為遞增配發） |
| `POST /provider/report` | 供應商 EIP-712 `UsageReport` 簽名 | IP（body 沒有地址欄位） | 接受 0 元（CR-SET-01）；不檢查是否已過 `expiresAt`（CR-SET-05）；同一 NAT 後的供應商共用額度（CR-API-02） |
| `POST /provider/report/batch` | 逐筆 `UsageReport` 簽名；`batchSignature` 未驗證 | IP | 最多 50 筆，逐筆呼叫單筆邏輯；批次簽名欄位形同虛設（CR-SET-05） |
| `GET /user/:address/balance` | 無 | 地址 | 回傳 Redis 熱帳本（受 CR-LED-01 影響） |
| `POST /user/:address/withdraw` | `WithdrawRequest(account, amount, timestamp)`，±300 秒 | 地址 | 無請求 nonce，可在窗口內重放（CR-WD-03）；PG 提交後失敗會重複入帳（CR-WD-04） |
| `GET /user/:address/transactions` | 無 | 地址 | — |
| `GET /user/:address/macaroons` | 無 | 地址 | 公開他人憑證 UUID，為 CR-ISS-01 提供目標 |
| `GET /user/:address/macaroons/:id/authorization` | `AuthQuery` 簽名 | 地址 | 正確：只有本人能取回證據鏈 |
| `POST /provider/:address/withdraw` | `WithdrawRequest` | 地址 | 有任何進行中爭議即全額拒絕（F18-3）；凍結檢查回查 PG（12.3 修復，正確） |
| `GET /provider/:address/balance` | 無 | 地址 | — |
| `GET /providers`、`/providers/:address`、`/providers/:address/openapi` | 無 | IP 或地址 | 質押額受 CR-IDX-01 影響；`openapiSpec` 從未抓取 |
| `GET /x402/supported` | 無 | IP | 預設網路為 Sepolia（`CHAIN_ID` 11155111） |
| `POST /x402/verify` | 無（驗 payload 簽名） | IP（地址藏在 `paymentPayload.payload.authorization.user`，取不到） | 以付款方自帶的 `accepted` 優先於伺服器的 `paymentRequirements`；不比對 `payTo`、金額、資產、逾時；只檢查 Redis 可用餘額 ≥ maxCap（CR-API-01） |
| `POST /x402/settle` | 同上 | IP | 讀取標準 payload 沒有的 `p.macaroonUuid`（CR-API-01） |
| `GET /settlement/batches`、`/:batchRoot` | 無 | IP | 公開審計，正確 |
| `GET /health` | 無 | — | 不含 chainId 與 Indexer 進度（前端 B2） |
| `GET /admin/metrics` | `X-Admin-Api-Key`（字串相等比較） | — | 非常數時間比較，風險低；建議改 `crypto.timingSafeEqual`（P3，併入 TASK-BE-10） |
| `POST /x402/external-pay` | — | — | 固定回傳 `FEATURE_DISABLED`（F6，刻意不支援） |

**讀取端點的隱私模型**：讀取端點沒有認證。前端計畫 §5.2 建議把此視為設計並寫入文件，本文件同意；
CR-ISS-01 的修法不依賴隱藏 UUID（見 TASK-BE-03），因此不需要為了安全而加認證（D18）。

### 4.2 支付流程逐步追蹤

| # | 步驟 | 執行者 | 輸入證據 | 狀態變化 | 成功條件 | 冪等機制 | 完成訊號 | 問題 |
|---|------|--------|---------|---------|---------|---------|---------|------|
| 0 | 入金 | 使用者（鏈上） | USDC `approve` + `Vault.deposit` | 鏈上 `_userBalances += amount`；Indexer：PG `User.depositedTotal/availableBalance += amount`、`OnChainTransaction(DEPOSIT)`、Outbox `BALANCE_CREDITED`、Redis `available += amount` | 交易確認且過確認數 | Redis SETNX（24h）＋PG `(chainId, txHash, logIndex)` 唯一 | `/user/:addr/balance` 反映新額 | Redis 入帳兩次（CR-LED-01）；Indexer 停擺時不入帳（CR-IDX-02） |
| 1 | prepare | 使用者／Agent → Gateway | 地址、上限、TTL | 無（UUID 隨機、`macaroonId = keccak(utf8(uuid))`、`nonce = macaroonId mod 2^64`） | TTL 在範圍內、供應商活躍 | 無 | 回傳 typedData | UUID 未綁定（CR-ISS-01） |
| 2 | 使用者簽署 | 使用者錢包 | EIP-712 `LockAuthorization`，domain `X402/1/chainId/Vault` | 無 | — | — | 簽名 | 64-byte 形式會被後續接受（CR-SIG-01） |
| 3 | 簽發與圈存 | Gateway API | `lockAuthorization`、`userSignature`、`macaroonUuid` | Redis：`available → locked`（Lua）、圈存 hash＋TTL；附署簽名；PG 交易：`User` upsert、`MacaroonTicket(LOCKED)` 含兩份簽名與 `lockNonce`、Outbox `MACAROON_ISSUED`、稽核；產生 HMAC Macaroon | 簽名正確、可用餘額足夠 | PG 主鍵 `macaroonId` | 回傳 Macaroon 與證據鏈 | 失敗補償會刪除同 UUID 的他人圈存（CR-ISS-01）；Redis 先寫、PG 後寫，崩潰時滯留（CR-ISS-02） |
| 4 | 供應商驗證 | 供應商 | HMAC Macaroon（或 x402 PaymentPayload） | 無 | HMAC：無法驗證；x402：`/x402/verify` 回 `isValid` | — | — | F17、CR-API-01 |
| 5 | 提供服務 | 供應商 | — | 協議不介入 | — | — | — | 刻意不在協議範圍 |
| 6 | 用量回報與鏈下結算 | 供應商 → Gateway | `UsageReport(macaroonId, actualAmount, reportedAt)` 供應商簽名 | PG 交易：`LOCKED → SETTLED`（actual、refund、settledAt）、`Provider.pendingBalance/totalEarned += actual`、Outbox `MACAROON_SETTLED`；Redis Lua：刪圈存 hash、`locked −= maxCap`、`available += refund`、`provider pending += actual` | 簽名者為憑證上的供應商、`actual ≤ maxCap`、PG 仍為 LOCKED | PG 樂觀鎖（`status = LOCKED`）＋Redis `idempotent:settle`（7 天） | 回傳 `settledAmount` | 0 元（CR-SET-01）；到期競態（CR-LED-07）；PG 未保存 `reportedAt` 與供應商簽名（F16 遷移障礙，§8.1） |
| 7 | 未使用額度退回 | expiryCron（60 秒） | PG `LOCKED` 且 `expiresAt < now` | PG `LOCKED → EXPIRED` ＋ Outbox `MACAROON_EXPIRED`；Redis 釋放並刪 hash（直接一次、Outbox 再一次） | — | PG 樂觀鎖 | — | 釋放兩次（CR-LED-01） |
| 8 | 結算上鏈 | settlementPoster（每小時） | PG `SETTLED` 且未歸批，最多 500 筆 | PG `SettlementBatch(PENDING)`、成員歸批；鏈上 `postSettlementBatch`：使用者扣款、供應商入帳、國庫手續費、`_postedBatches[root]`；PG `POSTED` | 交易成功 | 鏈上 `batchRoot` 唯一；PG 批次狀態 | Indexer 收到 `SettlementPosted` | CR-SET-01、CR-SET-02、CR-SET-03；角色可任意扣款（F16） |
| 9 | 出金申請 | 帳戶持有人 → Gateway | `WithdrawRequest` 簽名 | 檢查：熱帳本 ≥ 金額、鏈上餘額 ≥ 金額（RPC 不可用則拒絕）、供應商無爭議；Redis nonce 計數＋鏈上確認未用；Redis 扣款；PG：`OnChainTransaction(PENDING)`（**無 nonce 欄位**）、帳戶 nonce 與 PG 餘額扣減、Outbox `WITHDRAW_SIGNED`；簽 `WithdrawProof`（期限 1 小時）、寫稽核 | 全部成功 | 每帳戶分散式鎖；鏈上 nonce | 回傳 proof | CR-WD-03、CR-WD-04 |
| 10 | 上鏈出金 | 帳戶持有人（鏈上） | `WithdrawProof` | 鏈上 nonce 標記、每日限額、餘額扣減、USDC 轉出；Indexer：以「類型＋帳戶＋金額＋最舊」配對 PENDING → SUCCESS | 交易確認 | 鏈上 nonce | `UserWithdrawn`／`ProviderWithdrawn` 同步 | 配對未用 nonce（CR-WD-02） |
| 11 | 逾期回收 | reclaimCron | PENDING 且建立超過 1 小時 5 分 | 查鏈上 nonce（用的是帳戶最新 nonce）→ 未用則 PG `FAILED`、餘額加回、Outbox `BALANCE_CREDITED`、Redis 加回 | — | PG 樂觀鎖 | — | CR-WD-01、CR-LED-01、CR-LED-03 |

### 4.3 各類事實的權威來源

| 事實 | 現況權威 | 其他副本 | 問題 | 提案權威（TASK） |
|------|---------|---------|------|-----------------|
| 鏈上資產：Vault 帳戶餘額、國庫 | 鏈上 `Vault` | Redis 熱帳本（available＋locked、provider pending）；PG `User.depositedTotal/withdrawnTotal` | 沒有任何元件比對 Redis 與鏈上；對帳只比 Redis 與 PG（`reconciliation.js`） | 鏈上；新增三方對帳（TASK-BE-12） |
| 鏈上資產：Registry 質押 | 鏈上 `Registry` | PG `Provider.stakeAmount`、Redis 活躍集合分數 | 罰沒事件未同步（CR-IDX-01）；罰沒款無出口（CR-REG-01） | 鏈上 |
| 鏈下圈存（LOCKED） | **Redis**（設計文件 §12.2 明定圈存期間 Redis 為即時權威） | PG `MacaroonTicket(LOCKED)` 與兩份簽名 | Redis 先寫且非冪等；重建資料來源錯誤（CR-LED-02）；重建腳本不能執行（CR-OPS-02） | **PG**：憑證狀態＋帳本分錄為權威，Redis 為投影（TASK-BE-02，D8） |
| 圈存的證據鏈 | PG（`userLockSignature`、`gatewayAttestation`、`lockNonce`） | 使用者端保存的回應 | 64-byte 原樣保存（CR-SIG-01） | PG，入口正規化（TASK-BE-06） |
| 已結算未上鏈義務 | PG `MacaroonTicket(SETTLED, settlementBatchId = null)` | Redis 已套用（使用者扣款、供應商 pending） | 爭議會把它改成 DISPUTED 而永遠不上鏈（CR-DSP-02）；Exit 挑戰不涵蓋（CR-WK-02、F19） | PG；F16 後改為鏈上逐筆紀錄（TASK-SC-01） |
| 已上鏈結算 | 鏈上 `_postedBatches[root]`、`SettlementPosted` | PG `SettlementBatch(POSTED)` | 批次與憑證的對應只存在 PG；FAILED 後成員解除，鏈上無法回推（CR-SET-02） | 鏈上逐筆（F16）；過渡期 PG 保留 txHash 與成員 |
| 待出金 | PG `OnChainTransaction(PENDING)`（無 nonce） | Redis 已扣；鏈上 nonce 位元 | 回收無法查到正確 nonce（CR-WD-01） | PG 加 nonce 與 deadline，鏈上 `isNonceUsed` 為最終判定（TASK-BE-05） |
| 出金 nonce 配發 | Redis `INCR`＋鏈上確認未用 | PG 最後一次 nonce | Redis 遺失後由 PG 重建（step 5） | PG 交易內配發（TASK-BE-05） |
| 爭議 | 鏈上 `Dispute` | PG `Dispute`（`evidenceDeadline` 以 now+48h 近似）、Redis 凍結集合 | 證據期限不準（CR-IDX-05）；PG 憑證狀態被改寫（CR-DSP-02） | 鏈上；PG 以鏈上欄位為準（TASK-IX-04、TASK-BE-07） |
| Exit | 鏈上 `ExitManager` | 無（Indexer 只寫 log） | 挑戰服務無法得知所有進行中的 Exit（CR-WK-02） | 鏈上；PG 新增 `ExitRequest` 鏡像（TASK-BE-11） |
| 供應商註冊資料 | 鏈上 `Registry` | PG `Provider`、Redis metadata 與活躍集合 | 冷卻期可重新啟用（CR-REG-03、CR-IDX-06） | 鏈上 |
| 國庫收入 | 鏈上 `_treasuryBalance` | PG `TreasuryLedger` | 罰沒被記為國庫收入但款項留在 Registry（CR-REG-01） | 鏈上 |
| 快取（限流、metadata、活躍集合、冪等鍵、Indexer 去重鍵） | Redis | — | Indexer 去重鍵只有 24 小時，超過後重掃會以失敗告終（CR-IDX-02） | Indexer 去重改存 PG（TASK-IX-02） |

### 4.4 失敗、重試、冪等與補償對照表

格式：**失敗前狀態 → 已成功寫入部分 → 剩餘義務 → 重試或補償 → 最終收斂狀態**。「現況」欄標示目前程式是否收斂到正確狀態。

| # | 情境 | 失敗前狀態 | 已成功寫入 | 剩餘義務 | 重試或補償（現況） | 最終狀態（現況） | 現況 | 提案收斂方式 |
|---|------|-----------|-----------|---------|------------------|----------------|------|-------------|
| A1 | 簽發：附署或 PG 交易失敗 | 可用 X | Redis 圈存、hash | 釋放圈存 | `_compensateIssuance` 釋放並 `DEL` hash | 可用 X | 正確（UUID 未衝突時） | 補償只刪自己建立的 hash（TASK-BE-03） |
| A2 | 簽發：UUID 與既有憑證相同 | 受害者圈存中 | 攻擊者圈存、**覆寫受害者 hash** | 釋放攻擊者圈存 | 釋放攻擊者並**刪除受害者 hash** | 受害者無法結算、locked 滯留 | 錯誤（CR-ISS-01） | 先檢查 PG 主鍵；hash 以 NX 建立 |
| A3 | 簽發：行程在 Redis 圈存後、PG 前崩潰 | 可用 X | Redis 圈存 | 釋放圈存 | 無（PG 沒有紀錄，expiryCron 看不到） | locked 永久滯留 | 錯誤（CR-ISS-02） | PG 先寫 `PENDING` 圈存紀錄再寫 Redis；啟動時清理孤兒（TASK-BE-02） |
| A4 | 簽發：PG 已提交，之後產生 HMAC 失敗 | 可用 X | Redis 圈存、PG LOCKED | 交付憑證或撤銷 | 補償釋放 Redis，但 PG 仍 LOCKED，到期時 expiryCron 再釋放 | 多釋放 maxCap | 錯誤（低機率，併入 CR-ISS-02） | 補償僅限 PG 提交前；提交後改為回傳錯誤並保留憑證 |
| B1 | 回報：PG 已 SETTLED，Redis 分帳失敗 | 圈存中 | PG SETTLED＋Outbox | Redis 分帳 | Outbox 重放 Lua settle（有冪等鍵） | 正確 | 正確 | 維持 |
| B2 | 回報：Redis hash 已依 TTL 消失、PG 仍 LOCKED | 圈存中 | PG SETTLED、供應商 PG pending | 決定成立或退回 | 改回 EXPIRED，供應商扣回 0，Redis 不釋放 | locked 滯留、供應商未收款、PG pending 多記 | 錯誤（CR-LED-07、CR-LED-04） | 回報截止於 `expiresAt`；hash TTL 加寬限；到期由 PG 驅動且冪等 |
| C1 | 到期：直接釋放成功後 Outbox 重放 | 圈存中 | PG EXPIRED、Redis 已釋放 | 無 | Outbox 再釋放一次 | 可用多 maxCap、locked 為負 | 錯誤（CR-LED-01） | 只經 Outbox、以 macaroonId 冪等（TASK-BE-01） |
| D1 | 出金：Redis 扣款後 PG 失敗 | 可用 X | Redis 扣款 | 退回 | `_compensateWithdraw` 加回 | 可用 X | 正確 | 維持 |
| D2 | 出金：PG 已提交、簽名或稽核寫入失敗 | 可用 X | Redis 扣款、PG PENDING | 交付 proof 或作廢 | 立即加回 Redis；1 小時後 reclaim 再加回（直接＋Outbox） | 可用 X＋2×金額 | 錯誤（CR-WD-04） | PG 提交後不做 Redis 補償，交由 reclaim 單一路徑；或先簽名後提交 |
| D3 | 出金：proof 未使用 | PENDING | — | 退回 | reclaim 查**最新** nonce | 最新 nonce 已用則永不退回（使用者熱帳本少）；未用則退回 | 部分錯誤（CR-WD-01） | 以該筆 nonce 與 deadline 判定 |
| D4 | 出金：proof 已上鏈、Indexer 落後或停擺、RPC 回錯 | PENDING | 鏈上已出金 | 標記完成 | reclaim 視為未用並退回（兩次） | 熱帳本多 2×金額 | 錯誤（CR-WD-01） | RPC 錯誤回傳未知、不動作 |
| D5 | 出金：兩筆同額，晚的先上鏈 | 兩筆 PENDING | 鏈上用掉較晚的 nonce | 標記正確列 | Indexer 標記較早那列 | 早列被誤標 SUCCESS，晚列 PENDING 但最新 nonce 已用 → 永不回收 | 錯誤（CR-WD-02） | 以事件中的 nonce 配對 |
| E1 | 上鏈：建立 PENDING 批次後、送出前崩潰 | SETTLED | PG 批次 PENDING、成員歸批 | 上鏈 | `reconcilePendingBatches` 只在已上鏈時補記 | 永遠 PENDING | 錯誤（CR-SET-03） | 未上鏈且無 txHash 的 PENDING 重新送出同 root |
| E2 | 上鏈：預估或執行 revert（0 元、餘額不足） | SETTLED | PG 批次 | 上鏈 | 標 FAILED、解除成員 → 下一輪重選同一批 | 永久失敗 | 錯誤（CR-SET-01） | 0 元不進批；送出前逐戶模擬並隔離 |
| E3 | 上鏈：已廣播、`wait()` 失敗或收據後 PG 失敗 | SETTLED | **鏈上已扣款** | 標記完成 | 標 FAILED、解除成員 → 新 root 再上鏈 | 重複扣款 | 錯誤（CR-SET-02） | 送出前寫 txHash／nonce；結果不明時只查鏈上，不重組 |
| F1 | Indexer：handler 暫時性失敗 | 水位 N | 部分寫入已回滾 | 重試 | 刪去重鍵、不推進水位 | 下一輪重試成功 | 正確 | 維持 |
| F2 | Indexer：handler 永久性失敗 | 水位 N | — | 處理或隔離 | 不推進水位、無上限重試 | 該合約索引永久停止 | 錯誤（CR-IDX-02） | 死信表＋告警，水位前進 |
| F3 | Indexer：處理完成、推進水位前崩潰，24 小時後才重啟或重設水位 | 水位 N | 事件已套用 | 無 | 重掃；去重鍵已過期；入金因唯一鍵衝突而失敗 | 停擺（F2） | 錯誤（CR-IDX-02） | PG 事件處理表，重複視為成功 |
| F4 | Indexer：入金 PG 已提交、Redis 寫入失敗 | — | PG＋Outbox | Redis 入帳 | Outbox 重放 | 正確（但正常路徑也會重放 → CR-LED-01） | 部分錯誤 | 只經 Outbox |
| G1 | Outbox：副作用完成、標記前崩潰或多實例並行 | 未處理 | 副作用已發生 | 標記 | 重放副作用 | 非冪等 handler 重複套用 | 錯誤（CR-WK-01） | 交易內取鎖；handler 冪等 |
| G2 | Outbox：重試 5 次仍失敗 | 未處理 | — | 處理 | 告警後停止重試 | 永久未處理 | 部分（只有告警） | 死信清單與手動重放工具（TASK-OPS-03） |
| H1 | 爭議開啟：Indexer 找不到憑證 | — | — | 鏡像爭議、凍結 | 告警後**事件視為完成** | 供應商未被凍結 | 部分錯誤（CR-IDX-05） | 以 `macaroonIdHash` 欄位精確查找；找不到進死信 |
| H2 | 爭議開啟：憑證存在 | SETTLED／LOCKED | 憑證改為 DISPUTED | 保持結算與到期 | 無 | 永不上鏈或永不釋放 | 錯誤（CR-DSP-02） | 爭議旗標與憑證狀態分離（TASK-BE-07） |
| H3 | 爭議結案：PG 已提交、Redis 加回失敗 | — | PG 使用者餘額加回 | Redis 加回 | 無 Outbox 帶餘額 | Redis 少記退款 | 錯誤（併入 CR-LED-06） | 退款入帳改經 Outbox 且冪等 |
| I1 | `ExitExecuted`：帳戶沒有 User 列 | — | — | 記錄、扣熱帳本 | 外鍵錯誤 → F2 | Vault 索引停擺 | 錯誤（CR-LED-05 → CR-IDX-02） | 先 upsert 帳戶列；provider 另行扣 pending |

### 4.5 Indexer 與 workers

**Indexer 主迴圈**（`src/indexer/index.js`）：每 5 秒；每個合約一個水位；每輪最多 2000 區塊；確認數依鏈（Sepolia 3、Base Sepolia 1）；無區塊 hash 紀錄。

「重掃可冪等」與「能處理鏈重組」是兩件事：前者只保證同一事件處理兩次不出錯，後者需要偵測「已處理的事件不再存在於正典鏈」並撤銷其效果。目前只有前者的部分保證，**完全沒有**後者。

| Handler | 24 小時內重掃 | 24 小時後重掃 | 重組（事件被撤銷） |
|---------|-------------|-------------|------------------|
| Deposit | 安全（去重鍵） | PG 唯一鍵衝突 → 失敗 → 停擺 | 無法撤銷 PG 與 Redis 入帳 |
| UserWithdrawn／ProviderWithdrawn | 安全 | `withdrawnTotal` 先加、配對不到時補記觸發唯一鍵衝突 → 整筆回滾 → 停擺 | 已標 SUCCESS 的列不會還原 |
| SettlementPosted | 安全（狀態檢查） | 安全 | 批次維持 POSTED |
| ExitExecuted | 安全 | 唯一鍵衝突 → 停擺；帳戶無 User 列時第一次就停擺 | 無法還原 |
| ProviderRegistered | 安全（upsert） | 安全 | 供應商仍顯示為已註冊 |
| ProviderUpdated／UnstakeInitiated／Unstaked | 安全（覆寫） | 安全 | 狀態錯置 |
| ProviderSlashed | 不會被處理（ABI 不一致） | 同左 | — |
| DisputeOpened | 安全（`onChainDisputeId` 檢查） | 安全 | 爭議殘留、憑證停在 DISPUTED |
| DisputeResolved／AutoResolved | 安全（終態檢查） | 安全 | 退款不會撤銷 |
| EvidenceSubmitted | 安全 | 安全 | 證據殘留 |
| ExitRequested／ExitChallenged | 只寫 log | 只寫 log | — |

Base Sepolia（OP Stack）上 1 個確認數代表採用 sequencer 的 unsafe head。L2 的 unsafe head 在 sequencer 重新排序或 L1 重組時可能改變；應改用 `safe` 或 `finalized` 區塊標籤，或記錄區塊 hash 並比對 parentHash（TASK-IX-03，D20）。

**背景 workers**（`src/workers/index.js` 的 `ALL`）：

| Worker | 週期 | 職責 | 單實例假設 | 問題 |
|--------|------|------|-----------|------|
| outbox | 1 秒、每批 50 | 重放 Redis 副作用 | 宣稱可多實例，實際不行 | CR-WK-01、CR-LED-01 |
| settlement（settlementPoster） | 1 小時、每次一批、每批 ≤500 | 組批上鏈 | 是（未加分散式鎖） | CR-SET-01/02/03；吞吐上限每小時 500 張憑證（TASK-BE-14） |
| expiry | 60 秒 | 到期退回 | 樂觀鎖保證可多實例 | CR-LED-01、CR-LED-07 |
| reconciliation | 10 分鐘 | Redis 與 PG 比對 | — | 只偵測；比對來源錯誤，正常消費即告警（CR-LED-02） |
| reclaim | 依設定 | 出金 proof 逾期回收 | 樂觀鎖 | CR-WD-01、CR-WD-04 |
| exitChallenger | 依設定 | 掃描有圈存活動的帳戶並挑戰 | — | CR-WK-02、CR-SIG-01；使用 settlementPoster 金鑰（F16 修正後此金鑰無特權） |

### 4.6 必要功能與維運

| 項目 | 現況 | 必要性 | 任務 |
|------|------|--------|------|
| 部署腳本（7 合約、角色、附署者、輸出地址） | 無（`foundry/script/` 空） | 任何真實測試的前提 | TASK-SC-09 |
| DB migration | 2 個原始 SQL 放在 `prisma/migrations` 根目錄，無 baseline；`schema.prisma` 註解要求手動執行 `001_check_constraints.sql` | schema 任何變更的前提 | TASK-OPS-01 |
| 鏈設定 | 預設 `CHAIN_ID=11155111`（Sepolia）；前端已決定 Base Sepolia（84532） | 前端 A1 | TASK-OPS-02 |
| 災難重建 | 腳本無法執行（CR-OPS-02）；資料來源錯誤（CR-LED-02） | Redis 為熱帳本，沒有重建就沒有恢復能力 | TASK-BE-12 |
| 對帳 | 只比 Redis 與 PG | 需加入鏈上 | TASK-BE-12 |
| 監控告警 | 只有 stdout 的 `level: alert` JSON | 結算失敗、Indexer 落後、Outbox 耗盡、治理事件需要可被接收 | TASK-OPS-03 |
| 金鑰管理 | 三把金鑰在行程內；生產環境禁止三把相同（單元測試已驗） | 主網門檻 | TASK-BE-13 |
| Redis 持久化 | 文件要求 AOF／HA，repo 內無設定範本 | 熱帳本定位下為必要 | TASK-OPS-03 |
| 多 RPC 備援 | 無 | F14 後出金依賴 RPC | TASK-OPS-03 |

---

## 5. 合約審查與信任模型

七個合約皆為 UUPS proxy，`OwnableUpgradeable`（單步轉移），`_authorizeUpgrade` 為 `onlyOwner`。只有 Vault 繼承 `PausableUpgradeable`。
`ReentrancyGuard`（OZ 5.6.1）使用 ERC-7201 命名空間儲存，不佔用合約自身的 slot（已讀 lib 原始碼確認）。

### 5.1 資金與債權變動入口

| 合約．函式 | 呼叫者 | 資金或債權 from → to | 授權 | 上限 | 營運方提供的資料 | 重放／交錯 | 事件 | 審查結論 |
|-----------|--------|---------------------|------|------|-----------------|-----------|------|---------|
| `Vault.deposit` | 任何人 | USDC 使用者 → Vault；`_userBalances[sender] +=` | 無 | 轉帳成功額 | 無 | 無 | `Deposit(user, usdc, amount)` | 正確；暫停時不可入金 |
| `Vault.depositToken` | 任何人 | 支援代幣 → Vault；**以 1:1 記入同一 USDC 餘額** | `_supportedTokens[token]` | 無 | owner 決定支援清單 | 無 | `Deposit(user, token, amount)` | CR-VLT-01（合約 PoC：以假代幣經 Exit 換走 USDC） |
| `Vault.userWithdraw`／`providerWithdraw` | 帳戶本人 | Vault → 本人 USDC | `withdrawSigner` 的 `WithdrawProof` | 帳戶餘額、每日限額（0 = 無限） | 金額、nonce、deadline 全由 Gateway 決定 | 每帳戶 nonce；deadline | `UserWithdrawn`／`ProviderWithdrawn(…, nonce)` | 正確；信任 Gateway 熱帳本（§12.1 已揭露） |
| `Vault.batchProviderWithdraw` | 供應商 | 同上 | `BatchSettlementProof` | 同上 | `macaroonIdsHash` 只被簽入，鏈上不比對任何資料 | 同上 | `ProviderWithdrawn` | 後端未使用；保留價值不明（P3） |
| `Vault.withdrawTreasury` | owner | 國庫 → 任意地址 | onlyOwner | 國庫餘額 | 金額、收款人 | — | `TreasuryWithdrawn` | 可接受；與 CR-PGW-01、CR-VLT-03 組合即成為提款路徑 |
| `Vault.postSettlementBatch` | `ROLE_SETTLEMENT` | 任意使用者 → 任意供應商＋國庫 | **無使用者授權** | 只要求 `Σdebit = Σcredit + fee` | 全部陣列、費用、root | 只擋相同 root | `SettlementPosted(root, total, nUser, nProvider)`，無逐筆事件 | F16、CR-SET-01、CR-SET-02（合約 PoC） |
| `Vault.executeDisputeRefund` | `ROLE_DISPUTE` | 供應商餘額 → 使用者餘額 | 角色 | 供應商餘額，不足即 revert | 金額由 Dispute 決定 | — | `DisputeRefundExecuted` | CR-VLT-02（合約 PoC） |
| `Vault.creditUser`／`creditTreasury` | `ROLE_CROSS_CHAIN` | **無中生有**的餘額 | 角色 | 無，且不檢查 USDC 是否到帳 | 金額、對象 | — | `BalanceAdjusted` | 依賴角色合約先轉入 USDC；owner 換角即可鑄造（CR-VLT-03，合約 PoC） |
| `Vault.executeExit` | `ROLE_EXIT` | Vault → 帳戶 USDC | 角色 | 帳戶餘額 | 金額由 ExitManager 計算 | — | `ExitExecuted` | 刻意不受 pause 影響 |
| `Vault.debitUserToTreasury` | `ROLE_PAYMENT_GATEWAY` | 使用者 → 國庫 | 角色 | 帳戶餘額 | 金額 | — | `BalanceAdjusted(user, amt, false, caller)` | 沒有使用者授權（CR-PGW-01） |
| `Registry.registerProvider` | 任何人 | USDC 供應商 → Registry | 無 | ≥ `minStake` | — | 已註冊即拒絕 | `ProviderRegistered` | 正確 |
| `Registry.completeUnstake` | 供應商 | Registry → 供應商 | 冷卻期滿、當下無進行中爭議 | 質押額 | — | 刪除紀錄 | `ProviderUnstaked` | 冷卻 7 天短於爭議窗口（CR-REG-02，合約 PoC） |
| `Registry.slash` | Dispute 合約 | 只減少 `stakeAmount`，**USDC 不移動** | 呼叫者為 Dispute | `stake × maxSlashBps` | 金額由 owner 裁決 | — | `ProviderSlashed` | 罰沒款滯留（CR-REG-01，合約 PoC） |
| `Dispute.openDispute` | 使用者本人 | 對供應商的債權（爭議金額） | 使用者簽名＋有效附署 | `≤ maxCap`（不是實付額） | 無 | 每 macaroonId 一次 | `DisputeOpened` | F20（合約 PoC）；64-byte 簽名 revert（CR-SIG-01） |
| `Dispute.resolveDispute` | owner | 供應商 → 使用者；質押罰沒 | onlyOwner | 退款 ≤ 爭議金額 | 裁決類型、金額 | 終態 | `DisputeResolved` | 「駁回」可附退款（CR-DSP-01，合約 PoC）；無期限 |
| `Dispute.autoResolve` | 任何人 | 供應商 → 使用者全額 | 證據期滿、供應商未提交證據 | 爭議金額 | 無 | 終態 | `DisputeAutoResolved` | 與 F20 結合可對未付款憑證求償 |
| `ExitManager.requestExit` | 帳戶本人 | 對 Vault 的提領債權 | 無 | 申報額 | 無 | 同時僅一筆進行中 | `ExitRequested` | 刻意不凍結餘額 |
| `ExitManager.challenge` | 任何人 | 減少可領額 | 使用者簽名＋有效附署、`expiresAt > requestedAt` | — | 證據由挑戰者提供 | 每 exit 每 macaroonId 一次 | `ExitChallenged` | 一筆 64-byte 簽名使整批 revert（CR-SIG-01，合約 PoC） |
| `ExitManager.finalizeExit` | 帳戶本人 | Vault → 本人 `min(claimable, 餘額)` | 期滿、無進行中爭議 | 同左 | — | 先寫終態 | `ExitFinalized`＋`ExitExecuted` | 正確；暫停不影響（CR-VLT-04 的另一面） |
| `PaymentGateway.deductGasFromBalance` | paymaster | 使用者 → 國庫 | 呼叫者為 paymaster | 帳戶餘額 | 金額、對象 | — | `GasPaidFromBalance`＋Vault `BalanceAdjusted` | CR-PGW-01（合約 PoC） |
| `Solver.depositLiquidity`／`withdrawLiquidity` | 白名單 solver | solver ↔ Solver 合約 | 白名單 | 可用流動性 | — | — | `LiquidityDeposited`／`Withdrawn` | 被移除者無法取回（CR-XC-01，合約 PoC） |
| `Solver.fulfillIntent` | 白名單 solver | Solver → Vault USDC；`creditUser(net)`、`creditTreasury(fee)` | 白名單 | 可用流動性 | 整個 intent（來源鏈付款未經驗證） | intentId 唯一 | `SolverFulfilled`、`SolverFunded`、`CctpMessageProcessed` | solver 自擔墊付風險；`cctpMessageHash` 由 solver 欄位推導，去重意義有限（CR-XC-03） |
| `Solver.confirmReimbursement` | 報銷見證者 | 帳面流動性 += 應報銷額 | 見證者 | 必須等於鎖定額 | 無 | intent 只能一次 | `SolverReimbursed` | 不檢查 USDC 是否實際到帳（CR-XC-02） |

### 5.2 簽章、EIP-712 與金鑰

| 型別 | Domain | 簽署者 | 驗證者 | 防重放 | 審查結論 |
|------|--------|--------|--------|--------|---------|
| `LockAuthorization` | `X402`／`1`／chainId／Vault | 使用者；Gateway 對同一 digest 附署 | 後端（`ethers.verifyTypedData`）、Dispute、ExitManager（`ECDSA.recover(bytes32, bytes)`） | `expiresAt`；爭議與挑戰各自以 macaroonId 去重；`nonce` 目前不被任何一方檢查 | 長度接受差異（CR-SIG-01）；無 ERC-1271（CR-SIG-02） |
| `UsageReport` | 同上 | 供應商 | 只有後端 | PG 狀態 | 簽名與 `reportedAt` 未保存，F16 無法回溯舊資料（§8.1） |
| `AuthQuery` | 同上 | 使用者 | 後端 | 時間窗 | 正確 |
| `WithdrawRequest` | 同上 | 帳戶持有人 | 後端（服務內自行定義型別） | 只有 ±300 秒時間窗 | CR-WD-03；型別未集中於 `core/eip712.js`，也沒有向量測試 |
| `WithdrawProof`／`BatchSettlementProof` | `X402Vault`／`1`／chainId／Vault | Gateway `withdrawSigner` | Vault | 每帳戶 nonce、deadline | 正確 |

- **跨型別與跨部署隔離**：兩個 domain 名稱不同；chainId 與 Vault 地址在 domain 內；`eip712-vector.test.js` 已驗證不同 Vault、不同 chainId 產生不同 digest（本輪 `npm test` 通過）。
- **簽名延展性**：OZ 5.6.1 拒絕 high-s 與非 65 bytes；ethers v6 拒絕 high-s 但接受 64-byte（上一輪驗證、本輪以真實 `recoverLockAuthSigner` 重現）。差異只在長度，正規化即可消除。
- **金鑰輪換**：附署者集合在 Dispute 與 ExitManager 各一份（F13），輪換時必須兩邊同步；`withdrawSigner` 單一金鑰即時替換，未上鏈的 proof 會全部失效（由 reclaim 退回，但受 CR-WD-01 影響）。
- **獨立驗證**：任何人可用 `isValidAttestationSigner` 查詢附署者是否有效；但 HMAC Macaroon 只有 Gateway 能驗證（F17）。

### 5.3 安全不變式、成立前提與反例

| # | 不變式 | 成立前提 | 現況 | 反例（證據） |
|---|--------|---------|------|-------------|
| I1 | 償付：`Σ帳戶餘額 + 國庫 = Vault 持有 USDC`（允許捐贈造成的超額） | 只有 USDC 入帳；`creditUser` 必有等額 USDC 先轉入；角色不被換成 EOA | 既有 invariant fuzz 在測試 handler 範圍內成立（本輪 `forge test` 通過） | 加入第二代幣（`test_CR_VLT_01_*`）；owner 換角鑄造（`test_CR_VLT_03_*`）——兩者都使 Vault USDC 歸零而帳上仍有餘額 |
| I2 | 使用者被結算扣款總額 ≤ 其簽署且附署的圈存上限總和 | 結算扣款需驗使用者授權 | **不成立** | `test_F16_settlementRoleDebitsWithoutUserAuth_thenExits` |
| I3 | 每張圈存在鏈上最多被結算一次 | 鏈上有逐筆去重 | **不成立**（只有批次 root 去重） | `test_CR_SET_02_sameItemsDifferentRoot_doubleDebit` |
| I4 | 單一項目的問題不影響其他項目上鏈 | 逐筆跳過 | **不成立** | `test_CR_SET_01_*`（三個） |
| I5 | Exit 領取額 ≤ 餘額 − 未結清義務 | poster 在 `claimableAt` 前完成上鏈，或挑戰服務涵蓋所有未上鏈義務 | 條件式成立 | 暫停期間結算被擋、Exit 不被擋（`test_CR_VLT_04_*`）；64-byte 簽名使挑戰失敗（`test_CR_SIG_01_*`）；爭議中的憑證既不上鏈也不被挑戰（CR-DSP-02） |
| I6 | 爭議退款必有資金來源，且爭議必定終結 | 供應商餘額足夠；owner 會裁決 | **不成立** | `test_CR_VLT_02_refundRevertsWhenProviderDrained_disputeStuck`（餘額不足時 autoResolve 與 resolve 都 revert、解質押被擋） |
| I7 | 爭議求償 ≤ 實際付款 | 爭議綁定結算紀錄 | **不成立** | `test_F20_disputeOnNeverSettledCredential_autoResolveDrainsProvider` |
| I8 | 裁決結果與資金移動一致 | 檢查裁決類型與金額 | **不成立** | `test_CR_DSP_01_rejectedResolutionStillRefunds` |
| I9 | 罰沒款必有去向 | Registry 有轉出機制 | **不成立** | `test_CR_REG_01_slashedUsdcStuckInRegistry` |
| I10 | 供應商不能在可被爭議期間取回質押 | 冷卻期 ≥ 爭議窗口＋最長 TTL | **不成立** | `test_CR_REG_02_unstakeBeforeDisputeEscapesSlash` |
| I11 | 使用者餘額只能在本人授權下減少（結算、Gas、出金、Exit） | 每條扣款路徑都要求本人簽名或本人呼叫 | **不成立** | F16、`test_CR_PGW_01_*` |
| I12 | 治理操作不能在使用者 Exit 前取走資金 | timelock ≥ Exit 窗口 | **不成立**（測試網刻意延後，使用者決策） | `test_CR_VLT_03_ownerInstantRoleSwapMintsAndExits` |
| I13 | Solver 帳面流動性 ≤ 實際持有＋在途 | 見證者誠實 | 條件式成立（既有 Solver invariant 在誠實見證者下成立） | 見證者誤報（CR-XC-02，靜態） |
| I14 | 已撤銷附署者的附署無效；未撤銷的歷史附署仍有效 | — | 成立 | 既有 `test_F13_*` |
| I15 | 挑戰冪等且以 exitId 隔離 | — | 成立 | 既有 `test_challenge_*` |

### 5.4 治理、升級授權與 storage layout

**特權操作**（全部即時生效、單一 owner、無延遲）：

| 操作 | 效果 | 事件 | 後端是否監聽 |
|------|------|------|-------------|
| `Vault.setAuthorizedContract(role, addr)` | 任何角色可換成任意地址（含 EOA） | `AuthorizedContractUpdated` | 否 |
| `Vault.setWithdrawSigner` | 立即換出金簽署者 | `WithdrawSignerUpdated` | 否（ABI 有、無 handler） |
| `Vault.addSupportedToken` | 開啟 CR-VLT-01 | `TokenAdded` | 否 |
| `Vault.pause`／`unpause` | 停入金、出金、結算；不停 Exit | `Paused`／`Unpaused` | 否 |
| `Vault.setDailyWithdrawLimit` | — | `DailyWithdrawLimitUpdated` | 否 |
| `Vault.withdrawTreasury` | 國庫轉出 | `TreasuryWithdrawn` | 否 |
| `PaymentGateway.setPaymaster` | 換 paymaster（CR-PGW-01） | `PaymasterUpdated` | 否（合約不在監聽清單） |
| `Dispute.resolveDispute`、`setEvidencePeriod`、附署者設定與撤銷 | 仲裁、期限、證據信任根 | 各自事件 | 只有裁決事件 |
| `ExitManager.setChallengePeriod`（12 小時～7 天，只影響新 Exit）、附署者設定 | — | 各自事件 | 否 |
| `Registry.setMinStake`、`setMaxSlashPercentage`、`setDisputeContract` | — | 部分有事件 | 否 |
| `Solver.addSolver`／`removeSolver`／`setFeeRate`／`setReimbursementReporter`、`CrossChainSettlement.setSolverContract` | — | 部分有事件 | 否 |
| 全部合約 `upgradeToAndCall` | 任意替換邏輯 | `Upgraded` | 否 |

**Timelock 與 Exit 窗口**：Exit 窗口 = `MAX_MACAROON_TTL`（3600 秒）＋挑戰期（12 小時～7 天）。若要讓「不同意治理變更的使用者能先離開」成立，
timelock 延遲必須 ≥ Exit 窗口＋（F16 後的）`SETTLEMENT_GRACE`。使用者已決定測試網階段不部署 timelock；本文件將此列為主網門檻，不列入測試網完成條件。
在沒有 timelock 的期間，至少應讓上表事件被 Indexer 監聽並告警（TASK-SC-08、TASK-IX-04），使特權操作可被即時看見。

**Pause 語意**：`pause` 擋入金、出金、結算上鏈，不擋 Exit。這是為了不讓 owner 封鎖逃生梯（設計文件 §15.9），但副作用是暫停期間使用者能 Exit 掉尚未上鏈的應付款（CR-VLT-04）。
F16 之後結算改為逐筆簽名，建議結算上鏈**不受** pause 影響（D16），讓兩條路徑的可用性對稱。

**Storage layout**（本輪 `forge inspect`；OZ 基底合約皆使用命名空間儲存，下表即各合約自身的完整 layout）：

| 合約 | slot：變數 |
|------|-----------|
| Vault | 0 `_usdc`、1 `_userBalances`、2 `_treasuryBalance`、3 `_usedNonces`、4 `_dailyWithdrawLimit`、5 `_dailyWithdrawn`、6 `_dailyResetAt`、7 `_authorizedContracts`、8 `_supportedTokens`、9 `_withdrawSigner`、10 `_postedBatches` |
| Registry | 0 `_stakeToken`、1 `_minStake`、2 `_maxSlashBps`、3 `_disputeContract`、4 `_providers`、5–6 `_activeProviders`（EnumerableSet） |
| Dispute | 0 `_vault`、1 `_registry`、2 `_evidencePeriod`、3 `_disputes`、4 `_macaroonToDispute`、5 `_activeDisputeCount`、6 `_gatewayAttestationSigner`、7 `_validAttestationSigners` |
| ExitManager | 0 `_vault`、1 `_dispute`、2 `_gatewayAttestationSigner`、3 `_challengePeriod`、4 `_exitIdCounter`、5 `_exits`、6 `_challenged`、7 `_validAttestationSigners` |
| PaymentGateway | 0 `_vault`、1 `_paymaster` |
| Solver | 0 `_usdc`、1 `_crossChainSettlement`、2 `_feeRateBps`、3 `_solvers`、4–5 `_authorizedSolverSet`、6 `_fulfilledIntents`、7 `_minConfirmations`、8 `_intentSolver`、9 `_reimbursementReporter`、10 `_intentReimbursementDue`、11 `_reimbursedIntents` |
| CrossChainSettlement | 0 `_vault`、1 `_solverContract`、2 `_processedCctpMessages`、3 `_solverPendingReimbursement` |

**升級約束**（適用 F16~F20 若採升級而非重新部署）：

1. Defect_Fix_Plan 提議移除 Vault `_postedBatches`（slot 10）、Dispute `_gatewayAttestationSigner`／`_validAttestationSigners`（slot 6、7）、ExitManager 同名兩個變數（slot 2、7）。
   **升級時不得刪除或重排**，只能改名為 `__deprecated_*` 並保留型別，新變數一律附加在最後。
2. `DisputeInfo`、`ExitRequest`、`ProviderInfo`、`SolverInfo` 是 mapping 的值；新增欄位只能附加在 struct 末端，既有欄位不得改型別或順序。
3. 沒有 `__gap` 可接受（全部是 leaf 合約，F11）；但目前沒有 layout 快照與比對流程，應建立（TASK-SC-08）。
4. 移除 `ROLE_SETTLEMENT` 常數不影響 layout，但 `_authorizedContracts[ROLE_SETTLEMENT]` 舊值應在升級時清零，避免舊 poster 金鑰殘留權限。

### 5.5 跨鏈與 Solver

| 項目 | 現況 | 信任前提 |
|------|------|---------|
| 墊付 | 白名單 solver 自行宣告 intent，以自己的流動性為使用者在本鏈入帳 | solver 自擔「來源鏈未付款」風險；協議不驗證來源鏈 |
| 報銷 | 見證者呼叫 `confirmReimbursement`，金額必須等於鎖定額 | 見證者誠實；**不檢查 USDC 是否已由 CCTP mint 到合約**（CR-XC-02） |
| 移除 solver | 移除後無法 `withdrawLiquidity` | owner 不濫用（CR-XC-01） |
| 手續費 | `setFeeRate` 存在但 `fulfillIntent` 不使用，平台費由 solver 自填 | 文件與實作不一致（CR-XC-03） |
| 後端 | `SolverFunded` 等事件有 ABI 但沒有 handler；跨鏈入金的使用者熱帳本不會增加，也可能沒有 User 列（觸發 CR-IDX-02） | — |

建議本階段把跨鏈標為「實驗性、預設不啟用」：部署時不設定 `ROLE_CROSS_CHAIN`、不加入 solver（D11）。待 CCTP 訊息鏈上驗證設計完成後再開放。

---

## 6. 發現清單（CR）

沿用上一輪的 ID；本輪新增者標「新」。「其他層防護」欄回答「是否有其他層的檢查或補償阻止該問題」。
影響類型：**資金損失**、**帳本漂移**（鏈下帳與鏈上權威不一致，但鏈上資金未被錯誤移動）、**服務中斷**、**暫時延遲**、**信任缺口**（需特權角色才能造成損失）。
「PoC」指附錄 A 的測試名稱；「重現」指附錄 B 的情境 ID。

### 6.1 後端帳本

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件與路徑 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------------|-----------|------|------|
| CR-LED-01 | P0 | 已重現（隔離，重現 LED-01a／01b／WD-01b） | `indexer/handlers.js:22-45`；`workers/outboxWorker.js:35-39,50-52`；`workers/expiryCron.js:28-56`；`workers/reclaimCron.js:47-84`；`redis/luaScripts.js:90-94` | 正常營運即觸發：每筆入金（Indexer 直接寫＋Outbox 重放）、每張到期憑證（直接釋放＋Outbox 重放）、每次 reclaim | 出金上限取熱帳本與鏈上餘額較小者（`withdrawService.js:67-80`），無法直接多領；簽發只看 Redis，沒有防護 | 帳本漂移 → 可簽發無資金支撐的憑證 → 供應商已交付卻收不到款，且鏈上扣款失敗卡死整批（CR-SET-01） | TASK-BE-01 |
| CR-LED-02 | P1（原 P0） | 靜態確認；重建腳本無法執行為已重現 | `withdrawService.js:122`；`handlers.js:30-31,364`；`reclaimCron.js:64`；`redis/recovery.js:91-118`；`workers/reconciliation.js:24` | `User.availableBalance` 不反映簽發、結算、到期、Exit；`lockedBalance` 從未寫入；重建時以此覆蓋 Redis | 重建腳本目前載入即失敗（CR-OPS-02），意外阻擋 | 重建後全部歷史消費被加回（帳本漂移，規模＝累積消費額）；對帳在正常消費時即告警 | TASK-BE-02、TASK-BE-12 |
| CR-LED-03 | P1 | 靜態確認 | `reclaimCron.js:67-72`（Outbox 酬載只有 `address`）；`outboxWorker.js:50-52` | 供應商出金 proof 逾期回收 | 無 | 供應商地址的使用者可用餘額虛增（帳本漂移） | TASK-BE-01 |
| CR-LED-04 | P2（原 P1） | 已重現（隔離，重現 ISS-01、LED-07） | `api/services/settlementService.js:162-178` | 到期競態或 CR-ISS-01 之後：以更新前讀出的 `actualAmount`（null）扣回，等於扣 0 | 供應商出金看 Redis 與鏈上，不看 PG | PG 供應商 pending 多記；重建後轉為超額（帳本漂移）。降級理由：不影響當下資金移動 | TASK-BE-02 |
| CR-LED-05 | P1 | 已重現（隔離，重現 IDX-02） | `handlers.js:99-125`；`prisma/schema.prisma:246,267`（`userAddress` 外鍵指向 User） | 沒有 User 列的帳戶（供應商、跨鏈入金使用者）執行 Exit | 無 | 觸發 CR-IDX-02；供應商 Exit 時不扣 provider pending（帳本漂移） | TASK-IX-02 |
| CR-LED-06 | P2 | 靜態確認 | `handlers.js:348-378`（`_closeDispute`） | 爭議以退款結案 | 出金受鏈上限制 | 供應商熱帳本高估；Redis 退款入帳失敗時沒有 Outbox 補償 | TASK-BE-07、TASK-IX-04 |
| CR-LED-07（新） | P1 | 已重現（隔離，重現 LED-07） | `redis/services/macaroonService.js:46-49`（hash TTL＝憑證 TTL）；`settlementService.js:36-70`（不檢查到期）、`162-189`；`expiryCron.js:73`（只選 LOCKED） | 供應商在 `expiresAt` 之後、下一次 expiryCron（最多 60 秒）之前回報：PG 先改 SETTLED，Lua 發現 hash 已過期，程式把 PG 改回 EXPIRED，但沒有人釋放 locked | 無 | 使用者 locked 永久滯留（可經 Exit 取回鏈上資金）；供應商已交付卻收不到款 | TASK-BE-01、TASK-BE-02 |

### 6.2 簽發

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件與路徑 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------------|-----------|------|------|
| CR-ISS-01 | P0 | 已重現（隔離，重現 ISS-01） | `issuanceService.js:92-108,124-140,229-232`；`macaroonService.js:30-49`；`routes/index.js:169-183` | 攻擊者（熱帳本 ≥ 1 單位）從公開端點取得他人 UUID，以自己的簽名把 `macaroonId` 設為該 UUID 的雜湊後呼叫簽發 → HSET 覆寫 → PG 主鍵衝突 → 補償 `DEL` 他人 hash | PG 主鍵擋下重複紀錄，但補償在被擋下之後執行 | 受害供應商已交付卻收不到款（資金損失）；受害使用者 locked 滯留；攻擊者零成本、可批次執行 | TASK-BE-03 |
| CR-ISS-02 | P2（原 P1） | 靜態確認 | `issuanceService.js:124-223` | 行程在 Redis 圈存後、PG 提交前崩潰；或 PG 提交後產生 HMAC 失敗 | 無 | locked 滯留，或到期時多釋放一次（帳本漂移）。降級理由：需行程崩潰或罕見步驟失敗 | TASK-BE-02 |

### 6.3 結算上鏈

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件與路徑 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------------|-----------|------|------|
| CR-SET-01 | P0 | 已重現（PoC `test_CR_SET_01_*` ×3；重現 SET-01） | `settlementService.js:198-200`；`settlementPoster.js:80-104,219-228`；`Vault.sol:232-255` | 任一 0 元回報，且該使用者或供應商在本批沒有其他非零項目；或任一使用者鏈上餘額不足（Exit 後、熱帳本漂移、Gas 扣款） | poster 沒有預檢 | 全體結算停擺（服務中斷）；停擺期間使用者 Exit 會帶走應付款（資金損失） | TASK-BE-04、TASK-SC-01 |
| CR-SET-02 | P0 | 已重現（PoC `test_CR_SET_02_*`；重現 SET-02） | `settlementPoster.js:150-230`；`Vault.sol:217-218` | 交易廣播後任何錯誤（RPC 中斷、逾時、收據後 PG 失敗）→ 標 FAILED、解除成員 → 下一輪成員集合不同 → root 不同 → 再扣一次 | Vault 只擋相同 root；若成員完全相同則改為反覆失敗 | 使用者重複扣款（資金損失）、供應商重複入帳 | TASK-BE-04、TASK-SC-01 |
| CR-SET-03 | P1 | 靜態確認 | `settlementPoster.js`（`reconcilePendingBatches` 只處理已上鏈） | 建立 PENDING 批次後、送出前崩潰 | 無 | 該批永不上鏈（供應商鏈上收入延遲至人工處理） | TASK-BE-04 |
| CR-SET-04 | P2 | 靜態確認 | `settlementPoster.js:98-100`；`Vault.sol:223` | 結算角色 | — | 手續費由鏈下設定、鏈上不設上限（信任缺口） | TASK-SC-01 |
| CR-SET-05（新） | P3 | 靜態確認 | `settlementService.js:36-70`；`reportUsageBatch` 不驗 `batchSignature` | 到期後回報；呼叫者誤以為批次簽名有作用 | — | 與 CR-LED-07 同源；文件誤導 | TASK-BE-01、TASK-BE-10 |

### 6.4 出金

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件與路徑 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------------|-----------|------|------|
| CR-WD-01 | P0（附條件） | 已重現（隔離，重現 WD-01a、WD-01b；01a 以本機 HTTP 伺服器回傳 JSON-RPC 錯誤） | `reclaimCron.js:30-44`；`chain/index.js:76-85`；`schema.prisma:237-275`（無 nonce 欄位） | ① proof 已上鏈但 PENDING 未被標記（Indexer 落後或停擺），且 RPC 回錯或帳戶最新 nonce 未使用 → 退回已出金的金額；② 舊 proof 未用但較新 nonce 已用 → 永不退回 | 出金受鏈上餘額限制 | ① 熱帳本多 2× 金額（帳本漂移，後果同 CR-LED-01）；② 使用者熱帳本少記。RPC 中斷常同時造成 Indexer 落後，屬相關性故障 | TASK-BE-05 |
| CR-WD-02 | P1 | 靜態確認 | `handlers.js`（`_finalizeWithdrawTx` 以金額配對） | 兩筆同額出金，晚的先上鏈 | 無 | 錯誤列被標 SUCCESS；與 CR-WD-01 ② 疊加 | TASK-BE-05 |
| CR-WD-03 | P3 | 靜態確認 | `withdrawService.js:229-256` | 截獲簽名後 300 秒內重放 | 資金只回本人；分散式鎖序列化 | 多簽一張 proof、熱帳本暫扣 | TASK-BE-10 |
| CR-WD-04（新） | P1 | 已重現（隔離，重現 WD-04） | `withdrawService.js:97-168`；`signer/index.js:107-116`（簽名後寫稽核，寫入失敗即拋錯） | PG 已提交 PENDING 後，簽名或稽核寫入失敗 → 立即補償 Redis，PENDING 仍在 → 1 小時後 reclaim 再退回（直接＋Outbox） | 無 | 熱帳本多 2× 金額（重現：2,000,000 變 6,000,000） | TASK-BE-05 |

### 6.5 Indexer 與 workers

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件與路徑 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------------|-----------|------|------|
| CR-IDX-01 | P2（原 P1） | 已重現（實際執行解碼；重現 IDX-01） | `chain/abis.js`（`ProviderSlashed.disputeId` 未標 indexed）；`indexer/index.js:98-101` | 任何罰沒；解碼失敗回傳 `unhandled`，水位照常前進 | 資金流程不依賴後端質押數字 | 服務發現的質押額過時、稽核紀錄缺漏。降級理由：`Registry.slash` 不改變 `isActive`。「解碼失敗被靜默吞掉」是系統性風險，由 TASK-IX-01 一併處理 | TASK-IX-01 |
| CR-IDX-02 | P0（原 P1） | 已重現（隔離，重現 IDX-02） | `indexer/index.js:120-180`；`handlers.js:99-125` | 任一永久性 handler 錯誤。具體觸發：未入金帳戶 Exit（外鍵）；停機或水位重設超過 24 小時後重掃（唯一鍵衝突被當成失敗） | 無 | 該合約索引永久停止：入金不入帳、出金不標記完成（進而觸發 CR-WD-01）（服務中斷） | TASK-IX-02 |
| CR-IDX-03 | P1 | 靜態確認 | `indexer/index.js:27-34,58-60` | Base Sepolia 只等 1 個確認（unsafe head）；不記錄區塊 hash | 無 | 已撤銷的入金仍在熱帳本 | TASK-IX-03 |
| CR-IDX-04 | P2（啟用 PaymentGateway 時 Gas 部分為 P1） | 靜態確認 | `indexer/index.js:43-56`；`handlers.js:506-527` | 未監聽 `BalanceAdjusted`、`DisputeRefundExecuted`、`TreasuryWithdrawn`、`ExitFinalized`／`Cancelled`、Solver 事件、治理事件；PaymentGateway 不在監聽清單 | — | Gas 扣款與跨鏈入帳不反映於熱帳本；治理變更無告警 | TASK-IX-04 |
| CR-IDX-05 | P2 | 靜態確認 | `handlers.js:265-325`、`_findMacaroonByBytes32` | 30 天內超過 10000 張憑證；證據期限以本地時間估算為 48 小時 | — | 爭議未鏡像、供應商未凍結；期限顯示錯誤 | TASK-IX-04 |
| CR-IDX-06 | P2 | 靜態確認 | `handlers.js:188-207` | 冷卻期內供應商呼叫 `updateProvider(…, true, …)`（合約允許，CR-REG-03） | — | 即將退出的供應商被列為可用 | TASK-IX-04 |
| CR-IDX-07 | P1 | 靜態確認 | `indexer/index.js:68-70` | 首次啟動未設 `INDEXER_START_BLOCK` | — | 啟動前的入金與註冊永遠不入帳 | TASK-IX-05 |
| CR-WK-01 | P1 | 靜態確認 | `outboxWorker.js:102-135` | `$queryRaw … FOR UPDATE SKIP LOCKED` 不在交易內，語句結束即釋放鎖；副作用後才標記 | — | 多實例或崩潰後非冪等副作用重複套用 | TASK-BE-01 |
| CR-WK-02 | P1 | 靜態確認 | `workers/exitChallenger.js:60-100` | 只取 LOCKED；候選上限 500；不以 `ExitRequested` 驅動 | 角色制 poster 及時上鏈可補 | 漏挑戰 → 供應商損失 | TASK-BE-11 |

### 6.6 API、簽章與爭議同步

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件與路徑 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------------|-----------|------|------|
| CR-SIG-01 | P1（原 P0；F16 前必修） | 已重現（PoC `test_CR_SIG_01_*` ×3；重現 SIG-01） | `core/eip712.js`（`verifyTypedData`）；`issuanceService.js:98,168`；`exitChallenger.js:98`；OZ `ECDSA.sol:65,78` | 使用者以 64-byte 簽名簽發，之後 poster 未在挑戰期內上鏈 | 角色制 poster 正常時，扣款在 `claimableAt`（≥13 小時）前已上鏈 | Exit 挑戰失敗 → 供應商損失。降級理由：需 poster 停擺。F16 後逐筆驗簽會讓這類憑證永遠無法結算，屆時為 P0 | TASK-BE-06 |
| CR-SIG-02 | P1（D12：本階段只支援 EOA） | 靜態確認 | 全部 `ECDSA.recover` 與 `verifyTypedData` | 智慧合約錢包使用者 | — | 無法使用 | D12 |
| CR-SIG-03 | P2 | 靜態確認 | `signer/index.js:1-60`（第 8 行註解與實作不符） | 主機遭入侵 | 生產環境禁止三把金鑰相同（單元測試） | 配合 F16 可直接挪用（信任缺口） | TASK-BE-13 |
| CR-API-01 | P1 | 靜態確認 | `routes/index.js`（`_x402Verify`、`/x402/settle`） | 資源伺服器以 verify 判斷付款 | 無 | 錯誤收款方或較低金額被判定有效；標準 x402 客戶端無法 settle | TASK-BE-08 |
| CR-API-02 | P1 | 靜態確認 | `api/server.js`（無 CORS、無 trust proxy）；`middlewares/index.js:51-77` | 瀏覽器前端；Gateway 位於代理後方 | — | 前端無法連線；限流鍵錯置 | TASK-BE-09 |
| CR-API-03 | P2 | 靜態確認 | `Gateway_interface.yaml` 對照路由（§1.2 V10） | 依規格串接 | — | 誤以為端點存在 | TASK-DOC-01 |
| CR-DSP-02（新） | P0 | 已重現（隔離，重現 DSP-02） | `handlers.js:303-308`；`settlementPoster.js:83`；`expiryCron.js:73`；`settlementService.js:66-67`；`exitChallenger.js`（LOCKED）；`_closeDispute` 不還原 | 使用者對自己 SETTLED 未上鏈或 LOCKED 的憑證開爭議（只需 gas，無保證金） | 無 | 已交付服務永不上鏈，與裁決結果無關（資金損失）；LOCKED 者 locked 永不釋放；挑戰服務也不再把它當證據 | TASK-BE-07 |

### 6.7 合約

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件 | 其他層防護 | 影響 | TASK |
|----|------|---------|---------|---------|-----------|------|------|
| CR-PGW-01 | P1 | 已重現（PoC） | `PaymentGateway.sol:50-66` | paymaster 金鑰或 owner | 無 | 任意使用者餘額轉入國庫（信任缺口） | TASK-SC-06 |
| CR-VLT-01 | P1 | 已重現（PoC） | `Vault.sol:119-125,319-323` | owner 新增任一代幣後，任何人可觸發 | 無 | 以他幣換走全部 USDC | TASK-SC-07 |
| CR-VLT-02 | P1 | 已重現（PoC） | `Vault.sol:178-192`；`Dispute.sol:228-252` | 供應商鏈上餘額 < 退款額 | 無 | 爭議卡死；供應商解質押與 Exit 被擋 | TASK-SC-03 |
| CR-VLT-03 | P1（測試網已接受） | 已重現（PoC） | `Vault.sol:331-341`；各合約 `_authorizeUpgrade` | owner 金鑰 | 無 | 全部資金（信任缺口） | TASK-SC-08 |
| CR-VLT-04 | P1 | 已重現（PoC） | `Vault.sol:206-213,290-301` | owner 暫停 | — | 暫停期間 Exit 帶走應付款 | TASK-SC-04 |
| CR-REG-01 | P1 | 已重現（PoC） | `Registry.sol:176-196` | 任何罰沒 | — | 罰沒款滯留；使用者未獲補償 | TASK-SC-03 |
| CR-REG-02 | P1 | 已重現（PoC） | `Registry.sol:43,136-170`；`Dispute.sol:47` | 供應商在使用者開爭議前完成解質押 | — | 無可罰沒 | TASK-SC-03 |
| CR-REG-03（新） | P2 | 靜態確認 | `Registry.sol:112-133` | 冷卻期內 `updateProvider(…, true, …)` | `completeUnstake` 仍依 `cooldownEnd` 完成 | 不活躍供應商重新列為活躍 | TASK-SC-03 |
| CR-DSP-01 | P1 | 已重現（PoC） | `Dispute.sol:184-225` | owner 裁決或缺席 | — | 爭議無期限；「駁回」可附退款；`slashAmount` 在非 `REFUND_AND_SLASH` 時記錄但不執行 | TASK-SC-03 |
| CR-XC-01 | P2 | 已重現（PoC） | `Solver.sol:92-95,110-117,159-172` | owner 移除 solver | — | solver 資金被鎖 | TASK-SC-10 |
| CR-XC-02 | P2 | 靜態確認 | `Solver.sol:254-283` | 見證者錯誤或被入侵 | — | 帳面流動性虛增 | TASK-SC-10 |
| CR-XC-03 | P3 | 靜態確認 | `CrossChainSettlement.sol:84`；`Solver.sol:119-122,209-212` | — | — | 帳務與文件不符 | TASK-SC-10 |
| CR-GOV-01 | P1 | 靜態確認 | `foundry/script/`（空）；無 layout 快照 | 部署與升級 | — | 無法重現部署；升級可能破壞 storage | TASK-SC-09、TASK-SC-08 |

### 6.8 維運與測試

| ID | 級別 | 證據狀態 | 證據位置 | 觸發條件 | 影響 | TASK |
|----|------|---------|---------|---------|------|------|
| CR-OPS-01 | P1 | 靜態確認 | `prisma/migrations/`（只有 `001_check_constraints.sql`、`002_v2_upgrade.sql`）；`schema.prisma:14-18` | 任何 schema 變更 | 無法安全升級既有 DB | TASK-OPS-01 |
| CR-OPS-02（新） | P1 | 已重現（實際執行，V7、V8） | `redis/recovery.js:20`；`prisma/seed.js:9`（皆為無參數 `new PrismaClient()`） | 執行重建或 seed | 沒有災難重建能力；F12 修復實質無效。**不得單獨修復**（會啟動 CR-LED-02） | TASK-BE-12 |
| CR-TST-01（新） | P1 | 靜態確認 | `test/gateway-flow.test.js` 替身：`macaroonTicket.create` 覆寫不報錯、未模擬 Outbox 重放與多實例；`src/redis/test.js` 需真實 Redis | — | 既有 67 項測試結構上無法發現 CR-ISS-01、CR-LED-01、CR-WK-01、CR-SET-02 | TASK-TST-01、TASK-TST-02 |

### 6.9 嚴重度調整紀錄

| ID | 調整 | 理由 |
|----|------|------|
| CR-LED-02 | P0 → P1 | 觸發需 Redis 遺失＋執行重建，而重建目前無法執行；修好建構式即回到 P0，因此 TASK-BE-12 依賴 TASK-BE-02 |
| CR-LED-04 | P1 → P2 | 只影響 PG 供應商 pending；出金不讀此欄位 |
| CR-ISS-02 | P1 → P2 | 需行程崩潰或罕見步驟失敗 |
| CR-SIG-01 | P0 → P1 | 角色制 poster 正常時先上鏈扣款；但列為 F16 的前置條件 |
| CR-IDX-01 | P1 → P2 | 不影響資金與活躍狀態 |
| CR-IDX-02 | P1 → P0 | 有具體且屬協議正常操作的觸發者（Exit），影響為入金永久不入帳 |
| CR-WD-01 | 維持 P0，加註條件 | 影響由「重複入帳」修正為「熱帳本超額入帳」；成立需 Indexer 未標記完成 |

### 6.10 已排除的疑點

| # | 疑點 | 排除依據 |
|---|------|---------|
| X-01 | Redis 結算（Lua settle）被 Outbox 重放而重複套用 | 有 `idempotent:settle` 鍵，重放回傳 `ALREADY_SETTLED`（`luaScripts.js:32-50`） |
| X-02 | ethers 接受 high-s 簽名 | 上一輪實測 ethers v6 拒絕 |
| X-03 | Outbox 與稽核的 BigInt 序列化失敗 | `serializeBigInt`（`core/db.js:43-59`） |
| X-04 | API 地址大小寫與 PG 主鍵不一致 | `validateAddressParam` 正規化為 checksum（`middlewares/index.js:104-111`）；Redis key 一律小寫（`keyBuilder.js:29`） |
| X-05 | workers 未設定 Vault 時 `isNonceUsed` 回傳 false 導致全部回收 | `validate("worker")` 要求 `VAULT_ADDRESS`（`config.js:135-137`）；RPC 錯誤路徑仍成立，歸入 CR-WD-01 |
| X-06 | 覆寫圈存 hash 欄位可竄改結算金額 | Lua settle 使用呼叫端傳入的 PG 金額，不讀 hash 欄位 |
| X-07 | `ReentrancyGuard` 佔用 slot 造成升級衝突 | OZ 5.6.1 使用 ERC-7201 命名空間（`ReentrancyGuard.sol:36-37`）；layout 中不出現 |
| X-08 | 出金告警閾值會拋錯中斷出金 | 只寫告警，不拋錯（`signer/index.js:125-138`） |

---

## 7. F1~F15 重新核實

`X402_Interface_Design.md` §12.0 與 §15.2 的「已修復」為歷史宣稱；下表是本輪依程式與本輪測試重新判斷的結果。

| F | 原宣稱 | 本輪核實方式 | 結論 | 殘留或衍生問題 |
|---|--------|-------------|------|---------------|
| F1 | 已修復：新增 `postSettlementBatch` | 讀 `Vault.sol:206-255`；本輪 `forge test` 中 Vault 結算與供應商出金測試通過 | 功能缺口已補 | 設計衍生 F16、CR-SET-01、CR-SET-02（PoC） |
| F2 | 已修復：爭議需雙簽 | 讀 `Dispute.sol:101-156`；本輪 `forge test` 通過 | 「無憑證虛構爭議」已阻擋 | 金額只受 `maxCap` 限制，可對未付款憑證求償（F20，PoC）；64-byte 簽名（CR-SIG-01） |
| F3 | 已修復：解質押與爭議互鎖 | 讀 `Registry.sol:155-170` | **部分有效** | 只檢查「當下」爭議；冷卻 7 天短於爭議窗口，PoC `test_CR_REG_02_*` 為反例 |
| F4 | 測試網暫緩 | 讀全部 `_authorizeUpgrade` 與 owner 函式 | 仍存在；使用者決策測試網不加 timelock | 範圍比原描述大：即時換角、換出金簽署者、加代幣、換 paymaster（CR-VLT-03、CR-VLT-01、CR-PGW-01，皆有 PoC） |
| F5 | 已實作（只見於 `Refactor_Plan_Pure_Payment.md`）：pubKey 選填、事件、常數 | 讀 `Registry.sol:88`（長度 0 或 32） | 已實作 | 設計文件 §12.0 與 §15.2 缺 F5 條目（文件缺漏，TASK-DOC-01） |
| F6 | 已修復：移除 `executeExternalPayment` | `grep` 只剩註解；路由固定回傳 `FEATURE_DISABLED` | 已修復 | YAML 仍列此端點（標 deprecated） |
| F7 | 已修復：改用 `debitUserToTreasury` | 讀 `Vault.sol:308-318`；invariant 通過 | 資金去向已修 | 沒有使用者授權與上限（CR-PGW-01，PoC）；後端未同步（CR-IDX-04）；`Vault.sol:18` 註解仍提及已移除的 `debitUser` |
| F8 | 已修復：凍結改為 Set | 讀 `disputeService.js:37-76`（`sadd`／`srem`／`scard`） | 已修復 | 凍結語意仍為全部出金（F18-3）；爭議改寫憑證狀態（CR-DSP-02） |
| F9 | 已修復：報銷需見證者、冪等、金額鎖定 | 讀 `Solver.sol:254-283` | 已修復 | 不檢查 USDC 實際到帳（CR-XC-02） |
| F10 | 已修復：扣帳額＝實際轉出額 | 讀 `Solver.sol:175-252` | 已修復 | — |
| F11 | 接受：無 `__gap` | 本輪 `forge inspect` storage layout（§5.4） | 接受成立（皆為 leaf 合約，OZ 基底使用命名空間） | 新增升級約束：F16~F20 提議刪除的變數必須保留 slot |
| F12 | 已修復：重建時還原結算冪等鎖 | 讀 `recovery.js:317-350`；**實際執行** `recovery.js --dry-run` | **實質未生效**：腳本載入即失敗（CR-OPS-02） | 重建的餘額資料來源錯誤（CR-LED-02） |
| F13 | 已修復：附署者改為有效集合 | 讀 `Dispute.sol:269-290`、`ExitManager.sol:209-230`；本輪 `test_F13_*` 通過 | 已修復 | 兩份集合須同步輪換（F17 提議集中） |
| F14 | 已修復：RPC 失效時拒絕出金 | 讀 `withdrawService.js:67-80` | 該處已修復 | 同類 fail-open 仍在 `chain.isNonceUsed`（回傳 false），由 reclaimCron 使用（CR-WD-01） |
| F15 | 已修復：新增 reclaimCron | 讀 `reclaimCron.js` 全檔；隔離重現 | **已實作但有缺陷** | CR-WD-01、CR-WD-02、CR-WD-04、CR-LED-01、CR-LED-03；檔內「fail-closed」註解與 helper 行為不符 |

---

## 8. F16~F20 修正草案審查（`Defect_Fix_Plan.md`）

`Defect_Fix_Plan.md` 的 7 項決策尚未取得使用者決定，以下審查把它當**提案**，不視為已核准。審查項目依任務要求：是否消除問題、是否依賴未保存資料、是否新增信任／鎖死／DoS、gas 與 storage 成本、歷史遷移、缺少的 API／Indexer／worker／測試。
建議的修改列為「審查建議」，只寫在本文件，`Defect_Fix_Plan.md` 本身未修改。

### 8.1 F16：結算改為逐筆三方簽名

| 審查面向 | 結論 |
|---------|------|
| 是否消除原問題 | **是**。使用者扣款上界（I2）、逐筆冪等（I3，同時消除 CR-SET-02 的鏈上重複扣款）、逐筆跳過（I4，消除 CR-SET-01 的整批卡死）三者都會成立 |
| 依賴未保存資料 | **是**。PG 沒有保存供應商的 `UsageReport` 簽名與 `reportedAt`（`settlementService.js` 只存 `actualAmount`、`settledAt`），升級時已 SETTLED 未上鏈的項目**無法**以新格式上鏈。現行 `nonce = keccak(uuid) mod 2^64` 是隨機值，位元圖每筆都落在新 word（約 22,100 gas），不影響正確性但成本高 |
| 新增的信任或風險 | ① **供應商自選金額**：無須許可代送下，供應商可另簽一份較高金額（≤ maxCap）的 UsageReport 搶先上鏈；Gateway 卻已依較低金額退回使用者熱帳本，造成使用者被多扣與帳本分歧。② **跳過後的沖銷未定義**：被永久跳過（如餘額不足、超過寬限）的項目，鏈下已扣使用者、已記供應商 pending，草案沒有規定反向處理。③ **pause 不對稱**：若新函式保留 `whenNotPaused`，CR-VLT-04 依舊。④ **64-byte 簽名**：未正規化的合法憑證會被 `INVALID_USER_SIG` 跳過 |
| Gas／storage | 每筆約 30,000~35,000（草案估計，**未實測**）；Merkle root 每批一個 SSTORE；鏈上建樹需 O(n) 記憶體 |
| 歷史遷移 | 需排空：停簽發 → 等 TTL＋寬限 → 以舊函式上鏈所有 SETTLED → 撤銷 `ROLE_SETTLEMENT`；`_postedBatches` 保留 slot |
| 缺少的配套 | PG 保存供應商簽名與 `reportedAt`（應**提前**在階段 1 開始保存）；鏈下沖銷規則；Indexer 逐筆事件 handler；`isLockSettled` 對帳；nonce 改為交易內遞增配發；測試補「供應商雙簽」「暫停時仍可結算」「64-byte 正規化後可結算」 |

**審查建議**：

1. 兩階段代送：`expiresAt + SETTLEMENT_GRACE` 之前只接受附 **Gateway 結算附署**（Gateway 對 `(macaroonId, actualAmount)` 簽名）的項目；寬限期之後才接受只有供應商簽名的項目，作為 Gateway 失聯時的退路（D14）。
2. 同一 `macaroonId` 存在兩份不同金額的供應商簽名，構成可客觀驗證的「雙簽證據」，納入 F18 的爭議類型並可罰沒。
3. 結算紀錄的資料結構二選一（D13）：草案的「nonce 位元圖＋每批 Merkle root」，或「以 `macaroonId` 為鍵存 `(actualAmount, postedAt, provider)`」。後者每筆約多 20,000 gas（L2 上可忽略），但同時提供防重放、`isLockSettled` 與 F20 的直接查證，不需要 Merkle 基礎設施。**建議後者**。
4. 0 元項目不上鏈：鏈下直接全額退回，不進批次（與 TASK-BE-04 一致）。
5. 逐筆簽名結算不受 pause 影響（D16）。

### 8.2 F17：憑證改為 ECDSA 附署

| 審查面向 | 結論 |
|---------|------|
| 是否消除原問題 | **是**。供應商只需公開的附署者集合即可本地驗證，不再需要 root key |
| 依賴未保存資料 | 否。使用者簽名與附署都已保存；需要新增 `macaroonIdHash`（bytes32）欄位以便由鏈上 ID 反查 |
| 新增的信任或風險 | 仍是持有者憑證（與現況相同）；附署者集合集中到 Vault 後，ExitManager 改為跨合約讀取。`PaymentPayload.payload` 多一個 `gatewayAttestation` 欄位，標準 x402 SDK 會忽略，供應商需使用參考驗證程式 |
| Gas／storage | Vault 新增附署者 mapping（附加）；Dispute、ExitManager 原變數保留 slot |
| 歷史遷移 | 進行中的 HMAC 憑證最長 1 小時；可停簽 1 小時或雙軌並行 |
| 缺少的配套 | `/x402/verify` 改為比對伺服器端 requirements（CR-API-01）；`/x402/settle` 不再依賴 `macaroonUuid`；`/x402/supported` 回傳附署者；供應商參考驗證程式與跨語言向量；入口簽名正規化（CR-SIG-01） |

### 8.3 F18：爭議賠付、期限、凍結與保證金

| 審查面向 | 結論 |
|---------|------|
| 是否消除原問題 | **是**，可消除 CR-VLT-02（退款不再 revert）、CR-REG-01（罰沒款有去向）、CR-DSP-01 的無期限問題 |
| 依賴未保存資料 | 補償額上限依賴 F20 的實付額 |
| 新增的信任或風險 | ① `Registry.compensate → Vault.depositFor` 需處理 approve 與轉帳失敗。② 保證金從使用者 Vault 餘額保留：已 Exit 清空的使用者需先入金才能爭議（可接受，需寫明）。③ 仲裁逾時預設結果直接決定 owner 缺席時誰吃虧（D1）。④ **CR-REG-02 未處理**：冷卻期仍短於爭議窗口 |
| Gas／storage | `DisputeInfo` 末端附加三欄（安全）；新增 `_activeDisputedAmount`、`_bondHeld` |
| 歷史遷移 | 升級前讓進行中爭議結案；舊 `DisputeInfo` 新欄位為 0，需定義為「舊規則結案」 |
| 缺少的配套 | Indexer 新事件與供應商熱帳本扣減（CR-LED-06）；**憑證狀態處理（CR-DSP-02，草案未提）**；爭議 API；供應商出金改為保留爭議金額；裁決一致性檢查（REJECTED 不得退款、`slashAmount` 只在 `REFUND_AND_SLASH` 非零）；冷卻期內不得重新啟用（CR-REG-03） |

**審查建議**：`completeUnstake` 另需滿足「該供應商最後一筆鏈上結算時間＋`DISPUTE_WINDOW` 已過」（F16 的逐筆紀錄可提供 `lastSettledAt[provider]`），或把冷卻期改為 ≥ `DISPUTE_WINDOW + SETTLEMENT_GRACE`。

### 8.4 F19：批次毒化與 Exit 競態

| 審查面向 | 結論 |
|---------|------|
| 是否消除原問題 | 批次毒化由 F16 逐筆跳過消除；Exit 競態由「Exit 期間停簽＋挑戰涵蓋已結算未上鏈＋`challengePeriod > SETTLEMENT_GRACE`」消除 |
| 草案主張核對 | 「挑戰已結算未上鏈的圈存不會重複扣款」成立：`finalizeExit` 付 `min(claimable, 餘額)`。挑戰以 `maxCap` 計，使用者可能少領 `maxCap − actual`，差額留在 Vault 可再次領取，不是資金損失 |
| 依賴 | Indexer 必須可靠處理 `ExitRequested`（CR-IDX-02 修好前不可靠） |
| 新增的風險 | 停簽標記存在 Redis，遺失時需能從 PG 的 Exit 鏡像重建；pause 不對稱（CR-VLT-04）草案未處理 |
| 缺少的配套 | 建議以 Vault 的 `BalanceAdjusted` 取代單獨監聽 `GasPaidFromBalance`：同一合約、同一水位，可同時涵蓋 Gas 扣款與跨鏈入帳；CR-DSP-02；挑戰服務改為事件驅動（CR-WK-02） |

### 8.5 F20：爭議金額綁定實際結算額

| 審查面向 | 結論 |
|---------|------|
| 是否消除原問題 | **是**，PoC `test_F20_*` 的零成本求償路徑會被擋下，求償上限變為實付額 |
| 依賴 | F16 的鏈上結算紀錄；Merkle 方案還依賴葉節點順序的確定性與 Indexer 保存葉節點 |
| 新增的風險 | 窗口改從 `postedAt` 起算，poster 延遲會延長窗口（有利使用者、增加供應商曝險）；OVERCHARGE 若沒有鏈上可驗證據，仍依賴人工仲裁（建議加入 §8.1 的雙簽證據） |
| 歷史遷移 | F16 之前上鏈的結算沒有逐筆紀錄，無法以新規則爭議。測試網可接受「舊結算不可爭議」；若要保留，需在舊窗口（14 天）結束前保留舊介面（D21） |
| 缺少的配套 | 證明或紀錄查詢 API；Indexer 葉節點或紀錄表；測試 |

### 8.6 草案整體

- 合約實作順序（Vault → Registry → Dispute → ExitManager）合理。
- 草案未列入但屬於前置條件的後端工作：簽名正規化（TASK-BE-06）、保存供應商簽名與 `reportedAt`（TASK-BE-15 第一步）、熱帳本冪等與權威化（TASK-BE-01/02）、爭議狀態分離（TASK-BE-07）。沒有這些，F16 上線後鏈下帳與鏈上逐筆紀錄仍會分歧。
- 草案 §5 把「部署腳本、真實環境整合測試」排除在範圍外；本文件把它們排在階段 0，因為 F16~F20 的驗收需要它們。

---

## 9. 跨層一致性對照

欄位：需求 → 合約函式 → 事件／ABI → 服務／worker → DB／Redis → API → 前端 → 驗證證據。「不一致」欄列出本輪找到的斷點。

| 需求 | 合約函式 | 事件／ABI | 服務／worker | DB／Redis | API | 前端 | 驗證 | 不一致 |
|------|---------|----------|-------------|-----------|-----|------|------|--------|
| 入金 | `Vault.deposit`、`depositToken` | `Deposit(user, token, amount)`；topic 與 indexed 旗標一致 | Indexer `onDeposit`、Outbox `BALANCE_CREDITED` | PG `User`、`OnChainTransaction(DEPOSIT)`；Redis available | `GET /user/:a/balance` | A4 顯示；C 入金操作 | forge Vault 測試；Indexer 替身測試；無整合 | 入帳兩次（CR-LED-01）；忽略 `token`（CR-VLT-01） |
| 供應商註冊與發現 | `Registry.registerProvider` | `ProviderRegistered` 一致 | `onProviderRegistered` | PG `Provider`；Redis 活躍集合、metadata | `GET /providers*` | A5 | forge Registry 測試；替身測試 | `tags` 恆為空、OpenAPI 未抓取（前端 B6，選配） |
| 供應商更新與解質押 | `updateProvider`、`initiateUnstake`、`completeUnstake` | 三個事件一致 | 對應 handler | PG、Redis | 同上 | A5、A6 | forge | 冷卻期可重新啟用（CR-REG-03、CR-IDX-06） |
| 罰沒 | `Registry.slash` | `ProviderSlashed`：鏈上 `disputeId` indexed，後端 ABI 未標 | `onProviderSlashed`（從未被呼叫） | PG `stakeAmount`、`TreasuryLedger` | `/providers` | A5 | 本輪 ABI 比對與 `processLog` 重現 | **ABI 不一致**（CR-IDX-01）；罰沒款不在國庫卻記國庫收入（CR-REG-01） |
| 圈存授權格式 | `X402Types.LockAuthorization`（Dispute、ExitManager 使用） | — | `core/eip712.js` | PG 簽名欄位 | `POST /auth/macaroon/prepare`、`/auth/macaroon` | 本階段無（Agent 端） | `eip712-vector.test.js` 9 項（本輪通過） | 簽名長度接受範圍不同（CR-SIG-01） |
| 用量回報格式 | `X402Types.UsageReport`（目前鏈上未使用） | — | `settlementService` | PG `SETTLED`，**未存簽名與 reportedAt** | `POST /provider/report*` | 無 | 向量測試；替身流程測試 | F16 需要的資料未保存（§8.1） |
| x402 facade | 同 LockAuthorization | — | `routes/index.js` `_x402Verify` | Redis 可用餘額 | `/x402/verify`、`/settle`、`/supported` | 無 | 未見對應測試 | 不比對 requirements、依賴非標準 `macaroonUuid`（CR-API-01） |
| 結算上鏈 | `Vault.postSettlementBatch` | `SettlementPosted(root indexed, …)` 一致；無逐筆事件 | `settlementPoster`、`onSettlementPosted` | PG `SettlementBatch`、憑證 `settlementBatchId` | `GET /settlement/batches*` | 本階段無 | `computeBatchRoot` 單元測試；forge | 鏈上無逐筆紀錄，PG 是唯一對應來源（CR-SET-02） |
| 出金 | `Vault.userWithdraw`、`providerWithdraw` | `UserWithdrawn`／`ProviderWithdrawn(…, nonce)` 一致 | `withdrawService`、`_finalizeWithdrawTx`、`reclaimCron` | PG `OnChainTransaction`（無 nonce）；Redis | `POST /user/:a/withdraw`、`/provider/:a/withdraw` | C | forge；後端只測閾值設定 | 事件帶 nonce 但後端不用（CR-WD-02）；`WithdrawRequest` 型別未集中、無跨語言向量；`WithdrawProof` 後端簽署與鏈上驗證之間也無跨語言向量 |
| 爭議 | `Dispute.*`、`Vault.executeDisputeRefund`、`Registry.slash` | `DisputeOpened`、`EvidenceSubmitted`、`DisputeResolved`、`DisputeAutoResolved` 一致；`DisputeRefundExecuted` 無 handler | 對應 handler | PG `Dispute`、`DisputeEvidence`、憑證 `DISPUTED`；Redis 凍結集合 | 無（YAML 有 5 條路徑） | C | forge Dispute 測試；替身測試 | Enum 三層一致（Solidity／Prisma／`abis.js`）；`MacaroonStatus.DISPUTED` 註解寫「已結算但正在爭議中」，實作也套用到 LOCKED（CR-DSP-02）；期限以本地時間估算（CR-IDX-05） |
| Exit | `ExitManager.*`、`Vault.executeExit` | 四個 Exit 事件與 `ExitExecuted` 一致；`ExitFinalized`／`Cancelled` 無 handler | handler 只寫 log；`exitChallenger` | 無 PG 鏡像；Redis 扣 available | 無（`/exit/*` 只有規格） | C | forge ExitManager 測試；替身測試 | 外鍵停擺（CR-IDX-02）；挑戰範圍（CR-WK-02） |
| Gas 代付 | `PaymentGateway.deductGasFromBalance` | `GasPaidFromBalance`（合約未監聽）、Vault `BalanceAdjusted`（無 handler） | 無 | 無 | 無 | 無 | forge PaymentGateway 測試 | 熱帳本不同步（CR-IDX-04）；無授權（CR-PGW-01） |
| 跨鏈入金 | `Solver.fulfillIntent` → `CrossChainSettlement.solverDeposit` → `Vault.creditUser` | `SolverFulfilled`、`SolverFunded`、`CctpMessageProcessed` 一致；`BalanceAdjusted` 無 handler | 無 handler | PG Solver 相關表未使用 | 無（`/admin/solvers*` 只有規格） | 無 | forge Solver 測試與 invariant | 使用者鏈上有錢、熱帳本沒有，且可能沒有 User 列（觸發 CR-IDX-02） |
| 治理 | 各 setter、`pause`、`upgradeToAndCall` | 多數有事件，後端皆未監聽 | 無 | 無 | 無 | 無 | 部分 forge 測試 | 特權變更不可見（§5.4） |
| 鏈與合約設定 | — | — | `core/config.js`（預設 Sepolia） | — | `/x402/supported`（caip2）；`/health` 無 chainId | A1 需要 `/meta` | 無 | 前端已決定 Base Sepolia（TASK-OPS-02） |
| 同步進度 | — | — | `IndexerCursor` | PG | 無 | A7 需要 `/meta` 的 Indexer 進度 | 無 | 前端 B2 |

---

## 10. 任務規劃

### 10.1 缺陷嚴重度與實作階段

兩者分開判斷：嚴重度取該任務所處理缺陷中最高者；實作階段取決於相依與決策。**排在後面的階段不代表風險較低**——例如 F16 嚴重度最高之一，但必須等決策與前置工作才能動工。

| 階段 | 目標 | 進入條件 | 是否需要決策 |
|------|------|---------|-------------|
| 0 | 驗證與部署基礎：能重現缺陷、能部署、能遷移 | 無 | 否 |
| 1 | 後端資金正確性止血（不動合約） | 階段 0 的整合環境可用（TASK-TST-01）；schema 變更需 TASK-OPS-01 | 否 |
| 2 | 帳本權威、恢復、同步完整性、介面正確性 | 階段 1 的 P0 完成 | D8、D18、D20 |
| 3 | 合約重設計（F16~F20 與合約層 CR）及後端配套 | 階段 2 的帳本權威完成；D1~D7、D9~D11、D13~D16、D21 已決定 | 是 |
| 4 | 維運強化與主網門檻 | 可與階段 2、3 並行 | D17 |

| TASK | 處理的發現 | 最高嚴重度 | 階段 | 工作量 | 前置任務 |
|------|-----------|-----------|------|--------|---------|
| TASK-TST-01 真實整合測試環境 | CR-TST-01 | P1（P0 驗證前提） | 0 | M | — |
| TASK-TST-02 PoC 轉為回歸測試 | 全部 | 依附各任務 | 0~3 | M（分散） | 各修正任務 |
| TASK-TST-03 跨層一致性自動檢查 | CR-IDX-01、CR-API-03、CR-GOV-01 | P2 | 0 | M | — |
| TASK-OPS-01 Prisma baseline migration | CR-OPS-01 | P1 | 0 | S~M | — |
| TASK-OPS-02 鏈設定對齊 Base Sepolia | §9 設定 | P1 | 0 | S | TASK-SC-09 |
| TASK-SC-09 部署腳本與角色佈線 | CR-GOV-01、前端 B4 | P1 | 0 | M | — |
| TASK-BE-01 熱帳本單次套用 | CR-LED-01/03/07、CR-WK-01、CR-SET-05 | **P0** | 1 | M | TST-01 |
| TASK-BE-03 簽發 UUID 綁定 | CR-ISS-01 | **P0** | 1 | S~M | TST-01 |
| TASK-BE-04 結算組批正確性 | CR-SET-01/02/03 | **P0** | 1 | M | TST-01、OPS-01 |
| TASK-BE-05 出金 nonce 與回收 | CR-WD-01/02/04 | **P0** | 1 | M | OPS-01、BE-01 |
| TASK-BE-06 簽名正規化 | CR-SIG-01 | P1（F16 前置） | 1 | S | — |
| TASK-BE-07 爭議狀態與結算資格分離 | CR-DSP-02、CR-LED-06 | **P0** | 1 | M | OPS-01、BE-01 |
| TASK-BE-18 保存結算證據 | F16 遷移前置（§8.1） | P1 | 1 | S | OPS-01 |
| TASK-IX-01 事件 ABI 由產物產生 | CR-IDX-01 | P2 | 1 | S | TST-03 |
| TASK-IX-02 Indexer 事件處理表與死信 | CR-IDX-02、CR-LED-05 | **P0** | 1 | M | OPS-01 |
| TASK-IX-05 起始區塊與回填 | CR-IDX-07 | P1 | 1 | S | SC-09 |
| TASK-BE-09 CORS、`/meta`、port | CR-API-02、前端 B1~B3 | P1 | 1（與前端並行） | S~M | OPS-02 |
| TASK-BE-02 PG 權威帳本 | CR-LED-02/04/07、CR-ISS-02 | P1 | 2 | L | BE-01、OPS-01、D8 |
| TASK-BE-12 Redis 重建與三方對帳 | CR-OPS-02、CR-LED-02 | P1 | 2 | M | BE-02 |
| TASK-IX-03 重組處理與 L2 finality | CR-IDX-03 | P1 | 2 | M~L | IX-02、D20 |
| TASK-IX-04 補齊事件監聽與鏈上欄位 | CR-IDX-04/05/06、CR-LED-06 | P2（啟用 Gas 代付時 P1） | 2 | M | IX-02、OPS-01 |
| TASK-BE-08 x402 facade 正確性 | CR-API-01 | P1 | 2 | M | BE-03 |
| TASK-BE-10 API 衛生 | CR-WD-03、CR-SET-05、CR-API-02（限流鍵） | P2 | 2 | S | — |
| TASK-BE-11 Exit 挑戰服務完整性 | CR-WK-02、CR-SIG-01（批次過濾） | P1 | 2 | M | IX-02、IX-04、BE-06 |
| TASK-SC-01 F16 逐筆簽名結算 | F16、CR-SET-01/02/04 | **嚴重** | 3 | XL | BE-02、BE-06、BE-18、D13、D14、D16 |
| TASK-SC-02 F17 附署集中化 | F17 | 高 | 3 | M | SC-01（同次升級） |
| TASK-SC-03 F18 爭議賠付與期限 | F18、CR-VLT-02、CR-REG-01/02/03、CR-DSP-01 | 高 | 3 | L | SC-01、SC-05、D1~D3、D5 |
| TASK-SC-04 F19 Exit 與結算互動 | F19、CR-VLT-04 | P1 | 3 | M | SC-01、D4、D16 |
| TASK-SC-05 F20 爭議綁定結算紀錄 | F20 | 高 | 3 | M | SC-01、D13 |
| TASK-SC-06 PaymentGateway 授權化或停用 | CR-PGW-01 | P1 | 0（部署不授權）／3（程式） | S／M | SC-09、D10 |
| TASK-SC-07 單一資產 | CR-VLT-01 | P1 | 0（部署不加幣）／3（程式） | S | SC-09、D9 |
| TASK-BE-15 F16 後端配套 | F16、F19 | 嚴重 | 3 | L | SC-01、BE-18 |
| TASK-BE-16 F17 後端配套 | F17、CR-API-01 | 高 | 3 | M | SC-02、BE-08 |
| TASK-BE-17 爭議 API 與 F18／F20 後端配套 | F18、F20、CR-LED-06 | 高 | 3 | L | SC-03、SC-05、BE-07 |
| TASK-SC-08 治理可見性與升級檢查 | CR-VLT-03、CR-GOV-01、F4 | P1（timelock 為主網門檻） | 4（快照在 0） | M | TST-03、IX-04、D17 |
| TASK-SC-10 跨鏈修正或凍結 | CR-XC-01/02/03 | P2 | 4 | S（凍結）／L（修正） | D11 |
| TASK-BE-13 金鑰管理與角色分離 | CR-SIG-03 | P2（主網門檻） | 4 | M | — |
| TASK-BE-14 結算吞吐與排程 | §4.5 吞吐上限 | P2 | 4 | S | BE-04 |
| TASK-OPS-03 監控、告警與基礎設施 | §4.6 | P2 | 4 | M | IX-02、BE-12 |
| TASK-DOC-01 文件同步 | CR-API-03、F5、§7 文件缺漏 | P2 | 隨各任務 | S | — |

### 10.2 相依關係與平行化

```mermaid
flowchart LR
  subgraph S0[階段 0]
    TST01[TST-01 整合環境]
    TST03[TST-03 一致性檢查]
    OPS01[OPS-01 migration]
    SC09[SC-09 部署腳本]
    OPS02[OPS-02 鏈設定]
  end
  subgraph S1[階段 1]
    BE01[BE-01 熱帳本冪等]
    BE03[BE-03 UUID 綁定]
    BE04[BE-04 組批]
    BE05[BE-05 出金 nonce]
    BE06[BE-06 簽名正規化]
    BE07[BE-07 爭議狀態]
    BE18[BE-18 保存結算證據]
    IX01[IX-01 ABI 產生]
    IX02[IX-02 事件處理表]
    IX05[IX-05 起始區塊]
    BE09[BE-09 CORS/meta]
  end
  subgraph S2[階段 2]
    BE02[BE-02 PG 權威帳本]
    BE12[BE-12 重建與對帳]
    IX03[IX-03 重組]
    IX04[IX-04 補齊事件]
    BE08[BE-08 x402]
    BE11[BE-11 挑戰服務]
  end
  subgraph S3[階段 3]
    SC01[SC-01 F16]
    SC02[SC-02 F17]
    SC03[SC-03 F18]
    SC04[SC-04 F19]
    SC05[SC-05 F20]
    BE15[BE-15 F16 後端]
    BE16[BE-16 F17 後端]
    BE17[BE-17 爭議後端]
  end
  TST01 --> BE01 & BE03 & BE04
  OPS01 --> BE04 & BE05 & BE07 & BE18 & IX02
  SC09 --> OPS02 --> BE09
  SC09 --> IX05
  TST03 --> IX01
  BE01 --> BE05 & BE07 & BE02
  BE02 --> BE12
  IX02 --> IX03 & IX04 & BE11
  BE03 --> BE08
  BE06 --> BE11 & SC01
  BE18 --> SC01
  BE02 --> SC01
  SC01 --> SC02 & SC04 & SC05 & BE15
  SC05 --> SC03
  SC02 --> BE16
  SC03 --> BE17
  BE07 --> BE17
```

**可平行的工作群**（檔案衝突低）：

| 群組 | 任務 | 主要檔案 |
|------|------|---------|
| 合約與部署 | SC-09、TST-03 的 layout 快照 | `foundry/script/`、`foundry/storage-layout/` |
| 資料庫 | OPS-01 | `Backend/prisma/` |
| 簽發與 API | BE-03、BE-06、BE-09 | `issuanceService.js`、`core/eip712.js`、`api/server.js` |
| 結算 | BE-04 | `workers/settlementPoster.js` |
| 帳本與 Indexer | BE-01、BE-07、IX-02（同時修改 `indexer/handlers.js`，建議依 BE-01 → IX-02 → BE-07 的順序合併） | `indexer/`、`workers/outboxWorker.js`、`redis/` |
| 出金 | BE-05（在 BE-01 合併後） | `withdrawService.js`、`reclaimCron.js` |

**關鍵路徑**：TST-01 → BE-01 → BE-02 → SC-01 → SC-05 → SC-03 → BE-17。前端 A 的關鍵路徑：SC-09 → OPS-02 → BE-09，並需 BE-01、IX-02、IX-05 完成後畫面數字才可信（§13）。

### 10.3 任務詳細規劃

每個任務依 13 項欄位撰寫。檔案路徑後標「提案」者為新檔；函式、欄位、事件、端點、錯誤碼凡是目前不存在的，一律為提案。

#### 階段 0

##### TASK-TST-01 真實整合測試環境

1. **對應**：CR-TST-01；為所有 P0 修正提供「修正前失敗、修正後通過」的真實證據。
2. **現況與預期**：後端 67 項測試全用替身（`test/gateway-flow.test.js` 的替身不模擬主鍵衝突、Outbox 重放與多實例）；`src/redis/test.js` 需真實 Redis 且不在 `npm test` 內；沒有 compose 檔。預期：一條命令啟動 PostgreSQL、Redis（AOF 開啟）與 anvil，套用 migration、部署合約，執行整合測試。
3. **根因與理由**：替身與真實行為不同，使 CR-ISS-01、CR-LED-01、CR-WK-01、CR-SET-02 在既有測試中結構上不可見。
4. **推薦與替代**：推薦 `docker compose`（PostgreSQL 16、Redis 7）＋ anvil 子行程。替代一：testcontainers（同樣需要 Docker API）；替代二：WSL 原生安裝（需 sudo）；替代三：只在 CI 的 service containers 執行（本機無 Docker 權限時）。取捨：compose 最直接，但本機需 Docker Desktop 權限；CI 方案不受本機限制。
5. **檔案、函式與介面（提案）**：`Backend/docker-compose.test.yml`；`Backend/test/integration/harness.js`（`startStack()`、`resetDb()`、`deployContracts()`、`stopStack()`）；`Backend/test/integration/*.int.test.js`；`package.json` 新增 `test:int`（不改 `npm test`，避免無 Docker 環境失敗）；`.github/workflows/backend-integration.yml`。
6. **實作步驟**：
   1. compose 定義 `postgres:16`、`redis:7 --appendonly yes`，對外埠避開 3000。
   2. harness：`prisma migrate deploy`（OPS-01 前暫以 `prisma db push`），再套用 CHECK 約束 SQL。
   3. 啟動 `anvil`，執行 TASK-SC-09 的部署腳本取得地址並寫入測試環境變數。
   4. 以真實 ioredis 與 `PrismaPg` 載入服務、workers、Indexer（設定小輪詢間隔）。
   5. 把附錄 B 的 13 個情境改寫為整合測試；先在**未修正**的程式上執行，保存失敗輸出作為基準。
   6. 把 `src/redis/test.js` 納入 `test:int`。
   7. 建立 CI 工作流程。
7. **連動**：無產品介面變更。
8. **相依與平行**：部署腳本（SC-09）與 migration（OPS-01）可並行開發，harness 先用暫代方案；與所有後端任務並行。
9. **歷史資料**：不適用（測試資料庫每次重建）。
10. **測試**：`docker compose -f docker-compose.test.yml up -d`，`npm run test:int`。預期在未修正程式上：LED-01a、LED-01b、ISS-01、SET-01、SET-02、WD-01、WD-04、IDX-02、LED-07、DSP-02 對應測試**失敗**，`src/redis/test.js` 通過。
11. **驗收**：CI 可重現；失敗基準存檔；之後每個 P0 任務的 PR 附上對應整合測試由失敗轉為通過的紀錄。
12. **部署與風險**：只影響測試。剩餘風險：anvil 不重現 L2 sequencer 與重組行為（IX-03 另以 fork 或人工注入測試）。
13. **工作量與未決**：M。前提：可取得 Docker 權限或使用 CI。未決：是否改用 `node:test`（建議沿用現有自製 runner 以降低變動）。

##### TASK-TST-02 PoC 轉為回歸測試

1. **對應**：附錄 A 的 18 個合約 PoC、附錄 B 的 13 個情境；涵蓋全部有重現證據的 CR 與 F16、F20。
2. **現況與預期**：PoC 只存在於本次審查的暫存目錄（原始碼保存於本文件附錄）。預期：每個 PoC 在其修正任務的同一個 PR 中改寫為「斷言修正後行為」的測試。
3. **根因與理由**：既有測試多為正向案例；`X402_Interface_Design.md` §15.4 的「暫時還原修法確認測試會失敗」做法應延續。
4. **推薦與替代**：推薦合約側新增 `foundry/test/Regression.t.sol`，測試名稱帶 CR／F 編號；後端放入 TST-01 的整合測試。替代：散入各合約既有測試檔。取捨：集中檔案便於做缺陷重現驗證與追蹤。
5. **檔案（提案）**：`foundry/test/Regression.t.sol`；`Backend/test/integration/regression.int.test.js`。
6. **實作步驟**：
   1. 每個修正任務的 PR 先加入對應測試，並在父提交上執行確認失敗（附在 PR 說明）。
   2. 修正後確認通過。
   3. 依 §15.4 慣例，暫時還原修法確認測試會失敗，再還原。
7. **連動**：無。
8. **相依與平行**：依附各修正任務。
9. **歷史資料**：不適用。
10. **測試**：`forge test --match-contract Regression -vv`；`npm run test:int -- regression`。預期修正後全部通過。
11. **驗收**：§6 每個「已重現」的 CR 至少一個回歸測試，名稱可對應 ID。
12. **部署與風險**：無。
13. **工作量**：M，分散在各任務。

##### TASK-TST-03 跨層一致性自動檢查

1. **對應**：CR-IDX-01 的系統性成因、CR-API-03、CR-GOV-01（layout 快照）、§9 列出的格式不一致。
2. **現況與預期**：事件 ABI 手寫於 `src/chain/abis.js`；EIP-712 向量只涵蓋 `LockAuthorization` 與 `UsageReport`；沒有 OpenAPI 與路由比對；沒有 storage layout 快照。預期：任何一層單方面變更都會讓 CI 失敗。
3. **根因與理由**：跨層契約靠人工同步，本輪的 ABI 不一致即為例證。
4. **推薦與替代**：推薦四個離線腳本：事件 ABI 比對、EIP-712 向量擴充、OpenAPI 路徑比對、storage layout 快照比對。替代：OpenZeppelin Foundry Upgrades 外掛做 layout 檢查（需新增依賴與網路）。取捨：自寫腳本無外部依賴，但只檢查到 slot 層級。
5. **檔案（提案）**：`Backend/scripts/check-event-abi.js`（讀 `foundry/out/*.json` 與 `abis.js`，比對名稱、topic、indexed 旗標）；`Backend/scripts/check-openapi-routes.js`；`foundry/storage-layout/<Contract>.json`；`foundry/scripts/check-layout.sh`（`forge inspect <C> storageLayout --json` 與快照 diff）；擴充 `Backend/test/eip712-vector.test.js` 與 `foundry/test/X402TypesVector.t.sol`：加入 `WithdrawRequest`、`WithdrawProof`、`AuthQuery`、64-byte 與 65-byte 等價案例。
6. **實作步驟**：寫腳本 → 在目前程式上執行並確認抓到已知不一致 → 修正（IX-01）→ 加入 CI。
7. **連動**：無介面變更；`WithdrawRequest` 型別建議移入 `core/eip712.js`（與 BE-10 協調）。
8. **相依與平行**：無前置；IX-01 使用其結果。
9. **歷史資料**：不適用。
10. **測試**：在目前程式上執行，預期 ABI 腳本回報 `ProviderSlashed` 不一致、路由腳本回報 10 條未實作路徑、layout 腳本產生基準快照。
11. **驗收**：CI 對任一新不一致失敗。
12. **部署與風險**：無；剩餘風險：OpenAPI 只比對到路徑層級。
13. **工作量**：M。

##### TASK-OPS-01 Prisma baseline migration

1. **對應**：CR-OPS-01；是 BE-04、BE-05、BE-07、BE-18、IX-02、IX-04 的 schema 變更前提。
2. **現況與預期**：`prisma/migrations/` 只有 `001_check_constraints.sql`、`002_v2_upgrade.sql`，不是 Prisma 的目錄格式；`schema.prisma` 註解要求先 `migrate dev --name init` 再手動執行 SQL。預期：新庫與既有庫都能以 `prisma migrate deploy` 一致套用。
3. **根因與理由**：init migration 未提交；原始 SQL 不在 Prisma 追蹤中。
4. **推薦與替代**：推薦以 `prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script` 產生 `0000_baseline`，把 CHECK 約束轉為 `0001_check_constraints`；`002_v2_upgrade.sql` 是 v1 → v2 升級，只適用舊庫，改為獨立的手動升級文件。既有庫以 `prisma migrate resolve --applied` 標記。替代：繼續用 `db push`（無法追蹤，不建議）。
5. **檔案（提案）**：`Backend/prisma/migrations/0000_baseline/migration.sql`、`0001_check_constraints/migration.sql`、`migration_lock.toml`；更新 `setup_db.sh` 與 `Backend/README`。
6. **實作步驟**：
   1. 對每個既有環境執行 `prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma`，記錄差異。
   2. 產生 baseline 與 CHECK 約束 migration。
   3. 文件化兩種流程：新庫 `migrate deploy`；既有庫（差異為空時）`migrate resolve --applied 0000_baseline` 與 `0001_*`。
   4. 之後所有 schema 變更以 `migrate dev --create-only` 產生並人工審查 SQL。
7. **連動**：無 API 變更。
8. **相依與平行**：無前置；阻擋全部 schema 任務。
9. **歷史資料**：不重建既有庫；差異不為空時停止並人工處理，不得以 `migrate reset` 解決。
10. **測試**：空庫 `migrate deploy` 後 `migrate diff` 為空；以 `db push` 建立的模擬既有庫 `resolve --applied` 後再套用一個新 migration 成功。
11. **驗收**：兩種流程在 TST-01 環境驗證通過並寫入文件。
12. **部署與風險**：baseline 不改資料；剩餘風險：未知環境可能有手動漂移。
13. **工作量與未決**：S~M。未決：各既有環境是否已手動執行 001、002。

##### TASK-OPS-02 鏈設定對齊 Base Sepolia

1. **對應**：前端決策 2（Base Sepolia）；§9 的鏈設定不一致；與 Defect_Fix_Plan 決策 7 方向一致（該項本身仍待正式確認）。
2. **現況與預期**：`core/config.js` 預設 `CHAIN_ID=11155111`；`CONFIRMATIONS` 已有 84532。預期：範例設定與部署輸出為 84532、`eip155:84532`、Base Sepolia USDC 地址；啟動時檢查 RPC 的 `eth_chainId` 與設定一致。
3. **根因與理由**：前端決策後未同步後端。
4. **推薦與替代**：推薦只改範例設定與部署輸出，並加入啟動一致性檢查；不改程式預設值以免影響既有 Sepolia 環境。替代：直接改預設值。
5. **檔案、函式（提案）**：`Backend/.env.example`；`core/config.js` 或 `chain/index.js` 新增 `assertRpcChainId()`，並擴充既有 `verifyOnChainConstants`。
6. **實作步驟**：新增檢查 → 更新範例 → 文件說明「每條鏈使用獨立資料庫」（`User`、`Provider` 表不分鏈）。
7. **連動**：`/x402/supported` 的 network 值改變；前端 A1 依賴。
8. **相依與平行**：需要 SC-09 的地址輸出；與其他任務並行。
9. **歷史資料**：Sepolia 環境的資料不遷移，獨立保留。
10. **測試**：設定錯誤 chainId 時 API、workers、Indexer 啟動失敗；正確時通過。
11. **驗收**：`GET /v1/x402/supported` 回傳 `eip155:84532`；前端 A1 鏈檢查通過。
12. **部署與風險**：無資料風險。
13. **工作量**：S。

##### TASK-SC-09 部署腳本與角色佈線

1. **對應**：CR-GOV-01；前端 B4；TST-01 的前提；CR-PGW-01、CR-VLT-01、CR-XC-01/02 的部署層緩解。
2. **現況與預期**：`foundry/script/` 為空，角色設定只存在 `test/helpers/TestSetup.sol`。預期：一次部署 7 個合約、設定角色、驗證並輸出地址。
3. **根因與理由**：未實作；沒有可重現的部署就沒有真實驗收。
4. **推薦與替代**：推薦 `forge script`，由環境變數提供 owner、withdrawSigner、附署者、settlementPoster、挑戰期、證據期、minStake、USDC 地址；anvil 時自動部署 MockUSDC。**預設不授予** `ROLE_PAYMENT_GATEWAY` 與 `ROLE_CROSS_CHAIN`、不加 solver、不加第二種代幣（依 D9~D11 的推薦；決策改變時以旗標開啟）。替代：hardhat-deploy（多一套工具鏈，不建議）。
5. **檔案（提案）**：`foundry/script/Deploy.s.sol`、`foundry/script/ConfigureRoles.s.sol`、`foundry/deployments/<chainId>.json`（只含地址與參數）、`foundry/test/Deploy.t.sol`。
6. **實作步驟**：
   1. 部署順序：Registry → Vault → CrossChainSettlement → PaymentGateway → Solver → Dispute → ExitManager（皆 UUPS proxy）。
   2. 角色：`ROLE_DISPUTE` = Dispute、`ROLE_SETTLEMENT` = settlementPoster、`ROLE_EXIT` = ExitManager；Dispute 附署者；Registry 的 Dispute 地址。
   3. 腳本最後讀回全部角色與參數並 `require`，任何不符即失敗。
   4. 輸出地址 JSON；後端以環境變數或讀檔取得。
7. **連動**：後端設定；BE-09 的 `/meta` 回傳這些地址。
8. **相依與平行**：無前置；SC-01~07 完成後更新腳本。
9. **歷史資料**：既有部署不遷移。
10. **測試**：`anvil &`；`forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast`；`forge test --match-contract Deploy`。預期角色檢查全部通過，未授權角色為 `address(0)`。
11. **驗收**：anvil 與 Base Sepolia 各成功部署一次；Gateway 以輸出地址啟動成功。
12. **部署與風險**：重新部署即可回復；剩餘風險：owner 為 EOA（CR-VLT-03，測試網已接受）。
13. **工作量與未決**：M。未決：Base Sepolia USDC 地址、owner 帳戶由誰持有。

#### 階段 1

##### TASK-BE-01 熱帳本單次套用

1. **對應**：CR-LED-01、CR-LED-03、CR-LED-07、CR-WK-01、CR-SET-05（回報截止）。
2. **現況與預期**：入金、到期、回收、爭議退款各有「直接寫 Redis」與「Outbox 重放」兩條路徑，Redis 操作無冪等鍵；`RELEASE_FROM_LOCKED_SCRIPT` 無條件執行；Outbox 取鎖不在交易內；回報不檢查到期。預期：每個熱帳本變動恰好套用一次，與事件、Outbox、cron 的重試次數無關；到期後的回報被拒絕，且圈存一定由到期流程釋放。
3. **根因與理由**：同一副作用兩條路徑；Redis 腳本不知道「這個變動是否已套用」。
4. **推薦與替代**：推薦「單一路徑＋冪等鍵」：熱帳本變動只經 Outbox；每個寫入腳本接收冪等鍵並在同一個 Lua 腳本內 `SET NX` 檢查；釋放改為以 macaroonId 為單位（hash 存在才釋放，並檢查 `locked ≥ amount`）；Outbox 在交易內取鎖並以租約欄位防止多實例重複。回報加上 `now ≤ expiresAt`，圈存 hash 的 TTL 改為 `ttl + expiryCron 週期 + 緩衝`，使 hash 不會早於 PG 到期處理消失。
   替代一：保留直接路徑以降低延遲，但仍需同樣的冪等腳本，路徑多一條就多一個出錯點。替代二：直接做 TASK-BE-02 的帳本分錄投影（根本解，但工作量大）。取捨：BE-01 是 BE-02 之前的止血，範圍小、可先上線；入金反映延遲最多增加一個 Outbox 輪詢（1 秒）。
5. **檔案、函式與介面（提案）**：
   - `redis/luaScripts.js`：新增 `CREDIT_ONCE_SCRIPT(availKey, idemKey, amount, ttl)`、`RELEASE_LOCK_ONCE_SCRIPT(lockHashKey, availKey, lockedKey, idemKey, amount)`；保留舊腳本至移除完成。
   - `redis/services/balanceService.js`：`increaseAvailableOnce(address, amount, idemKey)`、`releaseLockOnce(macaroonId, address, amount)`。
   - `redis/services/providerService.js`：`increasePendingOnce(address, amount, idemKey)`。
   - `indexer/handlers.js`：`onDeposit`、`_closeDispute` 移除直接寫 Redis。
   - `workers/expiryCron.js:expireOne`、`workers/reclaimCron.js:reclaimOne`：移除直接寫 Redis；回收的 Outbox 酬載加 `role`。
   - `workers/outboxWorker.js:processBatch`：`$transaction` 內 `SELECT … FOR UPDATE SKIP LOCKED` 並寫入 `lockedUntil`（新欄位）後提交，副作用完成再標 `processed`；`handleEvent` 全部改用 `*Once` 介面，冪等鍵為 Outbox 事件 ID 或業務鍵（macaroonId、withdraw 列 ID）。
   - `api/services/settlementService.js:reportUsage`：到期檢查；新錯誤碼 `MACAROON_EXPIRED`（提案 `40905`，HTTP 409）。
   - `redis/services/macaroonService.js:createLock`：TTL 計算。
   - Outbox 酬載（提案）：`BALANCE_CREDITED { address, role: "user"|"provider", amount, reason, idempotencyKey }`；`MACAROON_EXPIRED` 加 `idempotencyKey = macaroonId`。
6. **實作步驟**：
   1. 在 TST-01 加入 LED-01a、LED-01b、LED-07、Outbox 並行與重放測試（先失敗）。
   2. 實作冪等 Lua 腳本與 service 介面，以 `src/redis/test.js` 在真實 Redis 驗證。
   3. 改寫 Outbox 取鎖與標記流程（schema 加 `lockedUntil`，經 OPS-01 產生 migration）。
   4. 移除各處直接寫入，改為只寫 Outbox。
   5. 回收酬載加 `role`，handler 依 role 呼叫對應介面。
   6. 回報到期檢查與 hash TTL 調整。
   7. 更新 `Redis_key_struct.txt`（新 key `x402:v1:applied:{key}`）與 Gateway_interface.yaml（新錯誤碼）。
7. **連動**：Redis 新 key；`OutboxEvent.lockedUntil` 欄位；API 新錯誤碼；無合約與事件變更。
8. **相依與平行**：需 TST-01 驗證、OPS-01（新欄位）。與 BE-03、BE-04、BE-06 並行；與 IX-02、BE-07 同改 `handlers.js`，建議先合併 BE-01。
9. **歷史資料**：既有 Redis 已含重複入帳與負的 locked。部署前停止 workers 與 Indexer、排空 Outbox；部署後以臨時校正腳本（提案 `scripts/rebuild-hot-ledger.js --dry-run`）依「鏈上餘額 − Σ LOCKED maxCap − Σ SETTLED 未上鏈 actual」推算每位使用者的可用與圈存，產生差異報告，人工確認後寫入。此公式即 TASK-BE-02 的權威定義，BE-12 會把它正式化。
10. **測試**：`npm run test:int -- ledger`。修正前預期失敗、修正後預期通過：
    - 入金 1,000,000 → 可用 1,000,000（修正前 2,000,000）。
    - 到期一次 → locked 0、可用恢復原值（修正前 locked −maxCap）。
    - 同一 Outbox 事件投遞兩次 → 只套用一次。
    - 兩個 outbox worker 並行處理 1,000 筆事件 → 每筆恰好一次。
    - hash 已過期但 PG 仍 LOCKED 時回報 → 回傳 `MACAROON_EXPIRED`，之後 expiryCron 釋放 locked。
11. **驗收**：上述測試轉綠；正常入金與到期流程後，三方對帳（BE-12 完成前以校正腳本代替）差異為 0。
12. **部署、恢復與剩餘風險**：依第 9 項排空後部署。回滾只需還原程式，多出的冪等鍵無害。剩餘風險：BE-02 完成前 Redis 仍是圈存期間的權威。
13. **工作量、前提與未決**：M。前提：Outbox 保留期 ≥ 冪等鍵 TTL。未決：回報截止是否給寬限（假設為 0，即必須在 `expiresAt` 前回報）。

##### TASK-BE-03 簽發 UUID 綁定

1. **對應**：CR-ISS-01。
2. **現況與預期**：`issue` 接受請求提供的 UUID，只檢查它與使用者自簽的 `macaroonId` 一致；`createLock` 以 HSET 覆寫；PG 主鍵衝突後的補償刪除該 UUID 的 hash。預期：任何失敗的簽發都不會改動其他憑證的狀態；UUID 只能由產生它的 prepare 使用者使用。
3. **根因與理由**：prepare 無狀態；圈存建立不是「不存在才建立」；補償範圍沒有限定在本次請求寫入的資料。
4. **推薦與替代**：推薦三層，前兩層必做：
   - (a) 任何 Redis 寫入前先查 PG 主鍵，存在即拒絕（新錯誤碼 `DUPLICATE_MACAROON`，提案 `40906`）。
   - (b) 圈存以 Lua「不存在才建立」，補償只在本次確實建立了 hash 時才刪除。
   - (c) 加固：prepare 回傳 `prepareToken = HMAC(serverKey, uuid ‖ user ‖ provider ‖ maxCap ‖ expiresAt ‖ nonce)`，issue 必須帶回；同時為 F16 的遞增 nonce 配發鋪路。
   替代：把憑證列表改為需要 `AuthQuery`（D18）。只隱藏 UUID 不足以防禦（UUID 也會經供應商、日誌外流），不作為主要修法。
5. **檔案、函式與介面（提案）**：`api/services/issuanceService.js:issue`、`_compensateIssuance`；`redis/services/macaroonService.js:createLockIfAbsent`；`redis/luaScripts.js:CREATE_LOCK_IF_ABSENT_SCRIPT`；`core/errors.js` 新錯誤碼；（選做）`prepare` 回應新增 `prepareToken`、`issue` 請求新增 `prepareToken`。
6. **實作步驟**：
   1. TST-01 加入 ISS-01 與並行簽發測試（先失敗）。
   2. 實作 (a)、(b)。
   3. 補償以旗標 `lockCreated` 控制是否刪除 hash。
   4. （選做）實作 (c)，過渡期 `prepareToken` 為選填，記錄未帶 token 的請求比例後再改必填。
7. **連動**：OpenAPI 新增錯誤碼；（選做）prepare／issue 新欄位。x402 路徑也經 `issue`，由 BE-08 改為伺服器端產生 UUID。
8. **相依與平行**：TST-01。與 BE-01 共用 `luaScripts.js`，協調合併。
9. **歷史資料**：不需遷移。過去若曾被攻擊：PG 為 LOCKED 或 EXPIRED、但 Redis hash 早於到期消失且 locked 未釋放的帳戶，由 BE-12 的對帳找出並修正。
10. **測試**：`npm run test:int -- issuance`。攻擊請求在任何 Redis 寫入前被拒（回 `DUPLICATE_MACAROON`）；受害者 hash 仍在；供應商回報成功。兩個請求同時使用同一 UUID：恰好一筆 LOCKED，兩位使用者餘額皆正確。
11. **驗收**：上述測試轉綠；PoC 情境 ISS-01 重跑結果為「攻擊回應 = DUPLICATE_MACAROON、受害者 lock key 存在 前／後 = 1／1」。
12. **部署、恢復與剩餘風險**：無狀態程式變更，可直接回滾。剩餘風險：無（此路徑）。
13. **工作量**：S~M（不含 (c)）。

##### TASK-BE-04 結算組批正確性

1. **對應**：CR-SET-01、CR-SET-02、CR-SET-03。屬 F16 上線前的過渡修正。
2. **現況與預期**：見 §4.4 E1~E3。預期：0 元憑證不進批次；可能已廣播的交易在鏈上結果確定前不解除成員；建立後未送出的批次會被送出；餘額不足的使用者被隔離而不是毒化整批。
3. **根因與理由**：失敗處理一律「標 FAILED、解除成員」；送出前未保存交易識別；沒有預檢。
4. **推薦與替代**：
   - 0 元：`buildBatch` 只選 `actualAmount > 0`；0 元憑證在鏈下全額退回後即視為完成。
   - 批次狀態機（提案）：`PENDING → SENDING（已記錄 txHash、txNonce、sentAt）→ POSTED | REVERTED | DROPPED`。先簽名取得交易 hash 並寫入 PG，再廣播。任何錯誤都不解除成員；由對帳迴圈依 `isBatchPosted(root)` 與收據判定：收據為 revert → `REVERTED` 並解除成員；nonce 已被其他交易使用且無收據 → `DROPPED` 並解除成員；仍在 mempool → 等待；未送出的 `PENDING` → 以相同 root 重送（鏈上以 root 去重，重送安全）。
   - 預檢：送出前 `eth_call` 模擬；失敗時讀取本批使用者的鏈上餘額，把扣款大於餘額的使用者整戶移出（憑證標 `settlementBlockedReason`，提案欄位），其餘照常上鏈並告警。
   - 單實例：以 PostgreSQL advisory lock 保證同一時間只有一個 poster。
   替代：結果不明時立即查 `isBatchPosted`。不足：交易可能仍在 mempool，查不到不代表不會上鏈。
5. **檔案、函式與介面（提案）**：`workers/settlementPoster.js` 的 `buildBatch`、`postBatch`、`reconcilePendingBatches`（改為 `reconcileBatches`）；`chain/index.js` 新增 `getReceipt(txHash)`、`getUserBalances(addresses)`；schema：`SettlementBatch` 狀態新增 `SENDING`、`REVERTED`、`DROPPED`，欄位 `txNonce`、`sentAt`；`MacaroonTicket.settlementBlockedReason`。
6. **實作步驟**：
   1. TST-01 加入 SET-01、SET-02、SET-03 情境（先失敗）。
   2. migration（OPS-01）。
   3. 0 元過濾與預檢。
   4. 狀態機與送出前持久化；廣播改為「簽名 → 寫 PG → 送出」。
   5. 對帳迴圈與 advisory lock。
   6. `/settlement/batches` 回應新增狀態值（OpenAPI 同步）。
7. **連動**：DB enum 與欄位；公開查詢 API 的狀態值；無合約變更。
8. **相依與平行**：TST-01、OPS-01。與 BE-01、BE-03、BE-05 並行。
9. **歷史資料**：既有 `FAILED` 批次可能其實已上鏈（CR-SET-02）。修復程序：
   1. 對每個 `SettlementPosted` 事件取其交易 calldata，解碼出 `users／debits／providers／credits`（鏈上唯一可信的成員資料，因為 PG 的成員關係在 FAILED 時已被清除）。
   2. 依使用者加總鏈上扣款，與 PG 中該使用者 SETTLED 憑證的 `actualAmount` 加總比較，列出多扣明細。
   3. 多扣的修正需要一筆反向結算（供應商 → 使用者），只能由持 `ROLE_SETTLEMENT` 者送出；列為人工程序，需雙人覆核並留存稽核紀錄。
10. **測試**：`npm run test:int -- settlement`（anvil）：
    - 同批含 0 元與非 0 元項目 → 上鏈成功且不含 0 元項目（修正前整批失敗）。
    - 一位使用者鏈上餘額不足 → 該戶被隔離，其餘上鏈（修正前整批失敗）。
    - 廣播後讓 RPC 代理中斷 → 批次停在 `SENDING`；恢復後標 `POSTED`；鏈上使用者只被扣一次（修正前會被扣兩次）。
    - 建立 PENDING 後終止行程 → 重啟後以相同 root 送出。
11. **驗收**：上述測試轉綠；PoC `test_CR_SET_01_*` 在後端層不再被觸發（0 元與餘額不足不會進入送出的 calldata）。
12. **部署、恢復與剩餘風險**：停 poster → 依第 9 項處理既有 FAILED 與 PENDING → 部署 → 啟動。舊程式不認得新狀態，只會略過，回滾安全。剩餘風險：仍是角色制結算（F16）。
13. **工作量與未決**：M。未決：餘額不足而被隔離的項目最終由誰承擔（D22）。

##### TASK-BE-05 出金 nonce 與回收

1. **對應**：CR-WD-01、CR-WD-02、CR-WD-04。
2. **現況與預期**：PENDING 列沒有 nonce 與 deadline；回收查帳戶最新 nonce；`isNonceUsed` 出錯回傳 false；PG 提交後失敗會先補償再被回收；Indexer 以金額配對。預期：每筆出金以自己的 nonce 判定；查不到鏈上狀態時不動作；任何失敗只有一條退回路徑。
3. **根因與理由**：關鍵資料未保存；helper 與呼叫端對錯誤值的約定不一致；補償範圍沒有區分 PG 提交前後。
4. **推薦與替代**：
   - schema：`OnChainTransaction` 新增 `withdrawNonce`、`deadline`，唯一鍵 `(chainId, type, account, withdrawNonce)`（提案）。
   - 出金流程改為「在 PG 交易內配發 nonce（`UPDATE … SET nonce = nonce + 1 RETURNING`）→ 先簽 proof（純計算）→ 同一交易寫 PENDING 列、帳戶扣減、稽核 → 提交後才回傳 proof」。提交失敗則 proof 不外流，Redis 補償正確；提交成功後不再做 Redis 補償。
   - `chain.isNonceUsed` 出錯回傳 `null`（與 `getVaultBalance` 一致）；出金路徑遇 `null` 拒絕，回收路徑遇 `null` 跳過。
   - 回收：只處理 `deadline < now − 邊際` 的列，以該列 `withdrawNonce` 查詢；已用 → 標 `SUCCESS_UNINDEXED` 等 Indexer；未用 → 經 Outbox 單一路徑退回（冪等鍵＝列 ID）。
   - Indexer 以事件中的 nonce 配對。
   替代：保留 Redis nonce 計數器作為主來源。不建議：Redis 遺失時會倒退。
5. **檔案、函式**：`api/services/withdrawService.js:requestWithdraw`、`_compensateWithdraw`；`signer/index.js:signWithdrawProof`（改為接受交易用的 Prisma client，稽核寫入在同一交易）；`chain/index.js:isNonceUsed`；`workers/reclaimCron.js:reclaimOne`、`runOnce`；`indexer/handlers.js:_finalizeWithdrawTx`；`redis/services/nonceService.js`（降為快取或移除）。
6. **實作步驟**：
   1. TST-01 加入 WD-01、WD-02、WD-04 情境（先失敗）。
   2. migration 與回填腳本（第 9 項）。
   3. 改寫出金流程與 signer 介面。
   4. 改寫 `isNonceUsed` 與回收。
   5. 改寫 Indexer 配對。
7. **連動**：DB 欄位與唯一鍵；Outbox 酬載（依 BE-01）；API 回應不變。
8. **相依與平行**：OPS-01、BE-01（Outbox 單一路徑）。與 BE-03、BE-04 並行。
9. **歷史資料**：既有 PENDING 列回填 nonce 與 deadline：
   - 首選來源：同一交易寫入的 Outbox `WITHDRAW_SIGNED`（`aggregateId = 帳戶`，酬載含 `nonce`、`deadline`），以帳戶與建立時間配對。
   - 次要來源：`AuditLog` 的 `USER_WITHDRAW_SIGNED`／`PROVIDER_WITHDRAW_SIGNED`（`targetId = 帳戶:nonce`，details 含金額與 deadline）。
   - 同帳戶同時間有多筆無法唯一配對時標 `NEEDS_REVIEW`，排除於自動回收之外，人工以鏈上 `isNonceUsed` 逐一確認。
   - 過去可能已發生的重複入帳由 BE-12 的對帳找出。
10. **測試**：`npm run test:int -- withdraw`：
    - 兩張 proof，較新者已上鏈、較舊者未用 → 較舊者在 deadline 後被退回（修正前永不退回）。
    - proof 已上鏈但 Indexer 停止、RPC 回錯 → 不退回（修正前退回兩次）。
    - 稽核寫入失敗 → 不回傳 proof、熱帳本不變、事後不會被回收（修正前多 2× 金額）。
    - 兩筆同額、順序顛倒上鏈 → 兩列都被正確標記。
11. **驗收**：上述測試轉綠；PoC 情境 WD-01b 重跑時查詢的是該筆的 nonce。
12. **部署、恢復與剩餘風險**：停 reclaimCron → migration＋回填 → 處理 `NEEDS_REVIEW` → 部署 → 啟動。新欄位對舊程式無影響，可回滾。剩餘風險：部署前已發生的錯誤需靠對帳。
13. **工作量**：M。

##### TASK-BE-06 簽名正規化

1. **對應**：CR-SIG-01；TASK-SC-01（F16）與 TASK-BE-11 的前置。
2. **現況與預期**：後端接受 64-byte 簽名並原樣保存與轉交；合約只接受 65-byte。預期：所有進入系統的簽名在入口轉為 65-byte、`v ∈ {27, 28}`、low-s 的標準形式後才使用與保存。
3. **根因與理由**：沒有正規化層。
4. **推薦與替代**：推薦在 `core/eip712.js` 新增 `normalizeSignature(sig)`（以 `ethers.Signature.from(sig).serialized` 轉換，無法解析或非 low-s 即拒絕），套用於所有入口。挑戰服務送出前也正規化，並對每筆證據單獨 `staticCall`，失敗者剔除並告警。替代：合約改用 `ECDSA.recover(hash, r, vs)` 支援 64-byte（需改合約，屬階段 3，不必要）。
5. **檔案、函式（提案）**：`core/eip712.js:normalizeSignature`；`api/services/issuanceService.js:issue`；`api/routes/index.js`（x402 verify／settle、authorization 查詢）；`api/services/settlementService.js`（供應商簽名）；`api/services/withdrawService.js`；`workers/exitChallenger.js`。
6. **實作步驟**：實作 helper 與向量 → 套用到全部入口 → 挑戰服務正規化與逐筆模擬 → 回填既有資料。
7. **連動**：API 仍接受 64-byte 輸入（向後相容），保存與回傳一律 65-byte。
8. **相依與平行**：無前置。
9. **歷史資料**：`SELECT "macaroonId" FROM "MacaroonTicket" WHERE length("userLockSignature") <> 132` 找出非標準簽名，以腳本原地展開（無損）；附署由 Gateway 產生，已是 65-byte。
10. **測試**：向量：同一簽名的 64-byte 與展開後 65-byte 回復相同地址；forge 驗證展開後可通過 `challenge` 與 `openDispute`（即 PoC `test_CR_SIG_01_compactUserSig_challengeReverts_expandedSucceeds` 的後半段）。整合：以 64-byte 簽發 → PG 保存 65-byte；舊資料中的 64-byte 經挑戰服務正規化後挑戰成功（anvil）。
11. **驗收**：PG 中沒有非 132 字元的簽名；PoC 情境 SIG-01 重跑顯示保存長度為 65 bytes。
12. **部署、恢復與剩餘風險**：部署後執行回填；可回滾。剩餘風險：無。
13. **工作量**：S。

##### TASK-BE-07 爭議狀態與結算資格分離

1. **對應**：CR-DSP-02、CR-LED-06。
2. **現況與預期**：Indexer 在 `DisputeOpened` 時把憑證改為 DISPUTED，此後結算、到期、回報、挑戰都不再處理它，結案也不還原；退款只加使用者、不扣供應商，且 Redis 退款沒有 Outbox 保證。預期：爭議是獨立維度，不改變憑證的結算資格；退款同時反映在使用者與供應商的熱帳本，且恰好一次。
3. **根因與理由**：`MacaroonStatus` 把「生命週期」與「是否爭議中」混為一個欄位。
4. **推薦與替代**：推薦 `onDisputeOpened` 不再改寫憑證狀態，以既有的 `Dispute.macaroonId`（已唯一）關聯即可；結案時寫 Outbox `DISPUTE_REFUNDED { user, provider, amount, idempotencyKey = disputeId }`（提案），由 handler 以冪等介面「使用者可用 +amount、供應商 pending −amount（下限 0，不足部分記入對帳差異）」。已結算未上鏈的爭議憑證照常上鏈：使用者先付實付額、再由鏈上爭議退款返還，淨額正確。替代：新增 `MacaroonTicket.disputeState` 欄位。可行，但與 `Dispute` 表重複。
5. **檔案、函式**：`indexer/handlers.js:onDisputeOpened`、`_closeDispute`；`workers/outboxWorker.js`（新事件）；`redis/services/providerService.js`（`decreasePendingOnce`，提案）；`redis/recovery.js` step 6b 對 DISPUTED 的處理；`prisma/schema.prisma` 註解（DISPUTED 改為「僅歷史資料」）。
6. **實作步驟**：TST-01 加入 DSP-02 情境（先失敗）→ 改 handler → 新增 Outbox 事件 → 執行既有資料還原腳本（第 9 項）。
7. **連動**：新 Outbox 事件型別；`/user/:a/macaroons` 不再出現新的 DISPUTED（前端型別已計畫容許未知狀態）。
8. **相依與平行**：BE-01（冪等介面）；與 IX-02 同改 `handlers.js`，依 BE-01 → IX-02 → BE-07 順序合併。
9. **歷史資料**：還原腳本（提案 `scripts/restore-disputed-tickets.js --dry-run`）：`settledAt` 不為空者改回 SETTLED（未上鏈者將於下一批上鏈）；`settledAt` 為空者依 `expiresAt` 改回 LOCKED 或改為 EXPIRED 並經 Outbox 冪等釋放 locked。輸出清單供人工確認後執行。
10. **測試**：`npm run test:int -- dispute`：對 SETTLED 未上鏈憑證開爭議 → 下一批照常上鏈（修正前永不上鏈）；對 LOCKED 憑證開爭議 → 到期照常釋放；退款結案 → 使用者 +、供應商 − 各一次，Outbox 重放不重複。
11. **驗收**：上述測試轉綠；PoC 情境 DSP-02 重跑顯示狀態維持 SETTLED。
12. **部署、恢復與剩餘風險**：部署後執行還原腳本。回滾後新爭議會再被標 DISPUTED，資料不受損。剩餘風險：F20 修正前，使用者仍可對未付款憑證在鏈上求償（屬合約層，TASK-SC-05）。
13. **工作量**：M。

##### TASK-BE-18 保存結算證據

1. **對應**：§8.1 F16 遷移障礙；也是 OVERCHARGE 爭議與供應商雙簽證據的資料來源。
2. **現況與預期**：`reportUsage` 只保存 `actualAmount` 與伺服器時間 `settledAt`，不保存供應商簽名與 `reportedAt`。預期：每張 SETTLED 憑證都保存可重建 `UsageReport` digest 的完整資料。
3. **根因與理由**：當初結算只在鏈下使用回報，不需要保存證據。
4. **推薦與替代**：新增 `MacaroonTicket.usageReportSignature`（正規化後，依 BE-06）、`reportedAt`（提案）。替代：另建 `UsageReport` 表以保存同一憑證的所有回報嘗試（可作雙簽證據）。建議採用此替代：多數情況一筆，但能保留被拒絕的重複回報作為證據。
5. **檔案**：`prisma/schema.prisma`；`api/services/settlementService.js:reportUsage`。
6. **實作步驟**：migration → 在 PG 交易內寫入 → 回應不變。
7. **連動**：DB；無 API 變更。
8. **相依與平行**：OPS-01、BE-06。應**及早**完成，讓 F16 上線前累積的資料可直接使用。
9. **歷史資料**：既有 SETTLED 憑證沒有簽名，無法以 F16 格式上鏈；升級前必須以舊流程排空（§12.3）。
10. **測試**：回報後 PG 可重建 digest，且 `recoverUsageReportSigner` 回復供應商地址。
11. **驗收**：新 SETTLED 憑證 100% 具備簽名與 `reportedAt`。
12. **部署、恢復與剩餘風險**：附加欄位，可回滾。
13. **工作量**：S。

##### TASK-IX-01 事件 ABI 由產物產生

1. **對應**：CR-IDX-01 與其系統性成因（解碼失敗被當成無關事件）。
2. **現況與預期**：`abis.js` 手寫，`ProviderSlashed.disputeId` 少標 indexed；`processLog` 解碼失敗回傳 `unhandled` 並推進水位。預期：ABI 與合約產物一致；topic 屬於本合約已知事件但解碼失敗時視為錯誤。
3. **根因與理由**：手寫 ABI；錯誤分類過寬。
4. **推薦與替代**：推薦以 TST-03 的腳本從 `foundry/out` 產生 `src/chain/abis.generated.js` 並提交到 repo（執行期不依賴 foundry）；`processLog` 先比對 `topics[0]` 是否屬於已知事件，是則解碼失敗回傳 `failed`（交給 IX-02 的死信）。替代：只手動修正這一個事件並加檢查腳本。
5. **檔案**：`src/chain/abis.js`（或 `abis.generated.js`，提案）；`src/indexer/index.js:processLog`。
6. **實作步驟**：修 ABI → 改 `processLog` 分類 → 回填（第 9 項）。
7. **連動**：無對外介面變更。
8. **相依與平行**：TST-03；與 IX-02 同改 `indexer/index.js`。
9. **歷史資料**：過去的罰沒都被略過。建議直接以鏈上 `Registry.getProvider()` 重新同步所有供應商的 `stakeAmount`（冪等、簡單），不重播事件。
10. **測試**：以合約產物編碼的 `ProviderSlashed` 可被解析並更新質押；故意破壞 ABI 時 `processLog` 回傳 `failed` 並告警。
11. **驗收**：TST-03 的 ABI 檢查通過；PoC 情境 IDX-01 重跑回傳 `processed`。
12. **部署、恢復與剩餘風險**：可回滾。
13. **工作量**：S。

##### TASK-IX-02 Indexer 事件處理表與死信

1. **對應**：CR-IDX-02、CR-LED-05。
2. **現況與預期**：去重靠 Redis 24 小時鍵；handler 失敗就不推進水位且無上限重試；重掃時唯一鍵衝突被視為失敗；`ExitExecuted` 對沒有 User 列的帳戶觸發外鍵錯誤。預期：每個事件恰好處理一次；重複視為成功；永久性錯誤進死信並推進水位；任何帳戶的 Exit 都能被記錄。
3. **根因與理由**：去重與業務寫入不在同一交易；錯誤沒有分類。
4. **推薦與替代**：推薦 PG 表 `ProcessedEvent(chainId, txHash, logIndex, blockNumber, blockHash, contract, eventName, status, error, attempts, processedAt)`，唯一鍵 `(chainId, txHash, logIndex)`（提案）。handler 改為接收交易物件，與 `ProcessedEvent` 插入在同一個 PG 交易；Redis 副作用只經 Outbox（BE-01），因此 handler 是純 PG 交易，可做到恰好一次。錯誤分類：可重試（連線、逾時）→ 重試；永久（外鍵、資料不符、達最大次數）→ `DEAD`、告警、推進水位。`onExitExecuted` 先 upsert 帳戶列；帳戶若是供應商，另以 Outbox 扣 provider pending。替代：延長 Redis 鍵 TTL。不足：仍無法和業務寫入原子化。
5. **檔案、函式（提案）**：schema `ProcessedEvent`；`indexer/index.js:processLog`、`scanTarget`；`indexer/handlers.js`（全部 handler 接收 `tx`；`_recordTx`、`onExitExecuted`）；`scripts/indexer-dead-letters.js`（列出、重放、標記忽略）。
6. **實作步驟**：
   1. TST-01 加入 IDX-02 與「停機 24 小時後重掃」情境（先失敗）。
   2. migration 與回填（第 9 項）。
   3. handler 交易化與錯誤分類。
   4. 死信工具與告警。
7. **連動**：DB 新表；`blockHash` 欄位供 IX-03 使用。
8. **相依與平行**：OPS-01、BE-01；與 BE-07、IX-01 協調 `handlers.js` 與 `index.js` 的修改順序。
9. **歷史資料**：部署前以既有 `OnChainTransaction(txHash, logIndex)` 回填 `ProcessedEvent`，避免已處理的入金與出金被重播；其他 handler 本身以狀態冪等，可安全重播。若有環境的水位已卡住，部署後重掃即可前進。
10. **測試**：`npm run test:int -- indexer`：未入金帳戶 Exit → 正常記錄，水位前進，後續 Deposit 入帳（修正前水位停在原處）；同一區間重掃（模擬 24 小時後）→ 全部視為重複並前進；處理後、推進水位前終止行程 → 重啟不重複套用。
11. **驗收**：上述測試轉綠；PoC 情境 IDX-02 重跑顯示水位前進且 Deposit 已入帳。
12. **部署、恢復與剩餘風險**：停 Indexer → migration＋回填 → 部署 → 啟動。舊程式不讀新表，可回滾。剩餘風險：重組仍未處理（IX-03）。
13. **工作量**：M。

##### TASK-IX-05 起始區塊與回填

1. **對應**：CR-IDX-07。
2. **現況與預期**：未設定 `INDEXER_START_BLOCK` 時從當前區塊開始。預期：非開發環境必須明確指定起始區塊（或讀取部署輸出中的部署區塊），否則拒絕啟動；提供重掃指定區間的工具。
3. **根因與理由**：預設值偏向便利而非正確。
4. **推薦與替代**：推薦從 SC-09 的部署輸出讀取各合約部署區塊；開發環境可明確設定 `INDEXER_START_BLOCK=latest`。替代：只在文件提醒（不足）。
5. **檔案**：`indexer/index.js:getCursor`；`core/config.js` 驗證；`scripts/indexer-rescan.js`（提案）。
6. **實作步驟**：讀部署區塊 → 缺少時拒絕啟動 → 重掃工具（依賴 IX-02 才安全）。
7. **連動**：部署輸出格式。
8. **相依與平行**：SC-09；重掃工具依賴 IX-02。
9. **歷史資料**：已用預設值啟動的環境，比對部署區塊與水位，必要時以重掃工具補掃。
10. **測試**：缺設定時啟動失敗；以部署區塊啟動能看到部署後第一筆入金。
11. **驗收**：Base Sepolia 環境的 Indexer 從部署區塊開始。
12. **部署、恢復與剩餘風險**：可回滾。
13. **工作量**：S。

##### TASK-BE-09 CORS、`/meta` 與 port

1. **對應**：CR-API-02；前端計畫 B1、B2、B3。
2. **現況與預期**：無 CORS、無 `trust proxy`、無 `/meta`；後端預設 port 3000 與 Next.js 衝突。預期：依前端計畫 §4 的規格提供。
3. **根因與理由**：未實作。
4. **推薦與替代**：採前端計畫的規格：`CORS_ORIGINS` 白名單（不使用 `*`）、`TRUST_PROXY` 設定、`GET /v1/meta` 回傳 `{ chainId, caip2, contracts, usdcDecimals, settlementIntervalSec, maxMacaroonTtl, indexer: { indexedBlock, headBlock, lagBlocks, requiredConfirmations, updatedAt } }`（`indexedBlock` 取各水位最小值；`headBlock` 快取數秒）；範例設定改 `PORT=3001`。替代：Next.js rewrites 代理（前端計畫已否決）。
5. **檔案、介面（提案）**：`api/server.js`（`cors` 中介層、`app.set("trust proxy", …)`）；`api/routes/index.js`（`GET /meta`）；`core/config.js`；`Backend/.env.example`；Gateway_interface.yaml 新增 `/meta`。
6. **實作步驟**：依前端計畫 §4 實作；`/meta` 不需認證，加入限流。
7. **連動**：OpenAPI；前端 A1、A7。
8. **相依與平行**：OPS-02、SC-09；與階段 1 其他任務並行。
9. **歷史資料**：不適用。
10. **測試**：允許來源的預檢請求成功、其他來源被拒；`/meta` 欄位完整，停止 Indexer 後 `lagBlocks` 增加。
11. **驗收**：前端計畫 A1、A7 的測試步驟可在真實環境執行。
12. **部署、恢復與剩餘風險**：可回滾。剩餘風險：白名單設錯會擋住前端（以啟動日誌列出白名單）。
13. **工作量**：S~M。

#### 階段 2

##### TASK-BE-02 PG 權威帳本

1. **對應**：CR-LED-02、CR-LED-04、CR-LED-07（根本解）、CR-ISS-02；D8。
2. **現況與預期**：設計文件 §12.2 定義圈存期間 Redis 為即時權威，PG 的 `User.availableBalance` 未反映消費，`lockedBalance` 從未寫入。預期：PG 保存鏈下帳本的權威資料；Redis 只是可隨時重建的投影；每一筆熱帳本變動在 PG 都有對應分錄。
3. **根因與理由**：當初為延遲選擇 Redis-first，但沒有對應的日誌，使「Redis 遺失＝帳本遺失」。
4. **推薦與替代**：推薦 append-only `LedgerEntry`（帳戶、角色、桶別 AVAILABLE／LOCKED／PENDING、delta、原因、關聯類型與 ID、唯一冪等鍵）＋物化的 `AccountBalance`（同交易更新）。簽發改為：PG 交易內 `SELECT … FOR UPDATE` 鎖帳戶列 → 檢查可用 → 寫憑證與分錄 → 提交 → Outbox 投影到 Redis。結算、到期、入金、出金、回收、Exit、爭議退款都以分錄表示。
   權威公式（供 BE-12 對帳使用）：
   - 使用者：`鏈上餘額 = AVAILABLE + LOCKED + Σ已結算未上鏈 actual + Σ未使用的出金 proof 金額`
   - 供應商：`鏈上餘額 = PENDING − Σ已結算未上鏈 credit + Σ未使用的出金 proof 金額`
   替代一：維持 Redis 權威，PG 經 Outbox 精確鏡像（Redis 遺失時仍會丟失未同步部分）。替代二：完整 event sourcing（工作量最大）。取捨：PG 權威增加每次簽發一次列鎖，但只在同一使用者內競爭。
5. **檔案、介面（提案）**：schema `LedgerEntry`、`AccountBalance`；`issuanceService`、`settlementService`、`withdrawService`、`expiryCron`、`reclaimCron`、`indexer/handlers.js`；`redis/services/*` 改為投影寫入與讀取快取；設計文件 §12.2 與 `Redis_key_struct.txt` 更新。
6. **實作步驟**：
   1. 決策 D8 確認。
   2. migration 與開帳分錄（第 9 項）。
   3. 雙寫期：PG 分錄與 Redis 同時寫，Redis 仍為權威，每 10 分鐘比對差異。
   4. 差異穩定為 0 一段期間後切換：簽發與出金的餘額檢查改讀 PG。
   5. Redis 只保留投影與限流用途。
7. **連動**：DB；Redis 角色改變；API 回應格式不變。
8. **相依與平行**：BE-01、OPS-01、D8。阻擋 BE-12、SC-01。
9. **歷史資料**：在切換區塊高度以權威公式計算每個帳戶的期初餘額，寫入 `OPENING` 分錄；與當時 Redis 的差異輸出報告並人工確認。
10. **測試**：性質測試：隨機產生入金、簽發、回報、到期、出金、回收、Exit、爭議序列，每一步後權威公式對模擬鏈上餘額成立；清空 Redis 後由 PG 投影重建，結果與清空前相同。命令 `npm run test:int -- ledger-property`。
11. **驗收**：穩態下三方對帳差異為 0；Redis 遺失演練通過。
12. **部署、恢復與剩餘風險**：以設定旗標切換權威，回滾時切回（雙寫期間 Redis 仍正確）。剩餘風險：切換當下的進行中請求，以短暫停止簽發（數秒）處理。
13. **工作量與未決**：L。未決：D8。

##### TASK-BE-12 Redis 重建與三方對帳

1. **對應**：CR-OPS-02、CR-LED-02。
2. **現況與預期**：`recovery.js` 與 `prisma/seed.js` 以無參數 `new PrismaClient()` 建構，在 Prisma 7 下載入即失敗；重建資料來源錯誤；對帳只比 Redis 與 PG。預期：可執行的重建程序以 PG 帳本（或過渡期的權威公式）為來源；對帳涵蓋鏈上、PG、Redis 三方。
3. **根因與理由**：Prisma 7 改為必須使用 adapter；重建邏輯建立在未維護的欄位上。
4. **推薦與替代**：推薦兩支程式都改用 `core/db.js:getPrisma()`；重建來源改為 BE-02 的 `AccountBalance`（BE-02 完成前改用 BE-01 第 9 項的鏈上推算公式）；對帳 worker 依 BE-02 的權威公式逐帳戶比較三方，輸出差異並告警，只允許自動修正 Redis 投影，永不自動修改 PG 或鏈上。**不得只修建構式**：那會讓錯誤的重建可以執行。替代：保留舊來源並加註警告（不可接受）。
5. **檔案**：`redis/recovery.js`；`workers/reconciliation.js`；`prisma/seed.js`；`scripts/reconcile-report.js`（提案）。
6. **實作步驟**：改建構方式 → 改資料來源 → 三方對帳 → 演練。
7. **連動**：無對外介面。
8. **相依與平行**：BE-02（或過渡公式）。
9. **歷史資料**：首次三方對帳會揭露過去 CR-LED-01、CR-WD-01、CR-WD-04、CR-ISS-01 造成的差異；逐筆人工確認後修正 Redis 投影。
10. **測試**：整合環境產生活動 → `FLUSHDB` → 執行重建 → 餘額、圈存、冪等鍵與清空前相同；手動 `INCRBY` 製造差異 → 對帳告警。`npm run redis:recovery:dry-run` 可正常執行（修正前即拋錯，V7）。
11. **驗收**：演練通過；`redis:recovery` 與 `db:seed` 可執行。
12. **部署、恢復與剩餘風險**：重建程序本身需在維護模式執行（停寫）。
13. **工作量**：M。

##### TASK-IX-03 重組處理與 L2 finality

1. **對應**：CR-IDX-03；D20。
2. **現況與預期**：Base Sepolia 只等 1 個確認（sequencer unsafe head），不記錄區塊 hash。預期：影響餘額的事件只在達到選定的確定性等級後套用；若已套用的區塊被重組，能偵測並以反向分錄撤銷。
3. **根因與理由**：把「重掃冪等」當成「重組安全」。
4. **推薦與替代**：推薦以 `safe` 區塊標籤作為處理上限（OP Stack 的 `safe` 代表已由 L1 資料推導），並記錄每個已處理區塊的 hash 與 parentHash，每輪檢查最近 K 個區塊的連續性；偵測到分叉時找出分叉點、把孤塊事件標 `REORGED`、寫反向分錄（依 BE-02）、回退水位。替代：改用 `finalized`（延遲較長，約十餘分鐘），重組偵測可降為防禦性檢查。
5. **檔案、介面（提案）**：`indexer/index.js:runOnce`（以 `provider.getBlock("safe")` 取上限）；新表 `IndexedBlock(number, hash, parentHash)`；`ProcessedEvent.blockHash`（IX-02）；反向分錄邏輯。
6. **實作步驟**：決策 D20 → 上限改為 `safe` → 區塊 hash 紀錄與連續性檢查 → 反向分錄與水位回退 → 告警。
7. **連動**：DB 新表；前端 A7 的同步進度語意（`/meta` 回傳所用的確定性等級）。
8. **相依與平行**：IX-02、BE-02、D20。
9. **歷史資料**：既有已處理事件的區塊 hash 可由 RPC 回填（只回填最近 K 個區塊即可）。
10. **測試**：anvil 以 `evm_snapshot`／`evm_revert` 製造替換鏈（或使用 anvil 的 reorg RPC，以實際可用版本為準）：入金被重組移除 → Indexer 偵測並撤銷熱帳本入帳。
11. **驗收**：重組演練通過；`/meta` 顯示確定性等級。
12. **部署、恢復與剩餘風險**：改上限只會增加延遲，可回滾。剩餘風險：極深的 L1 重組。
13. **工作量與未決**：M~L。未決：D20。

##### TASK-IX-04 補齊事件監聽與鏈上欄位

1. **對應**：CR-IDX-04、CR-IDX-05、CR-IDX-06、CR-LED-06（與 BE-07 互補）、§5.4 的治理可見性。
2. **現況與預期**：多個影響餘額或治理的事件沒有 handler；PaymentGateway 不在監聽清單；爭議期限以本地時間估算；以線性掃描找憑證；冷卻期重新啟用會被加回活躍集合。預期：所有影響餘額的事件都進入帳本；治理事件都被記錄與告警；爭議資料以鏈上欄位為準。
3. **根因與理由**：Indexer 只實作了主流程事件。
4. **推薦與替代**：
   - 處理 Vault `BalanceAdjusted`（涵蓋 Gas 扣款與跨鏈入帳，單一來源，取代單獨監聽 `GasPaidFromBalance`）。
   - `DisputeRefundExecuted` 與 `DisputeResolved` 交叉核對。
   - `ExitRequested`／`ExitChallenged`／`ExitFinalized`／`ExitCancelled` 寫入 PG `ExitRequest` 鏡像（BE-11 使用）。
   - 治理事件（`AuthorizedContractUpdated`、`WithdrawSignerUpdated`、`TokenAdded`、`Paused`、`Unpaused`、`Upgraded`、`GatewayAttestationSignerUpdated`、`AttestationSignerRevoked`、`ChallengePeriodUpdated`、`EvidencePeriodUpdated`、`MaxSlashPercentageUpdated`、`PaymasterUpdated`、Solver 管理事件）寫入 `GovernanceEvent` 並告警；PaymentGateway 加入監聽目標。
   - `onDisputeOpened` 以鏈上 `getDispute(id).evidenceDeadline` 為準；`MacaroonTicket` 新增 `macaroonIdHash`（bytes32、唯一、索引）取代線性掃描。
   - `onProviderUpdated` 在冷卻期內不加回活躍集合。
   替代：只加告警不入帳（Gas 扣款仍會讓熱帳本漂移，不建議）。
5. **檔案、介面（提案）**：`chain/abis`（含 OZ `Paused`、`Unpaused`、`Upgraded`）；`indexer/index.js:buildTargets`；`indexer/handlers.js`；schema `ExitRequest`、`GovernanceEvent`、`MacaroonTicket.macaroonIdHash`。
6. **實作步驟**：ABI（IX-01 產物）→ handler → schema → 回填 → 告警通道（OPS-03）。
7. **連動**：DB；`/meta` 可加入暫停狀態；前端 A 可選擇顯示暫停狀態。
8. **相依與平行**：IX-02、OPS-01、IX-01。
9. **歷史資料**：回填全部憑證的 `macaroonIdHash`；以重掃（IX-02 後安全）建立 `ExitRequest` 與 `GovernanceEvent` 歷史。
10. **測試**：Gas 扣款事件 → 熱帳本同步扣減；暫停事件 → 告警；爭議期限等於鏈上值；第 10,001 張憑證的爭議能被找到。
11. **驗收**：TST-03 的事件覆蓋檢查列出「無 handler 的事件」只剩明確標註忽略者。
12. **部署、恢復與剩餘風險**：可回滾。
13. **工作量**：M。

##### TASK-BE-08 x402 facade 正確性

1. **對應**：CR-API-01；與 F17（BE-16）銜接。
2. **現況與預期**：`_x402Verify` 以付款方自帶的 `accepted` 優先，不比對收款方、金額、資產、逾時；`/x402/settle` 依賴非標準的 `macaroonUuid`。預期：verify 依伺服器端的 `paymentRequirements` 完整比對；settle 接受標準 payload。
3. **根因與理由**：facade 初版只驗簽名與餘額。
4. **推薦與替代**：verify 要求 `paymentRequirements`（由資源伺服器提供），檢查 scheme、network、`authorization.provider == payTo`、`maxCap ≥ maxAmountRequired`、資產為 USDC、`now < expiresAt ≤ now + maxTimeoutSeconds`、chainId、正規化簽名、可用餘額；若 payload 帶 `accepted` 必須與 requirements 一致。settle：以 bytes32 `macaroonId` 作為對外唯一識別（`macaroonIdHash` 唯一鍵），內部 UUID 由伺服器產生，不再要求客戶端提供 UUID。替代：保留 UUID 並要求先呼叫 prepare（偏離標準流程）。
5. **檔案、介面（提案）**：`api/routes/index.js`（`_x402Verify`、`/x402/settle`）；`issuanceService.issueByMacaroonId`；schema `macaroonIdHash`（若 IX-04 尚未加入則於此加入）。
6. **實作步驟**：需求比對 → settle 改用 bytes32 → 重複 `macaroonId` 拒絕（與 BE-03 共用）→ YAML 與設計文件 §10 同步。
7. **連動**：OpenAPI；設計文件 x402 相容性章節。
8. **相依與平行**：BE-03、BE-06；與 BE-16 協調。
9. **歷史資料**：既有憑證回填 `macaroonIdHash`。
10. **測試**：收款方不符、金額不足、資產錯、網路錯、已過期 → `isValid = false` 與對應原因；標準 payload（無 UUID）settle 成功；同一 `macaroonId` 第二次 settle 被拒。
11. **驗收**：以 x402 官方客戶端或依規格自建的 payload 通過 verify 與 settle。
12. **部署、恢復與剩餘風險**：verify 變嚴格可能使既有整合方失敗，需公告。
13. **工作量**：M。

##### TASK-BE-10 API 衛生

1. **對應**：CR-WD-03、CR-SET-05（批次簽名）、CR-API-02（限流鍵）、管理金鑰比較、`WithdrawRequest` 型別集中。
2. **現況與預期**：見 §4.1。預期：請求簽名不可在窗口內重放；限流鍵對應真正的行為者；未使用的欄位不出現在 API。
3. **根因與理由**：細節遺漏。
4. **推薦與替代**：`WithdrawRequest` 不改型別，改以 Redis 記錄簽名雜湊（`SET NX`，TTL 等於時間窗）拒絕重放；替代為加入 `requestNonce`（需改 EIP-712 型別、前端簽署與向量）。`/provider/report` 以憑證上的供應商地址限流；x402 路由以 `authorization.user` 限流並在 `DEFAULT_LIMITS` 明列；`batchSignature` 移除或實作驗證（建議移除）；管理金鑰以 `crypto.timingSafeEqual` 比較；`WithdrawRequest` 型別移入 `core/eip712.js` 並加入向量。
5. **檔案**：`withdrawService.js`、`middlewares/index.js`、`rateLimiter.js`、`settlementService.js:reportUsageBatch`、`core/eip712.js`、YAML。
6. **實作步驟**：逐項修改並更新 YAML。
7. **連動**：OpenAPI（移除 `batchSignature`）。
8. **相依與平行**：無；隨時可做。
9. **歷史資料**：不適用。
10. **測試**：同一出金簽名第二次提交被拒；同一 IP 下兩個供應商各自有獨立額度。
11. **驗收**：測試通過、YAML 同步。
12. **部署、恢復與剩餘風險**：可回滾。
13. **工作量**：S。

##### TASK-BE-11 Exit 挑戰服務完整性

1. **對應**：CR-WK-02、CR-SIG-01（同批一筆失敗使全部失敗）；F16 前的 F19 後端部分。
2. **現況與預期**：只取 LOCKED 憑證、候選 500 人上限、不以 Exit 事件驅動、未逐筆模擬。預期：每一筆進行中的 Exit 都被檢查；所有可挑戰的未結清義務都被提交；無法挑戰的已結算未上鏈項目在 `claimableAt` 前被優先上鏈。
3. **根因與理由**：設計文件 §15.9 對「已結算者不需挑戰」的錯誤取捨（F19 已指出）。
4. **推薦與替代**：以 PG `ExitRequest` 鏡像（IX-04）驅動，並定期以鏈上 `getExit` 全面核對；證據為該帳戶所有 LOCKED 或 SETTLED 未上鏈（含歷史 DISPUTED）且 `expiresAt > requestedAt` 的憑證；送出前正規化簽名、逐筆 `staticCall` 剔除會失敗者；依 gas 上限分段送出；`expiresAt ≤ requestedAt` 的已結算未上鏈項目無法挑戰，改為通知 poster 優先上鏈該帳戶並告警；距 `claimableAt` 不足安全邊際仍未處理即告警。替代：維持主動掃描（重啟期間會漏，見 §15.9 原理由）。
5. **檔案**：`workers/exitChallenger.js`；`workers/settlementPoster.js`（優先上鏈介面，提案）。
6. **實作步驟**：改為事件驅動加定期全掃 → 擴充證據條件 → 逐筆模擬與分段 → 與 poster 的優先上鏈 → 告警。
7. **連動**：無對外介面。
8. **相依與平行**：IX-02、IX-04、BE-06、BE-04。
9. **歷史資料**：部署時對所有鏈上進行中的 Exit 執行一次完整檢查。
10. **測試**（anvil）：使用者有已結算未上鏈項目並發起 Exit → 在 `claimableAt` 前被挑戰或被上鏈，`finalizeExit` 領取額等於餘額扣除未結清義務；600 個活躍帳戶同時 Exit → 全部被處理；其中一筆 64-byte 簽名不影響其他筆。
11. **驗收**：上述測試通過；PoC `test_CR_SIG_01_oneCompactSigRevertsWholeChallengeBatch` 的情境在服務層不再發生。
12. **部署、恢復與剩餘風險**：可回滾。剩餘風險：挑戰服務與 poster 同時停擺時仍會損失（F16 後由供應商自行上鏈補足）。
13. **工作量**：M。

#### 階段 3

本階段的合約任務建議一次升級（或一次重新部署，見 D21）完成，避免多次排空。合約內部順序沿用 `Defect_Fix_Plan.md` §5：Vault → Registry → Dispute → ExitManager。

##### TASK-SC-01 F16：逐筆簽名結算（合約）

1. **對應**：F16、CR-SET-01、CR-SET-02、CR-SET-04；不變式 I2、I3、I4。
2. **現況與預期**：`postSettlementBatch` 由 `ROLE_SETTLEMENT` 提供全部陣列，只檢查總和（PoC `test_F16_*`、`test_CR_SET_*`）。預期：任何人可代送，但每筆扣款都需使用者授權、Gateway 附署與供應商用量簽名；單筆失敗只跳過；每張圈存最多結算一次；費率在鏈上。
3. **根因與理由**：扣款授權設計仰賴角色而非當事人簽名。
4. **推薦與替代**：以 `Defect_Fix_Plan.md` §2.1 為基礎，加入 §8.1 的審查建議：
   - 兩階段代送：`expiresAt + SETTLEMENT_GRACE` 前只接受附 Gateway 結算附署的項目，之後才接受僅有供應商簽名的項目（D14）。
   - 結算紀錄採「以 `macaroonId` 為鍵的逐筆紀錄」，同時作為防重放與 F20 的查證來源（D13）。
   - 0 元項目以 `INVALID_AMOUNT` 跳過（鏈下不送）。
   - 不受 pause 影響（D16）。
   - 記錄每個供應商的 `lastSettledAt`（供 SC-03 的解質押規則）。
   介面草案（提案）：
   ```solidity
   struct SettlementItem {
       X402Types.LockAuthorization auth;
       bytes userSig;
       bytes gatewaySig;                 // 圈存附署
       X402Types.UsageReport report;
       bytes providerSig;
       bytes settlementAttestation;      // Gateway 對 (macaroonId, actualAmount) 的附署；寬限期後可為空
   }
   struct SettlementRecord { uint128 amount; uint64 postedAt; address provider; }
   function postSettlement(SettlementItem[] calldata items) external returns (uint256 applied, uint256 skipped);
   function getSettlement(bytes32 macaroonId) external view returns (SettlementRecord memory);
   event SettlementItemApplied(bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee);
   event SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason);
   ```
   替代：草案原設計（nonce 位元圖＋每批 Merkle root）。取捨見 D13。
5. **檔案**：`foundry/src/lib/X402Types.sol`（若採結算附署則新增 `SettlementAttestation` 型別與 digest helper）；`Vault.sol`、`interface/IVault.sol`；測試。
6. **實作步驟**：
   1. 決策 D4、D7、D13、D14、D16 確認，凍結介面與 EIP-712 型別。
   2. 實作並保留既有 slot（`_postedBatches` 改名為 `__deprecated_postedBatches`）。
   3. 加入 invariant：使用者扣款上界、每張圈存最多一次、償付不變式（handler 納入逐筆結算與跳過）。
   4. `forge test --gas-report` 實測每筆 gas 與 200 筆上限。
   5. TST-03 layout 比對。
   6. 缺陷重現驗證：暫時還原為角色制，確認新測試失敗。
7. **連動**：新事件與 ABI（BE-15、IX-01 產物）；若新增 EIP-712 型別，需同步 `core/eip712.js`、JS 與 Solidity 向量、YAML；`settlementPoster` 改寫（BE-15）。
8. **相依與平行**：BE-02、BE-06、BE-18、決策。可與 SC-02 同時開發（同一次升級）。
9. **歷史資料**：依 §12.3 排空：停簽發 → 等最長 TTL＋寬限 → 以舊函式上鏈全部 SETTLED → 確認 `isBatchPosted` → 升級 → 清除 `_authorizedContracts[ROLE_SETTLEMENT]`。
10. **測試**：`forge test --match-path test/Settlement*.t.sol -vv`。需包含 `Defect_Fix_Plan.md` §6.1 的 F16 測試，以及：供應商雙簽時以 Gateway 附署的金額為準、暫停時仍可結算、0 元被跳過、64-byte 簽名被拒（確認鏈下必須正規化）。附錄 A 的 `test_F16_*`、`test_CR_SET_*` 改寫為斷言防護生效。
11. **驗收**：上述測試與 invariant（256 runs × 128,000 calls）通過；每筆 gas 有實測值並寫入設計文件。
12. **部署、恢復與剩餘風險**：先在全新的測試網部署做灰度，再升級正式測試網；升級後回滾僅在 layout 相容時可行，回滾前需重新排空。剩餘風險：Gateway 附署金鑰仍可為使用者簽過的圈存附署（已揭露）。
13. **工作量與未決**：XL。未決：D4、D7、D13、D14、D16。

##### TASK-SC-02 F17：附署者集合集中化（合約）

1. **對應**：F17（合約部分）。
2. **現況與預期**：Dispute 與 ExitManager 各維護一份附署者集合（F13）。預期：只由 Vault 維護，其他合約讀取。
3. **根因與理由**：F13 修復時複製了兩份，F16 會變成三份。
4. **推薦與替代**：Vault 新增 `setAttestationSigner`、`revokeAttestationSigner`、`isValidAttestationSigner`（附加 storage）；ExitManager 改讀 Vault；Dispute 在 SC-05 後不再需要附署。舊變數保留 slot。替代：維持多份並以部署腳本同步（容易不同步）。
5. **檔案**：`Vault.sol`、`ExitManager.sol`、`Dispute.sol`、對應介面與測試。
6. **實作步驟**：Vault 新增集合 → ExitManager 改讀 → 遷移腳本把現有有效金鑰寫入 Vault → 移除舊 setter 的使用。
7. **連動**：ABI；`/x402/supported` 的附署者來源（BE-16）；部署腳本。
8. **相依與平行**：與 SC-01 同次升級。
9. **歷史資料**：升級交易中把兩份集合的聯集寫入 Vault（先確認兩份一致）。
10. **測試**：既有 `test_F13_*` 改為針對 Vault 集合；撤銷後挑戰失敗；輪換後舊附署仍可挑戰。
11. **驗收**：只有一處可設定附署者。
12. **部署、恢復與剩餘風險**：同 SC-01。
13. **工作量**：M。

##### TASK-SC-03 F18：爭議賠付、期限、凍結與保證金（合約）

1. **對應**：F18、CR-VLT-02、CR-REG-01、CR-REG-02、CR-REG-03、CR-DSP-01；不變式 I6、I8、I9、I10。
2. **現況與預期**：退款不足即 revert、罰沒款滯留、仲裁無期限、裁決可不一致、冷卻期短於爭議窗口、冷卻期可重新啟用（皆有 PoC 或靜態證據）。預期：爭議必定在期限內結案；賠付先用餘額再用質押；罰沒款有去向；供應商無法在可被爭議期間取回質押。
3. **根因與理由**：見 §8.3。
4. **推薦與替代**：`Defect_Fix_Plan.md` §2.3 全部內容，加上：
   - 裁決一致性：`NO_REFUND` 時 `refundAmount` 必須為 0；`slashAmount` 只在 `REFUND_AND_SLASH` 時可非 0。
   - 解質押：`completeUnstake` 另需 `block.timestamp > lastSettledAt[provider] + DISPUTE_WINDOW`（來自 SC-01），或冷卻期 ≥ `DISPUTE_WINDOW + SETTLEMENT_GRACE`。
   - 冷卻期內 `updateProvider` 不得把 `isActive` 設為 true。
   - （選做，D14）雙簽證據爭議：出示同一 `macaroonId` 兩份不同金額的供應商簽名即可罰沒。
   介面草案（提案）：`Vault.executeDisputeRefund(...) returns (uint256 paid)`；`Vault.depositFor(address beneficiary, uint256 amount)`；`Vault.depositToTreasury(uint256 amount)`；`Registry.compensate(address provider, address user, uint256 amount) returns (uint256 paid)`；`Dispute.resolveByTimeout(bytes32 disputeId)`；`Dispute.getProviderDisputedAmount(address)`；保證金 `reserveDisputeBond`／`releaseDisputeBond`／`forfeitDisputeBond`（ROLE_DISPUTE）。
5. **檔案**：`Vault.sol`、`Registry.sol`、`Dispute.sol`、`ExitManager.sol` 與介面、測試。
6. **實作步驟**：Vault 新函式與償付不變式擴充（含保證金）→ Registry 補償與罰沒去向 → Dispute 期限、保證金、一致性 → ExitManager 依爭議金額保留 → 測試與缺陷重現驗證。
7. **連動**：多個新事件（IX-04、BE-17）；後端出金凍結語意改為保留爭議金額（BE-17）。
8. **相依與平行**：SC-01（`lastSettledAt`）、SC-05（實付額上限）；D1、D2、D3、D5。
9. **歷史資料**：升級前讓進行中的爭議結案；`DisputeInfo` 新欄位附加在末端，舊紀錄為 0 並定義為「舊規則結案」；Registry 中已滯留的罰沒款以一次性升級函式轉入國庫或依裁決補償（需人工核對清單）。
10. **測試**：`Defect_Fix_Plan.md` §6.1 的 F18 測試；附錄 A 的 `test_CR_VLT_02_*`（改為斷言由質押補足且不 revert）、`test_CR_REG_01_*`（罰沒款進國庫）、`test_CR_REG_02_*`（解質押被擋）、`test_CR_DSP_01_*`（駁回附退款 revert）；新增冷卻期重新啟用被拒。
11. **驗收**：上述測試與擴充後的償付不變式通過。
12. **部署、恢復與剩餘風險**：同 SC-01。剩餘風險：曝險高於質押時，補償仍可能不足（D6 的鏈下風控）。
13. **工作量與未決**：L。未決：D1、D2、D3、D5、D6、D14。

##### TASK-SC-04 F19：Exit 與結算互動（合約）

1. **對應**：F19（合約部分）、CR-VLT-04；不變式 I5。
2. **現況與預期**：暫停擋結算不擋 Exit；挑戰期與結算寬限沒有約束關係。預期：Exit 發起前簽發的圈存一定能在 `claimableAt` 前上鏈。
3. **根因與理由**：參數之間缺少約束；pause 語意不對稱。
4. **推薦與替代**：`initialize` 與 `setChallengePeriod` 檢查 `challengePeriod > SETTLEMENT_GRACE`；逐筆簽名結算不受 pause（D16）。替代：pause 期間延長所有進行中 Exit 的 `claimableAt`（需追蹤暫停時間，較複雜）。
5. **檔案**：`ExitManager.sol`、`Vault.sol`。
6. **實作步驟**：加入約束 → 移除新結算函式的 `whenNotPaused` → 測試。
7. **連動**：部署參數檢查（SC-09）。
8. **相依與平行**：SC-01、D4、D16。
9. **歷史資料**：升級時檢查現行 `challengePeriod` 是否符合約束。
10. **測試**：`test_F19_challengePeriodMustExceedGrace`；附錄 A 的 `test_CR_VLT_04_*` 改為斷言暫停期間結算仍可上鏈。
11. **驗收**：測試通過。
12. **部署、恢復與剩餘風險**：同 SC-01。
13. **工作量**：M。

##### TASK-SC-05 F20：爭議綁定結算紀錄（合約）

1. **對應**：F20；不變式 I7。
2. **現況與預期**：`openDispute` 只要求 `disputedAmount ≤ maxCap`（PoC `test_F20_*`）。預期：只能對鏈上已結算的項目開爭議，上限為實付額，窗口自上鏈時間起算。
3. **根因與理由**：爭議沒有連結到結算事實。
4. **推薦與替代**：若 D13 採逐筆紀錄：`openDispute(bytes32 macaroonId, DisputeReason reason, uint256 disputedAmount, bytes32 evidenceHash)`，由 `Vault.getSettlement` 取得使用者、供應商、實付額與上鏈時間。若採 Merkle：依草案 `SettlementLeaf` 與 proof。Dispute 原有附署者變數保留 slot。
5. **檔案**：`Dispute.sol`、`IDispute.sol`、測試。
6. **實作步驟**：依 D13 實作 → 移除附署驗證 → 測試。
7. **連動**：Indexer `DisputeOpened` 的資料來源；爭議 API 的請求格式（BE-17）。
8. **相依與平行**：SC-01、D3、D13。
9. **歷史資料**：F16 之前上鏈的結算沒有逐筆紀錄。測試網建議接受「舊結算不可爭議」；若要保留，需在舊窗口（14 天）內保留舊介面（D21）。
10. **測試**：`test_attack_F20_disputeUnsettledMacaroon`、`test_attack_F20_disputeExceedsActual`；附錄 A 的 `test_F20_*` 改為斷言 revert。
11. **驗收**：測試通過。
12. **部署、恢復與剩餘風險**：同 SC-01。
13. **工作量**：M。

##### TASK-SC-06 PaymentGateway 授權化或停用

1. **對應**：CR-PGW-01。
2. **現況與預期**：paymaster 可對任意使用者扣任意金額（PoC）。預期：使用者餘額只能在本人授權下被扣。
3. **根因與理由**：扣款沒有使用者授權與上限。
4. **推薦與替代**：階段 0：部署不授予 `ROLE_PAYMENT_GATEWAY`（SC-09），PaymentGateway 不啟用。階段 3（若 D10 決定保留）：新增使用者簽署的 `GasAuthorization(user, maxAmount, validUntil, nonce)`，累計扣款不得超過上限。替代：直接移除合約。
5. **檔案**：`PaymentGateway.sol`、`X402Types.sol`（若保留）、部署腳本。
6. **實作步驟**：依 D10。
7. **連動**：若保留需新增 EIP-712 型別與向量、Indexer 監聽（IX-04）。
8. **相依與平行**：SC-09、D10。
9. **歷史資料**：若過去曾授權角色，檢查 `GasPaidFromBalance` 歷史並對帳。
10. **測試**：附錄 A 的 `test_CR_PGW_01_*` 改為斷言無授權時 revert（保留時）或角色未設定時 revert（停用時）。
11. **驗收**：部署輸出中 `ROLE_PAYMENT_GATEWAY` 為 `address(0)`，或授權測試通過。
12. **部署、恢復與剩餘風險**：停用無風險。
13. **工作量**：S（停用）／M（授權化）。

##### TASK-SC-07 單一資產

1. **對應**：CR-VLT-01。
2. **現況與預期**：任何支援代幣都以 1:1 記入 USDC 餘額（PoC）。預期：只有 USDC 能入帳，或每種代幣分帳。
3. **根因與理由**：餘額沒有代幣維度。
4. **推薦與替代**：階段 0：部署後不呼叫 `addSupportedToken`。階段 3：`depositToken` 只接受 USDC（或移除），`addSupportedToken` 移除（D9）。替代：餘額改為 `mapping(token => mapping(account => uint256))`，影響全部合約與後端，與「USDC 為主要支付資產」的產品定位不符。
5. **檔案**：`Vault.sol`、`IVault.sol`、部署腳本。
6. **實作步驟**：依 D9。
7. **連動**：ABI 移除函式；後端 `onDeposit` 檢查 `token == USDC`，否則告警。
8. **相依與平行**：SC-09、D9。
9. **歷史資料**：確認從未加入其他代幣（`TokenAdded` 事件）。
10. **測試**：附錄 A 的 `test_CR_VLT_01_*` 改為斷言 revert。
11. **驗收**：測試通過。
12. **部署、恢復與剩餘風險**：無。
13. **工作量**：S。

##### TASK-BE-15 F16 後端配套

1. **對應**：F16、F19（後端部分）。
2. **現況與預期**：poster 以角色制組批。預期：poster 逐筆組裝簽名項目、預檢、處理逐筆結果；鏈下退款時點延後到寬限期後；Exit 期間停簽；供應商可取得自行上鏈所需資料。
3. **根因與理由**：配合合約介面變更。
4. **推薦與替代**：
   - poster：從 PG 組裝 `SettlementItem`（圈存、兩份簽名、BE-18 保存的用量簽名、Gateway 結算附署），每筆 `eth_call` 預檢，失敗者隔離並記錄原因。
   - Indexer：處理 `SettlementItemApplied`／`Rejected`，以 `(txHash, logIndex)` 冪等。
   - 永久被拒的項目（如寬限期後仍餘額不足）依 D22 寫反向分錄。
   - `LockAuthorization.nonce` 改為每使用者遞增，於 prepare 在 PG 交易內配發。
   - expiryCron 退款時點改為 `expiresAt + SETTLEMENT_GRACE`。
   - Exit 期間停簽：以 `ExitRequest` 鏡像（IX-04）檢查，prepare 與 issue 回傳新錯誤碼（提案 `EXIT_IN_PROGRESS`）。
   - 供應商取得證據（提案）：`GET /v1/provider/:address/settlement-evidence/:macaroonId`（AuthQuery 認證），回傳自行上鏈所需資料。
   - 啟動時以 `getSettlement(macaroonId)` 對帳。
5. **檔案**：`workers/settlementPoster.js`（改寫）、`indexer/handlers.js`、`api/services/issuanceService.js`、`workers/expiryCron.js`、`api/routes/index.js`、schema。
6. **實作步驟**：依合約介面凍結後實作；與 SC-01 同時在 anvil 整合測試。
7. **連動**：API 新端點與錯誤碼；DB；Redis 停簽標記（可由 PG 重建）。
8. **相依與平行**：SC-01、BE-02、BE-18、IX-04、D22。
9. **歷史資料**：舊格式 SETTLED 須在升級前排空（§12.3）。
10. **測試**（anvil）：200 筆中 1 筆餘額不足 → 199 筆上鏈；同批重送 → 全部 `ALREADY_SETTLED`；Gateway 停止後供應商以證據端點取得資料並自行上鏈成功；Exit 中的帳戶簽發被拒。
11. **驗收**：測試通過；三方對帳差異為 0。
12. **部署、恢復與剩餘風險**：與 SC-01 同步部署。
13. **工作量與未決**：L。未決：D22。

##### TASK-BE-16 F17 後端配套

1. **對應**：F17（後端部分）、CR-API-01 的延伸。
2. **現況與預期**：簽發回傳 HMAC Macaroon，供應商無法驗證。預期：回傳 x402 `PaymentPayload`（含 `gatewayAttestation`）；提供供應商參考驗證程式；移除 HMAC。
3. **根因與理由**：見 §8.2。
4. **推薦與替代**：新增 `core/credential.js`（提案）作為參考驗證實作；`/x402/supported` 回傳附署者；過渡期兩種格式並存 1 小時後移除 HMAC；移除 `MACAROON_ROOT_KEY`、`MacaroonTicket.gatewaySignature`、`rootKeyId`（以 migration 在過渡期後刪除）。替代：保留 HMAC 作為內部識別（無必要）。
5. **檔案**：`core/macaroon.js`（移除）、`core/credential.js`（提案）、`issuanceService.js`、`api/routes/index.js`、`signer/index.js`、schema、YAML、設計文件 §6.1、§10。
6. **實作步驟**：參考驗證程式與向量 → 回傳格式 → 雙軌 → 移除。
7. **連動**：API 回應格式（重大變更，需版本說明）；前端 A 不受影響（不使用簽發）。
8. **相依與平行**：SC-02、BE-08、BE-06。
9. **歷史資料**：既有 HMAC 憑證自然到期。
10. **測試**：供應商以參考驗證程式本地驗證 payload；篡改任一欄位驗證失敗；撤銷附署者後驗證失敗。
11. **驗收**：供應商不呼叫 Gateway 即可完成驗證。
12. **部署、恢復與剩餘風險**：雙軌期可回滾。
13. **工作量**：M。

##### TASK-BE-17 爭議 API 與 F18／F20 後端配套

1. **對應**：F18、F20（後端部分）、CR-LED-06；YAML 已規劃的 `/disputes*`。
2. **現況與預期**：沒有爭議 API；供應商有任何爭議即全額凍結。預期：提供查詢與便利代送（使用者仍可直接呼叫合約）；出金只保留爭議金額；Indexer 處理新的賠付與保證金事件。
3. **根因與理由**：尚未實作；凍結語意隨 F18 改變。
4. **推薦與替代**：實作 `GET /disputes`、`GET /disputes/{id}`、結算紀錄或證明查詢（依 D13）；寫入類端點（開爭議、提交證據）只做「代送已由使用者簽好的交易」或乾脆不提供，以免 Gateway 成為必經之路（符合產品原則 3）；供應商出金上限改為 `min(熱帳本, 鏈上) − 爭議中金額`；Indexer 處理 `paidFromBalance`、`paidFromStake`、`unpaid` 與保證金事件，並依 BE-07 寫分錄。`/disputes/{id}/resolve` 為 owner 操作，不經 Gateway（YAML 移除或標註）。
5. **檔案**：`api/routes/index.js`、`api/services/disputeService.js`（提案）、`withdrawService.js`、`indexer/handlers.js`、schema、YAML。
6. **實作步驟**：讀取端點 → 出金保留語意 → Indexer → （選做）代送。
7. **連動**：OpenAPI；前端 C 階段的爭議頁面依賴。
8. **相依與平行**：SC-03、SC-05、BE-07。
9. **歷史資料**：舊爭議資料以「舊規則」標記。
10. **測試**：爭議中的供應商可領出「餘額 − 爭議金額」；逾時結案後保留解除；賠付分項與鏈上事件一致。
11. **驗收**：YAML 中保留的爭議端點全部有實作與測試。
12. **部署、恢復與剩餘風險**：可回滾。
13. **工作量**：L。

#### 階段 4

##### TASK-SC-08 治理可見性與升級檢查

1. **對應**：CR-VLT-03、CR-GOV-01、F4；不變式 I12。
2. **現況與預期**：所有特權操作即時生效、無人監看；沒有 layout 快照與升級程序。預期：測試網上特權操作可被即時看見並告警；任何升級前自動比對 layout；主網前部署 timelock。
3. **根因與理由**：測試網刻意延後 timelock（使用者決策），但連可見性也缺。
4. **推薦與替代**：layout 快照（TST-03）作為升級前必過檢查；升級腳本（提案 `foundry/script/Upgrade.s.sol`）在升級前後讀取關鍵狀態比對；治理事件告警（IX-04、OPS-03）；主網前改用 `Ownable2StepUpgradeable`（命名空間儲存，與現有 layout 相容）並由 `TimelockController` 持有 owner，延遲 ≥ Exit 窗口＋寬限（D17）。替代：多簽持有 owner（降低單鑰風險，但不提供使用者退出時間）。
5. **檔案**：`foundry/script/Upgrade.s.sol`（提案）、`foundry/storage-layout/`、各合約繼承（主網階段）。
6. **實作步驟**：快照與升級腳本（隨階段 0、3）→ 告警（隨 IX-04、OPS-03）→ timelock（主網門檻）。
7. **連動**：部署流程。
8. **相依與平行**：TST-03、IX-04、OPS-03、D17。
9. **歷史資料**：不適用。
10. **測試**：故意在測試分支中插入一個變數於中間 → layout 檢查失敗；`setAuthorizedContract` 在 anvil 執行 → 後端產生告警。
11. **驗收**：升級腳本與檢查可在 anvil 演練；治理事件告警可見。
12. **部署、恢復與剩餘風險**：測試網階段 owner 仍可即時取走資金（已接受）。
13. **工作量**：M。

##### TASK-SC-10 跨鏈修正或凍結

1. **對應**：CR-XC-01、CR-XC-02、CR-XC-03；D11。
2. **現況與預期**：見 §5.5。預期：本階段不啟用；啟用前修正見證者信任與 solver 退出。
3. **根因與理由**：CCTP 整合未完成。
4. **推薦與替代**：推薦凍結（SC-09 不設定角色、不加 solver）。日後啟用時：移除 solver 只停止新墊付、仍可提領可用流動性；報銷以 CCTP `MessageTransmitter` 的訊息驗證或至少檢查合約實際 USDC 餘額增加；`setFeeRate` 實際使用或移除；`_solverPendingReimbursement` 於報銷時遞減；後端處理 `SolverFunded`（入帳分錄，並 upsert 帳戶列）。
5. **檔案**：`Solver.sol`、`CrossChainSettlement.sol`、`indexer/handlers.js`、部署腳本。
6. **實作步驟**：依 D11。
7. **連動**：ABI、Indexer。
8. **相依與平行**：D11。
9. **歷史資料**：確認測試網無進行中 intent。
10. **測試**：附錄 A 的 `test_CR_XC_01_*` 改為斷言可提領；報銷金額未到帳時 revert。
11. **驗收**：凍結：部署輸出無 solver 與跨鏈角色。
12. **部署、恢復與剩餘風險**：凍結無風險。
13. **工作量**：S（凍結）／L（修正）。

##### TASK-BE-13 金鑰管理與角色分離

1. **對應**：CR-SIG-03；主網門檻。
2. **現況與預期**：三把金鑰在 API 與 worker 行程中以環境變數載入；`signer/index.js` 第 8 行註解宣稱 settlementPoster 金鑰「無法偽造金額」與實作不符；挑戰服務與 poster 共用金鑰。預期：簽署在獨立服務中進行，私鑰不在應用程式記憶體；各用途分金鑰。
3. **根因與理由**：開發便利。
4. **推薦與替代**：獨立簽署服務（最小 API：簽 WithdrawProof、附署、送交易）＋雲端 KMS；挑戰服務使用獨立金鑰；修正註解。替代：MPC 門檻簽名（設計文件 §12.1 的中期方向）。
5. **檔案**：`signer/`（拆出）、部署設定。
6. **實作步驟**：介面抽象 → KMS 實作 → 服務拆分 → 註解修正。
7. **連動**：無對外介面。
8. **相依與平行**：無；F16 後 poster 金鑰無特權，優先級可下降。
9. **歷史資料**：輪換金鑰時遵循 F13 SOP（附署者先加新、等舊憑證過期、再撤銷）。
10. **測試**：API 行程記憶體中不存在私鑰（以設定檢查）；KMS 不可用時出金 fail-closed。
11. **驗收**：主網門檻檢查清單通過。
12. **部署、恢復與剩餘風險**：KMS 可用性成為依賴。
13. **工作量**：M。

##### TASK-BE-14 結算吞吐與排程

1. **對應**：§4.5 的吞吐上限（每小時一批、每批 ≤500）。
2. **現況與預期**：積壓超過 500 張時需多個小時才能清空，延後供應商可出金時間。預期：每次執行清空積壓（受 gas 與批次上限約束）。
3. **根因與理由**：每次只處理一批。
4. **推薦與替代**：每次執行迴圈組批直到積壓清空或達單次上限；批次大小依 F16 的 gas 實測（約 200）；保留「每小時」週期（使用者先前決策）。替代：縮短週期（偏離決策）。
5. **檔案**：`workers/settlementPoster.js`、`core/config.js`。
6. **實作步驟**：迴圈與上限設定 → 指標輸出。
7. **連動**：無。
8. **相依與平行**：BE-04。
9. **歷史資料**：不適用。
10. **測試**：1,200 張積壓在一次執行中完成。
11. **驗收**：積壓指標在每次執行後歸零。
12. **部署、恢復與剩餘風險**：gas 費用集中。
13. **工作量**：S。

##### TASK-OPS-03 監控、告警與基礎設施

1. **對應**：§4.6。
2. **現況與預期**：告警只是 stdout JSON；沒有 Redis 持久化範本、多 RPC、死信工具。預期：關鍵指標可被接收與告警；基礎設施具備恢復能力。
3. **根因與理由**：維運未規劃。
4. **推薦與替代**：告警通道（日誌管線 → 告警系統）；指標：Indexer 落後區塊、Outbox 積壓與耗盡、批次狀態、三方對帳差異、Exit 距 `claimableAt` 的剩餘時間、治理事件；Redis AOF（`appendfsync everysec`）與 HA 範本；ethers `FallbackProvider` 多 RPC；死信與 Outbox 重放工具。
5. **檔案**：部署設定、`scripts/`（提案）。
6. **實作步驟**：依優先順序：Indexer 落後與 Exit 期限告警 → 對帳差異 → 其他。
7. **連動**：`/meta` 可共用指標。
8. **相依與平行**：IX-02、BE-12。
9. **歷史資料**：不適用。
10. **測試**：停 Indexer 5 分鐘 → 告警；製造對帳差異 → 告警。
11. **驗收**：演練紀錄。
12. **部署、恢復與剩餘風險**：無。
13. **工作量**：M。

##### TASK-DOC-01 文件同步

1. **對應**：CR-API-03、F5 缺漏、§7 的文件與實作不符（F12、F15 狀態、`signer/index.js:8`、`Vault.sol:18` 註解）、§15.9 的錯誤取捨。
2. **現況與預期**：設計文件與 YAML 有多處與程式不符。預期：每個修正任務同步更新對應文件；YAML 未實作端點標示狀態。
3. **根因與理由**：文件先於實作撰寫。
4. **推薦與替代**：YAML 未實作端點加 `x-implementation-status: planned`（提案擴充欄位）或移到獨立的規劃檔；設計文件 §12.0／§15.2 加入 F5、更正 F12、F15 狀態並連結本文件；每個 PR 檢查清單包含文件同步。
5. **檔案**：`X402_Interface_Design.md`、`Gateway_interface.yaml`、`Redis_key_struct.txt`、程式註解。
6. **實作步驟**：隨各任務進行。
7. **連動**：無。
8. **相依與平行**：隨各任務。
9. **歷史資料**：保留歷史審計紀錄，以「更正」註記，不刪除。
10. **測試**：TST-03 的路由比對通過。
11. **驗收**：文件與程式一致性檢查無差異。
12. **部署、恢復與剩餘風險**：無。
13. **工作量**：S（每次）。

---

## 11. 測試計畫

### 11.1 既有覆蓋（本輪結果）

| 套件 | 本輪結果 | 性質 | 結構性盲點 |
|------|---------|------|-----------|
| `Backend/test/eip712-vector.test.js` | 9 通過 | JS 與 Solidity digest 位元級比對 | 只涵蓋 `LockAuthorization`、`UsageReport`；不含 `WithdrawRequest`、`WithdrawProof`、`AuthQuery`、64-byte 簽名 |
| `Backend/test/gateway-unit.test.js` | 28 通過 | 單元 | 出金只檢查設定值存在 |
| `Backend/test/gateway-flow.test.js` | 15 通過 | 真實服務碼＋記憶體替身 | 替身的 `create` 不模擬主鍵衝突、沒有 Outbox 重放與多實例，因此看不到 CR-ISS-01、CR-LED-01、CR-WK-01 |
| `Backend/test/indexer-exit.test.js` | 15 通過 | 真實 handler＋替身 | 不模擬外鍵、不跑多輪掃描，看不到 CR-IDX-02 |
| `foundry` 11 個 suite | 130 通過 | 單元、fuzz、2 組 invariant | invariant handler 不包含「換角」「加代幣」（屬治理），不包含逐筆結算（尚不存在） |
| 覆蓋率 | 上一輪結果：branches 42.68%（Vault 32.50%、Solver 30.43%） | — | 本輪未重跑 |
| `src/redis/test.js` | 未執行 | 需真實 Redis | Lua 腳本從未在真實 Redis 上被測 |

### 11.2 缺陷測試矩陣

「修正前如何失敗」描述測試在缺陷存在時的觀察結果；「修正後如何通過」描述修法生效後的斷言。「本輪狀態」只記錄本輪實際執行的情況。

| 缺陷 | 測試（名稱為提案，PoC 名稱為本輪實際名稱） | 層級 | 修正前如何失敗 | 修正後如何通過 | 本輪狀態 |
|------|----------------------------------------|------|---------------|---------------|---------|
| CR-LED-01 | `ledger.depositCreditedOnce`、`ledger.expiryReleasedOnce` | 整合 | 可用餘額為入金的 2 倍；到期後 locked 為負 | 可用＝入金；locked＝0 | 隔離重現 LED-01a／01b 已執行（缺陷成立） |
| CR-LED-07 | `ledger.reportAfterExpiryRejectedAndReleased` | 整合 | 回報得到 409、locked 永不釋放 | 回報得到 `MACAROON_EXPIRED`，到期流程釋放 | 隔離重現 LED-07 已執行 |
| CR-WK-01 | `outbox.concurrentWorkersExactlyOnce` | 整合（真實 PG） | 兩個 worker 處理同一事件 | 每事件恰一次 | 待寫（需真實 PG） |
| CR-ISS-01 | `issuance.duplicateUuidRejectedBeforeRedis` | 整合 | 受害者 hash 被刪 | 回 `DUPLICATE_MACAROON`，受害者 hash 存在 | 隔離重現 ISS-01 已執行 |
| CR-SET-01 | `test_CR_SET_01_*` ×3 → `Regression.zeroAndInsufficientIsolated`；`settlement.zeroItemsExcluded` | 合約＋整合 | Vault revert、批次永久失敗 | 後端不送 0 元、隔離餘額不足者；F16 後合約逐筆跳過 | PoC 已執行；隔離重現 SET-01 已執行 |
| CR-SET-02 | `test_CR_SET_02_*` → `settlement.ambiguousFailureNoDoublePost` | 合約＋整合（anvil） | 同一批成員以不同 root 第二次扣款 | 批次停在 SENDING，對帳後標 POSTED，鏈上只扣一次 | PoC 與隔離重現 SET-02 已執行 |
| CR-WD-01 | `withdraw.reclaimUsesOwnNonce`、`withdraw.rpcErrorNoReclaim` | 整合 | 查最新 nonce；RPC 錯誤時退回 | 查該筆 nonce；RPC 錯誤時跳過 | 隔離重現 WD-01a／01b 已執行 |
| CR-WD-04 | `withdraw.postCommitFailureSinglePath` | 整合 | 熱帳本多 2× 金額 | proof 不外流且熱帳本不變 | 隔離重現 WD-04 已執行 |
| CR-SIG-01 | `test_CR_SIG_01_*` ×3；向量 `compactEqualsExpanded`；`issuance.storesCanonicalSig` | 合約＋向量＋整合 | 合約對 64-byte revert；後端保存 64-byte | 後端保存 65-byte；挑戰成功 | PoC 與隔離重現 SIG-01 已執行 |
| CR-IDX-01 | `check-event-abi`；`indexer.slashDecoded` | 腳本＋單元 | 解碼失敗、事件被略過 | 解碼成功、質押更新 | 上一輪腳本＋本輪 `processLog` 重現已執行 |
| CR-IDX-02 | `indexer.unknownAccountExitDoesNotStall`、`indexer.rescanAfter24hIdempotent` | 整合 | 水位停住，後續 Deposit 不入帳 | 水位前進，Deposit 入帳 | 隔離重現 IDX-02 已執行 |
| CR-IDX-03 | `indexer.reorgReversesDeposit` | 整合（anvil） | 被移除的入金仍在熱帳本 | 偵測分叉並撤銷 | 待寫 |
| CR-DSP-02 | `dispute.settledTicketStillPosted` | 整合 | 憑證停在 DISPUTED，不上鏈 | 照常上鏈 | 隔離重現 DSP-02 已執行 |
| CR-OPS-02 | `recovery.drillAfterFlush` | 整合 | 載入即拋錯 | 重建後與清空前一致 | 實際執行 V7 已重現 |
| F16 | `test_F16_settlementRoleDebitsWithoutUserAuth_thenExits` → `Regression.F16_noDebitWithoutUserAuth` | 合約 | 角色可任意扣款並經 Exit 領出 | 無使用者簽名的項目被跳過 | PoC 已執行 |
| F20 | `test_F20_disputeOnNeverSettledCredential_autoResolveDrainsProvider` → `Regression.F20_noDisputeWithoutSettlement` | 合約 | 未付款憑證可求償 | revert | PoC 已執行 |
| CR-VLT-02／REG-01／REG-02／DSP-01 | 對應 PoC → F18 回歸測試 | 合約 | 卡死、滯留、逃脫、不一致 | 質押補足、入國庫、解質押被擋、駁回附退款 revert | PoC 已執行 |
| CR-PGW-01／VLT-01／VLT-03／VLT-04／XC-01 | 對應 PoC | 合約 | 見 §5.1 | 依 SC-06、SC-07、SC-08、SC-04、SC-10 | PoC 已執行 |

### 11.3 整合與故障注入情境

| 情境 | 注入方式 | 預期（修正後） |
|------|---------|---------------|
| 簽發中途 PG 中斷 | 在 PG 交易前停止 PostgreSQL 容器 | 熱帳本不變、無孤兒圈存 |
| 回報後 Redis 重啟 | 回報成功後重啟 Redis（AOF 開啟與關閉兩種） | Outbox 補齊、只套用一次 |
| poster 等待收據時 RPC 中斷 | anvil 前加可切斷的 TCP 代理 | 不重複上鏈 |
| Indexer 處理後、推進水位前終止 | 在 handler 後 `process.kill` | 重啟不重複套用 |
| Outbox 多實例 | 同時啟動 3 個 worker | 每事件恰一次 |
| 鏈重組 | anvil snapshot／revert 製造替換鏈 | 撤銷被移除的入金 |
| Redis 全毀 | `FLUSHALL` 後執行重建 | 與清空前一致 |
| RPC 回錯 | 本機 JSON-RPC 代理對 `eth_call` 回錯（本輪 WD-01a 使用相同手法） | 出金拒絕、回收跳過 |

### 11.4 日後重現所需環境與命令

| 項目 | 需求 |
|------|------|
| Docker | Docker Desktop（Windows 需具備連線 daemon 的權限）或 CI service containers |
| PostgreSQL | 16，`DATABASE_URL` 指向測試庫 |
| Redis | 7，`--appendonly yes` |
| Foundry | `forge`／`anvil` 1.7.x（本輪 1.7.1） |
| Node.js | 22.x（本輪 22.12.0） |

```bash
docker compose -f Backend/docker-compose.test.yml up -d
```
```bash
cd Backend && npm run test:int
```
```bash
cd foundry && forge test --match-contract Regression -vv
```

附錄 A 的 PoC 可在不修改 repo 的情況下重跑：建立任一目錄，放入附錄 A 的 `foundry.toml` 與測試檔，複製 `foundry/src` 與 `foundry/test/helpers`，於該目錄執行 `forge test --match-contract PoC -vv`，預期 18 個測試全部通過（代表缺陷仍存在）。附錄 B 的腳本放在任意位置，於 `Backend/` 目錄下以 `node <路徑>/repro-backend.js` 執行，預期 13 個情境的 `ok` 皆為 true。

### 11.5 本輪未執行的驗證及影響

| 未執行 | 原因 | 影響 |
|--------|------|------|
| 真實 PG／Redis 整合 | Docker 需提權；WSL 未安裝套件，本輪不安裝 | Lua 實際語意、SQL 鎖語意、外鍵是否存在於實際資料庫，只能以讀碼與替身判斷 |
| anvil 端到端 | 無部署腳本 | 後端與合約之間的實際互動（ABI 編碼、事件順序）未驗證 |
| 測試網 RPC | 無設定 | L2 確定性與重組行為未觀察 |
| `forge coverage` | 本輪聚焦核實 | 覆蓋率沿用上一輪數字 |
| gas 實測 | F16 尚未實作 | `Defect_Fix_Plan.md` 的 gas 數字仍是估計 |

---

## 12. 資料遷移、部署切換、恢復與驗收

### 12.1 共通原則

1. 不假設環境可清空重建；每次變更前備份（`pg_dump`、Redis RDB 快照），並保留可回復的步驟。
2. 所有資料修正腳本先以 `--dry-run` 輸出差異報告，人工確認後才寫入；寫入動作記錄在 `AuditLog`。
3. 部署期間依序停止寫入者：API 的寫入端點（或整個 API）→ workers → Indexer；恢復時反向啟動並觀察對帳。
4. 涉及鏈上資金的人工修正（例如 CR-SET-02 的反向結算）需雙人覆核。

### 12.2 階段 1 後端修正的部署程序

1. 備份 PG 與 Redis。
2. 停止 API 寫入、workers、Indexer；等待 Outbox 處理完畢（`processed = false` 筆數為 0）。
3. `prisma migrate deploy`（OPS-01 之後的 migration）。
4. 依序執行回填與還原腳本（皆先 dry-run）：BE-05 出金 nonce 回填、BE-06 簽名展開、BE-07 爭議憑證還原、IX-02 `ProcessedEvent` 回填、IX-04 `macaroonIdHash` 回填。
5. 執行熱帳本校正（§12.4），人工確認差異後寫入。
6. 部署新版程式；啟動 Indexer → workers → API。
7. 觀察 24 小時：對帳差異、Indexer 落後、批次狀態、Outbox 積壓。
8. 回滾：還原程式版本即可（新欄位與新表對舊程式無影響）；若校正已寫入，保留校正結果（它比舊值更正確）。

### 12.3 合約變更（F16~F20）的切換

**選項 A：UUPS 升級**（保留地址與餘額）

1. 公告維護時間；停止新簽發（prepare／issue 回傳維護錯誤）。
2. 等待最長 TTL（3600 秒）＋寬限，讓全部圈存結算或到期。
3. 以舊 `postSettlementBatch` 上鏈全部 SETTLED，並以 `isBatchPosted` 確認。
4. 等待或處理進行中的爭議（依 D1 的逾時規則或人工裁決）；進行中的 Exit 不受影響（Vault 餘額與 ExitManager 狀態保留）。
5. 執行 TST-03 的 layout 比對；以升級腳本升級並在同一交易或緊接著設定新參數、遷移附署者集合、清除 `ROLE_SETTLEMENT`。
6. 部署 BE-15、BE-16、BE-17；恢復簽發。
7. 回滾：只有在 layout 相容時才能升回舊實作；新寫入的逐筆紀錄會被舊實作忽略，因此回滾前要再次排空。

**選項 B：重新部署**（新地址）

1. 部署新一組 proxy；Gateway 以新地址提供服務。
2. 舊 Vault 進入「只出不進」：停止舊簽發與結算（排空程序同選項 A 第 1~3 步），使用者以 Gateway 出金或 Exit 取回。
3. Indexer 同時監聽新舊兩組合約，直到舊 Vault 餘額歸零。

測試網建議選項 B（避免 storage 風險、可並行驗證）；主網建議選項 A（D21）。

### 12.4 熱帳本校正程序

BE-02 完成前使用鏈上推算公式，完成後改用 PG 帳本：

1. 在選定區塊高度 H 讀取每個帳戶的鏈上餘額。
2. 計算每位使用者：`LOCKED = Σ LOCKED 憑證 maxCap`；`AVAILABLE = 鏈上餘額 − LOCKED − Σ SETTLED 未上鏈 actual − Σ 未使用出金 proof 金額`。
3. 計算每個供應商：`PENDING = 鏈上餘額 + Σ SETTLED 未上鏈 credit − Σ 未使用出金 proof 金額`。
4. 與目前 Redis 比較，輸出差異（含可能原因：重複入帳、重複釋放、回收錯誤、被刪圈存）。
5. 人工確認後寫入 Redis（BE-02 後同時寫入開帳分錄）。

### 12.5 恢復演練

| 演練 | 步驟 | 通過條件 |
|------|------|---------|
| Redis 遺失 | 停寫 → `FLUSHALL` → 重建 → 對帳 | 三方差異為 0 |
| PG 還原 | 由備份還原到 T 時點 → Indexer 從 T 時點的水位重掃 → 對帳 | 差異只限 T 之後的鏈下操作，且有清單 |
| Indexer 長時間停機 | 停 48 小時 → 恢復 | 不停擺、不重複套用 |
| 批次卡住 | 製造 SENDING 狀態後終止 poster | 恢復後正確收斂 |

### 12.6 完成條件

**本文件（審查與計畫）的完成** 不等於風險已修復。以下完成條件屬於實作階段。

**後端核心正確性完成條件**（不依賴前端）：

1. §6 中全部 P0 的後端缺陷（CR-LED-01、CR-ISS-01、CR-SET-01、CR-SET-02、CR-WD-01、CR-IDX-02、CR-DSP-02）在 TST-01 的真實整合環境中，對應測試由失敗轉為通過，並完成缺陷重現驗證。
2. 三方對帳在連續 7 天的測試網運作中差異為 0，或每筆差異都有已解釋的原因。
3. Redis 遺失演練與 Indexer 停機演練通過（§12.5）。
4. 階段 1、2 的任務全部合併，文件同步（DOC-01）。

**合約核心正確性完成條件**：

1. 不變式 I1~I11（§5.3）全部有對應的 invariant 或單元測試，且在 256 runs × 128,000 calls 下通過；I12 在測試網階段明確標示為已接受風險。
2. 附錄 A 的 18 個 PoC 全部改寫為回歸測試並通過，且完成缺陷重現驗證。
3. 每筆結算 gas 有實測值；storage layout 快照比對通過。
4. 部署腳本可在 anvil 與 Base Sepolia 重現部署，角色檢查全部通過。

**前端**：沿用 `frontend/docs/INTEGRATION_PLAN.md` §7，A 的完成另需本文件 §13 列出的後端任務完成。

---

## 13. 前端串接依賴（A／B／C）

前端本階段只做既有頁面的串接（`frontend/docs/INTEGRATION_PLAN.md`），不新增頁面、不改視覺。本節只說明後端與合約任務如何影響前端的 A／B／C，不擴大前端範圍。

| 前端項目 | 依賴的後端／合約任務 | 理由 |
|---------|---------------------|------|
| B1 CORS | TASK-BE-09 | — |
| B2 `/meta` | TASK-BE-09、TASK-OPS-02、TASK-SC-09 | 需要鏈設定與合約地址 |
| B3 port 與範例設定 | TASK-BE-09 | — |
| B4 部署與示範資料腳本 | TASK-SC-09；示範資料腳本可沿用 TST-01 的 harness | 前端計畫的示範腳本走 prepare → 簽名 → issue → report，F17 後需改寫 |
| A1 環境與鏈設定 | B1~B3、TASK-OPS-02 | — |
| A4 使用者 dashboard | TASK-BE-01、TASK-IX-02、TASK-IX-05 | 否則顯示的可用餘額是重複入帳後的數字，或因 Indexer 停擺而停在舊值 |
| A5 Provider 清單 | TASK-IX-01 | 罰沒後的質押額 |
| A6 Provider dashboard | TASK-BE-01、TASK-IX-02 | 供應商 pending 與入帳 |
| A7 資料同步狀態 | TASK-BE-09（`/meta` 的 Indexer 進度）、TASK-IX-03（確定性等級的語意） | — |
| C 入金、Provider 註冊、交易與憑證列表 | 階段 1 完成 | 沒有額外阻擋 |
| C 使用者出金 | TASK-BE-05、TASK-BE-10 | 回收與重放問題 |
| C Provider 出金 | TASK-BE-17（F18 凍結語意） | — |
| C Exit | TASK-SC-01、TASK-BE-11、TASK-SC-04 | F16 前 Exit 可被角色制結算架空 |
| C 爭議 | TASK-SC-03、TASK-SC-05、TASK-BE-17 | — |

前端計畫 §3.2 已列出的後端問題（CORS、port、`/meta`、部署腳本、讀取端點無認證、`WithdrawRequest` 無 nonce、`totalEarned` 含未上鏈）均已對應到本文件的任務；其中「讀取端點無認證」依 D18 維持為設計說明。

---

## 14. 決策事項

### 14.1 使用者先前已決定的事項（沿用，不重新討論）

| 事項 | 決定 | 來源 |
|------|------|------|
| 結算上鏈週期 | 每小時 | 先前階段的回覆（「2. 每小時」） |
| 供應商 pubKey | 選填 | 先前階段的回覆（「3. 選填」） |
| 治理 timelock | 測試網階段不部署 | 先前階段的回覆（「4. 目前沒有上主網的打算……應該連 timelock 都不用」） |
| 前端：測試網、查詢工具、標籤、價格欄、B5／B6 | Base Sepolia、`@tanstack/react-query`、同意 6 項標籤調整、價格欄改顯示質押、本階段不做 B5／B6 | `frontend/docs/INTEGRATION_PLAN.md` §6 決策結果 |

### 14.2 決策事項（已於 2026-10-03 全部採納推薦選項，見 AGENTS.md）

前 7 項沿用 `Defect_Fix_Plan.md` §7（使用者尚未回覆）。「推薦」是本文件的建議，**不是**已確認的決策；受影響任務在決策前只能進行不依賴答案的部分。

| # | 事項 | 選項 | 推薦 | 理由 | 受影響任務 |
|---|------|------|------|------|-----------|
| D1 | 仲裁逾時的預設結果 | (a) 不退款、保證金退還 (b) 全額退款 (c) 對半 | (a) | 仲裁者缺席不歸咎任一方；(b) 使使用者對任何已回應的爭議享有免費選擇權 | SC-03 |
| D2 | 爭議保證金 | 固定額／比例／兩者取大 | `max(0.1 USDC, 10%)` | 固定額對微支付過重，純比例在小額時嚇阻不足 | SC-03、BE-17 |
| D3 | `DISPUTE_WINDOW` | 維持 14 天／縮短 | 72 小時，自上鏈起算 | 降低供應商曝險與所需質押 | SC-03、SC-05 |
| D4 | `SETTLEMENT_GRACE` | 1~6 小時 | 2 小時 | 需大於結算週期（1 小時）加上鏈延遲；越長則未用圈存退款越慢 | SC-01、SC-04、BE-15 |
| D5 | `ARBITRATION_PERIOD` | 3~14 天 | 7 天 | 爭議約在 10 天內必定結案 | SC-03 |
| D6 | 供應商曝險控制 | Gateway 風控／鏈上收入延遲提領 | 先做 Gateway 風控 | 鏈上延遲提領需時間分桶，複雜度高 | BE-15 |
| D7 | 部署目標限定 L2 | 是／否 | 是 | 逐筆驗證在 L1 不經濟；前端已選 Base Sepolia，方向一致，但此項本身尚未正式確認 | SC-01、OPS-02 |
| D8 | 鏈下帳本的權威 | PG 權威、Redis 投影／維持 Redis 權威並精確鏡像 | PG 權威 | Redis 遺失不應等於帳本遺失；PG 交易提供原子性 | BE-02、BE-12 |
| D9 | 資產範圍 | 只支援 USDC／多代幣分帳 | 只支援 USDC | 產品定位以 USDC 為主；多代幣需重寫全部記帳 | SC-07 |
| D10 | Gas 代付（PaymentGateway） | 停用／加入使用者授權後保留 | 本階段停用 | 後端沒有使用它；目前形式等同 paymaster 可扣任意餘額 | SC-06、SC-09 |
| D11 | 跨鏈 Solver | 凍結（不啟用）／本階段修正 | 凍結 | 缺 CCTP 到帳驗證；後端未處理相關事件 | SC-10、SC-09 |
| D12 | ERC-1271 智慧合約錢包 | 本階段不支援／支援 | 本階段不支援 | Privy 內建錢包為 EOA；支援需改三個合約與後端驗簽，並處理簽名可撤銷的語意 | （日後新任務） |
| D13 | 結算紀錄的資料結構（F16／F20） | 草案的 nonce 位元圖＋每批 Merkle root／以 `macaroonId` 為鍵的逐筆紀錄 | 逐筆紀錄 | 一個結構同時提供防重放、`isLockSettled` 與爭議查證，不需 Merkle 基礎設施；每筆約多 20,000 gas，在 L2 上可接受（需實測確認） | SC-01、SC-05、BE-15、BE-17 |
| D14 | F16 的代送規則 | 任何人隨時可送／寬限期前需 Gateway 結算附署，之後才開放供應商單獨上鏈；是否把供應商雙簽列為可罰沒證據 | 兩階段＋雙簽可罰沒 | 避免供應商以較高金額搶先上鏈，同時保留 Gateway 失聯時的退路 | SC-01、SC-03、BE-15 |
| D15 | 0 元回報 | 視為合法（鏈下全額退回、不上鏈）／拒絕 | 合法、不上鏈 | 「沒有用量」是正常結果；拒絕會讓圈存只能等到期 | BE-04 |
| D16 | pause 與結算 | 逐筆簽名結算不受 pause／暫停時延長 Exit 期限 | 不受 pause | 兩條路徑可用性對稱，且實作最簡單 | SC-01、SC-04 |
| D17 | 主網 timelock 延遲 | ≥ Exit 窗口＋寬限／其他 | ≥ Exit 窗口＋`SETTLEMENT_GRACE` | 讓不同意變更的使用者能先離開；測試網依既有決定不部署 | SC-08 |
| D18 | 讀取端點的隱私 | 維持公開並寫入文件／加 AuthQuery 認證 | 維持公開並寫入文件 | 與前端計畫 §5.2 一致；CR-ISS-01 的修法不依賴隱藏 UUID | BE-03、DOC-01 |
| D19 | 積壓處理 | 每小時一次但清空積壓／縮短週期 | 每小時一次並清空積壓 | 不改變既有的「每小時」決定 | BE-14 |
| D20 | L2 事件的確定性等級 | `latest`＋N 確認／`safe`／`finalized` | `safe`，並保留重組偵測 | 在延遲與安全之間取中；`finalized` 延遲約十餘分鐘 | IX-03 |
| D21 | 合約變更的切換方式 | UUPS 升級／重新部署 | 測試網重新部署，主網升級 | 測試網避免 storage 風險並可並行驗證；主網保留地址與餘額 | SC-01~07、§12.3 |
| D22 | 永久無法上鏈項目的損失歸屬 | 供應商承擔並沖銷鏈下帳／國庫承擔 | 供應商承擔，鏈下帳反向沖銷，並以準確的熱帳本與 Exit 期間停簽降低發生率 | 協議不能憑空產生使用者沒有的鏈上資金；國庫承擔會鼓勵濫用 | BE-04、BE-15 |

---

## 15. 審查限制與未驗證假設

| # | 限制或假設 | 影響 | 如何消除 |
|---|-----------|------|---------|
| L1 | 本機無法連線 Docker daemon（需提權）；WSL Ubuntu 存在但未安裝 redis-server 與 psql，本輪未安裝系統套件 | 真實 PG／Redis 行為未驗證 | TASK-TST-01 |
| L2 | 後端重現使用記憶體替身，替身依程式碼與 Lua 腳本文字模擬語意（主鍵、唯一鍵、外鍵、無條件 DECRBY） | Lua 的數值精度（`tonumber` 為雙精度浮點，超過 2^53 微單位才有影響）與真實腳本執行未驗證 | `src/redis/test.js` 與整合測試 |
| L3 | 假設實際資料庫的外鍵與 `schema.prisma` 一致 | 若某環境以其他方式建表，CR-LED-05 的外鍵錯誤可能不發生（但 Exit 仍不會正確記帳） | TASK-OPS-01 第 1 步的 schema 差異盤點 |
| L4 | `FOR UPDATE SKIP LOCKED` 在自動提交下的行為為靜態判斷 | CR-WK-01 未實際重現 | TST-01 的多實例測試 |
| L5 | anvil 可用，但無部署腳本，未做端到端；合約 PoC 在 forge VM 內執行 | 後端與合約間的實際 ABI 編碼與事件順序未驗證 | TASK-SC-09、TST-01 |
| L6 | 未連線測試網 RPC | L2 確定性與重組行為未觀察 | IX-03 的實測 |
| L7 | 覆蓋率為上一輪數字 | — | 實作階段重跑 |
| L8 | `Defect_Fix_Plan.md` 的 gas 數字為估計 | D13 的取捨依估計做出 | SC-01 的 gas 實測 |
| L9 | 前端只執行 `npm run build`；本輪未重新審查前端程式 | 前端計畫的結論沿用上一階段 | 前端 A 實作時驗證 |
| L10 | 未使用靜態分析工具（如 Slither）；沒有外部審計 | 可能有未發現的合約問題 | 主網前外部審計 |
| L11 | CCTP、Privy 等外部服務未驗證 | 跨鏈與登入流程僅依文件判斷 | 啟用時另行驗證 |
| L12 | PoC 與重現腳本存放於本次 session 的暫存目錄 | 暫存目錄可能被清除 | 原始碼完整保存於附錄 A、B；TASK-TST-02 移入 repo |
| L13 | 「推薦」皆為本文件的建議 | 不得視為已核准 | §14 由使用者決定 |
| L14 | 本輪結論以 Git HEAD `a46261f` 的程式為準 | 之後的程式變更需重新核對行號與結論 | 實作前以 `git diff a46261f` 檢查 |

---

## 附錄 A：合約 PoC

**用途**：在不修改 repo 的情況下重現 §6 的合約層缺陷。每個測試「通過」代表缺陷行為成立；修正後應改寫為回歸測試（TASK-TST-02）。

**目錄結構**（任意位置，例如暫存目錄 `poc/`）：

| 路徑 | 來源 |
|------|------|
| `poc/foundry.toml` | 下方內容，`<repo>` 換成 repo 根目錄的絕對路徑 |
| `poc/src/` | 複製 `foundry/src/`（本輪以 `diff -r` 確認與 repo 完全相同） |
| `poc/test/helpers/` | 複製 `foundry/test/helpers/`（`TestSetup.sol`、`MockUSDC.sol`） |
| `poc/test/PoC.t.sol` | 下方內容 |

**執行與本輪結果**：於 `poc/` 執行 `forge test --match-contract PoC -vv`。本輪結果：18 passed、0 failed（forge 1.7.1、solc 0.8.30）。

```toml
[profile.default]
src = "src"
out = "out"
libs = ["<repo>/foundry/lib"]
allow_paths = ["<repo>/foundry/lib"]
solc_version = "0.8.30"
optimizer = true
optimizer_runs = 200
remappings = [
    "@openzeppelin/contracts/=<repo>/foundry/lib/openzeppelin-contracts-upgradeable/lib/openzeppelin-contracts/contracts/",
    "@openzeppelin/contracts-upgradeable/=<repo>/foundry/lib/openzeppelin-contracts-upgradeable/contracts/",
    "forge-std/=<repo>/foundry/lib/forge-std/src/",
]
```

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// 審查用 PoC（不屬於 repo）。每個測試「通過」代表缺陷行為成立。
import {TestSetup} from "./helpers/TestSetup.sol";
import {MockUSDC} from "./helpers/MockUSDC.sol";
import {X402Types} from "../src/lib/X402Types.sol";
import {IDispute} from "../src/interface/IDispute.sol";
import {Vault} from "../src/Vault.sol";
import {Registry} from "../src/Registry.sol";
import {Solver} from "../src/Solver.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

contract PoC is TestSetup {
    // ── helpers ──────────────────────────────
    function _deposit(address who, uint256 amt) internal {
        vm.startPrank(who);
        usdc.approve(address(vault), amt);
        vault.deposit(amt);
        vm.stopPrank();
    }

    function _register(address who, uint256 stake) internal {
        vm.startPrank(who);
        usdc.approve(address(registry), stake);
        registry.registerProvider("https://p.example", "", "", stake);
        vm.stopPrank();
    }

    function _compact(bytes memory sig65) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig65, 32))
            s := mload(add(sig65, 64))
            v := byte(0, mload(add(sig65, 96)))
        }
        bytes32 vs = bytes32(uint256(s) | (uint256(v - 27) << 255));
        return abi.encodePacked(r, vs);
    }

    function _a(address x) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = x;
    }

    function _u(uint256 x) internal pure returns (uint256[] memory r) {
        r = new uint256[](1);
        r[0] = x;
    }

    function _post(address user, uint256 debit, address provider, uint256 credit, bytes32 root) internal {
        vm.prank(settlementPoster);
        vault.postSettlementBatch(_a(user), _u(debit), _a(provider), _u(credit), 0, root);
    }

    function _openDispute(bytes32 mid, uint256 maxCap, uint256 amount) internal returns (bytes32 id) {
        X402Types.LockAuthorization memory auth = _makeLockAuth(mid, maxCap);
        bytes memory u = _signLockAuth(user1Pk, auth);
        bytes memory g = _signLockAuth(gatewayPk, auth);
        vm.prank(user1);
        id = dispute.openDispute(auth, u, g, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, amount, keccak256("ev"));
    }

    // ── CR-SIG-01 ────────────────────────────
    function test_CR_SIG_01_compactUserSig_challengeReverts_expandedSucceeds() public {
        _deposit(user1, 100e6);
        vm.prank(user1);
        exitManager.requestExit(100e6);

        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m1"), 40e6);
        bytes memory u65 = _signLockAuth(user1Pk, auth);
        bytes memory g65 = _signLockAuth(gatewayPk, auth);
        bytes memory u64 = _compact(u65);
        assertEq(u64.length, 64);

        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](1);
        auths[0] = auth;
        bytes[] memory us = new bytes[](1);
        bytes[] memory gs = new bytes[](1);
        us[0] = u64;
        gs[0] = g65;

        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 64));
        exitManager.challenge(user1, auths, us, gs);

        // 同一簽名展開成 65-byte 即可挑戰成功：修法只需在入口正規化
        us[0] = u65;
        exitManager.challenge(user1, auths, us, gs);
        assertEq(exitManager.getExit(user1).claimable, 60e6);
    }

    function test_CR_SIG_01_oneCompactSigRevertsWholeChallengeBatch() public {
        _deposit(user1, 100e6);
        vm.prank(user1);
        exitManager.requestExit(100e6);

        X402Types.LockAuthorization[] memory auths = new X402Types.LockAuthorization[](2);
        auths[0] = _makeLockAuth(keccak256("ok"), 30e6);
        auths[1] = _makeLockAuth(keccak256("compact"), 30e6);
        bytes[] memory us = new bytes[](2);
        bytes[] memory gs = new bytes[](2);
        us[0] = _signLockAuth(user1Pk, auths[0]);
        us[1] = _compact(_signLockAuth(user1Pk, auths[1]));
        gs[0] = _signLockAuth(gatewayPk, auths[0]);
        gs[1] = _signLockAuth(gatewayPk, auths[1]);

        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 64));
        exitManager.challenge(user1, auths, us, gs);
        assertEq(exitManager.getExit(user1).claimable, 100e6); // 合法的那筆也沒被扣
    }

    function test_CR_SIG_01_compactUserSig_openDisputeReverts() public {
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m2"), 10e6);
        bytes memory u64 = _compact(_signLockAuth(user1Pk, auth));
        bytes memory g65 = _signLockAuth(gatewayPk, auth);
        vm.prank(user1);
        vm.expectRevert(abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 64));
        dispute.openDispute(auth, u64, g65, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 10e6, keccak256("ev"));
    }

    // ── CR-SET-01 ────────────────────────────
    function test_CR_SET_01_zeroDebitRevertsWholeBatch() public {
        _deposit(user1, 100e6);
        address user2 = makeAddr("user2");
        usdc.mint(user2, 100e6);
        _deposit(user2, 100e6);

        address[] memory u = new address[](2);
        u[0] = user1;
        u[1] = user2;
        uint256[] memory d = new uint256[](2);
        d[0] = 10e6;
        d[1] = 0; // user2 本批唯一一筆回報為 0

        vm.prank(settlementPoster);
        vm.expectRevert(Vault.Vault__ZeroAmount.selector);
        vault.postSettlementBatch(u, d, _a(provider1), _u(10e6), 0, keccak256("b1"));
        assertEq(vault.getUserBalance(provider1), 0); // 合法的 user1 項目也未入帳
    }

    function test_CR_SET_01_zeroCreditRevertsWholeBatch() public {
        _deposit(user1, 100e6);
        address provider2 = makeAddr("provider2");
        address[] memory p = new address[](2);
        p[0] = provider1;
        p[1] = provider2;
        uint256[] memory c = new uint256[](2);
        c[0] = 10e6;
        c[1] = 0; // provider2 本批只有 0 元回報

        vm.prank(settlementPoster);
        vm.expectRevert(Vault.Vault__ZeroAmount.selector);
        vault.postSettlementBatch(_a(user1), _u(10e6), p, c, 0, keccak256("b2"));
    }

    function test_CR_SET_01_insufficientBalanceRevertsWholeBatch() public {
        _deposit(user1, 100e6);
        address user2 = makeAddr("user2");
        usdc.mint(user2, 5e6);
        _deposit(user2, 5e6);

        address[] memory u = new address[](2);
        u[0] = user1;
        u[1] = user2;
        uint256[] memory d = new uint256[](2);
        d[0] = 10e6;
        d[1] = 10e6;

        vm.prank(settlementPoster);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 5e6, 10e6));
        vault.postSettlementBatch(u, d, _a(provider1), _u(20e6), 0, keccak256("b3"));
    }

    // ── CR-SET-02 ────────────────────────────
    function test_CR_SET_02_sameItemsDifferentRoot_doubleDebit() public {
        _deposit(user1, 100e6);
        _post(user1, 10e6, provider1, 10e6, keccak256("rootA"));
        // 後端在結果不明時解除成員並重組，root 只要成員集合不同就不同
        _post(user1, 10e6, provider1, 10e6, keccak256("rootB"));
        assertEq(vault.getUserBalance(user1), 80e6);
        assertEq(vault.getUserBalance(provider1), 20e6);

        // 只有完全相同的 root 會被擋
        vm.prank(settlementPoster);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__BatchAlreadyPosted.selector, keccak256("rootA")));
        vault.postSettlementBatch(_a(user1), _u(10e6), _a(provider1), _u(10e6), 0, keccak256("rootA"));
    }

    // ── F16 ──────────────────────────────────
    function test_F16_settlementRoleDebitsWithoutUserAuth_thenExits() public {
        _deposit(user1, 100e6);
        address thief = makeAddr("thief");
        _post(user1, 100e6, thief, 100e6, keccak256("evil"));

        vm.prank(thief);
        exitManager.requestExit(100e6);
        vm.warp(block.timestamp + exitManager.getExitWindow());
        vm.prank(thief);
        exitManager.finalizeExit();

        assertEq(usdc.balanceOf(thief), 100e6);
        assertEq(vault.getUserBalance(user1), 0);
    }

    // ── F20 ──────────────────────────────────
    function test_F20_disputeOnNeverSettledCredential_autoResolveDrainsProvider() public {
        _deposit(user1, 100e6);
        _post(user1, 50e6, provider1, 50e6, keccak256("legit")); // 供應商從其他合法交易取得 50

        // 從未使用、從未結算的憑證；過期後鏈下已全額退回
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("never-used"), 30e6);
        bytes memory u = _signLockAuth(user1Pk, auth);
        bytes memory g = _signLockAuth(gatewayPk, auth);
        vm.warp(auth.expiresAt + 1);

        vm.prank(user1);
        bytes32 id = dispute.openDispute(auth, u, g, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 30e6, keccak256("e"));
        vm.warp(block.timestamp + 2 days + 1);
        dispute.autoResolve(id); // 任何人可呼叫

        assertEq(vault.getUserBalance(provider1), 20e6);
        assertEq(vault.getUserBalance(user1), 80e6);
    }

    // ── CR-VLT-02 / F18-1 ────────────────────
    function test_CR_VLT_02_refundRevertsWhenProviderDrained_disputeStuck() public {
        _register(provider1, 100e6);
        bytes32 id = _openDispute(keccak256("m3"), 30e6, 30e6); // 供應商 Vault 餘額為 0
        vm.warp(block.timestamp + 2 days + 1);

        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 0, 30e6));
        dispute.autoResolve(id);
        assertEq(dispute.getProviderActiveDisputeCount(provider1), 1);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Vault.Vault__InsufficientBalance.selector, 0, 30e6));
        dispute.resolveDispute(id, IDispute.Resolution.FULL_REFUND, 30e6, 0);

        vm.prank(provider1);
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(provider1);
        vm.expectRevert(abi.encodeWithSelector(Registry.Registry__HasActiveDisputes.selector, 1));
        registry.completeUnstake();
    }

    // ── CR-DSP-01 ────────────────────────────
    function test_CR_DSP_01_rejectedResolutionStillRefunds() public {
        _deposit(user1, 100e6);
        _post(user1, 50e6, provider1, 50e6, keccak256("legit"));
        bytes32 id = _openDispute(keccak256("m4"), 30e6, 30e6);

        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.NO_REFUND, 30e6, 0);
        assertEq(uint8(dispute.getDispute(id).status), uint8(IDispute.DisputeStatus.REJECTED));
        assertEq(vault.getUserBalance(provider1), 20e6); // 駁回卻已退款
    }

    // ── CR-REG-01 ────────────────────────────
    function test_CR_REG_01_slashedUsdcStuckInRegistry() public {
        _register(provider1, 100e6);
        _deposit(user1, 100e6);
        _post(user1, 50e6, provider1, 50e6, keccak256("legit"));
        bytes32 id = _openDispute(keccak256("m5"), 30e6, 30e6);

        vm.prank(owner);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 10e6, 50e6);
        assertEq(registry.getProvider(provider1).stakeAmount, 50e6);
        assertEq(usdc.balanceOf(address(registry)), 100e6);

        vm.prank(provider1);
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(provider1);
        registry.completeUnstake();
        assertEq(usdc.balanceOf(address(registry)), 50e6); // 罰沒款永久滯留，沒有任何函式可轉出
    }

    // ── CR-REG-02 ────────────────────────────
    function test_CR_REG_02_unstakeBeforeDisputeEscapesSlash() public {
        _register(provider1, 100e6);
        _deposit(user1, 100e6);
        _post(user1, 50e6, provider1, 50e6, keccak256("legit"));
        X402Types.LockAuthorization memory auth = _makeLockAuth(keccak256("m6"), 30e6);
        bytes memory u = _signLockAuth(user1Pk, auth);
        bytes memory g = _signLockAuth(gatewayPk, auth);

        vm.prank(provider1);
        registry.initiateUnstake();
        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(provider1);
        registry.completeUnstake(); // 尚無爭議，質押全數取回

        // 第 8 天仍在 expiresAt + 14 天窗口內
        vm.prank(user1);
        bytes32 id = dispute.openDispute(auth, u, g, IDispute.DisputeReason.SERVICE_NOT_DELIVERED, 30e6, keccak256("e"));
        vm.prank(owner);
        vm.expectRevert(Registry.Registry__NotRegistered.selector);
        dispute.resolveDispute(id, IDispute.Resolution.REFUND_AND_SLASH, 10e6, 10e6);
    }

    // ── CR-PGW-01 ────────────────────────────
    function test_CR_PGW_01_paymasterDebitsAnyUserWithoutAuthorization() public {
        _deposit(user1, 100e6);
        vm.prank(paymaster);
        paymentGateway.deductGasFromBalance(user1, 100e6);
        assertEq(vault.getUserBalance(user1), 0);
        assertEq(vault.getTreasuryBalance(), 100e6);
        vm.prank(owner);
        vault.withdrawTreasury(100e6, owner);
    }

    // ── CR-VLT-01 ────────────────────────────
    function test_CR_VLT_01_secondTokenDepositDrainsUsdcViaExit() public {
        _deposit(user1, 1000e6);
        MockUSDC fake = new MockUSDC();
        vm.prank(owner);
        vault.addSupportedToken(address(fake));

        address attacker = makeAddr("attacker");
        fake.mint(attacker, 1000e6);
        vm.startPrank(attacker);
        fake.approve(address(vault), 1000e6);
        vault.depositToken(address(fake), 1000e6);
        exitManager.requestExit(1000e6);
        vm.stopPrank();

        vm.warp(block.timestamp + exitManager.getExitWindow());
        vm.prank(attacker);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(attacker), 1000e6);
        assertEq(usdc.balanceOf(address(vault)), 0); // user1 的 1000 USDC 已被換走
    }

    // ── CR-VLT-03 ────────────────────────────
    function test_CR_VLT_03_ownerInstantRoleSwapMintsAndExits() public {
        _deposit(user1, 1000e6);
        vm.startPrank(owner);
        vault.setAuthorizedContract(vault.ROLE_CROSS_CHAIN(), owner);
        vault.creditUser(owner, 1000e6); // 無背書入帳
        exitManager.requestExit(1000e6);
        vm.stopPrank();
        vm.warp(block.timestamp + exitManager.getExitWindow());
        vm.prank(owner);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(vault.getUserBalance(user1), 1000e6); // 帳上仍有餘額，但已無資產支撐
    }

    // ── CR-VLT-04 ────────────────────────────
    function test_CR_VLT_04_pauseBlocksSettlementButNotExit() public {
        _deposit(user1, 100e6);
        vm.prank(user1);
        exitManager.requestExit(100e6);
        vm.prank(owner);
        vault.pause();

        vm.prank(settlementPoster);
        vm.expectRevert();
        vault.postSettlementBatch(_a(user1), _u(40e6), _a(provider1), _u(40e6), 0, keccak256("owed"));

        vm.warp(block.timestamp + exitManager.getExitWindow());
        vm.prank(user1);
        exitManager.finalizeExit();
        assertEq(usdc.balanceOf(user1), 10_000e6); // 欠供應商的 40 已無法入帳
    }

    // ── CR-XC-01 ─────────────────────────────
    function test_CR_XC_01_removedSolverLiquidityLocked() public {
        vm.startPrank(solver1);
        usdc.approve(address(solverContract), 1000e6);
        solverContract.depositLiquidity(1000e6);
        vm.stopPrank();
        vm.prank(owner);
        solverContract.removeSolver(solver1);
        vm.prank(solver1);
        vm.expectRevert(abi.encodeWithSelector(Solver.Solver__NotAuthorized.selector, solver1));
        solverContract.withdrawLiquidity(1000e6);
    }
}
```

## 附錄 B：後端隔離重現腳本

**用途**：以 repo 中真實的服務、worker 與 Indexer 程式碼重現 §6 的後端缺陷，只把 Redis 與 Prisma 換成記憶體替身。替身依程式碼與 Lua 腳本文字模擬主鍵、唯一鍵、外鍵與無條件釋放語意。結果只證明程式邏輯路徑，**不代表真實 PG／Redis 整合已驗證**。

**執行**：於 `Backend/` 目錄下執行 `node <路徑>/repro-backend.js`（需先 `forge build` 產生 `foundry/out`）。腳本會在本機 127.0.0.1:18545 啟動一個只回應錯誤的 JSON-RPC 伺服器以重現 CR-WD-01a，結束時關閉。測試金鑰於執行時隨機產生。

**本輪結果**：13 個情境 `ok` 皆為 true，輸出摘要見 §1.3 與 §6 各列。

| 情境 | 對應 |
|------|------|
| CR-SIG-01 | 後端接受並保存 64-byte 簽名 |
| CR-LED-01a、CR-LED-01b | 入金與到期重複套用 |
| CR-ISS-01 | UUID 衝突刪除他人圈存（含 CR-LED-04） |
| CR-SET-01 | 0 元回報進入批次 |
| CR-SET-02 | 已廣播後失敗即解除成員 |
| CR-WD-01a、CR-WD-01b | RPC 錯誤回傳 false；回收查錯 nonce 並重複入帳 |
| CR-IDX-01 | `ProviderSlashed` 被略過 |
| CR-IDX-02 | 外鍵錯誤使水位停住 |
| CR-LED-07 | 到期競態使 locked 滯留 |
| CR-WD-04 | 提交後失敗造成 2× 入帳 |
| CR-DSP-02 | 爭議使憑證永不上鏈 |

```js
// 審查用隔離重現（不屬於 repo）。
// 以真實的 Backend 服務／worker／handler 程式碼執行，只把 Redis 與 Prisma 換成記憶體替身。
// 替身刻意模擬 PostgreSQL 的主鍵／唯一鍵／外鍵行為，以及 Lua 腳本的「無條件」語意（與 luaScripts.js 文字一致）。
// 結論只代表程式邏輯路徑成立，不代表真實 PG／Redis 整合已驗證。
"use strict";
const path = require("path");
const http = require("http");
// 於 Backend/ 目錄下執行：node <路徑>/repro-backend.js
const B = process.env.X402_BACKEND || process.cwd();

process.env.DATABASE_URL = "postgresql://x/y";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.MACAROON_ROOT_KEY = "test-root-key";
process.env.VAULT_ADDRESS = "0x00000000000000000000000000000000000000A1";
process.env.USDC_ADDRESS = "0x00000000000000000000000000000000000000A2";
process.env.CHAIN_ID = "11155111";
process.env.RPC_URL = "http://127.0.0.1:18545";
process.env.INDEXER_MAX_RANGE = "10";
const { ethers } = require(path.join(B, "node_modules/ethers"));
// 測試金鑰於執行時隨機產生，不寫死任何私鑰
process.env.ATTESTATION_SIGNER_KEY = ethers.Wallet.createRandom().privateKey;
process.env.WITHDRAW_SIGNER_KEY = ethers.Wallet.createRandom().privateKey;
process.env.SETTLEMENT_POSTER_KEY = ethers.Wallet.createRandom().privateKey;

// ── Redis 替身 ───────────────────────────────
const S = { store: new Map(), hashes: new Map(), sets: new Map(), calls: [] };
const fakeRedis = {
  async mget(...ks) { return ks.map((k) => S.store.get(k) ?? null); },
  async get(k) { return S.store.get(k) ?? null; },
  async set(k, v, ...opts) {
    if (opts.includes("NX") && S.store.has(k)) return null;
    S.store.set(k, String(v));
    return "OK";
  },
  async del(k) { S.calls.push(["del", k]); const a = S.store.delete(k); const b = S.hashes.delete(k); return a || b ? 1 : 0; },
  async incrby(k, n) { S.calls.push(["incrby", k, String(n)]); const v = BigInt(S.store.get(k) ?? "0") + BigInt(n); S.store.set(k, v.toString()); return v.toString(); },
  async exists(k) { return S.store.has(k) || S.hashes.has(k) ? 1 : 0; },
  async hgetall(k) { return { ...(S.hashes.get(k) ?? {}) }; },
  async hset(k, f) { S.hashes.set(k, { ...(S.hashes.get(k) ?? {}), ...f }); return 1; },
  async expire() { return 1; },
  async ttl() { return 600; },
  async sadd(k, ...m) { const s = S.sets.get(k) ?? new Set(); m.forEach((x) => s.add(x)); S.sets.set(k, s); return m.length; },
  async srem(k, ...m) { const s = S.sets.get(k) ?? new Set(); m.forEach((x) => s.delete(x)); return m.length; },
  async scard(k) { return (S.sets.get(k) ?? new Set()).size; },
  async smembers(k) { return [...(S.sets.get(k) ?? [])]; },
  async zadd() { return 1; },
  async zrem() { return 1; },
  pipeline() {
    const ops = [];
    const p = new Proxy({}, {
      get: (_, op) => op === "exec"
        ? async () => { for (const [o, ...a] of ops) await fakeRedis[o](...a); return []; }
        : (...a) => { ops.push([op, ...a]); return p; },
    });
    return p;
  },
  // 與 luaScripts.js 的 TRANSFER_TO_LOCKED_SCRIPT 等價
  async transferToLocked(ak, lk, amount) {
    const av = BigInt(S.store.get(ak) ?? "0"), amt = BigInt(amount);
    if (av < amt) return [0, "INSUFFICIENT_BALANCE"];
    S.store.set(ak, (av - amt).toString());
    S.store.set(lk, (BigInt(S.store.get(lk) ?? "0") + amt).toString());
    return [1, "OK"];
  },
  // 與 RELEASE_FROM_LOCKED_SCRIPT 等價：無條件 DECRBY / INCRBY
  async releaseFromLocked(ak, lk, amount) {
    S.calls.push(["releaseFromLocked", ak, String(amount)]);
    S.store.set(lk, (BigInt(S.store.get(lk) ?? "0") - BigInt(amount)).toString());
    S.store.set(ak, (BigInt(S.store.get(ak) ?? "0") + BigInt(amount)).toString());
    return [1, "OK"];
  },
  // 與 SETTLE_SCRIPT 等價
  async settle(lockKey, idemKey, availKey, lockedKey, pendingKey, maxCap, actual, refund) {
    if (S.store.has(idemKey)) return [0, "ALREADY_SETTLED"];
    S.store.set(idemKey, "1");
    if (!S.hashes.has(lockKey) && !S.store.has(lockKey)) { S.store.delete(idemKey); return [0, "MACAROON_EXPIRED"]; }
    S.hashes.delete(lockKey);
    S.store.set(lockedKey, (BigInt(S.store.get(lockedKey) ?? "0") - BigInt(maxCap)).toString());
    S.store.set(availKey, (BigInt(S.store.get(availKey) ?? "0") + BigInt(refund)).toString());
    S.store.set(pendingKey, (BigInt(S.store.get(pendingKey) ?? "0") + BigInt(actual)).toString());
    return [1, "OK"];
  },
  async safeDecrby(k, amount) {
    const cur = BigInt(S.store.get(k) ?? "0");
    if (cur < BigInt(amount)) return [0, cur.toString()];
    S.store.set(k, (cur - BigInt(amount)).toString());
    return [1, (cur - BigInt(amount)).toString()];
  },
};
const clientPath = require.resolve(path.join(B, "src/redis/client.js"));
require.cache[clientPath] = { id: clientPath, filename: clientPath, loaded: true,
  exports: { getClient: () => fakeRedis, initialize: async () => fakeRedis, close: async () => {} } };

// ── Prisma 替身（模擬 PK／唯一鍵／外鍵）──────
const D = {};
function resetDb() {
  Object.assign(D, { users: new Map(), providers: new Map(), tickets: new Map(), outbox: [], txs: [], cursors: new Map(), batches: new Map(), disputes: [] });
  S.store.clear(); S.hashes.clear(); S.sets.clear(); S.calls.length = 0;
}
resetDb();
const pgErr = (code, msg) => Object.assign(new Error(msg), { code });
function applyNum(obj, field, spec) {
  if (spec === undefined) return;
  if (typeof spec === "object" && spec !== null) {
    if (spec.increment !== undefined) obj[field] = (obj[field] ?? 0n) + BigInt(spec.increment);
    if (spec.decrement !== undefined) obj[field] = (obj[field] ?? 0n) - BigInt(spec.decrement);
  } else obj[field] = spec;
}
function updateRow(row, data) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && ("increment" in v || "decrement" in v)) applyNum(row, k, v);
    else row[k] = v;
  }
  return row;
}
function tx() {
  return {
    user: {
      upsert: async ({ where, create, update }) => {
        if (!D.users.has(where.address)) D.users.set(where.address, { ...create });
        else updateRow(D.users.get(where.address), update);
        return D.users.get(where.address);
      },
      update: async ({ where, data }) => { const u = D.users.get(where.address); if (!u) throw pgErr("P2025", "user not found"); return updateRow(u, data); },
      findUnique: async ({ where }) => D.users.get(where.address) ?? null,
    },
    provider: {
      update: async ({ where, data }) => { const p = D.providers.get(where.address); if (!p) throw pgErr("P2025", "provider not found"); return updateRow(p, data); },
      findUnique: async ({ where }) => D.providers.get(where.address) ?? null,
    },
    macaroonTicket: {
      create: async ({ data }) => {
        if (D.tickets.has(data.macaroonId)) throw pgErr("P2002", "Unique constraint failed on the fields: (`macaroonId`)");
        D.tickets.set(data.macaroonId, { ...data, status: data.status ?? "LOCKED" });
        return data;
      },
      findUnique: async ({ where }) => (D.tickets.has(where.macaroonId) ? { ...D.tickets.get(where.macaroonId) } : null),
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const t of D.tickets.values()) {
          if (where.macaroonId && t.macaroonId !== where.macaroonId) continue;
          if (where.status && t.status !== where.status) continue;
          if (where.settlementBatchId !== undefined && t.settlementBatchId !== where.settlementBatchId) continue;
          updateRow(t, data); count++;
        }
        return { count };
      },
      update: async ({ where, data }) => updateRow(D.tickets.get(where.macaroonId), data),
    },
    outboxEvent: { create: async ({ data }) => { D.outbox.push(data); return data; } },
    auditLog: { create: async ({ data }) => data },
    treasuryLedger: { create: async ({ data }) => data },
    onChainTransaction: {
      create: async ({ data }) => {
        if (data.userAddress && !D.users.has(data.userAddress)) throw pgErr("P2003", "Foreign key constraint violated: OnChainTransaction_userAddress_fkey");
        if (data.txHash && D.txs.some((t) => t.chainId === data.chainId && t.txHash === data.txHash && t.logIndex === data.logIndex))
          throw pgErr("P2002", "Unique constraint failed on (chainId, txHash, logIndex)");
        const row = { id: `tx${D.txs.length + 1}`, ...data }; D.txs.push(row); return row;
      },
      findFirst: async ({ where }) => D.txs.find((t) => Object.entries(where).every(([k, v]) => k === "txHash" ? t.txHash == v : t[k] === v)) ?? null,
      updateMany: async ({ where, data }) => { let c = 0; for (const t of D.txs) if (t.id === where.id && t.status === where.status) { updateRow(t, data); c++; } return { count: c }; },
      update: async ({ where, data }) => updateRow(D.txs.find((t) => t.id === where.id), data),
    },
    settlementBatch: {
      create: async ({ data }) => { const row = { id: `b${D.batches.size + 1}`, ...data }; D.batches.set(row.id, row); return row; },
      update: async ({ where, data }) => updateRow(D.batches.get(where.id), data),
      findMany: async () => [],
    },
    indexerCursor: {
      findUnique: async ({ where }) => D.cursors.get(where.id) ?? null,
      create: async ({ data }) => { D.cursors.set(data.id, { ...data }); return data; },
      update: async ({ where, data }) => updateRow(D.cursors.get(where.id), data),
    },
    dispute: {
      findFirst: async ({ where }) => D.disputes.find((d) => d.onChainDisputeId === where.onChainDisputeId) ?? null,
      create: async ({ data }) => { const d = { id: `d${D.disputes.length + 1}`, ...data }; D.disputes.push(d); return d; },
      update: async ({ where, data }) => updateRow(D.disputes.find((d) => d.id === where.id), data),
    },
    $queryRaw: async () => D.queryRawRows ?? [],
  };
}
const fakePrisma = { ...tx(), $transaction: async (fn) => fn(tx()) };
const dbPath = require.resolve(path.join(B, "src/core/db.js"));
const realDb = require(dbPath);
require.cache[dbPath].exports = { ...realDb, getPrisma: () => fakePrisma };

// ── 載入受測程式碼 ───────────────────────────
const eip712 = require(path.join(B, "src/core/eip712"));
const redis = require(path.join(B, "src/redis"));
const { keys } = require(path.join(B, "src/redis/keyBuilder"));
const signerSvc = require(path.join(B, "src/signer"));
const issuance = require(path.join(B, "src/api/services/issuanceService"));
const settlement = require(path.join(B, "src/api/services/settlementService"));
const { HANDLERS } = require(path.join(B, "src/indexer/handlers"));
const indexer = require(path.join(B, "src/indexer/index.js"));
const outbox = require(path.join(B, "src/workers/outboxWorker"));
const expiry = require(path.join(B, "src/workers/expiryCron"));
const reclaim = require(path.join(B, "src/workers/reclaimCron"));
const poster = require(path.join(B, "src/workers/settlementPoster"));
const chain = require(path.join(B, "src/chain"));
const abis = require(path.join(B, "src/chain/abis"));

const results = [];
async function rep(id, title, fn) {
  try { const evidence = await fn(); results.push({ id, title, ok: true, evidence }); }
  catch (e) { results.push({ id, title, ok: false, evidence: "腳本錯誤: " + (e.stack || e.message).split("\n").slice(0, 3).join(" | ") }); }
}
const bal = (a) => ({ available: S.store.get(keys.userAvailableBalance(a)) ?? "0", locked: S.store.get(keys.userLockedBalance(a)) ?? "0" });
const userW = ethers.Wallet.createRandom();
const attackerW = ethers.Wallet.createRandom();
const providerW = ethers.Wallet.createRandom();
const USER = userW.address, ATTACKER = attackerW.address, PROVIDER = providerW.address;

function seedProvider() {
  D.providers.set(PROVIDER, { address: PROVIDER, endpointUrl: "https://api.test", pubKey: null, stakeAmount: 1000000000n,
    isActive: true, tags: [], supportedChains: [11155111], pendingBalance: 0n, totalEarned: 0n });
}
async function issueFor(wallet, maxCap, overrideUuid) {
  const p = await issuance.prepare({ userAddress: wallet.address, providerAddress: PROVIDER, maxCapAmount: String(maxCap), chainId: 11155111, ttlSeconds: 600 });
  const auth = { ...p.lockAuthorization };
  const uuid = overrideUuid ?? p.macaroonUuid;
  if (overrideUuid) auth.macaroonId = eip712.macaroonIdToBytes32(overrideUuid);
  const sig = await wallet.signTypedData(eip712.domain(), eip712.LOCK_AUTHORIZATION_TYPES, eip712.normalizeLockAuth(auth));
  return { auth, sig, uuid };
}
async function signReport(uuid, actual) {
  const report = { macaroonId: eip712.macaroonIdToBytes32(uuid), actualAmount: BigInt(actual), reportedAt: Math.floor(Date.now() / 1000) };
  const sig = await providerW.signTypedData(eip712.domain(), eip712.USAGE_REPORT_TYPES, eip712.normalizeUsageReport(report));
  return { report, sig };
}

(async () => {
  signerSvc.init();

  // R1 CR-SIG-01
  await rep("CR-SIG-01", "後端接受 64-byte EIP-2098 簽名並原樣存入 userLockSignature", async () => {
    resetDb(); seedProvider();
    S.store.set(keys.userAvailableBalance(USER), "1000000");
    const { auth, sig, uuid } = await issueFor(userW, 500000);
    const compact = ethers.Signature.from(sig).compactSerialized;
    const recovered = eip712.recoverLockAuthSigner(auth, compact);
    await issuance.issue({ lockAuthorization: auth, userSignature: compact, macaroonUuid: uuid, requestId: "r1" });
    const stored = D.tickets.get(uuid).userLockSignature;
    return `recover(compact)=${recovered === USER ? "使用者本人" : recovered}; 簽發成功; 存入簽名長度=${(stored.length - 2) / 2} bytes`;
  });

  // R2 CR-LED-01 入金
  await rep("CR-LED-01a", "一筆 Deposit 事件在 Redis 入帳兩次", async () => {
    resetDb();
    const ev = { args: { user: USER, token: process.env.USDC_ADDRESS, amount: 1000000n }, name: "Deposit", transactionHash: "0x" + "11".repeat(32), blockNumber: 100, index: 0 };
    await HANDLERS.Deposit(ev, { chainId: 11155111, requiredConfirmations: 3 });
    const afterHandler = bal(USER).available;
    const evt = D.outbox.find((o) => o.eventType === "BALANCE_CREDITED");
    await outbox.handleEvent({ ...evt, id: "o1" });
    return `入金 1000000；handler 後 available=${afterHandler}；Outbox 重放後 available=${bal(USER).available}；PG availableBalance=${D.users.get(USER).availableBalance}`;
  });

  // R3 CR-LED-01 過期
  await rep("CR-LED-01b", "一張過期憑證在 Redis 釋放兩次（locked 變負）", async () => {
    resetDb(); seedProvider();
    S.store.set(keys.userAvailableBalance(USER), "1000000");
    const { auth, sig, uuid } = await issueFor(userW, 300000);
    await issuance.issue({ lockAuthorization: auth, userSignature: sig, macaroonUuid: uuid, requestId: "r3" });
    const before = bal(USER);
    const t = D.tickets.get(uuid);
    await expiry.expireOne({ macaroonId: uuid, userAddress: t.userAddress, providerAddress: t.providerAddress, maxCapAmount: t.maxCapAmount });
    const mid = bal(USER);
    const evt = D.outbox.find((o) => o.eventType === "MACAROON_EXPIRED");
    await outbox.handleEvent({ ...evt, id: "o2" });
    const after = bal(USER);
    return `簽發後 ${JSON.stringify(before)}；expireOne 後 ${JSON.stringify(mid)}；Outbox 重放後 ${JSON.stringify(after)}`;
  });

  // R4 CR-ISS-01 + CR-LED-04
  await rep("CR-ISS-01", "以他人 UUID 簽發：受害者 Redis 圈存被刪、供應商回報失敗", async () => {
    resetDb(); seedProvider();
    S.store.set(keys.userAvailableBalance(USER), "1000000");
    S.store.set(keys.userAvailableBalance(ATTACKER), "1");
    const v = await issueFor(userW, 500000);
    await issuance.issue({ lockAuthorization: v.auth, userSignature: v.sig, macaroonUuid: v.uuid, requestId: "victim" });
    const lockKey = keys.macaroonLocked(v.uuid);
    const victimLockBefore = await fakeRedis.exists(lockKey);
    const a = await issueFor(attackerW, 1, v.uuid); // 攻擊者只需 1 單位餘額
    let attackErr = "";
    try { await issuance.issue({ lockAuthorization: a.auth, userSignature: a.sig, macaroonUuid: v.uuid, requestId: "attack" }); }
    catch (e) { attackErr = e.code || e.message; }
    const victimLockAfter = await fakeRedis.exists(lockKey);
    const atkBal = bal(ATTACKER);
    const { report, sig } = await signReport(v.uuid, 200000);
    let reportErr = "";
    try { await settlement.reportUsage({ macaroonId: v.uuid, actualAmount: "200000", reportedAt: String(report.reportedAt), providerSignature: sig, requestId: "rep" }); }
    catch (e) { reportErr = `${e.code}: ${e.message}`; }
    return `攻擊回應=${attackErr}；受害者 lock key 存在 前/後=${victimLockBefore}/${victimLockAfter}；攻擊者餘額=${JSON.stringify(atkBal)}（無損失）；` +
      `供應商回報=${reportErr}；憑證 PG 狀態=${D.tickets.get(v.uuid).status}；受害者 Redis=${JSON.stringify(bal(USER))}（locked 未釋放）；` +
      `PG provider.pendingBalance=${D.providers.get(PROVIDER).pendingBalance}（CR-LED-04：未扣回）`;
  });

  // R5 CR-SET-01 後端部分
  await rep("CR-SET-01", "0 元回報被接受且組批後產生 0 扣款", async () => {
    resetDb(); seedProvider();
    S.store.set(keys.userAvailableBalance(USER), "1000000");
    const v = await issueFor(userW, 500000);
    await issuance.issue({ lockAuthorization: v.auth, userSignature: v.sig, macaroonUuid: v.uuid, requestId: "z" });
    const { report, sig } = await signReport(v.uuid, 0);
    const out = await settlement.reportUsage({ macaroonId: v.uuid, actualAmount: "0", reportedAt: String(report.reportedAt), providerSignature: sig, requestId: "z" });
    D.queryRawRows = [{ macaroonId: v.uuid, userAddress: USER, providerAddress: PROVIDER, actualAmount: 0n }];
    const prepared = await poster.buildBatch();
    D.queryRawRows = undefined;
    return `reportUsage(0) success=${out.success}；buildBatch debits=${JSON.stringify(prepared.debits.map(String))} credits=${JSON.stringify(prepared.credits.map(String))}（Vault 對 0 revert，見合約 PoC）`;
  });

  // R6 CR-SET-02 後端部分
  await rep("CR-SET-02", "交易已送出但 wait() 失敗 → 批次標 FAILED 並解除成員", async () => {
    resetDb(); seedProvider();
    D.tickets.set("m-a", { macaroonId: "m-a", status: "SETTLED", userAddress: USER, providerAddress: PROVIDER, actualAmount: 100n, settlementBatchId: null });
    D.queryRawRows = [{ macaroonId: "m-a", userAddress: USER, providerAddress: PROVIDER, actualAmount: 100n }];
    const prepared = await poster.buildBatch();
    D.queryRawRows = undefined;
    // buildBatch 內以 updateMany 指派成員；替身直接標記
    D.tickets.get("m-a").settlementBatchId = prepared.batch.id;
    let broadcast = 0;
    const origGetProvider = chain.getProvider, origGetVault = chain.getVault, origSigner = signerSvc.getSettlementSigner;
    chain.getProvider = () => ({});
    signerSvc.getSettlementSigner = () => ({});
    chain.getVault = () => ({ postSettlementBatch: async () => { broadcast++; return { hash: "0xabc", wait: async () => { throw new Error("timeout waiting for receipt (RPC)"); } }; } });
    let r;
    try { r = await poster.postBatch(prepared); } catch (e) { r = { thrown: e.message }; }
    chain.getProvider = origGetProvider; chain.getVault = origGetVault; signerSvc.getSettlementSigner = origSigner;
    return `已廣播次數=${broadcast}；批次狀態=${D.batches.get(prepared.batch.id).status}；成員 settlementBatchId=${D.tickets.get("m-a").settlementBatchId}（可被下一輪重新組批）；回傳=${JSON.stringify(r)}`;
  });

  // R7 CR-WD-01：isNonceUsed 在 RPC 回錯時回傳 false；reclaim 以最新 nonce 查詢並雙重入帳
  const srv = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const msgs = JSON.parse(body); const arr = Array.isArray(msgs) ? msgs : [msgs];
      const out = arr.map((m) => m.method === "eth_chainId" ? { jsonrpc: "2.0", id: m.id, result: "0xaa36a7" }
        : { jsonrpc: "2.0", id: m.id, error: { code: -32005, message: "rate limited" } });
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(Array.isArray(msgs) ? out : out[0]));
    });
  });
  await new Promise((r) => srv.listen(18545, "127.0.0.1", r));
  await rep("CR-WD-01a", "RPC 對 eth_call 回錯時 isNonceUsed 回傳 false（非 null）", async () => {
    const v = await chain.isNonceUsed(USER, 5);
    return `isNonceUsed(...) = ${v}（reclaimCron 只把 null 視為未知）`;
  });
  srv.close();
  await rep("CR-WD-01b", "reclaimOne 以帳戶最新 nonce 查詢，並經 Outbox 重複入帳", async () => {
    resetDb();
    D.users.set(USER, { address: USER, nonce: 6, availableBalance: 0n });
    S.store.set(keys.userAvailableBalance(USER), "0");
    const asked = [];
    const orig = chain.isNonceUsed;
    chain.isNonceUsed = async (acct, n) => { asked.push(n); return false; };
    const row = { id: "w5", type: "USER_WITHDRAW", status: "PENDING", userAddress: USER, grossAmount: 10n };
    D.txs.push(row);
    const handled = await reclaim.reclaimOne(row);
    chain.isNonceUsed = orig;
    const afterDirect = bal(USER).available;
    const evt = D.outbox.find((o) => o.eventType === "BALANCE_CREDITED");
    await outbox.handleEvent({ ...evt, id: "o3" });
    return `查詢的 nonce=${asked.join(",")}（該筆 proof 的 nonce 未被保存，無法查詢）；handled=${handled}；直接入帳後 Redis=${afterDirect}；Outbox 重放後 Redis=${bal(USER).available}（回收 10）`;
  });

  // R8 CR-IDX-01
  await rep("CR-IDX-01", "ProviderSlashed 事件被靜默略過", async () => {
    const art = require(path.join(B, "../foundry/out/Registry.sol/Registry.json"));
    const chainI = new ethers.Interface(art.abi);
    const enc = chainI.encodeEventLog(chainI.getEvent("ProviderSlashed"), [PROVIDER, 5n, ethers.id("ev"), ethers.id("dispute")]);
    const target = { name: "Registry", address: ethers.ZeroAddress, iface: new ethers.Interface(abis.REGISTRY_EVENTS) };
    const r = await indexer.processLog({ ...enc, transactionHash: "0x" + "22".repeat(32), index: 0, blockNumber: 1 }, target, { chainId: 11155111, requiredConfirmations: 3 });
    return `processLog 回傳 "${r}"`;
  });

  // R9 CR-IDX-02 + CR-LED-05
  await rep("CR-IDX-02", "未入金帳戶的 ExitExecuted 觸發外鍵錯誤，Vault 水位永久停住", async () => {
    resetDb();
    const vaultT = indexer.buildTargets().find((t) => t.name === "Vault");
    const vI = vaultT.iface;
    const exitLog = { ...vI.encodeEventLog(vI.getEvent("ExitExecuted"), [PROVIDER, 50n, ethers.ZeroAddress]), transactionHash: "0x" + "33".repeat(32), index: 0, blockNumber: 105 };
    const depLog = { ...vI.encodeEventLog(vI.getEvent("Deposit"), [USER, process.env.USDC_ADDRESS, 70n]), transactionHash: "0x" + "44".repeat(32), index: 0, blockNumber: 115 };
    const provider = { getBlockNumber: async () => 200, getLogs: async ({ fromBlock, toBlock }) => [exitLog, depLog].filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock) };
    process.env.INDEXER_START_BLOCK = "100";
    const runs = [];
    for (let i = 0; i < 3; i++) { const r = await indexer.scanTarget(vaultT, provider, 190); runs.push(`${r.scanned}區塊/失敗${r.failed}`); }
    const cur = D.cursors.get(`11155111:${vaultT.address}:*`);
    return `三輪掃描=${runs.join("；")}；水位=${cur.lastBlockNumber}；區塊 115 的 Deposit 是否入帳=${D.users.has(USER) ? "是" : "否"}`;
  });

  // R10 CR-LED-07：Redis 圈存 hash 依 TTL 自然過期、PG 仍為 LOCKED 時回報
  await rep("CR-LED-07", "到期競態：回報失敗且 Redis locked 永不釋放", async () => {
    resetDb(); seedProvider();
    S.store.set(keys.userAvailableBalance(USER), "1000000");
    const v = await issueFor(userW, 400000);
    await issuance.issue({ lockAuthorization: v.auth, userSignature: v.sig, macaroonUuid: v.uuid, requestId: "race" });
    S.hashes.delete(keys.macaroonLocked(v.uuid)); // 模擬 EXPIRE 到期（expiryCron 尚未執行）
    const { report, sig } = await signReport(v.uuid, 100000);
    let err = "";
    try { await settlement.reportUsage({ macaroonId: v.uuid, actualAmount: "100000", reportedAt: String(report.reportedAt), providerSignature: sig, requestId: "race" }); }
    catch (e) { err = `${e.code}`; }
    const t = D.tickets.get(v.uuid);
    // 之後 expiryCron 只挑 PG LOCKED，這張已是 EXPIRED
    const picked = t.status === "LOCKED";
    return `回報結果=${err}；PG 狀態=${t.status}；expiryCron 會處理=${picked}；Redis=${JSON.stringify(bal(USER))}；PG provider.pendingBalance=${D.providers.get(PROVIDER).pendingBalance}`;
  });

  // R11 CR-WD-04：PG 已寫 PENDING 後簽名稽核寫入失敗 → 立即補償 + 日後 reclaim
  await rep("CR-WD-04", "出金在 PG 提交後失敗：補償一次、回收再入帳兩次", async () => {
    resetDb();
    D.users.set(USER, { address: USER, nonce: 0, availableBalance: 2000000n });
    S.store.set(keys.userAvailableBalance(USER), "2000000");
    fakeRedis.incr = async (k) => { const v = BigInt(S.store.get(k) ?? "0") + 1n; S.store.set(k, v.toString()); return Number(v); };
    fakeRedis.releaseLock = async (k) => { S.store.delete(k); return 1; };
    const withdraw = require(path.join(B, "src/api/services/withdrawService"));
    const origBal = chain.getVaultBalance, origUsed = chain.isNonceUsed;
    chain.getVaultBalance = async () => 2000000n;
    chain.isNonceUsed = async () => false;
    const origAudit = fakePrisma.auditLog.create;
    fakePrisma.auditLog.create = async ({ data }) => { if (String(data.action).includes("WITHDRAW_SIGNED")) throw new Error("PG connection reset"); return data; };
    const ts = Math.floor(Date.now() / 1000);
    const sig = await userW.signTypedData(eip712.domain(), { WithdrawRequest: [{ name: "account", type: "address" }, { name: "amount", type: "uint256" }, { name: "timestamp", type: "uint256" }] },
      { account: USER, amount: 2000000n, timestamp: BigInt(ts) });
    let err = "";
    try { await withdraw.requestWithdraw({ address: USER, amount: "2000000", signature: sig, timestamp: ts, role: "user", requestId: "w" }); }
    catch (e) { err = e.code || e.message; }
    fakePrisma.auditLog.create = origAudit;
    const afterComp = bal(USER).available;
    const pending = D.txs.filter((t) => t.status === "PENDING");
    let reclaimed = 0;
    for (const row of pending) { if (await reclaim.reclaimOne(row)) reclaimed++; }
    for (const evt of D.outbox.filter((o) => o.eventType === "BALANCE_CREDITED")) await outbox.handleEvent({ ...evt, id: "ox" });
    chain.getVaultBalance = origBal; chain.isNonceUsed = origUsed;
    return `出金回應=${err}；補償後 Redis=${afterComp}；殘留 PENDING=${pending.length}；回收=${reclaimed}；最終 Redis=${bal(USER).available}（原始 2000000，鏈上未出金）`;
  });

  // R12 CR-DSP-02：爭議開啟把 SETTLED 未上鏈的憑證改為 DISPUTED
  await rep("CR-DSP-02", "開爭議後憑證離開結算流程", async () => {
    resetDb(); seedProvider();
    D.users.set(USER, { address: USER });
    const uuid = "11111111-2222-4333-8444-555555555555";
    D.tickets.set(uuid, { macaroonId: uuid, status: "SETTLED", userAddress: USER, providerAddress: PROVIDER, actualAmount: 300n, settlementBatchId: null, createdAt: new Date() });
    fakePrisma.macaroonTicket.findMany = async () => [...D.tickets.values()].map((t) => ({ macaroonId: t.macaroonId }));
    const ev = { args: { disputeId: ethers.id("d1"), macaroonId: eip712.macaroonIdToBytes32(uuid), user: USER, provider: PROVIDER, reason: 1n, amount: 300n },
      name: "DisputeOpened", transactionHash: "0x" + "55".repeat(32), blockNumber: 10, index: 0 };
    await HANDLERS.DisputeOpened(ev, { chainId: 11155111, requiredConfirmations: 3 });
    const statusAfterOpen = D.tickets.get(uuid).status;
    await HANDLERS.DisputeResolved({ args: { disputeId: ethers.id("d1"), resolution: 2n, refundAmount: 0n, slashAmount: 0n, arbitrator: ethers.ZeroAddress },
      name: "DisputeResolved", transactionHash: "0x" + "66".repeat(32), blockNumber: 11, index: 0 }, { chainId: 11155111, requiredConfirmations: 3 });
    return `開爭議後憑證狀態=${statusAfterOpen}；駁回（NO_REFUND）結案後狀態=${D.tickets.get(uuid).status}；settlementPoster 只選 status='SETTLED'，此筆永不上鏈`;
  });

  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
})();
```

