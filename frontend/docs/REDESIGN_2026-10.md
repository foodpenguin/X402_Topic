# 前端改版說明（2026-10）：前後對比與後續規劃

> 本文件說明 2026-10-14 前端改版與前兩個版本的差異：設計方向、頁面、功能、介面元件，以及後續需要補上的功能。
> 設計系統細節見 [DESIGN.md](DESIGN.md)；目錄見 [STRUCTURE.md](STRUCTURE.md)；串接驗證紀錄見 [INTEGRATION_STATUS.md](INTEGRATION_STATUS.md) §9。

## 0. 摘要

| 項目 | 內容 |
|---|---|
| 比較對象 | **版本 V1**：Vite 單頁示範（commit `4d528b3`，2026-06-08）。**版本 V2**：Next.js 暖色版（`main` 的 `68cd015`，已串接 Gateway v3 A1～A7 與跨鏈入金）。**版本 V3**：本次改版（分支 `yu`）。 |
| 改版目標 | 視覺改為乾淨、克制的金融科技介面，不帶「AI 感」；頁面文案與數字一律對照技術文件（`Protocol_Spec_v3.md` 優先，其次為 `X402_Interface_Design.md`）；把後端已有、前端還沒顯示的資料（支付憑證、鏈上活動、部署資訊）做成可用的介面。 |
| 不變的部分 | Next.js 14 路由結構（`app/*` 轉出 `index_html/*`）、Privy 登入、React Query、Base Sepolia 設定，以及跨鏈入金的交易邏輯（只換版面）。 |
| 驗證範圍 | `tsc` 通過；`npm test` 98/98（新增 8 項憑證／活動邏輯測試）；`npm run build` 通過（12 條路由）；在本機假 Gateway 上用桌面與 375 px 手機寬度逐頁檢查，沒有水平捲動、沒有 console 錯誤。**尚未**對真實 Gateway 驗收，也沒有實測錢包登入（見 §6）。 |

## 1. 三個版本的整體比較

| 面向 | V1 Vite 示範 | V2 Next.js 暖色版 | V3 本次改版 |
|---|---|---|---|
| 技術架構 | Vite 單頁，`src/App.tsx` 加 5 個元件 | Next.js 14，多頁路由 | 同 V2，新增 `ui/`、`dashboard/`、`docs/` 等元件層 |
| 視覺風格 | 復古粗框、表情符號、儀表感命名（「心電儀」「生命期觀測儀」） | 暖色米白底、琥珀漸層光暈、裝飾動畫（光束、六角箭頭、拋物線） | 淺灰底白卡片、1px 細框、黑色主按鈕；橘色只用於標誌、目前位置與焦點 |
| 資料來源 | 全部寫死的模擬資料 | 首頁與部落格為寫死文案；dashboard 已接 Gateway | 全部頁面的數字來自 Gateway 或評估報告；未知顯示「暫時無法取得」，不顯示 0 |
| 數字的依據 | 「$2.48M TVL」「< 4.5 毫秒」「$0.00000 Gas」等無依據數字 | 「6+ 鏈」「10s 儲值」「90% Gas 節省」「<1s 驗證」無實測依據 | 只放[評估報告](../../Backend/docs/Evaluation_Report.md)可重現的數字（15 ms、33 秒、30/30、295 tests），並標出處 |
| 協議描述 | 狀態通道、ERC-7611、L402、AES-GCM，與現行協議不符 | 「Macaroons 細粒度權限、委派」「Solana」，部分與規格衝突 | 依規格 v3 描述：USDC 圈存、逐筆授權結算、兩階段結算、Exit、跨鏈入金（CCTP V2） |
| 主要使用情境 | 模擬 AI 串流計費 | 查看餘額與供應商 | 查看餘額、逐張檢查支付憑證與結算進度、追蹤鏈上活動、挑選供應商、跨鏈入金、閱讀規格 |
| 手機版 | 未處理 | 部分頁面 | 全頁面 375 px 寬度檢查通過 |

V1 的介面與現行協議差異過大（狀態通道、模擬錢包），V2 已改為 Next.js 並取代 V1；以下 §2～§4 以 **V2 → V3** 為主要比較，必要時註明 V1。

## 2. 視覺設計對比

| 項目 | V2（之前） | V3（之後） |
|---|---|---|
| 色彩 | 米白 `#FAF9F6`、琥珀 `#F97316`／`#FBBF24`、深靛藍文字 `#1E1B4B`，大面積漸層光暈 | 頁面 `#F7F8FA`、卡片白色、文字 `#0B1220`；品牌橘 `#EA580C` 只在標誌、導覽目前位置、焦點外框出現 |
| 狀態色 | 未統一，裝飾與狀態共用暖色 | 固定語意：綠＝完成／已確認、黃＝等待中、紅＝失敗或需注意、藍＝進行中或唯讀資訊、灰＝中性 |
| 字體 | Geist／Inter Tight 大標題（最大到 `text-5xl`） | Inter（英數）＋Noto Sans TC（中文）＋JetBrains Mono（地址、雜湊、程式碼）；標題級距收斂 |
| 數字 | 一般比例字 | 金額、區塊、筆數用等寬數字（`tabular-nums`），列表可對齊 |
| 卡片與陰影 | 玻璃感卡片、柔光陰影 | 1px 細框白卡片、極淡陰影（`shadow-card`），只有浮出元件用 `shadow-pop` |
| 裝飾 | AgentSpirit、PhotonSweep、HexArrows、IntentSlingshot 等動畫 | 全部移除；改用實際資料（部署資訊、狀態、時間線）作為頁面重點 |
| 圖示與文案 | `✓ 免費連接`、`✓ 企業級安全` 等口號 | 以事實陳述取代口號，並在首頁列出「目前狀態與限制」 |
| 導覽列 | 首頁／供應商列表／文件／儀表板／入金，右側「登入」按鈕 | 黏在頂端；總覽／入金／供應商／供應商後台／文件；目前頁以橘色底線標示；右側顯示**網路狀態**（讀 `/meta`）與錢包控制 |
| 頁尾 | 連到 `github.com`、`twitter.com`、`discord.com`、`telegram.org` 首頁的佔位連結 | 只保留站內連結與實際支援的鏈（Base Sepolia 結算鏈、Ethereum Sepolia 跨鏈來源） |

設計系統（色票、元件類別、React 元件）整理於 [DESIGN.md](DESIGN.md)。V2 的舊類別名稱（`porcelain-card`、`btn-warm-primary` 等）在 `globals.css` 保留對應，避免未改寫的地方跑版。

## 3. 頁面逐一對比

### 3.1 首頁 `/`

| V2（之前） | V3（之後） |
|---|---|
| Hero：「Cross-Chain Micropayments」「x402 Macaroons」「Intent Solver」大字與光束動畫 | 一句話說明產品：給 AI Agent 與 API 的 USDC 微支付，鏈上託管、鏈下逐筆授權、可自行退出 |
| 統計：「6+ 鏈支援」「10s 儲值」「90% GAS 節省」「<1s 驗證延遲」（無依據） | **實測數據**：每項附評估報告出處 |
| 「技術優勢」卡片：Macaroons 委派、跨鏈路由等 | **運作方式**：入金 → 簽發憑證 → 使用與回報 → 結算 → 出金或 Exit，依規格 v3 |
| Macaroon PoC 互動積木（含協議沒有的「次數限制」「用途限制」） | 移除；改為**設計原則**（純支付、無須許可、降低信任依賴） |
| 「支援的區塊鏈」列出 Solana 等 | **即時部署資訊**：從 `GET /meta` 讀 chainId、合約地址、Indexer 進度；Gateway 不通時改顯示規格值並明確標示 |
| — | **新增「目前狀態與限制」**：已在測試網驗證的流程，以及單一管理者治理、尚無 timelock、未經第三方審計、依賴 Circle CCTP 等限制 |

### 3.2 帳戶總覽 `/dashboard`（原「儀表板」）

| V2（之前） | V3（之後） |
|---|---|
| 3 張統計卡：可用餘額、憑證總數、進行中憑證 | **指標摘要**：可用餘額、圈存中、已結算待上鏈、Vault 鏈上餘額；同步狀態不完整時加註 |
| 沒有憑證列表 | **新增支付憑證清單**（摺疊詳情）：每列顯示供應商、上限、實際用量、使用比例、狀態；展開後顯示憑證 ID、規格 §3 時間線（到期 → 回報寬限 15 分 → 第一階段至 E+2h → 第二階段至 E+4h）、目前所在階段倒數、上鏈狀態與交易連結。可依狀態篩選、分頁（每頁上限 100） |
| 沒有交易紀錄 | **新增鏈上活動時間軸**：入金、結算扣款／入帳、出金、Exit；付款人看到扣款總額、供應商看到入帳淨額；附區塊瀏覽器連結 |
| 只能看自己（需登入） | **新增唯讀觀察模式**：網址加 `?address=0x…` 即可查看任一地址（依決策 D18，讀取端點本來就公開），頁面頂端以藍色橫幅標示「唯讀」 |

### 3.3 供應商 `/providers`（原「供應商列表」）

| V2（之前） | V3（之後） |
|---|---|
| 卡片網格，只有端點主機名、質押、運行狀態 | **主從詳情**：左側清單＋搜尋（地址或端點），右側完整資料：質押、端點、簽名公鑰、註冊狀態說明 |
| 選取狀態無法分享 | 選取的供應商寫入網址 `?p=`，可直接分享 |
| 端點格式錯誤時重複顯示地址 | 顯示「端點格式無效」 |

### 3.4 供應商後台 `/provider-dashboard`

| V2（之前） | V3（之後） |
|---|---|
| 4 張統計卡：累計收益、可提領、鏈上餘額、進行中憑證 | **指標摘要**：可提領（後端未給出可提領值時改稱「Vault 鏈上餘額」）、待上鏈收益、累計收益、進行中憑證；依後端實際語意命名 |
| 沒有憑證列表 | **新增收到的憑證清單**：與使用者端同一個元件（以供應商角度顯示），可看每張憑證的結算期限與目前所在階段 |
| 未註冊時只有一行提示 | 未註冊時以空狀態說明：在鏈上對 Registry 質押並註冊即可上架，不需人工審核；未確認註冊前不查詢餘額，避免把「未註冊」顯示成「零收益」 |

### 3.5 跨鏈入金 `/deposit`

| V2（之前） | V3（之後） |
|---|---|
| 單欄表單 | 左側表單（金額與入帳方式、報價明細），右側進度與最近紀錄 |
| 交易流程、Solver 核對、錯誤處理 | **不變**（只改版面與樣式，交易程式未修改） |

### 3.6 登入 `/login`

| V2（之前） | V3（之後） |
|---|---|
| 「連接 Web3 錢包」「Email 登入」兩顆按鈕 | 同樣兩種方式，改為單一卡片；明確說明登入只用來取得錢包地址、Gateway 不使用登入狀態、本階段只支援 EOA |

### 3.7 文件 `/docs/*` 與更新紀錄 `/blog`

| V2（之前） | V3（之後） |
|---|---|
| 各頁獨立排版，內容含行銷用語 | 統一文件版面：左側文件目錄、中間內容、右側本頁目錄（寬螢幕才出現，避免擠壓表格） |
| 白皮書頁 | **協議說明**：依規格 v3 整理時間窗、簽名、帳本、狀態轉移、跨鏈入金、Gasless、Zap |
| API 頁 | **API 參考**：依 Gateway v3 實際端點、金額格式（6 位小數字串、`null` 代表未知）、限流（每地址每分鐘 30 次） |
| 審計頁 | **安全與審查**：審計狀態（明載尚未經第三方審計）、內部審查紀錄、信任假設與已知限制 |
| 部落格：3 篇 2025 年虛構文章（含「LLM 路由降低 Gas 18%」） | **更新紀錄**：時間軸，只記錄 repo 內實際發生的里程碑 |

## 4. 新增與刪除清單

### 4.1 新增

| 類別 | 項目 |
|---|---|
| 功能 | 支付憑證清單（使用者端、供應商端）、憑證時間線與階段倒數、鏈上活動時間軸、唯讀觀察模式 `?address=`、供應商搜尋與可分享選取 `?p=`、導覽列網路狀態、首頁即時部署資訊 |
| 介面元件 | `ui/primitives.tsx`（StatusBadge、Stat、EmptyState、Pagination、CopyButton、AddressText、TxHashLink、Usdc）、`ui/AddressAvatar`、`BrandMark`、`NetworkStatus`、`account/AccountBar`、`docs/DocsLayout` |
| 資料層 | `fetchUserMacaroons`、`fetchProviderMacaroons`、`fetchUserTransactions` 與對應 hooks（每 30 秒更新）；回應格式檢查 `parseTicketList`、`parseChainTxList`；不認得的狀態值一律顯示「未知」 |
| 邏輯與測試 | `libs/credentials.ts`（狀態文字、使用比例以 BigInt 計算、規格 §3 時間線、活動方向與金額）＋ 8 項單元測試 |
| 文件 | 本文件；`DESIGN.md` 重寫；`STRUCTURE.md`、`INTEGRATION_STATUS.md` §9 更新 |

### 4.2 刪除

| 類別 | 項目 | 原因 |
|---|---|---|
| 頁面 | `/design-showcase`、`home/page-new.tsx` | 舊風格展示頁與未使用的草稿 |
| 裝飾元件 | AgentSpirit、AgentSpiritGeometric、DecorativeBackground、HeroVisual、HexArrows、IntentSlingshot、PhotonSweep | 純裝飾動畫，造成「AI 感」且無資訊 |
| 首頁元件 | HeroSectionWarm、StatsDisplayWarm、DataDashboardWarm、DataDashboard、MacaroonPoCWarm | 內容含無依據數字或協議沒有的功能 |
| 舊版列表 | UserStatCards、ProviderStatCards、ProviderGrid | 由指標摘要＋清單、主從詳情取代 |
| 寫死資料 | `js/data/blog.ts`、`js/data/home.ts` | 虛構文章與數字 |
| 文案 | 「Solana」「Macaroons 委派」「次數／用途限制」「API Key」「訂單紀錄」及社群平台佔位連結 | 與規格不符（[INTEGRATION_PLAN](INTEGRATION_PLAN.md) §5.3 列出的衝突已全部處理） |

V1 的模擬元件（PaymentSimulator、ChannelMonitor、ConsoleLogger、ArchitectureVisualizer、WalletConnector）在 V2 已移除，V3 不恢復；其中「模擬 AI 串流計費」的展示需求，後續若要保留，建議改用 `Backend/examples/` 的真實參考實作錄製示範，而不是前端假資料。

## 5. 後續需要補上的功能設計

後端已經有 API 的項目，阻擋條件主要在前端；需要合約或後端修正的項目另行標示。順序沿用 [INTEGRATION_PLAN](INTEGRATION_PLAN.md) §5.1 的建議，並加入 2026-10-05 核准的 Gasless 與 Zap。

### 5.1 資金操作（新交易頁）

| 優先 | 功能 | 後端／合約現況 | 介面設計重點 |
|---|---|---|---|
| 1 | **同鏈入金**（含 Gasless） | `Vault.deposit` 可用；`/gasless/config`、`/gasless/deposit`、`/gasless/requests/:id` 已有（規格 §13） | 放在 `/deposit`，與跨鏈入金並列為分頁；Gasless 模式要顯示代送手續費從金額扣除、EIP-3009 簽名內容與「送出 → 上鏈 → Indexer 同步」三段狀態 |
| 2 | **使用者出金** | `POST /user/{addr}/withdraw` 已有，Gateway 代送 `WithdrawProof`（D10） | 在總覽頁加「出金」動作；說明上限（扣除圈存）、需要帳戶本人簽名、最長入帳延遲 |
| 3 | **供應商註冊／更新／解質押** | 合約可用，Indexer 處理事件；B6 metadata 慣例未定 | 供應商後台加註冊精靈：質押金額、端點、簽名公鑰；解質押要顯示未結算義務與等待期 |
| 4 | **供應商出金** | `POST /provider/{addr}/withdraw` 已有 | 顯示可提領與爭議保留的區別（D6 風控限制） |
| 5 | **結算證據匯出** | `GET /macaroons/:id/evidence`、`/provider/:address/evidence` 已有（需簽名查詢） | 供應商後台每張憑證加「下載證據」，存到本機；明確提示必須在 Gateway 正常時先下載，才能在 Gateway 停擺時自行結算 |
| 6 | **Exit（鏈上退出）** | `GET /user/{addr}/exit` 已有；需確認 F16 修正已落地 | 申請 → 挑戰期倒數 → 領回三步驟；說明 Exit 窗口與結算寬限期的關係，以及 Gateway 不可用時的操作路徑 |
| 7 | **支付爭議** | `GET /disputes`、`/disputes/:id` 只有查詢；開爭議在鏈上 | 爭議列表與詳情；開爭議表單需顯示保證金 `max(0.1 USDC, 爭議金額 × 10%)`（D2）、72 小時窗口（D3）、仲裁期限 7 天與逾時不退款（D1、D5），並說明協議能取得的證據範圍 |
| 8 | **Zap 入金** | `/zap/config`、`/zap/quote` 已有（規格 §14） | 選擇代幣 → 報價（Uniswap v3 路徑、滑價上限）→ 使用者自行送出；Vault 仍只收 USDC |

### 5.2 資訊與體驗

| 功能 | 說明 |
|---|---|
| 交易送出後的狀態追蹤 | 所有新交易頁統一「請求送出 → 交易確認 → Indexer 同步完成」三段狀態，等待期間提高 `/meta` 輪詢頻率；暫不需要 WebSocket（INTEGRATION_PLAN §5.1） |
| B5 時間區間統計 | 「本月收益／支出」等數字，需要後端提供 `since=` 或摘要端點後再做 |
| B6 供應商 metadata | 供應商名稱、類別、定價，需先定義 `openapiURI` 慣例與安全抓取規則 |
| 多語系 | 文案已集中在 `lang/`，可加英文版；目前只有繁體中文 |
| 外部連結 | GitHub repo 目前為私有，頁尾暫不放；公開後補上，社群帳號確定後再加 |
| 隱私說明頁 | 依 D18 說明讀取端點公開、哪些資訊可由鏈上推得 |

### 5.3 驗收與上線門檻

| 項目 | 說明 |
|---|---|
| 真實 Gateway 串接驗收 | 本機缺 Docker 與 Foundry，本次只用假 Gateway 驗證畫面；需在 Base Sepolia 部署環境重跑 A1～A7 驗收（TODO「前端 gate」） |
| 錢包實測 | Privy 錢包與 Email 登入、切換網路、EOA 檢查，需在允許的來源網域實測 |
| 新版合約切換後重測 | 依 TODO，新版部署後重測 A4／A6／A7 |
| 主網條件 | timelock（D17）、合約審計、UUPS 升級門檻（D21）完成前，介面維持「測試網」標示，不宣稱可上線 |

## 6. 已知限制

- 本次改版只在假 Gateway（依 `Backend/src/api/routes/index.js` 的回應格式製作）上驗證；真實資料的邊界情況（大量憑證、重組、死信）仍需實測。
- 錢包登入流程沒有在本次驗證範圍內，相關程式邏輯沿用 V2，只改外觀。
- 首頁實測數據來自評估報告，若報告重跑後數字變動，需同步更新 `lang/home.ts`。
