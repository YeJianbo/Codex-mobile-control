import type { GatewayTransport } from '../gateway-adapter.ts'
import { convertEvent } from './event-converter.ts'
import { cacheAccountingForHarness } from '../runtime-metrics-data.ts'
import { bridge, str, numTime, HISTORY_SEQ_BASE } from './bridge.ts'
import type { WireEvent, HistoryBudget } from './bridge.ts'
import { HARNESS_LABELS } from './model-names.ts'
import { probeImageMeta } from './attachments.ts'
import { fingerprint } from './history.ts'
import { ThreadState } from './session-state.ts'

export class SessionHistory {
  constructor(private readonly host: GatewayTransport) {}

  async fetchHistoryWindow(state: ThreadState, turns: number): Promise<{ events: any[]; hasMore: boolean; status?: string; settings?: { model?: string; actualModel?: string; effort?: string } }> {
    const localHistory = await this.host.codex.readLocalCodexHistory(state.realId, { turns, activityDetails: 'per-event' })
    if (localHistory) {
      const data = localHistory
      const settings = data?.settings && typeof data.settings === 'object'
        ? { model: str(data.settings.model || ''), actualModel: str(data.settings.actualModel || ''), effort: str(data.settings.effort || '') }
        : undefined
      return { events: Array.isArray(data?.events) ? data.events : [], hasMore: data?.hasMore === true, status: typeof data?.status === 'string' ? data.status : undefined, settings }
    }
    if (this.host.agent.localAgentActive() && this.host.agent.localAgentOwnsState(state)) {
      const data = await this.host.agent.localAgentCall('history', { threadId: state.realId, turns })
      const settings = data?.settings && typeof data.settings === 'object'
        ? { model: str(data.settings.model || ''), actualModel: str(data.settings.actualModel || ''), effort: str(data.settings.effort || '') }
        : undefined
      return { events: Array.isArray(data?.events) ? data.events : [], hasMore: data?.hasMore === true, status: typeof data?.status === 'string' ? data.status : undefined, settings }
    }
    const data = await bridge().api('GET', `/api/threads/${encodeURIComponent(state.realId)}/events?turns=${turns}&activityDetails=per-event`)
    return { events: Array.isArray(data?.events) ? data.events : [], hasMore: data?.hasMore === true, status: typeof data?.status === 'string' ? data.status : undefined, settings: data?.settings }
  }
  private async prefetchImageDims(events: any[]): Promise<void> {
    const ids = new Set<string>()
    for (const event of events) {
      if (event?.type !== 'user.message') continue
      if (Array.isArray(event.images)) for (const img of event.images) if (img?.id) ids.add(str(img.id))
      if (Array.isArray(event.attachments)) for (const att of event.attachments) {
        const base = str(att?.path).split(/[\\/]/).pop() || ''
        if (/^[a-f\d-]{36}\.(png|jpe?g|gif|webp)$/i.test(base)) ids.add(base)
      }
    }
    await Promise.all([...ids].map(id => probeImageMeta(id).catch(() => undefined)))
  }
  // Convert a gateway event segment in a throwaway state and prepend it
  // below the current window with shifted seqs; already-sequenced events
  // keep their seqs, so the open follow stream stays consistent.
  private async prependSegment(state: ThreadState, segment: any[]): Promise<boolean> {
    if (!segment.length) return false
    // Live-first sessions sit in the low seq space; lift them into the
    // history space before prepending (nothing delivered yet beyond the
    // already-open follow snapshot, whose cursor we shift consistently).
    if (state.seq < HISTORY_SEQ_BASE - 1 && state.events.length) {
      for (const event of state.events) event.seq += HISTORY_SEQ_BASE
      state.seq += HISTORY_SEQ_BASE
      if (state.projSeq !== undefined) state.projSeq += HISTORY_SEQ_BASE
    }
    const temp = new ThreadState(state.localId, state.realId)
    temp.replaySegment = true
    // Older events may omit the model source. Retain the reported model
    // without assigning the composer's next-turn choice to past messages.
    temp.modelSource = state.modelSource ? { ...state.modelSource } : undefined
    temp.lastUsedModel = state.lastUsedModel
    for (const event of segment) await convertEvent(this.host, temp, event, false)
    for (const [callId, entry] of temp.callIndex) if (!state.callIndex.has(callId)) state.callIndex.set(callId, entry)
    if (!temp.events.length) return false
    const minSeq = state.events.length ? state.events[0].seq : state.seq + 1
    const shift = (minSeq - temp.events.length) - temp.events[0].seq
    // DSH groups process text and timers by turn, not by seq. Keep already
    // published live IDs stable and give each prepended page its own range.
    const turnBase = HISTORY_SEQ_BASE + minSeq - temp.events.length
    for (const event of temp.events) {
      event.seq += shift
      if (typeof event.data?.turn === 'number') event.data.turn += turnBase
      if (event.type === 'assistant/message') event.data.message.id = 'gw-history-msg-' + event.seq
      if (event.type === 'user/message') event.data.id = 'gw-history-user-' + event.seq
    }
    state.events.splice(0, 0, ...temp.events)
    state.stats.turns += temp.stats.turns
    state.stats.steps += temp.stats.steps
    state.stats.llmMs += temp.stats.llmMs
    state.stats.toolMs += temp.stats.toolMs
    for (const event of segment) state.histFp.add(fingerprint(event))
    state.originEvents = [...temp.originEvents, ...state.originEvents]
    return true
  }
  private originRawOf(event: any): { type: string; turnId: string; itemId: string; text: string } {
    return {
      type: str(event?.type),
      turnId: str(event?.turnId),
      itemId: str(event?.itemId || event?.callId || ''),
      text: str(event?.text ?? event?.detail ?? event?.title ?? event?.content ?? '').trim().slice(0, 240),
    }
  }
  private originStrongKeyOf(raw: { type: string; turnId: string; itemId: string }): string | null {
    if ((raw.type === 'turn.started' || raw.type === 'turn.completed') && raw.turnId) return `${raw.type}|${raw.turnId}`
    if (raw.itemId && ['message.delta', 'reasoning.summary', 'tool.started', 'tool.completed', 'tool.output', 'file.changed'].includes(raw.type)) return `${raw.type}|${raw.itemId}`
    return null
  }
  private unseenOlderSegment(state: ThreadState, fetched: any[]): any[] {
    if (!state.originEvents.length || !state.events.length) {
      const segment: any[] = []
      for (const event of fetched) {
        if (state.histFp.has(fingerprint(event))) break
        segment.push(event)
      }
      return segment
    }
    // History form and live form never share a fingerprint (history
    // events carry createdAt/history eventIds and trimmed completed
    // text; local live events carry neither), so the fingerprint prefix
    // above cannot find where the already-converted live suffix starts
    // inside a fetched window — it took the whole window and duplicated
    // the live turn (native user included). Align on strong origins
    // instead: lifecycle turn ids and item ids are identical across
    // forms. The segment ends at the first fetched strong event already
    // converted live; everything before it is genuinely older.
    // Remaining weak duplicates inside the segment (the live turn's
    // user message precedes its first strong event) are removed
    // backwards with multiplicity, so an older identical message
    // survives behind its live namesake.
    const liveStrong = new Set<string>()
    for (const origin of state.originEvents) {
      const key = this.originStrongKeyOf(origin)
      if (key) liveStrong.add(key)
    }
    let cut = fetched.length
    for (let i = 0; i < fetched.length; i++) {
      const key = this.originStrongKeyOf(this.originRawOf(fetched[i]))
      if (key && liveStrong.has(key)) { cut = i; break }
    }
    const segment = fetched.slice(0, cut)
    const isStream = (type: string) => type === 'message.delta' || type === 'reasoning.summary'
    const liveWeak = new Map<string, number>()
    const liveStreamTexts = new Map<string, string[]>()
    for (const origin of state.originEvents) {
      if (isStream(origin.type)) {
        const list = liveStreamTexts.get(origin.itemId) || []
        list.push(origin.text)
        liveStreamTexts.set(origin.itemId, list)
      } else {
        const k = `${origin.type}|${origin.itemId}|${origin.text}`
        liveWeak.set(k, (liveWeak.get(k) || 0) + 1)
      }
    }
    for (let i = segment.length - 1; i >= 0; i--) {
      const raw = this.originRawOf(segment[i])
      if (isStream(raw.type)) {
        const texts = liveStreamTexts.get(raw.itemId)
        if (raw.text && texts?.some(t => t && (t === raw.text || raw.text.includes(t) || t.includes(raw.text)))) segment.splice(i, 1)
        continue
      }
      const k = `${raw.type}|${raw.itemId}|${raw.text}`
      const remaining = liveWeak.get(k) || 0
      if (remaining > 0) { liveWeak.set(k, remaining - 1); segment.splice(i, 1) }
    }
    return segment
  }
  // Resume immediately after the newest shared event. A stream's item ID
  // identifies the whole response, not a particular chunk or final snapshot.
  private unseenTailSegment(state: ThreadState, fetched: any[]): any[] {
    if (!fetched.length || !state.originEvents.length) return []
    const known = new Map<string, number>()
    const stableKey = (raw: ReturnType<SessionHistory['originRawOf']>) => {
      const key = this.originStrongKeyOf(raw)
      if (!key || raw.type === 'tool.output' || raw.type === 'file.changed') return null
      if (raw.type === 'message.delta' || raw.type === 'reasoning.summary') {
        return raw.text && raw.text.length < 240 ? key + '|' + raw.text : null
      }
      return key
    }
    state.originEvents.forEach((origin, i) => {
      known.set(origin.fp, i)
      const key = stableKey(origin)
      if (key) known.set(key, i)
    })
    let cut = 0
    let anchor = -1
    for (let i = fetched.length - 1; i >= 0; i--) {
      const key = stableKey(this.originRawOf(fetched[i]))
      const match = known.get(fingerprint(fetched[i])) ?? (key ? known.get(key) : undefined)
      if (match === undefined) continue
      anchor = match
      cut = i + 1
      break
    }
    const segment = fetched.slice(cut)
    if (!segment.length || anchor < 0 || anchor === state.originEvents.length - 1) return segment
    const suffixOrigins = state.originEvents.slice(anchor + 1)
    const isStream = (type: string) => type === 'message.delta' || type === 'reasoning.summary'
    const liveWeak = new Map<string, number>()
    const liveStreamTexts = new Map<string, string[]>()
    for (const origin of suffixOrigins) {
      if (isStream(origin.type)) {
        const list = liveStreamTexts.get(origin.itemId) || []
        list.push(origin.text)
        liveStreamTexts.set(origin.itemId, list)
      } else {
        const k = `${origin.type}|${origin.itemId}|${origin.text}`
        liveWeak.set(k, (liveWeak.get(k) || 0) + 1)
      }
    }
    for (let i = 0; i < segment.length;) {
      const raw = this.originRawOf(segment[i])
      if (this.originStrongKeyOf(raw)) break
      if (isStream(raw.type)) {
        const texts = liveStreamTexts.get(raw.itemId)
        if (raw.text && texts?.some(t => t && (t === raw.text || raw.text.includes(t) || t.includes(raw.text)))) { segment.splice(i, 1); continue }
      } else {
        const k = `${raw.type}|${raw.itemId}|${raw.text}`
        const remaining = liveWeak.get(k) || 0
        if (remaining > 0) { liveWeak.set(k, remaining - 1); segment.splice(i, 1); continue }
      }
      i++
    }
    return segment
  }
  private closeTrailingTurnIfIdle(state: ThreadState, statusHint?: string): void {
    // The history read's own status outranks the cached row status: the
    // row may still say idle from an older page while the fetched tail
    // ends mid-turn, and closing that turn would erase a live turn.
    const row = this.host.threads.get(state.realId)
    if (statusHint === 'running' && state.turnOpen && !state.running && row?.harness === 'codex'
        && (!row.completedAt || numTime(row.completedAt) < state.turnStartMs)
        && (state.settledAtMs < state.turnStartMs || state.settledAtMs === row.localSettledAtMs)) {
      // The local subscribe can see idle before history discovers a turn
      // started in another client. Publish that turn even without a live start.
      state.running = true
      const active = { ...row, status: 'running', localSettledAtMs: undefined, completedAt: undefined }
      this.host.threads.set(state.realId, active)
      this.host.frames.emitAdded(active)
      this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [active.id, true] })
      return
    }
    // A cached list idle alone cannot confirm the end of a partial history.
    if (!statusHint && row?.status === 'idle' && !row.completedAt && !row.localSettledAtMs) return
    const trailingStatus = str(statusHint || '') || str(row?.status)
    if (state.turnOpen && !state.running && trailingStatus && trailingStatus !== 'running') {
      this.host.frames.closeTurn(state, [], { kind: 'completed' }, false)
      if (state.clockMs) state.settledAtMs = Math.max(state.settledAtMs, state.clockMs)
    }
  }
  // Follow-time history reconciliation for local Codex: a never-loaded
  // state takes the normal first load; an already-loaded journal may miss
  // the tail that completed while the sidecar was gone (scope away), so
  // fetch the window again and convert only the unseen tail in
  // authoritative order. Live events are held by the caller during this
  // and replayed afterwards, so converted order stays authoritative.
  async catchUpCodexHistory(state: ThreadState): Promise<void> {
    if (!state.historyLoaded) { await this.ensureHistory(state); return }
    await this.catchUpTail(state)
  }
  // Unseen-tail reconciliation shared by every follow scope: an
  // already-loaded journal may miss the tail that completed while the
  // stream was away, so refetch the window and convert only the unseen
  // tail in authoritative order (deduped by unseenTailSegment).
  async catchUpTail(state: ThreadState): Promise<void> {
    if (!state.realId || this.host.pendingCreates.has(state.localId)) return
    if (!this.host.threads.has(state.realId)) await this.host.sidebar.ensureThreadRow(state.realId, true)
    const fetched = await this.fetchHistoryWindow(state, Math.max(10, state.histTurns || 10))
    state.histHasMore = fetched.hasMore
    const segment = this.unseenTailSegment(state, fetched.events)
    if (!segment.length) {
      const runIdle = state.convertChain.then(() => {
        // The window just fetched carries current thread settings: reconcile
        // the model projection even when no tail event was unseen.
        if (this.host.models.applyThreadSettings(state, fetched.settings, null)) this.host.frames.pushControlProjection(state)
        this.closeTrailingTurnIfIdle(state, fetched.status)
      })
      state.convertChain = runIdle.catch(() => undefined)
      await runIdle
      return
    }
    await this.prefetchImageDims(segment)
    const runTail = state.convertChain.then(async () => {
      for (const event of segment) {
        await convertEvent(this.host, state, event, false)
        if (event?.type === 'turn.completed' && event?.turnId) state.lastGatewayCompletion = str(event.turnId)
        if (event?.type === 'turn.completed' && !state.turnOpen && state.running && fetched.status !== 'running'
            && this.host.threads.get(state.realId)?.harness === 'codex' && event.createdAt && numTime(event.createdAt) >= state.turnStartMs) {
          this.host.sidebar.setThreadRow({ ...this.host.threads.get(state.realId), status: 'idle', completedAt: event.createdAt, localSettledAtMs: undefined })
        }
      }
      if (this.host.models.applyThreadSettings(state, fetched.settings, null)) this.host.frames.pushControlProjection(state)
      this.closeTrailingTurnIfIdle(state, fetched.status)
    })
    state.convertChain = runTail.catch(() => undefined)
    await runTail
  }
  async fetchOlder(state: ThreadState): Promise<boolean> {
    if (!state.histHasMore || !state.realId || this.host.pendingCreates.has(state.localId)) return false
    // Android parity (NativeViewModel.loadOlderHistory): each older-page
    // request widens the retained gateway window by 10 turns (cap 2000),
    // so opening/scrolling a long session never pulls its whole history.
    const turnsNext = Math.min(2000, state.histTurns + 10)
    let fetched: { events: any[]; hasMore: boolean }
    try { fetched = await this.fetchHistoryWindow(state, turnsNext) } catch { return false }
    state.histHasMore = fetched.hasMore
    state.histTurns = turnsNext
    const segment = this.unseenOlderSegment(state, fetched.events)
    if (!segment.length) return false
    await this.prefetchImageDims(segment)
    const progressed = await this.prependSegment(state, segment)
    if (progressed) this.host.frames.pushControlProjection(state)
    return progressed
  }
  ensureHistory(state: ThreadState): Promise<void> {
    if (state.historyPromise) return state.historyPromise
    if (state.historyLoaded || !state.realId || this.host.pendingCreates.has(state.localId)) return Promise.resolve()
    state.historyPromise = this.loadHistory(state).finally(() => { state.historyPromise = undefined })
    return state.historyPromise
  }
  private async loadHistory(state: ThreadState): Promise<void> {
    const realId = state.realId
    // Thread row first: model source and cache dialect for replayed
    // turns depend on it being present. A direct include by id keeps
    // opening an old (beyond-page) session to one small request instead
    // of a sidebar page refetch.
    if (!this.host.threads.has(realId)) await this.host.sidebar.ensureThreadRow(realId, true)
    const fetched = await this.fetchHistoryWindow(state, 10)
    const thread = this.host.threads.get(realId)
    // Actual execution wins: the settings' reported actual model first,
    // then its selected model, then the thread row. A bare harness name or
    // `default` placeholder is not a reported model — it never becomes the
    // session's actual value, and nothing is invented in its place.
    const chosen = [fetched.settings?.actualModel, fetched.settings?.model, thread?.model]
      .map(raw => ({ raw, parsed: this.host.models.parseModelRef(raw) }))
      .find(candidate => candidate.parsed.model && candidate.parsed.model !== 'default' && !Object.hasOwn(HARNESS_LABELS, candidate.parsed.model))
    const model = chosen?.raw
    const parsed = chosen?.parsed ?? {}
    const provider = parsed.provider || thread?.harness || (parsed.model ? this.host.currentHarness : undefined)
    if (provider || parsed.model) {
      state.modelSource = { ...(provider ? { provider } : {}), ...(parsed.model ? { model: parsed.model } : {}) }
    }
    if (thread) {
      state.createdAt = numTime(thread.createdAt)
      state.cwd = thread.projectPath
      // Effective title, not the raw row title: a placeholder row title
      // must not erase a learned upstream/derived name on reopen.
      state.title = this.host.sidebar.effectiveTitleOf(thread) || str(thread.title || '')
      if (thread.harness) this.host.metrics.setAccounting(state.realId, cacheAccountingForHarness(String(thread.harness)))
      if (!state.goalRead) this.host.goals.setGoalFromRaw(state, thread?.goal ?? null)
    }
    state.histHasMore = fetched.hasMore
    state.histTurns = 10
    await this.prefetchImageDims(fetched.events)
    // Running children first: history conversion enriches subagent-action
    // call arguments with the bound child identity and its thread label,
    // which requires the child rows to be merged before events convert.
    await this.host.children.fetchRunningSubagents().catch(() => undefined)
    // Serialize against live conversion: a WebSocket event landing while
    // the fetched window converts must queue behind it (and then dedupe
    // by fingerprint), never interleave into the half-loaded log where
    // it would land mid-history and drift the seq space.
    const runHistory = state.convertChain.then(async () => {
      if (state.events.length) {
        // Live events arrived before the first history read: prepend only
        // the not-yet-seen older segment so ordering is preserved.
        await this.prependSegment(state, this.unseenOlderSegment(state, fetched.events))
      } else {
        if (state.seq < 0) state.seq = HISTORY_SEQ_BASE - 1
        for (const event of fetched.events) await convertEvent(this.host, state, event, false)
        // A history window without a terminal turn.completed (native
        // transcripts that synthesize none) leaves the trailing turn open
        // in the projection: its process never folds and the final segment
        // never flushes. Close it only on a known non-running thread
        // status — an unknown/unloaded row must never settle a live turn.
        this.closeTrailingTurnIfIdle(state, fetched.status)
        // The history base is spent only once a wire record exists. An
        // empty (or fully ignored) history must keep the empty-log cursor:
        // the client journal compares an empty page tail against -1, and
        // the first live event then continues at seq 0. The seq guard keeps
        // a live emission that interleaved during conversion untouched.
        if (!state.events.length && state.seq === HISTORY_SEQ_BASE - 1) state.seq = -1
      }
    })
    state.convertChain = runHistory.catch(() => undefined)
    await runHistory
    if (typeof model === 'string' && model) {
      // The settings effort belongs to settings.model; attach it only when
      // that model is the chosen actual one (picker id and bare actual id
      // for the same model still pair up by their final segment).
      const tailOf = (value: string | undefined): string => value?.split('/').at(-1) ?? ''
      const settingsTail = tailOf(this.host.models.parseModelRef(fetched.settings?.model).model)
      const effortBelongs = !fetched.settings?.model || (settingsTail !== '' && settingsTail === tailOf(parsed.model))
      const effort = (effortBelongs ? fetched.settings?.effort : undefined) || (state.lastUsedModel?.model === model ? state.lastUsedModel?.reasoningEffort : undefined)
      // Same reconciliation as live syncs (undated at load): a distinct
      // explicit local pick made while history loaded survives; a pick that
      // merely echoes the seeded actual is consumed.
      this.host.models.applyAuthoritativeModel(state, model, effort, null)
    }
    // History recovery: if neither the row nor live events ever
    // produced a name, derive it from the first real user message in
    // the converted window (originEvents keeps live + history order).
    if (!this.host.sidebar.effectiveTitleForState(state)) {
      const firstUser = state.originEvents.find(o => o.type === 'user.message')
      if (firstUser) this.host.sidebar.noteDerivedTitle(state, firstUser.text)
    }
    state.historyLoaded = true
    if (fetched.hasMore) void this.refreshTurnCount(state)
    void this.host.children.fetchSubagentHistory(state).then(() => this.host.frames.pushControlProjection(state))
    void this.host.children.fetchRunningSubagents().then(() => this.host.frames.pushControlProjection(state))
  }
  refreshTurnCount(state: ThreadState): Promise<void> {
    state.turnCountDirty = true
    if (state.turnCountRead) return state.turnCountRead
    const threadId = state.realId
    const epoch = this.host.harnessEpoch
    state.turnCountRead = (async () => {
      do {
        state.turnCountDirty = false
        try {
          const data = await this.host.codex.readLocalCodexHistory(threadId, { summary: true })
            ?? await bridge().api('GET', `/api/threads/${encodeURIComponent(threadId)}/events?summary=1`)
          if (epoch !== this.host.harnessEpoch || threadId !== state.realId) return
          if (Number.isSafeInteger(data?.totalTurns) && data.totalTurns >= 0 && state.totalTurns !== data.totalTurns) {
            state.totalTurns = data.totalTurns
            this.host.frames.pushControlProjection(state)
          }
        } catch { /* Keep the available history count while the summary is unavailable. */ }
      } while (state.turnCountDirty && epoch === this.host.harnessEpoch && threadId === state.realId)
    })().finally(() => { state.turnCountRead = undefined })
    return state.turnCountRead
  }
  // Resolve the caller's history budget with the upstream Host's defaults
  // (maxMessages 50, no turn window). Invalid fields fall back instead of
  // failing the read: adapter page/history reads stay opportunistic.
  resolveHistoryBudget(args: any): HistoryBudget {
    const maxMessages = Number.isSafeInteger(args?.maxMessages) && args.maxMessages > 0 ? args.maxMessages : 50
    const tw = args?.turnWindow
    const turnWindow = tw && Number.isSafeInteger(tw.minMessages) && tw.minMessages > 0
      && tw.minMessages <= maxMessages && Number.isSafeInteger(tw.minTurns) && tw.minTurns > 0
      ? { minMessages: tw.minMessages, minTurns: tw.minTurns } : undefined
    return { maxMessages, ...(turnWindow ? { turnWindow } : {}) }
  }
  /** First index whose seq is >= bound (state.events is seq-ascending). */
  private seqLowerBound(events: readonly WireEvent[], seq: number): number {
    let lo = 0
    let hi = events.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (events[mid].seq < seq) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  // Send-side tail window over the retained in-memory log, mirroring the
  // upstream Host paginate() (session-controller history.ts): walk backwards
  // from the exclusive end counting append-surface user/assistant messages,
  // cut at a turn/start once both turnWindow minima are met, else at the
  // maxMessages-th message's group start. The window always ends exactly at
  // the bound, which the client journal requires for prepend continuity
  // (tail+1 == beforeSeq) and gap repair (tail == throughSeq). hasMore means
  // older exists either in memory before the cut or on the server beyond the
  // retained window (histHasMore). Slicing is send-side only: state.events
  // keeps the full converted log, so older pages, live appends and the
  // whole-log projection stats are unaffected.
  historyRecords(state: ThreadState, endExclusiveSeq: number, budget: HistoryBudget): { records: any[]; hasMore: boolean } {
    const events = state.events
    const end = Number.isFinite(endExclusiveSeq) ? this.seqLowerBound(events, endExclusiveSeq) : events.length
    let cut = 0
    let count = 0
    let turns = 0
    for (let i = end - 1; i >= 0; i--) {
      const event = events[i]
      if (budget.turnWindow && event.type === 'turn/start') {
        turns++
        if (count >= budget.turnWindow.minMessages && turns >= budget.turnWindow.minTurns) { cut = i; break }
      }
      if ((event.type === 'user/message' || event.type === 'assistant/message') && event.surfaceOp === 'append') {
        count++
        if (count >= budget.maxMessages) {
          const groupStartSeq = [event.seq, ...(event.sourceEventSeqs ?? [])].reduce((a, b) => Math.min(a, b))
          cut = this.seqLowerBound(events, groupStartSeq)
          break
        }
      }
    }
    return {
      records: events.slice(cut, end).map(event => ({ type: 'event', event })),
      hasMore: cut > 0 || state.histHasMore,
    }
  }
}
