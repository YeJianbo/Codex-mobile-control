param(
    [string[]]$Modules = @(),
    [switch]$SkipBuild,
    [string]$InstalledDirectory = '',
    [string]$DataDirectory = '',
    [string]$SourceDirectory = '',
    [string]$ArtifactsDirectory = '',
    [string]$DesktopBridgeDirectory = '',
    [string]$LogPath = '',
    [string]$RecoverFrom = '',
    [switch]$SkipDesktopBridge,
    [switch]$KeepRollbackSnapshot,
    [int]$LockRetryCount = 8,
    [int]$LockRetryDelayMs = 200,
    [ValidateRange(1,3600)][int]$DeploymentWaitSeconds = 300,
    [int]$HealthTimeoutMs = 15000
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding

$defaultInstalled = Join-Path $env:USERPROFILE '.codex\tools\local-console\gateway'
$defaultDataDir = Join-Path $env:USERPROFILE '.codex-mobile-control'
$defaultSource = Join-Path $PSScriptRoot 'server'
$defaultArtifacts = Join-Path $PSScriptRoot 'artifacts'
$defaultBridgeDir = Join-Path $defaultDataDir 'desktop-bridge'

$installed = if ($InstalledDirectory) { [IO.Path]::GetFullPath($InstalledDirectory) } else { [IO.Path]::GetFullPath($defaultInstalled) }
$dataDir = if ($DataDirectory) { [IO.Path]::GetFullPath($DataDirectory) } else { [IO.Path]::GetFullPath($defaultDataDir) }
$source = if ($SourceDirectory) { [IO.Path]::GetFullPath($SourceDirectory) } else { [IO.Path]::GetFullPath($defaultSource) }
$artifactsDir = if ($ArtifactsDirectory) { [IO.Path]::GetFullPath($ArtifactsDirectory) } else { [IO.Path]::GetFullPath($defaultArtifacts) }
$bridgeDir = if ($DesktopBridgeDirectory) { [IO.Path]::GetFullPath($DesktopBridgeDirectory) } else { if ($DataDirectory) { Join-Path $dataDir 'desktop-bridge' } else { [IO.Path]::GetFullPath($defaultBridgeDir) } }
$isolatedInstall = ($installed -ne [IO.Path]::GetFullPath($defaultInstalled)) -or ($dataDir -ne [IO.Path]::GetFullPath($defaultDataDir))

$installParent = Split-Path $installed -Parent
$runStamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + ([Guid]::NewGuid().ToString('N').Substring(0, 8))
$stagingRoot = Join-Path $installParent ".gateway-update-staging-$runStamp"
$stagingGateway = Join-Path $stagingRoot 'gateway'
$rollbackRoot = Join-Path $installParent ".gateway-update-rollback-$runStamp"
New-Item -ItemType Directory -Path $artifactsDir -Force | Out-Null
$effectiveLogPath = if ($LogPath) { [IO.Path]::GetFullPath($LogPath) } else { Join-Path $artifactsDir "gateway-update-$runStamp.json" }

$transactionLog = [ordered]@{
    runId = $runStamp
    startedAt = (Get-Date).ToString('o')
    mode = if ($RecoverFrom) { 'recover' } elseif ($Modules.Count -gt 0) { 'modules' } else { 'full' }
    modules = @($Modules)
    installedDirectory = $installed
    dataDirectory = $dataDir
    sourceDirectory = $source
    desktopBridgeDirectory = $bridgeDir
    stagingDirectory = $stagingRoot
    rollbackDirectory = $rollbackRoot
    rollbackManifest = $null
    status = 'initializing'
    steps = [System.Collections.Generic.List[object]]::new()
    rollbackActions = [System.Collections.Generic.List[object]]::new()
    error = $null
    completedAt = $null
}

function Write-TransactionLog {
    $parent = Split-Path $effectiveLogPath -Parent
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $json = $transactionLog | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText($effectiveLogPath, $json, [Text.UTF8Encoding]::new($false))
}

function Add-TransactionStep([string]$name, [string]$state, [string]$detail = '') {
    $transactionLog.steps.Add([ordered]@{
        at = (Get-Date).ToString('o')
        step = $name
        state = $state
        detail = $detail
    })
    Write-TransactionLog
}

function Invoke-WithLockRetry([scriptblock]$Action, [string]$Description) {
    $attempt = 0
    while ($true) {
        try {
            return & $Action
        } catch {
            $attempt++
            if ($attempt -gt $LockRetryCount) {
                throw "$Description 在重试 $LockRetryCount 次后仍被占用或失败：$($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds $LockRetryDelayMs
        }
    }
}

function Copy-FileTransactional([string]$SourceFile, [string]$DestinationFile) {
    $destParent = Split-Path $DestinationFile -Parent
    if ($destParent) { New-Item -ItemType Directory -Path $destParent -Force | Out-Null }
    # Windows keeps running launchers mapped. Replace their directory entry
    # instead of opening the live image for writing, including during rollback.
    if ($DestinationFile.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase) -and
        (Test-Path -LiteralPath $DestinationFile -PathType Leaf)) {
        if ((Get-FileHashHex $SourceFile) -eq (Get-FileHashHex $DestinationFile)) { return }
        $images = Join-Path $rollbackRoot 'images'
        New-Item -ItemType Directory -Path $images -Force | Out-Null
        $swap = Join-Path $images ([Guid]::NewGuid().ToString('N'))
        [IO.File]::Copy($SourceFile, "$swap.next")
        Invoke-WithLockRetry -Description "更新程序 $DestinationFile" -Action {
            [IO.File]::Replace("$swap.next", $DestinationFile, "$swap.previous")
        }
        return
    }
    Invoke-WithLockRetry -Description "写入文件 $DestinationFile" -Action {
        $in = [IO.File]::Open($SourceFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        try {
            $out = [IO.File]::Open($DestinationFile, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try { $in.CopyTo($out) } finally { $out.Dispose() }
        } finally { $in.Dispose() }
    }
}

function Get-FileHashHex([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '') }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}

function Sync-TreeTransactional([string]$SourceDir, [string]$TargetDir) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
    $expectedNames = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in (Get-ChildItem -LiteralPath $SourceDir -Force)) {
        [void]$expectedNames.Add($entry.Name)
        $dest = Join-Path $TargetDir $entry.Name
        if ($entry.PSIsContainer) {
            Sync-TreeTransactional $entry.FullName $dest
        } else {
            Copy-FileTransactional $entry.FullName $dest
        }
    }
    foreach ($existing in (Get-ChildItem -LiteralPath $TargetDir -Force)) {
        if (-not $expectedNames.Contains($existing.Name)) {
            if ($existing.PSIsContainer) {
                Remove-TreeTransactional $existing.FullName
                Invoke-WithLockRetry -Description "删除多余目录 $($existing.FullName)" -Action { Remove-Item -LiteralPath $existing.FullName -Force -ErrorAction Stop }
            } else {
                Invoke-WithLockRetry -Description "删除多余文件 $($existing.FullName)" -Action {
                    $fs = [IO.File]::Open($existing.FullName, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
                    $fs.Dispose()
                    Remove-Item -LiteralPath $existing.FullName -Force -ErrorAction Stop
                }
            }
        }
    }
}

function Restore-TreeTransactional([string]$BackupDir, [string]$TargetDir) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
    $expectedNames = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in (Get-ChildItem -LiteralPath $BackupDir -Force)) {
        [void]$expectedNames.Add($entry.Name)
        $dest = Join-Path $TargetDir $entry.Name
        if ($entry.PSIsContainer) {
            Restore-TreeTransactional $entry.FullName $dest
        } else {
            $needsRestore = -not (Test-Path -LiteralPath $dest)
            if (-not $needsRestore) {
                $srcLen = (Get-Item -LiteralPath $entry.FullName).Length
                $dstLen = (Get-Item -LiteralPath $dest).Length
                if ($srcLen -ne $dstLen -or (Get-FileHashHex $entry.FullName) -ne (Get-FileHashHex $dest)) {
                    $needsRestore = $true
                }
            }
            if ($needsRestore) {
                Copy-FileTransactional $entry.FullName $dest
            }
        }
    }
    foreach ($existing in (Get-ChildItem -LiteralPath $TargetDir -Force)) {
        if (-not $expectedNames.Contains($existing.Name)) {
            if ($existing.PSIsContainer) {
                Remove-TreeTransactional $existing.FullName
                Invoke-WithLockRetry -Description "清理新增目录 $($existing.FullName)" -Action { Remove-Item -LiteralPath $existing.FullName -Force -ErrorAction Stop }
            } else {
                Invoke-WithLockRetry -Description "清理新增文件 $($existing.FullName)" -Action {
                    Remove-Item -LiteralPath $existing.FullName -Force -ErrorAction Stop
                }
            }
        }
    }
}

function Copy-TreeTransactional([string]$FromDir, [string]$ToDir) {
    New-Item -ItemType Directory -Path $ToDir -Force | Out-Null
    foreach ($entry in (Get-ChildItem -LiteralPath $FromDir -Force)) {
        $dest = Join-Path $ToDir $entry.Name
        if ($entry.PSIsContainer) {
            Copy-TreeTransactional $entry.FullName $dest
        } else {
            Copy-FileTransactional $entry.FullName $dest
        }
    }
}

function Remove-TreeTransactional([string]$TargetDir) {
    if (-not (Test-Path -LiteralPath $TargetDir)) { return }
    Invoke-WithLockRetry -Description "清理目录 $TargetDir" -Action {
        Get-ChildItem -LiteralPath $TargetDir -Force | ForEach-Object {
            if ($_.PSIsContainer) {
                Remove-TreeTransactional $_.FullName
                Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop
            } else {
                # Probe write-exclusive open before unlink so active locks trip bounded retry cleanly.
                $fs = [IO.File]::Open($_.FullName, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
                $fs.Dispose()
                Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop
            }
        }
    }
}

function Get-GatewayOwnerProcess([int]$Port, [string]$GatewayRoot) {
    $normalizedRoot = $GatewayRoot.Replace('/', '\').TrimEnd('\')
    $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 0) {
        throw "端口 $Port 当前没有监听中的网关进程，未修改程序。"
    }
    foreach ($listener in $listeners) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)" -ErrorAction SilentlyContinue
        if ($proc -and $proc.CommandLine) {
            if ($proc.ExecutablePath -eq "$normalizedRoot\dist\services\cmc-gateway.exe") {
                $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.ParentProcessId)" -ErrorAction Stop
                if (!$proc -or $proc.Name -ne 'node.exe') { continue }
            }
            $cmdNorm = $proc.CommandLine.Replace('/', '\')
            if ($cmdNorm -like "*$normalizedRoot\dist\index.js*") {
                return [pscustomobject]@{
                    Pid = [int]$proc.ProcessId
                    CommandLine = $proc.CommandLine
                }
            }
        }
    }
    $first = Get-CimInstance Win32_Process -Filter "ProcessId = $($listeners[0].OwningProcess)" -ErrorAction SilentlyContinue
    throw "端口 $Port 上的服务不属于目标安装目录（PID=$($listeners[0].OwningProcess), CMD=$($first.CommandLine)），未做修改。"
}

function Assert-GatewayNoBlockingWork([string]$ProbeScript, [string]$HostInfoFile) {
    $statusJson = & node.exe $ProbeScript state
    if ($LASTEXITCODE -ne 0) { throw '网关状态读取失败，未更新。' }
    $status = $statusJson | ConvertFrom-Json
    $threads = @($status.threads)
    $runtime = $status.runtime
    # Shared desktop Codex owns its process and turns; reconnecting the gateway does
    # not stop them. Managed CLI turns and other harnesses depend on this gateway.
    $blockingThreads = @($threads | Where-Object {
        $_.status -eq 'running' -and ($runtime.transport -ne 'desktop' -or $_.id -match '^(?:claude-(?!desktop-)|antigravity-|grok-|deepseek-|hermes-|opencode-|zcode-|pi-|commandcode-|acp-)')
    })
    if ($blockingThreads.Count -gt 0) {
        # A PID alone can be recycled. Match the installed worker and its
        # loopback listener, then ask that worker which turns it still owns.
        $owners = @{}
        $workerPath = [IO.Path]::GetFullPath((Join-Path $installed 'dist\agentHost.js'))
        $workerIds = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
            $_.CommandLine -and $_.CommandLine.Replace('/', '\').IndexOf($workerPath, [StringComparison]::OrdinalIgnoreCase) -ge 0
        } | ForEach-Object ProcessId)
        $listeners = @{}
        Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue | Where-Object {
            $_.OwningProcess -in $workerIds
        } | ForEach-Object { $listeners[[int]$_.LocalPort] = $_.OwningProcess }
        $descriptors = Get-ChildItem -LiteralPath (Split-Path $HostInfoFile -Parent) -File -Filter 'agent-host*.json'
        foreach ($file in $descriptors) {
            if ($file.Name -notmatch '^agent-host(?:-[a-z][a-z0-9-]{0,40})?\.json$') { continue }
            $socket = $null
            try {
                $info = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
                if (!$info.pid -or !$info.token -or $listeners[[int]$info.port] -ne $info.pid) { continue }
                $socket = [Net.Sockets.TcpClient]::new()
                if (!$socket.ConnectAsync('127.0.0.1', [int]$info.port).Wait(1200)) { continue }
                $stream = $socket.GetStream()
                $stream.WriteTimeout = 1200
                $hello = [Text.Encoding]::UTF8.GetBytes((@{type='hello';token=$info.token} | ConvertTo-Json -Compress) + [char]10)
                $stream.Write($hello, 0, $hello.Length)
                $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
                $frame = $reader.ReadLineAsync()
                if (!$frame.Wait(1500)) { continue }
                $ready = $frame.Result | ConvertFrom-Json
                if ($ready.type -ne 'ready' -or $ready.pid -ne $info.pid -or $ready.revision -ne $info.revision) { continue }
                foreach ($threadId in $ready.running) { $owners[$threadId] = $true }
            } catch {
                # A missing, busy or vanished owner leaves its tasks blocking.
            } finally {
                if ($socket) { $socket.Dispose() }
            }
        }
        $unowned = @($blockingThreads | Where-Object { !$owners.ContainsKey($_.id) })
        if ($unowned.Count -gt 0) {
            throw ('网关承载的任务仍在执行：' + (($unowned | ForEach-Object title) -join '、'))
        }
    }
    if ($runtime.pendingRequests -gt 0) {
        throw '网关有尚未完成的请求，请稍后再更新。'
    }
}

function Stop-VerifiedGatewayProcess([int]$PidToStop, [int]$Port) {
    $proc = Get-Process -Id $PidToStop -ErrorAction SilentlyContinue
    if ($proc) {
        Stop-Process -Id $PidToStop -ErrorAction SilentlyContinue
        $deadline = [DateTime]::UtcNow.AddMilliseconds(5000)
        while ([DateTime]::UtcNow -lt $deadline) {
            if (-not (Get-Process -Id $PidToStop -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 100
        }
        if (Get-Process -Id $PidToStop -ErrorAction SilentlyContinue) {
            Stop-Process -Id $PidToStop -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 300
        }
    }
    $waitPortDeadline = [DateTime]::UtcNow.AddMilliseconds(3000)
    while ([DateTime]::UtcNow -lt $waitPortDeadline) {
        $stillListening = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $Port
        if (-not $stillListening) { break }
        Start-Sleep -Milliseconds 100
    }
}

function Get-LaunchingGateway([string]$Entry) {
    $pattern = '^(?:"[^"]+"|\S+)\s+"?' + [regex]::Escape($Entry) + '"?(?:\s|$)'
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match $pattern
    } | Select-Object -First 1
}

function Start-AndVerifyGateway([string]$GatewayRoot, [string]$ProbeScript, [string]$ExpectedVersion, [string]$StdoutLog, [string]$StderrLog, [int]$TimeoutMs) {
    $nodeExe = (Get-Command node.exe).Source
    $entry = Join-Path $GatewayRoot 'dist\index.js'
    $configPath = Join-Path $env:CODEX_MOBILE_CONTROL_HOME 'server.json'
    $port = [int](Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json).port
    # A rollback may launch an older gateway that still trusts the caller's AgentHost scope.
    $workerScope = $env:CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE
    $workerAgents = $env:CODEX_MOBILE_CONTROL_AGENTS
    $workerPath = $env:Path
    try {
        if ($workerScope) {
            $env:CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE = $null
            if ($workerAgents -eq $workerScope -or $workerAgents -eq 'none') {
                $configuredAgents = [Environment]::GetEnvironmentVariable('CODEX_MOBILE_CONTROL_AGENTS', 'User')
                if (!$configuredAgents) { $configuredAgents = [Environment]::GetEnvironmentVariable('CODEX_MOBILE_CONTROL_AGENTS', 'Machine') }
                $env:CODEX_MOBILE_CONTROL_AGENTS = $configuredAgents
            }
        }
        # The installed supervisor may already be bringing this same worker up.
        $launching = Get-LaunchingGateway -Entry $entry
        if ($launching) {
            $proc = Get-Process -Id $launching.ProcessId
        } else {
            # A maintenance shell can have a narrower PATH than the installed service.
            if (-not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) {
                $gitRoot = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\GitForWindows' -Name InstallPath -ErrorAction SilentlyContinue
                if ($gitRoot -and (Test-Path -LiteralPath (Join-Path $gitRoot 'cmd\git.exe') -PathType Leaf)) {
                    $env:Path = "$workerPath;$(Join-Path $gitRoot 'cmd')"
                }
            }
            $proc = Start-Process -FilePath $nodeExe -ArgumentList ('"' + $entry + '"') -WorkingDirectory $GatewayRoot -WindowStyle Hidden -RedirectStandardOutput $StdoutLog -RedirectStandardError $StderrLog -PassThru
        }
    } finally {
        $env:Path = $workerPath
        $env:CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE = $workerScope
        $env:CODEX_MOBILE_CONTROL_AGENTS = $workerAgents
    }
    $pollStepMs = 250
    $maxAttempts = [Math]::Max(4, [int][Math]::Ceiling($TimeoutMs / $pollStepMs))
    $lastError = ''
    for ($i = 0; $i -lt $maxAttempts; $i++) {
        Start-Sleep -Milliseconds $pollStepMs
        if ($proc.HasExited -and !([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port)) {
            # A supervisor launch can win ownership between detection and Start-Process.
            # Its HTTP listener comes up only after recovery. Still require the same
            # health, version and installed-directory checks before accepting it.
            $successor = Get-LaunchingGateway -Entry $entry
            if ($successor -and $successor.ProcessId -ne $proc.Id) {
                $proc = Get-Process -Id $successor.ProcessId
                continue
            }
            $errText = if (Test-Path -LiteralPath $StderrLog) { (Get-Content -LiteralPath $StderrLog -Raw -ErrorAction SilentlyContinue) } else { '' }
            throw "网关进程启动后提前退出（退出码 $($proc.ExitCode)）：$errText"
        }
        try {
            $healthRaw = & $nodeExe $ProbeScript health 2>$null
            if ($LASTEXITCODE -eq 0 -and $healthRaw) {
                $health = $healthRaw | ConvertFrom-Json
                if ($health.ok) {
                    if ($ExpectedVersion -and $health.version -and ($health.version -ne $ExpectedVersion)) {
                        throw "健康检查版本不匹配：期望 $ExpectedVersion，实际 $($health.version)"
                    }
                    $owner = Get-GatewayOwnerProcess -Port $port -GatewayRoot $GatewayRoot
                    return [pscustomobject]@{
                        Pid = $owner.Pid
                        Health = $health
                    }
                }
            }
        } catch {
            $lastError = $_.Exception.Message
        }
    }
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
    throw "健康检查超时（${TimeoutMs}ms）：$lastError"
}

function Restore-FromOperations($Operations, [System.Collections.Generic.List[object]]$Actions) {
    $list = @($Operations)
    for ($idx = $list.Count - 1; $idx -ge 0; $idx--) {
        $op = $list[$idx]
        if ($op.kind -eq 'file') {
            if ($op.existedBefore -and (Test-Path -LiteralPath $op.backup)) {
                $needsFileRestore = -not (Test-Path -LiteralPath $op.target)
                if (-not $needsFileRestore) {
                    $bakLen = (Get-Item -LiteralPath $op.backup).Length
                    $tgtLen = (Get-Item -LiteralPath $op.target).Length
                    if ($bakLen -ne $tgtLen -or (Get-FileHashHex $op.backup) -ne (Get-FileHashHex $op.target)) {
                        $needsFileRestore = $true
                    }
                }
                if ($needsFileRestore) {
                    Copy-FileTransactional $op.backup $op.target
                    $Actions.Add("restored file $($op.rel)")
                }
            } elseif (-not $op.existedBefore -and (Test-Path -LiteralPath $op.target)) {
                Invoke-WithLockRetry -Description "删除新增文件 $($op.target)" -Action { Remove-Item -LiteralPath $op.target -Force -ErrorAction Stop }
                $Actions.Add("removed added file $($op.rel)")
            }
        } else {
            if ($op.existedBefore -and (Test-Path -LiteralPath $op.backup)) {
                Restore-TreeTransactional $op.backup $op.target
                $Actions.Add("restored tree $($op.rel)")
            } elseif (-not $op.existedBefore -and (Test-Path -LiteralPath $op.target)) {
                Remove-TreeTransactional $op.target
                Remove-Item -LiteralPath $op.target -Recurse -Force -ErrorAction SilentlyContinue
                $Actions.Add("removed added tree $($op.rel)")
            }
        }
    }
}

function Get-ManifestValue($Manifest, [string]$Name) {
    if ($null -eq $Manifest) { return @{ Present = $false; Value = $null } }
    if ($Manifest -is [System.Collections.IDictionary]) {
        if ($Manifest.Contains($Name)) { return @{ Present = $true; Value = $Manifest[$Name] } }
        return @{ Present = $false; Value = $null }
    }
    $prop = $Manifest.PSObject.Properties[$Name]
    if ($null -ne $prop) { return @{ Present = $true; Value = $prop.Value } }
    return @{ Present = $false; Value = $null }
}

function Restore-DesktopBridgeState($Manifest, $Actions) {
    if ($null -eq $Manifest) { return }
    $cli = Get-ManifestValue $Manifest 'codexCliPathBefore'
    if ($cli.Present) {
        $value = if ($null -eq $cli.Value) { $null } else { [string]$cli.Value }
        $current = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')
        if ($current -ne $value) {
            [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH',$value,'User')
            $env:CODEX_CLI_PATH = $value
            if (-not ('CodexUpdateEnvironmentBroadcast' -as [type])) {
                Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexUpdateEnvironmentBroadcast {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
}
'@
            }
            $result = [UIntPtr]::Zero
            [void][CodexUpdateEnvironmentBroadcast]::SendMessageTimeout([IntPtr]0xffff,0x001A,[UIntPtr]::Zero,'Environment',2,5000,[ref]$result)
            if ($null -ne $Actions) { $Actions.Add('restored CODEX_CLI_PATH') }
        }
    }
    $installation = Get-ManifestValue $Manifest 'installationJson'
    if ($installation.Present -and $null -ne $installation.Value) {
        $pathEntry = Get-ManifestValue $installation.Value 'path'
        if ($pathEntry.Present -and $pathEntry.Value) {
            $targetPath = [string]$pathEntry.Value
            $existed = (Get-ManifestValue $installation.Value 'existed').Value -eq $true
            if ($existed) {
                $content = (Get-ManifestValue $installation.Value 'content').Value
                if ($content -is [string]) {
                    $bytes = [Convert]::FromBase64String($content)
                    $same = $false
                    if (Test-Path -LiteralPath $targetPath) {
                        $currentBytes = [IO.File]::ReadAllBytes($targetPath)
                        if ($currentBytes.Length -eq $bytes.Length) {
                            $same = $true
                            for ($i = 0; $i -lt $bytes.Length; $i++) {
                                if ($currentBytes[$i] -ne $bytes[$i]) { $same = $false; break }
                            }
                        }
                    }
                    if (-not $same) {
                        $parent = Split-Path -Path $targetPath -Parent
                        if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
                        [IO.File]::WriteAllBytes($targetPath, $bytes)
                        if ($null -ne $Actions) { $Actions.Add('restored installation.json') }
                    }
                }
            } elseif (Test-Path -LiteralPath $targetPath) {
                Remove-Item -LiteralPath $targetPath -Force
                if ($null -ne $Actions) { $Actions.Add('removed installation.json') }
            }
        }
    }
}

function Resolve-RecoveryManifestPath([string]$Target) {
    $resolved = [IO.Path]::GetFullPath($Target)
    if (Test-Path -LiteralPath $resolved -PathType Container) {
        $candidate = Join-Path $resolved 'manifest.json'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
        throw "恢复目录缺少 manifest.json：$resolved"
    }
    if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "未找到恢复清单或事务日志：$resolved"
    }
    $raw = Get-Content -LiteralPath $resolved -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($raw.PSObject.Properties['operations'] -and $raw.PSObject.Properties['installed']) {
        return $resolved
    }
    if ($raw.PSObject.Properties['rollbackManifest'] -and $raw.rollbackManifest -and (Test-Path -LiteralPath $raw.rollbackManifest)) {
        return $raw.rollbackManifest
    }
    if ($raw.PSObject.Properties['rollbackDirectory'] -and $raw.rollbackDirectory) {
        $candidate = Join-Path $raw.rollbackDirectory 'manifest.json'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    throw "事务日志尚未进入可回滚切换或未关联恢复清单：$resolved"
}

function Enter-GatewayDeploymentWindow([string]$Directory, [int]$TimeoutSeconds, [scriptblock]$OnQueued) {
    # A kernel mutex survives a gateway restart and is abandoned if the installer dies.
    $pathKey = [IO.Path]::GetFullPath($Directory).TrimEnd([char[]]'\/').ToUpperInvariant()
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($pathKey))).Replace('-', '') }
    finally { $sha.Dispose() }
    $mutex = [Threading.Mutex]::new($false, "Global\CMC-Gateway-Deploy-$key")
    $owned = $false
    $queued = $false
    try {
        try {
            $owned = $mutex.WaitOne(0)
            if (-not $owned) {
                $queued = $true
                Write-Host "部署窗口占用中，排队等待 $Directory（最多 $TimeoutSeconds 秒）"
                if ($OnQueued) { & $OnQueued }
                $owned = $mutex.WaitOne([TimeSpan]::FromSeconds($TimeoutSeconds))
            }
        } catch [Threading.AbandonedMutexException] {
            $owned = $true
            $queued = $true
            Write-Warning '上一部署进程已退出，已接管窗口，将重新检查安装状态。'
        }
        if (-not $owned) { throw "部署排队超时，未改动安装目录 $Directory" }
        Write-Host "已获得部署窗口 $Directory"
        return [pscustomobject]@{ Mutex = $mutex; Queued = $queued; Directory = $Directory }
    } catch {
        if ($owned) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
        throw
    }
}

$deploymentWindow = $null
try {
if ($RecoverFrom) {
    $manifestPath = Resolve-RecoveryManifestPath -Target $RecoverFrom
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $recInstalled = [string]$manifest.installed
    $deploymentWindow = Enter-GatewayDeploymentWindow $recInstalled $DeploymentWaitSeconds
    $recDataDir = [string]$manifest.dataDir
    $recProbe = if ($manifest.probe -and (Test-Path -LiteralPath $manifest.probe)) { [string]$manifest.probe } else { Join-Path $source 'scripts\local-gateway-check.mjs' }
    $recOldVersion = [string]$manifest.oldGatewayVersion
    $recServerConfigPath = Join-Path $recDataDir 'server.json'
    if (-not (Test-Path -LiteralPath $recServerConfigPath)) { throw "恢复失败：缺少配置文件 $recServerConfigPath" }
    $recConfig = Get-Content -LiteralPath $recServerConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json

    $transactionLog.installedDirectory = $recInstalled
    $transactionLog.dataDirectory = $recDataDir
    $transactionLog.desktopBridgeDirectory = [string]$manifest.bridgeDir
    $transactionLog.rollbackManifest = $manifestPath
    $transactionLog.status = 'recovering-interrupted'
    Add-TransactionStep 'recover-start' 'started' "manifest=$manifestPath"

    $prevRecHome = $env:CODEX_MOBILE_CONTROL_HOME
    $prevRecHost = $env:CODEX_MOBILE_CONTROL_AGENT_HOST
    $env:CODEX_MOBILE_CONTROL_HOME = $recDataDir
    try {
        # Ensure no stray partially-upgraded process is still holding the port or installed files.
        $listener = Get-NetTCPConnection -LocalPort ([int]$recConfig.port) -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($listener) {
            $owner = Get-GatewayOwnerProcess -Port ([int]$recConfig.port) -GatewayRoot $recInstalled
            Stop-VerifiedGatewayProcess -PidToStop $owner.Pid -Port ([int]$recConfig.port)
            $transactionLog.rollbackActions.Add("stopped residual pid $($owner.Pid)")
        }
        Restore-FromOperations -Operations $manifest.operations -Actions $transactionLog.rollbackActions
        Restore-DesktopBridgeState -Manifest $manifest -Actions $transactionLog.rollbackActions
        Add-TransactionStep 'recover-files' 'done' "actions=$($transactionLog.rollbackActions.Count)"

        $env:CODEX_MOBILE_CONTROL_AGENT_HOST = '1'
        $restored = Start-AndVerifyGateway -GatewayRoot $recInstalled -ProbeScript $recProbe -ExpectedVersion $recOldVersion -StdoutLog (Join-Path $artifactsDir 'installed-gateway.log') -StderrLog (Join-Path $artifactsDir 'installed-gateway.err.log') -TimeoutMs $HealthTimeoutMs
        $transactionLog.rollbackActions.Add("restarted old gateway pid=$($restored.Pid) version=$($restored.Health.version)")
        $transactionLog.status = 'recovered'
        $transactionLog.completedAt = (Get-Date).ToString('o')
        Add-TransactionStep 'recover-verify' 'done' "pid=$($restored.Pid), version=$($restored.Health.version)"
        Write-Host "中断恢复完成：已恢复旧版本 v$($restored.Health.version) (PID=$($restored.Pid))。"
        exit 0
    } catch {
        $transactionLog.error = $_.Exception.Message
        $transactionLog.status = 'recover-failed'
        $transactionLog.completedAt = (Get-Date).ToString('o')
        Add-TransactionStep 'recover-failure' 'error' $transactionLog.error
        throw
    } finally {
        if ($null -eq $prevRecHome) { Remove-Item Env:CODEX_MOBILE_CONTROL_HOME -ErrorAction SilentlyContinue }
        else { $env:CODEX_MOBILE_CONTROL_HOME = $prevRecHome }
        if ($null -eq $prevRecHost) { Remove-Item Env:CODEX_MOBILE_CONTROL_AGENT_HOST -ErrorAction SilentlyContinue }
        else { $env:CODEX_MOBILE_CONTROL_AGENT_HOST = $prevRecHost }
    }
}

$moduleFiles = @{}
$Modules = @($Modules | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$requestedModules = @($Modules)
# The public listener and route handoff change together. Stage and roll back
# the same set even when the caller selects just the shell or native binary.
# The Huddle reader, writer and host share the mailbox and conversation
# protocols. Selecting either binary must also stage their callers.
$entryModules = @(
    'index', 'rustGateway', 'rustGatewayBinary', 'rustRead', 'rustTransport', 'rustReadBinary', 'rustWriteBinary', 'huddleSubagents', 'agentBus', 'shell', 'httpsConfig',
    'gatewayPolicy', 'gatewayPolicyWasm', 'dispatchRetryPolicy', 'subagentPolicy', 'eventHub', 'eventSocketWriter', 'huddleDelivery', 'rustSubagentsBinary', 'agyCli', 'agyTurnResult', 'agySessionTokens',
    'auth', 'roleAuth', 'deviceProof', 'gatewayTransport', 'threadReading', 'threadToolsRoutes', 'modelDirectory', 'stateStore', 'sidebarRoutes', 'sidebarPage', 'nativeSessionAliases', 'zcodeNativeSessions', 'zcodeModelContext', 'agyDesktopSessions',
    'claudeDesktopSessions', 'claudePeerInbox', 'claudeDesktopUi', 'claudeSessionTokens', 'agyDesktopSend', 'desktopLocalAgentProviders', 'desktopLocalIpc', 'desktopLocalAgentTransport',
    'gatewaySettings', 'agentInstructions', 'channelRoutes', 'consoleManagement', 'desktopControl',
    # These exports and their callers switch from synchronous to async together.
    'desktopSidebar', 'codexSessions', 'modelCatalog', 'desktopLocalTransport', 'huddle', 'codexGoals', 'codexGoalSnapshot', 'sessionManager', 'historyWorker', 'historyWorkers', 'uploadStorage', 'fileUploads', 'imageUploads', 'followupQueue', 'geminiWebAdvisor', 'crossHarnessTasks', 'crossHarnessTaskListing', 'crossHarnessTaskRoutes', 'assistantModelCatalog', 'concurrencyScheduler', 'dagScheduler', 'deterministicNodes', 'workflowDagStudio', 'workflowDagStudioRoutes', 'deepseekNativeSessions', 'dshDesktopBridge', 'codexTokenUsage',
    'commandReceipts', 'receiptStore', 'storedThreadHistory', 'rolloutReader', 'subagentRetention', 'piSessionTokens', 'piSessionFork',
    'usage', 'usageRoutes', 'usageTrends', 'mobileStatistics', 'localConsole', 'zcodeDesktopSteer', 'rustEventWriter',
    'workspaceRoutes', 'workspaceFiles', 'workspaceGit', 'projects', 'previewProxy', 'threadOutputFiles', 'sessionTokenLedger',
    'agentHost', 'agentHostProtocol', 'agentSessions', 'remoteAgentSessions', 'agentExecutable', 'agentProtocol', 'agyAcp', 'piRpc',
    'collaborationArtifacts', 'piShellLeaseBroker', 'sqliteWriteRetry', 'remoteHostFederation', 'piPeerExtension', 'peerProofStore',
    'rustSync', 'automations', 'crossHandoffContinue', 'zcodeAutomationExecution', 'zcodeAutomations', 'zcodeDesktop', 'zcodeScheduledRun', 'gatewayGoals'
)
if ($Modules | Where-Object { $_ -in $entryModules }) {
    $Modules = @($Modules | Where-Object { $_ -notin $entryModules }) + $entryModules
    foreach ($dependency in @('configStore')) {
        if ($dependency -notin $Modules) { $Modules += $dependency }
    }
    $transactionLog.modules = $Modules
}
# The two discovery catalogs are generated from this exact SDK script.
$mcpModules = @('rustMcpBinary','mcpCatalog','mcpAgyCatalog','crossHarnessMcp','harnessAcp')
if ($Modules | Where-Object { $_ -in $mcpModules }) {
    $Modules = @($Modules | Where-Object { $_ -notin $mcpModules }) + $mcpModules
    $transactionLog.modules = $Modules
}
foreach ($module in $Modules) {
    if ($module -notmatch '^[A-Za-z][A-Za-z0-9_-]*$') { throw "无效的网关模块：$module" }
    $relativeModulePath = switch ($module) {
        'index' { 'dist\index.js' }
        'rustGateway' { 'dist\transport\rustGateway.js' }
        'gatewayPolicyWasm' { 'dist\services\gateway-policy.wasm' }
        'rustGatewayBinary' { 'dist\services\cmc-gateway.exe' }
        'rustMcpBinary' { 'dist\services\cmc-mcp-stdio.exe' }
        'mcpCatalog' { 'dist\services\mcp-catalog.json' }
        'mcpAgyCatalog' { 'dist\services\mcp-agy-catalog.json' }
        'rustReadBinary' { 'dist\services\cmc-read.exe' }
        'rustSubagentsBinary' { 'dist\services\cmc-subagents.exe' }
        'rustWriteBinary' { 'dist\services\cmc-write-v2.exe' }
        'channelService' { 'dist\channels\service.js' }
        'channelRoutes' { 'dist\channels\routes.js' }
        'channelStore' { 'dist\channels\store.js' }
        'channelQqAccess' { 'dist\channels\qqAccess.js' }
        'threadReading' { 'dist\routes\threadReading.js' }
        'workspaceRoutes' { 'dist\routes\workspace.js' }
        'sidebarRoutes' { 'dist\routes\sidebar.js' }
        'agentHost' { 'dist\agentHost.js' }
        'codexHost' { 'dist\codexHost.js' }
        'protocol' { 'dist\protocol.js' }
        'appServerClient' { 'dist\codex\appServerClient.js' }
        'remoteAppServerClient' { 'dist\codex\remoteAppServerClient.js' }
        'desktopLocalTransport' { 'dist\codex\desktopLocalTransport.js' }
        'console' { 'public\console.js' }
        'consoleHtml' { 'public\console.html' }
        'consoleSettings' { 'public\settings-controller.js' }
        'consoleCore' { 'public\console-core.js' }
        'consoleDshModel' { 'public\console-dsh-model.js' }
        'consoleThreadPanels' { 'public\console-thread-panels.js' }
        'consoleThreadTools' { 'public\console-thread-tools.js' }
        'consoleWorkflows' { 'public\console-workflows.js' }
        'consoleMath' { 'public\math.js' }
        'consoleStyle' { 'public\console.css' }
        'consoleDshProcessStyle' { 'public\console-dsh-process.css' }
        'threadFamily' { 'public\thread-family.js' }
        'customControls' { 'public\custom-controls.js' }
        'modelConfigUi' { 'public\model-config\render.js' }
        'modelConfigState' { 'public\model-config\state.js' }
        'modelConfigAdapters' { 'public\model-config\adapters.js' }
        'modelConfigValidate' { 'public\model-config\validate.js' }
        'modelConfigStyle' { 'public\model-config.css' }
        'automationScheduleUi' { 'public\automation-schedule.js' }
        'publicRoutes' { 'scripts\public-routes.mjs' }
        'opencodePolicySource' { 'scripts\opencode-mobile-policy.mjs' }
        'opencodePolicyShared' { 'scripts\opencode-mobile-policy-shared.mjs' }
        'opencodePolicyV2' { 'scripts\opencode-mobile-policy-v2\index.mjs' }
        'zcodeSharedBackend' { 'scripts\zcode-shared-backend.mjs' }
        'crossHarnessMcp' { 'scripts\cross-harness-mcp.mjs' }
        'crossHarnessTaskRoutes' { 'dist\routes\crossHarnessTasks.js' }
        'usageRoutes' { 'dist\routes\usage.js' }
        'workflowDagStudioRoutes' { 'dist\routes\workflowDagStudio.js' }
        'crossHarnessGateway' { 'scripts\cross-harness-gateway.mjs' }
        'crossHarnessPeerMcp' { 'scripts\cross-harness-peer-mcp.mjs' }
        'crossHarnessPanel' { 'scripts\cross-harness-panel.mjs' }
        'modelDirectory' { 'dist\routes\modelDirectory.js' }
        'geminiWebAdvisor' { 'dist\routes\geminiWebAdvisor.js' }
        'huddle' { 'dist\routes\huddle.js' }
        'crossHandoffRoute' { 'dist\routes\crossHandoff.js' }
        'gatewayTransport' { 'dist\transport\gateway.js' }
        'clientCommands' { 'dist\transport\clientCommands.js' }
        'auth' { 'dist\routes\auth.js' }
        'roleAuth' { 'dist\routes\roleAuth.js' }
        'network' { 'dist\routes\network.js' }
        'shell' { 'dist\routes\shell.js' }
        'gatewaySettings' { 'dist\routes\gatewaySettings.js' }
        'publicEntry' { 'scripts\public-entry.mjs' }
        'desktopControlBinary' { 'dist\services\vncfree-server.exe' }
        'desktopControlLicense' { 'dist\services\vncfree-LICENSE.txt' }
        'package' { 'package.json' }
        'packageLock' { 'package-lock.json' }
        default { "dist\services\$module.js" }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $source $relativeModulePath))) { throw "网关模块尚未构建：$module" }
    $moduleFiles[$module] = $relativeModulePath
}

# Only an overlapping, prebuilt module update needs a baseline. The previous
# installer owns any implicit dependency it is already replacing.
$queuedDependencies = @{}
$deploymentWindow = Enter-GatewayDeploymentWindow $installed $DeploymentWaitSeconds {
    if ($SkipBuild -and $requestedModules.Count) {
        foreach ($name in $Modules) {
            if ($name -in $requestedModules) { continue }
            $live = Join-Path $installed $moduleFiles[$name]
            $queuedDependencies[$name] = $null
            if (Test-Path -LiteralPath $live -PathType Leaf) {
                try { $queuedDependencies[$name] = Get-FileHashHex $live }
                catch [System.IO.IOException] { continue }
            }
        }
    }
}
if ($queuedDependencies.Count) {
    $Modules = @($Modules | Where-Object {
        $live = Join-Path $installed $moduleFiles[$_]
        -not $queuedDependencies.ContainsKey($_) -or -not (Test-Path -LiteralPath $live -PathType Leaf) -or
            $queuedDependencies[$_] -eq (Get-FileHashHex $live)
    })
    $transactionLog.modules = $Modules
}
if (-not (Test-Path -LiteralPath (Join-Path $installed 'dist\index.js'))) { throw "未找到电脑控制台安装目录：$installed" }
$serverConfigPath = Join-Path $dataDir 'server.json'
if (-not (Test-Path -LiteralPath $serverConfigPath)) { throw "未找到网关配置文件：$serverConfigPath" }
$config = Get-Content -LiteralPath $serverConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$probe = Join-Path $source 'scripts\local-gateway-check.mjs'
$hostInfoFile = Join-Path $dataDir 'agent-host.json'
$prevEnvHome = $env:CODEX_MOBILE_CONTROL_HOME
$prevEnvAgentHost = $env:CODEX_MOBILE_CONTROL_AGENT_HOST
$env:CODEX_MOBILE_CONTROL_HOME = $dataDir

$appliedOperations = [System.Collections.Generic.List[object]]::new()
$gatewayStopped = $false
$oldGatewayVersion = (Get-Content -LiteralPath (Join-Path $installed 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$startedNewPid = $null

try {
    Add-TransactionStep 'preflight' 'started' "installed=$installed, dataDir=$dataDir"
    $initialOwner = Get-GatewayOwnerProcess -Port $config.port -GatewayRoot $installed
    Assert-GatewayNoBlockingWork -ProbeScript $probe -HostInfoFile $hostInfoFile
    Add-TransactionStep 'preflight' 'done' "ownerPid=$($initialOwner.Pid), oldVersion=$oldGatewayVersion"

    $publicEntryChanged = $false
    foreach ($publicModule in @('publicRoutes','publicEntry')) {
        if ($Modules.Count -gt 0 -and $publicModule -notin $Modules) { continue }
        $scriptPath = if ($publicModule -eq 'publicEntry') { 'scripts\public-entry.mjs' } else { 'scripts\public-routes.mjs' }
        $oldEntry = Join-Path $installed $scriptPath
        $newEntry = Join-Path $source $scriptPath
        if ((Test-Path -LiteralPath $oldEntry) -and ([IO.File]::ReadAllText($newEntry) -cne [IO.File]::ReadAllText($oldEntry))) {
            $publicEntryChanged = $true
            break
        }
    }

    if (-not $SkipBuild) {
        Push-Location $source
        try {
            & npm.cmd run build
            if ($LASTEXITCODE -ne 0) { throw '构建失败，未更新。' }
        } finally { Pop-Location }
        Add-TransactionStep 'build' 'done'
    }

    # --- Stage and verify in same-volume staging before touching installed gateway ---
    Add-TransactionStep 'staging' 'started' $stagingRoot
    New-Item -ItemType Directory -Path $stagingGateway -Force | Out-Null

    $dependencyCode = @'
const fs=require('node:fs');const lock=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
console.log(JSON.stringify(Object.entries(lock.packages||{}).filter(([name,p])=>name.startsWith('node_modules/')&&!p.dev&&!p.link).map(([name,p])=>({name,version:p.version,optional:!!p.optional}))));
'@
    $nodeModulesUpdates = @()
    $instanceUpdateNeeded = $false
    $stagedInstancePath = Join-Path $stagingRoot 'installer\instance.mjs'
    $installedInstancePath = Join-Path (Split-Path $installed -Parent) 'installer\instance.mjs'

    if ($Modules.Count -gt 0) {
        foreach ($baseDir in @('dist', 'public', 'scripts')) {
            $srcBase = Join-Path $installed $baseDir
            if (Test-Path -LiteralPath $srcBase) {
                Copy-TreeTransactional $srcBase (Join-Path $stagingGateway $baseDir)
            }
        }
        foreach ($baseFile in @('package.json', 'package-lock.json')) {
            $srcFile = Join-Path $installed $baseFile
            if (Test-Path -LiteralPath $srcFile) {
                Copy-FileTransactional $srcFile (Join-Path $stagingGateway $baseFile)
            }
        }
        foreach ($module in $Modules) {
            $rel = $moduleFiles[$module]
            Copy-FileTransactional (Join-Path $source $rel) (Join-Path $stagingGateway $rel)
        }
        $lockToCheck = Join-Path $stagingGateway 'package-lock.json'
        if (Test-Path -LiteralPath $lockToCheck) {
            $depRaw = $dependencyCode | & node.exe - $lockToCheck
            if ($LASTEXITCODE -ne 0) { throw '读取 staging 运行依赖失败，未替换程序。' }
            foreach ($dep in ($depRaw | ConvertFrom-Json)) {
                $instDepPkg = Join-Path $installed ($dep.name + '\package.json')
                if (-not (Test-Path -LiteralPath $instDepPkg)) {
                    if ($dep.optional) { continue }
                    $srcDepDir = Join-Path $source $dep.name
                    if (-not (Test-Path -LiteralPath (Join-Path $srcDepDir 'package.json'))) {
                        throw "缺少运行依赖：$($dep.name)"
                    }
                    Copy-TreeTransactional $srcDepDir (Join-Path $stagingGateway $dep.name)
                    $nodeModulesUpdates += $dep.name
                }
            }
        }
    } else {
        Copy-TreeTransactional (Join-Path $source 'dist') (Join-Path $stagingGateway 'dist')
        Copy-TreeTransactional (Join-Path $source 'public') (Join-Path $stagingGateway 'public')
        Copy-FileTransactional (Join-Path $source 'package.json') (Join-Path $stagingGateway 'package.json')
        Copy-FileTransactional (Join-Path $source 'package-lock.json') (Join-Path $stagingGateway 'package-lock.json')

        $stagingScripts = Join-Path $stagingGateway 'scripts'
        New-Item -ItemType Directory -Path $stagingScripts -Force | Out-Null
        foreach ($scriptFile in @(
            'public-entry.mjs', 'public-routes.mjs', 'public-services.mjs',
            'tunnel-relay.mjs',
            'background-service.vbs', 'start-shared-desktop.ps1', 'deepseek-mobile-policy.mjs',
            'opencode-mobile-policy.mjs', 'opencode-mobile-policy-shared.mjs',
            'zcode-shared-backend.mjs', 'zcode-shared-proxy.mjs', 'zcode-shared-install.mjs', 'zcode-desktop-entry.cjs',
            'cross-harness-mcp.mjs', 'cross-harness-gateway.mjs', 'cross-harness-peer-mcp.mjs', 'cross-harness-panel.mjs', 'cross-harness-panel-launcher.mjs', 'cross-harness-panel-host.mjs',
            'dsh-bridge-client.mjs', 'dsh-mobile-bridge.mjs',
            'claude-peer-hook.mjs', 'claude-desktop-peer-mcp.mjs'
        )) {
            $srcScript = Join-Path $source ("scripts\$scriptFile")
            if (-not (Test-Path -LiteralPath $srcScript)) { throw "缺少必需运行脚本：scripts\$scriptFile" }
            Copy-FileTransactional $srcScript (Join-Path $stagingScripts $scriptFile)
        }
        foreach ($scriptDir in @('opencode-mobile-policy-v2', 'hermes-mobile-acp')) {
            $srcScriptDir = Join-Path $source ("scripts\$scriptDir")
            if (-not (Test-Path -LiteralPath $srcScriptDir)) { throw "缺少必需脚本目录：scripts\$scriptDir" }
            Copy-TreeTransactional $srcScriptDir (Join-Path $stagingScripts $scriptDir)
        }

        $depRaw = $dependencyCode | & node.exe - (Join-Path $source 'package-lock.json')
        if ($LASTEXITCODE -ne 0) { throw '读取运行依赖失败，未替换程序。' }
        foreach ($dep in ($depRaw | ConvertFrom-Json)) {
            $originalDep = Join-Path $source $dep.name
            if (-not (Test-Path -LiteralPath (Join-Path $originalDep 'package.json'))) {
                if ($dep.optional) { continue }
                throw "缺少运行依赖：$($dep.name)"
            }
            $installedDepPkg = Join-Path $installed ($dep.name + '\package.json')
            $needCopyDep = $true
            if (Test-Path -LiteralPath $installedDepPkg) {
                $existingDep = Get-Content -LiteralPath $installedDepPkg -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($existingDep.version -eq $dep.version) { $needCopyDep = $false }
            }
            if ($needCopyDep) {
                Copy-TreeTransactional $originalDep (Join-Path $stagingGateway $dep.name)
                $nodeModulesUpdates += $dep.name
            }
        }

        if (Test-Path -LiteralPath $installedInstancePath) {
            Copy-FileTransactional (Join-Path $PSScriptRoot 'installer\instance.mjs') $stagedInstancePath
            $instanceUpdateNeeded = $true
        }
    }

    # --- Staging verification checks ---
    Add-TransactionStep 'staging-verify' 'started'
    $expectedReleaseVersion = (Get-Content -LiteralPath (Join-Path $stagingGateway 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $requiredEntries = @('dist\index.js', 'package.json', 'public\console.html', 'public\console.js')
    if (Test-Path -LiteralPath (Join-Path $stagingGateway 'dist\transport\rustGateway.js')) {
        $requiredEntries += @('dist\services\cmc-gateway.exe', 'dist\services\cmc-read.exe', 'dist\services\cmc-write-v2.exe')
    }
    if ($Modules.Count -eq 0 -or 'harnessAcp' -in $Modules) {
        if (Test-Path -LiteralPath (Join-Path $stagingGateway 'dist\services\harnessAcp.js')) {
            $requiredEntries += @('dist\services\cmc-mcp-stdio.exe', 'dist\services\mcp-catalog.json', 'dist\services\mcp-agy-catalog.json')
        }
    }
    foreach ($requiredEntry in $requiredEntries) {
        $reqPath = Join-Path $stagingGateway $requiredEntry
        if (-not (Test-Path -LiteralPath $reqPath)) { throw "Staging 缺少核心入口或静态资源：$requiredEntry" }
        if ((Get-Item -LiteralPath $reqPath).Length -le 0) { throw "Staging 核心文件为空：$requiredEntry" }
    }
    # Check syntax of staged main entrypoint without executing it
    & node.exe --check (Join-Path $stagingGateway 'dist\index.js')
    if ($LASTEXITCODE -ne 0) { throw 'Staging 主入口语法校验失败，未替换程序。' }

    $closureTargets = @((Join-Path $stagingGateway 'dist'))
    foreach ($scriptName in @('public-entry.mjs','public-routes.mjs','public-services.mjs','tunnel-relay.mjs','cross-harness-mcp.mjs','cross-harness-gateway.mjs','cross-harness-peer-mcp.mjs','cross-harness-panel.mjs','cross-harness-panel-launcher.mjs','cross-harness-panel-host.mjs','dsh-bridge-client.mjs','dsh-mobile-bridge.mjs','deepseek-mobile-policy.mjs','opencode-mobile-policy.mjs','opencode-mobile-policy-shared.mjs','zcode-shared-backend.mjs','zcode-shared-proxy.mjs','zcode-shared-install.mjs','zcode-desktop-entry.cjs','claude-peer-hook.mjs','claude-desktop-peer-mcp.mjs')) {
        $scriptPath = Join-Path $stagingGateway ("scripts\$scriptName")
        if (Test-Path -LiteralPath $scriptPath) { $closureTargets += $scriptPath }
    }
    foreach ($scriptDir in @('opencode-mobile-policy-v2', 'hermes-mobile-acp')) {
        $dirPath = Join-Path $stagingGateway ("scripts\$scriptDir")
        if (Test-Path -LiteralPath $dirPath) { $closureTargets += $dirPath }
    }
    & node.exe (Join-Path $source 'scripts\verify-module-closure.mjs') @closureTargets
    if ($LASTEXITCODE -ne 0) { throw 'Staging 模块引用不闭合，未替换程序。' }

    # Verify external package imports referenced by the deployed files exist in
    # staging or target node_modules. Only files this script actually installs are
    # checked: scripts/*.mjs also holds dev-only review tools whose playwright and
    # esbuild imports never run in production and would abort every update.
    $pkgCheckCode = @'
const fs = require('node:fs');
const path = require('node:path');
const staging = process.argv[2];
const installed = process.argv[3];
const deployedScripts = ['public-entry.mjs','public-routes.mjs','public-services.mjs','tunnel-relay.mjs','deepseek-mobile-policy.mjs',
  'opencode-mobile-policy.mjs','opencode-mobile-policy-shared.mjs','zcode-shared-backend.mjs',
  'zcode-shared-proxy.mjs','zcode-shared-install.mjs','zcode-desktop-entry.cjs','cross-harness-mcp.mjs',
  'cross-harness-gateway.mjs','cross-harness-peer-mcp.mjs','cross-harness-panel.mjs','cross-harness-panel-launcher.mjs','cross-harness-panel-host.mjs',
  'dsh-bridge-client.mjs','dsh-mobile-bridge.mjs','claude-peer-hook.mjs','claude-desktop-peer-mcp.mjs'];
const roots = [path.join(staging, 'dist'),
  ...deployedScripts.map(name => path.join(staging, 'scripts', name)),
  path.join(staging, 'scripts', 'opencode-mobile-policy-v2'),
  path.join(staging, 'scripts', 'hermes-mobile-acp')].filter(p => fs.existsSync(p));
const builtins = new Set(require('node:module').builtinModules.flatMap(m => [m, 'node:' + m]));
// Anchored at a line start so a bare word inside a string or template literal
// ("clear", "cancelled") can never be mistaken for a package specifier.
const patterns = [
  /^[ \t]*import\s+(?:type\s+)?[\w${}*,\s]+?\s+from\s+['"]([^'"]+)['"]/gm,
  /^[ \t]*import\s+['"]([^'"]+)['"]/gm,
  /^[ \t]*export\s+[\w${}*,\s]+?\s+from\s+['"]([^'"]+)['"]/gm,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];
const missing = [];
function pkgName(spec) {
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/');
  return spec.split('/')[0];
}
function check(full) {
  const src = fs.readFileSync(full, 'utf8');
  for (const pattern of patterns) {
    for (const m of src.matchAll(pattern)) {
      const spec = m[1];
      if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) continue;
      if (builtins.has(spec) || builtins.has(spec.split('/')[0])) continue;
      if (!/^[a-z@][\w.@/-]*$/.test(spec)) continue;
      const pkg = pkgName(spec);
      const inStaging = fs.existsSync(path.join(staging, 'node_modules', pkg, 'package.json'));
      const inInstalled = fs.existsSync(path.join(installed, 'node_modules', pkg, 'package.json'));
      if (!inStaging && !inInstalled) missing.push(`${path.relative(staging, full)} -> ${pkg}`);
    }
  }
}
function walk(target) {
  if (fs.statSync(target).isFile()) return check(target);
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) { walk(full); continue; }
    if (!/\.(?:m?js|cjs)$/.test(entry.name) || /(?:^|[.-])test\.m?js$/.test(entry.name)) continue;
    check(full);
  }
}
for (const root of roots) walk(root);
if (missing.length) {
  console.error('缺少运行依赖包:\n' + [...new Set(missing)].join('\n'));
  process.exit(1);
}
'@
    $pkgCheckCode | & node.exe - $stagingGateway $installed
    if ($LASTEXITCODE -ne 0) { throw 'Staging 运行依赖校验失败，未替换程序。' }
    Add-TransactionStep 'staging-verify' 'done' "expectedVersion=$expectedReleaseVersion"

    # --- Re-check live gateway PID, port ownership, and active tasks immediately before cutover ---
    Add-TransactionStep 'pre-cutover-gate' 'started'
    $latestOwner = Get-GatewayOwnerProcess -Port $config.port -GatewayRoot $installed
    Assert-GatewayNoBlockingWork -ProbeScript $probe -HostInfoFile $hostInfoFile
    Add-TransactionStep 'pre-cutover-gate' 'done' "verifiedPid=$($latestOwner.Pid)"

    # --- Build rollback snapshot of every object to be touched ---
    Add-TransactionStep 'backup' 'started' $rollbackRoot
    New-Item -ItemType Directory -Path $rollbackRoot -Force | Out-Null
    $rollbackGateway = Join-Path $rollbackRoot 'gateway'
    New-Item -ItemType Directory -Path $rollbackGateway -Force | Out-Null

    if ($Modules.Count -gt 0) {
        foreach ($module in $Modules) {
            $rel = $moduleFiles[$module]
            $livePath = Join-Path $installed $rel
            $existedBefore = Test-Path -LiteralPath $livePath
            if ($existedBefore) {
                Copy-FileTransactional $livePath (Join-Path $rollbackGateway $rel)
            }
            $appliedOperations.Add([pscustomobject]@{ kind = 'file'; rel = $rel; target = $livePath; backup = (Join-Path $rollbackGateway $rel); existedBefore = $existedBefore })
        }
        $backupZip = Join-Path $artifactsDir ("installed-gateway-modules-$runStamp.zip")
        if ((Get-ChildItem -LiteralPath $rollbackGateway -Force -ErrorAction SilentlyContinue).Count -gt 0) {
            Compress-Archive -Path "$rollbackGateway\*" -DestinationPath $backupZip
        }
    } else {
        foreach ($dirName in @('dist', 'public', 'scripts')) {
            $liveDir = Join-Path $installed $dirName
            $existed = Test-Path -LiteralPath $liveDir
            if ($existed) { Copy-TreeTransactional $liveDir (Join-Path $rollbackGateway $dirName) }
            $appliedOperations.Add([pscustomobject]@{ kind = 'dir'; rel = $dirName; target = $liveDir; backup = (Join-Path $rollbackGateway $dirName); existedBefore = $existed })
        }
        foreach ($fileName in @('package.json', 'package-lock.json')) {
            $liveFile = Join-Path $installed $fileName
            $existed = Test-Path -LiteralPath $liveFile
            if ($existed) { Copy-FileTransactional $liveFile (Join-Path $rollbackGateway $fileName) }
            $appliedOperations.Add([pscustomobject]@{ kind = 'file'; rel = $fileName; target = $liveFile; backup = (Join-Path $rollbackGateway $fileName); existedBefore = $existed })
        }
        $backupZip = Join-Path $artifactsDir "installed-gateway-before-$expectedReleaseVersion.zip"
        if (-not (Test-Path -LiteralPath $backupZip) -and (Get-ChildItem -LiteralPath $rollbackGateway -Force -ErrorAction SilentlyContinue).Count -gt 0) {
            Compress-Archive -Path "$rollbackGateway\*" -DestinationPath $backupZip
        }
    }
    foreach ($depRel in $nodeModulesUpdates) {
        $liveDep = Join-Path $installed $depRel
        $existed = Test-Path -LiteralPath $liveDep
        if ($existed) { Copy-TreeTransactional $liveDep (Join-Path $rollbackGateway $depRel) }
        $appliedOperations.Add([pscustomobject]@{ kind = 'dep'; rel = $depRel; target = $liveDep; backup = (Join-Path $rollbackGateway $depRel); existedBefore = $existed })
    }
    if ($instanceUpdateNeeded) {
        $instanceBak = Join-Path $rollbackRoot 'installer\instance.mjs'
        Copy-FileTransactional $installedInstancePath $instanceBak
        $appliedOperations.Add([pscustomobject]@{ kind = 'file'; rel = '..\installer\instance.mjs'; target = $installedInstancePath; backup = $instanceBak; existedBefore = $true })
    }
    $bridgeOp = $null
    if ($Modules.Count -eq 0 -and -not $SkipDesktopBridge) {
        $bridgeBackup = Join-Path $rollbackRoot 'desktop-bridge'
        $bridgeExisted = Test-Path -LiteralPath $bridgeDir
        if ($bridgeExisted) { Copy-TreeTransactional $bridgeDir $bridgeBackup }
        $bridgeOp = [pscustomobject]@{ kind = 'bridge'; rel = 'desktop-bridge'; target = $bridgeDir; backup = $bridgeBackup; existedBefore = $bridgeExisted }
    }
    $allManifestOps = @($appliedOperations)
    if ($bridgeOp) { $allManifestOps += $bridgeOp }
    $rollbackManifestPath = Join-Path $rollbackRoot 'manifest.json'
    $manifestPayload = [ordered]@{
        runId = $runStamp
        createdAt = (Get-Date).ToString('o')
        installed = $installed
        dataDir = $dataDir
        bridgeDir = $bridgeDir
        probe = $probe
        oldGatewayVersion = $oldGatewayVersion
        expectedReleaseVersion = $expectedReleaseVersion
        operations = $allManifestOps
    }
    if ($bridgeOp) {
        $manifestPayload.codexCliPathBefore = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')
        $installationManifestPath = Join-Path (Split-Path $installed -Parent) 'installation.json'
        $installationManifestExisted = Test-Path -LiteralPath $installationManifestPath
        $installationManifestContent = $null
        if ($installationManifestExisted) {
            $installationManifestContent = [Convert]::ToBase64String([IO.File]::ReadAllBytes($installationManifestPath))
        }
        $manifestPayload.installationJson = [ordered]@{
            path = $installationManifestPath
            existed = $installationManifestExisted
            content = $installationManifestContent
        }
    }
    [IO.File]::WriteAllText($rollbackManifestPath, ($manifestPayload | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
    $transactionLog.rollbackManifest = $rollbackManifestPath
    $transactionLog.status = 'ready-for-cutover'
    Add-TransactionStep 'backup' 'done' "items=$($allManifestOps.Count)"

    # --- Stop old gateway, apply staged targets with bounded lock retry, verify DesktopBridge & health ---
    Add-TransactionStep 'stop-old-gateway' 'started' "pid=$($latestOwner.Pid)"
    Stop-VerifiedGatewayProcess -PidToStop $latestOwner.Pid -Port $config.port
    $gatewayStopped = $true
    Add-TransactionStep 'stop-old-gateway' 'done'

    $transactionLog.status = 'cutting-over'
    Add-TransactionStep 'cutover' 'started'
    $committedOps = [System.Collections.Generic.List[object]]::new()
    foreach ($op in $appliedOperations) {
        $committedOps.Add($op)
        if ($op.kind -eq 'file') {
            $stagedSrc = if ($op.rel -eq '..\installer\instance.mjs') { $stagedInstancePath } else { Join-Path $stagingGateway $op.rel }
            Copy-FileTransactional $stagedSrc $op.target
        } else {
            $stagedDir = Join-Path $stagingGateway $op.rel
            Sync-TreeTransactional $stagedDir $op.target
        }
    }
    Add-TransactionStep 'cutover' 'done' "applied=$($committedOps.Count)"

    if ($bridgeOp) {
        Add-TransactionStep 'desktop-bridge' 'started'
        $committedOps.Add($bridgeOp)
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Install-DesktopBridge.ps1') -Directory $bridgeDir -GatewayDirectory $installed
        if ($LASTEXITCODE -ne 0) { throw '默认共享组件安装失败。' }
        Add-TransactionStep 'desktop-bridge' 'done'
    }

    Add-TransactionStep 'start-new-gateway' 'started'
    $env:CODEX_MOBILE_CONTROL_AGENT_HOST = '1'
    $stdoutLog = Join-Path $artifactsDir 'installed-gateway.log'
    $stderrLog = Join-Path $artifactsDir 'installed-gateway.err.log'
    $started = Start-AndVerifyGateway -GatewayRoot $installed -ProbeScript $probe -ExpectedVersion $expectedReleaseVersion -StdoutLog $stdoutLog -StderrLog $stderrLog -TimeoutMs $HealthTimeoutMs
    $startedNewPid = $started.Pid
    Add-TransactionStep 'start-new-gateway' 'done' "pid=$($started.Pid), version=$($started.Health.version)"

    if ($publicEntryChanged) {
        Add-TransactionStep 'public-routes-restart' 'started'
        $publicConfigFile = Join-Path $dataDir 'public-access.json'
        if (Test-Path -LiteralPath $publicConfigFile) {
            $publicConfig = Get-Content -LiteralPath $publicConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $entryListener = Get-NetTCPConnection -LocalPort $publicConfig.port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($entryListener) {
                $entryProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($entryListener.OwningProcess)"
                if ($entryProcess.CommandLine -notlike "*$installed\scripts\public-entry.mjs*") {
                    throw '公网入口端口由其他程序使用，未重启。'
                }
                Stop-Process -Id $entryListener.OwningProcess
            }
            'const {PublicServices}=await import(process.argv[2]); await new PublicServices({root:process.argv[3]}).ensureEntry();' | & node.exe --input-type=module - ([System.Uri]::new((Join-Path $installed 'scripts\public-services.mjs')).AbsoluteUri) $installed
            if ($LASTEXITCODE -ne 0) { throw '现有公网入口恢复失败。' }
        }
        Add-TransactionStep 'public-routes-restart' 'done'
    }

    $desktop = $null
    try { $desktop = & node.exe $probe start | ConvertFrom-Json } catch { }
    $transactionLog.status = 'succeeded'
    $transactionLog.completedAt = (Get-Date).ToString('o')
    Write-TransactionLog

    if ($LASTEXITCODE -eq 0 -and $desktop.codex.running) { Write-Host '更新完成，共享后端已连接；请刷新手机。' }
    else { Write-Host '网关更新完成；共享后端尚未就绪，请查看 shared-backend.log。' }
    if (-not $KeepRollbackSnapshot -and (Test-Path -LiteralPath $rollbackRoot)) {
        Remove-Item -LiteralPath $rollbackRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $stagingRoot) {
        Remove-Item -LiteralPath $stagingRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    exit 0
} catch {
    $failureMessage = $_.Exception.Message
    $transactionLog.error = $failureMessage
    Add-TransactionStep 'failure-detected' 'error' $failureMessage

    if ($gatewayStopped) {
        $transactionLog.status = 'rolling-back'
        Write-TransactionLog
        try {
            if ($startedNewPid) {
                Stop-VerifiedGatewayProcess -PidToStop $startedNewPid -Port $config.port
                $transactionLog.rollbackActions.Add("stopped new pid $startedNewPid")
            }
            Restore-FromOperations -Operations $committedOps -Actions $transactionLog.rollbackActions
            Restore-DesktopBridgeState -Manifest $manifestPayload -Actions $transactionLog.rollbackActions
            $env:CODEX_MOBILE_CONTROL_AGENT_HOST = '1'
            $restored = Start-AndVerifyGateway -GatewayRoot $installed -ProbeScript $probe -ExpectedVersion $oldGatewayVersion -StdoutLog (Join-Path $artifactsDir 'installed-gateway.log') -StderrLog (Join-Path $artifactsDir 'installed-gateway.err.log') -TimeoutMs $HealthTimeoutMs
            $transactionLog.rollbackActions.Add("restarted old gateway pid=$($restored.Pid) version=$($restored.Health.version)")
            $transactionLog.status = 'rolled-back'
            $transactionLog.completedAt = (Get-Date).ToString('o')
            Write-TransactionLog
            throw "更新失败并已回滚恢复旧版本（v$($restored.Health.version), PID=$($restored.Pid)）：$failureMessage。staging=$stagingRoot log=$effectiveLogPath"
        } catch {
            if ($transactionLog.status -ne 'rolled-back') {
                $transactionLog.status = 'rollback-failed'
                $transactionLog.completedAt = (Get-Date).ToString('o')
                Write-TransactionLog
                throw "更新失败：$failureMessage；自动回滚也失败：$($_.Exception.Message)。staging=$stagingRoot rollback=$rollbackRoot log=$effectiveLogPath"
            }
            throw
        }
    } else {
        $transactionLog.status = 'aborted-before-cutover'
        $transactionLog.completedAt = (Get-Date).ToString('o')
        Write-TransactionLog
        throw "更新前校验未通过，旧网关未受影响：$failureMessage。staging=$stagingRoot log=$effectiveLogPath"
    }
} finally {
    if ($null -eq $prevEnvHome) { Remove-Item Env:CODEX_MOBILE_CONTROL_HOME -ErrorAction SilentlyContinue }
    else { $env:CODEX_MOBILE_CONTROL_HOME = $prevEnvHome }
    if ($null -eq $prevEnvAgentHost) { Remove-Item Env:CODEX_MOBILE_CONTROL_AGENT_HOST -ErrorAction SilentlyContinue }
    else { $env:CODEX_MOBILE_CONTROL_AGENT_HOST = $prevEnvAgentHost }
}
} finally {
    if ($deploymentWindow) {
        try { $deploymentWindow.Mutex.ReleaseMutex() }
        finally { $deploymentWindow.Mutex.Dispose() }
        Write-Host "已释放部署窗口 $($deploymentWindow.Directory)"
    }
}
