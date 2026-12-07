. "$PSScriptRoot\Common.ps1"
$installation=Read-Installation
& $installation.Launcher $installation.Node "$PSScriptRoot\instance.mjs" health | Write-Output
if($LASTEXITCODE -ne 0){throw '网关健康检查失败'}
$consolePort=if($installation.Info.consoleUiPort){[int]$installation.Info.consoleUiPort}else{25818}
$relayPort=if($installation.Info.relayPort){[int]$installation.Info.relayPort}else{25819}
try{$console=Invoke-RestMethod -Uri "http://127.0.0.1:$consolePort/health" -TimeoutSec 5}catch{throw "管理后台端口 $consolePort 未响应"}
try{$relay=Invoke-RestMethod -Uri "http://127.0.0.1:$relayPort/health" -TimeoutSec 5}catch{throw "模型中转端口 $relayPort 未响应"}
[pscustomobject]@{console=$console.application;consolePort=$consolePort;relay=$relay.application;relayPort=$relayPort;dataDirectory=$installation.Info.dataDirectory}|ConvertTo-Json
