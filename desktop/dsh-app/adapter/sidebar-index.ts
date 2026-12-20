import type { GatewayTransport } from '../gateway-adapter.ts'
import { SubagentCatalog } from './subagent-catalog.ts'
import { hostBus } from '../host-bus'
import { bridge, str, workspaceDisplayPath, workspacePathKey, numTime } from './bridge.ts'
import { isPlaceholderTitle, deriveThreadTitle, cleanUpstreamTitle } from './history.ts'
import { ThreadState } from './session-state.ts'

export class SidebarIndex {

  // realId -> thread record
  threadsAt = 0;
  // Bounded sidebar prefix: the gateway returns a stable recency prefix for
  // a given limit (no offset cursor), so every list/delta/switch read must
  // stay at this size. Older sessions are reached on demand only — true
  // server search (session/search), direct include by id (open), the
  // bounded prefix scan inside search, and per-project prefix pages on
  // sidebar expand (ensureProjectPage) — never by auto-growing this limit,
  // which previously refetched up to 20000 rows at startup/switch and
  // replayed one added frame per row into the client store.
  threadsLimit = 40;
  // Per-harness recent-page cache: switching back to a recently visited
  // harness reuses its page instead of refetching on every switch.
  threadPageCache = /* @__PURE__ */ new Map();
  threadsHasMore = false;
  sidebarRevision;
  // Scope the revision was minted under (limit+agent+subagents). The gateway
  // delta cache keys snapshots by the exact parsed query, so a revision is
  // only usable for a delta request whose scope matches the page that
  // seeded it — never reuse one across scopes.
  sidebarRevisionScope;
  // In-flight scope page fetch from applyHarnessNow: deltaRefresh waits for
  // it (and then uses the revision it seeded) instead of racing a second
  // full-page read under the same scope.
  pageFetchPromise;
  private threadsFetchPromise;
  announcedSessions = /* @__PURE__ */ new Set();
  // Last summary signature actually emitted per announced session
  // (effective title + running + cwd + blank): a repeated added frame
  // with the same signature carries nothing new for the sidebar, so
  // emitAdded skips it instead of refreshing the whole list per message.
  announcedSigs = /* @__PURE__ */ new Map<string, string>();
  // Latest real upstream title per thread (non-placeholder row titles,
  // thread.title.updated / thread.started payloads, explicit renames).
  // Once learned it wins over every derived fallback, and a later
  // placeholder/empty row never clears it.
  private upstreamTitles = /* @__PURE__ */ new Map<string, string>();
  // Fallback title derived from the first real user message per thread
  // (set once). Only shown while no upstream title has been learned.
  private derivedTitles = /* @__PURE__ */ new Map<string, string>();
  private searchExpandChain = Promise.resolve();
  // Per-project session pages fetched on expand (see ensureProjectPage):
  // keyed by harness + normalized project path so scopes never share a page.
  projectPages = /* @__PURE__ */ new Map();
  private deltaPromise;
  private deltaAgain = false;
  private includeFetched = /* @__PURE__ */ new Set();
  private includePromises = /* @__PURE__ */ new Map();
  // Per-instance gateway include batch queue (see fetchIncludedThreads):
  // pending {id, resolve} entries not yet dispatched, the short-window
  // timer that dispatches them, and the serial-drain flag. Instance
  // fields only — never module-level — so two transports can never
  // share a batch or settle each other's callers.
  private includeBatchQueue = [];
  private includeBatchTimer;
  private includeBatchRunning = false;
  childrenIndex = /* @__PURE__ */ new Map();
  private liveEventAt = /* @__PURE__ */ new WeakMap<ThreadState, number>();

  constructor(private readonly host: GatewayTransport) {}

  // The native index timestamps the prompt. A gateway completion can
  // arrive minutes later without changing that timestamp.
  private finishedAt(row: any): number {
    if (!row || row.goal?.status === 'active') return 0
    const terminal = SubagentCatalog.TASK_TERMINAL_STATES.has(row.status)
    if (!terminal && row.status !== 'idle') return 0
    // localSettledAtMs is already an epoch-millisecond snapshot time;
    // numTime would interpret small synthetic values as seconds.
    const localStamp = row.localSettledAtMs
    if (typeof localStamp === 'number' && Number.isFinite(localStamp)) return localStamp > 0 ? Math.round(localStamp) : 0
    if (typeof localStamp === 'string') return Date.parse(localStamp) || 0
    const stamp = row.completedAt ?? (terminal ? row.updatedAt : undefined)
    if (typeof stamp === 'number' && Number.isFinite(stamp)) return numTime(stamp)
    return typeof stamp === 'string' ? Date.parse(stamp) || 0 : 0
  }
  private stampMs(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
    if (typeof value === 'string') {
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? parsed : 0
    }
    return 0
  }
  private stampTolerance(value: unknown): number {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 1e11 ? 0 : 1000
    if (typeof value === 'string') {
      const match = /\.(\d+)(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim())
      return match && /[1-9]/.test(match[1]) ? 0 : 1000
    }
    return 1000
  }
  private endTolerance(row: any): number {
    // Native index/rollout timestamps can be second-precision while live
    // turn starts are milliseconds. A marker minted by this adapter is ms;
    // an explicit millisecond completion timestamp is also exact.
    if (row?.localSettledAtMs !== undefined && row?.localSettledAtMs !== null) return 0
    const stamp = row?.completedAt ?? (SubagentCatalog.TASK_TERMINAL_STATES.has(row?.status) ? row?.updatedAt : undefined)
    return this.stampTolerance(stamp)
  }
  noteLiveEvent(state: ThreadState, at: number): void {
    const time = Number.isFinite(at) && at > 0 ? at : Date.now()
    if (time > (this.liveEventAt.get(state) ?? 0)) this.liveEventAt.set(state, time)
  }
  private closeSettledTurn(state: ThreadState, row: any, failure?: { message: string; code: string }): void {
    if (!state.turnOpen) return
    const status = str(row?.status || '')
    const reason = failure
      ? { kind: 'error', error: { message: failure.message, code: failure.code } }
      : status === 'error' || status === 'failed'
        ? { kind: 'error', error: { message: '执行失败', code: 'UNKNOWN' } }
        : status === 'interrupted' || status === 'cancelled' || status === 'aborted'
          ? { kind: 'aborted', reason: { kind: 'user' } }
          : { kind: 'completed' }
    const out: Array<{ wire?: any; stream?: any }> = []
    this.host.frames.closeTurn(state, out, reason, false)
    for (const frame of out) {
      if (frame.wire) for (const queue of state.followQueues) queue.push({ type: 'event', event: frame.wire })
      if (frame.stream) for (const queue of state.followQueues) queue.push({ type: 'assistant-stream', frame: frame.stream })
    }
  }
  private settleLocalState(state: ThreadState, end: number, row?: any, opts: { writeSettled?: boolean; failure?: { message: string; code: string } } = {}): void {
    state.running = false
    if (end > 0 && opts.writeSettled !== false) state.settledAtMs = Math.max(state.settledAtMs, end)
    this.closeSettledTurn(state, row, opts.failure)
  }
  private reconcileLocalRow(row: any, opts: { trustIdle?: boolean; asOf?: number } = {}): void {
    const id = String(row?.id || '')
    const localState = this.host.byRealId.get(id)
    if (!localState) return
    const finished = this.finishedAt(row)
    const rowTime = finished || numTime(row.updatedAt ?? row.createdAt)
    const effectiveRunning = (row.status === 'running' || row.goal?.status === 'active') && !this.staleRunningSnapshot(row)
    if (effectiveRunning) {
      localState.running = true
      return
    }
    // A prompt is awaiting its own echo/acceptance; an idle list snapshot
    // must not settle it or release queued prompts into the same gap.
    if (localState.pendingEchoes.length > 0) return
    const liveAt = this.liveEventAt.get(localState) ?? 0
    if (finished > 0) {
      // A snapshot taken before a live event cannot settle that newer turn.
      if (liveAt > finished) return
      const tolerance = this.endTolerance(row)
      if (localState.turnStartMs <= finished + tolerance) {
        this.settleLocalState(localState, Math.max(finished, localState.turnStartMs), row)
      }
      return
    }
    // A list can report idle while history is replaying an open turn.
    // Even a full page restore cannot supply a missing turn/end.
    if (localState.turnOpen && !SubagentCatalog.TASK_TERMINAL_STATES.has(row.status)) return
    if (opts.trustIdle) {
      if (opts.asOf !== undefined && liveAt > opts.asOf) return
      if (localState.turnOpen) this.settleLocalState(localState, 0, row, { writeSettled: false })
      else localState.running = false
      return
    }
    const currentLive = liveAt > 0 && (localState.turnStartMs <= 0 || liveAt >= localState.turnStartMs)
    const liveOpenTurn = (localState.running || localState.turnOpen) && currentLive
    const staleListIdle = localState.running && rowTime > 0 && rowTime < localState.turnStartMs
    if (liveOpenTurn || staleListIdle) return
    if (localState.turnOpen) this.settleLocalState(localState, 0, row, { writeSettled: false })
    else localState.running = false
  }
  setThreadRow(row: any): boolean {
    const id = String(row?.id || '')
    if (!id) return false
    const prev = this.host.threads.get(id)
    let end = this.finishedAt(row)
    const state = this.host.byRealId.get(id)
    if (prev) {
      const priorEnd = this.finishedAt(prev)
      const updated = numTime(row.updatedAt ?? row.createdAt)
      const priorUpdated = numTime(prev.updatedAt ?? prev.createdAt)
      // A local idle row has no completion watermark. Keep the gateway
      // evidence across list refreshes and reject late running snapshots.
      if (priorEnd && row.goal?.status !== 'active' && updated <= priorEnd && end < priorEnd) {
        if (row.status === 'idle' && !end) row = { ...row, status: prev.status, completedAt: prev.completedAt ?? priorEnd, localSettledAtMs: prev.localSettledAtMs }
        else if (!(row.status === 'running' && state?.running && state.turnStartMs > priorEnd)) return false
        end = this.finishedAt(row)
      }
      if (priorEnd && row.goal?.status !== 'active' && row.status !== 'running' && end > 0 && end < priorEnd
        && !(state && state.turnStartMs > priorEnd)) return false
      if (updated < priorUpdated) {
        // Only an authoritative local idle snapshot may replace a newer
        // running row when its row timestamp is coarser (seconds vs ms).
        // A delayed terminal row from an older turn never closes a new turn.
        const localSettled = row.status !== 'running' && row.goal?.status !== 'active'
          && row.localSettledAtMs !== undefined && row.localSettledAtMs !== null
        if (!end || end < priorUpdated) return false
        if (prev.status === 'running' && !localSettled) {
          // A completion may supersede a running row carrying newer pure
          // metadata (e.g. a rename), but only when this turn started no
          // later than the completion row's own index timestamp and no
          // newer live event contradicts it. Otherwise this is an
          // ambiguous delayed terminal row from an older turn.
          const doneStamp = row.updatedAt ?? row.createdAt
          const doneUpdated = this.stampMs(doneStamp)
          const tolerance = this.endTolerance(row)
          const liveAt = state ? (this.liveEventAt.get(state) ?? 0) : 0
          const sameTurn = !!state && state.turnStartMs > 0 && doneUpdated > 0
            && state.turnStartMs <= doneUpdated + this.stampTolerance(doneStamp)
            && state.turnStartMs <= end + tolerance
            && liveAt <= end + tolerance
          if (!sameTurn) return false
        }
        if (prev.status === 'running' && state && state.turnStartMs > end + this.endTolerance(row)) return false
        row = { ...prev, status: row.status, completedAt: row.completedAt ?? prev.completedAt, localSettledAtMs: row.localSettledAtMs, goal: row.goal }
        end = this.finishedAt(row)
      } else if (row.status === 'idle' && !end && prev.status !== 'running' && (priorEnd > 0 || prev.completedAt != null || prev.localSettledAtMs != null)) {
        // A newer plain idle snapshot must not erase a settled completion
        // watermark (otherwise a late running snapshot can resurrect it).
        const settledCompleted = prev.completedAt ?? (SubagentCatalog.TASK_TERMINAL_STATES.has(prev.status) && priorEnd > 0
          ? new Date(priorEnd).toISOString()
          : undefined)
        row = {
          ...row,
          ...(row.completedAt == null && settledCompleted != null ? { completedAt: settledCompleted } : {}),
          ...(row.localSettledAtMs == null && prev.localSettledAtMs != null ? { localSettledAtMs: prev.localSettledAtMs } : {}),
        }
        end = this.finishedAt(row)
      }
      if (prev.subagent && SubagentCatalog.TASK_TERMINAL_STATES.has(prev.status) && row.status === 'running' && updated === priorUpdated) return false
    }
    // A terminal/idle row from an older turn must not overwrite or settle
    // the newer live turn. A local snapshot marker is millisecond-exact;
    // native seconds are allowed the same sub-second tolerance as above.
    if (end > 0 && state && row.goal?.status !== 'active' && row.status !== 'running') {
      const tolerance = this.endTolerance(row)
      if (state.turnStartMs > end + tolerance) return false
      const liveAt = this.liveEventAt.get(state) ?? 0
      if (liveAt > end + tolerance) return false
    }
    const prevParent = prev?.subagent?.parentThreadId ? String(prev.subagent.parentThreadId) : undefined
    const prevEffTitle = prev ? this.effectiveTitleOf(prev) : undefined
    const prevEffRunning = prev ? this.childRowRunning(prev) : undefined
    // Never lose subagent linkage on overwrite: a plain row (sidecar list
    // rows carry no parent field) merging over a linked gateway row must
    // keep the linkage (or a learned task/child binding), or the child
    // reappears as an ordinary session in its own harness list.
    let effectiveRow = row
    if (!row?.subagent) {
      let parentId = prevParent || this.host.children.subagentChildParents.get(id) || ''
      if (!parentId) {
        for (const [taskId, childId] of this.host.subagentTaskChildren) {
          if (childId === id) { parentId = this.host.children.subagentTaskParents.get(taskId) || ''; break }
        }
      }
      if (parentId) effectiveRow = { ...row, subagent: { ...(prev?.subagent || {}), parentThreadId: parentId } }
      else if (prev?.subagent) effectiveRow = { ...row, subagent: prev.subagent }
    }
    // Learn the real upstream title from the incoming row before any
    // placeholder override: explicit renames and auto-generated names
    // are authoritative from here on and survive later rows carrying
    // an empty/placeholder title again. The stored row then carries
    // the effective title (upstream, else the derived fallback) so
    // every other row consumer reads the same name.
    const upstreamChanged = this.rememberUpstreamTitle(id, effectiveRow.title)
    const upstreamTitle = this.upstreamTitles.get(id) || ''
    if (upstreamTitle && effectiveRow.title !== upstreamTitle) effectiveRow = { ...effectiveRow, title: upstreamTitle }
    else if (!upstreamTitle && isPlaceholderTitle(effectiveRow.title)) {
      const derived = this.derivedTitles.get(id) || this.host.byRealId.get(id)?.derivedTitle || ''
      if (derived) effectiveRow = { ...effectiveRow, title: derived }
    }
    // stale running snapshot must not resurrect a settled session (see
    // staleRunningSnapshot): keep the settled status on the merged row.
    if (this.staleRunningSnapshot(effectiveRow)) {
      effectiveRow = { ...effectiveRow, status: prev && prev.status !== 'running' ? prev.status : 'idle' }
    }
    const parent = effectiveRow?.subagent?.parentThreadId ? String(effectiveRow.subagent.parentThreadId) : undefined
    if (prevParent && prevParent !== parent) this.childrenIndex.get(prevParent)?.delete(id)
    if (row.unread === undefined && prev?.unread !== undefined) {
      effectiveRow = {...effectiveRow, unread: prev.unread, readingCompletedAt: prev.readingCompletedAt ?? prev.completedAt}
    }
    this.host.threads.set(id, effectiveRow)
    if (end > 0) this.host.codex.gatewayRunning.delete(id)
    if (typeof row.unread === 'boolean' && this.host.readingQueues.size && this.host.scopeVisible(effectiveRow) &&
        (row.unread !== prev?.unread || row.completedAt !== prev?.completedAt || (row.unread && row.status !== prev?.status))) {
      this.host.workspace.pushReadingState(this.host.workspace.readingItemOf(effectiveRow))
    }
    if (end && state && state.turnStartMs <= end + this.endTolerance(effectiveRow)) {
      this.settleLocalState(state, Math.max(end, state.turnStartMs), effectiveRow)
    }
    if (parent) {
      let set = this.childrenIndex.get(parent)
      if (!set) { set = new Set(); this.childrenIndex.set(parent, set) }
      set.add(id)
      const stateLabel = this.host.children.childStateOf(effectiveRow)
      const rowStatus = str(effectiveRow.status || '')
      // Row status is authoritative for the live-state map only when it
      // is explicit: 'running' proves live, a terminal status proves
      // finished, and idle right after running proves the turn ended.
      // A merely 'idle' row (childStateOf reports it as completed for
      // the creation card) must not erase a live starting/running task
      // state learned from receipts or polls.
      const liveKnown = this.host.childLiveStates.get(id)
      // An idle snapshot newer than the cached one also ends a child
      // already confirmed running (liveKnown === 'running'): its row
      // was first merged idle while still starting, so idle-after-
      // running alone misses the finish and the stale live entry would
      // spin the catalog forever. A starting child (liveKnown ===
      // 'starting') or an unchanged idle snapshot (equal updatedAt,
      // still starting) proves nothing either way and clears nothing.
      const idleAfterLive = rowStatus === 'idle' && prev !== undefined && liveKnown === 'running' && numTime(effectiveRow.updatedAt ?? effectiveRow.createdAt) > numTime(prev.updatedAt ?? prev.createdAt)
      const terminalRow = SubagentCatalog.TASK_TERMINAL_STATES.has(rowStatus) || (rowStatus === 'idle' && prev?.status === 'running') || idleAfterLive
      const authoritative = rowStatus === 'running' || terminalRow
      // childStateOf maps both idle and completed to 'completed', so a
      // child first merged while idle (still starting) and later merged
      // completed shows no label change; an authoritative terminal row
      // must still clear the known live state (and a running row must
      // still promote a known starting state), or the creation card and
      // summary spin forever.
      const reconcile = authoritative && ((terminalRow && liveKnown !== undefined) || (rowStatus === 'running' && liveKnown === 'starting'))
      if (stateLabel && (stateLabel !== (prev ? this.host.children.childStateOf(prev) : undefined) || reconcile)) {
        let taskId: string | undefined
        for (const [candidate, childId] of this.host.subagentTaskChildren) if (childId === id) { taskId = candidate; break }
        this.host.children.dispatchChildState({ taskId, childId: id, parentSessionId: parent, state: stateLabel }, authoritative)
        // Settle the upstream summary/status too: the session-panel
        // activity list derives live-ness from summaries/statuses, not
        // from the catalog entry, so a terminal merge that only updates
        // the catalog (history/include merges emit no flip frames)
        // still reads 'running' there.
        if (terminalRow && (prev || liveKnown) && this.host.scopeVisible(effectiveRow) && !this.childRowRunning(effectiveRow)) {
          this.host.frames.emitAdded(effectiveRow)
          this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [id, false] })
        }
      }
    }
    // Already-announced rows announce themselves when the effective
    // title or running flag flipped in this merge, whichever merge
    // path carried the row (delta, full-page fallback, include,
    // history, native sessions, local lists): callers that only
    // announce fresh ids can no longer strand a renamed or settled
    // session. emitAdded's signature gate keeps unchanged rows silent.
    if (prev) {
      const effTitle = this.effectiveTitleOf(effectiveRow)
      const effRunning = this.childRowRunning(effectiveRow)
      if (effTitle !== prevEffTitle || effRunning !== prevEffRunning) {
        if (state) this.syncStateTitle(state)
        this.host.frames.emitAdded(effectiveRow)
        if (prevEffRunning && !effRunning && !parent && this.announcedSessions.has(id)) {
          this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [id, false] })
        }
        if (upstreamChanged && state?.followQueues.size) this.host.frames.pushControlProjection(state)
      }
    }
    return !prev
  }
  // Resolve a stale open turn before publishing the list status. The
  // following gateway merge may already see the state as settled.
  publishLocalRows(rows: any[]): void {
    this.threadsAt = Date.now()
    for (const row of rows) {
      const id = String(row.id)
      const localState = this.host.byRealId.get(id)
      const stored = this.host.threads.get(id)
      // A list request that resolved after a newer subscribe/merge still
      // holds its older row object: never let a stale running snapshot
      // resurrect state that the newer merged row (or its marker) settled.
      let effective = row
      if (stored) {
        const rawRunning = row.status === 'running' || row.goal?.status === 'active'
        const storedRunning = stored.status === 'running' || stored.goal?.status === 'active'
        if (rawRunning && !storedRunning) effective = stored
        else if (!rawRunning && storedRunning) effective = row
        else if (!rawRunning && !storedRunning && this.finishedAt(row) > this.finishedAt(stored)) effective = row
        else effective = stored
      }
      if (localState) {
        this.reconcileLocalRow(effective)
        if (!localState.running && !localState.turnOpen && localState.pendingEchoes.length === 0) void this.host.prompts.drainLocalPromptQueue(localState)
      }
      const merged = stored || row
      if (!this.host.scopeVisible(merged)) continue
      const wasAnnounced = this.announcedSessions.has(id)
      this.host.frames.emitAdded(merged)
      if (wasAnnounced) this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [merged.id, this.childRowRunning(merged)] })
    }
  }
  // A full page restore can clear a stale running flag without a watermark
  // when the session has no open turn.
  convergePageRows(rows: any[], asOf?: number): void {
    for (const row of rows) {
      const id = String(row?.id || '')
      const localState = this.host.byRealId.get(id)
      if (localState) {
        this.reconcileLocalRow(row, { trustIdle: true, asOf })
        if (!localState.running && !localState.turnOpen && localState.pendingEchoes.length === 0) void this.host.prompts.drainLocalPromptQueue(localState)
      }
      // A trusted page confirms a non-running status even when the merge
      // above rejected a coarse timestamp; reflect it in the stored row too.
      const stored = this.host.threads.get(id)
      const status = str(row?.status || '')
      const converged = !localState || (!localState.running && !localState.turnOpen && localState.pendingEchoes.length === 0)
      if (converged && stored && status && status !== 'running' && row?.goal?.status !== 'active' && stored.status === 'running') {
        this.host.threads.set(id, {
          ...stored,
          status,
          ...(row?.completedAt != null && stored.completedAt == null ? { completedAt: row.completedAt } : {}),
          ...(row?.localSettledAtMs != null ? { localSettledAtMs: row.localSettledAtMs } : {}),
        })
      }
    }
  }
  // A local sidecar disconnected for good: fail the live wire turns and
  // release queued prompt delivery instead of leaving both stuck.
  settleLocalDisconnect(ids: Iterable<string>, message: string, code: string): void {
    const at = Date.now()
    for (const rawId of ids) {
      const state = this.host.byRealId.get(String(rawId))
      if (!state) continue
      const wasActive = state.running || state.turnOpen
      const row = this.host.threads.get(state.realId)
      const rowWasRunning = row?.status === 'running' && row?.goal?.status !== 'active'
      state.pendingEchoes = []
      this.settleLocalState(state, at, { status: 'error' }, { failure: { message, code } })
      if (rowWasRunning && row) {
        const settledRow = { ...row, status: 'error', completedAt: new Date(at).toISOString(), localSettledAtMs: at }
        this.host.threads.set(state.realId, settledRow)
        this.host.frames.emitAdded(settledRow)
      }
      if (wasActive || rowWasRunning) {
        this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [state.realId, false] })
        this.host.frames.pushControlProjection(state)
      }
    }
  }
  deleteThreadRow(id: string): void {
    const prev = this.host.threads.get(id)
    if (prev?.subagent?.parentThreadId) this.childrenIndex.get(String(prev.subagent.parentThreadId))?.delete(id)
    this.host.threads.delete(id)
    this.announcedSessions.delete(id)
    this.announcedSigs.delete(id)
    this.upstreamTitles.delete(id)
    this.derivedTitles.delete(id)
    this.host.explicitRemoteOpens.delete(id)
  }
  mergeThreadRows(rows: any[]): string[] {
    const fresh: string[] = []
    for (const row of rows) if (this.setThreadRow(row)) fresh.push(String(row.id))
    return fresh
  }
  // Gateway include coalescing. A reconnect replay can name hundreds of
  // distinct thread ids within seconds; firing one bounded include read
  // per id floods the gateway with concurrent single-id reads (observed:
  // 409 requests in ~26s). Ids reaching the gateway branch of
  // ensureThreadRow are queued on this instance, dispatched after a
  // short 50ms window in bounded chunks of 40 (the comma-list size the
  // pinned-rows read at ensureScopePinnedRows already uses), one chunk
  // at a time: ids arriving while a chunk is in flight accumulate for
  // the next chunk instead of racing parallel reads, and a full chunk
  // dispatches immediately instead of waiting out the window. Each
  // chunk's rows merge once, then every queued caller settles; a failed
  // chunk settles its callers with no row merged (the old single-id
  // failure semantics: includeFetched keeps the id marked, a forced
  // ensure retries) and the drain continues with the next chunk.
  // Same-id dedupe stays in ensureThreadRow via includePromises, so a
  // queued id is enqueued at most once per in-flight ensure, and the
  // local direct branches in ensureThreadRow keep first refusal before
  // anything reaches this queue.
  private fetchIncludedThreads(threadId: string): Promise<void> {
    return new Promise<void>((resolve) => {
      this.includeBatchQueue.push({ id: threadId, resolve })
      if (this.includeBatchRunning) return
      if (this.includeBatchQueue.length >= 40) {
        if (this.includeBatchTimer !== undefined) { clearTimeout(this.includeBatchTimer); this.includeBatchTimer = undefined }
        void this.drainIncludeBatch()
        return
      }
      if (this.includeBatchTimer !== undefined) return
      this.includeBatchTimer = setTimeout(() => {
        this.includeBatchTimer = undefined
        void this.drainIncludeBatch()
      }, 50)
    })
  }
  private async drainIncludeBatch(): Promise<void> {
    if (this.includeBatchRunning) return
    this.includeBatchRunning = true
    if (this.includeBatchTimer !== undefined) { clearTimeout(this.includeBatchTimer); this.includeBatchTimer = undefined }
    try {
      while (this.includeBatchQueue.length) {
        const chunk = this.includeBatchQueue.splice(0, 40)
        const ids = chunk.map(entry => entry.id)
        try {
          // Bounded include: the gateway treats `include` as page
          // retention, not a single-row filter. Without `limit` it
          // returns the full archive (~1500 rows / ~690KB here), and
          // merging that on every direct open or unknown-thread WS
          // event blocks the renderer for seconds. `limit=1` with the
          // running-subagents scope returns the requested rows (plus
          // their family/pinned page-mates) in ~25 rows; no `agent`
          // filter, so cross-harness rows still merge exactly as the
          // single-id read merged them.
          const data = await bridge().api('GET', `/api/threads?limit=1&subagents=running&include=${encodeURIComponent(ids.join(','))}`)
          const rows = Array.isArray(data?.threads) ? data.threads : []
          const fresh = this.mergeThreadRows(rows)
          this.host.workspace.syncPinnedSessions()
          for (const fid of fresh) {
            const row = this.host.threads.get(fid)
            // Ordinary other-harness rows merge silently for direct
            // opens; only in-scope rows and subagent lineage rows are
            // broadcast.
            if (row && this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
          }
          for (const id of ids) {
            const row = this.host.threads.get(id)
            const pid = row?.subagent?.parentThreadId
            if (pid) {
              const parentState = this.host.byRealId.get(String(pid))
              if (parentState) this.host.frames.pushControlProjection(parentState)
            }
          }
        } catch { /* a failed chunk keeps the original path per caller: no row, no fake state; the drain moves on */ }
        for (const entry of chunk) entry.resolve()
      }
    } finally {
      this.includeBatchRunning = false
    }
  }
  ensureThreadRow(threadId: string, force = false): Promise<void> {
    if (!threadId) return Promise.resolve()
    const existing = this.includePromises.get(threadId)
    if (existing) return existing
    if (!force && (this.host.threads.has(threadId) || this.includeFetched.has(threadId))) return Promise.resolve()
    this.includeFetched.add(threadId)
    const promise = (async () => {
      try {
        if (this.host.codex.localCodexActive() && this.host.currentHarness === 'codex') {
          // Direct open in the local scope resolves the row through the
          // sidecar (open also loads the thread into the shared app-server
          // for later sends). A sidecar rejection (cross-harness subagent,
          // foreign thread) is not a write outcome: fall through to the
          // bounded gateway include below purely to resolve the row's
          // provenance and parent linkage, mirroring the local-agent branch
          // — writes for non-owned rows still fail closed at their own
          // channel checks, and merged rows still pass every caller's
          // scope check before anything is sent. Without the fallthrough a
          // cross-harness child of an open Codex parent never entered the
          // catalog at all (the local list cannot hold it).
          const knownCodex = this.host.threads.get(threadId)
          if (!knownCodex?.subagent && (!knownCodex?.harness || knownCodex.harness === 'codex')) {
            try {
              const opened = await this.host.codex.localCall('open', { threadId, subscribe: false })
              const thread = opened?.thread
              if (thread?.id) {
                const fresh = this.host.codex.mergeLocalCodexRows([thread])
                this.host.workspace.syncPinnedSessions()
                for (const row of fresh) {
                  if (row && this.host.scopeVisible(row) && !this.announcedSessions.has(String(row.id))) this.host.frames.emitAdded(row)
                }
                return
              }
            } catch { /* fall through to the gateway include read below */ }
          }
        }
        if (this.host.agent.localAgentActive()) {
          // Direct open in the local scope resolves the row through the
          // sidecar (open also resumes the thread in the shared
          // AgentHost for later sends). A sidecar rejection (desktop
          // mirror, cross-harness subagent, foreign thread) is not a
          // write outcome: fall through to the bounded gateway include
          // below purely to resolve the row's provenance, so callers can
          // pre-select the gateway channel for non-owned rows instead of
          // failing closed or querying the wrong host. Merged rows still
          // pass every caller's scope check before anything is sent.
          const known = this.host.threads.get(threadId)
          if (!known?.subagent && !this.host.agent.localAgentMirrorRow(known)) {
            try {
              const opened = await this.host.agent.localAgentCall('open', { threadId, subscribe: false })
              const thread = opened?.thread
              if (thread?.id) {
                const fresh = this.host.agent.mergeLocalAgentRows([thread])
                this.host.workspace.syncPinnedSessions()
                for (const row of fresh) {
                  if (row && this.host.scopeVisible(row) && !this.announcedSessions.has(String(row.id))) this.host.frames.emitAdded(row)
                }
                return
              }
            } catch { /* fall through to the gateway include read below */ }
          }
        }
        // Gateway fallback: the bounded include read, coalesced across
        // distinct ids on this instance (see fetchIncludedThreads).
        await this.fetchIncludedThreads(threadId)
      } catch { /* business failure keeps the original path: no row, no fake state */ }
    })().finally(() => { this.includePromises.delete(threadId) })
    this.includePromises.set(threadId, promise)
    return promise
  }
  // Gateway sidebar-delta scope identity: same limit/subagents/agent set on
  // the seeding page fetch and on every deltaRefresh, so `since` resolves
  // against the snapshot the page fetch stored instead of re-reading the
  // full page on the first delta.
  deltaScopeKey(limit: number, harness?: string): string {
    return `limit=${limit}|subagents=running|agent=${harness || ''}`
  }
  async fetchThreadRowsPage(limit: number, harness = this.host.currentHarness, project?: string, withDelta = false): Promise<{ rows: any[]; hasMore: boolean; sidebarRevision?: string }> {
    if (this.host.codex.localCodexActive() && (!harness || harness === 'codex')) {
      // Local list: the sidecar paginates by offset cursor (500/page);
      // accumulate to the requested prefix without merging (callers merge
      // page/matched rows themselves, as on the gateway path).
      const rows: any[] = []
      let cursor: string | null = null
      let hasMore = false
      do {
        const pageSize = Math.min(500, Math.max(1, limit - rows.length))
        const data = await this.host.codex.localCall('list', {
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
          ...(project ? { projectPath: project } : {}),
        })
        for (const row of Array.isArray(data?.threads) ? data.threads : []) {
          const id = str(row?.id || '')
          if (!id) continue
          this.host.codex.localRowIds.add(id)
          rows.push({ ...row, harness: 'codex' })
        }
        hasMore = data?.hasMore === true
        cursor = typeof data?.nextCursor === 'string' ? data.nextCursor : null
      } while (cursor && hasMore && rows.length < limit)
      return { rows: rows.slice(0, limit), hasMore }
    }
    if (this.host.agent.localAgentActive() && (!harness || harness === this.host.agent.localAgentHarness)) {
      // Direct list: same offset-cursor pagination as the Codex sidecar,
      // tagged with the entered harness (the sidecar rows carry no harness
      // field of their own).
      const rows: any[] = []
      const listedAt = Date.now()
      let cursor: string | null = null
      let hasMore = false
      do {
        const pageSize = Math.min(500, Math.max(1, limit - rows.length))
        const data = await this.host.agent.localAgentCall('list', {
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
          ...(project ? { projectPath: project } : {}),
        })
        for (const row of Array.isArray(data?.threads) ? data.threads : []) {
          const id = str(row?.id || '')
          if (!id) continue
          this.host.agent.localAgentRowIds.add(id)
          const mapped: any = { ...row, harness: this.host.agent.localAgentHarness }
          if (mapped.goal?.status !== 'active' && mapped.status !== 'running' && mapped.localSettledAtMs === undefined) mapped.localSettledAtMs = listedAt
          rows.push(mapped)
        }
        hasMore = data?.hasMore === true
        cursor = typeof data?.nextCursor === 'string' ? data.nextCursor : null
      } while (cursor && hasMore && rows.length < limit)
      return { rows: rows.slice(0, limit), hasMore }
    }
    const agent = harness ? `&agent=${encodeURIComponent(harness)}` : ''
    const projectParam = project ? `&project=${encodeURIComponent(project)}` : ''
    const data = await bridge().api('GET', `/api/threads?limit=${limit}&subagents=running${agent}${projectParam}${withDelta ? '&delta=1' : ''}`)
    return {
      rows: Array.isArray(data?.threads) ? data.threads : [],
      hasMore: data?.hasMore === true,
      ...(typeof data?.sidebarRevision === 'string' && data.sidebarRevision ? { sidebarRevision: data.sidebarRevision } : {}),
    }
  }
  private async fetchThreadsPage(limit: number): Promise<{ fresh: string[]; ids: string[] }> {
    const epoch = this.host.harnessEpoch
    const harnessAtFetch = this.host.currentHarness
    const { rows, hasMore, sidebarRevision } = await this.fetchThreadRowsPage(limit, harnessAtFetch, undefined, true)
    const fresh = this.mergeThreadRows(rows)
    if (epoch === this.host.harnessEpoch) this.host.workspace.syncPinnedSessions()
    // Pins older than the recency window are not in this page on the local
    // paths; merge their rows now so the pinned section is complete
    // without waiting for a project expand that may never come.
    if (epoch === this.host.harnessEpoch) {
      const pinnedRows = await this.host.workspace.ensureScopePinnedRows(epoch).catch(() => [] as any[])
      if (epoch === this.host.harnessEpoch) {
        for (const row of pinnedRows) {
          const id = String(row.id)
          if (!fresh.includes(id)) fresh.push(id)
          if (this.host.scopeVisible(row) && !this.announcedSessions.has(id)) this.host.frames.emitAdded(row)
        }
      }
    }
    // Scope-bound writeback only if no switch landed mid-flight: a stale
    // page must not overwrite the new scope's revision/freshness stamps.
    // The seeded revision belongs to the scope it was fetched under; once
    // the harness is known (or changed) that scope may no longer match the
    // delta scope, in which case the first delta falls back to a full page
    // and re-seeds under the current scope.
    if (epoch === this.host.harnessEpoch) {
      this.threadsHasMore = hasMore
      if (sidebarRevision && this.deltaScopeKey(limit, harnessAtFetch) === this.deltaScopeKey(this.threadsLimit, this.host.currentHarness)) {
        this.sidebarRevision = sidebarRevision
        this.sidebarRevisionScope = this.deltaScopeKey(limit, harnessAtFetch)
      }
      this.threadsAt = Date.now()
    }
    return { fresh, ids: rows.map(row => String(row?.id || '')) }
  }
  async ensureThreads(force = false): Promise<any[]> {
    if (!force && this.host.threads.size && Date.now() - this.threadsAt < 10000) return [...this.host.threads.values()]
    if (!this.threadsFetchPromise) {
      this.threadsFetchPromise = this.fetchThreadsPage(this.threadsLimit)
        .catch(() => ({ fresh: [] as string[], ids: [] as string[] }))
        .finally(() => { this.threadsFetchPromise = undefined })
    }
    await this.threadsFetchPromise
    return [...this.host.threads.values()]
  }
  // On-demand per-project prefix pages: expanding a project in the sidebar
  // fetches only that project's newest rows (gateway project filter, prefix
  // limit 5/10/15...), never the global list, and only on expand/more —
  // closed projects are never pre-fetched. Entries are isolated by harness
  // + normalized path; a fetch resolving after a harness switch is dropped
  // whole (no merge, announce or workspace frame) via the epoch captured
  // at call time. Already-fetched pages re-announce their cached rows on
  // a later expand in the same scope (e.g. after switching away and back,
  // where the switch removed their summaries).
  ensureProjectPage(projectPath: string, wantLimit: number): Promise<void> {
    const path = str(projectPath)
    const want = Math.min(20000, Math.max(1, Math.ceil(wantLimit) || 5))
    if (!path || path.length > 4096) return Promise.resolve()
    const harness = this.host.currentHarness || ''
    const epoch = this.host.harnessEpoch
    const key = `${harness}\u0000${workspacePathKey(path)}`
    let entry = this.projectPages.get(key)
    if (!entry) {
      entry = { harness, limit: 0, desired: 0, hasMore: true, ids: [], inflight: null }
      this.projectPages.set(key, entry)
    }
    entry.desired = Math.max(entry.desired, want)
    if (entry.inflight) return entry.inflight
    const stale = () => epoch !== this.host.harnessEpoch || harness !== (this.host.currentHarness || '')
    const dispatchPage = () => {
      hostBus().emit('cmc:project-page', { path, harness, limit: entry!.limit, hasMore: entry!.hasMore })
    }
    entry.inflight = (async () => {
      try {
        while (!stale() && entry!.hasMore && entry!.limit < entry!.desired) {
          const fetchLimit = entry!.desired
          const page = await this.fetchThreadRowsPage(fetchLimit, harness || undefined, path).catch(() => null)
          if (!page) { if (!stale()) dispatchPage(); return }
          if (stale()) return
          this.mergeThreadRows(page.rows)
          this.host.workspace.refreshLocalReading()
          this.host.workspace.syncPinnedSessions()
          entry!.limit = fetchLimit
          entry!.hasMore = page.hasMore
          entry!.ids = page.rows.map(row => String(row?.id || '')).filter(Boolean)
        }
        if (stale()) return
        for (const id of entry!.ids) {
          const row = this.host.threads.get(id)
          if (!row || this.announcedSessions.has(id)) continue
          if (this.host.scopeVisible(row)) { this.host.frames.emitAdded(row); this.host.workspace.pushAccessGrant(id) }
        }
        const views = await this.host.workspace.workspaces().catch(() => [] as any[])
        if (stale()) return
        const view = views.find((v: any) => workspacePathKey(v.path) === workspacePathKey(path))
        if (view) this.host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: view })
        dispatchPage()
      } catch { /* a failed page keeps its previous limit; the next expand/more retries */ }
      finally { entry!.inflight = null }
    })()
    return entry.inflight
  }
  // Explicit-search only prefix expansion: the gateway list API has no
  // offset cursor, so a title/path scan beyond the sidebar page refetches
  // geometrically growing prefixes (200 -> 800 -> 3200 -> ...) and stops as
  // soon as enough matches are found. Only matched rows merge into the
  // cache and are announced (at most the search result cap), so neither
  // the sidebar store nor later switch/delta reads inherit a swollen
  // limit or a cache full of unannounced rows.
  // `isStale` (call AbortSignal and/or harness epoch moved on) is checked
  // when a queued run starts, before every prefix fetch, after each fetch
  // returns, and before merging/announcing each matched row: a superseded
  // search must neither keep pulling prefixes nor insert rows announced
  // under the scope it started in.
  expandSearchMatches(query: string, isStale?: () => boolean): Promise<any[]> {
    const run = this.searchExpandChain.then(() => (isStale?.() ? [] : this.expandSearchMatchesNow(query, isStale)))
    this.searchExpandChain = run.catch(() => undefined)
    return run
  }
  private async expandSearchMatchesNow(query: string, isStale?: () => boolean): Promise<any[]> {
    const matched: any[] = []
    const seen = new Set<string>()
    let limit = this.threadsLimit
    let guard = 0
    while (matched.length < 20 && guard++ < 5) {
      if (isStale?.()) break
      limit = Math.min(20000, limit * 4)
      let page: { rows: any[]; hasMore: boolean }
      try { page = await this.fetchThreadRowsPage(limit) } catch { break }
      if (isStale?.()) break
      for (const row of page.rows) {
        if (isStale?.()) break
        const id = String(row?.id || '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        if (!`${row.title || ''} ${row.projectPath || ''}`.toLowerCase().includes(query)) continue
        if (!this.host.scopeVisible(row)) continue
        this.setThreadRow(row)
        if (!this.announcedSessions.has(id)) this.host.frames.emitAdded(this.host.threads.get(id) || row)
        matched.push(this.host.threads.get(id) || row)
        if (matched.length >= 20) break
      }
      if (isStale?.()) break
      if (!page.hasMore) { this.threadsHasMore = false; break }
      if (limit >= 20000) break
    }
    return matched
  }
  // Live list maintenance through the gateway sidebar delta: changed rows
  // merge + stream as added frames, removals drop unopened rows only.
  // Single-flight with a trailing rerun; no timers.
  deltaRefresh(): Promise<void> {
    if (this.host.codex.localCodexActive()) return this.host.codex.localDeltaRefresh()
    if (this.host.agent.localAgentActive()) return this.host.agent.localAgentDeltaRefresh()
    if (this.deltaPromise) { this.deltaAgain = true; return this.deltaPromise }
    this.deltaPromise = (async () => {
      try {
        do {
          this.deltaAgain = false
          // Coalesce with an in-flight scope page fetch: it merges the page
          // and seeds the delta revision, so the delta below goes out with
          // `since` instead of a second full read. Await failures fall
          // through to the normal full-page fallback.
          if (this.pageFetchPromise) { try { await this.pageFetchPromise } catch {} }
          if (this.threadsFetchPromise) { try { await this.threadsFetchPromise } catch {} }
          const epoch = this.host.harnessEpoch
          const scopeKey = this.deltaScopeKey(this.threadsLimit, this.host.currentHarness)
          const since = this.sidebarRevision && this.sidebarRevisionScope === scopeKey ? `&since=${encodeURIComponent(this.sidebarRevision)}` : ''
          const agent = this.host.currentHarness ? `&agent=${encodeURIComponent(this.host.currentHarness)}` : ''
          const data = await bridge().api('GET', `/api/threads?limit=${this.threadsLimit}&subagents=running${agent}&delta=1${since}`)
          const staleScope = epoch !== this.host.harnessEpoch
          const affectedParents = new Set<string>()
          if (data?.sidebarDelta) {
            if (!staleScope) {
              if (typeof data.sidebarRevision === 'string' && data.sidebarRevision) { this.sidebarRevision = data.sidebarRevision; this.sidebarRevisionScope = scopeKey }
              this.threadsHasMore = data?.hasMore === true
            }
            const changed: any[] = Array.isArray(data.changed?.threads) ? data.changed.threads : []
            for (const row of changed) {
              this.setThreadRow(row)
              // Row model moves on other clients (switch while idle): keep an
              // open session's actual model current without a refetch.
              if (!staleScope) {
                const rowState = this.host.byRealId.get(String(row?.id || ''))
                if (rowState && this.host.models.applyAuthoritativeModel(rowState, row?.model, row?.effort || row?.reasoningEffort, null)) this.host.frames.pushControlProjection(rowState)
              }
              if (row?.subagent?.parentThreadId) affectedParents.add(String(row.subagent.parentThreadId))
              // Announce from the merged row, not the raw delta row: the
              // merge may have kept a settled status (stale-running
              // guard) or an authoritative title the raw row lacks.
              const merged = this.host.threads.get(String(row?.id || '')) || row
              if (!staleScope && this.host.scopeVisible(merged)) this.host.frames.emitAdded(merged)
              if (!staleScope) this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [merged.id, this.childRowRunning(merged)] })
            }
            const removed: any[] = Array.isArray(data.removed?.threads) ? data.removed.threads : []
            for (const rid of removed) {
              const id = String(rid)
              const parent = this.host.threads.get(id)?.subagent?.parentThreadId
              if (parent) affectedParents.add(String(parent))
              if (!this.host.byRealId.has(id)) this.deleteThreadRow(id)
            }
          } else {
            const rows = Array.isArray(data?.threads) ? data.threads : []
            for (const row of rows) if (row?.subagent?.parentThreadId) affectedParents.add(String(row.subagent.parentThreadId))
            this.mergeThreadRows(rows)
            if (!staleScope) {
              this.threadsHasMore = data?.hasMore === true
              if (typeof data?.sidebarRevision === 'string' && data?.sidebarRevision) { this.sidebarRevision = data.sidebarRevision; this.sidebarRevisionScope = scopeKey }
              // Full-page fallback announces EVERY merged row, not only
              // fresh ones: a known row whose title or status changed
              // since it was announced (rename on another client, a
              // turn that settled) must re-emit its summary and status
              // here, or the sidebar keeps the stale name/'running'
              // until the next delta. emitAdded's signature gate keeps
              // unchanged rows silent, so this is not a per-message
              // refresh. Merged rows also join workspace membership
              // with a summary here, or the workspace lists ids the
              // session store never heard of.
              const seenRows = new Set<string>()
              for (const rawRow of rows) {
                const fid = String(rawRow?.id || '')
                if (!fid || seenRows.has(fid)) continue
                seenRows.add(fid)
                const row = this.host.threads.get(fid)
                if (!row) continue
                const rowState = this.host.byRealId.get(fid)
                if (rowState && this.host.models.applyAuthoritativeModel(rowState, row.model, row.effort || row.reasoningEffort, null)) this.host.frames.pushControlProjection(rowState)
                if (this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
                this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [row.id, this.childRowRunning(row)] })
              }
            }
          }
          if (!staleScope) this.host.workspace.syncPinnedSessions()
          if (!staleScope) this.threadsAt = Date.now()
          for (const pid of affectedParents) {
            const parentState = this.host.byRealId.get(pid)
            if (parentState) this.host.frames.pushControlProjection(parentState)
          }
        } while (this.deltaAgain)
      } catch { /* delta refresh is opportunistic; list reads stay cached */ }
    })().finally(() => { this.deltaPromise = undefined })
    return this.deltaPromise
  }
  // Effective live-ness of a child row: the thread row's own running
  // status/goal, an open turn in a followed child state, or a live task
  // state learned from receipts/polls (a starting child whose row is not
  // yet 'running' still counts as live here, never as finished history).
  // Effective sidebar title for a thread row: a learned upstream title
  // (auto-generated name or an explicit rename) always wins; the title
  // derived from the first real user message only fills the gap while
  // the upstream has produced no real name. Placeholder titles carried
  // by fresh rows ('新对话' and friends) count as no name at all.
  effectiveTitleOf(thread: any): string {
    const id = String(thread?.id || '')
    if (id) {
      const upstream = this.upstreamTitles.get(id)
      if (upstream) return upstream
    }
    const rowTitle = str(thread?.title || '')
    if (rowTitle && !isPlaceholderTitle(rowTitle)) return rowTitle
    if (id) {
      const derived = this.derivedTitles.get(id) || this.host.byRealId.get(id)?.derivedTitle || this.host.states.get(id)?.derivedTitle
      if (derived) return derived
    }
    return ''
  }
  effectiveTitleForState(state: ThreadState): string {
    return this.effectiveTitleOf({ id: state.realId, title: this.host.threads.get(state.realId)?.title || state.title })
  }
  rememberUpstreamTitle(id: string, title: unknown): boolean {
    const cleaned = cleanUpstreamTitle(title)
    if (!id || !cleaned || isPlaceholderTitle(cleaned)) return false
    if (this.upstreamTitles.get(id) === cleaned) return false
    this.upstreamTitles.set(id, cleaned)
    return true
  }
  noteDerivedTitle(state: ThreadState, text: unknown): boolean {
    if (state.derivedTitle && state.realId && this.derivedTitles.has(state.realId)) return false
    const derived = deriveThreadTitle(text)
    if (!derived) return false
    if (!state.derivedTitle) state.derivedTitle = derived
    let changed = false
    if (state.realId && !this.derivedTitles.has(state.realId)) {
      this.derivedTitles.set(state.realId, derived)
      changed = true
    }
    if (changed && state.realId && !this.upstreamTitles.get(state.realId)) {
      state.title = this.effectiveTitleForState(state)
      const row = this.host.threads.get(state.realId)
      if (row) this.host.frames.emitAdded(row)
      if (state.followQueues.size) this.host.frames.pushControlProjection(state)
    }
    return changed
  }
  syncStateTitle(state: ThreadState): void {
    const eff = this.effectiveTitleForState(state)
    if (eff) state.title = eff
  }
  // Explicit-completion evidence newer than a row snapshot: the last
  // processed turn completion landed after this row was stamped, no
  // newer turn has started since (turnStartMs is still that completed
  // turn's), and the state is not running. A running snapshot this old
  // is stale — a genuinely new turn bumps the row past settledAtMs or
  // raises running/turnStartMs first. Receipt-proven live subagents
  // are exempt, so a starting/running child is never settled from
  // timestamps alone.
  private settledEvidence(id: string, rowTime: number, isSubagent: boolean): boolean {
    if (!id) return false
    const st = this.host.byRealId.get(id)
    if (!st || st.running || st.settledAtMs <= 0) return false
    if (st.turnStartMs > st.settledAtMs) return false
    if (st.settledAtMs < rowTime) return false
    if (isSubagent && this.host.childLiveStates.has(id)) return false
    return true
  }
  // A 'running' row snapshot that predates — or, against an already
  // settled stored row, merely follows — the latest explicit turn
  // completion with no newer turn started since. The second form
  // covers snapshots re-stamped after completion (e.g. an automatic
  // title upsert that preserves the still-'running' status): the
  // stored row already settled to idle and no turn has opened since,
  // so the snapshot's newer stamp alone is not new-turn evidence. A
  // real new turn raises running/turnOpen/turnStartMs via its events
  // before any list row for it merges.
  staleRunningSnapshot(row: any): boolean {
    if (row?.status !== 'running' || row?.goal?.status === 'active') return false
    const id = String(row?.id || '')
    if (!id || (row?.subagent && this.host.childLiveStates.has(id))) return false
    if (this.settledEvidence(id, numTime(row.updatedAt ?? row.createdAt), !!row?.subagent)) return true
    if (this.host.codex.gatewayRunning.has(id)) return false
    const st = this.host.byRealId.get(id)
    if (!st || st.running || st.turnOpen || st.settledAtMs <= 0 || st.turnStartMs > st.settledAtMs) return false
    const stored = this.host.threads.get(id)
    return !!stored && stored !== row && stored.status !== 'running'
  }
  childRowRunning(row: any): boolean {
    const id = String(row?.id || '')
    if (row?.goal?.status === 'active') return true
    if (row?.status === 'running') return !this.staleRunningSnapshot(row)
    // An open wire stream can outlive the turn after a missed completion.
    const end = this.finishedAt(row)
    if (end || (row?.subagent && SubagentCatalog.TASK_TERMINAL_STATES.has(row.status))) {
      const st = this.host.byRealId.get(id)
      return st?.running === true && st.turnStartMs > (end || numTime(row.updatedAt ?? row.createdAt))
    }
    if (this.settledEvidence(id, numTime(row.updatedAt ?? row.createdAt), !!row?.subagent)) return false
    return (id !== '' && this.host.childLiveStates.has(id)) || (id !== '' && this.host.byRealId.get(id)?.turnOpen === true)
  }
  summaryOf(thread: any): Record<string, unknown> {
    const subagent = thread?.subagent
    const childState = subagent?.parentThreadId ? this.host.byRealId.get(String(thread.id)) : undefined
    const running = this.childRowRunning(thread)
    const title = this.effectiveTitleOf(thread)
    const completed = subagent?.parentThreadId && thread.status === 'completed' && !running
    return {
      agentAvailable: true,
      sessionId: thread.id,
      updatedAt: numTime(thread.updatedAt ?? thread.createdAt),
      running,
      blank: thread.blank === true,
      ...(subagent ? { origin: 'subagent' } : {}),
      ...(subagent?.parentThreadId ? { parentSessionId: subagent.parentThreadId, parentId: subagent.parentThreadId } : {}),
      ...(thread.projectPath ? { cwd: workspaceDisplayPath(thread.projectPath) } : {}),
      projections: {
        kind: 'cached', asOfSeq: 0,
        values: {
          // Omit (never undefined): the upstream $events consumer rejects
          // the whole generation on a nested undefined (isRemoteJsonValue),
          // so an untitled thread would pin the shell in `connecting`.
          ...(title ? { title } : {}),
          sessionListMetadata: { blank: false, lastPromptAt: numTime(thread.updatedAt ?? thread.createdAt) },
          ...(childState?.tokenUsage ? { tokenUsage: this.host.models.tokenUsageValue(childState) } : {}),
          ...(childState || completed ? {
            subagentTiming: {
              ...(childState ? { settledMs: childState.stats.llmMs + childState.stats.toolMs } : {}),
              ...(childState?.turnOpen && running ? { active: { since: childState.turnStartMs || numTime(thread.updatedAt ?? thread.createdAt), through: Date.now() } } : {}),
              ...(completed || childState?.lastTurnCompleted !== undefined ? { lastTurnCompleted: completed || childState?.lastTurnCompleted } : {}),
            },
          } : {}),
        },
      },
    }
  }
}
