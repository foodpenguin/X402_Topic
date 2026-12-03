# Frontend 目錄結構

## 根目錄（工具鏈必要檔案）

以下檔案必須留在 `frontend/` 根目錄，供 npm / Next.js / TypeScript 讀取：

| 檔案 | 說明 |
|------|------|
| `package.json` | 依賴與腳本 |
| `package-lock.json` | 鎖定版本 |
| `tsconfig.json` | TypeScript 設定 |
| `next.config.mjs` | 轉發至 `config/next.config.mjs` |
| `postcss.config.js` | 轉發至 `plugins/postcss.config.js` |
| `tailwind.config.ts` | 設計 token（色彩引用 `css/globals.css` 的 CSS 變數） |
| `.gitignore` | Git 忽略規則 |
| `.env.example` | 環境變數範本（複製為 `.env.local`） |

## 兩種版面（2026-10-14 起）

| 版面 | 路由群組 | 外層 | 頁面 |
|---|---|---|---|
| 官網（N02 頂部導覽） | `app/(site)/` | `index_html/site-layout.tsx` → `PageShell`（Navbar＋Footer） | `/`、`/console`（主控台入口）、`/providers`、`/docs/*`（含關於本計畫、更新紀錄）、`/login` |
| 主控台（N01 左側導覽，手機為 N07 抽屜） | `app/(console)/` | `index_html/console-layout.tsx` → `js/components/console/ConsoleShell.tsx` | 帳戶、資金與供應商功能 |

路由群組的括號不會出現在網址上；兩組各自有 `layout.tsx`，換頁時外層不會重新掛載。

## 完整目錄樹

```
frontend/
├── app/                          # Next.js 路由（re-export index_html）
│   ├── layout.tsx                # 根版面（字型、AppProviders）
│   ├── (site)/                   # 官網：layout.tsx、page.tsx、console（主控台入口）、providers、docs（含 docs/about、docs/changelog）、login；
│   │                             #       舊網址 /about、/blog 沒有目錄，由 next.config.mjs 的 redirects 轉到 /docs/about、/docs/changelog
│   └── (console)/                # 主控台：layout.tsx、dashboard、credentials、activity、deposit、withdraw、
│                                 #         exit、disputes、agent（＋ authorize）、approvals、provider-dashboard（＋ evidence、settings）
├── index_html/                   # 頁面實作（依路由分資料夾）；site-layout.tsx、console-layout.tsx
├── css/                          # 全域樣式、CSS 變數（色票）、元件類別（見 docs/DESIGN.md）
├── js/components/
│   ├── brand/                    # BrandIcon（官方圖示 SVG）、BrandMark
│   ├── console/                  # ConsoleShell（側欄、頂列、手機抽屜）
│   ├── Navbar, Footer, PageShell, PageHeader, NetworkStatus, WalletControl
│   ├── LocaleProvider, LanguageSwitcher  # 介面語言狀態與切換（libs/i18n.ts）
│   ├── ui/                       # download（存檔）、StatusBadge、Stat、Pagination、AddressText、Usdc、Drawer、AddressAvatar、Motion（像素迸發、投幣、進度條）…
│   ├── tx/                       # FlowSteps（步驟進度）、ActionGate（能否簽名）、AmountField、TxActionButton（送出按鈕與完成動畫）
│   ├── home/                     # CredentialMachine（首頁示意的憑證機）
│   ├── account/                  # 帳戶列（錢包／唯讀檢視）
│   ├── dashboard/                # 總覽、餘額、鏈上活動時間軸
│   ├── credentials/              # 憑證資料表、明細抽屜、憑證頁
│   ├── activity/                 # 鏈上活動頁
│   ├── deposit/                  # 入金分頁：錢包、Gasless、跨鏈、Zap
│   ├── withdraw/、exit/、disputes/
│   ├── agent/                    # Claude 代理頁：登入代理服務、OAuth 同意頁、客戶端清單、白名單、支出委託（自主付款額度）、連接器網址、推播通知
│   ├── approvals/                # 待簽付款：清單、單筆處理（鎖定、核對、簽名、交付、輪詢）、Email 錢包的二次確認條件
│   ├── provider-dashboard/       # 收益總覽、註冊與質押、結算證據
│   ├── providers/                # 供應商目錄（主從詳情）
│   ├── docs/、login/、status/
├── lang/                         # 文案（zh-TW.ts：品牌、計畫名稱、導覽；app.ts；home.ts；entry.ts：主控台入口；en.ts：英文翻譯，以中文原文為鍵）
├── libs/
│   ├── i18n.ts                   # t()、tc()、tn()、lazy()、目前語言（繁體中文／English）
│   ├── api/                      # client、errors、types、validate、endpoints、funds（資金與爭議端點）、crosschain
│   ├── hooks/                    # 查詢 hooks、useTxFlow（交易流程）、useAuthQuery、useChainRead、useConsole…
│   ├── protocol.ts               # EIP-712 型別資料、Gasless nonce、爭議保證金、Exit 時程（純函式）
│   ├── contracts.ts              # 合約 ABI（只含用到的函式）與自訂錯誤
│   ├── config.ts                 # 公開環境變數（含 NEXT_PUBLIC_DEPLOYMENT 釘選部署位址）
│   ├── environment.ts            # 環境狀態（ready／部署不符／Gateway 停機…）與各功能能否使用（純函式）
│   ├── onchain.ts                # 送出前的鏈上核對、錯誤訊息
│   ├── pending-withdraw.ts       # 未送出的出金憑證（本機便利紀錄，依身分與 withdrawalId 分開）
│   ├── pending-store.ts          # 進行中入金的本機紀錄（localStorage，7 天過期；跨鏈燒毀雜湊、免 gas 代送編號）
│   ├── relay.ts                  # 代送請求的共用輪詢、收據等待、sameAddress／sleep
│   ├── resume.ts                 # 本機沒有紀錄時，從 Gateway 找出進行中的跨鏈入金與免 gas 代送
│   ├── agent-service.ts          # 代理服務（Backend/agent-service）的連線：SIWE 登入訊息、記憶體內的 Bearer 權杖、客戶端、轉址檢查
│   ├── agent-typed-data.ts       # 代理付款核准要簽的 EIP-712 型別、簽名型別白名單 assertAllowedTypedData
│   ├── typed-data-guard.ts       # 每次 signTypedData 之前呼叫的白名單檢查（釘選的 Vault 與部署鏈）
│   ├── agent-approvals.ts        # 待簽付款的代理服務 API：檢視解析、客戶端、錯誤碼說明、deviceId、自動登出偏好
│   ├── mandate.ts、agent-policy.ts      # 支出委託與代理政策的簽名型別、雜湊與欄位規則（Backend/sdk/common 的 TypeScript 移植；見「支出委託」）
│   ├── agent-mandates.ts、mandate-view.ts、mandate-flow.ts、mandate-policy-form.ts、mandate-wallet.ts  # 委託的型別、狀態與額度合併、主控台流程、政策表單、簽名條件
│   ├── api/mandates.ts           # Gateway 的委託與政策端點（讀取、登記與撤銷代送、政策上傳）
│   ├── agent-allowlist.ts        # Claude 代理的白名單（純函式）：輸入正規化（地址或網址主機）、清單解析、matchAllowlist
│   ├── agent-approval-flow.ts    # 待簽付款的核准流程狀態機 ApprovalFlow 與純函式（供應商與收款方評估、圈存上限、typed data 核對）
│   ├── agent-approval-wallet.ts  # 待簽付款的錢包條件（唯讀、連錯鏈、合約錢包、Email 錢包的二次確認）
│   ├── browser-storage.ts        # localStorage 的最小介面 StorageLike 與 browserStorage()（不能用時回傳 null）
│   ├── evidence-export.ts        # 結算證據整批匯出：組檔（settle402-evidence-export-v1）與逐頁取得
│   ├── zap-validate.ts           # Zap 報價的本地核對、滑價上下限、候選路徑與 QuoterV2 獨立估價
│   ├── self-settle.ts            # 以證據檔自行結算：解析證據檔、期限與階段判定、分批
│   ├── role.ts                   # 主控台入口選的身分（只是偏好，存在 localStorage）
│   └── __tests__/                # node:test 單元測試
├── plugins/、config/、docs/
└── public/
```

## 路由對照

| URL | 頁面 | 主要元件 |
|-----|------|----------|
| `/` | `index_html/home/page.tsx` | 首頁（主標下方顯示計畫完整名稱；右側 `home/CredentialMachine.tsx` 為示意動畫） |
| `/console` | `index_html/console-entry/page.tsx` | 主控台入口：選身分 → 連接錢包 → 進入 `/dashboard` 或 `/provider-dashboard` |
| `/docs/privacy` | `index_html/docs/privacy/page.tsx` | 隱私說明（FE-REQ-10）：公開的讀取端點、需要本人簽名的證據、鏈上公開的資訊、不經手的資料與瀏覽器裡的資料（D18） |
| `/docs/about` | `index_html/docs/about/page.tsx` | 關於本計畫（完整名稱、目標、系統組成、預期與實測）；舊網址 `/about` 轉址至此 |
| `/providers` | `index_html/providers/page.tsx` | `providers/ProvidersView.tsx` |
| `/docs`、`/docs/*`、`/docs/changelog` | `index_html/docs/**` | `docs/DocsLayout.tsx`；更新紀錄的舊網址 `/blog` 轉址至 `/docs/changelog`（`next.config.mjs` 的 `redirects`） |
| `/login` | `index_html/login/page.tsx` | |
| `/dashboard` | `index_html/dashboard/page.tsx` | `dashboard/DashboardView.tsx` |
| `/credentials` | `index_html/credentials/page.tsx` | `credentials/CredentialsView.tsx`（`?role=provider`） |
| `/activity` | `index_html/activity/page.tsx` | `activity/ActivityView.tsx` |
| `/deposit` | `index_html/deposit/page.tsx` | `deposit/DepositView.tsx`（`?method=gasless｜crosschain｜zap`） |
| `/agent` | `index_html/agent/page.tsx` | `agent/AgentServiceView.tsx`（未設定 `NEXT_PUBLIC_AGENT_SERVICE_URL` 時顯示「未啟用」） |
| `/agent/authorize` | `index_html/agent/authorize/page.tsx` | `agent/AuthorizeView.tsx`（`?request=<id>`；代理服務的 `CONSOLE_AUTHORIZE_URL` 轉址到這裡） |
| `/approvals` | `index_html/approvals/page.tsx` | `approvals/ApprovalsView.tsx`（清單）；`?id=<請求編號>` 是單筆，也是推播通知的深層連結（`ApprovalDetail`、`ApprovalWorkbench`） |
| `/withdraw` | `index_html/withdraw/page.tsx` | `withdraw/WithdrawView.tsx`（`?role=provider`） |
| `/exit` | `index_html/exit/page.tsx` | `exit/ExitView.tsx` |
| `/disputes` | `index_html/disputes/page.tsx` | `disputes/DisputesView.tsx`（`?id=`、`?open=<憑證 ID>`） |
| `/provider-dashboard` | `index_html/provider-dashboard/page.tsx` | `provider-dashboard/ProviderDashboardView.tsx` |
| `/provider-dashboard/settings` | 同上資料夾 | `provider-dashboard/ProviderSettingsView.tsx` |
| `/provider-dashboard/evidence` | 同上資料夾 | `provider-dashboard/EvidenceExportView.tsx` |

## 新增頁面

1. 在 `index_html/<路由>/page.tsx` 建立頁面（讀網址參數的元件要包在 `Suspense` 內）
2. 在 `app/(site)/<路由>/page.tsx` 或 `app/(console)/<路由>/page.tsx` 加入 `export { default } from '@/index_html/<路由>/page'`。
   若頁面本身是 client component（開頭 `'use client'`），改成 `import Page from …` 再 `export default function Route() { return <Page /> }`；直接 re-export 會讓 Next.js 把路由當成動態頁面
3. 主控台頁面另在 `lang/zh-TW.ts` 的 `consoleNav` 加入導覽項目
4. 介面文字寫中文並以 `t('中文')` 包住（`libs/i18n.ts`），英文加到 `lang/en.ts`（漏加時 `npm test` 會失敗）；寫在模組最上層的文案物件用 `lazy(() => …)` 包住。句子裡有變數時整句翻譯，用 `{0}` 標位置，夾元件時用 `tn()`。直接顯示文字的頁面要是 client component，切換語言時才會重繪

## 資金操作的共用流程

需要簽名或送交易的頁面一律使用：

- `useActionGate`（`js/components/tx/ActionGate.tsx`）：唯讀檢視、未連線、合約錢包、帳戶型別尚未確認、部署資訊未就緒、部署不符時不能送出。第三個參數是功能（`exit`、`withdraw-resume`、`dispute` 在 Gateway 停機且有釘選位址時仍可用；預設 `gateway`）。
- `featureAccess`／`chainDeployment`（`libs/environment.ts`）：這項功能能否使用，以及使用 `/meta` 或釘選的合約位址。
- `useTxFlow`／`useWalletSession`（`libs/hooks/useTxFlow.ts`）：逐步標示「簽名 → Gateway → 交易確認 → Indexer 同步」，送出前請錢包切到正確的鏈，並在那條鏈上確認是 EOA。
- `verifyDeployment`（`libs/onchain.ts`）：送出交易或授權前，在鏈上核對合約彼此一致；有釘選時地址另須等於釘選值。
- 簽名時間戳一律用 `signatureTimestamp(meta, Date.now())`（`libs/protocol.ts`），以 `/meta` 的 serverTime 校正本機時鐘。
- `waitForIndexer`：交易確認後等待 `/meta.indexer.appliedBlock` 追上；逾時標為「等待中」，不當成失敗。

## 跨鏈入金（2026-10-04 新增）

| 位置 | 內容 |
|------|------|
| `libs/crosschain/index.ts` | 純函式：金額解析、hookData 編碼、intentId、進度步驟、合約 ABI；來源鏈清單與選擇（`crossChainSourceOptions`、`selectSourceOption`）、每條來源鏈的核對（`sourceCircleProblems`、`pinnedSourceProblems`） |
| `libs/crosschain/proof.ts` | 直接向 Circle 的證明服務取得訊息與證明（Gateway 停機時的退路） |
| `libs/crosschain/source-router.ts` | 純函式：經 SourceRouter 的燒毀條件、設定與報價核對 |
| `libs/crosschain/verify.ts` | 送出前在鏈上核對 Solver 與 SourceRouter、等待燒毀交易的收據 |
| `libs/api/crosschain.ts` | `/crosschain/*` 端點與回應檢查 |
| `libs/hooks/useCrossChain.ts` | 設定、報價、單筆進度、清單的查詢 hooks |
| `js/components/deposit/CrossChainDeposit.tsx` | 入金頁「跨鏈入金」分頁的表單、進度與自行入帳（Gateway 停機時用 sessionStorage 或手動輸入的雜湊，設定用釘選值） |
| `js/components/deposit/CrossChainGaslessForm.tsx` | 跨鏈的免 gas 入金（簽 USDC 授權，代送者經 SourceRouter 燒毀；重新整理後接續追蹤） |
| `js/components/deposit/CrossChainZapForm.tsx` | 跨鏈 Zap（一筆交易換成 USDC 並燒毀） |
| `js/components/deposit/ZapFields.tsx` | 同鏈與跨鏈 Zap 共用的表單狀態、報價核對與欄位 |

規則與狀態語意見 `Backend/docs/Protocol_Spec_v3.md` §12 與 `Backend/docs/API_v3_Frontend_Contract.md`。

### 多條來源鏈（2026-11-18）

- 目前的來源鏈：Ethereum Sepolia（11155111，CCTP domain 0）與 Arbitrum Sepolia（421614，domain 3），目標鏈 Base Sepolia。本機為 anvil 31338（domain 0）與 31339（domain 3）。前端已知的來源鏈與 Circle 位址在 `libs/chains.ts` 的 `SOURCE_CHAINS`、`CCTP_PINS`；Privy 的 `supportedChains` 由 `crossChainSourceChains` 產生。
- 釘選（`NEXT_PUBLIC_DEPLOYMENT`）的來源鏈寫在 `sources[]`，解析成 `PinnedCrossChain.sources`；舊的單一欄位仍可讀，與 `sources` 並存時為設定錯誤（`libs/config.ts`）。
- 入金頁預設第一條可用的來源鏈，多條時顯示選擇器。所選的來源鏈決定錢包切換的鏈、approve／燒毀的合約、報價與登記的 `sourceChainId`、`/gasless/config` 的 `burns[]` 與 `/zap/config` 的 `sources[]` 中用哪一筆（`gaslessBurnFor`、`zapSourceFor`）。`/meta` 的 `gasless.burnSourceChainIds`、`zap.sourceChainIds` 決定每條來源鏈能不能用免 gas 與 Zap（`sourceFeatureEnabled`）。
- 每條來源鏈各自核對，不符的只停用那一條；Gateway 回報了釘選中沒有的來源鏈時不提供。後端回舊格式（沒有 `burns`、`sources`、每條來源鏈的狀態與費率）時退回舊欄位，舊欄位只代表第一條來源鏈。

## 代理錢包頁已移除（2026-12-03）

自架模式的「代理錢包」頁（`/agents`）、`js/components/agents/`、`libs/agents.ts`、`libs/hooks/useAgentList.ts` 已刪除；Backend 的命令列代理（`Backend/examples/agent-mcp`）不受影響。

## Claude 代理（2026-12-02 新增）

規劃見 `AGENT_APPROVAL_PLAN_2026-12.md` 第 2.3、6.1、6.2、7 節。代理服務（`Backend/agent-service`）讓 Claude 透過 MCP 連線提出付款請求；擁有者在主控台以 SIWE 登入代理服務、同意 Claude 的 OAuth 授權、管理已連線的客戶端。付款核准頁（待簽付款，`/approvals`）見下一節。

| 位置 | 內容 |
|------|------|
| `libs/config.ts` | `NEXT_PUBLIC_AGENT_SERVICE_URL`（代理服務的 origin，只接受 https，localhost 可用 http，不含路徑）；沒設定或無效時 `appConfig.agentServiceUrl` 為 null，代理頁面顯示「未啟用」，無效值另有一則警告 |
| `libs/agent-service.ts` | 純函式與 fetch 客戶端：`buildSiweMessage`（與 `Backend/agent-service/src/siwe/message.js` 逐字相同）、`buildLoginMessage`（domain、uri、chainId 以本站為準，核對 nonce 回應）、`AgentSessionStore`（Bearer 權杖只在記憶體）、`createAgentServiceClient`（`signIn`、`logout`、`getOAuthRequest`、`consent`、`listClients`、`revokeClient`；401 清掉登入狀態）、`isAllowedRedirect`／`checkConsentRedirect`（只前往 claude.ai 或 loopback）、`describeAgentServiceError` |
| `libs/hooks/useAgentService.ts` | `useAgentService()`：是否啟用、登入狀態、`login()`（`useWalletSession` 確認 EOA 並切到部署鏈，再 `personal_sign`）、`logout()`；`useAgentLoad()`：登入後才載入資料 |
| `libs/typed-data-guard.ts` | `guardTypedData(td, { usdc?, chainId? })`：簽名前檢查型別在白名單內、欄位與規格相同、domain 符合釘選的 Vault 與部署鏈（沒有釘選時只檢查結構）；已接在 `GaslessDeposit`、`CrossChainGaslessForm`、`WithdrawView`、`useAuthQuery` 的 `signTypedData` 之前，`libs/__tests__/typed-data-guard.test.mjs` 會掃描原始碼確認每個呼叫都經過它 |
| `js/components/agent/` | `AgentServiceView`（`/agent`，頁面標題「Claude 代理」）、`AuthorizeView`（`/agent/authorize`）、`AgentLoginCard`、`AllowlistCard`（白名單）、`ClientsCard`、`ConnectorCard`、`PushCard` |
| `libs/agent-allowlist.ts` | 白名單（`GET/POST /console/allowlist`、`POST /console/allowlist/:id/delete`）的純函式：`parseAllowlistInput`（`0x`＋40 位十六進位是地址，其他是網址，正規化與代理服務相同：地址 EIP-55，網址只留 `URL.host`）、`parseAllowlistEntries`（逐筆檢查，壞的丟掉）、`matchAllowlist`（地址不分大小寫；網址以主機含埠完全相等，被截斷的長主機不符合）。客戶端方法 `listAllowlist`、`addAllowlistEntry`、`removeAllowlistEntry` 在 `libs/agent-service.ts`；讀取用 `libs/hooks/useAgentAllowlist.ts`（載入中或失敗時是空清單） |
| `js/components/ui/ConfirmDialog.tsx` | 破壞性操作的確認對話框（撤銷客戶端）：焦點先在「取消」、Esc 取消、處理中不能關閉 |

安全重點：客戶端自報的名稱一律標示不可信，辨識以 redirect 主機與建立時間為準；同意頁在轉址主機不是 claude.ai 或 loopback 時不提供同意；登入訊息的 domain 與 uri 不採用代理服務回傳的值，只用來核對本站的 origin；權杖不進 cookie、localStorage、sessionStorage。測試：`libs/__tests__/agent-service.test.mjs`（含與 `parseSiweMessage` 的對拍，以及對真的代理服務〔記憶體 repository〕做 SIWE 登入、授權同意、清單、撤銷、登出的端對端；代理服務的相依套件沒安裝時只略過這一項）、`typed-data-guard.test.mjs`。

## 待簽付款（2026-12-02 新增）

規劃見 `AGENT_APPROVAL_PLAN_2026-12.md` 第 2.2、2.3、3、7 節。Claude 透過代理服務提出的付款請求在這一頁等擁有者用錢包簽名核准，再交付給代理服務。對應的伺服器端是 `Backend/agent-service/src/console/approvals.js`（只讀）。

| 位置 | 內容 |
|------|------|
| `libs/agent-approvals.ts` | 代理服務付款 API：`parseApprovalView` 等解析（金額是數字字串、不完整就拋 `invalid_response`）、`createApprovalsClient`（`list`、`get`、`lock`、`reprobe`、`markPrepared`、`issueSessionKey`、`deliver`、`exactTypedData`、`exactSubmit`、`reject`；Bearer、不帶 cookie、錯誤本文的附加欄位保留在 `ApprovalApiError.details`）、`describeApprovalCode`（伺服器每個錯誤碼與失敗碼的說明，測試會掃描伺服器原始碼）、`readOrCreateDeviceId`（每個瀏覽器一個 32 字元隨機字串，localStorage，讀寫包 try/catch）、`autoLogoutDefault`、`readAutoLogout`／`writeAutoLogout`（核准後自動登出 Privy：沒存過偏好時電腦預設開啟、手機主畫面的 App 預設關閉） |
| `libs/api/credential-issue.ts` | Gateway 的 `POST /auth/macaroon/prepare`、`POST /auth/macaroon`、伺服器時間、可動用餘額 |
| `libs/agent-approval-flow.ts` | `ApprovalFlow` 狀態機（不含 React；錢包、Gateway、讀鏈、代理服務都由 deps 注入）與純函式：`assessProvider`、`assessPayee`、`capRange`／`chooseCap`、`checkExactTypedData`、`startAvailability` |
| `libs/agent-approval-wallet.ts` | `signingBlockReason`：沒有釘選、環境未就緒、唯讀檢視、沒有連線、合約錢包、連錯鏈、Email 錢包沒有註冊任何一種二次確認（hasMfa）都不能簽 |
| `libs/hooks/useAgentApprovals.ts` | 接線：deviceId、自動登出偏好、讀鏈（Registry、Vault 的 USDC 與 DOMAIN_SEPARATOR，位址只取自釘選的部署）、把狀態機接到 React |
| `js/components/approvals/` | `ApprovalsView`（登入、清單或單筆）、`ApprovalList`、`AllowlistBadge`（「白名單」徽章加暱稱）、`ApprovalDetail`、`ApprovalWorkbench`（處理畫面）、`ReviewParts`（摘要、變更、核對、上限、確認、揭露、結果）、`EmbeddedMfaPanel`（Email 錢包的二次確認：未註冊才顯示註冊按鈕；核准後自動登出 Privy 的選項） |

流程（settle402-batch）：按「在這個瀏覽器上處理」才 `lock`（打開頁面只讀、不鎖定）→ `reprobe`（價格或端點改變要醒目提示並勾選確認）→ 讀鏈核對供應商（Registry 狀態、質押、註冊時間、端點；主機以鏈上為準；不在本機常用清單或新註冊要強警示）→ Gateway `prepare`，拿到 `macaroonId` 立即回填 `/prepared` → 核對 prepare 回傳的授權（使用者、供應商、圈存上限、鏈、期限；嚴格模式的上限固定等於單次價格，非嚴格只能調低）→ 簽 `LockAuthorization` → `POST /auth/macaroon` → `/session-key` → 簽 `SessionKey` → `/deliver`（202）→ 輪詢到 `DONE`／`FAILED`／`UNKNOWN`。`UNKNOWN` 的說明是「結果不明，不會自動重送」。exact：`lock` → `reprobe` → 以本機「主機 → 收款地址」表核對收款方（不在表中要勾選確認）→ `/exact/typed-data`（核對付款人、收款人、金額、期限、USDC domain 對鏈上）→ 簽 `TransferWithAuthorization` → `/exact/submit` → 輪詢；409 `requirements_changed` 回到確認，顯示新舊條件；頁面註明 exact 沒有爭議與 Exit 保障（D23）。

錢包條件：唯讀檢視（`?address=`）、連錯鏈、合約錢包、沒有釘選部署位址時不能簽；Email 錢包（Privy 內嵌）必須已註冊任何一種 MFA（`usePrivy().user.mfaMethods` 不是空的；可用的方法由 Privy 後台決定；沒註冊才顯示按鈕，開 Privy 的 MFA 註冊視窗），並顯示 15 分鐘免再驗證的揭露與「核准後自動登出 Privy」（電腦預設開啟、手機主畫面的 App 預設關閉，只對 Email 錢包有意義，偏好存 localStorage）。每次簽名前都經 `guardTypedData`（流程內一次，錢包邊界再一次）。

白名單（2026-12-03）：settle402 的供應商地址，或鏈上登記的端點主機，在白名單內時，`assessProvider` 把 `recently_registered`、`zero_stake`、`unstaking` 的 `ack` 設為 null：警示照常顯示，但不用勾選「供應商」確認；讀不到、沒註冊、已停用、端點不符照樣擋下。exact 的收款地址或目標網址的主機在白名單內時，`assessPayee` 回傳資訊層級的 `payee_allowlisted`（不需勾選）。清單載入中或失敗時當成空清單（照常要求確認）。清單列的徽章只是提示，settle402 只用供應商地址比對，是否免確認以處理畫面讀鏈後的結果為準。

限制：簽名、prepare 的結果與憑證只存在頁面記憶體；settle402 一旦 prepare 之後頁面中斷，這個請求無法在原瀏覽器接續（Gateway 的 prepare 不能重新取得，伺服器也不讓同一個請求換一張憑證），要拒絕請求讓 Claude 重新提出。測試：`libs/__tests__/agent-approval-flow.test.mjs`（以假的代理服務、假的 Gateway、假的錢包跑完整流程）、`agent-approvals.test.mjs`、`agent-approval-wallet.test.mjs`。

## 支出委託（2026-12-03 新增）

規劃見 `AGENT_MANDATE_PLAN_2026-12.md` 第 2、5.3、7、9 節。擁有者用外部錢包簽一份支出委託（總額、單張上限、期限），再簽代理政策；Claude 在額度內自主付款，不用逐筆簽名。卡片在 `/agent`（白名單之後、已連線的客戶端之前）。

| 位置 | 內容 |
|------|------|
| `libs/mandate.ts` | `SpendingMandate`、`DelegateAcceptance`、`RevokeMandate` 的型別、typed data 與 `mandateHash`（domain A）；`validateMandateFields`／`checkMandateTime`（與鏈上登記規則相同）；`verifyPreparedMandate`（代理服務的候選委託必須通過：擁有者是目前的錢包、金額與時間等於表單、重算的雜湊相同、委派簽名驗得過，才會請錢包簽）；表單換算（`buildMandateRequest`：validAfter = 現在、registerBy = 現在 + 1 小時、預設 5／1 USDC、7 天） |
| `libs/agent-policy.ts` | `normalizePolicy`、`policyHash`（JCS）與「Settle402 Agent」typed data（與 `Backend/sdk/common/agentPolicy.js` 逐項相同）；`nextPolicyVersion`（現行 + 1）、`emergencyStopPolicy`、`policySummaryRows`（代理區塊在錢包只有雜湊，畫面逐項列出） |
| `libs/typed-data-guard.ts`、`libs/agent-typed-data.ts` | 白名單新增 `SpendingMandate`、`RevokeMandate`（巢狀的 SpendingMandate 必須存在且欄位相同）、`AgentPolicy`（domain「Settle402 Agent」）；`DelegateAcceptance` 不在白名單（委派金鑰簽的）。永遠自己組出要簽的內容，不簽代理服務給的 typed data |
| `libs/mandate-wallet.ts` | 簽名條件：只有外部錢包（`isEmbedded` 的 Email 錢包拒絕，一行原因）、EOA、已釘選部署、環境就緒；連錯鏈不擋（送出時才切鏈並確認 EOA） |
| `libs/api/mandates.ts` | Gateway：`GET /mandates?owner=`、`GET /mandates/{hash}`、`POST /mandates/register`、`POST /mandates/revoke`、`POST /policies`、`GET /policies/{hash}`；額度原樣解析（剩餘可為負）；代送進度用既有的 `fetchRelayRequest` |
| `libs/agent-service.ts`、`libs/agent-mandates.ts` | 代理服務：`prepareMandate`、`listMandates`、`retireMandate`、`setClientAutonomous`、`consent(…, { autonomous })`；客戶端清單多 `autonomous`，憑證清單多 `delegated`、`mandateHash`、`signer`；錯誤說明含 `invalid_mandate`、`too_many_prepared` |
| `libs/mandate-flow.ts` | 不含 React 的流程（代理服務、Gateway、錢包、時間由 deps 注入）：`createMandate`（prepare → 核對 → 簽 → 登記 → 等代送確認 → 等鏡像 registered）、`submitPolicy`（版本 = Gateway 現行 + 1，404 為 1；上傳後讀回核對 policyHash）、`stopMandate`（下一版、允許清單空）、`revokeMandate`（簽 RevokeMandate → Gateway 代送，或擁有者自己送 `Vault.revokeMandate` → 等鏡像撤銷時間 → 銷毀委派金鑰；順序不能反）、`exportSignedRevoke`（簽好的撤銷存成 JSON，交給 `Backend/scripts/revoke-mandate.js`）。請求已送出、交易已確認、鏡像已同步是三個獨立步驟，逾時的同步標為「等待中」而不是失敗 |
| `libs/mandate-view.ts` | 合併代理服務清單與 Gateway 鏡像：狀態（draft／active／paused／revoked／expired）、已用、占用（open）、剩餘（可為負，原樣）、回報 0 的占用比例（以 totalCap 為分母，達 50% 用警示色）、今日呼叫；Gateway 資料沒載入時額度是未知，不是 0 |
| `libs/hooks/useMandates.ts` | 接線：兩個資料來源各自的載入中／空／失敗、每份委託的現行政策（讀回後以 policyHash 核對）、擁有者的 ETH 餘額（太少警示：撤銷、Exit 與爭議是自己的交易）、動作（同一時間只做一件事，簽名前一律經 `guardTypedData`） |
| `libs/mandate-policy-form.ts` | 政策表單：預設值（單次價格與單張圈存上限不超過委託的單張上限）、逐欄檢查、白名單地址項目當供應商快速選取 |
| `js/components/agent/` | `MandateCard`（`MandateCardView` 只依資料繪製）、`MandateForm`、`MandateItem`、`MandatePolicyForm`；`ClientsCard` 的「自主付款」開關；`AuthorizeView` 的「允許自主付款」勾選（預設關閉，只在同意時送出）；`approvals/EvidenceButton` 標示委託簽發的憑證（證據 v2） |
| `libs/agent-evidence-hash.ts`、`libs/agent-evidence-store.ts` | 證據包 v2（`settle402-agent-evidence-v2`）：v1 的欄位加 `mandate` 與 `signer`，同樣 JCS 加 keccak256；本機保存、合併與匯出與 v1 並存 |

撤銷與停用的退路：緊急停用只簽下一版政策（不需要 gas）；撤銷可由 Gateway 代送，或擁有者自己送（要有 ETH），或匯出簽好的撤銷交給任何人用 `revoke-mandate.js` 送出。撤銷前已簽發、仍在期限內的憑證之後仍可能結算（卡片與對話框各有一行說明）。

測試：`libs/__tests__/mandate.test.mjs`（與後端、Solidity 共用的固定雜湊；不經過 hashTypedData 的手算）、`agent-policy.test.mjs`（`Backend/test/fixtures/agent-policy-vectors.json` 的全部案例）、`mandate-typed-data-guard.test.mjs`、`mandate-flow.test.mjs`（以假的代理服務、Gateway 與錢包跑完整遍）、`mandate-view.test.mjs`、`mandate-policy-form.test.mjs`、`agent-evidence-v2.test.mjs`（依規格 §15.2 手寫的雜湊，加上 `Backend/agent-service/test/fixtures/agent-evidence-v2-vectors.json` 的共用向量）。這些是單元與 mock 測試，不是與真實 Gateway、代理服務與錢包的整合驗收。

## 唯讀檢視

主控台各頁支援網址參數 `?address=0x…`：不連接錢包，以唯讀方式檢視任一地址的公開資料（D18），在主控台內換頁時保留。
用途是讓營運者查看 AI 代理（金鑰在伺服器上）的餘額與憑證。唯讀檢視不提供任何需要簽名的操作。實作：`libs/hooks/useViewedAccount.ts`。
`/providers` 以 `?p=0x…` 記住選取的供應商；不在已載入的第一頁時直接查詢該地址，找不到時顯示「找不到這個供應商」。
