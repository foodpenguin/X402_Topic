# 前端修改紀錄

> 依日期由新到舊。每一筆註明 commit 或 PR；尚未合併的修改另外標示。
> 仍待處理的事項見 [BACKLOG.md](BACKLOG.md)；第一輪與第二輪改版的前後對比見 [REDESIGN_2026-10.md](REDESIGN_2026-10.md)。

---

## 2026-10-29 · 第三輪審查 T-7、T-8、T-10：Exit 頁的鏈上狀態在同一個區塊讀取（尚未合併）

- T-8：Exit 頁原本只把被挑戰的項目釘在某個區塊，`getExit`、可用餘額、未釋放的挑戰上限與清單仍讀 latest，可能混到不同區塊的狀態。
  改由 `libs/exit-read.ts` 的 `readExitSnapshot`：先讀目前的區塊，Exit、`getExitWindow`、可用餘額、`getOutstandingChallenged`、`getChallengedIds`、
  `MAX_RELEASE_ITEMS` 與每個項目全部以同一個 `blockNumber` 讀取；判斷「是否已過結算期限」的鏈上時間也取自這個區塊。領取前的核對同樣使用它。
- T-7：公開 RPC 背後的節點可能還沒有剛讀到的區塊，釘選的讀取會得到 `header not found`（geth）、`block not found: …`（reth）或 `unknown block`（anvil）。
  這時整組改以往前 2 個區塊重讀一次；仍失敗就以 latest 讀取，並在「目前狀態」顯示「資料可能不在同一個區塊」的提示（必要的最小介面調整：
  不提示的話，使用者看到的數字可能彼此矛盾而無從得知）。其他錯誤（例如斷線）照常顯示讀取失敗。
- T-10：逐筆讀取（沒有 Multicall3 或某一批合併呼叫失敗）時同時最多 4 個 `eth_call`（第二輪的修正是同時 10 個項目、每個兩個呼叫，最多 20 個）。
- 測試：`libs/__tests__/exit-read.test.mjs` 新增 T-8（所有讀取同一個區塊）、T-7（三種節點訊息各一項退回 head − 2、再退回 latest 並標示、其他錯誤不退回）、
  T-10（逐筆與單批失敗時都不超過 4 個）；第二輪「同時 10 個項目、最多 20 個」的測試依 T-10 改寫。
- 未驗證：Base Sepolia 公開 RPC 實際回傳的 unknown-block 訊息與頻率（沒有真實錢包與公開 RPC 的實測）。

---

## 2026-10-29 · 第二輪審查後修正 S-8：Exit 頁讀取被挑戰的項目（尚未合併）

- 所有合併呼叫與逐筆補讀都以同一個 blockNumber 讀取（ExitView 傳入讀取時的區塊），不會混到不同區塊的狀態。
- 某一批合併呼叫失敗時只把那一批改成逐筆讀取，其他批次的結果保留；逐筆讀取時每個項目的兩個呼叫並行，同時處理 10 個項目（與改用 Multicall3 之前相同）。
- 鏈上是否有 Multicall3 依 chainId 快取，重新整理時不再多一次 `getCode`。
- 測試：`libs/__tests__/exit-read.test.mjs` 新增四項（同一個 blockNumber、只重讀失敗的批次、逐筆並行、依 chainId 快取），修正前皆失敗。

---

## 2026-10-29 · 審查後修正 R-9：Exit 頁合併讀取被挑戰的項目（尚未合併）

- Exit 頁原本對每個被挑戰的項目各呼叫一次 `ExitManager.getChallengeInfo` 與 `Vault.isSettled`，項目多時會被公開 RPC 限流。
  改由 `libs/exit-read.ts` 的 `readChallengeItems`：鏈上有 Multicall3（標準位址 `0xcA11…CA11`）時每 100 個項目合併成一次 `eth_call`；
  沒有 Multicall3（例如本機 anvil）或合併呼叫失敗時逐筆讀取，同時最多 4 個呼叫。畫面與領取流程不變。
- 測試：`libs/__tests__/exit-read.test.mjs`（450 個項目以 5 次合併呼叫讀完；沒有 Multicall3 或合併失敗時逐筆讀取且同時不超過 4 個）。
- 未驗證：Base Sepolia 上實際的 Multicall3 呼叫（沒有真實錢包與公開 RPC 的實測）。

---

## 2026-10-27 · 錯誤修正：釘選部署位址、離線退路、證據匯出、Zap 報價核對（尚未合併）

依據：根目錄 `FIX_PLAN_2026-10-27.md` 的前端項目（審查報告 `CODE_REVIEW_2026-10-27.md`）。只改既有頁面的行為與必要的狀態提示，沒有新增頁面或視覺改版。對照表見 [REDESIGN_2026-10.md](REDESIGN_2026-10.md) §8。

### 資金退路與安全

- **釘選部署位址**（FP-2、F-2、N-11）：新增公開環境變數 `NEXT_PUBLIC_DEPLOYMENT`（JSON；格式見 `config/env.example`）。有釘選時 `/meta` 必須完全一致，否則「部署不符」並停止所有寫入；`/meta` 取不到時進入「Gateway 停機」：Exit、續送本機保存的出金憑證、爭議的鏈上查詢與操作改用釘選位址與公開 RPC，其餘功能顯示停機。Gasless 與 Zap 的 Router 必須等於釘選的 `depositRouter`。未釘選時維持原行為並在主控台揭露「合約位址取自 /meta」。`libs/environment.ts` 新增 `offline`、`deployment-mismatch` 狀態與 `featureAccess`。
- **證據匯出**（FP-1、N-10、F-7、F-4、N-9）：組檔抽成 `libs/evidence-export.ts`（`buildEvidenceExport`、`collectEvidence`），格式仍為 `settle402-evidence-export-v1`，新增 `totalItems`、`complete`；與後端共用 fixture `Backend/test/fixtures/evidence-export-v1.json`。「等待上鏈」含 SENDING；游標分頁（舊版 Gateway 退回頁碼）、每頁 200、每分鐘 50 次以下、429 依 Retry-After 重試同一頁；簽名滿 4 分鐘才請錢包再簽；不完整時不顯示「備份完成」，可下載已取得的部分。移除沒有使用的 `EvidencePage.raw`。
- **Zap 報價核對**（F-1、N-6、N-7）：新增 `libs/zap-validate.ts`。送出前核對一筆兌換、路徑（頭尾、中段只經 WETH、費率檔位、最多兩跳）、ETH 數量、授權金額與對象、滑價；最少收到以釘選的 QuoterV2 在瀏覽器獨立估價核對（差距 0.5% 以內）。畫面路徑改由 `swaps[0].path` 解碼。沒有釘選 Quoter 時正式建置停用 Zap，開發環境顯示風險提示。
- **跨鏈入金自行入帳**（FP-3、N-8）：入金紀錄拿不到時用 sessionStorage 的雜湊，可手動輸入來源鏈雜湊（格式檢查）；設定改用釘選值；另列 curl＋cast 的指令列做法。有釘選時 Gateway 回報的 Solver 必須等於釘選值。
- **EOA 確認**（FP-10）：切到目標鏈後先以 `eth_getCode` 確認是 EOA 才簽名（`confirmEoa`；跨鏈燒毀與自行入帳也一樣）；錢包在正確的鏈上但型別未確認時不放行。

### 一般修正

- F-3：`/meta` 記錄取得時間，AuthQuery 與出金申請的時間戳以 serverTime 校正（`signatureTimestamp`）。
- F-5、F-6：代送確認後重試取收據，查不到顯示「已確認，等待節點同步」；未送出的出金憑證依身分與 withdrawalId 分開保存、可同時多張（舊鍵仍可讀）；代送逾時先查 `isNonceUsed`。
- F-8：Exit 進度只用這次 Exit 自己的時間（`exitProgress`）。
- F-9：代送輪詢、`sameAddress`、`sleep` 共用 `libs/relay.ts`。
- FP-7：分享連結的供應商不在第一頁時直接查詢；找不到時顯示「找不到這個供應商」；搜尋框輸入完整地址可直接查詢。
- FP-8：不顯示 Provider 標籤（後端沒有寫入來源），更正文件中「有值才顯示」的描述。

### 文件與宣稱

- FP-4、FP-5：首頁改為「內部審查的發現已處理或列為限制」，測試網驗證註明以腳本與 SDK 完成，並列出網站錢包流程尚未實測；審查頁的 Gateway 停機退路註明需要釘選位址。
- FP-6：刪除不實的首頁部署資訊描述；主控台頁尾顯示是否已釘選與 `meta.timelock`。
- FP-9：「累計收益」註明含待上鏈、爭議退款後扣減；刪除未被引用的 `userDashboardText`、`providerListText`、`providerDashboardText`。
- 協議說明頁更正「Gasless 與 Zap 沒有操作頁面」。BACKLOG 更新 FE-REQ-05、FE-FIX-05，新增 FE-FIX-11～13。

### 獨立審查後的修正與 Exit 新介面（同日第二輪）

- **Zap**：滑價只接受畫面上的固定選項（0 < bps ≤ 3%），Gateway 的預設值不在選項內就不採用；WETH 與 USDC 改讀釘選 Router 的 `weth()`／`usdc()`（`NEXT_PUBLIC_DEPLOYMENT` 新增選填的 `weth` 再核對一次），路徑中段的允許清單只用這個值，畫面只把等於它的地址標成 WETH；ERC-20 的小數位改讀鏈上的 `decimals()`；瀏覽器自己以 QuoterV2 試算 20 條候選路徑（直接路徑與經 WETH 的兩跳），Gateway 選的路徑比最佳候選少超過 0.5% 就拒絕；報價期限以校正後的時鐘判斷。
- **鏈上退路**：有釘選時，`/meta` 與釘選不符、鏈不一致或內容無效時，Exit、續送出金憑證與爭議的鏈上操作仍以釘選位址運作（之前只有「取不到 /meta」才有退路，被入侵的 Gateway 只要回報錯誤的資料就能讓網站的 Exit 失效）。
- **證據匯出**：簽名的年齡改從簽名內的 timestamp 對校正後的伺服器時間計算（錢包確認的時間也算）；重簽換成另一個帳戶時停止並保留第一個帳戶的資料；網路錯誤或 5xx 先重試同一頁一次；篩選匯出時提示可能漏掉途中狀態改變的憑證。
- **錯誤碼**：40909 `RECONCILIATION_HOLD` 顯示「對帳發現帳本與鏈上餘額不一致，暫停簽發與出金，待查明後恢復」，並附原因（帳本高於鏈上／無法讀取鏈上餘額）與範圍（這個帳戶／全體）。
- **出金**：未送出憑證的期限以校正後的時鐘判斷。
- **錢包型別**：停在「正在確認錢包型別」時可按「重新確認」。
- **Exit（FIX_PLAN C-1／C-2 的新版 ExitManager）**：顯示未釋放的挑戰上限與每筆挑戰（上限、結算期限、是否已上鏈結算、現在能否釋放，以鏈上區塊時間判斷），預計領回 = min(申報額, 可用餘額 − 釋放後仍未釋放的上限)；領取時以 `finalizeExitWithRelease(可釋放的 id)` 一筆完成，超過每批上限時先以 `releaseChallenges` 分批釋放，沒有可釋放的項目時用 `finalizeExit`。舊部署（沒有 `getOutstandingChallenged`）沿用舊公式與 `finalizeExit`。`Exit__TooManyItems` 有中文說明；手寫 ABI 補上新函式、事件與錯誤，並與後端產生的 ABI 全面交叉核對。

### 驗證

| 項目 | 結果 |
|---|---|
| `npx tsc --noEmit` | 通過 |
| `npm test` | 170／170 通過（第一輪新增 41 項、第二輪再新增 12 項；ABI 交叉核對改為檢查所有手寫的函式、事件與錯誤） |
| `npm run build` | 通過（`NEXT_PUBLIC_API_BASE_URL=https://gateway.invalid/v1`、`NEXT_PUBLIC_CHAIN_ID=84532`） |
| **未驗證** | 所有錢包簽名流程（沒有真實錢包）；Gateway 停機模式、游標分頁與多值 `onChainStatus` 對真實 Gateway 的行為；Circle 證明服務的瀏覽器跨來源存取 |

---

## 2026-10-22 · 介面調整：側欄、文件區、文字精簡與閱讀體驗

依據：使用者 2026-10-22 提出的五項建議（逐項確認後執行）與文件頁的閱讀意見。視覺風格（色彩、字體）仍維持暫定值。

### 修改

- **側欄收合**：收合後寬度 64px → 76px，icon 與展開時同為 20px，點擊範圍 44 × 44px；只隱藏文字、不縮小 icon。
- **文件區整合**：「關於本計畫」移到 `/docs/about`、「更新紀錄」移到 `/docs/changelog`；頂部導覽只剩「產品／供應商／文件」。舊網址 `/about`、`/blog` 永久轉址（`next.config.mjs` 的 `redirects`）。
- **網路名稱**：`本機 Anvil` → `Anvil`（chainId 31337），`本機 Anvil（來源鏈）` → `Anvil（來源鏈）`。
- **首頁**：移除「目前部署」卡片，主視覺改為單欄，大標題一行顯示。
- **文字精簡**：
  - 主控台各頁拿掉標題上方的分組小字，描述縮成一句或移除。
  - 右側說明卡 8 張全部移除，只留「進度」；進度步驟去掉括號裡的技術說明。
  - 卡片副標、餘額公式、欄位補充句、空狀態第二行移除；提示只留數字（最低金額、錢包餘額）。
  - 憑證明細的時間線只留節點與時間。
  - 首頁各段縮成一句，頁尾介紹段落移除。
  - 風險揭露、金額期限、錯誤原因保留。
- **文件版面**：
  - 加寬，最寬 100rem（1920px 螢幕上內文 816px → 960px）；文件頁的頁首與左欄對齊。
  - 左右欄文字 14px → 15px；拿掉「文件」「本頁內容」小標；手機上左欄改為可橫向滑動的一列。
  - 右側目錄依捲動位置標示目前段落；錨點平滑捲動，標題不會被頂端導覽擋住。
  - 表格改為較柔和的樣式：圓角、淡框線、加大留白、滑過反白；日期、短數值與表頭不換行；第一欄的「名稱（補充）」拆成兩行。
  - 協議說明的角色表文字濃縮。
- **一般頁面**：內容最寬 72rem → 80rem。
- **供應商頁**：拿掉標題上方的「服務發現」。

### 新增

- 文件頁頂端與底部的「上一篇／下一篇」。
- 協議說明的時間線改為橫向時間軸圖（`js/components/docs/SettlementTimeline.tsx`，刻度為示意位置）。
- API 參考新增「請求範例」（4 段，含複製按鈕），35 個端點路徑旁加複製按鈕（`CodeBlock`）。
- 文件頁的「回到頂端」按鈕。
- DESIGN.md 新增「文字精簡」原則。

### 驗證

| 項目 | 結果 |
|---|---|
| `npx tsc --noEmit` | 通過 |
| `npm test` | 117／117 通過 |
| `npm run build` | 通過（20 條路由） |
| 瀏覽器（假 Gateway＋真實 Base Sepolia 合約位址） | 側欄尺寸、舊網址轉址、文件寬度與對齊、角色表拆行、日期不換行、6 個文件頁在 375px 無整頁水平捲動、上一篇／下一篇、時間軸、範例與複製按鈕 |
| 以程式狀態確認 | 目錄捲動標示與回到頂端按鈕：預覽視窗在背景時不送出捲動事件、不播放動畫，改以手動觸發事件與檢查元件狀態確認 |
| **未驗證** | 錢包簽名流程（本機未設定 Privy App ID）、真實 Gateway 串接 |

---

## 2026-10-14 · 第二輪：Settle402 主控台與資金操作介面

PR [#20](https://github.com/foodpenguin/X402_Topic/pull/20)（`f7330a0`，113 個檔案）。依據：使用者 2026-10-14 要求完成待補功能、設計產品名稱、參考版面圖鑑調整版面與互動，整體視覺風格先保留。

### 新增

- **品牌**：產品名稱 Settle402，中文副標「AI 微支付結算協定」；圖示以虛線方框預留（`js/components/brand/BrandIcon.tsx`）。
- **計畫完整名稱**：中英文完整名稱顯示於首頁主標下方、每頁頁尾、主控台側欄底部，以及新頁面 `/about`。
- **主控台版面**：左側固定導覽（帳戶／資金／供應商三組），可收合為 64px 圖示軌道；手機改為抽屜選單（`js/components/console/ConsoleShell.tsx`）。
- **新頁面**
  - `/credentials` 支付憑證：可排序的資料表＋右側明細抽屜（時間線、上鏈紀錄、爭議入口、簽名下載證據）
  - `/activity` 鏈上活動
  - `/withdraw` 出金：簽署申請 → Gateway 簽出憑證 → 自行送出或免費代送 → 同步；未送出的憑證可接續
  - `/exit` 鏈上退出：直接讀鏈上狀態；發起、倒數、領取、取消
  - `/disputes` 支付爭議：清單＋明細；開啟爭議（保證金、72 小時窗口）、供應商提交證據、任何人觸發結案
  - `/provider-dashboard/settings` 註冊與質押：註冊、更新端點、暫停／恢復、解質押
  - `/provider-dashboard/evidence` 結算證據：一次簽名匯出全部證據到本機檔案
  - `/about` 關於本計畫
- **入金分頁**：錢包入金、免 gas 入金（EIP-3009＋代送）、跨鏈入金（既有）、其他代幣（Zap）。
- **共用流程**：`useTxFlow`（逐步標示簽名、Gateway、交易確認、Indexer 同步）、`useActionGate`（唯讀檢視、未連線、合約錢包時不能送出）、`verifyDeployment`（送出前在鏈上核對合約彼此一致）。
- **資料層**：`libs/api/funds.ts`（出金、Exit、爭議、結算狀態、證據、Gasless、Zap 端點與回應檢查）、`libs/protocol.ts`（EIP-712 型別資料、Gasless nonce、爭議保證金、Exit 時程）、`libs/contracts.ts`（ABI 與合約自訂錯誤）。
- **測試**：新增 19 項（共 117 項），其中 4 項以後端 `Backend/src/core/eip712.js` 交叉核對簽名。
- **文件**：`BACKLOG.md`、`CHANGELOG.md`（本文件）；`REDESIGN_2026-10.md` 新增 §7。

### 修改

- 路由改為兩個群組：`app/(site)/`（官網，頂部導覽）與 `app/(console)/`（主控台）；網址不變。
- 官網導覽改為「產品／供應商／文件／更新紀錄／關於本計畫」，右側加「進入主控台」。
- 總覽頁改為摘要（餘額＋最近憑證＋最近活動），完整清單移到各自頁面。
- 供應商後台改名「收益總覽」，憑證改用資料表＋抽屜，並加入提領收益、備份證據、質押並註冊的入口。
- 色彩改為 `css/globals.css` 的 CSS 變數（外觀不變），風格定案後可一次替換。
- `/meta` 解析加入功能旗標（Gasless、Zap、跨鏈）、最低出金金額與 timelock 揭露。
- API client 支援自訂標頭（簽名查詢的 `X-Auth-*`）；錯誤碼加入資金操作相關的中文說明。
- `AGENTS.md` 記錄使用者對這批新頁面的核准。

### 移除

- `js/components/dashboard/CredentialList.tsx`（由資料表取代）。
- `lang/pages.ts`（已無使用，內容含舊的不實文案）。

### 驗證

| 項目 | 結果 |
|---|---|
| `npx tsc --noEmit` | 通過 |
| `npm test` | 117／117 通過 |
| `npm run build` | 通過（20 條路由） |
| 瀏覽器（假 Gateway＋真實 Base Sepolia 合約位址） | Exit 視窗讀到 13 小時、最低質押 10 USDC；17 個頁面在 375px 無整頁水平捲動；抽屜、側欄收合、手機選單、Zap 報價正常 |
| **未驗證** | 所有需要錢包簽名的流程、對真實 Gateway 的串接（見 BACKLOG FE-ACC-01～03） |

---

## 2026-10-14 · 移除誤提交的建置暫存檔

PR [#19](https://github.com/foodpenguin/X402_Topic/pull/19)（`5255573`）：從版本庫移除 `frontend/tsconfig.tsbuildinfo`，並在 `.gitignore` 加入 `*.tsbuildinfo`。不影響程式或畫面。

## 2026-10-14 · 第一輪：金融科技風格改版

PR [#18](https://github.com/foodpenguin/X402_Topic/pull/18)（`b84a03e`，74 個檔案）。

- 視覺：淺灰底白卡片、1px 細框、黑色主按鈕；移除漸層、裝飾動畫與沒有量測依據的數字。
- 總覽新增支付憑證清單（規格 §3 時間線）與鏈上活動時間軸；新增唯讀檢視 `?address=`。
- 供應商頁改為主從詳情與搜尋（`?p=` 可分享）；供應商後台新增收到的憑證。
- 首頁、文件、更新紀錄依協議規格 v3 與評估報告重寫。
- 新增 `REDESIGN_2026-10.md`（與前兩版的前後對比）。
- 驗證：型別檢查、98 項測試、build；假 Gateway 畫面檢查。

## 2026-10-04 · 跨鏈入金頁

`d6e8d51`（22 個檔案）。新增 `/deposit`：Ethereum Sepolia → Base Sepolia，Circle CCTP V2，Solver 墊付或 Circle 快速轉帳；送出前核對 Solver 合約與 Circle 公布的位址；Gateway 停機時可自行入帳。

## 2026-10-04 · 既有頁面串接 Gateway v3（A1～A7）

`d927dc5`（53 個檔案）。環境與鏈設定、Privy 錢包與 Email 登入、API client 與回應檢查、使用者 dashboard、供應商清單、供應商 dashboard、同步狀態提示。

## 2026-10-03 · 前端串接規劃

`34c1997`。新增 `INTEGRATION_PLAN.md`（A／B／C 範圍、既有頁面對照）。

## 2026-06-08 · Vite 單頁示範版

`4d528b3`。Vite＋React 的單頁示範（模擬支付、狀態通道監控等，資料為寫死的模擬值）。之後由 Next.js 版取代。

## 2026-05-20～2026-05-28 · 初版前端

`f3bf5a1`（新增前端資料夾）、`5a57705`／`64d34ff`／`d392a21`（修改前端）、`bd491e5`（登入與錢包按鈕樣式）、`345f614`（統計數字區塊與 RWD）。Next.js 多頁結構與暖色視覺。
