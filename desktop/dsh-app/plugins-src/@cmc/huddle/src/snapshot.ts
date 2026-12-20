// @cmc/huddle 共享快照归一、状态流订阅、焦点/作用域解析、资源聚合与单 Agent 介入。
import type {
  AgentAction,
  AgentActionOutcome,
  AgentActivity,
  AgentDoingSource,
  AgentInitiator,
  AgentNode,
  ArtifactSummary,
  GroupEvent,
  HuddleSnapshot,
  LeaseConflictSummary,
  PendingInteraction,
  RightScope,
  WorkGroup,
  WriteLeaseSummary,
} from './types';
import {
  agentActionLabel,
  errorText,
  finiteNonNegative,
  huddleApi,
  MAX_PANELS,
  MESSAGE_MAX,
  num,
  REQUEST_TIMEOUT_MS,
  str,
  withTimeout,
} from './shared';
import { agentLabel, cleanAgentName } from './agent-view-model';

export const STREAM_FALLBACK_POLL_MS = 30000;
export const STREAM_BACKOFF_MS = [1000, 2000, 5000, 15000];

const DOING_SOURCES = new Set<string>(['reported', 'plan', 'commentary', 'observed']);
const WAITING_REASONS = new Set(['waiting_lease', 'waiting_dependency', 'waiting_approval', 'queued']);
const TERMINAL_STATES = new Set(['completed', 'failed', 'interrupted', 'skipped']);
const AGENT_ACTIONS: AgentAction[] = ['steer', 'pause', 'resume', 'retry', 'cancel'];

export function normalizeActivity(raw: unknown): AgentActivity | undefined {
  if (typeof raw === 'string') {
    const label = raw.trim();
    return label ? { kind: '', label, updatedAt: '' } : undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const a = raw as Record<string, unknown>;
  const label = str(a.label) || str(a.text) || str(a.title);
  if (!label) return undefined;
  const rawUpdated = a.updatedAt;
  const updatedAt = typeof rawUpdated === 'number' && Number.isFinite(rawUpdated)
    ? new Date(rawUpdated).toISOString() : str(rawUpdated);
  const out: AgentActivity = { kind: str(a.kind), label, updatedAt };
  const status = str(a.status);
  if (status) out.status = status;
  return out;
}

/** 最近进展归一（服务端 recentActivities，新到旧）：有界去重、保序；无效/空返回 undefined（不伪造）。 */
export function normalizeRecentActivities(raw: unknown): AgentActivity[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AgentActivity[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const act = normalizeActivity(item);
    if (!act) continue;
    const entry: AgentActivity = { kind: act.kind, label: act.label.trim().slice(0, 500), updatedAt: act.updatedAt };
    if (act.status) entry.status = act.status;
    if (!entry.label) continue;
    const key = `${entry.kind}\0${entry.label}\0${entry.status || ''}\0${entry.updatedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= 20) break;
  }
  return out.length ? out : undefined;
}

export function normalizeInitiator(raw: unknown): AgentInitiator | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const i = raw as Record<string, unknown>;
  const rawKind = str(i.kind);
  const kind: AgentInitiator['kind'] = rawKind === 'session' || rawKind === 'workflow' || rawKind === 'remote_mcp' ? rawKind : 'unknown';
  const out: AgentInitiator = { kind, label: str(i.label) };
  const sessionId = str(i.sessionId);
  if (sessionId) out.sessionId = sessionId;
  const agentId = str(i.agentId);
  if (agentId) out.agentId = agentId;
  const harness = str(i.harness);
  if (harness) out.harness = harness;
  return out;
}

export function normalizeFiles(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const f of raw) {
    const p = typeof f === 'string' ? f.trim()
      : f && typeof f === 'object' ? str((f as Record<string, unknown>).path) || str((f as Record<string, unknown>).name)
      : '';
    if (p && !out.includes(p)) out.push(p);
    if (out.length >= 200) break;
  }
  return out.length ? out : undefined;
}

/** 纯字符串列表归一：去空、去重、有界（依赖/契约等 id 与名称列表）。 */
export function normalizeStringList(raw: unknown, max = 100): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const v of raw) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out.length ? out : undefined;
}

export function normalizeWriteLeases(raw: unknown): WriteLeaseSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WriteLeaseSummary[] = [];
  for (const item of raw) {
    const w = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const path = str(w.path).trim();
    if (!path) continue;
    out.push({
      leaseId: str(w.leaseId), scopeKey: str(w.scopeKey),
      holderTaskId: str(w.holderTaskId), holderLabel: str(w.holderLabel),
      path, kind: str(w.kind), acquiredAt: str(w.acquiredAt), expiresAt: str(w.expiresAt),
    });
    if (out.length >= 100) break;
  }
  return out.length ? out : undefined;
}

export function normalizeLeaseConflict(raw: unknown): LeaseConflictSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  const path = str(c.path).trim();
  if (!path) return undefined;
  const out: LeaseConflictSummary = { path };
  const leaseId = str(c.leaseId); if (leaseId) out.leaseId = leaseId;
  const holderTaskId = str(c.holderTaskId); if (holderTaskId) out.holderTaskId = holderTaskId;
  const holderLabel = str(c.holderLabel); if (holderLabel) out.holderLabel = holderLabel;
  const kind = str(c.kind); if (kind) out.kind = kind;
  const expiresAt = str(c.expiresAt); if (expiresAt) out.expiresAt = expiresAt;
  return out;
}

export function normalizeArtifacts(raw: unknown): ArtifactSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ArtifactSummary[] = [];
  for (const item of raw) {
    const a = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const artifactId = str(a.artifactId).trim();
    if (!artifactId) continue;
    const summary: ArtifactSummary = {
      scopeKey: str(a.scopeKey), artifactId, revision: num(a.revision),
      producerTaskId: str(a.producerTaskId), summary: str(a.summary),
      files: normalizeFiles(a.files) || [], contracts: normalizeStringList(a.contracts) || [],
      breaking: a.breaking === true, updatedAt: str(a.updatedAt),
    };
    const scopeRevision = finiteNonNegative(a.scopeRevision);
    if (scopeRevision !== undefined) summary.scopeRevision = scopeRevision;
    out.push(summary);
    if (out.length >= 100) break;
  }
  return out.length ? out : undefined;
}

export function normalizeAgent(raw: unknown): AgentNode | null {
  const a = raw as Record<string, unknown> | null;
  const agentId = str(a?.agentId) || str(a?.id);
  if (!a || !agentId) return null;
  const node: AgentNode = {
    agentId,
    sessionId: str(a.sessionId),
    harness: str(a.harness),
    workspace: str(a.workspace),
    projectName: str(a.projectName),
    model: str(a.model),
    role: str(a.role),
    currentTask: str(a.currentTask),
    status: str(a.status) || 'idle',
    groupId: str(a.groupId),
    startedAt: str(a.startedAt),
    waitingSince: str(a.waitingSince),
    updatedAt: str(a.updatedAt),
  };
  // 可选实时字段：服务端没给就不建键（不显示、不伪造），给了才原样透传归一后的值。
  const rawName = str(a.name).trim() || str(a.label).trim() || str(a.taskName).trim();
  const cleanedName = rawName ? cleanAgentName(rawName) : '';
  if (cleanedName) node.name = cleanedName;
  const effort = str(a.effort).trim();
  if (effort) node.effort = effort;
  const charter = str(a.charter).trim();
  if (charter) node.charter = charter.slice(0, 2000);
  if (Array.isArray(a.externalMail)) node.externalMail = a.externalMail.map(str).filter(Boolean).slice(-3);
  const doingText = str(a.doing).trim();
  const doingSourceRaw = str(a.doingSource).trim();
  if (doingText) {
    node.doing = doingText.slice(0, 1000);
    if (DOING_SOURCES.has(doingSourceRaw)) node.doingSource = doingSourceRaw as AgentDoingSource;
  }
  const activity = normalizeActivity(a.activity);
  if (activity) node.activity = activity;
  const recentActivities = normalizeRecentActivities(a.recentActivities);
  if (recentActivities) node.recentActivities = recentActivities;
  const files = normalizeFiles(a.files);
  if (files) node.files = files;
  const initiator = normalizeInitiator(a.initiator);
  if (initiator) node.initiator = initiator;
  // Huddle 2.0 新字段：同样只在服务端真实给出时建键（终态/等待/依赖/排队/租约），缺失不伪造。
  const taskId = str(a.taskId).trim();
  if (taskId) node.taskId = taskId;
  const waitingReason = str(a.waitingReason).trim();
  if (WAITING_REASONS.has(waitingReason)) node.waitingReason = waitingReason;
  const dependsOn = normalizeStringList(a.dependsOn, 50);
  if (dependsOn) node.dependsOn = dependsOn;
  const dependencyMode = str(a.dependencyMode).trim();
  if (dependencyMode) node.dependencyMode = dependencyMode;
  const queuePosition = finiteNonNegative(a.queuePosition);
  if (queuePosition !== undefined) node.queuePosition = queuePosition;
  const terminalState = str(a.terminalState).trim();
  if (TERMINAL_STATES.has(terminalState)) node.terminalState = terminalState;
  const resultSummary = str(a.resultSummary).trim();
  if (resultSummary) node.resultSummary = resultSummary.slice(0, 1000);
  const changedFiles = normalizeFiles(a.changedFiles);
  if (changedFiles) node.changedFiles = changedFiles;
  const endedAt = str(a.endedAt).trim();
  if (endedAt) node.endedAt = endedAt;
  const durationMs = finiteNonNegative(a.durationMs);
  if (durationMs !== undefined) node.durationMs = durationMs;
  const writeLeases = normalizeWriteLeases(a.writeLeases);
  if (writeLeases) node.writeLeases = writeLeases;
  const leaseConflict = normalizeLeaseConflict(a.leaseConflict);
  if (leaseConflict) node.leaseConflict = leaseConflict;
  // availableActions：显式数组（含空数组）为服务端权威，只保留白名单动作并去重（顺序随服务端）；
  // 缺字段/非数组不建键，由 availableAgentActions 按旧服务端兼容规则推导。
  if (Array.isArray(a.availableActions)) {
    const actions: AgentAction[] = [];
    for (const item of a.availableActions) {
      const action = str(item).trim();
      if ((AGENT_ACTIONS as string[]).includes(action) && !actions.includes(action as AgentAction)) actions.push(action as AgentAction);
    }
    node.availableActions = actions;
  }
  return node;
}

export function normalizeSteps(raw: unknown): WorkGroup['steps'] {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const steps = {
    done: num(s.done), total: num(s.total), running: num(s.running),
    waiting: num(s.waiting), queued: num(s.queued), failed: num(s.failed),
  };
  return steps.total > 0 || steps.done > 0 || steps.queued > 0 ? steps : null;
}

export function normalizeGroup(raw: unknown, byId: Map<string, AgentNode>): WorkGroup | null {
  const g = raw as Record<string, unknown> | null;
  const groupId = str(g?.groupId) || str(g?.id);
  if (!g || !groupId) return null;
  const members = (Array.isArray(g.members) ? g.members : [])
    .map(normalizeAgent).filter((a): a is AgentNode => a !== null);
  const memberAgentIds = (Array.isArray(g.memberAgentIds) ? g.memberAgentIds : [])
    .filter((v): v is string => typeof v === 'string' && Boolean(v));
  // Huddle 2.0：memberAgentIds 是可寻址的活跃集；members 还保留最近终态节点供展示。
  // 已终态节点绝不进 memberAgentIds（否则会被误当活跃成员寻址/计数）。
  const memberById = new Map(members.map((m) => [m.agentId, m]));
  const activeIds: string[] = [];
  const knownTerminal = (id: string): boolean => Boolean((memberById.get(id) || byId.get(id))?.terminalState);
  for (const id of memberAgentIds) {
    if (knownTerminal(id) || activeIds.includes(id)) continue;
    activeIds.push(id);
  }
  for (const m of members) {
    if (!m.terminalState && !activeIds.includes(m.agentId)) activeIds.push(m.agentId);
  }
  // 展示成员 = 服务端 members 原序（活跃+终态）+ 活跃集中却不在 members 里的已知 Agent（旧回退）。
  const resolved: AgentNode[] = [...members];
  for (const id of activeIds) {
    if (memberById.has(id)) continue;
    const cand = byId.get(id);
    if (cand && !cand.terminalState) resolved.push(cand);
  }
  const group: WorkGroup = {
    groupId,
    kind: str(g.kind) || 'huddle',
    title: str(g.title) || groupId,
    status: str(g.status) || 'idle',
    memberAgentIds: activeIds,
    members: resolved,
    grantIds: (Array.isArray(g.grantIds) ? g.grantIds : []).filter((v): v is string => typeof v === 'string'),
    steps: normalizeSteps(g.steps),
    updatedAt: str(g.updatedAt),
  };
  const writeLeases = normalizeWriteLeases(g.writeLeases);
  if (writeLeases) group.writeLeases = writeLeases;
  const artifacts = normalizeArtifacts(g.artifacts);
  if (artifacts) group.artifacts = artifacts;
  return group;
}

export function normalizePending(raw: unknown): PendingInteraction | null {
  const p = raw as Record<string, unknown> | null;
  const requestId = str(p?.requestId) || str(p?.id);
  if (!p || !requestId) return null;
  const questionsRaw = Array.isArray(p.questions) ? p.questions : [];
  return {
    requestId,
    kind: str(p.kind) || 'approval',
    agentId: str(p.agentId),
    groupId: str(p.groupId),
    projectName: str(p.projectName),
    summary: str(p.summary) || str(p.title) || '需要你的确认',
    createdAt: str(p.createdAt),
    questions: questionsRaw.filter((q) => q && typeof q === 'object') as Array<Record<string, unknown>>,
  };
}

export function normalizeEvent(raw: unknown, fallbackId: string): GroupEvent | null {
  const e = raw as Record<string, unknown> | null;
  const text = str(e?.text);
  if (!e || !text) return null;
  return {
    id: str(e.id) || fallbackId,
    groupId: str(e.groupId),
    kind: str(e.kind) || 'peer_message',
    fromAgentId: str(e.fromAgentId) || str(e.from),
    toAgentId: str(e.toAgentId) || str(e.to),
    text: text.slice(0, MESSAGE_MAX),
    generation: num(e.generation),
    createdAt: str(e.createdAt),
  };
}

/** 共享快照归一：组/solo/待审批/计数全部有界，计数缺失时按实测列表算，不伪造。 */
export function normalizeSnapshot(payload: unknown): HuddleSnapshot {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const solo = (Array.isArray(p.soloAgents) ? p.soloAgents : [])
    .map(normalizeAgent).filter((a): a is AgentNode => a !== null);
  const topAgents = (Array.isArray(p.agents) ? p.agents : [])
    .map(normalizeAgent).filter((a): a is AgentNode => a !== null);
  const byId = new Map<string, AgentNode>();
  for (const a of [...topAgents, ...solo]) byId.set(a.agentId, a);
  const groups = (Array.isArray(p.groups) ? p.groups : [])
    .map((g) => normalizeGroup(g, byId)).filter((g): g is WorkGroup => g !== null);
  for (const g of groups) for (const m of g.members) if (!byId.has(m.agentId)) byId.set(m.agentId, m);
  // 服务端没给 soloAgents 时：不在任何组里的顶层 Agent 即 solo（只读推导，不跨组授权）。
  // 已终态节点按契约永不进 soloAgents/memberAgentIds，即便旧快照混入也在这里剔除（展示仍走组 members）。
  const grouped = new Set(groups.flatMap((g) => g.memberAgentIds));
  const soloAgents = (solo.length ? solo : topAgents.filter((a) => !grouped.has(a.agentId) && !a.groupId))
    .filter((a) => !a.terminalState);
  for (const a of soloAgents) byId.set(a.agentId, a);
  const agents = [...byId.values()];
  const pendingInteractions = (Array.isArray(p.pendingInteractions) ? p.pendingInteractions : [])
    .map(normalizePending).filter((x): x is PendingInteraction => x !== null);
  const countsRaw = (p.counts && typeof p.counts === 'object' ? p.counts : {}) as Record<string, unknown>;
  return {
    revision: num(p.revision),
    groups,
    soloAgents,
    agents,
    pendingInteractions,
    counts: {
      running: Number.isFinite(Number(countsRaw.running)) && countsRaw.running !== undefined
        ? num(countsRaw.running)
        : agents.filter((a) => !a.terminalState && (a.status === 'running' || a.status === 'waiting_approval' || a.status === 'waiting_lease')).length,
      pendingInteractions: Number.isFinite(Number(countsRaw.pendingInteractions)) && countsRaw.pendingInteractions !== undefined
        ? num(countsRaw.pendingInteractions)
        : pendingInteractions.length,
    },
  };
}

export function normalizeEventsPage(payload: unknown): { events: GroupEvent[]; nextCursor: string | null } {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const list = Array.isArray(p.events) ? p.events : Array.isArray(p.messages) ? p.messages : Array.isArray(p.items) ? p.items : [];
  const events = list
    .map((e, i) => normalizeEvent(e, `ev-${i}-${str((e as Record<string, unknown>)?.createdAt)}`))
    .filter((e): e is GroupEvent => e !== null);
  const nextCursor = str(p.nextCursor) || str(p.next_cursor) || str(p.cursor) || null;
  return { events, nextCursor: nextCursor && nextCursor !== 'null' ? nextCursor : null };
}

/** 合并两页事件：按 id 去重（新页优先），按时间升序。 */
export function mergeEvents(existing: GroupEvent[], fresh: GroupEvent[]): GroupEvent[] {
  const byId = new Map<string, GroupEvent>();
  for (const e of existing) byId.set(e.id, e);
  for (const e of fresh) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => {
    // 无时间戳的条目排在最后（契约要求 createdAt，缺失只作防御）。
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    const na = Number.isFinite(ta) ? ta : Number.MAX_SAFE_INTEGER;
    const nb = Number.isFinite(tb) ? tb : Number.MAX_SAFE_INTEGER;
    return na !== nb ? na - nb : a.id.localeCompare(b.id);
  });
}

/** RightInspector 审批范围：全局看全部，仅当前组只看 groupId 匹配的（无组的在组视图里不出现）。 */
export function filterPending(items: PendingInteraction[], scope: 'global' | 'group', groupId: string): PendingInteraction[] {
  if (scope === 'global') return items;
  if (!groupId) return [];
  return items.filter((it) => it.groupId === groupId);
}

/** 监看面板：只保留快照里真实存在的 Agent，上限 MAX_PANELS（超出的不订阅）。 */
export function panelAgents(snapshot: HuddleSnapshot | null, panelIds: string[]): AgentNode[] {
  if (!snapshot) return [];
  const byId = new Map(snapshot.agents.map((a) => [a.agentId, a]));
  const out: AgentNode[] = [];
  for (const id of panelIds) {
    const a = byId.get(id);
    if (a && !out.some((x) => x.agentId === id)) out.push(a);
    if (out.length >= MAX_PANELS) break;
  }
  return out;
}

/**
 * 焦点（右栏当前 Agent）解析：定向等待/已缺失时只认目标组（缺失则空，绝不偷别组）；
 * 有选中组时只认本组成员或独立所选成员；无选择时沿用原默认（首组首成员→首个独立）。
 */
export function resolveFocusedAgentId(snapshot: HuddleSnapshot | null, selectedGroupId: string, focusedAgentId: string, pendingGroupId: string): string {
  if (!snapshot) return '';
  const firstMember = (g: WorkGroup | null | undefined): string =>
    g?.members.find((m) => !m.terminalState)?.agentId || g?.members[0]?.agentId || g?.memberAgentIds[0] || '';
  if (pendingGroupId) {
    const g = snapshot.groups.find((x) => x.groupId === pendingGroupId);
    return g ? firstMember(g) : '';
  }
  const selected = selectedGroupId ? snapshot.groups.find((g) => g.groupId === selectedGroupId) || null : null;
  if (focusedAgentId && snapshot.agents.some((a) => a.agentId === focusedAgentId)) {
    if (!selected) return focusedAgentId;
    if (selected.memberAgentIds.includes(focusedAgentId)) return focusedAgentId;
    // 终态成员不在活跃集里但仍是本组成员：点选查看其摘要时保留焦点，不被活跃解析弹回。
    if (selected.members.some((m) => m.agentId === focusedAgentId)) return focusedAgentId;
    const agent = snapshot.agents.find((a) => a.agentId === focusedAgentId)!;
    const inAnyGroup = snapshot.groups.some((g) => g.memberAgentIds.includes(focusedAgentId));
    if (!inAnyGroup && !agent.groupId) return focusedAgentId;
    return firstMember(selected);
  }
  if (selected) return firstMember(selected);
  return snapshot.groups[0]?.members[0]?.agentId || snapshot.groups[0]?.memberAgentIds[0] || snapshot.soloAgents[0]?.agentId || '';
}

export function resolveRightScope(snapshot: HuddleSnapshot, mountedSessionId: string, directedGroupId?: string): RightScope {
  const mounted = str(mountedSessionId).trim();
  const mountedAgent = mounted
    ? snapshot.agents.find((a) => a.sessionId === mounted || a.agentId === mounted) || null
    : null;
  // 定向目标优先：精确组存在才钉住（挂载会话是成员才保留本会话标记），
  // 不存在时返回空作用域由面板呈现定位中/已结束，不偷别的组。
  const directedId = str(directedGroupId).trim();
  if (directedId) {
    const directedGroup = snapshot.groups.find((g) => g.groupId === directedId) || null;
    if (!directedGroup) return { currentAgent: null, group: null, members: [], scope: 'none', directed: true };
    const inGroup = mountedAgent && directedGroup.memberAgentIds.includes(mountedAgent.agentId) ? mountedAgent : null;
    return { currentAgent: inGroup, group: directedGroup, members: directedGroup.members, scope: 'group', directed: true };
  }
  const currentAgent = mountedAgent;
  if (!currentAgent) return { currentAgent: null, group: null, members: [], scope: 'none' };
  const group = snapshot.groups.find((g) => g.groupId === currentAgent.groupId && Boolean(currentAgent.groupId))
    || snapshot.groups.find((g) => g.memberAgentIds.includes(currentAgent.agentId))
    || null;
  if (group && group.members.length) return { currentAgent, group, members: group.members, scope: 'group' };
  if (group) return { currentAgent, group, members: [], scope: 'group' };
  const members = snapshot.agents.filter((a) => a.workspace && a.workspace === currentAgent.workspace);
  const scoped = members.length > 1 ? members
    : currentAgent.projectName
      ? snapshot.agents.filter((a) => a.projectName && a.projectName === currentAgent.projectName)
      : members;
  return { currentAgent, group: null, members: scoped.length ? scoped : [currentAgent], scope: 'project' };
}

/** 聚合活跃写入租约：组级 + 成员级，按 leaseId（无则占用任务+路径）去重。 */
export function collectWriteLeases(snapshot: HuddleSnapshot): Array<{ lease: WriteLeaseSummary; groupId: string; holderLabel: string }> {
  const seen = new Set<string>();
  const out: Array<{ lease: WriteLeaseSummary; groupId: string; holderLabel: string }> = [];
  const push = (lease: WriteLeaseSummary, groupId: string, fallbackLabel: string) => {
    const key = lease.leaseId || `${lease.holderTaskId}|${lease.path}|${lease.scopeKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ lease, groupId, holderLabel: lease.holderLabel || fallbackLabel });
  };
  for (const g of snapshot.groups) {
    for (const lease of g.writeLeases || []) push(lease, g.groupId, lease.holderTaskId);
    for (const m of g.members) {
      if (m.terminalState) continue;
      for (const lease of m.writeLeases || []) push(lease, g.groupId, agentLabel(m));
    }
  }
  for (const a of snapshot.soloAgents) {
    for (const lease of a.writeLeases || []) push(lease, a.groupId || '', agentLabel(a));
  }
  return out;
}

/** 聚合租约冲突（waiting_lease 且可解析出占用路径的成员）。 */
export function collectLeaseConflicts(snapshot: HuddleSnapshot): Array<{ agent: AgentNode; conflict: LeaseConflictSummary }> {
  const seen = new Set<string>();
  const out: Array<{ agent: AgentNode; conflict: LeaseConflictSummary }> = [];
  for (const a of snapshot.agents) {
    if (a.terminalState || !a.leaseConflict?.path || seen.has(a.agentId)) continue;
    seen.add(a.agentId);
    out.push({ agent: a, conflict: a.leaseConflict });
  }
  return out;
}

/** 排队成员：waitingReason=queued / 有 queuePosition / status=queued（终态除外），按排队位升序。 */
export function collectQueuedAgents(snapshot: HuddleSnapshot): AgentNode[] {
  const seen = new Set<string>();
  const out: AgentNode[] = [];
  for (const a of snapshot.agents) {
    if (a.terminalState || seen.has(a.agentId)) continue;
    if (a.waitingReason === 'queued' || a.queuePosition !== undefined || a.status === 'queued') {
      seen.add(a.agentId);
      out.push(a);
    }
  }
  return out.sort((x, y) => {
    const px = x.queuePosition !== undefined ? x.queuePosition : Number.MAX_SAFE_INTEGER;
    const py = y.queuePosition !== undefined ? y.queuePosition : Number.MAX_SAFE_INTEGER;
    return px !== py ? px - py : x.agentId.localeCompare(y.agentId);
  });
}

/** 当前状态下可点介入动作：服务端显式 availableActions 优先（含空数组=无按钮）；缺字段时按状态推导（终态只可 retry）。 */
export function availableAgentActions(agent: AgentNode): AgentAction[] {
  if (agent.availableActions !== undefined) return agent.availableActions;
  if (agent.terminalState) return ['retry'];
  if (agent.status === 'error') return ['retry', 'cancel'];
  if (agent.status === 'running') return ['steer', 'pause', 'cancel'];
  if (agent.status === 'waiting_approval' || agent.status === 'waiting_lease' || agent.waitingReason) return ['steer', 'resume', 'cancel'];
  return ['resume', 'retry'];
}

/** 介入请求体：动作白名单校验；text 去空白后非空才带（steer 的必填由调用方先行校验并提示）。 */
export function buildAgentActionBody(action: string, text?: string): { action: AgentAction; text?: string } | null {
  if (!(AGENT_ACTIONS as string[]).includes(action)) return null;
  const body: { action: AgentAction; text?: string } = { action: action as AgentAction };
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed) body.text = trimmed.slice(0, MESSAGE_MAX);
  return body;
}

/** 执行一次介入并归一结果：501/未接通明确 unsupported=true，其它失败给真实报错，绝不假装成功。 */
export async function performAgentAction(agentId: string, action: string, text?: string): Promise<AgentActionOutcome> {
  const body = buildAgentActionBody(action, text);
  if (!body) return { ok: false, unsupported: false, message: '介入动作无效' };
  if (body.action === 'steer' && !body.text) return { ok: false, unsupported: false, message: '引导（steer）需要先填写说明' };
  try {
    await withTimeout(
      huddleApi('POST', 'agents/' + encodeURIComponent(agentId) + '/action', body), REQUEST_TIMEOUT_MS);
    return { ok: true, unsupported: false, message: `已执行${agentActionLabel(body.action)}` };
  } catch (e) {
    const raw = String((e as { message?: unknown })?.message || e || '');
    const unsupported = /501|agent_action_not_supported|尚未配置|not supported/i.test(raw);
    return {
      ok: false,
      unsupported,
      message: unsupported
        ? `宿主尚未接通介入动作（501）：${raw.slice(0, 200) || 'agent_action_not_supported'}`
        : errorText(e),
    };
  }
}

/**
 * 协作台状态流订阅（受控传输）：桌面走主进程转发的 huddle/stream（永不结束的
 * 流不进 chat:api），浏览器直连同源 SSE 流并解析 data: 快照。
 * 返回退订函数：面板关闭/隐藏时调用，立即断开上游。
 */
export function subscribeHuddleStream(handlers: {
  onSnapshot: (payload: unknown) => void;
  onStatus: (live: boolean) => void;
}): () => void {
  const bridge = (window as unknown as {
    dshChat?: {
      huddleStreamStart?: () => Promise<unknown>;
      huddleStreamStop?: () => Promise<unknown>;
      onHuddleStreamEvent?: (cb: (raw: unknown) => void) => () => void;
      onHuddleStreamEnd?: (cb: (info: unknown) => void) => () => void;
    };
  }).dshChat;
  if (bridge && typeof bridge.huddleStreamStart === 'function') {
    let stopped = false;
    const offEvent = bridge.onHuddleStreamEvent?.((raw) => {
      if (stopped) return;
      try { handlers.onSnapshot(typeof raw === 'string' ? JSON.parse(raw) : raw); } catch { /* 非 JSON 帧忽略 */ }
    });
    const offEnd = bridge.onHuddleStreamEnd?.(() => { if (!stopped) handlers.onStatus(false); });
    bridge.huddleStreamStart()
      .then(() => { if (!stopped) handlers.onStatus(true); })
      .catch(() => { if (!stopped) handlers.onStatus(false); });
    return () => {
      stopped = true;
      try { offEvent?.(); } catch { /* 已退订 */ }
      try { offEnd?.(); } catch { /* 已退订 */ }
      bridge.huddleStreamStop?.().catch(() => {});
    };
  }
  const controller = new AbortController();
  let stopped = false;
  void (async () => {
    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      try {
        const token = window.localStorage?.getItem('cmc.token') || '';
        if (token) headers.Authorization = 'Bearer ' + token;
      } catch { /* 无 token 时由服务端拒绝 */ }
      const response = await window.fetch('/api/console-management/huddle/stream', {
        headers, credentials: 'same-origin', signal: controller.signal,
      });
      const body = (response as { body?: { getReader?: () => unknown } }).body;
      if (!response.ok || !body || typeof body.getReader !== 'function') {
        throw new Error(`请求失败（${response.status}）`);
      }
      handlers.onStatus(true);
      const reader = body.getReader() as { read: () => Promise<{ done: boolean; value?: Uint8Array }> };
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at = buffer.indexOf('\n\n');
        while (at >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) {
              try { handlers.onSnapshot(JSON.parse(line.slice(5).trim())); } catch { /* 非 JSON 帧忽略 */ }
            }
          }
          at = buffer.indexOf('\n\n');
        }
        if (stopped) break;
      }
      if (!stopped) handlers.onStatus(false);
    } catch {
      if (!stopped) handlers.onStatus(false);
    }
  })();
  return () => { stopped = true; controller.abort(); };
}
