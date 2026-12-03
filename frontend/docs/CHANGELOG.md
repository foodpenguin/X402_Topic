# 前端修改紀錄

> 依日期由新到舊。每一筆註明 commit 或 PR；尚未合併的修改另外標示。
> 仍待處理的事項見 [BACKLOG.md](BACKLOG.md)；第一輪與第二輪改版的前後對比見 [REDESIGN_2026-10.md](REDESIGN_2026-10.md)。

---

## 2026-12-03 · Email 錢包的核准條件改為「已註冊任何 MFA」

分支 `FP`（尚未提交）。依據：使用者指出驗證方式交給 Privy 與使用者決定，主控台不應寫死 passkey。

**原因**：主控台拿不到「這次簽名通過了 MFA」的證明（MFA 在 Privy 的 iframe 強制，主控台只拿到簽名），Privy 簽名時又讓使用者從所有已註冊的方法中選一種。前端「必須有 passkey」不是強制點，還和 Privy 後台的方法設定重複，兩邊容易不一致。

### 修改
- `libs/agent-approval-wallet.ts`：`hasPasskeyMfa` 改為 `hasMfa`（`mfaMethods` 不是空的即可）；`SigningGateInput.passkeyEnrolled` 改名 `mfaEnrolled`。
- `js/components/approvals/EmbeddedMfaPanel.tsx`：文字不再寫死 passkey；註冊按鈕維持只在沒有註冊任何 MFA 時顯示（「註冊二次確認」，打開 Privy 的視窗）。英文同步更新。
- `ApprovalWorkbench.tsx` 跟著改名；`agent-approval-wallet.test.mjs` 改寫 MFA 方法的測試。
- 規劃書決定 7 加註修訂：可用的驗證方式一律以 Privy 後台的 MFA 設定為準。

### 影響
- Privy 後台目前只啟用 passkey，行為與修改前相同。後台日後加入其他方法（例如 TOTP、簡訊）時，主控台不用再改；是否接受簡訊這類較弱的方法，要在後台決定。
- 已註冊 MFA 的人要新增或移除方法，主控台沒有入口（依使用者決定）。

---

## 2026-12-03 · Email 登入後不再列出先前連過的外部錢包

分支 `FP`（尚未提交）。依據：手機實測時，用 Email 登入後，錢包選單除了 Email 嵌入式錢包，還列出之前測試外部錢包時用 WalletConnect 連過的 MetaMask（另一個地址），而且可以切換過去。

**原因**：Privy 的 `useWallets()` 回傳「這個瀏覽器目前連著的所有錢包」，不是「登入者的錢包」；先前的 WalletConnect 連線會自動重連。選單直接列出全部，等於讓 Email 登入者可以改用另一個身分簽名。

### 修改
- `libs/wallet-select.ts` 新增 `ownedWallets`：有任何已連結到登入者的錢包（嵌入式錢包、Wallet 登入用的錢包）在線時，只保留已連結的錢包；一個都沒有時全部保留（Wallet 登入後在錢包內切到另一個帳戶，維持原本「跟著換過去」的規則）。
- `libs/hooks/useActiveWallet.ts`：錢包選單與「目前使用的錢包」都先經過 `ownedWallets`。先前選過的外部錢包來源（存在 localStorage）也選不到未連結的錢包。
- 行為改變：已連結外部錢包的使用者若同時有其他已連結錢包，在外部錢包內切到未連結的帳戶時，不再跟著換過去，而是回到已連結的錢包。
- 測試：`wallet-select.test.mjs` 新增 3 項、調整 1 項。

### 未處理
- 被隱藏的 WalletConnect 連線仍存在於瀏覽器（Privy 的連線狀態），只是不列出、不採用。要徹底斷開，在 MetaMask App 的「已連線的網站」移除，或清除這個網站的瀏覽資料。

---

## 2026-12-03 · 手機核准不再一直被登出、登出後仍收得到推播

分支 `FP`（尚未提交）。依據：2026-12-03 代理付款手機實測（`AGENT_MOBILE_TEST_CHECKLIST.md`）。功能全部通過，但 Email 錢包「一直被登出」。

**原因**：
- 「核准後自動登出 Privy」預設開啟：Email 錢包每核准一筆就登出，下一筆要重新收 Email 驗證碼登入、重新 SIWE。
- 錢包一登出（含自動登出），主控台就連同推播訂閱一起撤銷：下一筆待簽請求收不到通知，要重新登入代理服務後才會再收到。

### 修改
- **自動登出的預設值**（`libs/agent-approvals.ts` 的 `autoLogoutDefault`）：手機上從主畫面開啟的 App（standalone，且是 iOS 或觸控為主）預設關閉；電腦的瀏覽器、手機的瀏覽器分頁與判斷不了的情況維持預設開啟。使用者明確設定過的偏好優先。選項文字改為說明兩種預設。
- **錢包登出時保留推播訂閱**（`libs/agent-service.ts` 的 `sessionEndAction`）：仍清掉並撤銷代理服務的登入權杖；只有換成另一個帳戶，或按代理服務的「登出」時才撤銷訂閱。通知不含金額、供應商或請求內容，點開後仍要登入並簽名。
- 測試：`agent-approvals.test.mjs`、`agent-service.test.mjs` 新增 4 項。

### 第二輪（同日，重啟後實測仍「簽一張憑證要登入三次」）
**原因**：核准流程在兩個簽名完成後、**交付憑證給代理服務之前**就登出 Privy。主控台看到錢包離開，就結束並撤銷代理服務的登入；交付要用這個登入，所以失敗。使用者只好重新登入 Privy、重新 SIWE，再重試。
- **登出時機**（`libs/agent-approval-flow.ts`）：簽完只標記 `signingDone`；交付（exact 是送出授權）完成後才呼叫 `afterSigning`。流程失敗、取消或離開頁面時照舊登出。
- **自動登出後，流程輪詢期間保留代理服務的登入**（`AgentSessionStore.keepThroughWalletLogout`）：交付完成、自動登出 Privy 前先標記目前的權杖（`afterSigning` 的 `flowContinues=true`），讓流程能輪詢到結果。流程停下（完成、失敗、離開頁面）時取消標記；錢包仍是登出狀態就照常結束登入並撤銷權杖（推播保留）。所以下一筆仍要重新登入 Privy 與 SIWE，這是自動登出的代價（電腦預設開啟、手機主畫面 App 預設關閉）。使用者自己登出錢包照舊結束登入；換帳戶時結束登入並撤推播。
- 測試新增 5 項：登出在交付或送出之後；交付失敗時仍登出；保留標記的範圍。

### 第三輪（同日，code review 後修正）
- **保留登入原本沒有期限**：第二輪的標記在錢包登出後一直有效到權杖到期。已登出錢包的電腦仍能用主控台的代理服務登入，例如在 `/agent/authorize` 同意新的 OAuth client、拒絕請求，抵銷自動登出的目的。改為只保留到流程停下（見上）；流程已停下時呼叫的 `afterSigning`（`flowContinues=false`）不標記。
- **登出 Privy 失敗時標記殘留**：`useActiveWallet().disconnect` 改為回傳是否真的登出（失敗或已有登出在進行時回 `false`）；沒登出就立刻取消標記。否則之後使用者自己登出錢包時，代理服務的登入不會結束。
- **標記改變會通知訂閱者**：`useAgentService` 改以 `useSyncExternalStore` 讀取標記，取消時立刻重新判斷並結束登入。移除「同一個帳戶的錢包重新連上就取消標記」：標記在登出前設定，那時錢包還連著，訂閱後這條規則會在登出前就把標記清掉。
- 測試新增 1 項（標記改變的通知），並在既有的登出時機測試中檢查 `flowContinues`。

### 安全取捨
- 手機主畫面 App 預設不登出後，同一台手機在 passkey 驗證後的 15 分鐘內再簽名不會要求 passkey。規劃要防的是同一個瀏覽器裡能操作畫面的自動化（電腦上的瀏覽器代理），手機的主畫面 App 裡沒有這類程式（`AGENT_APPROVAL_PLAN_2026-12.md` 第 10 節已更新）。
- 共用裝置上，前一個帳戶登出 Privy 後、下一個帳戶登入代理服務之前，這台裝置仍會收到前一個帳戶的「有新的待簽付款」通知（不含內容）。要停止，用代理服務的「登出」或推播卡片的關閉。

---

## 2026-12-02 · 關掉分頁後接續入金進度、擋下重複簽名

分支 `FP`。依據：2026-12-02 真人測試（`MANUAL_TEST_CHECKLIST.md` 2.5）「跨鏈入金送出後關掉頁面，再回來能接續看到進度」沒有通過。

**原因**：進行中的入金只存在 `sessionStorage`，重新整理後還在，但關掉分頁就被瀏覽器清掉。同樣的問題也出現在免 gas 代送：
- 跨鏈免 gas 的代送編號只存在 `sessionStorage`；
- 同鏈免 gas 入金完全沒有保存。

代送還沒上鏈時，使用者看不到進度，容易以為沒送出而再簽一次，兩份授權都會生效。資金不會遺失（受益人固定是自己），但會多付手續費。

### 修改
- **本機紀錄改存 `localStorage`**（新增 `libs/pending-store.ts`）：
  - 每筆附 `savedAt`，7 天後過期；
  - 內容損壞或時間在未來時移除；
  - 舊版 `sessionStorage` 的紀錄讀到時搬過來；
  - 只存交易雜湊與代送請求編號，沒有秘密。
- **本機沒有紀錄時從 Gateway 接續**（新增 `libs/resume.ts`）：
  - 跨鏈入金頁自動顯示入金紀錄中最新一筆 24 小時內、使用者還在等的入金（SOURCE_PENDING、SOURCE_CONFIRMED、CREDITED_ON_CHAIN、REORGED、UNKNOWN）。
    - 已入帳的 CREDITED 不帶出：錢已在帳戶裡，剩下的只是 Solver 取回墊款。
    - 每個帳戶只決定一次（`decideAutoPick`），之後不改使用者自己的選擇。
  - 從 `GET /user/{address}/gasless/requests` 找出自己付款、仍在進行中的代送：
    - 跨鏈燒毀：切到免 gas 分頁接續；
    - 同鏈入金：在免 gas 入金頁接續到上鏈。
  - 「進行中」的定義：
    - QUEUED／SENT；
    - 跨鏈燒毀還沒 finalized，或還沒對應到跨鏈入金。
    - 同鏈入金上鏈後就不算進行中：入帳由帳戶總覽顯示，Indexer 落後時不會每次進頁面都重新等待。
- **擋下重複簽名**（`CrossChainGaslessForm.tsx`、`GaslessDeposit.tsx`）：有還沒上鏈的代送（QUEUED／SENT）時顯示提醒，勾選「我確定要再送一筆新的入金」後才能再送。
  - 這個表單自己送出或接續過的請求不提醒；送出與追蹤結束時立即重新抓取代送清單（預設 60 秒一次），不會把自己剛完成的入金誤報成「還沒上鏈」。
- **只在以已連接的錢包操作時接續與保存**：唯讀檢視他人地址（`?address=`）時，不接續對方的代送，也不寫入本機。
- **同鏈免 gas 入金**（`GaslessDeposit.tsx`）：
  - 代送與入帳的追蹤抽成 `track()`，送件後與接續共用；
  - 上鏈或失敗時清掉本機紀錄，結果未知（逾時）時保留。
- 接續、提醒與自動帶出的判斷抽成純函式（`relayToResume`、`duplicateGuard`、`decideAutoPick`）並加上單元測試。
- 英文對照（`lang/en.ts`）補上新增的字串；過時的 `sessionStorage` 註解改正（含 `libs/crosschain/index.ts`）。

### 驗證
- `tsc --noEmit` 通過。
- `npm test` 312/312，新增 19 項：`pending-store.test.mjs` 7 項、`resume.test.mjs` 12 項。
- `npm run build` 通過。
- 程式碼審查兩輪（第二輪 6 項，全部修正）。
- 真人重測：2.5、2.5b～2.5d 於 2026-12-02 全部通過，之後三方對帳一致（鏈上差異 0、Redis 差異 0）。

---

## 2026-11-19 · 網站文案改為 2026-11-18 的測試網重新部署

分支 `FP`（未提交）。只改文案與文件，不改程式邏輯。

- 首頁「目前狀態與限制」、文件「安全與審查」「關於本計畫」：測試網合約已於 2026-11-18 重新部署（區塊 60264519），包含 2026-10-27 的修正；
  「已在測試網驗證」的定時情境標明是 2026-10-05 的舊版合約，新部署只重跑了出金證明回收與圈存到期釋放；
  Exit 釋放挑戰與雙簽補償標明尚未在測試網驗證；雙簽補償（`claimEquivocationCompensation`）已上鏈但網站仍沒有入口。英文對照（`lang/en.ts`）同步更新。
- `docs/BACKLOG.md` FE-REQ-13 的部署阻擋已解除；`docs/STRUCTURE.md` 的 `app/(site)/` 目錄改照實際目錄（`/about`、`/blog` 由 `next.config.mjs` 轉址）。
- 未驗證：沒有以瀏覽器實看修改後的頁面。

---

## 2026-11-18 · 跨鏈入金支援多條來源鏈（加入 Arbitrum Sepolia）

分支 `worktree-agent-a236340fc40dd6b1d`（未 push、未合併）。依據：使用者 2026-11-18 的需求，來源鏈除 Ethereum Sepolia（11155111，CCTP domain 0）外加上 Arbitrum Sepolia（421614，domain 3），兩條同時可用；後端 API 的多來源鏈契約由後端同步實作（向下相容，舊欄位保留一個版本）。

### 修改

- **已知鏈**（`libs/chains.ts`）：加入 Arbitrum Sepolia 與 Circle 位址（USDC `0x75fa…AA4d`、TokenMessengerV2 與其他測試網相同）；Base Sepolia 的來源鏈改為 `[11155111, 421614]`，Privy 的 `supportedChains` 一併包含。本機加入第二條來源鏈 anvil 31339（`http://127.0.0.1:8547`，domain 3）。
- **釘選格式**（`libs/config.ts`、`config/env.example`、`.env.example`）：跨鏈的來源鏈改寫在 `sources: [{chainId, domain, tokenMessenger, router?, quoter?}]`，順序即畫面順序。舊的單一欄位（`sourceChainId`、`sourceDomain`、`sourceTokenMessenger`、`sourceRouter`、`sourceQuoter`）仍可讀，解析成只有一筆的清單；**新舊並存時是阻擋性的設定錯誤**（不猜哪一份才對）。另擋下重複的 chainId 或 domain、來源鏈等於目標鏈、空的 `sources`。env 範例改用新格式，並有測試確認範例可解析。
- **Gateway 回應**（`libs/api/crosschain.ts`、`funds.ts`、`validate.ts`）：解析每條來源鏈的 `available`、`status`、`reason`、`sourceRouter`、`cctpFees`（不認得的 `status` 視為不可用）；`/gasless/config` 的 `burns[]`、`/zap/config` 的 `sources[]`、`/meta` 的 `gasless.burnSourceChainIds`、`zap.sourceChainIds`。舊格式退回 `burn`、`source` 與布林值，且只用在第一條來源鏈（`chainId` 必須相符）。報價帶 `sourceChainId`，回應屬於別條來源鏈時視為無效；`POST /gasless/burn` 帶 `sourceChainId`（與 `chainId` 同值）。
- **核對逐條來源鏈**（`libs/crosschain/index.ts`、`source-router.ts`）：整體核對只剩目標鏈、Vault 與 Solver；每條來源鏈各自核對 Gateway 回報的狀態、Circle 位址與釘選值，不符的只停用那一條。有釘選時，Gateway 回報了釘選中沒有的來源鏈就不提供（畫面另外說明）。SourceRouter 與 QuoterV2 依所選來源鏈的釘選值比對；跨鏈設定回報的 `sourceRouter` 另須與免 gas、Zap 設定的 Router 相同。
- **入金頁**（`CrossChainDeposit.tsx`、`CrossChainGaslessForm.tsx`、`CrossChainZapForm.tsx`）：多條來源鏈時在「來源鏈」欄顯示選擇器（只有一條時維持只顯示名稱），預設第一條可用的。不可用的來源鏈顯示原因、不能送出。換來源鏈時清掉金額、手動雜湊與錯誤；免 gas 與 Zap 表單以來源鏈為 key 重新掛載；換到沒有該付款方式的鏈時回到錢包燒毀。已送出的交易（登記重試、進度、瀏覽器連結、重新整理後接續的代送）依交易本身的來源鏈，不依目前選的鏈。自行入帳依那筆交易的來源鏈取 CCTP domain，Gateway 停機時改用釘選的同一條來源鏈。Circle 費率提示改用所選來源鏈的費率來源。
- **錯誤碼**（`libs/api/errors.ts`）：40055 `UNKNOWN_SOURCE_CHAIN`、40056 `SOURCE_CHAIN_REQUIRED`、50303 `SOURCE_CHAIN_UNAVAILABLE` 的中英文訊息；新增文字的英文在 `lang/en.ts`，移除不再使用的 9 個舊鍵。
- STRUCTURE、DEPLOY-VERCEL、BACKLOG 的相關說明同步更新。

### 驗證

- `npm test` 293／293（新增 `crosschain-sources.test.mjs`，並補 `deployment`、`funds`、`source-router`、`crosschain` 的案例：釘選新格式、舊格式、新舊並存與錯誤；Gateway 新欄位與舊欄位退回；來源鏈選擇；逐條核對釘選）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 未驗證：沒有在測試網或本機雙來源 anvil 實際入金（Arbitrum Sepolia 的 SourceRouter 尚未部署，`NEXT_PUBLIC_DEPLOYMENT` 範例只有 Ethereum Sepolia）；沒有以瀏覽器實看選擇器與錢包切到 Arbitrum Sepolia；與後端新版 API 的實際串接（`npm run test:gateway`）未執行。

## 2026-11-17 · 首頁英文標題大寫、主控台側欄拿掉副標、資金頁加寬主欄

分支 `feat/fe-layout-polish`。依據：使用者 2026-11-17 的三項回饋，先在瀏覽器以暫時樣式預覽後才修改。

### 修改

- **首頁英文標題**：改為字首大寫，介系詞 with 維持小寫：「AI Agents Pay with / USDC Micropayments」；完整標題同步為「USDC Micropayments Built for AI Agents」。中文不變（`lang/en.ts`）。
- **主控台側欄**：英文副標「AI micropayment settlement protocol」超出側欄寬度，側欄與手機選單都拿掉副標，只留產品名稱（`ConsoleShell.tsx`）。頁尾仍顯示副標。
- **資金頁兩欄比例**：右側「進度」欄 22rem → 16rem，左側操作區在 1536px 寬時由 856px 加寬到約 952px。套用於入金四種方式、出金、鏈上退出與雙簽罰沒；窄螢幕仍上下排列。支付爭議頁原本就是 18rem，未改。

### 驗證

- 瀏覽器（1536px，假 Gateway）：英文首頁標題為「AI Agents Pay with / USDC Micropayments」；主控台側欄只顯示 Settle402；入金頁兩欄量測為 952px／256px；出金頁英文版進度步驟換成兩行，版面正常。
- `npx tsc --noEmit` 0 錯誤、`npm test` 282／282、`npm run build` 通過。

## 2026-11-15 · 深色模式：區塊外框與層次加強（C 混合）

分支 `fix/fe-dark-contrast`。依據：使用者 2026-11-15 回饋深色模式的區塊外框不明顯，看過預覽後選定加強版色票與「C 混合」外框。

### 修改（只有深色模式；淺色模式不變）

- **色票**：頁面 `#1C1A17` → `#100F0D`、面板 `#252320` → `#2F2B26`、沙色 `#302D29` → `#45403A`、細線 `#3A3733` → `#6E675C`。卡片對頁面 1.11 → 1.36:1，分隔線對卡片 1.32 → 2.51:1。
- **卡片外框**：中性 1px `#5A544B`（對頁面 2.56:1）。
- **卡片與對話框裡的列**：原本比卡片暗（看起來凹陷），改為亮一階 `#3D3832` 並加中性細框（以 CSS 變數在 `.card`、`[role=dialog]` 內重新對應 `--c-surface-subtle`，元件不用改）。
- **類型色淡外框**：鏈上活動的入帳／扣款列，左側色條外再加同色系 45% 外框。
- **實色外框只給需要注意的地方**：選取中的表格列、入金方式與供應商清單的選取項目（焦點橘 1.5px）；警告與錯誤提示（狀態色 1px）。
- STYLE_DESIGN §5 色票、新增 §7.2「深色模式的外框」。

### 驗證

- 瀏覽器：深色模式下確認卡片、列、色條與選取外框的實際樣式（截圖：總覽、支付憑證與明細抽屜）；淺色模式量測背景、卡片、列與表頭的顏色與原本相同，所有新外框皆透明。
- 深色模式逐頁掃描 14 個頁面的文字對比，全部通過，最低 4.88:1（說明字在沙色表頭上）。
- `npm test` 282／282、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。

## 2026-11-15 · 官網頂部列：單列置中、語言切換移到右側

分支 `feat/fe-navbar-layout`。依據：使用者 2026-11-15 的要求（每個元件垂直置中、語言切換移到右側，參考 Microsoft 網站），先以預覽確認版面後才修改。

### 修改

- **單列、垂直置中**（`Navbar.tsx`）：頂部列固定 56px 高、不再換行，所有元件 36px 高並垂直置中。原本 768–1099px 時右側群組換到第二列，和左側不在同一條水平線。主導覽的連結改成 36px 高的 flex 方塊，選中的底線貼在方塊底部，不會把該項目往下推。
- **語言切換移到右側**：左邊品牌＋主導覽；右邊依序為網路狀態、語言、深淺色、分隔線、「進入主控台」、錢包（工具類在右側、帳號在最右）。
- **地球圖示**（`LanguageSwitcher.tsx`）：「文A」改為地球圖示；精簡版去掉下拉箭頭。主控台頂部列用同一個元件，一併更新。
- **網路狀態**（`NetworkStatus.tsx`）：高度與其他按鈕一致（36px）；新增 `labelClassName`，官網平板寬度只顯示圓點（文字仍留給螢幕閱讀器）。
- **窄螢幕**：平板寬度按鈕文字縮為「主控台」；手機右側間距縮小，400px 以下品牌只留圖示，320px 也放得下選單按鈕。
- STYLE_DESIGN §9、§10 同步更新。

### 驗證

- 瀏覽器以 320、375、414、640、768、800、1000、1100、1440px 量測：每一種寬度都是單列 56px，所有元件的垂直中心都在 28px，右側最後一個元件都在畫面內（375px 剩 31px）。主控台頂部列的元件中心同樣都在 28px。截圖確認深色（平板寬度、手機）與淺色（桌面）。
- `npm test` 282／282、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 未驗證：錢包連線後地址按鈕較寬時的平板寬度（沒有可簽名的錢包）；768px 時目前剩 39px。

## 2026-11-14 · 開爭議的上限扣除雙簽補償

尚未合併（與後端 `GET /settlements/{id}` 的修正同一個 commit）。依據：`Dispute.openDispute` 的上限是 `record.amount − getCompensated`（規格 v3 §6.4），
Gateway 原本回傳 `record.amount`，雙簽補償後依它開爭議會被合約拒絕。

### 修改

- 後端的 `disputeParams.maxDisputableAmount`／`bondForFullAmount` 改為扣除已補償額後的值，爭議頁顯示的上限隨之正確，畫面不需改動。
- 開爭議的「核對」步驟另讀鏈上的 `Dispute.getCompensated`（與 FE-FIX-04 相同，送出前以鏈上狀態為準），金額超過 `結算額 − 已補償` 時不開錢包並說明上限。
  `libs/protocol.ts` 新增 `disputableAmount`；`libs/contracts.ts` 的 `DISPUTE_ABI` 補上 `getCompensated`。

### 驗證

- 單元測試新增 1 項（`protocol.test.mjs`）。`npm test` 282／282、`npx tsc --noEmit` 0 錯誤。
- 未驗證：瀏覽器與真實錢包在雙簽補償後開爭議（需要鏈上先有一筆已補償的結算）。

## 2026-11-10 · 跨鏈入金頁的文字精簡（FE-UX-02）

分支 `feat/fe-crosschain-copy-trim`（PR #36）。依據：BACKLOG FE-UX-02；DESIGN.md「文字精簡」：頁面只放操作與判斷需要的文字，原理與背景放在文件區。

### 修改

- 跨鏈入金頁（錢包燒毀、免 gas、其他代幣）常駐的 19 句提示縮短，中文從 989 字減為 698 字（約 −29%）；英文同步改寫。主要是：
  - 入帳方式：「Solver 先行入帳，最快。」「不經 Solver，另收 Circle 的快速轉帳費用。」Solver 如何取回資金等背景交給文件（頁面標題旁的說明連結指向「跨鏈入金」）。
  - 帳本同步、gas、自行入帳、手動入帳、Gateway 登記與 Zap 的最少收到等提示各縮成一句。
- 不動的部分：錯誤原因（例如重組、登記失敗、報價核對不通過）、風險與安全提示（指令列不要貼上私鑰）、金額與費用。

### 驗證

- `npm test` 274／274（含英文翻譯完整性：19 句的英文鍵同步更新）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器：`/deposit?method=crosschain` 顯示新的提示，舊的長句已不存在。

## 2026-11-10 · 文件站內搜尋（FE-UX-04）

分支 `feat/fe-docs-search`（PR #35）。依據：BACKLOG FE-UX-04。

### 新增

- **文件目錄上方的「搜尋文件」**（`docs/DocsSearch.tsx`），也可以按 ⌘K／Ctrl+K 開啟。搜尋所有文件頁的頁名、說明、段落標題與內文；結果顯示段落、所在頁面與內文摘要（標出關鍵字），上下鍵選擇、Enter 前往該段落、Esc 關閉，開啟時 Tab 只在對話框內循環。
- **索引不另外維護**：第一次開啟時，把每一頁以目前的語言畫成靜態 HTML（`react-dom/server`），取出頁首與每個 `DocSection`。內容只有一份（各頁的 `t()`），中英文都能全文搜尋；頁面與 `react-dom/server` 只在第一次開啟時載入，索引依語言快取。
- **比對與排序**（`libs/docs-search.ts`，純函式）：不分大小寫，以空白分詞、每個詞都要出現；中文以子字串比對、不需斷詞。段落標題命中 > 頁名命中 > 內文命中，整句出現另外加分，同分依文件目錄的順序，最多 20 筆。
- 對話框掛在 `body` 下：文件目錄是 sticky，放在裡面會被頂部列蓋住。

### 驗證

- 單元測試新增 7 項（`docs-search.test.mjs`）：分詞與大小寫、段落標題優先、中文子字串、多詞 AND、頁名命中與摘要、長摘要截斷、同分順序與數量上限。`npm test` 281／281、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器：在 `/docs` 與 `/docs/privacy` 以按鈕與 Ctrl+K 開啟；「保證金」「簽名」「exit」的結果橫跨多頁且摘要正確；下鍵＋Enter 跨頁前往 `/docs/whitepaper#signatures`，段落停在頂部列下方；英文介面搜尋「bond」得到英文結果；375px 寬沒有水平溢出。

## 2026-11-10 · 出金前顯示鏈上上限與待上鏈收益（FE-FIX-06）

分支 `fix/fe-withdraw-limit`。依據：BACKLOG FE-FIX-06；`Backend/src/api/services/withdrawService.js` 的兩個上限；`Vault.getAvailableBalance`。

### 修正

- Gateway 簽出出金憑證前檢查兩個上限：帳本的「可用 − 爭議保留」，以及鏈上的「`Vault.getAvailableBalance` − 圈存 − 已消費未上鏈 − 出金處理中」。原本畫面只檢查前者，超過後者要送出後才收到 `EXCEEDS_ONCHAIN_BALANCE`。現在出金頁直接讀同一個鏈上數字，「可出金」取兩者較小的值（`libs/withdraw-limit.ts`，純函式）。
- 鏈上比帳本少時，說明差額尚未上鏈或尚未同步、要等下一批結算；輸入的金額落在兩個上限之間時，錯誤訊息直接說明鏈上已結算的部分夠出多少。
- 以供應商身分出金時，另外顯示待上鏈收益（`pendingBalance`）與預計上鏈時間（`nextBatchEta`）：這筆錢上鏈後才計入可用。
- 讀不到鏈上數字時不臆測：可出金以帳本計算，並提示送出時 Gateway 會再核對。出金完成後一併重新讀取鏈上數字。
- 原 BACKLOG 的說明寫「供應商收入尚未上鏈時 Gateway 回 `EXCEEDS_ONCHAIN_BALANCE`」：實際上待上鏈收益記在 `earnedUnposted`，不在可用裡；`EXCEEDS_ONCHAIN_BALANCE` 發生在帳本可用已增加、但鏈上尚未入帳或同步時。兩種情況這次都有提示。

### 驗證

- 單元測試新增 6 項（`withdraw-limit.test.mjs`）：兩個上限一致、鏈上要先扣三項保留、鏈上較少時的差額、鏈上較多時不放寬、讀不到時退回帳本、負數截為 0。`npm test` 269／269、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器（假 Gateway 的帳本＋真實 Base Sepolia 的 `getAvailableBalance`，唯讀）：帳本可用 17.305、鏈上 0 時「可出金」為 0 並說明差額；供應商身分顯示待上鏈收益 0.42 USDC 與預計時間；輸入 5 USDC 時顯示新的錯誤訊息。
- 未驗證：以真實錢包實際出金。

## 2026-11-09 · 爭議操作送出前改讀鏈上狀態（FE-FIX-04）

分支 `fix/fe-dispute-onchain`（PR #33）。依據：BACKLOG FE-FIX-04；合約 `Dispute.sol` 的 `_getOpenDispute`、`submitEvidence`、`autoResolve`、`resolveByTimeout`。

### 修正

- 爭議明細的「送出證據」「觸發全額退款」「觸發逾時結案」按鈕依 Gateway 的鏡像顯示；Indexer 落後時可能已在鏈上結案或供應商已回應，送出後才被合約拒絕。現在「核對」這一步先讀鏈上的 `getDispute` 與最新區塊的時間，條件不符時不開錢包、直接說明原因並重新整理畫面；符合時再模擬一次才送出。
- 判定在 `libs/protocol.ts` 的 `disputeActionProblem`（純函式），條件與合約相同：三個操作都要求鏈上狀態仍是證據期；提交證據要在證據期截止前（含截止那一秒）且是當事人；全額退款要證據期已過且供應商沒有在鏈上回應；逾時結案要供應商已回應且過了證據期截止 + 7 天。時間用鏈上區塊時間，不用電腦時鐘。
- Gateway 停機時的「以鏈上編號查詢爭議」也在送出前重新讀一次（查詢之後可能已被別人結案）。鏈上狀態的順序改為共用 `CHAIN_DISPUTE_STATUSES`。

### 驗證

- 單元測試新增 5 項（`dispute-action.test.mjs`）：狀態順序與合約一致；已結案或不存在時三個操作都擋下；各時間邊界（截止那一秒、之後 1 秒、+7 天）；非當事人不能提交證據；任何人都能觸發結案。`npm test` 245／245、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器（假 Gateway）：爭議頁與明細正常顯示，沒有執行錯誤。
- 未驗證：以真實錢包在鏡像落後的情況下按下按鈕（需要 Privy App ID 與真實的爭議）。

## 2026-11-08 · 代理錢包頁的審查後修正

分支 `feat/agent-wallet`，2026-11-08 已併入 `FP`（尚未合併到 main）。

### 修正

- **替代理入金的「帳本已反映」**：原本輪詢代理 `/balance` 的總額，代理同時有結算或出金時總額會被抵銷而誤判。改為輪詢 `GET /user/{agent}/transactions`，找到這筆 `depositFor` 的交易雜湊（不分大小寫、類型是入金、受益人是這個代理、狀態是 SUCCESS）才算已反映（`libs/agents.ts` 的 `depositApplied`、`waitForLedger`）；找不到照舊逾時，顯示「交易已確認，等待 Gateway 同步」。
- **政策檔的 `daily.maxSpend` 說明與欄位名稱**：改成「每日圈存總額上限」，說明它限制的是今天（UTC）開出的所有憑證的圈存額度總和（供應商可以回報到每張憑證的圈存上限），開新憑證前檢查，沿用既有憑證的呼叫不增加；與 `Backend/examples/agent-mcp` 的新規則一致。欄位名稱與驗證規則不變，政策檔的格式沒有改。

### 驗證

- `npm test` 258／258（`agents.test.mjs` 新增 `depositApplied` 與「代理同時有結算與出金時不影響判斷」等測試）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- `Backend/examples/agent-mcp` 的整合測試確認真實的 Gateway 回傳的入金列（`txHash`、`DEPOSIT`、`SUCCESS`、受益人）與前端比對的欄位一致。
- 沒有重新在瀏覽器實測替代理入金（仍沒有可簽名的錢包）。

## 2026-11-08 · 主控台「代理錢包」頁（/agents）

分支 `feat/agent-wallet`，2026-11-08 已併入 `FP`（尚未合併到 main）。依據：[AGENT_WALLET_PLAN_2026-11.md](../../AGENT_WALLET_PLAN_2026-11.md) §4；階段 A 的 MCP server 在 `Backend/examples/agent-mcp/`。

### 新增

- **新頁面 `/agents`**（側欄「帳戶」組的「代理錢包」）：
  - **代理清單只存在這個瀏覽器**（localStorage，鍵含 chainId 與 Vault；不能用時頁面照常顯示、只是不記得）。可貼上地址與名稱，或匯入 `cli.js init`／`profile` 印出的代理設定檔（chainId 與 vault 必須等於目前的部署，否則拒絕並說明原因）；可匯出／匯入整份清單；移除只影響本機清單。頁面明寫：協議沒有「擁有者與代理」的鏈上關係，要停用代理就停掉它的程序並用命令列出金。
  - **每個代理的資料**：Vault 可用／圈存／待出金／有效憑證（`GET /user/{address}/balance`）、錢包的 USDC 與 ETH（目標鏈公開 RPC）、最近一筆鏈上活動（`GET /user/{address}/transactions`），以及以唯讀檢視（`?address=`）開啟總覽、憑證、鏈上活動的連結。每一欄都有載入中、空、錯誤三種狀態；Gateway 停機時帳本欄位顯示「無法取得」（不顯示 0），有釘選部署位址時鏈上欄位照常顯示。
  - **替代理入金**（`Vault.depositFor(agent, amount)`，擁有者的錢包簽名）：核對 → 授權（恰好的金額）→ 送出 → 交易確認 → 帳本已反映，五步分開顯示；送出前顯示受益人的名稱與地址並要求勾選「我確認受益人是這個代理」。「帳本已反映」輪詢代理的鏈上活動，找到這筆入金的交易雜湊（審查後由輪詢 `/balance` 的總額改成這樣，見上方）；逾時顯示「交易已確認，等待 Gateway 同步」，不當成失敗。
  - **預算政策檔**：表單（USDC 小數輸入，存成最小單位字串；預設值同 SDK 的 `DEFAULT_POLICY`）產生 `agent-policy.json` 供下載，也可附到清單中的代理，卡片上顯示摘要。頁面明寫網站無法強制這些上限，由代理機器上的 MCP server 啟動時讀入並執行。
  - 這一頁**不處理任何私鑰**，也不做代理出金、轉帳或撤銷；對應的命令列做法列在頁面底部。
- `libs/agents.ts`（純函式）：政策檔驗證與 `Backend/examples/agent-mcp/policy.js` 同一份規則，錯誤的 path、代碼與順序都相同；清單、設定檔與備份的解析；等待帳本反映。`libs/hooks/useAgentList.ts`：清單的 hook。
- 合約 ABI 補上 `Vault.depositFor`（只加這個函式）。`lang/en.ts` 補上英文（173 句）。

### 驗證

- `npm test` 257／257（新增 `agents.test.mjs` 22 項：讀 `Backend/examples/agent-mcp/fixtures/policy/` 的同一組範例〔7 合法、39 不合法〕確認兩邊的判斷、錯誤與順序一致；匯入檢查〔錯的部署、錯的地址、超長名稱、私鑰欄位被丟棄〕；localStorage 不可用時不拋錯；等待帳本反映的逾時與讀取失敗）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 本機環境（`Backend/test/integration/dev-stack.js` 起 Gateway 與 anvil，`NEXT_PUBLIC_API_BASE_URL=http://localhost:3001/v1`、`NEXT_PUBLIC_CHAIN_ID=31337`，`npm run dev`），以 Edge（headless，puppeteer-core 驅動）操作：
  - 登記 dev-stack 的 `user` 與 `provider` 兩個地址：卡片上的可用（21.45）、圈存（1.5）、有效憑證（1）與 API 回傳一致；最近活動是真實的「結算扣款」「結算入帳」，交易雜湊可連到區塊瀏覽器；三個唯讀檢視連結的網址正確，開啟後總覽顯示唯讀檢視；重新整理後清單仍在；localStorage 沒有任何私鑰欄位。
  - 錢包 USDC 與 ETH 為真實的鏈上讀取（dev-stack 的 anvil 在隨機埠，這裡以本機的 TCP 轉送把前端預設的 `127.0.0.1:8545` 接到它；轉送程式不在 repo 內）。
  - Gateway 停機（瀏覽器端把 `:3001` 的請求全部中斷）且有釘選部署位址時：帳本欄位與最近活動顯示「無法取得」，錢包 USDC 與 ETH 照常顯示；沒有釘選位址時不知道部署，清單與資料都不顯示（與其他頁面相同的行為）。
  - 政策表單：預設值為 1 USDC／20 USDC／500 次…，輸入 `1.1234567` 顯示錯誤並停用下載，改成 `0.5` 後可下載。
  - 375px 寬沒有水平捲動；深色模式與英文介面可用（英文介面沒有殘留中文）。
- **未驗證**：替代理入金的流程沒有在瀏覽器實測（沒有可簽名的錢包；Privy 未設定），所以「核對 → 授權 → 送出 → 交易確認 → 帳本已反映」只由程式與單元測試（`waitForLedger`）驗證，沒有走過真實的錢包簽名；Backend 的整合測試有用 owner 錢包對代理做 `depositFor` 後等 Indexer 套用的路徑，但那不是前端。

### 限制

- 清單只存在這個瀏覽器，換瀏覽器或清除網站資料前要先匯出；協議不確認一個地址是不是你的代理。
- 摘要顯示的是你附到代理的政策，不代表代理機器上實際使用的檔案。

---

## 2026-11-08 · 隱私說明頁（FE-REQ-10）

分支 `feat/fe-privacy-page`。依據：BACKLOG FE-REQ-10；D18（既有公開讀取端點維持公開並記錄隱私影響）；`Backend/docs/Gateway_interface.yaml` 各端點的認證方式；`foundry/src/interface` 的事件定義。

### 新增

- **文件新增「隱私說明」**（`/docs/privacy`），排在「安全與審查」之後；文件導覽、頁尾「開發者」與文件概覽的指南卡片都加上連結。內容：
  - 公開的讀取端點：知道地址就能讀到的餘額、憑證、鏈上活動、Exit、爭議、跨鏈入金與代送紀錄（逐一列出端點）。
  - 需要本人簽名的資料：單張與整批的結算證據要先以錢包簽 `AuthQuery`，簽名 5 分鐘後失效、不授權資金操作。
  - 鏈上公開的資訊：入金、逐筆結算（事件與交易內容中的完整授權與用量回報）、出金、Exit、爭議、供應商註冊與跨鏈入金。
  - 不經手的資料：服務內容、私鑰；以 Email 登入時 Email 由 Privy 處理，本網站與 Gateway 只拿到錢包地址。
  - 存在瀏覽器的資料：依前端實際寫入 localStorage／sessionStorage 的項目列出用途與保存期間。
  - 為什麼不加認證（D18）與降低曝露的作法。
- `docs/STRUCTURE.md` 加上這個路由。
- 順帶：CHANGELOG 的 2026-11-08「代送紀錄」補上 PR #30。

### 驗證

- `npm test` 240／240（含英文翻譯完整性）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器：導覽順序與章節編號正確；375px 寬沒有水平溢出；英文版主文沒有殘留中文。

## 2026-11-08 · 代送紀錄（FE-REQ-06）

分支 `feat/fe-relay-history`（PR #30）。依據：BACKLOG FE-REQ-06；規格 v3 §13.4；`GET /user/{address}/gasless/requests`。

### 新增

- **「鏈上活動」頁的「代送紀錄」**（`activity/RelayHistory.tsx`）：免 gas 入金、跨鏈燒毀與代送出金的請求，每筆顯示類型、金額／手續費／實收、階段、交易連結（跨鏈燒毀連到來源鏈的瀏覽器）、由他人送出的標示與失敗原因；跨鏈燒毀完成後連到跨鏈入金頁看到帳。分頁每頁 10 筆。
- **階段判定**（`libs/relay-status.ts`，純函式）：Gateway 的 `CONFIRMED` 只是 1 個確認，不等於完成。未 `finalized` 為「等待最終確定」；之後入金看 `credit.ledgerApplied`、燒毀看 `burn.crossChainDepositId`、出金看 `withdrawal.status = USED`。失敗、過期、取消都標示「資金沒有變動」；不認得的狀態繼續追蹤，不當成完成。出金紀錄為 `NEEDS_REVIEW` 時提示聯絡營運者。
- 有未完成的請求時每 10 秒更新，全部完成後每 60 秒（`POLL_INTERVAL_MS.relayListActive／relayListIdle`）。
- 免 gas 入金、跨鏈免 gas 燒毀與代送出金逾時時，訊息改為指向「鏈上活動」的代送紀錄。
- `fetchUserRelayRequests`、`parseRelayRequestList`：單筆格式錯誤時整頁視為無效，不默默少一筆。

### 驗證

- 單元測試新增 5 項（`relay-status.test.mjs`）：各狀態與種類的階段、CONFIRMED 未 finalized 不算完成、終態與未知狀態、清單解析與壞資料。`npm test` 240／240、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器（假 Gateway 加上四種階段的測試資料）：四筆的階段、金額、交易連結（燒毀連到 Ethereum Sepolia 的瀏覽器）、他人送出與失敗原因皆正確；有未完成的請求時顯示「自動更新中」。
- 未驗證：真實 Gateway 的回應與實際代送。

## 2026-11-08 · 舉證雙簽（FE-REQ-03）

分支 `feat/fe-help-links`。依據：BACKLOG FE-REQ-03；規格 v3 §6.4、D14；合約 `Dispute.slashEquivocation`。

### 新增

- **「支付爭議」頁的「舉證雙簽」**（`EquivocationCard.tsx`，以 `/disputes?slash=<憑證編號>` 開啟）；憑證明細的金額衝突提示加上「舉證雙簽」連結。
- 第一步「取得並核對簽名」不送交易：以錢包簽名查詢（AuthQuery，使用者或供應商本人）取得 `GET /macaroons/{id}/evidence`，合併證據包裡被接受的回報、`reports`（含被拒絕的衝突回報）與上鏈交易中的那份（從 `Vault.postSettlement` 的 calldata 解出）。在本機以 EIP-712 還原每一份的簽署者，只採用供應商本人簽的，挑出金額最低與最高的一對；金額相同只差回報時間是合法重試，不算雙簽。
- 讀合約的 `getProvenLowerAmount`、`isEquivocationPunished`（舊版合約沒有時略過）：已罰沒過、或鏈上已記下不高於這次的較低金額時提示，後者停用送出（再舉證不會增加補償）。
- 第二步核對合約、模擬後送出 `slashEquivocation`，回報罰沒與補償金額。
- 判定邏輯在 `libs/equivocation.ts`（純函式）；合約 ABI 補上 `slashEquivocation`、兩個讀取函式與 `EquivocationSlashed` 事件。

### 驗證

- 單元測試新增 6 項（`equivocation.test.mjs`）：以 `Backend/test/fixtures/evidence-export-v1.json` 確認 UsageReport 的 EIP-712 與後端一致（證據檔的供應商簽名都還原成供應商）；以測試金鑰簽出多份回報，確認挑出最低與最高金額、重試不算雙簽、他人簽名／其他憑證／竄改的回報被排除；從 `postSettlement` 的 calldata 取出指定憑證的回報；`slashEquivocation` 參數可原樣解回。`npm test` 235／235、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器（假 Gateway）：`/disputes?slash=…` 顯示卡片；沒有連接錢包時兩個按鈕停用並提示連接錢包。
- 未驗證：錢包簽名查詢與實際舉證（需要 Privy App ID 與真實的雙簽資料）。

### 限制

- 憑證明細的「金額衝突」只在上鏈金額與 Gateway 接受的不同時出現；Gateway 只拒絕了衝突回報、尚未上鏈的情況不會標示，需要自行開啟 `/disputes?slash=<憑證編號>`。
- 取得回報需要 Gateway；Gateway 停機時無法在這裡舉證。

## 2026-11-08 · 以證據檔挑戰付款人的 Exit（FE-REQ-02）

分支 `feat/fe-help-links`。依據：BACKLOG FE-REQ-02；規格 v3 §3「Exit 與結算」；合約 `ExitManager.challenge`／`_validateChallenge`。

### 新增

- **「結算證據」頁新增「挑戰付款人的 Exit」**（`ExitChallengeCard.tsx`）：讀入與自行結算相同的證據檔，依付款人讀 `getExit`，列出有進行中 Exit 的付款人、申報額、可領取時間與可挑戰的憑證；逐筆模擬後依付款人分批送出 `challenge`，回報記錄的筆數與保留金額。正常情況由 Gateway 自動挑戰，這裡是 Gateway 失聯時的退路，與 Exit、自行結算一樣在 Gateway 停機時可用。
- **判定與合約相同**（`libs/exit-challenge.ts`，純函式）：Exit 進行中且鏈上時間早於可領取時間；結算期限（到期 + 2 小時寬限 + 2 小時自行結算）不早於可領取時間；未結算、未挑戰過、上限不為 0、同一條鏈。合約只要一筆不合格就整批 revert，所以每一筆先單獨模擬；只有合約 revert 才標為「被拒」，節點錯誤標為「結果未知」。
- 證據檔解析新增 `lock`（授權＋使用者簽名＋Gateway 圈存附署）：沒有用量回報的憑證也能拿來挑戰。
- 合約 ABI 補上 `challenge`、`isChallenged` 與 `ExitChallenged` 事件；新增六個挑戰相關 revert 的中文說明。

### 驗證

- 單元測試新增 9 項（`exit-challenge.test.mjs`，以 `Backend/test/fixtures/evidence-export-v1.json`）：期限等於可領取時間仍可挑戰、晚 1 秒的可領取時間就不行；挑戰期在 now ≥ claimableAt 時結束；uint64 上限；讀不到時為「未知」；分組去重與排序；`challenge` 參數以 ABI 編碼後可原樣解回。`npm test` 229／229、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。
- 瀏覽器（假 Gateway＋真實 Base Sepolia 合約，唯讀）：讀入證據檔後實際讀取鏈上 `getExit`，付款人沒有進行中的 Exit 時顯示「不需要挑戰」。
- 未驗證：沒有在測試網建立進行中的 Exit，挑戰交易沒有實際送出過（需要真實錢包與 Privy App ID）。

## 2026-11-08 · 主控台各頁的說明連結（FE-UX-01）

分支 `feat/fe-help-links`。依據：BACKLOG FE-UX-01（P1）：頁面上的原理說明已移到文件，在標題旁加說明圖示連到文件對應段落。

### 新增

- `PageHeader` 新增 `help` 屬性：標題旁的沙色圓形「?」圖示，連到文件段落；aria 標籤為「〈頁名〉的說明文件」。
- 各頁連到的段落：總覽 → 文件「核心概念」；支付憑證 → 協議說明「時間線」；鏈上活動 → 「帳本」；入金 → 「跨鏈入金」（下一段即 Gasless 與 Zap）；出金 → 「簽名」（WithdrawRequest／WithdrawProof）；鏈上退出 → 「Exit」；支付爭議 → 「爭議」；收益總覽、結算證據、註冊與質押、供應商目錄 → 「供應商整合」。

### 驗證

- 瀏覽器（假 Gateway）：Exit 頁的圖示連到 `/docs/whitepaper#exit`，抵達後該段落位於頂部列下方；其餘連結的段落 id 皆存在於文件頁原始碼。`npm test` 220／220（含英文翻譯完整性）、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。

## 2026-11-08 · 淺色模式說明字的對比

分支 `feat/fe-help-links`。依據：2026-11-07 深色模式檢查時發現的問題（BACKLOG 原誤編為 FE-FIX-10，與既有的「同步逾時後不會在背景繼續追蹤」重號）。

### 修正

- 淺色的說明字 `--c-text-muted` 由 `#7A6553` 調深為 `#725D4B`：表格表頭、輸入欄單位等沙色底上的小字由 4.49:1 提高到 5.1:1，奶油紙上 5.6:1。與次要字 `#6A5646` 仍可區分。

### 驗證

- 以色票計算各底色的對比（奶油紙、面板、沙色、選取底皆 ≥ 5.0:1）。`npm test` 220／220、`npx tsc --noEmit` 0 錯誤、`npm run build` 通過。

## 2026-11-07 · 深色模式（FE-UX-05）

分支 `feat/fe-dark-mode`（PR #28）。依據：BACKLOG FE-UX-05；色票見 STYLE_DESIGN §5（焙火的深色值）。

### 新增

- **切換鈕**（`ThemeToggle.tsx`）：官網與主控台的頂部列、語言切換旁邊。沒有選過時跟隨系統（`prefers-color-scheme`），系統改變時跟著變；按過之後記住選擇（`localStorage`，讀寫失敗時退回跟隨系統）。
- **不閃一下淺色**：`<head>` 的同步腳本（`libs/theme.ts` 的 `THEME_BOOT_SCRIPT`）在第一次繪製前套用記住的選擇。
- **色彩只改 `css/globals.css`**：同一組 `--c-*` 變數在 `[data-theme='dark']` 與系統深色時重新定義，元件與頁面的 class 不用改。原本寫死在 `tailwind.config.ts` 的狀態色（emerald／amber／red／sky）、`white`、預設邊框與浮層投影改為引用變數。
- 亮色塊（烘焙橘、萬壽菊、鼠尾草）上的字兩種模式都維持可可棕；色塊裡的面板（例如首頁關卡卡片的程式碼框）回到目前模式的字色。深烘焙棕塊上的奶油字改用固定的 `text-cream`（原本借用 `text-surface-subtle`，深色模式會變成深色字）。遮罩改用 `bg-scrim`。

### 修訂：文字清楚度、字體一致（同日，依使用者檢視後的回饋）

使用者回饋「深色模式文字不明顯、不夠清楚」，要求參考國際品牌的配色、對比明顯且柔和、風格統一、中英文字體一致。

- **色票改版**：參考 GitHub、Linear、Material 的深色模式，底色由深棕（`#1F140A`）改為中性偏暖的深灰（`#1C1A17`、面板 `#252320`、沙色 `#302D29`）；文字三層為 `#F4EFE6`／`#D6CFC3`／`#BAB2A4`。14 個頁面掃描後最低對比 5.3:1（側欄計畫名稱，已修正，修正後主要文字都在 6.4:1 以上），多數文字超過 7:1。
- **強調色柔化**：烘焙橘 `#EE9A58`、萬壽菊 `#E3B97C`、鼠尾草 `#B4BE9F`，上面的深字加深為 `#2A2018`（7.1～8.7:1）；深烘焙塊改為 `#3A2A20`。狀態色的淺底改為同色相的低彩度深色。
- **中英文字體一致**：標題的 Archivo 由 78% 窄體改為標準寬度。原本「AI」「USDC」等英文夾在中文標題裡明顯較窄，像兩套字體。兩種模式、中英文介面都適用。
- **停用的主要按鈕**：改為沙色底＋說明字色，不再用半透明的橘色（深色底上會變成泥棕色、字看不清）。兩種模式一致。
- 主控台側欄底部的計畫名稱拿掉 80% 透明度。


- 首頁關卡卡片的說明文字由 `text-ink/80` 改為 `text-ink`；總覽「鏈上餘額」卡的小字由 `text-ink/75` 改為 `text-ink`：在烘焙橘底上原本只有 3.0～4.4:1。
- 主控台頂部列麵包屑的「/」是裝飾，標為 `aria-hidden`。

### 驗證

- 瀏覽器（假 Gateway）：以程式逐一檢查 14 個頁面（官網、文件、主控台各頁）在深色模式下每段可見文字與實際底色的對比，全部 ≥ 4.5:1（大字 ≥ 3:1）；截圖檢查總覽與憑證明細抽屜的深淺兩種模式；切換鈕可來回切換並記住選擇；375px 寬時頂部列沒有超出畫面。
- `npm test` 220／220 通過（新增開機腳本的測試）；`npx tsc --noEmit` 0 錯誤；`npm run build` 通過。
- 修訂後重新掃描 14 個頁面（深色）全部通過；截圖檢查首頁、關卡卡片、支付憑證與明細抽屜、入金（中文與英文）；淺色模式的入金頁截圖確認停用按鈕與標題。`npm test` 220／220、`npx tsc --noEmit` 0 錯誤；修訂後 `npm run build` 通過。
- 未驗證：錢包連線後的畫面與 Privy 視窗（需要 Privy App ID；Privy 視窗的配色由 Privy 決定）；淺色模式原有的對比不足（表頭與欄位單位的次要字在沙色上 4.49:1）沒有一併處理，列在 BACKLOG。

## 2026-11-07 · 抽屜與手機選單的焦點鎖定（FE-FIX-01）

分支 `feat/fe-dark-mode`（PR #28）。依據：BACKLOG FE-FIX-01（P1）；STYLE_DESIGN §10「開啟時鎖定焦點」。

### 修正

- **共用的 `useFocusTrap`**（`libs/hooks/useFocusTrap.ts`）：開啟期間 Tab／Shift+Tab 只在容器內循環，不會移到背後的頁面。只在焦點位於容器內時接手，錢包簽名視窗等以 portal 開在頁面最外層的對話框不受影響。
- **明細抽屜**（`Drawer`）：套用焦點鎖定；原本已有的開啟時聚焦、Esc 關閉、關閉後焦點還原不變。
- **主控台手機選單**（`ConsoleShell`）：套用焦點鎖定；開啟時焦點移到選單，關閉後回到「開啟選單」按鈕（原本兩者都沒有）。
- **官網手機選單**（`Navbar`）：這是頁首下方展開的導覽、不是蓋住頁面的對話框，因此不鎖焦點；補上按 Esc 收起並回到選單按鈕。

### 驗證

- 瀏覽器（假 Gateway，375px 與桌面寬）：主控台選單連按 Tab 30 次、Shift+Tab 5 次，37 次焦點移動都在選單內；明細抽屜 Tab 40 次、Shift+Tab 8 次，49 次都在抽屜內；兩者 Esc 關閉後焦點回到原本的按鈕或列。官網選單 Esc 收起後焦點回到選單按鈕。
- `npm test` 219／219 通過；`npx tsc --noEmit` 0 錯誤；`npm run build` 通過。
- 未驗證：實際螢幕閱讀器（NVDA、VoiceOver）；Privy 簽名視窗在抽屜開啟時的互動（需要 Privy App ID）。

## 2026-11-06 · 跨鏈入金的審查修正

分支 `FP`（PR #26 合併後的 /code-review）。依據：使用者 2026-11-06 要求逐項核對並修正；手續費上限的決定見下。

### 修正

- **錢包燒毀也核對燒毀條件**：原本只有免 gas 與 Zap 核對 finality 與 Circle 費用上限，錢包燒毀直接採用 Gateway 的報價。現在三種方式都經過 `burnTermsProblems`：finality 依你選的方式送出，費用上限超過燒毀金額的 0.25% 就不能送出，畫面列出原因。
- **免 gas 代送追蹤到 finality**（規格 §13.4）：代送有 1 個確認就交給跨鏈入金頁，但請求編號保留到 `finalized`。在那之前若被重組、Gateway 以同一份授權重送，改把新的交易雜湊交給跨鏈入金頁；重送失敗時提示資金沒有變動。原本確認後就清掉編號，重組後無法接續。共用邏輯在 `libs/relay.ts` 的 `watchRelayFinality`（有單元測試）。
- **登記失敗不再顯示為完成**：免 gas 與 Zap 多一步「向 Gateway 登記入金」。登記失敗時這一步顯示錯誤，並指向下方的重試與自行入帳；輸入在燒毀上鏈後就清空，避免再入金一次。
- **舊報價不會覆蓋新條件**：Zap 取得報價期間改了入帳方式、代幣、數量或滑價，晚回來的回應直接丟掉（同鏈 Zap 共用同一段程式，也一併修正）。
- **表單卸載時解除「處理中」**：免 gas 或 Zap 處理途中表單被卸載時，付款方式與入帳方式不會一直鎖住；免 gas 的請求編號仍在，表單再次出現時接續追蹤。
- **付款方式按鈕與表單的判斷一致**：`/meta` 明確啟用（`=== true`）才可選；重新整理後自動切到免 gas 也只在已啟用時發生。
- **錢包燒毀改用共用的 `waitForBurn`**；免 gas 與 Zap 送出前彼此獨立的鏈上讀取改為同時進行。
- **後端**：跨鏈 Zap 標準模式的 `maxFee` 原本寫死為 0，改與 `/crosschain/quote` 相同，依 Circle 回報的費率計算（目前標準模式的費率為 0，結果不變）。

### 決定

- 燒毀時 Circle 費用上限由燒毀金額的 1% 調低為 0.25%（commit `62d6352`）。
- 免 gas 的代送手續費先不設上限（使用者在簽名前看得到金額）。

### 驗證

- `npm test` 219／219 通過（新增 `pollRelay` 中止、`watchRelayFinality` 的重組與失敗情境）；`npx tsc --noEmit` 0 錯誤；`npm run build` 通過。
- 後端：`x04-zap` 整合測試 9／9 通過；`npm test`（ABI、OpenAPI、單元 188 項）通過。
- 本機跨鏈環境（`DEV_STACK_CROSSCHAIN=1` 的 dev-stack，沒有錢包）：跨鏈入金頁的錢包燒毀，Solver 墊付與快速轉帳的報價都通過核對（快速轉帳的費用上限為燒毀金額的 0.01%），沒有錯誤；這個環境沒有部署周邊合約，免 gas 與其他代幣顯示「此部署未啟用」且不可選；主控台沒有錯誤。
- 未驗證：沒有用錢包實際送出；免 gas 與跨鏈 Zap 的流程沒有在瀏覽器跑過；重組只以替身資料驗證，沒有在真實鏈上發生過。

---

## 2026-11-06 · 跨鏈的免 gas 與 Zap（FE-REQ-04）

分支 `feat/crosschain-gasless-zap`。依據：使用者 2026-11-05 要求；規格 v3 §13.2、§14。

### 新增

- **跨鏈入金頁加上「付款方式」**：錢包燒毀（原有）、免 gas、其他代幣。三種都是同一筆 CCTP 入金，共用進度、入金紀錄與自行入帳的退路。沒有新增頁面。
- **免 gas**（`CrossChainGaslessForm.tsx`）：在來源鏈簽 USDC 的 `ReceiveWithAuthorization`，由代送者經 SourceRouter 燒毀（`POST /gasless/burn`）。簽名前核對 Router 釘選值與鏈上設定、Solver、`DOMAIN_SEPARATOR`，以及本機算的 nonce 與 Router 的 `burnNonce` 相同。
- **其他代幣**（`CrossChainZapForm.tsx`）：一筆交易 `zapAndBurn`，由使用者的錢包送出。報價核對與同鏈 Zap 相同，另核對燒毀條件。
- **燒毀條件**（`libs/crosschain/source-router.ts`）：finality 依使用者選的方式決定，不採信 Gateway；Circle 費用上限不得超過燒毀金額的 0.25%（PR #26 合併時為 1%，合併後依使用者決定調低；Gateway 依 Circle 費率算出的上限約 0.01%）。
- **重新整理後接續**：代送請求編號存入 sessionStorage，頁面自動切回免 gas 繼續追蹤，避免使用者以為沒送出而再簽一次（兩份授權都會生效）。
- **釘選新增 `sourceQuoter`**：來源鏈的 QuoterV2，跨鏈 Zap 在瀏覽器獨立估價用。沒有時正式建置停用跨鏈 Zap。**部署環境要加上這個值**，範例見 `config/env.example`。

### 重構

- 同鏈與跨鏈 Zap 共用表單狀態與欄位（`ZapFields.tsx`）；獨立估價移到 `libs/zap-validate.ts` 的 `independentZapCheck`。同鏈 Zap 的行為不變。

### 順帶修正

- 跨鏈入金頁的格線沒有上限，英文按鈕會把手機版撐出畫面。

### 驗證

- `npx tsc --noEmit`：0 錯誤；`npm test`：216／216 通過（新增 `libs/__tests__/source-router.test.mjs`）；`npm run build` 通過。
- 交叉核對：nonce 與 `zapAndBurn` 的 calldata 與 ethers 編出的相同；手寫 ABI 與合約產生的 ABI 一致。
- 真實 Ethereum Sepolia（唯讀，沒有送交易）：本機算的 nonce 與已部署 SourceRouter 的 `burnNonce` 相同（標準與快速兩種）；Router 的 USDC、TokenMessenger、目標 domain、Solver 都符合設定；USDC 的 `DOMAIN_SEPARATOR` 可由 `USDC`／`2` 重建，版本錯誤時不符；來源鏈 QuoterV2 能回傳報價。
- 假 Gateway＋假錢包（臨時檢查頁，已刪除；來源鏈的唯讀查詢走真實節點）：
  - 免 gas：成功（在來源鏈簽名、內容與送件正確、接到進度）；domain 錯誤、假 Solver、假 Router、費用超過上限（當時為 1%）、finality 被換，都在簽名前擋下（簽名 0 次）；代送失敗可重試；重新整理後自動接續且沒有再簽名。
  - Zap：成功（calldata 解碼正確）；最少收到被改成 1、Gateway 試算與鏈上估價不符、費用異常、finality 被換、假 Router 都擋下（沒有送交易）；revert 時清掉暫存雜湊、可重新報價；改入帳方式時舊報價失效。
  - 回歸：錢包燒毀、同鏈 Zap、同鏈免 gas 都正常；部署沒有啟用時選項停用。英文模式沒有殘留中文；375 與 800 寬沒有內容超出畫面。
- 未驗證：**沒有用真實錢包與真實 Gateway 實際跑過這兩種入金**；Gateway 的 `/gasless/burn` 與來源鏈 `/zap/quote` 只對照過規格與後端程式。正式建置（沒有釘選 `sourceQuoter`）的停用畫面只看過程式邏輯。真實錢包要切到來源鏈才能簽名，切鏈的提示依各錢包而定。

---

## 2026-11-05 · 字體與樣式一致化、小項修正

分支 `feat/provider-self-settle`。

- 樣式（STYLE_DESIGN §6、§7）：文件表頭改像素字；標題字重統一（頁面與區段 800、卡片 700）；金額（`tabular-nums`）一律 Space Mono；分隔改 2px 點線；提示區塊去外框；寫死的顏色改色票（`on-dark`、`ember-deep`）。
- 跨鏈入金頁改用與其他入金方式相同的標題、標籤與按鈕；移除舊類別與舊色彩別名（FE-FIX-08）。
- 免 gas 入金簽名前核對 USDC 的 `DOMAIN_SEPARATOR`（A-L14）；爭議找不到時顯示「找不到這筆爭議」（A-L18 的前端部分）。
- 網站更新紀錄、協議說明與 `DESIGN.md` 更新。
- 中文標題字重：Noto Sans TC 補載 800，中文不再被取成 900，和英文的 800 相同。
- 跨鏈入金的進度改用共用的步驟節點與連接線，金額與時間改 Space Mono。
- 修正手機版文件頁的版面：文件目錄把格線撐到比畫面還寬，文章右側被切掉又不能捲動。全站的 `overflow-x: clip` 會藏住這類溢出，所以量測時要比對每個元素的右緣，只看 `scrollWidth` 量不到。
- 手機版文件目錄會把目前的章節捲到中央，不再被切到一半；只動目錄列的橫向位置，頁面不跟著捲（375 寬實測 `/docs`、`/docs/api`、`/docs/changelog`）。
- 已驗證（假 Gateway、假錢包）：英文模式下，22 個畫面在 375 寬、各 8 個畫面在 1280 與 800 寬，比對元素右緣都沒有超出畫面；中文模式下，20 個頁面在 1280 寬比對了字體、標題字重與 `scrollWidth`，15 個頁面在 375 寬比對了元素右緣。標題字重與各角色字體符合規範。免 gas 的 domain 核對：版本正確時簽名 1 次並走完流程，版本錯誤時停在「核對合約」、簽名 0 次。爭議找不到時顯示「找不到這筆爭議」（假 Gateway 回 40401）。跨鏈入金的表單與進度畫面已檢視。USDC 的 `DOMAIN_SEPARATOR` 比對另用 Base Sepolia 的真實值核對過。
- 未驗證：以上都不是真實 Gateway 與真實錢包的流程；真實跨鏈入金與免 gas 入金沒有實際跑過。

---

## 2026-11-05 · 供應商以證據檔自行結算（FE-REQ-01）

依據：使用者 2026-11-05 要求；規格 v3 §3、§11，AGENTS「停掉 Gateway 後仍須可獨立提交」。規則與 `Backend/sdk/provider/settle.js` 相同。分支 `feat/provider-self-settle`。

### 新增

- **「結算證據」頁加上「以證據檔自行結算」**（`js/components/provider-dashboard/SelfSettleCard.tsx`、`libs/self-settle.ts`）：
  - 讀入證據檔（檔案只在瀏覽器讀取，不上傳），接受與 SDK 相同的五種形狀。
  - 逐張顯示狀態：可送出（階段一／階段二）、等待階段二、已結算、已過期限、用量為 0、沒有回報、內容有誤、讀不到鏈上狀態。
  - 送出前核對合約，以送交易的節點重新判定階段，並逐筆模擬。會被拒的不送；節點出錯時標示結果未知，不說成會被拒。
  - 依 calldata 大小與 gas 分批，期限早的先送；讀回收據的事件，被拒的憑證顯示原因，可以再送。
  - 交易結果不明時可重新檢查；鏈上以憑證編號去重，重送不會重複扣款。
- **Gateway 停機時可用**：`self-settle` 列入離線功能，合約位址用建置時釘選的值；證據檔的鏈或 Vault 不同時不送出。沒有釘選又連不上 Gateway 時，提示改用 `Backend/scripts/provider-settle.js`。

### 限制

- 交易的加價與重送由使用者的錢包處理，不走 §17 的自動重送規則（§17 適用於無人值守的送出者）。
- 不能處理沒有已簽名用量回報的憑證（要簽 UsageReport，請用 `provider-settle.js --from-payment`）。
- 模擬只能知道會不會被拒，無法得知原因；上鏈後被拒才有原因代碼。

### 驗證

- `npx tsc --noEmit`：0 錯誤；`npm test`：204／204 通過（新增 `libs/__tests__/self-settle.test.mjs`）；`npm run build`：成功。
- 測試涵蓋：與 SDK（ethers）編出的 calldata 相同、ABI 與 `abis.generated.json` 相同、拒絕代碼與 `Vault.sol` 相同、時間邊界與合約相同、共用 fixture 的解析。
- 真實 Base Sepolia：目前部署的 Vault 有 `postSettlement`、`isSettled`、`SETTLEMENT_GRACE`、`SELF_SETTLE_WINDOW`；以 fixture 編出的 calldata 做 `eth_call`，合約能解開並回傳 0 筆成功、1 筆略過（簽名本來就無效）。
- 假錢包（臨時檢查頁，已刪除）：成功、部分被拒、取消、revert、模擬不過、不同 Vault、壞檔案、標示不完整、Gateway 停機、150 張分成 94＋56 兩筆交易；中英文都檢視過。
- 未驗證：**還沒有真正結算成功過一筆**。需要有效的三方簽名與真實錢包；假錢包的收據與事件是模擬的。

---

## 2026-11-05 · 修正網站文案：測試網版本、測試數、管理者權限與外部依賴

依據：審查報告（`origin/claude/lucid-thompson-gnaym6` 的 `REVIEW_DOCS_X402_2026-11.md`）A-H1、A-M1、A-L4、A-L5、A-L10、A-L11，逐項對照合約、鏈上 bytecode 與 CI 紀錄後修改。分支 `fix/site-copy`，已由 PR #24 合併。

### 修改

- **測試網版本**（首頁、安全與審查、關於本計畫）：註明目前部署的合約早於 2026-10-27 的修正。Exit 釋放挑戰、雙簽補償與代送同意防重放不在鏈上 bytecode 中；「已在測試網驗證」標明是舊版合約。
- **測試數**：295／119 改為 317／175，來源是 `TODO.md` 記錄的 CI（`f70e489`，2026-11-02），之後合約與後端測試沒有變動；4 項略過的是 `RoutersFork.t.sol` 的 fork 測試。
- **管理者權限**（協議說明、安全與審查）：`pause()` 不影響結算與 Exit，但管理者可透過升級或改派角色阻斷；裁決沒有截止時間（`resolveDispute` 無期限檢查）。
- **無須許可**（首頁、關於本計畫）：補上簽發憑證仍需 Gateway 附署；跨鏈墊付走白名單 Solver。
- **外部依賴**（首頁、安全與審查）：補上 Privy 嵌入式錢包與公開 RPC。
- **時間軸圖**：階段一改為從簽發開始（`Vault.sol` 的 `phaseOne` 條件只有上限）。

### 未處理

- 合約重新部署：之後要再改這些說明。
- 程式行為：Gasless 未核對 USDC domain 的 name／version（A-L14）、爭議找不到時顯示憑證的訊息（A-L18）、爭議上限未扣已補償額（A-L8，需後端）。

---

## 2026-11-04 · 語言切換（繁體中文／English）、主控台版面與像素頭像

依據：使用者 2026-11-03～11-04 的要求（主控台各頁依設計稿調整、供應商圖示、頂部列排列、完成所有頁面的語言切換）。分支 `feat/style-v2-roast`，已由 PR #23 合併。

### 合併 main

- 併入 `main` 到 `bc4107d` 的 59 個 commit（釘選部署位址與離線退路、證據整批匯出、Zap 報價獨立核對、Exit 釋放挑戰等）。資金與邏輯以 `main` 為準，樣式與語言切換套用在其上。
- `main` 新增的文字補上英文（`lang/en.ts` 新增約 210 句），新介面的外框改為目前的樣式。
- Zap 送出按鈕沿用 `main` 的停用條件（報價核對未通過、與釘選值不符時不能送出）。
- `appConfig` 改為依語言產生，設定問題的說明文字才會跟著語言。

### 修正

- **Gateway 停機時爭議頁的鏈上查詢面板用不了，且會持續對 Gateway 發請求**（`libs/query-policy.ts` 的 `META_QUERY_POLICY`）：面板掛載時建立新的 `/meta` 查詢，查詢處於出錯且沒有資料的狀態時，預設會在掛載時重新請求，狀態跳回載入中，面板被卸載後再次掛載。實測 25 秒 207 次請求，面板沒有顯示過；修正後同情境 2 次，面板穩定顯示。恢復連線靠輪詢、視窗取得焦點與重試按鈕。這段程式來自 `main`，與語言切換無關。

### 新增

- **語言切換**（STYLE_DESIGN §9、§10）：
  - 所有頁面的頂部列都有語言切換：官網在主導覽「產品／供應商／文件」右邊，主控台在錢包右邊；手機只顯示「文A＋中／EN」。
  - 做法（`libs/i18n.ts`）：程式裡的文字仍寫中文，以 `t('中文')` 包住；英文在 `lang/en.ts`（以中文原文為鍵），查不到時顯示中文。寫在模組最上層的文案物件以 `lazy()` 包住，讀取時才依語言產生。
  - 句子裡有變數時整句翻譯：夾連結或粗體的句子用 `tn()`，同一句中文在不同位置要不同英文時用 `tc()`（例如導覽的 Providers）。
  - 切換時 `LangBoundary` 重新掛載介面；查詢快取與錢包連線保留，填到一半的表單與開著的抽屜會重設。
  - 選擇存在 localStorage（`settle402:lang`），同步更新 `<html lang>` 與分頁標題。
  - 第一次繪製一律是繁體中文，掛載後才換成記住的語言，避免 hydration 不一致。選英文的使用者，頁面在語言換好前先隱藏（`<head>` 的同步腳本），不會閃中文；腳本載入失敗時 2.5 秒後照常顯示。
  - 相對時間依語言格式化（「2 小時前」／「2 hours ago」）；計畫全名中英文都顯示，主行跟著目前語言。
  - 金額、地址、區塊號、合約函式與錯誤名稱不翻譯。
  - Gateway 錯誤依錯誤碼與 HTTP 狀態顯示前端自己的文字，不顯示伺服器回傳的 `message`，所以兩種語言都有對應訊息。錢包或 RPC 函式庫回傳的未分類錯誤，顯示函式庫原文（通常是英文）。
  - 英文介面的計分板與抽屜標題不重複像素代碼（中文為「WITHDRAWABLE · 可提領」，英文只有 WITHDRAWABLE）。
- **供應商頭像**（`ui/AddressAvatar.tsx`）：依地址雜湊（FNV-1a）產生 5×5、左右對稱的 8-bit 像素圖，配色取自焙火色票。同一地址每次都一樣，不代表供應商身分已驗證。

### 修改

- **主控台各頁版面**（依設計稿）：
  - 總覽與供應商總覽的指標改為四格計分板（`Stat` 的 `tone`、`code`）。
  - 用量條改為 10 格能量條。
  - 憑證明細抽屜改為深色標題列，內容是票券（缺口、虛線框、狀態章）；時間線節點改方塊。
  - 近期活動改為收據流水；進度步驟改為關卡地圖；頁面標題加大。
- **註冊資料頁**：已註冊且沒有進行中的操作時，不再顯示「註冊」流程的進度步驟（這些步驟對已註冊的供應商沒有意義）。
- **限流訊息**：入金、出金等流程被限流時，原本寫「將自動重試」，但流程不會自動重送；改為請使用者自己再試一次。查詢仍維持自動重試的訊息。
- **頂部列**：寬螢幕維持一列；1100px 以下（平板）分兩列，網路狀態、主控台、錢包換到第二列靠右，語言切換留在導覽同一列。
- 官網頁面（首頁、主控台入口、文件各頁、登入）改為 client component 才能隨語言重繪；`app/` 由伺服器元件包一層，路由維持靜態預先產生。
- 頁尾改為 client component。

### 驗證

- `npx tsc --noEmit`：0 錯誤；`npm test`：192／192 通過（合併 `main` 後；新增 `libs/__tests__/i18n.test.mjs`）；`npm run build`：成功，21 個路由全部為靜態頁面。
- `i18n.test.mjs` 涵蓋：
  - 程式裡每個 `t()`／`tc()`／`tn()` 都有英文且參數一致，英文字典沒有中文或全形標點。
  - 每個 Gateway 錯誤碼、HTTP 狀態與連線錯誤，以及取消簽名、每個合約自訂錯誤的英文訊息。
  - 相對時間與載入腳本。
- 英文字典逐條通讀一次，修正語序、單複數與大小寫；拼接句改為整句翻譯。這是開發者校對，不是母語者或協議專家的審閱。
- 以假 Gateway 在本機切換到英文，逐頁檢查畫面上剩下的中文：
  - 檢查範圍：首頁、入口、供應商、文件 6 頁、登入；主控台的總覽、支付憑證（含明細抽屜）、活動、入金（4 種方式）、出金、Exit、爭議（含明細），以及供應商總覽、證據、設定。
  - 只剩刻意保留的「文A」圖示與計畫中文全名（副行）。
  - 另外檢視的狀態：
    - 已註冊供應商的註冊資料頁（使用中、解質押冷卻中、冷卻已結束）：鏈上狀態是在瀏覽器攔截 RPC 回應模擬的，不是真實合約。
    - 解質押冷卻的提示、網址地址無效。
    - Gateway 回傳 40048、50302 與 `/meta` 回傳 500 時的錯誤畫面。
  - 切回繁中後抽查整句改寫的句子與計分板，文字正確。
- 連接錢包後的畫面與流程錯誤：沒有 Privy App ID，用臨時檢查頁（已刪除）把假錢包傳給真實元件，英文檢視：
  - 錢包選單、錯誤網路、切換網路的等待／取消／不支援／失敗、合約錢包、已登入但無錢包、登入失敗。
  - 流程：出金（取消簽名、40043、40047、429）、錢包入金（取消、交易 revert）、Exit（取消）、證據匯出（取消）、註冊表單驗證。
  - 這些都不是真實錢包與真實交易；餘額是模擬的，合約核對走真實的 Base Sepolia RPC。
- 合併 `main` 後，以假 Gateway 加釘選部署位址檢視英文：總覽、入金、出金、Exit、爭議、供應商、證據、文件，以及 Gateway 回 503 時的 Exit、爭議、出金、跨鏈入金與供應商頁，畫面上沒有殘留中文。
- 合併 `main` 後重跑假錢包流程（臨時檢查頁，已刪除；假錢包、模擬餘額，合約核對與 QuoterV2 走真實的 Base Sepolia RPC）：
  - 出金：取消簽名、40043、40047、429、自行送出成功、代送失敗、代送確認後等節點同步、未送出憑證的卡片與接續。
  - 入金：錢包入金（取消、revert、成功、合約錢包被擋）、Gasless（取消、代送失敗、成功）、Zap 報價與獨立估價（估價不符時送出按鈕停用）。
  - Exit：發起（取消、成功）；證據匯出：取消、完整 3 頁、第 2 頁失敗後下載部分；註冊：表單驗證、取消；開爭議：取消；Gateway 停機時的爭議查詢與恢復。
  - 錢包狀態：錯誤網路、切換失敗、合約錢包、型別未確認、未連接、登入失敗。繁中抽查出金與入金。
  - 沒有跑到：Zap 通過核對後的送出、Exit 領取與釋放挑戰（目前測試網合約沒有這些函式，只有單元測試）、提交證據與 autoResolve、跨鏈入金流程。
- 重新載入（正式版建置＋假 Gateway，英文）：首頁、文件、入口、供應商、總覽、入金 6 頁，抽樣都沒有出現可見的中文，本機約 0.1～0.3 秒顯示。繁中與第一次造訪不會隱藏頁面。
- 375px 寬度下，上述頁面都沒有橫向捲動（文件目錄本來就是可橫向滑動的一列）；768、900、1100、1440px 的英文頂部列排列正確。
- 未驗證：
  - 英文文案未經母語者或熟悉協議的人審閱。
  - Privy 的登入視窗、真實錢包簽名與交易成功的完整流程（包含成功時的動畫）：本機沒有 Privy App ID。
  - 真實 Gateway 上的畫面：以上都用假 Gateway。

---

## 2026-11-03 · 視覺風格 v2.2「街機帳本 × 焙火」、主控台入口與互動元件

依據：使用者 2026-10-26～11-03 在 Claude Design 畫布「Settle402 復古街機帳本設計稿」逐項確認的設計（風格規格見 [STYLE_DESIGN.md](STYLE_DESIGN.md)）。分支 `feat/style-v2-roast`，已由 PR #23 合併。

### 修改

- **色票與字體**（`css/globals.css`、`tailwind.config.ts`）：
  - 色票換成「焙火」：奶油紙 `#FAF3E1`、可可棕字 `#46362A`、深烘焙棕 `#4E220F`、烘焙橘 `#FA8112`、萬壽菊、鼠尾草、焦糖網點。
  - 頁面裡直接寫的 emerald／amber／red／sky 狀態色，由 Tailwind 設定統一換成暖色版本（對比 ≥ 4.5:1），各頁不必逐一修改。
  - 標題 Archivo（寬度 78%）、數字 Space Mono、小標 Silkscreen；內文 IBM Plex Sans 的拉丁字母以 `size-adjust: 110%` 放大，中文不變。
- **元件**：
  - 卡片不畫外框與投影（20px 圓角色塊）。
  - 按鈕改 4px 像素切角，滑過時逐格填色（主要＝萬壽菊、次要＝鼠尾草），字色不變。
  - 標籤膠囊形；輸入欄沙色底＋3px 底線；表頭像素字、選中列左側橘色條。
  - 選項（出金方式、爭議原因、證據篩選、入金方式）選中時改為淺橘色塊，不再用深色外框。
- **頂部列**：官網與主控台的頂部列捲動後變成浮動圓角列（`libs/hooks/useStuck.ts`）；導覽文字滑過時翻滾；文件頁的頂部列底部有閱讀進度條。
- **主控台側欄**：目前項目改為橘色色塊；收合時寬度平順過渡；手機抽屜改由左側滑入（`animate-drawer-left`）。入口頁選了「供應商」時，供應商選單排在最前面。
- **錢包按鈕**改為次要按鈕，不再和「進入主控台」並排兩顆主要按鈕。
- **首頁**：
  - 主視覺改為左右兩欄：大標「為 AI 代理設計的／USDC 微支付」，右側是會動的「憑證機」（`js/components/home/CredentialMachine.tsx`，標明「示意」，不讀取資料）。
  - 數據改為深色計分板；運作方式改為捲動時疊起的四張關卡卡片；設計原則改為深色區塊；「目前狀態與限制」加收據鋸齒邊。
- **文件區**：左側目錄加章節編號與 ◀ 游標；頁首加「CHAPTER 0n」；表格去外框、虛線分隔；程式碼區塊改為深色終端機（複製時像素迸發）；上一篇／下一篇改為「◀ PREV」「NEXT ▶」色塊；時間軸、端點清單、更新紀錄時間線改用新色票。
- **供應商頁**：清單去外框、選中列左側橘色條；質押改為深色計分板。

### 新增

- **主控台入口 `/console`**（`index_html/console-entry/page.tsx`、`lang/entry.ts`、`libs/role.ts`）：
  - 選身分（使用者／供應商；營運管理標示未開放）→ 連接錢包（按鈕展開成「錢包登入／Email 登入」）→ 進入對應的主控台首頁。
  - 身分只是排序與入口偏好，存在 localStorage；頁面寫明資料權限由錢包簽名決定，不是權限控管。
  - 官網所有「進入主控台」改連到 `/console`。
- **互動元件**（`js/components/ui/Motion.tsx`、`js/components/tx/TxActionButton.tsx`）：
  - 交易進行中，送出按鈕變成 10 格像素進度條並顯示目前步驟。
  - 入金完成播放投幣翻轉，出金完成播放像素迸發（出金、錢包入金、免 gas 入金、Zap）。
  - 所有動畫在「減少動態」時停用。
- `docs/STYLE_DESIGN.md`：視覺風格規格（色票、字體、形狀、動態、元件、復古點綴、版面、提示稿）。

### 驗證

- `npx tsc --noEmit`：0 錯誤；`npm test`：117／117 通過；`npm run build`：成功（新增 `/console`，為動態頁面）。
- 以假 Gateway 在本機檢視首頁、入口頁（選身分、展開連接選項、身分記憶）、總覽、出金、支付憑證、文件、供應商。
- 未驗證：
  - 錢包簽名流程，以及交易中的進度條、投幣、迸發動畫：本機沒有 Privy App ID，無法送出真實交易。
  - 動畫實際播放的效果：預覽視窗在背景時不播放動畫，只確認了樣式有套用。

---

## 2026-10-29 · 第三輪審查 T-7、T-8、T-10：Exit 頁的鏈上狀態在同一個區塊讀取（已由 PR #22 合併）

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

## 2026-10-29 · 第二輪審查後修正 S-8：Exit 頁讀取被挑戰的項目（已由 PR #22 合併）

- 所有合併呼叫與逐筆補讀都以同一個 blockNumber 讀取（ExitView 傳入讀取時的區塊），不會混到不同區塊的狀態。
- 某一批合併呼叫失敗時只把那一批改成逐筆讀取，其他批次的結果保留；逐筆讀取時每個項目的兩個呼叫並行，同時處理 10 個項目（與改用 Multicall3 之前相同）。
- 鏈上是否有 Multicall3 依 chainId 快取，重新整理時不再多一次 `getCode`。
- 測試：`libs/__tests__/exit-read.test.mjs` 新增四項（同一個 blockNumber、只重讀失敗的批次、逐筆並行、依 chainId 快取），修正前皆失敗。

---

## 2026-10-29 · 審查後修正 R-9：Exit 頁合併讀取被挑戰的項目（已由 PR #22 合併）

- Exit 頁原本對每個被挑戰的項目各呼叫一次 `ExitManager.getChallengeInfo` 與 `Vault.isSettled`，項目多時會被公開 RPC 限流。
  改由 `libs/exit-read.ts` 的 `readChallengeItems`：鏈上有 Multicall3（標準位址 `0xcA11…CA11`）時每 100 個項目合併成一次 `eth_call`；
  沒有 Multicall3（例如本機 anvil）或合併呼叫失敗時逐筆讀取，同時最多 4 個呼叫。畫面與領取流程不變。
- 測試：`libs/__tests__/exit-read.test.mjs`（450 個項目以 5 次合併呼叫讀完；沒有 Multicall3 或合併失敗時逐筆讀取且同時不超過 4 個）。
- 未驗證：Base Sepolia 上實際的 Multicall3 呼叫（沒有真實錢包與公開 RPC 的實測）。

---

## 2026-10-27 · 錯誤修正：釘選部署位址、離線退路、證據匯出、Zap 報價核對（已由 PR #22 合併）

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
