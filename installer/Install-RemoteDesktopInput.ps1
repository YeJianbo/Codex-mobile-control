param(
    [string]$Binary = '',
    [string]$DataDirectory = (Join-Path $env:USERPROFILE '.codex-mobile-control'),
    [string]$Node = '',
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'

function Set-RemoteDesktopBroker(
    [string]$Operator, [string]$Source, [string]$BinarySha,
    [string]$Certificates, [string]$CertificatesSha, [bool]$RemoveBroker
) {
    $ErrorActionPreference = 'Stop'
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($identity.User.Value -ne $Operator -or -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run setup as the Windows administrator who owns this desktop login.'
    }
    $taskName = "CodexControl Remote Desktop $Operator"
    $directory = [Environment]::GetFolderPath('ProgramFiles')
    foreach ($part in @('CodexControlRemoteDesktop',$Operator)) {
        $directory = Join-Path $directory $part
        if (-not (Test-Path -LiteralPath $directory)) {
            if ($RemoveBroker) { break }
            [void][IO.Directory]::CreateDirectory($directory)
        }
        if ((Get-Item -LiteralPath $directory).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to use a redirected broker location: $directory"
        }
        if (-not $RemoveBroker) {
            $acl = [Security.AccessControl.DirectorySecurity]::new()
            $acl.SetAccessRuleProtection($true,$false)
            $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
            $acl.SetOwner($admins)
            $reader = if ($part -eq 'CodexControlRemoteDesktop') { 'S-1-5-32-545' } else { $Operator }
            foreach ($access in @(
                @('S-1-5-18','FullControl'), @('S-1-5-32-544','FullControl'), @($reader,'ReadAndExecute')
            )) {
                $sid = [Security.Principal.SecurityIdentifier]::new($access[0])
                $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,$access[1],
                    'ContainerInherit, ObjectInherit','None','Allow')
                $acl.AddAccessRule($rule)
            }
            Set-Acl -LiteralPath $directory -AclObject $acl
        }
    }
    $exe = Join-Path $directory 'vncfree-admin-input.exe'
    $pins = Join-Path $directory 'devices.json'
    $launcher = Join-Path $directory 'start-input.vbs'
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($RemoveBroker) {
        if ($existing) {
            Stop-ScheduledTask -TaskName $taskName
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        }
        Get-Process -Name vncfree-admin-input -ErrorAction SilentlyContinue |
            Where-Object Path -eq $exe | Stop-Process -Force
        foreach ($file in @($exe,$pins,$launcher)) { [IO.File]::Delete($file) }
        return
    }

    $digest = [Security.Cryptography.SHA256]::Create()
    try {
        $binaryBytes = [IO.File]::ReadAllBytes($Source)
        $certificateBytes = [IO.File]::ReadAllBytes($Certificates)
        if ([BitConverter]::ToString($digest.ComputeHash($binaryBytes)).Replace('-','') -ne $BinarySha -or
            [BitConverter]::ToString($digest.ComputeHash($certificateBytes)).Replace('-','') -ne $CertificatesSha) {
            throw 'Setup files changed before approval. Run setup again.'
        }
    } finally { $digest.Dispose() }

    $start = 'Set shell = CreateObject("WScript.Shell")' + [Environment]::NewLine +
        ('WScript.Quit shell.Run("""{0}"" --cmc-admin-broker {1}", 0, True)' -f $exe,$Operator)
    $scriptHost = Join-Path ([Environment]::SystemDirectory) 'wscript.exe'
    $action = New-ScheduledTaskAction -Execute $scriptHost -Argument ('//B //NoLogo "{0}"' -f $launcher) -WorkingDirectory $directory
    $startup = New-ScheduledTaskTrigger -AtLogOn -User $Operator
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId $Operator -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    if ($existing.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $taskName
        Get-Process -Name vncfree-admin-input -ErrorAction SilentlyContinue |
            Where-Object Path -eq $exe | Stop-Process -Force
    }
    foreach ($file in @($exe,$pins,$launcher)) {
        if (Test-Path -LiteralPath $file) {
            if ((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to replace a redirected broker file: $file"
            }
        }
    }
    function Install-ProtectedFile([string]$Path,[byte[]]$Bytes) {
        $next = Join-Path $directory ([Guid]::NewGuid().ToString('N') + '.next')
        [IO.File]::WriteAllBytes($next,$Bytes)
        if ([IO.File]::Exists($Path)) {
            $backup = $next + '.previous'
            [IO.File]::Replace($next,$Path,$backup)
            [IO.File]::Delete($backup)
        } else {
            [IO.File]::Move($next,$Path)
        }
    }
    Install-ProtectedFile $exe $binaryBytes
    Install-ProtectedFile $pins $certificateBytes
    $encoding = [Text.Encoding]::Unicode
    Install-ProtectedFile $launcher ($encoding.GetPreamble() + $encoding.GetBytes($start))
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $startup -Principal $taskPrincipal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName

    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', "CodexControl.RemoteDesktop.$session", [IO.Pipes.PipeDirection]::InOut,
        [IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification)
    try { $pipe.Connect(5000) } finally { $pipe.Dispose() }
    Write-Output 'Administrator desktop input is listening and will start at Windows sign-in.'
}

$operator = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$certificateFile = ''
$certificateHash = ''
$binaryHash = ''
try {
    if (-not $Remove) {
        if (-not $Binary) {
            $installed = Join-Path $env:USERPROFILE '.codex\tools\local-console\gateway\dist\services\vncfree-server.exe'
            $Binary = if (Test-Path -LiteralPath $installed) { $installed } else {
                Join-Path $PSScriptRoot '..\server\vendor\vncfree\vncfree-server.exe'
            }
        }
        $Binary = (Resolve-Path -LiteralPath $Binary).ProviderPath
        $binaryHash = (Get-FileHash -LiteralPath $Binary -Algorithm SHA256).Hash
        if (-not $Node) {
            $portable = Join-Path $env:USERPROFILE '.codex\tools\local-console\runtime\node.exe'
            $Node = if (Test-Path -LiteralPath $portable) { $portable } else { (Get-Command node.exe).Source }
        }
        $certificateFile = Join-Path ([IO.Path]::GetTempPath()) ('cmc-desktop-devices-'+[Guid]::NewGuid().ToString('N')+'.json')
        $export = @'
const { DatabaseSync } = require('node:sqlite');
const [dbFile, output] = process.argv.slice(2);
const db = new DatabaseSync(dbFile, { readOnly: true });
const devices = db.prepare(
  'SELECT DISTINCT c.certificate FROM device_certificates c JOIN devices d ON d.id=c.device_id WHERE d.revoked_at IS NULL AND d.token_hash IS NOT NULL'
).all().map(row => row.certificate);
db.close();
if (!devices.length) throw new Error('Pair the Android app with this Windows gateway before enabling administrator desktop input.');
require('node:fs').writeFileSync(output, JSON.stringify(devices), { flag: 'wx' });
console.log('Paired device certificates: ' + devices.length);
'@
        $export | & $Node - (Join-Path $DataDirectory 'state.sqlite') $certificateFile
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the gateway paired-device certificates.' }
        $certificateHash = (Get-FileHash -LiteralPath $certificateFile -Algorithm SHA256).Hash
    }
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Set-RemoteDesktopBroker $operator $Binary $binaryHash $certificateFile $certificateHash ([bool]$Remove)
    } else {
        $argsSource = @($operator,$Binary,$binaryHash,$certificateFile,$certificateHash) | ForEach-Object { "'" + $_.Replace("'","''") + "'" }
        $argsSource += if ($Remove) { '$true' } else { '$false' }
        $pipeName = 'CMC.RemoteDesktop.Setup.' + [Guid]::NewGuid().ToString('N')
        $report = [IO.Pipes.NamedPipeServerStream]::new($pipeName,[IO.Pipes.PipeDirection]::In,1,
            [IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous)
        try {
            $waiting = $report.WaitForConnectionAsync()
            $child = @'
try {
    Set-RemoteDesktopBroker __ARGUMENTS__
    exit 0
} catch {
    $detail = ($_.Exception.Message + ' [' + $_.InvocationInfo.ScriptLineNumber + ']')
    if ($detail.Length -gt 1000) { $detail = $detail.Substring(0,1000) }
    $client = [IO.Pipes.NamedPipeClientStream]::new('.', '__REPORT__',[IO.Pipes.PipeDirection]::Out,
        [IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification)
    try {
        $client.Connect(1000)
        $bytes = [Text.Encoding]::UTF8.GetBytes($detail)
        $client.Write($bytes,0,$bytes.Length)
    } finally { $client.Dispose() }
    exit 1
}
'@
            $script = 'function Set-RemoteDesktopBroker {' + [Environment]::NewLine +
                ${function:Set-RemoteDesktopBroker}.ToString() + [Environment]::NewLine +
                '}' + [Environment]::NewLine +
                $child.Replace('__REPORT__',$pipeName).Replace('__ARGUMENTS__',($argsSource -join ' '))
            [void][scriptblock]::Create($script)
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
            $powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
            $process = Start-Process -FilePath $powershell -Verb RunAs -ArgumentList @('-NoProfile','-EncodedCommand',$encoded) -Wait -PassThru
            if ($process.ExitCode -ne 0) {
                $detail = if ($waiting.Wait(500)) {
                    $reader = [IO.StreamReader]::new($report,[Text.Encoding]::UTF8)
                    try { $reader.ReadToEnd() } finally { $reader.Dispose() }
                }
                throw "Administrator desktop input setup exited with code $($process.ExitCode). $detail"
            }
        } finally { $report.Dispose() }
    }
} finally {
    if ($certificateFile) { [IO.File]::Delete($certificateFile) }
}
