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
│                                 #         exit、disputes、agents、provider-dashboard（＋ evidence、settings）
├── index_html/                   # 頁面實作（依路由分資料夾）；site-layout.tsx、console-layout.tsx
├── css/                          # 全域樣式、CSS 變數（色票）、元件類別（見 docs/DESIGN.md）
├── js/components/
│   ├── brand/                    # BrandIcon（圖示預留位置）、BrandMark
│   ├── console/                  # ConsoleShell（側欄、頂列、手機抽屜）
│   ├── Navbar, Footer, PageShell, PageHeader, NetworkStatus, WalletControl
│   ├── LocaleProvider, LanguageSwitcher  # 介面語言狀態與切換（libs/i18n.ts）
│   ├── ui/                       # StatusBadge、Stat、Pagination、AddressText、Usdc、Drawer、AddressAvatar、Motion（像素迸發、投幣、進度條）…
│   ├── tx/                       # FlowSteps（步驟進度）、ActionGate（能否簽名）、AmountField、TxActionButton（送出按鈕與完成動畫）
│   ├── home/                     # CredentialMachine（首頁示意的憑證機）
│   ├── account/                  # 帳戶列（錢包／唯讀檢視）
│   ├── dashboard/                # 總覽、餘額、鏈上活動時間軸
│   ├── credentials/              # 憑證資料表、明細抽屜、憑證頁
│   ├── activity/                 # 鏈上活動頁
│   ├── deposit/                  # 入金分頁：錢包、Gasless、跨鏈、Zap
│   ├── withdraw/、exit/、disputes/
│   ├── agents/                   # 代理錢包頁：清單、每個代理的資料、替代理入金、政策檔、備份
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
│   ├── agents.ts                 # 代理錢包頁的純函式：代理清單與匯入、政策檔驗證（與 Backend/examples/agent-mcp/policy.js 同規則）、等待帳本反映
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
| `/agents` | `index_html/agents/page.tsx` | `agents/AgentsView.tsx`（`AddAgentCard`、`AgentCard`、`FundAgentCard`、`PolicyCard`、`BackupCard`、`CommandLineCard`） |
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

## 代理錢包（2026-11-08 新增）

| 位置 | 內容 |
|------|------|
| `index_html/agents/page.tsx`、`app/(console)/agents/page.tsx` | 路由 `/agents`（側欄「帳戶」組的「代理錢包」） |
| `js/components/agents/AgentsView.tsx` | 頁面：說明、登記、代理清單、入金、政策檔、備份、命令列說明、同步狀態 |
| `js/components/agents/AgentCard.tsx` | 一個代理：Vault 帳本（Gateway）、錢包 USDC 與 ETH（公開 RPC）、最近活動、唯讀檢視連結、政策摘要；每欄有載入／空／錯誤狀態 |
| `js/components/agents/AddAgentCard.tsx`、`BackupCard.tsx` | 貼上地址或匯入代理設定檔；匯出／匯入整份清單 |
| `js/components/agents/FundAgentCard.tsx` | 替代理入金（`Vault.depositFor`）：核對 → 授權 → 送出 → 交易確認 → 帳本已反映 |
| `js/components/agents/PolicyCard.tsx` | 預算政策檔表單與下載 |
| `libs/agents.ts`、`libs/hooks/useAgentList.ts` | 純函式與清單 hook；清單存在 localStorage（鍵 `x402:agents:<chainId>:<vault>`），不處理任何私鑰 |

政策檔的驗證規則與 `Backend/examples/agent-mcp/policy.js` 相同；`libs/__tests__/agents.test.mjs` 讀 `Backend/examples/agent-mcp/fixtures/policy/` 的同一組範例。改規則時兩邊與範例要一起改。
## 唯讀檢視

主控台各頁支援網址參數 `?address=0x…`：不連接錢包，以唯讀方式檢視任一地址的公開資料（D18），在主控台內換頁時保留。
用途是讓營運者查看 AI 代理（金鑰在伺服器上）的餘額與憑證。唯讀檢視不提供任何需要簽名的操作。實作：`libs/hooks/useViewedAccount.ts`。
`/providers` 以 `?p=0x…` 記住選取的供應商；不在已載入的第一頁時直接查詢該地址，找不到時顯示「找不到這個供應商」。
