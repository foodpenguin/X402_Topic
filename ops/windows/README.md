# Windows 常駐服務（測試網 soak）

讓 Base Sepolia 測試網的 Gateway、示範供應商、前端與 Cloudflare Tunnel 在這台 Windows 上常駐：開機不需要登入就會啟動，任何行程結束都會自動重啟，也不再依賴 Docker Desktop。

這份文件只涵蓋軟體層。硬體與電源（斷電後自動開機）、告警及故障注入不在範圍內。主網的 HA、RPO／RTO 屬於 TODO OPS-03 的主網門檻，這裡不處理。

## 架構

| 服務 | 內容 | 執行身分 | 位置 |
|---|---|---|---|
| `X402-Postgres` | PostgreSQL 16（官方 EDB 免安裝版），只聽 `127.0.0.1:25432`，`fsync` 開啟 | NetworkService | `D:\x402-svc\pgsql`、資料 `D:\x402-svc\pgdata` |
| `Memurai` | Redis 相容（Memurai Developer），只聽 `127.0.0.1:26379`，AOF 開啟 | 安裝程式預設 | `C:\Program Files\Memurai`，資料 `D:\x402-svc\memurai` |
| `X402-Indexer`／`X402-API`／`X402-Workers` | Gateway，`soak.js serve <名稱>` | 本人帳號 | `Backend/` |
| `X402-Provider` | 示範供應商（port 4021） | 本人帳號 | `Backend/` |
| `X402-Frontend` | `next start`（port 3000） | 本人帳號 | `frontend/` |
| `X402-Tunnel` | `cloudflared tunnel run x402` | 本人帳號 | `~/.cloudflared/config.yml` |
| `X402-Driver` | 測試網流量產生器（每 10 分鐘一輪），可以單獨停止 | 本人帳號 | `Backend/` |

- Node 服務以 [WinSW](https://github.com/winsw/winsw) v2.12 包裝：設定在 `D:\x402-svc\svc\<服務>.xml`，記錄在 `D:\x402-svc\logs\`（依大小輪替，各保留 8 份）。
- 失敗後依序在 10 秒、30 秒、60 秒後重啟，一小時後重新計數。
- X402-* 在遷移完成前是「停止＋手動啟動」（install 之後若重開機，不會自己在舊的資料庫上啟動，也不會和舊的登入排程搶 port 3000）；`migrate.ps1` 成功後才改為自動（延遲）啟動，`-Rollback` 會改回手動。
- 服務接手後（自動啟動）`soak.js start` 一律拒絕；`soak.js serve` 也會在 `soak.js start` 的行程還在時拒絕啟動，兩邊不會同時處理。
- Gateway 四個行程與 driver 透過 `soak.js serve` 啟動，和 `soak.js start` 用同一份設定（`procSpecs()`）。服務執行時 `soak.js start` 會拒絕，避免兩組 indexer／workers 同時處理事件與結算。
- 資料庫密碼放在 `D:\x402-svc\secrets`，只有本人、SYSTEM、Administrators 可讀；應用程式的設定仍在 `Backend/.env`（不進版控）。
- 所有埠都在作業系統的臨時埠範圍（49152–65535）之外，原因見 `Backend/docker-compose.test.yml` 的說明。
- **服務的 Postgres 時區設為 UTC**（`setup-postgres.ps1` 寫入設定，`install.ps1`／`migrate.ps1` 會檢查）。程式本身也會在每條連線一開始強制 session 時區為 UTC（`Backend/src/core/db.js` 的 `pgAdapterConfig`），伺服器設定是第二層保險，也讓手動查詢看到的時間與程式一致。Prisma 的 pg adapter 讀寫 `timestamptz` 都不帶時區：寫入送出不帶時區的 UTC 字串，讀取也把伺服器回傳的時間當成 UTC，而伺服器依 session 時區解讀與輸出。initdb 預設採用 Windows 的時區（Asia/Taipei），這時經 Prisma 寫入的時刻會早 8 小時、讀出的時刻會快 8 小時。

2026-12-01 第一次切換時就發生過：
- 切換後約 3 分鐘內，經 Prisma 寫入的 11 個時間值實際早了 8 小時，已改回正確值。
- 那段時間程式自己寫、自己讀，前後還算一致。但處理時，先把伺服器改成 UTC、讓連線重新連上，才去更正資料。在這個空檔，到期 worker 以正確的讀取看到錯誤（提早 8 小時）的期限，釋放了一張憑證（9cfe5ea7，上限 0.012 USDC）。帳本守恆、三方對帳一致；它的 3 次呼叫費用（0.003 測試 USDC）無法結算給供應商。
- 正確的處理順序是：先停止服務，再改時區並更正資料，最後才重新啟動。
- Docker 只留給整合測試（`npm run test:env:up`，127.0.0.1:15432／16379），不再承載常駐服務。

## 安裝與切換（一次）

所有腳本都是 PowerShell 5.1、UTF-8 BOM。以下用 `$ops` 代表 `D:\code\X402_Topic\ops\windows`。

1. 準備資料庫（不需要系統管理員）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\setup-postgres.ps1
   ```
2. 安裝服務（系統管理員）。最後會跳出視窗要求輸入 Windows 密碼（Microsoft 帳戶就是該帳戶的密碼，不是 PIN）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\install.ps1
   ```
3. 演練搬移（不需要系統管理員；soak 照常運作）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\migrate.ps1 -DryRun
   ```
4. 正式切換（系統管理員，停機約 5～10 分鐘）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\migrate.ps1
   ```
   流程：停止 soak 與舊的登入排程 → 從容器 `pg_dump`（備份留在 `D:\x402-svc\backup`）→ 還原 → 逐表比對筆數 → `Backend/.env` 改指向新資料庫（先備份）→ 由 PG 重建 Redis 並核對 → 依序啟動服務並改為自動啟動 → 健康檢查與三方對帳。
   進度寫在 `D:\x402-svc\migrate-state.json`。`.env` 切換前失敗會自動還原（刪掉這次建立的新資料庫、恢復排程、重新 `soak.js start`），可以直接重試；切換後失敗用 `-Rollback`。
   最後的健康檢查是 unhealthy 或三方對帳不一致時，不算完成（服務維持執行以便查看，腳本以失敗結束）。前置檢查沒過時不做任何變更，也不覆寫進度檔；上一次遷移停在切換之後時，必須先 `-Rollback` 才能重新遷移。

## 日常操作

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\services.ps1 status
```

- 更新 Backend 程式後（系統管理員）：`services.ps1 restart -Only X402-Indexer,X402-API,X402-Workers,X402-Provider,X402-Driver`
- 更新前端：先在 `frontend/` 執行 `npm run build`，再 `services.ps1 restart -Only X402-Frontend`
- 只停止流量產生器：`services.ps1 stop -Only X402-Driver`
- 停止或重啟 X402-API／X402-Provider 會連帶停止相依於它的服務；`restart` 會把它們一起啟動回來，`stop` 會列出來
- 遷移前 `start`／`restart` 會拒絕（舊的 soak 與登入排程還在）；`stop` 不受限制
- 修改 `common.ps1` 的服務清單或相依後，以系統管理員重跑 `install.ps1`：相依會直接套用；Memurai 只有在設定真的變更時才重啟
- 全部停止或啟動：`services.ps1 stop`、`services.ps1 start`
- 記錄：`D:\x402-svc\logs\<服務>.out.log`、`<服務>.err.log`；Postgres 在 `D:\x402-svc\pgdata\log`
- 健康與對帳：`node D:\code\X402_Topic\soak_check.js`，或 `node test/testnet/soak.js status`（含服務狀態）

## 回退

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\migrate.ps1 -Rollback
```

這個指令會停止 X402-* 服務並改回手動啟動、還原遷移前的 `Backend/.env`、恢復這次停用的登入排程，再用 `soak.js start` 回到 Docker 的資料庫。

注意：回退會回到**遷移當下**的 Docker 資料。遷移之後在新資料庫寫入的資料不會自動帶回去，回退前要先評估。Docker 的 volume 與 `D:\x402-svc\backup` 的 dump 至少保留兩週。

## 移除

先回退，或確認不再需要服務，再用系統管理員身分移除：

- 移除每個 X402-* 服務：`D:\x402-svc\svc\<服務>.exe uninstall`
- 移除 Postgres 服務：`D:\x402-svc\pgsql\bin\pg_ctl.exe unregister -N X402-Postgres`
- 移除 Memurai：從「應用程式」解除安裝

資料目錄 `D:\x402-svc\pgdata` 不會自動刪除。
