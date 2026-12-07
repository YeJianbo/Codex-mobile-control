$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:USERPROFILE '.codex\tools\local-console\vendor\cliproxyapi-8.0.49\cli-proxy-api.exe'
$root = Join-Path ([IO.Path]::GetTempPath()) ('cpa-smoke-' + [guid]::NewGuid().ToString('N'))
$root = [IO.Path]::GetFullPath($root)
if (-not $root.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()), [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid temporary path' }
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
New-Item -ItemType Directory -Path $root | Out-Null
$config = @{'config-version'=8;server=@{host='127.0.0.1';port=$port;discovery=@{enabled=$false}};management=@{'secret-key'='';'disable-control-panel'=$true};access=@{'api-keys'=@('cpa-smoke-only')};oauth=@{'auth-dir'=(Join-Path $root 'auth')};client=@{claude=@{'show-codex-commentary'=$true}};multimedia=@{'disable-image-generation'='passthrough'}}
$file = Join-Path $root 'config.json'
[IO.File]::WriteAllText($file, ($config | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
$process = $null
try {
  $process = Start-Process -FilePath $exe -ArgumentList @('-config', ('"' + $file + '"'), '-local-model') -WindowStyle Hidden -PassThru
  $ok = $false
  for ($i=0; $i -lt 50; $i++) {
    Start-Sleep -Milliseconds 200
    if ($process.HasExited) { throw "CPA exited with code $($process.ExitCode)" }
    try { $response=Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/v1/models" -Headers @{Authorization='Bearer cpa-smoke-only'} -TimeoutSec 1; if ($response.StatusCode -eq 200) { $ok=$true; break } } catch {}
  }
  if (-not $ok) { throw 'CPA did not start with the expected configuration' }
  try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/v1/models" -Headers @{Authorization='Bearer wrong'} -TimeoutSec 2 | Out-Null; throw 'CPA accepted an invalid API key' } catch { if ($_.Exception.Response.StatusCode.value__ -ne 401) { throw } }
  Write-Output 'CPA configuration and local authentication passed'
} finally {
  if ($process -and -not $process.HasExited) { Stop-Process -Id $process.Id }
  Remove-Item -LiteralPath $root -Recurse -Force
}
