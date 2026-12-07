$ErrorActionPreference = 'Stop'
$version = '8.0.49'
$digest = '918af7a80b8a4995e81939a6d2e7cd978c031bf84599080c7aaac1b7c0d35c6b'
$destination = Join-Path $env:USERPROFILE ".codex\tools\local-console\vendor\cliproxyapi-$version"
$archive = Join-Path ([IO.Path]::GetTempPath()) ("cliproxyapi-$version-" + [guid]::NewGuid().ToString('N') + '.zip')
try {
  Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/router-for-me/CLIProxyAPI/releases/download/v$version/CLIProxyAPI_${version}_windows_amd64.zip" -OutFile $archive
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $digest) { throw 'CPA 下载文件校验失败' }
  New-Item -ItemType Directory -Path $destination -Force | Out-Null
  Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force
  Write-Output "已安装 CLIProxyAPI $version：$destination"
} finally {
  if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
}
