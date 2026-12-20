import type { GatewayTransport } from '../gateway-adapter.ts'
import { hostBus } from '../host-bus'
import { toolCallWire, toolDiffsFromFileChange, toolResultWire, type ToolDiffMeta } from '../runtime-metrics-data.ts'
import { bridge, str, mediaTypeOfImageId } from './bridge.ts'
import type { WireEvent, Block } from './bridge.ts'
import { gwImageDims, imageThumbnailDims } from './attachments.ts'
import { FrameQueue, ThreadState, type Attempt } from './session-state.ts'

// Keep the original text for snapshot reconciliation. Only the DSH surface
// drops Codex memory footers; literal examples in Markdown fences stay intact.
const memoryTags = ['oai-mem-citation', 'citation_entries', 'rollout_ids']
const streamedVisibleLength = new WeakMap<Block, number>()
function displayAssistantText(raw: string, streaming = false): string {
  if (!raw.includes('<')) return raw
  let fence = ''
  let hidden = ''
  const lines: string[] = []
  for (const line of raw.split('\n')) {
    const start = line.trimStart()
    const marker = /^(`{3,}|~{3,})/.exec(start)?.[0]
    if (!hidden && (fence || marker)) {
      if (!fence) fence = marker!
      else if (marker?.startsWith(fence) && !start.slice(marker.length).trim()) fence = ''
      lines.push(line)
      continue
    }
    if (!hidden && start.startsWith('<')) {
      const tag = start.toLowerCase()
      if (streaming && memoryTags.some(name => ('<' + name + '>').startsWith(tag))) break
      hidden = memoryTags.find(name => tag.startsWith('<' + name + '>')) || ''
    }
    if (!hidden) lines.push(line)
    else if (line.toLowerCase().includes('</' + hidden + '>')) hidden = ''
  }
  return lines.join('\n')
}


export class SessionFrames {
  constructor(private readonly host: GatewayTransport) {}

  // The upstream $events generation parser (parseRemoteEventFrame) throws
  // on any frame that is not lossless JSON — nested undefined, NaN,
  // Infinity, -0, functions — and kills the generation, looping the
  // connection controller in `connecting` while the gateway WS stays
  // open. $events frames are plain data by contract, so normalize at
  // this boundary with a JSON round trip (drops undefined object keys,
  // nulls non-finite/array-undefined, folds -0) and drop the frame
  // instead if it cannot serialize at all (cycle/BigInt).
  private jsonSafeFrame(frame: any): any {
    try { return JSON.parse(JSON.stringify(frame)) } catch { return undefined }
  }
  emitFrame(frame: any): void {
    const safe = this.jsonSafeFrame(frame)
    if (safe === undefined) { console.error('[gateway-adapter] dropping unserializable $events frame', frame?.event); return }
    for (const queue of this.host.eventQueues) queue.push(safe)
  }
  // Single-queue variant for the $events open replay: same boundary as
  // emitFrame, so an unserializable frame is dropped here too instead of
  // pushing `undefined` into the queue and killing the upstream generation.
  pushEventsFrame(queue: FrameQueue<any>, frame: any): void {
    const safe = this.jsonSafeFrame(frame)
    if (safe === undefined) { console.error('[gateway-adapter] dropping unserializable $events frame', frame?.event); return }
    queue.push(safe)
  }
  emitAdded(thread: any): void {
    if (!this.host.scopeVisible(thread)) return
    // While native mode owns the deepseek scope, gateway-propagated
    // deepseek rows (prefixed thread ids) must not announce alongside the
    // Host's own session summaries.
    if (this.host.native.nativeMode && str(thread?.harness || '') === 'deepseek' && !this.host.native.nativeRowIds.has(String(thread.id))) return
    // While the local sidecar owns the Codex scope, gateway-propagated
    // Codex rows must not announce alongside the sidecar's own summaries.
    if (this.host.codex.localCodexActive() && str(thread?.harness || '') === 'codex' && !thread.subagent && !this.host.codex.localRowIds.has(String(thread.id))) return
    // While a local AgentHost sidecar owns its scope, gateway-propagated
    // rows for that harness must not announce alongside the sidecar's rows.
    if (this.host.agent.localAgentActive() && str(thread?.harness || '') === this.host.agent.localAgentHarness && !thread.subagent && !this.host.agent.localAgentMirrorRow(thread) && !this.host.agent.localAgentRowIds.has(String(thread.id))) return
    const summary = this.host.sidebar.summaryOf(thread)
    // Already-announced sessions only re-emit when the sidebar-visible
    // signature actually changed (title, running, cwd, blank): list and
    // delta merges call this for every merged row, and an unchanged
    // signature would otherwise refresh the whole list per message.
    const sig = JSON.stringify([(summary as any).projections?.values?.title ?? '', summary.running === true, summary.cwd ?? '', summary.blank === true])
    const id = String(thread.id)
    if (this.host.sidebar.announcedSessions.has(id) && this.host.sidebar.announcedSigs.get(id) === sig) return
    this.host.sidebar.announcedSessions.add(id)
    this.host.sidebar.announcedSigs.set(id, sig)
    this.emitFrame({ type: 'emit', event: 'api-session/added', args: [summary] })
    if (summary.running === true) this.emitFrame({ type: 'emit', event: 'api-session/status', args: [thread.id, true] })
  }
  pushControlProjection(state: ThreadState): void {
    const seq = state.projSeq === undefined ? Math.max(0, state.seq) : Math.max(state.seq, state.projSeq + 1)
    state.projSeq = seq
    const projTitle = this.host.sidebar.effectiveTitleForState(state)
    const frame = {
      type: 'projection', sessionId: state.realId, seq,
      changes: [
        { key: 'sessionListMetadata', val: { blank: state.events.length === 0, lastPromptAt: state.lastUserTime } },
        // Title rides every control push (sequenced): once seeded, the
        // client's cached added summaries can no longer overwrite it,
        // so a rename/derived title learned live must arrive here too.
        // Omitted while no effective title is known — never send an
        // empty value over a previously seeded sequenced title.
        ...(projTitle ? [{ key: 'title', val: projTitle }] : []),
        { key: 'modelSelection', val: { lastUsed: state.lastUsedModel ?? null, next: state.selectedModel ?? null } },
        { key: 'sessionStats', val: this.host.models.sessionStatsOf(state) },
        { key: 'inbox', val: this.host.prompts.promptInbox(state) },
        { key: 'subagentCatalog', val: this.host.children.catalogOf(state) },
        ...(this.host.children.childIdentityOf(state) ? [{ key: 'subagent', val: this.host.children.childIdentityOf(state) }] : []),
        ...(state.tokenUsage ? [{ key: 'tokenUsage', val: this.host.models.tokenUsageValue(state) }] : []),
        ...(state.tokenSnap ? [{ key: 'contextPressure', val: { ...(typeof state.tokenSnap.context === 'number' ? { pressureTokens: state.tokenSnap.context } : {}), ...(typeof state.tokenSnap.contextWindow === 'number' ? { contextWindow: state.tokenSnap.contextWindow } : {}) } }] : []),
      ],
    }
    // The DSH goal plugin requests activation on every goal delta. A new
    // subscriber needs the baseline, but unrelated tool/stats updates do not.
    const goal = state.goalProj
    for (const queue of this.host.controlQueues) {
      const previous = state.goalByControl.get(queue)
      if (previous?.id === state.realId && previous.value === goal) {
        queue.push(frame)
      } else {
        state.goalByControl.set(queue, { id: state.realId, value: goal })
        queue.push({ ...frame, changes: [...frame.changes, { key: 'goal', val: goal }] })
      }
    }
  }
  emitWire(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, type: string, data: any, extra: Record<string, unknown> = {}): WireEvent {
    const event: WireEvent = { type, seq: ++state.seq, time: state.clockMs ?? Date.now(), data, ...extra }
    // Incremental sessionStats counters: updated as wire events are emitted
    // so projections never rescan the whole log per stream increment.
    const stats = state.stats
    if (type === 'turn/start') {
      stats.turns++
      state.turnStartMs = event.time
      if (state.goalProj?.goal?.phase === 'active') {
        state.goalRounds++
        state.goalProj = { ...state.goalProj, roundsStarted: state.goalRounds }
      }
    }
    else if (type === 'step/start') { stats.steps++; stats.stepStarts.set(`${data.turn}:${data.step}`, event.time) }
    else if (type === 'assistant/message') {
      const start = stats.stepStarts.get(`${data.turn}:${data.step}`)
      if (start !== undefined) stats.llmMs += Math.max(0, event.time - start)
    } else if (type === 'tool/call') stats.callTimes.set(String(data.callId), event.time)
    else if (type === 'tool/result') {
      const callId = String(data.message?.toolCallId || '')
      const start = stats.callTimes.get(callId)
      // Interim results (meta.running) never count tool time; the final
      // result for a call adds its duration exactly once.
      if (start !== undefined && data.meta?.running !== true) {
        stats.toolMs += Math.max(0, event.time - start)
        stats.callTimes.delete(callId)
      }
    }
    state.events.push(event)
    out.push({ wire: event })
    return event
  }
  private streamFrame(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, frame: any): void {
    frame.revision = ++state.streamRev
    // The snapshot baseline stream is NOT the live frame log: upstream
    // expandAssistantStream (session-controller validateRecord) accepts only
    // compact records ({type:'chunk',time,chunk} / *-chunks runs) and throws
    // on start/block-start/end. Lifecycle frames travel live via the follow
    // queue and as activeAttempt fields; the baseline keeps one compact
    // chunk record per live chunk, preserving delta boundaries and times.
    if (state.attempt && frame.type === 'chunk') {
      state.attempt.stream.push({ type: 'chunk', time: frame.time, chunk: { ...frame.chunk } })
    }
    out.push({ stream: frame })
  }
  private ensureAttempt(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): Attempt {
    if (!state.attempt) {
      const attempt: Attempt = {
        attemptId: `gw-attempt-${state.turn}-${state.step}`,
        turn: state.turn, step: state.step,
        startedAfterSeq: state.seq, nextIndex: 0, stream: [], blockKinds: [],
      }
      state.attempt = attempt
      this.streamFrame(state, out, { type: 'start', attemptId: attempt.attemptId, startedAfterSeq: attempt.startedAfterSeq, turn: attempt.turn, step: attempt.step })
    }
    return state.attempt
  }
  appendBlock(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, kind: 'text' | 'reasoning', text: string, live: boolean, tag?: string): void {
    this.ensureStep(state, out)
    let block = state.blocks[state.blocks.length - 1]
    // Tagged blocks (public commentary progress entries) never merge across
    // tags — not with each other, not with reasoning, not with final text.
    if (!block || block.kind !== kind || block.tag !== tag) {
      block = { kind, text: '', ...(tag ? { tag } : {}) }
      state.blocks.push(block)
      // No block-start frame: upstream acceptFrame has no such type (it would
      // be ignored live and rejected in the snapshot baseline); block
      // identity travels on each chunk's index.
    }
    if (kind === 'reasoning') {
      // Proven glued form only: adjacent complete `**heading**` summaries
      // (`**A****B**`, incl. legacy folded history in one event) regain
      // their paragraph break. Fragments inside one block never match:
      // a token cannot put `****` between non-asterisk characters, and a
      // continuation fragment does not start a new bold span right after
      // a just-closed one. Tool interleaving and first-line previews are
      // untouched because new blocks still start at tool/text boundaries.
      text = text.replace(/([^\n*])\*\*\*\*([^\n*])/g, '$1**\n\n**$2')
      if (block.text && /[^\n*]\*\*$/.test(block.text) && text.startsWith('**')) text = '\n\n' + text
    }
    const previousLength = block.text.length
    block.text += text
    if (live && kind === 'text' && (text.includes('<') || streamedVisibleLength.has(block))) {
      const visible = displayAssistantText(block.text, true)
      text = visible.slice(streamedVisibleLength.get(block) ?? previousLength)
      if (visible.length === block.text.length) streamedVisibleLength.delete(block)
      else streamedVisibleLength.set(block, visible.length)
      if (!text) return
    }
    if (!state.replaySegment && text !== '') this.host.metrics.onFirstToken(state.realId, `n${state.turn}`, state.step, state.clockMs ?? Date.now())
    if (live) {
      const attempt = this.ensureAttempt(state, out)
      const index = state.blocks.length - 1
      this.streamFrame(state, out, {
        type: 'chunk', attemptId: attempt.attemptId, index: attempt.nextIndex++,
        time: Date.now(), chunk: { type: kind === 'text' ? 'text-delta' : 'reasoning-delta', index, text },
      })
    }
  }
  // Retain the just-finished turn's item texts before ensureTurn clears
  // textByItem, so a later stale delivery for one of those items can be
  // recognised by itemId even when it carries no turnId (see convert()).
  private rememberSettledItemTexts(state: ThreadState): void {
    if (!state.textByItem.size) return
    let settled = this.host.settledTextByItem.get(state)
    if (!settled) { settled = new Map(); this.host.settledTextByItem.set(state, settled) }
    for (const [itemId, text] of state.textByItem) if (text) settled.set(itemId, text)
    while (settled.size > 2048) {
      const oldest = settled.keys().next().value
      if (oldest === undefined) break
      settled.delete(oldest)
    }
  }
  ensureTurn(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): void {
    if (state.turnOpen) return
    if (!state.headerEmitted) {
      state.headerEmitted = true
      const src = this.host.models.modelSourceOf(state)
      this.emitWire(state, out, 'request/header', {
        header: { config: { ...(src?.provider ? { provider: src.provider } : {}), ...(src?.model ? { model: src.model } : {}) } },
        reason: 'initial',
      })
    }
    state.turn++
    state.step = 1
    state.blocks = []
    state.segmentPhase = undefined
    state.tools.clear()
    this.rememberSettledItemTexts(state)
    state.textByItem.clear()
    state.turnHasUser = false
    state.gatewayTurnId = ''
    state.turnOpen = true
    const startEvent = this.emitWire(state, out, 'turn/start', { turn: state.turn })
    if (!state.replaySegment) this.host.metrics.onTurnStarted(state.realId, `n${state.turn}`, startEvent.time)
  }
  ensureStep(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): void {
    this.ensureTurn(state, out)
    if (state.stepOpen) return
    state.stepOpen = true
    const stepEvent = this.emitWire(state, out, 'step/start', { turn: state.turn, step: state.step })
    // First step starts at the turn boundary for TTFT: step/start itself is
    // only emitted lazily at the first chunk/tool, which would zero it.
    const stepStartedAt = state.step === 1 && state.turnStartMs > 0 ? state.turnStartMs : stepEvent.time
    if (!state.replaySegment) this.host.metrics.onStepStarted(state.realId, `n${state.turn}`, state.step, stepStartedAt)
  }
  flushAssistant(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, interrupted = false, attachUsage = false): void {
    if (!state.blocks.length) return
    const content = state.blocks.map(block => block.kind === 'tool-call'
      ? { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments }
      : { type: block.kind, text: block.kind === 'text' ? displayAssistantText(block.text) : block.text })
    // Per-turn sample attaches only for live turns with a proven sample;
    // replayed history and unresolved turns emit without usage (panel hidden).
    const sample = attachUsage && !state.replaySegment ? this.host.metrics.turnUsage(state.realId, `n${state.turn}`) : undefined
    if (!state.replaySegment) this.host.metrics.onStepCompleted(state.realId, `n${state.turn}`, state.step, state.clockMs ?? Date.now(), sample?.outputTokens)
    // DSH's turn meter reads both strings for every assistant message. An
    // unavailable route is expressed as empty fields, including old logs.
    const source = this.host.models.modelSourceOf(state)
    const event = this.emitWire(state, out, 'assistant/message', {
      turn: state.turn, step: state.step,
      message: {
        id: `gw-msg-${state.seq + 1}`, role: 'assistant', content,
        source: { kind: 'model', provider: source.provider ?? '', model: source.model ?? '' },
      },
      stream: [],
      ...(sample ? { usage: sample } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    }, { surfaceOp: 'append' })
    if (state.attempt) {
      const attempt = state.attempt
      state.attempt = undefined
      this.streamFrame(state, out, {
        type: 'end', attemptId: attempt.attemptId, index: attempt.nextIndex,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: event.seq },
      })
      state.streamRev = (state.attempt as any)?.revision ?? state.streamRev
    }
    state.blocks = []
    state.segmentPhase = undefined
  }
  closeStep(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): void {
    if (!state.stepOpen) return
    state.stepOpen = false
    this.emitWire(state, out, 'step/end', { turn: state.turn, step: state.step })
  }
  // One DSH step is one model segment (thinking -> public progress -> tool
  // calls). The gateway stream interleaves several segments per turn while
  // this adapter would otherwise settle them as a single assistant
  // message, and the chat grouping then renders that node's thinking
  // before its replies with the tools behind both. Flush the segment at
  // segment boundaries (a tool call, or thinking resuming after public
  // text) so each segment keeps its occurrence position in history and
  // live alike.
  flushSegment(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): void {
    if (!state.blocks.some(block => (block.kind === 'text' || block.kind === 'reasoning') && block.text.trim() !== '')) return
    this.flushAssistant(state, out)
    this.closeStep(state, out)
    state.step++
  }
  // A tool-call block stays pending until the next model segment speaks.
  // When every pending tool has completed and the segment still ends with
  // that tool call, settle it as its own step first: otherwise the next
  // segment's reasoning/final text lands in the tool's step, upstream
  // latestAnswer rejects that step (tool-call blocks present), no step is
  // recognised as the answer, and the final reply folds with the process
  // (or, under foldedReplies=all, intermediate replies never fold at all).
  flushCompletedToolSegment(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): void {
    if (state.blocks.at(-1)?.kind !== 'tool-call') return
    const toolBlocks = state.blocks.filter(block => block.kind === 'tool-call')
    if (!toolBlocks.length || !toolBlocks.every(block => block.kind === 'tool-call' && state.tools.get(block.id)?.status !== undefined)) return
    this.flushAssistant(state, out)
    this.closeStep(state, out)
    state.step++
  }
  // At turn close the pending segment may still hold [..tool-call, text]
  // when no tool.completed ever arrived (abnormal producers). Split at the
  // last tool-call so the trailing text settles in a tool-free step the
  // upstream answer detector can recognise — never swallowing the turn's
  // only reply into the folded process. Already-streamed chunks keep their
  // attempt; the settled messages carry the split, and snapshot/live both
  // read the same wire log.
  private splitPendingAtLastTool(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>): void {
    let lastTool = -1
    state.blocks.forEach((block, i) => { if (block.kind === 'tool-call') lastTool = i })
    if (lastTool < 0 || lastTool >= state.blocks.length - 1) return
    if (!state.blocks.slice(lastTool + 1).some(block => (block.kind === 'text' || block.kind === 'reasoning') && block.text.trim() !== '')) return
    const tail = state.blocks.slice(lastTool + 1)
    state.blocks = state.blocks.slice(0, lastTool + 1)
    this.flushAssistant(state, out)
    this.closeStep(state, out)
    state.step++
    state.blocks = tail
  }
  closeTurnAtBoundary(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, previousEventTime: number | undefined, nextTurnTime: number, live: boolean): void {
    // If a terminal event was missed, the next prompt time is not evidence of prior work.
    // Keep the elapsed time bounded by the latest activity actually observed in that turn.
    const turnStart = state.turnStartMs || previousEventTime || nextTurnTime
    state.clockMs = Math.max(turnStart, Math.min(previousEventTime ?? turnStart, nextTurnTime))
    // Replay boundaries are not evidence of interruption: a later turn proves
    // this one ended, so replay closes completed (and folds); only a live
    // boundary — a terminal event missed while streaming — stays aborted.
    const reason = live ? { kind: 'aborted', reason: { kind: 'legacy' } } : { kind: 'completed' }
    this.closeTurn(state, out, reason, live)
    state.clockMs = nextTurnTime
  }
  closeTurn(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, reason: any, live = false): void {
    if (!state.turnOpen) return
    this.splitPendingAtLastTool(state, out)
    this.flushAssistant(state, out, reason?.kind === 'error' || reason?.kind === 'aborted', live)
    this.closeStep(state, out)
    state.turnOpen = false
    this.emitWire(state, out, 'turn/end', { turn: state.turn, reason })
  }
  // Index each tool call's gateway events (ids + compact group) so expanding
  // a detail-less history card can fetch exactly that call's full events on
  // demand. Turn-scoped `tools` is cleared per turn; this index persists
  // across the loaded window (FIFO-capped) and dies with the thread state.
  recordCallEvent(state: ThreadState, id: string, event: any): void {
    if (!id) return
    let entry = state.callIndex.get(id)
    if (!entry) {
      entry = { ids: [] }
      state.callIndex.set(id, entry)
      while (state.callIndex.size > 2048) {
        const first = state.callIndex.keys().next().value
        if (first === undefined || first === id) break
        state.callIndex.delete(first)
      }
    }
    const groupId = str(event?.activityGroupId || '')
    if (groupId) entry.groupId = groupId
    const eventId = str(event?.eventId || '')
    if (eventId && entry.ids.length < 300 && !entry.ids.includes(eventId)) entry.ids.push(eventId)
  }
  // User expanded a card holding no arguments/output (deferred history
  // placeholder): fetch only this call's group/full events over the
  // read-only /activity route, rebuild its presentation with the same
  // wire builders convert() uses, and hand it back to the card body.
  // No wire events are replayed, so no duplicate row can appear.
  async onToolDetailRequest(callId: string): Promise<void> {
    // Only a state carrying an actually-open follow stream can own the
    // expanded card; the same call id in another session (even of the same
    // harness) must never satisfy the request. Multiple distinct owners
    // refuse rather than guess, and the scope epoch is rechecked after
    // every await so a switch mid-fetch cannot deliver into the wrong
    // session.
    const matches = [...this.host.states.values()].filter(candidate => candidate.followQueues.size > 0 && candidate.callIndex.has(callId))
    if (new Set(matches.map(candidate => candidate.realId)).size !== 1) return
    const owner = matches[0]
    const entry = owner.callIndex.get(callId)!
    const epoch = this.host.harnessEpoch
    const harness = this.host.currentHarness
    const stillValid = () => this.host.harnessEpoch === epoch && this.host.currentHarness === harness && owner.followQueues.size > 0 && this.host.states.get(owner.localId) === owner
    if (!(await this.host.assertSessionInScope(owner))) return
    if (!stillValid()) return
    let ids = entry.ids
    if (entry.groupId) {
      try {
        const group = await bridge().api('GET', `/api/threads/${encodeURIComponent(owner.realId)}/activity?groupId=${encodeURIComponent(entry.groupId)}`)
        const members = Array.isArray(group?.events) ? group.events : []
        const groupIds = members.filter((e: any) => str(e?.threadId) === owner.realId && str(e?.itemId) === callId).map((e: any) => str(e?.eventId)).filter(Boolean)
        if (groupIds.length) ids = groupIds
      } catch { /* recorded ids remain the fallback */ }
    }
    if (!ids.length) return
    if (!stillValid()) return
    const full: any[] = []
    const fetchIds = async (chunk: string[]): Promise<void> => {
      const data = await this.host.codex.readLocalCodexHistory(owner.realId, { eventIds: chunk })
        ?? await bridge().api('GET', `/api/threads/${encodeURIComponent(owner.realId)}/activity?eventIds=${encodeURIComponent(JSON.stringify(chunk))}`)
      if (Array.isArray(data?.events)) {
        for (const e of data.events) if (String(e?.threadId || '') === owner.realId) full.push(e)
      }
    }
    try {
      for (let i = 0; i < ids.length; i += 100) await fetchIds(ids.slice(i, i + 100))
    } catch {
      // A still-running call may have unpersisted output chunks (the route
      // 404s the whole batch when any id is missing); the started event
      // alone still yields the command/argument preview.
      full.length = 0
      try { await fetchIds(ids.slice(0, 1)) } catch { return }
    }
    if (!stillValid()) return
    let name = ''
    let args = ''
    let accumulated = ''
    let diffs: ToolDiffMeta[] | undefined
    let completed: any
    for (const e of full) {
      const t = str(e?.type || '')
      if (str(e?.itemId) !== callId) continue
      if (t === 'tool.started') {
        const wire = toolCallWire({ turn: 0, step: 0, callId, name: str(e.toolName || e.name || e.title || 'tool'), args: e.input ?? e.args ?? e.arguments, detail: str(e.detail || ''), command: e.command, files: e.files, detailsDeferred: e.detailsDeferred === true })
        name = wire.name
        args = wire.arguments
      } else if (t === 'tool.output') {
        accumulated += str(e.text ?? e.output ?? e.detail ?? e.delta ?? '')
      } else if (t === 'file.changed') {
        const parsed = toolDiffsFromFileChange(Array.isArray(e.files) ? e.files.map((f: any) => str(f)) : [], str(e.diff || ''))
        if (parsed) diffs = parsed
      } else if (t === 'tool.completed') {
        completed = e
      }
    }
    if (!name && !args && !completed && !diffs && !accumulated) return
    const statusRaw = completed ? str(completed.status || '') : ''
    const failed = !!completed && (statusRaw === 'error' || !!completed.error || (typeof completed.exitCode === 'number' && completed.exitCode !== 0))
    const cancelled = !!completed && statusRaw === 'cancelled'
    const output = completed ? (str(completed.detail ?? completed.output ?? completed.outputText ?? completed.result) || accumulated) : accumulated
    const wire = toolResultWire({
      turn: 0, step: 0, callId, output,
      status: cancelled ? 'cancelled' : failed ? 'error' : 'ok',
      code: completed ? str(completed.code || '') : '',
      running: !completed,
      diffs,
    })
    const detail: any = {
      callId, name, arguments: args,
      output: str((wire.message.content[0] as any)?.text ?? ''),
      isError: wire.message.isError === true,
    }
    const wireDiffs = (wire.meta as any)?.diffs
    if (Array.isArray(wireDiffs) && wireDiffs.length) detail.diffs = wireDiffs
    else if (diffs) detail.diffs = diffs
    hostBus().emit('cmc:tool-detail-result', detail)
  }
  // One assistant item arrives as small increments and ends with a
  // full-text completion snapshot for the same item (the local transport
  // publishes both). The snapshot must contribute only text that is not
  // already accumulated for the item, under every arrival shape: exact
  // prefix growth (normal), a trimmed projection (history form trims
  // completed text while live increments keep whitespace), a snapshot
  // behind the accumulated text, and an accumulated tail whose early
  // increments were missed (subscription landed mid-item) — the last
  // case rewrites the tail segment inside the still-open block instead
  // of appending the full text after it. Distinct items keep distinct
  // keys, so genuinely identical segments under different item ids are
  // untouched.
  appendTextSnapshot(state: ThreadState, out: Array<{ wire?: WireEvent; stream?: any }>, key: string, fallbackKey: string, text: string, live: boolean, tag: string | undefined): void {
    let previous = ''
    let previousKey = key
    for (const candidate of fallbackKey === key ? [key] : [key, fallbackKey]) {
      const seen = state.textByItem.get(candidate)
      if (seen) { previous = seen; previousKey = candidate; break }
    }
    if (!previous && key === fallbackKey) {
      // Snapshot without an item id while its increments carried one:
      // adopt the turn's accumulated entry this snapshot demonstrably
      // continues or contains.
      for (const [candidate, seen] of state.textByItem) {
        if (seen && (text === seen || text.startsWith(seen) || text.endsWith(seen) || text.includes(seen) || seen.startsWith(text))) { previous = seen; previousKey = candidate; break }
      }
    }
    const block = (tag !== undefined
      ? [...state.blocks].reverse().find(b => b.kind === 'text' && b.tag === previousKey)
      : [...state.blocks].reverse().find(b => b.kind === 'text' && !b.tag)) as { kind: 'text'; text: string; tag?: string } | undefined
    const appendTag = tag !== undefined ? previousKey : undefined
    const remember = (value: string) => { state.textByItem.set(key, value); state.textByItem.set(previousKey, value) }
    if (!previous) {
      if (text) this.appendBlock(state, out, 'text', text, live, appendTag)
      remember(text)
      return
    }
    if (text === previous || previous.startsWith(text) || previous.trim() === text.trim()) {
      remember(previous)
      return
    }
    if (text.startsWith(previous)) {
      const suffix = text.slice(previous.length)
      if (suffix) this.appendBlock(state, out, 'text', suffix, live, appendTag)
      remember(text)
      return
    }
    if (text.includes(previous)) {
      if (block && block.text.endsWith(previous)) {
        block.text = block.text.slice(0, block.text.length - previous.length) + text
      } else {
        const at = text.indexOf(previous)
        const missing = text.slice(0, at) + text.slice(at + previous.length)
        if (missing) this.appendBlock(state, out, 'text', missing, live, appendTag)
      }
      remember(text)
      return
    }
    if (text) this.appendBlock(state, out, 'text', text, live, appendTag)
    remember(text)
  }
  userMessageContent(text: string, evImages: any[], evFiles: any[]): any[] {
    const content: any[] = []
    if (text) content.push({ type: 'text', text })
    for (const img of evImages) {
      const id = str(img?.id)
      if (!id) continue
      const meta = gwImageDims.get(id)
      // width/height are the thumbnail placeholder box (clamped, never the
      // raw capture size or 0x0); originalWidth/originalHeight retain the
      // real capture dimensions for the full-size preview.
      const thumb = imageThumbnailDims(meta?.width ?? 0, meta?.height ?? 0)
      content.push({ type: 'image', attachment: { attachmentId: id, mediaType: meta?.mediaType || mediaTypeOfImageId(id), bytes: meta?.bytes ?? 0, width: thumb.width, height: thumb.height, ...((meta?.width ?? 0) > 0 && (meta?.height ?? 0) > 0 ? { originalWidth: meta!.width, originalHeight: meta!.height } : {}), ...(str(img?.name) ? { name: str(img.name) } : {}) } })
    }
    for (const file of evFiles) {
      const id = str(file?.id)
      if (!id) continue
      content.push({ type: 'file', attachment: { attachmentId: id, name: str(file?.name) || '附件', bytes: Number(file?.size) || 0 } })
    }
    if (!content.length) content.push({ type: 'text', text: '' })
    return content
  }
}
