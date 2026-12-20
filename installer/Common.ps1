$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
function Set-CodexCliOverride($value) {
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH',$value,'User')
    $env:CODEX_CLI_PATH=$value
    if(-not ('CodexInstallEnvironment' -as [type])){
        Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexInstallEnvironment {
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hwnd,uint message,UIntPtr wParam,string lParam,uint flags,uint timeout,out UIntPtr result);
}
'@
    }
    $result=[UIntPtr]::Zero
    [void][CodexInstallEnvironment]::SendMessageTimeout([IntPtr]0xffff,0x001A,[UIntPtr]::Zero,'Environment',2,5000,[ref]$result)
}
function Read-Installation {
    $root=Split-Path $PSScriptRoot -Parent
    $info=Get-Content -LiteralPath (Join-Path $root 'installation.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $env:CODEX_HOME=$info.codexHome
    $env:CODEX_MOBILE_CONTROL_HOME=$info.dataDirectory
    $env:LOCAL_RELAY_PORT=$(if($info.relayPort){[string]$info.relayPort}else{[string]$info.consolePort})
    $env:LOCAL_CONSOLE_UI_PORT=$(if($info.consoleUiPort){[string]$info.consoleUiPort}else{[string]$info.consolePort})
    if($info.cloudflaredPath){$env:CLOUDFLARED_PATH=$info.cloudflaredPath}
    $env:PATH=(Join-Path $root 'runtime')+';'+$env:PATH
    return @{
        Root=$root; Info=$info; Node=(Join-Path $root 'runtime\node.exe')
        Launcher=(Join-Path $root 'gateway\dist\services\hidden-console-launcher.exe')
    }
}
function Get-OwnedProcesses($installation) {
    $root=$installation.Root
    $paths=@((Join-Path $root 'installer\guard.mjs'),(Join-Path $root 'src\supervisor.mjs'),(Join-Path $root 'src\server.mjs'),(Join-Path $root 'src\relay-server.mjs'),(Join-Path $root 'gateway\dist\index.js'),(Join-Path $root 'gateway\scripts\public-entry.mjs'))
    @(Get-CimInstance Win32_Process -Filter "name = 'node.exe'" | Where-Object { $line=$_.CommandLine; @($paths | Where-Object { $line -and $line.Contains($_) }).Count -gt 0 })
}
function Wait-ProcessesExit([int[]]$Ids,[int]$TimeoutMs=5000) {
    $deadline=[DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while($true){
        $alive=@($Ids|Where-Object{Get-Process -Id $_ -ErrorAction SilentlyContinue})
        if(-not $alive.Count){return $true}
        if([DateTime]::UtcNow -ge $deadline){return $false}
        Start-Sleep -Milliseconds 100
    }
}
function Stop-ProcessesAndWait($processes,[int]$TimeoutMs=5000) {
    $ids=@($processes|Where-Object{$_ -and $_.ProcessId -and [int]$_.ProcessId -ne $PID}|ForEach-Object{[int]$_.ProcessId}|Sort-Object -Unique)
    if(-not $ids.Count){return}
    foreach($id in $ids){Stop-Process -Id $id -ErrorAction SilentlyContinue}
    if(Wait-ProcessesExit $ids $TimeoutMs){return}
    foreach($id in $ids){Stop-Process -Id $id -Force -ErrorAction SilentlyContinue}
    if(-not (Wait-ProcessesExit $ids $TimeoutMs)){
        $alive=@($ids|Where-Object{Get-Process -Id $_ -ErrorAction SilentlyContinue})
        throw "Background processes did not exit: PID $($alive -join ', ')"
    }
}
