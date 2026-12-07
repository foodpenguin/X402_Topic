# Settle402 前端

Settle402 是給 AI Agent 與 API 服務的 USDC 微支付協議；本目錄是它的 Web 介面。前端不持有任何金鑰：所有簽名由使用者的錢包產生，所有資金效果都來自鏈上交易或 Gateway 的結算。

相關文件：

- 整體概覽與各層入口：[根目錄 README](../README.md)
- Gateway 與後端：[Backend/README.md](../Backend/README.md)、API 契約 [Gateway_interface.yaml](../Backend/docs/Gateway_interface.yaml)
- 協議規則（時間窗、簽名、帳本、Exit、爭議、跨鏈入金、Gasless、Zap）：[Protocol_Spec_v3.md](../Backend/docs/Protocol_Spec_v3.md)
- 合約：[foundry/README.md](../foundry/README.md)
- 代管的代理服務（Claude 代理與待簽付款頁的後端）：[Backend/agent-service/README.md](../Backend/agent-service/README.md)

本文件以程式碼為準；與程式不一致時以程式為準。

## 1. 架構概要

Next.js 14（App Router）單一應用，以兩個 route group 把官網與主控台分開：

| Route group | 版面 | 內容 |
|---|---|---|
| `app/(site)/` | 頂部導覽列與頁尾（`PageShell`） | 官網：首頁、登入、供應商目錄、主控台入口、文件區 |
| `app/(console)/` | 左側固定導覽，手機為抽屜（`ConsoleShell`） | 主控台：帳戶、資金、供應商功能與 Claude 代理 |

`app/` 只負責路由；頁面實作在 `index_html/`。`app/` 內的每個 `page.tsx` 與 `layout.tsx` 都只是轉出 `index_html/` 對應的檔案；其中是 client component 的官網頁面（首頁、登入、主控台入口、文件區）由一層伺服器元件包住，讓路由能靜態預先產生。

主要相依（版本以 `package.json` 為準）：

| 套件 | 用途 |
|---|---|
| `next` 14、`react` 18 | 框架 |
| `@privy-io/react-auth` | 登入：外部錢包與 Email（嵌入式錢包） |
| `viem` | 鏈上讀寫、EIP-712 簽名、ABI 編解碼 |
| `@tanstack/react-query` | Gateway 與鏈上資料的查詢與快取 |
| `tailwindcss`、`@tailwindcss/forms` | 樣式 |
| `lucide-react` | 圖示 |

TypeScript 為 `strict`；路徑別名 `@/*` 指向 `frontend/` 根目錄。`next build` 不執行 ESLint，也不忽略型別錯誤。

## 2. 路由

### 2.1 官網 `(site)`

| 路徑 | 頁面（`index_html/`） | 用途 |
|---|---|---|
| `/` | `home/page.tsx` | 產品說明、運作方式、設計原則與現況 |
| `/login` | `login/page.tsx` | 以錢包或 Email 登入；登入後導向 `/dashboard` |
| `/providers` | `providers/page.tsx` | 已質押註冊的供應商目錄與詳情，`?p=<地址>` 指定供應商。顯示供應商簽名的商家資料（名稱、說明、參考單價、官網），沒有資料的標示「資料未填」並以端點主機名或位址當標題；搜尋框 debounce 後以 Gateway 的 `q` 依商家名稱搜尋（最多 60 字），貼上完整地址則改為地址比對。順序沿用 Gateway（有商家資料者在前）。商家資料是不可信的文字：只當純文字顯示，過長的說明收合，官網只有通過 https 驗證才做成連結（`target="_blank" rel="noopener noreferrer nofollow"`） |
| `/console` | `console-entry/page.tsx` | 主控台入口：選使用者或供應商身分（只是偏好，不是權限；第三張營運卡片是停用的）。錢包已連線且選過身分時直接導向該身分的首頁（使用者 `/dashboard`；供應商依 Gateway 鏡像，已註冊 `/provider-dashboard`，否則 `/provider-dashboard/settings`；查詢失敗時不猜，停在選身分頁），頁首的「主控台」連結也指向同一處；`?switch=1`（側欄的「切換身分」）不自動導向 |
| `/docs` | `docs/page.tsx` | 文件區總覽 |
| `/docs/overview` | `docs/overview/page.tsx` | 認識 Settle402：一次付款怎麼完成、錢放在哪裡、費用與名詞 |
| `/docs/guide` | `docs/guide/page.tsx` | 使用者教學：登入、入金、接上 Claude、核准與自主付款、付款憑證、出金、爭議、Exit（主控台各頁的說明圖示連到這裡的段落） |
| `/docs/provider` | `docs/provider/page.tsx` | 成為供應商：準備、註冊與質押、接上付款中介層、收款與風險 |
| `/docs/about` | `docs/about/page.tsx` | 關於本計畫 |
| `/docs/risks` | `docs/risks/page.tsx` | 測試與已知風險：目前狀態、管理者權限、使用者與供應商的風險、Gateway 停擺時、外部依賴、測試 |
| `/docs/privacy` | `docs/privacy/page.tsx` | 隱私說明（公開端點、需簽名的資料、瀏覽器儲存） |

文件區是給一般讀者的簡介與教學，不放協議規格與 API 細節。內容寫在頁面裡的靜態文案（共用版面 `js/components/docs/DocsLayout.tsx`，站內搜尋 `DocsSearch.tsx` 與 `libs/docs-search.ts`；目錄 `NAV` 與搜尋的 `PAGES` 要保持同一個順序）。

`next.config.mjs` 的永久轉址：`/about` → `/docs/about`、`/blog` → `/docs`；文件區改版時移除的舊頁 `/docs/whitepaper` → `/docs/overview`、`/docs/audit` → `/docs/risks`、`/docs/api` 與 `/docs/changelog` → `/docs`。

### 2.2 主控台 `(console)`

| 路徑 | 頁面（`index_html/`） | 主要元件（`js/components/`） | 用途 |
|---|---|---|---|
| `/dashboard` | `dashboard/page.tsx` | `dashboard/DashboardView` | 餘額、常用操作、最近的憑證與鏈上活動 |
| `/credentials` | `credentials/page.tsx` | `credentials/CredentialsView`、`CredentialAgentSection`、`OtherRequests` | 支付憑證清單與明細；`?role=provider` 切換為「我收到的」。代理服務有啟用時另有「其他付款請求」分頁（`?role=exact` 與 `?role=other` 都開啟它；逐頁列出代理服務中已結束、沒有 Gateway 憑證的請求：exact 付款，以及沒有綁定憑證的 settle402，也就是被拒絕、過期或簽發前失敗的；每列顯示類型、狀態、收款方或供應商、金額（settle402 是單次價格）、時間，exact 另顯示交易雜湊，點選連到 `/approvals?id=`）；憑證明細依憑證 ID 向代理服務查詢，若由 Claude 的付款請求產生，連到該請求並可下載證據。兩者需登入代理服務，沒登入時只說明並提供登入入口 |
| `/activity` | `activity/page.tsx` | `activity/ActivityView`、`RelayHistory` | Indexer 鏡像的入金、結算、出金、Exit 事件；代送請求進度 |
| `/deposit` | `deposit/page.tsx` | `deposit/DepositView` | 入金，`?method=` 選方式（見下） |
| `/withdraw` | `withdraw/page.tsx` | `withdraw/WithdrawView` | 出金：簽署請求、取得 Gateway 的出金憑證、自行送出或由 Gateway 代送 |
| `/exit` | `exit/page.tsx` | `exit/ExitView` | 鏈上退出：發起、等待視窗、領取、取消；狀態直接讀鏈 |
| `/disputes` | `disputes/page.tsx` | `disputes/DisputesView`、`EquivocationCard` | 支付爭議的開啟、舉證、觸發結案；供應商雙簽舉證 |
| `/provider-dashboard` | `provider-dashboard/page.tsx` | `provider-dashboard/ProviderDashboardView` | 供應商收益與可提領額、收到的憑證 |
| `/provider-dashboard/evidence` | `provider-dashboard/evidence/page.tsx` | `provider-dashboard/EvidenceExportView`、`SelfSettleCard`、`ExitChallengeCard` | 把結算證據整批下載成本機檔案（離線退路用）；以證據檔自行結算、挑戰 Exit |
| `/provider-dashboard/integration` | `provider-dashboard/integration/page.tsx` | `provider-dashboard/IntegrationGuideView`、`SdkDownloadCard` | 已註冊供應商的整合教學與付款中介層下載（簽名確認身分後才下載） |
| `/provider-dashboard/settings` | `provider-dashboard/settings/page.tsx` | `provider-dashboard/ProviderSettingsView`、`ProviderProfileCard`、`ProviderProfileForm` | 供應商註冊、質押、更新、解質押（直接讀寫 Registry），以及商家資料（見下） |
| `/agent` | `agent/page.tsx` | `agent/AgentServiceView` 與同目錄各卡片 | Claude 代理設定：登入代理服務、連接器網址（附說明：連上之後 Claude 可透過 MCP 唯讀查詢白名單與暱稱、自主付款限額與委託狀態、待簽請求的狀態、這個錢包最近 50 筆的請求與憑證歷史、錢包 USDC 與 Vault 可用餘額，不能修改）、白名單、支出委託、已連線客戶端、推播 |
| `/agent/authorize` | `agent/authorize/page.tsx` | `agent/AuthorizeView` | 代理服務的 OAuth 同意頁（由 `/oauth/authorize` 轉址而來，`?request=`） |
| `/approvals` | `approvals/page.tsx` | `approvals/ApprovalsView` 與同目錄元件 | 待簽付款：清單只列進行中的請求（一次 100 件，還有更多時按「載入更多」），以自己的錢包簽署 Claude 提出的付款請求；`?id=` 指定單筆，任何狀態都能開（已結束的：有憑證的在該憑證的明細，沒有憑證的在 `/credentials` 的「其他付款請求」） |

供應商商家資料（`/provider-dashboard/settings`；規格 §6.5，Gateway 的 `GET`／`POST /providers/{address}/profile`）：

- 內容只存在 Gateway，由供應商以 EIP-712 簽名（`ProviderProfile`，domain A）；鏈上只有端點、公鑰與質押。欄位規則與後端 `Backend/sdk/common/providerProfile.js` 相同，送出前先修剪前後空白（後端不修剪，不合規就拒絕），錯誤顯示在欄位旁。參考單價以 USDC 小數輸入，轉成最小單位，只供參考，實際收費以供應商的 402 回應為準。
- **新註冊**：商家資料必填，與端點、公鑰、質押一起填。流程是「核對（含向 Gateway 查現行商家資料版本）→ 先請錢包簽商家資料（版本為現行加 1，沒有資料為 1；解質押後重新註冊時 Gateway 仍保留舊資料，所以不一定是 1）→ 授權質押 → 送出註冊交易 → 交易確認後把簽好的資料 POST 給 Gateway → 等 Indexer 同步」；Gateway 會讀鏈確認已註冊，POST 不必等 Indexer。查詢版本失敗（網路、5xx、回應格式不符）時停在核對步驟並顯示可重試的錯誤，不猜版本，這時還沒送出任何交易。簽好的資料立刻存在本機（`localStorage`，鍵 `settle402:provider-profile-draft:{chainId}:{位址}`，7 天過期，不能用時退回記憶體）。
- **POST 失敗**（網路、逾時、429、5xx、503、Gateway 尚未看到註冊）：質押已鎖定，所以註冊流程不算失敗，只把「送出商家資料」那一步標為失敗；「商家資料」卡片出現「重新送出」，原樣再送同一份簽好的資料，不重簽也不重送交易。重新整理或關閉分頁後仍在。重送得到 409 時，先確認 Gateway 現行的是不是同一份（比對版本、`issuedAt` 與所有欄位內容，不比對簽名字串：Gateway 存的是正規化後的簽名，錢包回傳的可能是 v = 0/1 或 64 bytes 的 EIP-2098；前一次其實已被接受就當成功）。
- **409（版本不對）**：依回應的 `expected` 提示，捨棄作廢的草稿、把內容放回表單，使用者確認後重新簽名；簽名前一律直接問 Gateway 現行版本（不用畫面上的快取），版本為現行加 1。簽名無效、`issuedAt` 太晚、400 內容不合規（帶 `path`、`reason`）同樣要求修改後重簽。
- **已註冊**：顯示 `GET /providers/{address}/profile` 的現行資料（不依賴 Indexer 鏡像，剛註冊也查得到；React Query 鍵 `merchantProfile`，屬於帳戶範圍，送出成功與重新整理時失效），可「編輯」；回應 `profile: null` 才是沒有資料，直接顯示填寫表單，版本 1。讀取失敗時顯示錯誤與重試，不當成沒有資料。供應商的質押、狀態等其他資料仍讀 `GET /providers/{address}`。
- 簽名經過 `guardTypedData` 白名單，簽完先在本機還原簽署者確認是目前錢包才保存與送出。

入金的四種方式（`deposit/DepositView`，缺省為 `wallet`）：

| `?method=` | 元件 | 內容 |
|---|---|---|
| `wallet` | `WalletDeposit` | 同鏈 `Vault.deposit`，使用者自付 gas |
| `gasless` | `GaslessDeposit` | USDC EIP-3009 簽名授權，由 Gateway 代送 |
| `crosschain` | `CrossChainDeposit`（含 `CrossChainGaslessForm`、`CrossChainZapForm`） | 來源鏈經 Circle CCTP V2 入金，可錢包燒毀、免 gas 或以其他代幣換成 USDC |
| `zap` | `ZapDeposit`、`ZapFields` | 其他代幣經 Uniswap v3 換成 USDC 後同鏈入金 |

各方式是否可用取決於 Gateway `GET /meta` 回報的 `features`；不可用時分頁標示「未啟用」。

多數主控台頁面支援 `?address=<地址>` 唯讀檢視：換頁時導覽列會保留該參數，唯讀檢視下所有寫入操作停用（`libs/hooks/useViewedAccount.ts`、`js/components/tx/ActionGate.tsx`）。

### 2.3 其他入口

| 檔案 | 說明 |
|---|---|
| `app/layout.tsx` → `index_html/layout.tsx` | 根版面：metadata、語言與主題的開機腳本、`AppProviders` |
| `app/manifest.ts` | PWA manifest（`/manifest.webmanifest`），`start_url` 為 `/dashboard` |
| `public/sw.js` | 只處理 Web Push 的 service worker，不快取任何頁面或 API；通知點擊導向 `/approvals` |

## 3. 目錄結構

```
frontend/
  app/                路由入口（只轉出 index_html）
  index_html/         各路由的頁面與三個版面（layout、site-layout、console-layout）
  js/components/      React 元件，依功能分資料夾
  libs/               與畫面無關的邏輯、Gateway client、鏈上互動、hooks
  libs/__tests__/     單元測試與一支需真實 Gateway 的整合檢查
  lang/               文案與英文翻譯
  css/globals.css     全站樣式與設計 token
  config/             env.example（完整環境變數範本）
  public/             靜態資源：brand/logo.svg、PWA 圖示、favicon、sw.js
```

### 3.1 `libs/`

| 位置 | 內容 |
|---|---|
| `config.ts` | 讀取並驗證 `NEXT_PUBLIC_*`；缺值或格式錯誤回傳 `issues`，不拋例外 |
| `environment.ts`、`hooks/useEnvironment.ts` | 把前端設定與 `GET /meta` 收斂成單一環境狀態；`featureAccess` 決定某功能此刻能否使用 |
| `chains.ts` | 已知鏈、explorer、跨鏈入金來源鏈、Circle CCTP 各鏈釘選值 |
| `api/` | Gateway HTTP client：`client.ts`（逾時、錯誤包裝）、`endpoints.ts`（讀取端點）、`funds.ts`（出金、Exit、爭議、證據、Gasless、Zap）、`crosschain.ts`、`credential-issue.ts`、`mandates.ts`、`types.ts`、`validate.ts`（回應執行期檢查）、`errors.ts`（錯誤碼對應訊息） |
| `contracts.ts` | 合約 ABI（只含用到的函式）與自訂錯誤；依據 `foundry/src` 與 `Backend/src/chain/abis.generated.json` |
| `onchain.ts` | 送交易前的鏈上核對、公開 RPC 讀取（`readClient`）、錯誤訊息轉換 |
| `protocol.ts` | EIP-712 型別資料、Gasless nonce、爭議保證金、Exit 時程；欄位順序須與 `foundry/src/lib/X402Types.sol`、`Backend/src/core/eip712.js` 一致 |
| `typed-data-guard.ts`、`agent-typed-data.ts` | 每次 `signTypedData` 前的白名單檢查，不通過就不呼叫錢包 |
| `mandate*.ts`、`agent-*.ts`、`push*.ts` | 支出委託、待簽付款、代理服務連線（SIWE 登入）、白名單、證據保存、Web Push |
| `crosschain/` | 跨鏈入金純函式、Circle 證明查詢（Gateway 停機的退路）、SourceRouter 核對、鏈上核對 |
| `self-settle.ts`、`exit-challenge.ts`、`exit-read.ts`、`equivocation.ts`、`evidence-export.ts` | 離線退路：自行結算、挑戰 Exit、同區塊讀取 Exit 狀態、雙簽舉證、證據整批匯出 |
| `relay.ts`、`relay-status.ts`、`pending-store.ts`、`pending-withdraw.ts`、`resume.ts` | 代送請求輪詢與階段說明、進行中入金與未送出出金憑證的本機紀錄、重新進入頁面時接續進度 |
| `query-keys.ts`、`query-policy.ts` | React Query 快取鍵與輪詢、重試、429 退避規則 |
| `hooks/` | `useActiveWallet`、`useViewedAccount`、`useConsole`、`useGatewayQueries`、`useChainRead`、`useTxFlow`、`useAuthQuery`（簽名查詢）、`useCrossChain`、`useMandates`、`useAgent*` 等 |
| `format.ts`、`credentials.ts`、`data-view.ts` | 金額（BigInt）、地址、時間格式；憑證狀態呈現；查詢狀態收斂 |
| `i18n.ts`、`theme.ts`、`role.ts`、`browser-storage.ts` | 語言、主題、入口身分偏好（`hooks/useConsoleRole.ts` 讀取）與 localStorage 封裝 |
| `withdraw-limit.ts`、`zap-validate.ts` | 出金金額上限（帳本可用與鏈上可用）的計算；Zap 報價的本地核對（逐欄位核對、以釘選的 QuoterV2 獨立估價） |
| `console-nav.ts`、`provider-identity.ts`、`hooks/useProviderIdentity.ts`、`hooks/useConsoleHome.ts` | 主控台入口的首頁決定與側欄群組規則；以 Gateway 的 `GET /providers/{address}` 判斷目前位址是不是供應商（不讀鏈），結果依 chainId 與位址存在 sessionStorage（供應商 10 分鐘、非供應商 1 分鐘；查詢失敗不快取）。側欄的「供應商」群組只給供應商：非供應商與確定沒有錢包（未登入、無法登入）時只剩「成為供應商」，判斷中或查詢失敗時不顯示。這只決定導覽，供應商頁面仍可用網址進入 |
| `approval-count.ts`、`hooks/useApprovalCount.ts` | 側欄「待簽付款」旁的進行中件數：只在已登入代理服務時顯示，資料來自 `/approvals` 既有的 15 秒更新，其他頁面只在換頁且件數超過一分鐘沒更新時補取一次，不新增輪詢；一次取 100 件，伺服器還有下一頁時件數只是下限，徽章顯示「100+」（`hooks/useOpenApprovals.ts` 是待簽清單的分頁載入） |
| `provider-profile.ts`、`provider-profile-submit.ts`、`provider-display.ts`、`hooks/useProviderProfileFlow.ts`、`api/provider-profile.ts` | 供應商商家資料：欄位驗證與 EIP-712 typed data（與 `Backend/sdk/common/providerProfile.js` 逐位元組相同，向量 `Backend/test/fixtures/provider-profile-vectors.json`）、簽好的草稿保存與重新送出的規則、送出結果分類（retry／version／resign／invalid）、目錄的標題與收合規則、現行資料的讀取（GET）與送出（POST）端點 |
| `credential-requests.ts`、`hooks/useCredentialAgent.ts` | 支付憑證頁與代理服務的對應：以請求的 `macaroonId` 找出憑證對應的付款請求、篩出已結束、沒有 Gateway 憑證的請求（exact，與沒有綁定憑證的 settle402） |

金額慣例：USDC 最小單位（6 位小數）的十進位字串，計算一律用 BigInt；`null` 代表未知，不顯示為 0。

### 3.2 `js/components/`

| 位置 | 內容 |
|---|---|
| 根目錄 | `AppProviders`（React Query、Privy、語言）、`Navbar`、`Footer`、`PageShell`、`PageHeader`、`WalletControl`、`NetworkStatus`、`LanguageSwitcher`、`ThemeToggle`、`LocaleProvider` |
| `console/ConsoleShell` | 主控台外層：側欄（供應商群組依是否為供應商顯示、待簽付款件數徽章、切換身分連結）、抽屜、全域工具 |
| `tx/` | 資金操作共用元件：`FlowSteps`、`TxActionButton`、`AmountField`、`ActionGate` |
| `status/` | 環境、同步、錢包、查詢狀態提示：`EnvironmentNotice`、`SyncStatus`、`WalletNotice`、`CardStatus`、`Notice` |
| `ui/` | 基礎元件：`primitives`（`StatusBadge`、`Stat`、`Usdc`、`AddressText`、`TxHashLink`、`Pagination` 等）、`Drawer`、`ConfirmDialog`、`AddressAvatar`、`Motion`、`download.ts` |
| `brand/` | `BrandIcon`（載入 `public/brand/logo.svg`）、`BrandMark`（圖示加產品名稱） |
| `account/` | `AccountBar`：各主控台頁上方的帳戶列，顯示正在檢視的地址（錢包或唯讀），可切換為唯讀檢視其他地址 |
| 其餘資料夾 | 對應 2.1、2.2 節的各頁（`home/`、`login/`、`providers/`、`docs/`、`dashboard/`、`credentials/`、`deposit/`、`withdraw/`、`exit/`、`disputes/`、`provider-dashboard/`、`agent/`、`approvals/` 等） |

### 3.3 `lang/` 與多語系

介面語言為繁體中文與 English（`libs/i18n.ts`）。

- 程式內文字一律以中文寫，並用 `t('中文', ...參數)` 包住；參數以 `{0}`、`{1}` 代入，句子裡有變數時整句交給 `t()`。
- 句子中夾元件（連結、粗體）用 `tn()`；同一句中文在不同位置需要不同英文用 `tc('情境', '中文')`。
- 英文版在 `lang/en.ts`，以中文原文為鍵（`tc` 為 `情境|中文`）。查不到翻譯時顯示中文原文。
- 模組最上層的文案物件用 `lazy()` 包住，讀取時才依目前語言產生；`lang/zh-TW.ts`（站名、導覽、頁尾連結）、`lang/app.ts`（錢包、環境、同步狀態文案）、`lang/home.ts`、`lang/entry.ts` 都是這個形式。
- 語言記在 `localStorage`（`settle402:lang`）；`<head>` 的開機腳本讓記住英文的使用者在 hydration 前先隱藏頁面，避免閃現中文。
- 金額、地址、區塊號、合約函式與錯誤名稱不翻譯。

翻譯測試要求（`libs/__tests__/i18n.test.mjs`）：

- 程式中每一個字面的 `t()`、`tc()`、`tn()` 鍵，在 `lang/en.ts` 都必須有英文，且 `{n}` 佔位符與中文一致。
- `en.ts` 的值不可含中文字元或全形標點。
- `libs/api/errors.ts` 的每個 Gateway 錯誤碼與 `libs/onchain.ts` 的每個合約自訂錯誤，英文介面都要有英文訊息。

因此新增或修改任何 `t()` 文字時，要同步在 `lang/en.ts` 補上或更新對應條目。

### 3.4 品牌資源

| 檔案 | 用途 |
|---|---|
| `public/brand/logo.svg` | 品牌圖示：介面內由 `BrandIcon` 載入，也是瀏覽器分頁的 SVG favicon |
| `public/favicon.ico` | Safari 與舊版瀏覽器的 favicon |
| `public/apple-touch-icon.png` | iOS 加入主畫面（180x180） |
| `public/icon-192.png`、`icon-512.png`、`icon-maskable-512.png` | PWA manifest 圖示 |

## 4. 設定

### 4.1 環境變數

只讀取下列五個公開變數（`libs/config.ts`），會被打包進瀏覽器程式，不可放任何秘密（私鑰、API secret、Privy App Secret）。完整說明與欄位來源見 [`config/env.example`](config/env.example)；本機複製為 `.env.local` 後填值（`.env.example` 只是指向該檔的簡短版本）。

| 變數 | 必要性 | 說明 |
|---|---|---|
| `NEXT_PUBLIC_API_BASE_URL` | 正式建置必填 | Gateway 位址，須含 `/v1`。開發模式未設定時用 `http://localhost:3001/v1`；正式建置未設定會顯示設定錯誤。不可含帳號密碼、查詢字串或錨點 |
| `NEXT_PUBLIC_CHAIN_ID` | 選填 | 前端預期的鏈（十進位）。預設 `84532`（Base Sepolia）；本機 anvil 驗收用 `31337`。啟動時與 `/meta` 的 `chainId` 比對，不一致就暫停顯示業務資料 |
| `NEXT_PUBLIC_PRIVY_APP_ID` | 選填 | Privy App ID（公開識別碼）。未設定時登入停用，公開資料（供應商目錄）仍可瀏覽 |
| `NEXT_PUBLIC_DEPLOYMENT` | 選填，正式建置建議設定 | 建置時釘選的合約位址（單行 JSON），見 4.3 |
| `NEXT_PUBLIC_AGENT_SERVICE_URL` | 選填 | 代理服務的 origin（只接受 https，localhost 可用 http；不含路徑）。未設定時 `/agent` 顯示「未啟用」 |

Next.js 只會在建置時替換 `process.env.NEXT_PUBLIC_*` 的靜態屬性存取，所以變更環境變數後必須重新建置。`libs/config.ts` 的 `appConfig` 是唯一讀取點，新增變數時需逐一寫出完整名稱。

設定有問題時不拋例外，而是產生 `issues`（`error` 會阻擋業務資料與請求，`warning` 只提示），畫面顯示明確原因。

### 4.2 Privy 與錢包

`js/components/AppProviders.tsx` 設定 Privy：

- 登入方式為 `wallet` 與 `email`，兩者都必須在 Privy 後台啟用，並把前端網址加入允許來源（Allowed origins／domains）。
- Email 使用者由 Privy 建立嵌入式錢包（EOA）；Coinbase Wallet 限定 `eoaOnly`。協議目前只支援 EOA。
- 預設鏈為預期鏈，`supportedChains` 另含跨鏈入金的來源鏈（只用於在來源鏈送燒毀交易）。
- 沒有 App ID 時不掛載 `PrivyProvider`，錢包狀態為「未啟用」。

「登入」在本系統只代表取得一個可簽名的錢包地址：Gateway 沒有 session，不讀取 Privy token。`libs/wallet-select.ts` 決定目前使用哪一個錢包（Privy 會自動重連先前連過的注入式錢包，不一定是這次登入的那個）。Email 嵌入式錢包核准待簽付款時要求已註冊 MFA（`approvals/EmbeddedMfaPanel`）；支出委託需要外部錢包簽署。

### 4.3 鏈與合約位址

- **預設來源**：合約位址（Vault、ExitManager、Registry、Dispute 等）由 Gateway 的 `GET /v1/meta` 提供，此時畫面會揭露「合約位址信任 Gateway」。
- **釘選**：設定 `NEXT_PUBLIC_DEPLOYMENT` 後，`/meta` 回報的位址必須與釘選值完全一致，否則狀態為 `deployment-mismatch`，所有需要 Gateway 的寫入停用。欄位為 `chainId`、`vault`、`exitManager`、`registry`、`dispute`，以及選填的 `depositRouter`、`quoter`、`weth`、跨鏈的 `solver`、`sources[]`（每條含 `chainId`、`domain`、`tokenMessenger`，選填 `router`、`quoter`）、`irisUrl`。值取自 `foundry/deployments/`，合約重新部署後必須一併更新。跨鏈來源鏈的舊格式（單一的 `sourceChainId`、`sourceDomain` 等欄位）仍可讀，與 `sources` 同時出現時視為格式錯誤。
- **Gateway 停機時的退路**：有釘選時，Exit、續送已保存的出金憑證、自行結算與爭議的鏈上操作改用釘選位址與公開 RPC 繼續運作（`libs/environment.ts` 的 `OFFLINE_FEATURES`）；其餘需要 Gateway 的功能顯示停機。沒有釘選時，取不到 `/meta` 就整體不可用。
- **Zap**：以釘選的 QuoterV2 在瀏覽器獨立估價；正式建置沒有釘選 `quoter` 時停用 Zap（同鏈與跨鏈各自判斷）。
- **鏈對照表**：`libs/chains.ts` 內建 Base Sepolia、Base、Anvil、Ethereum Sepolia、Arbitrum Sepolia 與本機測試用來源鏈。預期鏈為 Base Sepolia 時，跨鏈入金來源鏈為 Ethereum Sepolia 與 Arbitrum Sepolia；Circle CCTP 的 TokenMessenger 與 USDC 位址在 `chains.ts` 釘選，不單憑 Gateway 回應。頁尾的 `supportedChains`（`lang/zh-TW.ts`）目前只列 Base Sepolia 與 Ethereum Sepolia，沒有 Arbitrum Sepolia；它只是頁尾的顯示文字，不影響上面的設定。
- **送交易前核對**：`libs/onchain.ts` 在 approve 或送交易前，於鏈上核對各合約彼此一致（Vault 的 USDC、各合約指向的 Vault 等）。
- **RPC**：鏈上讀取使用 viem 內建鏈定義的公開 RPC（`http()` 預設），沒有另外的 RPC 環境變數。

## 5. 樣式

- 全站樣式在 `css/globals.css`，由 `index_html/layout.tsx` 引入；Tailwind 設定在 `tailwind.config.ts`。
- **色彩只定義在 `globals.css` 的 CSS 變數**：`:root` 內 `--c-*` 為 RGB 三元組（例如 `--c-brand: 250 129 18`），`tailwind.config.ts` 以 `rgb(var(--c-*) / <alpha-value>)` 引用。元件與頁面使用 `bg-brand`、`text-ink`、`border-line` 等 token，不寫死色碼。
- 換整體色彩只需改 `:root` 的 `--c-*`，並同步改 `:root[data-theme='dark']` 與 `@media (prefers-color-scheme: dark)` 內的深色版本（兩處需保持一致）。狀態色（`emerald`、`amber`、`red`、`sky`，各 50 到 900）也是變數，頁面裡的這幾個 Tailwind 色名會映射到它們。
- `--c-brand` 同時出現在 `app/manifest.ts` 的 `theme_color` 與 `index_html/layout.tsx` 的 `viewport.themeColor`，換品牌色時一併修改。
- 元件類別（`.btn-primary`、`.card`、`.badge-*`、`.data-table`、`.input`、`.page` 等）定義在 `globals.css` 的 `@layer components`。
- 深色模式：`<html data-theme="dark">`，或沒有選過時跟隨系統。選擇記在 `localStorage`（`settle402:theme`），`<head>` 的開機腳本（`libs/theme.ts`）在第一次繪製前套用。
- 字型由 `globals.css` 開頭的 `@import` 從 Google Fonts 載入（Archivo、IBM Plex Sans、Silkscreen、Space Mono、Noto Sans TC），離線或被封鎖時退回系統字型。

## 6. 狀態語意

資金操作與資料顯示刻意把下列狀態分開，不互相代替。

**操作流程**（`libs/hooks/useTxFlow.ts`、`js/components/tx/FlowSteps.tsx`）

- 每一步各自為 `pending`、`active`、`done`、`failed`、`skipped`。「錢包已簽名」「交易已確認」「Gateway 帳本已同步」是不同的步驟。
- 交易確認以收據為準（`waitForSuccess`，revert 會拋錯）；帳本同步以 `/meta.indexer.appliedBlock` 追上該區塊為準（`waitForIndexer`）。同步逾時不算失敗：交易已生效，只是 Gateway 尚未反映，該步標為等待中，畫面之後自動更新。
- 同一時間只執行一個流程；錢包操作前確認已連線、非唯讀檢視、為 EOA，並在正確的鏈上。
- 免 gas 與代送請求（`libs/relay-status.ts`）的 `QUEUED → SENT → CONFIRMED` 只描述代送交易；`CONFIRMED` 不代表帳本已更新。`FAILED`、`EXPIRED`、`CANCELLED` 表示授權沒有被使用。輪詢逾時不是失敗，需另在鏈上確認。

**資料同步**（`js/components/status/SyncStatus.tsx`）

- 顯示 Indexer 已套用區塊（`appliedBlock`，不是已掃描區塊）、`safe` 區塊、Gateway 回報時間與畫面取得時間，四者來源不同。
- 只有 Gateway 回報 `synced` 才顯示「已同步」；`lagging`、`degraded`、`unknown` 都提示數值可能過期或不完整。曾取得 `/meta` 但最近一次更新失敗時標示為過期（`metaStale`）。

**環境狀態**（`libs/environment.ts`）：`config-error`、`loading`、`unavailable`、`chain-mismatch`、`invalid-meta`、`deployment-mismatch`、`offline`、`ready`。只有 `ready` 才送出業務資料查詢；有釘選時，Gateway 不可用或不可信的狀態下，鏈上退路功能仍可用。

**查詢狀態**（`libs/data-view.ts`）：`idle`、`loading`、`ready`（含 `stale`）、`error`。只有 `ready` 才顯示數字；`null`（未知）與合法的 0 分開顯示。鏈上讀取失敗顯示「無法讀取鏈上狀態」，不顯示 0。

**快取隔離**（`libs/query-keys.ts`）：業務資料的快取鍵含 chainId 與 Vault 位址，帳戶資料另含帳戶地址，合約重新部署或切換帳戶後不會讀到舊資料。

**本機儲存**：只存偏好與進行中紀錄。`localStorage`：`settle402:lang`、`theme`、`role`、`sidebar-collapsed`、`withdraw-proof:*`（尚未送出的出金憑證）、`evidence-last-export`、`agent-device-id`、`agent-approval-auto-logout`，以及 `libs/pending-store.ts` 的進行中入金（鍵為 `x402:crosschain-pending:*`、`x402:crosschain-relay:*`、`x402:gasless-deposit-relay:*`，7 天後過期）；`settle402:provider-profile-draft:*`（已簽名、尚未送到 Gateway 的商家資料，7 天後過期）；`sessionStorage`：`x402:preferred-wallet-source`（導覽列選的錢包來源）、`settle402:provider-identity:*`（是否為供應商的判斷結果）；IndexedDB：`settle402-agent-evidence`（待簽付款的證據，不可用時退回記憶體）。代理服務的 Bearer 權杖只放記憶體。

## 7. 開發、測試、建置

需求：建置需要 Node 18.17 以上（`engines`）；單元測試使用 `node --experimental-strip-types`，需要 Node 22.6 以上（CI 使用 Node 22）。

```bash
cd frontend
npm ci                  # 依 package-lock.json 安裝
cp config/env.example .env.local   # 填入 NEXT_PUBLIC_* 後啟動
npm run dev             # http://localhost:3000
npm test                # libs/__tests__/*.test.mjs（node:test，不需要網路與 Gateway）
npm run build           # next build（含型別檢查）
npm start               # 啟動建置結果
```

| 指令 | 說明 |
|---|---|
| `npm test` | 以 `node --test` 直接載入 `.ts` 原始碼（`libs/__tests__/register.mjs` 註冊解析 hook）。涵蓋金額與格式、設定解析、環境狀態、EIP-712 摘要（與後端 ethers 實作交叉核對）、跨鏈與 Zap 核對、離線退路、i18n、代理與支出委託等純邏輯 |
| `npm run test:gateway` | 對真實 Gateway 的整合檢查（`gateway.integration.mjs`），不屬於 `npm test`。需先啟動本機環境：`cd Backend && npm run test:env:up && node test/integration/dev-stack.js`；跨鏈檢查需以 `DEV_STACK_CROSSCHAIN=1` 啟動 dev-stack |
| `npm run build` | 正式建置；`NODE_ENV=production` 下未設定 `NEXT_PUBLIC_API_BASE_URL` 會顯示設定錯誤，未釘選 Zap 的 `quoter` 會停用 Zap |

單元測試不涵蓋 Privy 登入、真實錢包簽名與瀏覽器畫面；這些需要以實際環境手動驗證。`npm run lint` 在目前專案沒有 ESLint 設定與相依，不可直接使用。

本機搭配 Gateway 開發時，`NEXT_PUBLIC_API_BASE_URL` 指向本機 Gateway（預設 `http://localhost:3001/v1`），`NEXT_PUBLIC_CHAIN_ID` 與 Gateway 的鏈一致；Gateway 與測試環境的啟動方式見 [Backend/README.md](../Backend/README.md)。

## 8. 部署（Vercel）

`vercel.json` 指定 `framework: nextjs`、`installCommand: npm install`、`buildCommand: npm run build`。

1. 在 Vercel 匯入 GitHub repo，**Root Directory 設為含 `package.json` 的 `frontend`**（若 repo 外面多一層，填含該層的路徑）。
2. 在專案的 Environment Variables 設定第 4.1 節的變數；`NEXT_PUBLIC_*` 在建置時內嵌，修改後需重新部署。至少設定 `NEXT_PUBLIC_API_BASE_URL`；要登入則設定 `NEXT_PUBLIC_PRIVY_APP_ID`；正式環境建議設定 `NEXT_PUBLIC_DEPLOYMENT`。
3. 在 Privy 後台把部署網址（含自訂網域）加入允許來源，並啟用 Wallet 與 Email 登入。
4. 若使用 Claude 代理：設定 `NEXT_PUBLIC_AGENT_SERVICE_URL`，並讓代理服務的 `CONSOLE_ORIGIN` 等於本站 origin、`CONSOLE_AUTHORIZE_URL` 為本站的 `/agent/authorize`（見 [agent-service README](../Backend/agent-service/README.md)）。
5. 推送到連結的分支後 Vercel 自動建置與部署。

靜態檔放在 `public/` 下，網址即其相對路徑；Vercel 在 Linux 上建置，不要依賴 Windows 捷徑或 junction。

## 9. 常見問題

| 現象 | 處理 |
|---|---|
| Vercel 找不到 `package.json`、404 或樣式全壞 | Root Directory 不是 `frontend`，改為含 `package.json` 的那一層 |
| 畫面顯示設定錯誤、請求都沒送出 | `NEXT_PUBLIC_API_BASE_URL` 未設定（正式建置）或格式不對（須為 http(s) 網址、無帳號密碼、查詢字串與錨點）；網址沒有以 `/v1` 結尾只是警告，但請求多半會 404。改完需重新建置 |
| 畫面顯示鏈不一致，業務資料暫停 | `NEXT_PUBLIC_CHAIN_ID` 與 Gateway `/meta` 的 `chainId` 不同；本機 anvil 要設 `31337` |
| 畫面顯示「部署不符」，寫入操作停用 | `/meta` 的合約位址與 `NEXT_PUBLIC_DEPLOYMENT` 不同；合約重新部署後須更新釘選值，格式見 `config/env.example` |
| 登入按鈕停用 | 未設定 `NEXT_PUBLIC_PRIVY_APP_ID`，或值含空白 |
| Privy 彈窗無法登入 | 該網址未加入 Privy 後台的允許來源，或 Wallet／Email 登入方式未啟用 |
| 登入後仍顯示「沒有已連線的錢包」或網路不符 | 錢包不在預期鏈；用導覽列的切換網路，或在錢包內手動切換 |
| Zap 不可用 | 正式建置沒有釘選 `quoter`，或 Gateway 未啟用 Zap（`/meta` 的 `features`） |
| `/agent` 顯示「未啟用」 | 未設定 `NEXT_PUBLIC_AGENT_SERVICE_URL`，或格式不合（非 https、含路徑） |
| `npm test` 報不認得 `--experimental-strip-types` | Node 版本低於 22.6 |
| `npm run build` 失敗 | 在 `frontend/` 本機執行 `npm ci && npm run build` 看型別或編譯錯誤 |
