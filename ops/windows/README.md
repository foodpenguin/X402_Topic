# Windows 常駐服務（測試網）

讓 Base Sepolia 測試網的 Gateway、示範供應商、前端與 Cloudflare Tunnel 在這台 Windows 上常駐：服務開機不需要登入就會啟動，行程結束會自動重啟，不依賴 Docker Desktop。另有選用的代管代理服務 `X402-Agent`（見「代理服務」一節）。

這份文件只涵蓋軟體層：不含硬體與電源（斷電後自動開機）、告警、故障注入，也不含主網的高可用與備援設計。

以下命令中的 `$repo` 代表 repo 的根目錄（例如先執行 `$repo = '<repo 路徑>'`）。腳本以自己所在的位置找 repo，所以 repo 放在哪裡都可以；服務的資料與設定一律在 `D:\x402-svc`（寫在 `common.ps1`）。所有腳本都是 PowerShell 5.1、UTF-8 BOM。

## 架構

### 服務與連線

下圖回答「這台主機上跑哪些服務、它們彼此連到哪裡、從外部進來的路在哪」。箭頭是連線方向；圖中省略 X402-Provider 與 X402-Driver 讀鏈的連線，以及各服務的日誌。

```mermaid
flowchart TB
    EXT["外部網路（Cloudflare）"]
    RPC["區塊鏈 RPC（外部）"]
    subgraph HOST["Windows 主機"]
        TUN["X402-Tunnel"]
        FE["X402-Frontend（3000）"]
        AGT["X402-Agent（4040）"]
        API["X402-API（3001）"]
        BG["Indexer 與 Workers"]
        PRV["X402-Provider（4021）"]
        DRV["X402-Driver"]
        PG[("X402-Postgres（25432）")]
        RD[("Memurai（26379）")]
    end

    EXT -->|"請求經 Cloudflare"| TUN
    TUN -->|"前端主機名稱"| FE
    TUN -->|"agent 主機名稱"| AGT
    AGT -->|"GATEWAY_URL 讀取"| API
    AGT -->|"x402_agent 資料庫"| PG
    API -->|"Gateway 資料庫"| PG
    BG -->|"Gateway 資料庫"| PG
    API -->|"限流、餘額快照"| RD
    BG -->|"餘額快照投影"| RD
    PRV -->|"用量回報"| API
    DRV -->|"測試流量"| API
    DRV -->|"測試流量"| PRV
    API & BG & AGT -->|"讀鏈"| RPC
```

- 括號內是 port。X402-Indexer 與 X402-Workers 是兩個服務，圖中合成一塊；它們和 X402-Driver 都不監聽 port。
- X402-Tunnel 只對 Cloudflare 發起出站連線；哪個主機名稱轉到哪個本機 port 由 `%USERPROFILE%\.cloudflared\config.yml` 的 `ingress` 決定（不在 repo，本文件只記錄代理服務那一條，見「Cloudflare Tunnel」）。
- X402-Workers 另外連 Circle 的證明服務，並對目標鏈與來源鏈送交易、查事件；X402-Indexer 讀鏈。這些外部連線都是出站。
- X402-Postgres 是同一個 PostgreSQL 實例上的兩個 database：Gateway 的與 `x402_agent`（代理服務專用，見「代理服務」）。

### Port

| 服務 | Port | 說明 |
|---|---|---|
| `X402-Postgres` | 25432 | 只聽 127.0.0.1 |
| `Memurai` | 26379 | 只聽 127.0.0.1 |
| `X402-Agent` | 4040 | 只聽 127.0.0.1（程式固定，不可設定）；對外只經 Tunnel |
| `X402-Frontend` | 3000 | |
| `X402-API` | 3001 | 3001 是預設值，實際由 `Backend/.env` 的 `PORT` 決定 |
| `X402-Provider` | 4021 | 示範供應商 |
| `X402-Indexer`、`X402-Workers`、`X402-Driver`、`X402-Tunnel` | 無 | 不監聽，只有出站連線 |

- 只在本機：Postgres、Memurai、X402-Agent。代理服務的跨主機連線只有出站，外部要連它只能經 Tunnel。
- Gateway 的營運端點（`/v1/admin/...`）需要 `X-Admin-Api-Key` 標頭；金鑰設定在 `Backend/.env`，未設定時這些端點一律不可用。

### 服務清單

| 服務 | 內容 | 執行身分 | 位置 |
|---|---|---|---|
| `X402-Postgres` | PostgreSQL（免安裝版），只聽 `127.0.0.1:25432`，`fsync` 開啟，時區 UTC | NetworkService | `D:\x402-svc\pgsql`、資料 `D:\x402-svc\pgdata` |
| `Memurai` | Redis 相容（Memurai Developer），只聽 `127.0.0.1:26379`，AOF 開啟 | 安裝程式預設 | `C:\Program Files\Memurai`，資料 `D:\x402-svc\memurai` |
| `X402-Indexer`、`X402-API`、`X402-Workers` | Gateway，由 `Backend/test/testnet/soak.js serve <名稱>` 啟動 | 本人帳號 | `Backend/` |
| `X402-Provider` | 示範供應商（port 4021） | 本人帳號 | `Backend/` |
| `X402-Frontend` | `next start -p 3000 -H 0.0.0.0` | 本人帳號 | `frontend/` |
| `X402-Tunnel` | `cloudflared tunnel run x402` | 本人帳號 | `%USERPROFILE%\.cloudflared\config.yml` |
| `X402-Driver` | 測試網流量產生器（每 10 分鐘一輪），可以單獨停止 | 本人帳號 | `Backend/` |
| `X402-Agent` | 代管的代理服務（MCP 加 OAuth，port 4040，只綁 `127.0.0.1`），有自己的 database；預設手動啟動，不屬於下面的 Gateway 遷移 | 本人帳號 | `Backend/agent-service/`、設定在 `D:\x402-svc\secrets\agent.env` |

- 前置檔案（腳本不會自己下載）：`D:\x402-svc\pgsql`（PostgreSQL 的 bin 與函式庫）、`D:\x402-svc\downloads\winsw\WinSW.NET461.exe`、`D:\x402-svc\downloads\memurai\Memurai-Developer-v4.1.2.msi`（`install.ps1` 會核對 SHA256）。
- Node 服務以 [WinSW](https://github.com/winsw/winsw) 包裝：設定在 `D:\x402-svc\svc\<服務>.xml`，記錄在 `D:\x402-svc\logs\`（依大小輪替，各保留 8 份）。
- 失敗後依序在 10 秒、30 秒、60 秒後重啟，一小時後重新計數。
- X402-* 在遷移完成前是「停止＋手動啟動」：`install.ps1` 之後若重開機，服務不會自己在舊的資料庫上啟動，也不會和舊的登入排程搶 port 3000。`migrate.ps1` 成功後才改為自動（延遲）啟動，`-Rollback` 改回手動。
- Gateway 的四個行程與 driver 透過 `soak.js serve` 啟動，和 `soak.js start` 用同一份設定。服務執行時 `soak.js start` 會拒絕，`soak.js serve` 也會在 `soak.js start` 的行程還在時拒絕，避免兩組 indexer／workers 同時處理事件與結算。
- X402-Agent 不在 `common.ps1` 的 `$NodeServices` 裡，所以 `migrate.ps1` 的切換與 `-Rollback` 不會碰它，也不會把它改成自動啟動。
- 資料庫密碼放在 `D:\x402-svc\secrets`，只有本人、SYSTEM、Administrators 可讀；Gateway 的應用程式設定仍在 `Backend/.env`（不進版控）。
- 所有埠都在作業系統的臨時埠範圍（49152–65535）之外，原因見 `Backend/docker-compose.test.yml` 的說明。
- Docker 只留給整合測試（`npm run test:env:up`，127.0.0.1:15432／16379），不承載常駐服務。
- **服務的 Postgres 時區必須是 UTC**（`setup-postgres.ps1` 寫入設定，`install.ps1`、`migrate.ps1`、代理服務的腳本都會檢查）。程式本身也會在每條連線一開始強制 session 時區為 UTC，伺服器設定是第二層保險，也讓手動查詢看到的時間與程式一致。原因：Prisma 的 pg adapter 讀寫 `timestamptz` 都不帶時區，伺服器的時區不是 UTC 時，經 Prisma 寫入的時刻會偏移。若時區設定需要更正，順序是先停止全部服務，再改時區並更正資料，最後才重新啟動；否則在更正期間，worker 會以錯誤偏移的期限判斷到期。

## 安裝與切換（Gateway，一次）

1. 準備資料庫（不需要系統管理員）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\setup-postgres.ps1"
   ```
2. 安裝服務（系統管理員）。最後會跳出視窗要求輸入 Windows 密碼（Microsoft 帳戶就是該帳戶的密碼，不是 PIN）；密碼不寫入任何檔案：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\install.ps1"
   ```
   重跑安全：已存在的服務只更新設定。加 `-SkipAccount` 會略過執行身分的設定（不跳出密碼視窗）；加 `-Only <服務>` 只處理指定的服務。
3. 演練搬移（不需要系統管理員；舊的 soak 照常運作）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\migrate.ps1" -DryRun
   ```
4. 正式切換（系統管理員，停機約數分鐘）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\migrate.ps1"
   ```
   流程：停止舊的 soak 與登入排程 → 從 Docker 容器 `pg_dump`（備份留在 `D:\x402-svc\backup`）→ 還原到服務的 Postgres → 逐表比對筆數 → `Backend/.env` 改指向新資料庫（先備份）→ 由 PostgreSQL 重建 Redis 投影並核對 → 依序啟動服務並改為自動啟動 → 健康檢查與三方對帳。整份資料搬移，含未完成的交易、爭議與 Exit，不清庫。
   進度寫在 `D:\x402-svc\migrate-state.json`。`.env` 切換前失敗會自動還原（刪掉這次建立的新資料庫、恢復排程、重新 `soak.js start`），可以直接重試；切換後失敗用 `-Rollback`。最後的健康檢查是 unhealthy 或三方對帳不一致時，不算完成（服務維持執行以便查看，腳本以失敗結束）。前置檢查沒過時不做任何變更，也不覆寫進度檔；上一次遷移停在切換之後時，必須先 `-Rollback` 才能重新遷移。

## 日常操作

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\services.ps1" status
```

`status` 不需要系統管理員，會列出各服務的狀態、啟動類型與執行帳號、Gateway 的 `/v1/health`，X402-Agent 執行時另外顯示 `/healthz`。`start`、`stop`、`restart` 需要系統管理員。

- 更新 Backend 程式後：`services.ps1 restart -Only X402-Indexer,X402-API,X402-Workers,X402-Provider,X402-Driver`
- 更新前端：先在 `frontend/` 執行 `npm run build`，再 `services.ps1 restart -Only X402-Frontend`
- 只停止流量產生器：`services.ps1 stop -Only X402-Driver`
- 停止或重啟 X402-API／X402-Provider 會連帶停止相依於它的服務；`restart` 會把它們一起啟動回來，`stop` 會列出來
- 遷移前 `start`／`restart` 會拒絕 Gateway 的服務（`Backend/.env` 仍指向 Docker 的資料庫）；`stop` 不受限制
- 修改 `common.ps1` 的服務清單或相依後，以系統管理員重跑 `install.ps1`：相依會直接套用；Memurai 只有在設定真的變更時才重啟。只想處理某幾個服務時加 `-Only <服務>`：略過 Postgres 與 Memurai，也不改動其他服務的執行身分
- 全部停止或啟動：`services.ps1 stop`、`services.ps1 start`（X402-Agent 只有在已改為自動啟動時才包含在內；否則用 `-Only X402-Agent`）
- 記錄：`D:\x402-svc\logs\<服務>.out.log`、`<服務>.err.log`；Postgres 在 `D:\x402-svc\pgdata\log`
- Gateway 的健康與對帳：`node test/testnet/soak.js status`（在 `Backend/` 執行；含服務狀態）

## 回退

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\migrate.ps1" -Rollback
```

這個指令（系統管理員）停止 X402-* 服務並改回手動啟動、還原遷移前的 `Backend/.env`、恢復這次停用的登入排程，再用 `soak.js start` 回到 Docker 的資料庫。

回退會回到**遷移當下**的 Docker 資料；遷移之後在新資料庫寫入的資料不會自動帶回去，回退前要先評估。Docker 的 volume 與 `D:\x402-svc\backup` 的 dump 建議至少保留兩週。

## 移除

先回退，或確認不再需要服務，再用系統管理員身分移除：

- 移除每個 X402-* 服務：`D:\x402-svc\svc\<服務>.exe uninstall`
- 移除 Postgres 服務：`D:\x402-svc\pgsql\bin\pg_ctl.exe unregister -N X402-Postgres`
- 移除 Memurai：從「應用程式」解除安裝

資料目錄 `D:\x402-svc\pgdata` 不會自動刪除。

## 代理服務（X402-Agent）

代管的代理服務（MCP 加 OAuth 2.1，`Backend/agent-service/`）。這一節只說部署與營運；服務本身的端點、設定項目與資料表以 [`Backend/agent-service/README.md`](../../Backend/agent-service/README.md) 為準。

- **與 Gateway 分開**：`X402-Postgres` 裡另一個 database `x402_agent`、專用帳號 `x402_agent`（時區 UTC、非超級使用者，只有這個帳號與 `postgres` 能連線），不碰 Gateway 的 database。設定不讀 `Backend/.env`：資料庫連線在 `D:\x402-svc\secrets\agent-db.env`（`DATABASE_URL`，由 `setup-agent-db.ps1` 產生，不手動編輯），其餘設定在 `D:\x402-svc\secrets\agent.env`；服務以 `node --env-file` 依序讀兩個檔。
- **預設手動啟動**：`install.ps1` 註冊後是「停止＋手動」。完成設定、首次啟動驗證後，才依下面的步驟改成自動（延遲）啟動。`services.ps1` 不帶 `-Only` 的 `start`／`stop`／`restart` 只在它已是自動啟動時才把它算進「全部」。
- **監聽**：只綁 `127.0.0.1:4040`（程式固定，不可設定；4040 在臨時埠範圍之外）。對外只經 Cloudflare Tunnel。
- **執行身分**：和其他 X402-* 一樣是本人帳號（`install.ps1` 的密碼視窗）；`secrets` 資料夾只有本人、SYSTEM、Administrators 可讀。

| 檔案（`ops/windows/`） | 用途 | 需要系統管理員 |
|---|---|---|
| `setup-agent-db.ps1` | 建立資料庫與帳號、產生 `agent-db.env`、複製設定範本；`-Domain` 先填掉範本裡的 `<網域>`；`-NewMasterKey [-MasterKeyFormat hex\|base64]`（預設 hex）產生主金鑰檔；`-DryRun` | 否 |
| `install.ps1 -Only X402-Agent` | 註冊（或更新設定）X402-Agent，不碰其他服務 | 是 |
| `update-agent.ps1` | 停止 → 備份 → `prisma migrate deploy` → 啟動 → 健康檢查；`-DryRun`、`-SkipBackup`、`-NoStart` | 是（`-DryRun` 不用） |
| `backup-agent.ps1` | `pg_dump` 備份；`-Restore <dump> -Yes` 還原 | 否（還原前服務要先停止） |
| `agent-firewall.ps1` | 可選的網路加強（見後面）；`enable`／`disable`／`status`，`-DryRun` | `enable`、`disable` 要 |
| `agent.env.example`、`agent-lib.ps1` | 設定範本、共用函式 | |

### 為什麼 migration 不在服務啟動前自動執行

服務失敗時 WinSW 會在 10／30／60 秒後自動重啟。若每次啟動前都跑 `prisma migrate deploy`，schema 變更會在重啟循環裡反覆執行，沒有機會先備份，也無法在出錯時停手；舊版程式也可能在已升級的 schema 上運作。所以 migration 是獨立的一步：`update-agent.ps1` 先停服務、先備份，migration 成功才啟動。另一個結果是：設定或資料庫有問題時服務會失敗重啟，這時 `services.ps1 start`／`restart` 會先檢查設定（缺檔、必填變數沒設定、`<…>` 佔位符沒填、`MASTER_KEY_FILE`／`VAPID_KEY_FILE` 指向的檔案不存在），不讓它進入重啟循環。

### 安裝與首次啟動

1. 安裝相依套件（本人帳號，不是系統管理員；要含 devDependencies，因為 `prisma` 在裡面）：
   ```powershell
   cd "$repo\Backend\agent-service"
   npm ci
   ```
2. 建立資料庫、密碼檔與設定檔（不需要系統管理員；可以先加 `-DryRun`）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\setup-agent-db.ps1" -Domain <你的網域>
   ```
3. 編輯 `D:\x402-svc\secrets\agent.env`，把 `<…>` 佔位符填完（`CONSOLE_ORIGIN`、`CONSOLE_AUTHORIZE_URL` 依前端的網域與授權頁路徑）。範本的「必填」區已列出 `main()` 一律要求的變數：`PUBLIC_BASE_URL`、`CONSOLE_ORIGIN`、`CONSOLE_AUTHORIZE_URL`、`MASTER_KEY_FILE`（範本填的是 `D:\x402-svc\secrets\agent-master.key`）、`GATEWAY_URL`（含 `/v1`，範本是 `http://127.0.0.1:3001/v1`）、`RPC_URL`、`VAULT_ADDRESS`、`REGISTRY_ADDRESS`（後兩者取自 `foundry/deployments/84532.json` 的 `contracts.vault`、`contracts.registry`）。啟用 Web Push 另需取消範本裡 `VAPID_KEY_FILE` 與 `VAPID_SUBJECT` 的註解並填值。每個變數的說明、預設值與範圍見代理服務 README 的設定表。
4. 主金鑰與 VAPID 金鑰：主金鑰可以用 `setup-agent-db.ps1 -NewMasterKey [-MasterKeyFormat hex|base64]` 產生（32 位元組隨機值，**絕不覆蓋既有的檔案**）。VAPID 金鑰由 `Backend/agent-service` 的 `node scripts/gen-vapid.js <輸出檔>` 產生（建議路徑 `D:\x402-svc\secrets\agent-vapid.key`）；之後重跑 `setup-agent-db.ps1` 會補上 ACL。**產生後馬上依「備份」一節把它們另存**。
5. 註冊服務（系統管理員；會跳出視窗要你的 Windows 密碼，只套用到 X402-Agent）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\install.ps1" -Only X402-Agent
   ```
6. 套用 migration 並啟動（系統管理員）。先 `-DryRun`（不需要系統管理員，唯讀）確認設定與 migration 狀態：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\update-agent.ps1" -DryRun
   powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\update-agent.ps1"
   ```
7. 本機驗證：
   ```powershell
   Invoke-RestMethod http://127.0.0.1:4040/healthz                      # ok = True
   curl.exe -i -H "Host: evil.example" http://127.0.0.1:4040/healthz    # 421（Host 檢查）
   ```
8. 設定 Cloudflare Tunnel（下一節），再從外部網路驗證（不要在這台主機上，以免繞過 Tunnel）：
   ```
   curl -i https://agent.<網域>/.well-known/oauth-protected-resource/mcp   # 200，resource 等於 MCP_RESOURCE_URL
   curl -i -X POST https://agent.<網域>/mcp                                # 401，帶 WWW-Authenticate: Bearer resource_metadata=...
   ```
9. 全部驗證過後才改為自動啟動（系統管理員）：
   ```powershell
   sc.exe config X402-Agent start= delayed-auto
   ```

### Cloudflare Tunnel

`X402-Tunnel` 讀 `%USERPROFILE%\.cloudflared\config.yml`（本人帳號）。在 `ingress` 加入代理服務的主機名稱，**放在最後的 catch-all（`- service: http_status:404`）之前**，既有的項目不動：

```yaml
ingress:
  # …既有的 ingress…
  - hostname: agent.<網域>
    service: http://127.0.0.1:4040
    # 不要加 originRequest.httpHostHeader：代理服務會檢查 Host，
    # 只放行 PUBLIC_BASE_URL 的主機與 loopback，其他一律 421
  - service: http_status:404
```

接著建立 DNS 紀錄並重啟 Tunnel（重啟期間對外的前端也會短暫中斷）：

```powershell
cloudflared tunnel route dns x402 agent.<網域>
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\services.ps1" restart -Only X402-Tunnel
```

- **Host 標頭**：經 Tunnel 的請求 Host 是 `agent.<網域>`，必須等於 `PUBLIC_BASE_URL` 的主機。回 421 先檢查 `config.yml` 有沒有改寫 Host，與 `agent.env` 的 `PUBLIC_BASE_URL`。
- **真實 IP**：經 Tunnel 時連線都來自本機，所以 `agent.env` 必須有 `CLIENT_IP_HEADER=cf-connecting-ip`（範本已預設；`services.ps1` 與 `update-agent.ps1` 在不是這個值時會警告），限流才會依真實 IP 分桶。
- **Anthropic 的出口網段**：Cloudflare 的 WAF 與 Bot Fight Mode 不能擋 `160.79.104.0/21`。若連線失敗，先看 Cloudflare 的 Security Events 有沒有這段 IP 被擋；要放行時，請確認你的方案能否以 WAF 規則略過 Bot Fight Mode（必要時改用 IP 存取規則放行該網段），並以實際連線再驗證。
- 端點應在 10 秒內回應（Claude 的要求）；代理服務的端點只做少數資料庫查詢。

### 日常操作

- **更新**（程式碼或 schema 有變）：先停止服務，再更新程式碼與相依套件，最後以 `update-agent.ps1` 套用（它會備份、migration、啟動、檢查）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\services.ps1" stop -Only X402-Agent
  git -C $repo pull        # 或你部署程式碼的方式
  cd "$repo\Backend\agent-service" ; npm ci
  powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\update-agent.ps1"
  ```
  只改程式、沒有新 migration 時同樣走這個流程（`migrate deploy` 無事可做，停機數秒）。
- **只改 `agent.env`**：`services.ps1 restart -Only X402-Agent`（會先檢查設定）。
- **記錄**：`D:\x402-svc\logs\X402-Agent.out.log`、`X402-Agent.err.log`（依大小輪替，各保留 8 份）；`update-agent.ps1` 的過程在 `D:\x402-svc\logs\update-agent-<時間>.log`。設定錯誤會讓程式啟動失敗，錯誤訊息在 `err.log`。
- **健康檢查**：`GET http://127.0.0.1:4040/healthz`（回 `{"ok":true}`）；`services.ps1 status` 也會顯示。這只代表行程與路由正常，不代表資料庫以外的相依都正常。

### 備份

代理服務的資料庫裡有加密後的會話金鑰與委派金鑰（以資料金鑰做信封加密，資料金鑰又由主金鑰保護），所以備份有兩個部分，**必須分開存放**：

| 內容 | 位置 | 備份方式 |
|---|---|---|
| 資料庫 | `x402_agent` | `backup-agent.ps1`（`pg_dump -Fc`，存到 `D:\x402-svc\backup\x402_agent-<時間>.dump`，ACL 同密碼檔）。`update-agent.ps1` 每次 migration 前也會自動做一份 |
| 主金鑰、VAPID 金鑰 | `D:\x402-svc\secrets\agent-master.key`、`agent-vapid.key`（實際路徑以 `agent.env` 為準） | 手動複製到**與資料庫備份不同的媒介或地點** |

1. 資料庫：定期執行 `powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\backup-agent.ps1"`，並把 dump 複製到主機以外。建議至少保留兩週。
2. 主金鑰與 VAPID 金鑰：**產生時（`-NewMasterKey` 之後）立刻**備份一次，之後只有更換時才需要。放在離線的隨身碟、密碼管理員，或另一個帳號與地點；**不要**放進 `D:\x402-svc\backup`、不要和 dump 在同一個雲端資料夾或同一個媒介、不要進版控。原因：dump 加上主金鑰才能解出會話金鑰與委派金鑰，分開存放時，單獨取得任何一份都沒有用。
3. 核對備份的金鑰與服務在用的是同一份（只比雜湊，不顯示內容）：
   ```powershell
   (Get-FileHash D:\x402-svc\secrets\agent-master.key -Algorithm SHA256).Hash
   (Get-FileHash <備份副本的路徑> -Algorithm SHA256).Hash
   ```
4. 還原資料庫：先 `services.ps1 stop -Only X402-Agent`，再 `backup-agent.ps1 -Restore <dump> -Yes`（會先驗證 dump、備份現況，再刪除並重建 database，最後 `pg_restore`）。還原點之後寫入的資料會消失。若程式碼比 dump 新，之後跑 `update-agent.ps1` 補上 migration。
5. 整台主機重建：依「安裝與首次啟動」重做 1～5 步，但**在啟動服務之前**，把備份的主金鑰與 VAPID 金鑰放回 `D:\x402-svc\secrets`（檔名與 `agent.env` 一致），再 `backup-agent.ps1 -Restore`。
6. 主金鑰遺失：dump 裡已加密的會話金鑰與委派金鑰無法解密，相關會話需要由擁有者重新建立，委託需要重新準備（服務不持有擁有者的私鑰）。服務目前沒有更換主金鑰（重新加密）的流程，所以不要覆蓋金鑰檔（`-NewMasterKey` 會拒絕覆蓋既有的檔案）。

### 可選的網路加強：獨立 node.exe 加防火牆（預設不啟用）

代理服務會連任何人註冊的供應商網址，又和 Gateway、資料庫在同一台主機。應用層的 SSRF 檢查（`src/net/safeFetch.js`：解析後擋下 loopback／私有／link-local／保留網段、連線釘住已檢查的位址、不跟隨 redirect）是主要防線，而它是主機上的原生行程，沒有容器的網路隔離。`agent-firewall.ps1` 再加一層：給 X402-Agent 一份獨立的 `node.exe`（`D:\x402-svc\agent-node\node.exe`），以 Windows 防火牆規則 `X402-Agent block private networks (outbound)` 對這個程式路徑封鎖外連到 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`100.64.0.0/10`、`fc00::/7`、`fe80::/10`。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\services.ps1" stop -Only X402-Agent
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\agent-firewall.ps1" enable -DryRun   # 先看計畫
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\agent-firewall.ps1" enable
powershell -NoProfile -ExecutionPolicy Bypass -File "$repo\ops\windows\services.ps1" start -Only X402-Agent
```

`enable` 會複製 `node.exe`、建立規則、改寫 `X402-Agent.xml` 改用副本，並做連線測試（loopback 的 Postgres 必須連得上；本機的私有網段位址必須被擋，共用的 `node.exe` 不受影響）。`status` 隨時可以重跑（不需要系統管理員）；`disable` 移除規則與副本並改回共用的 `node.exe`。

效果：

- 即使應用層檢查被繞過（解析差異、尚未發現的漏洞），這個行程仍不能連到區網裝置（路由器、NAS 的管理頁）、link-local 位址（雲端 metadata 慣用的 `169.254.169.254`）與 Tailscale 等 CGNAT 網段。
- 只影響這份 `node.exe`；Gateway、前端等共用的 `node.exe` 不受影響。
- 名稱解析由系統的 DNS 用戶端服務處理，不經過這份 `node.exe` 的規則；DNS 伺服器在私有網段也不受影響。

限制：

- **不能封鎖 loopback**：代理服務必須連本機的 Postgres（25432）與 Gateway（3001）。所以 loopback 上的其他服務（Memurai、前端、供應商示範、Gateway 的管理端點）完全靠應用層的檢查擋住，這個規則對它們沒有任何保護。
- 代理服務自己合法要連的私有網段位址會被擋（例如 RPC 節點在區網、用區網 IP 連 Gateway）；一律改用 `127.0.0.1` 或公網位址。
- 副本不會跟著 Node 升級：升級 Node 後要停止服務並重新 `enable`。
- 規則以程式路徑辨識，只限制這個行程的外連，不能取代應用層的檢查。
- 連線測試依賴「被防火牆擋下的連線會回報 `EACCES` 或逾時」；第一次 `enable` 請看測試輸出。

### 回退與移除

- **停用或暫停**：`services.ps1 stop -Only X402-Agent`；若要維持停止，確認啟動類型是手動：`sc.exe config X402-Agent start= demand`。資料庫保留。
- **回退到舊版程式**：停止服務；`git checkout` 到舊版並 `npm ci`；若新版 migration 已套用且舊版程式不相容，從更新前的備份還原（`update-agent.ps1` 每次 migration 前都會留一份 dump；`backup-agent.ps1 -Restore <dump> -Yes`）。Prisma 的 migration 只往前，沒有自動的反向 migration。
- **移除服務**（系統管理員）：先停止，再 `D:\x402-svc\svc\X402-Agent.exe uninstall`。若啟用過網路加強，先 `agent-firewall.ps1 disable`。
- **移除資料**（不可還原；先確認備份）：以 `postgres` 超級使用者 `DROP DATABASE x402_agent;`、`DROP ROLE x402_agent;`，再刪除 `D:\x402-svc\secrets` 裡的 `agent-db.env`、`agent.env`，主金鑰與 VAPID 金鑰依你的備份政策處理。
- Tunnel：從 `config.yml` 移除 `agent.<網域>` 的 ingress、在 Cloudflare 刪除該 DNS 紀錄，再重啟 `X402-Tunnel`。

### 限制

- 服務以本人帳號執行，和其他 X402-* 相同；`secrets` 的 ACL 允許該帳號讀取主金鑰。若要更強的隔離，需要另建低權限帳號（腳本沒有提供）。
