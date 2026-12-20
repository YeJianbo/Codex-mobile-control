// @cmc/huddle 会话 Token 用量与跨 Harness 并发策略归一/读写。
import type { ConcurrencyPolicyView, ConcurrencyView, SessionUsage } from './types';
import { finiteNonNegative, huddleApi, REQUEST_TIMEOUT_MS, str, withTimeout } from './shared';

export const RIGHT_USAGE_MIN_INTERVAL_MS = 10000;

function usageNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** 会话用量归一（GET /api/usage?tokensOnly=1 的既有 tokens 字段）：只保留真实数字，缺失不建键、不伪造 0。 */
export function normalizeSessionUsage(payload: unknown): SessionUsage | null {
  const tokens = (payload as { tokens?: unknown })?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const src = tokens as Record<string, unknown>;
  const out: SessionUsage = {};
  const total = usageNumber(src.total); if (total !== undefined) out.total = total;
  const input = usageNumber(src.input); if (input !== undefined) out.input = input;
  const output = usageNumber(src.output); if (output !== undefined) out.output = output;
  const reasoning = usageNumber(src.reasoning); if (reasoning !== undefined) out.reasoning = reasoning;
  const context = usageNumber(src.context); if (context !== undefined) out.context = context;
  const contextWindow = usageNumber(src.contextWindow); if (contextWindow !== undefined) out.contextWindow = contextWindow;
  return Object.keys(out).length ? out : null;
}

/** 读取单个真实会话的 token 用量（既有接口，按需单个拉取，不批量扫全部成员）。 */
export async function fetchSessionUsage(sessionId: string): Promise<SessionUsage | null> {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return null;
  const payload = await withTimeout(
    huddleApi('GET', `/api/usage?threadId=${encodeURIComponent(sessionId)}&tokensOnly=1`), REQUEST_TIMEOUT_MS);
  return normalizeSessionUsage(payload);
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return String(Math.round(n));
  if (n < 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return Math.round(n / 1000) + 'k';
}

/** 用量行：总量/输入/输出与上下文占用，只拼服务端真实给出的数字。 */
export function usageLine(usage: SessionUsage | null): string {
  if (!usage) return '';
  const parts: string[] = [];
  if (usage.total !== undefined) parts.push(`总量 ${formatTokenCount(usage.total)}`);
  if (usage.input !== undefined) parts.push(`输入 ${formatTokenCount(usage.input)}`);
  if (usage.output !== undefined) parts.push(`输出 ${formatTokenCount(usage.output)}`);
  if (usage.context !== undefined && usage.contextWindow !== undefined && usage.contextWindow > 0) {
    parts.push(`上下文 ${formatTokenCount(usage.context)}/${formatTokenCount(usage.contextWindow)}`);
  }
  return parts.join(' · ');
}

export const CONCURRENCY_DEFAULTS: ConcurrencyPolicyView = { globalMax: 10, perParentMax: 5, defaultPerHarness: 5 };
export const CONCURRENCY_FIELDS: Array<{ key: keyof ConcurrencyPolicyView; label: string }> = [
  { key: 'globalMax', label: '全局上限' },
  { key: 'perParentMax', label: '单父会话上限' },
  { key: 'defaultPerHarness', label: '单 Harness 默认上限' },
];

function concurrencyPositive(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : fallback;
}

/** GET /api/cross-harness/concurrency 归一：只需 concurrency 对象在场；计数优先 activeCount，缺失回落 active.total。 */
export function normalizeConcurrency(payload: unknown): ConcurrencyView | null {
  const root = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const c = (root.concurrency && typeof root.concurrency === 'object' ? root.concurrency : null) as Record<string, unknown> | null;
  if (!c) return null;
  const policy = (c.policy && typeof c.policy === 'object' ? c.policy : {}) as Record<string, unknown>;
  const active = (c.active && typeof c.active === 'object' ? c.active : {}) as Record<string, unknown>;
  const queued = (c.queued && typeof c.queued === 'object' ? c.queued : {}) as Record<string, unknown>;
  return {
    policy: {
      globalMax: concurrencyPositive(policy.globalMax, CONCURRENCY_DEFAULTS.globalMax),
      perParentMax: concurrencyPositive(policy.perParentMax, CONCURRENCY_DEFAULTS.perParentMax),
      defaultPerHarness: concurrencyPositive(policy.defaultPerHarness, CONCURRENCY_DEFAULTS.defaultPerHarness),
    },
    activeCount: finiteNonNegative(c.activeCount) ?? finiteNonNegative(active.total) ?? null,
    queuedCount: finiteNonNegative(c.queuedCount) ?? finiteNonNegative(queued.total) ?? null,
  };
}

/** 表单校验：三维都必须是 1–100000 的正整数（只接受纯数字输入），返回可直接 POST 的精确三字段体。 */
export function parseConcurrencyForm(values: Record<keyof ConcurrencyPolicyView, string>):
  { ok: true; body: ConcurrencyPolicyView } | { ok: false; field: keyof ConcurrencyPolicyView; message: string } {
  const body = {} as ConcurrencyPolicyView;
  for (const { key, label } of CONCURRENCY_FIELDS) {
    const text = str(values[key]).trim();
    const n = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 100000) {
      return { ok: false, field: key, message: `请输入正整数（1–100000）：${label}` };
    }
    body[key] = n;
  }
  return { ok: true, body };
}

/** 读取并发策略与运行/排队数（共用跨 Harness 网关接口）。 */
export async function fetchConcurrencyPolicy(): Promise<ConcurrencyView> {
  const payload = await withTimeout(huddleApi('GET', '/api/cross-harness/concurrency'), REQUEST_TIMEOUT_MS);
  const view = normalizeConcurrency(payload);
  if (!view) throw new Error('并发设置未返回');
  return view;
}

/** 保存并发策略：只传三维上限，返回更新后的策略与计数。 */
export async function saveConcurrencyPolicy(body: ConcurrencyPolicyView): Promise<ConcurrencyView> {
  const payload = await withTimeout(huddleApi('POST', '/api/cross-harness/concurrency-policy', {
    globalMax: body.globalMax, perParentMax: body.perParentMax, defaultPerHarness: body.defaultPerHarness,
  }), REQUEST_TIMEOUT_MS);
  const view = normalizeConcurrency(payload);
  if (!view) throw new Error('并发设置未返回');
  return view;
}
