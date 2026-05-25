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
