# ops/windows/setup-postgres.ps1
# 第 1 步（不需要系統管理員）：建立服務用的 PostgreSQL 資料目錄與密碼。
#   - 資料目錄 D:\x402-svc\pgdata（initdb，UTF8，scram-sha-256，只聽 127.0.0.1:25432，fsync 維持預設開啟）
#   - 密碼放在 D:\x402-svc\secrets（pg-superuser.pw、service-db.env），只有本人、SYSTEM、Administrators 可讀；不輸出到畫面
# 已經存在就不重做（可重複執行）。註冊成 Windows 服務在 install.ps1。

. (Join-Path $PSScriptRoot 'common.ps1')

foreach ($d in @($SecretsDir, $LogDir, $SvcDir, $BackupDir)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
Protect-SecretFile $SecretsDir

Write-Step '密碼'
$superPw = Join-Path $SecretsDir 'pg-superuser.pw'
if (-not (Test-Path $superPw)) {
  Set-Content -Path $superPw -Value (New-RandomSecret 32) -NoNewline -Encoding ascii
  Protect-SecretFile $superPw
  Write-Ok '已產生 postgres 超級使用者密碼'
} else { Write-Ok '超級使用者密碼已存在' }

$svcEnv = Join-Path $SecretsDir 'service-db.env'
if (-not (Test-Path $svcEnv)) {
  # Redis 的資料庫編號沿用 Backend/.env 現在的設定（只換主機與埠）
  $dbIndex = '0'
  $cur = Get-Content (Join-Path $BackendDir '.env') -Encoding UTF8 | Where-Object { $_ -match '^REDIS_URL=' } | Select-Object -First 1
  if ($cur -and $cur -match '/(\d+)\s*$') { $dbIndex = $Matches[1] }
  $appPw = New-RandomSecret 32
  @(
    "DB_PASSWORD=$appPw",
    "DATABASE_URL=postgresql://${DbUser}:$appPw@127.0.0.1:$PgPort/$DbName",
    "REDIS_URL=redis://127.0.0.1:$RedisPort/$dbIndex"
  ) | Set-Content -Path $svcEnv -Encoding ascii
  Protect-SecretFile $svcEnv
  Write-Ok "已產生應用程式的資料庫帳號 $DbUser 的密碼（Redis 資料庫編號 $dbIndex）"
} else { Write-Ok 'service-db.env 已存在' }

Write-Step "initdb → $PgData"
if (Test-Path (Join-Path $PgData 'PG_VERSION')) {
  Write-Ok '資料目錄已存在，略過 initdb'
} else {
  $ErrorActionPreference = 'Continue'
  $out = & (Join-Path $PgBin 'initdb.exe') -D $PgData -U postgres -E UTF8 --no-locale --auth=scram-sha-256 --pwfile=$superPw 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($code -ne 0) { throw "initdb 失敗：$out" }
  Write-Ok 'initdb 完成'
}

Write-Step 'postgresql.conf'
$conf = Join-Path $PgData 'postgresql.conf'
$marker = '# --- X402 service settings ---'
if (-not (Select-String -Path $conf -SimpleMatch $marker -Quiet)) {
  @(
    '',
    $marker,
    "listen_addresses = '127.0.0.1'",
    "port = $PgPort",
    'max_connections = 100',
    # 必須是 UTC：Prisma 的 pg adapter 以「不帶時區的 UTC 字串」寫入 timestamptz，伺服器依自己的時區解讀。
    # initdb 預設採用 Windows 的時區（Asia/Taipei），寫入的時刻會早 8 小時（2026-12-01 遷移時發生過，見 README）
    "timezone = 'UTC'",
    "log_timezone = 'UTC'",
    'logging_collector = on',
    "log_directory = 'log'",
    "log_filename = 'postgresql-%a.log'",
    'log_truncate_on_rotation = on',
    'log_rotation_age = 1d',
    'log_rotation_size = 0'
  ) | Add-Content -Path $conf -Encoding ascii
  Write-Ok "只聽 127.0.0.1:$PgPort；fsync 維持預設（開啟）"
} else { Write-Ok '設定已存在' }

Write-Step '完成。下一步：以系統管理員身分執行 ops/windows/install.ps1'
