# ops/windows/backup-agent.ps1
# 代理服務（X402-Agent）資料庫的備份與還原。不需要系統管理員，但還原要先停止服務（services.ps1 stop -Only X402-Agent）。
#
# 備份（預設）：pg_dump -Fc 到 D:\x402-svc\backup\x402_agent-<時間>.dump（只有本人、SYSTEM、Administrators 可讀）。
#   這份 dump 不含主金鑰（MASTER_KEY_FILE）與 VAPID 金鑰：它們必須另外、分開存放，見 README「備份」。
#   沒有主金鑰，dump 裡加密的內容無法解密。
# -Restore <dump> -Yes：把資料庫還原成 dump 的內容。會先備份現況，再 DROP DATABASE、重建（套用時區與權限）、pg_restore。
#   還原的是整個 database：還原點之後寫入的資料會消失。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\backup-agent.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\backup-agent.ps1 -Restore D:\x402-svc\backup\x402_agent-20261202-120000.dump -Yes
param([string]$Restore, [switch]$Yes)

. (Join-Path $PSScriptRoot 'common.ps1')
. (Join-Path $PSScriptRoot 'agent-lib.ps1')

if (-not (Test-TcpPort $PgPort)) { throw "X402-Postgres（127.0.0.1:$PgPort）沒有在執行" }

if (-not $Restore) {
  Write-Step "備份 $AgentDbName"
  $dump = Backup-AgentDb
  Write-Ok ("{0}（{1:N1} MB）" -f $dump, ((Get-Item $dump).Length / 1MB))
  Write-Warn2 '主金鑰不在這份備份裡，也不要和它放在同一個地方：另外備份（README「備份」）'
  exit 0
}

# ── 還原 ──
if (-not (Test-Path $Restore)) { throw "找不到 $Restore" }
if (-not $Yes) { throw "還原會刪除目前的 $AgentDbName 並以 $Restore 取代；確認後加上 -Yes" }
$state = Get-ServiceState $AgentId
if ($state -and $state -ne 'Stopped') { throw "$AgentId 是 $state；先 services.ps1 stop -Only X402-Agent" }
Assert-PgUtc

Write-Step '驗證 dump 檔'
$ErrorActionPreference = 'Continue'
$list = & (Join-Path $PgBin 'pg_restore.exe') --list $Restore 2>&1
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($code -ne 0) { throw "不是有效的 pg_dump -Fc 檔案：$(($list | Select-Object -First 3) -join ' ')" }
Write-Ok ("可讀，{0} 個項目" -f @($list).Count)

Write-Step '還原前先備份現況'
try { $safety = Backup-AgentDb; Write-Ok $safety } catch { Write-Warn2 "現況備份失敗（$($_.Exception.Message)）；繼續還原" }

Write-Step "重建 $AgentDbName"
Ensure-AgentRole | Out-Null
if ((Invoke-PgSuper "SELECT 1 FROM pg_database WHERE datname = '$AgentDbName'") -eq '1') {
  Invoke-PgSuper "DROP DATABASE `"$AgentDbName`" WITH (FORCE)" | Out-Null
}
Ensure-AgentDatabase | Out-Null

Write-Step 'pg_restore'
$ErrorActionPreference = 'Continue'
$env:PGPASSWORD = Get-AgentDbPassword
try {
  $out = & (Join-Path $PgBin 'pg_restore.exe') -h 127.0.0.1 -p $PgPort -U $AgentDbUser -d $AgentDbName --no-owner --no-privileges --exit-on-error $Restore 2>&1
  if ($LASTEXITCODE -ne 0) { throw "pg_restore 失敗：$out" }
} finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue; $ErrorActionPreference = 'Stop' }
Write-Ok ('已還原；資料表數：' + (Invoke-AgentPsql "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'"))
Write-Step '完成。程式碼版本要與還原的資料相容；啟動：services.ps1 start -Only X402-Agent（或 update-agent.ps1 先補上較新的 migration）'
