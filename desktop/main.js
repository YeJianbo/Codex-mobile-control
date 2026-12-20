const fs0 = require('node:fs');
const os0 = require('node:os');
const path0 = require('node:path');
const debugFile = path0.join(os0.tmpdir(), 'cmc-console-shell-debug.log');
function debug(message) {
  try { fs0.appendFileSync(debugFile, `[${new Date().toISOString()}] ${message}\n`); } catch {}
}
process.on('uncaughtException', (error) => { debug('uncaught: ' + (error && error.stack || error)); process.exit(1); });
debug('main load start');
const {app, BrowserWindow, Menu, dialog, shell, session, screen, nativeTheme, clipboard, protocol} = require('electron');
debug('electron required');
const {spawn} = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {fileURLToPath} = require('node:url');
const {createHealthWatch, createSingleFlight, probeGatewayHealth, resolveGatewayConfig} = require('./health.js');
const {createOfficePdfConverter, registerOfficeScheme} = require('./office-pdf.cjs');
registerOfficeScheme(protocol); // before app-ready, per Electron scheme rules

// A checkout and an installed copy can run side by side.
const installRoot = app.isPackaged
  ? path.resolve(path.dirname(process.execPath), '..')
  : path.resolve(__dirname, '..');
debug('installRoot=' + installRoot + ' packaged=' + app.isPackaged);
const installKey = crypto.createHash('sha256').update(installRoot.toLowerCase()).digest('hex').slice(0, 12);
const dataRoot = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CodexControl');
let userData = path.join(dataRoot, 'shell-' + installKey);
try {
  fs.mkdirSync(userData, {recursive: true});
} catch (error) {
  debug('appdata unavailable: ' + error.message);
  userData = path.join(os.tmpdir(), 'CodexControl', 'shell-' + installKey);
  fs.mkdirSync(userData, {recursive: true});
}
app.setPath('userData', userData);
fs.mkdirSync(app.getPath('userData'), {recursive: true});

const logFile = path.join(app.getPath('userData'), 'console-shell.log');
function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try { fs.appendFileSync(logFile, line); } catch {}
  console.log(line.trimEnd());
}
log(`starting install=${installRoot} port=${Number(process.env.CMC_SHELL_PORT || 0) || 'auto'}`);

function installation() {
  try { return JSON.parse(fs.readFileSync(path.join(installRoot, 'installation.json'), 'utf8')); }
  catch { return {}; }
}
function consolePort() {
  const fromArg = process.argv.find((value) => value.startsWith('--port='));
  if (fromArg) {
    const port = Number(fromArg.slice('--port='.length));
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }
  const info = installation();
  const port = Number(info.consoleUiPort || info.consolePort || 25818);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 25818;
}
const port = consolePort();
const consoleUrl = `http://127.0.0.1:${port}/`;
const consoleOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
const relayPort = (() => {
  const info = installation();
  const value = Number(info.relayPort || 25819);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : 25819;
})();

function isConsoleUrl(value) {
  try { return consoleOrigins.has(new URL(value).origin); }
  catch { return false; }
}

// Background service roots. The console/supervisor write their state under
// CODEX_HOME (~/.codex/codexmate/local-console) and the installer keeps its
// own logs beside the data directory; the shell's userData only holds this
// window's log, which is why "open logs" used to show nothing useful.
function codexHome() {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  return path.join(os.homedir(), '.codex');
}
function backgroundLogDirectories() {
  const home = codexHome();
  const info = installation();
  const directories = [path.join(home, 'codexmate', 'local-console', 'logs')];
  if (info.dataDirectory) directories.push(path.join(info.dataDirectory, 'installer-logs'));
  return directories;
}

/** Probe one HTTP health endpoint and classify the failure. */
function probeHealth(portNumber, application, timeout = 1500) {
  return new Promise((resolve) => {
    const request = http.get({host: '127.0.0.1', port: portNumber, path: '/health', timeout}, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; if (body.length > 65536) request.destroy(); });
      response.on('end', () => {
        let value = null;
        try { value = JSON.parse(body); } catch {}
        if (!value) return resolve({state: 'unhealthy', detail: `HTTP ${response.statusCode} 响应无法解析`});
        if (response.statusCode !== 200 || value.ok !== true) return resolve({state: 'unhealthy', detail: `HTTP ${response.statusCode}`});
        if (value.application !== application) return resolve({state: 'wrong-service', detail: `端口被 ${value.application || '其他服务'} 占用`});
        resolve({state: 'healthy', detail: '', version: typeof value.version === 'string' ? value.version : null});
      });
    });
    request.on('timeout', () => { request.destroy(); resolve({state: 'timeout', detail: '健康检查超时'}); });
    request.on('error', (error) => {
      // ECONNREFUSED means nothing is listening: the service is simply stopped,
      // which is different from a port held by an unrelated process.
      resolve(error.code === 'ECONNREFUSED' ? {state: 'stopped', detail: '未监听'} : {state: 'error', detail: error.code || error.message});
    });
  });
}

/** guard owns the supervisor lock; its liveness is the lock's PID, not a port. */
function guardStatus() {
  const file = path.join(codexHome(), 'codexmate', 'local-console', 'supervisor.lock');
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    return {state: error.code === 'ENOENT' ? 'stopped' : 'error', detail: error.code === 'ENOENT' ? '守护进程未运行' : '守护锁无法读取'};
  }
  const pid = Number(value.pid);
  if (!Number.isInteger(pid) || pid <= 0) return {state: 'error', detail: '守护锁内容无效'};
  try { process.kill(pid, 0); return {state: 'healthy', detail: '', pid}; }
  catch { return {state: 'stale', detail: '守护锁指向的进程已退出', pid}; }
}

/**
 * Probe the gateway in-process. The shell used to start installer/instance.mjs
 * as a fresh node.exe on every refresh, which left a short-lived Node process
 * in the background every 20 seconds. health.js reads the same installation
 * manifest and server.json as the installer and requests /health with a short
 * timeout; HTTPS still validates the configured gateway certificate.
 */
function gatewayStatus() {
  const fallback = app.isPackaged ? null : path.join(os.homedir(), '.codex-mobile-control');
  return probeGatewayHealth({installRoot, fallbackDataDirectory: fallback});
}

/** Public entry + tunnel are optional: report "disabled" rather than failing. */
async function publicEntryStatus() {
  const info = installation();
  const settingsFile = path.join(info.dataDirectory || path.join(os.homedir(), '.codex-mobile-control'), 'public-access.json');
  let settings;
  try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); }
  catch { return {state: 'disabled', detail: '未配置公网访问'}; }
  if (!settings || !Number.isInteger(settings.port)) return {state: 'disabled', detail: '未配置公网访问'};
  const prefix = settings.publicUrl ? new URL(settings.publicUrl).pathname.replace(/\/$/, '') : '';
  // The entry answers 401 without the proxy secret; that is its healthy shape.
  const result = await new Promise((resolve) => {
    const request = http.get({host: '127.0.0.1', port: settings.port, path: `${prefix}/health`, timeout: 1500}, (response) => {
      response.resume();
      response.on('end', () => resolve({status: response.statusCode}));
    });
    request.on('timeout', () => { request.destroy(); resolve(null); });
    request.on('error', () => resolve(null));
  });
  const tunnelRelay = settings.tunnelRelay || {};
  return {
    state: !result ? 'stopped' : result.status === 401 ? 'healthy' : 'unhealthy',
    detail: !result ? '公网入口未监听' : result.status === 401 ? '' : `HTTP ${result.status}`,
    tunnel: tunnelRelay.enabled === true ? 'enabled' : tunnelRelay.enabled === false ? 'direct' : 'not-configured',
  };
}

/**
 * Aggregate every component the console depends on. The loading/error page and
 * the shell status banner both read this, so a stopped guard, an occupied port
 * and a broken gateway are distinguishable instead of one generic timeout.
 */
const inspectServicesHealth = createSingleFlight(async () => {
  const [consoleHealth, relayHealth, gateway, publicEntry] = await Promise.all([
    probeHealth(port, 'local-console'),
    probeHealth(relayPort, 'local-console-relay'),
    gatewayStatus(),
    publicEntryStatus(),
  ]);
  const services = {
    guard: guardStatus(),
    console: consoleHealth,
    relay: relayHealth,
    gateway,
    publicEntry,
  };
  const blocking = ['guard', 'console', 'relay', 'gateway'].filter((key) => services[key].state !== 'healthy');
  return {
    checkedAt: new Date().toISOString(),
    consoleUrl,
    relayPort,
    services,
    ok: blocking.length === 0,
    blocking,
    logDirectories: backgroundLogDirectories(),
  };
});

function runPowerShell(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
      cwd: installRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({code, stdout, stderr}));
  });
}

async function startServices() {
  const script = path.join(installRoot, 'installer', 'Start-Services.ps1');
  if (!fs.existsSync(script)) throw Error(`找不到 ${script}，请重新安装 Codex Control`);
  log('starting background services');
  let exited = null;
  const running = runPowerShell(script).then((result) => { exited = result; return result; }, (error) => { exited = {code: -1, stdout: '', stderr: error.message}; });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if ((await probeHealth(port, 'local-console')).state === 'healthy') { log('background services ready'); return; }
    if (exited && exited.code !== 0) {
      const detail = (exited.stderr || exited.stdout || '').trim().slice(-1200);
      throw Error(`后台启动失败（退出码 ${exited.code}）${detail ? '：' + detail : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 1000))]);
  throw Error('等待本地服务超时，请查看服务日志后重试');
}

// Single-flight: bootstrap, retry and restart must never run the service
// starter concurrently. announce=false keeps a slow/failed background start
// from replacing an already-loaded DSH page with the loading page.
let ensureServicesPromise = null;
async function ensureServices({announce = true} = {}) {
  if (ensureServicesPromise) return ensureServicesPromise;
  ensureServicesPromise = (async () => {
    if ((await probeHealth(port, 'local-console')).state === 'healthy') return;
    if (announce) setStatus('正在启动本地服务…');
    await startServices();
  })().finally(() => { ensureServicesPromise = null; });
  return ensureServicesPromise;
}
function ensureServicesInBackground() {
  return ensureServices({announce: false}).catch((error) => {
    log('background services failed: ' + error.message);
    void refreshHealth();
  });
}

// --- DSH chat bridge -------------------------------------------------------
// The DSH renderer uses short-lived WebSocket tickets and allowlisted reads.
// The configured gateway token stays in the main process.
function gatewayConfigOrThrow() {
  const resolved = resolveGatewayConfig(installRoot, app.isPackaged ? null : path.join(os.homedir(), '.codex-mobile-control'));
  if (resolved.error) throw Error((resolved.error && resolved.error.detail) || '网关配置不可用');
  return resolved;
}
let gatewaySessionGeneration = '';
let gatewaySessionFingerprint = '';
// Opaque per-credential gateway session generation handed to the renderer
// with each WS ticket: the renderer scopes its replay cursor by it, so a
// token rotation at the same port (the config above is re-read from disk
// on every ticket, so credentials really can change under the same
// origin) clears the old cursor instead of replaying across credentials.
// The fingerprint stays in the main process; only the random generation
// id crosses IPC, and it carries no token material.
function gatewaySessionFor(config, gatewayPort) {
  const fingerprint = crypto.createHash('sha256').update(`${gatewayPort}\0${config?.token || ''}\0${Boolean(config?.https?.enabled)}`).digest('hex');
  if (fingerprint !== gatewaySessionFingerprint) {
    gatewaySessionFingerprint = fingerprint;
    gatewaySessionGeneration = crypto.randomUUID();
  }
  return gatewaySessionGeneration;
}
const STATISTICS_BASE = '/api/mobile-management/statistics/';
function gatewayRequest(method, requestPath, body, {headers = {}, attachment = false} = {}) {
  return new Promise((resolve, reject) => {
    let config, gatewayPort;
    try { ({config, port: gatewayPort} = gatewayConfigOrThrow()); } catch (error) { reject(error); return; }
    const secure = Boolean(config.https && config.https.enabled);
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const options = {host: '127.0.0.1', port: gatewayPort, path: requestPath, method,
      timeout: requestPath.startsWith('/api/approvals/') ? 65000 : requestPath === STATISTICS_BASE + 'quota/refresh' ? 33000 : 20000,
      headers: {
        Accept: attachment ? '*/*' : 'application/json',
        ...(config.token ? {Authorization: `Bearer ${config.token}`} : {}),
        ...(payload ? {'Content-Type': 'application/json', 'Content-Length': payload.length} : {}),
        ...headers,
      }};
    if (secure) {
      try { options.ca = fs.readFileSync(config.https.certPath); } catch { reject(Error('网关证书无法读取')); return; }
    }
    const request = (secure ? https : http).request(options, (response) => {
      const chunks = [];
      let bytes = 0;
      const ok = response.statusCode >= 200 && response.statusCode < 300;
      const limit = attachment && ok ? 100 * 1024 * 1024 : 8 * 1024 * 1024;
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > limit) request.destroy(Error('网关响应过大'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        if (bytes > limit) return;
        const result = Buffer.concat(chunks, bytes);
        if (attachment && ok) {
          resolve({data: result, mime: response.headers['content-type'] || 'application/octet-stream'});
          return;
        }
        let data = {};
        try { data = result.length ? JSON.parse(result.toString('utf8')) : {}; } catch {}
        if (ok) resolve(data);
        else reject(Error((data && data.error) || `HTTP ${response.statusCode}`));
      });
    });
    request.on('timeout', () => request.destroy(Error('网关请求超时')));
    request.on('error', reject);
    request.end(payload);
  });
}
let dshServer;
let dshStarting;
function isDshPage(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.href === dshServer?.url;
  } catch { return false; }
}
function isMainFrame(event) {
  return event.sender === window?.webContents &&
    Boolean(event.senderFrame && event.senderFrame === event.sender.mainFrame);
}
function isChatSender(event) {
  return isMainFrame(event) && isDshPage(event.senderFrame.url);
}
function isLoadingSender(event) {
  if (!isMainFrame(event)) return false;
  try { return path.relative(loadingFile(), fileURLToPath(event.senderFrame.url)) === ''; }
  catch { return false; }
}
async function readWorkspacePreview(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.length > 1024) return {ok: false};
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/([a-zA-Z]:)/, '$1');
  const projectsData = await gatewayRequest('GET', '/api/projects').catch(() => ({}));
  const projects = Array.isArray(projectsData?.projects) ? projectsData.projects : [];
  let best = null;
  for (const project of projects) {
    if (!project?.path || !project?.id) continue;
    const base = String(project.path).replace(/\\/g, '/').replace(/\/$/, '');
    if (normalized.toLowerCase().startsWith(base.toLowerCase() + '/') && (!best || base.length > best.base.length)) best = {id: String(project.id), base};
  }
  if (!best) return {ok: false};
  const rel = normalized.slice(best.base.length + 1);
  if (!rel || rel.split('/').includes('..')) return {ok: false};
  const grant = await gatewayRequest('POST', '/api/preview/file', {projectId: best.id, path: rel}).catch(() => null);
  if (!grant?.url || !String(grant.url).startsWith('/preview/file/')) return {ok: false};
  const {config, port: gatewayPort} = gatewayConfigOrThrow();
  const url = `${config.https?.enabled ? 'https' : 'http'}://127.0.0.1:${gatewayPort}${grant.url}`;
  const name = rel.split('/').pop() || rel;
  const kind = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(rel) ? 'image'
    : /\.pdf$/i.test(rel) ? 'pdf'
    : /\.(html?|svg)$/i.test(rel) ? 'web'
    : /\.(docx|xlsx|pptx)$/i.test(rel) ? 'office'
    : /\.(zip|gz|7z|exe|dll|jar|woff2?|ttf|mp[34]|mov|sqlite|db)$/i.test(rel) ? 'binary'
    : 'text';
  if (kind === 'image' || kind === 'pdf' || kind === 'binary' || kind === 'office') {
    const file = await gatewayRequest('GET', grant.url, undefined, {attachment: true}).catch(() => null);
    return file ? {ok: true, kind, name, data: file.data} : {ok: false};
  }
  if (kind !== 'text') return {ok: true, kind, name, url};
  // Text/Markdown preview reads through the gateway project-file API
  // (server-side project containment + size cap), never a local fs path.
  // The preview route serves these as octet-stream, so the renderer
  // shows the returned text in its in-app dialog instead of navigating.
  const fileData = await gatewayRequest('GET', `/api/projects/${encodeURIComponent(best.id)}/file?path=${encodeURIComponent(rel)}`).catch(() => null);
  if (!fileData || typeof fileData.content !== 'string' || fileData.content.length > 1024 * 1024) return {ok: true, kind: 'binary', name, url};
  return {ok: true, kind, name, url, content: fileData.content};
}

// Local Office preview conversion (DSH officeKit/render): hidden-window
// print of the locally converted HTML; see office-pdf.cjs. Source bytes
// arrive already project-authorized through readWorkspacePreview above.
const convertOfficePreview = createOfficePdfConverter(BrowserWindow, session);

const dshImageKey = crypto.randomBytes(32).toString('hex');
async function loadDshPage() {
  if (!dshStarting) {
    dshStarting = import('./dsh-app/preview-server.mjs').then(({startPreviewServer, parseDisabledPluginNames}) => {
      const root = path.join(__dirname, 'dsh-app');
      // Native DSH plugins the user installed into the desktop profile
      // (`dsh plugin add` lands in ~/.dsh/profiles/desktop/node_modules,
      // the same explicit install dir the upstream host loads from; a
      // missing profile scans as empty). Profile-patch entries marked
      // `disabled: true` stay out, exactly as the upstream composition
      // leaves their client halves uncreated.
      const nativeProfileDir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', 'desktop');
      let upstreamDisabledNames = [];
      try {
        if (typeof parseDisabledPluginNames === 'function') {
          upstreamDisabledNames = parseDisabledPluginNames(fs.readFileSync(path.join(nativeProfileDir, 'cordis.patch.yml'), 'utf8'));
        }
      } catch { upstreamDisabledNames = []; }
      // User plugin toggles persisted by the settings IPC (dsh-settings:*
      // below): merged into the startup disabled set so a plugin the user
      // turned off stays off across restarts. Upstream patch disables are
      // passed separately as the preserved base set — refresh() toggles
      // can re-enable user-disabled external plugins but never those.
      let userDisabledPlugins = [];
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'dsh-settings.json'), 'utf8'));
        if (Array.isArray(doc?.disabledPlugins)) {
          userDisabledPlugins = doc.disabledPlugins.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 214);
        }
      } catch { userDisabledPlugins = []; }
      const disabledNames = [...new Set([...upstreamDisabledNames, ...userDisabledPlugins])];
      // Native plugin server halves: the preview server forwards only
      // allowlisted routes of enabled native plugins to the already-running
      // native host webServer. Discovery reuses the bridge endpoint files
      // (newest live host first) and never spawns a Host — opening the
      // shell must not start chats or remote sessions; with no host live
      // the proxy answers an explicit 503. No credential is injected: the
      // bridge token stays scoped to /cmc/dsh in the native host client.
      const pluginProxyCache = { at: 0, targets: [] };
      const resolveNativePluginTargets = async () => {
        if (Date.now() - pluginProxyCache.at < 3000) return pluginProxyCache.targets;
        let targets = [];
        try {
          const mod = await import('./dsh-app/native-host.mjs');
          if (typeof mod.resolveNativePluginProxyTargets === 'function') targets = await mod.resolveNativePluginProxyTargets();
        } catch { targets = []; }
        pluginProxyCache.at = Date.now();
        pluginProxyCache.targets = targets;
        return targets;
      };
      return startPreviewServer({
        distDir: path.join(root, 'dist'),
        roots: [path.join(root, 'plugins-lib')],
        // Community CMC plugins (stage 4): own plugins-cmc dir plus the
        // per-user external dir. Missing dirs scan as empty; plugins with
        // unsatisfiable externals are pruned with warnings, never fatal.
        pluginRoots: [
          path.join(root, 'plugins-cmc'),
          path.join(app.getPath('userData'), 'dsh-plugins'),
          path.join(nativeProfileDir, 'node_modules'),
        ],
        disabledNames,
        baseDisabledNames: upstreamDisabledNames,
        nativePluginProxy: { resolveTargets: resolveNativePluginTargets },
        workspaceImage: { key: dshImageKey, read: readWorkspacePreview },
        transportPath: path.join(root, 'gateway-transport.js'),
      });
    }).then((server) => {
      dshServer = server;
      // Chat Markdown loads /api/file through Chromium, outside the RPC bridge.
      // Authenticate requests from this DSH window only, not other loopback clients.
      window.webContents.session.webRequest.onBeforeSendHeaders({urls: ['http://127.0.0.1/api/file*']}, (details, done) => {
        const url = new URL(details.url);
        if (url.origin + '/' === server.url && url.pathname === '/api/file'
            && window && !window.isDestroyed() && details.webContentsId === window.webContents.id
            && isDshPage(window.webContents.getURL()) && details.frame === window.webContents.mainFrame) {
          details.requestHeaders['X-Cmc-Image-Key'] = dshImageKey;
        }
        done({requestHeaders: details.requestHeaders});
      });
      return server;
    });
  }
  try { await dshStarting; }
  catch (error) { dshStarting = undefined; throw error; }
  if (window && !window.isDestroyed()) await window.loadURL(dshServer.url);
}

// --- Native DSH passthrough ----------------------------------------------
// Selecting DeepSeek Harness in the top-left switcher enters this mode:
// the main process connects to the already-running native DSH Host via its
// bridge plugin (same endpoint/token/session identity as the gateway
// bridge) and forwards normalized list/page/follow frames to the renderer.
// Other harnesses keep the gateway transport untouched. Leaving the scope
// (or reloading the DSH page) exits here first, detaching every followed
// session so native frames can never leak into another harness's scope.
let nativeDshHost = null;
let nativeDshLoadError = null;
function forwardNativeEvent(payload) {
  if (!window || window.isDestroyed() || !isDshPage(window.webContents.getURL())) return;
  window.webContents.send('dsh-native:event', payload);
}
async function getNativeDshHost() {
  if (nativeDshHost) return nativeDshHost;
  if (nativeDshLoadError) throw nativeDshLoadError;
  try {
    const mod = await import('./dsh-app/native-host.mjs');
    nativeDshHost = new mod.NativeDshHost({
      // Bundled Node first (packaged layout), then the DSH shim's own Node;
      // stateDir keeps the generated patch/log beside the shell state.
      runtimeNode: path.join(installRoot, 'runtime', 'node.exe'),
      stateDir: app.getPath('userData'),
      onFrame: (frame) => forwardNativeEvent({type: 'frame', ...frame}),
      onSessions: (value) => forwardNativeEvent({type: 'sessions', ...value}),
      onInteraction: (event) => forwardNativeEvent({type: 'interaction', event}),
      log: (message) => log('native-dsh: ' + message),
    });
  } catch (error) {
    nativeDshLoadError = error;
    throw error;
  }
  return nativeDshHost;
}
const nativeEnvelope = async (work) => {
  try { return {ok: true, value: await work()}; }
  catch (error) { return {ok: false, code: (error && error.code) || 'native-dsh/unavailable', message: (error && error.message) || String(error)}; }
};
async function nativeExitQuietly() {
  if (nativeDshHost) await nativeDshHost.exit().catch(() => {});
}

// --- Local Codex sidecar ---------------------------------------------------
// Selecting Codex in the top-left switcher may enter this mode: the main
// process spawns the bundled Node running desktopLocalTransport.js as a
// stdio sidecar (never the Electron execPath — AgentHostClient derives the
// codexHost child from it). The sidecar token lives only in the child env
// and the hello frame. Exiting only kills the sidecar; the shared Codex
// execution host and the gateway keep running.
let localCodexHost = null;
let localCodexLoadError = null;
function forwardLocalCodexEvent(payload) {
  if (!window || window.isDestroyed() || !isDshPage(window.webContents.getURL())) return;
  window.webContents.send('dsh-local-codex:event', payload);
}
async function getLocalCodexHost() {
  if (localCodexHost) return localCodexHost;
  if (localCodexLoadError) throw localCodexLoadError;
  try {
    const mod = await import('./dsh-app/local-codex-host.mjs');
    // A concurrent first caller may have created the singleton while
    // this import was in flight; never construct a second sidecar host.
    if (localCodexHost) return localCodexHost;
    const info = installation();
    const dataDirectory = info.dataDirectory || process.env.CODEX_MOBILE_CONTROL_HOME || (app.isPackaged ? null : path.join(os.homedir(), '.codex-mobile-control'));
    const resolved = mod.resolveLocalCodexSidecarPaths({installRoot});
    localCodexHost = new mod.LocalCodexHost({
      nodePath: resolved.nodePath,
      scriptPath: resolved.scriptPath,
      env: {
        CODEX_HOME: info.codexHome || codexHome(),
        ...(dataDirectory ? {CODEX_MOBILE_CONTROL_HOME: dataDirectory} : {}),
      },
      onEvent: (payload) => forwardLocalCodexEvent(payload),
      onExit: ({generation, message} = {}) => forwardLocalCodexEvent({type: 'exit', generation, message: message || '本机 Codex 边车已退出'}),
      log: (message) => log('local-codex: ' + message),
    });
  } catch (error) {
    localCodexLoadError = error;
    throw error;
  }
  return localCodexHost;
}
async function localCodexExitQuietly() {
  if (localCodexHost) await localCodexHost.exit().catch(() => {});
}

// --- Local AgentHost sidecar ----------------------------------------------
// Selecting Claude/Grok/Hermes/Pi/CommandCode/a custom ACP harness in the
// top-left switcher may enter this mode: the main process spawns the
// bundled Node running desktopLocalAgentTransport.js as a stdio sidecar,
// one LocalAgentHost per harness. Scope is provider-aware: zcode/opencode
// pass 'auto' so the sidecar follows the gateway outdated rule per
// operation (primary host current -> primary scope ''; primary outdated
// -> that harness's already-shared scoped host, never a new duplicate
// host), while every other harness (antigravity CLI included) stays on
// the shared primary scope '' — there is still exactly one session
// executor per scope. 'agy-desktop' is deliberately absent: Antigravity
// desktop-mirror sessions stay on the gateway native channel and are
// never mapped onto the antigravity CLI sidecar. The sidecar token lives
// only in the child env and the hello frame. Exiting one harness only
// closes that harness's sidecar; the shared AgentHost and the gateway
// keep running.
const LOCAL_AGENT_HARNESSES = new Set(['claude', 'antigravity', 'grok', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp']);
const localAgentHosts = new Map();
const localAgentHostPending = new Map();
let localAgentLoadError = null;
function forwardLocalAgentEvent(harness, payload) {
  if (!window || window.isDestroyed() || !isDshPage(window.webContents.getURL())) return;
  window.webContents.send('dsh-local-agent:event', {harness, ...payload});
}
async function getLocalAgentHost(harness) {
  if (!LOCAL_AGENT_HARNESSES.has(harness)) {
    throw Object.assign(Error(`本机助手不支持的助手：${String(harness || '')}`), {code: 'agent-local/unsupported-agent'});
  }
  const existing = localAgentHosts.get(harness);
  if (existing) return existing;
  if (localAgentLoadError) throw localAgentLoadError;
  const pending = localAgentHostPending.get(harness);
  if (pending) return pending;
  const promise = (async () => {
    try {
      const mod = await import('./dsh-app/local-agent-host.mjs');
      const info = installation();
      const dataDirectory = info.dataDirectory || process.env.CODEX_MOBILE_CONTROL_HOME || (app.isPackaged ? null : path.join(os.homedir(), '.codex-mobile-control'));
      const resolved = mod.resolveLocalAgentSidecarPaths({installRoot});
      const host = new mod.LocalAgentHost({
        nodePath: resolved.nodePath,
        scriptPath: resolved.scriptPath,
        scope: harness === 'zcode' || harness === 'opencode' ? 'auto' : '',
        agents: [harness],
        env: {
          CODEX_HOME: info.codexHome || codexHome(),
          ...(dataDirectory ? {CODEX_MOBILE_CONTROL_HOME: dataDirectory} : {}),
        },
        onEvent: (payload) => forwardLocalAgentEvent(harness, payload),
        onExit: ({generation, message} = {}) => forwardLocalAgentEvent(harness, {type: 'exit', generation, message: message || '本机助手边车已退出'}),
        log: (message) => log('local-agent[' + harness + ']: ' + message),
      });
      localAgentHosts.set(harness, host);
      return host;
    } catch (error) {
      localAgentLoadError = error;
      throw error;
    }
  })();
  localAgentHostPending.set(harness, promise);
  try { return await promise; }
  finally { localAgentHostPending.delete(harness); }
}
async function localAgentExitQuietly(harness) {
  if (harness) {
    const host = localAgentHosts.get(harness);
    if (host) await host.exit().catch(() => {});
    return;
  }
  await Promise.allSettled([...localAgentHosts.values()].map((host) => host.exit().catch(() => {})));
}

// --- Management panels ----------------------------------------------------
// Stage 2: the embedded local-console overlay view is gone.
// Management entries are @cmc/* sidebar plugins inside the DSH page
// (overview/usage/model-accounts/assistant/workflow-studio); the main
// process only relays the open request as a cmc:open-panel event, so
// killing the gateway or the local console can never take the chat down
// with it. Kinds are allowlisted: manage/quota/workflows/models/assistant
// open the matching plugin panel; settings alone returns to DSH's own
// native settings popover. No gateway token reaches any renderer: the
// plugins use the same chat:api bridge with exact allowlists below.
const MANAGEMENT_PANEL_KINDS = new Set(['manage', 'quota', 'workflows', 'models', 'assistant']);

async function dispatchToDshRenderer(name, detail) {
  if (!window || window.isDestroyed() || !isDshPage(window.webContents.getURL())) return false;
  await window.webContents.executeJavaScript(
    `window.dispatchEvent(new CustomEvent(${JSON.stringify(name)}, {detail: ${JSON.stringify(detail)}}))`,
  ).catch(() => {});
  return true;
}

async function openManagement(kind) {
  if (kind === 'settings') {
    await dispatchToDshRenderer('cmc:open-settings', {page: null});
    return {ok: true, kind, mode: 'native'};
  }
  if (!MANAGEMENT_PANEL_KINDS.has(kind)) return {ok: false, kind: typeof kind === 'string' ? kind : null, mode: null};
  const delivered = await dispatchToDshRenderer('cmc:open-panel', {kind});
  return {ok: delivered, kind, mode: 'panel'};
}

let window = null;
let ready = false;
let booting = false;

function loadingFile() { return path.join(__dirname, 'assets', 'loading.html'); }
function showLoading(message) {
  if (!window || window.isDestroyed()) return;
  const current = window.webContents.getURL();
  if (current.startsWith('file:')) {
    window.webContents.executeJavaScript(`window.codexShellSetStatus && window.codexShellSetStatus(${JSON.stringify(message)})`).catch(() => {});
  } else {
    window.loadFile(loadingFile(), {query: {message}}).catch(() => {});
  }
}
function setStatus(message) { showLoading(message); }
async function showError(message) {
  log('error: ' + message);
  if (!window || window.isDestroyed()) return;
  // The error page states which component failed, so attach a live probe
  // rather than only the high-level message.
  const health = await inspectServicesHealth().catch(() => null);
  await window.loadFile(loadingFile(), {query: {error: message}}).catch(() => {});
  if (health) await pushHealth(health);
}

/** Deliver the latest health snapshot to the loading page and the console. */
async function pushHealth(health) {
  if (!window || window.isDestroyed()) return;
  window.__lastHealth = health;
  await window.webContents.executeJavaScript(
    `window.codexShellSetHealth && window.codexShellSetHealth(${JSON.stringify(health)})`,
  ).catch(() => {});
}

function windowStateFile() { return path.join(app.getPath('userData'), 'window.json'); }
function savedBounds() {
  try {
    const value = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    const bounds = {width: Number(value.width), height: Number(value.height), x: value.x, y: value.y};
    if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return null;
    bounds.width = Math.max(900, Math.min(4096, bounds.width));
    bounds.height = Math.max(620, Math.min(2400, bounds.height));
    if (Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
      const visible = screen.getAllDisplays().some((display) => {
        const area = display.workArea;
        return bounds.x < area.x + area.width && bounds.x + 80 > area.x && bounds.y < area.y + area.height && bounds.y + 40 > area.y;
      });
      if (!visible) { delete bounds.x; delete bounds.y; }
    }
    return bounds;
  } catch { return null; }
}
function saveBounds() {
  if (!window || window.isDestroyed()) return;
  const value = {...window.getNormalBounds(), maximized: window.isMaximized()};
  try { fs.writeFileSync(windowStateFile(), JSON.stringify(value)); } catch (error) { log('save window: ' + error.message); }
}

function openManager() {
  const manager = path.join(installRoot, 'CodexControl.exe');
  if (!fs.existsSync(manager)) { dialog.showMessageBox(window, {type: 'error', message: '找不到 CodexControl.exe，请重新安装。'}); return; }
  spawn(manager, [], {cwd: installRoot, detached: true, stdio: 'ignore'}).unref();
}

function chromeExecutable() {
  return [
    path.join(process.env.ProgramFiles || 'C:/Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find((file) => file && fs.existsSync(file));
}

async function gatewayBrowserInfo() {
  const node = path.join(installRoot, 'runtime', 'node.exe');
  const script = path.join(installRoot, 'installer', 'instance.mjs');
  if (!fs.existsSync(node) || !fs.existsSync(script)) return null;
  return new Promise((resolve) => {
    const child = spawn(node, [script, 'browser'], {cwd: installRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', () => resolve(null));
    child.on('exit', () => {
      try {
        const start = stdout.indexOf('{');
        resolve(start >= 0 ? JSON.parse(stdout.slice(start)) : null);
      } catch { resolve(null); }
    });
  });
}

async function openGatewayConsole() {
  const info = await gatewayBrowserInfo();
  if (!info || !info.url) { shell.openExternal(consoleUrl); return; }
  const chrome = chromeExecutable();
  if (!chrome) { shell.openExternal(info.url); return; }
  const args = ['--no-first-run', '--no-default-browser-check'];
  if (info.profile) args.push('--user-data-dir=' + info.profile);
  if (info.spki) args.push('--ignore-certificate-errors-spki-list=' + info.spki);
  args.push(info.url);
  spawn(chrome, args, {detached: true, stdio: 'ignore'}).unref();
}

const DEFAULT_GATEWAY_PORT = 38457;
function currentGatewayPort() {
  try { return gatewayConfigOrThrow().port; } catch { return DEFAULT_GATEWAY_PORT; }
}
function openExternal(raw) {
  let url;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]') {
    // The gateway console is HTTPS with a self-signed certificate; the default
    // browser would only show a certificate error unless it gets the same
    // profile/SPKI arguments the manager already uses. Route by the
    // configured gateway port (38457 only when no config resolves), so a
    // gateway moved off the default port still opens through that path
    // instead of the default browser's certificate error.
    const gatewayPort = currentGatewayPort();
    const urlPort = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
    if (urlPort === gatewayPort || url.pathname.startsWith('/console') || url.pathname.startsWith('/manage')) {
      void openGatewayConsole();
      return;
    }
  }
  shell.openExternal(raw).catch(() => {});
}

/**
 * Stop then start every background service. Stop-Services refuses while a task
 * is running; only then does the shell ask whether to force it, so the normal
 * path never interrupts work silently.
 */
async function restartServices({confirm = true, whenReady = null} = {}) {
  if (confirm) {
    const {response} = await dialog.showMessageBox(window, {
      type: 'warning',
      buttons: ['取消', '重启'],
      defaultId: 0,
      cancelId: 0,
      title: '重启后台服务',
      message: '重启会短暂断开手机连接和 25819 模型中转。',
      detail: '有正在执行的任务时，后台会拒绝停止。',
    });
    if (response !== 1) return false;
  }
  if (ensureServicesPromise) { try { await ensureServicesPromise; } catch { /* restart proceeds below regardless */ } }
  const restoreDsh = window && isDshPage(window.webContents.getURL());
  showLoading('正在重启后台服务…');
  try {
    let stop = await runPowerShell(path.join(installRoot, 'installer', 'Stop-Services.ps1'));
    if (stop.code !== 0) {
      const reason = (stop.stderr || stop.stdout || '后台拒绝停止').trim();
      // The stop guard exists to protect active turns. Offer the forced path
      // explicitly instead of leaving the user with a dead console.
      const {response} = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['取消', '强制重启'],
        defaultId: 0,
        cancelId: 0,
        title: '后台仍有活动任务',
        message: '后台拒绝停止，因为仍有任务在运行。',
        detail: `${reason}\n\n强制重启会中断这些任务。`,
      });
      if (response !== 1) { showError(reason); return false; }
      stop = await runPowerShell(path.join(installRoot, 'installer', 'Stop-Services.ps1'), ['-Force']);
      if (stop.code !== 0) throw Error((stop.stderr || stop.stdout || '后台拒绝停止').trim());
    }
    const start = await runPowerShell(path.join(installRoot, 'installer', 'Start-Services.ps1'));
    if (start.code !== 0) throw Error((start.stderr || start.stdout || '后台启动失败').trim());
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if ((await probeHealth(port, 'local-console')).state === 'healthy') {
        if (whenReady) whenReady();
        else if (restoreDsh) await loadDshPage();
        else { await window.loadURL(consoleUrl); }
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw Error('重启后等待服务超时');
  } catch (error) {
    showError(error.message);
    return false;
  }
}

async function openBackgroundLogs() {
  const [primary] = backgroundLogDirectories();
  const target = fs.existsSync(primary) ? primary : app.getPath('userData');
  const error = await shell.openPath(target);
  if (error) shell.openPath(app.getPath('userData'));
}

// Single-row desktop titlebar (Windows): the OS keeps min/max/close via
// titleBarOverlay on the right; the remaining row is renderer-drawn
// (assets/titlebar.css/js, injected only into the DSH page) with the
// original menu submenus popped up from buttons on the left. A browser
// page never gets the overlay or the injected bar. Closing the window
// keeps the existing behavior: the shell quits, background services
// keep running (they are started/stopped by their own scripts).
const TITLEBAR_HEIGHT = 32;
const TITLEBAR_OVERLAY_COLORS = {
  light: {color: '#f2f4f1', symbolColor: '#24282c'},
  dark: {color: '#222328', symbolColor: '#eceef1'},
};
let titlebarRendererDark = null;
function isDesktopTitlebar() { return process.platform === 'win32'; }
function applyTitleBarOverlay(dark, background) {
  if (!isDesktopTitlebar() || !window || window.isDestroyed()) return;
  const palette = TITLEBAR_OVERLAY_COLORS[dark ? 'dark' : 'light'];
  try {
    window.setTitleBarOverlay({
      color: background || palette.color,
      symbolColor: palette.symbolColor,
      height: TITLEBAR_HEIGHT,
    });
  } catch {}
}
function windowStatePayload() {
  const dark = titlebarRendererDark ?? nativeTheme.shouldUseDarkColors;
  if (!window || window.isDestroyed()) return {maximized: false, active: false, dark, titleBarHeight: TITLEBAR_HEIGHT};
  return {maximized: window.isMaximized(), active: window.isFocused(), dark, titleBarHeight: TITLEBAR_HEIGHT};
}
function pushWindowState() {
  if (!window || window.isDestroyed()) return;
  try { window.webContents.send('window:state', windowStatePayload()); } catch {}
}
function readShellAsset(name) {
  try { return fs.readFileSync(path.join(__dirname, 'assets', name), 'utf8'); }
  catch { return ''; }
}
function injectDesktopTitlebar() {
  if (!isDesktopTitlebar() || !window || window.isDestroyed()) return;
  titlebarRendererDark = null;
  applyTitleBarOverlay(nativeTheme.shouldUseDarkColors);
  const css = readShellAsset('titlebar.css');
  const script = readShellAsset('titlebar.js');
  const webContents = window.webContents;
  void (async () => {
    if (css && typeof webContents.insertCSS === 'function') {
      try { await webContents.insertCSS(css); } catch {}
    }
    if (css) {
      await webContents.executeJavaScript(
        `(() => { if (!document.getElementById('cmc-titlebar-css')) { const s = document.createElement('style'); s.id = 'cmc-titlebar-css'; s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s); } })()`,
      ).catch(() => {});
    }
    if (script) await webContents.executeJavaScript(script).catch(() => {});
    pushWindowState();
  })();
}
function popupWindowMenu(request) {
  if (!window || window.isDestroyed() || !request || typeof request !== 'object') return;
  const entry = menuTemplate().find((item) => item.id === request.id);
  if (!entry || !Array.isArray(entry.submenu)) return;
  const {width, height} = window.getContentBounds();
  const clamp = (value, max) => (Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0);
  const x = Math.round(clamp(Number(request.x), width));
  const y = Math.round(clamp(Number(request.y), height));
  Menu.buildFromTemplate(entry.submenu).popup({window, x, y});
}

function menuTemplate() {
  return [
    {id: 'console', label: '控制台', submenu: [
      {label: '刷新', accelerator: 'F5', click: () => window && window.reload()},
      {label: '工作区与会话', click: () => { void bootstrap(); }},
      {label: '管理后台', click: () => { void openManagement('manage'); }},
      {label: '额度', click: () => { void openManagement('quota'); }},
      {label: '工作流', click: () => { void openManagement('workflows'); }},
      {label: '模型配置', click: () => { void openManagement('models'); }},
      {label: '在浏览器打开管理后台', click: () => shell.openExternal(consoleUrl)},
      {type: 'separator'},
      {label: '退出', role: 'quit'},
    ]},
    {id: 'services', label: '服务', submenu: [
      {label: '服务状态…', click: () => { void showHealthReport(); }},
      {type: 'separator'},
      {label: '重启后台服务', click: () => { void restartServices(); }},
      {label: '打开后台日志', click: () => { void openBackgroundLogs(); }},
      {label: '打开壳日志', click: () => shell.openPath(app.getPath('userData'))},
    ]},
    {id: 'phone', label: '手机', submenu: [
      {label: '手机绑定', click: openManager},
      {label: '打开聊天后台', click: () => { void openGatewayConsole(); }},
    ]},
    {id: 'view', label: '视图', submenu: [
      {role: 'reload'}, {role: 'toggleDevTools'}, {type: 'separator'},
      {role: 'resetZoom'}, {role: 'zoomIn'}, {role: 'zoomOut'}, {type: 'separator'},
      {role: 'togglefullscreen'},
    ]},
  ];
}

function buildMenu() {
  return Menu.buildFromTemplate(menuTemplate());
}

const healthLabels = {guard: '守护进程', console: '网页服务', relay: '模型中转', gateway: '网关', publicEntry: '公网入口'};
const healthStates = {healthy: '正常', stopped: '未运行', timeout: '无响应', unhealthy: '响应异常', error: '异常', 'wrong-service': '端口被占用', stale: '已残留', missing: '缺少文件', disabled: '未启用'};
function healthLines(health) {
  return Object.entries(health.services).map(([key, value]) => {
    const label = healthLabels[key] || key;
    const state = healthStates[value.state] || value.state;
    const detail = value.detail ? `（${value.detail}）` : '';
    return `${value.state === 'healthy' || value.state === 'disabled' ? '✓' : '✗'} ${label}：${state}${detail}`;
  }).join('\n');
}
async function showHealthReport() {
  const health = await inspectServicesHealth().catch((error) => ({ok: false, services: {}, error: error.message}));
  if (!health.services || !Object.keys(health.services).length) {
    dialog.showMessageBox(window, {type: 'error', title: '服务状态', message: '无法读取服务状态', detail: health.error || ''});
    return;
  }
  await pushHealth(health);
  dialog.showMessageBox(window, {
    type: health.ok ? 'info' : 'warning',
    title: '服务状态',
    message: health.ok ? '后台服务全部正常' : '部分后台服务异常',
    detail: `${healthLines(health)}\n\n探测时间：${new Date(health.checkedAt).toLocaleString('zh-CN', {hour12: false})}`,
    buttons: health.ok ? ['关闭'] : ['关闭', '重启后台服务'],
    defaultId: 0,
    cancelId: 0,
  }).then(({response}) => { if (response === 1) void restartServices(); });
}

async function createWindow() {
  const bounds = savedBounds() || {width: 1440, height: 900};
  const initialDark = nativeTheme.shouldUseDarkColors;
  window = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: TITLEBAR_OVERLAY_COLORS[initialDark ? 'dark' : 'light'].color,
    // Windows only: hidden frame + native overlay buttons on the right.
    // Other platforms keep the platform default title bar.
    ...(isDesktopTitlebar() ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: {...TITLEBAR_OVERLAY_COLORS[initialDark ? 'dark' : 'light'], height: TITLEBAR_HEIGHT},
    } : {}),
    title: 'Codex Control · 本地控制台',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    // No permanent second menu row: the titlebar buttons are the primary
    // path, and Alt still reveals this same menu for keyboard users.
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  window.setMenu(buildMenu());
  window.on('maximize', pushWindowState);
  window.on('unmaximize', pushWindowState);
  window.on('focus', pushWindowState);
  window.on('blur', pushWindowState);
  window.once('ready-to-show', () => window.show());

  window.webContents.setWindowOpenHandler(({url}) => {
    if (isConsoleUrl(url)) return {action: 'allow'};
    openExternal(url);
    return {action: 'deny'};
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (isConsoleUrl(url) || isDshPage(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  // A fresh renderer document must not inherit the previous page's
  // native follows, so detach at main-frame commit (did-navigate),
  // before the new page's scripts can start a sidecar hello. Doing this
  // in did-finish-load was too late: the new page could already be
  // mid-hello on the sidecar being exited. did-navigate only fires for
  // main-frame, cross-document navigations — never subframes or
  // in-page/hash changes — so those stay untouched.
  window.webContents.on('did-navigate', () => {
    void nativeExitQuietly();
    void localCodexExitQuietly();
    void localAgentExitQuietly();
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  // Electron shows no default context menu in this shell, so build one
  // here for every target. Editable targets keep the native edit menu.
  // Link/image/selection targets get their native actions; opening a
  // link or image goes through openExternal(), which only allows
  // http(s) (with the localhost gateway routed to the browser profile).
  // Renderer custom menus keep working: a renderer contextmenu handler
  // that calls preventDefault() suppresses this event in Chromium, and
  // the no-selection probe below also bails out when a [role="menu"]
  // overlay is already open at the pointer.
  window.webContents.on('context-menu', (_event, params) => {
    const flags = params.editFlags || {};
    const pointX = Math.round(Number(params.x) || 0);
    const pointY = Math.round(Number(params.y) || 0);
    const hasSelection = Boolean(params.selectionText && params.selectionText.trim());
    const isImage = params.mediaType === 'image' || Boolean(params.hasImageContents);
    const writeText = (text) => {
      if (!text) return;
      try {
        const result = clipboard.writeText(text);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
    };
    const copyImage = () => window.webContents.copyImageAt(pointX, pointY);
    const popupOptions = {window};
    if (Number.isFinite(params.x)) popupOptions.x = params.x;
    if (Number.isFinite(params.y)) popupOptions.y = params.y;
    const popup = (template) => {
      if (template.length) Menu.buildFromTemplate(template).popup(popupOptions);
    };

    if (!params.isEditable && !hasSelection && !params.linkURL && !isImage) {
      // No selection to copy: probe the block under the pointer so a
      // whole code block / paragraph can be copied in one click. The
      // probe runs in the invoking frame via WebFrameMain (main-side
      // only, no new IPC surface) and times out to a plain menu.
      void (async () => {
        let probed = null;
        const frame = params.frame || window.webContents.mainFrame;
        if (frame && typeof frame.executeJavaScript === 'function') {
          const probe = frame.executeJavaScript(
            `(() => {
              const stacked = document.elementsFromPoint(${pointX}, ${pointY});
              if (stacked.some((el) => el.closest && el.closest('[role="menu"]'))) return {customMenu: true};
              const el = stacked[0];
              if (!el || !el.closest) return null;
              const pre = el.closest('pre');
              const code = el.closest('code');
              let block = pre || code || el.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, figcaption, summary, dt, dd');
              if (!block) {
                const leaf = el.closest('div, section, article');
                if (leaf && !leaf.querySelector('p, li, pre, div, section, article, table, ul, ol, h1, h2, h3, h4, h5, h6, blockquote')) block = leaf;
              }
              if (!block) return null;
              const text = typeof block.innerText === 'string' ? block.innerText : '';
              if (!text.trim()) return null;
              return {code: Boolean(pre || code), text: text.replace(/\\n+$/, '')};
            })()`,
            false,
          ).catch(() => null);
          probed = await Promise.race([
            probe,
            new Promise((resolve) => setTimeout(() => resolve(null), 250)),
          ]);
        }
        if (probed && probed.customMenu) return;
        const template = [];
        if (probed && typeof probed.text === 'string' && probed.text) {
          template.push({label: probed.code ? '复制代码' : '复制文本', click: () => writeText(probed.text)});
        }
        template.push(
          {label: '全选', role: 'selectAll', enabled: flags.canSelectAll !== false},
          {label: '重新加载', role: 'reload'},
        );
        popup(template);
      })();
      return;
    }

    const sections = [];
    if (params.linkURL) {
      const linkUrl = params.linkURL;
      sections.push([
        {label: '在浏览器打开链接', click: () => openExternal(linkUrl)},
        {label: '复制链接地址', click: () => writeText(linkUrl)},
      ]);
    }
    if (isImage) {
      const imageItems = [{label: '复制图片', click: () => { void copyImage(); }}];
      if (params.srcURL) {
        const srcUrl = params.srcURL;
        imageItems.push(
          {label: '复制图片地址', click: () => writeText(srcUrl)},
          {label: '在浏览器打开图片', click: () => openExternal(srcUrl)},
        );
      }
      sections.push(imageItems);
    }
    if (params.isEditable) {
      sections.push([
        {label: '撤销', role: 'undo', enabled: Boolean(flags.canUndo)},
        {label: '重做', role: 'redo', enabled: Boolean(flags.canRedo)},
        {type: 'separator'},
        {label: '剪切', role: 'cut', enabled: Boolean(flags.canCut)},
        {label: '复制', role: 'copy', enabled: Boolean(flags.canCopy)},
        {label: '粘贴', role: 'paste', enabled: Boolean(flags.canPaste)},
        {label: '删除', role: 'delete', enabled: Boolean(flags.canDelete)},
        {type: 'separator'},
        {label: '全选', role: 'selectAll', enabled: Boolean(flags.canSelectAll)},
      ]);
    } else if (hasSelection) {
      sections.push([{label: '复制', role: 'copy', enabled: true}]);
    }
    if (!params.isEditable && hasSelection) {
      sections.push([
        {label: '全选', role: 'selectAll', enabled: flags.canSelectAll !== false},
        {label: '重新加载', role: 'reload'},
      ]);
    }
    const template = [];
    for (const section of sections) {
      if (!section.length) continue;
      if (template.length) template.push({type: 'separator'});
      template.push(...section);
    }
    popup(template);
  });
  window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    showError(`页面加载失败：${description || code}\n${url}`);
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    showError(`控制台页面异常退出：${details.reason}`);
  });

  window.on('minimize', () => healthWatch.pause('window'));
  window.on('restore', () => { void healthWatch.resume('window'); });
  window.on('hide', () => healthWatch.pause('window'));
  window.on('show', () => { void healthWatch.resume('window'); });
  window.on('close', saveBounds);
  window.on('closed', () => { window = null; stopHealthWatch(); });
  // A window that survives a background restart used to show a stale page until
  // the user reloaded and hit a white error. Poll the components lightly while
  // the window is visible and surface the failure in place.
  window.webContents.on('did-finish-load', () => {
    startHealthWatch();
    if (isDshPage(window.webContents.getURL())) {
      injectDesktopTitlebar();
    }
    if (!healthWatch.isPaused()) void refreshHealth();
  });

  await window.loadFile(loadingFile(), {query: {message: '正在检查本地服务…'}});
  await bootstrap();
}

let lastHealthBlocking = null;
async function refreshHealth() {
  const health = await inspectServicesHealth().catch(() => null);
  if (!health) return null;
  const blocking = health.blocking.join(',');
  if (blocking !== lastHealthBlocking) {
    if (blocking) log('health degraded: ' + blocking);
    else if (lastHealthBlocking) log('health recovered');
    lastHealthBlocking = blocking;
  }
  await pushHealth(health);
  return health;
}

// The watch owns the timer and single-flight probe. Window state is checked on
// every tick because Windows keeps IsWindowVisible true for minimized windows;
// lock/suspend events pause it explicitly, and recovery probes immediately.
const healthWatch = createHealthWatch({
  probe: refreshHealth,
  intervalMs: 20000,
  isAllowed: () => Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()),
  onError: (error) => log('health probe failed: ' + ((error && error.message) || error)),
});

function watchPowerState() {
  const {powerMonitor} = require('electron');
  powerMonitor.on('suspend', () => healthWatch.pause('suspended'));
  powerMonitor.on('resume', () => { void healthWatch.resume('suspended'); });
  powerMonitor.on('lock-screen', () => healthWatch.pause('locked'));
  powerMonitor.on('unlock-screen', () => { void healthWatch.resume('locked'); });
}

function startHealthWatch() { healthWatch.start(); }
function stopHealthWatch() { healthWatch.stop(); }

async function bootstrap() {
  if (booting) return;
  booting = true;
  ready = false;
  try {
    // DSH first: local Codex and native DSH need neither the gateway nor
    // the 25818 console. Background services start independently
    // (single-flight); their failure is a local health state surfaced via
    // refreshHealth/log, never an error page over the chat.
    void ensureServicesInBackground();
    await loadDshPage();
    ready = true;
    log('DSH workspace loaded');
  } catch (error) {
    showError(error.message);
  } finally {
    booting = false;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });

  app.whenReady().then(async () => {
    log('app ready');
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen'].includes(permission));
    });
    // The gateway WS runs over its self-signed HTTPS certificate. Trust that
    // exact certificate (from server.json) for the loopback gateway;
    // every other origin keeps Chromium's default verification.
    try {
      const resolved = resolveGatewayConfig(installRoot, app.isPackaged ? null : path.join(os.homedir(), '.codex-mobile-control'));
      if (!resolved.error && resolved.config.https && resolved.config.https.enabled && resolved.config.https.certPath) {
        const {X509Certificate} = require('node:crypto');
        const expected = new X509Certificate(fs.readFileSync(resolved.config.https.certPath)).fingerprint256.replace(/:/g, '').toLowerCase();
        session.defaultSession.setCertificateVerifyProc((request, callback) => {
          let matches = false;
          try {
            const isGateway = request.hostname === '127.0.0.1' || request.hostname === 'localhost';
            if (isGateway) {
              const presented = request.certificate && request.certificate.fingerprint ? request.certificate.fingerprint.replace(/:/g, '').toLowerCase() : '';
              matches = presented !== '' && presented === expected;
              if (!matches && request.certificate && request.certificate.data) {
                try { matches = new X509Certificate(request.certificate.data).fingerprint256.replace(/:/g, '').toLowerCase() === expected; } catch {}
              }
            }
          } catch {}
          callback(matches ? 0 : -3);
        });
      }
    } catch (error) { log('gateway cert verify setup failed: ' + error.message); }
    watchPowerState();
    nativeTheme.on('updated', () => {
      // The DSH page reports its own theme; the system theme only seeds
      // the overlay until (and unless) the renderer reports.
      if (titlebarRendererDark === null) applyTitleBarOverlay(nativeTheme.shouldUseDarkColors);
      pushWindowState();
    });
    await createWindow();
    log('window created');
  }).catch((error) => {
    log('fatal: ' + (error && error.stack || error));
    dialog.showMessageBox({type: 'error', title: 'Codex Control', message: error.message});
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { saveBounds(); stopHealthWatch(); void nativeExitQuietly(); void localCodexExitQuietly(); void localAgentExitQuietly(); dshServer?.server.close(); });

  const {ipcMain} = require('electron');
  require('./ipc/window.js').registerWindowIpc({
    ipcMain, app, isLoadingSender, isChatSender, bootstrap, restartServices, openBackgroundLogs,
    inspectServicesHealth, popupWindowMenu, getWindow: () => window, windowStatePayload,
    setOverlay(dark, background) {
      titlebarRendererDark = dark;
      applyTitleBarOverlay(dark, background);
    },
  });
  require('./ipc/settings.js').registerSettingsIpc({
    ipcMain, app, isChatSender, getServer: () => dshServer,
  });
  require('./ipc/chat.js').registerChatIpc({
    ipcMain, isChatSender, installKey, gatewayConfigOrThrow, gatewaySessionFor,
    gatewayRequest, readWorkspacePreview, openManagement, convertOfficePreview,
  });
  require('./ipc/sidecar.js').registerNativeIpc({
    ipcMain, isChatSender, nativeEnvelope, getNativeDshHost, nativeExitQuietly, currentHost: () => nativeDshHost,
  });
  require('./ipc/sidecar.js').registerSidecarIpc({
    ipcMain, isChatSender, nativeEnvelope, agents: LOCAL_AGENT_HARNESSES,
    codex: {getHost: getLocalCodexHost, exit: localCodexExitQuietly, label: '本机 Codex'},
    agent: {getHost: getLocalAgentHost, exit: localAgentExitQuietly, label: '本机助手'},
  });
}
