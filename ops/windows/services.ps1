# ops/windows/services.ps1
# 日常操作。status 不需要系統管理員；start／stop／restart 需要。
#   services.ps1 status                 各服務狀態、Gateway 健康
#   services.ps1 start|stop|restart     全部 X402-*（依相依順序；stop 反過來）。Postgres／Memurai 不動
#   services.ps1 restart -Only X402-API,X402-Workers   只重啟指定的服務（例如更新程式後）
#   services.ps1 stop -Only X402-Driver                只停流量產生器，Gateway 照常運作
param(
  [Parameter(Mandatory = $true, Position = 0)][ValidateSet('status', 'start', 'stop', 'restart')][string]$Action,
  [string[]]$Only
)

. (Join-Path $PSScriptRoot 'common.ps1')

# powershell.exe -File 不會把 a,b 解析成陣列，而是一個字串 "a,b"：自己拆開
if ($Only) { $Only = @($Only | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
$targets = @($NodeServices | Where-Object { -not $Only -or $Only -contains $_.Id })
if ($Only) {
  $unknown = $Only | Where-Object { $_ -notin $NodeServices.Id }
  if ($unknown) { throw "未知的服務：$($unknown -join ', ')（可用：$($NodeServices.Id -join ', ')）" }
}

function Show-Status {
  $rows = foreach ($id in (@($PgService, $RedisService) + $NodeServices.Id)) {
    $svc = Get-CimInstance Win32_Service -Filter "Name='$id'" -ErrorAction SilentlyContinue
    [pscustomobject]@{
      Service = $id
      State   = if ($svc) { $svc.State } else { '(未安裝)' }
      Start   = if ($svc) { $svc.StartMode + $(if ($svc.DelayedAutoStart) { ' (延遲)' } else { '' }) } else { '' }
      Account = if ($svc) { $svc.StartName } else { '' }
      PID     = if ($svc -and $svc.ProcessId) { $svc.ProcessId } else { '' }
    }
  }
  $rows | Format-Table -AutoSize | Out-Host
  try {
    $h = Invoke-RestMethod -TimeoutSec 10 http://127.0.0.1:3001/v1/health
    Write-Host ("Gateway：{0}（postgresql={1}，redis={2}，indexer={3}）" -f $h.status, $h.services.postgresql, $h.services.redis, $h.indexer.status)
  } catch {
    $code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { '無回應' }
    Write-Host "Gateway：HTTP $code" -ForegroundColor Yellow
  }
}

if ($Action -eq 'status') { Show-Status; exit 0 }

Assert-Admin
# 遷移前不從這裡啟動：舊的 soak 與登入排程（X402 Frontend、X402 Tunnel）還在執行，前端會搶 port 3000、Tunnel 會多一條連線。
# Gateway 的服務自己也會拒絕（soak.js serve），這裡一併擋下。停止不受限制
if ($Action -in 'start', 'restart' -and -not (Test-Migrated)) {
  throw '還沒有遷移（Backend/.env 仍指向 Docker 的資料庫）：先以系統管理員執行 ops\windows\migrate.ps1；它會停止舊的 soak 與排程再啟動服務'
}
# Stop-Service -Force 會連同相依於它的服務一起停止（例如停 X402-API 會停 Provider、Driver）。
# restart 時把這次被連帶停止、原本在執行的服務也啟動回來；stop 時列出被連帶停止的服務
$wasRunning = @($NodeServices | Where-Object { (Get-ServiceState $_.Id) -eq 'Running' } | ForEach-Object { $_.Id })
if ($Action -in 'stop', 'restart') {
  $rev = @($targets); [array]::Reverse($rev)
  foreach ($s in $rev) {
    if ((Get-ServiceState $s.Id) -ne 'Stopped') { Stop-Service $s.Id -Force; Write-Ok "$($s.Id) 停止" }
  }
  $collateral = @($wasRunning | Where-Object { $_ -notin $targets.Id -and (Get-ServiceState $_) -ne 'Running' })
  if ($collateral.Count -and $Action -eq 'stop') { Write-Warn2 ("相依的服務也一起停止了：" + ($collateral -join '、') + "（用 services.ps1 start 啟動）") }
}
if ($Action -in 'start', 'restart') {
  $toStart = @($targets.Id)
  if ($Action -eq 'restart') { $toStart += @($wasRunning | Where-Object { $_ -notin $toStart }) }
  foreach ($s in $NodeServices) {   # 依相依順序啟動
    if ($s.Id -in $toStart -and (Get-ServiceState $s.Id) -ne 'Running') { Start-Service $s.Id; Write-Ok "$($s.Id) 啟動" }
  }
}
Start-Sleep 3
Show-Status
