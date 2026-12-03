# ops/windows/agent-lib.ps1
# X402-Agent 的資料庫與金鑰相關函式，由 setup-agent-db.ps1、update-agent.ps1、backup-agent.ps1 在 common.ps1 之後 dot-source。
# 不含任何秘密；密碼只放在各行程的環境變數（PGPASSWORD、DATABASE_URL），用完即清，不輸出。

# 代理服務資料庫帳號的密碼：從 agent-db.env 的 DATABASE_URL 取出（New-RandomSecret 只含英數字，不需要 URL 解碼）
function Get-AgentDbPassword {
  $url = (Read-EnvFile $AgentDbEnvFile)['DATABASE_URL']
  if (-not $url -or $url -notmatch '^postgres(?:ql)?://[^:/@]+:([^@]+)@') { throw "$AgentDbEnvFile 沒有可用的 DATABASE_URL" }
  $Matches[1]
}

# agent-db.env 不存在才產生（含新密碼）；回傳是否新建。已存在不動（重跑不會換密碼）
function Initialize-AgentDbSecret {
  if (Test-Path $AgentDbEnvFile) { return $false }
  $pw = New-RandomSecret 32
  Set-Content -Path $AgentDbEnvFile -Value "DATABASE_URL=postgresql://${AgentDbUser}:$pw@127.0.0.1:$PgPort/$AgentDbName" -Encoding ascii
  Protect-SecretFile $AgentDbEnvFile
  $true
}

# 建立（或把密碼同步成 agent-db.env 的）專用帳號：不是超級使用者、不能建資料庫與角色；session 時區預設 UTC
function Ensure-AgentRole {
  $pw = Get-AgentDbPassword
  $exists = Invoke-PgSuper "SELECT 1 FROM pg_roles WHERE rolname = '$AgentDbUser'"
  $verb = if ($exists -eq '1') { 'ALTER' } else { 'CREATE' }
  # 密碼經由暫存的 SQL 檔傳給 psql（不出現在命令列），用完即刪
  $sqlFile = Join-Path $SecretsDir 'agent-role.sql'
  Set-Content -Path $sqlFile -Value "$verb ROLE $AgentDbUser LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '$pw';" -Encoding ascii
  try {
    $ErrorActionPreference = 'Continue'
    $env:PGPASSWORD = Read-SecretFile 'pg-superuser.pw'
    $out = & (Join-Path $PgBin 'psql.exe') -h 127.0.0.1 -p $PgPort -U postgres -d postgres -v ON_ERROR_STOP=1 -q -f $sqlFile 2>&1
    if ($LASTEXITCODE -ne 0) { throw "建立資料庫帳號失敗：$out" }
  } finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
    Remove-Item $sqlFile -Force -ErrorAction SilentlyContinue
    $ErrorActionPreference = 'Stop'
  }
  Invoke-PgSuper "ALTER ROLE $AgentDbUser SET timezone TO 'UTC'" | Out-Null
  $verb
}

# 建立專用的 database（已存在就不動資料），並每次重新套用：時區 UTC、只有代理服務的帳號能連線。
# 不碰 Gateway 的 database（$DbName）
function Ensure-AgentDatabase {
  $created = $false
  if ((Invoke-PgSuper "SELECT 1 FROM pg_database WHERE datname = '$AgentDbName'") -ne '1') {
    Invoke-PgSuper "CREATE DATABASE `"$AgentDbName`" OWNER $AgentDbUser ENCODING 'UTF8' TEMPLATE template0" | Out-Null
    $created = $true
  }
  Invoke-PgSuper "ALTER DATABASE `"$AgentDbName`" SET timezone TO 'UTC'" | Out-Null
  Invoke-PgSuper "REVOKE ALL ON DATABASE `"$AgentDbName`" FROM PUBLIC" | Out-Null
  Invoke-PgSuper "GRANT CONNECT ON DATABASE `"$AgentDbName`" TO $AgentDbUser" | Out-Null
  $created
}

# 產生 32 位元組的隨機主金鑰檔。絕不覆蓋既有的檔案：覆蓋會讓資料庫裡已加密的內容永遠無法解密。
# 檔案格式（hex／base64）以 Backend/agent-service/README.md 為準
function New-AgentMasterKey([ValidateSet('hex', 'base64')][string]$Format = 'hex') {
  if (Test-Path $AgentMasterKeyFile) { throw "$AgentMasterKeyFile 已存在，不覆蓋（覆蓋會讓資料庫裡已加密的內容無法解密）" }
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $text = if ($Format -eq 'hex') { -join ($bytes | ForEach-Object { $_.ToString('x2') }) } else { [Convert]::ToBase64String($bytes) }
  Set-Content -Path $AgentMasterKeyFile -Value $text -NoNewline -Encoding ascii
  Protect-SecretFile $AgentMasterKeyFile
}

# 以代理服務的帳號執行 psql 取得單一值（驗證用）
function Invoke-AgentPsql([string]$sql) {
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = Get-AgentDbPassword
  try {
    $out = & (Join-Path $PgBin 'psql.exe') -h 127.0.0.1 -p $PgPort -U $AgentDbUser -d $AgentDbName -v ON_ERROR_STOP=1 -At -c $sql 2>&1
    if ($LASTEXITCODE -ne 0) { throw "psql（$AgentDbUser）失敗：$out" }
    $out
  } finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue; $ErrorActionPreference = 'Stop' }
}

# pg_dump -Fc 到 $BackupDir（只有本人、SYSTEM、Administrators 可讀），回傳檔案路徑。
# 這份 dump 不含主金鑰：主金鑰必須另外、分開存放（README「備份」）
function Backup-AgentDb {
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $dump = Join-Path $BackupDir ("{0}-{1}.dump" -f $AgentDbName, (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = Get-AgentDbPassword
  try {
    $out = & (Join-Path $PgBin 'pg_dump.exe') -h 127.0.0.1 -p $PgPort -U $AgentDbUser -d $AgentDbName -Fc -f $dump 2>&1
    if ($LASTEXITCODE -ne 0) { Remove-Item $dump -Force -ErrorAction SilentlyContinue; throw "pg_dump 失敗：$out" }
  } finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue; $ErrorActionPreference = 'Stop' }
  Protect-SecretFile $dump
  $dump
}

# 以 migration 工具（prisma migrate deploy／status）操作代理服務的資料庫。DATABASE_URL 只放在這個行程的環境變數。
# 回傳 @{ Code; Output }（Output 是文字，不含連線字串以外的秘密；Prisma 不會印密碼）
function Invoke-AgentPrisma([string[]]$PrismaArgs) {
  $prisma = Join-Path $AgentDir 'node_modules\prisma\build\index.js'
  if (-not (Test-Path $prisma)) { throw "缺少 $prisma；先在 Backend\agent-service 執行 npm ci（需要 devDependencies，不要加 --omit=dev）" }
  $url = (Read-EnvFile $AgentDbEnvFile)['DATABASE_URL']
  if (-not $url) { throw "$AgentDbEnvFile 沒有 DATABASE_URL" }
  $ErrorActionPreference = 'Continue'
  $env:DATABASE_URL = $url
  $env:CHECKPOINT_DISABLE = '1'; $env:PRISMA_HIDE_UPDATE_MESSAGE = '1'   # 不對外做版本檢查
  Push-Location $AgentDir
  try {
    $out = & $NodeExe $prisma @PrismaArgs 2>&1
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
    Remove-Item Env:\DATABASE_URL, Env:\CHECKPOINT_DISABLE, Env:\PRISMA_HIDE_UPDATE_MESSAGE -ErrorAction SilentlyContinue
    $ErrorActionPreference = 'Stop'
  }
  @{ Code = $code; Output = (($out | ForEach-Object { "$_" }) -join "`n") }
}
