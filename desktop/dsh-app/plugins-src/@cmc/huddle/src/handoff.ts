// @cmc/huddle 跨 Harness 接续：目录/源会话归一、只读预览、幂等提交与子会话跳转。
import { hostBus } from '../../../../host-bus';
import type {
  AgentNode,
  HandoffPreviewData,
  HandoffReceipt,
  HandoffTargetOption,
  HuddleSnapshot,
  SourceThreadOption,
} from './types';
import {
  currentHarnessId,
  displayModelName,
  errorText,
  huddleApi,
  num,
  REQUEST_TIMEOUT_MS,
  str,
  waitForHarness,
  withTimeout,
} from './shared';
import { agentLabel, isRealSession } from './agent-view-model';
import { HARNESS_SWITCH_TIMEOUT_MS, REMOTE_OPEN_TIMEOUT_MS } from './remote-mcp';

const SOURCE_ENDED_STATUSES = new Set(['idle', 'completed', 'settled', 'done']);

/**
 * 目标目录归一：优先读 /api/models?agents=all&partial=1 的既有字段
 * （model/displayName/harness/available/defaultReasoningEffort）。
 * 目标不依赖源 Harness、也不要求目标已有活跃 Agent；同型号的活动 Agent 只作标注保留。
 */
export function normalizeModelCatalog(payload: unknown, snapshot: HuddleSnapshot | null): HandoffTargetOption[] {
  const list = Array.isArray((payload as { models?: unknown })?.models) ? (payload as { models: unknown[] }).models : [];
  const byModel = new Map<string, HandoffTargetOption>();
  for (const raw of list) {
    const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const model = str(e.model);
    const dispatch = (e.dispatch && typeof e.dispatch === 'object' ? e.dispatch : {}) as Record<string, unknown>;
    if (!model || e.available === false || dispatch.available === false || byModel.has(model)) continue;
    const harness = str(e.harness) || model.split('::')[0] || model.split('/')[0];
    const active = snapshot?.agents.find((a) => a.model && (a.model === model || a.model.endsWith('::' + model) || model.endsWith('::' + a.model)));
    byModel.set(model, {
      model,
      harness,
      label: displayModelName(str(e.displayName) || str(e.shortName) || model),
      effort: str(e.defaultReasoningEffort) || undefined,
      activeLabel: active ? agentLabel(active) : '',
    });
  }
  return [...byModel.values()];
}

/** 专用接续请求体（POST /api/cross-harness/handoff-continue）；previewHash 把提交绑定到预览的精确选取。 */
export function buildHandoffBody(sourceThreadId: string, target: HandoffTargetOption, continuationText: string, requestId: string, previewHash?: string, budgetBytes?: number) {
  const body: Record<string, unknown> = { sourceThreadId, targetModel: target.model, requestId };
  const text = continuationText.trim();
  if (text) body.continuationText = text;
  if (target.effort) body.effort = target.effort;
  if (previewHash) body.previewHash = previewHash;
  if (Number.isFinite(budgetBytes) && budgetBytes && budgetBytes > 0) body.budgetBytes = budgetBytes;
  return body;
}

/**
 * 源会话归一（GET /api/threads 既有只读列表）：只留可控（非子会话）、有项目、已结束的近期会话；
 * extra 为选中且空闲的 Agent（带入），其会话不在列表时补进来。
 */
export function normalizeSourceThreads(payload: unknown, extra?: SourceThreadOption | null): SourceThreadOption[] {
  const list = Array.isArray((payload as { threads?: unknown })?.threads) ? (payload as { threads: unknown[] }).threads : [];
  const byId = new Map<string, SourceThreadOption>();
  for (const raw of list) {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = str(r.id);
    if (!id || r.subagent || r.readOnly === true || str(r.source) === 'cloudCodex' || byId.has(id)) continue;
    const projectPath = str(r.projectPath) || str(r.cwd);
    if (!projectPath) continue;
    const status = str(r.status);
    if (status === 'running') continue;
    if (status && !SOURCE_ENDED_STATUSES.has(status)) continue;
    byId.set(id, {
      id,
      title: str(r.title) || str(r.name) || id,
      harness: str(r.harness) || str(r.agent),
      projectPath,
      projectName: projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) || '',
      status,
      updatedAt: str(r.updatedAt),
    });
  }
  const out = [...byId.values()];
  if (extra && extra.id && !byId.has(extra.id)) out.unshift(extra);
  return out;
}

/** 选中空闲 Agent 带入源列表：仅真实会话且非运行/等待状态时成立。 */
export function sourceOptionFromAgent(agent: AgentNode | null | undefined): SourceThreadOption | null {
  if (!agent || !isRealSession(agent)) return null;
  if (agent.status !== 'idle') return null;
  return {
    id: agent.sessionId,
    title: agentLabel(agent),
    harness: agent.harness,
    projectPath: agent.workspace,
    projectName: agent.projectName,
    status: agent.status,
    updatedAt: agent.updatedAt,
  };
}

/** 目标目录去掉与源相同 Harness（服务端同样拒绝同 Harness）；源 Harness 未知时不误过滤。 */
export function filterHandoffTargets(options: HandoffTargetOption[], sourceHarness: string): HandoffTargetOption[] {
  if (!sourceHarness) return options;
  return options.filter((t) => t.harness !== sourceHarness);
}

export function parseHandoffPreview(payload: unknown): HandoffPreviewData | null {
  const p = (payload && typeof payload === 'object' ? (payload as { preview?: unknown }).preview : null) as Record<string, unknown> | null;
  if (!p || typeof p !== 'object' || typeof p.context !== 'string') return null;
  return {
    context: p.context,
    selectedItemIds: Array.isArray(p.selectedItemIds) ? p.selectedItemIds.filter((v): v is string => typeof v === 'string') : [],
    omittedItemIds: Array.isArray(p.omittedItemIds) ? p.omittedItemIds.filter((v): v is string => typeof v === 'string') : [],
    omittedCount: num(p.omittedCount),
    itemCount: num(p.itemCount),
    budgetBytes: num(p.budgetBytes),
    coveredFrom: str(p.coveredFrom),
    coveredTo: str(p.coveredTo),
    previewHash: str(p.previewHash),
    sourceThreadId: str(p.sourceThreadId),
    sourceHarness: str(p.sourceHarness),
    targetModel: str(p.targetModel),
  };
}

/** 读取服务端实际将交接的预览文本（只读、无派发）。 */
export async function fetchHandoffPreview(sourceThreadId: string, targetModel: string): Promise<HandoffPreviewData> {
  const payload = await withTimeout(
    huddleApi('POST', '/api/cross-harness/handoff-preview', { sourceThreadId, targetModel }), REQUEST_TIMEOUT_MS);
  const preview = parseHandoffPreview(payload);
  if (!preview) throw new Error('服务端未返回接续预览');
  return preview;
}

/**
 * 打开接续目标子会话（必须真实成功）：receipt.child 是源会话的真实子会话，
 * 先把作用域切到来源 Harness 并等 cmc:harness 落定，再带 parentSessionId
 * 走既有 cmc:open-session 桥并等 cmc:open-session-ack 确认主视图已切过去。
 * 失败返回真实错误，调用方留在面板报告，不静默假装成功。
 */
export async function openHandoffChildSession(receipt: { childId: string; sourceThreadId: string; sourceHarness: string }): Promise<{ ok: boolean; error?: string }> {
  const childId = str(receipt.childId);
  const sourceThreadId = str(receipt.sourceThreadId);
  const harness = str(receipt.sourceHarness);
  if (!childId) return { ok: false, error: '回执尚无目标会话编号' };
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(childId)) return { ok: false, error: '目标会话编号无法打开' };
  if (!sourceThreadId) return { ok: false, error: '回执缺少来源会话编号' };
  if (harness && currentHarnessId() !== harness) {
    try { hostBus().emit('cmc:harness-change', { harness }); }
    catch { return { ok: false, error: '无法切换助手，会话未打开' }; }
    const switched = await waitForHarness(harness, HARNESS_SWITCH_TIMEOUT_MS);
    if (!switched) return { ok: false, error: `切换到 ${harness} 失败，会话未打开` };
  }
  let lastError = 'navigation-not-confirmed';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ack = await hostBus().requestWithAck('cmc:open-session', {
      sessionId: childId, parentSessionId: sourceThreadId, harness,
    }, REMOTE_OPEN_TIMEOUT_MS);
    if (ack && ack.ok === true) return { ok: true };
    lastError = str(ack?.error) || lastError;
    if (attempt === 0 && harness && currentHarnessId() !== harness) {
      const switched = await waitForHarness(harness, 3000);
      if (!switched) break;
    }
  }
  return { ok: false, error: lastError };
}

export function parseHandoffReceipt(payload: unknown): HandoffReceipt | null {
  const h = (payload && typeof payload === 'object' ? (payload as { handoff?: unknown }).handoff : null) as Record<string, unknown> | null;
  if (!h || typeof h !== 'object') return null;
  return {
    requestId: str(h.requestId),
    state: str(h.state) || 'unknown',
    sourceThreadId: str(h.sourceThreadId),
    sourceHarness: str(h.sourceHarness),
    targetModel: str(h.targetModel),
    taskId: str(h.taskId),
    childId: str(h.childId),
    selectedCount: Array.isArray(h.selectedItemIds) ? h.selectedItemIds.length : 0,
    omittedCount: num(h.omittedCount),
    coveredFrom: str(h.coveredFrom),
    coveredTo: str(h.coveredTo),
    budgetBytes: num(h.budgetBytes),
    error: str(h.error),
  };
}

/** 回执状态如实映射：排队/启动 ≠ 已发送完成，unknown 单独标注且不自动重试。 */
export function handoffStateLabel(state: string): { label: string; terminal: boolean } {
  switch (state) {
    case 'pending': return { label: '待派发（仅受理记录）', terminal: false };
    case 'queued': return { label: '已排队（目标任务已建，未必开始）', terminal: false };
    case 'starting': return { label: '启动中', terminal: false };
    case 'running': return { label: '目标运行中', terminal: false };
    case 'completed': return { label: '目标任务已完成', terminal: true };
    case 'failed': return { label: '目标任务失败', terminal: true };
    case 'interrupted': return { label: '目标任务中断', terminal: true };
    case 'uncertain': return { label: '结果未知（勿换请求号重发，用查询核对）', terminal: true };
    default: return { label: state ? `未知状态（${state}）` : '未知状态', terminal: false };
  }
}

export async function submitHandoffContinue(body: Record<string, unknown>): Promise<HandoffReceipt> {
  const payload = await withTimeout(huddleApi('POST', '/api/cross-harness/handoff-continue', body), REQUEST_TIMEOUT_MS);
  const receipt = parseHandoffReceipt(payload);
  if (!receipt) throw new Error('服务端未返回接续回执');
  return receipt;
}

/** 提交失败分类：409 预览过期可同键重新预览；其余（超时/断线）结果未知，必须先查询核对。 */
export function classifyHandoffSubmitError(message: string): 'conflict' | 'unknown' {
  return /409|预览|过期|已变化|重新预览|preview/i.test(message) ? 'conflict' : 'unknown';
}

/** 已提交请求号（回执未到时靠它查询/同键重试）：record 与 submittedId 任一存在即可查。 */
export function canQueryHandoff(record: HandoffReceipt | null, submittedRequestId: string): boolean {
  return Boolean(record?.requestId || submittedRequestId);
}

/** 预览响应过期判定：令牌或源/目标已变更时丢弃迟到响应，防串到新选择上。 */
export function isStaleHandoffPreview(
  captured: { token: number; sourceId: string; targetModel: string },
  currentToken: number,
  currentSourceId: string,
  currentTargetModel: string,
): boolean {
  return captured.token !== currentToken || captured.sourceId !== currentSourceId || captured.targetModel !== currentTargetModel;
}

export async function attemptHandoffSubmit(body: Record<string, unknown>): Promise<
  { kind: 'recorded'; receipt: HandoffReceipt } | { kind: 'conflict' | 'unknown'; error: string }
> {
  try {
    return { kind: 'recorded', receipt: await submitHandoffContinue(body) };
  } catch (e) {
    const raw = String((e as { message?: unknown })?.message || e);
    return { kind: classifyHandoffSubmitError(raw), error: errorText(e) };
  }
}

export async function attemptHandoffQuery(requestId: string): Promise<
  { kind: 'recorded'; receipt: HandoffReceipt } | { kind: 'missing' | 'unknown'; error: string }
> {
  try {
    return { kind: 'recorded', receipt: await fetchHandoffReceipt(requestId) };
  } catch (e) {
    const raw = String((e as { message?: unknown })?.message || e);
    return { kind: /不存在|404|not found/i.test(raw) ? 'missing' : 'unknown', error: errorText(e) };
  }
}

export async function fetchHandoffReceipt(requestId: string): Promise<HandoffReceipt> {
  const payload = await withTimeout(huddleApi('GET', '/api/cross-harness/handoffs/' + encodeURIComponent(requestId)), REQUEST_TIMEOUT_MS);
  const receipt = parseHandoffReceipt(payload);
  if (!receipt) throw new Error('服务端未返回接续状态');
  return receipt;
}
