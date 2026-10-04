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
| `tailwind.config.ts` | 轉發至 `plugins/tailwind.config.ts` |
| `.gitignore` | Git 忽略規則 |
| `.env.example` | 環境變數範本（複製為 `.env.local`） |

## 完整目錄樹

```
frontend/
├── app/                      # Next.js 路由（re-export index_html）
│   ├── layout.tsx
│   ├── page.tsx              → index_html/home
│   ├── login/
│   ├── providers/
│   ├── dashboard/
│   ├── deposit/
│   ├── provider-dashboard/
│   ├── docs/ (+ whitepaper, audit, api)
│   └── blog/
├── index_html/               # 頁面實作（依路由分資料夾）
│   ├── layout.tsx
│   ├── home/
│   ├── login/
│   ├── providers/
│   ├── dashboard/
│   ├── provider-dashboard/
│   ├── docs/
│   └── blog/
├── css/                      # 全域樣式
├── js/
│   ├── components/           # Navbar, Footer, PageShell, PageHeader
│   └── data/                 # 靜態資料（home, providers, blog）
├── lang/                     # 文案（zh-TW.ts, pages.ts）
├── libs/                     # 工具函式（cn.ts）
├── plugins/                  # Tailwind、PostCSS
├── config/                   # Next 設定、env 範本
├── docs/                     # 專案說明文件
├── fonts/ | images/ | uploads/
└── public/                   # 靜態資源 junction
```

## 路由對照

| URL | 頁面檔案 |
|-----|----------|
| `/` | `index_html/home/page.tsx` |
| `/login` | `index_html/login/page.tsx` |
| `/providers` | `index_html/providers/page.tsx` |
| `/dashboard` | `index_html/dashboard/page.tsx` |
| `/deposit` | `index_html/deposit/page.tsx`（跨鏈入金；元件 `js/components/deposit/CrossChainDeposit.tsx`） |
| `/provider-dashboard` | `index_html/provider-dashboard/page.tsx` |
| `/docs` | `index_html/docs/page.tsx` |
| `/docs/whitepaper` | `index_html/docs/whitepaper/page.tsx` |
| `/docs/audit` | `index_html/docs/audit/page.tsx` |
| `/docs/api` | `index_html/docs/api/page.tsx` |
| `/blog` | `index_html/blog/page.tsx` |

## 新增頁面

1. 在 `index_html/<路由>/page.tsx` 建立頁面
2. 在 `app/<路由>/page.tsx` 加入 `export { default } from '...'`
3. 在 `lang/pages.ts` 補上標題與描述

## 跨鏈入金（2026-10-04 新增）

| 位置 | 內容 |
|------|------|
| `libs/crosschain/index.ts` | 純函式：金額解析、hookData 編碼、intentId、進度步驟、合約 ABI |
| `libs/crosschain/proof.ts` | 直接向 Circle 的證明服務取得訊息與證明（Gateway 停機時的退路） |
| `libs/api/crosschain.ts` | `/crosschain/*` 端點與回應檢查 |
| `libs/hooks/useCrossChain.ts` | 設定、報價、單筆進度、清單的查詢 hooks |
| `js/components/deposit/CrossChainDeposit.tsx` | 入金頁的表單、進度與自行入帳 |
| `libs/__tests__/crosschain.test.mjs` | 上述純函式與回應檢查的單元測試 |

規則與狀態語意見 `Backend/docs/Protocol_Spec_v3.md` §12 與 `Backend/docs/API_v3_Frontend_Contract.md`。
