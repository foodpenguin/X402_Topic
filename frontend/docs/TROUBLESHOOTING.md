# 網頁無法執行 — 排查指南

## 1. GitHub 仍是舊版目錄（最常見）

若 `frontend/` 裡只有根目錄的 `page.tsx`、`layout.tsx`，**沒有** `app/` 資料夾，Next.js 14 會建置失敗。

**正確結構應包含：**

```
frontend/
  app/
    layout.tsx
    page.tsx
    login/
    ...
  index_html/
  css/
  js/
```

請將本機最新程式 push 到 GitHub，並刪除舊的 `frontend/page.tsx`、`frontend/layout.tsx`（若仍存在）。

## 2. Vercel Root Directory

必須設為 **`frontend`**（不是 repo 根目錄）。

## 3. 本機開發

```powershell
cd X402_Topic-main\frontend
npm install
npm run dev
```

瀏覽器開啟：**http://localhost:3000**（不是 8080）。

需先安裝 [Node.js LTS](https://nodejs.org/)（含 npm）。

## 4. VS Code 除錯

使用 **Next.js: debug (frontend)**，或手動執行 `npm run dev` 後開啟 port **3000**。

## 5. 重新部署

```powershell
git add .
git commit -m "fix: build and layout for Vercel"
git push origin main
```

到 Vercel → Deployments → 最新一筆 → 查看 **Build Logs**。
