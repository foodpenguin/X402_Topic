# ops/windows/migrate.ps1
# 第 3 步：把 soak 的資料從 Docker 測試容器搬到服務用的 Postgres／Memurai，改由 X402-* 服務執行。
#
#   -DryRun     （不需要系統管理員；現在的 soak 照常運作）把容器的資料庫還原成另一個名稱，逐表比對筆數後刪除，只驗證流程
#   （預設）    （系統管理員）正式切換：
#                 停止 soak（soak.js stop）與舊的登入排程 → 從容器 pg_dump（留一份在 D:\x402-svc\backup）
#                 → 還原到服務的 Postgres → 逐表比對筆數（寫入者都停了，必須完全相同）
#                 → Backend/.env 改指向新的資料庫（先備份）→ 由 PG 重建 Redis 投影並核對
#                 → 依序啟動 X402-* 服務並改為自動（延遲）啟動 → 健康檢查與三方對帳
#                 進度寫在 D:\x402-svc\migrate-state.json（動到任何東西之前就寫）。.env 切換前失敗：自動刪掉這次建立的
#                 新資料庫、恢復停用的排程並重新 soak.js start；切換後失敗：用 -Rollback
#   -Rollback   （系統管理員）停止 X402-* 服務、還原遷移前的 Backend/.env、恢復舊的登入排程、用 soak.js start 回到原本的方式
#
# 依 TODO REL-01：先停止所有寫入者再取快照；資料整份搬移（含未完成的交易、爭議、Exit），不清庫、不重記入金。
param([switch]$DryRun, [switch]$Rollback)

. (Join-Path $PSScriptRoot 'common.ps1')
$Container = 'x402-mvp-test-postgres-1'
$StateFile = Join-Path $SvcRoot 'migrate-state.json'
$EnvFile   = Join-Path $BackendDir '.env'

function Invoke-Native([scriptblock]$block, [string]$what) {
  $ErrorActionPreference = 'Continue'
  $out = & $block 2>&1
  if ($LASTEXITCODE -ne 0) { throw "$what 失敗（exit $LASTEXITCODE）：$(($out | Out-String).Trim())" }
  $out
}

$CountSql = "SELECT string_agg(t || '=' || c, ',' ORDER BY t) FROM (SELECT table_name AS t, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text AS c FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') s"

function Get-ContainerCounts([string]$db) {
  (Invoke-Native { docker exec $Container psql -U x402_test -d $db -At -c $CountSql } 'docker exec psql') -join ''
}
function Get-ServiceDbCounts([string]$db) {
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = (Get-Content (Join-Path $SecretsDir 'service-db.env') | Where-Object { $_ -match '^DB_PASSWORD=' }) -replace '^DB_PASSWORD=', ''
  try {
    $out = & (Join-Path $PgBin 'psql.exe') -h 127.0.0.1 -p $PgPort -U $DbUser -d $db -At -c $CountSql 2>&1
    if ($LASTEXITCODE -ne 0) { throw "psql 失敗：$out" }
    ($out -join '')
  } finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue }
}

# 應用程式的資料庫帳號：密碼經由暫存的 SQL 檔傳給 psql（不出現在命令列），用完即刪
function Ensure-DbRole {
  $pw = (Get-Content (Join-Path $SecretsDir 'service-db.env') | Where-Object { $_ -match '^DB_PASSWORD=' }) -replace '^DB_PASSWORD=', ''
  $exists = Invoke-PgSuper "SELECT 1 FROM pg_roles WHERE rolname = '$DbUser'"
  $verb = if ($exists -eq '1') { 'ALTER' } else { 'CREATE' }
  $sqlFile = Join-Path $SecretsDir 'role.sql'
  Set-Content -Path $sqlFile -Value "$verb ROLE $DbUser LOGIN PASSWORD '$pw';" -Encoding ascii
  try {
    $ErrorActionPreference = 'Continue'
    $env:PGPASSWORD = Read-SecretFile 'pg-superuser.pw'
    $out = & (Join-Path $PgBin 'psql.exe') -h 127.0.0.1 -p $PgPort -U postgres -d postgres -v ON_ERROR_STOP=1 -q -f $sqlFile 2>&1
    if ($LASTEXITCODE -ne 0) { throw "建立資料庫帳號失敗：$out" }
  } finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
    Remove-Item $sqlFile -Force -ErrorAction SilentlyContinue
  }
}

# 從容器 dump、還原成服務 Postgres 上的 $target，回傳 dump 檔路徑
function Copy-Database([string]$target) {
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $dump = Join-Path $BackupDir "$DbName-$stamp.dump"
  Invoke-Native { docker exec $Container pg_dump -U x402_test -d $DbName -Fc -f /tmp/x402-migrate.dump } 'pg_dump' | Out-Null
  Invoke-Native { docker cp "${Container}:/tmp/x402-migrate.dump" $dump } 'docker cp' | Out-Null
  Invoke-Native { docker exec $Container rm -f /tmp/x402-migrate.dump } 'docker exec rm' | Out-Null
  Write-Ok ("dump：{0}（{1:N1} MB）" -f $dump, ((Get-Item $dump).Length / 1MB))

  Ensure-DbRole
  if ((Invoke-PgSuper "SELECT 1 FROM pg_database WHERE datname = '$target'") -eq '1') {
    if ($target -eq $DbName) { throw "服務的 Postgres 上已經有 $DbName；為了不覆蓋資料，請先確認後手動處理" }
    Invoke-PgSuper "DROP DATABASE `"$target`"" | Out-Null
  }
  Invoke-PgSuper "CREATE DATABASE `"$target`" OWNER $DbUser ENCODING 'UTF8' TEMPLATE template0" | Out-Null
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = (Get-Content (Join-Path $SecretsDir 'service-db.env') | Where-Object { $_ -match '^DB_PASSWORD=' }) -replace '^DB_PASSWORD=', ''
  try {
    $out = & (Join-Path $PgBin 'pg_restore.exe') -h 127.0.0.1 -p $PgPort -U $DbUser -d $target --no-owner --no-privileges --exit-on-error $dump 2>&1
    if ($LASTEXITCODE -ne 0) { throw "pg_restore 失敗：$out" }
  } finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue; $ErrorActionPreference = 'Stop' }
  Write-Ok "已還原為 $target"
  $dump
}

function Compare-Counts([string]$a, [string]$b) {
  $ma = @{}; foreach ($kv in $a -split ',') { $p = $kv -split '='; $ma[$p[0]] = $p[1] }
  $mb = @{}; foreach ($kv in $b -split ',') { $p = $kv -split '='; $mb[$p[0]] = $p[1] }
  $diff = @()
  foreach ($k in (@($ma.Keys) + @($mb.Keys) | Sort-Object -Unique)) { if ($ma[$k] -ne $mb[$k]) { $diff += "$k：容器 $($ma[$k])／新 $($mb[$k])" } }
  [pscustomobject]@{ Tables = $ma.Count; Rows = ($ma.Values | ForEach-Object { [long]$_ } | Measure-Object -Sum).Sum; Diff = $diff }
}

function Set-EnvLines([hashtable]$values) {
  # .env 是無 BOM 的 UTF-8（含中文註解）：PowerShell 5.1 的 Get-Content 預設以系統字碼頁（Big5）解碼，必須指定 UTF8
  $lines = @(Get-Content $EnvFile -Encoding UTF8)
  foreach ($k in $values.Keys) {
    $found = $false
    for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match "^$k=") { $lines[$i] = "$k=$($values[$k])"; $found = $true } }
    if (-not $found) { throw "Backend/.env 沒有 $k" }
  }
  # dotenv 讀 UTF-8；不加 BOM
  [IO.File]::WriteAllLines($EnvFile, $lines, (New-Object Text.UTF8Encoding($false)))
}

function Start-X402Services {
  foreach ($s in $NodeServices) {
    Start-Service $s.Id
    Write-Ok "$($s.Id) 啟動"
    if ($s.Id -eq 'X402-API') {
      $ok = $false
      for ($i = 0; $i -lt 60 -and -not $ok; $i++) {
        Start-Sleep 3
        try { $ok = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 http://127.0.0.1:3001/v1/health).StatusCode -lt 600 } catch { $ok = $_.Exception.Response -ne $null }
      }
      if (-not $ok) { throw 'API 沒有在 3 分鐘內回應；看 D:\x402-svc\logs\X402-API.err.log' }
    }
  }
}

# ───────────────────────── DryRun ─────────────────────────
if ($DryRun) {
  Write-Step "DryRun：容器 → 服務 Postgres（${DbName}_dryrun），比對後刪除"
  if (-not (Test-TcpPort $PgPort)) { throw "服務的 Postgres（127.0.0.1:$PgPort）沒有在執行：先完成 install.ps1" }
  Assert-PgUtc
  $target = "${DbName}_dryrun"
  $before = Get-ContainerCounts $DbName
  $dump = Copy-Database $target
  $after = Get-ServiceDbCounts $target
  $cmp = Compare-Counts $before $after
  Write-Ok ("{0} 張表、{1} 列" -f $cmp.Tables, $cmp.Rows)
  if ($cmp.Diff.Count) {
    # soak 還在寫入，dump 前後之間的差異是正常的；正式切換時寫入者都停了，必須完全相同
    Write-Warn2 ("與 dump 前的筆數不同（soak 仍在寫入時屬正常）：" + ($cmp.Diff -join '；'))
  } else { Write-Ok '逐表筆數完全相同' }
  $mig = Invoke-PgSuper 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL' $target
  Write-Ok "Prisma 遷移紀錄：$mig 筆"
  Invoke-PgSuper "DROP DATABASE `"$target`"" | Out-Null
  Remove-Item $dump -Force
  Write-Step 'DryRun 完成（已刪除試驗用的資料庫與 dump）'
  exit 0
}

Assert-Admin
$transcript = Join-Path $LogDir ("migrate-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
Start-Transcript -Path $transcript | Out-Null

# 進度紀錄：在動到任何東西之前就寫入，失敗時才知道要還原什麼（-Rollback 也依它判斷）
#   phase：started → soak-stopped → db-copied → env-switched → done
function Save-State([hashtable]$st) { $st | ConvertTo-Json | Set-Content $StateFile -Encoding UTF8 }
function Load-State {
  if (-not (Test-Path $StateFile)) { return $null }
  $o = Get-Content $StateFile -Raw | ConvertFrom-Json
  $h = @{}; foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = $p.Value }; $h
}

# 回到 soak.js start 的狀態：停止並改回手動啟動 X402-*、還原 .env（若已改）、恢復這次停用的排程、啟動 soak
function Restore-Previous([hashtable]$st) {
  Write-Step '停止 X402-* 服務並改回手動啟動'
  $rev = @($NodeServices); [array]::Reverse($rev)
  foreach ($s in $rev) {
    $cur = Get-ServiceState $s.Id
    if ($cur -and $cur -ne 'Stopped') { Stop-Service $s.Id -Force; Write-Ok "$($s.Id) 停止" }
  }
  Set-X402StartMode manual
  if ($st.envBackup -and (Test-Path $st.envBackup)) {
    Write-Step "還原 Backend/.env ← $($st.envBackup)"
    Copy-Item $st.envBackup $EnvFile -Force
  } elseif (Test-Migrated) {
    throw 'Backend/.env 指向服務的資料庫，但找不到遷移前的備份；請手動處理'
  }
  $pids = Join-Path $BackendDir '.soak\pids.json'
  if ($st.pidsArchive -and (Test-Path $st.pidsArchive) -and -not (Test-Path $pids)) { Move-Item $st.pidsArchive $pids }
  Write-Step '恢復這次停用的登入排程'
  foreach ($t in @($st.disabledTasks)) {
    if ($t -and (Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue)) {
      Enable-ScheduledTask -TaskName $t | Out-Null
      if ($t -ne 'X402 Gateway') { Start-ScheduledTask -TaskName $t }  # X402 Gateway 是舊的 dev-stack，原本就不執行
      Write-Ok $t
    }
  }
  Write-Step 'soak.js start（Docker 的 Postgres／Redis 要在執行）'
  Push-Location $BackendDir
  try { Invoke-Native { & $NodeExe test\testnet\soak.js start } 'soak.js start' | Out-Host } finally { Pop-Location }
}

# ───────────────────────── Rollback ─────────────────────────
if ($Rollback) {
  try {
    $st = Load-State
    if (-not $st) {
      $st = @{ disabledTasks = @('X402 Frontend', 'X402 Tunnel') }
      Write-Warn2 '沒有遷移紀錄：依預設恢復 X402 Frontend、X402 Tunnel'
    }
    if ($st.phase -eq 'done') { Write-Warn2 '回退會回到遷移當下的 Docker 資料；遷移後寫入新資料庫的資料不會帶回去' }
    Restore-Previous $st
    $st.phase = 'rolled-back'; Save-State $st
    Write-Step '回退完成'
  } catch {
    Write-Host "回退失敗：$($_.Exception.Message)" -ForegroundColor Red
    Stop-Transcript | Out-Null; exit 1
  }
  Stop-Transcript | Out-Null; exit 0
}

# ───────────────────────── 正式切換 ─────────────────────────
$state = @{ phase = 'started'; at = (Get-Date).ToString('o'); disabledTasks = @(); envBackup = $null; dump = $null; dbCreated = $false; pidsArchive = $null }
try {
  Write-Step '0. 前置檢查'
  foreach ($s in $NodeServices) {
    $cur = Get-ServiceState $s.Id
    if (-not $cur) { throw "$($s.Id) 沒有安裝：先執行 install.ps1" }
    if ($cur -ne 'Stopped') { throw "$($s.Id) 是 $cur；遷移前 X402-* 必須是停止狀態" }
  }
  if (-not (Test-TcpPort $PgPort)) { throw '服務的 Postgres 沒有在執行' }
  if (-not (Test-TcpPort $RedisPort)) { throw 'Memurai 沒有在執行' }
  Assert-PgUtc
  Invoke-Native { docker exec $Container pg_isready -U x402_test } 'Docker 的 Postgres' | Out-Null
  if (Test-Migrated) { throw 'Backend/.env 已經指向服務的 Postgres；看起來已經切換過了' }
  $prev = Load-State
  if ($prev -and $prev.phase -in 'env-switched', 'done') {
    throw "migrate-state.json 記錄上一次遷移停在 $($prev.phase)；先以 -Rollback 回退（或確認後手動移除該檔）再重新遷移"
  }
  if ((Invoke-PgSuper "SELECT 1 FROM pg_database WHERE datname = '$DbName'") -eq '1') {
    throw "服務的 Postgres 上已經有 $DbName（前一次遷移沒有清乾淨？）；確認不需要後以超級使用者 DROP DATABASE 再重試"
  }
  Write-Ok '服務都已安裝且停止；兩邊的資料庫都在執行'
  Save-State $state

  Write-Step '1. 停止 soak 與舊的登入排程（停止所有寫入者）'
  Push-Location $BackendDir
  try { Invoke-Native { & $NodeExe test\testnet\soak.js stop } 'soak.js stop' | Out-Host } finally { Pop-Location }
  foreach ($t in $OldTasks) {
    $task = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
    if ($task -and $task.State -ne 'Disabled') {
      Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
      Disable-ScheduledTask -TaskName $t | Out-Null
      $state.disabledTasks += $t; Save-State $state
      Write-Ok "排程「$t」已停止並停用"
    }
  }
  # 停用排程只會結束排程自己的 wscript，底下的 cmd（run_x402.bat／run_tunnel.bat）與 node next start、cloudflared 會留下來
  # （2026-12-01 第一次遷移就因 port 3000 被 11/19 啟動的 next start 占用而中止）。依命令列精確比對後結束，不碰其他 node 行程
  $leftovers = @(Get-CimInstance Win32_Process | Where-Object {
      ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'next\\dist\\bin\\next"?\s+start\s+-p\s+3000') -or
      ($_.Name -eq 'cloudflared.exe' -and $_.CommandLine -match 'tunnel\s+run\s+x402') -or
      ($_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'run_(x402|tunnel)\.bat')
    })
  foreach ($p in $leftovers) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Ok ("結束舊排程留下的 {0}（PID {1}）" -f $p.Name, $p.ProcessId)
  }
  $state.phase = 'soak-stopped'; Save-State $state
  Start-Sleep 5
  foreach ($port in 3000, 3001, 4021) {
    $holder = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($holder) { throw "埠 $port 仍被 PID $($holder[0].OwningProcess) 占用" }
  }
  Write-Ok '3000／3001／4021 都已釋放'

  Write-Step '2. 搬移資料庫'
  $before = Get-ContainerCounts $DbName
  $state.dbCreated = $true; Save-State $state   # Copy-Database 會建立 $DbName；失敗時由下面刪掉，才能重試
  $dump = Copy-Database $DbName
  $state.dump = $dump; Save-State $state
  $after = Get-ServiceDbCounts $DbName
  $cmp = Compare-Counts $before $after
  if ($cmp.Diff.Count) { throw ('逐表筆數不同：' + ($cmp.Diff -join '；')) }
  Write-Ok ('{0} 張表、{1} 列，逐表筆數完全相同' -f $cmp.Tables, $cmp.Rows)
  $state.phase = 'db-copied'; Save-State $state

  Write-Step '3. Backend/.env 改指向服務的資料庫'
  $envBackup = "$EnvFile.bak-before-services-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
  Copy-Item $EnvFile $envBackup
  $state.envBackup = $envBackup; Save-State $state
  $svcEnv = @{}
  Get-Content (Join-Path $SecretsDir 'service-db.env') | ForEach-Object { if ($_ -match '^(DATABASE_URL|REDIS_URL)=(.*)$') { $svcEnv[$Matches[1]] = $Matches[2] } }
  Set-EnvLines $svcEnv
  $state.phase = 'env-switched'; Save-State $state
  Write-Ok "已更新 DATABASE_URL、REDIS_URL（備份：$envBackup）"
  # soak.js start 的 PID 紀錄改名保存：服務的 serve 不會再把舊 PID（可能已被重複使用）誤認為還在執行的 soak
  $pids = Join-Path $BackendDir '.soak\pids.json'
  if (Test-Path $pids) {
    $state.pidsArchive = "$pids.before-services-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
    Move-Item $pids $state.pidsArchive; Save-State $state
  }

  Write-Step '4. 由 PG 重建 Redis 投影並核對（D8）'
  Push-Location $BackendDir
  try {
    Invoke-Native { & $NodeExe scripts\rebuild-redis.js } 'rebuild-redis' | Out-Host
    Invoke-Native { & $NodeExe scripts\rebuild-redis.js --verify } 'rebuild-redis --verify' | Out-Host
  } finally { Pop-Location }
  Write-Ok 'Redis 投影與 PG 一致'

  Write-Step '5. 啟動 X402-* 服務，改為自動（延遲）啟動'
  Start-X402Services
  Set-X402StartMode auto

  Write-Step '6. 健康檢查與三方對帳'
  $adminKey = (Get-Content $EnvFile -Encoding UTF8 | Where-Object { $_ -match '^ADMIN_API_KEY=' }) -replace '^ADMIN_API_KEY=', ''
  try { $h = Invoke-RestMethod -TimeoutSec 15 http://127.0.0.1:3001/v1/health }
  catch { $h = $null }
  if ($h) { Write-Ok ('health：{0}（postgresql={1}，redis={2}，indexer={3}）' -f $h.status, $h.services.postgresql, $h.services.redis, $h.indexer.status) }
  $r = Invoke-RestMethod -Method Post -TimeoutSec 120 -Headers @{ 'X-Admin-Api-Key' = $adminKey } http://127.0.0.1:3001/v1/admin/reconcile
  $adminKey = $null
  Write-Ok ('對帳：consistent={0}，鏈上差異 {1}，Redis 差異 {2}，未知 {3}' -f $r.consistent, @($r.chainMismatches).Count, $r.redisMismatches, $r.chainUnknown)
  # 最後的檢查沒有通過就不算完成：服務維持執行（以便查看），但以失敗結束並提示回退
  # （degraded 可以接受：剛啟動時 Indexer 可能還在追趕；unhealthy 代表資料庫不可用）
  if (-not $h -or $h.status -eq 'unhealthy') { throw 'Gateway 健康檢查沒有通過（沒有回應或 unhealthy）' }
  if ($r.consistent -ne $true) { throw "三方對帳不一致（鏈上差異 $(@($r.chainMismatches).Count)、Redis 差異 $($r.redisMismatches)、未知 $($r.chainUnknown)）" }
  $state.phase = 'done'; Save-State $state
  Write-Step "完成。回退：以系統管理員執行 migrate.ps1 -Rollback（記錄：$transcript）"
} catch {
  $err = $_.Exception.Message
  Write-Host "失敗：$err" -ForegroundColor Red
  $nothingTouched = $state.phase -eq 'started' -and $state.disabledTasks.Count -eq 0 -and -not $state.dbCreated
  if ($nothingTouched) {
    # 前置檢查就失敗：什麼都還沒動。不寫入進度檔，以免覆蓋上一次（例如已完成的）遷移紀錄，-Rollback 仍依它還原
    Write-Host '前置檢查沒有通過，沒有做任何變更。' -ForegroundColor Yellow
  } elseif ($state.phase -in 'started', 'soak-stopped', 'db-copied') {
    # .env 還沒改：Docker 的資料仍是唯一的權威來源。刪掉這次建立的新資料庫（下次才能重試），自動回到原本的 soak
    Write-Host '.env 尚未切換：自動回到原本的 soak.js start。' -ForegroundColor Yellow
    try {
      if ($state.dbCreated -and (Invoke-PgSuper "SELECT 1 FROM pg_database WHERE datname = '$DbName'") -eq '1') {
        Invoke-PgSuper "DROP DATABASE $DbName" | Out-Null
        Write-Ok "已刪除這次建立的 $DbName（服務的 Postgres）"
      }
      # 前置檢查就失敗時什麼都還沒動，不必重啟 soak
      if ($state.phase -ne 'started' -or $state.disabledTasks.Count) { Restore-Previous $state }
      $state.phase = 'failed-restored'; Save-State $state
    } catch {
      Write-Host "自動還原失敗：$($_.Exception.Message)；請以系統管理員執行 migrate.ps1 -Rollback" -ForegroundColor Red
    }
  } else {
    Save-State $state
    Write-Host '.env 已經切換：以系統管理員執行 ops\windows\migrate.ps1 -Rollback 回到原本的 soak（依 migrate-state.json 還原）' -ForegroundColor Yellow
  }
  Write-Host "記錄：$transcript"
  Stop-Transcript | Out-Null
  exit 1
}
Stop-Transcript | Out-Null
