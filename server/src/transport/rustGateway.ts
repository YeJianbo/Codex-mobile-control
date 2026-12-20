import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeSync } from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { FastifyServerFactory } from 'fastify';
import {RUST_DIRECT_REQUEST_HEADER,verifiedDirectRead,verifiedPublicProxy,verifiedWebSession,verifiedWsTicket} from '../routes/auth.js';
import { constantTimeEquals } from '../services/constantTimeEquals.js';
import { appHome } from '../services/paths.js';
import { codexGoalFile } from '../services/codexGoals.js';

export const RUST_GATEWAY_SECRET_HEADER = 'x-cmc-core-secret';
export const RUST_GATEWAY_IP_HEADER = 'x-cmc-core-ip';
const CORE_HEADER_PREFIX = 'x-cmc-core-';
const DIRECT_NONCE_PATTERN = /^[0-9a-f]{16}$/;

export type RustGatewayTls = {
  certPath: string;
  keyPath: string;
};

export type RustGatewayStartOptions = {
  host: string;
  port: number;
  upstreamPort: number;
  publicProxySecret?: string;
  downloadsDir?: string;
  desktopIndexFile?: string;
  stateStoreFile?: string;
  crossHarnessFile?: string;
  workflowDagFile?: string;
  commandReceiptsFile?: string;
  tls?: RustGatewayTls;
};

export type RustGatewayOptions = {
  binaryPath: string;
  /** The public connection was TLS; Rust terminated it before forwarding. */
  encrypted?: boolean;
  readyTimeoutMs?: number;
  onLog?: (line: string) => void;
  onError?: (message: string) => void;
};

export function rustGatewayBinaryPath(): string {
  // Both src/transport (tsx dev) and dist/transport (built) sit two levels
  // below server/, so server/dist/services/cmc-gateway[.exe] is the one
  // binary path in either mode.
  const serverRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
  return path.join(serverRoot, 'dist', 'services', process.platform === 'win32' ? 'cmc-gateway.exe' : 'cmc-gateway');
}

export function resolveRustGatewayBinary(): string | undefined {
  const binaryPath = rustGatewayBinaryPath();
  return existsSync(binaryPath) ? binaryPath : undefined;
}

export function generateRustGatewaySecret(): string {
  return randomBytes(32).toString('hex');
}

function normalizeCoreIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim();
  if (!ip || ip.includes(',') || /\s/.test(ip)) return null;
  if (ip.startsWith('[')) {
    const closing = ip.indexOf(']');
    if (closing <= 0) return null;
    const suffix = ip.slice(closing + 1);
    if (suffix && !/^:\d{1,5}$/.test(suffix)) return null;
    ip = ip.slice(1, closing);
  } else {
    const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(ip);
    if (ipv4WithPort) ip = ipv4WithPort[1]!;
  }
  const bare = ip.split('%')[0]!;
  return isIP(bare) !== 0 ? ip : null;
}

function isLoopbackAddress(raw: string | undefined): boolean {
  if (!raw) return false;
  let address = raw.split('%')[0]!.toLowerCase();
  if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) address = address.slice(7);
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'));
}

function stripCoreHeaders(request: IncomingMessage): void {
  for (const name of Object.keys(request.headers)) {
    if (name.toLowerCase().startsWith(CORE_HEADER_PREFIX)) delete request.headers[name];
  }
  if (Array.isArray(request.rawHeaders)) {
    const kept: string[] = [];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index]!;
      if (name.toLowerCase().startsWith(CORE_HEADER_PREFIX)) continue;
      kept.push(name, request.rawHeaders[index + 1] ?? '');
    }
    request.rawHeaders = kept;
  }
}

function rejectHttpResponse(response: ServerResponse): void {
  try {
    if (!response.headersSent) {
      response.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': '9',
        Connection: 'close',
      });
    }
    response.end('Forbidden');
  } catch {
    try { response.destroy(); } catch { /* socket already gone */ }
  }
}

function rejectUpgradeSocket(socket: Duplex): void {
  try {
    socket.end(
      'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 9\r\nConnection: close\r\n\r\nForbidden',
    );
  } catch {
    try { socket.destroy(); } catch { /* socket already gone */ }
  }
}

export function createRustGatewayServerFactory(options: {
  secret: string;
  encrypted?: boolean;
}): FastifyServerFactory<http.Server> {
  const { secret } = options;
  const defaultEncrypted = options.encrypted === true;
  // A socket that already passed once carries the restored client address;
  // its peer check must not be re-run against that restored value.
  const validatedSockets = new WeakSet<object>();

  const validate = (request: IncomingMessage): boolean => {
    const socket = request.socket as unknown as Record<string, unknown>;
    const supplied = request.headers[RUST_GATEWAY_SECRET_HEADER];
    if (typeof supplied !== 'string' || !supplied || !constantTimeEquals(supplied, secret)) return false;

    const ip = normalizeCoreIp(request.headers[RUST_GATEWAY_IP_HEADER]);
    if (!ip) return false;

    if (!validatedSockets.has(socket) && !isLoopbackAddress(request.socket.remoteAddress)) return false;

    const encrypted = defaultEncrypted;
    // An older or misconfigured forwarder must not silently turn a proxy
    // credential into a loopback request. Rust consumes it before forwarding.
    const proxy=request.headers['x-cmc-core-public'];
    if(request.headers['x-public-proxy-secret']!==undefined || (proxy!==undefined && proxy!=='1'))return false;
    const session=request.headers['x-cmc-core-session'];
    const ticket=request.headers['x-cmc-core-ticket'];
    const direct=request.headers[RUST_DIRECT_REQUEST_HEADER];
    stripCoreHeaders(request);
    try {
      if(typeof session==='string')Object.defineProperty(request.headers,verifiedWebSession,{value:JSON.parse(session)});
      if(typeof ticket==='string')Object.defineProperty(request.headers,verifiedWsTicket,{value:JSON.parse(ticket),configurable:true});
      if(typeof direct==='string'&&DIRECT_NONCE_PATTERN.test(direct))Object.defineProperty(request.headers,verifiedDirectRead,{value:direct});
    }catch{return false;}
    if(proxy==='1')Object.defineProperty(request.headers,verifiedPublicProxy,{value:true,enumerable:true});

    try {
      Object.defineProperty(socket, 'remoteAddress', {
        value: ip,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } catch {
      // Without the real client address the restored socket would keep the
      // loopback upstream address and local-only checks could be bypassed.
      return false;
    }
    try {
      Object.defineProperty(socket, 'encrypted', {
        value: encrypted,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } catch { /* remoteAddress is the security-bearing restoration */ }

    validatedSockets.add(socket);
    return true;
  };

  return (handler, opts) => {
    const server = http.createServer();
    const assignIfNumber = (name: string, value: unknown) => {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        (server as unknown as Record<string, unknown>)[name] = value;
      }
    };
    assignIfNumber('keepAliveTimeout', opts.keepAliveTimeout);
    assignIfNumber('requestTimeout', opts.requestTimeout);
    if (typeof opts.connectionTimeout === 'number' && Number.isFinite(opts.connectionTimeout) && opts.connectionTimeout > 0) {
      server.setTimeout(opts.connectionTimeout);
    }
    if (typeof opts.maxRequestsPerSocket === 'number' && opts.maxRequestsPerSocket > 0) {
      assignIfNumber('maxRequestsPerSocket', opts.maxRequestsPerSocket);
    }

    const originalEmit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
    server.emit = ((event: string | symbol, ...args: unknown[]) => {
      if (event === 'request' || event === 'checkContinue') {
        const [request, response] = args as [IncomingMessage, ServerResponse];
        if (!validate(request)) {
          rejectHttpResponse(response);
          return true;
        }
      } else if (event === 'upgrade' || event === 'connect') {
        const [request, socket] = args as [IncomingMessage, Duplex];
        if (!validate(request)) {
          rejectUpgradeSocket(socket);
          return true;
        }
      }
      return originalEmit(event, ...args);
    }) as typeof server.emit;

    server.on('request', handler);
    return server;
  };
}

const MAX_PENDING_PRIVATE_REQUESTS = 256;
const PRIVATE_REQUEST_TIMEOUT_MS = 1500;
export class WebAuthUnavailable extends Error {
  readonly statusCode = 503;
  constructor() { super('网关认证服务暂不可用'); }
}

type PendingPrivateRequest = {
  kind: 'proof' | 'auth';
  generation: number;
  succeed: (value: unknown) => void;
  fail: () => void;
};

export class RustGateway {
  readonly binaryPath: string;
  readonly secret: string;
  readonly serverFactory: FastifyServerFactory<http.Server>;

  private readonly encrypted: boolean;
  private readonly readyTimeoutMs: number;
  private readonly onLog?: (line: string) => void;
  private readonly onError?: (message: string) => void;

  private child: ChildProcess | undefined;
  private exitPromise: Promise<void> | undefined;
  private closing = false;
  private processExitListening = false;
  private sessionGeneration = 0;
  private readyGeneration = -1;
  private listenerPin = '';
  get certificateSha256(): string { return this.listenerPin; }
  get authGeneration(): number {
    if (
      this.closing ||
      !this.child ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null ||
      this.readyGeneration < 0 ||
      this.readyGeneration !== this.sessionGeneration
    ) return -1;
    return this.readyGeneration;
  }
  private nextPrivateId = 1;
  private readonly pendingPrivate = new Map<number, PendingPrivateRequest>();

  constructor(options: RustGatewayOptions) {
    this.binaryPath = options.binaryPath;
    this.secret = generateRustGatewaySecret();
    this.encrypted = options.encrypted === true;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 10000;
    this.onLog = options.onLog;
    this.onError = options.onError;
    this.serverFactory = createRustGatewayServerFactory({ secret: this.secret, encrypted: this.encrypted });
  }

  private report(message: string): void {
    if (this.onError) {
      this.onError(message);
      return;
    }
    try { writeSync(2, `[rust-gateway] ${message}\n`); } catch { /* stderr unavailable */ }
  }

  private forwardLine(line: string): void {
    if (this.onLog) {
      this.onLog(line);
      return;
    }
    try { writeSync(2, `[rust-gateway] ${line}\n`); } catch { /* stderr unavailable */ }
  }

  private handleProcessExit = (): void => {
    try { this.child?.stdin?.end(); } catch { /* child already gone */ }
    try { this.child?.kill(); } catch { /* child already gone */ }
  };

  private failPrivateGeneration(generation: number): void {
    if (this.readyGeneration === generation) this.readyGeneration = -1;
    for (const pending of [...this.pendingPrivate.values()]) {
      if (pending.generation === generation) pending.fail();
    }
  }

  private containsPrivateResponseKey(line: string): boolean {
    return line.includes('"authId"') || line.includes('"proofId"');
  }

  private handlePrivateResponseLine(line: string, generation: number): boolean {
    // Auth/proof responses (valid or not) must never reach the log sink.
    if (!this.containsPrivateResponseKey(line)) return false;
    if (!line.startsWith('{')) return true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return true;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return true;
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);
    const isCurrent = (pending: PendingPrivateRequest): boolean =>
      pending.generation === generation &&
      generation === this.sessionGeneration &&
      this.readyGeneration === generation;
    if (!has('authId') && has('proofId') && has('ok') && keys.length === 2) {
      const proofId = record.proofId;
      const ok = record.ok;
      if (typeof proofId === 'number' && Number.isSafeInteger(proofId) && proofId > 0 && typeof ok === 'boolean') {
        const pending = this.pendingPrivate.get(proofId);
        if (pending && pending.kind === 'proof' && isCurrent(pending)) pending.succeed(ok);
      }
      return true;
    }
    if (!has('proofId') && has('authId') && has('result') && keys.length === 2) {
      const authId = record.authId;
      if (typeof authId === 'number' && Number.isSafeInteger(authId) && authId > 0) {
        const pending = this.pendingPrivate.get(authId);
        if (pending && pending.kind === 'auth' && isCurrent(pending)) pending.succeed(record.result);
      }
      return true;
    }
    return true;
  }

  private requestPrivate(
    kind: PendingPrivateRequest['kind'],
    buildPayload: (id: number) => Record<string, unknown>,
  ): Promise<unknown> {
    const preconditionFail = (): Promise<unknown> =>
      kind === 'proof' ? Promise.resolve(false) : Promise.reject(new WebAuthUnavailable());
    const generation = this.sessionGeneration;
    const child = this.child;
    if (
      this.closing ||
      !child ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      this.readyGeneration !== generation
    ) return preconditionFail();
    const stdin = child.stdin;
    if (
      !stdin ||
      stdin.destroyed ||
      !stdin.writable ||
      stdin.writableEnded ||
      // Timed-out writes can still be buffered if the native pipe has stalled.
      stdin.writableLength >= 2 * 1024 * 1024 ||
      this.pendingPrivate.size >= MAX_PENDING_PRIVATE_REQUESTS
    ) return preconditionFail();

    const id = this.nextPrivateId++;
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const succeed = (value: unknown): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const entry = this.pendingPrivate.get(id);
        if (entry?.succeed === succeed) this.pendingPrivate.delete(id);
        resolve(value);
      };
      const settleFail = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const entry = this.pendingPrivate.get(id);
        if (entry?.fail === settleFail) this.pendingPrivate.delete(id);
        if (kind === 'proof') resolve(false);
        else reject(new WebAuthUnavailable());
      };
      timer = setTimeout(settleFail, PRIVATE_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pendingPrivate.set(id, { kind, generation, succeed, fail: settleFail });

      let line: string;
      try {
        line = `${JSON.stringify(buildPayload(id))}\n`;
      } catch {
        settleFail();
        return;
      }
      try {
        stdin.write(line, error => {
          if (error) this.failPrivateGeneration(generation);
        });
      } catch {
        this.failPrivateGeneration(generation);
      }
    });
  }

  verifyDeviceProof(input: {
    certificate: string;
    method: string;
    target: string;
    time: string;
    nonce: string;
    signature: string;
  }): Promise<boolean> {
    return this.requestPrivate('proof', proofId => ({
      proofId,
      certificate: input.certificate,
      method: input.method,
      target: input.target,
      time: input.time,
      nonce: input.nonce,
      signature: input.signature,
    })).then(value => value === true, () => false);
  }

  webAuth(input: Record<string, unknown>): Promise<unknown> {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return Promise.reject(new WebAuthUnavailable());
    }
    return this.requestPrivate('auth', authId => ({ ...input, authId }));
  }

  async start(options: RustGatewayStartOptions): Promise<void> {
    if (this.child) throw new Error('Rust 网关子进程已经启动');
    this.closing = false;
    const generation = ++this.sessionGeneration;
    this.readyGeneration = -1;
    for (const pending of [...this.pendingPrivate.values()]) pending.fail();

    const payload: Record<string, unknown> = {
      host: options.host,
      port: options.port,
      upstreamPort: options.upstreamPort,
      workerPid: process.pid,
      codexGoalFile: path.resolve(codexGoalFile()),
      probeLog: path.join(appHome(), 'gateway-probes.log'),
      publicProxySecret: options.publicProxySecret,
      downloadsDir: options.downloadsDir ?? fileURLToPath(new URL('../../public/downloads/', import.meta.url)),
      uploadsDir: path.join(appHome(), 'uploads'),
      serverRoot: path.resolve(fileURLToPath(new URL('../../', import.meta.url))),
      secret: this.secret,
    };
    if (options.desktopIndexFile !== undefined) payload.desktopIndexFile = options.desktopIndexFile;
    payload.stateStoreFile = options.stateStoreFile ?? path.join(appHome(), 'state.sqlite');
    payload.crossHarnessFile = options.crossHarnessFile ?? path.join(appHome(), 'cross-harness.sqlite');
    payload.workflowDagFile = path.resolve(options.workflowDagFile ?? path.join(appHome(), 'workflow-dag.sqlite'));
    payload.commandReceiptsFile = path.resolve(options.commandReceiptsFile ?? path.join(appHome(), 'command-receipts.sqlite'));
    if (options.tls) {
      payload.certPath = path.resolve(options.tls.certPath);
      payload.keyPath = path.resolve(options.tls.keyPath);
    }

    let child: ChildProcess;
    try {
      child = spawn(this.binaryPath, [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      this.failPrivateGeneration(generation);
      throw error;
    }
    this.child = child;
    child.stdin?.on('error', () => {
      this.failPrivateGeneration(generation);
    });
    child.stdin?.on('close', () => {
      this.failPrivateGeneration(generation);
    });

    let resolveExit!: () => void;
    this.exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });
    let ready = false;
    let certificatePin = "";
    let startupError: Error | undefined;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    // A failed startup is also surfaced through the await below; this keeps a
    // rejection that lands while the timeout wins from going unhandled.
    readyPromise.catch(() => {});

    const timer = setTimeout(() => {
      startupError = new Error(`Rust 网关在 ${this.readyTimeoutMs}ms 内未输出 READY`);
      this.failPrivateGeneration(generation);
      try { child.kill(); } catch { /* child already gone */ }
      readyReject(startupError);
    }, this.readyTimeoutMs);
    timer.unref?.();

    let stdoutBuffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!ready && /^TLS-SHA256 [0-9A-F]{64}$/.test(line)) {
          certificatePin = line.slice('TLS-SHA256 '.length);
        } else if (line === 'READY') {
          if (!ready) {
            if (Boolean(options.tls) !== Boolean(certificatePin)) {
              clearTimeout(timer);
              readyReject(new Error('Rust gateway TLS fingerprint mismatch'));
              return;
            }
            if (generation === this.sessionGeneration) this.listenerPin = certificatePin;
            ready = true;
            if (generation === this.sessionGeneration) this.readyGeneration = generation;
            clearTimeout(timer);
            readyResolve();
          }
        } else if (line) {
          if (!this.handlePrivateResponseLine(line, generation)) {
            this.forwardLine(line);
          }
        }
        newline = stdoutBuffer.indexOf('\n');
      }
    });

    let stderrBuffer = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrBuffer += chunk;
      let newline = stderrBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stderrBuffer.slice(0, newline).replace(/\r$/, '');
        stderrBuffer = stderrBuffer.slice(newline + 1);
        if (line && !this.containsPrivateResponseKey(line)) this.forwardLine(line);
        newline = stderrBuffer.indexOf('\n');
      }
    });

    child.once('error', error => {
      this.failPrivateGeneration(generation);
      if (!ready) {
        startupError = error;
        clearTimeout(timer);
        readyReject(error);
      } else if (!this.closing) {
        this.report(`Rust 网关子进程错误：${error.message}`);
      }
    });

    child.once('exit', (code, signal) => {
      this.failPrivateGeneration(generation);
      resolveExit();
      if (this.child === child) this.child = undefined;
      if (!ready) {
        clearTimeout(timer);
        readyReject(startupError ?? new Error(
          `Rust 网关子进程在 READY 前退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`,
        ));
      } else if (!this.closing) {
        this.report(`Rust 网关子进程意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`);
        this.restart(options);
      }
    });

    child.once('close', (code, signal) => {
      this.failPrivateGeneration(generation);
      resolveExit();
      if (this.child === child) this.child = undefined;
      if (!ready) {
        clearTimeout(timer);
        readyReject(startupError ?? new Error(
          `Rust 网关子进程在 READY 前关闭（code=${code ?? 'null'} signal=${signal ?? 'null'}）`,
        ));
      }
    });

    if (!this.processExitListening) process.on('exit', this.handleProcessExit);
    this.processExitListening = true;

    try {
      child.stdin?.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      clearTimeout(timer);
      this.failPrivateGeneration(generation);
      try { child.kill(); } catch { /* child already gone */ }
      throw error;
    }

    try {
      await readyPromise;
    } catch (error) {
      clearTimeout(timer);
      this.failPrivateGeneration(generation);
      try { child.stdin?.end(); } catch { /* child already gone */ }
      try { child.kill(); } catch { /* child already gone */ }
      throw error;
    }
  }

  private restart(options: RustGatewayStartOptions, delay = 1000): void {
    setTimeout(() => {
      if (this.closing || this.child) return;
      void this.start(options).catch(error => {
        this.report(String(error));
        this.restart(options, Math.min(delay * 2, 30000));
      });
    }, delay).unref();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.failPrivateGeneration(this.sessionGeneration);
    const child = this.child;
    if (this.processExitListening) {
      process.removeListener('exit', this.handleProcessExit);
      this.processExitListening = false;
    }
    if (!child) return;
    const exited = this.exitPromise ?? Promise.resolve();
    try { child.stdin?.end(); } catch { /* Rust exits on stdin EOF */ }
    const grace = new Promise<void>(resolve => { setTimeout(resolve, 2000).unref?.(); });
    await Promise.race([exited, grace]);
    if (this.child === child) {
      try { child.kill(); } catch { /* child already gone */ }
      const forceGrace = new Promise<void>(resolve => { setTimeout(resolve, 2000).unref?.(); });
      await Promise.race([exited, forceGrace]);
    }
    if (this.child === child) this.child = undefined;
  }
}

export function createRustGateway(options: RustGatewayOptions): RustGateway {
  return new RustGateway(options);
}
