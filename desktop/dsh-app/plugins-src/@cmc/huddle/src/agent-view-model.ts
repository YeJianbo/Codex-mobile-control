// @cmc/huddle 代理与工作组展示模型：文本清洗、状态过滤、看板/动态投影、排障与时间文案。
import type {
  AgentActivity,
  AgentNode,
  AgentsActivityFeedItem,
  AgentsBoardBucket,
  AgentsDisplayMode,
  AgentStatusFilter,
  ArtifactSummary,
  PendingInteraction,
  WorkGroup,
} from './types';
import {
  displayModelName,
  statusLabel,
  str,
  terminalStateLabel,
  timeText,
  waitingReasonLabel,
} from './shared';

export const AGENTS_DISPLAY_STORAGE_KEY = 'cmc-huddle-agents-display';
export const AGENTS_ACTIVITY_FEED_LIMIT = 60;
const AGENTS_ACTIVITY_PER_AGENT_LIMIT = 8;

/** 派发模板行（父会话下发给子任务的固定话术）：标题/实时工作都不拿它当任务。 */
const DISPATCH_TEMPLATE_PATTERNS: RegExp[] = [
  /^项目目录[:：]/,
  /^本轮权限/,
  /本轮权限（父会话实际授予）/,
  /^-\s*(审批|写入)[:：]/,
  /^按分工执行/,
  /^按约定格式回报/,
  /^再委派、部署、重启或发布须有父任务明确授权/,
  /^请按约定格式回报/,
];

export function isDispatchTemplateLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^本轮任务[:：]?$/.test(t)) return true;
  return DISPATCH_TEMPLATE_PATTERNS.some((p) => p.test(t));
}

/**
 * 任务文本清洗：派发模板（项目目录/本轮权限/分工与回报话术）整行剔除；
 * 有「本轮任务：」标记时只取标记后的第一段实质行；无实质行返回空（不拿模板凑标题）。
 */
export function cleanTaskText(raw: unknown): string {
  const lines = str(raw).replace(/\r\n?/g, '\n').split('\n');
  const marker = lines.findIndex((l) => /^本轮任务[:：]\s*/.test(l.trim()));
  let body: string[];
  if (marker >= 0) {
    const first = lines[marker].trim().replace(/^本轮任务[:：]\s*/, '');
    body = [first, ...lines.slice(marker + 1)];
  } else {
    body = lines;
  }
  const kept = body.map((l) => l.trim()).filter((l) => l && !isDispatchTemplateLine(l));
  return kept[0] || '';
}

/** 真实任务标题：清洗后的第一实质行（有界截断，展示层再省略号收尾）。 */
export function extractTaskTitle(raw: unknown): string {
  return cleanTaskText(raw).slice(0, 160);
}

/** 名字黑名单：审批/权限类字段、路径、UUID 都不是子代理的名字（「子代理都叫审批」就是这么来的）。 */
export function isBadAgentName(raw: string): boolean {
  const t = raw.trim();
  if (!t) return true;
  if (/^(审批|待审批|等待审批|权限|本轮权限|项目目录)/.test(t)) return true;
  if (t.includes('（父会话实际授予）') || t.includes('本轮权限（')) return true;
  if (/^[A-Za-z]:[\\/]/.test(t) || /^[\\/]/.test(t)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
  return false;
}

/** 短名清洗：先剔派发模板取第一实质分句，再过黑名单；不合格返回空，绝不回落到审批/路径/UUID。 */
export function cleanAgentName(raw: unknown): string {
  const text = extractTaskTitle(raw).trim();
  if (!text) return '';
  const first = (text.split(/[。；;]\s*/)[0] || '').trim();
  if (isBadAgentName(first) || isBadAgentName(text.split(/\s+/)[0])) return '';
  return first.slice(0, 40);
}

/** charter（职责）展示文本：服务端全文可能含派发模板，取清洗后第一实质行；无 charter 返回空。 */
export function agentCharterText(agent: AgentNode | null | undefined): string {
  if (!agent?.charter) return '';
  return extractTaskTitle(agent.charter).slice(0, 160) || agent.charter.trim().slice(0, 160);
}

/** 服务端 doing 直读：只 trim 并去掉上报前缀，不回落活动/任务猜测；无 doing 返回空。 */
export function agentServerDoingText(agent: AgentNode | null | undefined): string {
  if (!agent?.doing || agent.doingSource === 'observed') return '';
  const work = agent.doing.trim().replace(/^进展[:：]\s*/, '').trim();
  return isGenericActivityLabel(work) ? '' : work;
}

/** doing 来源短标签（精简文案）。 */
export function agentDoingSourceLabel(agent: AgentNode | null | undefined): string {
  switch (agent?.doingSource) {
    case 'reported': return '已上报';
    case 'plan': return '计划';
    case 'commentary': return '进展上报';
    case 'observed': return '观察';
    default: return '';
  }
}

/** 主标题口径：职责 charter 优先，无 charter 回落 currentTask 的真实标题。 */
export function agentTaskTitle(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  return (agentCharterText(agent) || extractTaskTitle(agent.currentTask)).slice(0, 120);
}

/** 显示名优先级：网关真实短名（name/label）→ 清洗后的真实任务内容 → 合法角色；都没有返回空由 agentLabel 给诚实兜底。 */
export function agentDisplayName(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  return cleanAgentName(agent.name) || cleanAgentName(agentTaskTitle(agent)) || cleanAgentName(agent.role) || '';
}

export function shortAgentId(agentId: string): string {
  const short = agentId.includes(':') ? agentId.split(':').pop() || agentId : agentId;
  // 裸 UUID（纯 UUID、harness 前缀 UUID 如 opencode-<uuid>、长连字符十六进制）不作可读短标识：返回空。
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(short)) return '';
  return /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(short) ? '' : short;
}

/**
 * 显示名：真实短名（网关 name/label）优先，清洗后取任务内容，再回落合法角色；
 * 全部不合格时用 harness/「未命名会话」诚实兜底，绝不拿「审批」、路径或 UUID 充当名字。
 */
export function agentLabel(agent: AgentNode): string {
  const primary = agentDisplayName(agent) || (agent.harness ? `${agent.harness} 会话` : '未命名会话');
  const short = shortAgentId(agent.agentId);
  return short ? `${primary} · ${short}` : primary;
}

/** 左侧行/右栏共用参数行：只拼服务端真实给出的 harness/模型/思考强度/项目。 */
export function agentMetaLine(agent: AgentNode): string {
  return [agent.harness, displayModelName(agent.model), agent.effort ? `思考强度 ${agent.effort}` : '', agent.projectName].filter(Boolean).join(' · ');
}

/** 单条活动文案：沿用旧 activity 的状态后缀规则（turn/approval/error 原样，其余按 status 收尾）。 */
export function activityEntryText(entry: AgentActivity): string {
  const label = entry.label.trim();
  if (!label) return '';
  if (entry.kind === 'turn' || entry.kind === 'approval' || entry.kind === 'error') return label;
  if (entry.status === 'ok' || entry.status === 'completed') return label + ' · 已完成';
  if (entry.status === 'error') return label + ' · 失败';
  if (entry.status === 'cancelled') return label + ' · 已中断';
  return label;
}

export function activityText(agent: AgentNode): string {
  const entry = agent.activity || agent.recentActivities?.[0];
  return entry ? activityEntryText(entry) : '';
}

/** 泛化活动标签（只有「执行命令/运行命令/调用工具」这类无具体对象的词）：不替换具体任务标题。 */
export function isGenericActivityLabel(label: string): boolean {
  const t = label.trim().replace(/\s+/g, ' ');
  if (!t) return true;
  if (/^(正在)?(执行|运行)(命令|工具|指令)(中|了)?$/.test(t)) return true;
  if (/^(调用|使用)(工具|命令)(中)?$/.test(t)) return true;
  if (/^(工具调用|命令执行)$/.test(t)) return true;
  return /^(exec|execute|command|tool|run command|executing command|running command|tool call)$/i.test(t);
}

/** 有意义的活动文案：清洗模板后非空且非泛化才保留，否则为空（调用方回落具体任务/状态行）。 */
export function meaningfulActivityText(entry: AgentActivity | null | undefined): string {
  if (!entry) return '';
  const rawLabel = entry.label.trim();
  if (!rawLabel || isGenericActivityLabel(rawLabel)) return '';
  const label = extractTaskTitle(rawLabel);
  if (!label || isGenericActivityLabel(label)) return '';
  return activityEntryText({ ...entry, label });
}

/** 展示用最近进展：优先服务端 recentActivities（新到旧），缺失时回落旧 activity 单条（兼容旧快照）。 */
export function agentRecentActivities(agent: AgentNode | null | undefined): AgentActivity[] {
  if (!agent) return [];
  if (agent.recentActivities?.length) return agent.recentActivities;
  return agent.activity ? [agent.activity] : [];
}

/** 最新公开进度条目（kind=progress）：列表优先展示它，工具动作只作配合补充。 */
export function progressActivityEntry(agent: AgentNode | null | undefined): AgentActivity | null {
  for (const entry of agentRecentActivities(agent)) {
    if (entry.kind === 'progress' && meaningfulActivityText(entry)) return entry;
  }
  return null;
}

/** 工具动作条目：最近进展中第一条非 progress 的有意义活动（泛化/模板条目跳过）。 */
export function toolActivityEntry(agent: AgentNode | null | undefined): AgentActivity | null {
  for (const entry of agentRecentActivities(agent)) {
    if (entry.kind !== 'progress' && meaningfulActivityText(entry)) return entry;
  }
  return null;
}

/** 当前实际动作条目：progress 优先，其次工具动作（泛化/模板条目跳过，不拿它当进展顶上）。 */
export function currentActivityEntry(agent: AgentNode | null | undefined): AgentActivity | null {
  return progressActivityEntry(agent) || toolActivityEntry(agent);
}

/** 当前实际动作：服务端 doing 直读优先，无 doing 时回落快照活动条目（兼容旧快照）。 */
export function agentCurrentActionText(agent: AgentNode | null | undefined): string {
  const server = agentServerDoingText(agent);
  return server || meaningfulActivityText(currentActivityEntry(agent));
}

/** 活动时间：优先当前条目（progress/工具）时间，缺失回落节点更新/结束时间。 */
export function agentActivityTimeText(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  const entry = currentActivityEntry(agent) || toolActivityEntry(agent);
  return (entry?.updatedAt && timeText(entry.updatedAt)) || timeText(agent.updatedAt)
    || (agent.terminalState ? timeText(agent.endedAt) : '');
}

/**
 * 列表动作段（不含状态词，状态由徽章单独呈现）：
 * progress 在前标「进展」（终态/待命标「最后进展」），工具动作在其后配合；与任务同值或重复的段不重复。
 * 终态时去掉动作尾部与状态重复的后缀（已完成/失败/已中断）。
 */
export function agentListActionText(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  const strip = (t: string): string => (agent.terminalState ? t.replace(/ · (已完成|失败|已中断)$/, '') : t);
  // 服务端 doing 直显（不加「进展」猜测前缀），真实工具动作仅在与 doing 不同时配合一行。
  const serverDoing = agentServerDoingText(agent);
  if (serverDoing) {
    const parts = [strip(serverDoing)];
    const toolText = meaningfulActivityText(toolActivityEntry(agent));
    if (toolText && toolText !== serverDoing && toolText !== agentTaskTitle(agent)) parts.push(strip(toolText));
    return parts.join(' · ');
  }
  const task = agentTaskTitle(agent);
  const last = Boolean(agent.terminalState) || agent.status === 'idle';
  const parts: string[] = [];
  const shown = new Set<string>();
  const progressText = meaningfulActivityText(progressActivityEntry(agent));
  if (progressText && progressText !== task) {
    shown.add(strip(progressText));
    parts.push(`${last ? '最后进展' : '进展'} ${strip(progressText)}`);
  }
  const toolText = meaningfulActivityText(toolActivityEntry(agent));
  if (toolText && toolText !== task && !shown.has(strip(toolText))) {
    parts.push(!progressText && last ? `最后动作 ${strip(toolText)}` : strip(toolText));
  }
  return parts.join(' · ');
}

/** 行内第二行：状态 + 当前动作（progress 优先、终态/待命标最后进展/最后动作）+ 时间。 */
export function agentCurrentActionLine(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  const parts: string[] = [agentStatusText(agent)];
  const act = agentListActionText(agent);
  if (act) parts.push(act);
  const stamp = agentActivityTimeText(agent);
  if (stamp) parts.push(stamp);
  return parts.join(' · ');
}

/** 状态点颜色（主题变量优先，浅暗两色都可读）：错误红、等待琥珀、执行绿，其余中性灰。 */
export function agentStatusDotColor(agent: AgentNode | null | undefined): string {
  if (!agent) return 'var(--dsw-alias-label-tertiary, rgba(128,128,128,.7))';
  if (agent.terminalState) {
    if (agent.terminalState === 'failed') return 'var(--dsw-alias-state-error-primary, #d1242f)';
    if (agent.terminalState === 'completed') return '#238636';
    return 'var(--dsw-alias-label-tertiary, rgba(128,128,128,.7))';
  }
  if (agent.status === 'error') return 'var(--dsw-alias-state-error-primary, #d1242f)';
  if (agent.status === 'waiting_approval' || agent.status === 'waiting_lease' || agent.waitingReason) return '#b45309';
  if (agent.status === 'running' || agent.status === 'starting') return '#238636';
  return 'var(--dsw-alias-label-tertiary, rgba(128,128,128,.7))';
}

/** 发起方文案：无 initiator 不显示；unknown 是服务端给独立会话的明确标记，原样显示、不写成被谁发起；其余按真实标签（空标签用服务端通用名兜底）。 */
export function initiatorText(agent: AgentNode): string {
  const init = agent.initiator;
  if (!init) return '';
  const label = str(init.label).trim();
  if (init.kind === 'unknown') return label || '独立会话';
  const generic = init.kind === 'session' ? '父会话' : init.kind === 'workflow' ? '工作流' : '远程 MCP';
  return `由 ${label || generic} 发起`;
}

/** 实时在做什么：服务端 doing 直接优先；无 doing 时回落有意义的活动条目，再回落任务/职责标题。 */
export function agentDoingText(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  const server = agentServerDoingText(agent);
  if (server) return server;
  const act = agentCurrentActionText(agent);
  if (act) return act.slice(0, 160);
  return agentTaskTitle(agent);
}

/** 详情区的任务信息行：真实在做什么优先，没有就明说暂无任务信息，不拿模板或路径凑数。 */
export function agentTaskInfoText(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  return agentDoingText(agent) || `${agentStatusText(agent)} · 暂无任务信息`;
}

/** 发起方父会话编号：只认 initiator.kind === 'session' 且服务端给了 sessionId。 */
export function parentSessionIdOf(agent: AgentNode | null | undefined): string {
  return agent?.initiator?.kind === 'session' ? str(agent.initiator.sessionId) : '';
}

export function isRealSession(agent: AgentNode | null | undefined): boolean {
  return Boolean(agent?.sessionId) && !agent!.sessionId.startsWith('workflow:');
}

export function agentMatchesStatusFilter(agent: AgentNode, filter: AgentStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'ended') return Boolean(agent.terminalState);
  if (agent.terminalState) return false;
  if (filter === 'running') return agent.status === 'running' || agent.status === 'starting';
  return agent.status === 'waiting' || agent.status === 'waiting_approval' || agent.status === 'waiting_lease'
    || agent.status === 'queued' || agent.waitingReason === 'queued'
    || agent.waitingReason === 'waiting_lease' || agent.waitingReason === 'waiting_approval'
    || agent.waitingReason === 'waiting_dependency';
}

export function filterAgentsByStatus(agents: AgentNode[], filter: AgentStatusFilter): AgentNode[] {
  return agents.filter((a) => agentMatchesStatusFilter(a, filter));
}

export function agentsDisplayModeFromStorage(raw: unknown): AgentsDisplayMode {
  return raw === 'board' || raw === 'activity' ? raw : 'list';
}

export function loadAgentsDisplayMode(): AgentsDisplayMode {
  try { return agentsDisplayModeFromStorage(window.localStorage?.getItem(AGENTS_DISPLAY_STORAGE_KEY)); } catch { return 'list'; }
}

export function saveAgentsDisplayMode(mode: AgentsDisplayMode): void {
  try { window.localStorage?.setItem(AGENTS_DISPLAY_STORAGE_KEY, mode); } catch { /* 无存储时选择只保留本次会话内 */ }
}

/** 本地搜索（名字/发起方/项目/文件，另含任务与当前动作便于按在做的事找人）：多词须全部命中，无词即全过。 */
export function agentMatchesAgentsSearch(agent: AgentNode, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = [
    agentLabel(agent), agentDisplayName(agent), str(agent.name), agent.role, agent.harness,
    displayModelName(agent.model), agent.projectName, agent.workspace,
    initiatorText(agent), str(agent.initiator?.label), agentTaskTitle(agent), agentCharterText(agent), str(agent.charter), str(agent.doing), agentDoingText(agent), agentCurrentActionText(agent),
    ...agentChangedFiles(agent), ...(agent.files || []),
  ].filter(Boolean).join('\n').toLowerCase();
  return tokens.every((t) => haystack.includes(t));
}

/** 代理视图统一口径：现有状态筛选 + 本地搜索（列表/看板/动态共用，不另造过滤语义）。 */
export function filterAgentsForAgentsView(agents: AgentNode[], filter: AgentStatusFilter, query: string): AgentNode[] {
  return agents.filter((a) => agentMatchesStatusFilter(a, filter) && agentMatchesAgentsSearch(a, query));
}

const RIGHT_STATUS_RANK: Record<string, number> = {
  error: 0, waiting_approval: 1, waiting_lease: 2, running: 3, starting: 4, queued: 5, pending: 6, idle: 7,
};

/** 右侧成员排序：出错/等待在前、执行次之、待命、已终态最后；同级按最近更新在前（稳定键 agentId）。 */
export function sortRightAgents(members: AgentNode[]): AgentNode[] {
  const stamp = (v: string): number => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
  const rankOf = (a: AgentNode): number => (a.terminalState ? 9 : RIGHT_STATUS_RANK[a.status] ?? 8);
  return [...members].sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    const diff = stamp(b.updatedAt) - stamp(a.updatedAt);
    return diff !== 0 ? diff : a.agentId.localeCompare(b.agentId);
  });
}

export function agentsBoardBucket(agent: AgentNode): AgentsBoardBucket {
  if (agent.terminalState) return 'ended';
  if (agent.status === 'running' || agent.status === 'starting') return 'running';
  return 'waiting';
}

export function partitionAgentsForBoard(agents: AgentNode[]): Record<AgentsBoardBucket, AgentNode[]> {
  const out: Record<AgentsBoardBucket, AgentNode[]> = { running: [], waiting: [], ended: [] };
  for (const a of agents) out[agentsBoardBucket(a)].push(a);
  out.running = sortRightAgents(out.running);
  out.waiting = sortRightAgents(out.waiting);
  out.ended = sortRightAgents(out.ended);
  return out;
}

export function activityFeedTimeMs(value: string): number {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

export function buildAgentsActivityFeed(agents: AgentNode[], limit: number = AGENTS_ACTIVITY_FEED_LIMIT): AgentsActivityFeedItem[] {
  const items: Array<AgentsActivityFeedItem & { ord: number }> = [];
  let ord = 0;
  for (const agent of agents) {
    const seen = new Set<string>();
    const serverDoing = agentServerDoingText(agent);
    const entries: Array<{ entry: AgentActivity; text: string }> = [];
    const pushEntry = (entry: AgentActivity) => {
      const text = meaningfulActivityText(entry);
      if (!text || text === serverDoing) return;
      const key = [entry.kind, entry.label.trim(), entry.status || '', entry.updatedAt || '', text].join('\0');
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ entry, text });
    };
    if (serverDoing) entries.push({ entry: { kind: agent.doingSource === 'observed' ? 'tool' : 'progress', label: serverDoing, updatedAt: agent.updatedAt }, text: serverDoing });
    for (const e of agent.recentActivities || []) pushEntry(e);
    if (agent.activity) pushEntry(agent.activity);
    for (const { entry, text } of entries.slice(0, AGENTS_ACTIVITY_PER_AGENT_LIMIT)) {
      items.push({ agent, text, at: entry.updatedAt, atMs: activityFeedTimeMs(entry.updatedAt), receipt: false, entry, ord: ord++ });
    }
    if (agent.terminalState) {
      const resultLine = extractTaskTitle(agent.resultSummary);
      const stripState = (t: string): string => t.replace(/ · (已完成|失败|已中断)$/, '').trim().toLowerCase();
      const duplicate = resultLine && entries.some(({ entry, text }) => stripState(text) === stripState(resultLine) || entry.label.trim().toLowerCase() === resultLine.toLowerCase());
      if (resultLine && !duplicate) {
        const at = agent.endedAt || entries[0]?.entry.updatedAt || agent.updatedAt;
        items.push({ agent, text: resultLine, at, atMs: activityFeedTimeMs(at), receipt: true, ord: ord++ });
      } else if (!resultLine && !entries.length) {
        const at = agent.endedAt || agent.updatedAt;
        items.push({ agent, text: `${terminalStateLabel(agent.terminalState) || '已结束'}（无结果摘要）`, at, atMs: activityFeedTimeMs(at), receipt: true, ord: ord++ });
      }
    }
  }
  items.sort((a, b) => (b.atMs - a.atMs) || (a.ord - b.ord));
  return items.slice(0, Math.max(0, limit)).map(({ ord: _ord, ...item }) => item);
}

/** 文件摘要一行（前两项 + 总数由 filesSummary 给）：列表行只显示这一行，不展开长路径墙。 */
export function agentFilesLine(agent: AgentNode | null | undefined): string {
  if (!agent) return '';
  const files = agentChangedFiles(agent);
  return files.length ? filesSummary(files) : '';
}

/** 文件摘要：前两项 + 总数；展开看其余（内容全部来自快照真实列表）。 */
export function filesSummary(files: string[]): string {
  if (files.length <= 2) return files.join('、');
  return `${files[0]}、${files[1]} 等 ${files.length} 个文件`;
}

/** 是否已终态保留节点（terminalState 存在即已结束，status 仅为兼容投影）。 */
export function isTerminalAgent(agent: AgentNode | null | undefined): boolean {
  return Boolean(agent?.terminalState);
}

/** 组内活跃成员（未完成）；终态成员单列，计数/筛选只看活跃集。 */
export function activeMembers(group: WorkGroup): AgentNode[] {
  return group.members.filter((m) => !m.terminalState);
}

export function terminalMembers(group: WorkGroup): AgentNode[] {
  return group.members.filter((m) => Boolean(m.terminalState));
}

/** 已结束组：组状态已完成/已收口，或没有任何活跃成员（只剩终态保留节点）——首屏沉到列表末尾历史区。 */
export function isEndedGroup(group: WorkGroup): boolean {
  return group.status === 'completed' || group.status === 'settled' || activeMembers(group).length === 0;
}

/** 展示用状态：已终态优先显示精确终态（completed 的 status 是 idle，不能显示成待命）。 */
export function agentStatusText(agent: AgentNode): string {
  if (agent.terminalState) return terminalStateLabel(agent.terminalState);
  return statusLabel(agent.status);
}

/** 排队位文案：queuePosition 是 0 基下标，展示转 1 基；无位置只显示原因。 */
export function queueText(agent: AgentNode): string {
  if (agent.queuePosition !== undefined) return `排队第 ${agent.queuePosition + 1} 位`;
  return agent.waitingReason === 'queued' ? waitingReasonLabel('queued') : '';
}

/** 耗时文案：只格式化快照真实 durationMs（毫秒→秒/分秒），缺失返回空不伪造。 */
export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec ? `${min}分${sec}秒` : `${min}分`;
}

/** 成员实际改动文件：终态优先 changedFiles，缺失时回退同轮 files；活跃只看 files。 */
export function agentChangedFiles(agent: AgentNode): string[] {
  if (agent.terminalState) return agent.changedFiles || agent.files || [];
  return agent.files || [];
}

/** 等待/阻塞一行：waitingReason + 排队位 + 可解析的租约冲突（路径·占用方）。 */
export function blockingText(agent: AgentNode): string {
  const parts: string[] = [];
  const reason = agent.waitingReason ? waitingReasonLabel(agent.waitingReason) : '';
  if (reason) parts.push(reason);
  const queue = queueText(agent);
  if (queue && queue !== reason) parts.push(queue);
  const conflict = agent.leaseConflict;
  if (conflict?.path) {
    parts.push(`冲突：${conflict.path}${conflict.holderLabel ? `（${conflict.holderLabel} 占用）` : conflict.holderTaskId ? `（${conflict.holderTaskId} 占用）` : ''}`);
  }
  return parts.join(' · ');
}

/** 依赖拓扑一行：成员 → 前置成员 + 门控语义（all/all_success=全部/any=任一，其余原样）。 */
export function dependencyText(agent: AgentNode): string {
  if (!agent.dependsOn?.length) return '';
  const mode = agent.dependencyMode === 'all' || agent.dependencyMode === 'all_success' ? '全部满足'
    : agent.dependencyMode === 'any' ? '任一满足'
    : agent.dependencyMode ? `门控 ${agent.dependencyMode}` : '';
  return `${agentLabel(agent)} 依赖 ${agent.dependsOn.join('、')}${mode ? `（${mode}）` : ''}`;
}

/** 步骤配额一行：done/total + 运行/等待/排队/失败（queued 为 Huddle 2.0 新增段）。 */
export function stepsQuotaText(group: WorkGroup): string {
  const s = group.steps;
  if (!s) return '';
  return `${s.done}/${s.total} 步 · ${s.running} 执行中 · ${s.waiting} 等待中 · ${s.queued} 排队中 · ${s.failed} 失败`;
}

/** 工件摘要一行：artifactId@rev + 契约 + 说明（破坏性变更明确标注）。 */
export function artifactSummaryText(artifact: ArtifactSummary): string {
  const parts = [`${artifact.artifactId}@${artifact.revision}`];
  if (artifact.contracts.length) parts.push(`契约 ${artifact.contracts.join('、')}`);
  if (artifact.summary) parts.push(artifact.summary);
  if (artifact.breaking) parts.push('含破坏性变更');
  return parts.join(' · ');
}

/** 组间展示优先级：workflow/batch 在前、手动 Huddle 在后，同级保快照原序（不改归一顺序）。 */
export function sortGroupsForDisplay(groups: WorkGroup[]): WorkGroup[] {
  const rank = (kind: string): number => (kind === 'workflow' ? 0 : kind === 'batch' ? 1 : kind === 'huddle' ? 2 : 3);
  return groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => (rank(a.g.kind) - rank(b.g.kind)) || (a.i - b.i))
    .map((x) => x.g);
}

/** 等待原因：待审批摘要优先，其次快照 waitingReason（Huddle 2.0 精确原因），再其次热活动标签；没有真实来源时为空（不猜原因）。 */
export function waitingText(agent: AgentNode, pendingOfAgent?: PendingInteraction | null): string {
  const summary = str(pendingOfAgent?.summary).trim();
  if (summary && (agent.status === 'waiting_approval' || agent.status === 'waiting_lease' || agent.waitingReason === 'waiting_approval')) return summary;
  if (agent.waitingReason) return waitingReasonLabel(agent.waitingReason);
  if (agent.status !== 'waiting_approval' && agent.status !== 'waiting_lease') return '';
  const act = currentActivityEntry(agent) || agent.activity;
  if (act && (act.status === 'waiting_approval' || act.kind === 'approval')) return act.label.trim();
  return '';
}

/** 时间行：只拼快照真实时间戳（开始/等待自/更新），缺失项不显示。 */
export function agentTimeText(agent: AgentNode): string {
  const parts: string[] = [];
  const started = agent.startedAt ? timeText(agent.startedAt) : '';
  if (started) parts.push(`开始 ${started}`);
  const waiting = agent.waitingSince ? timeText(agent.waitingSince) : '';
  if (waiting) parts.push(`等待自 ${waiting}`);
  const latest = [agent.updatedAt, agent.activity?.updatedAt, ...(agent.recentActivities || []).map(e => e.updatedAt)]
    .filter(Boolean).sort((a,b) => activityFeedTimeMs(b!) - activityFeedTimeMs(a!))[0];
  const updated = latest ? timeText(latest) : '';
  if (updated) parts.push(`更新 ${updated}`);
  return parts.join(' · ');
}
