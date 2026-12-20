// @cmc/huddle 对话命令解析、composer 裁决源、命令回执存储与群消息已读游标。
import type {
  AgentNode,
  ComposerCard,
  GroupEvent,
  HuddleSnapshot,
  InputTriggerSourceLike,
  ParsedCommand,
  RightSeenCursor,
} from './types';
import {
  errorText,
  huddleApi,
  MESSAGE_MAX,
  newRequestId,
  REQUEST_TIMEOUT_MS,
  str,
  withTimeout,
} from './shared';
import { openHuddlePanel } from './host-nav';
import { normalizeSnapshot } from './snapshot';

export const RIGHT_SEEN_KEY_PREFIX = 'cmc-huddle-right-seen:';
export const EVENTS_POLL_MS = 8000;

/**
 * 群消息已读游标（本机 localStorage，按组存最后事件）：服务端无已读字段，
 * 不冒充服务端状态；面板打开期间以打开时的游标计未读，关闭/切组时才推进。
 */
export function readRightSeenCursor(groupId: string): RightSeenCursor | null {
  if (!groupId) return null;
  try {
    const raw = window.localStorage?.getItem(RIGHT_SEEN_KEY_PREFIX + groupId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const id = str(parsed.id);
    const createdAt = str(parsed.createdAt);
    return id && createdAt ? { id, createdAt } : null;
  } catch { return null; }
}

export function writeRightSeenCursor(groupId: string, cursor: RightSeenCursor | null): void {
  if (!groupId || !cursor) return;
  try { window.localStorage?.setItem(RIGHT_SEEN_KEY_PREFIX + groupId, JSON.stringify(cursor)); } catch { /* 无存储时未读不保留 */ }
}

export function latestEventCursor(events: GroupEvent[]): RightSeenCursor | null {
  let best: GroupEvent | null = null;
  for (const e of events) {
    if (!best || e.createdAt > best.createdAt || (e.createdAt === best.createdAt && e.id > best.id)) best = e;
  }
  return best ? { id: best.id, createdAt: best.createdAt } : null;
}

/** 未读 = 游标之后、非当前 Agent 发出、且发给当前 Agent 或广播（toAgentId 为空）的消息。 */
export function countUnreadRightEvents(events: GroupEvent[], cursor: RightSeenCursor | null, currentAgentId: string): number {
  if (!cursor || !currentAgentId) return 0;
  let count = 0;
  for (const e of events) {
    const after = e.createdAt !== cursor.createdAt ? e.createdAt > cursor.createdAt : e.id > cursor.id;
    if (!after) continue;
    if (e.fromAgentId && e.fromAgentId === currentAgentId) continue;
    if (e.toAgentId && e.toAgentId !== currentAgentId) continue;
    count += 1;
  }
  return count;
}

/**
 * 解析 /huddle 的直接目标：只接受当前快照中唯一的无组主会话。
 * 精确编号优先；同名多个目标拒绝，组分外/组内目标不走无组直聊。
 */
export function resolveDirectTarget(snapshot: HuddleSnapshot, rawTarget: string): AgentNode {
  const token = rawTarget.trim();
  if (!token) throw new Error('目标不能为空');
  const solo = snapshot.soloAgents.filter((agent) => !agent.terminalState);
  const byId = solo.filter((agent) => agent.agentId === token || (agent.sessionId && agent.sessionId === token));
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) throw new Error('目标编号不唯一，请使用会话编号');
  const lower = token.toLowerCase();
  const byName = solo.filter((agent) => (agent.name || '').trim().toLowerCase() === lower);
  const soloIds = new Set(solo.flatMap((agent) => [agent.agentId, agent.sessionId].filter(Boolean) as string[]));
  const groupedNodes = [...snapshot.groups.flatMap((group) => group.members), ...snapshot.agents]
    .filter((agent) => !agent.terminalState && !soloIds.has(agent.agentId) && !(agent.sessionId && soloIds.has(agent.sessionId)));
  if (byName.length === 1 && !groupedNodes.some((agent) => (agent.name || '').trim().toLowerCase() === lower)) return byName[0];
  if (byName.length > 0) throw new Error('目标名称不唯一，请使用 Agent 编号');
  const grouped = groupedNodes.some((agent) => agent.agentId === token
    || (agent.sessionId && agent.sessionId === token)
    || (agent.name || '').trim().toLowerCase() === lower);
  if (grouped) throw new Error('目标属于协作组，请在组内使用 /huddle');
  throw new Error(`未找到无组主会话：${token}`);
}

/** 联调输入解析：/huddle @目标 消息、/delegate harness/model 任务、普通文本=发给所选目标。 */
export function parseCommand(raw: string): ParsedCommand {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('/huddle')) {
    const m = text.match(/^\/huddle\s+@(\S+)\s+([\s\S]+)$/);
    if (!m) return { kind: 'invalid', reason: '用法：/huddle @目标 消息' };
    const body = m[2].trim();
    if (!body) return { kind: 'invalid', reason: '/huddle 的消息不能为空' };
    return { kind: 'huddle', toAgentId: m[1], text: body.slice(0, MESSAGE_MAX) };
  }
  if (text.startsWith('/delegate')) {
    const m = text.match(/^\/delegate\s+(\S+)\s+([\s\S]+)$/);
    if (!m) return { kind: 'invalid', reason: '用法：/delegate harness/model 任务' };
    if (!m[1].includes('/')) return { kind: 'invalid', reason: 'delegate 目标请写成 harness/model' };
    const body = m[2].trim();
    if (!body) return { kind: 'invalid', reason: '/delegate 的任务不能为空' };
    return { kind: 'delegate', model: m[1], text: body };
  }
  if (text.startsWith('/')) return { kind: 'invalid', reason: '未知命令，仅支持 /huddle 与 /delegate' };
  return { kind: 'message', text: text.slice(0, MESSAGE_MAX) };
}

/**
 * 单聊 composer 精准识别：仅完整 /huddle @目标 文本 与 /delegate harness/model 任务
 * 算命令；普通消息、其他 slash、残缺命令一律返回 null 走原提交路径（零回归）。
 */
export function parseComposerCommand(line: string): ParsedCommand {
  const text = line.trim();
  if (text.startsWith('/huddle')) {
    const m = text.match(/^\/huddle\s+@(\S+)\s+([\s\S]+)$/);
    if (!m || !m[2].trim()) return null;
    return { kind: 'huddle', toAgentId: m[1], text: m[2].trim().slice(0, MESSAGE_MAX) };
  }
  if (text.startsWith('/delegate')) {
    const m = text.match(/^\/delegate\s+(\S+)\s+([\s\S]+)$/);
    if (!m || !m[1].includes('/') || !m[2].trim()) return null;
    return { kind: 'delegate', model: m[1], text: m[2].trim() };
  }
  return null;
}

/** 服务端问答结构：Record<questionId, { answers: [string] }>（与网关 respondSchema 一致）。 */
export function wrapAnswers(answers: Record<string, string>): Record<string, { answers: string[] }> {
  const out: Record<string, { answers: string[] }> = {};
  for (const [key, value] of Object.entries(answers)) out[key] = { answers: [value] };
  return out;
}

/** 发送回执文本：只说排队/发送状态，不把内部消息或任务编号直接展示给用户。 */
export function receiptText(payload: unknown): string {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const message = (p.message && typeof p.message === 'object' ? p.message : {}) as Record<string, unknown>;
  const state = str(message.state) || str(p.state);
  return state ? '已排队（' + state + '）' : '已发送';
}

// 命令回执的模块级存储：matchEnter 接管后写入，HuddleConsole 订阅并在右栏内正常文流渲染（无悬浮浮层）。
export const composerCardStore: ComposerCard[] = [];

export function pushComposerCard(card: Omit<ComposerCard, 'id'>): ComposerCard {
  const full: ComposerCard = { ...card, id: newRequestId('cmc-huddle-composer-card') };
  composerCardStore.unshift(full);
  if (composerCardStore.length > 10) composerCardStore.length = 10;
  try { window.dispatchEvent(new CustomEvent('cmc-huddle:card')); } catch { /* 无 DOM 环境忽略 */ }
  // 收到命令即主动打开原生右侧页签：右栏挂载时从存储读到回执，已挂载时订阅同一事件刷新。
  openHuddlePanel();
  return full;
}

export function dismissComposerCard(id: string): void {
  const at = composerCardStore.findIndex((c) => c.id === id);
  if (at >= 0) composerCardStore.splice(at, 1);
  try { window.dispatchEvent(new CustomEvent('cmc-huddle:card')); } catch { /* 无 DOM 环境忽略 */ }
}

/** 执行一条已在 composer 裁决点确认完整的命令，回执成卡；永不抛（失败进卡片）。 */
export async function executeSlashCommand(
  sessionId: string,
  parsed: { kind: 'huddle'; toAgentId: string; text: string } | { kind: 'delegate'; model: string; text: string },
): Promise<ComposerCard> {
  const title = (parsed.kind === 'huddle' ? `/huddle @${parsed.toAgentId}` : `/delegate ${parsed.model}`);
  try {
    if (parsed.kind === 'delegate') {
      if (!sessionId) throw new Error('当前会话缺少编号，无法 delegate');
      const payload = await withTimeout(huddleApi('POST', '/api/cross-harness/tasks', {
        parentId: sessionId, model: parsed.model, text: parsed.text,
        clientRequestId: newRequestId('cmc-huddle-delegate'),
      }), REQUEST_TIMEOUT_MS);
      return pushComposerCard({ sessionId, kind: 'delegate', title, body: receiptText(payload), status: 'ok' });
    }
    const snap = normalizeSnapshot(await withTimeout(huddleApi('GET', 'state'), REQUEST_TIMEOUT_MS));
    const sender = snap.agents.find((a) => a.agentId === sessionId || a.sessionId === sessionId) || null;
    const group = sender
      ? snap.groups.find((g) => g.groupId === sender.groupId || g.memberAgentIds.includes(sender.agentId)) || null
      : null;
    if (group && group.memberAgentIds.includes(parsed.toAgentId)) {
      const payload = await withTimeout(huddleApi('POST', 'groups/' + encodeURIComponent(group.groupId) + '/message', {
        toAgentId: parsed.toAgentId, text: parsed.text, requestId: newRequestId('cmc-huddle-msg'),
      }), REQUEST_TIMEOUT_MS);
      return pushComposerCard({ sessionId, kind: 'huddle', title, body: receiptText(payload), status: 'ok' });
    }
    let target;
    try {
      target = resolveDirectTarget(snap, parsed.toAgentId);
    } catch (error) {
      const message = String((error as { message?: unknown })?.message || error || '');
      if (!group && /属于协作组/.test(message)) {
        throw new Error('当前会话不在任何协作组中，请先在协作台把它加入组（solo 消息不能经 /huddle 发出）');
      }
      if (group && /属于协作组|未找到无组主会话/.test(message)) {
        throw new Error(`目标 ${parsed.toAgentId} 不在当前组「${group.title}」内`);
      }
      throw error;
    }
    const payload = await withTimeout(huddleApi('POST', '/api/console-management/huddle/direct-message', {
      toAgentId: target.agentId, text: parsed.text, requestId: newRequestId('cmc-huddle-msg'),
    }), REQUEST_TIMEOUT_MS);
    return pushComposerCard({ sessionId, kind: 'huddle', title, body: receiptText(payload), status: 'ok' });
  } catch (e) {
    return pushComposerCard({ sessionId, kind: parsed.kind, title, body: errorText(e), status: 'error' });
  }
}

/**
 * 单聊 composer 裁决源：仅完整 /huddle、/delegate 命令返回 "handled"（不发模型），
 * 其余一切（普通消息、其他 slash、残缺命令、带附件）返回 undefined 走原路径。
 */
export function huddleSlashSource(): InputTriggerSourceLike {
  return {
    trigger: '/',
    name: 'huddle',
    candidates: async () => [],
    onPick: () => {},
    matchSpace: () => undefined,
    matchClaim: async () => undefined,
    warm: () => {},
    matchEnter: async (session, line, signal, envelope) => {
      try {
        if (envelope && typeof envelope.attachments === 'number' && envelope.attachments > 0) return undefined;
        if (signal && signal.aborted) return undefined;
        const parsed = parseComposerCommand(line);
        if (!parsed || (parsed.kind !== 'huddle' && parsed.kind !== 'delegate')) return undefined;
        await executeSlashCommand(str(session?.sessionId), parsed);
        return 'handled';
      } catch {
        // 裁决点不抛：执行失败已进回执卡片；命令不回落给模型。
        return 'handled';
      }
    },
  };
}
