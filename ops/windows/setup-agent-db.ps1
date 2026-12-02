# ops/windows/setup-agent-db.ps1
# 代理服務（X402-Agent）的資料庫與設定檔準備。不需要系統管理員；可重複執行（已存在的部分不重做、不換密碼、不動資料）。
#   1. 在 X402-Postgres 建立專用帳號 x402_agent 與另一個 database x402_agent（UTF8、時區 UTC、只有該帳號能連線）。
#      不碰 Gateway 的 database 與帳號。
#   2. 密碼只放在 D:\x402-svc\secrets\agent-db.env（DATABASE_URL），ACL 只有本人、SYSTEM、Administrators；不輸出到畫面。
#   3. D:\x402-svc\secrets\agent.env：不存在才從 agent.env.example 複製（-Domain 可先填掉 <網域>），之後由你編輯。
#   4. -NewMasterKey：產生主金鑰檔（絕不覆蓋既有的）。格式以 Backend/agent-service/README.md 為準，確認後才用。
#   已存在的金鑰檔會補上 ACL。
#
#   -DryRun   只檢查並列出會做什麼（不建立任何東西；Postgres 在執行時才會查詢現況）
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\setup-agent-db.ps1 -Domain example.com
param(
  [switch]$DryRun,
  [string]$Domain,
  [switch]$NewMasterKey,
  [ValidateSet('hex', 'base64')][string]$MasterKeyFormat = 'hex'
)

. (Join-Path $PSScriptRoot 'common.ps1')
. (Join-Path $PSScriptRoot 'agent-lib.ps1')

if ($Domain -and $Domain -notmatch '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$') { throw "-Domain 只能是網域名稱（例如 example.com）：$Domain" }
if (-not (Test-Path (Join-Path $SecretsDir 'pg-superuser.pw'))) { throw "缺少 $SecretsDir\pg-superuser.pw；先執行 ops/windows/setup-postgres.ps1" }
if (-not (Test-Path $AgentEnvTemplate)) { throw "缺少範本 $AgentEnvTemplate" }
$pgUp = Test-TcpPort $PgPort
if (-not $pgUp) {
  if ($DryRun) { Write-Warn2 "X402-Postgres（127.0.0.1:$PgPort）沒有在執行：只列出計畫，不查詢現況" }
  else { throw "X402-Postgres 沒有在 127.0.0.1:$PgPort 執行；先完成 install.ps1 並啟動服務" }
}
if ($pgUp) { Assert-PgUtc }

# ── DryRun：只列出計畫 ──
if ($DryRun) {
  Write-Step "DryRun（不會建立或修改任何東西）"
  Write-Host ("  密碼檔 {0}：{1}" -f $AgentDbEnvFile, $(if (Test-Path $AgentDbEnvFile) { '已存在，保留' } else { '會產生' }))
  if ($pgUp) {
    $role = Invoke-PgSuper "SELECT 1 FROM pg_roles WHERE rolname = '$AgentDbUser'"
    $db = Invoke-PgSuper "SELECT 1 FROM pg_database WHERE datname = '$AgentDbName'"
    Write-Host ("  資料庫帳號 {0}：{1}" -f $AgentDbUser, $(if ($role -eq '1') { '已存在，只同步密碼與限制' } else { '會建立' }))
    Write-Host ("  database {0}：{1}" -f $AgentDbName, $(if ($db -eq '1') { '已存在，不動資料' } else { '會建立（UTF8、timezone=UTC）' }))
  } else { Write-Host "  資料庫帳號 $AgentDbUser、database $AgentDbName：Postgres 沒有執行，無法查詢" }
  Write-Host ("  設定檔 {0}：{1}" -f $AgentEnvFile, $(if (Test-Path $AgentEnvFile) { '已存在，保留' } else { '會從 agent.env.example 複製' + $(if ($Domain) { "（<網域> 填成 $Domain）" } else { '' }) }))
  if ($NewMasterKey) { Write-Host ("  主金鑰 {0}：{1}" -f $AgentMasterKeyFile, $(if (Test-Path $AgentMasterKeyFile) { '已存在，會拒絕覆蓋' } else { "會產生（32 位元組，$MasterKeyFormat）" })) }
  else { Write-Host ("  主金鑰 {0}：{1}" -f $AgentMasterKeyFile, $(if (Test-Path $AgentMasterKeyFile) { '已存在' } else { '還沒有（需要時加 -NewMasterKey）' })) }
  exit 0
}

New-Item -ItemType Directory -Force -Path $SecretsDir | Out-Null
Protect-SecretFile $SecretsDir

Write-Step '密碼'
if (Initialize-AgentDbSecret) { Write-Ok "已產生 $AgentDbUser 的密碼（$AgentDbEnvFile）" } else { Write-Ok 'agent-db.env 已存在，保留' }

Write-Step "資料庫帳號 $AgentDbUser"
$verb = Ensure-AgentRole
Write-Ok $(if ($verb -eq 'CREATE') { '已建立（非超級使用者、不能建資料庫與角色、時區 UTC）' } else { '已存在；密碼與限制已同步成 agent-db.env 的內容' })

Write-Step "database $AgentDbName"
$created = Ensure-AgentDatabase
Write-Ok $(if ($created) { '已建立' } else { '已存在，沒有動資料' })
Write-Ok 'timezone = UTC；只有代理服務的帳號（與 postgres）能連線'

Write-Step '以代理服務的帳號連線驗證'
$tz = Invoke-AgentPsql 'SHOW timezone'
if ($tz -notin 'UTC', 'Etc/UTC') { throw "連線的 session 時區是 $tz，必須是 UTC" }
$who = Invoke-AgentPsql 'SELECT current_user || ''@'' || current_database()'
Write-Ok "$who；timezone = $tz"

Write-Step '設定檔'
if (-not (Test-Path $AgentEnvFile)) {
  $text = [IO.File]::ReadAllText($AgentEnvTemplate, [Text.Encoding]::UTF8)
  if ($Domain) { $text = $text.Replace('<網域>', $Domain) }
  [IO.File]::WriteAllText($AgentEnvFile, $text, (New-Object Text.UTF8Encoding($false)))   # 無 BOM
  Protect-SecretFile $AgentEnvFile
  Write-Ok "已建立 $AgentEnvFile：編輯它，填入尖括號的佔位符（對照 Backend/agent-service/README.md）"
} else { Protect-SecretFile $AgentEnvFile; Write-Ok 'agent.env 已存在，保留' }

Write-Step '金鑰檔'
if ($NewMasterKey) {
  New-AgentMasterKey $MasterKeyFormat
  Write-Ok "已產生 $AgentMasterKeyFile（$MasterKeyFormat）。現在就把它備份到與資料庫備份分開的地方（README「備份」）"
}
foreach ($f in $AgentMasterKeyFile, $AgentVapidKeyFile) {
  if (Test-Path $f) { Protect-SecretFile $f; Write-Ok ("{0} 已存在，ACL 已設定" -f (Split-Path $f -Leaf)) }
  else { Write-Warn2 ("{0} 還沒有（格式與產生方式以 Backend/agent-service/README.md 為準）" -f (Split-Path $f -Leaf)) }
}

Write-Step '完成。下一步：編輯 agent.env → install.ps1 -Only X402-Agent（系統管理員）→ update-agent.ps1（系統管理員）'
