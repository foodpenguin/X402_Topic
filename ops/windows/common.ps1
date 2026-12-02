# ops/windows/common.ps1
# 常駐服務的共用設定，由其他腳本 dot-source。不含任何秘密：資料庫密碼在 $SvcRoot\secrets（只有本人、SYSTEM、Administrators 可讀），
# 應用程式的設定仍由 Backend/.env 提供。

$ErrorActionPreference = 'Stop'

$RepoRoot   = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$BackendDir = Join-Path $RepoRoot 'Backend'
$FrontendDir = Join-Path $RepoRoot 'frontend'
$SvcRoot    = 'D:\x402-svc'
$PgBin      = Join-Path $SvcRoot 'pgsql\bin'
$PgData     = Join-Path $SvcRoot 'pgdata'
$SecretsDir = Join-Path $SvcRoot 'secrets'
$LogDir     = Join-Path $SvcRoot 'logs'
$SvcDir     = Join-Path $SvcRoot 'svc'
$BackupDir  = Join-Path $SvcRoot 'backup'
$Downloads  = Join-Path $SvcRoot 'downloads'
$WinSWExe   = Join-Path $Downloads 'winsw\WinSW.NET461.exe'
$MemuraiMsi = Join-Path $Downloads 'memurai\Memurai-Developer-v4.1.2.msi'
$MemuraiSha256 = '11d009c8e93912e1899b5263d0e7d78907903913e1672b30020612ada6d27446'

# 埠都在作業系統的臨時埠範圍（49152–65535）之外，見 Backend/docker-compose.test.yml 的說明
$PgPort      = 25432
$RedisPort   = 26379
$PgService   = 'X402-Postgres'
$RedisService = 'Memurai'
$DbName      = 'x402_base_sepolia_60264519'
$DbUser      = 'x402svc'

$NodeExe     = (Get-Command node -ErrorAction Stop).Source
$CloudflaredExe = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
$CloudflaredConfig = Join-Path $env:USERPROFILE '.cloudflared\config.yml'

# 啟動順序（停止時反過來）。Gateway 的四個行程與 driver 由 soak.js serve 啟動，和 soak.js start 用同一份設定
$NodeServices = @(
  @{ Id = 'X402-Indexer';  Name = 'X402 Indexer';  Exe = $NodeExe; Args = 'test\testnet\soak.js serve indexer';  Dir = $BackendDir;  Depend = @($PgService, $RedisService) },
  @{ Id = 'X402-API';      Name = 'X402 API';      Exe = $NodeExe; Args = 'test\testnet\soak.js serve api';      Dir = $BackendDir;  Depend = @($PgService, $RedisService) },
  @{ Id = 'X402-Workers';  Name = 'X402 Workers';  Exe = $NodeExe; Args = 'test\testnet\soak.js serve workers';  Dir = $BackendDir;  Depend = @($PgService, $RedisService) },
  @{ Id = 'X402-Provider'; Name = 'X402 Provider'; Exe = $NodeExe; Args = 'test\testnet\soak.js serve provider'; Dir = $BackendDir;  Depend = @('X402-API') },
  @{ Id = 'X402-Frontend'; Name = 'X402 Frontend'; Exe = $NodeExe; Args = 'node_modules\next\dist\bin\next start -p 3000 -H 0.0.0.0'; Dir = $FrontendDir; Depend = @() },
  @{ Id = 'X402-Tunnel';   Name = 'X402 Tunnel';   Exe = $CloudflaredExe; Args = "--config `"$CloudflaredConfig`" tunnel run x402"; Dir = (Split-Path $CloudflaredConfig); Depend = @() },
  @{ Id = 'X402-Driver';   Name = 'X402 Driver (testnet traffic)'; Exe = $NodeExe; Args = 'test\testnet\soak.js serve driver'; Dir = $BackendDir; Depend = @('X402-API', 'X402-Provider') }
)
# 改由服務取代、遷移時停用（不刪除，可以回退）的舊登入排程
$OldTasks = @('X402 Frontend', 'X402 Tunnel', 'X402 Gateway')

function Assert-Admin {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw '這個腳本需要系統管理員權限：以「以系統管理員身分執行」開啟 PowerShell 再執行。'
  }
}

function Write-Step([string]$msg) { Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $msg) -ForegroundColor Cyan }
function Write-Ok([string]$msg)   { Write-Host ("    OK  {0}" -f $msg) -ForegroundColor Green }
function Write-Warn2([string]$msg) { Write-Host ("    !!  {0}" -f $msg) -ForegroundColor Yellow }

# 秘密檔：只有本人、SYSTEM、Administrators 可讀
function Protect-SecretFile([string]$path) {
  $inh = if (Test-Path $path -PathType Container) { '(OI)(CI)' } else { '' }
  & icacls.exe $path /inheritance:r /grant:r "$($env:USERNAME):$($inh)(F)" "SYSTEM:$($inh)(F)" "Administrators:$($inh)(F)" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls 失敗：$path" }
}
function New-RandomSecret([int]$len = 32) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'.ToCharArray()
  $bytes = New-Object byte[] $len
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}
function Read-SecretFile([string]$name) {
  $p = Join-Path $SecretsDir $name
  if (-not (Test-Path $p)) { throw "缺少 $p；先執行 ops/windows/setup-postgres.ps1" }
  (Get-Content $p -Raw).Trim()
}

# 以 postgres 超級使用者在服務的 Postgres 上執行 SQL（密碼只放在這個行程的環境變數）
function Invoke-PgSuper([string]$sql, [string]$db = 'postgres') {
  # PowerShell 5.1：原生程式寫到 stderr 的訊息（例如 NOTICE）在 Stop 模式下會變成例外；這裡只看結束碼
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = Read-SecretFile 'pg-superuser.pw'
  try {
    $out = & (Join-Path $PgBin 'psql.exe') -h 127.0.0.1 -p $PgPort -U postgres -d $db -v ON_ERROR_STOP=1 -At -c $sql 2>&1
    if ($LASTEXITCODE -ne 0) { throw "psql 失敗：$out" }
    $out
  } finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue }
}

# X402-* 的啟動類型。遷移完成前維持手動：安裝後若重開機，服務不會自己在舊的資料庫上啟動，
# 也不會和舊的登入排程搶 port 3000。migrate.ps1 切換成功後改成自動（延遲），-Rollback 改回手動。
function Set-X402StartMode([ValidateSet('auto', 'manual')][string]$mode) {
  $arg = if ($mode -eq 'auto') { 'delayed-auto' } else { 'demand' }
  foreach ($s in $NodeServices) {
    if (Get-ServiceState $s.Id) {
      & sc.exe config $s.Id start= $arg | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "sc config $($s.Id) start= $arg 失敗" }
    }
  }
}

# Backend/.env 是否已經指向服務的 Postgres（遷移完成）
function Test-Migrated {
  # .env 是無 BOM 的 UTF-8：PowerShell 5.1 預設以 Big5 解碼，一律指定 UTF8
  [bool](Get-Content (Join-Path $BackendDir '.env') -Encoding UTF8 | Where-Object { $_ -match "^DATABASE_URL=.*:$PgPort/" })
}

# 服務的 Postgres 必須以 UTC 為時區：應用程式（Prisma pg adapter）寫入的時間依伺服器時區解讀，Docker 的容器原本就是 UTC
function Assert-PgUtc {
  $tz = Invoke-PgSuper 'SHOW timezone'
  if ($tz -ne 'UTC' -and $tz -ne 'Etc/UTC') {
    throw "服務的 Postgres 時區是 $tz，必須是 UTC（ALTER SYSTEM SET timezone = 'UTC'; SELECT pg_reload_conf();）"
  }
}

function Get-ServiceState([string]$id) {
  $s = Get-Service -Name $id -ErrorAction SilentlyContinue
  if ($s) { [string]$s.Status } else { $null }
}

function Test-TcpPort([int]$port) {
  $c = New-Object Net.Sockets.TcpClient
  try { $c.Connect('127.0.0.1', $port); $true } catch { $false } finally { $c.Dispose() }
}
