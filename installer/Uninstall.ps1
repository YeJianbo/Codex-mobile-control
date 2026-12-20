param([switch]$KeepServices)
. "$PSScriptRoot\Common.ps1"
. "$PSScriptRoot\Get-Compat.ps1"
$installation=Read-Installation
$shellDirectory=Join-Path $installation.Root 'console-shell\'
Get-CimInstance Win32_Process -Filter "name='CodexControlConsole.exe'" -ErrorAction SilentlyContinue|Where-Object{$_.ExecutablePath -and (Test-PathPrefix $_.ExecutablePath $shellDirectory)}|ForEach-Object{Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue}
if(-not $KeepServices){& "$PSScriptRoot\Stop-Services.ps1";if($LASTEXITCODE -ne 0){throw '后台尚未安全停止，未移除启动项'}}
$run='HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$old=(Get-ItemProperty -LiteralPath $run -ErrorAction SilentlyContinue).LocalCodexConsole
if($old -and $old.Contains($installation.Root+'\')){Remove-ItemProperty -LiteralPath $run -Name LocalCodexConsole}
$shim=if($installation.Info.desktopBridgeShim){$installation.Info.desktopBridgeShim}else{Join-Path $installation.Info.dataDirectory 'desktop-bridge\codex-bridge.exe'}
if([Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User') -eq $shim){$file=Join-Path $installation.Info.dataDirectory 'desktop-bridge\previous-cli-override.json';$previous=if(Test-Path -LiteralPath $file){(Get-Content -LiteralPath $file -Raw -Encoding UTF8|ConvertFrom-Json).value}else{$null};Set-CodexCliOverride $previous}
$shell=New-Object -ComObject WScript.Shell
$launcher=Join-Path $installation.Root 'gateway\scripts\start-shared-desktop.ps1'
foreach($folder in @([Environment]::GetFolderPath('Desktop'),(Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs\Codex Control'))){
    $link=Join-Path $folder 'Codex（共享）.lnk'
    if((Test-Path -LiteralPath $link) -and $shell.CreateShortcut($link).Arguments.Contains('"'+$launcher+'"')){Remove-Item -LiteralPath $link}
}
Write-Output '已移除本安装的自启动与共享设置。会话、凭据和程序文件保留；确认不再使用后可手动删除程序目录。'
