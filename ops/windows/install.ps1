# ops/windows/install.ps1
# 第 2 步（系統管理員）：安裝並註冊服務。可重複執行：已經存在的部分會略過或更新設定。
#   1. X402-Postgres：pg_ctl register（NetworkService，自動啟動，失敗自動重啟）
#   2. Memurai：安裝 MSI（核對 SHA256），改成只聽 127.0.0.1:26379、AOF 寫在 D:\x402-svc\memurai，失敗自動重啟；實際寫入一筆確認
#   3. X402-*：以 WinSW 註冊 Indexer／API／Workers／Provider／Frontend／Tunnel／Driver（失敗自動重啟）
#      遷移前維持「停止＋手動啟動」：重開機也不會自己在舊的資料庫上啟動、不會和現在的 soak 同時執行；
#      migrate.ps1 切換成功後才改成自動（延遲）啟動
#   4. 執行身分：跳出視窗輸入你的 Windows 密碼，套用到 X402-*（並授予「以服務方式登入」的權限）。密碼不寫入任何檔案
#   X402-Agent（代管的代理服務）也在第 3、4 步的清單裡，同樣註冊成「停止＋手動啟動」，且不受 migrate.ps1 影響
#   （設定與首次啟動見 README「代理服務（X402-Agent）」）。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\install.ps1
#   只註冊或更新指定的服務（略過第 1、2 步，也不會改動其他服務的執行身分），例如第一次加入代理服務：
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\code\X402_Topic\ops\windows\install.ps1 -Only X402-Agent
param([switch]$SkipAccount, [string[]]$Only)

. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Admin
# powershell.exe -File 不會把 a,b 解析成陣列，而是一個字串 "a,b"：自己拆開
if ($Only) { $Only = @($Only | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
if ($Only) {
  $unknown = $Only | Where-Object { $_ -notin $AllServices.Id }
  if ($unknown) { throw "未知的服務：$($unknown -join ', ')（可用：$($AllServices.Id -join ', ')）" }
}
$targets = @($AllServices | Where-Object { -not $Only -or $Only -contains $_.Id })
$transcript = Join-Path $LogDir ("install-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Start-Transcript -Path $transcript | Out-Null

function Set-Recovery([string]$id) {
  & sc.exe failure $id reset= 3600 actions= restart/10000/restart/30000/restart/60000 | Out-Null
  & sc.exe failureflag $id 1 | Out-Null
}

try {
  if (-not (Test-Path (Join-Path $PgData 'PG_VERSION'))) { throw '還沒有資料目錄：先執行 ops/windows/setup-postgres.ps1（不需要系統管理員）' }

  # -Only 時略過第 1、2 步（Postgres 與 Memurai 已經在服務，不重做、不重啟）。以下兩段不縮排，避免整段重排
  if ($Only) { Write-Step '指定了 -Only：略過 1（Postgres）與 2（Memurai）' } else {
  # ── 1. PostgreSQL ──
  Write-Step "1. $PgService"
  & icacls.exe $PgData /grant 'NT AUTHORITY\NetworkService:(OI)(CI)M' /T /Q | Out-Null
  if (-not (Get-ServiceState $PgService)) {
    $ErrorActionPreference = 'Continue'
    $out = & (Join-Path $PgBin 'pg_ctl.exe') register -N $PgService -U 'NT AUTHORITY\NetworkService' -D $PgData -S auto -w 2>&1
    $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'
    if ($code -ne 0) { throw "pg_ctl register 失敗：$out" }
    Write-Ok '已註冊'
  } else { Write-Ok '已存在' }
  Set-Recovery $PgService
  if ((Get-ServiceState $PgService) -ne 'Running') { Start-Service $PgService }
  $ready = $false
  for ($i = 0; $i -lt 30 -and -not $ready; $i++) { Start-Sleep 1; $ready = Test-TcpPort $PgPort }
  if (-not $ready) { throw "$PgService 沒有在 127.0.0.1:$PgPort 上回應；看 $PgData\log" }
  Write-Ok ("執行中：" + (Invoke-PgSuper 'SHOW server_version'))
  Write-Ok ("fsync = " + (Invoke-PgSuper 'SHOW fsync'))
  # 舊版 setup-postgres 沒有設定時區（initdb 會用 Windows 的時區）：在這裡補成 UTC，已經是 UTC 就不變
  if ((Invoke-PgSuper 'SHOW timezone') -notin 'UTC', 'Etc/UTC') {
    Invoke-PgSuper "ALTER SYSTEM SET timezone = 'UTC'" | Out-Null
    Invoke-PgSuper "ALTER SYSTEM SET log_timezone = 'UTC'" | Out-Null
    Invoke-PgSuper 'SELECT pg_reload_conf()' | Out-Null
  }
  Assert-PgUtc
  Write-Ok 'timezone = UTC'

  # ── 2. Memurai ──
  Write-Step "2. $RedisService"
  if (-not (Get-ServiceState $RedisService)) {
    $hash = (Get-FileHash $MemuraiMsi -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne $MemuraiSha256) { throw "Memurai 安裝檔的 SHA256 不符（$hash）" }
    $msiLog = Join-Path $LogDir 'memurai-msi.log'
    $p = Start-Process msiexec.exe -ArgumentList @('/i', "`"$MemuraiMsi`"", '/qn', '/norestart', "PORT=$RedisPort", 'ADD_FIREWALL_RULE=0', '/l*v', "`"$msiLog`"") -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "Memurai 安裝失敗（exit $($p.ExitCode)），看 $msiLog" }
    Write-Ok '已安裝'
  } else { Write-Ok '已存在' }
  # 由服務的命令列找出設定檔，改成只聽本機、固定埠、開啟 AOF
  $image = (Get-CimInstance Win32_Service -Filter "Name='$RedisService'").PathName
  $exeDir = Split-Path ($image -replace '^"([^"]+)".*$', '$1')
  $confPath = $null
  if ($image -match '"([^"]+\.conf)"' -or $image -match '\s(\S+\.conf)') { $confPath = $Matches[1] }
  if (-not $confPath -or -not (Test-Path $confPath)) { $confPath = Join-Path $exeDir 'memurai.conf' }
  if (-not (Test-Path $confPath)) { throw "找不到 Memurai 設定檔（服務命令列：$image）" }
  # AOF 要寫在服務帳號可寫的資料夾：預設工作目錄可能是 Program Files，服務帳號不能寫入。
  # 路徑用正斜線、不加引號：設定檔的雙引號字串會把 \x40 之類解讀成跳脫字元
  $redisData = Join-Path $SvcRoot 'memurai'
  New-Item -ItemType Directory -Force -Path $redisData | Out-Null
  $redisAccount = (Get-CimInstance Win32_Service -Filter "Name='$RedisService'").StartName
  $grantTo = if (-not $redisAccount -or $redisAccount -eq 'LocalSystem') { 'SYSTEM' } else { $redisAccount }
  & icacls.exe $redisData /grant "$($grantTo):(OI)(CI)M" /T /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "無法授權 $grantTo 寫入 $redisData" }
  $want = [ordered]@{ 'bind' = '127.0.0.1'; 'port' = "$RedisPort"; 'protected-mode' = 'yes'; 'dir' = ($redisData -replace '\\', '/'); 'appendonly' = 'yes'; 'appendfsync' = 'everysec' }
  $orig = @(Get-Content $confPath)
  $lines = @($orig)
  foreach ($k in $want.Keys) {
    $idx = -1
    for ($j = 0; $j -lt $lines.Count; $j++) { if ($lines[$j] -match "^\s*$([regex]::Escape($k))\s") { $idx = $j; break } }
    if ($idx -ge 0) { $lines[$idx] = "$k $($want[$k])" } else { $lines += "$k $($want[$k])" }
  }
  Set-Service $RedisService -StartupType Automatic
  Set-Recovery $RedisService
  if (($orig -join "`n") -ne ($lines -join "`n")) {
    # 只在第一次修改前備份（重跑時不覆蓋原始設定的備份）；設定有變才重啟，避免重跑時打斷正在服務的 Gateway
    if (-not (Test-Path "$confPath.bak-x402")) { Copy-Item $confPath "$confPath.bak-x402" }
    Set-Content -Path $confPath -Value $lines -Encoding ascii
    Restart-Service $RedisService
    Write-Ok '設定已更新並重啟'
  } else {
    if ((Get-ServiceState $RedisService) -ne 'Running') { Start-Service $RedisService }
    Write-Ok '設定沒有變更，不重啟'
  }
  $ready = $false
  for ($i = 0; $i -lt 30 -and -not $ready; $i++) { Start-Sleep 1; $ready = Test-TcpPort $RedisPort }
  if (-not $ready) { throw "$RedisService 沒有在 127.0.0.1:$RedisPort 上回應" }
  $cli = (Get-ChildItem $exeDir -Filter 'memurai-cli.exe' -Recurse | Select-Object -First 1).FullName
  # 實際寫一筆再刪掉，確認 AOF 可寫（不寫入應用程式使用的資料庫編號）
  $probe = & $cli -p $RedisPort -n 0 set x402:install-probe 1
  & $cli -p $RedisPort -n 0 del x402:install-probe | Out-Null
  $persist = (& $cli -p $RedisPort info persistence) -join "`n"
  if ($probe -ne 'OK' -or $persist -notmatch 'aof_enabled:1' -or $persist -match 'aof_last_write_status:err') { throw "Memurai 的 AOF 沒有正常運作（set=$probe）" }
  Write-Ok ("可寫入；AOF 開啟；dir → " + ((& $cli -p $RedisPort config get dir) -join ' '))
  }

  # ── 3. X402-* 服務 ──
  Write-Step '3. X402-* 服務（WinSW）'
  if (-not (Test-Path $WinSWExe)) { throw "缺少 $WinSWExe" }
  foreach ($s in $targets) {
    $exe = Join-Path $SvcDir "$($s.Id).exe"
    Write-ServiceXml $s | Out-Null
    $state = Get-ServiceState $s.Id
    if (-not $state) {
      Copy-Item $WinSWExe $exe -Force
      & $exe install | Out-Null
      if (-not (Get-ServiceState $s.Id)) { throw "$($s.Id) 註冊失敗" }
      Write-Ok "$($s.Id) 已註冊（停止中）"
    } else {
      # WinSW 只在 install 時把 <depend> 寫進服務管理員；重跑時直接以 sc config 套用目前的相依清單（空的時候是 "/"）
      $dep = if ($s.Depend.Count) { $s.Depend -join '/' } else { '/' }
      & sc.exe config $s.Id depend= $dep | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "sc config $($s.Id) depend= $dep 失敗" }
      Write-Ok "$($s.Id) 已存在（$state）；相依已套用，其餘設定重新啟動後生效"
    }
    Set-Recovery $s.Id
  }
  # 遷移前維持手動（重開機也不會在舊資料庫上自己啟動）；已經遷移過（重新執行 install 時）維持自動（延遲）
  if (Test-Migrated) { Set-X402StartMode auto; Write-Ok '已遷移：X402-* 為自動（延遲）啟動' }
  else { Set-X402StartMode manual; Write-Ok '尚未遷移：X402-* 為手動啟動，migrate.ps1 成功後才改為自動' }

  # ── 4. 執行身分 ──
  if (-not $SkipAccount) {
    Write-Step '4. 執行身分：輸入你的 Windows 登入密碼（Microsoft 帳戶就是該帳戶的密碼，不是 PIN）'
    $user = "$env:COMPUTERNAME\$env:USERNAME"
    $cred = Get-Credential -UserName $user -Message 'X402 服務以這個帳號執行'
    if (-not $cred) { throw '已取消' }
    # 授權與服務設定必須是同一個帳號：對話框裡的帳號名稱可以被改掉
    $account = if ($cred.UserName -match '\\') { $cred.UserName } else { ".\$($cred.UserName)" }
    $account = $account -replace "^$([regex]::Escape($env:COMPUTERNAME))\\", '.\'
    # 授予「以服務方式登入」（SeServiceLogonRight）
    $ntName = $account -replace '^\.\\', ($env:COMPUTERNAME + '\')
    $sid = (New-Object Security.Principal.NTAccount($ntName)).Translate([Security.Principal.SecurityIdentifier]).Value
    $tmp = Join-Path $env:TEMP 'x402-rights'
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    & secedit.exe /export /cfg "$tmp\cur.inf" /areas USER_RIGHTS | Out-Null
    $curLine = Get-Content "$tmp\cur.inf" | Where-Object { $_ -match '^SeServiceLogonRight' } | Select-Object -First 1
    if (-not $curLine -or $curLine -notmatch [regex]::Escape("*$sid")) {
      $newLine = if ($curLine) { "$curLine,*$sid" } else { "SeServiceLogonRight = *$sid" }
      @('[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1', '[Privilege Rights]', $newLine) | Set-Content "$tmp\new.inf" -Encoding Unicode
      & secedit.exe /configure /db "$tmp\x402.sdb" /cfg "$tmp\new.inf" /areas USER_RIGHTS | Out-Null
      Write-Ok '已授予「以服務方式登入」'
    } else { Write-Ok '已有「以服務方式登入」' }
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    $plain = $cred.GetNetworkCredential().Password
    foreach ($s in $targets) {
      $svc = Get-CimInstance Win32_Service -Filter "Name='$($s.Id)'"
      $r = Invoke-CimMethod -InputObject $svc -MethodName Change -Arguments @{ StartName = $account; StartPassword = $plain }
      if ($r.ReturnValue -ne 0) { throw "$($s.Id) 設定執行身分失敗（ReturnValue $($r.ReturnValue)）" }
    }
    $plain = $null
    Write-Ok "X402-* 以 $account 執行（授權與服務設定是同一個帳號）"
  }

  Write-Step '完成。X402-* 目前是停止狀態；Gateway 的下一步：ops/windows/migrate.ps1（系統管理員）；X402-Agent：README「代理服務」一節'
} catch {
  Write-Host "失敗：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host "記錄：$transcript"
  Stop-Transcript | Out-Null
  exit 1
}
Stop-Transcript | Out-Null
