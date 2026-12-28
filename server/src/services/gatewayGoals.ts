import { randomUUID } from 'node:crypto';
import type { GatewayEvent } from '../types.js';
import type { CodexGoal } from './codexGoals.js';
import { rustSidebarWrite } from './rustRead.js';
import { gatewayPolicy } from './gatewayPolicy.js';

export type GatewayGoalStatus = 'active' | 'paused' | 'blocked' | 'complete';

export type GatewayGoalRecord = {
  threadId: string;
  goalId: string;
  objective: string;
  status: GatewayGoalStatus;
  maxRounds: number;
  roundsUsed: number;
  lastRequestId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
};

export const DEFAULT_GATEWAY_GOAL_MAX_ROUNDS = 20;
export const DEFAULT_GATEWAY_GOAL_DURATION_MS = 4 * 60 * 60 * 1000;

/** 网关托管上层 Goal 的 CLI harness；codex/zcode/deepseek 桌面端保留原生通道。 */
export function usesGatewayGoal(agent: string): boolean {
  return ['antigravity', 'claude', 'pi', 'opencode', 'grok'].includes(agent);
}

/** 转为与 CodexGoal / Android toNativeGoal() 完全兼容的投影。 */
export function toPublicGoal(goal: GatewayGoalRecord, nowMs = Date.now()): CodexGoal {
  const elapsedSec = Math.max(0, Math.floor((Math.min(nowMs, goal.expiresAtMs) - goal.createdAtMs) / 1000));
  return {
    objective: goal.objective,
    status: goal.status,
    tokensUsed: 0,
    tokenBudget: null,
    timeUsedSeconds: elapsedSec,
    goalId: goal.goalId,
    createdAtMs: goal.createdAtMs,
    updatedAtMs: goal.updatedAtMs,
  };
}

/** 检查最新已完成回合的最后一段助手回复是否含显式结束/阻塞标记。 */
export function detectGoalMarker(events: GatewayEvent[]): 'done' | 'blocked' | undefined {
  let latestCompletedIndex = -1;
  let latestCompletedTurnId: string | undefined;
  let latestAt = -1;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type !== 'turn.completed') continue;
    const at = Date.parse(ev.createdAt || '') || 0;
    if (at >= latestAt) {
      latestAt = at;
      latestCompletedIndex = i;
      latestCompletedTurnId = typeof ev.turnId === 'string' && ev.turnId ? ev.turnId : undefined;
    }
  }
  const terminal = events[latestCompletedIndex];
  if (terminal?.type !== 'turn.completed' || terminal.status !== 'completed') return undefined;
  const parts: string[] = [];
  let itemId: string | undefined;
  for (let i = latestCompletedIndex - 1; i >= 0; i--) {
    const ev = events[i]!;
    if ('threadId' in ev && ev.threadId !== terminal.threadId) continue;
    if (ev.type === 'user.message' || ev.type === 'turn.started' || ev.type === 'turn.completed') break;
    if (latestCompletedTurnId && 'turnId' in ev && typeof ev.turnId === 'string' && ev.turnId && ev.turnId !== latestCompletedTurnId) {
      continue;
    }
    if (ev.type === 'message.delta' && ev.phase !== 'commentary') {
      if (itemId && ev.itemId && itemId !== ev.itemId) break;
      itemId ??= ev.itemId;
      parts.push(ev.text);
      if (ev.textComplete || ev.textSnapshot) break;
    }
  }
  const text = parts.reverse().join('');
  if (!text) return undefined;
  if (/(?:^|\n)\s*\[GOAL_DONE\]\s*(?:$|\n)/i.test(text) || /\[GOAL_DONE\]\s*$/i.test(text.trim())) return 'done';
  if (/(?:^|\n)\s*\[GOAL_BLOCKED\]\s*(?:$|\n)/i.test(text) || /\[GOAL_BLOCKED\]\s*$/i.test(text.trim())) return 'blocked';
  return undefined;
}

export function nextGoalAction(goal: GatewayGoalRecord, events: GatewayEvent[], now = Date.now()) {
  const marker = detectGoalMarker(events);
  return (['continue', 'done', 'blocked', 'pause'] as const)[gatewayPolicy.goal_next(
    marker === 'done' ? 1 : marker === 'blocked' ? 2 : 0, goal.roundsUsed, goal.maxRounds, now, goal.expiresAtMs,
  )];
}

/** 构造发往模型的定向续跑提示（带目标、轮次和结束标记约定）。 */
export function buildGoalContinuePrompt(goal: GatewayGoalRecord): string {
  const nextRound = goal.roundsUsed + 1;
  return [
    `[托管目标续跑 · 第 ${nextRound}/${goal.maxRounds} 轮]`,
    `目标：${goal.objective}`,
    '请基于已完成进展继续推进未完成部分，避免重复已完成工作。',
    '如果目标已全部达成并验证，在回复末尾单独写一行 `[GOAL_DONE]`；如果确实卡在无法自行解决的阻塞（缺凭证/权限/外部输入），在回复末尾单独写一行 `[GOAL_BLOCKED]` 并说明原因；尚未完成则正常汇报本轮结果。',
  ].join('\n');
}

export class GatewayGoalsService {
  private readonly goals = new Map<string, GatewayGoalRecord>();
  private rev = 0;

  constructor(private readonly dbFile: () => string) {}

  revision(): number {
    return this.rev;
  }

  private bump(): void {
    this.rev++;
  }

  async load(): Promise<void> {
    const result = await rustSidebarWrite({ file: this.dbFile(), action: 'loadGatewayGoals' }).catch(() => null);
    if (!result || result.status !== 'ok' || !Array.isArray(result.results)) return;
    this.goals.clear();
    for (const raw of result.results as Record<string, unknown>[]) {
      const threadId = typeof raw.threadId === 'string' ? raw.threadId : '';
      const goalId = typeof raw.goalId === 'string' ? raw.goalId : '';
      const objective = typeof raw.objective === 'string' ? raw.objective : '';
      const status = raw.status;
      if (!threadId || !goalId || !objective || !['active', 'paused', 'blocked', 'complete'].includes(String(status))) {
        continue;
      }
      this.goals.set(threadId, {
        threadId,
        goalId,
        objective,
        status: status as GatewayGoalStatus,
        maxRounds: Math.max(1, Math.min(200, Math.trunc(Number(raw.maxRounds) || DEFAULT_GATEWAY_GOAL_MAX_ROUNDS))),
        roundsUsed: Math.max(0, Math.trunc(Number(raw.roundsUsed) || 0)),
        lastRequestId: typeof raw.lastRequestId === 'string' && raw.lastRequestId ? raw.lastRequestId : null,
        createdAtMs: Number(raw.createdAtMs) || Date.now(),
        updatedAtMs: Number(raw.updatedAtMs) || Date.now(),
        expiresAtMs: Number(raw.expiresAtMs) || Date.now() + DEFAULT_GATEWAY_GOAL_DURATION_MS,
      });
    }
    this.bump();
  }

  get(threadId: string): GatewayGoalRecord | undefined {
    return this.goals.get(threadId);
  }

  activeThreadIds(): string[] {
    const out: string[] = [];
    for (const [id, goal] of this.goals) {
      if (goal.status === 'active') out.push(id);
    }
    return out;
  }

  activePublicGoals(nowMs = Date.now()): Map<string, CodexGoal> {
    const out = new Map<string, CodexGoal>();
    for (const [id, goal] of this.goals) {
      if (goal.status !== 'complete') out.set(id, toPublicGoal(goal, nowMs));
    }
    return out;
  }

  private async persist(record: GatewayGoalRecord): Promise<void> {
    const res = await rustSidebarWrite({ file: this.dbFile(), action: 'setGatewayGoal', ...record });
    if (!res || res.status !== 'ok') {
      throw Object.assign(new Error('目标写入未确认，请检查 cmc-write 和 state.sqlite'), { statusCode: 503 });
    }
    this.goals.set(record.threadId, record);
    this.bump();
  }

  async save(
    threadId: string,
    patch: { objective?: string; status?: 'active' | 'paused' | 'complete'; maxRounds?: number; durationMs?: number },
    nowMs = Date.now(),
  ): Promise<GatewayGoalRecord> {
    const current = this.goals.get(threadId);
    const objectiveChanged = patch.objective !== undefined && patch.objective !== current?.objective;
    const isFresh = !current || current.status === 'complete' || objectiveChanged;
    const durationMs = patch.durationMs ?? DEFAULT_GATEWAY_GOAL_DURATION_MS;
    const nextStatus: GatewayGoalStatus = patch.status ?? (isFresh ? 'active' : current.status);
    const record: GatewayGoalRecord = {
      threadId,
      goalId: isFresh ? randomUUID() : current.goalId,
      objective: patch.objective ?? current?.objective ?? '',
      status: nextStatus,
      maxRounds: patch.maxRounds ?? current?.maxRounds ?? DEFAULT_GATEWAY_GOAL_MAX_ROUNDS,
      roundsUsed: isFresh ? 0 : current.roundsUsed,
      lastRequestId: isFresh ? null : current.lastRequestId,
      createdAtMs: isFresh ? nowMs : current.createdAtMs,
      updatedAtMs: nowMs,
      expiresAtMs: nextStatus === 'active' ? nowMs + durationMs : (current?.expiresAtMs ?? nowMs),
    };
    if (!record.objective.trim()) {
      throw Object.assign(new Error('目标内容不能为空'), { statusCode: 400 });
    }
    await this.persist(record);
    return record;
  }

  async setStatus(
    threadId: string,
    goalId: string,
    status: GatewayGoalStatus,
    nowMs = Date.now(),
  ): Promise<GatewayGoalRecord | undefined> {
    const current = this.goals.get(threadId);
    if (!current || current.goalId !== goalId || current.status === status) return current;
    const next: GatewayGoalRecord = {
      ...current,
      status,
      updatedAtMs: nowMs,
      expiresAtMs: status === 'active' ? nowMs + DEFAULT_GATEWAY_GOAL_DURATION_MS : current.expiresAtMs,
    };
    await this.persist(next);
    return next;
  }

  async claimRound(
    threadId: string,
    goalId: string,
    requestId: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const current = this.goals.get(threadId);
    if (!current || current.goalId !== goalId || current.status !== 'active') return false;
    const res = await rustSidebarWrite({
      file: this.dbFile(),
      action: 'bumpGatewayGoalRound',
      threadId,
      goalId,
      requestId,
      nowMs,
    }) as { status?: string; claimed?: boolean; roundsUsed?: number } | null;
    if (!res || res.status !== 'ok' || !res.claimed) return false;
    this.goals.set(threadId, {
      ...current,
      roundsUsed: typeof res.roundsUsed === 'number' ? res.roundsUsed : current.roundsUsed + 1,
      lastRequestId: requestId,
      updatedAtMs: nowMs,
    });
    this.bump();
    return true;
  }
}
