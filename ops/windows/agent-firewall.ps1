# ops/windows/agent-firewall.ps1
# 可選的網路加強（預設不啟用；AGENT_APPROVAL_PLAN_2026-12 §6.1「對外連線控制」）。
#
# 代理服務會連到任何人註冊的供應商網址（Registry 不驗證 endpointUrl），又和 Gateway、資料庫在同一台主機。
# 應用層的 SSRF 檢查（src/net/safeFetch.js）是主要防線；這個腳本再加一層：給 X402-Agent 一份獨立的 node.exe
# （D:\x402-svc\agent-node\node.exe），以 Windows 防火牆對「這個程式路徑」封鎖往私有網段的外連。
# 其他 X402 服務共用的 node.exe 不受影響（規則只套用在這份副本上）。
#
# 封鎖的網段（外連）：10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、169.254.0.0/16（link-local，含雲端 metadata 位址）、
#   100.64.0.0/10（CGNAT，Tailscale 等），以及 IPv6 的 fc00::/7、fe80::/10。
# 不能封鎖的：loopback（127.0.0.0/8、::1）。代理服務必須連本機的 Postgres（25432）與 Gateway（3001），
#   所以 loopback 上的其他服務（Redis、前端、供應商示範、Gateway 管理端點）只能靠應用層的檢查擋住。
#
#   enable   （系統管理員；X402-Agent 必須先停止）複製 node.exe、建立防火牆規則、改寫服務設定改用副本，並做連線測試
#   disable  （系統管理員；X402-Agent 必須先停止）移除規則與副本，服務改回共用的 node.exe
#   status   顯示目前狀態並做連線測試（不需要系統管理員）
#   -DryRun  只列出會做什麼（不需要系統管理員，不改任何東西）
#
# Node 升級之後要重新 enable（副本不會自動跟著更新）；enable 重跑是安全的。
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\agent-firewall.ps1 enable
param(
  [Parameter(Mandatory = $true, Position = 0)][ValidateSet('enable', 'disable', 'status')][string]$Action,
  [switch]$DryRun
)

. (Join-Path $PSScriptRoot 'common.ps1')

$RuleName = 'X402-Agent block private networks (outbound)'
$BlockedRanges = @('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', 'fc00::/7', 'fe80::/10')
$PrivateV4 = '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)'

# 用指定的 node.exe 嘗試連線，回傳結果碼：connected、ECONNREFUSED（沒有被擋，只是沒人在聽）、EACCES（被防火牆擋下）、timeout…
function Test-NodeConnect([string]$exe, [string]$addr, [int]$port) {
  $js = "const s=require('net').connect({host:'$addr',port:$port,timeout:3000});" +
        "s.on('connect',()=>{console.log('connected');s.destroy()});" +
        "s.on('error',e=>{console.log(e.code||e.message)});" +
        "s.on('timeout',()=>{console.log('timeout');s.destroy()})"
  $ErrorActionPreference = 'Continue'
  try { $r = & $exe -e $js 2>&1 | Select-Object -First 1; "$r" } finally { $ErrorActionPreference = 'Stop' }
}

# 連線測試：loopback 必須通（Postgres），本機的私有網段位址必須被擋（EACCES）。回傳是否都符合預期
function Test-AgentFirewall {
  $ok = $true
  if (-not (Test-Path $AgentNodeExe)) { Write-Warn2 "沒有 $AgentNodeExe；先 enable"; return $false }
  $r = Test-NodeConnect $AgentNodeExe '127.0.0.1' $PgPort
  if ($r -eq 'connected') { Write-Ok "loopback：127.0.0.1:$PgPort 連得上（必要）" } else { Write-Warn2 "loopback：127.0.0.1:$PgPort → $r（代理服務連不到資料庫！）"; $ok = $false }
  $own = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -match $PrivateV4 })
  if (-not $own.Count) { Write-Warn2 '這台主機沒有私有網段的 IPv4 位址，略過封鎖測試（可手動連你的區網裝置驗證）'; return $ok }
  $addr = $own[0].IPAddress
  $blocked = Test-NodeConnect $AgentNodeExe $addr $PgPort
  $shared = Test-NodeConnect $NodeExe $addr $PgPort
  # 沒被擋的結果是 ECONNREFUSED（沒有服務聽在區網位址上）或 connected；被防火牆擋下通常是 EACCES（也可能是 timeout）
  $passes = 'connected', 'ECONNREFUSED'
  if ($blocked -notin $passes) { Write-Ok "獨立的 node.exe → ${addr}：$blocked（已封鎖）" } else { Write-Warn2 "獨立的 node.exe → ${addr}：$blocked（沒有被擋；規則沒有生效？）"; $ok = $false }
  if ($shared -in $passes) { Write-Ok "共用的 node.exe → ${addr}：$shared（不受影響）" } else { Write-Warn2 "共用的 node.exe → ${addr}：$shared（也被封鎖了？規則範圍錯誤？）"; $ok = $false }
  $ok
}

function Show-Plan {
  Write-Host "  獨立的 node.exe：$AgentNodeExe（複製自 $NodeExe）"
  Write-Host "  防火牆規則：$RuleName（Outbound、Block、Program=上面的路徑、所有設定檔）"
  Write-Host "  封鎖：$($BlockedRanges -join ', ')"
  Write-Host "  服務設定：$SvcDir\$AgentId.xml 的 executable 改為副本（服務重新啟動後生效）"
}

function Test-Rule { [bool](Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue) }

if ($Action -eq 'status') {
  Write-Step 'X402-Agent 網路加強狀態'
  Write-Host ("  獨立的 node.exe：{0}" -f $(if (Test-Path $AgentNodeExe) { '有' } else { '沒有（未啟用）' }))
  Write-Host ("  防火牆規則：{0}" -f $(if (Test-Rule) { '有' } else { '沒有' }))
  Write-Host ("  服務使用的 executable：{0}" -f $(if (Test-Path (Join-Path $SvcDir "$AgentId.xml")) { ([xml](Get-Content (Join-Path $SvcDir "$AgentId.xml") -Encoding UTF8)).service.executable } else { '(服務設定不存在)' }))
  if (Test-Path $AgentNodeExe) { [void](Test-AgentFirewall) }
  exit 0
}

if ($DryRun) {
  Write-Step ("DryRun：{0}（不會改任何東西）" -f $Action)
  if ($Action -eq 'enable') { Show-Plan } else { Write-Host "  移除規則 $RuleName、刪除 $AgentNodeExe、服務設定改回 $NodeExe" }
  exit 0
}

Assert-Admin
$state = Get-ServiceState $AgentId
if ($state -and $state -ne 'Stopped') { throw "$AgentId 是 $state；先 services.ps1 stop -Only X402-Agent（換 node.exe 必須先停止，否則檔案被占用）" }
$xmlPath = Join-Path $SvcDir "$AgentId.xml"

if ($Action -eq 'enable') {
  Write-Step '1. 獨立的 node.exe'
  New-Item -ItemType Directory -Force -Path (Split-Path $AgentNodeExe) | Out-Null
  Copy-Item $NodeExe $AgentNodeExe -Force
  Write-Ok ("{0}（node {1}）" -f $AgentNodeExe, ((& $AgentNodeExe --version) -join ''))

  Write-Step '2. 防火牆規則'
  if (Test-Rule) { Remove-NetFirewallRule -DisplayName $RuleName }
  New-NetFirewallRule -DisplayName $RuleName -Description 'X402-Agent 的獨立 node.exe 不得連往私有網段（ops/windows/agent-firewall.ps1）' `
    -Direction Outbound -Action Block -Program $AgentNodeExe -RemoteAddress $BlockedRanges -Profile Any -Enabled True | Out-Null
  Write-Ok '已建立'

  Write-Step '3. 服務設定改用獨立的 node.exe'
  $AgentService.Exe = Get-AgentExe
  if (Test-Path $xmlPath) { Write-ServiceXml $AgentService | Out-Null; Write-Ok "已改寫 $xmlPath" }
  else { Write-Ok '服務還沒安裝；install.ps1 -Only X402-Agent 會直接使用獨立的 node.exe' }

  Write-Step '4. 連線測試'
  if (-not (Test-AgentFirewall)) { throw '連線測試不符預期；看上面的訊息。需要時用 disable 移除' }
  Write-Step '完成。啟動：services.ps1 start -Only X402-Agent（loopback 的連線，例如 Postgres，不受影響）'
} else {
  Write-Step '1. 移除防火牆規則'
  if (Test-Rule) { Remove-NetFirewallRule -DisplayName $RuleName; Write-Ok '已移除' } else { Write-Ok '本來就沒有' }
  Write-Step '2. 服務改回共用的 node.exe'
  if (Test-Path $AgentNodeExe) { Remove-Item (Split-Path $AgentNodeExe) -Recurse -Force }
  $AgentService.Exe = Get-AgentExe
  if (Test-Path $xmlPath) { Write-ServiceXml $AgentService | Out-Null; Write-Ok "已改寫 $xmlPath（executable：$($AgentService.Exe)）" }
  Write-Step '完成'
}
