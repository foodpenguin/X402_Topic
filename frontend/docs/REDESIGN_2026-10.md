# 前端改版說明（2026-10）：前後對比與後續規劃

> 本文件說明 2026-10-14 前端改版與前兩個版本的差異：設計方向、頁面、功能、介面元件，以及後續需要補上的功能。
> **同日第二輪**（§7）：加入 Settle402 品牌與計畫完整名稱、官網／主控台兩種版面，並完成 §5.1 列出的資金操作頁。§5 的狀態已依第二輪更新。
> 設計系統細節見 [DESIGN.md](DESIGN.md)；目錄見 [STRUCTURE.md](STRUCTURE.md)；串接驗證紀錄見 [INTEGRATION_STATUS.md](INTEGRATION_STATUS.md) §9、§10；依日期的修改紀錄見 [CHANGELOG.md](CHANGELOG.md)；待辦見 [BACKLOG.md](BACKLOG.md)。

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
| 「支援的區塊鏈」列出 Solana 等 | 移除（2026-10-27 更正：原規劃的首頁部署資訊沒有實作，首頁不讀 `/meta`；網路與同步狀態在頁首與主控台頁尾，治理是否有 timelock 顯示在主控台頁尾） |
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
| 功能 | 支付憑證清單（使用者端、供應商端）、憑證時間線與階段倒數、鏈上活動時間軸、唯讀觀察模式 `?address=`、供應商搜尋與可分享選取 `?p=`、導覽列網路狀態 |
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

第二輪已完成下表 1～8 的介面與串接程式（見 §7）；**都還沒有用真實錢包在測試網上走過一次**，驗收仍待 §5.3。

| 優先 | 功能 | 狀態 | 位置 |
|---|---|---|---|
| 1 | 同鏈入金（含 Gasless） | 已完成介面 | `/deposit`「錢包入金」「免 gas 入金」分頁 |
| 2 | 使用者出金（自行送出或代送） | 已完成介面 | `/withdraw` |
| 3 | 供應商註冊／更新／解質押 | 已完成介面 | `/provider-dashboard/settings` |
| 4 | 供應商出金 | 已完成介面 | `/withdraw?role=provider` |
| 5 | 結算證據匯出（單張與整批） | 已完成介面 | 憑證明細抽屜、`/provider-dashboard/evidence` |
| 6 | Exit（發起、倒數、領取、取消） | 已完成介面 | `/exit` |
| 7 | 支付爭議（開啟、供應商回應、任何人觸發結案） | 已完成介面 | `/disputes` |
| 8 | Zap 入金（同鏈） | 已完成介面 | `/deposit`「其他代幣」分頁 |

尚未提供介面的資金功能：

| 功能 | 說明 |
|---|---|
| Exit 挑戰 | 任何人可對結算期限晚於可領取時間的圈存發起 `challenge`；正常情況不會出現，介面暫未提供 |
| 雙簽罰沒 | `slashEquivocation` 需要兩份衝突的 UsageReport 簽名；明細抽屜已標示衝突，送出介面未做 |
| 部署位址釘選 | 2026-10-27 已改為 `NEXT_PUBLIC_DEPLOYMENT`（不是只釘 Vault：DepositRouter 與 QuoterV2 也要釘，否則假 Router 回報真 Vault 照樣過關，N-11），見 §8 |

原本列在這裡的「供應商以證據檔自行送鏈結算」（FE-REQ-01，PR #25）與「跨鏈 Gasless 燒毀、跨鏈 Zap」（FE-REQ-04，PR #26）已於 2026-11-05、2026-11-06 加上介面，兩者都還沒以真實錢包實測，見 [CHANGELOG.md](CHANGELOG.md) 與 [BACKLOG.md](BACKLOG.md)。

### 5.2 資訊與體驗

| 功能 | 說明 |
|---|---|
| 交易送出後的狀態追蹤 | 所有新交易頁統一「請求送出 → 交易確認 → Indexer 同步完成」三段狀態，等待期間提高 `/meta` 輪詢頻率；暫不需要 WebSocket（INTEGRATION_PLAN §5.1） |
| B5 時間區間統計 | 「本月收益／支出」等數字，需要後端提供 `since=` 或摘要端點後再做 |
| B6 供應商 metadata | 供應商名稱、類別、定價，需先定義 `openapiURI` 慣例與安全抓取規則 |
| 多語系 | 文案已集中在 `lang/`，可加英文版；目前只有繁體中文 |
| 視覺風格定案 | 色彩已集中為 CSS 變數（`css/globals.css` 的 `:root`），定案後一次替換；品牌圖示待設計（`BrandIcon.tsx`） |
| 外部連結 | GitHub repo 目前為私有，頁尾暫不放；公開後補上，社群帳號確定後再加 |
| 隱私說明頁 | 依 D18 說明讀取端點公開、哪些資訊可由鏈上推得 |

### 5.3 驗收與上線門檻

| 項目 | 說明 |
|---|---|
| 真實 Gateway 串接驗收 | 本機缺 Docker 與 Foundry，本次只用假 Gateway 驗證畫面；需在 Base Sepolia 部署環境重跑 A1～A7 驗收（TODO「前端 gate」） |
| 錢包實測 | Privy 錢包與 Email 登入、切換網路、EOA 檢查，以及第二輪所有需要簽名的流程（出金、Exit、爭議、註冊、Gasless、Zap、證據下載），需在允許的來源網域實測 |
| 新版合約切換後重測 | 依 TODO，新版部署後重測 A4／A6／A7 |
| 主網條件 | timelock（D17）、合約審計、UUPS 升級門檻（D21）完成前，介面維持「測試網」標示，不宣稱可上線 |

## 6. 已知限制

- 本次改版只在假 Gateway（依 `Backend/src/api/routes/index.js` 的回應格式製作）上驗證；真實資料的邊界情況（大量憑證、重組、死信）仍需實測。
- 錢包登入流程沒有在本次驗證範圍內，相關程式邏輯沿用 V2，只改外觀。
- 首頁實測數據來自評估報告，若報告重跑後數字變動，需同步更新 `lang/home.ts`。

## 7. 第二輪（2026-10-14）：Settle402 主控台與資金功能

### 7.1 品牌與計畫名稱

| 項目 | 內容 |
|---|---|
| 產品名稱 | **Settle402**，中文副標「AI 微支付結算協定」。協議仍稱 x402 |
| 圖示 | 預留位置（虛線方框），正式圖示完成後只改 `js/components/brand/BrandIcon.tsx` |
| 計畫完整名稱 | 中英文完整名稱顯示於首頁主標下方、每頁頁尾、新頁面 `/about`、主控台側欄底部 |

### 7.2 版面架構（參考使用者提供的版面圖鑑）

| 之前（第一輪） | 之後（第二輪） |
|---|---|
| 全站同一條頂部導覽（總覽、入金、供應商、供應商後台、文件） | **官網＋主控台分離**：官網用頂部導覽（N02）；主控台用左側固定導覽（N01），可收合為圖示軌道，手機改抽屜（N07） |
| 帳戶總覽一頁塞入餘額、憑證、活動 | 總覽（P01）只放摘要；完整的憑證（P02 表格＋抽屜）與活動（P06）各自一頁 |
| 憑證用摺疊列（details／summary） | 資料表：可排序、可鍵盤操作，點一列從右側抽屜看明細 |
| 只有跨鏈入金一種入金 | 入金四種方式並列為分頁 |
| — | 每個資金操作右側都有步驟進度（P09），逐一標示簽名、Gateway、交易確認、Indexer 同步 |

整體視覺風格（色彩、字體）依使用者要求**先保留**；色彩改為集中在 CSS 變數，風格定案後一次替換。

### 7.3 新增頁面

| 頁面 | 功能 | 依據 |
|---|---|---|
| `/credentials` | 我付出的／我收到的憑證；明細含 §3 時間線、上鏈紀錄、爭議入口、簽名下載證據 | 規格 §3、§4（AuthQuery）、§5 |
| `/activity` | 鏈上活動時間軸 | §7、§10 |
| `/deposit`（改寫） | 錢包入金、免 gas 入金（EIP-3009＋代送）、跨鏈入金、Zap | §12、§13.2、§14 |
| `/withdraw` | 簽 WithdrawRequest → Gateway 簽出 proof → 自行送出或代送 → 同步；未送出的 proof 可接續 | §4、§7、§13.3 |
| `/exit` | 鏈上直接讀取 Exit 狀態；發起、倒數、領取、取消 | §3「Exit 與結算」 |
| `/disputes` | 爭議清單與明細；開啟爭議（保證金、72 小時窗口）；供應商提交證據；任何人觸發 autoResolve／resolveByTimeout | §6、D1～D3、D5 |
| `/provider-dashboard/settings` | 質押註冊、更新端點、暫停／恢復、解質押 | §1、§2（冷卻與爭議窗口） |
| `/provider-dashboard/evidence` | 簽 AuthQuery（`*`）匯出全部證據到本機檔案（2026-10-27 起：游標分頁、節流、簽名快到期時再簽一次、不完整時標示並可下載已取得的部分，見 §8） | §3、§11「Gateway 失聯」 |
| `/about` | 計畫完整名稱、研究目標、系統組成、計畫書預期與實測對照 | AGENTS.md、評估報告 §1 |

### 7.4 安全設計

- 送出任何交易或授權前，在鏈上核對 Gateway 回報的合約彼此一致（Vault 的 USDC、ExitManager／Registry／Router 指向的 Vault、Registry 的質押代幣與爭議合約、Circle 公布的 USDC）。不一致就停止，不送出任何交易。
- Gasless：nonce 標籤在前端自行計算，並以鏈上 `DepositRouter.depositNonce` 比對；USDC 的簽名 domain 必須就是 Vault 的 USDC。
- 授權（approve）一律恰好等於這次需要的金額，不做無上限授權。
- 出金：核對 Gateway 回傳的 proof 與申請內容（帳戶、金額、Vault、鏈、函式）一致才送出；proof 存在本機，關掉頁面後仍可接續送出。
- 唯讀檢視與合約錢包（D12）不能進行任何簽名操作。
- （2026-10-27 補充）上面的核對擋不住「整組一致的假合約」，Router 自己回報的 `vault()`／`usdc()` 也能偽造；有設定 `NEXT_PUBLIC_DEPLOYMENT` 時改以釘選值為準，見 §8。

### 7.5 驗證

| 項目 | 結果 |
|---|---|
| `npx tsc --noEmit` | 通過 |
| `npm test` | 117／117 通過（新增 19 項）。其中 4 項以後端的 `Backend/src/core/eip712.js`（ethers v6）交叉核對：WithdrawRequest、AuthQuery 的 digest 相同，前端簽的名後端驗得過；Gasless nonce 與 ReceiveWithAuthorization 與獨立實作一致。需先在 `Backend/` 執行 `npm ci`，否則這 4 項標為略過 |
| `npm run build` | 通過（20 條路由） |
| 瀏覽器（假 Gateway＋真實測試網合約） | 假 Gateway 的 `/meta` 回報真實的 Base Sepolia 部署位址，因此 Exit 與註冊頁的鏈上讀取是真的：Exit 視窗讀到 13 小時（3600＋43200 秒）、最低質押 10 USDC、地址的錢包餘額。17 個頁面在 375px 寬度沒有整頁水平捲動；抽屜、Esc、側欄收合、手機選單、Zap 報價互動正常 |
| 尚未驗證 | 所有需要錢包簽名的流程（本機沒有可用的錢包與測試網 ETH／USDC）；對真實 Gateway 的串接 |

## 8. 錯誤修正（2026-10-27，FIX_PLAN_2026-10-27 前端部分）

依根目錄 `FIX_PLAN_2026-10-27.md`（審查報告 `CODE_REVIEW_2026-10-27.md`）修正。只改既有頁面的行為與必要的狀態提示，沒有新增頁面或視覺改版。

### 8.1 釘選部署位址與 Gateway 停機時的鏈上退路（FP-2、F-2、N-11）

| 項目 | 內容 |
|---|---|
| 設定 | 公開環境變數 `NEXT_PUBLIC_DEPLOYMENT`（JSON）：`chainId`、`vault`、`exitManager`、`registry`、`dispute`、選填 `depositRouter`、`quoter`、`weth`，以及跨鏈的 `solver`、`sourceChainId`、`sourceDomain`、`sourceTokenMessenger`、`sourceRouter`、`sourceQuoter`、`irisUrl`。格式與來源見 `config/env.example`；格式錯誤是阻擋性的設定錯誤 |
| 有釘選、`/meta` 一致 | 照常運作；頁尾標示「合約位址已與建置時的釘選值核對」 |
| 有釘選、`/meta` 不符（或鏈不一致、內容無效） | 環境狀態「部署不符」等：停止業務資料與需要 Gateway 的操作，列出不同的位址；Exit、續送出金憑證與爭議的鏈上操作仍以釘選位址運作 |
| 有釘選、`/meta` 取不到 | 環境狀態「Gateway 停機」：Exit（查看／發起／領取／取消）、續送本機保存的出金憑證、爭議的鏈上查詢與操作（以爭議或憑證的 bytes32 編號直接讀鏈）改用釘選位址與公開 RPC；其餘需要 Gateway 的功能顯示停機 |
| Router 與 Quoter | Gasless 與 Zap 的 Router 必須等於 `depositRouter`；Zap 的獨立估價一律用 `quoter` |
| 跨鏈 | Gateway 回報的 Solver 與來源鏈設定必須等於釘選值；沒有釘選跨鏈欄位時停用跨鏈入金 |
| 未釘選 | 維持原行為，主控台每頁上方揭露「合約位址取自 Gateway 的 /meta」 |

### 8.2 其他修正

| 編號 | 頁面 | 修正 |
|---|---|---|
| FP-1、N-10 | `/provider-dashboard/evidence` | 組檔抽成 `libs/evidence-export.ts`；檔案加 `totalItems`、`complete`；與後端以共用 fixture（`Backend/test/fixtures/evidence-export-v1.json`）核對；刪除沒有使用的 `EvidencePage.raw` |
| F-7、F-4、N-9 | 同上 | 「等待上鏈」含 SENDING；游標分頁（舊版 Gateway 退回頁碼）、每頁 200、每分鐘 50 次以下、429 等待後重試同一頁；簽名滿 4 分鐘才請錢包再簽；未完成時不顯示「備份完成」，提供「下載已取得的部分」 |
| F-1、N-6、N-7 | `/deposit?method=zap` | 送出前逐欄位核對報價（一筆兌換、路徑頭尾與中段只經 WETH、費率檔位、ETH 數量、授權金額與對象、滑價），最少收到以釘選 QuoterV2 獨立估價核對；路徑由實際送出的 `swaps[0].path` 解碼顯示；沒有釘選 Quoter 時正式建置停用 Zap |
| FP-3、N-8 | `/deposit?method=crosschain` | 自行入帳不再依賴 Gateway：入金紀錄拿不到時用 sessionStorage 的雜湊，可手動輸入來源鏈雜湊；設定改用釘選值；另列指令列做法 |
| F-3 | 出金、證據下載 | 簽名時間戳以 `/meta` 的 serverTime 與取得時間校正本機時鐘 |
| F-5、F-6 | `/withdraw` | 代送確認後重試取收據，查不到顯示「已確認，等待節點同步」；未送出的憑證依身分與編號分開保存、可同時多張；代送逾時先查 `isNonceUsed` |
| F-8 | `/exit` | 進度只用這次 Exit 自己的發起與可領取時間 |
| F-9 | 入金、出金 | 代送輪詢與 `sameAddress`、`sleep` 共用 `libs/relay.ts` |
| FP-7 | `/providers` | `?p=` 的供應商不在第一頁時直接查詢；找不到時顯示「找不到這個供應商」，不改顯示其他供應商 |
| FP-10 | 所有簽名流程 | 帳戶型別未確認時不放行；切到目標鏈後先以 `eth_getCode` 確認是 EOA 才簽名（跨鏈入金與自行入帳也一樣） |
| 第二輪審查 | `/deposit?method=zap` | 滑價只用固定選項；WETH／USDC 讀 Router、小數位讀 `decimals()`；瀏覽器試算 20 條候選路徑，報價路徑不得比最佳少超過 0.5%；期限用校正後的時鐘 |
| 第二輪審查 | 主控台 | 有釘選時，Gateway 不符、鏈不一致或內容無效也保留 Exit、續送出金憑證與爭議的鏈上退路 |
| 第二輪審查 | `/provider-dashboard/evidence` | 簽名年齡以簽名時間戳對伺服器時間計算；重簽換帳戶即停止；網路錯誤或 5xx 重試一次 |
| C-1、C-2 | `/exit` | 新版 ExitManager：列出被挑戰的項目與可否釋放，預計領回依新公式，領取用 `finalizeExitWithRelease` |
| FP-4、FP-5、FP-6、FP-9 | 首頁、文件、供應商後台 | 首頁與審查頁宣稱一致；測試網驗證註明是以腳本與 SDK 完成；刪除不實的首頁部署資訊描述，頁尾顯示 timelock 揭露；「累計收益」註明含待上鏈 |

### 8.3 驗證

| 項目 | 結果 |
|---|---|
| `npm test` | 見 CHANGELOG 2026-10-27 |
| `npm run build` | 通過 |
| 尚未驗證 | 所有錢包簽名流程仍未以真實錢包實測（FE-ACC-02）；Gateway 停機模式、游標分頁與 `onChainStatus` 多值只以單元測試與型別檢查驗證，未對真實 Gateway 與測試網執行；Circle 證明服務的瀏覽器跨來源存取未驗證 |
