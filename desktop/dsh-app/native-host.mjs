/**
 * Native DSH Host passthrough for the Codex Control desktop shell.
 *
 * When the top-left harness switcher selects DeepSeek Harness, the shell
 * talks to the native DSH Host through its in-process bridge plugin (the
 * same endpoint files, Bearer token, session identity, stream cursors and
 * owner routing the gateway bridge uses — see
 * server/scripts/dsh-bridge-client.mjs and
 * server/src/services/dshDesktopBridge.ts). The token never leaves the
 * Electron main process: the renderer only sees normalized session list /
 * page / follow frames over IPC.
 *
 * Cold start: when no live Host endpoint exists, enter() spawns one
 * trusted local native process on demand — the installed DSH CLI entry
 * with `--profile web --patch <generated patch> --port 0 --host
 * 127.0.0.1 --no-open`, mirroring server/src/services/deepseekAutomations.ts
 * (provider entries carried over from the desktop profile, bridge plugin
 * inserted, same CMC_DSH_BRIDGE_HOME endpoint directory the gateway
 * reads). A cross-process spawn lock plus an endpoint re-check under the
 * lock guarantee only one process ever spawns; an already-live Host is
 * only reused, never duplicated. The spawned Host is detached and stays
 * up after the shell exits native mode, so the gateway can share it.
 * No runtime (Node/DSH CLI/bridge plugin) means a readable
 * missing-dependency error — nothing is downloaded or installed.
 *
 * Failure contract:
 * - Host unavailable, still cold past the ready window, or a required
 *   capability missing -> NativeDshError with a readable Chinese message.
 *   Callers must not fall back to a second transport silently and must
 *   not resend a prompt.
 * - A prompt attempt is made exactly once. A transport failure after the
 *   request may have reached the host is reported as `native/uncertain`
 *   ("结果待确认") so the UI can tell the user to look at the session
 *   instead of retrying. During a reconnect outage a prompt is not
 *   submitted at all (`native-dsh/reconnecting`).
 * - A transport drop mid-episode triggers reconnect + re-attach of the
 *   currently followed sessions only (fresh snapshot per session, never
 *   a resend). Reconnect exhaustion ends the episode: follows fail with a
 *   readable error and an `ended` sessions event lets the renderer drop
 *   back to not-active so the next selection re-enters cleanly.
 * - exit() detaches every followed session, closes the SSE clients and
 *   bumps the generation; frames from a previous generation are dropped,
 *   so switching harnesses can never leak DSH frames into another scope.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REQUIRED_CAPABILITIES = ['sessions', 'page', 'follow', 'prompt', 'cancel', 'models', 'create'];
const CATALOG_TTL_MS = 30000;

export class NativeDshError extends Error {
  constructor(message, code = 'native-dsh/unavailable') {
    super(message);
    this.name = 'NativeDshError';
    this.code = code;
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** Prefer the live server copy in a checkout; fall back to the vendored one in the packaged shell. */
export async function loadBridgeClientModule(override) {
  if (override) return override;
  const serverCopy = path.join(here, '..', '..', 'server', 'scripts', 'dsh-bridge-client.mjs');
  const target = fs.existsSync(serverCopy) ? serverCopy : path.join(here, 'native-bridge-client.mjs');
  return import(pathToFileURL(target).href);
}

function unwrapRecords(records) {
  if (!Array.isArray(records)) return [];
  return records.map((record) => (record && typeof record === 'object' && 'event' in record ? record.event : record));
}

function normalizeSessionItem(item) {
  if (!item || typeof item !== 'object') return null;
  const sessionId = typeof item.sessionId === 'string' ? item.sessionId : '';
  if (!sessionId) return null;
  const values = item.projections?.values && typeof item.projections.values === 'object' ? item.projections.values : {};
  const title = typeof item.title === 'string' ? item.title : typeof values.title === 'string' ? values.title : '';
  const parentSessionId = typeof item.parentSessionId === 'string' && item.parentSessionId
    ? item.parentSessionId
    : typeof item.parentId === 'string' && item.parentId ? item.parentId : undefined;
  return {
    ...item,
    sessionId,
    updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : 0,
    running: item.running === true,
    blank: item.blank === true,
    agentAvailable: item.agentAvailable !== false,
    ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
    ...(title ? { title } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function isFile(file) {
  try { return !!file && fs.statSync(file).isFile(); } catch { return false; }
}

/** First existing `where <name>` / `which <name>` candidate (sync, bounded). */
function whereCandidates(name) {
  try {
    const cmd = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'where.exe')
      : 'which';
    const out = execFileSync(cmd, [name], { timeout: 5000, windowsHide: true, encoding: 'utf8' });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

function validCliCandidate(file, homeDir) {
  if (!path.isAbsolute(file) || !isFile(file)) return false;
  if (process.platform === 'win32' && !/\.(exe|cmd|bat|js)$/i.test(file)) return false;
  void homeDir;
  return true;
}

/**
 * Resolve how to launch the installed DSH CLI entry, mirroring
 * findAgentExecutable('deepseek') + deepseekAutomations' shim handling:
 * configured env var (invalid = error, never a silent switch), PATH,
 * then the managed per-user install. A .cmd/.bat shim is unwrapped to
 * its JS entry and run under a real Node (install-bundled runtime first,
 * then the shim's own Node, then PATH); a .js entry runs the same way;
 * a bare .exe is spawned directly.
 */
export function resolveDshLaunch({ executable, runtimeNode, homeDir } = {}) {
  const home = homeDir || os.homedir();
  let candidate;
  const configured = executable ?? process.env.CODEX_MOBILE_CONTROL_DEEPSEEK_BIN;
  if (configured) {
    if (!validCliCandidate(configured, home)) {
      throw new NativeDshError('CODEX_MOBILE_CONTROL_DEEPSEEK_BIN 路径无效，请指向现有 DSH 可执行文件的绝对路径', 'native-dsh/missing-runtime');
    }
    candidate = configured;
  } else {
    for (const name of ['dsh']) {
      const hit = whereCandidates(name).find((file) => validCliCandidate(file, home));
      if (hit) { candidate = hit; break; }
    }
    if (!candidate) {
      const managed = path.join(home, '.codex', 'tools', 'harnesses', 'dsh' + (process.platform === 'win32' ? '.cmd' : ''));
      if (isFile(managed)) candidate = managed;
    }
    if (!candidate) {
      throw new NativeDshError('未找到本机 DSH 命令行（dsh），无法按需启动原生 Host：请先安装 DSH，或设置 CODEX_MOBILE_CONTROL_DEEPSEEK_BIN 环境变量指向现有可执行文件', 'native-dsh/missing-runtime');
    }
  }

  let entryJs;
  let shimNode;
  if (/\.cmd$/i.test(candidate) || /\.bat$/i.test(candidate)) {
    let body = '';
    try { body = fs.readFileSync(candidate, 'utf8'); } catch { /* fall through to the error below */ }
    const quoted = [...body.matchAll(/"([^"\r\n]+)"/g)].map((m) => m[1]);
    entryJs = quoted.find((file) => /[/\\](?:bin|cli)\.js$/i.test(file) && isFile(file))
      || quoted.find((file) => /\.js$/i.test(file) && isFile(file));
    shimNode = quoted.find((file) => /(?:^|[/\\])node(?:\.exe)?$/i.test(file) && isFile(file))
      || quoted.find((file) => /node\.exe$/i.test(file) && isFile(file));
    if (!entryJs && shimNode) {
      // Shim-relative entry (`"%~dp0\...\cli.js"`): resolve against the shim dir.
      const relative = quoted.find((file) => /\.js$/i.test(file));
      if (relative) {
        const resolved = path.resolve(path.dirname(candidate), relative.replace(/^%~dp0[\\/]/i, ''));
        if (isFile(resolved)) entryJs = resolved;
      }
    }
  } else if (/\.js$/i.test(candidate)) {
    entryJs = candidate;
  } else if (/\.exe$/i.test(candidate)) {
    return { command: candidate, argsPrefix: [], source: 'exe' };
  }
  if (!entryJs) {
    throw new NativeDshError('无法定位 DSH 原生入口文件（bin.js/cli.js），无法按需启动原生 Host：请检查 DSH 安装完整性或设置 CODEX_MOBILE_CONTROL_DEEPSEEK_BIN', 'native-dsh/missing-runtime');
  }

  const nodeCandidates = [
    runtimeNode,
    shimNode,
    ...whereCandidates('node'),
    path.join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node.exe'),
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'nodejs', 'node.exe'),
  ].filter(Boolean);
  const node = nodeCandidates.find((file) => isFile(file));
  if (!node) {
    throw new NativeDshError('未找到可用的 Node.js 运行时，无法启动原生 DSH Host：请安装 Node.js，或确认安装目录下的 runtime/node.exe 存在', 'native-dsh/missing-runtime');
  }
  return { command: node, argsPrefix: [entryJs], source: 'node' };
}

const pluginMarkerOk = (file) => {
  try {
    if (!isFile(file)) return false;
    return fs.readFileSync(file, 'utf8').includes('/cmc/dsh');
  } catch { return false; }
};

/** Extract the profile-declared cmc bridge plugin path from a cordis.patch.yml text. */
export function extractProfileBridgePlugin(text) {
  if (typeof text !== 'string') return null;
  const at = text.search(/cmc-dsh-(?:desktop-)?bridge/i);
  if (at < 0) return null;
  const windowText = text.slice(Math.max(0, at - 400), at + 400);
  const match = windowText.match(/name:\s*"([^"]*)"/s);
  if (!match) return null;
  const cleaned = match[1].replace(/\\\r?\n\s*/g, '').replace(/\r?\n\s*/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
  return cleaned || null;
}

export function resolveBridgePluginPath({ override, envPlugin, homeDir } = {}) {
  const home = homeDir || os.homedir();
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh');
  let profilePath;
  try { profilePath = extractProfileBridgePlugin(fs.readFileSync(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')); } catch { profilePath = null; }
  const candidates = [
    override,
    envPlugin ?? process.env.CMC_DSH_BRIDGE_PLUGIN,
    path.join(here, '..', '..', 'server', 'scripts', 'dsh-mobile-bridge.mjs'),
    profilePath,
    path.join(here, 'native-bridge-plugin.mjs'),
  ].filter(Boolean);
  const explicit = override || envPlugin || process.env.CMC_DSH_BRIDGE_PLUGIN;
  const found = candidates.find((file) => pluginMarkerOk(file));
  if (found) return found;
  if (explicit) {
    throw new NativeDshError(`指定的 DSH 桥插件不可用（路径无效或不是 cmc/dsh 桥）：${explicit}`, 'native-dsh/missing-runtime');
  }
  throw new NativeDshError('未找到 DSH 桥插件（dsh-mobile-bridge.mjs），无法按需启动原生 Host：请重新安装 Codex Control', 'native-dsh/missing-runtime');
}

/** Split a top-level YAML sequence patch file into per-item chunks (col-0 `- ` starts an item). */
export function splitTopLevelPatchItems(text) {
  const items = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^-(\s|$)/.test(line)) {
      if (current) items.push(current.join('\n'));
      current = [line];
    } else if (current) {
      current.push(line);
    } else if (line.trim()) {
      current = [line];
    }
  }
  if (current) items.push(current.join('\n'));
  return items.map((item) => item.replace(/\s+$/, '')).filter(Boolean);
}

function isProviderPatchItem(chunk) {
  const head = chunk.split('\n').slice(0, 3).join('\n');
  if (/^-\s+insert\s*:/.test(head)) return false;
  const id = head.match(/(?:^|\n)\s*-?\s*id:\s*"?([^\s"]+)/)?.[1] || '';
  const name = head.match(/(?:^|\n)\s*-?\s*name:\s*"?([^\s"]+)/)?.[1] || '';
  return id.startsWith('llm-') || name.startsWith('@deepseek-ai/dsh-llm-');
}

/**
 * Build the spawned Host's patch file content: the desktop profile's
 * provider entries verbatim (so the user-configured providers/models —
 * e.g. ECNU — exist in the spawned Host exactly as on the desktop),
 * plus the cmc bridge insert. Desktop-UI entries stay out, mirroring
 * deepseekDesktopProviderPatch()'s filter.
 */
export function buildNativePatchText({ desktopPatchText, bridgePluginPath } = {}) {
  const kept = typeof desktopPatchText === 'string'
    ? splitTopLevelPatchItems(desktopPatchText).filter(isProviderPatchItem)
    : [];
  const insert = `- insert:\n    - id: cmc-dsh-bridge\n      name: ${JSON.stringify(path.resolve(bridgePluginPath).replace(/\\/g, '/'))}\n`;
  return (kept.length ? kept.join('\n') + '\n' : '') + insert;
}

/**
 * WebServer origin of a bridge endpoint (`http://127.0.0.1:<port>/cmc/dsh`
 * -> `http://127.0.0.1:<port>`), or null when the endpoint URL is not an
 * explicit loopback HTTP origin. The bridge path suffix is stripped; the
 * bridge Bearer token is deliberately not part of the result — it is
 * scoped to /cmc/dsh and never forwarded to plugin routes.
 */
export function bridgeEndpointOrigin(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'http:') return null;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) return null;
    if (!parsed.port) return null;
    return `http://${parsed.host}`;
  } catch {
    return null;
  }
}

/**
 * Live native-host webServer origins for same-origin native-plugin route
 * forwarding, newest endpoint first (max 3). Discovery only: this never
 * spawns a Host (opening the shell must not start chats or remote
 * sessions), so an empty result means "no host is running" and callers
 * surface that instead of fabricating plugin data.
 */
export async function resolveNativePluginProxyTargets({ homeDir, clientModule } = {}) {
  try {
    const mod = await loadBridgeClientModule(clientModule);
    if (typeof mod?.discoverEndpoints !== 'function') return [];
    const home = homeDir || process.env.CMC_DSH_BRIDGE_HOME || path.join(os.homedir(), '.codex-mobile-control', 'dsh-bridge');
    const endpoints = await mod.discoverEndpoints(home);
    const origins = [];
    for (const endpoint of endpoints || []) {
      const origin = bridgeEndpointOrigin(endpoint?.url);
      if (origin && !origins.includes(origin)) origins.push(origin);
      if (origins.length >= 3) break;
    }
    return origins;
  } catch {
    return [];
  }
}

export class NativeDshHost {
  constructor({
    clientModule, home, onFrame = () => {}, onSessions = () => {}, onInteraction = () => {}, log = () => {},
    spawn, launchNativeHost, bridgePlugin, runtimeNode, stateDir, dshHome, desktopProfilePatch,
    readyTimeoutMs = 20000, spawnReadyTimeoutMs = 45000, reconnectWindowMs = 30000,
    reconnectBaseDelayMs = 500, spawnWaitMs = 30000,
  } = {}) {
    this.clientModuleOverride = clientModule;
    this.homeDir = home || process.env.CMC_DSH_BRIDGE_HOME || path.join(os.homedir(), '.codex-mobile-control', 'dsh-bridge');
    this.onFrame = onFrame;
    this.onSessions = onSessions;
    this.onInteraction = onInteraction;
    this.log = log;
    // Auto-spawn only against the real bridge client unless explicitly
    // enabled (tests inject a fake module + fake launcher).
    this.spawnEnabled = spawn ?? !clientModule;
    this.launchNativeHostOverride = launchNativeHost;
    this.bridgePluginOverride = bridgePlugin;
    this.runtimeNode = runtimeNode;
    this.stateDir = stateDir;
    this.dshHome = dshHome;
    this.desktopProfilePatch = desktopProfilePatch;
    this.readyTimeoutMs = readyTimeoutMs;
    this.spawnReadyTimeoutMs = spawnReadyTimeoutMs;
    this.reconnectWindowMs = reconnectWindowMs;
    this.reconnectBaseDelayMs = reconnectBaseDelayMs;
    this.spawnWaitMs = spawnWaitMs;
    this.module = null;
    this.generation = 0;
    this.active = false;
    this.links = new Map(); // pid -> {client, endpoint, capabilities:Set, generation}
    this.interactionOwners = new Map(); // requestId -> link that raised approval/question
    this.follows = new Map(); // followId -> {sessionId, generation}
    this.sessionFollows = new Map(); // sessionId -> {followIds:Set, cursor, revision, attempt, projections, snapshotWaiters:[], link, attached}
    this.latestSessions = [];
    this.catalogCache = null; // {at, value}
    this.entering = null;
    this.reconnecting = null;
    this.spawnedPid = null;
    this.spawnExit = null;
    this.spawnLogFile = null;
  }

  async load() {
    this.module ??= await loadBridgeClientModule(this.clientModuleOverride);
    return this.module;
  }

  assertActive() {
    if (!this.active) {
      throw new NativeDshError('原生 DSH 未连接：请先在左上角选择 DeepSeek Harness 进入原生模式', 'native-dsh/not-active');
    }
  }

  capabilities() {
    const all = new Set();
    for (const link of this.links.values()) for (const cap of link.capabilities) all.add(cap);
    return [...all];
  }

  async enter() {
    if (this.active) return { generation: this.generation, capabilities: this.capabilities(), pid: this.links.keys().next().value ?? this.spawnedPid ?? null };
    this.entering ??= this.doEnter().finally(() => { this.entering = null; });
    return this.entering;
  }

  async pollCapabilities(client, deadline) {
    let lastError;
    let missing = REQUIRED_CAPABILITIES;
    while (Date.now() <= deadline) {
      try {
        const state = await client.state(AbortSignal.timeout(3000));
        const caps = new Set(Array.isArray(state?.capabilities) ? state.capabilities : []);
        missing = REQUIRED_CAPABILITIES.filter((cap) => !caps.has(cap));
        if (!missing.length) return caps;
        lastError = null;
      } catch (error) {
        lastError = error;
      }
      if (Date.now() >= deadline) break;
      await sleep(250);
    }
    if (missing.length) {
      throw new NativeDshError(`原生 DSH 能力不完整：缺少 ${missing.join('、')}，请升级或重启 DSH 桌面端后重试`, 'native-dsh/capability');
    }
    throw lastError || new Error('原生 DSH 状态读取失败');
  }

  async tryConnect(mod, endpoints, generation, readyTimeoutMs) {
    const opened = [];
    let lastError;
    const deadline = Date.now() + readyTimeoutMs;
    for (const endpoint of endpoints) {
      const client = new mod.DshBridgeClient({ url: endpoint.url, token: endpoint.token });
      client.endpoint = endpoint;
      try {
        const caps = await this.pollCapabilities(client, deadline);
        const link = { client, endpoint, capabilities: caps, generation };
        this.wire(client, link, generation);
        await client.open();
        this.links.set(endpoint.pid, link);
        opened.push(link);
      } catch (error) {
        lastError = error;
        await client.close().catch(() => {});
      }
      if (Date.now() > deadline) break;
    }
    return { opened, lastError };
  }

  async doEnter() {
    const mod = await this.load();
    fs.mkdirSync(this.homeDir, { recursive: true });
    const generation = this.generation + 1;
    let endpoints = await mod.discoverEndpoints(this.homeDir);
    let { opened, lastError } = endpoints.length
      ? await this.tryConnect(mod, endpoints, generation, this.readyTimeoutMs)
      : { opened: [], lastError: undefined };
    if (!opened.length && endpoints.length) {
      // A live Host exists but is unusable: never spawn a second writer beside it.
      for (const link of this.links.values()) { this.links.delete(link.endpoint.pid); await link.client.close().catch(() => {}); }
      if (lastError instanceof NativeDshError) throw lastError;
      throw new NativeDshError(`原生 DSH 连接失败：${lastError?.message || lastError}；请确认 DSH 已打开后重试`);
    }
    if (!opened.length) {
      if (!this.spawnEnabled) {
        throw new NativeDshError('原生 DSH 未启动：未发现本机 DSH Host，请先打开 DSH 桌面端，再选择 DeepSeek Harness');
      }
      await this.ensureSpawnedHost(mod);
      endpoints = await mod.discoverEndpoints(this.homeDir);
      if (!endpoints.length) {
        throw new NativeDshError('原生 DSH 启动后仍未就绪：已拉起本机原生进程但未发现桥端点，请稍后从左上角重新选择 DeepSeek Harness', 'native-dsh/start-timeout');
      }
      ({ opened, lastError } = await this.tryConnect(mod, endpoints, generation, this.spawnReadyTimeoutMs));
      if (!opened.length) {
        for (const link of this.links.values()) { this.links.delete(link.endpoint.pid); await link.client.close().catch(() => {}); }
        if (lastError instanceof NativeDshError) throw lastError;
        throw new NativeDshError(`原生 DSH 启动后连接失败：${lastError?.message || lastError}；请稍后重试`, 'native-dsh/start-timeout');
      }
    }
    this.generation = generation;
    this.active = true;
    try {
      await this.refreshSessions();
    } catch (error) {
      this.log(`native list failed: ${error?.message || error}`);
    }
    return { generation, capabilities: this.capabilities(), pid: opened[0].endpoint.pid };
  }

  /**
   * Cross-process spawn claim in the shared bridge home: the lock file IS
   * the startup record ({starterPid, token, childPid, startedAt,
   * updatedAt, state, logFile}). Rules that close the double-start
   * windows:
   * - A live starter OR a live recorded child is never preempted by age:
   *   waiters only poll for the endpoint or report busy.
   * - Unparseable/empty content (a peer may be mid-write right after its
   *   wx create) counts as live while young; it is reclaimed only once
   *   stale by mtime AND byte-identical across a settle re-read, and the
   *   unlink re-checks the exact bytes it judged.
   * - A dead starter with no recorded child may have died between spawn
   *   and the childPid update, so it is reclaimable only after a grace
   *   period; dead starter + dead child is reclaimable at once.
   * - The owner releases by exact token only. On timeout with the child
   *   unconfirmed, the record is KEPT (state 'unconfirmed', childPid
   *   recorded) so the next enter waits for that same child instead of
   *   spawning a second writer.
   * Returns a handle {update, release}, or null when an endpoint appeared
   * while waiting (no claim taken).
   */
  async acquireSpawnLock(hasEndpoint) {
    const lockPath = path.join(this.homeDir, 'native-host.spawn.lock');
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const deadline = Date.now() + this.spawnWaitMs;
    const UNPARSEABLE_GRACE_MS = 10000;
    const NO_CHILD_GRACE_MS = 90000;
    const readRaw = () => { try { return fs.readFileSync(lockPath, 'utf8'); } catch { return null; } };
    const parse = (raw) => { try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch { return null; } };
    const classify = (raw, mtimeAgeMs) => {
      const rec = parse(raw);
      if (!rec) return mtimeAgeMs < UNPARSEABLE_GRACE_MS ? { verdict: 'live' } : { verdict: 'reclaimable' };
      const starterPid = Number(rec.starterPid);
      const childPid = Number(rec.childPid) || null;
      const childAlive = childPid ? pidAlive(childPid) : false;
      if (childAlive) return { verdict: 'live', rec };
      if (pidAlive(starterPid)) {
        // Same-process retry after our own earlier attempt: only when that
        // attempt's child is confirmed dead may we reclaim and respawn.
        if (starterPid === process.pid && childPid) return { verdict: 'reclaimable', rec };
        return { verdict: 'live', rec };
      }
      if (childPid) return { verdict: 'reclaimable', rec };
      const age = Date.now() - (Number(rec.startedAt) || 0);
      return age >= NO_CHILD_GRACE_MS ? { verdict: 'reclaimable', rec } : { verdict: 'live', rec };
    };
    const handle = {
      token,
      release(mode = 'done') {
        if (mode === 'unconfirmed') { this.update({ state: 'unconfirmed' }); return; }
        const raw = readRaw();
        if (raw === null) return;
        const cur = parse(raw);
        const owned = cur ? cur.token === token : raw.includes(token);
        if (owned) { try { fs.unlinkSync(lockPath); } catch { /* already gone */ } }
      },
    };
    handle.update = (patch = {}) => {
      const raw = readRaw();
      const cur = raw ? parse(raw) : null;
      const ours = cur && cur.token === token ? cur : null;
      const next = {
        version: 1,
        starterPid: process.pid,
        token,
        childPid: null,
        state: 'starting',
        startedAt: ours?.startedAt || Date.now(),
        logFile: this.spawnLogFile || ours?.logFile || null,
        ...(ours || {}),
        ...patch,
        starterPid: process.pid,
        token,
        updatedAt: Date.now(),
      };
      try { fs.writeFileSync(lockPath, JSON.stringify(next)); } catch { /* best-effort heartbeat */ }
      return next;
    };
    for (;;) {
      const initial = { version: 1, starterPid: process.pid, token, childPid: null, state: 'starting', startedAt: Date.now(), updatedAt: Date.now(), logFile: this.spawnLogFile || null };
      try {
        fs.writeFileSync(lockPath, JSON.stringify(initial), { flag: 'wx' });
        return handle;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw new NativeDshError(`原生 DSH 启动锁创建失败：${error?.message || error}`, 'native-dsh/unavailable');
      }
      if (await hasEndpoint().catch(() => false)) return null;
      let stat;
      try { stat = fs.statSync(lockPath); } catch { continue; }
      const raw = readRaw();
      if (raw === null) continue;
      const cls = classify(raw, Date.now() - stat.mtimeMs);
      if (cls.verdict === 'reclaimable') {
        if (!cls.rec) {
          // Unparseable and stale by mtime: confirm byte-identical across a settle window before unlinking.
          await sleep(500);
          let stat2;
          try { stat2 = fs.statSync(lockPath); } catch { continue; }
          if (readRaw() !== raw || stat2.mtimeMs !== stat.mtimeMs) continue;
        } else if (readRaw() !== raw) {
          continue;
        }
        try { fs.unlinkSync(lockPath); } catch { /* raced; the wx create arbitrates */ }
        continue;
      }
      if (Date.now() > deadline) {
        const rec = cls.rec;
        const who = rec ? `启动者 PID ${rec.starterPid || '?'}${rec.childPid ? `，原生进程 PID ${rec.childPid}` : ''}` : '启动记录尚未完整';
        throw new NativeDshError(`原生 DSH 正在启动中（${who}），请稍后重试；不会重复拉起第二个原生进程`, 'native-dsh/busy');
      }
      await sleep(300);
    }
  }

  async ensureSpawnedHost(mod) {
    const hasEndpoint = async () => (await mod.discoverEndpoints(this.homeDir)).length > 0;
    const claim = await this.acquireSpawnLock(hasEndpoint);
    if (!claim) {
      // Endpoint appeared while waiting. If the kept claim record is our own
      // earlier timed-out attempt (same process), clear it now that the
      // endpoint is discoverable; a peer's record stays theirs to release.
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.homeDir, 'native-host.spawn.lock'), 'utf8'));
        if (Number(rec?.starterPid) === process.pid) fs.unlinkSync(path.join(this.homeDir, 'native-host.spawn.lock'));
      } catch { /* no own record to clear */ }
      return { spawned: false };
    }
    let childPid = null;
    let outcome = 'done';
    let failure;
    try {
      // Re-check under the claim: another process may have spawned while we waited.
      if (await hasEndpoint()) return { spawned: false };
      const info = await this.launchHost();
      childPid = info?.pid ?? null;
      this.spawnedPid = childPid;
      claim.update({ childPid, state: 'starting', logFile: this.spawnLogFile });
      const deadline = Date.now() + this.spawnReadyTimeoutMs;
      let lastHeartbeat = 0;
      while (Date.now() < deadline) {
        if (this.spawnExit) {
          throw new NativeDshError(`原生 DSH 启动失败：原生进程已退出${this.spawnExit.code !== undefined ? `（退出码 ${this.spawnExit.code}）` : ''}。详细日志见 ${this.spawnLogRef()}，请检查本机 DSH 配置`, 'native-dsh/start-failed');
        }
        if (await hasEndpoint()) return { spawned: true, pid: childPid };
        if (Date.now() - lastHeartbeat > 1000) { claim.update({ childPid }); lastHeartbeat = Date.now(); }
        await sleep(300);
      }
      // Timeout with the child unconfirmed: keep the claim record (with the
      // child PID) so the next enter waits for this same child or reports
      // busy — it must never spawn a second writer beside it.
      outcome = 'unconfirmed';
      failure = new NativeDshError(`原生 DSH 启动超时：本机原生进程（PID ${childPid ?? '待记录'}）仍在启动中，桥端点尚未就绪；不会重复拉起第二个原生进程。详细日志见 ${this.spawnLogRef()}，请稍后重新选择 DeepSeek Harness`, 'native-dsh/start-timeout');
    } catch (error) {
      failure = error;
      outcome = childPid && pidAlive(childPid) && !this.spawnExit ? 'unconfirmed' : 'done';
    } finally {
      claim.release(outcome);
    }
    if (failure) throw failure;
    return { spawned: true, pid: childPid };
  }

  /** Local log path for operator diagnostics. Log CONTENTS are never put in errors: child output may carry tokens/provider config. */
  spawnLogRef() {
    return this.spawnLogFile || path.join(this.stateDirPath(), 'native-host.log');
  }

  stateDirPath() {
    return this.stateDir || this.homeDir;
  }

  desktopPatchPath() {
    if (this.desktopProfilePatch) return this.desktopProfilePatch;
    const dshHome = this.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    return path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml');
  }

  /** Default on-demand launcher (injectable via opts.launchNativeHost for tests). */
  async launchHost() {
    if (this.launchNativeHostOverride) {
      return this.launchNativeHostOverride({ homeDir: this.homeDir, stateDir: this.stateDirPath() });
    }
    const bridgePlugin = resolveBridgePluginPath({ override: this.bridgePluginOverride, homeDir: os.homedir() });
    const launch = resolveDshLaunch({ runtimeNode: this.runtimeNode, homeDir: os.homedir() });
    const dir = this.stateDirPath();
    fs.mkdirSync(dir, { recursive: true });
    const patchFile = path.join(dir, 'native-host.patch.yml');
    let desktopPatchText = '';
    try { desktopPatchText = fs.readFileSync(this.desktopPatchPath(), 'utf8'); } catch { this.log('native spawn: desktop profile patch unreadable, using bridge-only patch'); }
    const tempPatch = patchFile + '.tmp';
    fs.writeFileSync(tempPatch, buildNativePatchText({ desktopPatchText, bridgePluginPath: bridgePlugin }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPatch, patchFile);
    const logFile = path.join(dir, 'native-host.log');
    this.spawnLogFile = logFile;
    this.spawnExit = null;
    const fd = fs.openSync(logFile, 'a');
    let child;
    try {
      child = spawn(launch.command, [...launch.argsPrefix, '--profile', 'web', '--patch', patchFile, '--port', '0', '--host', '127.0.0.1', '--no-open'], {
        windowsHide: true,
        detached: true,
        stdio: ['ignore', fd, fd],
        env: { ...process.env, CMC_DSH_BRIDGE_HOME: this.homeDir },
      });
    } finally {
      fs.closeSync(fd);
    }
    child.on('error', (error) => { this.spawnExit = { error: error.message, at: Date.now() }; });
    child.on('exit', (code, signal) => { this.spawnExit = { code, signal, at: Date.now() }; });
    child.unref();
    this.log(`native spawn: pid=${child.pid} plugin=${bridgePlugin} patch=${patchFile}`);
    return { pid: child.pid };
  }

  wire(client, link, generation) {
    const alive = () => this.active && this.generation === generation;
    client.on('session.snapshot', (data) => { if (alive()) this.onSnapshot(link, data); });
    client.on('session.event', (data) => { if (alive()) this.onDurable(link, data); });
    client.on('assistant.stream', (data) => { if (alive()) this.onStream(link, data); });
    client.on('session.gap', (data) => {
      if (!alive()) return;
      const err = data?.message || 'DSH 会话订阅失败';
      this.emitToSession(data.sessionId, { kind: 'error', message: String(err) });
      this.sessionFollows.delete(data.sessionId);
    });
    client.on('agent.status', (data) => {
      if (!alive() || !data?.sessionId) return;
      this.emitToSession(data.sessionId, { kind: 'agent-status', status: data.status });
      if (data.status === 'running' && !this.latestSessions.some((s) => s.sessionId === data.sessionId)) {
        void this.refreshSessions().catch(() => {});
      }
      if (data.status === 'running') this.onInteraction({ kind: 'agent-status', sessionId: data.sessionId, status: data.status });
    });
    for (const event of ['approval.requested', 'approval.resolved', 'question.requested', 'question.resolved']) {
      client.on(event, (data) => {
        if (!alive()) return;
        const requestId = typeof data?.requestId === 'string' ? data.requestId : '';
        if (event === 'approval.requested' || event === 'question.requested') {
          if (requestId) this.interactionOwners.set(requestId, link);
        } else if (requestId) {
          this.interactionOwners.delete(requestId);
        }
        this.onInteraction({ kind: event, ...data });
      });
    }
    client.on('close', () => {
      if (!alive()) return;
      this.links.delete(link.endpoint.pid);
      for (const [requestId, owner] of [...this.interactionOwners]) {
        if (owner === link) this.interactionOwners.delete(requestId);
      }
      // Keep the follow registry: reconnect re-attaches the same sessions
      // and each gets a fresh snapshot. Nothing is resent.
      for (const entry of this.sessionFollows.values()) {
        entry.attached = false;
        entry.link = null;
        entry.cursor = -1;
        entry.revision = 0;
        entry.attempt = undefined;
        entry.snapshotFrame = null;
        entry.projections = null;
      }
      this.catalogCache = null;
      this.onInteraction({ kind: 'transport-down', pid: link.endpoint.pid });
      void this.reconnect(generation);
    });
  }

  /**
   * Reconnect after a transport drop: rediscover, reopen, re-attach the
   * currently followed sessions (fresh snapshots), refresh the list.
   * Single-flight; bounded by reconnectWindowMs, then the episode ends.
   */
  reconnect(generation) {
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      const deadline = Date.now() + this.reconnectWindowMs;
      let delay = this.reconnectBaseDelayMs;
      while (this.active && this.generation === generation) {
        await sleep(delay);
        delay = Math.min(delay * 2, 5000);
        if (!this.active || this.generation !== generation) return false;
        try {
          const mod = await this.load();
          const endpoints = await mod.discoverEndpoints(this.homeDir);
          const { opened } = endpoints.length
            ? await this.tryConnect(mod, endpoints, generation, 2500)
            : { opened: [] };
          if (!opened.length) {
            if (Date.now() > deadline) break;
            continue;
          }
          for (const [sessionId, entry] of [...this.sessionFollows.entries()]) {
            if (entry.followIds.size === 0) continue;
            try {
              const link = await this.ownerClient(sessionId);
              await link.client.attach(sessionId);
              entry.attached = true;
              entry.link = link;
            } catch (error) {
              this.emitToSession(sessionId, { kind: 'error', message: `原生 DSH 会话重连失败：${error?.message || error}` });
            }
          }
          await this.refreshSessions().catch(() => {});
          return true;
        } catch (error) {
          this.log(`native reconnect attempt failed: ${error?.message || error}`);
        }
        if (Date.now() > deadline) break;
      }
      if (this.active && this.generation === generation) {
        const message = '原生 DSH 连接已断开且重连超时，会话订阅已结束；请重新选择 DeepSeek Harness 进入原生模式';
        for (const sessionId of [...this.sessionFollows.keys()]) {
          this.emitToSession(sessionId, { kind: 'error', message });
        }
        this.active = false;
        this.generation += 1;
        this.links.clear();
        this.interactionOwners.clear();
        this.sessionFollows.clear();
        this.follows.clear();
        this.latestSessions = [];
        this.catalogCache = null;
        this.onSessions({ generation: this.generation, items: [], ended: true });
      }
      return false;
    })().finally(() => { this.reconnecting = null; });
    return this.reconnecting;
  }

  emitToSession(sessionId, frame) {
    const entry = this.sessionFollows.get(sessionId);
    if (!entry) return;
    for (const followId of entry.followIds) {
      this.onFrame({ generation: this.generation, followId, sessionId, ...frame });
    }
  }

  emitToAllFollows(sessionId, frame) {
    this.emitToSession(sessionId, frame);
  }

  onSnapshot(link, data) {
    const entry = this.sessionFollows.get(data.sessionId);
    if (!entry) return;
    entry.link = link;
    entry.cursor = typeof data.cursor === 'number' ? data.cursor : -1;
    entry.revision = data.assistantStream?.revision ?? 0;
    entry.attempt = data.assistantStream?.activeAttempt
      ? { id: data.assistantStream.activeAttempt.attemptId, index: data.assistantStream.activeAttempt.nextIndex }
      : undefined;
    entry.projections = data.projections ?? null;
    const frame = {
      type: 'snapshot',
      header: data.header ?? { id: data.sessionId },
      cursor: entry.cursor,
      records: unwrapRecords(data.records),
      hasMore: data.hasMore === true,
      projections: data.projections ?? { asOfSeq: Math.max(0, entry.cursor), values: {} },
      assistantStream: data.assistantStream ?? { revision: entry.revision },
    };
    if (data.hasMore !== undefined || data.header) entry.snapshotFrame = frame;
    for (const waiter of entry.snapshotWaiters.splice(0)) waiter.resolve(frame);
    this.emitToSession(data.sessionId, { kind: 'snapshot', frame });
  }

  onDurable(_link, data) {
    const entry = this.sessionFollows.get(data.sessionId);
    const row = data?.event;
    if (!entry || !row || !Number.isInteger(row.seq)) return;
    if (row.seq <= entry.cursor) return;
    entry.cursor = row.seq;
    this.emitToSession(data.sessionId, { kind: 'event', frame: { type: 'event', event: row } });
  }

  onStream(link, data) {
    const entry = this.sessionFollows.get(data.sessionId);
    const frame = data?.frame;
    if (!entry || !frame || typeof frame.revision !== 'number') return;
    if (frame.type === 'start' && frame.revision === 1) entry.revision = 0;
    if (frame.revision <= entry.revision) return;
    if (frame.revision !== entry.revision + 1) {
      // Gap in the assistant stream: re-attach for a fresh snapshot instead
      // of appending a tail onto an unknown head (same rule as the gateway bridge).
      entry.revision = frame.revision;
      entry.attempt = undefined;
      void (async () => {
        try {
          await link.client.detach(data.sessionId);
          if (this.sessionFollows.get(data.sessionId) === entry) await link.client.attach(data.sessionId);
        } catch (error) { this.log(`native reattach failed: ${error?.message || error}`); }
      })();
      return;
    }
    entry.revision = frame.revision;
    if (frame.type === 'start') entry.attempt = { id: frame.attemptId, index: 0 };
    const attempt = entry.attempt;
    if (frame.type === 'chunk' && attempt) {
      if (attempt.id !== frame.attemptId || frame.index !== attempt.index) return;
      attempt.index += 1;
    }
    if (frame.type === 'end') entry.attempt = undefined;
    this.emitToSession(data.sessionId, { kind: 'assistant-stream', frame });
  }

  async refreshSessions() {
    this.assertActive();
    const link = this.links.values().next().value;
    if (!link) throw this.noLinkError();
    const listed = await link.client.sessions(AbortSignal.timeout(10000));
    const items = (Array.isArray(listed?.items) ? listed.items : []).map(normalizeSessionItem).filter(Boolean);
    this.latestSessions = items;
    this.onSessions({ generation: this.generation, items });
    return items;
  }

  sessions() {
    this.assertActive();
    return this.latestSessions;
  }

  noLinkError() {
    if (this.reconnecting) {
      return new NativeDshError('原生 DSH 连接断开，正在重连；本次操作未提交，请等待会话恢复快照后重试', 'native-dsh/reconnecting');
    }
    return new NativeDshError('原生 DSH 未启动：未发现本机 DSH Host，请先打开 DSH 桌面端');
  }

  async ownerClient(sessionId) {
    this.assertActive();
    let cold;
    let failure;
    for (const link of this.links.values()) {
      try {
        const owner = await link.client.call('/session/owner', { body: { sessionId }, signal: AbortSignal.timeout(5000) });
        if (owner?.live) return link;
        cold ??= link;
      } catch (error) { failure = error; }
    }
    if (cold) return cold;
    if (this.reconnecting) throw this.noLinkError();
    throw new NativeDshError(`原生 DSH 连接失败：${failure?.message || failure || '没有可用的 DSH Host'}`);
  }

  primaryLink() {
    this.assertActive();
    const link = this.links.values().next().value;
    if (!link) throw this.noLinkError();
    return link;
  }

  async page(sessionId, { throughSeq, beforeSeq, maxMessages } = {}) {
    const link = await this.ownerClient(sessionId);
    const page = await link.client.page(sessionId, throughSeq, { beforeSeq, maxMessages, signal: AbortSignal.timeout(30000) });
    const records = unwrapRecords(page?.records);
    return {
      records,
      hasMore: page?.hasMore === true,
      cursor: records.length ? records[records.length - 1].seq : (typeof throughSeq === 'number' ? throughSeq : -1),
    };
  }

  async create(cwd) {
    const link = this.primaryLink();
    if (typeof cwd !== 'string' || !cwd) throw new NativeDshError('原生新建会话需要工作区路径', 'native-dsh/invalid');
    const created = await link.client.createSession(cwd, AbortSignal.timeout(30000), undefined);
    const sessionId = created?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new NativeDshError('原生 DSH 未返回新会话编号');
    await this.refreshSessions().catch(() => {});
    return { sessionId };
  }

  async models() {
    this.assertActive();
    if (this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) return this.catalogCache.value;
    const link = this.primaryLink();
    const catalog = await link.client.models(AbortSignal.timeout(15000));
    if (!Array.isArray(catalog?.groups)) {
      throw new NativeDshError(catalog?.failures?.map((f) => f.message).filter(Boolean).join('；') || '原生 DSH 未返回有效模型目录', 'native-dsh/catalog');
    }
    const value = {
      default: catalog.default && typeof catalog.default.provider === 'string'
        ? { provider: catalog.default.provider, model: String(catalog.default.model || ''), ...(catalog.default.reasoningEffort ? { reasoningEffort: String(catalog.default.reasoningEffort) } : {}) }
        : { provider: '', model: '' },
      routableProviders: catalog.groups.map((g) => String(g.id)).filter(Boolean),
      groups: catalog.groups,
      failures: Array.isArray(catalog.failures) ? catalog.failures : [],
    };
    this.catalogCache = { at: Date.now(), value };
    return value;
  }

  async selectModel(sessionId, selection) {
    const link = await this.ownerClient(sessionId);
    return link.client.selectModel(sessionId, {
      provider: String(selection?.provider || ''),
      model: String(selection?.model || ''),
      ...(selection?.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}),
    });
  }

  /**
   * Settings reads/writes against the already-connected Host. These go
   * through primaryLink() (assertActive) on purpose: opening the
   * settings panel must never be what spawns a DeepSeek Host that the
   * user has not entered. An unentered host answers not-active; a host
   * whose bridge predates the settings routes (or whose profile has no
   * settings service) answers capability — both surface readably.
   */
  settingsLink() {
    this.assertActive();
    for (const link of this.links.values()) {
      if (link.capabilities?.has?.('settings')) return link;
    }
    throw new NativeDshError('原生 DSH 未提供设置服务：请升级或重启 DSH 桌面端后重试', 'native-dsh/capability');
  }

  async settingsDescribe() {
    const link = this.settingsLink();
    try {
      const { ok: _ok, ...describe } = await link.client.settingsDescribe(AbortSignal.timeout(30000));
      return describe;
    } catch (error) {
      if (error?.name === 'DshBridgeError') throw new NativeDshError(error.message, error.code || 'settings/rejected');
      throw new NativeDshError(`原生 DSH 设置读取失败：${error?.message || error}`);
    }
  }

  async settingsMutate({ ns, ops, expectedRevision } = {}) {
    const link = this.settingsLink();
    try {
      const { ok: _ok, ...view } = await link.client.settingsMutate(ns, ops, expectedRevision);
      return view;
    } catch (error) {
      if (error?.name === 'DshBridgeError') throw new NativeDshError(error.message, error.code || 'settings/rejected');
      throw new NativeDshError(`原生 DSH 设置写入结果待确认：${error?.message || error}。请先重新读取设置，不要重复提交`, 'native/uncertain');
    }
  }

  async settingsUpdate({ ns, patch, expectedRevision } = {}) {
    const link = this.settingsLink();
    try {
      const { ok: _ok, ...view } = await link.client.settingsUpdate(ns, patch, expectedRevision);
      return view;
    } catch (error) {
      if (error?.name === 'DshBridgeError') throw new NativeDshError(error.message, error.code || 'settings/rejected');
      throw new NativeDshError(`原生 DSH 设置写入结果待确认：${error?.message || error}。请先重新读取设置，不要重复提交`, 'native/uncertain');
    }
  }

  /** Open the Host's own settings document via its settings controller. No path is accepted or forwarded: document identity is the Host's. */
  async settingsOpenDocument() {
    const link = this.settingsLink();
    try {
      const { ok: _ok, ...result } = await link.client.openSettingsDocument();
      return result;
    } catch (error) {
      if (error?.name === 'DshBridgeError') throw new NativeDshError(error.message, error.code || 'settings/rejected');
      throw new NativeDshError(`原生 DSH 设置文档打开失败：${error?.message || error}`);
    }
  }

  /** Single attempt, never retried: a lost response is `native/uncertain`, not a resend. */
  async prompt(sessionId, text, { mode = 'queue', requestId, content } = {}) {
    const link = await this.ownerClient(sessionId);
    const id = typeof requestId === 'string' && requestId ? requestId : `native-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      return await link.client.prompt(sessionId, String(text ?? ''), {
        mode: mode === 'steer' ? 'steer' : 'queue',
        requestId: id,
        ...(content ? { content } : {}),
      });
    } catch (error) {
      if (error?.name === 'DshBridgeError') {
        throw new NativeDshError(`原生 DSH 拒绝了发送：${error.message}`, 'native-dsh/rejected');
      }
      throw new NativeDshError(`DSH 消息提交结果待确认：${error?.message || error}。请先查看该会话，不要重复发送`, 'native/uncertain');
    }
  }

  async cancel(sessionId) {
    const link = await this.ownerClient(sessionId);
    try {
      return await link.client.cancel(sessionId);
    } catch (error) {
      if (error?.name === 'DshBridgeError') throw new NativeDshError(`原生 DSH 取消失败：${error.message}`, 'native-dsh/rejected');
      throw new NativeDshError(`原生 DSH 取消请求结果待确认：${error?.message || error}`, 'native/uncertain');
    }
  }

  async control(sessionId, operation) {
    const link = await this.ownerClient(sessionId);
    if (!this.capabilities().includes(operation?.kind)) {
      throw new NativeDshError(`原生 DSH 不支持 ${operation?.kind === 'compact' ? '上下文压缩' : '目标'} 操作`, 'native-dsh/capability');
    }
    return link.client.control(sessionId, operation);
  }

  async setPermission(sessionId, permission) {
    const link = await this.ownerClient(sessionId);
    return link.client.setPermission(sessionId, permission);
  }

  async approvalAnswer(requestId, decision) {
    const owner = this.interactionOwners.get(requestId);
    const link = owner && [...this.links.values()].includes(owner) ? owner : this.primaryLink();
    const result = await link.client.approvalAnswer(requestId, decision);
    if (owner) this.interactionOwners.delete(requestId);
    return result;
  }

  async questionAnswer(requestId, answers) {
    const owner = this.interactionOwners.get(requestId);
    const link = owner && [...this.links.values()].includes(owner) ? owner : this.primaryLink();
    const result = await link.client.questionAnswer(requestId, answers);
    if (owner) this.interactionOwners.delete(requestId);
    return result;
  }

  /** Latest snapshot projections; attaches briefly when the session is not followed yet. */
  async projections(sessionId) {
    const entry = this.sessionFollows.get(sessionId);
    if (entry?.projections) return entry.projections;
    if (entry?.snapshotFrame) return entry.snapshotFrame.projections;
    const link = await this.ownerClient(sessionId);
    const tempEntry = entry ?? this.trackSession(sessionId, link);
    const attachedHere = !entry;
    try {
      if (attachedHere) await link.client.attach(sessionId);
      const frame = await this.waitForSnapshot(tempEntry, 10000);
      return frame.projections;
    } finally {
      if (attachedHere && this.sessionFollows.get(sessionId)?.followIds.size === 0) {
        await link.client.detach(sessionId).catch(() => {});
        this.sessionFollows.delete(sessionId);
      }
    }
  }

  waitForSnapshot(entry, timeoutMs) {
    if (entry.snapshotFrame) return Promise.resolve(entry.snapshotFrame);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      entry.snapshotWaiters.push(waiter);
      setTimeout(() => {
        const index = entry.snapshotWaiters.indexOf(waiter);
        if (index >= 0) {
          entry.snapshotWaiters.splice(index, 1);
          reject(new NativeDshError('原生 DSH 会话订阅超时，请确认会话存在后重试'));
        }
      }, timeoutMs).unref?.();
    });
  }

  trackSession(sessionId, link) {
    let entry = this.sessionFollows.get(sessionId);
    if (!entry) {
      entry = { followIds: new Set(), cursor: -1, revision: 0, attempt: undefined, projections: null, snapshotFrame: null, snapshotWaiters: [], link, attached: false };
      this.sessionFollows.set(sessionId, entry);
    }
    return entry;
  }

  async followOpen(followId, sessionId) {
    this.assertActive();
    if (typeof followId !== 'string' || !followId || typeof sessionId !== 'string' || !sessionId) {
      throw new NativeDshError('原生 follow 参数无效', 'native-dsh/invalid');
    }
    // Re-opening the same follow id (renderer retry) must not double-attach.
    this.followClose(followId, { silent: true });
    const entry = this.trackSession(sessionId, null);
    const firstForSession = entry.followIds.size === 0 && !entry.attached;
    entry.followIds.add(followId);
    this.follows.set(followId, { sessionId, generation: this.generation });
    if (firstForSession) {
      try {
        const link = await this.ownerClient(sessionId);
        entry.link = link;
        entry.attached = true;
        await link.client.attach(sessionId);
      } catch (error) {
        entry.attached = false;
        entry.followIds.delete(followId);
        this.follows.delete(followId);
        throw error instanceof NativeDshError ? error : new NativeDshError(`原生 DSH 会话打开失败：${error?.message || error}`);
      }
    } else if (entry.snapshotFrame) {
      // 复用 attach 回放：已有订阅者时缓存快照仍在，直接回放给新 follow，
      // 不重复 attach、也不必等下一帧增量。
      this.onFrame({ generation: this.generation, followId, sessionId, kind: 'snapshot', frame: entry.snapshotFrame });
    }
    return { generation: this.generation, followId, sessionId };
  }

  followClose(followId, { silent = false } = {}) {
    const record = this.follows.get(followId);
    if (!record) return;
    this.follows.delete(followId);
    const entry = this.sessionFollows.get(record.sessionId);
    if (!entry) return;
    entry.followIds.delete(followId);
    if (entry.followIds.size === 0 && entry.attached) {
      entry.attached = false;
      const link = entry.link;
      entry.snapshotFrame = null;
      entry.projections = null;
      entry.cursor = -1;
      entry.revision = 0;
      entry.attempt = undefined;
      if (link) void link.client.detach(record.sessionId).catch(() => {});
      this.sessionFollows.delete(record.sessionId);
    }
    void silent;
  }

  async exit() {
    this.generation += 1;
    this.active = false;
    this.reconnecting = null;
    this.interactionOwners.clear();
    this.follows.clear();
    const entries = [...this.sessionFollows.entries()];
    this.sessionFollows.clear();
    this.latestSessions = [];
    this.catalogCache = null;
    for (const [sessionId, entry] of entries) {
      for (const waiter of entry.snapshotWaiters.splice(0)) waiter.reject(new NativeDshError('原生 DSH 已退出'));
      if (entry.attached && entry.link) await entry.link.client.detach(sessionId).catch(() => {});
    }
    for (const link of this.links.values()) await link.client.close().catch(() => {});
    this.links.clear();
    // A Host spawned by this host object intentionally stays up (detached):
    // it is the shared native Host the gateway and later enters reuse.
  }
}
