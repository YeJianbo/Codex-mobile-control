import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import ipc from '../ipc/sidecar.js';
export const LOCAL_METHODS = ipc.methods;
const WRITE_METHODS = new Set(['create', 'send', 'cancel', 'respond']);

export function resolveSidecarPaths({installRoot, platform=process.platform, existsSync=fs.existsSync}, folder, scriptName) {
  const root = String(installRoot || '');
  const p = platform === 'win32' ? path.win32 : path.posix;
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const packagedNode = root ? p.join(root, 'runtime', nodeName) : '';
  const packagedScript = root ? p.join(root, 'gateway', 'dist', folder, scriptName) : '';
  const devScript = root ? p.join(root, 'server', 'dist', folder, scriptName) : '';
  const hasPackagedNode = packagedNode ? existsSync(packagedNode) : false;
  if (packagedScript && existsSync(packagedScript)) {
    return { nodePath: hasPackagedNode ? packagedNode : null, scriptPath: packagedScript, layout: 'installed' };
  }
  if (devScript && existsSync(devScript)) {
    return { nodePath: hasPackagedNode ? packagedNode : 'node', scriptPath: devScript, layout: 'dev' };
  }
  return { nodePath: hasPackagedNode ? packagedNode : null, scriptPath: null, layout: null };
}

export class SidecarHost {
  uncertain(method, detail) {
    return new this.Failure(`${this.label} ${method} 结果待确认：${detail}。请先查看该会话，不要重复发送`, this.prefix + '/uncertain');
  }

  constructor({kind, protocol, Failure, label, target}, {
    nodePath, scriptPath, env = {}, onEvent = () => {}, onExit = () => {}, log = () => {},
    helloTimeoutMs = 15000, requestTimeoutMs = 120000, allowWrites = true,
  } = {}) {
    this.kind = kind;
    this.expectedProtocol = protocol;
    this.Failure = Failure;
    this.prefix = kind + '-local';
    this.label = label;
    this.target = target;
    this.nodePath = nodePath;
    this.scriptPath = scriptPath;
    this.env = env;
    this.onEvent = onEvent;
    this.onExit = onExit;
    this.log = log;
    this.helloTimeoutMs = helloTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.allowWrites = allowWrites !== false;
    this.generation = 0;
    this.active = false;
    this.child = null;
    this.childGeneration = 0;
    this.stopping = false;
    this.entering = null;
    this.enteringGeneration = 0;
    this.exitingToken = null;
    this.nextId = 0;
    this.pending = new Map();
    this.subscribed = new Set();
    this.protocol = '';
    this.methods = [];
    this.writeEnabled = false;
  }

  assertActive() {
    if (!this.active || !this.child) {
      throw new this.Failure(`${this.label} 未连接：请先在左上角选择 ${this.target} 进入本机模式`, this.prefix + '/not-active');
    }
  }

  async enter() {
    if (this.active) return this.connectionInfo();
    // exit() bumps generation, so an entering promise from before the exit
    // is stale: never reuse it for a post-exit enter, or the new caller gets
    // the old attempt's "已关闭" rejection instead of a fresh handshake.
    if (this.entering && this.enteringGeneration === this.generation && !this.stopping) return this.entering;
    let promise;
    promise = this.doEnter().finally(() => {
      if (this.entering === promise) { this.entering = null; this.enteringGeneration = 0; }
    });
    this.entering = promise;
    this.enteringGeneration = this.generation;
    return promise;
  }

  async doEnter() {
    if (!this.scriptPath || !this.nodePath) {
      throw new this.Failure(`当前安装使用网关连接 ${this.target}`, this.prefix + '/not-installed');
    }
    const generation = ++this.generation;
    this.stopping = false;
    const token = randomUUID();
    let child;
    try {
      child = spawn(this.nodePath, [this.scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          ...this.env,
          ...this.spawnEnv(token),
        },
      });
    } catch (error) {
      throw new this.Failure(`${this.label} 边车启动失败：${error?.message || error}`);
    }
    this.child = child;
    this.childGeneration = generation;
    // Subscriptions belong to the previous child; an in-flight exit already
    // snapshotted its own list before awaiting, so starting clean is safe.
    this.subscribed.clear();
    this.wireChild(child, generation);
    let hello;
    try {
      hello = await this.requestRaw('hello', { token }, this.helloTimeoutMs, generation);
      if (hello?.protocol !== this.expectedProtocol) {
        throw new this.Failure(`${this.label} 边车协议不兼容：${String(hello?.protocol || '无')}`, this.prefix + '/incompatible');
      }
    } catch (error) {
      // Only clear the shared child slots if they still point at this
      // attempt's child; a post-exit re-enter may already own them.
      if (this.child === child) {
        this.child = null;
        this.childGeneration = 0;
      }
      try { child.kill(); } catch { /* already gone */ }
      if (error instanceof this.Failure && error.code === this.prefix + '/incompatible') throw error;
      throw new this.Failure(`${this.label} 边车握手失败：${error?.message || error}`, error instanceof this.Failure ? error.code : this.prefix + '/unavailable');
    }
    if (this.childGeneration !== generation || this.child !== child) {
      try { child.kill(); } catch { /* already gone */ }
      throw new this.Failure(`${this.label} 边车已退出，请重新选择 ${this.target} 进入本机模式`);
    }
    this.protocol = hello.protocol;
    this.methods = Array.isArray(hello.methods) ? hello.methods : [];
    this.writeEnabled = hello.writeEnabled === true;
    this.active = true;
    return this.connectionInfo();
  }

  connectionInfo() {
    return { generation: this.generation, protocol: this.protocol, methods: this.methods, writeEnabled: this.writeEnabled };
  }

  wireChild(child, generation) {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    child.stdout?.on('data', chunk => {
      buffer += decoder.write(chunk);
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        this.handleFrame(frame, generation);
      }
    });
    child.stderr?.on('data', chunk => {
      const text = String(chunk).trim();
      if (text) this.log(`local-${this.kind} sidecar: ${text.slice(0, 500)}`);
    });
    child.once('error', error => {
      this.log(`local-${this.kind} spawn error: ${error?.message || error}`);
      this.handleChildExit(generation, null, null, error);
    });
    child.once('exit', (code, signal) => this.handleChildExit(generation, code, signal, null));
  }

  handleFrame(frame, generation) {
    if (generation !== this.childGeneration) return;
    if (frame?.type === 'event' && frame.event && typeof frame.event === 'object') {
      if (!this.stopping) this.onEvent({ type: 'event', generation, event: frame.event });
      return;
    }
    const id = frame?.id;
    if (id === undefined || id === null) return;
    const pending = this.pending.get(String(id));
    if (!pending || pending.generation !== generation) return;
    this.pending.delete(String(id));
    clearTimeout(pending.timer);
    if (frame.ok === true) pending.resolve(frame.value ?? null);
    else {
      const message = frame.error?.message || `${this.label} 请求失败`;
      const code = typeof frame.error?.code === 'string' && frame.error.code ? frame.error.code : this.prefix + '/rejected';
      pending.reject(new this.Failure(message, code));
    }
  }

  handleChildExit(generation, code, signal, error) {
    if (generation !== this.childGeneration) return;
    const wasActive = this.active;
    this.active = false;
    this.child = null;
    this.childGeneration = 0;
    this.subscribed.clear();
    // Entries from an older child are owned by that child's exit path.
    for (const [id, pending] of [...this.pending]) {
      if (pending.generation !== generation) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(WRITE_METHODS.has(pending.method)
        ? this.uncertain(pending.method, '边车已退出，请求可能已到达本机执行器')
        : new this.Failure(`${this.label} 边车已退出：${error?.message || `exit ${code ?? signal ?? 'unknown'}`}`, this.prefix + '/exited'));
    }
    if (!this.stopping && wasActive) {
      this.generation += 1;
      this.onExit({ generation, code: code ?? null, message: error?.message || `${this.label} 边车已退出` });
    }
  }

  requestRaw(method, params, timeoutMs, generation) {
    const child = this.child;
    if (!child || childGenerationMismatch(this, generation)) {
      return Promise.reject(new this.Failure(`${this.label} 边车未启动`, this.prefix + '/not-active'));
    }
    const id = String(++this.nextId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(WRITE_METHODS.has(method)
          ? this.uncertain(method, `等待超过 ${Math.round(timeoutMs / 1000)} 秒未返回`)
          : new this.Failure(`${this.label} ${method} 请求超时`, this.prefix + '/timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method, generation: this.childGeneration });
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, error => {
          if (!error) return;
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          reject(WRITE_METHODS.has(method)
            ? this.uncertain(method, error.message)
            : new this.Failure(`${this.label} ${method} 写入失败：${error.message}`, this.prefix + '/exited'));
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(WRITE_METHODS.has(method)
          ? this.uncertain(method, error?.message || String(error))
          : error);
      }
    });
  }

  async call(method, params = {}) {
    this.assertActive();
    if (!LOCAL_METHODS.includes(method)) {
      throw new this.Failure(`${this.label} 不支持的方法：${String(method || '')}`, this.prefix + '/unknown-method');
    }
    const generation = this.generation;
    const value = await this.requestRaw(method, params ?? {}, this.requestTimeoutMs, generation);
    // The episode ended while awaiting; do not record this reply's
    // subscription on the next episode's child.
    if (generation !== this.generation || this.childGeneration !== generation) return value;
    if (method === 'subscribe' || method === 'open') {
      const threadId = typeof params?.threadId === 'string' ? params.threadId : typeof params?.sessionId === 'string' ? params.sessionId : '';
      if (threadId && (method === 'subscribe' || params?.subscribe === true)) this.subscribed.add(threadId);
    }
    if (method === 'create' && this.kind === 'agent' && typeof value?.threadId === 'string' && value.threadId) this.subscribed.add(value.threadId);
    if (method === 'unsubscribe') {
      const threadId = typeof params?.threadId === 'string' ? params.threadId : '';
      if (threadId) this.subscribed.delete(threadId);
    }
    return value;
  }

  async subscribe(threadId) {
    return this.call('subscribe', { threadId });
  }

  async unsubscribe(threadId) {
    return this.call('unsubscribe', { threadId });
  }

  async exit() {
    this.generation += 1;
    this.active = false;
    this.stopping = true;
    const exitToken = (this.exitingToken = {});
    const child = this.child;
    const generation = this.childGeneration;
    // Best-effort local unsubscribe first; killing the sidecar is the real
    // unsubscribe. Never let a hung sidecar block leaving the scope.
    if (child && this.subscribed.size) {
      const unsubscribes = [...this.subscribed].map(threadId =>
        this.requestRaw('unsubscribe', { threadId }, 800, generation).catch(() => {}));
      await Promise.race([Promise.allSettled(unsubscribes), new Promise(resolve => setTimeout(resolve, 900))]);
    }
    // Only this child's pending entries belong to this exit. A re-enter
    // during the unsubscribe await owns newer entries (its hello included)
    // and must not be rejected or cleared here.
    for (const [id, pending] of [...this.pending]) {
      if (pending.generation !== generation) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(WRITE_METHODS.has(pending.method)
        ? this.uncertain(pending.method, '边车已关闭，请求可能已到达本机执行器')
        : new this.Failure(`${this.label} 边车已关闭`, this.prefix + '/exited'));
    }
    if (child && this.child === child && this.childGeneration === generation) {
      this.subscribed.clear();
      this.child = null;
      this.childGeneration = 0;
    }
    if (child) {
      try { child.stdin.end(); } catch { /* already closed */ }
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 1500);
      killTimer.unref?.();
    }
    if (this.exitingToken === exitToken) {
      this.exitingToken = null;
      this.stopping = false;
    }
  }
}

function childGenerationMismatch(host, generation) {
  return generation !== undefined && generation !== host.childGeneration;
}
