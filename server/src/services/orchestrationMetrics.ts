/**
 * Real-count orchestration cost accounting (P1-3).
 *
 * Every counter is incremented only from an explicitly recorded event:
 * wakes that were actually delivered, wakes that were actually coalesced
 * away, deterministic nodes that ran instead of a parent turn, retries
 * that were actually issued, and token/duration usage reported by a
 * terminal task record. wakeReductionRatio is derived from those counts
 * (coalesced / (delivered + coalesced)); no fixed ratio is ever assumed.
 */

export interface OrchestrationUsage {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  total: number;
  durationMs: number;
}

/** Accepted spellings for one terminal record's usage delta. */
export interface OrchestrationUsageInput {
  input?: number;
  inputTokens?: number;
  input_tokens?: number;
  cached?: number;
  cachedInputTokens?: number;
  cached_input_tokens?: number;
  cacheReadTokens?: number;
  cache_read_input_tokens?: number;
  output?: number;
  outputTokens?: number;
  output_tokens?: number;
  reasoning?: number;
  reasoningTokens?: number;
  reasoningOutputTokens?: number;
  reasoning_output_tokens?: number;
  total?: number;
  totalTokens?: number;
  total_tokens?: number;
  durationMs?: number;
  elapsedMs?: number;
  duration_ms?: number;
}

export interface OrchestrationRecordScope {
  parentThreadId: string;
  batchId?: string | null;
  taskId?: string | null;
}

export interface WakeEventInput extends OrchestrationRecordScope {
  /** 'coalesced'/'suppressed' (or coalesced: true) means this wake was absorbed, not delivered. */
  outcome?: 'woken' | 'delivered' | 'coalesced' | 'suppressed' | string;
  coalesced?: boolean;
  woken?: boolean;
  /** This event was an active poll of the parent/batch rather than a wake delivery. */
  poll?: boolean;
  activePoll?: boolean;
  blockedWaitMs?: number;
  at?: number | string;
}

export interface TaskTerminalInput extends OrchestrationRecordScope {
  taskId: string;
  /** Usage delta for this terminal record; summed across records. */
  usage?: OrchestrationUsageInput;
  durationMs?: number;
  activePollCount?: number;
  blockedWaitMs?: number;
  at?: number | string;
}

export interface DeterministicNodeInput extends OrchestrationRecordScope {
  kind?: string;
  nodeId?: string;
  /** Parent turns this node replaced. Defaults to 1 per recorded node. */
  savedTurns?: number;
  at?: number | string;
}

export interface RetryRecordInput extends OrchestrationRecordScope {
  /** Dispatch recovery action, e.g. from dispatchRetryPolicy ('retry_same', 'switch_fallback', ...). */
  action?: string;
  kind?: string;
  fallback?: boolean;
  model?: string;
  nextModel?: string;
  at?: number | string;
}

export interface OrchestrationSummary {
  parentThreadId?: string;
  batchId?: string;
  taskId?: string;
  taskCount: number;
  terminalTaskCount: number;
  parentWakeCount: number;
  coalescedWakeCount: number;
  totalWakeEvents: number;
  /** coalesced / (delivered + coalesced); 0 when no wake events were recorded. */
  wakeReductionRatio: number;
  /** Wakes not delivered because they were coalesced: exactly coalescedWakeCount. */
  estimatedSavedWakes: number;
  savedWakeEstimate: number;
  activePollCount: number;
  blockedWaitMs: number;
  deterministicNodeCount: number;
  deterministicSavedTurns: number;
  autoRetryCount: number;
  fallbackSwitchCount: number;
  usage: OrchestrationUsage;
}

interface MetricsRecord extends OrchestrationRecordScope {
  parentWakeCount: number;
  coalescedWakeCount: number;
  activePollCount: number;
  blockedWaitMs: number;
  deterministicNodeCount: number;
  deterministicSavedTurns: number;
  autoRetryCount: number;
  fallbackSwitchCount: number;
  terminalCount: number;
  usage: OrchestrationUsage;
}

export interface OrchestrationMetricsSnapshot {
  version: 1;
  exportedAt: string;
  tasks: Array<MetricsRecord & {taskId: string}>;
  batchRecords: MetricsRecord[];
  parentRecords: MetricsRecord[];
}

const emptyUsage = (): OrchestrationUsage => ({
  input: 0,
  cached: 0,
  output: 0,
  reasoning: 0,
  total: 0,
  durationMs: 0,
});

const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

const nonNegativeCount = (value: unknown): number => Math.floor(nonNegative(value));

function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function optionalId(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function normalizeUsage(input: OrchestrationUsageInput | undefined): OrchestrationUsage {
  if (!input || typeof input !== 'object') return emptyUsage();
  const field = (...keys: Array<keyof OrchestrationUsageInput>): number => {
    for (const key of keys) {
      const value = nonNegative(input[key]);
      if (value) return value;
    }
    return 0;
  };
  const inputTokens = field('input', 'inputTokens', 'input_tokens');
  const cached = field('cached', 'cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens', 'cache_read_input_tokens');
  const output = field('output', 'outputTokens', 'output_tokens');
  const reasoning = field('reasoning', 'reasoningTokens', 'reasoningOutputTokens', 'reasoning_output_tokens');
  const reportedTotal = field('total', 'totalTokens', 'total_tokens');
  const durationMs = field('durationMs', 'elapsedMs', 'duration_ms');
  return {
    input: inputTokens,
    cached,
    output,
    reasoning,
    // Trust the reported total-token counter; derive input+output only
    // when no total was reported (cached/reasoning are subsets).
    total: reportedTotal || inputTokens + output,
    durationMs,
  };
}

function emptyRecord(scope: OrchestrationRecordScope): MetricsRecord {
  return {
    parentThreadId: scope.parentThreadId,
    ...(scope.batchId ? {batchId: scope.batchId} : {}),
    ...(scope.taskId ? {taskId: scope.taskId} : {}),
    parentWakeCount: 0,
    coalescedWakeCount: 0,
    activePollCount: 0,
    blockedWaitMs: 0,
    deterministicNodeCount: 0,
    deterministicSavedTurns: 0,
    autoRetryCount: 0,
    fallbackSwitchCount: 0,
    terminalCount: 0,
    usage: emptyUsage(),
  };
}

function cloneRecord(record: MetricsRecord): MetricsRecord {
  return {...record, usage: {...record.usage}};
}

function addUsage(target: OrchestrationUsage, delta: OrchestrationUsage): void {
  target.input += delta.input;
  target.cached += delta.cached;
  target.output += delta.output;
  target.reasoning += delta.reasoning;
  target.total += delta.total;
  target.durationMs += delta.durationMs;
}

function summarize(
  records: MetricsRecord[],
  identity: {parentThreadId?: string; batchId?: string; taskId?: string},
): OrchestrationSummary {
  const usage = emptyUsage();
  const summary: OrchestrationSummary = {
    ...identity,
    taskCount: 0,
    terminalTaskCount: 0,
    parentWakeCount: 0,
    coalescedWakeCount: 0,
    totalWakeEvents: 0,
    wakeReductionRatio: 0,
    estimatedSavedWakes: 0,
    savedWakeEstimate: 0,
    activePollCount: 0,
    blockedWaitMs: 0,
    deterministicNodeCount: 0,
    deterministicSavedTurns: 0,
    autoRetryCount: 0,
    fallbackSwitchCount: 0,
    usage,
  };
  const tasks = new Set<string>();
  for (const record of records) {
    if (record.taskId) tasks.add(record.taskId);
    summary.terminalTaskCount += record.terminalCount;
    summary.parentWakeCount += record.parentWakeCount;
    summary.coalescedWakeCount += record.coalescedWakeCount;
    summary.activePollCount += record.activePollCount;
    summary.blockedWaitMs += record.blockedWaitMs;
    summary.deterministicNodeCount += record.deterministicNodeCount;
    summary.deterministicSavedTurns += record.deterministicSavedTurns;
    summary.autoRetryCount += record.autoRetryCount;
    summary.fallbackSwitchCount += record.fallbackSwitchCount;
    addUsage(usage, record.usage);
  }
  summary.taskCount = tasks.size;
  summary.totalWakeEvents = summary.parentWakeCount + summary.coalescedWakeCount;
  summary.wakeReductionRatio =
    summary.totalWakeEvents > 0 ? summary.coalescedWakeCount / summary.totalWakeEvents : 0;
  summary.estimatedSavedWakes = summary.coalescedWakeCount;
  summary.savedWakeEstimate = summary.coalescedWakeCount;
  return summary;
}

function validateRecord(value: unknown, label: string): MetricsRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const record = value as AnyRecordLike;
  const parentThreadId = requireId(record.parentThreadId, `${label}.parentThreadId`);
  const usage = record.usage as Partial<OrchestrationUsage> | undefined;
  const count = (key: string): number => {
    const raw = record[key];
    if (raw === undefined) return 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(`${label}.${key} must be a finite non-negative number`);
    }
    return raw;
  };
  const usageValue = (key: keyof OrchestrationUsage): number => {
    const raw = usage?.[key];
    if (raw === undefined) return 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(`${label}.usage.${key} must be a finite non-negative number`);
    }
    return raw;
  };
  return {
    parentThreadId,
    ...(typeof record.batchId === 'string' && record.batchId ? {batchId: record.batchId} : {}),
    ...(typeof record.taskId === 'string' && record.taskId ? {taskId: record.taskId} : {}),
    parentWakeCount: count('parentWakeCount'),
    coalescedWakeCount: count('coalescedWakeCount'),
    activePollCount: count('activePollCount'),
    blockedWaitMs: count('blockedWaitMs'),
    deterministicNodeCount: count('deterministicNodeCount'),
    deterministicSavedTurns: count('deterministicSavedTurns'),
    autoRetryCount: count('autoRetryCount'),
    fallbackSwitchCount: count('fallbackSwitchCount'),
    terminalCount: count('terminalCount'),
    usage: {
      input: usageValue('input'),
      cached: usageValue('cached'),
      output: usageValue('output'),
      reasoning: usageValue('reasoning'),
      total: usageValue('total'),
      durationMs: usageValue('durationMs'),
    },
  };
}

type AnyRecordLike = Record<string, unknown>;

/**
 * Aggregates scheduling cost by parent thread, batch, and task.
 *
 * Events carrying a taskId land on that task's record; batch-level events
 * without a taskId land on a batch record; parent-level events without
 * either land on a parent record. Summaries sum exactly the records in
 * scope, so a batch summary never double-counts a task record and a
 * parent summary covers every batch under that parent.
 */
export class OrchestrationMetricsTracker {
  private tasks = new Map<string, MetricsRecord>();
  private batchRecords = new Map<string, MetricsRecord>();
  private parentRecords = new Map<string, MetricsRecord>();

  constructor(snapshot?: OrchestrationMetricsSnapshot | {snapshot?: OrchestrationMetricsSnapshot}) {
    if (!snapshot) return;
    const initial =
      'snapshot' in snapshot && !('version' in snapshot)
        ? snapshot.snapshot
        : (snapshot as OrchestrationMetricsSnapshot);
    if (initial) this.restore(initial);
  }

  private recordFor(scope: OrchestrationRecordScope): MetricsRecord {
    const parentThreadId = requireId(scope.parentThreadId, 'parentThreadId');
    const batchId = optionalId(scope.batchId);
    const taskId = optionalId(scope.taskId);
    if (taskId) {
      let record = this.tasks.get(taskId);
      if (!record) {
        record = emptyRecord({parentThreadId, batchId, taskId});
        this.tasks.set(taskId, record);
      }
      if (!record.batchId && batchId) record.batchId = batchId;
      return record;
    }
    if (batchId) {
      let record = this.batchRecords.get(batchId);
      if (!record) {
        record = emptyRecord({parentThreadId, batchId});
        this.batchRecords.set(batchId, record);
      }
      return record;
    }
    let record = this.parentRecords.get(parentThreadId);
    if (!record) {
      record = emptyRecord({parentThreadId});
      this.parentRecords.set(parentThreadId, record);
    }
    return record;
  }

  /**
   * Record one scheduling event for the parent. A delivered wake
   * increments parentWakeCount; a coalesced/suppressed wake increments
   * coalescedWakeCount instead. Poll and blocked-wait observations may
   * ride along on either kind.
   */
  recordWakeEvent(input: WakeEventInput): void {
    const record = this.recordFor(input);
    const outcome = typeof input.outcome === 'string' ? input.outcome.toLowerCase() : undefined;
    const coalesced =
      input.coalesced === true || outcome === 'coalesced' || outcome === 'suppressed';
    if (coalesced) record.coalescedWakeCount += 1;
    else if (input.woken !== false && outcome !== 'poll') record.parentWakeCount += 1;
    if (input.poll === true || input.activePoll === true || outcome === 'poll') {
      record.activePollCount += 1;
    }
    record.blockedWaitMs += nonNegative(input.blockedWaitMs);
  }

  recordActivePoll(input: OrchestrationRecordScope & {blockedWaitMs?: number}): void {
    const record = this.recordFor(input);
    record.activePollCount += 1;
    record.blockedWaitMs += nonNegative(input.blockedWaitMs);
  }

  recordBlockedWait(input: OrchestrationRecordScope & {blockedWaitMs: number}): void {
    const record = this.recordFor(input);
    record.blockedWaitMs += nonNegative(input.blockedWaitMs);
  }

  /** Record one terminal task completion and its usage delta. */
  recordTaskTerminal(input: TaskTerminalInput): void {
    const taskId = requireId(input.taskId, 'taskId');
    const record = this.recordFor({...input, taskId});
    record.terminalCount += 1;
    const usage = normalizeUsage(input.usage);
    if (!usage.durationMs && input.durationMs !== undefined) usage.durationMs = nonNegative(input.durationMs);
    addUsage(record.usage, usage);
    record.activePollCount += nonNegativeCount(input.activePollCount);
    record.blockedWaitMs += nonNegative(input.blockedWaitMs);
  }

  /** A deterministic node executed in code instead of spending a parent turn. */
  recordDeterministicNode(input: DeterministicNodeInput): void {
    const record = this.recordFor(input);
    record.deterministicNodeCount += 1;
    record.deterministicSavedTurns += input.savedTurns === undefined ? 1 : nonNegative(input.savedTurns);
  }

  /** One automatically issued retry; fallback switches are counted separately. */
  recordRetry(input: RetryRecordInput): void {
    const record = this.recordFor(input);
    record.autoRetryCount += 1;
    const switched =
      input.fallback === true ||
      input.action === 'switch_fallback' ||
      input.kind === 'fallback_switch' ||
      input.kind === 'switch_fallback' ||
      (typeof input.model === 'string' &&
        typeof input.nextModel === 'string' &&
        input.nextModel !== '' &&
        input.nextModel !== input.model);
    if (switched) record.fallbackSwitchCount += 1;
  }

  private scopedRecords(filter: (record: MetricsRecord) => boolean): MetricsRecord[] {
    return [
      ...this.tasks.values(),
      ...this.batchRecords.values(),
      ...this.parentRecords.values(),
    ].filter(filter);
  }

  getTaskSummary(taskId: string): OrchestrationSummary {
    const id = requireId(taskId, 'taskId');
    const record = this.tasks.get(id);
    return summarize(record ? [record] : [], {
      taskId: id,
      ...(record?.parentThreadId ? {parentThreadId: record.parentThreadId} : {}),
      ...(record?.batchId ? {batchId: record.batchId} : {}),
    });
  }

  getBatchSummary(batchId: string): OrchestrationSummary {
    const id = requireId(batchId, 'batchId');
    return summarize(this.scopedRecords(record => record.batchId === id), {batchId: id});
  }

  getParentSummary(parentThreadId: string): OrchestrationSummary {
    const id = requireId(parentThreadId, 'parentThreadId');
    return summarize(this.scopedRecords(record => record.parentThreadId === id), {
      parentThreadId: id,
    });
  }

  /** Plain JSON-safe snapshot; restore with fromSnapshot() or restore(). */
  toSnapshot(): OrchestrationMetricsSnapshot {
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      tasks: [...this.tasks.values()].map(record => cloneRecord(record) as MetricsRecord & {taskId: string}),
      batchRecords: [...this.batchRecords.values()].map(cloneRecord),
      parentRecords: [...this.parentRecords.values()].map(cloneRecord),
    };
  }

  toJSON(): OrchestrationMetricsSnapshot {
    return this.toSnapshot();
  }

  /** Replace all state from a snapshot produced by toSnapshot(). */
  restore(snapshot: OrchestrationMetricsSnapshot): void {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new TypeError('snapshot must be an object produced by toSnapshot()');
    }
    if (snapshot.version !== 1) throw new TypeError(`unsupported metrics snapshot version: ${String(snapshot.version)}`);
    const tasks = new Map<string, MetricsRecord>();
    for (const [index, value] of (snapshot.tasks ?? []).entries()) {
      const record = validateRecord(value, `tasks[${index}]`);
      const taskId = requireId(record.taskId, `tasks[${index}].taskId`);
      tasks.set(taskId, record);
    }
    const batches = new Map<string, MetricsRecord>();
    for (const [index, value] of (snapshot.batchRecords ?? []).entries()) {
      const record = validateRecord(value, `batchRecords[${index}]`);
      batches.set(requireId(record.batchId, `batchRecords[${index}].batchId`), record);
    }
    const parents = new Map<string, MetricsRecord>();
    for (const [index, value] of (snapshot.parentRecords ?? []).entries()) {
      const record = validateRecord(value, `parentRecords[${index}]`);
      parents.set(record.parentThreadId, record);
    }
    this.tasks = tasks;
    this.batchRecords = batches;
    this.parentRecords = parents;
  }

  static fromSnapshot(snapshot: OrchestrationMetricsSnapshot): OrchestrationMetricsTracker {
    return new OrchestrationMetricsTracker(snapshot);
  }
}
