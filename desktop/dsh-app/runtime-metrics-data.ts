/**
 * Runtime-metrics data layer for the gateway adapter (pure TypeScript, no I/O).
 *
 * Three scopes are kept strictly apart, each with its own source, because the
 * DSH client renders them in different places and none may borrow another's
 * numbers:
 *
 * 1. Per-turn actual usage — the `TurnUsagePanel` pill. Source: a per-request
 *    bucket sample for one specific turn (`turnUsageSampleFromCounts`), or a
 *    cumulative delta proven to span exactly one turn
 *    (`turnUsageSampleFromDelta`). The client rejects a sample whose buckets
 *    do not reconcile with its total (`normalizeUsage` in the pinned bundle),
 *    so unprovable samples are `undefined` and the panel stays hidden.
 * 2. Session cumulative usage — the composer `UsagePill`. Source: the latest
 *    cumulative snapshot from `GET /api/usage?threadId=…&tokensOnly=1`
 *    (`sessionUsageFromCumulative`), refreshed on `usage.updated`.
 * 3. Session timing/rate — the activity pill. Source: wire-event times the
 *    adapter itself emits (step start, first streamed chunk, assistant
 *    completion, tool call/result). TTFT and decode are separate aggregates
 *    over steps that actually recorded the needed timestamps; output tokens
 *    come from usage samples, never from text length.
 *
 * Cache accounting (provider bucket dialects). Gateway `tokens` shapes:
 * codex carries `input` including `cached` (total = input + output); the
 * claude/agy/opencode/commandcode/pi ACP path folds cached + cache-write
 * into `input` as well and marks `cacheAccounting: 'in-input'`; pi's native
 * file reader and agy's generation reader already return prompt-inclusive
 * `input`. DeepSeek/Grok/Hermes ACP rows keep `input` uncached-only. Callers
 * pass the dialect explicitly (`cacheAccountingForHarness` encodes the known
 * mapping); when it is unknown and cache buckets are non-zero, normalization
 * returns `undefined` rather than guessing a split.
 *
 * Global (all-sessions) token total is *selected*, not computed here:
 * `globalUsageFromStatistics` reads `totals.total` from the management
 * statistics response the gateway already serves at
 * `GET /api/mobile-management/statistics/tokens?source=all&range=week…`
 * (which proxies the local console's windowed totals; Android/Web use the
 * same underlying totals). The adapter/main-process side only needs to
 * allowlist that one GET route, fetch it lazily (it is server-cached), map
 * `days` through `globalRangeForDays`, and attach the result as
 * `tokenUsage.globalUsage`. No history is rescanned from this module.
 *
 * Adapter integration (next phase, signatures are final):
 * - Construct one `RuntimeMetricsTracker` per transport; call
 *   `setAccounting(threadId, cacheAccountingForHarness(thread.harness))`
 *   when the thread row is known.
 * - In `convert`: `turn.started`/`user.message` → `onTurnStarted`;
 *   `step/start` emission → `onStepStarted`; first non-empty text/reasoning
 *   chunk or `tool.started` in a step → `onFirstToken`;
 *   `tool.started`/`tool.completed` → `onToolStarted/onToolCompleted` and
 *   the wire builders below; `assistant/message` flush → `onStepCompleted`
 *   (output tokens from this step's sample when known) then `closeStep`;
 *   `turn.completed` → `onTurnCompleted`, then fetch cumulative tokens,
 *   then flush with `turnUsage(threadId, turnId)` attached as `data.usage`.
 * - In `fetchTokenUsage`: replace the hand-rolled bucket math with
 *   `onCumulativeSnapshot(threadId, tokens, atMs)` and serve
 *   `sessionUsage(threadId)` in the `tokenUsage` projection.
 * - In `sessionStatsOf`: return `tracker.sessionStats(threadId)` wholesale
 *   (its ttft/decode fields are absent, not zero, when unmeasured).
 * - Multi-tool turn order: step/start → first token → tool/call(s) →
 *   tool/result(s) → assistant/message (tool-call blocks) → step/end →
 *   (next step…) → turn/end. Each step ends with exactly one sampled
 *   assistant/message or the client discards the whole turn panel.
 */

/** Provider prompt-bucket dialect: whether `input` already includes cache reads. */
export type CacheAccounting = 'input-includes-cached' | 'disjoint' | 'unknown'

/** Raw cumulative (or per-request) token counts as gateway `tokens` objects carry them. Null = unreported. */
export interface ProviderTokenCounts {
  input?: number | null
  cached?: number | null
  cacheWrite?: number | null
  output?: number | null
  reasoning?: number | null
  total?: number | null
  last?: number | null
  context?: number | null
  contextWindow?: number | null
  cacheAccounting?: string | null
}

/** DSH `tokenUsage` projection value (session cumulative). Optional fields are reported-only. */
export interface SessionTokenUsage {
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens?: number
  outputTokens: number
  reasoningTokens?: number
}

/**
 * DSH `assistant/message` `data.usage` sample (per-turn actual).
 * Mirrors the pinned client's `normalizeUsage` input exactly: `inputTokens`
 * is uncached input, and `totalTokens` is always present and reconciled.
 */
export interface TurnUsageSample {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** DSH `sessionStats` projection value. TTFT/decode fields are absent when unmeasured, never 0. */
export interface SessionStats {
  turns: number
  steps: number
  llmMs: number
  toolMs: number
  ttftMs?: number
  ttftSteps?: number
  decodeMs?: number
  decodeTokens?: number
}

/** Optional `tokenUsage.globalUsage` extension: all-sessions total over a trailing window. */
export interface GlobalUsageSnapshot {
  totalTokens: number
  days: number
  updatedAt?: number
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function countOf(value: unknown): number | undefined {
  return isCount(value) ? value : undefined
}

/**
 * Known gateway cache dialect per harness (see module header). Harnesses
 * whose rows keep uncached `input` separate are `disjoint`; everything the
 * gateway already folds to prompt-inclusive input is
 * `input-includes-cached`. Unknown harnesses stay `unknown` (normalization
 * hides non-zero cache splits instead of guessing).
 */
export function cacheAccountingForHarness(harness: string): CacheAccounting {
  switch (harness) {
    case 'codex':
    case 'claude':
    case 'antigravity':
    case 'agy-desktop':
    case 'agy':
    case 'opencode':
    case 'commandcode':
    case 'pi':
    case 'zcode':
      return 'input-includes-cached'
    case 'deepseek':
    case 'grok':
    case 'hermes':
      return 'disjoint'
    default:
      return 'unknown'
  }
}

function resolveAccounting(counts: ProviderTokenCounts, accounting: CacheAccounting): CacheAccounting {
  if (accounting !== 'unknown') return accounting
  if (counts.cacheAccounting === 'in-input') return 'input-includes-cached'
  return 'unknown'
}

interface NormalizedCounts {
  uncached: number
  cached: number
  cacheWrite?: number
  output: number
  reasoning?: number
  /** Exact prompt+output total when provable from the reported numbers. */
  total?: number
}

/**
 * Normalize one provider-shaped count set into disjoint DSH buckets.
 * Returns undefined when a required bucket is unreported or the reported
 * total contradicts the buckets under the declared dialect. `cacheWrite`
 * is only carried in disjoint mode (in-input rows already fold it into
 * `input`); in disjoint mode it may be recovered as the residual of a
 * reported total. Reasoning is dropped (not fatal) when unreported or
 * larger than output, mirroring the client's tolerance.
 */
function normalizeCounts(counts: ProviderTokenCounts, accountingArg: CacheAccounting): NormalizedCounts | undefined {
  const input = countOf(counts.input)
  const cached = countOf(counts.cached)
  const output = countOf(counts.output)
  if (input === undefined || cached === undefined || output === undefined) return undefined
  const accountedCacheWrite = countOf(counts.cacheWrite)
  const total = countOf(counts.total)
  const reasoningRaw = countOf(counts.reasoning)
  const reasoning = reasoningRaw !== undefined && reasoningRaw <= output ? reasoningRaw : undefined
  const accounting = resolveAccounting(counts, accountingArg)

  if (accounting === 'input-includes-cached') {
    if (cached > input) return undefined
    if (total !== undefined && total !== input + output) return undefined
    return {
      uncached: input - cached,
      cached,
      output,
      ...(reasoning !== undefined ? { reasoning } : {}),
      total: input + output,
    }
  }
  if (accounting === 'disjoint') {
    let cacheWrite = accountedCacheWrite
    if (cacheWrite === undefined && total !== undefined) {
      const residual = total - input - cached - output
      if (residual < 0) return undefined
      cacheWrite = residual
    }
    if (cacheWrite !== undefined && total !== undefined && total !== input + cached + cacheWrite + output) return undefined
    return {
      uncached: input,
      cached,
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      output,
      ...(reasoning !== undefined ? { reasoning } : {}),
      // Exact when every prompt bucket is known (reported or residual-derived).
      ...(cacheWrite !== undefined ? { total: input + cached + cacheWrite + output } : {}),
    }
  }
  // Unknown dialect: only safe when there is no cache split to disagree on.
  if (cached !== 0 || (accountedCacheWrite !== undefined && accountedCacheWrite !== 0)) return undefined
  if (total !== undefined && total !== input + output) return undefined
  return { uncached: input, cached, output, ...(reasoning !== undefined ? { reasoning } : {}), total: input + output }
}

/**
 * Session-cumulative `tokenUsage` value from one cumulative snapshot.
 * Undefined (pill hidden) when input/cached/output are not all reported or
 * the buckets contradict the reported total. `cacheWriteTokens` is omitted
 * when the dialect folds it into input or the gateway does not report it.
 */
export function sessionUsageFromCumulative(counts: ProviderTokenCounts, accounting: CacheAccounting = 'unknown'): SessionTokenUsage | undefined {
  const normalized = normalizeCounts(counts, accounting)
  if (!normalized) return undefined
  return {
    uncachedInputTokens: normalized.uncached,
    cacheReadTokens: normalized.cached,
    ...(normalized.cacheWrite !== undefined ? { cacheWriteTokens: normalized.cacheWrite } : {}),
    outputTokens: normalized.output,
    ...(normalized.reasoning !== undefined ? { reasoningTokens: normalized.reasoning } : {}),
  }
}

/**
 * Per-turn sample from one request's actual provider counts. Requires an
 * exact total (reported, or derivable because every prompt bucket is
 * known); otherwise the client would present a partial sum as the turn
 * total, so the sample is withheld.
 */
export function turnUsageSampleFromCounts(counts: ProviderTokenCounts, accounting: CacheAccounting = 'unknown'): TurnUsageSample | undefined {
  const normalized = normalizeCounts(counts, accounting)
  if (!normalized || normalized.total === undefined) return undefined
  return {
    inputTokens: normalized.uncached,
    outputTokens: normalized.output,
    totalTokens: normalized.total,
    ...(normalized.cached !== undefined ? { cacheReadTokens: normalized.cached } : {}),
    ...(normalized.cacheWrite !== undefined ? { cacheWriteTokens: normalized.cacheWrite } : {}),
    ...(normalized.reasoning !== undefined ? { reasoningTokens: normalized.reasoning } : {}),
  }
}

function deltaCounts(before: ProviderTokenCounts, after: ProviderTokenCounts): ProviderTokenCounts | undefined {
  const keys = ['input', 'cached', 'output'] as const
  const delta: ProviderTokenCounts = {}
  for (const key of keys) {
    const b = countOf(before[key])
    const a = countOf(after[key])
    if (b === undefined || a === undefined || a < b) return undefined
    delta[key] = a - b
  }
  for (const key of ['cacheWrite', 'reasoning', 'total'] as const) {
    const b = countOf(before[key])
    const a = countOf(after[key])
    if (b !== undefined && a !== undefined) {
      if (a < b) return undefined
      delta[key] = a - b
    }
  }
  return delta
}

/**
 * Per-turn sample derived as the difference of two cumulative snapshots.
 * The caller (tracker) guarantees the snapshots bracket exactly one turn;
 * this function only proves the arithmetic (monotonic, reconciled total).
 */
export function turnUsageSampleFromDelta(before: ProviderTokenCounts, after: ProviderTokenCounts, accounting: CacheAccounting = 'unknown'): TurnUsageSample | undefined {
  const delta = deltaCounts(before, after)
  if (!delta) return undefined
  return turnUsageSampleFromCounts(delta, accounting)
}

/** Client-side acceptance rules for a turn sample (mirrors bundle `normalizeUsage`). */
export function isValidTurnUsageSample(sample: unknown): sample is TurnUsageSample {
  if (!sample || typeof sample !== 'object') return false
  const s = sample as Record<string, unknown>
  if (!isCount(s.inputTokens) || !isCount(s.outputTokens) || !isCount(s.totalTokens)) return false
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (s[key] !== undefined && !isCount(s[key])) return false
  }
  if (isCount(s.reasoningTokens) && s.reasoningTokens > s.outputTokens) return false
  const knownPrompt = s.inputTokens + (isCount(s.cacheReadTokens) ? s.cacheReadTokens : 0) + (isCount(s.cacheWriteTokens) ? s.cacheWriteTokens : 0)
  const exactPrompt = s.totalTokens - s.outputTokens
  if (!isCount(exactPrompt) || exactPrompt < knownPrompt) return false
  if (isCount(s.cacheReadTokens) && isCount(s.cacheWriteTokens) && exactPrompt !== knownPrompt) return false
  return true
}

interface StepRec {
  step: number
  startedAtMs?: number
  firstTokenAtMs?: number
  completedAtMs?: number
  outputTokens?: number
  toolMs: number
}

interface TurnRec {
  turnId: string
  startedAtMs?: number
  completedAtMs?: number
  startSerial?: number
  baselineSnapshotId: number | null
  baselineStamp: number
  baselineCounts?: ProviderTokenCounts
  actual?: TurnUsageSample
  derived?: TurnUsageSample
  deltaAmbiguous: boolean
  steps: Map<number, StepRec>
}

interface SnapshotRec {
  id: number
  atMs: number
  counts: ProviderTokenCounts
  /** Turn-start serial at arrival, for single-turn bracketing. */
  stamp: number
  /** True when no turn was open at arrival (safe as a delta baseline). */
  cleanBaseline: boolean
}

interface ThreadRec {
  accounting: CacheAccounting
  turns: Map<string, TurnRec>
  turnOrder: string[]
  snapshots: SnapshotRec[]
  nextSnapshotId: number
  latestSession?: SessionTokenUsage
  openTools: Map<string, { turnId: string; step: number; startedAtMs: number }>
  toolMs: number
  serial: number
}

export interface RuntimeMetricsTrackerOptions {
  /** Completed turn records retained per thread (oldest evicted). */
  maxTurnsPerThread?: number
  /** Cumulative snapshots retained per thread. */
  maxSnapshotsPerThread?: number
}

/**
 * Per-thread small state record: turn/step timing, tool durations, cumulative
 * snapshots, and per-turn usage resolution. Methods are called in wire
 * order; call order (not wall-clock comparison) decides snapshot bracketing,
 * so late snapshots can resolve a just-completed turn but never leak usage
 * across a turn boundary.
 */
export class RuntimeMetricsTracker {
  private readonly threads = new Map<string, ThreadRec>()
  private readonly maxTurns: number
  private readonly maxSnapshots: number

  constructor(options: RuntimeMetricsTrackerOptions = {}) {
    this.maxTurns = options.maxTurnsPerThread ?? 32
    this.maxSnapshots = options.maxSnapshotsPerThread ?? 64
  }

  private thread(threadId: string): ThreadRec {
    let rec = this.threads.get(threadId)
    if (!rec) {
      rec = {
        accounting: 'unknown',
        turns: new Map(),
        turnOrder: [],
        snapshots: [],
        nextSnapshotId: 0,
        openTools: new Map(),
        toolMs: 0,
        serial: 0,
      }
      this.threads.set(threadId, rec)
    }
    return rec
  }

  /** Declare the thread's cache dialect (from its harness or its tokens' own marker). */
  setAccounting(threadId: string, accounting: CacheAccounting): void {
    this.thread(threadId).accounting = accounting
  }

  deleteThread(threadId: string): void {
    this.threads.delete(threadId)
  }

  private turn(rec: ThreadRec, turnId: string, create: boolean): TurnRec | undefined {
    let turn = rec.turns.get(turnId)
    if (!turn && create) {
      // Only a snapshot taken between turns may baseline a delta; a mid-turn
      // snapshot would fold the previous turn's tail into this turn's sample.
      const latest = rec.snapshots.at(-1)
      const baseline = latest?.cleanBaseline ? latest : undefined
      turn = {
        turnId,
        baselineSnapshotId: baseline?.id ?? null,
        baselineStamp: baseline?.stamp ?? -1,
        ...(baseline ? { baselineCounts: { ...baseline.counts } } : {}),
        deltaAmbiguous: false,
        steps: new Map(),
      }
      rec.turns.set(turnId, turn)
      rec.turnOrder.push(turnId)
      while (rec.turnOrder.length > this.maxTurns) {
        const evicted = rec.turnOrder.shift()
        if (evicted !== undefined && evicted !== turnId) rec.turns.delete(evicted)
      }
    }
    return turn
  }

  private step(turn: TurnRec, step: number, create: boolean): StepRec | undefined {
    let rec = turn.steps.get(step)
    if (!rec && create) {
      rec = { step, toolMs: 0 }
      turn.steps.set(step, rec)
    }
    return rec
  }

  onTurnStarted(threadId: string, turnId: string, atMs: number): void {
    const rec = this.thread(threadId)
    const turn = this.turn(rec, turnId, true)
    if (!turn) return
    if (turn.startedAtMs === undefined) {
      turn.startedAtMs = atMs
      turn.startSerial = ++rec.serial
    }
  }

  onTurnCompleted(threadId: string, turnId: string, atMs: number): void {
    const turn = this.turn(this.thread(threadId), turnId, true)
    if (turn && turn.completedAtMs === undefined) turn.completedAtMs = atMs
  }

  onStepStarted(threadId: string, turnId: string, step: number, atMs: number): void {
    const turn = this.turn(this.thread(threadId), turnId, true)
    if (!turn) return
    const rec = this.step(turn, step, true)
    if (rec && rec.startedAtMs === undefined) rec.startedAtMs = atMs
  }

  /** First visible token of a step (first non-empty text/reasoning chunk or tool call). */
  onFirstToken(threadId: string, turnId: string, step: number, atMs: number): void {
    const turn = this.turn(this.thread(threadId), turnId, true)
    if (!turn) return
    const rec = this.step(turn, step, true)
    if (rec && rec.firstTokenAtMs === undefined) rec.firstTokenAtMs = atMs
  }

  onStepCompleted(threadId: string, turnId: string, step: number, atMs: number, outputTokens?: number): void {
    const turn = this.turn(this.thread(threadId), turnId, true)
    if (!turn) return
    const rec = this.step(turn, step, true)
    if (!rec) return
    if (rec.completedAtMs === undefined) rec.completedAtMs = atMs
    if (rec.outputTokens === undefined && isCount(outputTokens)) rec.outputTokens = outputTokens
  }

  onToolStarted(threadId: string, turnId: string, step: number, callId: string, atMs: number): void {
    const rec = this.thread(threadId)
    rec.openTools.set(callId, { turnId, step, startedAtMs: atMs })
  }

  onToolCompleted(threadId: string, turnId: string, step: number, callId: string, atMs: number): void {
    const rec = this.thread(threadId)
    const open = rec.openTools.get(callId)
    if (!open) return
    rec.openTools.delete(callId)
    const duration = Math.max(0, atMs - open.startedAtMs)
    rec.toolMs += duration
    const turn = this.turn(rec, open.turnId, false)
    const stepRec = turn ? this.step(turn, open.step, true) : undefined
    if (stepRec) stepRec.toolMs += duration
  }

  /**
   * Record one cumulative snapshot (e.g. from a `tokensOnly` fetch). Updates
   * the session-cumulative value and attempts delta resolution: the snapshot
   * resolves a turn only when that turn is the sole completed turn since the
   * immediately preceding snapshot and its baseline is that snapshot.
   * Returns the current session usage (previous kept when this snapshot is
   * unusable).
   */
  onCumulativeSnapshot(threadId: string, counts: ProviderTokenCounts, atMs: number): SessionTokenUsage | undefined {
    const rec = this.thread(threadId)
    const accounting = resolveAccounting(counts, rec.accounting)
    const session = sessionUsageFromCumulative(counts, accounting)
    if (session) rec.latestSession = session
    const cleanBaseline = ![...rec.turns.values()].some(turn => turn.startedAtMs !== undefined && turn.completedAtMs === undefined)
    const snapshot: SnapshotRec = { id: ++rec.nextSnapshotId, atMs, counts: { ...counts }, stamp: rec.serial, cleanBaseline }
    rec.snapshots.push(snapshot)
    while (rec.snapshots.length > this.maxSnapshots) rec.snapshots.shift()
    // Delta resolution: a completed turn derives from its own clean baseline
    // to this snapshot when it is the only turn started since that baseline.
    // Snapshots taken mid-turn are harmless intermediates (the baseline, not
    // the previous snapshot, anchors the delta); a zero delta means the
    // counts have not caught up yet, so resolution waits for the next one.
    for (const turn of [...rec.turns.values()]) {
      if (!turn.baselineCounts || turn.completedAtMs === undefined || turn.actual || turn.derived || turn.deltaAmbiguous) continue
      const startedAfter = [...rec.turns.values()].filter(other =>
        other.startSerial !== undefined && other.startSerial > turn.baselineStamp && other.startSerial <= snapshot.stamp)
      if (startedAfter.length !== 1 || startedAfter[0] !== turn) {
        turn.deltaAmbiguous = true
        continue
      }
      const derived = turnUsageSampleFromDelta(turn.baselineCounts, counts, accounting)
      if (derived && derived.totalTokens > 0) {
        turn.derived = derived
        this.attachSampleOutput(turn, derived)
      } else if (derived) {
        // Zero delta: counts have not caught up with this turn yet.
        continue
      } else {
        turn.deltaAmbiguous = true
      }
    }
    return rec.latestSession
  }

  /**
   * Record a per-request actual usage sample for one turn (provider counts).
   * Takes precedence over any delta-derived sample. Returns the stored
   * client-shaped sample, or undefined when the counts cannot reconcile.
   */
  onTurnUsage(threadId: string, turnId: string, counts: ProviderTokenCounts): TurnUsageSample | undefined {
    const rec = this.thread(threadId)
    const accounting = resolveAccounting(counts, rec.accounting)
    const sample = turnUsageSampleFromCounts(counts, accounting)
    if (!sample) return undefined
    const turn = this.turn(rec, turnId, true)
    if (!turn) return undefined
    turn.actual = sample
    this.attachSampleOutput(turn, sample)
    return sample
  }

  private attachSampleOutput(turn: TurnRec, sample: TurnUsageSample): void {
    if (turn.steps.size !== 1) return
    const only = [...turn.steps.values()][0]!
    if (only.outputTokens === undefined) only.outputTokens = sample.outputTokens
  }

  /** Resolved per-turn sample for the wire event: actual beats derived; unresolved stays undefined. */
  turnUsage(threadId: string, turnId: string): TurnUsageSample | undefined {
    const turn = this.threads.get(threadId)?.turns.get(turnId)
    return turn?.actual ?? turn?.derived
  }

  sessionUsage(threadId: string): SessionTokenUsage | undefined {
    return this.threads.get(threadId)?.latestSession
  }

  /**
   * Session stats for the activity pill. TTFT/decode fields are present only
   * when at least one step measured them. Decode additionally requires the
   * step to have executed no tools: with the adapter's single wire step per
   * turn, tool execution time sits inside the first-token→completion window
   * and per-request output tokens are not separable, so such steps are
   * skipped entirely rather than reporting a blended, understated rate.
   * Pure-generation steps (no tools) pair their window with their own
   * sampled output tokens exactly.
   */
  sessionStats(threadId: string): SessionStats {
    const rec = this.threads.get(threadId)
    if (!rec) return { turns: 0, steps: 0, llmMs: 0, toolMs: 0 }
    let steps = 0
    let llmMs = 0
    let ttftMs = 0
    let ttftSteps = 0
    let decodeMs = 0
    let decodeTokens = 0
    for (const turn of rec.turns.values()) {
      for (const step of turn.steps.values()) {
        steps += 1
        if (step.startedAtMs !== undefined && step.completedAtMs !== undefined) {
          llmMs += Math.max(0, step.completedAtMs - step.startedAtMs)
        }
        if (step.startedAtMs !== undefined && step.firstTokenAtMs !== undefined) {
          ttftMs += Math.max(0, step.firstTokenAtMs - step.startedAtMs)
          ttftSteps += 1
        }
        if (step.firstTokenAtMs !== undefined && step.completedAtMs !== undefined && step.outputTokens !== undefined && step.toolMs === 0) {
          decodeMs += Math.max(0, step.completedAtMs - step.firstTokenAtMs)
          decodeTokens += step.outputTokens
        }
      }
    }
    return {
      turns: rec.turnOrder.length,
      steps,
      llmMs,
      toolMs: rec.toolMs,
      ...(ttftSteps > 0 ? { ttftMs, ttftSteps } : {}),
      ...(decodeMs > 0 && decodeTokens > 0 ? { decodeMs, decodeTokens } : {}),
    }
  }
}

const KNOWN_TOOL_NAMES = new Set([
  'bash', 'pwsh', 'read', 'read_image', 'web_fetch', 'web_search', 'grep', 'glob',
  'write', 'edit', 'apply_patch', 'run_code',
])

const TOOL_NAME_ALIASES: Record<string, string> = {
  exec_command: 'bash',
  run_command: 'bash',
  exec: 'bash',
  shell: 'bash',
  powershell: 'pwsh',
  webfetch: 'web_fetch',
  websearch: 'web_search',
  view_image: 'read_image',
  imageview: 'read_image',
  applypatch: 'apply_patch',
  read_file: 'read',
  read_text_file: 'read',
  view_file: 'read',
  write_file: 'write',
  create_file: 'write',
  write_to_file: 'write',
  edit_file: 'edit',
  sed_file: 'edit',
  search_replace: 'edit',
  notebook_edit: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  multi_edit: 'edit',
  multiedit: 'edit',
  grep_search: 'grep',
}

/**
 * Canonical DSH wire tool name: lowercase, namespace tail after the last
 * dot (`functions.exec` → `bash`), gateway aliases mapped to the names the
 * DSH tool tables classify. Unknown names keep their original spelling.
 */
export function canonicalToolName(rawName: string): string {
  const trimmed = rawName.trim()
  const tail = trimmed.toLowerCase().split('.').at(-1) ?? trimmed.toLowerCase()
  const alias = TOOL_NAME_ALIASES[tail]
  if (alias) return alias
  if (KNOWN_TOOL_NAMES.has(tail)) return tail
  return trimmed
}

/**
 * `tool/call` arguments as the JSON string the DSH tool cards parse.
 * Object args and JSON-object strings pass through (compactified); the two
 * gateway plain-text conventions are wrapped into the argument objects the
 * cards read — a bare command string for bash-like tools, and patch text
 * for `apply_patch`. Other plain text is preserved verbatim.
 */
export function toolArgumentsString(name: string, args: unknown, detail?: string): string {
  const canonical = canonicalToolName(name)
  const wrapPlain = (text: string): string => {
    if (canonical === 'bash') return JSON.stringify({ command: text })
    if (canonical === 'apply_patch' && text.trimStart().startsWith('*** Begin Patch')) return JSON.stringify({ input: text })
    return text
  }
  if (typeof args === 'string' && args.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(args)
      if (parsed && typeof parsed === 'object') return JSON.stringify(parsed)
    } catch { /* plain text below */ }
    return wrapPlain(args)
  }
  if (args && typeof args === 'object') {
    try { return JSON.stringify(args) } catch { return '' }
  }
  const text = typeof detail === 'string' ? detail : ''
  if (text.trim() === '') return typeof args === 'string' ? args : ''
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return JSON.stringify(parsed)
  } catch { /* plain text below */ }
  return wrapPlain(text)
}

/** DSH `tool/call` event data. */
export interface ToolCallWireData {
  turn: number
  step: number
  callId: string
  name: string
  arguments: string
}

/** Command text from a shell-call source value: a plain command string, or a Codex argv array joined the way the shell received it. */
function commandTextOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts = value.filter((part): part is string => typeof part === 'string' && part !== '')
    return parts.join(' ')
  }
  return ''
}

const SHELL_COMMAND_KEYS = ['command', 'cmd', 'CommandLine', 'command_line'] as const

/** The executed command inside one parsed shell argument object, across harness key spellings (DSH `command`, Codex exec `cmd`, AGY `CommandLine`). */
function shellCommandFromObject(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const record = value as Record<string, unknown>
  for (const key of SHELL_COMMAND_KEYS) {
    const text = commandTextOf(record[key])
    if (text.trim() !== '') return text
  }
  return ''
}

function shellCommandFromDetail(detail: string | undefined): string {
  if (typeof detail !== 'string' || detail.trim() === '') return ''
  try {
    const parsed: unknown = JSON.parse(detail)
    if (parsed && typeof parsed === 'object') return shellCommandFromObject(parsed)
    if (typeof parsed === 'string') return parsed
    return ''
  } catch { /* plain command text below */ }
  return detail
}

/**
 * Parse one JS string/template literal at `start` (after optional
 * `String.raw`). Returns the literal text plus the index just past it.
 * Template interpolations are kept verbatim (their source stays visible);
 * the caller preserves the full wrapper script alongside, so an
 * interpolated command never loses its original form. `raw` templates
 * (String.raw) keep backslash sequences as authored.
 */
function parseJsLiteral(text: string, start: number): { value: string; end: number } | undefined {
  let i = start
  while (i < text.length && /\s/.test(text[i])) i++
  let raw = false
  const rawTag = /^String\s*\.\s*raw\s*/.exec(text.slice(i))
  if (rawTag) { raw = true; i += rawTag[0].length }
  const quote = text[i]
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined
  if (quote === '"' || quote === "'") {
    let j = i + 1
    while (j < text.length) {
      const ch = text[j]
      if (ch === '\\') { j += 2; continue }
      if (ch === quote) break
      if (ch === '\n') return undefined
      j++
    }
    if (j >= text.length) return undefined
    const slice = text.slice(i, j + 1)
    if (quote === '"') {
      try { return { value: JSON.parse(slice) as string, end: j + 1 } } catch { /* manual decode below */ }
    }
    const value = slice.slice(1, -1).replace(/\\(.)/gs, (_m, ch: string) =>
      ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch)
    return { value, end: j + 1 }
  }
  // Template literal.
  let j = i + 1
  let value = ''
  while (j < text.length) {
    const ch = text[j]
    if (ch === '\\') {
      const next = text[j + 1] ?? ''
      if (raw && next !== '`' && next !== '$') value += ch
      if (next === 'n' && !raw) value += '\n'
      else if (next === 'r' && !raw) value += '\r'
      else if (next === 't' && !raw) value += '\t'
      else if (next !== '') value += next
      j += 2
      continue
    }
    if (ch === '`') return { value, end: j + 1 }
    if (ch === '$' && text[j + 1] === '{') {
      // Keep the interpolation source verbatim, balancing nested braces and
      // skipping nested literals so their braces do not end it early.
      let depth = 1
      let k = j + 2
      while (k < text.length && depth > 0) {
        const inner = text[k]
        if (inner === '"' || inner === "'" || inner === '`') {
          const nested = parseJsLiteral(text, k)
          if (!nested) return undefined
          k = nested.end
          continue
        }
        if (inner === '{') depth++
        else if (inner === '}') depth--
        k++
      }
      if (depth !== 0) return undefined
      value += text.slice(j, k)
      j = k
      continue
    }
    value += ch
    j++
  }
  return undefined
}

const JS_IDENT = '[A-Za-z_$][\\w$]*'

/** First literal element of the array literal assigned to `name` (index selects). */
function arrayLiteralElement(text: string, name: string, before: number, index: number, depth: number): string {
  if (depth > 3) return ''
  const assign = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*\\[`).exec(text.slice(0, before))
  if (!assign) return ''
  let i = assign.index + assign[0].length
  let current = -1
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) i++
    if (i >= text.length || text[i] === ']') return ''
    const literal = parseJsLiteral(text, i)
    let element = ''
    if (literal) {
      element = literal.value
      i = literal.end
    } else {
      const ident = new RegExp(`^${JS_IDENT}`).exec(text.slice(i))
      if (!ident) return ''
      element = resolveJsIdentifier(text, ident[0], i, depth + 1)
      i += ident[0].length
    }
    current++
    if (current === index) return element
    // Skip the remainder of this element up to its top-level comma.
    let level = 0
    while (i < text.length) {
      const ch = text[i]
      if (ch === '"' || ch === "'" || ch === '`') {
        const nested = parseJsLiteral(text, i)
        if (!nested) return ''
        i = nested.end
        continue
      }
      if (ch === '[' || ch === '{' || ch === '(') level++
      else if (ch === ']' || ch === '}' || ch === ')') { if (level === 0) break; level-- }
      else if (ch === ',' && level === 0) break
      i++
    }
    if (text[i] === ']') return ''
  }
  return ''
}

/** Resolve an identifier holding a command literal (assignment or for-of over an array). */
function resolveJsIdentifier(text: string, name: string, before: number, depth = 0): string {
  if (depth > 3 || !name) return ''
  const head = text.slice(0, before)
  const assign = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*`).exec(head)
  if (assign) {
    const at = assign.index + assign[0].length
    if (text[at] === '[') return arrayLiteralElement(text, name, before, 0, depth)
    const literal = parseJsLiteral(text, at)
    if (literal) return literal.value
    const ident = new RegExp(`^${JS_IDENT}`).exec(text.slice(at))
    if (ident) return resolveJsIdentifier(text, ident[0], at, depth + 1)
  }
  const loop = new RegExp(`for\\s*\\(\\s*(?:const|let|var)?\\s*${name}\\s+of\\s+(${JS_IDENT})`).exec(head)
  if (loop) return arrayLiteralElement(text, loop[1], before, 0, depth + 1)
  return ''
}

/**
 * The executed shell command inside a Codex `exec` wrapper script
 * (`functions.exec`): the `cmd` of its `tools.exec_command({...})` calls,
 * across the spellings authors actually write — quoted strings,
 * String.raw/template literals, and identifiers bound to those literals
 * (directly or through a for-of array). Returns the first call's command;
 * the wrapper script itself stays in the expanded body (see toolCallWire).
 */
function shellCommandFromExecWrapper(text: string): string {
  if (!text.includes('exec_command')) return ''
  const callRe = /exec_command\s*\(/g
  let call: RegExpExecArray | null
  while ((call = callRe.exec(text)) !== null) {
    const searchFrom = call.index + call[0].length
    const rest = text.slice(searchFrom, searchFrom + 20000)
    const nextCall = rest.search(/exec_command\s*\(/)
    const windowText = nextCall >= 0 ? rest.slice(0, nextCall) : rest
    const cmdMatch = /\bcmd\s*:/.exec(windowText)
    if (!cmdMatch) {
      // Shorthand property ({cmd}) — the identifier itself is the value.
      const shorthand = /\bcmd(?=\s*[,}])/.exec(windowText)
      if (!shorthand) continue
      const value = resolveJsIdentifier(text, 'cmd', searchFrom + shorthand.index)
      if (value.trim() !== '') return value
      continue
    }
    const at = searchFrom + cmdMatch.index + cmdMatch[0].length
    const literal = parseJsLiteral(text, at)
    if (literal && literal.value.trim() !== '') return literal.value
    const ident = new RegExp(`^(${JS_IDENT})(?:\\s*\\[\\s*(\\d+)\\s*\\])?`).exec(text.slice(at).trimStart())
    if (!ident) continue
    const value = ident[2] !== undefined
      ? arrayLiteralElement(text, ident[1], at, Number(ident[2]), 0)
      : resolveJsIdentifier(text, ident[1], at)
    if (value.trim() !== '') return value
  }
  return ''
}

/** Wrapper script carried on a parsed shell argument object (`code`/`input` keys). */
function wrapperTextFromObject(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const record = value as Record<string, unknown>
  for (const key of ['code', 'input']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.includes('exec_command')) return candidate
  }
  return ''
}

const FILE_PATH_KEYS = ['path', 'file_path', 'filePath', 'Path', 'TargetFile', 'AbsolutePath', 'notebook_path'] as const
const FILE_PATH_KEYS_NORMALIZED = new Set(['path', 'filepath', 'targetfile', 'absolutepath', 'notebookpath'])

/**
 * The file a read/write/edit call targets, across harness argument
 * spellings (DSH `path`/`file_path`, Claude `file_path`, AGY/Codex `Path`,
 * `TargetFile`, `AbsolutePath`). Only the first line of a string value is
 * a path; anything else is not a file target.
 */
function filePathFromObject(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const record = value as Record<string, unknown>
  const firstLineOf = (candidate: unknown): string =>
    typeof candidate === 'string' ? candidate.split('\n')[0].trim() : ''
  for (const key of FILE_PATH_KEYS) {
    const path = firstLineOf(record[key])
    if (path !== '') return path
  }
  for (const [key, candidate] of Object.entries(record)) {
    if (!FILE_PATH_KEYS_NORMALIZED.has(key.toLowerCase().replace(/_/g, ''))) continue
    const path = firstLineOf(candidate)
    if (path !== '') return path
  }
  return ''
}

/** First usable path from a summary `files` value (string or string array). */
function filePathFromFiles(files: unknown): string {
  if (typeof files === 'string') return files.split('\n')[0].trim()
  if (!Array.isArray(files)) return ''
  for (const file of files) {
    if (typeof file === 'string' && file.trim() !== '') return file.split('\n')[0].trim()
  }
  return ''
}

export function toolCallWire(input: {
  turn: number
  step: number
  callId: string
  name: string
  args?: unknown
  detail?: string
  command?: unknown
  files?: unknown
  /** Producer marked this started event details-deferred (summary preview only). */
  detailsDeferred?: boolean
}): ToolCallWireData {
  const name = canonicalToolName(input.name)
  let argumentsText = toolArgumentsString(name, input.args, input.detail)
  if (name === 'bash' || name === 'pwsh') {
    // The DSH shell cards read only `command`, but gateway producers spell
    // the executed command `cmd` (Codex exec), `CommandLine` (AGY), an argv
    // array (Codex commandExecution), or carry it on the event's own
    // `command` field / plain-text detail. Normalize every spelling into
    // `command` so the folded row shows the command that actually ran;
    // the original fields stay in the expanded input body.
    let parsed: unknown
    try { parsed = JSON.parse(argumentsText) } catch { parsed = undefined }
    const rawCommand = shellCommandFromObject(parsed)
      || commandTextOf(input.command)
      || shellCommandFromDetail(input.detail)
      || wrapperTextFromObject(parsed)
    let command = rawCommand
    let wrapperCode = ''
    if (rawCommand.includes('exec_command')) {
      // Codex `exec` wrappers carry JS, not the shell text: surface the
      // first exec_command call's actual command as the folded preview
      // and keep the whole wrapper script in the expanded body, so
      // nothing the model ran is hidden behind a truncated JS summary.
      const extracted = shellCommandFromExecWrapper(rawCommand)
      if (extracted.trim() !== '' && extracted.trim() !== rawCommand.trim()) {
        command = extracted
        wrapperCode = rawCommand
      }
    }
    if (command.trim() !== '') {
      const base = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {}
      argumentsText = JSON.stringify({...base, ...(wrapperCode && base.code !== wrapperCode ? { code: wrapperCode } : {}), command})
    }
  }
  if (name === 'apply_patch') {
    // Object-form patches (`{changes:[{path, …}]}`) and deferred history
    // rows carry no patch text for the bundle's patchSummary to parse.
    // Surface the first changed file as `path` (the summary `files` list
    // when present) so the row names an actual file and the built-in
    // fileTargets link can open it; no real patch text is synthesized, so
    // no diff or +/- totals appear without an applied diff.
    let parsed: unknown
    try { parsed = JSON.parse(argumentsText) } catch { parsed = undefined }
    const hasPatchText = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof (parsed as Record<string, unknown>).input === 'string'
      && ((parsed as Record<string, unknown>).input as string).trim() !== ''
    if (!hasPatchText) {
      const paths: string[] = []
      const remember = (candidate: unknown): void => {
        if (typeof candidate !== 'string') return
        const path = candidate.split('\n')[0].trim()
        if (path !== '' && paths.length < 16 && !paths.includes(path)) paths.push(path)
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as Record<string, unknown>).changes)) {
        for (const change of (parsed as Record<string, unknown>).changes as unknown[]) {
          if (change && typeof change === 'object') remember((change as Record<string, unknown>).path)
        }
      }
      if (Array.isArray(input.files)) for (const file of input.files) remember(file)
      else remember(input.files)
      if (paths.length > 0) {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const base = {...(parsed as Record<string, unknown>)}
          if (typeof base.path !== 'string' || base.path.trim() === '') base.path = paths[0]
          argumentsText = JSON.stringify(base)
        } else if (argumentsText.trim() === '') {
          argumentsText = JSON.stringify({ path: paths[0] })
        }
      }
    }
  }
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    // The DSH file cards read only `path`/`file_path`, but gateway producers
    // spell the target `Path`/`TargetFile`/`AbsolutePath` (AGY, Codex) or
    // carry the deferred-history summary path on the event's `files`. Fill
    // whichever of `path`/`file_path` is missing from the other spellings so
    // the built-in row shows the actual file and its openable link; the
    // original fields stay in the expanded input body. No path anywhere
    // keeps the arguments untouched (the row falls back to its title).
    let parsed: unknown
    try { parsed = JSON.parse(argumentsText) } catch { parsed = undefined }
    const path = filePathFromObject(parsed) || filePathFromFiles(input.files)
    if (path !== '' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const base = {...(parsed as Record<string, unknown>)}
      if (typeof base.path !== 'string' || base.path.trim() === '') base.path = path
      if (typeof base.file_path !== 'string' || base.file_path.trim() === '') base.file_path = base.path as string
      argumentsText = JSON.stringify(base)
    } else if (path !== '' && argumentsText.trim() === '') {
      // Deferred history rows carry no arguments at all; the summary path
      // alone becomes the argument object the file cards read.
      argumentsText = JSON.stringify({ path, file_path: path })
    }
  }
  // Deferred placeholders carry a summary preview instead of the real
  // arguments/output: mark the wire arguments so the card knows expanding
  // must fetch the full events (cmc:tool-detail) even though a preview
  // command is already present. The flag is explicit when the producer
  // sets it; the deferred wire shape (command preview only — no args, no
  // detail text) is the one shape deferMobileActivityDetails produces, so
  // it derives the same marker when the flag was not plumbed through.
  const detailsDeferred = input.detailsDeferred === true
    || (commandTextOf(input.command) !== '' && (input.args === undefined || input.args === '') && !(input.detail || '').trim())
  if (detailsDeferred && argumentsText.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(argumentsText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        argumentsText = JSON.stringify({ ...(parsed as Record<string, unknown>), detailsDeferred: true })
      }
    } catch { /* plain-text arguments keep their form; a missing body already fetches */ }
  }
  return {
    turn: input.turn,
    step: input.step,
    callId: input.callId,
    name,
    arguments: argumentsText,
  }
}

export type ToolWireStatus = 'ok' | 'error' | 'cancelled'

/** One applied file diff for the DSH diff card (`meta.diffs` hunk). */
export interface ToolDiffMeta {
  path: string
  oldText: string | null
  newText: string
}

const MAX_TOOL_DIFF_CHARS = 262144

interface DiffSection {
  path?: string
  sawMinus: boolean
  sawHunk: boolean
  patchAdd: boolean
  patchDelete: boolean
  oldLines: string[]
  newLines: string[]
  plainLines: string[]
  added: number
  removed: number
}

/**
 * Convert one gateway `file.changed` diff into DSH `meta.diffs` entries
 * (whole-fragment old/new texts the pinned client's diff card renders).
 * Accepted shapes, all attested in gateway producers: unified hunks with
 * or without `diff --git`/`---`/`+++` headers (Codex per-change diffs are
 * hunks only, the file list carries the paths), `*** Begin Patch` file
 * sections, and plain whole-file replacement text for writes. Context
 * lines join both fragments, so multi-hunk fragments keep their +/- lines
 * aligned for the client's line diff. Ambiguity is refused rather than
 * guessed: a section without a header path only borrows `files[i]` when
 * the section and file counts line up exactly, and multi-file hunks
 * without per-file headers return undefined instead of attaching one
 * file's hunks to another.
 */
export function toolDiffsFromFileChange(files: string[], diff: string): ToolDiffMeta[] | undefined {
  if (!diff || diff.length > MAX_TOOL_DIFF_CHARS) return undefined
  const cleanFiles = files.filter(f => typeof f === 'string' && f !== '')
  const lines = diff.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const patchFile = /^\*\*\* (Update|Add|Delete) File: (.+)$/
  const diffGit = /^diff --git a\/(.+) b\/(.+)$/
  const plusHeader = /^\+\+\+ (?:b\/)?(.+)$/
  const minusHeader = /^--- (?:a\/)?(.+)$/
  const sections: DiffSection[] = []
  let cur: DiffSection | undefined
  const openSection = (): DiffSection => {
    cur = { sawMinus: false, sawHunk: false, patchAdd: false, patchDelete: false, oldLines: [], newLines: [], plainLines: [], added: 0, removed: 0 }
    sections.push(cur)
    return cur
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const git = diffGit.exec(line)
    if (git) { openSection().path = git[2].trim(); continue }
    const patch = patchFile.exec(line)
    if (patch) {
      const section = openSection()
      section.path = patch[2].trim()
      section.patchAdd = patch[1] === 'Add'
      section.patchDelete = patch[1] === 'Delete'
      continue
    }
    if (line === '*** Begin Patch') { openSection(); continue }
    if (line === '*** End Patch') continue
    if (!cur) openSection()
    const section = cur!
    // A following file's `---`/`+++` pair arrives while the previous section
    // is still in a hunk. Only same-path pairs (or a /dev/null side) open a
    // new section, so removed/added content lines starting `-- `/`++ ` stay
    // content.
    if (section.sawHunk) {
      const minus = minusHeader.exec(line)
      const nextPlus = lines[i + 1] !== undefined ? plusHeader.exec(lines[i + 1]) : null
      if (minus && nextPlus) {
        const minusPath = minus[1].trim()
        const plusPath = nextPlus[1].trim()
        if (minusPath === plusPath || minusPath === '/dev/null' || plusPath === '/dev/null') {
          const opened = openSection()
          opened.sawMinus = true
          if (minusPath !== '/dev/null') opened.path = minusPath
          else if (plusPath !== '/dev/null') opened.path = plusPath
          continue
        }
      }
    }
    if (line.startsWith('@@')) { section.sawHunk = true; continue }
    if (!section.sawHunk) {
      const minus = minusHeader.exec(line)
      // A `--- ` line only opens a file section when the `+++ ` partner follows;
      // a removed content line can itself start with `-- `.
      if (minus && lines[i + 1] !== undefined && plusHeader.test(lines[i + 1])) {
        if (section.sawMinus || section.plainLines.length > 0) openSection()
        const opened = cur!
        opened.sawMinus = true
        if (!opened.path && minus[1].trim() !== '/dev/null') opened.path = minus[1].trim()
        continue
      }
      const plus = plusHeader.exec(line)
      if (plus) {
        if (!section.path && plus[1].trim() !== '/dev/null') section.path = plus[1].trim()
        continue
      }
      if (/^(index |new file mode|deleted file mode|old mode|new mode|similarity index|rename (from|to))/.test(line)) continue
      section.plainLines.push(line)
      continue
    }
    const marker = line[0]
    if (marker === '+') { section.newLines.push(line.slice(1)); section.added++ }
    else if (marker === '-') { section.oldLines.push(line.slice(1)); section.removed++ }
    else if (marker === ' ') { section.oldLines.push(line.slice(1)); section.newLines.push(line.slice(1)) }
    else if (marker === '\\') { /* `\ No newline at end of file` */ }
    else if (line === '') { section.oldLines.push(''); section.newLines.push('') }
  }
  if (sections.length === 0 || sections.length > 64) return undefined
  const entries: ToolDiffMeta[] = []
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]
    if (!section.path && sections.length === cleanFiles.length) section.path = cleanFiles[i]
    if (!section.path && sections.length === 1 && cleanFiles.length === 1) section.path = cleanFiles[0]
    if (section.sawHunk) {
      if (section.added === 0 && section.removed === 0) continue
      if (!section.path) return undefined
      entries.push({
        path: section.path,
        oldText: section.oldLines.length > 0 ? section.oldLines.join('\n') : null,
        newText: section.newLines.join('\n'),
      })
      continue
    }
    const body = section.plainLines.filter((_, index, all) => !(index === all.length - 1 && _ === ''))
    if (body.length === 0) continue
    if (!section.path) return undefined
    if (section.patchAdd) entries.push({ path: section.path, oldText: null, newText: body.map(l => (l.startsWith('+') ? l.slice(1) : l)).join('\n') })
    else if (section.patchDelete) entries.push({ path: section.path, oldText: body.map(l => (l.startsWith('-') ? l.slice(1) : l)).join('\n'), newText: '' })
    else entries.push({ path: section.path, oldText: null, newText: body.join('\n') })
  }
  return entries.length > 0 ? entries : undefined
}

/** DSH `tool/result` event data, shaped for the pinned client's result reader. */
export interface ToolResultWireData {
  turn: number
  step: number
  message: {
    id: string
    role: 'tool'
    content: [{ type: 'text'; text: string }]
    source: { kind: 'tool'; callId: string }
    toolCallId: string
    isError?: true
  }
  error?: { name: string; code: string; reason: string }
  meta?: { stopped?: true; running?: true; diffs?: ToolDiffMeta[] }
}

function parseJsonValue(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/** Human message from a JSON error value (`{message}`, `{error:{message}}`, `{error:"..."}`, ...). */
function errorMessageOf(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 3) return undefined
  const obj = value as Record<string, unknown>
  for (const key of ['message', 'error', 'reason', 'detail']) {
    const found = errorMessageOf(obj[key], depth + 1)
    if (found) return found
  }
  return undefined
}

interface McpEnvelope {
  text: string
  isError: boolean
}

/** Unwrap an MCP CallToolResult envelope (`{content:[{type:'text',text}], isError}`). */
function mcpEnvelopeOf(value: unknown): McpEnvelope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  if (!Array.isArray(obj.content) || obj.content.length === 0) return undefined
  const parts: string[] = []
  for (const block of obj.content) {
    if (!block || typeof block !== 'object') continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string' && b.text !== '') parts.push(b.text)
  }
  if (!parts.length) return undefined
  return { text: parts.join('\n'), isError: obj.isError === true }
}

const MAX_PRETTY_JSON_CHARS = 65536

function prettyJsonOf(text: string): string | undefined {
  if (text.length > MAX_PRETTY_JSON_CHARS) return undefined
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  const parsed = parseJsonValue(trimmed)
  if (!parsed || typeof parsed !== 'object') return undefined
  try { return JSON.stringify(parsed, null, 2) } catch { return undefined }
}

/**
 * Present one tool output for the DSH card. MCP result envelopes are
 * unwrapped to their text (the gateway servers hand over the raw
 * `{content:[...]}` JSON, which otherwise renders as escaped nested JSON).
 * A structured error — adapter failure status or an envelope's explicit
 * `isError: true` — leads with the extracted human message and keeps the
 * full text below it, so the collapsed row shows one concise line and the
 * expanded body keeps everything. Successful JSON output is only
 * pretty-printed for the expanded body; content sniffing never marks a
 * successful call as failed.
 */
function presentToolOutput(output: string, status: ToolWireStatus): { text: string; failed: boolean } {
  const trimmed = output.trim()
  if (trimmed === '') return { text: output, failed: false }
  const parsed = parseJsonValue(trimmed)
  const envelope = mcpEnvelopeOf(parsed)
  if (envelope) {
    const failed = envelope.isError === true
    if (status === 'error' || failed) {
      const head = errorMessageOf(parseJsonValue(envelope.text.trim())) ?? firstNonEmptyLine(envelope.text)
      const headLine = head ? firstNonEmptyLine(head) : ''
      const text = headLine && envelope.text.trim() !== headLine && !envelope.text.startsWith(headLine + '\n')
        ? `${headLine}\n${envelope.text}`
        : envelope.text
      return { text, failed: true }
    }
    return { text: prettyJsonOf(envelope.text) ?? envelope.text, failed: false }
  }
  if (status === 'error') {
    if (typeof parsed === 'string' && parsed.trim()) return { text: parsed, failed: true }
    const message = errorMessageOf(parsed)
    if (message) {
      const headLine = firstNonEmptyLine(message)
      if (headLine && trimmed !== headLine) return { text: `${headLine}\n${output}`, failed: true }
    }
    return { text: output, failed: true }
  }
  return { text: prettyJsonOf(output) ?? output, failed: false }
}

/**
 * Build a `tool/result` payload. Failure carries `message.isError` plus a
 * structured error whose reason is the output text. Cancellation carries
 * `error.code === 'interrupted'` and `meta.stopped` (the two markers the
 * pinned client maps to its `stopped` row state) without `isError`, so a
 * cancelled call does not render as a failure or as success. Interim
 * results (`running: true`, ok status) carry the output accumulated so
 * far with `meta.running`, which the patched client renders as a running
 * row whose expanded body shows the partial output; the final result for
 * the same call replaces it in the same row. Output presentation (MCP
 * envelope unwrapping, concise error head) lives in `presentToolOutput`;
 * an envelope's explicit `isError: true` promotes an ok call to failed,
 * and cancelled calls keep their cancelled presentation.
 */
export function toolResultWire(input: {
  turn: number
  step: number
  callId: string
  output: string
  status: ToolWireStatus
  code?: string
  running?: boolean
  diffs?: ToolDiffMeta[]
}): ToolResultWireData {
  const presented = presentToolOutput(input.output, input.status)
  const status: ToolWireStatus = input.status === 'ok' && presented.failed ? 'error' : input.status
  const output = presented.text
  const base: ToolResultWireData = {
    turn: input.turn,
    step: input.step,
    message: {
      id: `gw-tool-${input.callId}`,
      role: 'tool',
      content: [{ type: 'text', text: output }],
      source: { kind: 'tool', callId: input.callId },
      toolCallId: input.callId,
    },
  }
  if (status === 'ok' && input.running) {
    return { ...base, meta: { running: true } }
  }
  if (status === 'cancelled') {
    return { ...base, error: { name: 'tool-error', code: 'interrupted', reason: output }, meta: { stopped: true } }
  }
  if (status === 'error') {
    return {
      ...base,
      message: { ...base.message, isError: true },
      error: { name: 'tool-error', code: input.code || 'tool-failed', reason: output },
    }
  }
  // Settled success only: the pinned client's diff card reads applied diffs
  // from result metadata (multi-file patches have no argument-derived diff),
  // and a failed or cancelled patch must not present as applied.
  if (input.diffs && input.diffs.length > 0) return { ...base, meta: { diffs: input.diffs } }
  return base
}

/** Structural acceptance check mirroring the pinned client's tool-result reader. */
export function isValidToolResultWire(data: unknown): data is ToolResultWireData {
  if (!data || typeof data !== 'object') return false
  const d = data as Record<string, unknown>
  if (!isCount(d.turn) || !isCount(d.step)) return false
  const message = d.message as Record<string, unknown> | undefined
  if (!message || typeof message !== 'object') return false
  if (message.role !== 'tool' || typeof message.id !== 'string' || !message.id) return false
  if (typeof message.toolCallId !== 'string' || !message.toolCallId) return false
  const source = message.source as Record<string, unknown> | undefined
  if (!source || source.kind !== 'tool' || source.callId !== message.toolCallId) return false
  if (!Array.isArray(message.content)) return false
  for (const block of message.content) {
    if (!block || typeof block !== 'object' || typeof (block as Record<string, unknown>).type !== 'string') return false
    if ((block as Record<string, unknown>).type === 'text' && typeof (block as Record<string, unknown>).text !== 'string') return false
  }
  if (message.isError !== undefined && message.isError !== true) return false
  if (d.error !== undefined) {
    const error = d.error as Record<string, unknown>
    if (!error || typeof error !== 'object' || typeof error.name !== 'string' || typeof error.code !== 'string') return false
    if (error.reason !== undefined && typeof error.reason !== 'string') return false
  }
  if (d.meta !== undefined) {
    const meta = d.meta as Record<string, unknown>
    if (!meta || typeof meta !== 'object') return false
    if (meta.stopped !== undefined && typeof meta.stopped !== 'boolean') return false
    if (meta.running !== undefined && typeof meta.running !== 'boolean') return false
    if (meta.diffs !== undefined) {
      if (!Array.isArray(meta.diffs)) return false
      for (const hunk of meta.diffs) {
        if (!hunk || typeof hunk !== 'object') return false
        const h = hunk as Record<string, unknown>
        if (typeof h.path !== 'string' || typeof h.newText !== 'string') return false
        if (h.oldText !== null && typeof h.oldText !== 'string') return false
      }
    }
  }
  return true
}

/** Management statistics `range` for a trailing-days window, or undefined for unsupported windows. */
export function globalRangeForDays(days: number): 'today' | 'week' | 'month' | 'year' | undefined {
  switch (days) {
    case 1: return 'today'
    case 7: return 'week'
    case 30: return 'month'
    case 365: return 'year'
    default: return undefined
  }
}

/**
 * Select the all-sessions global total from a management statistics
 * response (`GET /api/mobile-management/statistics/tokens?…`, whose
 * `totals.total` is the serving side's own windowed total — never
 * recomputed here). Undefined when the response carries no reported total.
 */
export function globalUsageFromStatistics(response: unknown, days: number): GlobalUsageSnapshot | undefined {
  if (!isCount(days) || days <= 0) return undefined
  if (!response || typeof response !== 'object') return undefined
  const body = response as Record<string, unknown>
  const totals = body.totals as Record<string, unknown> | undefined
  if (!totals || typeof totals !== 'object') return undefined
  const total = countOf(totals.total) ?? countOf(totals.totalTokens)
  if (total === undefined) return undefined
  const updatedRaw = body.updatedAt
  const updatedAt = typeof updatedRaw === 'string' ? Date.parse(updatedRaw) : isCount(updatedRaw) ? updatedRaw : NaN
  return {
    totalTokens: total,
    days,
    ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
  }
}
