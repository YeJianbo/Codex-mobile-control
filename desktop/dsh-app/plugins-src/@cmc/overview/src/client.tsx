import { hostBus } from '../../../../host-bus'
// @cmc/overview — 管理总览 DSH 插件（替代 #overview 管理叠层）。
//
// 唯一界面是 DSH 原生右侧页签（kind cmcOverview，sidebarRightTabs 单例）：
// 页脚/「更多工具」入口与 cmc:open-panel{kind:'manage'} 都只打开/聚焦这同一
// 原生页签，正文走 sidebar.right.pane.tab 键控插槽、标题走
// sidebar.right.pane.tab.title 插槽（单例标题），无弹窗、无遮罩、无强制
// 焦点；面板始终嵌入 DSH 原生可调宽侧栏，内容不卸载、状态保留。左栏只留触发按钮，点击后「更多工具」
// 浮层由宿主关闭，右侧页签独立打开、可切换、可重开。
//
// 页签内重点是连接与 Harness 健康状态，其次内存与账号摘要，视觉统一到
// 协作台（@cmc/huddle 的 styles 与 RIGHT_PANEL_CSS 为唯一标准，见下方
// OVERVIEW_PANEL_CSS 来源注释）：顶行工具名+灰色摘要、紧凑 SVG 刷新按钮，工作行用协作台工作卡（主标题、状态徽章、灰色元信息）。本地控制台
// state（版本、当前模型、模型/供应商/账户计数、目录来源、内存、网关地址）
// 与各 harness 健康。数据走网关 console-management 转发（state、
// harnesses/health）：桌面端经 preload 的 dshChat.api 走 main 精确白名单
// （token 不进 renderer），浏览器走同源 fetch + cmc.token。网关离线只在
// 本面板内提示，不弹全局通知、不阻塞单聊与本地直连。
//
// 「网关设置」分区与安卓已实现能力对齐：全局 Agent 指令编辑（带
// revision 核对）、全局默认 Fast 只读、容量自动重试开关、审批摘要、
// 远程自动审批与 Harness 公网访问只读呈现（高权限项不经本页修改）。
// 设置请求只走桌面桥 window.dshChat.api 同一通道，由主进程
// android-settings.cjs 精确转发（父会话负责 main.js 接线与构建）。
import * as React from 'react';

const REQUEST_TIMEOUT_MS = 10000;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

// 原生右侧面板页签类型（sidebar-right 原生 dock，kind 单例，与 @cmc/usage、
// @cmc/assistant 同形态）。
const OVERVIEW_TAB_ID = '@cmc/overview/right';
const OVERVIEW_TAB_KIND = 'cmcOverview';
const OVERVIEW_TAB_TITLE = '管理总览';
const OVERVIEW_OPEN_RIGHT_EVENT = 'cmc-overview:open-right';
const OVERVIEW_PANEL_KIND = 'manage';

function errorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return '网关离线，总览暂时读不到；单聊不受影响';
  }
  return message ? message.slice(0, 200) : '读取失败';
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('网关请求超时')), ms); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

async function overviewGet(path: string): Promise<any> {
  const full = '/api/console-management/' + path;
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (bridge && typeof bridge.api === 'function') {
    return withTimeout(bridge.api('GET', full), REQUEST_TIMEOUT_MS);
  }
  const headers: Record<string, string> = {};
  try {
    const token = window.localStorage?.getItem('cmc.token') || '';
    if (token) headers.Authorization = 'Bearer ' + token;
  } catch { /* 无 token 时服务端拒绝 */ }
  const response = await window.fetch(full, { headers, credentials: 'same-origin' });
  let data: any = null;
  try { data = await response.json(); } catch { /* 非 JSON 按失败处理 */ }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
    throw new Error(message || `请求失败（${response.status}）`);
  }
  return data;
}

// —— 网关设置分区（与安卓能力对齐，只走桌面桥，不走浏览器 fetch 兜底）——
const SETTINGS_FAST_TARGET = '/api/settings/fast';
const SETTINGS_CAPACITY_RETRY_TARGET = '/api/settings/capacity-retry';
const SETTINGS_APPROVAL_SUMMARY_TARGET = '/api/settings/approval-summary';
const SETTINGS_REMOTE_APPROVAL_TARGET = '/api/settings/remote-approval';
const SETTINGS_HARNESS_ACCESS_TARGET = '/api/settings/harness-access';

// 与服务端 /api/agent-instructions 全局范围一致的助手枚举（不含 acp：
// 自定义 ACP 的全局指令由助手自身管理，无全局指令文件）。
const AGENT_INSTRUCTION_AGENTS: Array<{ agent: string; name: string }> = [
  { agent: 'codex', name: 'Codex' },
  { agent: 'claude', name: 'Claude Code' },
  { agent: 'antigravity', name: 'Antigravity Cli' },
  { agent: 'grok', name: 'Grok Build' },
  { agent: 'deepseek', name: 'DeepSeek Harness' },
  { agent: 'hermes', name: 'Hermes' },
  { agent: 'opencode', name: 'OpenCode' },
  { agent: 'zcode', name: 'ZCode' },
  { agent: 'pi', name: 'Pi' },
  { agent: 'commandcode', name: 'Command Code' },
];

function agentInstructionTarget(agent: string): string {
  return '/api/agent-instructions?scope=global&agent=' + encodeURIComponent(agent);
}

async function gatewaySettingsApi(method: string, target: string, body?: unknown): Promise<any> {
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (!bridge || typeof bridge.api !== 'function') throw new Error('网关设置需在桌面端打开');
  return withTimeout(bridge.api(method, target, body), REQUEST_TIMEOUT_MS);
}

type AgentInstructionsView = { scope: string; file: string; content: string; revision: string };

function normalizeAgentInstructions(payload: any): AgentInstructionsView {
  return { scope: str(payload?.scope), file: str(payload?.file), content: str(payload?.content), revision: str(payload?.revision) };
}

function normalizeFast(payload: any): boolean | null {
  return payload?.fast === true ? true : payload?.fast === false ? false : null;
}

type CapacityRetryView = { enabled: boolean; pendingRetries: number | null };

function normalizeCapacityRetry(payload: any): CapacityRetryView {
  return {
    enabled: payload?.enabled === true,
    pendingRetries: typeof payload?.pendingRetries === 'number' && Number.isFinite(payload.pendingRetries) ? payload.pendingRetries : null,
  };
}

type ApprovalSummaryView = {
  approvalPolicy: string; approvalLabel: string; approvalRisk: string;
  sandboxMode: string; sandboxLabel: string; networkAccess: boolean;
  summary: string; recommendation: string;
};

function normalizeApprovalSummary(payload: any): ApprovalSummaryView {
  const row = payload?.summary && typeof payload.summary === 'object' ? payload.summary : {};
  return {
    approvalPolicy: str(row.approvalPolicy), approvalLabel: str(row.approvalLabel),
    approvalRisk: str(row.approvalRisk) || 'unknown', sandboxMode: str(row.sandboxMode),
    sandboxLabel: str(row.sandboxLabel), networkAccess: row.networkAccess === true,
    summary: str(row.summary), recommendation: str(row.recommendation),
  };
}

type RemoteApprovalView = { desktopAutoApprove: boolean; bridgeConfigured: boolean; connected: boolean };

function normalizeRemoteApproval(payload: any): RemoteApprovalView {
  return {
    desktopAutoApprove: payload?.desktopAutoApprove === true,
    bridgeConfigured: payload?.bridgeConfigured === true,
    connected: payload?.connected === true,
  };
}

type HarnessAccessRow = { agent: string; name: string; enabled: boolean };

function normalizeHarnessAccess(payload: any): HarnessAccessRow[] {
  const rows = Array.isArray(payload?.agents) ? payload.agents : [];
  return rows.map((row: any) => ({
    agent: str(row?.agent), name: str(row?.name || row?.agent),
    enabled: row?.enabled === true,
  })).filter((row: HarnessAccessRow) => Boolean(row.agent));
}

function approvalRiskText(risk: string): string {
  if (risk === 'low') return '低风险';
  if (risk === 'medium') return '中风险';
  if (risk === 'high') return '高风险';
  return '风险未知';
}

function approvalRiskState(risk: string): string {
  if (risk === 'low') return 'completed';
  if (risk === 'medium') return 'waiting_approval';
  if (risk === 'high') return 'failed';
  return 'idle';
}

type OverviewSummary = {
  version: string;
  model: string;
  modelsTotal: number;
  modelsEnabled: number;
  providersCount: number;
  accountsCount: number;
  eventsCount: number;
  memoryMB: number;
  catalogSource: string;
  gatewayText: string;
};

function normalizeState(payload: any): OverviewSummary {
  const models = Array.isArray(payload?.models) ? payload.models : [];
  const gateway = payload?.gateway && typeof payload.gateway === 'object' ? payload.gateway : {};
  const gatewayText = typeof gateway.port === 'number'
    ? `127.0.0.1:${gateway.port}`
    : str(gateway.state || gateway.status || gateway.url || '');
  return {
    version: str(payload?.version),
    model: [str(payload?.config?.provider), str(payload?.config?.model)].filter(Boolean).join(' / '),
    modelsTotal: models.length,
    modelsEnabled: models.filter((m: any) => m?.enabled !== false).length,
    providersCount: Array.isArray(payload?.providers) ? payload.providers.length : 0,
    accountsCount: Array.isArray(payload?.accounts) ? payload.accounts.length : 0,
    eventsCount: Array.isArray(payload?.events) ? payload.events.length : 0,
    memoryMB: num(payload?.memoryMB),
    catalogSource: str(payload?.catalogSource),
    gatewayText,
  };
}

type HealthRow = { id: string; name: string; status: string; detail: string };

function normalizeHealth(payload: any): HealthRow[] {
  const rows = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.agents) ? payload.agents
      : Array.isArray(payload?.harnesses) ? payload.harnesses
        : Array.isArray(payload?.items) ? payload.items : []);
  return rows.map((row: any) => ({
    id: str(row?.id || row?.agent || row?.harness || row?.name),
    name: str(row?.name || row?.id || row?.agent || row?.harness) || '未知',
    status: str(row?.status || row?.state) || (row?.available === false ? '不可用' : row?.available === true ? '可用' : ''),
    detail: str(row?.error || row?.message || row?.model || ''),
  })).filter((row: HealthRow) => row.id || row.name !== '未知');
}

type StatusTone = 'ok' | 'warn' | 'error' | 'unknown';

/** 状态点色档（纯函数）：文案本身照常显示，点只补充语义。 */
function statusTone(status: string): StatusTone {
  const text = str(status).trim().toLowerCase();
  if (!text) return 'unknown';
  if (/不可用|失败|异常|离线|错误|error|fail|unavailable|offline|crash/.test(text)) return 'error';
  if (/可用|正常|在线|运行|就绪|健康|ok|ready|healthy|available|running|online/.test(text)) return 'ok';
  if (/等待|启动|降级|警告|warn|pending|starting|degraded|busy/.test(text)) return 'warn';
  return 'unknown';
}

// 状态徽章映射：协作台工作行用 .cmc-huddle-state 的 data-state 双编码
// （形状 ::before + 颜色）。这里把总览四档 tone 映射到协作台既有键：
// ok→completed（✓ 绿）、warn→waiting_approval（! 琥珀）、
// error→failed（× 红）、unknown→idle（圆点灰）。
function chipTone(status: string): 'ok' | 'warn' | 'danger' | 'neutral' {
  const tone = statusTone(status);
  if (tone === 'ok') return 'ok';
  if (tone === 'warn') return 'warn';
  if (tone === 'error') return 'danger';
  return 'neutral';
}

function workStateKey(status: string): string {
  const tone = statusTone(status);
  if (tone === 'ok') return 'completed';
  if (tone === 'warn') return 'waiting_approval';
  if (tone === 'error') return 'failed';
  return 'idle';
}

/** 标题栏刷新图标（装饰，按钮 aria-label 给可达名）：与协作台 HuddleRefreshIcon 同路径。 */
function OverviewRefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 3v5h-5" />
    </svg>
  );
}

// 视觉唯一标准：协作台 @cmc/huddle 的 styles 与 RIGHT_PANEL_CSS
// （huddle/src/client.tsx 2530-2606 一带）：容器/焦点（info 主色描边）、
// .cmc-huddle-work-list 工作列表、.cmc-huddle-work-card 工作卡（主题面板
// 底、1px 细边、12px 圆角、padding 12px 14px）、work-title/work-meta/
// work-progress/work-time/work-note 三行结构、.cmc-huddle-state 状态徽章
// （data-state 颜色+形状双编码）、.cmc-huddle-empty 空态、max-width:480px
// 容器查询收紧。类名按本插件前缀 cmc-overview-*，每条选择器都限定在
// .cmc-overview-right 作用域内；按钮底色/边框同时由内联 huddle 风格
// styles 兜底，避免宿主全局 button CSS 覆盖（卡片本身为 div 不受其影响）。
// 本插件无内部页签视图，故不引入协作台的标签导航次行；顶部灰色摘要
// 对应协作台标题栏右侧的 rowMeta 运行计数，≤480px 时按协作台同款隐藏。
const OVERVIEW_PANEL_CSS = `
.cmc-overview-right { container-type: inline-size; container-name: cmc-overview-right; }
.cmc-overview-right button, .cmc-overview-right input, .cmc-overview-right select { min-height: 24px; }
.cmc-overview-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-overview-right [hidden] { display: none !important; }
.cmc-overview-right .cmc-overview-work-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; min-width: 0; }
.cmc-overview-right .cmc-overview-work-card { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; box-sizing: border-box; min-width: 0; box-shadow: none; }
.cmc-overview-right .cmc-overview-work-card.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-overview-right .cmc-overview-work-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-work-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; }
.cmc-overview-right .cmc-overview-work-progress { flex: 1 1 150px; min-width: 0; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-work-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-overview-right .cmc-overview-work-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-overview-right .cmc-overview-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-overview-right .cmc-overview-state[data-state="running"]::before, .cmc-overview-right .cmc-overview-state[data-state="starting"]::before, .cmc-overview-right .cmc-overview-state[data-state="queued"]::before, .cmc-overview-right .cmc-overview-state[data-state="pending"]::before, .cmc-overview-right .cmc-overview-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-overview-right .cmc-overview-state[data-state="running"], .cmc-overview-right .cmc-overview-state[data-state="completed"], .cmc-overview-right .cmc-overview-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-overview-right .cmc-overview-state[data-state="completed"]::before, .cmc-overview-right .cmc-overview-state[data-state="settled"]::before { content: "✓"; }
.cmc-overview-right .cmc-overview-state[data-state="waiting_approval"], .cmc-overview-right .cmc-overview-state[data-state="waiting_lease"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-overview-right .cmc-overview-state[data-state="waiting_approval"]::before, .cmc-overview-right .cmc-overview-state[data-state="waiting_lease"]::before { content: "!"; }
.cmc-overview-right .cmc-overview-state[data-state="failed"], .cmc-overview-right .cmc-overview-state[data-state="error"], .cmc-overview-right .cmc-overview-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-overview-right .cmc-overview-state[data-state="failed"]::before, .cmc-overview-right .cmc-overview-state[data-state="error"]::before, .cmc-overview-right .cmc-overview-state[data-state="timeout"]::before { content: "×"; }
.cmc-overview-right .cmc-overview-state[data-state="interrupted"]::before, .cmc-overview-right .cmc-overview-state[data-state="cancelled"]::before, .cmc-overview-right .cmc-overview-state[data-state="canceled"]::before { content: "■"; }
.cmc-overview-right .cmc-overview-empty { padding: 32px 16px; color: var(--dsw-alias-label-tertiary, inherit); text-align: center; overflow-wrap: anywhere; }
.cmc-overview-right .cmc-overview-field-label { display: block; font-size: 12px; font-weight: 600; margin: 0 0 4px; }
.cmc-overview-right .cmc-overview-select, .cmc-overview-right .cmc-overview-textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)); border-radius: 8px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; padding: 6px 8px; }
.cmc-overview-right .cmc-overview-select { margin-bottom: 8px; }
.cmc-overview-right .cmc-overview-textarea { min-height: 140px; resize: vertical; }
.cmc-overview-right .cmc-overview-textarea:disabled, .cmc-overview-right .cmc-overview-select:disabled { opacity: .6; }
.cmc-overview-right .cmc-overview-setting-row { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; }
.cmc-overview-right .cmc-overview-setting-text { flex: 1 1 auto; min-width: 0; }
.cmc-overview-right .cmc-overview-switch { flex: none; width: 18px; height: 18px; margin: 0; accent-color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-overview-right .cmc-overview-access-list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; min-width: 0; }
.cmc-overview-right .cmc-overview-access-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
.cmc-overview-right .cmc-overview-access-name { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@container cmc-overview-right (max-width: 480px) {
  .cmc-overview-right .cmc-overview-top-summary { display: none !important; }
  .cmc-overview-right .cmc-overview-work-card { padding: 10px 12px; }
}
@container cmc-overview-right (min-width: 720px) {
  .cmc-overview-right .cmc-overview-work-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 8px; align-items: start; }
}
@media (forced-colors: active) {
  .cmc-overview-right .cmc-overview-work-card, .cmc-overview-right .cmc-overview-state { border: 1px solid CanvasText; }
  .cmc-overview-right :focus-visible { outline-color: Highlight; }
}
`;

// 内联 styles 照协作台 @cmc/huddle styles 同名键原值（topBar/headTitle/
// sectionTitle/rowMeta/note/error/smallButton/iconButton/tab/tabActive）；
// scroll 对应协作台 listPane（flex 改 1 1 auto 使其占满页签高度）。
const styles: Record<string, React.CSSProperties> = {
  trigger: {
    fontSize: '12px', padding: '2px 6px', borderRadius: '6px', border: '1px solid transparent',
    background: 'transparent', cursor: 'pointer', color: 'inherit', whiteSpace: 'nowrap',
    display: 'flex', width: '100%', boxSizing: 'border-box', alignItems: 'center', justifyContent: 'flex-start', gap: '4px', textAlign: 'left',
  },
  rightShell: {
    width: '100%', height: '100%', minWidth: 0, boxSizing: 'border-box',
    display: 'flex', flexDirection: 'column', overflow: 'hidden',
    fontSize: '13px', lineHeight: '20px', color: 'inherit',
  },
  shell: {
    display: 'flex', flexDirection: 'column', flex: '1', minHeight: 0, height: '100%', minWidth: 0,
    fontSize: '13px', lineHeight: '20px',
  },
  topBar: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 16px', flexWrap: 'nowrap',
    overflow: 'hidden', minWidth: 0, boxSizing: 'border-box',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none',
  },
  headTitle: { fontSize: '15px', fontWeight: 600, lineHeight: '20px', whiteSpace: 'nowrap', flex: 'none' },
  sectionTitle: { fontWeight: 600, margin: '16px 0 4px', fontSize: '12px' },
  rowMeta: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
  rowMetaLine: {
    color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', display: 'block',
    overflowWrap: 'anywhere',
  },
  note: { color: 'var(--dsw-alias-label-tertiary, inherit)', padding: '8px 2px' },
  error: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', padding: '8px 2px' },
  smallButton: {
    fontSize: '12px', padding: '4px 8px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
  },
  iconButton: {
    fontSize: '12px', padding: '4px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '28px', height: '28px', boxSizing: 'border-box',
  },
  scroll: {
    flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px', boxSizing: 'border-box', minWidth: 0,
  },
  tab: {
    fontSize: '13px', padding: '8px 2px 10px', borderRadius: '0', cursor: 'pointer',
    border: '0',
    background: 'transparent', color: 'inherit', whiteSpace: 'nowrap', lineHeight: '1.2', position: 'relative', flex: '0 0 auto',
  },
  tabActive: { color: 'var(--dsw-alias-state-info-primary, #2563eb)', fontWeight: 600 },
};

/** 网关设置分区外壳：分区标题 + 一张工作卡（与总览既有卡片同形态）。 */
function SettingsSection(props: { title: string; children?: React.ReactNode }) {
  return (
    <>
      <div style={styles.sectionTitle}>{props.title}</div>
      <article className="cmc-overview-work-card" aria-label={props.title}>{props.children}</article>
    </>
  );
}

/**
 * 全局 Agent 指令编辑（scope=global，与安卓同一路由）：切换助手或重新
 * 载入会丢弃未保存修改时先确认；保存带读取时的 revision，由服务端
 * 核对文件未被外部改动。页签切走不卸载，编辑状态保留。
 */
function AgentInstructionsPanel(props?: { active?: boolean }) {
  const active = props?.active !== false;
  const [agent, setAgent] = React.useState('codex');
  const [savedContent, setSavedContent] = React.useState('');
  const [content, setContent] = React.useState('');
  const [revision, setRevision] = React.useState('');
  const [file, setFile] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [pendingAgent, setPendingAgent] = React.useState('');
  const [pendingReload, setPendingReload] = React.useState(false);
  const loadedRef = React.useRef(false);
  const dirty = content !== savedContent;
  const lineCount = content ? content.split('\n').length : 1;
  const statusText = dirty ? '未保存' : notice;

  const loadInstructions = React.useCallback(async (targetAgent: string) => {
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const view = normalizeAgentInstructions(await gatewaySettingsApi('GET', agentInstructionTarget(targetAgent)));
      setSavedContent(view.content);
      setContent(view.content);
      setRevision(view.revision);
      setFile(view.file);
    } catch (loadError) {
      setError(errorText(loadError));
      setRevision('');
    } finally {
      setLoading(false);
    }
  }, []);

  // 只在首次可见时读取默认助手；之后页签切回不覆盖未保存编辑，
  // 换助手 / 重新载入都走显式动作。
  React.useEffect(() => {
    if (active && !loadedRef.current) {
      loadedRef.current = true;
      void loadInstructions('codex');
    }
  }, [active, loadInstructions]);

  const saveInstructions = async (): Promise<void> => {
    if (loading || saving || !revision || content === savedContent) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await gatewaySettingsApi('PUT', agentInstructionTarget(agent), { content, revision });
      const nextRevision = str(result?.revision);
      if (!nextRevision) throw new Error('保存结果未确认，请重新载入');
      setRevision(nextRevision);
      setSavedContent(content);
      setNotice('已保存');
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setSaving(false);
    }
  };

  const discardPending = (): void => {
    const reload = pendingReload;
    const nextAgent = pendingAgent;
    setPendingReload(false);
    setPendingAgent('');
    if (reload) void loadInstructions(agent);
    else if (nextAgent) { setAgent(nextAgent); void loadInstructions(nextAgent); }
  };

  const cancelPending = (): void => { setPendingReload(false); setPendingAgent(''); };
  const hasPending = pendingReload || Boolean(pendingAgent);

  return (
    <SettingsSection title="Agent 指令">
      <span className="cmc-overview-work-title">全局指令</span>
      <span className="cmc-overview-work-note">按助手保存全局指令文件；保存时核对版本，文件被外部修改需重新载入。</span>
      <label className="cmc-overview-field-label" htmlFor="cmc-overview-agent-select">助手</label>
      <select
        id="cmc-overview-agent-select"
        className="cmc-overview-select"
        aria-label="助手"
        value={agent}
        disabled={loading || saving}
        onChange={(event) => {
          const next = event.currentTarget.value;
          if (next === agent || loading || saving) return;
          if (dirty) { setPendingAgent(next); setPendingReload(false); return; }
          setAgent(next);
          void loadInstructions(next);
        }}
      >
        {AGENT_INSTRUCTION_AGENTS.map((item) => <option key={item.agent} value={item.agent}>{item.name}</option>)}
      </select>
      {file ? <span className="cmc-overview-work-note">{file}</span> : null}
      <textarea
        className="cmc-overview-textarea"
        aria-label="全局指令内容"
        placeholder="输入 Markdown 指令"
        value={content}
        disabled={loading || saving || !revision}
        rows={10}
        onChange={(event) => { setContent(event.currentTarget.value); setNotice(''); }}
      />
      <span className="cmc-overview-work-meta">
        <span className="cmc-overview-work-progress">{[statusText, `第 ${lineCount} 行`].filter(Boolean).join(' · ')}</span>
        <button
          type="button"
          style={styles.smallButton}
          disabled={loading || saving || !revision || content === savedContent}
          onClick={() => void saveInstructions()}
        >保存</button>
        <button
          type="button"
          style={styles.smallButton}
          disabled={loading || saving}
          onClick={() => {
            if (dirty) { setPendingReload(true); setPendingAgent(''); return; }
            void loadInstructions(agent);
          }}
        >重新载入</button>
      </span>
      {hasPending ? (
        <span className="cmc-overview-work-note" role="alert">
          未保存的修改将丢失。
          <span style={{ display: 'flex', gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
            <button type="button" style={styles.smallButton} onClick={discardPending}>放弃并继续</button>
            <button type="button" style={styles.smallButton} onClick={cancelPending}>继续编辑</button>
          </span>
        </span>
      ) : null}
      {error ? <span className="cmc-overview-work-note" role="alert" style={{ color: 'var(--dsw-alias-state-error-primary, #d1242f)' }}>{error}</span> : null}
      {loading ? <span className="cmc-overview-work-note">正在读取…</span> : null}
    </SettingsSection>
  );
}

/**
 * 网关设置只读 / 开关分区：全局 Fast、审批摘要、远程审批与 Harness
 * 公网访问只读呈现；只有容量自动重试是本页开关（PUT {enabled}）。
 * 高权限项（远程自动审批开关、公网助手开关）不在此页放行。
 */
function GatewaySettingsPanel(props?: { active?: boolean; refreshKey?: number }) {
  const active = props?.active !== false;
  const refreshKey = props?.refreshKey || 0;
  const [fast, setFast] = React.useState<boolean | null>(null);
  const [fastError, setFastError] = React.useState('');
  const [capacity, setCapacity] = React.useState<CapacityRetryView | null>(null);
  const [capacityError, setCapacityError] = React.useState('');
  const [capacityBusy, setCapacityBusy] = React.useState(false);
  const [approvalSummary, setApprovalSummary] = React.useState<ApprovalSummaryView | null>(null);
  const [approvalSummaryError, setApprovalSummaryError] = React.useState('');
  const [remoteApproval, setRemoteApproval] = React.useState<RemoteApprovalView | null>(null);
  const [remoteApprovalError, setRemoteApprovalError] = React.useState('');
  const [harnessAccess, setHarnessAccess] = React.useState<HarnessAccessRow[] | null>(null);
  const [harnessAccessError, setHarnessAccessError] = React.useState('');

  const loadSettings = React.useCallback(async () => {
    const [fastResult, capacityResult, summaryResult, remoteResult, harnessResult] = await Promise.allSettled([
      gatewaySettingsApi('GET', SETTINGS_FAST_TARGET),
      gatewaySettingsApi('GET', SETTINGS_CAPACITY_RETRY_TARGET),
      gatewaySettingsApi('GET', SETTINGS_APPROVAL_SUMMARY_TARGET),
      gatewaySettingsApi('GET', SETTINGS_REMOTE_APPROVAL_TARGET),
      gatewaySettingsApi('GET', SETTINGS_HARNESS_ACCESS_TARGET),
    ]);
    if (fastResult.status === 'fulfilled') { setFast(normalizeFast(fastResult.value)); setFastError(''); }
    else setFastError(errorText(fastResult.reason));
    if (capacityResult.status === 'fulfilled') { setCapacity(normalizeCapacityRetry(capacityResult.value)); setCapacityError(''); }
    else setCapacityError(errorText(capacityResult.reason));
    if (summaryResult.status === 'fulfilled') { setApprovalSummary(normalizeApprovalSummary(summaryResult.value)); setApprovalSummaryError(''); }
    else setApprovalSummaryError(errorText(summaryResult.reason));
    if (remoteResult.status === 'fulfilled') { setRemoteApproval(normalizeRemoteApproval(remoteResult.value)); setRemoteApprovalError(''); }
    else setRemoteApprovalError(errorText(remoteResult.reason));
    if (harnessResult.status === 'fulfilled') { setHarnessAccess(normalizeHarnessAccess(harnessResult.value)); setHarnessAccessError(''); }
    else setHarnessAccessError(errorText(harnessResult.reason));
  }, []);

  React.useEffect(() => {
    if (active) void loadSettings();
  }, [active, refreshKey, loadSettings]);

  const onCapacityChange = async (checked: boolean): Promise<void> => {
    if (!capacity || capacityBusy) return;
    const previous = capacity.enabled;
    setCapacityBusy(true);
    setCapacityError('');
    setCapacity((current) => (current ? { ...current, enabled: checked } : current));
    try {
      const view = normalizeCapacityRetry(await gatewaySettingsApi('PUT', SETTINGS_CAPACITY_RETRY_TARGET, { enabled: checked }));
      setCapacity((current) => ({ enabled: view.enabled, pendingRetries: view.pendingRetries ?? current?.pendingRetries ?? null }));
    } catch (capacityChangeError) {
      setCapacity((current) => (current ? { ...current, enabled: previous } : current));
      setCapacityError(errorText(capacityChangeError));
    } finally {
      setCapacityBusy(false);
    }
  };

  const fastState = fast === true ? 'completed' : 'idle';
  const fastText = fast === true ? 'Fast 已开启' : fast === false ? '标准' : '未知';
  const remoteChannelText = !remoteApproval ? '正在读取…'
    : remoteApproval.connected ? '桌面审批通道已连接'
      : remoteApproval.bridgeConfigured ? '桌面审批通道未连接，重启电脑端 Codex 后生效'
        : '桌面审批桥接尚未安装';

  return (
    <>
      <SettingsSection title="快速模式（Fast）">
        <span className="cmc-overview-work-title">全局默认速度</span>
        <span className="cmc-overview-work-meta">
          <span className="cmc-overview-state" data-state={fastState}>{fastText}</span>
          <span className="cmc-overview-work-progress">{fastError ? '读取失败' : '全局默认只读呈现；会话级 Fast 在会话内切换。'}</span>
        </span>
        {fastError ? <span className="cmc-overview-work-note" role="alert" style={{ color: 'var(--dsw-alias-state-error-primary, #d1242f)' }}>{fastError}</span> : null}
      </SettingsSection>

      <SettingsSection title="容量重试">
        <span className="cmc-overview-setting-row">
          <span className="cmc-overview-setting-text">
            <span className="cmc-overview-work-title">模型繁忙自动重试</span>
            <span style={styles.rowMetaLine}>持续等待容量恢复，可随时停止</span>
            {capacity && capacity.pendingRetries ? <span style={styles.rowMetaLine}>{capacity.pendingRetries} 个会话正在等待重试</span> : null}
          </span>
          <input
            type="checkbox"
            role="switch"
            className="cmc-overview-switch"
            aria-label="模型繁忙自动重试"
            checked={capacity?.enabled === true}
            disabled={!capacity || capacityBusy}
            onChange={(event) => void onCapacityChange(event.currentTarget.checked)}
          />
        </span>
        {capacityError ? <span className="cmc-overview-work-note" role="alert" style={{ color: 'var(--dsw-alias-state-error-primary, #d1242f)' }}>{capacityError}</span> : null}
        {!capacity && !capacityError ? <span className="cmc-overview-work-note">正在读取…</span> : null}
      </SettingsSection>

      <SettingsSection title="审批摘要">
        {approvalSummary ? (
          <>
            <span className="cmc-overview-work-title">{approvalSummary.approvalLabel || '审批策略'}</span>
            <span className="cmc-overview-work-meta">
              <span className="cmc-overview-state" data-state={approvalRiskState(approvalSummary.approvalRisk)}>{approvalRiskText(approvalSummary.approvalRisk)}</span>
              <span className="cmc-overview-work-progress">{[approvalSummary.sandboxLabel, approvalSummary.networkAccess ? '网络访问已允许' : '网络访问受限'].filter(Boolean).join(' · ')}</span>
            </span>
            {approvalSummary.summary ? <span className="cmc-overview-work-note">{approvalSummary.summary}</span> : null}
            {approvalSummary.recommendation ? <span className="cmc-overview-work-note">{approvalSummary.recommendation}</span> : null}
          </>
        ) : <span className="cmc-overview-work-note">{approvalSummaryError ? '读取失败' : '正在读取…'}</span>}
        {approvalSummaryError ? <span className="cmc-overview-work-note" role="alert" style={{ color: 'var(--dsw-alias-state-error-primary, #d1242f)' }}>{approvalSummaryError}</span> : null}
      </SettingsSection>

      <SettingsSection title="远程审批">
        <span className="cmc-overview-work-title">自动处理桌面审批</span>
        <span className="cmc-overview-work-meta">
          <span className="cmc-overview-state" data-state={remoteApproval?.desktopAutoApprove ? 'completed' : 'idle'}>{remoteApproval ? (remoteApproval.desktopAutoApprove ? '已开启' : '已关闭') : '读取中'}</span>
          <span className="cmc-overview-work-progress">{remoteChannelText}</span>
        </span>
        <span className="cmc-overview-work-note">只读呈现；修改请在安卓或本地控制台管理员设置中进行。</span>
        {remoteApprovalError ? <span className="cmc-overview-work-note" role="alert" style={{ color: 'var(--dsw-alias-state-error-primary, #d1242f)' }}>{remoteApprovalError}</span> : null}
      </SettingsSection>

      <SettingsSection title="Harness 访问">
        <span className="cmc-overview-work-title">公网助手访问</span>
        {harnessAccess ? (
          harnessAccess.length ? (
            <span className="cmc-overview-access-list">
              {harnessAccess.map((row) => (
                <span className="cmc-overview-access-row" key={row.agent}>
                  <span className="cmc-overview-access-name">{row.name}</span>
                  <span className="cmc-overview-state" data-state={row.enabled ? 'completed' : 'idle'}>{row.enabled ? '已允许' : '未允许'}</span>
                </span>
              ))}
            </span>
          ) : <span className="cmc-overview-work-note">暂无数据</span>
        ) : <span className="cmc-overview-work-note">{harnessAccessError ? '读取失败' : '正在读取…'}</span>}
        <span className="cmc-overview-work-note">只读呈现；公网访问开关不在此页修改。</span>
        {harnessAccessError ? <span className="cmc-overview-work-note" role="alert" style={{ color: 'var(--dsw-alias-state-error-primary, #d1242f)' }}>{harnessAccessError}</span> : null}
      </SettingsSection>
    </>
  );
}

interface OverviewPanelProps {
  active?: boolean;
}

function OverviewPanel(props?: OverviewPanelProps) {
  const active = props?.active !== false;
  const [summary, setSummary] = React.useState<OverviewSummary | null>(null);
  const [health, setHealth] = React.useState<HealthRow[]>([]);
  const [error, setError] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [refreshKey, setRefreshKey] = React.useState(0);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError('');
    const [stateResult, healthResult] = await Promise.allSettled([
      overviewGet('state'),
      overviewGet('harnesses/health'),
    ]);
    if (stateResult.status === 'fulfilled') setSummary(normalizeState(stateResult.value));
    if (healthResult.status === 'fulfilled') setHealth(normalizeHealth(healthResult.value));
    const failed = [stateResult, healthResult].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) setError(errorText(failed.reason));
    setLoading(false);
  }, []);

  // 页签首次可见（含切回本页签）时读取；手动刷新在标题栏。
  React.useEffect(() => {
    if (active) void load();
  }, [active, load]);

  // 顶部灰色摘要（协作台标题栏 rowMeta 运行计数同位）：只报健康计数，
  // 内存/版本等细节只在对应工作卡出现一次，不重复。
  const okCount = health.filter((row) => statusTone(row.status || row.detail) === 'ok').length;
  const topSummary = health.length ? `${okCount}/${health.length} 健康` : (!summary ? '正在读取…' : '');
  const gatewayStateKey = summary?.gatewayText ? 'completed' : 'idle';

  return (
    <div style={styles.shell}>
      <header style={styles.topBar}>
        <span style={styles.headTitle}>管理总览</span>
        {topSummary ? <span className="cmc-overview-top-summary" style={{ ...styles.rowMeta, flex: 'none', whiteSpace: 'nowrap' }}>{topSummary}</span> : null}
        <span style={{ flex: '1', minWidth: '0' }} />
        <button
          type="button"
          style={styles.iconButton}
          aria-label="刷新管理总览"
          title="刷新管理总览"
          disabled={loading}
          onClick={() => { setRefreshKey((value) => value + 1); void load(); }}
        >
          <OverviewRefreshIcon />
        </button>
      </header>
      <div style={styles.scroll}>
        <article className="cmc-overview-work-card" aria-label="连接">
          <span className="cmc-overview-work-title">网关</span>
          <span className="cmc-overview-work-meta">
            <span className="cmc-overview-state" data-state={gatewayStateKey}>{summary ? (summary.gatewayText ? '已连接' : '未读取') : '读取中'}</span>
            <span className="cmc-overview-work-progress">{summary ? summary.gatewayText || '—' : '正在读取…'}</span>
          </span>
          {summary?.version ? <span className="cmc-overview-work-note">版本 {summary.version}</span> : null}
        </article>

        <div style={styles.sectionTitle}>Harness 健康</div>
        {health.length ? (
          <div className="cmc-overview-work-list">
            {health.map((row) => {
              // 状态只出现一次（徽章文案）：详情与状态相同（如 ready 重复）时
              // 不再另起一行，健康数据也没有时间字段，不虚构 work-time。
              const statusText = row.status || row.detail || '—';
              const note = row.detail && row.detail !== statusText ? row.detail : null;
              return (
                <article className="cmc-overview-work-card" key={row.id || row.name} aria-label={`Harness 健康 ${row.name}`}>
                  <span className="cmc-overview-work-title">{row.name}</span>
                  <span className="cmc-overview-work-meta">
                    <span className="cmc-overview-state" data-state={workStateKey(statusText)}>{statusText}</span>
                  </span>
                  {note ? <span className="cmc-overview-work-note">{note}</span> : null}
                </article>
              );
            })}
          </div>
        ) : <p style={styles.note}>{summary ? '暂无健康数据' : '正在读取…'}</p>}

        {summary ? (
          <>
            <div style={styles.sectionTitle}>摘要</div>
            <article className="cmc-overview-work-card" aria-label="摘要">
              <span className="cmc-overview-work-title">{summary.model || '本地控制台'}</span>
              <span className="cmc-overview-work-meta">
                <span className="cmc-overview-work-progress">{`${summary.modelsEnabled}/${summary.modelsTotal} 启用`}</span>
              </span>
              <span className="cmc-overview-work-note">
                {[`供应商 ${summary.providersCount}`, `账户 ${summary.accountsCount}`, summary.memoryMB ? `内存 ${summary.memoryMB} MB` : '内存 —', summary.catalogSource ? `目录 ${summary.catalogSource}` : ''].filter(Boolean).join(' · ')}
              </span>
            </article>
          </>
        ) : null}
        <div style={styles.sectionTitle}>网关设置</div>
        <AgentInstructionsPanel active={active} />
        <GatewaySettingsPanel active={active} refreshKey={refreshKey} />
        {error ? <p style={{ ...styles.error, margin: 0 }} role="alert">{error}</p> : null}
      </div>
    </div>
  );
}

interface RightTabInfoLike {
  tab?: { visible?: boolean };
}

/**
 * 原生右侧面板外壳（sidebar-right 原生页签，唯一界面）：正文就是总览本身，
 * 不另造弹窗/遮罩；面板始终嵌入宿主原生可调宽侧栏，组件不卸载、状态原样保留。
 */
function OverviewRightBody(props?: { useTabInfo?: () => RightTabInfoLike }) {
  const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined;
  const tabActive = tabInfo?.tab?.visible !== false;

  return (
    <div
      className="cmc-overview-right"
      style={styles.rightShell}
    >
      <style>{OVERVIEW_PANEL_CSS}</style>
      <OverviewPanel active={tabActive} />
    </div>
  );
}

/** 页签标题：静态「管理总览」（与页签类型定义一致，插槽缺失时宿主回退页签记录标题）。 */
function OverviewRightTabTitle() {
  return <span>{OVERVIEW_TAB_TITLE}</span>;
}

const OverviewTabTitle = OverviewRightTabTitle;

/** 页签类型定义：只声明 kind/id/title，走宿主原生页签路径（与 @cmc/usage、@cmc/assistant 同形态）。 */
function overviewTabDefinition(): { id: string; kind: string; priority: string; title: (address: string) => string } {
  return { id: OVERVIEW_TAB_ID, kind: OVERVIEW_TAB_KIND, priority: 'extension', title: () => OVERVIEW_TAB_TITLE };
}

interface SidebarRightLike {
  openTab?: (kind: string, options?: Record<string, unknown>) => void;
}

/** 经宿主原生导航开/聚焦总览页签；无挂载会话时宿主 openTab 抛错，只记录并返回 false。 */
function openOverviewTab(ctx: { sidebarRight?: SidebarRightLike }): boolean {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== 'function') return false;
    ctx.sidebarRight.openTab(OVERVIEW_TAB_KIND);
    return true;
  } catch (error) {
    console.error('[cmc-overview] 打开管理总览失败：', error);
    return false;
  }
}

/** 打开右侧面板的窗口事件：页脚入口与 apply 的中继共用，翻译成原生 openTab。 */
function openOverviewRightPanel(): void {
  try {
    window.dispatchEvent(new CustomEvent(OVERVIEW_OPEN_RIGHT_EVENT));
  } catch { /* 无 DOM 环境忽略 */ }
}

/** 页脚入口（sidebar.footer.action）：点击只打开原生右侧页签，不渲染弹窗。 */
function OverviewTrigger() {
  return (
    <button type="button" style={styles.trigger} title="管理总览" aria-label="管理总览" onClick={() => openOverviewRightPanel()}>
      管理总览
    </button>
  );
}

interface OverviewPluginCtx {
  slots: { inject: (name: string, factory: () => unknown) => void; register: (options: Record<string, unknown>, component: unknown) => unknown };
  sidebarRight?: SidebarRightLike;
  sidebarRightTabs?: { register: (definition: ReturnType<typeof overviewTabDefinition>) => unknown };
  effect?: (fn: () => unknown, label?: string) => unknown;
}

function effectOrRun(ctx: OverviewPluginCtx, fn: () => unknown, label: string): void {
  if (typeof ctx.effect === 'function') ctx.effect(fn, label);
  else fn();
}

function apply(ctx: OverviewPluginCtx) {
  try {
    ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'cmc-overview',
      order: 20,
      inject: () => ({}),
    }, OverviewTrigger));
  } catch (error) {
    console.error('[cmc-overview] 注册失败：', error);
  }
  try {
    effectOrRun(ctx, () => ctx.sidebarRightTabs?.register(overviewTabDefinition()), 'overview: right tab type');
  } catch (error) {
    console.error('[cmc-overview] 右侧页签类型注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: OVERVIEW_TAB_ID,
    }, OverviewRightBody));
  } catch (error) {
    console.error('[cmc-overview] 右侧面板正文注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: OVERVIEW_TAB_ID,
    }, OverviewRightTabTitle));
  } catch (error) {
    console.error('[cmc-overview] 右侧面板标题注册失败：', error);
  }
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOpenRight = (event: Event) => {
        void event;
        openOverviewTab(ctx);
      };
      const onOpenPanel = (event: Event) => {
        const raw = (event as CustomEvent).detail;
        if (raw?.kind === OVERVIEW_PANEL_KIND) {
          openOverviewRightPanel();
        }
      };
      const relay = () => {
        window.addEventListener(OVERVIEW_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel([OVERVIEW_PANEL_KIND], onOpenPanel);
        return () => {
          window.removeEventListener(OVERVIEW_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      effectOrRun(ctx, relay, 'overview: open relay');
    }
  } catch (error) {
    console.error('[cmc-overview] 右侧面板入口注册失败：', error);
  }
}

const inject = ['slots', 'sidebarRight', 'sidebarRightTabs'];
const __cmcOverview = {
  overviewGet, gatewaySettingsApi, agentInstructionTarget, normalizeState, normalizeHealth,
  normalizeAgentInstructions, normalizeFast, normalizeCapacityRetry, normalizeApprovalSummary,
  normalizeRemoteApproval, normalizeHarnessAccess, errorText, OverviewPanel, OverviewTrigger,
  SettingsSection, GatewaySettingsPanel, AgentInstructionsPanel,
  OverviewRightBody, OverviewRightTabTitle, OverviewTabTitle, overviewTabDefinition,
  openOverviewTab, openOverviewRightPanel, statusTone, chipTone, workStateKey, approvalRiskText, approvalRiskState, OverviewRefreshIcon,
  OVERVIEW_TAB_ID, OVERVIEW_TAB_KIND, OVERVIEW_TAB_TITLE,
  OVERVIEW_OPEN_RIGHT_EVENT, OVERVIEW_PANEL_CSS, styles,
  AGENT_INSTRUCTION_AGENTS, SETTINGS_FAST_TARGET, SETTINGS_CAPACITY_RETRY_TARGET,
  SETTINGS_APPROVAL_SUMMARY_TARGET, SETTINGS_REMOTE_APPROVAL_TARGET, SETTINGS_HARNESS_ACCESS_TARGET,
};

export { apply, inject, __cmcOverview, OverviewPanel, OverviewTrigger, OverviewRightBody, OverviewTabTitle, SettingsSection, GatewaySettingsPanel, AgentInstructionsPanel };
