# 介面設計系統

> 2026-10-14 改版。取代先前的「Luminous Prism」與暖色高光、復古粗框等版本（`DESIGN_RECONSTRUCTION_REPORT.md` 為歷史紀錄）。

## 原則

- **金融產品的清楚與克制**：白色卡片放在淺灰頁面上、1px 細框、黑色主按鈕。不使用漸層、表情符號、裝飾動畫。
- **品牌色只用在少數地方**：橘色（`brand`）只用於標誌、目前所在的導覽與焦點外框。
- **狀態色只表示狀態**：綠＝完成／已確認；黃＝等待中；紅＝失敗或需要注意；藍＝進行中或唯讀資訊；灰＝中性。
- **資料誠實**：未知顯示「暫時無法取得」或「—」，不顯示 0；狀態只顯示協議定義的意義，不認得的值顯示「未知」。
- **數字可對齊**：金額、區塊、筆數使用等寬數字（`tabular-nums`）；地址與雜湊使用等寬字體並可複製。

## 色票（`tailwind.config.ts`）

| 名稱 | 值 | 用途 |
|---|---|---|
| `ink` | `#0B1220` | 主文字、主按鈕 |
| `text-secondary`／`text-muted` | `#4B5563`／`#6B7280` | 次要文字、說明 |
| `surface`／`surface-subtle`／`surface-muted` | `#FFF`／`#F7F8FA`／`#F1F3F6` | 卡片、頁面底色、強調底色 |
| `line`／`line-strong` | `#E6E8EC`／`#D5D9E0` | 分隔線、輸入框邊框 |
| `brand` | `#EA580C` | 標誌、目前位置、焦點 |

## 字體

Inter（英文與數字）、Noto Sans TC（中文）、JetBrains Mono（地址、雜湊、程式碼）。

## 元件類別（`css/globals.css`）

| 類別 | 用途 |
|---|---|
| `page` | 頁面內容容器（最寬 72rem） |
| `card`、`card-header`、`card-title`、`card-body`、`card-interactive` | 卡片 |
| `btn-primary`、`btn-secondary`、`btn-ghost`、`btn-brand`，尺寸 `btn-sm`／`btn-lg` | 按鈕 |
| `badge-neutral`／`-success`／`-warning`／`-danger`／`-info`／`-brand`，`dot` | 狀態標籤 |
| `input`、`segmented` | 輸入框、分段切換 |
| `eyebrow`、`label`、`link`、`address`、`stat-value`、`skeleton` | 文字與載入狀態 |

舊類別名稱（`porcelain-card`、`glass-card`、`btn-warm-primary` 等）在 `globals.css` 末段對應到新元件，供尚未改寫的地方使用；新程式請用上表的名稱。

## React 元件（`js/components/ui/`）

`StatusBadge`、`Stat`、`EmptyState`、`Pagination`、`AddressText`、`CopyButton`、`TxHashLink`、`Usdc`、`AddressAvatar`。

## 版型與頁面對照

| 頁面 | 版型 |
|---|---|
| `/` 首頁 | 產品說明＋即時部署資訊（`GET /meta`）＋實測數據＋運作方式＋原則＋現況與限制 |
| `/dashboard` 帳戶總覽 | 指標摘要（Vault 餘額）＋摺疊詳情（支付憑證）＋時間軸（鏈上活動） |
| `/provider-dashboard` 供應商後台 | 指標摘要（收益與可提領）＋摺疊詳情（收到的憑證） |
| `/providers` 供應商 | 主從詳情（左側清單＋搜尋，右側完整資料） |
| `/deposit` 跨鏈入金 | 左側表單、右側進度與最近紀錄 |
| `/docs/*`、`/blog` | 文件版面（左側目錄、內容、本頁目錄）；更新紀錄為時間軸 |
