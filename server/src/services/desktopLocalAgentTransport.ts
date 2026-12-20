/**
 * DSH 桌面壳的非 Codex 本机模式：AgentHost 旁挂边车（与 Codex 边车同协议，
 * 方法表与线协议见 `../codex/desktopLocalTransport.ts`，差异只在下文）。
 *
 * 执行路径（不创建第二个 session 执行器）
 * ---------------------------------------
 * 本模块是第二个 `AgentHostClient`（组）：attach 到网关已经在用的同一批
 * AgentHost（scope 按下述网关规则逐操作选择）。方法面直接转发宿主已有的
 * RPC：models / resume / settings / handle(thread.start|turn.start|
 * turn.interrupt) / steer / resolveApproval / answerQuestions。宿主进程仍是
 * 全机唯一的执行者：ACP/CLI 子进程、会话进程池、审批应答都留在宿主里，边车
 * 不 spawn 任何助手进程、不直连助手原生协议。宿主不存在时 AgentHostClient
 * 的既有单例启动锁会拉起宿主（与网关同一条路径，信息文件里只有一个宿主）。
 *
 * scope 对齐（与网关 `RemoteAgentSessions.forThread` 同行）
 * ---------------------------------------------------------
 * 网关按「主宿主是否 outdated（版本/修订与当前运行时不一致）」二选一：
 * 主宿主当前时全部 AgentHost CLI 的回合都落主 scope ''；主宿主 outdated（旧宿主
 * 仍在排空旧任务）时才落各自独立 scope（与 agent 同名）。边车不能静态钉 scope：
 * 宿主升级前后同一配置的正确 scope 会翻转。auto 模式在边车内复刻该判定——
 * 先连主宿主读其 `outdated`，再按 `resolveLocalAgentScope` 选实际宿主，且本边车
 * 经手创建/见过 turn.started 的会话优先回其创建宿主（owner 优先，与网关一致）。
 * 网关在该模式下已建独立 scope 宿主时边车只是再挂一个客户端；主宿主当前时
 * 边车绝不另拉独立 scope 宿主（杜绝双执行器）。独立 scope 自身过期时，运行中的
 * 回合继续留在原宿主，新回合先 detach 空闲旧宿主并提示重试，待其按空闲计时
 * 自行退出后新一代当前宿主接管（不杀进程）。
 *
 * 三条 harness 的落点
 * -------------------
 * - zcode：执行走 scope 对齐后的宿主；读面除网关 `state.sqlite` 外合并原生
 *   日志来源 `zcodeNativeSessions`（桌面原生会话不在存储账本里）：列表按
 *   网关规则覆盖/剪别名行，历史用原生读 + 存储合并（`mergeZcodeThreadEvents`，
 *   与网关历史入口同源）。桌面运行中的原生会话由宿主内既有守卫拒绝并发回合
 *   （writer_occupied），边车不另行实现。
 * - opencode：无原生来源，列表/历史仍以网关账本为权威；只需 scope 与网关
 *   同行。模型目录与网关 `models()` 同规则：主宿主 outdated 时 zcode 行取
 *   zcode-scope 宿主目录、opencode 行仍取主宿主目录（与网关一致，不自创合并）。
 * - antigravity（AGY）：CLI 与桌面同用 `antigravity-` 前缀，历史来源与执行者
 *   不同。按 `agyDesktopSessions.isDesktopSession` 区分（桌面摘要行存在且无
 *   CLI 轨迹文件＝桌面会话，其执行者在桌面端语言服务里）：桌面会话在列表中
 *   排除、在 open/history/send/cancel/respond 一律在发任何宿主 RPC 前拒绝
 *   （agent-local/desktop-native-thread），避免宿主 CLI 对同一会话再起一个
 *   执行进程；CLI 会话走主 scope 宿主，历史只读 `agent_history`。桌面会话
 *   由桌面原生入口（agy-desktop harness）供给，不在本边车重复实现。
 *
 * 事件：宿主广播给全部客户端。边车只转发已订阅会话的事件（订阅在
 * open/subscribe/create 时登记），未订阅的（含其它助手）不外发；网关侧同一
 * 宿主连接照常收到事件并落 `agent_history`，边车不重复落库、不合成
 * user.message——宿主提交时已发布，边车只做透传桥。
 *
 * 列表/历史（读面，不进宿主）
 * ---------------------------
 * - list/projects：经 Rust `sidebar_state` 的 `local_threads` 快照读取网关
 *   可见账本行（排除 hidden/archived），按 threadAgent 过滤到本实例
 *   allowlist；单项读用同一快照的单 id 模式；zcode 另合并原生列表（见上）。
 *   桌面原生会话（claude-desktop-、Antigravity 桌面）不在此列：它们不在
 *   threads 表里或历史不在 agent_history，分别由桌面原生入口与网关原生
 *   来源供给，本边车明确排除（见 requireThreadId）。
 * - history：复用 storedThreadHistory.readStoredThreadEvents（agent_history
 *   只读窗口，与网关手机端同一份折叠结果），再过 select/coalesce 子集。
 *
 * 写入门控与不确定语义
 * ---------------------
 * create/send/cancel/respond 需构造时 allowWrites=true（边车以
 * CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_ALLOW_WRITES=1 启动），否则
 * agent-local/write-forbidden。写入超时/宿主报错一律按 uncertain 上报
 * （agent-local/uncertain）：调用方必须先看会话、禁止改走网关重发——同一
 * 条 handle 请求可能已在宿主里开始了回合。send 在宿主报告该会话运行中时
 * 走 steer，其余走 handle(turn.start)；steer 失败不回退到 turn.start。
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { AgentHostClient, clearInheritedAgentHostScope, currentHostScope } from './agentHostProtocol.js';
import { appHome } from './paths.js';
import { modelAgent, threadAgent, type Agent } from './agentProtocol.js';
import { canonicalProjectPath } from './projects.js';
import { readStoredThreadEvents } from './storedThreadHistory.js';
import { selectConversationPage, selectConversationTurns } from './codexSessions.js';
import { coalesceMessageDeltas } from './historyEventFold.js';
import {
  agyDesktopThreadIdSnapshotAsync,
  isAgyDesktopThreadAsync,
  knownAgyDesktopThread,
  isZcodeAliasedThread,
  listZcodeNativeThreads,
  readZcodeNativeThread,
  readZcodeNativeHistory,
  seedZcodeAliases,
  revokeZcodeAlias,
} from './desktopLocalAgentProviders.js';
import { rustRead } from './rustRead.js';
import type { GatewayEvent, ThreadRecord } from '../types.js';
import type { PickerModel } from './modelCatalog.js';
import {
  gatewayThreadRowToRecord,
  isExcludedDesktopNativeThread,
  isScopedHarnessAgent,
  resolveHarnessScope,
  targetAgentForThread,
  type GatewayThreadRow,
} from './harnessReader.js';
import { buildLocalProjects, nowIso, optInt, optString, readAttachmentRefs, readRecord, readString, runDesktopLocalSidecar, runDesktopLocalSidecarEntry } from './desktopLocalIpc.js';

export const DESKTOP_LOCAL_AGENT_PROTOCOL = 'desktop-local-agent-stdio-v1';
export const DESKTOP_LOCAL_AGENT_TOKEN_ENV = 'CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_TOKEN';
export const DESKTOP_LOCAL_AGENT_ALLOW_WRITES_ENV = 'CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_ALLOW_WRITES';
export const DESKTOP_LOCAL_AGENT_SCOPE_ENV = 'CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_SCOPE';
export const DESKTOP_LOCAL_AGENT_AGENTS_ENV = 'CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_AGENTS';
export const DESKTOP_LOCAL_AGENT_METHODS = [
  'status', 'list', 'projects', 'models', 'open', 'history',
  'create', 'send', 'cancel', 'subscribe', 'unsubscribe', 'respond',
] as const;
export type DesktopLocalAgentMethod = (typeof DESKTOP_LOCAL_AGENT_METHODS)[number];

/**
 * 本切片支持的助手：会话行以网关状态库为权威（zcode 另合并原生来源）
 * 且回合可经 AgentHost 宿主执行的全部非 Codex harness。
 * - codex：已有 desktopLocalTransport（App Server 面），不在此重复。
 * - deepseek：桌面原生 Host 透传已在适配层生效（nativeEnter/nativeCall），
 *   且桌面自有回合不在宿主账本里；ACP 委派回合亦属宿主内 DshDesktopBridge。
 */
export const LOCAL_AGENT_SUPPORTED: readonly Agent[] = [
  'claude', 'antigravity', 'grok', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp',
];
/** 不在本边车范围内的助手及原因码（供桌面壳在进入前给出明确阻碍，不静默回落网关）。 */
export const LOCAL_AGENT_UNSUPPORTED: Readonly<Record<string, string>> = {
  codex: 'codex 由 desktopLocalTransport（App Server 面）直连，本边车不重复接入',
  deepseek: 'deepseek 由桌面原生 Host 透传接入，桌面回合不在宿主账本内',
};
/**
 * 与网关 `RemoteAgentSessions.forThread` 一致的 scope 选择（纯函数，便于两侧对表测试）：
 * 全部 AgentHost harness（显式成员判定在共享的 `harnessReader`）；主宿主 outdated
 * 时用目标 agent 的独立 scope，其余一律主 scope ''。
 */
export function resolveLocalAgentScope(agent: string, primaryOutdated: boolean): string {
  return resolveHarnessScope(agent, primaryOutdated);
}
const SUPPORTED = new Set<string>(LOCAL_AGENT_SUPPORTED);
const MAX_TEXT_CHARS = 200000;

export class DesktopLocalAgentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** AgentHostClient 的结构子集（DI 便于隔离测试）。`outdated` 为真宿主版本信号，替身可缺省（视为当前）。 */
export type AgentHostPort = {
  request(method: string, params: unknown[]): Promise<unknown>;
  connect(): Promise<void>;
  close(): void;
  readonly connected: boolean;
  readonly runningIds: Set<string>;
  readonly outdated?: boolean;
  restartIfIdle?: () => Promise<void>;
};

/** 按 scope 创建宿主客户端时的回调（与 AgentHostClient 构造参数同构）。 */
export type AgentHostPortHooks = {
  onEvent: (event: unknown) => void;
  onRunning: (ids: string[]) => void;
  onCreated: (requestId: string | undefined, threadId: string) => void;
};
export type AgentHostPortFactory = (scope: string, hooks: AgentHostPortHooks) => AgentHostPort;

export type DesktopLocalAgentProviders = {
  listThreads?: () => Promise<ThreadRecord[]>;
  /** 单会话轻量读（open/create 用，避免全量 listAll）；缺省走 Rust sidebar_state local_threads 单 id 快照。 */
  readThread?: (threadId: string) => Promise<ThreadRecord | undefined>;
  readHistory?: (threadId: string, window: { turns: number } | { count: number }) => Promise<GatewayEvent[]>;
  /** 原生列表来源（当前仅 zcode）；缺省走 desktopLocalAgentProviders 默认实现。 */
  listNativeThreads?: (agent: Agent) => Promise<ThreadRecord[]>;
  readNativeThread?: (threadId:string)=>ThreadRecord|undefined|Promise<ThreadRecord|undefined>;
  /** 原生历史；返回 null 表示该会话不在原生来源，回落存储账本。缺省走默认实现（仅 zcode）。 */
  readNativeHistory?: (threadId: string, window: { turns: number } | { count: number }, owned: boolean) => Promise<GatewayEvent[] | null>;
  /** 单会话桌面原生判定（当前仅 antigravity 桌面会话）；缺省走 agyDesktopSessions 同源判定。旧同步注入面保留。 */
  isDesktopNativeThread?: (threadId: string) => boolean;
  /** 异步单会话桌面原生判定；缺省走 Rust 判定，返回 undefined 表示不确定（写门控拒绝）。 */
  isDesktopNativeThreadAsync?: (threadId: string) => Promise<boolean | undefined>;
  /** 列表过滤的批量桌面会话快照；缺省走批量摘要快照。 */
  listDesktopNativeThreadIds?: () => Promise<readonly string[]>;
  /** 原生列表权威时，存储行是否只是别名行（应剪除）；缺省走 zcodeNativeSessions。 */
  isNativeAliasedThread?: (threadId: string) => boolean;
};

export type DesktopLocalAgentTransportOptions = {
  /**
   * 请求的 AgentHost scope（缺省读 env）。含 zcode/opencode/pi 的实例一律 auto
   * 路由（与网关 outdated 判定同行），该值只记入 status 不决定路由；仅不含
   * 两者的实例在显式非空时按钉 scope（旧配置兼容）。
   */
  scope?: string;
  /** 本实例允许的助手（白名单）；缺失则读 env，都缺失直接报错，不兜底。 */
  agents?: string[];
  /** 注入的单客户端（旧测试面）：作为主 scope 客户端，scope 路由不另建客户端。 */
  client?: AgentHostPort;
  /** 按 scope 建客户端的工厂（auto 路由测试面）；缺省构造真 AgentHostClient。 */
  createClient?: AgentHostPortFactory;
  providers?: DesktopLocalAgentProviders;
  onEvent?: (event: GatewayEvent) => void;
  allowWrites?: boolean;
  /** create 等待宿主 thread-created 的上限（毫秒）。 */
  createdTimeoutMs?: number;
};

function fail(code: string, message: string): never {
  throw new DesktopLocalAgentError(code, message);
}
/** 共用参数/附件校验的失败抛出点：校验失败仍抛本边车的错误类。 */
const invalidArgument = (message: string): never => fail('agent-local/invalid-argument', message);
function resolveAgents(value: string[] | undefined): Agent[] {
  const raw = value ?? (process.env[DESKTOP_LOCAL_AGENT_AGENTS_ENV]?.split(',') ?? []);
  const agents = [...new Set(raw.map(item => item.trim()).filter(Boolean))];
  if (!agents.length) {
    fail('agent-local/not-configured', `本机助手边车未配置助手列表（${DESKTOP_LOCAL_AGENT_AGENTS_ENV}）`);
  }
  for (const agent of agents) {
    if (!SUPPORTED.has(agent)) {
      fail('agent-local/unsupported-agent', `助手 ${agent} 不在本机直连切片内（支持：${LOCAL_AGENT_SUPPORTED.join('、')}），其余路径见模块注释`);
    }
  }
  return agents as Agent[];
}

type LocalAgentSnapshot = {
  threads: ThreadRecord[];
  aliases: [string, string][];
};

/** Rust reads visible threads and ZCode aliases in the same transaction. */
export async function readLocalAgentSnapshot(
  file: string,
  ids?: readonly string[],
): Promise<LocalAgentSnapshot> {
  if (!existsSync(file)) return { threads: [], aliases: [] };
  try {
    const result = await rustRead<{ action?: unknown; rows?: unknown; aliases?: unknown }>('sidebar_state', {
      file,
      action: 'local_threads',
      ...(ids ? { ids: [...ids] } : {}),
    });
    if (!result || result.action !== 'local_threads') return { threads: [], aliases: [] };
    const threads = (Array.isArray(result.rows) ? result.rows : [])
      .map(row => gatewayThreadRowToRecord(row as GatewayThreadRow));
    const aliases: [string, string][] = [];
    if (Array.isArray(result.aliases)) for (const pair of result.aliases) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' && pair[1]) aliases.push([pair[0], pair[1]]);
    }
    // Only a full snapshot can revoke aliases outside the requested IDs.
    if (ids === undefined) {
      seedZcodeAliases(aliases, true);
    } else {
      seedZcodeAliases(aliases);
      const found = new Set(aliases.map(([tid]) => tid));
      for (const id of ids) if (id.startsWith('zcode-') && !found.has(id)) revokeZcodeAlias(id);
    }
    return { threads, aliases };
  } catch { return { threads: [], aliases: [] }; }
}

export class DesktopLocalAgentTransport {
  private readonly stateDb = path.join(appHome(), 'state.sqlite');
  private readonly providers: DesktopLocalAgentProviders;
  /** 请求的 scope（env/构造参数原值）；auto 模式下只作记录，不决定路由。 */
  private readonly requestedScope: string;
  /** 'pinned' = 旧式单 scope 钉扎；'auto' = 与网关 outdated 判定同行的逐操作路由。 */
  readonly scopeMode: 'pinned' | 'auto';
  private readonly pinnedScope: string;
  private readonly agents: Agent[];
  private readonly injectedClient?: AgentHostPort;
  private readonly createClientFactory?: AgentHostPortFactory;
  private readonly ports = new Map<string, AgentHostPort>();
  /** 会话 -> 本边车见其创建/turn.started 的宿主客户端（owner 优先路由）。 */
  private readonly threadOwners = new Map<string, AgentHostPort>();
  /** 审批 -> raised 它的宿主客户端（respond 不得落到别的执行器）。 */
  private readonly approvalOwners = new Map<string, AgentHostPort>();
  private onEvent?: (event: GatewayEvent) => void;
  readonly allowWrites: boolean;
  private disposed = false;
  private readonly subscriptions = new Set<string>();
  private readonly activeTurns = new Map<string, { turnId: string; port: AgentHostPort }>();
  private readonly createdWaiters = new Map<string, { resolve: (threadId: string) => void; reject: (error: Error) => void }>();

  constructor(options: DesktopLocalAgentTransportOptions = {}) {
    this.requestedScope = options.scope ?? process.env[DESKTOP_LOCAL_AGENT_SCOPE_ENV] ?? '';
    if (this.requestedScope && !/^[a-z][a-z0-9-]{0,40}$/.test(this.requestedScope)) {
      fail('agent-local/invalid-scope', `执行器分组无效：${this.requestedScope}`);
    }
    this.agents = resolveAgents(options.agents);
    // 全部 AgentHost harness 都有独立 scope，实例绝不钉 scope：主宿主升级前后
    // 正确 scope 会翻转，钉死会在翻转后连到错误的（甚至另起的）执行器（见模块头）。
    const hasScopedAgent = this.agents.some(agent => isScopedHarnessAgent(agent));
    this.scopeMode = !hasScopedAgent && this.requestedScope ? 'pinned' : 'auto';
    this.pinnedScope = this.scopeMode === 'pinned' ? this.requestedScope : '';
    this.providers = options.providers ?? {};
    this.onEvent = options.onEvent;
    this.allowWrites = options.allowWrites === true;
    this.createdTimeoutMs = options.createdTimeoutMs ?? 15000;
    this.injectedClient = options.client;
    this.createClientFactory = options.createClient;
    if (this.injectedClient) this.ports.set(this.pinnedScope, this.injectedClient);
  }

  private readonly createdTimeoutMs: number;

  setEventSink(sink: ((event: GatewayEvent) => void) | undefined): void {
    this.onEvent = sink;
  }

  /**
   * 订阅过滤：只外发已订阅会话的宿主事件，并顺带维护活动回合/owner/审批表。
   * `port` 为事件来源客户端（auto 路由下由各客户端回调传入）；旧注入面不传时
   * 归属到主 scope 客户端。AGY 桌面会话的 turn.started 不认领 owner——其回合
   * 在桌面端语言服务里执行，宿主永远报不出终态（与网关 track() 同规则）。
   */
  handleHostEvent(event: unknown, port?: AgentHostPort): void {
    if (this.disposed) return;
    const record = readRecord(event);
    const threadId = readString(record?.threadId);
    if (!threadId) return;
    const source = port ?? this.ports.get(this.pinnedScope) ?? this.injectedClient;
    if (record?.type === 'approval.requested') {
      const approvalId = readString(record.approvalId);
      if (approvalId && source) this.approvalOwners.set(approvalId, source);
    }
    if (record?.type === 'turn.started') {
      const turnId = readString(record.turnId);
      if (turnId && source) this.activeTurns.set(threadId, { turnId, port: source });
      if (source) this.claimThreadOwner(threadId, source);
    } else if (record?.type === 'turn.completed') {
      const active = this.activeTurns.get(threadId);
      if (!active || !source || active.port === source) this.activeTurns.delete(threadId);
      if (this.threadOwners.get(threadId) === source) this.threadOwners.delete(threadId);
      // 过期宿主在本回合结束后 detach（由其空闲计时自行退出，不杀进程），
      // 下一回合在当前版本宿主上启动。
      if (source?.outdated === true && source.restartIfIdle) void source.restartIfIdle().catch(() => {});
    }
    if (!this.subscriptions.has(threadId)) return;
    try { this.onEvent?.(event as GatewayEvent); } catch { /* sink 已断开也比阻塞宿主帧处理重要 */ }
  }

  /** running 快照到达即以宿主为准刷新本地跟踪（与 RemoteAgentSessions 同源）。 */
  private handleRunningSnapshot(port: AgentHostPort, ids: string[]): void {
    // 跨 scope 隔离：只以本 port 的快照刷新本 port 的活动回合，独立宿主（如
    // auto 下的 'zcode'）的空快照不得清空主宿主 '' 正在运行的回合。
    for (const id of ids) this.threadOwners.set(id, port);
    for (const [threadId, entry] of [...this.activeTurns]) {
      if (entry.port === port && !ids.includes(threadId)) this.activeTurns.delete(threadId);
    }
    for (const [threadId, owner] of [...this.threadOwners]) {
      if (owner === port && !ids.includes(threadId) && !this.activeTurns.has(threadId)) {
        this.threadOwners.delete(threadId);
      }
    }
  }

  /** 测试/注入替身用：真实客户端的创建回调已在构造时接好同一入口。legacy 注入面归属主客户端。 */
  resolveCreated(requestId: string, threadId: string, port?: AgentHostPort): void {
    const source = port ?? this.injectedClient ?? this.ports.get(this.pinnedScope);
    if (source) this.claimThreadOwner(threadId, source);
    const waiter = this.createdWaiters.get(requestId);
    if (waiter) {
      this.createdWaiters.delete(requestId);
      this.subscriptions.add(threadId);
      waiter.resolve(threadId);
    }
  }

  get supportedAgents(): Agent[] {
    return [...this.agents];
  }

  async connect(): Promise<void> {
    await this.portForScope(this.pinnedScope).connect();
  }

  /** 只断开本边车的宿主连接；宿主与网关侧会话继续运行。 */
  dispose(): void {
    this.disposed = true;
    for (const waiter of this.createdWaiters.values()) {
      waiter.reject(new DesktopLocalAgentError('agent-local/exited', '本机助手边车已关闭'));
    }
    this.createdWaiters.clear();
    for (const port of new Set(this.ports.values())) {
      try { port.close(); } catch { /* 已断开 */ }
    }
    this.ports.clear();
  }

  // --- 宿主客户端与 scope 路由（与网关 RemoteAgentSessions.forThread 同行） ---

  private portForScope(scope: string): AgentHostPort {
    const existing = this.ports.get(scope);
    if (existing) return existing;
    let port: AgentHostPort;
    if (this.injectedClient && !this.createClientFactory) {
      // 旧注入面：替身即唯一客户端，任何 scope 都归它（测试不另起宿主）。
      this.ports.set(scope, this.injectedClient);
      return this.injectedClient;
    }
    const hooks: AgentHostPortHooks = {
      onEvent: event => this.handleHostEvent(event, port),
      onRunning: ids => this.handleRunningSnapshot(port, ids),
      onCreated: (requestId, threadId) => { if (requestId) this.resolveCreated(requestId, threadId, port); },
    };
    port = this.createClientFactory
      ? this.createClientFactory(scope, hooks)
      : new AgentHostClient(hooks.onEvent, hooks.onRunning, hooks.onCreated, undefined, scope) as AgentHostPort;
    this.ports.set(scope, port);
    return port;
  }

  private primaryPort(): AgentHostPort {
    return this.portForScope(this.scopeMode === 'pinned' ? this.pinnedScope : '');
  }

  /** 主宿主是否 outdated；连接后以宿主 ready 帧的版本/修订为准（与网关 client.outdated 同源）。 */
  private async primaryOutdated(): Promise<boolean> {
    const primary = this.primaryPort();
    await primary.connect();
    return primary.outdated === true;
  }

  private async clientForAgent(agent: string): Promise<AgentHostPort> {
    if (this.scopeMode === 'pinned') return this.primaryPort();
    if (!isScopedHarnessAgent(agent)) return this.primaryPort();
    if (this.injectedClient && !this.createClientFactory) return this.injectedClient;
    const outdated = await this.primaryOutdated();
    const scope = resolveHarnessScope(agent, outdated);
    const port = this.portForScope(scope);
    if (!scope) return port;
    await port.connect();
    if (!port.outdated) return port;
    await port.restartIfIdle?.();
    const current = this.portForScope(await currentHostScope(scope));
    await current.connect();
    return current;
  }

  /**
   * 新回合不得在过期版本上启动（含独立 scope 自身过期）：宿主空闲时先 detach，
   * 待其按空闲计时自行退出后由下一次尝试拉起当前版本；仍有回合在跑则原样保留
   * 并提示重试，绝不杀进程。运行中的会话走 steer，不经过这里。
   */
  private assertFreshTurnPort(port: AgentHostPort): void {
    if (port.outdated !== true) return;
    const busy = port.runningIds.size > 0 || [...this.activeTurns.values()].some(entry => entry.port === port);
    if (!busy) {
      try { port.close(); } catch { /* 已断开 */ }
    }
    fail('agent-local/uncertain', '执行器正在更新或退出，请稍后重试');
  }

  /** owner 优先（本边车经手创建/见过回合的会话回创建宿主），其余按 agent 路由，与网关 forThread 同序。 */
  private async clientForThread(threadId: string, model?: string): Promise<AgentHostPort> {
    const owner = this.threadOwners.get(threadId);
    if (owner) return owner;
    return this.clientForAgent(targetAgentForThread(threadId, model ?? '') ?? '');
  }

  private anyRunning(threadId: string): boolean {
    if (this.activeTurns.has(threadId)) return true;
    for (const port of new Set(this.ports.values())) if (port.runningIds.has(threadId)) return true;
    return false;
  }

  // 事件回调只许读内存 peek（零 I/O）：确定桌面时不认领；未知时先按 CLI
  // 认领并异步纠正（判定为桌面则撤销），写路径另有异步权威门控兜底。
  private desktopNativePeek(threadId: string): boolean | undefined {
    if (threadAgent(threadId) !== 'antigravity') return false;
    if (this.providers.isDesktopNativeThreadAsync) return undefined;
    try {
      return this.providers.isDesktopNativeThread
        ? this.providers.isDesktopNativeThread(threadId)
        : knownAgyDesktopThread(threadId);
    } catch { return undefined; }
  }

  private async isDesktopNativeThreadIdAsync(threadId: string): Promise<boolean | undefined> {
    if (threadAgent(threadId) !== 'antigravity') return false;
    if (this.providers.isDesktopNativeThreadAsync) {
      try { return await this.providers.isDesktopNativeThreadAsync(threadId); } catch { return undefined; }
    }
    if (this.providers.isDesktopNativeThread) {
      // Synchronous DI that throws is unknown, not CLI: the write gate must
      // reject on undefined rather than wave the thread through.
      try { return this.providers.isDesktopNativeThread(threadId); } catch { return undefined; }
    }
    return isAgyDesktopThreadAsync(threadId);
  }

  private desktopOwnerChecks = new Set<string>();

  private claimThreadOwner(threadId: string, source: AgentHostPort): void {
    const peek = this.desktopNativePeek(threadId);
    if (peek === true) return;
    this.threadOwners.set(threadId, source);
    if (peek !== undefined || this.desktopOwnerChecks.has(threadId)) return;
    this.desktopOwnerChecks.add(threadId);
    void this.isDesktopNativeThreadIdAsync(threadId)
      .then(desktop => {
        if (desktop === true && this.threadOwners.get(threadId) === source) this.threadOwners.delete(threadId);
      })
      .catch(() => {})
      .finally(() => { this.desktopOwnerChecks.delete(threadId); });
  }

  // --- 参数校验 ---------------------------------------------------------

  private requireWrite(method: string): void {
    if (!this.allowWrites) {
      fail('agent-local/write-forbidden', `本机助手写入未启用：${method} 需要边车以 ${DESKTOP_LOCAL_AGENT_ALLOW_WRITES_ENV}=1 启动`);
    }
  }

  private async requireThreadId(params: Record<string, any>): Promise<string> {
    const raw = readString(params.threadId) ?? readString(params.sessionId);
    if (!raw || raw.length > 512) fail('agent-local/invalid-argument', '缺少有效的会话编号');
    const threadId: string = raw;
    if (isExcludedDesktopNativeThread(threadId)) {
      fail('agent-local/unsupported-thread', '桌面原生会话不在本机助手直连范围内');
    }
    if (!this.agents.includes(threadAgent(threadId))) {
      fail('agent-local/unsupported-thread', `该会话不属于本边车的助手（${this.agents.join('、')}）`);
    }
    // AGY 桌面会话：执行者在桌面端语言服务里。任何宿主 RPC（resume/turn.start/
    // steer/interrupt）都会让宿主 CLI 对同一会话再起一个执行进程，故在发请求前
    // 用 Rust 权威判定拒绝；桌面会话由桌面原生入口供给。判定不确定时同样
    // 拒绝，不把未知结果当作 CLI 放行写入。
    const desktop = await this.isDesktopNativeThreadIdAsync(threadId);
    if (desktop === true) {
      fail('agent-local/desktop-native-thread', '该会话属于 Antigravity 桌面端（与 CLI 同用 antigravity- 前缀，已按桌面摘要与 CLI 轨迹区分），请在桌面原生入口打开；本机直连只处理 CLI 会话');
    }
    if (desktop === undefined) {
      fail('agent-local/desktop-native-thread', '无法确认该会话属于 CLI 还是 Antigravity 桌面端，已拒绝直连写入；请稍后重试或在桌面原生入口打开');
    }
    return threadId;
  }

  private uncertain(method: string, error: unknown): DesktopLocalAgentError {
    const detail = error instanceof Error ? error.message : String(error);
    return new DesktopLocalAgentError('agent-local/uncertain', `本机助手 ${method} 结果待确认：${detail}。请先查看该会话，不要重复发送`);
  }

  private async hostRequest(method: string, params: unknown[], port: AgentHostPort, write = false): Promise<any> {
    try {
      return await port.request(method, params);
    } catch (error) {
      if (write) throw this.uncertain(method, error);
      throw error;
    }
  }

  // --- 数据提供者 -------------------------------------------------------

  /**
   * 按 threadId 查单行（open/create 轻量路径，禁止再走全量 listAll）：
   * 注入了 readThread 时以它为准；注入了 listThreads 的 DI 面不再回查真实库
   * （也不触发全量列表，查不到由调用方合成兜底行）；真实路径走 Rust
   * local_threads 单 id 快照，zcode 另查原生来源单行并按 listAll 同规则合并
   * （原生桌面会话不在存储账本里）。库不存在/读失败一律 undefined。
   */
  private async readThreadRow(threadId: string): Promise<ThreadRecord | undefined> {
    if (this.providers.readThread) {
      try { return await this.providers.readThread(threadId); } catch { return undefined; }
    }
    const local = this.providers.listThreads ? undefined : await readLocalAgentSnapshot(this.stateDb, [threadId]);
    const stored = local?.threads[0];
    if (stored || threadAgent(threadId) !== 'zcode') return stored;
    try {
      return this.providers.readNativeThread
        ? await this.providers.readNativeThread(threadId)
        : await readZcodeNativeThread(threadId, local?.aliases.find(([tid]) => tid === threadId)?.[1]);
    } catch { return undefined; }
  }

  private async listAll(): Promise<ThreadRecord[]> {
    const rows = this.providers.listThreads
      ? await this.providers.listThreads()
      : (await readLocalAgentSnapshot(this.stateDb)).threads;
    let merged = rows
      .filter(thread => this.agents.includes(threadAgent(thread.id)))
      .filter(thread => !isExcludedDesktopNativeThread(thread.id));
    // AGY 桌面会话与 CLI 会话同前缀：列表只留 CLI（桌面行由桌面原生入口供给）。
    // 批量快照失败时为空集合（不排除），单会话门控仍逐个权威判定，不会误路由。
    if (this.agents.includes('antigravity')) {
      const desktopIds = this.providers.listDesktopNativeThreadIds
        ? new Set(await this.providers.listDesktopNativeThreadIds().catch(() => [] as readonly string[]))
        : await agyDesktopThreadIdSnapshotAsync();
      if (desktopIds.size) {
        merged = merged.filter(thread => threadAgent(thread.id) !== 'antigravity' || !desktopIds.has(thread.id));
      }
    }
    // ZCode 原生来源合并（与网关 listThreadsWithSources 同规则的边车版）：
    // 原生行覆盖标题/项目（存储行标题有意义时保留存储标题）、updatedAt 取新者；
    // 存储行只是别名且原生列表已无此行、又不在运行中时剪除。原生读取失败只用存储行。
    if (this.agents.includes('zcode')) {
      let native: ThreadRecord[] | null = null;
      try {
        native = this.providers.listNativeThreads
          ? await this.providers.listNativeThreads('zcode')
          : await listZcodeNativeThreads(rows.filter(thread => threadAgent(thread.id) === 'zcode').map(thread => thread.id));
      } catch { native = null; }
      if (native) {
        const nativeById = new Map(native.filter(thread => thread.id.startsWith('zcode-')).map(thread => [thread.id, thread]));
        const isAliased = (id: string) => {
          try { return this.providers.isNativeAliasedThread ? this.providers.isNativeAliasedThread(id) : isZcodeAliasedThread(id); }
          catch { return false; }
        };
        const storedIds = new Set<string>();
        const next: ThreadRecord[] = [];
        for (const thread of merged) {
          storedIds.add(thread.id);
          const nativeRow = nativeById.get(thread.id);
          if (thread.id.startsWith('zcode-') && !nativeRow && isAliased(thread.id) && !this.anyRunning(thread.id)) continue;
          if (!nativeRow) { next.push(thread); continue; }
          const active = this.anyRunning(thread.id);
          next.push({
            ...thread,
            ...nativeRow,
            title: thread.title && thread.title !== '新对话' ? thread.title : nativeRow.title,
            projectPath: thread.projectPath || nativeRow.projectPath,
            status: active ? thread.status : nativeRow.status,
            updatedAt: thread.updatedAt > nativeRow.updatedAt ? thread.updatedAt : nativeRow.updatedAt,
          });
        }
        for (const thread of nativeById.values()) if (!storedIds.has(thread.id)) next.push(thread);
        merged = next;
      }
    }
    return merged;
  }

  private async readHistory(
    threadId: string,
    window: { turns: number } | { count: number },
  ): Promise<GatewayEvent[]> {
    // ZCode：原生日志优先（原生读 + 存储合并）；无原生行时回落存储账本。
    if (threadAgent(threadId) === 'zcode') {
      const owned = this.threadOwners.has(threadId) || this.anyRunning(threadId);
      const native = this.providers.readNativeHistory
        ? await this.providers.readNativeHistory(threadId, window, owned)
        : await readZcodeNativeHistory(threadId, window, owned).catch(() => null);
      if (native) return native;
    }
    if (this.providers.readHistory) return this.providers.readHistory(threadId, window);
    return readStoredThreadEvents(threadId, true, undefined, false, window) as Promise<GatewayEvent[]>;
  }

  // --- 方法分发 -----------------------------------------------------------

  async call(method: string, params: Record<string, any> = {}): Promise<unknown> {
    const args = readRecord(params) ?? {};
    switch (method) {
      case 'status': return this.status();
      case 'list': return this.list(args);
      case 'projects': return this.projects(args);
      case 'models': return this.models(args);
      case 'open': return this.open(args);
      case 'history': return this.history(args);
      case 'create': this.requireWrite(method); return this.create(args);
      case 'send': this.requireWrite(method); return this.send(args);
      case 'cancel': this.requireWrite(method); return this.cancel(args);
      case 'subscribe': return this.subscribe(args);
      case 'unsubscribe': return this.unsubscribe(args);
      case 'respond': this.requireWrite(method); return this.respond(args);
      default:
        return fail('agent-local/unknown-method', `不支持的方法：${method}（仅 ${DESKTOP_LOCAL_AGENT_METHODS.join('/')}，不透传宿主原始请求）`);
    }
  }

  private async status(): Promise<unknown> {
    const clients = [...this.ports.entries()].map(([scope, port]) => ({
      scope,
      connected: port.connected,
      outdated: port.outdated === true,
      owned: [...this.threadOwners].filter(([, owner]) => owner === port).map(([id]) => id),
    }));
    const running = new Set<string>();
    for (const port of new Set(this.ports.values())) for (const id of port.runningIds) running.add(id);
    return {
      scope: this.pinnedScope,
      requestedScope: this.requestedScope,
      scopeMode: this.scopeMode,
      routing: this.scopeMode === 'auto' ? 'gateway-aligned' : 'pinned',
      protocol: DESKTOP_LOCAL_AGENT_PROTOCOL,
      agents: [...this.agents],
      unsupportedAgents: Object.keys(LOCAL_AGENT_UNSUPPORTED),
      writeEnabled: this.allowWrites,
      connected: clients.some(client => client.connected),
      clients,
      running: [...running].filter(id => this.agents.includes(threadAgent(id))),
      subscriptions: [...this.subscriptions],
      activeTurns: Object.fromEntries([...this.activeTurns].map(([threadId, entry]) => [threadId, entry.turnId])),
    };
  }

  private async list(params: Record<string, any>): Promise<unknown> {
    const limit = optInt(params.limit, '列表数量', 1, 500, 40, invalidArgument);
    const offset = params.cursor === undefined || params.cursor === null || params.cursor === ''
      ? 0
      : optInt(params.cursor, '列表游标', 0, 1_000_000, 0, invalidArgument);
    const projectPath = optString(params.projectPath, '项目路径', invalidArgument);
    const projectKey = projectPath ? canonicalProjectPath(projectPath).toLowerCase() : '';
    const rows = (await this.listAll())
      .filter(thread => !projectKey || (thread.projectPath ? canonicalProjectPath(thread.projectPath).toLowerCase() === projectKey : false))
      .map(thread => this.anyRunning(thread.id) && thread.status !== 'running'
        ? { ...thread, status: 'running' as ThreadRecord['status'] }
        : thread)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const page = rows.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      threads: page,
      total: rows.length,
      hasMore: nextOffset < rows.length,
      nextCursor: nextOffset < rows.length ? String(nextOffset) : null,
    };
  }

  private async projects(params: Record<string, any>): Promise<unknown> {
    return { projects: await buildLocalProjects(params.roots, await this.listAll()) };
  }

  private async models(params: Record<string, any>): Promise<unknown> {
    const refresh = params.refresh === true;
    const primary = this.primaryPort();
    const rows = await this.hostRequest('models', [refresh], primary) as PickerModel[];
    let catalog = Array.isArray(rows) ? rows : [];
    // 与网关 models() 同合并规则：主宿主 outdated 且本实例含 zcode 时，zcode 行
    // 取 zcode-scope 宿主目录替换主宿主的 zcode 行；opencode 行仍取主宿主（网关同）。
    if (this.scopeMode === 'auto' && this.agents.includes('zcode')
      && !(this.injectedClient && !this.createClientFactory)
      && await this.primaryOutdated()) {
      const scoped = await this.hostRequest('models', [refresh], this.portForScope('zcode')) as PickerModel[];
      const scopedRows = Array.isArray(scoped) ? scoped : [];
      catalog = [
        ...catalog.filter(model => modelAgent(model.model) !== 'zcode'),
        ...scopedRows.filter(model => modelAgent(model.model) === 'zcode'),
      ];
    }
    const models = catalog.filter(model => this.agents.includes(modelAgent(model.model)));
    return { models, source: 'agent-host' };
  }

  private async settings(threadId: string, port: AgentHostPort): Promise<unknown> {
    try {
      return await this.hostRequest('settings', [threadId], port);
    } catch {
      return null;
    }
  }

  private async open(params: Record<string, any>): Promise<unknown> {
    const threadId = await this.requireThreadId(params);
    const port = await this.clientForThread(threadId);
    await this.hostRequest('resume', [threadId], port);
    if (params.subscribe !== false) this.subscriptions.add(threadId);
    const row = await this.readThreadRow(threadId);
    const thread: ThreadRecord = row ?? {
      id: threadId, title: '新对话', status: this.activeTurns.has(threadId) ? 'running' : 'idle',
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    return {
      thread,
      status: thread.status,
      settings: await this.settings(threadId, port),
      subscribed: this.subscriptions.has(threadId),
    };
  }

  private async subscribe(params: Record<string, any>): Promise<unknown> {
    return this.open({ ...params, subscribe: true });
  }

  private async unsubscribe(params: Record<string, any>): Promise<unknown> {
    const threadId = await this.requireThreadId(params);
    this.subscriptions.delete(threadId);
    return { threadId, subscribed: false };
  }

  private async history(params: Record<string, any>): Promise<unknown> {
    const threadId = await this.requireThreadId(params);
    let events: GatewayEvent[];
    let hasMore: boolean;
    if (params.count !== undefined && params.count !== null) {
      const count = optInt(params.count, '历史数量', 20, 20000, 200, invalidArgument);
      const raw = await this.readHistory(threadId, { count });
      const selected = selectConversationPage(raw, count);
      hasMore = raw.length > selected.length;
      events = coalesceMessageDeltas(selected);
    } else {
      const turns = optInt(params.turns, '历史轮数', 1, 2000, 10, invalidArgument);
      const raw = await this.readHistory(threadId, { turns });
      const selected = selectConversationTurns(raw, turns);
      hasMore = raw.length > selected.length;
      events = coalesceMessageDeltas(selected);
    }
    return {
      threadId,
      events,
      hasMore,
      status: this.anyRunning(threadId) ? 'running' : 'idle',
      settings: await this.settings(threadId, await this.clientForThread(threadId)),
    };
  }

  private waitCreated(requestId: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.createdWaiters.delete(requestId);
        reject(this.uncertain('create', `宿主未在 ${Math.round(this.createdTimeoutMs / 1000)} 秒内返回新会话编号，回合可能已开始`));
      }, this.createdTimeoutMs);
      timer.unref?.();
      this.createdWaiters.set(requestId, {
        resolve: threadId => { clearTimeout(timer); resolve(threadId); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
    });
  }

  private async create(params: Record<string, any>): Promise<unknown> {
    const cwdRaw = optString(params.cwd ?? params.projectPath, '项目路径', invalidArgument);
    let cwd: string | undefined;
    if (cwdRaw) {
      if (!path.isAbsolute(cwdRaw)) fail('agent-local/invalid-argument', '项目路径必须是完整路径');
      cwd = canonicalProjectPath(cwdRaw);
      const info = await stat(cwd).catch(() => null);
      if (!info?.isDirectory()) fail('agent-local/invalid-argument', '项目目录不存在');
    }
    const model = optString(params.model, '模型', invalidArgument, 256);
    if (!model) fail('agent-local/invalid-argument', '新建会话需要选择模型');
    if (!this.agents.includes(modelAgent(model))) {
      fail('agent-local/unsupported-agent', `模型不属于本边车的助手（${this.agents.join('、')}）`);
    }
    const text = optString(params.initialText ?? params.text, '初始消息', invalidArgument, MAX_TEXT_CHARS);
    // 附件编号校验必须在 thread.start 写入之前完成，校验失败不建空会话。
    const attachments = readAttachmentRefs(params, invalidArgument);
    const requestId = optString(params.requestId, '请求编号', invalidArgument, 256)
      ?? `local-agent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const created = this.waitCreated(requestId);
    // 路由/写入失败时 created 等待者仍会超时拒绝；先挂空 catch 防未处理拒绝，await 仍会拿到原拒绝。
    void created.catch(() => {});
    // 按模型所属 harness 路由到网关实际选择的宿主；不在本边车另起任何执行器，
    // 也不改写模型/账号选择（透传调用方选定模型）。路由或写入立即抛错时同步
    // 清理等待者（其 reject 包装器一并清掉定时器），禁止把条目留到超时。
    try {
      const port = await this.clientForAgent(modelAgent(model));
      this.assertFreshTurnPort(port);
      await this.hostRequest('handle', [{
        type: 'thread.start',
        projectPath: cwd,
        cwd,
        model,
        effort: optString(params.effort, '思考等级', invalidArgument, 128),
        permission: optString(params.permission, '权限模式', invalidArgument, 32),
        initialText: text,
        ...(attachments.images.length ? { images: attachments.images } : {}),
        ...(attachments.files.length ? { files: attachments.files } : {}),
        requestId,
      }], port, true);
    } catch (error) {
      const waiter = this.createdWaiters.get(requestId);
      if (waiter) {
        this.createdWaiters.delete(requestId);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    }
    const threadId = await created;
    this.subscriptions.add(threadId);
    const row = await this.readThreadRow(threadId).catch(() => undefined);
    const thread: ThreadRecord = row ?? {
      id: threadId,
      title: text?.trim() ? text.trim().replace(/\s+/g, ' ').slice(0, 40) : '新对话',
      ...(cwd ? { projectPath: cwd } : {}),
      status: text?.trim() || attachments.images.length || attachments.files.length ? 'running' : 'idle',
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    return { threadId, thread, ...(model ? { model } : {}) };
  }

  private async send(params: Record<string, any>): Promise<unknown> {
    const threadId = await this.requireThreadId(params);
    const text = readString(params.text) ?? '';
    const attachments = readAttachmentRefs(params, invalidArgument);
    if (!text.trim() && !attachments.images.length && !attachments.files.length) fail('agent-local/invalid-argument', '请输入消息或添加附件');
    if (text.length > MAX_TEXT_CHARS) fail('agent-local/invalid-argument', '消息过长');
    const requestId = optString(params.requestId, '请求编号', invalidArgument, 256);
    const permission = optString(params.permission, '权限模式', invalidArgument, 32);
    const model = optString(params.model, '模型', invalidArgument, 256);
    const effort = optString(params.effort, '思考等级', invalidArgument, 128);
    this.subscriptions.add(threadId);
    const port = await this.clientForThread(threadId, model);
    const running = this.anyRunning(threadId);
    if (running) {
      // Queue-mode submissions never steer: report busy so the desktop
      // adapter holds the prompt in its FIFO queue (mirrors the Codex
      // transport's queue-only busy contract). Only an explicit steer
      // request (or a mode-less legacy send) guides the active turn.
      if (params.mode === 'queue') fail('agent-local/busy', '当前任务仍在运行，消息等待下一轮');
      // steer 失败不回退 turn.start：文本可能已在宿主侧排队/引导，按 uncertain 交回上层。
      const result = readRecord(await this.hostRequest(
        'steer', [threadId, text, attachments.images, attachments.files, requestId, permission, model, effort, undefined], port, true,
      ));
      return { threadId, delivery: result?.delivery === 'queue' ? 'queue' : 'guide' };
    }
    this.assertFreshTurnPort(port);
    await this.hostRequest('handle', [{
      type: 'turn.start', threadId, text, requestId, permission, model, effort,
      ...(attachments.images.length ? { images: attachments.images } : {}),
      ...(attachments.files.length ? { files: attachments.files } : {}),
    }], port, true);
    return { threadId, delivery: 'start' };
  }

  private async cancel(params: Record<string, any>): Promise<unknown> {
    const threadId = await this.requireThreadId(params);
    const turnId = optString(params.turnId, '轮次编号', invalidArgument, 256) ?? this.activeTurns.get(threadId)?.turnId;
    const port = await this.clientForThread(threadId);
    await this.hostRequest('handle', [{
      type: 'turn.interrupt', threadId, ...(turnId ? { expectedTurnId: turnId } : {}),
    }], port, true);
    this.activeTurns.delete(threadId);
    return { threadId, ...(turnId ? { turnId } : {}), status: 'interrupted' };
  }

  private async respond(params: Record<string, any>): Promise<unknown> {
    const approvalId = readString(params.approvalId);
    if (!approvalId) fail('agent-local/invalid-argument', '缺少审批编号');
    const threadId = readString(params.threadId) ?? '';
    // 桌面会话没有宿主侧审批应答器；在发请求前拒绝，避免把决定落到 CLI 执行器上。
    if (threadId) {
      const desktop = await this.isDesktopNativeThreadIdAsync(threadId);
      if (desktop === true) {
        fail('agent-local/desktop-native-thread', '该审批属于 Antigravity 桌面会话，请在桌面原生入口处理');
      }
      if (desktop === undefined) {
        fail('agent-local/desktop-native-thread', '无法确认该会话属于 CLI 还是 Antigravity 桌面端，已拒绝审批应答；请稍后重试或在桌面原生入口处理');
      }
    }
    // 审批归属：优先 raised 它的宿主客户端；其次按 threadId 路由；都无则主宿主。
    const port = this.approvalOwners.get(approvalId)
      ?? (threadId ? await this.clientForThread(threadId).catch(() => this.primaryPort()) : this.primaryPort());
    if (readRecord(params.answers)) {
      await this.hostRequest('answerQuestions', [approvalId, params.answers], port, true);
      this.approvalOwners.delete(approvalId);
      return { approvalId, decision: 'accept', threadId };
    }
    const decision = readString(params.decision) ?? 'accept';
    if (decision !== 'accept' && decision !== 'decline') fail('agent-local/invalid-argument', '审批决定无效');
    await this.hostRequest('resolveApproval', [approvalId, decision], port, true);
    this.approvalOwners.delete(approvalId);
    return { approvalId, decision, threadId };
  }
}

export function createDesktopLocalAgentTransport(options: DesktopLocalAgentTransportOptions = {}): DesktopLocalAgentTransport {
  return new DesktopLocalAgentTransport(options);
}

export type DesktopLocalAgentSidecarIo = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  token?: string;
  allowWrites?: boolean;
  scope?: string;
  agents?: string[];
  client?: AgentHostPort;
  createClient?: AgentHostPortFactory;
  providers?: DesktopLocalAgentProviders;
};

/** stdio 边车入口（契约与 Codex 边车一致，见模块头）。 */
export function runDesktopLocalAgentSidecar(io: DesktopLocalAgentSidecarIo = {}): DesktopLocalAgentTransport {
  const token = io.token ?? process.env[DESKTOP_LOCAL_AGENT_TOKEN_ENV] ?? '';
  if (!token) {
    throw new DesktopLocalAgentError('agent-local/missing-token', `缺少本机 IPC 令牌环境变量 ${DESKTOP_LOCAL_AGENT_TOKEN_ENV}`);
  }
  return runDesktopLocalSidecar({
    io,
    token,
    forbiddenCode: 'agent-local/forbidden',
    errorCode: error => error instanceof DesktopLocalAgentError ? error.code : 'agent-local/internal',
    createTransport: onEvent => new DesktopLocalAgentTransport({
      scope: io.scope,
      agents: io.agents,
      client: io.client,
      createClient: io.createClient,
      providers: io.providers,
      allowWrites: io.allowWrites ?? process.env[DESKTOP_LOCAL_AGENT_ALLOW_WRITES_ENV] === '1',
      onEvent,
    }),
    helloValue: transport => ({ protocol: DESKTOP_LOCAL_AGENT_PROTOCOL, methods: [...DESKTOP_LOCAL_AGENT_METHODS], writeEnabled: transport.allowWrites, agents: transport.supportedAgents, supportedAgents: [...LOCAL_AGENT_SUPPORTED], unsupportedAgents: Object.entries(LOCAL_AGENT_UNSUPPORTED), scopeMode: transport.scopeMode, routing: transport.scopeMode === 'auto' ? 'gateway-aligned' : 'pinned' }),
  });
}

runDesktopLocalSidecarEntry(import.meta.url, () => {
  clearInheritedAgentHostScope();
  return runDesktopLocalAgentSidecar();
});
