# 介面設計系統

> 2026-10-14 改版，同日第二輪加入 Settle402 品牌、官網／主控台兩種版面與資金操作頁。取代先前的「Luminous Prism」與暖色高光、復古粗框等版本（`DESIGN_RECONSTRUCTION_REPORT.md` 為歷史紀錄）。
> 整體視覺風格尚未定案：目前的色彩與字體是暫定值，集中在一個地方，方便之後整套更換（見「色票」）。

## 品牌

| 項目 | 內容 | 位置 |
|---|---|---|
| 產品名稱 | **Settle402** | `lang/zh-TW.ts` 的 `brand.name` |
| 中文副標 | AI 微支付結算協定 | `brand.tagline` |
| 計畫完整名稱 | 基於區塊鏈之 AI 微支付系統設計：結合 x402 協議與跨鏈即時資金結算機制<br>Design of a Blockchain-Based AI Micropayment System: Integrating the x402 Protocol with Cross-Chain Real-Time Fund Settlement Mechanisms | `project.titleZh`／`titleEn`；顯示於首頁主標下方、每頁頁尾、`/docs/about`、主控台側欄底部 |
| 圖示 | **預留位置**（虛線方框），正式圖示完成後只需改 `js/components/brand/BrandIcon.tsx` | 導覽列、側欄、登入頁、頁尾 |

協議本身仍稱 x402；Settle402 是建立在其上的結算服務、合約與介面的名稱。

## 原則

- **金融產品的清楚與克制**：白色卡片放在淺灰頁面上、1px 細框、黑色主按鈕。不使用漸層、表情符號、裝飾動畫。
- **品牌色只用在少數地方**：橘色（`brand`）只用於目前所在的導覽與焦點外框。
- **狀態色只表示狀態**：綠＝完成／已確認；黃＝等待中；紅＝失敗或需要注意；藍＝進行中或唯讀資訊；灰＝中性。
- **資料誠實**：未知顯示「暫時無法取得」或「—」，不顯示 0；狀態只顯示協議定義的意義，不認得的值顯示「未知」。
- **文字精簡**：頁面只放操作與判斷需要的文字（金額、期限、限制、錯誤原因）；原理與背景說明放在文件區，不在頁面上重複。
- **每一步分開呈現**：錢包簽名、Gateway 回應、交易確認、Indexer 同步是不同的事，進度上逐一標示。
- **數字可對齊**：金額、區塊、筆數使用等寬數字（`tabular-nums`）；地址與雜湊使用等寬字體並可複製。

## 色票（`css/globals.css` 的 `:root`）

色彩只定義在 `globals.css` 開頭的 `--c-*` 變數（RGB 三元組），`tailwind.config.ts` 以 `rgb(var(--c-*) / <alpha>)` 引用。
**要換整體風格時只改這一段**，元件與頁面不需要動。

| 變數 | 目前的值 | 用途 |
|---|---|---|
| `--c-ink`／`--c-ink-soft` | `#0B1220`／`#1F2937` | 主文字、主按鈕 |
| `--c-text-secondary`／`--c-text-muted` | `#4B5563`／`#6B7280` | 次要文字、說明 |
| `--c-surface`／`-subtle`／`-muted` | `#FFF`／`#F7F8FA`／`#F1F3F6` | 卡片、頁面底色、強調底色 |
| `--c-line`／`--c-line-strong` | `#E6E8EC`／`#D5D9E0` | 分隔線、輸入框邊框 |
| `--c-brand`／`-soft`／`-line` | `#EA580C`／`#FFF4ED`／`#FED7C3` | 目前位置、焦點、選取列 |

狀態色（綠、黃、紅、藍）沿用 Tailwind 色板，定義在 `.badge-*`。版面尺寸變數：`--sidebar-w`（240px）、`--sidebar-w-collapsed`（64px）、`--topbar-h`（56px）。

## 字體

Inter（英文與數字）、Noto Sans TC（中文）、JetBrains Mono（地址、雜湊、程式碼）。

## 版面架構（參考版面圖鑑）

| 區域 | 架構 | 說明 |
|---|---|---|
| 官網 | N02 頂部橫向導覽 | 產品／供應商／文件（關於本計畫與更新紀錄在文件內）；右側網路狀態、「進入主控台」、錢包 |
| 主控台 | N01 左側固定導覽（可收合為 N04 圖示軌道），手機為 N07 抽屜 | 側欄分「帳戶／資金／供應商」三組；頂列顯示目前位置、網路狀態、錢包 |

| 頁面 | 內頁排列 |
|---|---|
| `/dashboard` 總覽 | P01 指標儀表板：餘額 → 最近憑證（表格）＋鏈上活動（時間軸） |
| `/credentials` 支付憑證 | P02 資料表格＋右側明細抽屜（420px） |
| `/activity` 鏈上活動 | P06 事件時間軸 |
| `/deposit`、`/withdraw`、`/exit`、`/provider-dashboard/settings`、`/provider-dashboard/evidence` | P08 單頁表單＋P09 步驟進度（右側欄） |
| `/disputes` 支付爭議 | P03 清單＋明細分割 |
| `/providers` 供應商目錄 | P03 清單＋明細分割 |
| `/docs/*`（含關於本計畫、更新紀錄） | P13 文件閱讀型 |

## 互動

| 互動 | 行為 |
|---|---|
| 側欄收合 | 桌面版可收合為 76px 圖示軌道（icon 不縮小，仍為 20px），偏好記在 localStorage；收合後文字仍保留給螢幕閱讀器 |
| 手機抽屜 | 頂列按鈕開啟；換頁、Esc、點遮罩關閉；開啟時鎖定頁面捲動 |
| 資料表 | 欄位可排序（只作用於目前這一頁）；列可用滑鼠或鍵盤（Tab＋Enter）開啟明細；過寬時只在表格內捲動 |
| 明細抽屜 | 右側滑出；Esc 或點遮罩關閉；開啟時焦點移入，關閉後回到原位置 |
| 步驟進度 | 每一步獨立顯示等待中／進行中／完成／失敗／略過，並附交易連結；失敗時顯示可行的下一步 |
| 唯讀檢視 | `?address=` 在主控台換頁時保留；所有需要簽名的按鈕停用並說明原因 |
| 文件閱讀 | 右側目錄依捲動位置標示目前段落；錨點平滑捲動；頂端與底部有上一篇／下一篇；往下捲後出現「回到頂端」；程式碼區塊有複製按鈕 |
| 動畫 | 只有抽屜、遮罩與按鈕的淡入（≤0.2 秒）；`prefers-reduced-motion` 時關閉，平滑捲動也停用 |

## 元件類別（`css/globals.css`）

| 類別 | 用途 |
|---|---|
| `page` | 頁面內容容器（最寬 72rem） |
| `card`、`card-header`、`card-title`、`card-body`、`card-interactive` | 卡片 |
| `btn-primary`、`btn-secondary`、`btn-ghost`、`btn-brand`，尺寸 `btn-sm`／`btn-lg` | 按鈕 |
| `badge-neutral`／`-success`／`-warning`／`-danger`／`-info`／`-brand`，`dot` | 狀態標籤 |
| `input`、`segmented` | 輸入框、分段切換 |
| `table-wrap`、`data-table`、`sort-button` | 資料表 |
| `step-index` | 步驟編號 |
| `brand-icon-slot` | 品牌圖示的預留位置 |
| `eyebrow`、`label`、`link`、`address`、`stat-value`、`skeleton` | 文字與載入狀態 |

舊類別名稱（`porcelain-card`、`glass-card`、`btn-warm-primary` 等）在 `globals.css` 末段對應到新元件；新程式請用上表的名稱。

## React 元件

| 位置 | 元件 |
|---|---|
| `js/components/ui/` | `StatusBadge`、`Stat`、`EmptyState`、`Pagination`、`AddressText`、`CopyButton`、`TxHashLink`、`Usdc`、`AddressAvatar`、`Drawer` |
| `js/components/tx/` | `FlowSteps`、`useActionGate`、`AmountField` |
| `js/components/brand/` | `BrandIcon`、`BrandMark` |
| `js/components/console/` | `ConsoleShell` |
| `js/components/docs/` | `DocsLayout`、`DocSection`、`DocTable`、`Code`、`CodeBlock`、`SettlementTimeline` |
