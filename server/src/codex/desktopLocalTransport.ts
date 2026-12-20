/**
 * DSH 桌面壳的 Codex 本机模式：本地客户端与协议投影（phase1，仅 Codex）。
 *
 * 位置与启动方式
 * --------------
 * 本模块编译到 `gateway/dist/codex/desktopLocalTransport.js`。Electron 主
 * 进程不直接 import 它，而是用安装目录自带的 Node 拉起 stdio 边车：
 *
 *   spawn(<installRoot>/runtime/node.exe,
 *         [<installRoot>/gateway/dist/codex/desktopLocalTransport.js],
 *         {env: {..., CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_TOKEN: <随机令牌>,
 *                 CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_ALLOW_WRITES: '1'}})
 *
 * 不能用 Electron 的 `process.execPath` 直接拉本模块、更不能让它在 Electron
 * 进程内 import：生效链路是 RemoteCodexAppServerClient -> AgentHostClient，
 * 后者在缺 host 时用 `process.execPath` 派生 codexHost；那必须是 Node 而不是
 * Electron 可执行文件。dev 布局下把上面两个路径换成
 * `<repo>/server/dist/...` 与 PATH 上的 node 即可，契约不变。
 *
 * 边车线协议（NDJSON，一行一帧）
 * -----------------------------
 * 请求   {id, method, params}      params 为对象（各方法自洽，见下）
 * 响应   {id, ok:true, value} | {id, ok:false, error:{code, message}}
 * 事件   {type:'event', event:<GatewayEvent>}   （投影后的原生通知流）
 * 握手   首帧必须是 {id?, method:'hello', params:{token}}，令牌取自环境变量
 *        CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_TOKEN；令牌缺失时边车直接退出，
 *        令牌不对的请求一律拒绝。stdio 是信任边界，令牌防的是误连与越权写入。
 *
 * 方法（params -> value）
 * -----------------------
 * status   {} -> {scope:'codex', writeEnabled, connected, connection,
 *                 client, running[], subscriptions[], loaded[]}
 * list     {limit?, cursor?, projectPath?, refresh?}
 *            -> {threads: ThreadRecord[], nextCursor, hasMore, total,
 *                sourceStates}   （按 updatedAt 倒序；cursor 是不透明偏移）
 * projects {roots?: string[]}
 *            -> {projects: {id, name, path, trusted, lastActivityAt?}[]}
 *               （会话 cwd 聚合 + 调用方给的 roots；id 与网关 projects.ts 同算法；
 *                lastActivityAt 是已读线程里该路径最近普通会话的更新时间（ISO，
 *                无普通活动时省略），列表按它降序、同时间沿用 name/path 排序）
 * models   {refresh?} -> {models: PickerModel[], source, defaultModel}
 * open     {threadId, model?, projectPath?, subscribe?}
 *            -> {thread, status, settings, subscribed}
 *               （未加载时 thread/resume 到共享 app-server；幂等，不另起进程）
 * history  {threadId, turns?} | {threadId, count?}
 *            -> {threadId, events: GatewayEvent[], hasMore, status, settings}
 *               （后缀加宽窗口，与网关 /api/threads/:id/events?turns 语义一致：
 *                turns 只增不减，hasMore 表示更早还有页）
 * create   {cwd?|projectPath?, model?, effort?, fast?, permission?,
 *           initialText?, requestId?, images?, files?} -> {threadId, thread, turnId?}   [写入]
 * send     {threadId, text, model?, effort?, fast?, permission?, cwd?,
 *           requestId?, expectedTurnId?, images?, files?}
 *            -> {threadId, turnId, delivery:'start'|'guide'}          [写入]
 *            images/files 只接受网关上传编号（图片 uuid.ext、文件 uuid）；
 *            本边车按编号在本地上传租约目录解析后拼 turn 输入（与网关
 *            SessionManager 同一实现），不接受任何客户端路径。
 * cancel   {threadId, turnId?, requestId?}
 *            -> {threadId, turnId, status:'interrupted'}              [写入]
 * subscribe/unsubscribe {threadId} -> 快照 / {threadId, subscribed:false}
 *             （仅本地订阅表；unsubscribe 不发 thread/unsubscribe，避免把
 *              网关在同一 app-server 上的订阅一并摘掉）
 * respond  {approvalId, decision} | {approvalId, answers} | {approvalId, result}
 *          | {approvalId, error:{code, message}} -> {approvalId, decision, threadId} [写入]
 *
 * 写入门控：create/send/cancel/respond 必须在构造时显式 allowWrites=true
 *（边车由 CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_ALLOW_WRITES=1 打开），否则以
 * codex-local/write-forbidden 拒绝。没有裸 request/notify 透传方法，原生方法
 * 名当 method 传入也会被拒绝——上层只能走上面这组做过校验的动作。
 *
 * 复用与边界
 * ----------
 * - 执行只走 RemoteCodexAppServerClient（scope=codex 的 AgentHost 客户端），
 *   全机只有一个 app-server 的执行者是 codexHost；本模块不 spawn、不直连、
 *   不起第二个 app-server，gateway 断开也不影响本机事件 seq 重放。
 * - 列表/历史复用 codexSessions 的 listThreadsWithSources /
 *   readCodexConversationPreview / readCodexThreadEvents（rollout 文件投影），
 *   不读网关状态库、不引第二套服务端。
 * - 模型目录复用 modelCatalog.readModelCatalog / consoleModelOverrides，
 *   命令输出聚合复用 CodexCommandOutput，错误呈现复用 codexErrorPresentation，
 *   MCP elicitation 复用 mcpElicitation 的提问/决策构造。
 * - 通知投影是 SessionManager.handleCodexNotification 的纯函数子集：不写状态
 *   库、不做目标自动续跑、不做容量自动重试（那是网关对网关自有 turn 的策略，
 *   本地再做一遍会与网关对同一会话重复提交）。由此产生的行为差异见各方法注释。
 * - 会话 ID 全程使用原生 threadId，不加任何前缀；事件统一 GatewayEvent，
 *   上层 DSH 界面可继续按现有 GatewayEvent / Transport Hooks 消费。
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { RemoteCodexAppServerClient } from './remoteAppServerClient.js';
import { clearInheritedAgentHostScope } from '../services/agentHostProtocol.js';
import type { GatewayEvent, ThreadRecord } from '../types.js';
import {
  collabItemPresentation,
  desktopAsyncQuestionEvent,
  historyToolPresentation,
  listThreadsWithSources,
  readCodexConversationPreview,
  readCodexThreadEvents,
  selectConversationPage,
  selectConversationTurns,
} from '../services/codexSessions.js';
import { confirmedToolChanges } from '../services/fileChanges.js';
import { coalesceMessageDeltas } from '../services/historyEventFold.js';
import { MobileActivityHistory } from '../services/mobileActivityHistory.js';
import { latestMobileThreadLifecycle, recoverMobileUploadFiles, recoverMobileUploadImages } from '../services/mobileHistory.js';
import { deferMobileActivityDetails, isVisibleMobileThreadEvent } from '../services/mobileActivityDetails.js';
import { subagentNotificationEvent } from '../services/messageSource.js';
import { consoleModelOverrides, readModelCatalog, type PickerModel } from '../services/modelCatalog.js';
import { readCustomPermissions, readUserSettings } from '../services/codexSettings.js';
import { codexErrorPresentation } from '../services/codexError.js';
import { CodexCommandOutput, commandOutputPreview } from '../services/codexCommandOutput.js';
import { modelAgent, threadAgent } from '../services/agentProtocol.js';
import { assertControllableThread } from '../services/cloudSnapshots.js';
import { elicitationAnswer, elicitationDecision, elicitationPrompt, mcpElicitationMethod } from '../services/mcpElicitation.js';
import { canonicalProjectPath } from '../services/projects.js';
import { codexImageInputs } from '../services/imageUploads.js';
import { codexFilePrompt, resolveFiles } from '../services/fileUploads.js';
import { desktopSidebar, desktopThreadSettings, EMPTY_DESKTOP_SIDEBAR } from '../services/desktopSidebar.js';
import { readCodexTurnCount } from './threadTurnCount.js';
import { readCodexActivityEventsByIds } from '../services/codexSessions.js';
import { buildLocalProjects, nowIso, optInt, optString, readArray, readAttachmentRefs, readRecord, readString, runDesktopLocalSidecar, runDesktopLocalSidecarEntry } from '../services/desktopLocalIpc.js';

export const DESKTOP_LOCAL_PROTOCOL = 'desktop-local-stdio-v1';
export const DESKTOP_LOCAL_TOKEN_ENV = 'CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_TOKEN';
export const DESKTOP_LOCAL_ALLOW_WRITES_ENV = 'CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_ALLOW_WRITES';
export const DESKTOP_LOCAL_METHODS = [
  'status', 'list', 'projects', 'models', 'open', 'history',
  'create', 'send', 'cancel', 'subscribe', 'unsubscribe', 'respond',
] as const;
export type DesktopLocalMethod = (typeof DESKTOP_LOCAL_METHODS)[number];

// 与 SessionManager 的 APP_SERVER_REQUEST_METHODS 保持一致（本地常量，避免为
// 一份方法表把整个 SessionManager 图谱引进边车）。
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'execCommandApproval',
  'applyPatchApproval',
]);
const MAX_TEXT_CHARS = 200000;

export class DesktopLocalCodexError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** RemoteCodexAppServerClient / CodexAppServerClient 的结构子集（DI 便于隔离测试）。 */
export type CodexClientPort = {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): void;
  respond(id: number | string, result: unknown): Promise<void>;
  respondError(id: number | string, code: number, message: string): void;
  start(): Promise<void>;
  startFromUser(): Promise<void>;
  restart(): Promise<void>;
  stop(): Promise<void>;
  status(): Promise<unknown>;
  connectionState(): unknown;
  compatibilityStats(): unknown;
  desktopApprovalStatus(): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  close?: () => void;
};

export type DesktopLocalProviders = {
  listThreads?: (refresh: boolean, activeIds: string[]) => Promise<{ threads: ThreadRecord[]; sourceStates?: Record<string, unknown> }>;
  readPreview?: (threadId: string, turns: number) => Promise<GatewayEvent[]>;
  readEventsByCount?: (threadId: string, count: number) => Promise<GatewayEvent[]>;
  readCatalog?: (refresh: boolean) => Promise<{ models: PickerModel[]; source: string }>;
  threadSettings?: (threadId: string) => { model: string; effort: string } | null;
  userSettings?: () => Promise<{ model?: string; reasoningEffort?: string }>;
};

export type DesktopLocalTransportOptions = {
  client?: CodexClientPort;
  providers?: DesktopLocalProviders;
  onEvent?: (event: GatewayEvent) => void;
  /** 显式允许 create/send/cancel/respond；默认 false（只读）。 */
  allowWrites?: boolean;
};

type ApprovalEntry = {
  approvalId: string;
  rpcId: number | string;
  method: string;
  threadId: string;
  turnId?: string;
  itemId?: string;
  approvalType: string;
  detail?: string;
  permissions?: Record<string, unknown>;
};

const readNestedString = (value: unknown, keys: string[]): string | undefined => {
  let cursor: unknown = value;
  for (const key of keys) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return readString(cursor);
};
/** 原生 thread 时间：数字是 epoch 秒（cloudThreads 同约定），字符串原样。 */
function nativeIso(value: unknown, fallback = nowIso()): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value < 1e11 ? value * 1000 : value).toISOString();
  if (typeof value === 'string' && value && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString();
  return fallback;
}
function mapThreadStatus(status: string | undefined, fallback: ThreadRecord['status'] = 'idle'): ThreadRecord['status'] {
  const normalized = status?.toLowerCase();
  if (normalized === 'inprogress' || normalized === 'running' || normalized === 'active') return 'running';
  if (normalized === 'failed' || normalized === 'error' || normalized === 'systemerror') return 'error';
  if (normalized === 'interrupted' || normalized === 'cancelled' || normalized === 'canceled') return 'interrupted';
  if (normalized === 'completed') return 'completed';
  return fallback;
}
function messagePhase(value: unknown): 'commentary' | 'final_answer' | undefined {
  const phase = readString(value);
  return phase === 'commentary' || phase === 'final_answer' ? phase : undefined;
}
// Native userMessage items carry the same generated attachment envelope
// the transport builds for its own sends (`# Files mentioned by the
// user:` … `## My request:`). Strip it so the live bubble shows what the
// user typed (mirrors the adapter's displayUserText for history form).
function normalizeNativeUserText(rawText: string): string {
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith('# Files mentioned by the user:')) return rawText;
  const marker = '\n\n## My request:\n';
  const at = trimmed.indexOf(marker);
  return at >= 0 ? trimmed.slice(at + marker.length) : rawText;
}
// App-server records a localImage input as an <image name=[..] path="..">
// text block beside the typed text. Strip the generated tag so the live
// native copy matches this transport's own echo text (own-send
// suppression) and never surfaces tag markup as the bubble text.
function stripNativeImageTags(text: string): string {
  return text
    .replace(/<image\s+name=(?:\[[^\]\r\n]+\]|"[^"\r\n]+")\s+path="[^"\r\n]+"\s*>\s*(?:<\/image>)?/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function itemStatus(item: Record<string, any> | undefined): 'ok' | 'error' | 'cancelled' {
  const status = readString(item?.status)?.toLowerCase();
  if (status?.includes('error') || status?.includes('fail')) return 'error';
  if (status?.includes('cancel')) return 'cancelled';
  if (typeof item?.exitCode === 'number' && item.exitCode !== 0) return 'error';
  return 'ok';
}
function toolTitle(item: Record<string, any> | undefined): string {
  if (!item) return 'tool';
  const type = readString(item.type) ?? 'tool';
  const toolName = [readString(item.tool), readString(item.name), type].filter(Boolean).join(' ').toLowerCase();
  if (toolName.includes('view_image') || toolName.includes('imageview')) return '查看图片';
  if (toolName.includes('apply_patch') || toolName.includes('filechange') || toolName.includes('edit_file') || toolName.includes('write_file')) return '编辑文件';
  if (type === 'commandExecution') return readString(item.command) ?? '命令执行';
  if (type === 'fileChange') return '文件变更';
  if (type === 'mcpToolCall') return `${readString(item.server) ?? 'MCP'} · ${readString(item.tool) ?? 'tool'}`;
  if (type === 'dynamicToolCall') return `${readString(item.namespace) ?? 'tool'} · ${readString(item.tool) ?? 'call'}`;
  if (type === 'webSearch') return `搜索：${readString(item.query) ?? ''}`.trim();
  return type;
}
function approvalTypeFor(method: string): 'command' | 'file' | 'permission' {
  if (method.includes('file') || method.includes('Patch')) return 'file';
  if (method.includes('permissions')) return 'permission';
  return 'command';
}
function approvalTitle(method: string, params: Record<string, any>): string {
  const command = readString(params.command);
  if (command) return command;
  const commandArray = readArray(params.command);
  if (commandArray.length > 0) return commandArray.map(String).join(' ');
  if (method.includes('file') || method.includes('Patch')) return '允许文件变更';
  if (method.includes('permissions')) return '允许权限变更';
  return readString(params.reason) ?? '需要审批';
}
function approvalDetail(params: Record<string, any>): string {
  const parts = [
    readString(params.reason),
    readString(params.cwd),
    readString(params.grantRoot),
    params.permissions ? JSON.stringify(params.permissions, null, 2) : undefined,
  ].filter(Boolean);
  return parts.join('\n') || JSON.stringify(params);
}
function fail(code: string, message: string): never {
  throw new DesktopLocalCodexError(code, message);
}
/** 共用参数/附件校验的失败抛出点：校验失败仍抛本边车的错误类。 */
const invalidArgument = (message: string): never => fail('codex-local/invalid-argument', message);

export class DesktopLocalCodexTransport extends EventEmitter {
  private readonly client: CodexClientPort;
  private readonly providers: DesktopLocalProviders;
  private onEvent?: (event: GatewayEvent) => void;
  readonly allowWrites: boolean;
  private connectPromise: Promise<void> | null = null;
  private disposed = false;
  private readonly loadedThreads = new Set<string>();
  private readonly subscriptions = new Set<string>();
  private readonly activeTurns = new Map<string, string>();
  private readonly startingTurns = new Set<string>();
  private readonly completedDuringStart = new Map<string, Set<string>>();
  private readonly agentMessagePhases = new Map<string, 'commentary' | 'final_answer'>();
  // Messages submitted through this transport publish their own
  // user.message echo (with the stable requestId). The same sends also
  // surface as userMessage items; this registry lets the item handler
  // suppress the item-sourced copy while still publishing genuinely
  // native (desktop-typed) user messages. Entries expire in 2 minutes.
  private ownUserMessages: Array<{ threadId: string; text: string; at: number }> = [];
  private readonly compactionOutputs = new Map<string, { itemId?: string; parts: string[] }>();
  private readonly approvals = new Map<string, ApprovalEntry>();
  private readonly approvalByRpc = new Map<string, string>();
  private readonly activityHistory = new MobileActivityHistory();
  private readonly commandOutput: CodexCommandOutput;
  private projectsCache: { key: string; at: number; value: unknown } | null = null;
  /** 已完成快照且强制重读已成功的桌面快照对象（引用不变即文件未变、缓存快照未换）；见 listAll。 */
  private settledDesktopSnapshot: (ReturnType<typeof desktopSidebar> extends Promise<infer T> ? T : never) | null = null;
  /** 同一快照的强制重读单飞：并发冷读共享同一 promise 与结果，重读在途不算 settled，失败后清空以便重试。 */
  private settledReread: { snapshot: (ReturnType<typeof desktopSidebar> extends Promise<infer T> ? T : never); promise: ReturnType<typeof listThreadsWithSources> } | null = null;
  private catalogCache: { value: { models: PickerModel[]; source: string }; at: number } | null = null;

  constructor(options: DesktopLocalTransportOptions = {}) {
    super();
    this.client = options.client ?? (new RemoteCodexAppServerClient() as unknown as CodexClientPort);
    this.providers = options.providers ?? {};
    this.onEvent = options.onEvent;
    this.allowWrites = options.allowWrites === true;
    this.commandOutput = new CodexCommandOutput(event => this.publish(event));
    this.attachClient();
  }

  setEventSink(sink: ((event: GatewayEvent) => void) | undefined): void {
    this.onEvent = sink;
  }

  private publish(event: GatewayEvent): void {
    if (this.disposed) return;
    try { this.onEvent?.(event); } catch { /* sink 已断开也比阻塞投影重要 */ }
    this.emit('event', event);
  }

  private rememberOwnUserMessage(threadId: string, text: string): void {
    const now = Date.now();
    this.ownUserMessages = this.ownUserMessages.filter(entry => now - entry.at <= 120_000);
    this.ownUserMessages.push({ threadId, text: text.trim(), at: now });
    if (this.ownUserMessages.length > 50) this.ownUserMessages.splice(0, this.ownUserMessages.length - 50);
  }

  private consumeOwnUserMessage(threadId: string, rawText: string): boolean {
    const now = Date.now();
    const text = stripNativeImageTags(normalizeNativeUserText(rawText));
    const index = this.ownUserMessages.findIndex(entry => entry.threadId === threadId && entry.text === text && now - entry.at <= 120_000);
    if (index < 0) return false;
    this.ownUserMessages.splice(index, 1);
    return true;
  }

  private attachClient(): void {
    const on = (event: string, listener: (...args: any[]) => void) => {
      try { this.client.on(event, listener); } catch { /* 无事件能力的替身不阻塞构造 */ }
    };
    on('notification', (message: unknown) => this.handleNotification(message));
    on('serverRequest', (message: unknown) => this.handleServerRequest(message));
    on('ready', (state: unknown) => {
      void state;
      this.publish({ type: 'codex.status', status: 'running' });
      this.resyncSubscribedThreads();
    });
    on('exit', (code: unknown, context?: unknown) => {
      this.commandOutput.flush();
      const shared = readRecord(context)?.shared === true;
      this.publish({ type: 'codex.status', status: code === null && !shared ? 'error' : 'stopped', detail: code == null ? undefined : `Codex app-server 已退出：${String(code)}` });
      for (const [threadId, turnId] of this.activeTurns) {
        if (!shared) this.publish({ type: 'turn.completed', threadId, turnId, status: 'error', createdAt: nowIso() });
      }
      this.activeTurns.clear();
      this.startingTurns.clear();
      this.completedDuringStart.clear();
      this.loadedThreads.clear();
      this.agentMessagePhases.clear();
      this.compactionOutputs.clear();
      for (const approval of this.approvals.values()) {
        this.publish({ type: 'approval.resolved', threadId: approval.threadId, approvalId: approval.approvalId, decision: 'resolved' });
      }
      this.approvals.clear();
      this.approvalByRpc.clear();
    });
    on('stderr', (text: unknown) => this.publish({ type: 'terminal.output', threadId: 'app-server', stream: 'stderr', text: String(text) }));
    on('processError', (error: unknown) =>
      this.publish({ type: 'warning', title: 'Codex app-server 错误', detail: error instanceof Error ? error.message : String(error) }));
  }

  private resyncSubscribedThreads(): void {
    if (this.disposed) return;
    for (const threadId of [...this.subscriptions]) {
      const asOf = Date.now();
      void this.ensureLoaded(threadId).then(thread => {
        if (this.disposed || !this.subscriptions.has(threadId)) return;
        this.publish({ type: 'thread.started', threadId, thread: this.settledThread(thread, asOf) });
      }).catch(() => undefined);
    }
  }
  private settledThread(thread: ThreadRecord, asOf = Date.now()): ThreadRecord {
    if (thread.status === 'running') return thread;
    return { ...thread, localSettledAtMs: asOf } as ThreadRecord;
  }

  async connect(): Promise<void> {
    if (!this.connectPromise) {
      this.connectPromise = this.client.start().catch(error => {
        this.connectPromise = null;
        throw error;
      });
    }
    return this.connectPromise;
  }

  /** 释放本地投影状态并断开到 AgentHost 的链路；本机执行者（codexHost）继续运行。 */
  dispose(): void {
    this.disposed = true;
    this.commandOutput.flush();
    try { this.client.close?.(); } catch { /* 已断开 */ }
    this.removeAllListeners();
  }

  // --- 参数校验 ---------------------------------------------------------

  private requireWrite(method: string): void {
    if (!this.allowWrites) {
      fail('codex-local/write-forbidden', `本机 Codex 写入未启用：${method} 需要边车以 ${DESKTOP_LOCAL_ALLOW_WRITES_ENV}=1 启动`);
    }
  }

  private requireThreadId(params: Record<string, any>): string {
    const threadId = readString(params.threadId) ?? readString(params.sessionId);
    if (!threadId || threadId.length > 256) fail('codex-local/invalid-argument', '缺少有效的会话编号');
    try {
      assertControllableThread(threadId);
    } catch (error) {
      fail('codex-local/unsupported-thread', error instanceof Error ? error.message : String(error));
    }
    if (threadAgent(threadId) !== 'codex') fail('codex-local/unsupported-thread', '仅支持 Codex 原生会话');
    return threadId;
  }

  private async threadSettings(threadId: string): Promise<{ model: string; effort: string } | null> {
    try {
      return this.providers.threadSettings?.(threadId) ?? await desktopThreadSettings(threadId);
    } catch {
      return null;
    }
  }

  // --- 数据提供者（默认复用现有实现，测试可注入隔离替身）---------------—

  private async listAll(refresh: boolean): Promise<{ threads: ThreadRecord[]; sourceStates?: Record<string, unknown>; ready: boolean }> {
    const activeIds = [...this.activeTurns.keys()];
    const read = () => this.providers.listThreads
      ? this.providers.listThreads(refresh, activeIds)
      : // storedThreads 为空：只取 Codex 原生来源（桌面索引 + rollout 索引），
        // nativeAgents=[] 明确排除 deepseek/zcode/claude 的原生镜像来源。
        listThreadsWithSources([], refresh, activeIds, []);
    let result = await read();
    // 冷启动时有界来源缓存先回空快照（status=refreshing，后台继续加载），
    // 来源瞬时失败时是 unavailable 且缓存 2 秒内不再重试；网关靠
    // storedThreads 兜底加轮询，本地没有 stored 就必须等到一次真实结果，
    // 否则上层会把“正在加载”误判成“没有任何会话”。等待上限 4 秒。
    // 但桌面快照本身读超时时会回 EMPTY_DESKTOP_SIDEBAR，有界缓存把它当一次
    // 成功读标成 fresh——状态看似就绪、threadsLoaded 却是假的，桌面线程其实
    // 还没读到。只看状态既等不到它、还会把空项目缓存 15 秒。故本机（非自定义
    // provider）首读为空时直接等桌面快照本身完成（仍在同一 4 秒预算内，
    // 网关全局短预算不变）：快照完成（已加载，或无桌面索引读完仍为空）后
    // 强制重读一次拿到真实合并结果；预算耗尽仍是 EMPTY 则 ready=false，
    // 调用方不得缓存该空结果。并发首读必须共享同一次重读：settled 只在重读
    // 成功后写入，在途时后来者等同一个 promise 拿同一份真实结果，不能绕过它
    // 直接拿自己的初始空读。快照正常读完的空库 probe 立即返回，不会等满。
    let ready = true;
    if (!refresh && !this.providers.listThreads && !result.threads.length) {
      const deadline = Date.now() + 4000;
      ready = false;
      while (Date.now() < deadline) {
        const snapshot = await desktopSidebar(Math.max(1, deadline - Date.now())).catch(() => undefined);
        if (!snapshot || snapshot === EMPTY_DESKTOP_SIDEBAR) break;
        ready = true;
        // 同一已结算快照引用：此前已完成重读且首次读已合并过它（如空库已确认），不再强制重读。
        if (snapshot === this.settledDesktopSnapshot) break;
        // 同一快照只强制重读一次：检查并登记在途 promise 之间不 await，并发
        // 后来者直接等这一份结果。promise 完成回调里才写 settled 并清在途；
        // 失败只清在途、不写 settled，结果按未就绪返回，下一次调用重新重读。
        let pending = this.settledReread;
        if (!pending || pending.snapshot !== snapshot) {
          pending = { snapshot, promise: listThreadsWithSources([], true, activeIds, []) };
          this.settledReread = pending;
          void pending.promise.then(
            () => { if (this.settledReread === pending) { this.settledDesktopSnapshot = snapshot; this.settledReread = null; } },
            () => { if (this.settledReread === pending) this.settledReread = null; },
          );
        }
        try {
          result = await pending.promise;
        } catch {
          ready = false;
          break;
        }
        if (result.threads.length || !snapshot.threadsLoaded) break;
        const status = readRecord(result.sourceStates?.codex)?.status;
        if (status !== 'refreshing' && status !== 'unavailable') break;
        await new Promise(resolve => setTimeout(resolve, Math.min(300, Math.max(0, deadline - Date.now()))));
      }
    }
    return { ...result, ready };
  }

  private async catalog(refresh = false): Promise<{ models: PickerModel[]; source: string }> {
    if (this.providers.readCatalog) {
      const value = await this.providers.readCatalog(refresh);
      return { models: value.models.filter(model => modelAgent(model.model) === 'codex' || model.harness === 'codex'), source: value.source };
    }
    if (!refresh && this.catalogCache && Date.now() - this.catalogCache.at < 5000) return this.catalogCache.value;
    const client = this.client;
    const value = await readModelCatalog(client as never, refresh);
    const filtered = { ...value, models: value.models.filter(model => model.harness === 'codex' || modelAgent(model.model) === 'codex') };
    this.catalogCache = { value: filtered, at: Date.now() };
    return filtered;
  }

  private async userSettings(): Promise<{ model?: string; reasoningEffort?: string }> {
    if (this.providers.userSettings) return this.providers.userSettings();
    return readUserSettings();
  }

  private async resolveModelEffort(model: string | undefined, effort: string | undefined): Promise<{ model?: string; effort?: string }> {
    if (!model && !effort) return {};
    if (!model) return { effort };
    const entry = (await this.catalog()).models.find(item => item.model === model);
    if (!entry) fail('codex-local/invalid-argument', '该模型不在控制台可选列表中，请刷新模型列表');
    if (effort && !entry.supportedReasoningEfforts.some(item => item.reasoningEffort === effort)) {
      fail('codex-local/invalid-argument', '当前模型不支持所选思考等级，请重新选择');
    }
    if (effort) return { model, effort };
    const saved = (await this.userSettings()).reasoningEffort;
    const resolved = saved && entry.supportedReasoningEfforts.some(item => item.reasoningEffort === saved)
      ? saved
      : entry.defaultReasoningEffort;
    return { model, ...(resolved ? { effort: resolved } : {}) };
  }

  /** 与 SessionManager.permissionOverrides 同表（thread/start 与 turn/start 的
   *  字段差异也照原样：前者用 sandbox，后者用 sandboxPolicy）。 */
  private async permissionAccess(permission: string | undefined): Promise<Record<string, unknown>> {
    if (!permission) return {};
    if (!['ask', 'auto', 'full', 'custom'].includes(permission)) fail('codex-local/invalid-argument', '权限模式无效');
    if (permission === 'custom') return { ...(await readCustomPermissions()) };
    if (permission === 'full') {
      return { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
    }
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: permission === 'auto' ? 'auto_review' : 'user',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite' },
    };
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
        return fail('codex-local/unknown-method', `不支持的方法：${method}（仅 phase1 的 ${DESKTOP_LOCAL_METHODS.join('/')}，不透传原生请求）`);
    }
  }

  private async status(): Promise<unknown> {
    let connection: unknown = null;
    let clientStatus: unknown = null;
    try { connection = this.client.connectionState(); } catch { /* 未连接时状态仍可回 */ }
    try { clientStatus = await this.client.status(); } catch { /* status 是诊断面，失败不阻塞 */ }
    return {
      scope: 'codex',
      protocol: DESKTOP_LOCAL_PROTOCOL,
      writeEnabled: this.allowWrites,
      connected: readRecord(connection)?.initialized === true || readRecord(clientStatus)?.initialized === true,
      connection,
      client: clientStatus,
      running: [...this.activeTurns.keys()],
      subscriptions: [...this.subscriptions],
      loaded: [...this.loadedThreads],
    };
  }

  private async list(params: Record<string, any>): Promise<unknown> {
    const limit = optInt(params.limit, '列表数量', 1, 500, 40, invalidArgument);
    const offset = params.cursor === undefined || params.cursor === null || params.cursor === ''
      ? 0
      : optInt(params.cursor, '列表游标', 0, 1_000_000, 0, invalidArgument);
    const projectPath = optString(params.projectPath, '项目路径', invalidArgument);
    const projectKey = projectPath ? canonicalProjectPath(projectPath).toLowerCase() : '';
    const { threads, sourceStates } = await this.listAll(params.refresh === true);
    const settledAt = Date.now();
    const filtered = threads
      .filter(thread => threadAgent(thread.id) === 'codex')
      .filter(thread => !projectKey || (thread.projectPath ? canonicalProjectPath(thread.projectPath).toLowerCase() === projectKey : false))
      .map(thread => {
        const activeGoal = readRecord((thread as any).goal)?.status === 'active';
        const active = this.activeTurns.has(thread.id) || this.startingTurns.has(thread.id) || activeGoal;
        if (active) return thread.status !== 'running' ? { ...thread, status: 'running' as ThreadRecord['status'] } : thread;
        if (thread.status !== 'running') return { ...thread, localSettledAtMs: settledAt };
        return thread;
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      threads: page,
      total: filtered.length,
      hasMore: nextOffset < filtered.length,
      nextCursor: nextOffset < filtered.length ? String(nextOffset) : null,
      ...(sourceStates ? { sourceStates } : {}),
    };
  }

  private async projects(params: Record<string, any>): Promise<unknown> {
    const roots = readArray(params.roots)
      .filter((value): value is string => typeof value === 'string' && path.isAbsolute(value))
      .slice(0, 200);
    const cacheKey = roots.join('\n');
    if (this.projectsCache && this.projectsCache.key === cacheKey && Date.now() - this.projectsCache.at < 15000) {
      return this.projectsCache.value;
    }
    const { threads, ready } = await this.listAll(false);
    const value = { projects: await buildLocalProjects(roots, threads) };
    // 桌面快照未就绪的空结果不进 15 秒缓存，否则快照随后就绪后仍先回空项目。
    if (ready) this.projectsCache = { key: cacheKey, at: Date.now(), value };
    return value;
  }

  private async models(params: Record<string, any>): Promise<unknown> {
    const catalog = await this.catalog(params.refresh === true);
    const saved = (await this.userSettings().catch((): { model?: string } => ({}))).model;
    const defaultModel = catalog.models.some(model => model.model === saved) ? saved : catalog.models[0]?.model;
    return { models: catalog.models, source: catalog.source, ...(defaultModel ? { defaultModel } : {}) };
  }

  private recordFromNativeThread(thread: Record<string, any> | undefined, threadId: string, fallback: Partial<ThreadRecord> = {}): ThreadRecord {
    const createdAt = nativeIso(thread?.createdAt, fallback.createdAt ?? nowIso());
    const updatedAt = nativeIso(thread?.recencyAt ?? thread?.updatedAt, fallback.updatedAt ?? createdAt);
    const activeTurn = this.activeTurns.get(threadId);
    return {
      id: threadId,
      title: readString(thread?.name) ?? readString(thread?.preview) ?? fallback.title ?? 'Codex 会话',
      ...(readString(thread?.cwd) ?? fallback.projectPath ? { projectPath: readString(thread?.cwd) ?? fallback.projectPath } : {}),
      status: activeTurn ? 'running' : mapThreadStatus(readString(thread?.status) ?? readString(readRecord(thread?.status)?.type), fallback.status ?? 'idle'),
      createdAt,
      updatedAt,
    };
  }

  private async ensureLoaded(threadId: string, options: { model?: string; projectPath?: string } = {}): Promise<ThreadRecord> {
    if (this.loadedThreads.has(threadId)) {
      const rebound = readRecord(await this.client.request('thread/read', { threadId, includeTurns: false }));
      return this.recordFromNativeThread(readRecord(rebound?.thread), threadId);
    }
    await this.connect();
    const route = options.model ? await consoleModelOverrides(this.client as never, options.model) : { modelProvider: undefined as string | undefined, config: undefined };
    const savedModel = route.modelProvider ? (await this.threadSettings(threadId))?.model : undefined;
    const resumed = readRecord(await this.client.request('thread/resume', {
      ...(route.modelProvider ? { modelProvider: route.modelProvider, config: route.config } : {}),
      threadId,
      cwd: options.projectPath || undefined,
      model: options.model || savedModel,
      excludeTurns: true,
      initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' },
    }));
    const thread = readRecord(resumed?.thread);
    const page = readRecord(resumed?.initialTurnsPage);
    const turns = Array.isArray(page?.data) ? page.data : Array.isArray(thread?.turns) ? thread.turns : [];
    const active = turns.map(readRecord).reverse().find(turn => turn?.status === 'inProgress');
    const activeId = readString(active?.id);
    if (activeId) this.activeTurns.set(threadId, activeId);
    this.loadedThreads.add(threadId);
    return this.recordFromNativeThread(thread, threadId, { projectPath: options.projectPath });
  }

  private async open(params: Record<string, any>): Promise<unknown> {
    const threadId = this.requireThreadId(params);
    const asOf = Date.now();
    const loaded = await this.ensureLoaded(threadId, {
      model: optString(params.model, '模型', invalidArgument, 256),
      projectPath: optString(params.projectPath ?? params.cwd, '项目路径', invalidArgument),
    });
    const thread = this.settledThread(loaded, asOf);
    const subscribe = params.subscribe !== false;
    if (subscribe) this.subscriptions.add(threadId);
    this.publish({ type: 'thread.started', threadId, thread });
    return {
      thread,
      status: thread.status,
      settings: await this.threadSettings(threadId),
      subscribed: this.subscriptions.has(threadId),
    };
  }

  private localStatus(threadId: string, events: GatewayEvent[]): ThreadRecord['status'] {
    if (this.activeTurns.has(threadId) || this.startingTurns.has(threadId)) return 'running';
    const lifecycle = latestMobileThreadLifecycle(events, []);
    if (!lifecycle) return 'idle';
    return lifecycle.type === 'turn.started' ? 'running' : (lifecycle.status as ThreadRecord['status']) || 'idle';
  }

  private async history(params: Record<string, any>): Promise<unknown> {
    const threadId = this.requireThreadId(params);
    if (params.summary === true) return { totalTurns: await readCodexTurnCount(this.client, threadId) };
    if (params.eventIds !== undefined) {
      if (!Array.isArray(params.eventIds) || params.eventIds.length > 100
        || !params.eventIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 2000)) {
        fail('codex-local/invalid-argument', '操作记录编号无效');
      }
      return { events: (await readCodexActivityEventsByIds(threadId, params.eventIds)).filter(Boolean) };
    }
    let events: GatewayEvent[];
    let hasMore: boolean;
    if (params.count !== undefined && params.count !== null) {
      const count = optInt(params.count, '历史数量', 20, 20000, 200, invalidArgument);
      const raw = this.providers.readEventsByCount
        ? await this.providers.readEventsByCount(threadId, count)
        : await readCodexThreadEvents(threadId, count);
      const visible = confirmedToolChanges(raw.filter(isVisibleMobileThreadEvent)).map(event => deferMobileActivityDetails(event) as GatewayEvent);
      const selected = selectConversationPage(visible, count);
      hasMore = visible.length > selected.length;
      events = coalesceMessageDeltas(selected);
    } else {
      const turns = optInt(params.turns, '历史轮数', 1, 2000, 10, invalidArgument);
      const preview = this.providers.readPreview
        ? await this.providers.readPreview(threadId, turns)
        : await readCodexConversationPreview(threadId, turns);
      const selected = selectConversationTurns(preview, turns);
      hasMore = preview.length > selected.length;
      events = coalesceMessageDeltas(params.activityDetails === 'per-event' ? selected : this.activityHistory.compact(selected)) as GatewayEvent[];
    }
    // Rollout projection carries gateway uploads as local-path attachments
    // (the gateway HTTP route recovers them to image/file refs before
    // responding). Local history must do the same recovery or consumers
    // that only read structured refs render text-only bubbles.
    events = await recoverMobileUploadImages(await recoverMobileUploadFiles(events));
    return {
      threadId,
      events,
      hasMore,
      status: this.localStatus(threadId, events),
      settings: await this.threadSettings(threadId),
    };
  }

  private async create(params: Record<string, any>): Promise<unknown> {
    // 附件编号校验必须在 thread/start 写入之前完成，校验失败不建空会话。
    const attachments = readAttachmentRefs(params, invalidArgument);
    // 本体存在性一并预解析（只读统计/清单）：缺文件在建会话前失败。
    await Promise.all([resolveFiles(attachments.files), codexImageInputs(attachments.images)]);
    const cwdRaw = optString(params.cwd ?? params.projectPath, '项目路径', invalidArgument);
    let cwd: string | undefined;
    if (cwdRaw) {
      if (!path.isAbsolute(cwdRaw)) fail('codex-local/invalid-argument', '项目路径必须是完整路径');
      cwd = canonicalProjectPath(cwdRaw);
      const info = await stat(cwd).catch(() => null);
      if (!info?.isDirectory()) fail('codex-local/invalid-argument', '项目目录不存在');
    }
    const model = optString(params.model, '模型', invalidArgument, 256);
    const effort = optString(params.effort, '思考等级', invalidArgument, 128);
    const { effort: resolvedEffort } = await this.resolveModelEffort(model, effort);
    const route = model ? await consoleModelOverrides(this.client as never, model) : { modelProvider: undefined as string | undefined, config: undefined };
    const access = await this.permissionAccess(optString(params.permission, '权限模式', invalidArgument, 32));
    const result = readRecord(await this.client.request('thread/start', {
      ...(route.modelProvider ? { modelProvider: route.modelProvider, config: route.config } : {}),
      ...(params.fast !== undefined ? { serviceTier: params.fast === true ? 'fast' : 'default' } : {}),
      cwd,
      model: model || undefined,
      approvalPolicy: access.approvalPolicy,
      approvalsReviewer: access.approvalsReviewer,
      sandbox: access.sandbox,
    }));
    const threadId = readString(result?.thread?.id) ?? readString(readRecord(result?.thread)?.id);
    if (!threadId) fail('codex-local/upstream', 'Codex 未返回新会话编号');
    this.loadedThreads.add(threadId);
    this.subscriptions.add(threadId);
    const initialText = optString(params.initialText ?? params.text, '初始消息', invalidArgument, MAX_TEXT_CHARS);
    const record = this.recordFromNativeThread(readRecord(result?.thread), threadId, {
      projectPath: cwd,
      title: initialText?.trim() ? initialText.trim().replace(/\s+/g, ' ').slice(0, 40) : '新对话',
    });
    this.publish({
      type: 'thread.started', threadId, thread: record,
      ...(readString(params.requestId) ? { requestId: readString(params.requestId) } : {}),
    });
    let turnId: string | undefined;
    if (initialText?.trim() || attachments.images.length || attachments.files.length) {
      const sent = await this.sendInternal({ threadId, text: initialText ?? '', images: attachments.images, files: attachments.files, model, effort: resolvedEffort, fast: params.fast, permission: params.permission, requestId: params.requestId, cwd });
      turnId = readString(readRecord(sent)?.turnId);
    }
    return { threadId, thread: { ...record, ...(turnId ? { status: 'running' as ThreadRecord['status'] } : {}) }, ...(turnId ? { turnId } : {}), ...(model ? { model } : {}), ...(resolvedEffort ? { effort: resolvedEffort } : {}) };
  }

  private async send(params: Record<string, any>): Promise<unknown> {
    return this.sendInternal(params);
  }

  private async sendInternal(params: Record<string, any>): Promise<unknown> {
    const threadId = this.requireThreadId(params);
    const attachments = readAttachmentRefs(params, invalidArgument);
    const text = readString(params.text) ?? '';
    if (!text.trim() && !attachments.images.length && !attachments.files.length) fail('codex-local/invalid-argument', '请输入消息或添加附件');
    if (text.length > MAX_TEXT_CHARS) fail('codex-local/invalid-argument', '消息过长');
    const requestId = optString(params.requestId, '请求编号', invalidArgument, 256);
    const queueOnly = params.mode === 'queue';
    if (this.startingTurns.has(threadId)) fail('codex-local/busy', '当前任务仍在运行，请等待完成或先停止。');
    this.startingTurns.add(threadId);
    try {
    // 附件、本体只在真正提交时按编号解析一次（steer 与 start 共用缓存）：
    // 图片走网关 codexImageInputs（localImage），文件走 resolveFiles +
    // codexFilePrompt 信封，与 SessionManager 的 turn/start、turn/steer 同序。
    let resolvedPromise: Promise<{ files: Awaited<ReturnType<typeof resolveFiles>>; images: Awaited<ReturnType<typeof codexImageInputs>> }> | undefined;
    const resolveAttachments = () => resolvedPromise ??= Promise.all([
      resolveFiles(attachments.files),
      codexImageInputs(attachments.images),
    ]).then(([files, images]) => ({ files, images }));
    const steerActive = async (): Promise<unknown> => {
      const expectedTurnId = optString(params.expectedTurnId, '轮次编号', invalidArgument, 256) ?? this.activeTurns.get(threadId);
      if (!expectedTurnId) return null;
      if (queueOnly) fail('codex-local/busy', '当前任务仍在运行，消息等待下一轮');
      const { files: resolvedFiles, images: inputImages } = await resolveAttachments();
      const prompt = codexFilePrompt(text, resolvedFiles);
      this.rememberOwnUserMessage(threadId, text);
      await this.client.request('turn/steer', {
        threadId,
        expectedTurnId,
        input: [...(prompt.trim() ? [{ type: 'text', text: prompt, text_elements: [] }] : []), ...inputImages],
      });
      this.publish({ type: 'user.message', threadId, text, turnId: expectedTurnId, steer: true, ...(requestId ? { requestId } : {}), ...(attachments.images.length ? { images: attachments.images } : {}), ...(attachments.files.length ? { files: attachments.files } : {}) });
      return { threadId, turnId: expectedTurnId, delivery: 'guide' };
    };
    const guided = await steerActive();
    if (guided) return guided;
    const model = optString(params.model, '模型', invalidArgument, 256);
    const effort = optString(params.effort, '思考等级', invalidArgument, 128);
    const cwd = optString(params.cwd ?? params.projectPath, '项目路径', invalidArgument);
    const { effort: resolvedEffort } = await this.resolveModelEffort(model, effort);
    await this.ensureLoaded(threadId, { model, projectPath: cwd });
    // resume 时从 initialTurnsPage 发现了在途轮次（turn 起于边车连接前）：
    // 与本地已跟踪的活动轮次同样走 steer，而不是报忙。
    const guidedAfterResume = await steerActive();
    if (guidedAfterResume) return guidedAfterResume;
    const access = await this.permissionAccess(optString(params.permission, '权限模式', invalidArgument, 32));
    const { files: resolvedFiles, images: inputImages } = await resolveAttachments();
    const turnParams: Record<string, any> = {
      threadId,
      input: [...(text || resolvedFiles.length ? [{ type: 'text', text: codexFilePrompt(text, resolvedFiles), text_elements: [] }] : []), ...inputImages],
      cwd: cwd || undefined,
      model: model || undefined,
      effort: resolvedEffort,
      ...(params.fast !== undefined ? { serviceTier: params.fast === true ? 'fast' : 'default' } : {}),
      approvalPolicy: access.approvalPolicy,
      approvalsReviewer: access.approvalsReviewer,
      sandboxPolicy: access.sandboxPolicy,
    };
    this.rememberOwnUserMessage(threadId, text);
    this.completedDuringStart.set(threadId, new Set());
    let response: unknown;
    try {
      response = await this.client.request('turn/start', turnParams);
    } catch (error) {
      if (!/thread not found/i.test(error instanceof Error ? error.message : String(error))) throw error;
      this.loadedThreads.delete(threadId);
      await this.ensureLoaded(threadId, { model, projectPath: cwd });
      const guidedRetry = await steerActive();
      if (guidedRetry) return guidedRetry;
      response = await this.client.request('turn/start', turnParams);
    }
    const turnId = readNestedString(response, ['turn', 'id']);
    if (turnId && !this.completedDuringStart.get(threadId)?.has(turnId) && !this.activeTurns.has(threadId)) {
      this.activeTurns.set(threadId, turnId);
    }
    this.publish({ type: 'user.message', threadId, ...(turnId ? { turnId } : {}), ...(requestId ? { requestId } : {}), text, ...(attachments.images.length ? { images: attachments.images } : {}), ...(attachments.files.length ? { files: attachments.files } : {}) });
    return { threadId, ...(turnId ? { turnId } : {}), delivery: 'start' };
    } finally {
      this.startingTurns.delete(threadId);
      this.completedDuringStart.delete(threadId);
    }
  }

  private async currentTurnId(threadId: string): Promise<string | undefined> {
    const tracked = this.activeTurns.get(threadId);
    if (tracked) return tracked;
    const result = readRecord(await this.client.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }));
    const turns = Array.isArray(result?.data) ? result.data : [];
    const turn = turns.map(readRecord).find(item => item?.status === 'inProgress');
    return this.activeTurns.get(threadId) || readString(turn?.id);
  }

  private async cancel(params: Record<string, any>): Promise<unknown> {
    const threadId = this.requireThreadId(params);
    const requestId = optString(params.requestId, '请求编号', invalidArgument, 256);
    const turnId = optString(params.turnId, '轮次编号', invalidArgument, 256) ?? await this.currentTurnId(threadId);
    if (!turnId) fail('codex-local/no-active-turn', '当前会话没有正在运行的任务');
    await this.client.request('turn/interrupt', { threadId, turnId });
    if (this.activeTurns.get(threadId) === turnId) this.activeTurns.delete(threadId);
    this.publish({ type: 'turn.completed', threadId, turnId, status: 'interrupted', ...(requestId ? { requestId } : {}), createdAt: nowIso() });
    return { threadId, turnId, status: 'interrupted' };
  }

  private async subscribe(params: Record<string, any>): Promise<unknown> {
    const threadId = this.requireThreadId(params);
    return this.open({ ...params, threadId, subscribe: true });
  }

  private async unsubscribe(params: Record<string, any>): Promise<unknown> {
    const threadId = this.requireThreadId(params);
    this.subscriptions.delete(threadId);
    return { threadId, subscribed: false };
  }

  private registerApproval(entry: ApprovalEntry): void {
    this.approvals.set(entry.approvalId, entry);
    this.approvalByRpc.set(String(entry.rpcId), entry.approvalId);
  }

  private async respond(params: Record<string, any>): Promise<unknown> {
    const approvalId = readString(params.approvalId) ?? (params.id !== undefined ? String(params.id) : undefined);
    if (!approvalId) fail('codex-local/invalid-argument', '缺少审批编号');
    const entry = this.approvals.get(approvalId);
    const rpcId: number | string = entry?.rpcId ?? params.rpcId ?? approvalId;
    const threadId = entry?.threadId ?? readString(params.threadId) ?? 'unknown';
    let decision = readString(params.decision) ?? 'accept';
    if (readRecord(params.error)) {
      const error = readRecord(params.error)!;
      this.client.respondError(rpcId as number | string, typeof error.code === 'number' ? error.code : -32601, readString(error.message) ?? 'request failed');
      decision = 'resolved';
    } else if ('result' in params) {
      await this.client.respond(rpcId as number | string, params.result);
    } else if (readRecord(params.answers)) {
      const answers = params.answers as Record<string, { answers: string[] }>;
      if (entry?.method === mcpElicitationMethod) {
        await this.client.respond(rpcId as number | string, { action: 'accept', content: elicitationAnswer(entry.detail, answers) });
      } else {
        let questions: Array<{ id: string; question: string }> = [];
        try { questions = (JSON.parse(entry?.detail || '{}').questions || []) as typeof questions; } catch { questions = []; }
        const result: Record<string, { answers: string[] }> = {};
        for (const question of questions) {
          const values = answers[question.id]?.answers;
          if (!Array.isArray(values) || values.length !== 1 || !values[0].trim()) fail('codex-local/invalid-argument', '请回答所有问题');
          result[question.id] = { answers: [values[0]] };
        }
        await this.client.respond(rpcId as number | string, { answers: result });
        const replies = questions.map(question => ({ question: question.question, answer: result[question.id].answers[0] }));
        this.publish({
          type: 'user.message', threadId, text: replies.map(reply => reply.answer).join('\n'),
          questionReplyId: approvalId, questionReplies: replies,
        });
      }
      decision = 'accept';
    } else {
      if (decision !== 'accept' && decision !== 'decline') fail('codex-local/invalid-argument', '审批决定无效');
      const result = entry?.method === mcpElicitationMethod
        ? elicitationDecision(entry.detail, decision as 'accept' | 'decline')
        : entry?.method === 'item/permissions/requestApproval'
          ? { permissions: decision === 'accept' ? entry.permissions ?? {} : {}, scope: 'turn' }
          : { decision };
      await this.client.respond(rpcId as number | string, result);
    }
    this.approvals.delete(approvalId);
    this.approvalByRpc.delete(String(rpcId));
    this.publish({ type: 'approval.resolved', threadId, approvalId, decision: decision as 'accept' | 'decline' | 'resolved' });
    return { approvalId, decision, threadId };
  }

  // --- 原生通知 -> GatewayEvent 投影（SessionManager 纯子集）---------------

  private finishCompaction(threadId: string, status: 'ok' | 'error' | 'cancelled', itemId?: string): void {
    const current = this.compactionOutputs.get(threadId);
    const matches = current && (!itemId || !current.itemId || itemId === current.itemId);
    if (matches) this.compactionOutputs.delete(threadId);
    this.publish({
      type: 'context.compaction', threadId, itemId: itemId ?? current?.itemId,
      title: '压缩上下文', status,
      ...(matches && current?.parts.length ? { text: current.parts.join('') } : {}),
    });
  }

  private handleNotification(message: unknown): void {
    const event = readRecord(message);
    if (!event) return;
    const method = readString(event.method) ?? '';
    if (method !== 'item/commandExecution/outputDelta') this.commandOutput.flush();
    const params = readRecord(event.params) ?? {};
    const threadId = readNestedString(params, ['thread', 'id']) ?? readString(params.threadId) ?? 'unknown';
    if ((method === 'turn/started' || method === 'turn/completed') && this.compactionOutputs.has(threadId)) {
      this.finishCompaction(threadId, 'cancelled');
    }

    if (method === 'thread/settings/updated') {
      const settings = readRecord(params.threadSettings);
      if (threadId !== 'unknown' && settings && Object.hasOwn(settings, 'serviceTier') && (settings.serviceTier === null || typeof settings.serviceTier === 'string')) {
        this.publish({ type: 'thread.settings.updated', threadId, serviceTier: settings.serviceTier });
      }
      return;
    }
    if (method === 'serverRequest/resolved') {
      const approvalId = this.approvalByRpc.get(String(params.requestId));
      if (approvalId) {
        this.approvals.delete(approvalId);
        this.approvalByRpc.delete(String(params.requestId));
        this.publish({ type: 'approval.resolved', threadId, approvalId, decision: 'resolved' });
      }
      return;
    }
    if (method === 'thread/started') {
      const thread = readRecord(params.thread);
      const id = readString(thread?.id);
      if (id) {
        this.loadedThreads.add(id);
        const record = this.recordFromNativeThread(thread, id);
        this.publish({ type: 'thread.started', threadId: id, thread: record });
      }
      return;
    }
    if (method === 'thread/status/changed') {
      const backendStatus = readString(params.status) ?? readNestedString(params, ['status', 'type']);
      let status = mapThreadStatus(backendStatus);
      if (backendStatus === 'notLoaded') {
        this.loadedThreads.delete(threadId);
        const turnId = this.activeTurns.get(threadId);
        this.activeTurns.delete(threadId);
        if (turnId) {
          status = 'interrupted';
          this.publish({ type: 'turn.completed', threadId, turnId, status, createdAt: nowIso() });
        }
      } else if (status === 'running') {
        // 仅登记为已加载信号；活动轮次以 turn/started 为准。
        this.loadedThreads.add(threadId);
      } else {
        const turnId = this.activeTurns.get(threadId);
        if (turnId) {
          this.activeTurns.delete(threadId);
          const completionStatus = status === 'error' ? 'error' : status === 'interrupted' ? 'interrupted' : 'completed';
          this.publish({ type: 'turn.completed', threadId, turnId, status: completionStatus, createdAt: nowIso() });
        }
      }
      this.publish({
        type: 'thread.started', threadId,
        thread: { id: threadId, title: '', status, createdAt: nowIso(), updatedAt: nowIso() },
      });
      return;
    }
    if (method === 'thread/name/updated') {
      const title = readString(params.threadName);
      if (title && threadId !== 'unknown') {
        this.publish({
          type: 'thread.started', threadId,
          thread: { id: threadId, title, status: this.activeTurns.has(threadId) ? 'running' : 'idle', createdAt: nowIso(), updatedAt: nowIso() },
        });
      }
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      if (threadId !== 'unknown') this.publish({ type: 'usage.updated', threadId });
      return;
    }
    if (method === 'turn/started') {
      const turnId = readNestedString(params, ['turn', 'id']) ?? readString(params.turnId);
      if (turnId) this.activeTurns.set(threadId, turnId);
      if (threadId !== 'unknown') {
        this.publish({ type: 'turn.started', threadId, turnId, createdAt: nowIso(), ...(turnId ? { eventId: `turn-started:${threadId}:${turnId}` } : {}) });
        this.publish({
          type: 'thread.started', threadId,
          thread: { id: threadId, title: '', status: 'running', createdAt: nowIso(), updatedAt: nowIso() },
        });
      }
      return;
    }
    if (method === 'item/agentMessage/delta') {
      const text = readString(params.delta) ?? readString(params.text) ?? '';
      if (!text) return;
      const compact = this.compactionOutputs.get(threadId);
      if (compact) { compact.parts.push(text); return; }
      const itemId = readString(params.itemId);
      const phaseKey = itemId ? `${threadId}\0${itemId}` : undefined;
      const explicitPhase = messagePhase(params.phase);
      if (phaseKey && explicitPhase) this.agentMessagePhases.set(phaseKey, explicitPhase);
      const phase = explicitPhase ?? (phaseKey ? this.agentMessagePhases.get(phaseKey) : undefined);
      this.publish({
        type: 'message.delta', threadId, text, itemId,
        turnId: readString(params.turnId),
        ...(phase ? { phase } : {}),
      });
      return;
    }
    if (method === 'item/reasoning/summaryTextDelta') {
      const text = readString(params.delta);
      if (text) this.publish({ type: 'reasoning.summary', threadId, turnId: readString(params.turnId), itemId: readString(params.itemId), text });
      return;
    }
    if (method === 'turn/plan/updated') {
      const plan = readArray(params.plan).map((entry: any) => `${entry.status === 'completed' ? '✓' : entry.status === 'inProgress' ? '进行中' : '待开始'} ${entry.step}`).join('\n');
      this.publish({ type: 'plan.updated', threadId, turnId: readString(params.turnId), title: '任务计划', text: [readString(params.explanation), plan].filter(Boolean).join('\n') });
      return;
    }
    if (method === 'item/plan/delta') {
      const text = readString(params.delta) ?? '';
      if (text) this.publish({ type: 'tool.output', threadId, itemId: readString(params.itemId), text });
      return;
    }
    if (method === 'turn/completed') {
      this.commandOutput.finishThread(threadId);
      const turnId = readNestedString(params, ['turn', 'id']) ?? readString(params.turnId) ?? this.activeTurns.get(threadId);
      const activeTurnId = this.activeTurns.get(threadId);
      if (turnId && activeTurnId && turnId !== activeTurnId) return;
      if (turnId) this.completedDuringStart.get(threadId)?.add(turnId);
      this.activeTurns.delete(threadId);
      for (const key of this.agentMessagePhases.keys()) if (key.startsWith(`${threadId}\0`)) this.agentMessagePhases.delete(key);
      const status = readString(params.status) ?? readNestedString(params, ['turn', 'status']) ?? 'completed';
      const mappedStatus = mapThreadStatus(status, 'completed');
      this.publish({ type: 'turn.completed', threadId, turnId, status: mappedStatus, createdAt: nowIso() });
      const terminalError = readRecord(readRecord(params.turn)?.error) ?? readRecord(params.error);
      if (terminalError || mappedStatus === 'error') {
        // 不做容量重试：本地只呈现错误，是否重试由用户/网关策略决定。
        this.publish({ type: 'error', threadId, turnId, ...codexErrorPresentation(terminalError ?? { message: '任务执行失败' }) });
      }
      return;
    }
    if (method === 'turn/diff/updated') {
      this.publish({ type: 'diff.updated', threadId, turnId: readString(params.turnId), diff: readString(params.diff) ?? '' });
      return;
    }
    if (method === 'item/commandExecution/outputDelta') {
      this.commandOutput.append(threadId, readString(params.itemId), readString(params.delta) ?? '');
      return;
    }
    if (method === 'item/fileChange/outputDelta') {
      const text = readString(params.delta) ?? '';
      if (text) this.publish({ type: 'tool.output', threadId, itemId: readString(params.itemId), text });
      return;
    }
    if (method === 'item/fileChange/patchUpdated') {
      const changes = readArray(params.changes);
      this.publish({
        type: 'file.changed', threadId, turnId: readString(params.turnId),
        itemId: readString(params.itemId),
        files: changes.map((change: any) => readString(change?.path) ?? readString(change?.file) ?? 'unknown'),
        summary: `${changes.length} 个文件变更`,
        diff: changes.map((change: any) => readString(change?.diff) ?? '').filter(Boolean).join('\n'),
      });
      return;
    }
    if (method === 'warning' || method === 'guardianWarning' || method === 'configWarning') {
      this.publish({
        type: 'warning',
        ...(threadId === 'unknown' ? {} : { threadId }),
        title: readString(params.title) ?? method,
        detail: readString(params.message) ?? readString(params.detail) ?? JSON.stringify(params),
      });
      return;
    }
    if (method === 'error') {
      const willRetry = params.willRetry === true;
      const presentation = codexErrorPresentation(params.error ?? { message: readString(params.message) ?? JSON.stringify(params) }, willRetry);
      this.publish({ type: 'error', ...(threadId === 'unknown' ? {} : { threadId }), turnId: readString(params.turnId), ...presentation });
      return;
    }
    if (method === 'remoteControl/status/changed') return;
    if (method === 'item/autoApprovalReview/started' || method === 'item/autoApprovalReview/completed' || method === 'autoApprovalReview/strictReviewRequired') {
      const review = readRecord(params.review);
      const status = readString(review?.status);
      if (method === 'item/autoApprovalReview/completed' && status && status !== 'approved') {
        this.publish({
          type: 'tool.completed', threadId,
          itemId: `approval-review:${readString(params.reviewId) ?? readString(params.targetItemId) ?? 'unknown'}`,
          status: status === 'denied' ? 'error' : 'cancelled',
          detail: readString(review?.rationale) ?? (status === 'denied' ? '自动审批未通过' : status === 'timedOut' ? '自动审批超时' : '自动审批已中止'),
        });
      }
      return;
    }
    if (method === 'item/started') {
      const item = readRecord(params.item);
      const question = desktopAsyncQuestionEvent(threadId, item as never);
      if (question) { this.publish(question); return; }
      const itemType = readString(item?.type) ?? 'tool';
      if (itemType === 'contextCompaction') {
        const itemId = readString(item?.id);
        const current = this.compactionOutputs.get(threadId);
        if (current?.itemId === itemId && current) return;
        if (current) this.finishCompaction(threadId, 'cancelled');
        this.compactionOutputs.set(threadId, { itemId, parts: [] });
        this.publish({ type: 'context.compaction', threadId, itemId, title: '压缩上下文', status: 'running' });
        return;
      }
      if (itemType === 'userMessage' || itemType === 'reasoning') return;
      if (itemType === 'agentMessage') {
        const itemId = readString(item?.id);
        const phase = messagePhase(item?.phase);
        if (itemId && phase) this.agentMessagePhases.set(`${threadId}\0${itemId}`, phase);
        return;
      }
      const collabStarted = item ? collabItemPresentation(item) : undefined;
      if (collabStarted) {
        this.publish({
          type: 'tool.started', threadId, itemId: readString(item?.id),
          title: collabStarted.title, toolName: collabStarted.action, toolKind: itemType,
          subagent: true, detail: collabStarted.detail,
        });
        return;
      }
      this.publish({
        type: 'tool.started', threadId, itemId: readString(item?.id),
        title: toolTitle(item),
        toolName: readString(item?.tool) ?? readString(item?.name) ?? ({ commandExecution: 'exec_command', fileChange: 'apply_patch', webSearch: 'web_search', imageView: 'view_image' } as Record<string, string>)[itemType] ?? itemType,
        toolKind: itemType,
        detail: itemType === 'imageView' ? historyToolPresentation('imageView', JSON.stringify(item)).detail
          : itemType === 'commandExecution' ? JSON.stringify({ command: item?.command, cwd: item?.cwd })
          : item?.arguments != null ? (typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments))
          : item?.input != null ? (typeof item.input === 'string' ? item.input : JSON.stringify(item.input))
          : itemType === 'webSearch' ? JSON.stringify({ query: item?.query }) : itemType,
      });
      return;
    }
    if (method === 'item/completed') {
      const item = readRecord(params.item);
      const question = desktopAsyncQuestionEvent(threadId, item as never);
      if (question) { this.publish(question); return; }
      const itemType = readString(item?.type);
      if (itemType === 'contextCompaction') {
        this.finishCompaction(threadId, itemStatus(item) === 'ok' ? 'ok' : itemStatus(item), readString(item?.id));
        return;
      }
      if (itemType === 'agentMessage') {
        const itemId = readString(item?.id);
        const phaseKey = itemId ? `${threadId}\0${itemId}` : undefined;
        const phase = messagePhase(item?.phase) ?? (phaseKey ? this.agentMessagePhases.get(phaseKey) : undefined);
        if (phaseKey) this.agentMessagePhases.delete(phaseKey);
        if (this.compactionOutputs.has(threadId)) return;
        const text = readString(item?.text);
        if (text) {
          this.publish({
            type: 'message.delta', threadId, text, itemId,
            turnId: readString(params.turnId) ?? readString(item?.turnId),
            ...(phase ? { phase } : {}),
            textComplete: true, textSnapshot: true,
          });
        }
        return;
      }
      if (itemType === 'userMessage') {
        const rawText = readArray(item?.content).map(part => readString(readRecord(part)?.text) ?? '').join('\n');
        const notification = subagentNotificationEvent(rawText, threadId);
        if (notification) { this.publish({ ...notification, turnId: readString(params.turnId) }); return; }
        // Sends submitted through this transport already published their
        // own user.message echo with the stable requestId; suppress the
        // item-sourced copy. A genuinely native message (typed in the
        // Codex desktop app) has no such echo — publish it here or the
        // timeline shows its reply with no user bubble until a history
        // reload. Attachments-only native items carry local paths with
        // no upload id to reference live, so they stay history-only
        // instead of emitting an empty bubble.
        if (this.consumeOwnUserMessage(threadId, rawText)) return;
        const text = stripNativeImageTags(normalizeNativeUserText(rawText));
        if (!text.trim() || threadId === 'unknown') return;
        this.publish({
          type: 'user.message', threadId, text,
          turnId: readString(params.turnId) ?? readString(item?.turnId) ?? this.activeTurns.get(threadId),
        });
        return;
      }
      if (itemType === 'reasoning') return;
      const collabCompleted = item ? collabItemPresentation(item) : undefined;
      if (collabCompleted) {
        this.publish({
          type: 'tool.completed', threadId, itemId: readString(item?.id),
          status: itemStatus(item), subagent: true, toolName: collabCompleted.action, toolKind: itemType,
          ...(typeof item?.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
          ...(typeof item?.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
          title: collabCompleted.title, detail: collabCompleted.detail,
        });
        return;
      }
      if (itemType === 'commandExecution') {
        this.commandOutput.finish(threadId, readString(item?.id));
        const output = readString(item?.aggregatedOutput);
        if (output) this.publish({ type: 'terminal.output', threadId, stream: 'stdout', text: commandOutputPreview(output) });
      }
      if (itemType === 'fileChange') {
        const changes = readArray(item?.changes);
        this.publish({
          type: 'file.changed', threadId, itemId: readString(item?.id),
          files: changes.map((change: any) => readString(change?.path) ?? 'unknown'),
          summary: readString(item?.status) ?? `${changes.length} 个文件变更`,
          diff: changes.map((change: any) => readString(change?.diff) ?? '').filter(Boolean).join('\n'),
        });
      }
      this.publish({
        type: 'tool.completed', threadId, itemId: readString(item?.id),
        status: itemStatus(item),
        ...(typeof item?.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
        ...(typeof item?.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        detail: itemType === 'imageView' ? historyToolPresentation('imageView', JSON.stringify(item)).detail
          : item?.error != null ? (typeof item.error === 'string' ? item.error : JSON.stringify(item.error))
          : item?.result != null ? (typeof item.result === 'string' ? item.result : JSON.stringify(item.result))
          : itemType === 'commandExecution' ? undefined : toolTitle(item),
      });
      return;
    }
    // 未知通知不投影：phase1 只承诺上面列出的方法，观察计数留在网关侧。
  }

  private handleServerRequest(message: unknown): void {
    this.commandOutput.flush();
    const request = readRecord(message);
    if (!request) return;
    const method = readString(request.method) ?? '';
    const rpcId = request.id;
    if (rpcId === undefined || (typeof rpcId !== 'string' && typeof rpcId !== 'number')) return;
    const params = readRecord(request.params) ?? {};
    if (method === mcpElicitationMethod) {
      const prompt = elicitationPrompt(params);
      const approvalId = `${prompt.question ? 'question-' : ''}mcp-${String(rpcId)}`;
      const entry: ApprovalEntry = {
        approvalId, rpcId, method,
        threadId: readString(params.threadId) || 'unknown',
        turnId: readString(params.turnId),
        approvalType: prompt.question ? 'question' : 'permission',
        detail: prompt.detail,
      };
      this.registerApproval(entry);
      this.publish({ type: 'approval.requested', threadId: entry.threadId, turnId: entry.turnId, approvalId, approvalType: entry.approvalType as never, title: prompt.title, detail: prompt.detail });
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      const approvalId = `question-${String(rpcId)}`;
      const entry: ApprovalEntry = {
        approvalId, rpcId, method,
        threadId: readString(params.threadId) || 'unknown',
        turnId: readString(params.turnId),
        approvalType: 'question',
        detail: JSON.stringify({ questions: readArray(params.questions), isBlocking: params.isBlocking !== false }),
      };
      this.registerApproval(entry);
      this.publish({ type: 'approval.requested', threadId: entry.threadId, approvalId, approvalType: 'question', title: '需要你的回答', detail: entry.detail });
      return;
    }
    if (!APPROVAL_METHODS.has(method)) {
      this.client.respondError(rpcId, -32601, `Unsupported server request: ${method}`);
      return;
    }
    const approvalType = approvalTypeFor(method);
    const threadId = readString(params.threadId) ?? readString(params.conversationId) ?? 'unknown';
    const approvalId = `${String(rpcId)}-${readString(params.itemId) ?? readString(params.callId) ?? 'approval'}`;
    const entry: ApprovalEntry = {
      approvalId, rpcId, method, threadId,
      turnId: readString(params.turnId),
      itemId: readString(params.itemId) ?? readString(params.callId),
      approvalType,
      detail: approvalDetail(params),
      permissions: readRecord(params.permissions),
    };
    this.registerApproval(entry);
    this.publish({
      type: 'approval.requested', threadId,
      turnId: entry.turnId, itemId: entry.itemId, approvalId,
      approvalType, title: approvalTitle(method, params), detail: entry.detail,
    });
  }
}

export function createDesktopLocalCodexTransport(options: DesktopLocalTransportOptions = {}): DesktopLocalCodexTransport {
  return new DesktopLocalCodexTransport(options);
}

export type DesktopLocalSidecarIo = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  token?: string;
  allowWrites?: boolean;
  client?: CodexClientPort;
  providers?: DesktopLocalProviders;
};

/**
 * stdio 边车入口：供安装目录的 Node 进程运行（见模块头注释）。
 * 返回 transport；调用方负责在 stdin 关闭时 dispose 并退出。
 */
export function runDesktopLocalCodexSidecar(io: DesktopLocalSidecarIo = {}): DesktopLocalCodexTransport {
  const token = io.token ?? process.env[DESKTOP_LOCAL_TOKEN_ENV] ?? '';
  if (!token) {
    throw new DesktopLocalCodexError('codex-local/missing-token', `缺少本机 IPC 令牌环境变量 ${DESKTOP_LOCAL_TOKEN_ENV}`);
  }
  return runDesktopLocalSidecar({
    io,
    token,
    forbiddenCode: 'codex-local/forbidden',
    errorCode: error => error instanceof DesktopLocalCodexError ? error.code : 'codex-local/internal',
    createTransport: onEvent => new DesktopLocalCodexTransport({
      client: io.client,
      providers: io.providers,
      allowWrites: io.allowWrites ?? process.env[DESKTOP_LOCAL_ALLOW_WRITES_ENV] === '1',
      onEvent,
    }),
    helloValue: transport => ({ protocol: DESKTOP_LOCAL_PROTOCOL, methods: [...DESKTOP_LOCAL_METHODS], writeEnabled: transport.allowWrites }),
  });
}

runDesktopLocalSidecarEntry(import.meta.url, () => {
  clearInheritedAgentHostScope();
  return runDesktopLocalCodexSidecar();
});
