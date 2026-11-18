# 使用 Vercel 部署（GitHub）

本專案為 Next.js 14，建議用 [Vercel](https://vercel.com) 連接 GitHub 自動部署，**不必**在本機長期執行 `npm run start`。

## 一、確認 GitHub 目錄結構

在 Vercel 建立專案時，**Root Directory** 要指到含 `package.json` 的 `frontend` 資料夾。

| 你的 GitHub repo 根目錄長相 | Vercel「Root Directory」填 |
|---------------------------|---------------------------|
| 直接就是 `frontend/`、`Chain/` 等 | `frontend` |
| 多一層 `X402_Topic-main/frontend/` | `X402_Topic-main/frontend` |

不確定時：在 GitHub 網頁打開 repo，找到 `package.json` 裡有 `"name": "x402-frontend"` 的那層路徑。

## 二、Vercel 後台設定（第一次）

1. 登入 [vercel.com](https://vercel.com)（建議用 **GitHub** 帳號）。
2. **Add New… → Project**。
3. **Import** 你的 GitHub repository。
4. **Configure Project**：
   - **Framework Preset**：Next.js（通常自動偵測）
   - **Root Directory**：`frontend`（或上表對應路徑）→ Edit → 選資料夾 → Continue
   - **Build Command**：`npm run build`（預設即可）
   - **Output Directory**：留空（Next.js 由 Vercel 處理）
   - **Install Command**：`npm install`（預設即可）
5. **Environment Variables**（選填，之後也可加）：

   | Name | 說明 |
   |------|------|
   | `NEXT_PUBLIC_PRIVY_APP_ID` | Privy 應用 ID（若已啟用登入） |
   | `NEXT_PUBLIC_API_BASE_URL` | 後端 API 網址（若有） |
   | `NEXT_PUBLIC_DEPLOYMENT` | 釘選的合約位址（JSON，單行；建議設定）。格式與來源見 `config/env.example`；沒有 `quoter` 時正式建置停用同鏈 Zap；跨鏈的來源鏈寫在 `sources` 陣列（可多條），某條沒有 `quoter` 時停用那條的跨鏈 Zap（舊的 `sourceQuoter` 等單一欄位仍可讀，不可與 `sources` 並存） |

6. 按 **Deploy**，約 1–3 分鐘後會得到 `https://xxx.vercel.app`。

## 三、之後更新網站

```bash
git add .
git commit -m "更新說明"
git push origin main
```

Push 到 GitHub 後，Vercel 會**自動**重新 build 與部署（Production 分支通常是 `main`）。

## 四、自訂網域（選填）

Vercel 專案 → **Settings → Domains** → 加入你的網域並依畫面設定 DNS。

## 五、Privy / 錢包（若使用）

1. 到 [Privy Dashboard](https://dashboard.privy.io) 開啟你的 App。
2. **Allowed domains** 加入：
   - `https://你的專案.vercel.app`
   - 自訂網域（若有）
3. 環境變數 `NEXT_PUBLIC_PRIVY_APP_ID` 必須與 Dashboard 一致。

## 六、常見錯誤

| 現象 | 處理方式 |
|------|----------|
| Build 找不到 `package.json` | Root Directory 改為正確的 `frontend` 路徑 |
| 404 或樣式全壞 | 確認 Root Directory 不是 repo 根目錄（除非 frontend 就在根目錄） |
| 圖片 `/images/...` 404 | 靜態檔請放在 `frontend/public/images/` 再 push |
| `npm run build` 失敗 | 在本機 `cd frontend` 執行 `npm install && npm run build` 看錯誤訊息 |

## 七、靜態資源路徑

請把要公開的檔案放在 **`frontend/public/`** 下，例如：

- `public/images/logo.png` → 網址 `/images/logo.png`
- `public/fonts/...` → `/fonts/...`

> 勿依賴 Windows 資料夾「捷徑／junction」；Vercel 在 Linux 上建置，連結不會生效。

## 八、本機僅用於開發

```bash
cd frontend
npm install
npm run dev
```

正式對外網址以 **Vercel 提供的 URL** 為準，無需在本機執行 `npm run start` 給他人存取。
