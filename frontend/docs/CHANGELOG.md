# 前端修改紀錄

> 依日期由新到舊。每一筆註明 commit 或 PR；尚未提交的修改另外標示。
> 仍待處理的事項見 [BACKLOG.md](BACKLOG.md)；第一輪與第二輪改版的前後對比見 [REDESIGN_2026-10.md](REDESIGN_2026-10.md)。

---

## 2026-10-14 · 第二輪：Settle402 主控台與資金操作介面

狀態：**尚未 commit**（分支 `main` 工作區）。依據：使用者 2026-10-14 要求完成待補功能、設計產品名稱、參考版面圖鑑調整版面與互動，整體視覺風格先保留。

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
