param([string]$BridgeDirectory = (Join-Path $env:USERPROFILE '.codex-mobile-control\desktop-bridge'))
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
trap {
    $message=$_.Exception.Message
    [Console]::Error.WriteLine($message)
    if ([Environment]::UserInteractive) { [void](New-Object -ComObject WScript.Shell).Popup($message,20,'Codex（共享）',48) }
    exit 1
}

function Test-DesktopBridgeConnection([string]$Directory, [string]$DesktopExe) {
    $file=Join-Path $Directory 'endpoint.json'
    if (!(Test-Path -LiteralPath $file)) { return $false }
    $endpoint=Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($endpoint.desktopUrl -notmatch '^ws://127\.0\.0\.1:(\d+)$') { return $false }
    $port=[int]$Matches[1]
    $connections=Get-NetTCPConnection -State Established -RemoteAddress '127.0.0.1' -RemotePort $port -ErrorAction SilentlyContinue
    foreach ($connection in $connections) {
        $client=Get-CimInstance Win32_Process -Filter "ProcessId=$($connection.OwningProcess)"
        if (!$client.CommandLine -or !$client.CommandLine.Contains((Join-Path $Directory 'desktop-bridge.mjs'))) { continue }
        $shim=Get-CimInstance Win32_Process -Filter "ProcessId=$($client.ParentProcessId)"
        if (!$shim.ExecutablePath -or (Split-Path $shim.ExecutablePath -Parent) -ne $Directory) { continue }
        $parent=Get-Process -Id $shim.ParentProcessId -ErrorAction SilentlyContinue
        if ($parent.Path -eq $DesktopExe) { return $true }
    }
    return $false
}

$package=Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
if (!$package) { throw '未找到桌面 Codex 安装。' }
$executable=@('ChatGPT.exe','Codex.exe') | ForEach-Object { Join-Path $package.InstallLocation "app\$_" } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (!$executable) { throw '未找到桌面 Codex 启动程序。' }
$shim=[Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')
if (!$shim -or (Split-Path $shim -Parent) -ne $BridgeDirectory -or !(Test-Path -LiteralPath $shim -PathType Leaf)) {
    throw '共享启动组件缺失，请先修复电脑控制台的共享连接。'
}
$running=Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($executable)) -ErrorAction SilentlyContinue | Where-Object Path -eq $executable
if ($running -and !(Test-DesktopBridgeConnection $BridgeDirectory $executable)) {
    throw '桌面 Codex 正独立运行。请在托盘退出后，重新打开「Codex（共享）」。排队消息会保留。'
}
# Supply the registered bridge even if the parent process inherited the bundled CLI.
$env:CODEX_CLI_PATH=$shim
Start-Process -FilePath $executable -WindowStyle Normal
if ($running) { exit 0 }
$deadline=[DateTime]::UtcNow.AddSeconds(35)
do {
    Start-Sleep -Milliseconds 850
    if (Test-DesktopBridgeConnection $BridgeDirectory $executable) { exit 0 }
} while ([DateTime]::UtcNow -lt $deadline)
throw '未连上共享后端。请先检查电脑控制台的连接状态。'
