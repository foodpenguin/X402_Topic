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
$DbName      = 'x402_base_sepolia_66977712'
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

# ── X402-Agent：代管的代理服務（Backend/agent-service/README.md）──
# 與 Gateway 分開：自己的 database 與帳號、自己的設定檔（不讀 Backend/.env）。刻意不放進 $NodeServices：
# migrate.ps1 的切換／回退、Set-X402StartMode（遷移成功後改自動）都只處理 $NodeServices，所以不會動到它。
# 預設手動啟動，使用者完成設定、首次啟動驗證後才改自動（README「代理服務」一節）。
$AgentId            = 'X402-Agent'
$AgentDir           = Join-Path $BackendDir 'agent-service'
$AgentPort          = 4040                                   # 只綁 127.0.0.1；與 agent-service/src/config.js 的 DEFAULT_PORT 一致
$AgentDbName        = 'x402_agent'
$AgentDbUser        = 'x402_agent'
$AgentDbEnvFile     = Join-Path $SecretsDir 'agent-db.env'   # 只有 DATABASE_URL；setup-agent-db.ps1 產生，不手動編輯
$AgentEnvFile       = Join-Path $SecretsDir 'agent.env'      # 其餘設定；範本是 ops/windows/agent.env.example
$AgentEnvTemplate   = Join-Path $PSScriptRoot 'agent.env.example'
# 主金鑰與 VAPID 金鑰：檔案格式以 Backend/agent-service/README.md 為準（實作中）。必須與資料庫備份分開存放
$AgentMasterKeyFile = Join-Path $SecretsDir 'agent-master.key'
$AgentVapidKeyFile  = Join-Path $SecretsDir 'agent-vapid.key'
# 可選的網路加強（agent-firewall.ps1）：獨立的 node.exe 副本，Windows 防火牆只對這個路徑封鎖私有網段
$AgentNodeExe       = Join-Path $SvcRoot 'agent-node\node.exe'

# 有獨立的 node.exe 副本（agent-firewall.ps1 enable 建立）就用它，否則和其他服務共用 $NodeExe
function Get-AgentExe { if (Test-Path $AgentNodeExe) { $AgentNodeExe } else { $NodeExe } }

# 資料庫連線與其餘設定分兩個檔（Node 的 --env-file 可重複，後面的覆蓋前面的）。啟動前不跑 prisma migrate deploy：
# 見 README（schema 變更要先停服務、先備份，不能在每次自動重啟時悄悄執行），由 update-agent.ps1 負責
$AgentService = @{
  Id = $AgentId; Name = 'X402 Agent (MCP)'; Exe = (Get-AgentExe)
  Args = "--env-file=$AgentDbEnvFile --env-file=$AgentEnvFile src\server.js"
  Dir = $AgentDir; Depend = @($PgService)
}
# install.ps1 與 services.ps1 處理的完整清單
$AllServices = @($NodeServices) + @($AgentService)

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

# 寫出 WinSW 的設定（$SvcDir\<Id>.xml）。install.ps1 與 agent-firewall.ps1 共用；
# WinSW 在服務啟動時讀這個檔，所以變更（例如換 node.exe）在服務重新啟動後生效
function Write-ServiceXml($s) {
  $xml = Join-Path $SvcDir "$($s.Id).xml"
  $depends = ($s.Depend | ForEach-Object { "  <depend>$_</depend>" }) -join "`r`n"
  $argsXml = [Security.SecurityElement]::Escape($s.Args)
  @"
<service>
  <id>$($s.Id)</id>
  <name>$($s.Name)</name>
  <description>X402_Topic 常駐服務（ops/windows/README.md）</description>
  <executable>$($s.Exe)</executable>
  <arguments>$argsXml</arguments>
  <workingdirectory>$($s.Dir)</workingdirectory>
  <startmode>Manual</startmode>
$depends
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>30 sec</stoptimeout>
  <logpath>$LogDir</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
"@ | Set-Content -Path $xml -Encoding UTF8
  $xml
}

# 讀 KEY=VALUE 檔（Node --env-file 格式的子集：略過空行與 # 註解、可有 export、值可用成對引號包住、未加引號的值去掉行內 # 註解）。
# 回傳有序的 hashtable；檔案不存在回傳空的。不輸出任何值
function Read-EnvFile([string]$path) {
  $map = [ordered]@{}
  if (-not (Test-Path $path)) { return $map }
  foreach ($line in (Get-Content $path -Encoding UTF8)) {
    if ($line -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
      $k = $Matches[1]; $v = $Matches[2]
      # 與 Node 的 --env-file 相同：引號內的值原樣保留，引號後面可以接 # 註解
      if ($v -match '^"([^"]*)"\s*(?:#.*)?$' -or $v -match "^'([^']*)'\s*(?:#.*)?$") { $v = $Matches[1] }
      else { $v = ($v -replace '\s+#.*$', '') }
      $map[$k] = $v
    }
  }
  $map
}

# 檢查代理服務的設定是否可以啟動（不連資料庫、不輸出值）。回傳 Errors（必須修正）與 Warnings
function Test-AgentEnv {
  $errors = @(); $warnings = @()
  if (-not (Test-Path $AgentDbEnvFile)) { $errors += "缺少 $AgentDbEnvFile；先執行 ops/windows/setup-agent-db.ps1" }
  elseif (-not (Read-EnvFile $AgentDbEnvFile)['DATABASE_URL']) { $errors += "$AgentDbEnvFile 沒有 DATABASE_URL" }
  if (-not (Test-Path $AgentEnvFile)) {
    $errors += "缺少 $AgentEnvFile；先執行 ops/windows/setup-agent-db.ps1（會從 agent.env.example 複製）"
    return [pscustomobject]@{ Errors = $errors; Warnings = $warnings; Env = [ordered]@{} }
  }
  $e = Read-EnvFile $AgentEnvFile
  foreach ($k in 'PUBLIC_BASE_URL', 'CONSOLE_ORIGIN', 'CONSOLE_AUTHORIZE_URL', 'MASTER_KEY_FILE', 'GATEWAY_URL', 'RPC_URL', 'VAULT_ADDRESS', 'REGISTRY_ADDRESS') {
    if (-not $e[$k]) { $errors += "$k 未設定" }
  }
  foreach ($k in @($e.Keys)) {
    if ($e[$k] -match '[<>]') { $errors += "$k 還有沒填的 <…> 佔位符" }
  }
  if ($e.Contains('DATABASE_URL')) { $warnings += 'agent.env 裡的 DATABASE_URL 會覆蓋 agent-db.env（一般不需要）' }
  if ($e['CLIENT_IP_HEADER'] -ne 'cf-connecting-ip') { $warnings += 'CLIENT_IP_HEADER 不是 cf-connecting-ip：經 Cloudflare Tunnel 時限流會把所有人視為同一個 IP' }
  if ($e['PORT'] -and $e['PORT'] -ne "$AgentPort") { $warnings += "PORT 不是 $AgentPort：Tunnel 的 ingress、健康檢查與 update-agent.ps1 預設用 $AgentPort" }
  foreach ($k in 'MASTER_KEY_FILE', 'VAPID_KEY_FILE') {
    if (-not $e[$k]) { continue }
    # 相對路徑以服務的工作目錄（$AgentDir）為準，與 Node 實際讀檔的位置一致
    $p = $e[$k]
    if (-not [System.IO.Path]::IsPathRooted($p)) { $p = Join-Path $AgentDir $p }
    if (-not (Test-Path -LiteralPath $p)) { $errors += "$k 指向的檔案不存在" }
  }
  [pscustomobject]@{ Errors = $errors; Warnings = $warnings; Env = $e }
}

function Test-TcpPort([int]$port) {
  $c = New-Object Net.Sockets.TcpClient
  try { $c.Connect('127.0.0.1', $port); $true } catch { $false } finally { $c.Dispose() }
}
