const fs0 = require('node:fs');
const os0 = require('node:os');
const path0 = require('node:path');
const debugFile = path0.join(os0.tmpdir(), 'cmc-console-shell-debug.log');
function debug(message) {
  try { fs0.appendFileSync(debugFile, `[${new Date().toISOString()}] ${message}\n`); } catch {}
}
process.on('uncaughtException', (error) => { debug('uncaught: ' + (error && error.stack || error)); process.exit(1); });
debug('main load start');
const {app, BrowserWindow, Menu, dialog, shell, session, screen} = require('electron');
debug('electron required');
const {spawn} = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// The shell is only a window around the existing local console. Keeping the
// install directory in the identity means a checkout and an installed copy can
// run side by side without fighting over Electron's single-instance lock.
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

function runNode(args, timeout = 20000) {
  const node = path.join(installRoot, 'runtime', 'node.exe');
  const executable = fs.existsSync(node) ? node : process.execPath;
  return new Promise((resolve) => {
    const child = spawn(executable, args, {cwd: installRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve({code: -1, stdout, stderr}); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({code: code ?? -1, stdout, stderr}); });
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

async function gatewayStatus() {
  const script = path.join(installRoot, 'installer', 'instance.mjs');
  if (!fs.existsSync(script)) return {state: 'missing', detail: '缺少 instance.mjs'};
  const result = await runNode([script, 'health']);
  if (result.code !== 0) return {state: 'stopped', detail: (result.stderr || '网关未响应').trim().slice(-200)};
  try {
    const value = JSON.parse(result.stdout.trim().split('\n').pop());
    return value.ok === true ? {state: 'healthy', detail: '', version: value.version ?? null} : {state: 'unhealthy', detail: '网关健康检查未通过'};
  } catch { return {state: 'unhealthy', detail: '网关健康检查响应无效'}; }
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
async function inspectServicesHealth() {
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
}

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

async function ensureServices() {
  if ((await probeHealth(port, 'local-console')).state === 'healthy') return;
  setStatus('正在启动本地服务…');
  await startServices();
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

function openExternal(raw) {
  let url;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1') {
    // The gateway console is HTTPS with a self-signed certificate; the default
    // browser would only show a certificate error unless it gets the same
    // profile/SPKI arguments the manager already uses.
    if (url.port === '38457' || url.pathname.startsWith('/console') || url.pathname.startsWith('/manage')) {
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
        if (whenReady) whenReady(); else window.loadURL(consoleUrl).catch((error) => showError(error.message));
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

function buildMenu() {
  return Menu.buildFromTemplate([
    {label: '控制台', submenu: [
      {label: '刷新', accelerator: 'F5', click: () => window && window.reload()},
      {label: '在浏览器打开', click: () => shell.openExternal(consoleUrl)},
      {type: 'separator'},
      {label: '退出', role: 'quit'},
    ]},
    {label: '服务', submenu: [
      {label: '服务状态…', click: () => { void showHealthReport(); }},
      {type: 'separator'},
      {label: '重启后台服务', click: () => { void restartServices(); }},
      {label: '打开后台日志', click: () => { void openBackgroundLogs(); }},
      {label: '打开壳日志', click: () => shell.openPath(app.getPath('userData'))},
    ]},
    {label: '手机', submenu: [
      {label: '手机绑定', click: openManager},
      {label: '打开聊天后台', click: () => { void openGatewayConsole(); }},
    ]},
    {label: '视图', submenu: [
      {role: 'reload'}, {role: 'toggleDevTools'}, {type: 'separator'},
      {role: 'resetZoom'}, {role: 'zoomIn'}, {role: 'zoomOut'}, {type: 'separator'},
      {role: 'togglefullscreen'},
    ]},
  ]);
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
  window = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: '#f7faf7',
    title: 'Codex Control · 本地控制台',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  window.setMenu(buildMenu());
  window.once('ready-to-show', () => window.show());

  window.webContents.setWindowOpenHandler(({url}) => {
    if (isConsoleUrl(url)) return {action: 'allow'};
    openExternal(url);
    return {action: 'deny'};
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (isConsoleUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    showError(`页面加载失败：${description || code}\n${url}`);
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    showError(`控制台页面异常退出：${details.reason}`);
  });

  window.on('close', saveBounds);
  window.on('closed', () => { window = null; stopHealthWatch(); });
  // A window that survives a background restart used to show a stale page until
  // the user reloaded and hit a white error. Poll the components lightly while
  // the window is visible and surface the failure in place.
  window.webContents.on('did-finish-load', () => { void refreshHealth(); startHealthWatch(); });

  await window.loadFile(loadingFile(), {query: {message: '正在检查本地服务…'}});
  await bootstrap();
}

let healthTimer = null;
async function refreshHealth() {
  const health = await inspectServicesHealth().catch(() => null);
  if (!health) return;
  if (!health.ok) log('health degraded: ' + health.blocking.join(','));
  await pushHealth(health);
}
function startHealthWatch() {
  stopHealthWatch();
  healthTimer = setInterval(() => {
    if (!window || window.isDestroyed() || !window.isVisible()) return;
    void refreshHealth();
  }, 20000);
  healthTimer.unref?.();
}
function stopHealthWatch() { if (healthTimer) { clearInterval(healthTimer); healthTimer = null; } }

async function bootstrap() {
  if (booting) return;
  booting = true;
  ready = false;
  try {
    await ensureServices();
    setStatus('正在加载控制台…');
    await window.loadURL(consoleUrl);
    ready = true;
    log('console loaded ' + consoleUrl);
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
    await createWindow();
    log('window created');
  }).catch((error) => {
    log('fatal: ' + (error && error.stack || error));
    dialog.showMessageBox({type: 'error', title: 'Codex Control', message: error.message});
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', saveBounds);

  const {ipcMain} = require('electron');
  ipcMain.on('shell:retry', () => { void bootstrap(); });
  ipcMain.on('shell:restart-services', () => { void restartServices({whenReady: () => { void bootstrap(); }}); });
  ipcMain.on('shell:open-logs', () => { void openBackgroundLogs(); });
  ipcMain.on('shell:quit', () => app.quit());
  ipcMain.handle('shell:health', () => inspectServicesHealth().catch((error) => ({ok: false, services: {}, error: error.message})));
}
