import { existsSync } from 'node:fs';
import path from 'node:path';
import { CodexAppServerClient, type CodexConnectionState } from './appServerClient.js';
import { AgentHostClient, readAgentHostInfo } from '../services/agentHostProtocol.js';
import { appHome } from '../services/paths.js';

type CodexStatus = Awaited<ReturnType<CodexAppServerClient['status']>>;

type HostEvent = {
  kind?: string;
  message?: unknown;
  state?: CodexConnectionState;
  connected?: boolean;
  code?: unknown;
  context?: unknown;
  text?: string;
  event?: unknown;
  line?: string;
};

/**
 * 网关侧的 CodexAppServerClient 远程替身：执行留在本机 codexHost 进程
 * （scope `codex`），网关断开/重启只断这条 loopback 链路。接口与事件同
 * CodexAppServerClient，SessionManager 与各路由无需区分。
 *
 * 不确定语义：链路断开时在途请求以“结果待确认”拒绝且绝不自动重发，
 * 与直连客户端断线时的拒绝一致；恢复后事件按 seq 重放、ready 重新
 * 通知订阅方按同一 thread/turn 身份续订（LoadedThreadSubscriptions）。
 */
export class RemoteCodexAppServerClient extends CodexAppServerClient {
  private readonly client: AgentHostClient;
  private hostState: CodexConnectionState = { shared: false, generation: 0, initialized: false };
  private generation = 0;
  private approvalConnected = false;
  private remoteMalformedMessages = 0;
  private remoteLastMalformedAt: string | null = null;
  private closed = false;
  // enabled.json presence is polled with status reads; a 1s TTL keeps the
  // steady path off disk and disconnect/close invalidate it immediately.
  private bridgeConfiguredCache: { at: number; value: boolean } | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor() {
    super();
    this.client = new AgentHostClient(
      event => this.handleHostEvent(event as HostEvent),
      () => {},
      () => {},
      () => this.handleDisconnect(),
      'codex',
      () => void this.refreshState(),
    );
  }

  override connectionState(): CodexConnectionState {
    return {
      shared: this.hostState.shared,
      generation: this.generation,
      initialized: this.hostState.initialized && this.client.connected,
    };
  }

  override async request(method: string, params: unknown): Promise<unknown> {
    const pending = this.client.request('request', [method, params]);
    pending.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Codex app-server 请求超时：${method}`)), 70000);
        }),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.client.connected && !/请求超时/.test(message)) {
        throw new Error(`Codex 执行器连接已断开，发送结果待确认：${method}`);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  override notify(method: string, params: unknown): void {
    if (!this.client.connected) throw new Error('Codex app-server 未启动');
    void this.client.request('notify', [method, params]).catch(() => {});
  }

  override async respond(id: number | string, result: unknown): Promise<void> {
    if (!this.client.connected) {
      throw new Error(typeof id === 'string' && id.startsWith('desktop:')
        ? '桌面审批连接已断开，请稍后重试'
        : 'Codex app-server 未启动');
    }
    await this.client.request('respond', [id, result]);
  }

  override async respondError(id: number | string, code: number, message: string): Promise<void> {
    if (!this.client.connected) throw new Error('Codex 执行器连接已断开');
    let timer:NodeJS.Timeout|undefined;
    try{
      await Promise.race([
        this.client.request('respondError',[id,code,message]),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Codex 错误回执超时')),5000);}),
      ]);
    }finally{clearTimeout(timer);}
  }

  override async start(): Promise<void> {
    this.closed = false;
    await this.client.connect();
    this.hostState = await this.client.request('start', []) as CodexConnectionState;
  }

  override async startFromUser(): Promise<void> {
    this.closed = false;
    await this.client.connect();
    this.hostState = await this.client.request('startFromUser', []) as CodexConnectionState;
  }

  override async restart(): Promise<void> {
    await this.client.connect();
    this.hostState = await this.client.request('restart', []) as CodexConnectionState;
  }

  /**
   * stop() 只断开本客户端到共享执行者的链路(同 close),绝不向共享 host
   * 发送 stop —— 网关关闭/重启因此不影响桌面端正在用的执行者。
   * 用户主动明确停止后端是单独命令,走 stopHost()。
   */
  override async stop(): Promise<void> {
    this.close();
  }

  /** 显式命令: 停止共享 codexHost 的执行者(桌面/网关任一端主动发出)。 */
  async stopHost(): Promise<void> {
    if (!this.client.connected) return;
    await this.client.request('stop', []);
  }

  /** 只断网关到本机执行入口的链路；执行者继续运行，桌面端不受影响。 */
  close(): void {
    this.closed = true;
    this.bridgeConfiguredCache = null;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.approvalConnected = false;
    this.client.close();
  }

  override async status(): Promise<CodexStatus> {
    if (!this.client.connected) {
      await this.client.connectExisting().catch(() => {});
    }
    if (!this.client.connected) {
      return {
        cliVersion: null,
        cliAvailable: false,
        running: false,
        transport: this.hostState.shared ? 'desktop' : 'managed',
        initialized: false,
        initializedAt: null,
        pendingRequests: 0,
        startedAt: null,
        lastExitCode: null,
        lastError: 'Codex 本机执行入口未连接',
        malformedMessages: this.remoteMalformedMessages,
        lastMalformedAt: this.remoteLastMalformedAt,
        autoRestartEnabled: false,
        restartAttempts: 0,
        nextRestartAt: null,
        lastRestartAt: null,
      };
    }
    return await this.client.request('status', []) as CodexStatus;
  }

  override compatibilityStats(): { malformedMessages: number; lastMalformedAt: string | null } {
    return { malformedMessages: this.remoteMalformedMessages, lastMalformedAt: this.remoteLastMalformedAt };
  }

  override async readDesktopApprovalStatus() {
    // Older shared executors only report the socket state on request.
    if (this.client.connected && this.client.outdated) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const status = await Promise.race([
          this.client.request('desktopApprovalStatus', []) as Promise<{ connected: boolean }>,
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500); }),
        ]);
        if (status && this.client.connected) this.approvalConnected = status.connected;
      } catch { /* use the last handshake or disconnect state */ }
      finally { clearTimeout(timer); }
    }
    return this.desktopApprovalStatus();
  }

  override desktopApprovalStatus(): { bridgeConfigured: boolean; connected: boolean } {
    const now = Date.now();
    if (!this.bridgeConfiguredCache || now - this.bridgeConfiguredCache.at >= 1000) {
      this.bridgeConfiguredCache = { at: now, value: existsSync(path.join(appHome(), 'desktop-bridge', 'enabled.json')) };
    }
    return {
      bridgeConfigured: this.bridgeConfiguredCache.value,
      connected: this.client.connected && this.approvalConnected,
    };
  }

  private handleHostEvent(event: HostEvent): void {
    switch (event.kind) {
      case 'notification':
        this.emit('notification', event.message);
        break;
      case 'serverRequest':
        this.emit('serverRequest', event.message);
        break;
      case 'ready':
        if (event.state) this.hostState = event.state;
        this.announceReady();
        break;
      case 'approvalStatus':
        this.approvalConnected = event.connected === true;
        break;
      case 'exit':
        this.hostState = { ...this.hostState, initialized: false };
        this.emit('exit', event.code ?? null, event.context);
        break;
      case 'stderr':
        this.emit('stderr', event.text ?? '');
        break;
      case 'processError':
        this.emit('processError', new Error(typeof event.message === 'string' ? event.message : String(event.message ?? 'Codex app-server 错误')));
        break;
      case 'autorestart':
        this.emit('autorestart', event.event);
        break;
      case 'autorestarted':
        this.emit('autorestarted', event.event);
        break;
      case 'malformed':
        this.remoteMalformedMessages += 1;
        this.remoteLastMalformedAt = new Date().toISOString();
        this.emit('malformed', event.line ?? '');
        break;
    }
  }

  private announceReady(): void {
    if (!this.hostState.initialized || !this.client.connected) return;
    this.generation += 1;
    this.emit('ready', this.connectionState());
  }

  private async refreshState(): Promise<void> {
    if (this.closed || !this.client.connected) return;
    try {
      const [state, approval] = await Promise.all([
        this.client.request('connectionState', []) as Promise<CodexConnectionState>,
        this.client.request('desktopApprovalStatus', []) as Promise<{ connected: boolean }>,
      ]);
      if (this.closed || !this.client.connected) return;
      this.hostState = state;
      this.approvalConnected = approval.connected === true;
      if (state.initialized) this.announceReady();
    } catch { /* 下一次 ready/重连会再刷新 */ }
  }

  private handleDisconnect(): void {
    this.bridgeConfiguredCache = null;
    this.approvalConnected = false;
    if (this.closed) return;
    this.emit('exit', null, { shared: true });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.client.connect().catch(() => this.scheduleReconnect());
    }, 2000);
    this.reconnectTimer.unref();
  }
}

/**
 * 网关的 Codex 客户端选择：默认远程替身（单一执行者在 codexHost）。
 * 显式 CODEX_MOBILE_CONTROL_CODEX_HOST=0 且尚无 codex 执行入口信息
 * 文件时才直连；已有入口信息时仍走远程，避免桌面端已启动的执行者
 * 之外再产生第二个可执行同一会话的 AppServer。
 */
export function createGatewayCodexClient(): CodexAppServerClient {
  const optedOut = process.env.CODEX_MOBILE_CONTROL_CODEX_HOST === '0';
  if (optedOut && !readAgentHostInfo('codex')) return new CodexAppServerClient();
  return new RemoteCodexAppServerClient();
}
