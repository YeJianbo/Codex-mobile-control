$ErrorActionPreference = 'Stop'
$upstream = Join-Path $PSScriptRoot '..\.tmp\opencode-2.6.3'
$revision = 'af61279cc079a90a911258eea4d20790a4ad2ac7'
if (-not (Test-Path -LiteralPath $upstream)) {
    git -c core.longpaths=true clone --depth=1 --branch v2.6.3 --filter=blob:none --sparse https://github.com/anomalyco/opencode.git $upstream
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    git -C $upstream sparse-checkout set packages/desktop
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
if ((git -C $upstream rev-parse HEAD) -ne $revision) { throw 'OpenCode v2.6.3 checkout required' }
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $vs) { throw 'Visual Studio x64 C++ tools required' }
    $version = (Get-Content "$vs\VC\Auxiliary\Build\Microsoft.VCToolsVersion.default.txt" -Raw).Trim()
    $tools = "$vs\VC\Tools\MSVC\$version"
    $env:Path = "$tools\bin\Hostx64\x64;$env:Path"
    $env:LIB = "$tools\lib\x64;$env:LIB"
    $env:INCLUDE = "$tools\include;$env:INCLUDE"
}
# The SDK can be installed on another drive than the VS toolset.
if (-not ($env:LIB -split ';' | Where-Object { $_ -and (Test-Path (Join-Path $_ 'kernel32.lib')) })) {
    $kitRoots = @((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10)
    $kitRoots += Get-PSDrive -PSProvider FileSystem | Where-Object { -not $_.DisplayRoot } |
        ForEach-Object { Join-Path $_.Root 'Windows Kits\10' }
    $kernel = $kitRoots | Where-Object { $_ } |
        ForEach-Object { Get-Item "$_\Lib\*\um\x64\kernel32.lib" -ErrorAction SilentlyContinue } |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $kernel) { throw 'Windows x64 SDK required' }
    $lib = $kernel.Directory.Parent.Parent
    $kit = $lib.Parent.Parent.FullName
    $headers = Join-Path $kit "Include\$($lib.Name)"
    $env:LIB = "$($lib.FullName)\um\x64;$($lib.FullName)\ucrt\x64;$env:LIB"
    $env:INCLUDE = "$headers\shared;$headers\um;$headers\ucrt;$headers\winrt;$env:INCLUDE"
    $env:Path = "$kit\bin\$($lib.Name)\x64;$env:Path"
}
$localVT = Join-Path $upstream 'ghostty-vt-static.lib'
if (!$env:GHOSTTY_VT_LIB -and !$env:GHOSTTY_SOURCE_DIR -and (Test-Path -LiteralPath $localVT)) {
    $env:GHOSTTY_VT_LIB = (Resolve-Path $localVT).Path
}
if ($kit -and $tools -and !$env:ZIG_LIBC) {
    $env:ZIG_LIBC = Join-Path (Resolve-Path $upstream) 'cmc-zig-libc.txt'
    @("include_dir=$headers\ucrt", "sys_include_dir=$tools\include",
      "crt_dir=$($lib.FullName)\ucrt\x64", "msvc_lib_dir=$tools\lib\x64",
      "kernel32_lib_dir=$($lib.FullName)\um\x64", 'cc_dir=', 'darwin_sdk_dir=') |
        Set-Content -Encoding Ascii -LiteralPath $env:ZIG_LIBC
}
$env:CARGO_PROFILE_DEV_DEBUG = '0'
$env:CARGO_PROFILE_DEV_INCREMENTAL = 'false'
$env:OPENCODE_RUNE_EMBED_PLUGINS = '1'
$src = Join-Path $upstream 'packages\desktop\apps\desktop\src'
$main = Join-Path $src 'main.rs'
$app = Join-Path $src 'app.rs'
$originalMain = [IO.File]::ReadAllText($main)
$originalApp = [IO.File]::ReadAllText($app)
$boot = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'bootstrap.rs'))
$arg = @'
    let cmc = match name {
        "--server" => std::env::var("OPENCODE_SERVER_URL").ok(),
        "--plugin-dir" => std::env::var("CMC_PLUGIN_DIR").ok(),
        "--session" => std::env::var("CMC_INITIAL_SESSION").ok(),
        _ => None,
    };
    if cmc.is_some() { return cmc; }
'@
$entry = '    opencode_desktop::run_native();'
$getter = 'pub(crate) fn arg(name: &str) -> Option<String> {'
if (!$originalMain.Contains($entry) -or !$originalApp.Contains($getter)) { throw 'OpenCode entrypoint changed' }
$patchedMain = "#![windows_subsystem = ""windows""]`n" + $originalMain.Replace($entry, "    let _bridge = cmc::connect();`n$entry") + "`nmod cmc {`n$boot`n}`n"
$patchedApp = $originalApp.Replace($getter, "$getter`n" + $arg)
Push-Location (Join-Path $upstream 'packages\desktop')
try {
    [IO.File]::WriteAllText($main, $patchedMain)
    [IO.File]::WriteAllText($app, $patchedApp)
    cargo +1.99.1 build --locked -p opencode-desktop --bin opencode-desktop -j 6
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $bin = New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'dist')
    Copy-Item -LiteralPath 'target\debug\opencode-desktop.exe' -Destination (Join-Path $bin.FullName 'opencode.exe')
} finally {
    [IO.File]::WriteAllText($main, $originalMain)
    [IO.File]::WriteAllText($app, $originalApp)
    Pop-Location
}
