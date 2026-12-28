import {SubmissionFailure, submissionFailureKind, type SubmissionFailureKind} from './submissionErrors.js';

import type {CommandReceipt} from './commandReceipts.js';
import {gatewayPolicy} from './gatewayPolicy.js';

export type {SubmissionFailureKind};

// Ordinals are the scalar ABI of policy/dispatch.rs. Phase zero is absent.
const failureKinds: readonly DispatchFailureKind[] = [
  'unknown', 'permission', 'config', 'after_effect', 'rate_limited', 'writer_occupied', 'not_started', 'uncertain', 'transient',
];
const phases: readonly SubmissionPhase[] = ['before_submit', 'rpc_inflight', 'after_effect', 'uncertain'];

/** Where a dispatch stands relative to the upstream submission. */
export type SubmissionPhase = 'before_submit' | 'rpc_inflight' | 'after_effect' | 'uncertain';

export type RetryAction =
  | 'retry_same'
  | 'switch_fallback'
  | 'backoff_queue'
  | 'probe_original'
  | 'resume_original'
  | 'escalate'
  | 'fail';

export type DispatchFailureKind =
  | 'not_started'
  | 'writer_occupied'
  | 'rate_limited'
  | 'permission'
  | 'config'
  | 'uncertain'
  | 'after_effect'
  | 'transient'
  | 'unknown';

export const BASE_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;
export const MAX_RETRY_AFTER_MS = 300_000;
export const DEFAULT_MAX_RETRIES = 2;

export interface DispatchFailureContext {
  /** Explicit phase observed by the caller. Evidence in this object can refine it. */
  phase?: SubmissionPhase;
  submittedPhase?: SubmissionPhase;
  /** True only when the request is known to have reached the upstream. */
  submittedToUpstream?: boolean;
  /** True when a tool/file side effect of this dispatch was observed. */
  hasSideEffects?: boolean;
  /** Files already modified by this dispatch. Non-empty implies after_effect. */
  affectedFiles?: readonly string[];
  /** Original error, if any. SubmissionFailure kinds are honoured. */
  error?: unknown;
  errorCode?: string | number;
  errorMessage?: string;
  message?: string;
  /** SubmissionFailureKind reported by an earlier boundary, if already known. */
  submissionKind?: SubmissionFailureKind;
  failureKind?: SubmissionFailureKind;
  httpStatus?: number;
  status?: number;
  statusCode?: number;
  /** Explicit server-provided wait. Preferred over any computed backoff. */
  retryAfterMs?: number;
  /** Seconds (HTTP Retry-After) or a date string, as sent by an upstream. */
  retryAfter?: string | number;
  /** Retries already used on the current model: 0 on the first failure. */
  attempt?: number;
  retriesUsed?: number;
  attemptsUsed?: number;
  attemptIndex?: number;
  /** Same-channel retries allowed after the first attempt. Default 2. */
  maxRetries?: number;
  /** Total attempts allowed on the current model, including the first. */
  maxAttempts?: number;
  model?: string | null;
  currentModel?: string | null;
  /**
   * Fallback models explicitly authorized at dispatch time, in order.
   * Their mere presence here is the authorization; nothing may switch
   * models without it. `fallbackModels` is accepted as an alias.
   */
  authorizedFallbackModels?: readonly string[] | null;
  fallbackModels?: readonly string[] | null;
  /** Explicit false withdraws fallback authorization even if a list is present. */
  fallbackAuthorized?: boolean;
  /** Models already tried for this dispatch; excluded from fallback selection. */
  attemptedModels?: readonly string[];
  /** The current channel is known to be unusable, so same-channel retry is pointless. */
  channelUnavailable?: boolean;
  sameChannelUnavailable?: boolean;
  emptyResponse?: boolean;
  responseEmpty?: boolean;
  /** Total tokens reported for the failed attempt; 0 with no other evidence is uncertain. */
  usageTotal?: number;
  usage?: {total?: number; totalTokens?: number; total_tokens?: number} | number;
}

export interface DispatchFailureClassification {
  failureKind: DispatchFailureKind;
  /** Alias of failureKind, matching the SubmissionFailure naming. */
  kind: DispatchFailureKind;
  phase: SubmissionPhase;
  /** Safe to retry in some form (same channel, fallback, or after a wait). */
  retryable: boolean;
  rateLimited: boolean;
  permissionDenied: boolean;
  configError: boolean;
  submittedToUpstream?: boolean;
  hasSideEffects: boolean;
  affectedFiles: string[];
  retryAfterMs?: number;
  reason: string;
}

export interface DispatchRecoveryDecision {
  action: RetryAction;
  phase: SubmissionPhase;
  failureKind: DispatchFailureKind;
  /** Alias of failureKind. */
  kind: DispatchFailureKind;
  reason: string;
  /** Set only for backoff_queue. `delayMs` mirrors it for schedulers. */
  retryAfterMs?: number;
  delayMs?: number;
  /** Set only for switch_fallback: the next explicitly authorized model. */
  nextModel?: string;
  model?: string;
  attemptedModels: string[];
  submittedToUpstream?: boolean;
  hasSideEffects: boolean;
  affectedFiles: string[];
  retryable: boolean;
}

type AnyRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is AnyRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return '';
};

function collectMessage(ctx: DispatchFailureContext): string {
  const parts: string[] = [];
  if (ctx.errorMessage) parts.push(ctx.errorMessage);
  if (ctx.message) parts.push(ctx.message);
  const fromError = errorMessageOf(ctx.error);
  if (fromError) parts.push(fromError);
  if (isRecord(ctx.error) && ctx.error.cause) parts.push(errorMessageOf(ctx.error.cause));
  if (ctx.errorCode !== undefined && ctx.errorCode !== '') parts.push(String(ctx.errorCode));
  return parts.join('\n');
}

function collectStatus(ctx: DispatchFailureContext): number | undefined {
  for (const candidate of [ctx.httpStatus, ctx.status, ctx.statusCode]) {
    const value = finiteNonNegative(candidate);
    if (value !== undefined) return value;
  }
  if (isRecord(ctx.error)) {
    for (const key of ['httpStatus', 'status', 'statusCode']) {
      const value = finiteNonNegative(ctx.error[key]);
      if (value !== undefined) return value;
    }
    const code = finiteNonNegative(ctx.error.code);
    if (code !== undefined && code >= 100 && code < 600) return code;
  }
  const code = finiteNonNegative(ctx.errorCode);
  if (code !== undefined && code >= 100 && code < 600) return code;
  return undefined;
}

function collectCode(ctx: DispatchFailureContext): string {
  if (ctx.errorCode !== undefined && ctx.errorCode !== '') return String(ctx.errorCode).toLowerCase();
  if (isRecord(ctx.error) && typeof ctx.error.code === 'string') return ctx.error.code.toLowerCase();
  return '';
}

function legacyKind(ctx: DispatchFailureContext, message: string): SubmissionFailureKind {
  if (ctx.error instanceof SubmissionFailure) return ctx.error.kind;
  if (isRecord(ctx.error) && typeof ctx.error.errorKind === 'string') return ctx.error.errorKind as SubmissionFailureKind;
  if (ctx.submissionKind) return ctx.submissionKind;
  if (ctx.failureKind) return ctx.failureKind;
  return submissionFailureKind(message || ctx.error || '');
}

function attemptOf(ctx: DispatchFailureContext): number {
  for (const candidate of [ctx.attempt, ctx.retriesUsed, ctx.attemptsUsed, ctx.attemptIndex]) {
    const value = finiteNonNegative(candidate);
    if (value !== undefined) return Math.floor(value);
  }
  return 0;
}

function maxRetriesOf(ctx: DispatchFailureContext): number {
  const retries = finiteNonNegative(ctx.maxRetries);
  if (retries !== undefined) return Math.floor(retries);
  const attempts = finiteNonNegative(ctx.maxAttempts);
  if (attempts !== undefined) return Math.max(0, Math.floor(attempts) - 1);
  return DEFAULT_MAX_RETRIES;
}

const PERMISSION_RE =
  /permission denied|unauthorized|access denied|not authorized|approval\s+(denied|rejected|required)|requires?\s+(approval|permission)|permission\s+(required|denied)|read[- ]only[^.\n]{0,60}(violat|denied|reject|policy|forbidden)|policy violation|policy denied|writablepaths|not writable|权限不足|无权|审批[^.\n]{0,20}(拒绝|未批准|违例)|只读[^.\n]{0,30}(违例|策略|拒绝)|不能扩大[^.\n]{0,20}权限/i;
const CONFIG_RE =
  /unknown model|unsupported model|invalid model|model not found|no such model|模型不存在|不支持的模型|模型[^.\n]{0,10}无效|misconfig|configuration (error|invalid|missing)|invalid configuration|配置[^.\n]{0,10}(错误|无效|缺失)|missing api key|api key.*(missing|not configured)|executable not found|无法找到.*(可执行|二进制)/i;
const RATE_LIMIT_RE =
  /\b429\b|rate.?limit|too many requests|throttl|request.*too frequent|quota[^.\n]{0,30}(exceed|exhaust)|usage limit exceeded|限流|请求过于频繁|请求过多|额度不足/i;
const WRITER_OCCUPIED_RE =
  /active (?:writer|write handle)|正在桌面执行|当前任务仍在运行|桌面会话仍在运行|任务仍在运行，请将消息加入队列|a prompt is already running|session runtime is not ready|already running/i;
const NOT_STARTED_RE =
  /client not started|not started|未启动|尚未启动|host not ready|宿主未就绪|runtime not ready/i;
const TRANSIENT_STARTUP_RE =
  /ECONNREFUSED|connection refused|spawn[^.\n]*(ENOENT|failed|失败)|failed to (?:start|spawn|launch)|启动失败|无法启动|connection (?:refused|reset before)|before submit[^.\n]*(fail|error)/i;
const UNCERTAIN_RE =
  /empty response|no response|空响应|无响应|usage\s*[:=]\s*0\b|total[_ ]tokens?\s*[:=]?\s*0\b|结果待确认|发送结果[^.\n]{0,20}确认|submit[^.\n]{0,30}(timed out|timeout|unknown)|结果未知|unknown result/i;
const INVALID_REQUEST_RE =
  /invalid request|validation failed|invalid argument|参数[^.\n]{0,10}(错误|无效)|请求[^.\n]{0,10}无效/i;

export function exponentialBackoffMs(
  attempt: number,
  options?: {baseMs?: number; maxMs?: number},
): number {
  const retries = attemptOf({attempt});
  const base = options?.baseMs ?? BASE_BACKOFF_MS;
  const cap = options?.maxMs ?? MAX_BACKOFF_MS;
  return gatewayPolicy.dispatch_backoff(retries, base, cap);
}

/**
 * Resolve the wait before a queued retry. An explicit server wait wins
 * (retryAfterMs, then a Retry-After value/message), otherwise exponential
 * backoff from the retries already used. Every result is capped.
 */
export function parseRetryAfterMs(input: DispatchFailureContext | unknown): number | undefined {
  const ctx: DispatchFailureContext = isRecord(input) && !('message' in input && input instanceof Error)
    ? (input as DispatchFailureContext)
    : {error: input};
  const explicit = finiteNonNegative(ctx.retryAfterMs);
  if (explicit !== undefined) return gatewayPolicy.dispatch_retry_after(explicit, 0, MAX_RETRY_AFTER_MS);
  if (isRecord(ctx.error)) {
    const fromError = finiteNonNegative(ctx.error.retryAfterMs);
    if (fromError !== undefined) return gatewayPolicy.dispatch_retry_after(fromError, 0, MAX_RETRY_AFTER_MS);
  }

  const rawRetryAfter = ctx.retryAfter;
  if (typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0) {
    // A bare HTTP Retry-After value is in seconds; values >= 1000 read as ms.
    return gatewayPolicy.dispatch_retry_after(rawRetryAfter, 1, MAX_RETRY_AFTER_MS);
  }
  const headerValue = ((): string | undefined => {
    if (typeof rawRetryAfter === 'string' && rawRetryAfter.trim()) return rawRetryAfter;
    if (isRecord(ctx.error) && isRecord(ctx.error.headers)) {
      const value = ctx.error.headers['retry-after'] ?? ctx.error.headers['Retry-After'];
      if (typeof value === 'string') return value;
    }
    return undefined;
  })();
  if (headerValue) {
    const numeric = Number(headerValue);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return gatewayPolicy.dispatch_retry_after(numeric, 1, MAX_RETRY_AFTER_MS);
    }
    const date = Date.parse(headerValue);
    if (Number.isFinite(date)) return gatewayPolicy.dispatch_retry_after(date - Date.now(), 0, MAX_RETRY_AFTER_MS);
  }

  const message = collectMessage(ctx);
  const patterns: Array<{re: RegExp; parse: (m: RegExpExecArray) => number}> = [
    {
      re: /retry[-_ ]after(?:\s*ms)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)?/i,
      parse: m => {
        const value = Number(m[1]);
        const unit = (m[2] || 's').toLowerCase();
        if (unit === 'ms' || unit.startsWith('millisecond')) return value;
        if (unit === 'm' || unit.startsWith('min')) return value * 60_000;
        return value * 1000;
      },
    },
    {
      re: /retry\s+in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)?/i,
      parse: m => {
        const value = Number(m[1]);
        const unit = (m[2] || 's').toLowerCase();
        if (unit === 'ms' || unit.startsWith('millisecond')) return value;
        if (unit === 'm' || unit.startsWith('min')) return value * 60_000;
        return value * 1000;
      },
    },
    {
      re: /wait\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)/i,
      parse: m => {
        const value = Number(m[1]);
        const unit = m[2].toLowerCase();
        if (unit === 'ms' || unit.startsWith('millisecond')) return value;
        if (unit === 'm' || unit.startsWith('min')) return value * 60_000;
        return value * 1000;
      },
    },
    {
      re: /(\d+(?:\.\d+)?)\s*(ms|milliseconds?)\s*(?:later|delay|backoff)/i,
      parse: m => Number(m[1]),
    },
  ];
  for (const {re, parse} of patterns) {
    const match = re.exec(message);
    if (match) return gatewayPolicy.dispatch_retry_after(parse(match), 0, MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

export function resolveRetryAfterMs(input: DispatchFailureContext): number {
  return parseRetryAfterMs(input) ?? exponentialBackoffMs(attemptOf(input));
}

/**
 * Next model from the explicitly authorized fallback list: the first entry
 * that is neither the current model nor already attempted. Returns
 * undefined when fallback was not authorized or no entry qualifies —
 * callers must never invent a model outside the authorized list.
 */
export function nextAuthorizedFallbackModel(input: {
  model?: string | null;
  currentModel?: string | null;
  authorizedFallbackModels?: readonly string[] | null;
  fallbackModels?: readonly string[] | null;
  fallbackAuthorized?: boolean;
  attemptedModels?: readonly string[];
}): string | undefined {
  if (input.fallbackAuthorized === false) return undefined;
  const list = input.authorizedFallbackModels ?? input.fallbackModels ?? [];
  const current = input.model ?? input.currentModel ?? undefined;
  const attempted = new Set((input.attemptedModels ?? []).filter(Boolean));
  const seen = new Set<string>();
  for (const candidate of list) {
    if (typeof candidate !== 'string') continue;
    const model = candidate.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    if (model === current || attempted.has(model)) continue;
    return model;
  }
  return undefined;
}

export const selectNextFallbackModel = nextAuthorizedFallbackModel;

export function dispatchReceiptPlan(
  receipt: Partial<CommandReceipt> | undefined, lookupFailed: boolean,
  agent: string, followupOrAuto: boolean, error: unknown,
) {
  const result = gatewayPolicy.dispatch_receipt(
    +lookupFailed, +!!receipt, +(receipt?.state === 'failed'),
    +(receipt?.failureKind === 'not_started' || receipt?.failureKind === 'writer_occupied'),
    +(agent === 'pi'), +(agent === 'zcode'), +followupOrAuto,
    +(error instanceof SubmissionFailure && error.kind === 'not_started'),
  );
  return (['classify', 'observe', 'reject', 'before_submit'] as const)[result];
}

export function classifyDispatchFailure(context: DispatchFailureContext): DispatchFailureClassification;
export function classifyDispatchFailure(error: unknown, context?: DispatchFailureContext): DispatchFailureClassification;
export function classifyDispatchFailure(
  input: DispatchFailureContext | unknown,
  maybeContext: DispatchFailureContext = {},
): DispatchFailureClassification {
  const ctx: DispatchFailureContext =
    isRecord(input) && !(input instanceof Error)
      ? {...(input as DispatchFailureContext), ...maybeContext}
      : {...maybeContext, error: input};

  const message = collectMessage(ctx);
  const code = collectCode(ctx);
  const status = collectStatus(ctx);
  const legacy = legacyKind(ctx, message);

  const affectedFiles = [...(ctx.affectedFiles ?? [])].filter(file => typeof file === 'string' && file.length > 0);
  const hasSideEffects = ctx.hasSideEffects === true || affectedFiles.length > 0;

  const usageTotal = (() => {
    const direct = finiteNonNegative(ctx.usageTotal);
    if (direct !== undefined) return direct;
    if (typeof ctx.usage === 'number') return finiteNonNegative(ctx.usage);
    if (isRecord(ctx.usage)) {
      return finiteNonNegative(ctx.usage.total) ?? finiteNonNegative(ctx.usage.totalTokens) ?? finiteNonNegative(ctx.usage.total_tokens);
    }
    return undefined;
  })();
  const emptyEvidence =
    ctx.emptyResponse === true ||
    ctx.responseEmpty === true ||
    UNCERTAIN_RE.test(message) ||
    (usageTotal === 0 && ctx.submittedToUpstream !== false && ctx.phase !== 'before_submit');
  const uncertainEvidence =
    legacy === 'uncertain' || ctx.phase === 'uncertain' || emptyEvidence || /timed?\s*out|timeout|ETIMEDOUT|超时/i.test(message);

  const permissionDenied =
    status === 401 || status === 403 || PERMISSION_RE.test(message) || /permission|forbidden|unauthori[sz]ed/.test(code);
  const configError = CONFIG_RE.test(message) || (status === 404 && /model/i.test(message));
  const rateLimited =
    status === 429 ||
    code === '429' ||
    /rate.?limit|too_many_requests|throttl/.test(code) ||
    RATE_LIMIT_RE.test(message);
  const writerOccupied = legacy === 'writer_occupied' || WRITER_OCCUPIED_RE.test(message);
  const notStarted =
    legacy === 'not_started' || NOT_STARTED_RE.test(message) || code === 'client_not_started';
  const transientStartup =
    TRANSIENT_STARTUP_RE.test(message) ||
    code === 'econnrefused' ||
    code === 'spawn failed' ||
    /econnrefused/i.test(message);

  const kind = gatewayPolicy.dispatch_failure_kind(
    +permissionDenied, +configError, +hasSideEffects, +rateLimited, +writerOccupied,
    +notStarted, +uncertainEvidence, +transientStartup,
  );
  const failureKind = failureKinds[kind];
  const reported = ctx.phase ?? ctx.submittedPhase;
  const phaseCode = gatewayPolicy.dispatch_phase(
    reported ? phases.indexOf(reported) + 1 : 0,
    ctx.submittedToUpstream === undefined ? -1 : +ctx.submittedToUpstream,
    +hasSideEffects, +(emptyEvidence || (uncertainEvidence && /timed?\s*out|timeout|超时/i.test(message))),
    +(notStarted || transientStartup || writerOccupied), +uncertainEvidence, +rateLimited,
  );
  const phase = phases[phaseCode - 1];
  const retryable = gatewayPolicy.dispatch_retryable(kind, phaseCode, +uncertainEvidence) === 1;

  return {
    failureKind,
    kind: failureKind,
    phase,
    retryable,
    rateLimited,
    permissionDenied,
    configError,
    submittedToUpstream: ctx.submittedToUpstream,
    hasSideEffects,
    affectedFiles,
    retryAfterMs: rateLimited || writerOccupied ? resolveRetryAfterMs(ctx) : parseRetryAfterMs(ctx),
    reason: `failureKind=${failureKind} phase=${phase}`,
  };
}

/**
 * Decide the recovery for one dispatch failure.
 *
 * Order matters and is deliberately conservative: permission/config
 * errors escalate, observed side effects resume the original task, and
 * any doubt about whether the upstream accepted the request probes the
 * original instead of blindly re-dispatching. Only proven
 * before-submit failures retry the same channel, and only an explicit
 * dispatch-time authorization may switch models.
 */
export function decideDispatchRecovery(context: DispatchFailureContext): DispatchRecoveryDecision;
export function decideDispatchRecovery(error: unknown, context?: DispatchFailureContext): DispatchRecoveryDecision;
export function decideDispatchRecovery(
  input: DispatchFailureContext | unknown,
  maybeContext: DispatchFailureContext = {},
): DispatchRecoveryDecision {
  const ctx: DispatchFailureContext =
    isRecord(input) && !(input instanceof Error)
      ? {...(input as DispatchFailureContext), ...maybeContext}
      : {...maybeContext, error: input};
  const classification = classifyDispatchFailure(ctx);
  const model = ctx.model ?? ctx.currentModel ?? undefined;
  const attemptedModels = [...(ctx.attemptedModels ?? [])].filter(Boolean);
  const base = {
    phase: classification.phase,
    failureKind: classification.failureKind,
    kind: classification.failureKind,
    attemptedModels,
    submittedToUpstream: classification.submittedToUpstream,
    hasSideEffects: classification.hasSideEffects,
    affectedFiles: classification.affectedFiles,
    retryable: classification.retryable,
    ...(model ? {model} : {}),
  } satisfies Omit<DispatchRecoveryDecision, 'action' | 'reason'>;

  const attemptsUsed = attemptOf(ctx);
  const maxRetries = maxRetriesOf(ctx);
  const channelUnavailable = ctx.channelUnavailable === true || ctx.sameChannelUnavailable === true;
  const status = collectStatus(ctx);
  const nextModel = nextAuthorizedFallbackModel({...ctx, model, attemptedModels});
  const recovery = gatewayPolicy.dispatch_recovery(
    failureKinds.indexOf(classification.failureKind), phases.indexOf(classification.phase) + 1,
    +(status === 400 || status === 422 || INVALID_REQUEST_RE.test(collectMessage(ctx))),
    attemptsUsed, maxRetries, +channelUnavailable, +!!nextModel,
  );

  if (recovery === 1) {
    return {
      ...base,
      retryable: false,
      action: 'escalate',
      reason:
        classification.failureKind === 'permission'
          ? '权限/审批/只读策略违例：禁止自动重试或换模型，升级人工处理。'
          : '不可恢复的配置错误：禁止自动重试或换模型，升级人工处理。',
    };
  }

  if (recovery === 2) {
    const files = classification.affectedFiles.length ? `（已影响文件：${classification.affectedFiles.join(', ')}）` : '';
    return {
      ...base,
      retryable: false,
      action: 'resume_original',
      reason: `已观测到文件修改或工具副作用${files}：禁止新建会话或盲目重派，必须恢复并继续原任务，先核对原会话状态与已改文件。`,
    };
  }

  if (recovery === 3) {
    const retryAfterMs = classification.retryAfterMs!;
    return {
      ...base, action: 'backoff_queue', retryAfterMs, delayMs: retryAfterMs,
      reason: classification.failureKind === 'rate_limited'
        ? '上游限流（429/rate limit）：进入退避队列等待后重试同一任务，禁止立即重派。'
        : '目标会话已有活跃写入者且本次未发送：排队等待当前轮结束，禁止并发重派。',
    };
  }

  if (recovery === 4) {
    return {
      ...base,
      retryable: false,
      action: 'probe_original',
      reason:
        '无法确认上游是否已提交（空响应、usage: 0、超时或结果待确认）：禁止盲目重派，先按原任务与原生会话查询状态，确认未提交后才可重试。',
    };
  }

  if (recovery === 5) {
    return {
      ...base,
      retryable: false,
      action: 'probe_original',
      reason: '请求已在途但未观测到副作用证据：失败后状态未知，先查询原任务与原生会话，禁止盲目重派。',
    };
  }

  if (recovery === 6) {
    return {
      ...base,
      retryable: false,
      action: 'fail',
      reason: '上游明确拒绝该请求（无效请求）：未提交且不可通过重试修复，返回失败等待调用方修正。',
    };
  }

  if (recovery === 7) {
    return {
      ...base,
      action: 'retry_same',
      reason: `未提交且故障可重试，同通道仍有剩余次数（已用 ${attemptsUsed}/${maxRetries}）：优先在同一通道重试。`,
    };
  }

  if (recovery === 8) {
    return {
      ...base,
      action: 'switch_fallback',
      nextModel,
      reason: channelUnavailable
        ? `同通道不可用，且派发时已显式授权备用模型：按授权顺序切换到 ${nextModel}。`
        : `同通道重试次数已耗尽，且派发时已显式授权备用模型：按授权顺序切换到 ${nextModel}。`,
    };
  }

  return {
    ...base,
    retryable: false,
    action: 'fail',
    reason: channelUnavailable
      ? '同通道不可用且未显式授权备用模型：禁止私自切换模型/账号，返回失败。'
      : '同通道重试次数已耗尽且无可用显式授权备用模型：禁止私自切换模型/账号，返回失败。',
  };
}

/**
 * Tracks one dispatch across its submit boundary so callers can feed
 * decideDispatchRecovery with observed evidence instead of guesses:
 * recordAttempt before sending, markSubmittedToUpstream once the RPC is
 * in flight, markSideEffect as soon as a tool/file effect is observed.
 */
export class DispatchSubmissionTracker {
  phase: SubmissionPhase = 'before_submit';
  currentModel?: string;
  submittedToUpstream = false;
  hasSideEffects = false;
  private attempted: string[] = [];
  private affected = new Set<string>();

  constructor(initial?: {model?: string; attemptedModels?: readonly string[]}) {
    for (const model of initial?.attemptedModels ?? []) this.recordAttempt(model);
    if (initial?.model) this.recordAttempt(initial.model);
  }

  get attemptedModels(): string[] {
    return [...this.attempted];
  }

  recordAttempt(model: string): void {
    this.currentModel = model;
    this.attempted.push(model);
    this.submittedToUpstream = false;
    this.phase = this.hasSideEffects ? 'after_effect' : 'before_submit';
  }

  markSubmittedToUpstream(): void {
    this.submittedToUpstream = true;
    if (!this.hasSideEffects) this.phase = 'rpc_inflight';
  }

  markRpcInflight(): void {
    this.markSubmittedToUpstream();
  }

  markSideEffect(affectedFiles: readonly string[] = []): void {
    this.hasSideEffects = true;
    this.submittedToUpstream = true;
    for (const file of affectedFiles) if (file) this.affected.add(file);
    this.phase = 'after_effect';
  }

  markUncertain(): void {
    if (!this.hasSideEffects) this.phase = 'uncertain';
  }

  toContext(extra: DispatchFailureContext = {}): DispatchFailureContext {
    return {
      phase: this.phase,
      submittedToUpstream: this.submittedToUpstream,
      hasSideEffects: this.hasSideEffects,
      affectedFiles: [...this.affected],
      model: this.currentModel,
      attemptedModels: this.attemptedModels,
      ...extra,
    };
  }

  decide(extra: DispatchFailureContext = {}): DispatchRecoveryDecision {
    return decideDispatchRecovery(this.toContext(extra));
  }

  snapshot(): {
    phase: SubmissionPhase;
    currentModel?: string;
    attemptedModels: string[];
    submittedToUpstream: boolean;
    hasSideEffects: boolean;
    affectedFiles: string[];
  } {
    return {
      phase: this.phase,
      ...(this.currentModel ? {currentModel: this.currentModel} : {}),
      attemptedModels: this.attemptedModels,
      submittedToUpstream: this.submittedToUpstream,
      hasSideEffects: this.hasSideEffects,
      affectedFiles: [...this.affected],
    };
  }
}

export {DispatchSubmissionTracker as SubmissionPhaseTracker};

export function createDispatchSubmissionTracker(initial?: {
  model?: string;
  attemptedModels?: readonly string[];
}): DispatchSubmissionTracker {
  return new DispatchSubmissionTracker(initial);
}
