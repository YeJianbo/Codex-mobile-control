// @cmc/huddle 远程 MCP 委派任务：契约归一与显式打开（经 hostBus 切换助手、登记授权并打开会话）。
import { hostBus } from '../../../../host-bus';
import type { RemoteMcpTask } from './types';
import { bool, currentHarnessId, str, waitForHarness } from './shared';

export const REMOTE_MCP_PAGE = 20;
export const REMOTE_OPEN_TIMEOUT_MS = 6000;
export const HARNESS_SWITCH_TIMEOUT_MS = 10000;

/** 远程 MCP 任务页归一：无 taskId 的条目丢弃；sessionId 缺失保留空串（只展示进度）。 */
export function normalizeRemoteMcpTasks(payload: unknown): { tasks: RemoteMcpTask[]; hasMore: boolean; nextCursor: string | null } {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const list = Array.isArray(p.tasks) ? p.tasks : [];
  const tasks: RemoteMcpTask[] = [];
  for (const raw of list) {
    const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const taskId = str(t.taskId);
    if (!taskId) continue;
    const rawUpdated = t.updatedAt;
    tasks.push({
      taskId,
      sessionId: str(t.sessionId) || str(t.childId),
      harness: str(t.harness),
      model: str(t.model),
      effort: str(t.effort),
      title: str(t.title),
      status: str(t.status) || 'unknown',
      updatedAt: typeof rawUpdated === 'number' && Number.isFinite(rawUpdated) ? new Date(rawUpdated).toISOString() : str(rawUpdated),
    });
  }
  const nextCursor = str(p.nextCursor) || str(p.next_cursor) || str(p.cursor) || null;
  return { tasks, hasMore: bool(p.hasMore), nextCursor: nextCursor && nextCursor !== 'null' ? nextCursor : null };
}

/**
 * 向网关适配器登记一次显式打开（cmc:remote-mcp-open）：适配器只对被选中的
 * 这一个 sessionId 做一次行解析，父行仍不可解析（虚拟父标识）时才授予
 * 同 Harness 可见性并回 ack；真实父行/跨 Harness 一律旧规则拒绝。ack
 * 超时不阻断后续 open-session 尝试（行可能已随页面读入）。
 */
export async function requestRemoteMcpOpenGrant(sessionId: string, harness: string): Promise<boolean> {
  const ack = await hostBus().requestWithAck('cmc:remote-mcp-open', { sessionId, harness }, REMOTE_OPEN_TIMEOUT_MS);
  return !!ack && ack.ok === true;
}

/**
 * 打开一个远程 MCP 任务的真实子会话（用户明确点击后）：先切到任务所属
 * 助手（cmc:harness-change，等 cmc:harness 落定），再向适配器登记显式
 * 打开授权，最后走既有 cmc:open-session 桥（裸 sessionId + harness），
 * 等补丁的 cmc:open-session-ack 确认主视图真的切过去；第一次未确认时
 * 重登记授权重试一次（切换落定可能晚于第一次打开）。永不抛。
 */
export async function openRemoteMcpSession(task: { sessionId: string; harness: string }): Promise<{ ok: boolean; error?: string }> {
  const sessionId = str(task.sessionId);
  const harness = str(task.harness);
  if (!sessionId) return { ok: false, error: '该任务尚无会话编号' };
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return { ok: false, error: '该会话编号无法打开' };
  if (harness && currentHarnessId() !== harness) {
    try { hostBus().emit('cmc:harness-change', { harness }); }
    catch { return { ok: false, error: '无法切换助手，会话未打开' }; }
    const switched = await waitForHarness(harness, HARNESS_SWITCH_TIMEOUT_MS);
    if (!switched) return { ok: false, error: harness ? `切换到 ${harness} 失败，会话未打开` : '切换助手失败，会话未打开' };
  }
  let lastError = 'navigation-not-confirmed';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await requestRemoteMcpOpenGrant(sessionId, harness).catch(() => false);
    const ack = await hostBus().requestWithAck('cmc:open-session', {
      sessionId, harness, remoteMcp: true,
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
