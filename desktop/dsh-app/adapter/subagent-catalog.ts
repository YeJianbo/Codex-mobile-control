import type { GatewayTransport } from '../gateway-adapter.ts'
import { subagentActionKindOf } from './event-converter.ts'
import { hostBus } from '../host-bus'
import { bridge, str, numTime } from './bridge.ts'
import { HARNESS_LABELS, harnessLabel, compactModelName } from './model-names.ts'
import { ThreadState } from './session-state.ts'

export class SubagentCatalog {

  // taskId -> parentThreadId and childId -> parentThreadId learned from
  // poll registrations/dispatches: lets sidecar rows (which carry no
  // parent linkage of their own) be classified as subagents at merge
  // time instead of leaking into the ordinary list for their harness.
  subagentTaskParents = /* @__PURE__ */ new Map<string, string>();
  subagentChildParents = /* @__PURE__ */ new Map<string, string>();
  // childId -> scheduling model/effort learned from native collab spawn
  // and subagent-activity details (only fields the item actually carries;
  // bounded FIFO 256). Used only when neither the opened child's reported
  // actuals nor the server-projected row meta provide a value — never
  // filled from the parent session.
  private childSpawnMeta = /* @__PURE__ */ new Map<string, { model?: string; effort?: string }>();
  // childId -> last absence-recheck time (see fetchRunningSubagents): a
  // known-live child missing from a fresh running page is re-read by id
  // at most this often, so stale live entries settle without turning
  // every running-page pass into per-child include reads.
  private childRecheckAt = /* @__PURE__ */ new Map<string, number>();
  // Set when fetchRunningSubagents is re-requested while a fetch is in
  // flight: the in-flight pass may have raced a child's status flip, so
  // one trailing pass runs after it settles instead of dropping the call.
  private runningChildrenAgain = false;
  // Visible-task status polls (see registerTaskPoll): one bounded,
  // single-flight timer chain per receipt-named task, capped in count,
  // attempts, and lifetime; cleared on terminal state or scope change.
  private taskPolls = /* @__PURE__ */ new Map();
  // Single-flight running-subagents page fetch (see fetchRunningSubagents).
  private runningChildrenPromise;
  // Per-parent finished-subagent history cursors: the initial window is
  // the newest 5 finished children; older pages load only on user request
  // (cmc:subagent-more), one real gateway cursor page at a time.
  private subagentPages = /* @__PURE__ */ new Map();

  constructor(private readonly host: GatewayTransport) {}

  // Live child state for the cross_harness_start creation card: the tool
  // receipt froze `starting` at creation time, so the card's state must
  // follow the child thread row (running -> settled) instead of the
  // registration response forever. Dispatches `cmc:child-state` (keyed by
  // taskId when the binding is known, else childId) and mirrors the latest
  // entry into window.__cmcChildStates for rows mounted later.
  childStateOf(row: any): string | undefined {
    const status = str(row?.status || '')
    if (status === 'running' || str(row?.goal?.status || '') === 'active') return 'running'
    if (status === 'error') return 'error'
    if (status === 'interrupted' || status === 'cancelled') return status
    if (status === 'completed' || status === 'idle') return 'completed'
    return status || undefined
  }
  dispatchChildState(detail: { taskId?: string; childId?: string; parentSessionId?: string; state?: string }, authoritative = false): void {
    if (!detail.taskId && !detail.childId) return
    if (detail.taskId && detail.childId) this.host.subagentTaskChildren.set(detail.taskId, detail.childId)
    this.host.workspace.rememberSubagentParents(detail.taskId, detail.childId, detail.parentSessionId)
    if (authoritative && detail.childId && detail.state) this.noteChildLiveState(detail.childId, detail.state)
    if (typeof window === 'undefined') return
    const entry: Record<string, string> = {
      ...(detail.state ? { state: detail.state } : {}),
      ...(detail.childId ? { childId: detail.childId } : {}),
    }
    try {
      const cache = ((window as any).__cmcChildStates ||= {})
      if (detail.childId) cache[detail.childId] = entry
      if (detail.taskId) cache[detail.taskId] = entry
      hostBus().emit('cmc:child-state', { ...detail })
    } catch { /* live-card refresh is best-effort; the receipt stays as recorded */ }
  }
  private noteChildLiveState(childId: string, state: string): void {
    const normalized = state.trim().toLowerCase()
    if (SubagentCatalog.TASK_TERMINAL_STATES.has(normalized)) { this.host.childLiveStates.delete(childId); return }
    if (!SubagentCatalog.CHILD_LIVE_STATES.has(normalized)) return
    this.host.childLiveStates.set(childId, normalized === 'running' || normalized === 'waiting_approval' ? 'running' : 'starting')
    while (this.host.childLiveStates.size > 512) {
      const oldest = this.host.childLiveStates.keys().next().value as string | undefined
      if (!oldest) break
      this.host.childLiveStates.delete(oldest)
    }
  }
  // Re-announce one known child after its live task state changed: the
  // summary's running flag and the parent's catalog projection must follow
  // the task state even when the thread row itself has not flipped to
  // 'running' (starting) or has not settled yet (just finished).
  refreshChildCatalog(childId: string, parentState?: ThreadState): void {
    const row = this.host.threads.get(childId)
    if (row?.subagent && this.host.scopeVisible(row)) {
      this.host.frames.emitAdded(row)
      this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [childId, this.host.sidebar.childRowRunning(row)] })
    }
    const parentId = row?.subagent?.parentThreadId ? String(row.subagent.parentThreadId) : ''
    const parent = parentState || (parentId ? this.host.byRealId.get(parentId) : undefined)
    if (parent) this.host.frames.pushControlProjection(parent)
  }
  // Self-updating creation cards without any status/followup call in the
  // chat: a start receipt names only the taskId (+ frozen `starting`), so
  // the adapter polls the parent-scoped status read for exactly the tasks
  // whose receipts are visible in an open timeline. Bounded and
  // single-flight: at most 16 tracked tasks, one in-flight request per
  // task, 5s cadence (exponential backoff to 30s on failure), 300 ticks
  // (~25 min) hard cap, terminal states stop the chain, and consume=0
  // means a read never consumes the completion notification. The taskId
  // must be a UUID (server-enforced, and the main-process allowlist only
  // admits that shape) — anything else from a tool output is not polled.
  private static readonly TASK_POLL_INTERVAL_MS = 5000
  private static readonly TASK_POLL_MAX_TICKS = 300
  private static readonly TASK_POLL_MAX_TRACKED = 16
  static readonly TASK_TERMINAL_STATES = new Set(['completed', 'failed', 'error', 'interrupted', 'cancelled', 'canceled', 'stopped'])
  // Task states that prove a child is not finished yet. 'accepted' and
  // 'uncertain' submissions have not confirmed a running turn, so they
  // normalize to 'starting'; 'waiting_approval' is a running turn.
  private static readonly CHILD_LIVE_STATES = new Set(['starting', 'running', 'waiting_approval', 'accepted', 'uncertain'])
  registerTaskPoll(taskId: string, parentId: string, stateLabel?: string): void {
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(taskId)) return
    this.host.workspace.rememberSubagentParents(taskId, undefined, parentId)
    if (stateLabel && SubagentCatalog.TASK_TERMINAL_STATES.has(stateLabel)) {
      this.unregisterTaskPoll(taskId)
      return
    }
    if (this.taskPolls.has(taskId)) return
    while (this.taskPolls.size >= SubagentCatalog.TASK_POLL_MAX_TRACKED) {
      const oldest = this.taskPolls.keys().next().value as string | undefined
      if (!oldest) break
      this.unregisterTaskPoll(oldest)
    }
    const entry: any = { parentId, epoch: this.host.harnessEpoch, ticks: 0, failures: 0, inflight: false, timer: undefined, lastState: undefined }
    this.taskPolls.set(taskId, entry)
    entry.timer = setTimeout(() => { void this.pollTaskStatus(taskId) }, 1000)
  }
  private unregisterTaskPoll(taskId: string): void {
    const entry = this.taskPolls.get(taskId)
    if (!entry) return
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    this.taskPolls.delete(taskId)
  }
  private async pollTaskStatus(taskId: string): Promise<void> {
    const entry = this.taskPolls.get(taskId)
    if (!entry || entry.inflight) return
    entry.ticks++
    if (entry.epoch !== this.host.harnessEpoch || entry.ticks > SubagentCatalog.TASK_POLL_MAX_TICKS) {
      this.unregisterTaskPoll(taskId)
      return
    }
    const parentState = this.host.byRealId.get(entry.parentId)
    // Visible only: while the parent is not followed, skip the fetch (the
    // tick budget still bounds the chain; reopening re-registers from the
    // receipt in history).
    if (parentState && parentState.followQueues.size > 0) {
      entry.inflight = true
      try {
        const data = await bridge().api('GET', `/api/subagents/tasks/${taskId}?parentId=${encodeURIComponent(entry.parentId)}&consume=0`)
        if (this.taskPolls.get(taskId) !== entry) return
        const task = data?.task
        const stateLabel = str(task?.state || '')
        const childId = str(task?.childId || '') || this.host.subagentTaskChildren.get(taskId) || undefined
        if (stateLabel) {
          const newlyBound = !!(childId && taskId && !this.host.subagentTaskChildren.has(taskId))
          this.dispatchChildState({ taskId, childId, parentSessionId: entry.parentId, state: stateLabel }, true)
          if (newlyBound && childId) {
            void this.host.sidebar.ensureThreadRow(childId, true).then(() => this.host.frames.pushControlProjection(parentState))
          }
          // A state change (starting -> running, running -> terminal) must
          // reach the header catalog and the child's summary even when the
          // binding did not change: previously only newlyBound refreshed
          // them, so a child bound while still starting kept its stale
          // not-running summary (and the history-total fallback) for its
          // whole run.
          if (childId && entry.lastState !== stateLabel) {
            this.refreshChildCatalog(childId, parentState)
            void this.fetchRunningSubagents()
          }
          entry.lastState = stateLabel
        }
        entry.failures = 0
        if (stateLabel && SubagentCatalog.TASK_TERMINAL_STATES.has(stateLabel)) {
          this.unregisterTaskPoll(taskId)
          return
        }
      } catch {
        entry.failures++
        // Task inspect can stay unavailable after the parent's workflow
        // step closes (the gateway rejects the read for a closed step),
        // while the child thread row remains readable: fall back to
        // that row so a finished child settles instead of spinning
        // until the tick cap. A still-running row simply re-merges as
        // running and clears nothing.
        const boundChildId = this.host.subagentTaskChildren.get(taskId)
        if (boundChildId) void this.host.sidebar.ensureThreadRow(boundChildId, true).then(() => this.refreshChildCatalog(boundChildId, parentState))
      } finally {
        entry.inflight = false
      }
    }
    if (this.taskPolls.get(taskId) !== entry) return
    const delay = entry.failures > 0
      ? Math.min(30000, SubagentCatalog.TASK_POLL_INTERVAL_MS * 2 ** entry.failures)
      : SubagentCatalog.TASK_POLL_INTERVAL_MS
    entry.timer = setTimeout(() => { void this.pollTaskStatus(taskId) }, delay)
  }
  // Running children ride no local list: while a local sidecar owns the
  // parent's scope, the sidecar page holds only that harness's own threads,
  // so cross-harness children (gateway threads linked to the parent) never
  // enter the catalog unless something fetches the gateway running scope.
  // One single-flight page read merges them (setThreadRow dispatches their
  // live states) and re-pushes every affected open parent's projection, so
  // the header count/catalog show the same running children the gateway
  // reports — on parent open, on each local delta, and right after a
  // cross_harness_start settles in the parent timeline.
  // Gateway page for the current local-agent harness, merged ahead of
  // sidecar list rows so cross-harness children carry their subagent
  // linkage before the sidecar merge is classified for the ordinary
  // list (finished children are not in the running scope).
  async mergeGatewayAgentPage(epoch = this.host.harnessEpoch): Promise<void> {
    const harness = this.host.currentHarness
    if (!harness) return
    const data = await bridge().api('GET', `/api/threads?limit=${this.host.sidebar.threadsLimit}&agent=${encodeURIComponent(harness)}`).catch(() => null)
    // A fetch resolving after a harness switch must not merge the old
    // scope's rows into the new scope's store.
    if (epoch !== this.host.harnessEpoch) return
    const rows = Array.isArray(data?.threads) ? data.threads : []
    if (rows.length) this.host.sidebar.mergeThreadRows(rows)
  }
  fetchRunningSubagents(): Promise<void> {
    // Single-flight with a trailing rerun: a call that lands while a fetch
    // is in flight must not be dropped — the in-flight page may predate a
    // child's starting -> running flip, and dropping the call left the
    // header on the finished-history fallback until some later event.
    if (this.runningChildrenPromise) { this.runningChildrenAgain = true; return this.runningChildrenPromise }
    const epoch = this.host.harnessEpoch
    this.runningChildrenPromise = (async () => {
      try {
        do {
          this.runningChildrenAgain = false
          const agent = this.host.currentHarness ? `&agent=${encodeURIComponent(this.host.currentHarness)}` : ''
          const data = await bridge().api('GET', `/api/threads?limit=${this.host.sidebar.threadsLimit}&subagents=running${agent}`)
          if (epoch !== this.host.harnessEpoch) break
          const rows: any[] = Array.isArray(data?.threads) ? data.threads : []
          const prevRunning = new Map<string, boolean>()
          const prevParent = new Map<string, string>()
          for (const row of rows) {
            const id = String(row?.id || '')
            if (!id) continue
            const prev = this.host.threads.get(id)
            if (prev) prevRunning.set(id, this.host.sidebar.childRowRunning(prev))
            const prevPid = prev?.subagent?.parentThreadId ? String(prev.subagent.parentThreadId) : ''
            if (prevPid) prevParent.set(id, prevPid)
          }
          // This page already includes main sessions. Reuse its running
          // evidence even for sessions the local sidecar never subscribed to.
          if (this.host.codex.localCodexActive()) {
            for (const row of rows) {
              if (row.harness !== 'codex' || row.subagent) continue
              const state = this.host.byRealId.get(row.id)
              if (row.status === 'running' && (!state?.settledAtMs || numTime(row.updatedAt) > state.settledAtMs)) {
                this.host.codex.gatewayRunning.add(row.id)
              } else if (row.status !== 'running') this.host.codex.gatewayRunning.delete(row.id)
            }
          }
          const fresh = new Set(this.host.sidebar.mergeThreadRows(rows))
          const affected = new Set<string>()
          for (const row of rows) {
            const pid = row?.subagent?.parentThreadId ? String(row.subagent.parentThreadId) : ''
            if (pid) affected.add(pid)
            const prevPid = prevParent.get(String(row?.id || ''))
            if (prevPid) affected.add(prevPid)
          }
          for (const fid of fresh) {
            const row = this.host.threads.get(fid)
            if ((row?.subagent || this.host.codex.gatewayRunning.has(fid)) && this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
          }
          // setThreadRow settles finished children. Announce newly live ones here.
          for (const row of rows) {
            const id = String(row?.id || '')
            if (!id || fresh.has(id)) continue
            const cur = this.host.threads.get(id)
            if (!cur?.subagent || !this.host.scopeVisible(cur)) continue
            const nowRunning = this.host.sidebar.childRowRunning(cur)
            if (nowRunning && prevRunning.get(id) === false) this.host.frames.emitAdded(cur)
          }
          for (const pid of affected) {
            const parentState = this.host.byRealId.get(pid)
            if (parentState) this.host.frames.pushControlProjection(parentState)
          }
          // Absence from this page is not proof on its own (the page is
          // newest-first bounded, and starting children are omitted by
          // design), but a known-live child that stays absent keeps a
          // stale 'running' catalog entry forever when its terminal row
          // was missed (delta scope away, poll chain ended). Re-read a
          // bounded few by id on a cooldown: the fresh row decides via
          // setThreadRow — still-running/starting rows merge unchanged
          // and clear nothing, a finished row settles the child.
          const pageIds = new Set(rows.map((r: any) => String(r?.id || '')).filter(Boolean))
          const recheckedAt = Date.now()
          let rechecked = 0
          for (const [cid, cached] of this.host.threads) {
            if (rechecked >= 4) break
            if (pageIds.has(cid) || !cached?.subagent) continue
            if (!this.host.childLiveStates.has(cid) && str(cached.status || '') !== 'running') continue
            if ((this.childRecheckAt.get(cid) ?? 0) > recheckedAt - 30000) continue
            this.childRecheckAt.set(cid, recheckedAt)
            rechecked++
            void this.host.sidebar.ensureThreadRow(cid, true)
          }
          while (this.childRecheckAt.size > 512) {
            const oldest = this.childRecheckAt.keys().next().value as string | undefined
            if (!oldest) break
            this.childRecheckAt.delete(oldest)
          }
        } while (this.runningChildrenAgain && epoch === this.host.harnessEpoch)
      } catch { /* running-catalog refresh is opportunistic; history pages still load on demand */ }
      finally { this.runningChildrenPromise = undefined; this.runningChildrenAgain = false }
    })()
    return this.runningChildrenPromise
  }
  // Finished subagents are not in the running-scoped main list. The
  // initial window after a parent history load is only the newest 5
  // finished children (one gateway cursor page); older finished children
  // load one page at a time when the user asks (cmc:subagent-more), so
  // opening a parent never pulls 3x50 rows in the background. Active
  // children already ride the running scope / delta into the cache.
  // `cmc:subagent-page` reports {parentSessionId, hasMore, loaded} so the
  // menu can keep its load-earlier affordance in sync with the cursor.
  async fetchSubagentHistory(state: ThreadState, more = false): Promise<void> {
    if (!state.realId || this.host.pendingCreates.has(state.localId)) return
    const parentId = state.realId
    let entry = this.subagentPages.get(parentId)
    if (!entry) {
      entry = { cursor: undefined, hasMore: true, fetched: 0, inflight: null }
      this.subagentPages.set(parentId, entry)
    }
    const page = entry
    if (page.inflight) return page.inflight
    const epoch = this.host.harnessEpoch
    const dispatchPage = () => {
      const detail = { parentSessionId: parentId, hasMore: page.hasMore, loaded: page.fetched, total: page.total }
      // Mirror into a window cache: the menu may mount after this dispatch
      // (it only exists while the catalog dropdown is open), and its
      // CatalogRows seeds its hasMore state from the cache on mount.
      ;(window as any).__cmcSubagentPages = { ...((window as any).__cmcSubagentPages || {}), [parentId]: detail }
      hostBus().emit('cmc:subagent-page', detail)
    }
    if (!more && page.fetched > 0) { dispatchPage(); return }
    if (more && !page.hasMore) return
    page.inflight = (async () => {
      try {
        const cursor = more ? page.cursor : undefined
        const query = `/api/threads?subagents=history&parent=${encodeURIComponent(parentId)}&limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
        const data = await bridge().api('GET', query)
        if (epoch !== this.host.harnessEpoch) return
        const rows = Array.isArray(data?.threads) ? data.threads : []
        for (const fid of this.host.sidebar.mergeThreadRows(rows)) {
          const row = this.host.threads.get(fid)
          if (row?.subagent) this.host.frames.emitAdded(row)
        }
        page.fetched = more ? page.fetched + rows.length : rows.length
        page.total = Number.isSafeInteger(data?.total) ? data.total : undefined
        page.cursor = typeof data?.nextCursor === 'string' && data.nextCursor ? data.nextCursor : undefined
        page.hasMore = data?.hasMore === true && page.cursor !== undefined
        dispatchPage()
      } catch { /* keep the cursor; the next load-earlier click retries */ }
      finally { page.inflight = null }
    })()
    return page.inflight
  }
  learnSpawnMeta(toolName: string, detailRaw: unknown): void {
    const kind = subagentActionKindOf(toolName)
    if (kind !== 'spawn' && kind !== 'activity') return
    const text = str(detailRaw)
    if (!text || text.length > 16384) return
    let detail: any
    try { detail = JSON.parse(text) } catch { return }
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return
    const model = str(detail.model || '')
    const effort = str(detail.reasoningEffort || detail.reasoning_effort || '')
    if (!model && !effort) return
    const ids = new Set<string>()
    if (typeof detail.agentThreadId === 'string' && detail.agentThreadId) ids.add(detail.agentThreadId)
    if (Array.isArray(detail.receiverThreadIds)) for (const id of detail.receiverThreadIds) if (typeof id === 'string' && id) ids.add(id)
    if (Array.isArray(detail.agentsStates)) for (const entry of detail.agentsStates) {
      const id = entry && typeof entry === 'object' ? str((entry as any).threadId || (entry as any).agentThreadId || '') : ''
      if (id) ids.add(id)
    }
    for (const id of ids) {
      const prev = this.childSpawnMeta.get(id) || {}
      this.childSpawnMeta.set(id, { ...prev, ...(model ? { model } : {}), ...(effort ? { effort } : {}) })
    }
    while (this.childSpawnMeta.size > 256) {
      const oldest = this.childSpawnMeta.keys().next().value
      if (oldest === undefined) break
      this.childSpawnMeta.delete(oldest)
    }
  }
  private childDisplayModel(raw: unknown, harnessId: string): string {
    const parsed = this.host.models.parseModelRef(raw)
    let model = parsed.model || ''
    if (!model || model === 'default' || Object.hasOwn(HARNESS_LABELS, model)) return ''
    if (model.includes('/')) model = model.split('/').at(-1) || model
    if (!model || model === 'default') return ''
    return compactModelName(model, harnessId)
  }
  // Display meta for one catalog row, in precedence order per field:
  // the opened child's own reported actuals (settings-derived), then the
  // server-projected row meta (actual model wins server-side, else the
  // known delegation scheduling values), then spawn-learned scheduling
  // values. The parent session's model is never consulted. Unknown
  // fields stay absent rather than guessed.
  private childMetaOf(row: any): { harness?: string; model?: string; effort?: string } {
    const sub = row?.subagent || {}
    const childId = String(row?.id || '')
    const opened = childId ? this.host.byRealId.get(childId) : undefined
    const harnessId = str(sub.harness || row?.harness || opened?.lastUsedModel?.provider || opened?.modelSource?.provider || '')
    const learned = childId ? this.childSpawnMeta.get(childId) : undefined
    const actualModel = opened?.lastUsedModel?.model || opened?.modelSource?.model || ''
    const model = this.childDisplayModel(actualModel || sub.model || learned?.model || row?.model, harnessId)
    const effort = str(opened?.lastUsedModel?.reasoningEffort || sub.effort || learned?.effort || row?.reasoningEffort || '')
    return {
      ...(harnessId ? { harness: harnessLabel(harnessId) } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
  }
  catalogOf(state: ThreadState): any[] {
    const ids = this.host.sidebar.childrenIndex.get(state.realId)
    if (!ids?.size) return []
    const rows = [...ids].map(id => this.host.threads.get(id)).filter(Boolean)
    // Live task states count as active even when the thread row is not
    // 'running' yet (starting) — otherwise a just-created child falls
    // into the finished window below and can be sliced away by older
    // history instead of leading the catalog.
    const activeOf = (row: any) => this.host.sidebar.childRowRunning(row)
    const active = rows.filter(activeOf)
    const finished = rows.filter(row => !activeOf(row))
    // Active children keep creation order; finished children follow the
    // gateway history order (updatedAt desc, id desc) limited to the
    // window actually fetched for this parent (newest 5 by default).
    active.sort((a, b) => numTime(a.createdAt) - numTime(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    finished.sort((a, b) => {
      const diff = numTime(b.updatedAt ?? b.createdAt) - numTime(a.updatedAt ?? a.createdAt)
      return diff || (a.id > b.id ? -1 : a.id < b.id ? 1 : 0)
    })
    const fetched = this.subagentPages.get(state.realId)?.fetched ?? 5
    const shown = finished.slice(0, Math.max(5, fetched))
    const shownIds = new Set(shown.map(row => String(row.id)))
    // A directly opened finished child stays listed even beyond the
    // loaded window, so the switcher can always find the current entry.
    const boundExtras = finished.filter(row => !shownIds.has(String(row.id)) && this.host.byRealId.has(String(row.id)))
    return [...active, ...shown, ...boundExtras].map(row => {
      const sub = row.subagent || {}
      const nickname = str(sub.nickname || '')
      const label = str((sub.role === '跨助手' && nickname) || sub.task || row.title || nickname || row.id)
      // Explicit activity for the header catalog: a known live task state
      // wins ('starting' until the turn is confirmed running), then the
      // row's own live-ness. Finished children stay 'inactive' here; the
      // upstream row derives its completed label from timing as before.
      const activity = this.host.sidebar.childRowRunning(row) ? this.host.childLiveStates.get(String(row.id)) ?? 'running' : 'inactive'
      return {
        id: row.id,
        createdAt: numTime(row.createdAt),
        mode: row.readOnly ? 'one-shot' : 'continuable',
        label,
        activity,
        ...(nickname && nickname !== label ? { name: nickname } : {}),
        ...this.childMetaOf(row),
      }
    })
  }
  childIdentityOf(state: ThreadState): any {
    const row = this.host.threads.get(state.realId)
    const sub = row?.subagent
    if (!sub?.parentThreadId) return undefined
    return {
      mode: row.readOnly ? 'one-shot' : 'continuable',
      label: str(sub.nickname || sub.task || row.title || state.realId),
      seq: state.events[0]?.seq ?? state.seq,
    }
  }
}
