# ops/windows/update-agent.ps1
# 更新代理服務（X402-Agent）：停止服務 → 備份資料庫 → prisma migrate deploy → 啟動 → 健康檢查。
# 首次啟動也用這個腳本（資料庫還是空的，migrate deploy 會建立資料表）。
#
# 為什麼 migration 是獨立的一步，而不是服務啟動前自動執行：服務失敗會自動重啟（10／30／60 秒），
# 在重啟循環裡反覆跑 schema 變更無法備份、也無法在出錯時停手；舊程式也不應該在新 schema 上跑。
# 所以：先停服務、先備份、migration 成功才啟動。更新程式碼（git pull）與 npm ci 由你在執行這個腳本之前做。
#
#   -DryRun      （不需要系統管理員，服務不受影響）檢查設定與 migration 狀態，列出會做什麼
#   -SkipBackup  不做 pg_dump（不建議；第一次、資料庫是空的時候可以）
#   -NoStart     migration 完成後不啟動服務
#
#   更新前：cd D:\code\X402_Topic\Backend\agent-service ; npm ci
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\update-agent.ps1
param([switch]$DryRun, [switch]$SkipBackup, [switch]$NoStart)

. (Join-Path $PSScriptRoot 'common.ps1')
. (Join-Path $PSScriptRoot 'agent-lib.ps1')

function Wait-AgentHealth {
  $port = $AgentPort
  $p = (Test-AgentEnv).Env['PORT']
  if ($p -match '^\d+$') { $port = [int]$p }
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
    Start-Sleep 2
    try { $r = Invoke-RestMethod -TimeoutSec 5 "http://127.0.0.1:$port/healthz"; $ok = ($r.ok -eq $true) } catch { $ok = $false }
  }
  $ok
}

# ── 前置檢查（DryRun 與正式都做）──
Write-Step '0. 前置檢查'
$chk = Test-AgentEnv
foreach ($w in $chk.Warnings) { Write-Warn2 $w }
if ($chk.Errors.Count) { throw ("設定不完整，沒有做任何變更：`r`n  " + ($chk.Errors -join "`r`n  ")) }
if (-not (Test-Path (Join-Path $AgentDir 'node_modules\prisma\build\index.js'))) { throw "缺少 Backend\agent-service\node_modules：先在該目錄執行 npm ci（需要 devDependencies）" }
if (-not (Test-TcpPort $PgPort)) { throw "X402-Postgres（127.0.0.1:$PgPort）沒有在執行" }
Assert-PgUtc
$state = Get-ServiceState $AgentId
if (-not $state) { throw "$AgentId 還沒有安裝：先以系統管理員執行 install.ps1 -Only X402-Agent" }
Write-Ok "設定檢查通過；$AgentId 是 $state"

if ($DryRun) {
  Write-Step 'DryRun：prisma migrate status（唯讀）'
  $st = Invoke-AgentPrisma @('migrate', 'status')
  Write-Host $st.Output
  Write-Host ("  結束碼 {0}（0 = 已是最新；1 = 有尚未套用的 migration 或資料庫連不上，看上面的輸出）" -f $st.Code)
  Write-Step ("DryRun 完成。正式執行會：{0}備份 → migrate deploy → {1}健康檢查" -f $(if ($state -ne 'Stopped') { '停止服務 → ' } else { '' }), $(if ($NoStart) { '（-NoStart：不啟動）' } else { '啟動服務 → ' }))
  exit 0
}

Assert-Admin
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$transcript = Join-Path $LogDir ("update-agent-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
Start-Transcript -Path $transcript | Out-Null
$dump = $null
try {
  if ($state -ne 'Stopped') {
    Write-Step "1. 停止 $AgentId"
    Stop-Service $AgentId -Force
    Write-Ok '已停止'
  } else { Write-Step "1. $AgentId 已經是停止狀態" }

  Write-Step '2. 備份資料庫'
  if ($SkipBackup) { Write-Warn2 '-SkipBackup：沒有備份；migration 失敗時只能靠先前的備份' }
  else {
    $dump = Backup-AgentDb
    Write-Ok ("{0}（{1:N1} MB）" -f $dump, ((Get-Item $dump).Length / 1MB))
  }

  Write-Step '3. prisma migrate deploy'
  $r = Invoke-AgentPrisma @('migrate', 'deploy')
  Write-Host $r.Output
  if ($r.Code -ne 0) { throw "prisma migrate deploy 失敗（結束碼 $($r.Code)）" }
  Write-Ok 'migration 已套用（或已是最新）'

  if ($NoStart) { Write-Step '完成（-NoStart：服務維持停止）。啟動：services.ps1 start -Only X402-Agent' }
  else {
    Write-Step "4. 啟動 $AgentId 並做健康檢查（GET /healthz）"
    Start-Service $AgentId
    if (-not (Wait-AgentHealth)) { throw "/healthz 在 60 秒內沒有回應；看 $LogDir\$AgentId.err.log 與 $AgentId.out.log" }
    Write-Ok '/healthz 回應 ok'
    Write-Step "完成（記錄：$transcript）"
  }
} catch {
  Write-Host "失敗：$($_.Exception.Message)" -ForegroundColor Red
  if ($dump) { Write-Host "更新前的備份：$dump（還原：backup-agent.ps1 -Restore <檔案> -Yes；回退程式碼要先 git checkout 回舊版）" -ForegroundColor Yellow }
  Write-Host "服務目前是：$(Get-ServiceState $AgentId)。記錄：$transcript" -ForegroundColor Yellow
  Stop-Transcript | Out-Null
  exit 1
}
Stop-Transcript | Out-Null
