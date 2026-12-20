param(
 [string]$InstallDirectory=(Join-Path $env:USERPROFILE '.codex\tools\local-console'),
 [string]$CodexHome=(Join-Path $env:USERPROFILE '.codex'),
 [string]$DataDirectory=(Join-Path $env:USERPROFILE '.codex-mobile-control'),
 [int]$GatewayPort=38457,[int]$ConsolePort=25818,[int]$RelayPort=25819,
 [switch]$NoAutostart,[switch]$NoStart,[switch]$SkipDesktopBridge,[switch]$NoShortcuts
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$system=(Join-Path $env:WINDIR 'System32')
. "$PSScriptRoot\Common.ps1"
. "$PSScriptRoot\Get-Compat.ps1"

function Write-Utf8Json([string]$path,$value){
 $json=$value|ConvertTo-Json -Depth 8
 [IO.File]::WriteAllText($path,$json,[Text.UTF8Encoding]::new($false))
}
function Test-ServiceHealth([int]$port,[string]$application){
 try{
  $health=Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3
  return $health.ok -eq $true -and $health.application -eq $application
 }catch{return $false}
}
function Wait-ServiceHealth([int]$port,[string]$application){
 for($attempt=0;$attempt -lt 60;$attempt++){
  if(Test-ServiceHealth $port $application){return}
  Start-Sleep -Milliseconds 500
 }
 throw "端口 $port 的服务健康检查超时（期望 $application）"
}
function Get-BridgeProcesses($directory){
 if(-not (Test-Path -LiteralPath $directory)){return @()}
 $prefix=([IO.Path]::GetFullPath($directory).TrimEnd('\'))+'\'
 @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue|Where-Object{
  ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) -or
  ($_.CommandLine -and $_.CommandLine.IndexOf($prefix,[StringComparison]::OrdinalIgnoreCase) -ge 0)
 })
}
function Stop-Processes($processes){
 foreach($item in @($processes)){
  if($item.ProcessId -eq $PID){continue}
  Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue
 }
}
function Stop-Installation([string]$root,[string]$bridgeDirectory){
 # Gateway and public entry are independent workloads; leave them running.
 # The supervisor is stopped to break its restart loop while files are swapped.
 $paths=@('installer\guard.mjs','src\supervisor.mjs','src\server.mjs','src\relay-server.mjs')|ForEach-Object{Join-Path $root $_}
 $owned=@(Get-CimInstance Win32_Process -Filter "name='node.exe'" -ErrorAction SilentlyContinue|Where-Object{$line=$_.CommandLine;$line -and @($paths|Where-Object{Test-PathPrefix $line $_}).Count -gt 0})
 Stop-Processes $owned
 foreach($name in @('hidden-console-launcher.exe','hidden-supervisor.vbs')){
  $needle=$root+'\'
  Stop-Processes @(Get-CimInstance Win32_Process -Filter "name='$name'" -ErrorAction SilentlyContinue|Where-Object{Test-PathPrefix $_.CommandLine $needle})
 }
 Stop-Processes @(Get-CimInstance Win32_Process -Filter "name='wscript.exe'" -ErrorAction SilentlyContinue|Where-Object{Test-PathPrefix $_.CommandLine ($root+'\src\hidden-supervisor.vbs')})
 $manager=Join-Path $root 'CodexControl.exe'
 Stop-Processes @(Get-CimInstance Win32_Process -Filter "name='CodexControl.exe'" -ErrorAction SilentlyContinue|Where-Object{$_.ExecutablePath -eq $manager})
 # Electron keeps browser/GPU/renderer children under console-shell. Match the
 # executable path so an unrelated Electron app is never terminated.
 $shellDirectory=Join-Path $root 'console-shell\'
 Stop-Processes @(Get-CimInstance Win32_Process -Filter "name='CodexControlConsole.exe'" -ErrorAction SilentlyContinue|Where-Object{$_.ExecutablePath -and (Test-PathPrefix $_.ExecutablePath $shellDirectory)})
 Stop-Processes @(Get-BridgeProcesses $bridgeDirectory)
 Start-Sleep -Milliseconds 300
}
function Clear-Directory([string]$path){
 if(-not (Test-Path -LiteralPath $path)){return}
 $full=[IO.Path]::GetFullPath($path)
 if($full -eq [IO.Path]::GetPathRoot($full)){throw "拒绝清空磁盘根目录：$full"}
 Get-ChildItem -LiteralPath $full -Force|Remove-Item -Recurse -Force
}
function Copy-FileWithSharedRead([string]$source,[string]$destination){
 try{[IO.File]::Copy($source,$destination,$true)}
 catch{
  # Append-only live logs can deny rename/copy while still allowing reads.
  # Keep the fallback independent of the localized Windows error text.
  $inputStream=[IO.File]::Open($source,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try{
   $outputStream=[IO.File]::Open($destination,[IO.FileMode]::Create,[IO.FileAccess]::Write,[IO.FileShare]::None)
   try{$inputStream.CopyTo($outputStream)}finally{$outputStream.Dispose()}
  }finally{$inputStream.Dispose()}
 }
}
function Copy-DirectoryContents([string]$source,[string]$destination){
 New-Item -ItemType Directory -Force -Path $destination|Out-Null
 Get-ChildItem -LiteralPath $source -Force|ForEach-Object{
  $target=Join-Path $destination $_.Name
  if($_.PSIsContainer){Copy-DirectoryContents $_.FullName $target}
  else{
   try{Copy-Item -LiteralPath $_.FullName -Destination $target -Force -ErrorAction Stop}
   catch{Copy-FileWithSharedRead $_.FullName $target}
  }
 }
}
function New-DirectoryBackup([string]$source,[string]$backupDirectory,[string]$name){
 if(-not (Test-Path -LiteralPath $source)){return $null}
 New-Item -ItemType Directory -Force -Path $backupDirectory|Out-Null
 $backup=Join-Path $backupDirectory ((Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+$name+'-'+[Guid]::NewGuid().ToString('N').Substring(0,8)+'.zip')
 $candidate=Join-Path (Split-Path $source -Parent) ('.'+$name+'-installer-backup-'+[Guid]::NewGuid().ToString('N'))
 try{
  Copy-DirectoryContents $source $candidate
  [IO.Compression.ZipFile]::CreateFromDirectory($candidate,$backup)
 }finally{
  if(Test-Path -LiteralPath $candidate){Remove-Item -LiteralPath $candidate -Recurse -Force -ErrorAction SilentlyContinue}
 }
 return $backup
}

$source=Split-Path $PSScriptRoot -Parent
$node=Join-Path $source 'runtime\node.exe'
$InstallDirectory=[IO.Path]::GetFullPath($InstallDirectory).TrimEnd('\')
$CodexHome=[IO.Path]::GetFullPath($CodexHome).TrimEnd('\')
$DataDirectory=[IO.Path]::GetFullPath($DataDirectory).TrimEnd('\')
if(-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64'){throw '此安装包用于 Windows x64'}
if($InstallDirectory -eq [IO.Path]::GetPathRoot($InstallDirectory) -or $InstallDirectory -eq $CodexHome -or $DataDirectory.StartsWith($InstallDirectory+'\',[StringComparison]::OrdinalIgnoreCase)){throw '程序目录与数据目录需要分开'}
if($GatewayPort -lt 1024 -or $GatewayPort -gt 65535 -or $ConsolePort -lt 1024 -or $ConsolePort -gt 65535 -or $RelayPort -lt 1024 -or $RelayPort -gt 65535 -or @($GatewayPort,$ConsolePort,$RelayPort|Sort-Object -Unique).Count -ne 3){throw '端口无效或重复'}
& $node --version
if($LASTEXITCODE -ne 0){throw '包内 Node 运行时无法启动'}

$realCli=$null
if(-not $SkipDesktopBridge){
 $realCli=& $node "$source\gateway\scripts\desktop-cli-resolver.mjs"
 if($LASTEXITCODE -ne 0){throw '请先安装并登录 Codex 桌面版，再运行本安装程序'}
}
$existing=Test-Path -LiteralPath (Join-Path $InstallDirectory 'gateway\dist\index.js')
if((Test-Path -LiteralPath $InstallDirectory) -and -not $existing -and @(Get-ChildItem -LiteralPath $InstallDirectory -Force).Count -gt 0){throw '所选程序目录不是本产品安装目录，请选择空目录'}
$previousInfo=if(Test-Path -LiteralPath (Join-Path $InstallDirectory 'installation.json')){Get-Content -LiteralPath (Join-Path $InstallDirectory 'installation.json') -Raw -Encoding UTF8|ConvertFrom-Json}else{$null}
$previousData=if($previousInfo.dataDirectory){[IO.Path]::GetFullPath([string]$previousInfo.dataDirectory)}else{$DataDirectory}
$bridgeDirectory=Join-Path $DataDirectory 'desktop-bridge'
$previousBridgeDirectory=Join-Path $previousData 'desktop-bridge'
$overrideBeforeInstall=[Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')
$previousShim=if($previousInfo.desktopBridgeShim){[string]$previousInfo.desktopBridgeShim}elseif($previousInfo.dataDirectory){Join-Path $previousBridgeDirectory 'codex-bridge.exe'}else{Join-Path $bridgeDirectory 'codex-bridge.exe'}
$ownedOverride=$overrideBeforeInstall -eq $previousShim
# A user-level CODEX_CLI_PATH affects the real desktop Codex regardless of the
# selected CodexHome/DataDirectory. Isolated or test installs must never rewrite
# it: deleting their directories would leave the desktop pointing at a dead shim.
$defaultCodexHome=[IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.codex')).TrimEnd('\')
$defaultDataDirectory=[IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.codex-mobile-control')).TrimEnd('\')
$manageUserCliOverride=$CodexHome -eq $defaultCodexHome -and $DataDirectory -eq $defaultDataDirectory

# Validate every external ownership boundary before touching the running install.
foreach($port in @($GatewayPort,$ConsolePort,$RelayPort)){
 $listeners=@(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
 foreach($listener in $listeners){
  $process=Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
  if(-not $existing -or -not $process -or -not (Test-PathPrefix $process.CommandLine ($InstallDirectory+'\'))){throw "端口 $port 被其他程序占用，未修改它"}
 }
}
$run='HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$oldRunValue=(Get-ItemProperty -LiteralPath $run -ErrorAction SilentlyContinue).LocalCodexConsole
if(-not $NoAutostart -and $oldRunValue -and -not (Test-PathPrefix $oldRunValue ($InstallDirectory+'\'))){throw '已有其他目录的启动项，未覆盖'}
$legacyTask=Get-ScheduledTask -TaskName LocalCodexConsoleGuard -ErrorAction SilentlyContinue
$ownedLegacyTask=$legacyTask -and @($legacyTask.Actions|Where-Object{Test-PathPrefix $_.Arguments ($InstallDirectory+'\')}).Count
$legacyTaskWasDisabled=$legacyTask -and $legacyTask.State -eq 'Disabled'

Add-Type -AssemblyName System.IO.Compression.FileSystem
$parent=Split-Path $InstallDirectory -Parent
New-Item -ItemType Directory -Force -Path $parent,$DataDirectory,$CodexHome|Out-Null
$staging=Join-Path $parent ('.'+(Split-Path $InstallDirectory -Leaf)+'.staging-'+[Guid]::NewGuid().ToString('N'))
$bridgeStaging=Join-Path $DataDirectory ('.desktop-bridge-staging-'+[Guid]::NewGuid().ToString('N'))
$backupDirectory=Join-Path $env:LOCALAPPDATA 'CodexControl\backups'
$installBackup=$null
$bridgeBackup=$null
$promoted=$false
$switchStarted=$false
$legacyTaskDisabled=$false
try{
 # Build and validate a complete candidate before stopping the old service.
 New-Item -ItemType Directory -Force -Path $staging|Out-Null
 Copy-DirectoryContents $source $staging
 $release=Get-Content -LiteralPath (Join-Path $staging 'release.json') -Raw -Encoding UTF8|ConvertFrom-Json
 foreach($field in @('version','gatewayVersion','consoleVersion','nodeVersion','platform')){if(-not $release.$field){throw "release.json 缺少 $field"}}
 foreach($relative in @('runtime\node.exe','src\server.mjs','src\relay-server.mjs','src\supervisor.mjs','gateway\dist\index.js','gateway\dist\services\hidden-console-launcher.exe','gateway\scripts\public-entry.mjs','installer\instance.mjs','installer\Start-Services.ps1')){if(-not (Test-Path -LiteralPath (Join-Path $staging $relative))){throw "安装包缺少 $relative"}}
 foreach($binary in @('cmc-gateway.exe','cmc-read.exe','cmc-write-v2.exe','cmc-mcp-stdio.exe','mcp-catalog.json','mcp-agy-catalog.json')){
  $entry=Get-Item -LiteralPath (Join-Path $staging "gateway\dist\services\$binary") -ErrorAction SilentlyContinue
  if(-not $entry -or $entry.PSIsContainer -or $entry.Length -eq 0){throw "安装包缺少网关程序或文件为空：$binary"}
 }
 $stagedNode=Join-Path $staging 'runtime\node.exe'
 $stagedNodeVersion=(& $stagedNode --version).Trim().TrimStart('v')
 if($LASTEXITCODE -ne 0 -or $stagedNodeVersion -ne $release.nodeVersion){throw 'staging 中的 Node 版本与 release.json 不一致'}
 foreach($script in @(Get-ChildItem -LiteralPath (Join-Path $staging 'installer') -Filter '*.ps1' -File)){
  $tokens=$null;$parseErrors=$null
  [void][Management.Automation.Language.Parser]::ParseFile($script.FullName,[ref]$tokens,[ref]$parseErrors)
  if($parseErrors.Count){throw "PowerShell 语法检查失败：$($script.Name)：$($parseErrors[0].Message)"}
 }
 $bridgeShim=if($SkipDesktopBridge){$null}else{Join-Path $bridgeDirectory ('codex-bridge-'+[Guid]::NewGuid().ToString('N').Substring(0,12)+'.exe')}
 $manifest=@{version=$release.version;gatewayVersion=$release.gatewayVersion;consoleVersion=$release.consoleVersion;nodeVersion=$release.nodeVersion;codexHome=$CodexHome;dataDirectory=$DataDirectory;gatewayPort=$GatewayPort;consolePort=$ConsolePort;consoleUiPort=$ConsolePort;relayPort=$RelayPort;installedAt=(Get-Date).ToUniversalTime().ToString('o')}
 if($bridgeShim){$manifest.desktopBridgeShim=$bridgeShim}
 Write-Utf8Json (Join-Path $staging 'installation.json') $manifest
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& (Join-Path $system 'icacls.exe') $DataDirectory /inheritance:r /grant:r "*${sid}:(OI)(CI)F"|Out-Null
 if($LASTEXITCODE -ne 0){throw '数据目录权限设置失败'}
 & $stagedNode "$staging\installer\instance.mjs" initialize
 if($LASTEXITCODE -ne 0){throw '在 staging 上初始化配置失败'}
 if(-not $SkipDesktopBridge){
  New-Item -ItemType Directory -Force -Path $bridgeStaging|Out-Null
  Copy-Item -LiteralPath "$staging\gateway\scripts\desktop-bridge.mjs","$staging\gateway\scripts\desktop-cli-resolver.mjs","$staging\gateway\scripts\shared-backend.mjs" -Destination $bridgeStaging -Force
  $stagedShim=Join-Path $bridgeStaging ('codex-bridge-'+[Guid]::NewGuid().ToString('N').Substring(0,12)+'.exe')
  & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /r:System.Web.Extensions.dll "/out:$stagedShim" "$staging\gateway\scripts\DesktopCliShim.cs"
  if($LASTEXITCODE -ne 0){throw '桌面共享组件编译失败'}
  $bridgeSettings=@{realCli=$realCli;node=(Join-Path $InstallDirectory 'runtime\node.exe');bridgeScript=(Join-Path $bridgeDirectory 'desktop-bridge.mjs');gatewayRoot=(Join-Path $InstallDirectory 'gateway')}
  Write-Utf8Json (Join-Path $bridgeStaging 'config.json') $bridgeSettings
  [IO.File]::WriteAllText((Join-Path $bridgeStaging 'enabled.json'),'{}',[Text.UTF8Encoding]::new($false))
  $previousOverrideFile=Join-Path $previousBridgeDirectory 'previous-cli-override.json'
  if((Test-Path -LiteralPath $previousOverrideFile) -and $ownedOverride){Copy-Item -LiteralPath $previousOverrideFile -Destination (Join-Path $bridgeStaging 'previous-cli-override.json') -Force}
  else{Write-Utf8Json (Join-Path $bridgeStaging 'previous-cli-override.json') @{value=$overrideBeforeInstall}}
 }

 # Do a final activity probe immediately before the only service interruption.
 if($existing){
  $env:CODEX_HOME=$CodexHome;$env:CODEX_MOBILE_CONTROL_HOME=$DataDirectory
  $check=Join-Path $source 'gateway\scripts\local-gateway-check.mjs'
  $probeInfo=New-Object Diagnostics.ProcessStartInfo
  $probeInfo.FileName=$node;$probeInfo.Arguments='"'+$check+'" state'
  $probeInfo.UseShellExecute=$false;$probeInfo.CreateNoWindow=$true
  $probeInfo.RedirectStandardOutput=$true;$probeInfo.RedirectStandardError=$true
  $probe=[Diagnostics.Process]::Start($probeInfo)
  try{
   $output=$probe.StandardOutput.ReadToEndAsync();$errors=$probe.StandardError.ReadToEndAsync()
   if(-not $probe.WaitForExit(15000)){$probe.Kill();throw '已有网关状态检查超时，未更新'}
   $status=$output.GetAwaiter().GetResult();$probeExit=$probe.ExitCode;$null=$errors.GetAwaiter().GetResult()
  }finally{$probe.Dispose()}
  if($probeExit -eq 0){
   $state=$status|ConvertFrom-Json
   if($state.runtime.pendingRequests -gt 0 -or @($state.threads|Where-Object{$_.status -eq 'running' -and ($state.runtime.transport -ne 'desktop' -or $_.id -match '^(claude|antigravity|grok|deepseek|hermes|opencode|zcode|pi|commandcode|acp)-')}).Count){throw '网关仍有活动任务或请求，请稍后再安装'}
  }elseif(Get-NetTCPConnection -LocalPort $GatewayPort -State Listen -ErrorAction SilentlyContinue){throw '已有网关状态无法验证，未更新'}
  # Snapshot before stopping so a backup failure can still leave the old
  # service untouched. The installation tree is static while it runs.
  $installBackup=New-DirectoryBackup $InstallDirectory $backupDirectory 'install'
  $bridgeBackup=New-DirectoryBackup $previousBridgeDirectory $backupDirectory 'desktop-bridge'
  $switchStarted=$true
  if($ownedLegacyTask -and -not $legacyTaskWasDisabled){Disable-ScheduledTask -TaskName LocalCodexConsoleGuard|Out-Null;Stop-ScheduledTask -TaskName LocalCodexConsoleGuard -ErrorAction SilentlyContinue;$legacyTaskDisabled=$true}
  Stop-Installation $InstallDirectory $previousBridgeDirectory
  Write-Output "旧程序备份：$installBackup"
 }

 Clear-Directory $InstallDirectory
 Copy-DirectoryContents $staging $InstallDirectory
 $promoted=$true
 if(-not $SkipDesktopBridge){
  Clear-Directory $bridgeDirectory
  Copy-DirectoryContents $bridgeStaging $bridgeDirectory
  $newShim=Join-Path $bridgeDirectory ([IO.Path]::GetFileName($stagedShim))
  $manifest.desktopBridgeShim=$newShim
  Write-Utf8Json (Join-Path $InstallDirectory 'installation.json') $manifest
  if($manageUserCliOverride){Set-CodexCliOverride $newShim}
  else{Write-Warning "隔离安装未改写用户级 CODEX_CLI_PATH：$newShim"}
 }elseif($ownedOverride -and $manageUserCliOverride){
  $previousOverrideFile=Join-Path $previousBridgeDirectory 'previous-cli-override.json'
  $previous=if(Test-Path -LiteralPath $previousOverrideFile){(Get-Content -LiteralPath $previousOverrideFile -Raw -Encoding UTF8|ConvertFrom-Json).value}else{$null}
  Set-CodexCliOverride $previous
 }
 if(-not $NoStart){
  & (Join-Path $system 'WindowsPowerShell\v1.0\powershell.exe') -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDirectory 'installer\Start-Services.ps1')
  if($LASTEXITCODE -ne 0){throw '新后台启动失败'}
  Wait-ServiceHealth $ConsolePort 'local-console'
  Wait-ServiceHealth $RelayPort 'local-console-relay'
 }

 if(-not $NoAutostart){
  $value='"'+(Join-Path $env:WINDIR 'System32\wscript.exe')+'" //B //Nologo "'+(Join-Path $InstallDirectory 'installer\Start-Hidden.vbs')+'"'
  New-ItemProperty -LiteralPath $run -Name LocalCodexConsole -Value $value -PropertyType String -Force|Out-Null
 }
 if(-not $NoShortcuts){
  $shell=New-Object -ComObject WScript.Shell
  foreach($folder in @([Environment]::GetFolderPath('Desktop'),(Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs\Codex Control'))){
   New-Item -ItemType Directory -Force -Path $folder|Out-Null
   $shortcut=$shell.CreateShortcut((Join-Path $folder 'Codex Control.lnk'))
   $shortcut.TargetPath=Join-Path $env:WINDIR 'System32\wscript.exe'
   $shortcut.Arguments='//B //Nologo "'+(Join-Path $InstallDirectory 'installer\Open-Console.vbs')+'"'
   $shortcut.WorkingDirectory=$InstallDirectory;$shortcut.Description='打开本地控制台';$shortcut.Save()
   if($manageUserCliOverride -and !$SkipDesktopBridge){
    $launcher=Join-Path $InstallDirectory 'gateway\scripts\start-shared-desktop.ps1'
    $sharedLink=Join-Path $folder 'Codex（共享）.lnk'
    $shared=$shell.CreateShortcut($sharedLink)
    if(!(Test-Path -LiteralPath $sharedLink) -or $shared.WorkingDirectory -eq $InstallDirectory){
     $shared.TargetPath=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
     $shared.Arguments='-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$launcher+'"'
     $shared.WorkingDirectory=$InstallDirectory
     $shared.IconLocation=$newShim+',0'
     $shared.Description='用手机和电脑共用的后端打开 Codex'
     $shared.Save()
    }
   }
  }
 }
 Write-Output "安装完成：$InstallDirectory"
}catch{
 $failure=$_.Exception.Message
 if($switchStarted -or $promoted){
  try{
   Stop-Installation $InstallDirectory $bridgeDirectory
   if($installBackup){
    Clear-Directory $InstallDirectory
    [IO.Compression.ZipFile]::ExtractToDirectory($installBackup,$InstallDirectory)
   }
   elseif(-not $existing){Clear-Directory $InstallDirectory}
   if($bridgeBackup){
    Clear-Directory $bridgeDirectory
    [IO.Compression.ZipFile]::ExtractToDirectory($bridgeBackup,$bridgeDirectory)
   }
   elseif(-not $SkipDesktopBridge){Clear-Directory $bridgeDirectory}
   if($manageUserCliOverride){Set-CodexCliOverride $overrideBeforeInstall}
   if($oldRunValue){New-ItemProperty -LiteralPath $run -Name LocalCodexConsole -Value $oldRunValue -PropertyType String -Force|Out-Null}
  else{Remove-ItemProperty -LiteralPath $run -Name LocalCodexConsole -ErrorAction SilentlyContinue}
   if($legacyTaskDisabled -and $legacyTask -and -not $legacyTaskWasDisabled){Enable-ScheduledTask -TaskName LocalCodexConsoleGuard|Out-Null}
   if($existing -and $installBackup -and -not $NoStart){& (Join-Path $system 'WindowsPowerShell\v1.0\powershell.exe') -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDirectory 'installer\Start-Services.ps1');if($LASTEXITCODE -ne 0){throw '恢复旧后台启动失败'}}
   Write-Output '安装失败，运行环境已恢复，25819 端口未改动。'
  }catch{
   throw "安装失败：$failure；自动回滚也失败：$($_.Exception.Message)。备份：$installBackup"
  }
 }
 throw "安装失败，未切换运行环境：$failure"
}finally{
 if(Test-Path -LiteralPath $staging){Clear-Directory $staging;Remove-Item -LiteralPath $staging -Force -ErrorAction SilentlyContinue}
 if(Test-Path -LiteralPath $bridgeStaging){Clear-Directory $bridgeStaging;Remove-Item -LiteralPath $bridgeStaging -Force -ErrorAction SilentlyContinue}
}
