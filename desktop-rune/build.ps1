$ErrorActionPreference = 'Stop'
$versionTag = 'v2.6.7'
$revision = 'e78283a2217c8c7501c5b45a4687ab1781f8e8c2'
$upstream = Join-Path $PSScriptRoot ('..\.tmp\opencode-' + $versionTag.Substring(1))
if (-not (Test-Path -LiteralPath $upstream)) {
    git -c core.longpaths=true clone --depth=1 --branch $versionTag --filter=blob:none --sparse https://github.com/anomalyco/opencode.git $upstream
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    git -C $upstream sparse-checkout set packages/desktop
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
if ((git -C $upstream rev-parse HEAD) -ne $revision) { throw "OpenCode $versionTag checkout required" }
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
$env:OPENCODE_RUNE_VERSION = $versionTag.Substring(1)
$env:OPENCODE_RUNE_BUILD_CHANNEL = 'local'
$src = Join-Path $upstream 'packages\desktop\apps\desktop\src'
$main = Join-Path $src 'main.rs'
$app = Join-Path $src 'app.rs'
$picker = Join-Path $upstream 'packages\desktop\crates\opencode-pickers\src\view.rs'
$presetPicker = Join-Path $upstream 'packages\desktop\crates\opencode-pickers\src\presets\view.rs'
$history = Join-Path $src 'session\pages\shown.rs'
$turns = Join-Path $upstream 'packages\desktop\crates\session-view\src\turns\mod.rs'
$react = Join-Path $src 'session\events\react.rs'
$contextPlugin = Join-Path $upstream 'packages\desktop\plugins\context'
$contextInit = Join-Path $contextPlugin 'init.js'
$contextAnalyze = Join-Path $contextPlugin 'analyze.js'
$contextIndicator = Join-Path $contextPlugin 'indicator.js'
$context = Join-Path $src 'shell\view\header\plugins\context.rs'
$pluginSources = Join-Path $src 'plugin_host\runtime\sources.rs'
$originalMain = [IO.File]::ReadAllText($main)
$originalApp = [IO.File]::ReadAllText($app)
$originalPicker = [IO.File]::ReadAllText($picker)
$originalPresetPicker = [IO.File]::ReadAllText($presetPicker)
$originalHistory = [IO.File]::ReadAllText($history)
$originalTurns = [IO.File]::ReadAllText($turns)
$originalReact = [IO.File]::ReadAllText($react)
$originalContextInit = [IO.File]::ReadAllText($contextInit)
$originalContextAnalyze = [IO.File]::ReadAllText($contextAnalyze)
$originalContextIndicator = [IO.File]::ReadAllText($contextIndicator)
$originalContext = [IO.File]::ReadAllText($context)
$originalPluginSources = [IO.File]::ReadAllText($pluginSources)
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
$pickerAnchor = '    let button = model_trigger_button('
if (!$originalPicker.Contains($pickerAnchor)) { throw 'OpenCode model selector changed' }
$patchedPicker = $originalPicker.Replace($pickerAnchor, '    let provider = provider.filter(|_| !m.provider.starts_with("cmc-"));' + [Environment]::NewLine + $pickerAnchor)
function Patch-Source([string]$source, [string]$anchor, [string]$patch) {
    if (!$source.Contains($anchor)) { throw "OpenCode patch anchor missing: $anchor" }
    return $source.Replace($anchor, $patch)
}

# Installed Rune should read its embedded built-ins even on the debug Cargo profile.
$repoRoot = @'
fn repo_root() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins"))
}
'@
$cmcRoot = @'
fn repo_root() -> Option<&'static Path> {
    std::env::var_os("CMC_PLUGIN_DIR").is_none()
        .then(|| Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")))
}
'@
$patchedPluginSources = Patch-Source $originalPluginSources $repoRoot $cmcRoot
$patchedPluginSources = Patch-Source $patchedPluginSources 'let mut out = opencode_plugin_runtime::sources::scan(Tier::Bundled, repo_root());' 'let mut out = repo_root().map(|root| opencode_plugin_runtime::sources::scan(Tier::Bundled, root)).unwrap_or_default();'
$patchedPluginSources = Patch-Source $patchedPluginSources 'if let Some(found) = read_dir_builtin(repo_root(), id) {' 'if let Some(found) = repo_root().and_then(|root| read_dir_builtin(root, id)) {'
$patchedPluginSources = Patch-Source $patchedPluginSources '    opencode_plugin_runtime::sources::scan(Tier::Bundled, repo_root())' '    repo_root().map(|root| opencode_plugin_runtime::sources::scan(Tier::Bundled, root)).unwrap_or_default()'

$presetAnchor = '    // The Go nameplate already identifies the provider.'
$patchedPresetPicker = Patch-Source $originalPresetPicker $presetAnchor ('    if sel.provider.starts_with("cmc-") { return None; }' + [Environment]::NewLine + $presetAnchor)

# Reuse the same vector marks shipped in the Android model picker.
function Android-ModelIcon([string]$brand) {
    $asset = Join-Path $PSScriptRoot ('..\android\app\src\main\res\drawable\brand_' + $brand + '.xml')
    [xml]$vector = [IO.File]::ReadAllText($asset)
    $android = 'http://schemas.android.com/apk/res/android'
    $width = $vector.DocumentElement.GetAttribute('viewportWidth', $android)
    $body = foreach ($path in $vector.vector.path) {
        $d = $path.GetAttribute('pathData', $android)
        $rule = if ($path.GetAttribute('fillType', $android) -eq 'evenOdd') { 'evenodd' } else { 'nonzero' }
        '<path fill="currentColor" fill-rule="{0}" d="{1}"/>' -f $rule, $d
    }
    return ('static CMC_{0}: rune::Icon = rune::Icon {{ name: "cmc-{1}", view: {2}.0, body: r#"{3}"# }};' -f
        $brand.ToUpperInvariant(), $brand, $width, ($body -join ''))
}
$makerAnchor = 'fn maker_icon(p: &Pal, pk: &crate::Pickers, model: &Model) -> El {'
$cmcMaker = @'
    let cmc = model.provider().starts_with("cmc-");
    let id = model.id();
    // CMC relay IDs keep the route qualifier in the catalog ID.
    let id = if cmc { id.rsplit("::").next().unwrap_or(id) } else { id };
    let leaf = id.rsplit('/').next().unwrap_or(id);
    let local_mark = if cmc && super::starts_with_ascii_ci(leaf, "ecnu-") {
        Some(&CMC_ECNU)
    } else if cmc && super::starts_with_ascii_ci(leaf, "muse-") {
        Some(&CMC_MUSE)
    } else if cmc && (super::starts_with_ascii_ci(leaf, "hy4-") || super::starts_with_ascii_ci(leaf, "hunyuan-")) {
        Some(&CMC_HY)
    } else {
        None
    };
'@
$marks = (Android-ModelIcon ecnu), (Android-ModelIcon muse), (Android-ModelIcon hy) -join [Environment]::NewLine
$patchedPresetPicker = Patch-Source $patchedPresetPicker $makerAnchor ($marks + [Environment]::NewLine + $makerAnchor + [Environment]::NewLine + $cmcMaker)
$glyphAnchor = '    let glyph = maker_of(model.id(), fam)'
$glyphEnd = '        .unwrap_or_else(|| opencode_ui::provider_mark::mark(&model.key));'
$patchedPresetPicker = Patch-Source $patchedPresetPicker $glyphAnchor '    let glyph = local_mark.or_else(|| maker_of(id, fam)'
$patchedPresetPicker = Patch-Source $patchedPresetPicker $glyphEnd '        ).unwrap_or_else(|| opencode_ui::provider_mark::mark(&model.key));'

$historyAnchor = '    pub(crate) fn pages_on_history_event(&mut self, ty: &str, sid: &str) {'
$historyHook = @'
        if ty == "session.history.changed" && sid.starts_with("ses_cmc") {
            if self.route == crate::Route::here(sid.to_owned()) {
                self.reload_session(sid);
            }
            return;
        }
'@
$patchedHistory = Patch-Source $originalHistory $historyAnchor ($historyAnchor + [Environment]::NewLine + $historyHook)

$turnAnchor = "pub(crate) fn fold_turn<'a>("
$turnDetail = @'
fn imported_turn_detail(scope: &str, settled: bool, detail: &Detail) -> Detail {
    let mut result = *detail;
    if settled && scope.starts_with("ses_cmc") && detail.preset() == Some(2) {
        result.set(Category::Commentary, crate::detail::Activity { placement: Placement::Grouped, expanded: false });
    }
    result
}
'@
$patchedTurns = Patch-Source $originalTurns $turnAnchor ($turnDetail + [Environment]::NewLine + [Environment]::NewLine + $turnAnchor)
$foldAnchor = '    let commentary = commentary(entries, phase == Phase::Settled);'
$patchedTurns = Patch-Source $patchedTurns $foldAnchor `
    ($foldAnchor + [Environment]::NewLine + '    let detail = &imported_turn_detail(scope.0, !live, detail);')
$lastTextAnchor = '    let comm = commentary(entries, settled);'
$patchedTurns = Patch-Source $patchedTurns $lastTextAnchor `
    ($lastTextAnchor + [Environment]::NewLine + '    let detail = &imported_turn_detail(scope.0, settled, detail);')

$contextState = @'
static CMC_CONTEXT: opencode_kernel::Slot<Option<(String, Option<u64>, Option<u64>)>> =
    opencode_kernel::Slot::new();

impl App {
    pub(crate) fn cmc_context(&self, sid: &str) -> (Option<u64>, Option<u64>) {
        self.kernel.slots.try_get(&CMC_CONTEXT).and_then(Option::as_ref)
            .filter(|(id, _, _)| id == sid)
            .map_or((None, None), |(_, measured, limit)| (*measured, *limit))
    }
}

'@
$patchedReact = Patch-Source $originalReact 'impl App {' ($contextState + [Environment]::NewLine + 'impl App {')
$reactAnchor = '        let sid = e.session_id.as_ref();'
$contextReaction = @'
        if ty == "session.context.updated" && sid.starts_with("ses_cmc") {
            let window = &data["window"];
            *self.kernel.slots.get_or_default(&CMC_CONTEXT) =
                Some((sid.to_owned(), window["measured"].as_u64(), window["limit"].as_u64()));
        }
'@
$patchedReact = Patch-Source $patchedReact $reactAnchor ($reactAnchor + [Environment]::NewLine + $contextReaction)
$usageAnchor = '        if ty == "session.usage.updated" {'
$patchedReact = Patch-Source $patchedReact $usageAnchor ('        if ty == "session.context.updated" && sid.starts_with("ses_cmc") {' + [Environment]::NewLine + `
    '            return self.shows_session_usage(sid) && !tx.is_some_and(|tx| crate::view::invalidate_session_header(self, tx));' + [Environment]::NewLine +
    '        }' + [Environment]::NewLine + $usageAnchor)

$contextAnchor = 'fn context_usage(s: &App, info: &SessionInfo, t: Option<&Transcript>) -> ContextUsage {'
$contextHook = @'
    if info.id.starts_with("ses_cmc") {
        let (measured, limit) = s.cmc_context(&info.id);
        let reading = measured.map_or(MeterReading::Unmeasured, |total| MeterReading::Measured {
            total,
            percent: limit.filter(|&n| n > 0).map(|n| {
                ((total as f64 / n as f64) * 100.0).round().clamp(0.0, 100.0) as u32
            }),
        });
        return ContextUsage { reading, cost: 0.0, show_cost: false };
    }
'@
$patchedContext = Patch-Source $originalContext $contextAnchor ($contextAnchor + [Environment]::NewLine + $contextHook)
$popoverAnchor = '        data: rune_psychoscript::Data::Nil,'
$popoverContext = @'
        data: if session.starts_with("ses_cmc") {
            use rune_psychoscript::Data;
            let (measured, limit) = app.cmc_context(&session);
            let number = |value: Option<u64>| value.map_or(Data::Nil, |value| Data::Number(value as f64));
            Data::Map(std::collections::BTreeMap::from([
                ("measured".into(), number(measured)),
                ("limit".into(), number(limit)),
            ]))
        } else { rune_psychoscript::Data::Nil },
'@
$popoverSession = 'fn toggle_context_popover(app: &mut App, anchor: &str, tx: &mut Tx) {'
$patchedContext = Patch-Source $patchedContext $popoverSession ($popoverSession + [Environment]::NewLine + `
    '    let Some(session) = app.active_session_id().map(str::to_owned) else { return };' )
$patchedContext = Patch-Source $patchedContext $popoverAnchor $popoverContext

$pluginHook = @'
    let contextSession = "";
    let contextRevision = 0;
    env.cmcContext = null;
    env.cmcContextRevision = (sid) => sid === contextSession ? contextRevision : 0;
    env.Server.OnEvent("session.context.updated").Connect((event) => {
        const data = event.data;
        if (!data || !data.window) return;
        contextSession = data.sessionID;
        env.cmcContext = { sid: contextSession, window: data.window };
        contextRevision++;
        changed.Fire();
    });
'@
$pluginAnchor = '    I18n.Changed.Connect'
$patchedContextInit = Patch-Source $originalContextInit $pluginAnchor ($pluginHook + [Environment]::NewLine + $pluginAnchor)
$analyzeAnchor = '    const key = `${sid}:${session ? session.messagesVersion : 0}`;'
$patchedContextAnalyze = Patch-Source $originalContextAnalyze $analyzeAnchor `
    '    const key = `${sid}:${session ? session.messagesVersion : 0}:${env.cmcContextRevision(sid)}`;'
$indicatorAnchor = '    const usage = indicator.usage(env, session, unmeasured);'
$contextMenu = @'
    const cmc = session.id.startsWith("ses_cmc");
    const window = cmc ? cmcWindow(env, session.id, props.data) : null;
    const measured = window && typeof window.measured === "number" ? window.measured : null;
    const limit = window && typeof window.limit === "number" ? window.limit : 0;
    const usage = cmc ? { total: measured, percent: measured != null && limit > 0 ? Math.round(measured / limit * 100) : null, showCost: false }
        : indicator.usage(env, session, unmeasured);
'@
$patchedContextIndicator = Patch-Source $originalContextIndicator $indicatorAnchor $contextMenu
$patchedContextIndicator = Patch-Source $patchedContextIndicator 'usage.total != null ? `${usage.percent ?? 0}%`' `
    '(!cmc && usage.total != null) || (cmc && usage.percent != null) ? `${usage.percent ?? 0}%`'

$indicatorUsage = 'function usageStats(env, s, unmeasured) {'
$cmcWindow = @'
function cmcWindow(env, sid, fallback) {
    const remote = env.cmcContext;
    if (remote && remote.sid === sid) return remote.window;
    const cached = env.state?.db[sid];
    return cached?.srv?.window ?? cached?.prev?.srv?.window ?? fallback;
}

'@
$patchedContextIndicator = Patch-Source $patchedContextIndicator $indicatorUsage ($cmcWindow + [Environment]::NewLine + $indicatorUsage)
$tabMeter = '    const percent = session ? (usageStats(env, session, false).percent ?? 0) : 0;'
$remoteTabMeter = @'
    const imported = props.sessionId?.startsWith("ses_cmc");
    const window = imported ? cmcWindow(env, props.sessionId) : null;
    const percent = imported
        ? (typeof window?.measured === "number" && window.limit > 0 ? Math.round(window.measured / window.limit * 100) : 0)
        : session ? (usageStats(env, session, false).percent ?? 0) : 0;
'@
$patchedContextIndicator = Patch-Source $patchedContextIndicator $tabMeter $remoteTabMeter

# Render imported sessions from the categories their harness actually reports.
$contextFiles = @{}
$contextPatches = @{}
foreach ($name in @('tab.js', 'tab_shared.js', 'palette.js', 'locales/en.json', 'locales/zh.json', 'locales/zht.json')) {
    $file = Join-Path $contextPlugin $name
    $contextFiles[$file] = [IO.File]::ReadAllText($file)
}
$patchedContextAnalyze = Patch-Source $patchedContextAnalyze 'new Set(CATS)' 'new Set([...CATS, "instructions_tools"])'
$patchedContextAnalyze = Patch-Source $patchedContextAnalyze 'srvTrig > 0 ? srvTrig : limit ?' 'srvTrig > 0 ? srvTrig : limit && !o.sid.startsWith("ses_cmc") ?'
$patchedContextAnalyze = Patch-Source $patchedContextAnalyze '${o.measured}|${o.estTotal}|' '${o.measured}|${o.estTotal}|${o.sessionTotal ?? ""}|'
$patchedContextAnalyze = Patch-Source $patchedContextAnalyze 'sid: o.sid, source: o.source, note: o.note, measured,' 'sid: o.sid, source: o.source, note: o.note, measured, sessionTotal: o.sessionTotal,'
$patchedContextAnalyze = Patch-Source $patchedContextAnalyze 'sid, source: "server", note: "server /context/usage", measured, estTotal, rawBuckets, steps, media,' `
    'sid, source: "server", note: "server /context/usage", measured, estTotal, rawBuckets, steps, media, sessionTotal: srv.sessionTotal,'
$file = Join-Path $contextPlugin 'tab_shared.js'
$contextPatches[$file] = Patch-Source $contextFiles[$file] 'const SETUP_IDS = ["skills"' 'const SETUP_IDS = ["instructions_tools", "skills"'
$contextPatches[$file] = Patch-Source $contextPatches[$file] '    baseline: "sliders",' ('    instructions_tools: "sliders",' + [Environment]::NewLine + '    baseline: "sliders",')
$file = Join-Path $contextPlugin 'palette.js'
$category = '        baseline: makeCat('
$contextPatches[$file] = Patch-Source $contextFiles[$file] $category ('        instructions_tools: makeCat("instructions_tools", "category.instructionsTools", "category.instructionsTools", syDot, syFill, syEdge, dotLift, 5.8, layer1),' + [Environment]::NewLine + $category)
$labels = @{
    'locales/en.json' = @('Instructions and tools', 'Session total')
    'locales/zh.json' = @('\u6307\u4ee4\u548c\u5de5\u5177', '\u4f1a\u8bdd\u7d2f\u8ba1')
    'locales/zht.json' = @('\u6307\u4ee4\u548c\u5de5\u5177', '\u6703\u8a71\u7d2f\u8a08')
}
foreach ($name in $labels.Keys) {
    $file = Join-Path $contextPlugin $name
    $categoryLabel = '  "category.instructionsTools": "{0}",' -f $labels[$name][0]
    $totalLabel = '  "tab.sessionTotal": "{0}",' -f $labels[$name][1]
    $contextPatches[$file] = Patch-Source $contextFiles[$file] '  "tab.title":' (($categoryLabel, $totalLabel, '  "tab.title":') -join [Environment]::NewLine)
}
$file = Join-Path $contextPlugin 'tab.js'
$importedAnchor = '    const sid = props.sessionId || "";'
$tab = Patch-Source $contextFiles[$file] $importedAnchor ($importedAnchor + [Environment]::NewLine + '    const imported = sid.startsWith("ses_cmc");')
$showAnchor = '    const showMap = showContent && !derived.suppressed && derived.activeTok > 0;'
$tab = Patch-Source $tab $showAnchor ('    const totalOnly = imported && snap.source === "server" && snap.buckets.length === 0;' + [Environment]::NewLine +
    '    const showMap = !totalOnly && showContent && !derived.suppressed && derived.activeTok > 0;')
$tab = Patch-Source $tab '? "surface-3" : hi ?' '? (totalOnly ? "text-faint" : "surface-3") : hi ?'
$rawAnchor = '                                key: "ctx-raw-toggle",'
# Leave the existing session JSON export available.
$rawStart = $tab.LastIndexOf('                        ui.row(', $tab.IndexOf($rawAnchor))
$rawEnd = $tab.IndexOf('                        ui.row(', $tab.IndexOf($rawAnchor))
if ($rawStart -lt 0 -or $rawEnd -lt 0) { throw "OpenCode raw button changed" }
$tab = $tab.Insert($rawEnd, '                        ]),' + [Environment]::NewLine)
$tab = $tab.Insert($rawStart, '                        ...(imported ? [] : [' + [Environment]::NewLine)
$bodyAnchor = '        const body = [];'
$sessionTotal = @'
        if (imported && snap.sessionTotal != null) {
            body.push(ui.row({ key: "ctx-session-total", w: "full", gap: 6, align: "center" }, [
                ui.text(env.I18n.T("tab.sessionTotal"), { ...SUB, color: "text-muted" }),
                ui.text(`${analyze.fmtTok(snap.sessionTotal)} tokens`, { ...SUB, tabular: true, color: "text-chrome" }),
            ]));
        }
'@
$tab = Patch-Source $tab $bodyAnchor ($bodyAnchor + [Environment]::NewLine + $sessionTotal)
$chartAnchor = '            if (showMap) {'
$remaining = @'
            if (totalOnly && snap.limit) {
                body.push(ui.row({ key: "ctx-remaining", w: "full", gap: 6, align: "center" }, [
                    ui.text(env.I18n.T("category.free"), { ...SUB, color: "text-muted" }),
                    ui.text(analyze.fmtTok(Math.max(0, snap.limit - snap.measured)), { ...SUB, tabular: true, color: "text-chrome" }),
                ]));
            }
'@
$contextPatches[$file] = Patch-Source $tab $chartAnchor ($remaining + [Environment]::NewLine + $chartAnchor)

function Install-Executable($source, $destination) {
    $previous = [IO.Path]::ChangeExtension($destination, 'previous.exe')
    $staged = $destination + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::Copy($source, $staged)
        if ([IO.File]::Exists($destination)) {
            try { [IO.File]::Replace($staged, $destination, $previous) }
            catch [IO.IOException] {
                # An older running window may still hold the backup image.
                if (![IO.File]::Exists($previous) -or ![IO.File]::Exists($destination) -or ![IO.File]::Exists($staged)) { throw }
                $backup = [IO.Path]::ChangeExtension($destination, ('previous-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.exe'))
                [IO.File]::Replace($staged, $destination, $backup)
            }
        } else { [IO.File]::Move($staged, $destination) }
    } finally {
        [IO.File]::Delete($staged)
    }
}

$archive = Join-Path (Resolve-Path $upstream) 'opencode-windows-x64.zip'
$expectedHash = 'F0714EB89B2DC8390B75F1A739F7AC6BD1A873B046DB6673672DD9D8D939F1C2'
if (!(Test-Path -LiteralPath $archive)) {
    $download = $archive + '.download'
    try {
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 -Uri "https://github.com/anomalyco/opencode/releases/download/$versionTag/opencode-windows-x64.zip" -OutFile $download
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash -ne $expectedHash) { throw 'OpenCode CLI archive checksum mismatch' }
        [IO.File]::Move($download, $archive)
    } finally {
        [IO.File]::Delete($download)
    }
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -ne $expectedHash) { throw 'OpenCode CLI archive checksum mismatch' }
$native = New-Item -ItemType Directory -Force -Path (Join-Path $upstream 'native')
& "$env:SystemRoot\System32\tar.exe" -xf $archive -C $native.FullName opencode.exe
if ($LASTEXITCODE) { exit $LASTEXITCODE }

Push-Location (Join-Path $upstream 'packages\desktop')
try {
    [IO.File]::WriteAllText($main, $patchedMain)
    [IO.File]::WriteAllText($app, $patchedApp)
    [IO.File]::WriteAllText($picker, $patchedPicker)
    [IO.File]::WriteAllText($presetPicker, $patchedPresetPicker)
    [IO.File]::WriteAllText($react, $patchedReact)
    [IO.File]::WriteAllText($contextInit, $patchedContextInit)
    [IO.File]::WriteAllText($contextAnalyze, $patchedContextAnalyze)
    [IO.File]::WriteAllText($contextIndicator, $patchedContextIndicator)
    foreach ($file in $contextPatches.Keys) { [IO.File]::WriteAllText($file, $contextPatches[$file]) }
    [IO.File]::WriteAllText($history, $patchedHistory)
    [IO.File]::WriteAllText($turns, $patchedTurns)
    [IO.File]::WriteAllText($context, $patchedContext)
    [IO.File]::WriteAllText($pluginSources, $patchedPluginSources)
    cargo +1.99.1 build --locked -p opencode-desktop --bin opencode-desktop -j 2
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $bin = New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'dist')
    $runtime = New-Item -ItemType Directory -Force -Path (Join-Path $bin.FullName 'native')
    $nativeSource = Join-Path $native.FullName 'opencode.exe'
    $nativeDestination = Join-Path $runtime.FullName 'opencode.exe'
    if (!(Test-Path -LiteralPath $nativeDestination) -or
        (Get-FileHash -LiteralPath $nativeSource).Hash -ne (Get-FileHash -LiteralPath $nativeDestination).Hash) {
        Install-Executable $nativeSource $nativeDestination
    }
    $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }
    $built = (Resolve-Path -LiteralPath (Join-Path $target 'debug\opencode-desktop.exe')).Path
    Install-Executable $built (Join-Path $bin.FullName 'opencode.exe')
} finally {
    [IO.File]::WriteAllText($main, $originalMain)
    [IO.File]::WriteAllText($app, $originalApp)
    [IO.File]::WriteAllText($picker, $originalPicker)
    [IO.File]::WriteAllText($presetPicker, $originalPresetPicker)
    [IO.File]::WriteAllText($react, $originalReact)
    [IO.File]::WriteAllText($contextInit, $originalContextInit)
    [IO.File]::WriteAllText($contextAnalyze, $originalContextAnalyze)
    [IO.File]::WriteAllText($contextIndicator, $originalContextIndicator)
    foreach ($file in $contextFiles.Keys) { [IO.File]::WriteAllText($file, $contextFiles[$file]) }
    [IO.File]::WriteAllText($history, $originalHistory)
    [IO.File]::WriteAllText($turns, $originalTurns)
    [IO.File]::WriteAllText($context, $originalContext)
    [IO.File]::WriteAllText($pluginSources, $originalPluginSources)
    Pop-Location
}
