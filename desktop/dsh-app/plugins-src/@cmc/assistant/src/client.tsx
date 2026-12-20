import { hostBus } from '../../../../host-bus'
// @cmc/assistant — Bot（Dot）DSH 插件。
//
// 唯一界面是 DSH 原生右侧页签（kind cmcAssistant，sidebarRightTabs）：页脚
// 入口、cmc:open-panel{kind:'assistant'|'coordinate'} 与旧顶部入口都只打开/
// 聚焦这同一原生页签，无弹窗、无遮罩、无强制焦点；面板始终嵌入 DSH 原生可调宽侧栏，
// 选中、输入与滚动不卸载保留，跳去
// 协作台再返回草稿仍在。
// 页签内：当前运行（workflow-studio/orchestration 只读快照排序后首条为主
// 动作，可接续时点击经 runs/continue 以稳定 requestId 接续、失败保留同 ID，
// 不可接续时精确打开该运行）、已保存工作流（仅显式点击「启动」经
// runs/start 发起，严格三字段请求体与稳定 requestId）、统筹任务列表与
// 选中任务详情（历史、待审批处理、继续追问、停止）。底部常驻协调输入。
// 工作流/协作台导航沿用既有事件并携带回执里精确的 {workflowId, runId} 与
// groupId workflow:<runId>。数据走网关 console-management 转发：桌面端经
// preload 的 dshChat.api 走 main 精确白名单（token 不进 renderer），浏览器
// 走同源 fetch + cmc.token。每次发送只提交一次，失败保留同一 requestId。
import * as React from 'react';

const REQUEST_TIMEOUT_MS = 70000;
const WORKFLOW_TIMEOUT_MS = 15000;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// 原生右侧面板页签类型（sidebar-right 原生 dock，kind 单例，与 @cmc/huddle 同形态）。
const ASSISTANT_TAB_ID = '@cmc/assistant/right';
const ASSISTANT_TAB_KIND = 'cmcAssistant';
const ASSISTANT_TAB_TITLE = 'Bot';
const ASSISTANT_OPEN_RIGHT_EVENT = 'cmc-assistant:open-right';

type AssistantView = 'run' | 'workflows' | 'tasks';

// 页签被宿主切换（如跳去协作台）甚至卸载后恢复草稿/选中/视图/滚动：模块级保留。
let preservedView: AssistantView = 'run';
let preservedDraft = '';
let preservedFollowup = '';
let preservedSelectedId = '';
let preservedScrollTop = 0;
// Bot 显示名：当前 Harness 独立的纯展示名（不改执行身份：请求仍按原 harness/任务通道走）。
// Codex 默认「徐俊平」，其余 Harness 默认其本身名（目录标签，缺省内置标签/原 id）；
// 自定义名按 harness id 存本机 localStorage；该键列入 transport 的
// MIRRORED_STORAGE_KEYS（与侧栏常显键同一队列），跨重启/预览端口保留，
// 插件不直连 settingsStore，避免与 transport 缓存的整文档互相覆盖。
const BOT_NAME_STORAGE_KEY = 'cmc.dsh.bot-display-names';
const BOT_DISPLAY_NAME_DEFAULTS: Record<string, string> = {
  codex: '徐俊平', claude: 'Claude Code', antigravity: 'Antigravity Cli', 'agy-desktop': 'Antigravity',
  grok: 'Grok Build', deepseek: 'DeepSeek Harness', hermes: 'Hermes', opencode: 'OpenCode',
  zcode: 'ZCode', pi: 'Pi', commandcode: 'Command Code', acp: '自定义 ACP',
};
let preservedHarnessId = '';
let preservedBotNames: Record<string, string> | null = null;

/** 自定义显示名归一：键/值去空白、空名与坏形状丢弃，值封顶 64 字。 */
function normalizeBotDisplayNames(raw: unknown): Record<string, string> {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return {}; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const id = str(key).trim();
    const name = str(value).trim().slice(0, 64);
    if (id && id.length <= 64 && name) out[id] = name;
  }
  return out;
}

/** 某 Harness 的默认显示名：Codex 为「徐俊平」，其余为目录本身名/内置标签/原 id。 */
function defaultBotDisplayName(harnessId: string, catalogLabel?: string): string {
  const id = str(harnessId).trim();
  if (!id) return '';
  if (id === 'codex') return '徐俊平';
  const label = str(catalogLabel).trim();
  if (label) return label;
  return BOT_DISPLAY_NAME_DEFAULTS[id] || id;
}

/** 显示名解析：当前 Harness 的自定义名优先，否则默认名；无 Harness 时为空（标题只显 Bot）。 */
function resolveBotDisplayName(harnessId: string, names: Record<string, string> | null | undefined, catalogLabel?: string): string {
  const id = str(harnessId).trim();
  if (!id) return '';
  const custom = str(names?.[id]).trim();
  if (custom) return custom.slice(0, 64);
  return defaultBotDisplayName(id, catalogLabel);
}

/** 恢复默认：返回去掉该 Harness 自定义名的新表（不改入参）。 */
function deleteBotDisplayName(harnessId: string, names: Record<string, string> | null | undefined): Record<string, string> {
  const next = normalizeBotDisplayNames(names || {});
  delete next[str(harnessId).trim()];
  return next;
}

type BotNameStorage = { getItem?: (key: string) => string | null; setItem?: (key: string, value: string) => void };

function readBotDisplayNames(storage?: BotNameStorage | null): Record<string, string> {
  try {
    const raw = (storage ?? window.localStorage)?.getItem?.(BOT_NAME_STORAGE_KEY);
    return normalizeBotDisplayNames(raw);
  } catch { return {}; }
}

function writeBotDisplayNames(names: Record<string, string>, storage?: BotNameStorage | null): Record<string, string> {
  const normalized = normalizeBotDisplayNames(names);
  preservedBotNames = normalized;
  try { (storage ?? window.localStorage)?.setItem?.(BOT_NAME_STORAGE_KEY, JSON.stringify(normalized)); } catch { /* 无存储时仅本会话保留 */ }
  return normalized;
}

/**
 * 保存/恢复入口：只同步写 localStorage。该键在 transport 的
 * MIRRORED_STORAGE_KEYS 中，setItem 会被 adapter 镜像包装经同一
 * settings 写队列落 durable 文档；插件绝不直写 settingsStore 整文档，
 * 避免与 transport 缓存的文档互相覆盖。
 */
function persistBotDisplayNames(names: Record<string, string>): Record<string, string> {
  return writeBotDisplayNames(names);
}

function catalogLabelForHarness(id: string): string {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem('cmc.dsh.harness.catalog') || 'null') as { items?: unknown } | null;
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const found = items.find((item: any) => str(item?.id) === id);
    return str(found?.label).trim();
  } catch { return ''; }
}

/** 当前 Harness（id + 目录标签）：与侧栏切换器同源读法（catalog.current，缺省 cmc.dsh.harness）。 */
function currentHarnessInfo(): { id: string; label: string } {
  let id = '';
  let label = '';
  try {
    const parsed = JSON.parse(window.localStorage?.getItem('cmc.dsh.harness.catalog') || 'null') as { current?: unknown; items?: unknown } | null;
    id = str(parsed?.current).trim();
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    label = str((items as any[]).find((item: any) => str(item?.id) === id)?.label).trim();
  } catch { /* localStorage 不可用时走原始键 */ }
  if (!id) {
    try { id = str(window.localStorage?.getItem('cmc.dsh.harness')).trim(); } catch { /* 无存储 */ }
  }
  if (id && !label) label = catalogLabelForHarness(id) || BOT_DISPLAY_NAME_DEFAULTS[id] || '';
  if (id) preservedHarnessId = id;
  return { id, label };
}

/** cmc:harness / cmc:harness-change 的 detail 里取目标 Harness id（落定事件带 current，意图事件带 harness）。 */
function harnessIdFromDetail(detail: unknown): string {
  const d = detail && typeof detail === 'object' ? detail as { current?: unknown; harness?: unknown } : null;
  return str(d?.current).trim() || str(d?.harness).trim();
}

function harnessInfoFromDetail(detail: unknown): { id: string; label: string } {
  const id = harnessIdFromDetail(detail);
  const fresh = currentHarnessInfo();
  if (!id) return fresh;
  preservedHarnessId = id;
  if (fresh.id === id) return fresh;
  return { id, label: catalogLabelForHarness(id) || BOT_DISPLAY_NAME_DEFAULTS[id] || '' };
}

function errorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return '网关离线，统筹暂时不可用；单聊不受影响';
  }
  return message ? message.slice(0, 200) : '请求失败';
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('请求超时，结果待确认，请刷新任务查看，勿重复提交')), ms); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

async function assistantApi(method: string, path: string, body?: unknown, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<any> {
  const full = '/api/console-management/' + path;
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (bridge && typeof bridge.api === 'function') {
    const pending = body === undefined ? bridge.api(method, full) : bridge.api(method, full, body);
    return withTimeout(pending, timeoutMs);
  }
  const headers: Record<string, string> = {};
  try {
    const token = window.localStorage?.getItem('cmc.token') || '';
    if (token) headers.Authorization = 'Bearer ' + token;
  } catch { /* 无 token 时服务端拒绝 */ }
  const init: RequestInit = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await window.fetch(full, init);
  let data: any = null;
  try { data = await response.json(); } catch { /* 非 JSON 按失败处理 */ }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
    throw new Error(message || `请求失败（${response.status}）`);
  }
  return data;
}

async function assistantGet(path: string): Promise<any> {
  return assistantApi('GET', path);
}

function workflowErrorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/结果待确认/.test(message)) {
    return '结果待确认；重试不会新建第二个运行';
  }
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return '网关离线，工作流暂时不可用；Dot 对话不受影响';
  }
  return message ? message.slice(0, 200) : '请求失败';
}

/** 启动请求 ID：与 @cmc/workflow-studio 同形，服务端按它幂等，同 ID 重发返回同一 run。 */
function newWorkflowStartRequestId(): string {
  let suffix = '';
  try {
    const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) suffix = uuid;
  } catch { /* fall through */ }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return ('wf-start-' + Date.now().toString(36) + '-' + suffix).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 160);
}

function newRequestId(): string {
  let suffix = '';
  try {
    const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) suffix = uuid;
  } catch { /* fall through */ }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `dot-${Date.now().toString(36)}-${suffix}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 100);
}

type AssistantTask = {
  id: string; title: string; text: string; mode: string; state: string;
  model: string; harness: string; createdAt: string; error: string;
};

function normalizeTasks(payload: any): AssistantTask[] {
  const rows = Array.isArray(payload?.tasks) ? payload.tasks : [];
  return rows.map((row: any) => ({
    id: str(row?.id),
    title: str(row?.title || row?.text),
    text: str(row?.text || ''),
    mode: str(row?.mode || ''),
    state: str(row?.state || ''),
    model: str(row?.model || ''),
    harness: str(row?.harness || ''),
    createdAt: str(row?.createdAt || ''),
    error: str(row?.error || ''),
  })).filter((row: AssistantTask) => row.id);
}

type AssistantApproval = { id: string; title: string; detail: string };

function normalizeDetail(payload: any): {
  task: AssistantTask | null;
  messages: { role: string; text: string }[];
  approvals: AssistantApproval[];
  receiptMissing: boolean;
} {
  const rawTask = payload?.task && typeof payload.task === 'object' ? payload.task : null;
  const task = rawTask ? normalizeTasks({ tasks: [rawTask] })[0] || null : null;
  const events = Array.isArray(payload?.history?.events) ? payload.history.events : [];
  const messages = events
    .map((event: any) => ({
      role: event?.type === 'user.message' ? 'user' : 'assistant',
      text: str(event?.text || event?.detail || ''),
    }))
    .filter((m: { text: string }) => m.text);
  const approvals = (Array.isArray(payload?.approvals) ? payload.approvals : [])
    .map((a: any) => ({
      id: str(a?.id),
      title: str(a?.title || a?.toolName || '待确认操作'),
      detail: str(a?.detail || a?.reason || ''),
    }))
    .filter((a: AssistantApproval) => a.id);
  return { task, messages, approvals, receiptMissing: payload?.receiptMissing === true };
}

type AssistantWorkflow = { id: string; title: string; projectPath: string };

/** 已保存工作流列表：与 @cmc/workflow-studio 同形，只保留有 id 的条目与绑定项目。 */
function normalizeWorkflows(payload: any): AssistantWorkflow[] {
  const rows = Array.isArray(payload?.workflows) ? payload.workflows : [];
  return rows
    .filter((row: any) => row && typeof row.id === 'string' && row.id)
    .map((row: any) => ({
      id: row.id,
      title: str(row.title) || '工作流',
      projectPath: str(row.projectPath),
    }));
}

/** runs/start 请求体：精确三字段，不带 permission，沿用工作流保存的权限与现有审批流。 */
function workflowStartBody(workflow: AssistantWorkflow, requestId: string): { workflowId: string; requestId: string; expectedProjectPath: string } {
  return { workflowId: workflow.id, requestId, expectedProjectPath: str(workflow.projectPath) };
}

type StartReceipt = { id: string; workflowId: string; status: string; title: string; projectPath: string };

/** runs/start 回执（运行详情行）：只取定位真实 run 所需的身份与状态字段。 */
function normalizeStartReceipt(payload: any): StartReceipt | null {
  if (!payload || typeof payload !== 'object') return null;
  const id = str(payload.id || payload.runId);
  if (!id) return null;
  return {
    id,
    workflowId: str(payload.workflowId),
    status: str(payload.status),
    title: str(payload.goal || payload.title),
    projectPath: str(payload.projectPath),
  };
}

/** 仅由用户显式点击启动时调用；不自动重试，失败由面板回执同 ID 再点。 */
async function requestWorkflowStart(workflow: AssistantWorkflow, requestId: string): Promise<StartReceipt | null> {
  const payload = await assistantApi('POST', 'workflow-studio/runs/start', workflowStartBody(workflow, requestId), WORKFLOW_TIMEOUT_MS);
  return normalizeStartReceipt(payload);
}

// 编排快照（GET workflow-studio/orchestration）：只读台账投影，含每条运行的
// 卡点步骤、下一步与是否可接续。刷新只 GET，不派发任何工作。
type OrchestrationStep = { nodeId: string; ordinal: number; title: string; status: string; kind: string };
type OrchestrationRun = {
  runId: string; workflowId: string; title: string; projectPath: string;
  status: string; active: boolean; updatedAt: string;
  progress: { done: number; total: number };
  blocker: OrchestrationStep | null;
  next: OrchestrationStep | null;
  continuation: { action: string; nodeId: string; reason: string; keepsRequestId: boolean };
};

const RUN_STATUS_LABELS: Record<string, string> = {
  running: '执行中', waiting_approval: '等待确认', failed: '失败', stopped: '已停止',
  uncertain: '待确认', completed: '已完成', settled: '已完成', pending: '待执行',
  skipped: '未执行', idle: '待命', starting: '启动中', error: '执行失败',
};

function runStatusLabel(status: string): string {
  return RUN_STATUS_LABELS[status] || status || '状态未知';
}

function normalizeOrchestrationStep(raw: any): OrchestrationStep | null {
  if (!raw || typeof raw !== 'object') return null;
  const nodeId = str(raw.nodeId);
  if (!nodeId) return null;
  return { nodeId, ordinal: Number(raw.ordinal) || 0, title: str(raw.title) || nodeId, status: str(raw.status), kind: str(raw.kind) };
}

/** 焦点优先级：可接续 > 等待审批 > 执行中 > 其余；同层按最近更新在前。 */
function orchestrationTier(run: OrchestrationRun): number {
  if (run.continuation.action === 'retry') return 0;
  if (run.blocker?.kind === 'approval' || run.status === 'waiting_approval') return 1;
  if (run.active || run.status === 'running') return 2;
  return 3;
}

function normalizeOrchestration(payload: any): OrchestrationRun[] {
  const rows = Array.isArray(payload?.runs) ? payload.runs : [];
  const runs = rows.map((row: any) => {
    const continuation = row?.continuation && typeof row.continuation === 'object' ? row.continuation : {};
    const progress = row?.progress && typeof row.progress === 'object' ? row.progress : {};
    const run: OrchestrationRun = {
      runId: str(row?.runId), workflowId: str(row?.workflowId), title: str(row?.title) || '工作流',
      projectPath: str(row?.projectPath), status: str(row?.status), active: row?.active === true,
      updatedAt: str(row?.updatedAt),
      progress: { done: Number(progress.done) || 0, total: Number(progress.total) || 0 },
      blocker: normalizeOrchestrationStep(row?.blocker),
      next: normalizeOrchestrationStep(row?.next),
      continuation: {
        action: str(continuation.action) || 'none', nodeId: str(continuation.nodeId),
        reason: str(continuation.reason), keepsRequestId: continuation.keepsRequestId === true,
      },
    };
    return run;
  }).filter((run: OrchestrationRun) => run.runId);
  return runs.sort((a: OrchestrationRun, b: OrchestrationRun) =>
    orchestrationTier(a) - orchestrationTier(b)
    || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

/** runs/continue 请求体：精确三字段；requestId 按运行暂存，失败（含待确认）同 ID 重试不新建接续。 */
function workflowContinueBody(run: OrchestrationRun, requestId: string): { runId: string; nodeId: string; requestId: string } {
  return { runId: run.runId, nodeId: run.continuation.nodeId, requestId };
}

/** 仅由用户显式点击「接续」时调用；不自动重试，失败保留同一 requestId 供再次点击。 */
async function requestWorkflowContinue(run: OrchestrationRun, requestId: string): Promise<unknown> {
  return assistantApi('POST', 'workflow-studio/runs/continue', workflowContinueBody(run, requestId), WORKFLOW_TIMEOUT_MS);
}

/** 导航目标：只来自 runs/start 成功回执（服务端发的 run 号），缺 run 号时退回无参数泛导航。 */
type RunNavigationTarget = { workflowId?: string; runId?: string };

/** 现有导航：打开「自动化」面板（@cmc/workflow-studio 监听同一事件），本页签保留。
 * 带 runId 时 detail={kind:'workflows',workflowId,runId}，面板直接读 runs/detail 精确打开本次运行；
 * 无参（顶部入口/失败回执）仍是 {kind:'workflows'} 泛列表。 */
function openWorkflows(target?: RunNavigationTarget | null): void {
  const runId = str(target?.runId);
  const detail: { kind: 'workflows'; workflowId?: string; runId?: string } = { kind: 'workflows' };
  if (runId) {
    detail.runId = runId;
    const workflowId = str(target?.workflowId);
    if (workflowId) detail.workflowId = workflowId;
  }
  try { hostBus().emit('cmc:open-panel', detail); } catch { /* 无 DOM 环境忽略 */ }
}

/** 快捷区顶部「打开自动化」：直接打开统一自动化面板的定时任务页（tab='automations'，无 run 目标）。 */
function openAutomations(): void {
  try { hostBus().emit('cmc:open-panel', { kind: 'workflows', tab: 'automations' }); } catch { /* 无 DOM 环境忽略 */ }
}

/** 现有导航：打开「协作台」（@cmc/huddle 的 HUDDLE_OPEN_EVENT），本页签保留、草稿不丢。
 * 带 runId 时 detail={groupId:'workflow:'+runId,runId,workflowId?}，协作台据此定位本次运行组；
 * 无参仍是无 detail 的泛打开，选中组不变。返回时同一侧栏恢复本页签内容。 */
function openHuddle(target?: RunNavigationTarget | null): void {
  const runId = str(target?.runId);
  try {
    if (runId) {
      const workflowId = str(target?.workflowId);
      const detail: { groupId: string; runId: string; workflowId?: string } = { groupId: 'workflow:' + runId, runId };
      if (workflowId) detail.workflowId = workflowId;
      window.dispatchEvent(new CustomEvent('cmc-huddle:open', { detail }));
    } else {
      window.dispatchEvent(new CustomEvent('cmc-huddle:open'));
    }
  } catch { /* 无 DOM 环境忽略 */ }
}

type WorkflowStartRecord = {
  workflowId: string; title: string; projectPath: string;
  state: 'started' | 'failed'; runId: string; status: string; error: string;
};

/** 右栏页签类型定义：只声明 kind/id/title，走宿主原生页签路径（与 @cmc/huddle 同形态）。 */
function assistantTabDefinition(): { id: string; kind: string; priority: string; title: (address: string) => string } {
  return { id: ASSISTANT_TAB_ID, kind: ASSISTANT_TAB_KIND, priority: 'extension', title: () => ASSISTANT_TAB_TITLE };
}

interface SidebarRightLikeForAssistant {
  openTab?: (kind: string, options?: Record<string, unknown>) => void;
}

/** 经宿主原生导航开/聚焦右侧 Bot 页签；无挂载会话时宿主 openTab 抛错，只记录并返回 false。 */
function openAssistantRightTab(ctx: { sidebarRight?: SidebarRightLikeForAssistant }): boolean {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== 'function') return false;
    ctx.sidebarRight.openTab(ASSISTANT_TAB_KIND);
    return true;
  } catch (error) {
    console.error('[cmc-assistant] 打开右侧 Bot 页签失败：', error);
    return false;
  }
}

/** 打开右侧面板的窗口事件：页脚入口与 apply 的中继共用，翻译成原生 openTab。 */
function openAssistantRightPanel(): void {
  try {
    window.dispatchEvent(new CustomEvent(ASSISTANT_OPEN_RIGHT_EVENT));
  } catch { /* 无 DOM 环境忽略 */ }
}

/** 状态点配色：动作中蓝、等待琥珀、失败红、完成绿、其余灰；文字标签仍由状态名承担。 */
function runStatusDotColor(status: string): string {
  const s = str(status);
  if (['running', 'starting', 'accepted', 'submitted', 'queued'].includes(s)) return '#0969da';
  if (['waiting_approval', 'pending', 'uncertain', 'blocked'].includes(s)) return '#bf8700';
  if (['failed', 'error', 'errored'].includes(s)) return '#d1242f';
  if (['completed', 'settled', 'succeeded', 'done'].includes(s)) return '#1a7f37';
  return '#6e7781';
}

/** 状态点+文字：点仅装饰（aria-hidden），状态文字照常可读。 */
function StatusDot(props: { status: string }) {
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', flex: 'none',
        background: runStatusDotColor(props.status), marginRight: '5px', verticalAlign: 'middle',
      }}
    />
  );
}

/** 状态徽章：迁移自本机 25818 子代理管理页 .sa-task-state（颜色+形状双重编码）。
 *  25818 原文件：~/.codex/tools/local-console/dist/subagent-management.css（.sa-task-state）。
 *  DSH 版改用主题变量取色、data-state 与原页签一致，文字标签照常可读。 */
function RunStatePill(props: { status: string; label: string }) {
  const state = str(props.status) || 'unknown';
  return (
    <span
      className="cmc-assistant-state"
      data-state={state}
      title={`状态：${props.label}`}
      aria-label={`状态：${props.label}`}
    >{props.label}</span>
  );
}

/** 标题栏刷新图标（装饰，按钮 aria-label 给可达名）：与协作台标题栏完全一致的 SVG。 */
function AssistantRefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 3v5h-5" />
    </svg>
  );
}

/** 右侧面板样式：以协作台（@cmc/huddle RIGHT_PANEL_CSS）为唯一视觉标准照搬——
 *  标签导航、焦点、工作行与状态徽章的尺寸/主题变量与协作台一致（类名加 assistant 前缀、根类
 *  .cmc-assistant-right 局部作用域）；页签/图标钮额外加 !important 抵御宿主全局 button 样式覆盖。 */
const ASSISTANT_PANEL_CSS = `
.cmc-assistant-right { container-type: inline-size; container-name: cmc-assistant-right; scrollbar-gutter: stable; }
.cmc-assistant-right button, .cmc-assistant-right textarea, .cmc-assistant-right input, .cmc-assistant-right select { min-height: 24px; }
.cmc-assistant-right button:disabled { opacity: .55; cursor: not-allowed; }
.cmc-assistant-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-assistant-right [hidden] { display: none !important; }
.cmc-assistant-icon-btn { display: inline-flex !important; align-items: center; justify-content: center; width: 28px !important; height: 28px !important; padding: 4px !important; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)) !important; border-radius: 6px !important; background: transparent !important; box-shadow: none !important; color: inherit; flex: none; cursor: pointer; box-sizing: border-box; }
/* ---- 标签导航（协作台 .cmc-huddle-tabs 同规格） ---- */
.cmc-assistant-viewtabs { display: flex; flex-wrap: nowrap; gap: 20px; padding: 0 16px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: thin; flex: none; min-width: 0; }
.cmc-assistant-viewtabs > button { position: relative; flex: 0 0 auto; margin: 0; padding: 8px 2px 10px; border: 0 !important; border-radius: 0 !important; background: transparent !important; box-shadow: none !important; color: var(--dsw-alias-label-tertiary, inherit); font: inherit; font-size: 13px; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.cmc-assistant-viewtabs > button:hover { color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-assistant-viewtabs > button[aria-selected="true"] { color: var(--dsw-alias-state-info-primary, #2563eb) !important; font-weight: 600; }
.cmc-assistant-viewtabs > button[aria-selected="true"]::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px; background: currentColor; }
.cmc-assistant-viewtabs > button:focus-visible { outline-offset: -3px; border-radius: 4px; }
.cmc-assistant-console { overflow-wrap: anywhere; }
.cmc-assistant-scroll { scrollbar-gutter: stable; overscroll-behavior: contain; }
/* ---- 工作行（协作台 .cmc-huddle-work-card 同规格：面板底、极细边、12px 圆角、全宽长行不挤压） ---- */
.cmc-assistant-task { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)) !important; border-radius: 12px !important; background: var(--dsw-alias-fill-l1, Canvas) !important; box-shadow: none !important; color: inherit; font: inherit; font-size: 13px; line-height: 1.5; margin: 0 0 8px; box-sizing: border-box; min-width: 0; }
.cmc-assistant-task:last-child { margin-bottom: 0; }
.cmc-assistant-task-main { min-width: 0; }
.cmc-assistant-task-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-assistant-task-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); }
.cmc-assistant-task-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-assistant-task-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
.cmc-assistant-task-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.cmc-assistant-task-actions button { white-space: nowrap; }
.cmc-assistant-task-row { cursor: pointer; }
.cmc-assistant-task-row[aria-pressed="true"] { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)) !important; }
.cmc-assistant-message { display: grid; gap: 2px; padding: 8px 0; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25)); min-width: 0; }
.cmc-assistant-message-body { font-size: 13px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
/* ---- 状态徽章（协作台 .cmc-huddle-state 同规格：颜色 + 形状双重编码） ---- */
.cmc-assistant-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-assistant-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-assistant-state[data-state="running"]::before, .cmc-assistant-state[data-state="starting"]::before, .cmc-assistant-state[data-state="queued"]::before, .cmc-assistant-state[data-state="pending"]::before, .cmc-assistant-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-assistant-state[data-state="running"], .cmc-assistant-state[data-state="completed"], .cmc-assistant-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-assistant-state[data-state="completed"]::before, .cmc-assistant-state[data-state="settled"]::before { content: "✓"; }
.cmc-assistant-state[data-state="waiting_approval"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-assistant-state[data-state="waiting_approval"]::before { content: "!"; }
.cmc-assistant-state[data-state="failed"], .cmc-assistant-state[data-state="error"], .cmc-assistant-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-assistant-state[data-state="failed"]::before, .cmc-assistant-state[data-state="error"]::before, .cmc-assistant-state[data-state="timeout"]::before { content: "×"; }
.cmc-assistant-state[data-state="interrupted"]::before, .cmc-assistant-state[data-state="cancelled"]::before, .cmc-assistant-state[data-state="canceled"]::before { content: "■"; }
.cmc-assistant-split { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.cmc-assistant-md-detail { display: none; }
.cmc-assistant-console[data-cmc-assistant-detail-open="true"] .cmc-assistant-md-list { display: none; }
.cmc-assistant-console[data-cmc-assistant-detail-open="true"] .cmc-assistant-md-detail { display: block; }
@container cmc-assistant-right (max-width: 480px) {
  .cmc-assistant-head-name { max-width: 96px; }
  .cmc-assistant-viewtabs { gap: 14px; }
  .cmc-assistant-task { padding: 10px 12px; }
  .cmc-assistant-composer { flex-wrap: wrap; }
  .cmc-assistant-composer textarea { flex: 1 1 100% !important; }
  .cmc-assistant-composer button { margin-inline-start: auto; }
}
@container cmc-assistant-right (min-width: 720px) {
  .cmc-assistant-split { flex-direction: row; }
  .cmc-assistant-md-list { flex: 0 0 320px !important; border-right: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); display: block !important; }
  .cmc-assistant-md-detail { display: block !important; min-width: 0; }
  .cmc-assistant-detail-back { display: none !important; }
}
@media (pointer: coarse) {
  .cmc-assistant-viewtabs > button { padding-right: 10px; padding-left: 10px; min-height: 44px; }
}
@media (forced-colors: active) {
  .cmc-assistant-task, .cmc-assistant-state { border: 1px solid CanvasText; }
  .cmc-assistant-viewtabs > button[aria-selected="true"] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 6px; }
  .cmc-assistant-viewtabs > button[aria-selected="true"]::after { background: Highlight; }
  .cmc-assistant-right :focus-visible { outline-color: Highlight; }
}
`;

const styles: Record<string, React.CSSProperties> = {
  trigger: {
    fontSize: '12px', padding: '2px 6px', minHeight: '24px', borderRadius: '6px', border: '1px solid transparent',
    background: 'transparent', cursor: 'pointer', color: 'inherit',
    display: 'flex', width: '100%', boxSizing: 'border-box', alignItems: 'center', justifyContent: 'flex-start', gap: '4px', textAlign: 'left', whiteSpace: 'nowrap',
  },
  rightShell: {
    width: '100%', height: '100%', minWidth: 0, boxSizing: 'border-box',
    display: 'flex', flexDirection: 'column', overflow: 'hidden',
    background: 'var(--dsw-alias-fill-l1, Canvas)',
    fontSize: '13px', lineHeight: '20px', color: 'inherit',
  },
  shell: {
    display: 'flex', flexDirection: 'column', flex: '1', minHeight: 0, height: '100%',
    fontSize: '13px', lineHeight: '20px',
  },
  topBar: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 16px', flexWrap: 'nowrap',
    overflow: 'hidden', minWidth: 0, boxSizing: 'border-box',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none',
  },
  headTitle: { fontSize: '15px', fontWeight: 600, lineHeight: '20px', whiteSpace: 'nowrap', flex: 'none' },
  headName: {
    color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px',
    minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 'none',
  },
  iconButton: {
    fontSize: '12px', padding: '4px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '28px', height: '28px', boxSizing: 'border-box',
  },
  nameInput: {
    fontSize: '13px', padding: '4px 8px', minHeight: '28px', borderRadius: '6px', width: '140px', maxWidth: '40vw',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit',
    boxSizing: 'border-box', minWidth: 0,
  },
  viewTabs: {
    display: 'flex', gap: '20px', padding: '0 16px', flexWrap: 'nowrap',
    overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'thin',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none', minWidth: 0,
  },
  viewTab: {
    fontSize: '13px', padding: '8px 2px 10px', borderRadius: '0', cursor: 'pointer',
    border: '0', background: 'transparent', color: 'var(--dsw-alias-label-tertiary, inherit)',
    whiteSpace: 'nowrap', lineHeight: '1.2', position: 'relative', flex: '0 0 auto', margin: 0,
  },
  main: { display: 'flex', flexDirection: 'column', flex: '1', minHeight: 0 },
  scroll: {
    flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px', boxSizing: 'border-box', minWidth: 0,
  },
  listPane: {
    flex: '0 0 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px', boxSizing: 'border-box', minWidth: 0,
  },
  detailPane: {
    flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px 16px', boxSizing: 'border-box',
  },
  detailSection: {
    borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
    paddingTop: '8px', marginTop: '8px',
  },
  row: {
    display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer',
    background: 'transparent', border: '0', borderRadius: '6px', padding: '8px', color: 'inherit', fontSize: '13px', lineHeight: '20px',
    boxSizing: 'border-box', overflowWrap: 'anywhere',
  },
  rowSelected: { background: 'color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, Canvas))' },
  listRow: {
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
    padding: '8px 0', minWidth: 0, overflowWrap: 'anywhere',
  },
  meta: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
  smallButton: {
    fontSize: '12px', padding: '4px 8px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
  },
  sendButton: {
    fontSize: '12px', padding: '4px 12px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-state-info-primary, #2563eb)', fontWeight: 600, flex: 'none', lineHeight: '18px',
    background: 'var(--dsw-alias-state-info-primary, #2563eb)', color: '#fff',
  },
  composer: {
    display: 'flex', gap: '8px', alignItems: 'flex-end', padding: '8px 16px', flex: 'none',
    borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))',
  },
  textarea: {
    flex: '1 1 auto', minWidth: 0, minHeight: '48px', fontSize: '13px', lineHeight: '20px', padding: '8px', borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit',
    boxSizing: 'border-box', resize: 'vertical',
  },
  detailTextarea: {
    flex: '1 1 auto', minWidth: 0, width: '100%', minHeight: '48px', fontSize: '13px', lineHeight: '20px', padding: '8px', borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))', background: 'transparent', color: 'inherit',
    boxSizing: 'border-box', resize: 'vertical',
  },
  error: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', fontSize: '13px', lineHeight: '20px', overflowWrap: 'anywhere' },
  notice: { fontSize: '12px', lineHeight: '16px', opacity: 0.85, overflowWrap: 'anywhere' },
  failedStep: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', fontWeight: 600, fontSize: '13px', lineHeight: '20px' },
  sectionLabel: { fontWeight: 600, fontSize: '13px', lineHeight: '20px', display: 'block', margin: '8px 0 4px' },
};

interface AssistantConsoleProps {
  active?: boolean;
}

function AssistantPanel(props?: AssistantConsoleProps) {
  const active = props?.active !== false;
  // hook 槽位顺序（测试替身按调用顺序占槽）：view=0、workflows=11 不可移动，
  // 新增状态一律追加在这组既有槽位之后。
  const [view, setView] = React.useState<AssistantView>(preservedView);
  const [tasks, setTasks] = React.useState<AssistantTask[]>([]);
  const [selectedId, setSelectedId] = React.useState(preservedSelectedId);
  const [detail, setDetail] = React.useState<ReturnType<typeof normalizeDetail> | null>(null);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [draft, setDraft] = React.useState(preservedDraft);
  const draftRequestIdRef = React.useRef('');
  const [followup, setFollowup] = React.useState(preservedFollowup);
  const followupRequestIdRef = React.useRef('');
  const [workflows, setWorkflows] = React.useState<AssistantWorkflow[] | null>(null);
  const [workflowsError, setWorkflowsError] = React.useState('');
  const [startingIds, setStartingIds] = React.useState<Record<string, boolean>>({});
  const [starts, setStarts] = React.useState<WorkflowStartRecord[]>([]);
  const startRequestIdsRef = React.useRef<Record<string, string> | null>(null);
  const startingRef = React.useRef<Record<string, boolean> | null>(null);
  const [orchRuns, setOrchRuns] = React.useState<OrchestrationRun[] | null>(null);
  const [orchError, setOrchError] = React.useState('');
  const [continuingIds, setContinuingIds] = React.useState<Record<string, boolean>>({});
  const continueRequestIdsRef = React.useRef<Record<string, string> | null>(null);
  const continuingRef = React.useRef<Record<string, boolean> | null>(null);
  const [detailOpen, setDetailOpen] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  // Bot 显示名（追加在既有槽位之后，不移动 view=0/workflows=11）：当前 Harness
  // 与其独立自定义名；编辑态只存在于本面板，切换 Harness 时取消未保存的编辑。
  const [harnessInfo, setHarnessInfo] = React.useState(() => {
    const fresh = currentHarnessInfo();
    return fresh.id ? fresh : { id: preservedHarnessId, label: preservedHarnessId ? catalogLabelForHarness(preservedHarnessId) || BOT_DISPLAY_NAME_DEFAULTS[preservedHarnessId] || '' : '' };
  });
  const [botNames, setBotNames] = React.useState<Record<string, string>>(() => preservedBotNames ?? readBotDisplayNames());
  const [editingBotName, setEditingBotName] = React.useState(false);
  const [botNameDraft, setBotNameDraft] = React.useState('');
  const harnessId = harnessInfo?.id || '';
  const botDisplayName = resolveBotDisplayName(harnessId, botNames, harnessInfo?.label);
  const shownBotName = botDisplayName || 'Bot';

  const loadTasks = React.useCallback(async () => {
    try {
      setTasks(normalizeTasks(await assistantGet('personal-assistant/tasks')));
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  // 只读列表：页签首次可见与显式刷新时才 GET，不轮询、不在 Dot 聊天发送时连带请求。
  const loadWorkflows = React.useCallback(async () => {
    try {
      setWorkflows(normalizeWorkflows(await assistantApi('GET', 'workflow-studio/workflows', undefined, WORKFLOW_TIMEOUT_MS)));
      setWorkflowsError('');
    } catch (e) {
      setWorkflowsError(workflowErrorText(e));
    }
  }, []);

  // 编排快照只读：页签首次可见与显式刷新时 GET，不轮询、不在发送后连带请求。
  const loadOrchestration = React.useCallback(async () => {
    try {
      setOrchRuns(normalizeOrchestration(await assistantApi('GET', 'workflow-studio/orchestration?limit=12', undefined, WORKFLOW_TIMEOUT_MS)));
      setOrchError('');
    } catch (e) {
      setOrchError(workflowErrorText(e));
    }
  }, []);

  const loadDetail = React.useCallback(async (id: string) => {
    if (!id) return;
    try {
      const normalized = normalizeDetail(await assistantGet('personal-assistant/tasks/' + encodeURIComponent(id)));
      setDetail(normalized);
      if (normalized.receiptMissing) setNotice('上次提交结果待确认，勿重复提交');
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const loadAll = React.useCallback(() => {
    void loadTasks();
    void loadWorkflows();
    void loadOrchestration();
  }, [loadTasks, loadWorkflows, loadOrchestration]);

  // 页签可见（含从协作台切回）时刷新只读快照；草稿/选中/输入由状态与模块缓存保留。
  React.useEffect(() => {
    if (active) loadAll();
  }, [active, loadAll]);

  // 恢复滚动位置（卸载再挂载时）：只写 scrollTop，不移动焦点。
  React.useEffect(() => {
    try {
      const el = scrollRef.current as unknown as { scrollTop?: number } | null;
      if (el && preservedScrollTop) el.scrollTop = preservedScrollTop;
    } catch { /* 无 DOM 环境忽略 */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 跟随 Harness 切换（cmc:harness 落定 / cmc:harness-change 意图）：显示名随当前
  // 作用域走，未保存的改名草稿作废；只换展示，不改执行请求里的 harness 身份。
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onHarness = (event: Event) => {
      setHarnessInfo(harnessInfoFromDetail((event as CustomEvent).detail));
      setEditingBotName(false);
      setBotNameDraft('');
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== 'cmc.dsh.harness.catalog' && event.key !== 'cmc.dsh.harness' && event.key !== BOT_NAME_STORAGE_KEY) return;
      setHarnessInfo(currentHarnessInfo());
      if (event.key === BOT_NAME_STORAGE_KEY || event.key === null) setBotNames(readBotDisplayNames());
    };
    // 冷启动：transport 从 durable 文档播种完镜像键后发此事件；若面板在播种前已挂载，
    // 借它重新读取姓名表（本会话已保存过的以 preservedBotNames 为准，不被播种旧值盖回）。
    const onSeeded = () => { setBotNames(preservedBotNames ?? readBotDisplayNames()); };
    window.addEventListener('cmc:harness', onHarness as EventListener);
    window.addEventListener('cmc:harness-change', onHarness as EventListener);
    window.addEventListener('storage', onStorage as EventListener);
    window.addEventListener('cmc:settings-seeded', onSeeded as EventListener);
    return () => {
      window.removeEventListener('cmc:harness', onHarness as EventListener);
      window.removeEventListener('cmc:harness-change', onHarness as EventListener);
      window.removeEventListener('storage', onStorage as EventListener);
      window.removeEventListener('cmc:settings-seeded', onSeeded as EventListener);
    };
  }, []);

  const rememberScroll = (event: React.UIEvent<HTMLElement>) => {
    try { preservedScrollTop = event.currentTarget.scrollTop; } catch { /* 无 DOM 环境忽略 */ }
  };

  const selectView = (next: AssistantView) => {
    preservedView = next;
    setView(next);
  };

  // 内联改名：标题保留「Bot」，名字是当前 Harness 的显示名；保存只写该 Harness 的键，
  // 取消丢弃草稿，恢复默认删掉自定义名回到该 Harness 默认名。三者都不触碰发送通道。
  const startEditBotName = () => {
    setBotNameDraft(botDisplayName);
    setEditingBotName(true);
  };

  const cancelBotNameEdit = () => {
    setEditingBotName(false);
    setBotNameDraft('');
  };

  const saveBotName = () => {
    const name = botNameDraft.trim().slice(0, 64);
    if (!harnessId || !name) return;
    setBotNames(persistBotDisplayNames({ ...botNames, [harnessId]: name }));
    setEditingBotName(false);
    setBotNameDraft('');
  };

  const restoreBotName = () => {
    if (!harnessId) return;
    setBotNames(persistBotDisplayNames(deleteBotDisplayName(harnessId, botNames)));
    setEditingBotName(false);
    setBotNameDraft('');
  };

  const selectTask = (id: string) => {
    preservedSelectedId = id;
    setSelectedId(id);
    setDetail(null);
    setDetailOpen(true);
    void loadDetail(id);
  };

  // 仅显式点击「启动」才发 runs/start。requestId 按工作流暂存：失败时复用同一 ID
  // 重试（服务端按 ID 幂等返回已建 run），确认成功且回执带 run 编号后才清掉换新 ID。
  // 结果以回执留在本页签，不因打开其他面板而丢；Dot 对话与草稿不关闭、不清空。
  const startWorkflow = async (workflow: AssistantWorkflow) => {
    if (!workflow.id) return;
    // 在途按工作流由 ref 同步登记：同时点两个不同「启动」互不串台（各自状态行/请求号分开），
    // 同一工作流在途时再点直接忽略，不重复发送；先完成的那个也不会清掉另一个的在途标记。
    if (!startingRef.current) startingRef.current = {};
    const starting = startingRef.current;
    if (starting[workflow.id]) return;
    starting[workflow.id] = true;
    if (!startRequestIdsRef.current) startRequestIdsRef.current = {};
    const requestIds = startRequestIdsRef.current;
    if (!requestIds[workflow.id]) requestIds[workflow.id] = newWorkflowStartRequestId();
    const requestId = requestIds[workflow.id];
    setStartingIds((prev) => ({ ...prev, [workflow.id]: true }));
    try {
      const receipt = await requestWorkflowStart(workflow, requestId);
      if (!receipt) throw new Error('启动回执缺少运行编号，结果待确认');
      delete requestIds[workflow.id];
      setStarts((prev) => [
        ...prev.filter((r) => r.workflowId !== workflow.id),
        { workflowId: receipt.workflowId || workflow.id, title: receipt.title || workflow.title, projectPath: workflow.projectPath, state: 'started', runId: receipt.id, status: receipt.status, error: '' },
      ]);
    } catch (e) {
      setStarts((prev) => [
        ...prev.filter((r) => r.workflowId !== workflow.id),
        { workflowId: workflow.id, title: workflow.title, projectPath: workflow.projectPath, state: 'failed', runId: '', status: '', error: workflowErrorText(e) },
      ]);
    } finally {
      delete starting[workflow.id];
      setStartingIds((prev) => {
        const nextState = { ...prev };
        delete nextState[workflow.id];
        return nextState;
      });
    }
  };

  // 仅显式点击「接续」才发 runs/continue。requestId 按运行暂存：失败或结果
  // 待确认时保留同 ID，服务端按 ID 回放同一接续，不会新建第二个运行；
  // 成功后才清掉换新 ID，并刷新编排快照（不触碰草稿与任务详情）。
  const continueRun = async (run: OrchestrationRun) => {
    if (!run.runId || run.continuation.action !== 'retry') return;
    if (!continuingRef.current) continuingRef.current = {};
    const continuing = continuingRef.current;
    if (continuing[run.runId]) return;
    continuing[run.runId] = true;
    if (!continueRequestIdsRef.current) continueRequestIdsRef.current = {};
    const requestIds = continueRequestIdsRef.current;
    if (!requestIds[run.runId]) requestIds[run.runId] = newWorkflowStartRequestId();
    const requestId = requestIds[run.runId];
    setContinuingIds((prev) => ({ ...prev, [run.runId]: true }));
    setError('');
    try {
      await requestWorkflowContinue(run, requestId);
      delete requestIds[run.runId];
      setNotice('已接续「' + run.title + '」');
      void loadOrchestration();
    } catch (e) {
      setError(workflowErrorText(e));
    } finally {
      delete continuing[run.runId];
      setContinuingIds((prev) => {
        const nextState = { ...prev };
        delete nextState[run.runId];
        return nextState;
      });
    }
  };

  const sendCoordinate = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    if (!draftRequestIdRef.current) draftRequestIdRef.current = newRequestId();
    setBusy('coordinate');
    setError('');
    setNotice('');
    try {
      const result = await assistantApi('POST', 'personal-assistant/tasks', { coordinate: true, text, requestId: draftRequestIdRef.current });
      draftRequestIdRef.current = '';
      preservedDraft = '';
      setDraft('');
      await loadTasks();
      const id = str(result?.task?.id || result?.id || '');
      if (id) {
        preservedSelectedId = id;
        setSelectedId(id);
        setDetailOpen(true);
        selectView('tasks');
        await loadDetail(id);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const sendFollowup = async () => {
    const text = followup.trim();
    if (!text || busy || !selectedId) return;
    if (!followupRequestIdRef.current) followupRequestIdRef.current = newRequestId();
    setBusy('continue');
    setError('');
    setNotice('');
    try {
      await assistantApi('POST', 'personal-assistant/tasks/' + encodeURIComponent(selectedId) + '/continue', { text, requestId: followupRequestIdRef.current });
      followupRequestIdRef.current = '';
      preservedFollowup = '';
      setFollowup('');
      await loadDetail(selectedId);
      await loadTasks();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const answerApproval = async (approvalId: string, decision: string) => {
    if (busy || !selectedId) return;
    setBusy('approve-' + approvalId);
    setError('');
    try {
      await assistantApi('POST', 'personal-assistant/tasks/' + encodeURIComponent(selectedId) + '/approve', { approvalId, decision });
      await loadDetail(selectedId);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const stopTask = async () => {
    if (busy || !selectedId) return;
    setBusy('stop');
    setError('');
    try {
      await assistantApi('POST', 'personal-assistant/tasks/' + encodeURIComponent(selectedId) + '/stop', {});
      await loadDetail(selectedId);
      await loadTasks();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const focusRun = orchRuns?.[0] || null;
  const otherRuns = (orchRuns || []).slice(1, 4);
  const renderRunRow = (run: OrchestrationRun, primary: boolean) => {
    const blockerFailed = Boolean(run.blocker && (
      run.blocker.status === 'failed' || run.blocker.status === 'error' || run.blocker.kind === 'failed'
      || run.status === 'failed' || run.status === 'error'));
    return (
      <article className="cmc-assistant-task" key={run.runId}>
        <div className="cmc-assistant-task-main">
          <h3 className="cmc-assistant-task-title">{run.title}</h3>
          <div className="cmc-assistant-task-meta">
            <RunStatePill status={run.status} label={runStatusLabel(run.status)} />
            {run.progress.total > 0 ? <span>已完成 {run.progress.done}/{run.progress.total}</span> : null}
            {run.updatedAt ? <span className="cmc-assistant-task-time">{run.updatedAt}</span> : null}
          </div>
          {run.blocker ? (
            <p className="cmc-assistant-task-note" style={blockerFailed ? styles.failedStep : undefined}>
              卡在第{run.blocker.ordinal || '—'}步「{run.blocker.title}」
              {run.blocker.status && run.blocker.status !== run.status ? <span>（{runStatusLabel(run.blocker.status)}）</span> : null}
            </p>
          ) : null}
          {run.next && run.next.nodeId !== run.blocker?.nodeId ? (
            <p className="cmc-assistant-task-note">下一步 第{run.next.ordinal || '—'}步「{run.next.title}」</p>
          ) : null}
          {run.continuation.action !== 'retry' && run.continuation.reason ? <p className="cmc-assistant-task-note">{run.continuation.reason}</p> : null}
        </div>
        <div className="cmc-assistant-task-actions">
          {run.continuation.action === 'retry' ? (
            <button type="button" style={{ ...styles.smallButton, fontWeight: 600 }} disabled={Boolean(continuingIds[run.runId])} onClick={() => void continueRun(run)}>
              {continuingIds[run.runId] ? '接续中…' : (run.continuation.reason || '接续运行')}
            </button>
          ) : (
            <button type="button" style={{ ...styles.smallButton, fontWeight: 600 }} onClick={() => openWorkflows({ workflowId: run.workflowId, runId: run.runId })}>打开自动化</button>
          )}
          <button type="button" style={styles.smallButton} onClick={() => openHuddle({ workflowId: run.workflowId, runId: run.runId })}>协作台</button>
        </div>
      </article>
    );
  };

  const runView = (
    <>
      {orchError && !orchRuns ? (
        <div>
          <div style={styles.error} role="alert">{orchError}</div>
          <button type="button" style={{ ...styles.smallButton, marginTop: '6px' }} onClick={() => void loadOrchestration()}>重试</button>
        </div>
      ) : !orchRuns ? <div style={styles.meta}>读取中…</div>
        : orchRuns.length === 0 ? <div style={styles.meta}>暂无运行</div>
        : (
          <>
            {focusRun ? renderRunRow(focusRun, true) : null}
            {otherRuns.map((run) => renderRunRow(run, false))}
          </>
        )}
    </>
  );

  const workflowsView = (
    <>
      <div style={{ display: 'flex', gap: '6px', marginBottom: '6px', flexWrap: 'wrap' }}>
        <button type="button" style={{ ...styles.smallButton, fontWeight: 600 }} onClick={() => openAutomations()}>打开自动化</button>
      </div>
      {workflowsError ? (
        <div>
          <div style={styles.error} role="alert">{workflowsError}</div>
          <button type="button" style={{ ...styles.smallButton, marginTop: '6px' }} disabled={Object.keys(startingIds).length > 0} onClick={() => void loadWorkflows()}>重试</button>
        </div>
      ) : null}
      {!workflows && !workflowsError ? <div style={styles.meta}>读取中…</div> : null}
      {workflows && workflows.length === 0 ? <div style={styles.meta}>暂无可启动的工作流</div> : null}
      {(workflows || []).map((workflow) => (
        <article className="cmc-assistant-task" key={workflow.id}>
          <div className="cmc-assistant-task-main">
            <h3 className="cmc-assistant-task-title">{workflow.title}</h3>
            {workflow.projectPath ? <p className="cmc-assistant-task-note">{workflow.projectPath}</p> : null}
          </div>
          <div className="cmc-assistant-task-actions">
            <button type="button" style={styles.smallButton} disabled={Boolean(startingIds[workflow.id])} onClick={() => void startWorkflow(workflow)}>{startingIds[workflow.id] ? '启动中…' : '启动'}</button>
          </div>
        </article>
      ))}
      {starts.map((record) => (
        <article className="cmc-assistant-task" key={record.workflowId}>
          <div className="cmc-assistant-task-main">
            <h3 className="cmc-assistant-task-title">{record.title}</h3>
            {record.state === 'started' ? (
              <div className="cmc-assistant-task-meta">
                <RunStatePill status={record.status} label="已启动" />
                <span>{record.status} · 运行 {record.runId}</span>
              </div>
            ) : (
              <div className="cmc-assistant-task-meta">
                <RunStatePill status="failed" label="启动失败" />
                <span>{record.error}</span>
              </div>
            )}
          </div>
          <div className="cmc-assistant-task-actions">
            {record.state === 'failed' ? (
              <button type="button" style={styles.smallButton} disabled={Boolean(startingIds[record.workflowId])} onClick={() => void startWorkflow({ id: record.workflowId, title: record.title, projectPath: record.projectPath })}>重试启动</button>
            ) : null}
            <button type="button" style={{ ...styles.smallButton, fontWeight: 600 }} onClick={() => openWorkflows({ workflowId: record.workflowId, runId: record.runId })}>打开自动化</button>
            <button type="button" style={styles.smallButton} onClick={() => openHuddle({ workflowId: record.workflowId, runId: record.runId })}>协作台</button>
          </div>
        </article>
      ))}
    </>
  );

  // 任务分组（迁移自 25818 子代理管理页的分组列表形态）：进行中在前、已结束在后，组内保持服务端顺序。
  const taskTerminalStates = ['completed', 'settled', 'succeeded', 'done', 'failed', 'error', 'errored', 'stopped', 'cancelled', 'interrupted'];
  const taskGroups: Array<{ label: string; rows: AssistantTask[] }> = [
    { label: '进行中', rows: tasks.filter((t) => !taskTerminalStates.includes(str(t.state))) },
    { label: '已结束', rows: tasks.filter((t) => taskTerminalStates.includes(str(t.state))) },
  ].filter((g) => g.rows.length > 0);
  const renderTaskRow = (task: AssistantTask) => (
    <button
      type="button"
      className="cmc-assistant-task cmc-assistant-task-row"
      style={task.id === selectedId ? styles.rowSelected : undefined}
      key={task.id}
      aria-pressed={task.id === selectedId ? 'true' : 'false'}
      onClick={() => selectTask(task.id)}
    >
      <span className="cmc-assistant-task-main">
        <span className="cmc-assistant-task-title">{task.title || task.id}</span>
        <span className="cmc-assistant-task-meta">
          {task.mode === 'coordinate' ? <span>{shownBotName}</span> : null}
          {task.state ? <RunStatePill status={task.state} label={task.state} /> : null}
          {task.model ? <span>{task.model}</span> : null}
          {task.createdAt ? <span>{task.createdAt}</span> : null}
        </span>
      </span>
    </button>
  );

  const tasksView = (
    <div className="cmc-assistant-split" data-cmc-assistant-detail-open={detailOpen ? 'true' : 'false'}>
      <div className="cmc-assistant-md-list" style={styles.listPane} onScroll={rememberScroll}>
        {tasks.length ? taskGroups.map((group) => (
          <div key={group.label}>
            <h3 style={styles.sectionLabel}>{group.label}</h3>
            {group.rows.map(renderTaskRow)}
          </div>
        )) : <div style={styles.meta}>暂无任务</div>}
      </div>
      <div className="cmc-assistant-md-detail" style={styles.detailPane} onScroll={rememberScroll}>
        {detail ? (
          <div>
            <button type="button" className="cmc-assistant-detail-back" style={styles.smallButton} onClick={() => setDetailOpen(false)}>返回任务列表</button>
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginTop: '6px' }}>
              <span style={{ fontWeight: 600 }}>当前任务</span>
              {detail.task?.state ? <RunStatePill status={detail.task.state} label={detail.task.state} /> : null}
              <span style={{ flex: 1 }} />
              <button type="button" style={styles.smallButton} disabled={!!busy} onClick={() => void loadDetail(selectedId)}>刷新</button>
              <button type="button" style={styles.smallButton} disabled={!!busy} onClick={() => void stopTask()}>停止</button>
            </div>
            {detail.approvals.map((approval) => (
              <article className="cmc-assistant-task" key={approval.id}>
                <div className="cmc-assistant-task-main">
                  <h3 className="cmc-assistant-task-title">{approval.title}</h3>
                  {approval.detail ? <p className="cmc-assistant-task-note">{approval.detail}</p> : null}
                </div>
                <div className="cmc-assistant-task-actions">
                  <button type="button" style={styles.smallButton} disabled={!!busy} onClick={() => void answerApproval(approval.id, 'accept')}>允许一次</button>
                  <button type="button" style={styles.smallButton} disabled={!!busy} onClick={() => void answerApproval(approval.id, 'decline')}>拒绝</button>
                </div>
              </article>
            ))}
            {detail.messages.map((m, i) => (
              <div className="cmc-assistant-message" key={i}>
                <span style={styles.meta}>{m.role === 'user' ? '我' : shownBotName}</span>
                <span className="cmc-assistant-message-body">{m.text}</span>
              </div>
            ))}
            <label style={styles.sectionLabel} htmlFor="cmc-assistant-followup-input">继续追问</label>
            <textarea
              id="cmc-assistant-followup-input"
              style={styles.detailTextarea}
              value={followup}
              onChange={(e) => { preservedFollowup = e.target.value; setFollowup(e.target.value); }}
              placeholder="补充要求…"
            />
            <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
              <button type="button" style={styles.smallButton} disabled={!!busy || !followup.trim()} onClick={() => void sendFollowup()}>发送追问</button>
            </div>
          </div>
        ) : detailOpen ? <div style={styles.meta}>读取中…</div> : null}
      </div>
    </div>
  );

  const viewTabs: Array<{ key: AssistantView; label: string }> = [
    { key: 'run', label: '当前运行' },
    { key: 'workflows', label: '快捷启动' },
    { key: 'tasks', label: '任务' },
  ];

  return (
    <div
      className="cmc-assistant-console"
      data-cmc-assistant-detail-open={detailOpen ? 'true' : 'false'}
      style={styles.shell}
    >
      <div style={editingBotName ? { ...styles.topBar, flexWrap: 'wrap' } : styles.topBar}>
        <span style={styles.headTitle}>Bot</span>
        {editingBotName ? (
          <>
            <input
              aria-label="Bot 显示名"
              style={styles.nameInput}
              value={botNameDraft}
              onChange={(e) => setBotNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); saveBotName(); }
                else if (e.key === 'Escape') { e.preventDefault(); cancelBotNameEdit(); }
              }}
            />
            <button type="button" style={styles.smallButton} disabled={!botNameDraft.trim()} onClick={saveBotName}>保存</button>
            <button type="button" style={styles.smallButton} onClick={cancelBotNameEdit}>取消</button>
            <button type="button" style={styles.smallButton} onClick={restoreBotName}>恢复默认</button>
          </>
        ) : (
          <>
            {botDisplayName ? <span className="cmc-assistant-head-name" style={styles.headName} title={botDisplayName}>{botDisplayName}</span> : null}
            {harnessId ? <button type="button" style={styles.smallButton} aria-label="改名" onClick={startEditBotName}>改名</button> : null}
          </>
        )}
        <span style={{ flex: 1, minWidth: 0 }} />
        <button type="button" className="cmc-assistant-icon-btn" style={styles.iconButton} aria-label="刷新" title="刷新" onClick={loadAll}><AssistantRefreshIcon /></button>
      </div>
      <div className="cmc-assistant-viewtabs" style={styles.viewTabs} role="tablist" aria-label="Bot视图">
        {viewTabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={view === tab.key ? 'true' : 'false'}
            style={styles.viewTab}
            onClick={() => selectView(tab.key)}
          >{tab.label}</button>
        ))}
      </div>
      <div style={styles.main}>
        {view === 'tasks' ? tasksView : (
          <div ref={scrollRef} className="cmc-assistant-scroll" style={styles.scroll} onScroll={rememberScroll}>
            {view === 'workflows' ? workflowsView : runView}
          </div>
        )}
      </div>
      {notice ? <div style={{ ...styles.notice, padding: '4px 16px 0' }} role="status">{notice}</div> : null}
      {error ? <div style={{ ...styles.error, padding: '4px 16px 0' }} role="alert">{error}</div> : null}
      <div className="cmc-assistant-composer" style={styles.composer}>
        <textarea
          id="cmc-assistant-coordinate-input"
          aria-label={`向${shownBotName}发送消息`}
          style={styles.textarea}
          value={draft}
          onChange={(e) => { preservedDraft = e.target.value; setDraft(e.target.value); }}
          placeholder={`发给${shownBotName}…`}
        />
        <button
          type="button"
          style={styles.sendButton}
          aria-label={`向${shownBotName}发送`}
          disabled={!!busy || !draft.trim()}
          onClick={() => void sendCoordinate()}
        >发送</button>
      </div>
    </div>
  );
}

interface RightTabInfoLike {
  tab?: { visible?: boolean };
}

/**
 * 原生右侧面板外壳（sidebar-right 原生页签，唯一界面）：
 * 正文体就是 Bot 控制台本身，不另造弹窗/遮罩；
 * 面板始终嵌入宿主原生可调宽侧栏，组件不卸载、选中/输入/滚动原样保留。
 * 所有入口（页脚、cmc:open-panel assistant/coordinate）都经 open-right
 * 打开/聚焦这个原生页签，不打开任何新窗口、不抢焦点。
 */
function AssistantRightBody(props?: { useTabInfo?: () => RightTabInfoLike }) {
  const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined;
  const tabActive = tabInfo?.tab?.visible !== false;

  return (
    <div
      className="cmc-assistant-right"
      style={styles.rightShell}
    >
      <style>{ASSISTANT_PANEL_CSS}</style>
      <AssistantPanel active={tabActive} />
    </div>
  );
}

/** 页签标题：静态「Bot」（与页签类型定义一致，插槽缺失时宿主回退到页签记录标题）。 */
function AssistantRightTabTitle() {
  return <span>{ASSISTANT_TAB_TITLE}</span>;
}

/** 页脚入口（sidebar.footer.action）：点击只打开原生右侧页签，不渲染弹窗、不抢焦点。 */
function AssistantTrigger() {
  return (
    <button type="button" style={styles.trigger} title="Bot" aria-label="Bot" onClick={() => openAssistantRightPanel()}>
      Bot
    </button>
  );
}

interface AssistantPluginCtx {
  slots: { inject: (name: string, factory: () => unknown) => void; register: (options: Record<string, unknown>, component: unknown) => unknown };
  sidebarRight?: SidebarRightLikeForAssistant;
  sidebarRightTabs?: { register: (definition: ReturnType<typeof assistantTabDefinition>) => unknown };
  effect?: (fn: () => unknown, label?: string) => unknown;
}

function effectOrRun(ctx: AssistantPluginCtx, fn: () => unknown, label: string): void {
  if (typeof ctx.effect === 'function') ctx.effect(fn, label);
  else fn();
}

function apply(ctx: AssistantPluginCtx) {
  try {
    ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'cmc-assistant',
      order: 60,
      inject: () => ({}),
    }, AssistantTrigger));
  } catch (error) {
    console.error('[cmc-assistant] 注册失败：', error);
  }
  // 原生右侧面板：向宿主右栏注册页签类型（kind cmcAssistant 单例），正文/标题
  // 走 sidebar.right.pane.tab 键控插槽，打开/聚焦/关闭全是宿主 Dock 原生行为。
  try {
    effectOrRun(ctx, () => ctx.sidebarRightTabs?.register(assistantTabDefinition()), 'assistant: right tab type');
  } catch (error) {
    console.error('[cmc-assistant] 右侧页签类型注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: ASSISTANT_TAB_ID,
    }, AssistantRightBody));
  } catch (error) {
    console.error('[cmc-assistant] 右侧面板正文注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: ASSISTANT_TAB_ID,
    }, AssistantRightTabTitle));
  } catch (error) {
    console.error('[cmc-assistant] 右侧面板标题注册失败：', error);
  }
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOpenRight = (event: Event) => {
        void event;
        openAssistantRightTab(ctx);
      };
      // 注册阶段统一入口：页签尚未挂载时，页脚/cmc:open-panel 也能被接住并打开原生页签。
      const onOpenPanel = (event: Event) => {
        const raw = (event as CustomEvent).detail;
        const kind = raw?.kind;
        if (kind === 'assistant' || kind === 'coordinate') {
          openAssistantRightPanel();
        }
      };
      const relay = () => {
        window.addEventListener(ASSISTANT_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel(['assistant','coordinate'], onOpenPanel);
        return () => {
          window.removeEventListener(ASSISTANT_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      effectOrRun(ctx, relay, 'assistant: open relay');
    }
  } catch (error) {
    console.error('[cmc-assistant] 右侧面板入口注册失败：', error);
  }
}

const inject = ['slots', 'sidebarRight', 'sidebarRightTabs'];
const __cmcAssistant = {
  assistantGet, assistantApi, normalizeTasks, normalizeDetail, normalizeWorkflows,
  workflowStartBody, newWorkflowStartRequestId, normalizeStartReceipt, requestWorkflowStart,
  workflowErrorText, openWorkflows, openAutomations, openHuddle, AssistantPanel, AssistantTrigger,
  AssistantRightBody, AssistantRightTabTitle, errorText, newRequestId,
  normalizeOrchestration, orchestrationTier, workflowContinueBody, requestWorkflowContinue,
  runStatusLabel, assistantTabDefinition, openAssistantRightTab, openAssistantRightPanel,
  ASSISTANT_TAB_ID, ASSISTANT_TAB_KIND, ASSISTANT_TAB_TITLE, ASSISTANT_OPEN_RIGHT_EVENT,
  styles, ASSISTANT_PANEL_CSS,
  runStatusDotColor, StatusDot, RunStatePill, AssistantRefreshIcon,
  BOT_NAME_STORAGE_KEY, BOT_DISPLAY_NAME_DEFAULTS, normalizeBotDisplayNames,
  defaultBotDisplayName, resolveBotDisplayName, deleteBotDisplayName,
  readBotDisplayNames, writeBotDisplayNames, persistBotDisplayNames,
  currentHarnessInfo, harnessIdFromDetail, harnessInfoFromDetail,
};

export { apply, inject, __cmcAssistant, AssistantPanel, AssistantTrigger, AssistantRightBody };
