param([switch]$Force)
. "$PSScriptRoot\Common.ps1"
$installation=Read-Installation
# Stop is guarded by an active-task check so a restart never interrupts a running
# turn. The desktop shell asks the user before passing -Force; that skips only
# the activity guard, never the ownership or installation checks.
if(-not $Force){
    & $installation.Launcher $installation.Node "$PSScriptRoot\instance.mjs" update-check | Write-Output
    if($LASTEXITCODE -ne 0){throw '活动任务检查失败，未停止后台'}
}
$targets=@(Get-OwnedProcesses $installation)
$escort=@($targets|Where-Object{$_.CommandLine -and $_.CommandLine -match '(?i)(?:^|[\\/])(?:guard|supervisor)\.mjs(?:["\s]|$)'})
$others=@($targets|Where-Object{$escort.ProcessId -notcontains $_.ProcessId})
Stop-ProcessesAndWait $escort
Stop-ProcessesAndWait $others
# Pick up any child spawned before the guard/supervisor exited.
Stop-ProcessesAndWait @(Get-OwnedProcesses $installation)
Write-Output '后台已停止；Codex 桌面进程未关闭'
