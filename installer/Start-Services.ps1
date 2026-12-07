. "$PSScriptRoot\Common.ps1"
$installation=Read-Installation
$log=Join-Path $installation.Info.dataDirectory 'installer-logs'
New-Item -ItemType Directory -Force -Path $log | Out-Null
$guard=Join-Path $installation.Root 'installer\guard.mjs'
$existing=@(Get-OwnedProcesses $installation | Where-Object { $_.CommandLine.Contains($guard) })
if(-not $existing){
    # Launch via a GUI executable so Windows Terminal cannot host the guard's startup window.
    $arguments='--background "'+$installation.Node+'" "'+$guard+'"'
    Start-Process -FilePath $installation.Launcher -ArgumentList $arguments -WorkingDirectory $installation.Root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $log 'guard.log') -RedirectStandardError (Join-Path $log 'guard.err.log') | Out-Null
}
$consolePort=if($installation.Info.consoleUiPort){[int]$installation.Info.consoleUiPort}else{25818}
$relayPort=if($installation.Info.relayPort){[int]$installation.Info.relayPort}else{25819}
$services=@(
    @{Application='local-console';Port=$consolePort},
    @{Application='local-console-relay';Port=$relayPort}
)
for($i=0;$i -lt 75;$i++){
    $ready=$true
    foreach($service in $services){
        try{
            $health=Invoke-RestMethod -Uri "http://127.0.0.1:$($service.Port)/health" -TimeoutSec 2
            if($health.ok -ne $true -or $health.application -ne $service.Application){$ready=$false;break}
        }catch{$ready=$false;break}
    }
    if($ready){
        & $installation.Launcher $installation.Node "$PSScriptRoot\instance.mjs" health | Out-Null
        if($LASTEXITCODE -eq 0){Write-Output '后台已启动';exit 0}
    }
    Start-Sleep -Milliseconds 400
}
throw "后台启动超时（网页服务 $consolePort / 模型中转 $relayPort），请查看 $log"
