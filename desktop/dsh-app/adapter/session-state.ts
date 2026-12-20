/**
 * Session domain state: per-thread wire journal state backing the
 * gateway and local-direct follow streams.
 */
import type { Block, WireEvent } from './bridge.ts'
import type { SessionTokenUsage, ToolDiffMeta } from '../runtime-metrics-data.ts'

class FrameQueue<T> {
  private items: T[] = []
  private waiters: Array<(r: IteratorResult<T>) => void> = []
  private done = false
  private error: unknown
  push(value: T): void {
    if (this.done) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value, done: false })
    else this.items.push(value)
  }
  fail(error: unknown): void {
    if (this.done) return
    this.done = true
    this.error = error
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true })
  }
  close(): void {
    if (this.done) return
    this.done = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true })
  }
  async *iterate(signal?: AbortSignal): AsyncGenerator<T> {
    const onAbort = () => this.close()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        if (this.items.length) { yield this.items.shift() as T; continue }
        if (this.error !== undefined) throw this.error
        if (this.done || signal?.aborted) return
        const next = await new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve))
        if (next.done) {
          if (this.error !== undefined) throw this.error
          return
        }
        yield next.value
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

type Attempt = {
  attemptId: string
  turn: number
  step: number
  startedAfterSeq: number
  nextIndex: number
  stream: any[]
  blockKinds: string[]
}

class ThreadState {
  seq = -1
  turn = 0
  step = 0
  turnOpen = false
  gatewayTurnId = ''
  lastGatewayCompletion = ''
  turnHasUser = false
  stepOpen = false
  events: WireEvent[] = []
  blocks: Block[] = []
  /** Phase class of the pending segment's text ('commentary' | 'final_answer' | 'unphased'); a class change flushes the segment so progress text never settles in the answer step (and vice versa). */
  segmentPhase?: 'commentary' | 'final_answer' | 'unphased'
  tools = new Map<string, { name: string; args: string; output: string; interimAt?: number; status?: string; diffs?: ToolDiffMeta[] }>()
  /** callId -> gateway event ids / compact group for on-demand detail fetch. */
  callIndex = new Map<string, { groupId?: string; ids: string[] }>()
  textByItem = new Map<string, string>()
  streamRev = 0
  attempt: Attempt | undefined
  createdAt = Date.now()
  cwd: string | undefined
  title = ''
  /** Fallback sidebar title derived from the first real user message;
   * only fills in while the upstream has produced no real title. */
  derivedTitle = ''
  /** Server-event time (ms) of the latest processed turn completion.
   * A running row snapshot older than this is stale and must not
   * resurrect the session into the running section. */
  settledAtMs = 0
  running = false
  lastUserTime: number | null = null
  pendingEchoes: { requestId: string; text: string; at?: number }[] = []
  historyLoaded = false
  historyPromise?: Promise<void>
  histHasMore = false
  histTurns = 0
  histFp = new Set<string>()
  /** Cross-form origin record per converted event (live and history):
   * type/turnId/itemId plus trimmed text head. Fingerprints cannot align
   * a fetched history window against live-converted events (different
   * createdAt/eventId/text forms), these records can. */
  originEvents: Array<{ fp: string; type: string; turnId: string; itemId: string; text: string }> = []
  lastTurnCompleted: boolean | undefined
  turnStartMs = 0
  headerEmitted = false
  selectedModel: { provider: string; model: string; reasoningEffort?: string } | undefined
  /** Clock time of the last explicit local selectModel pick (uncommitted next-turn choice). */
  selectedModelPinAt: number | undefined
  /** Monotonic guard so a slower authoritative-settings refetch never overwrites a newer sync. */
  modelSyncSeq = 0
  lastUsedModel: { provider: string; model: string; reasoningEffort?: string } | null = null
  tokenUsage: SessionTokenUsage | undefined
  /** True only for the throwaway prepend-segment state: metrics recording is skipped for it. */
  replaySegment = false
  /** Serializes live convert() runs per thread (turn-end snapshot waits must not let the next event interleave). */
  convertChain: Promise<unknown> = Promise.resolve()
  tokenSnap: { context?: number; contextWindow?: number; contextState?: string; total?: number; reasoning?: number } | undefined
  tokenPromise: Promise<void> | undefined
  tokenTimer: ReturnType<typeof setTimeout> | undefined
  modelSource: { provider?: string; model?: string } | undefined
  projSeq: number | undefined
  stats: { turns: number; steps: number; llmMs: number; toolMs: number; stepStarts: Map<string, number>; callTimes: Map<string, number> } = { turns: 0, steps: 0, llmMs: 0, toolMs: 0, stepStarts: new Map(), callTimes: new Map() }
  totalTurns?: number
  turnCountRead?: Promise<void>
  turnCountDirty = false
  goalRead = 0
  goalPending?: { id: string; read: number; promise: Promise<void> }
  readonly goalByControl = new WeakMap<FrameQueue<any>, { id: string; value: unknown }>()
  goalRaw: any = null
  goalId: string | undefined
  goalRevision = 0
  goalProj: any = null
  goalSeenKey = ''
  goalFirstSeenMs = 0
  goalChangedMs = 0
  goalRounds = 0
  clockMs: number | undefined
  followQueues = new Set<FrameQueue<any>>()
  constructor(readonly localId: string, public realId: string = localId) {}
}

export { FrameQueue, ThreadState }
export type { Attempt }
