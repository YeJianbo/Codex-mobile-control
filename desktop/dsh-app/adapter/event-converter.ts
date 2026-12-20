import type { ThreadState } from './session-state.ts'
import { type WireEvent, str, numTime } from './bridge.ts'
import { fingerprint, displayUserText } from './history.ts'
import { type RuntimeMetricsTracker, toolCallWire, toolResultWire, toolDiffsFromFileChange } from '../runtime-metrics-data.ts'
import { type SubagentReceiptLedger, parseSubagentReceipt } from './subagent-receipt.ts'
import type { GatewayEventCursor } from './gateway-cursor.ts'

type Frames = Array<{wire?:WireEvent; stream?:any}>

// Both live delivery and history replay use these same state transitions.
interface ConversionHost {
  readonly settledTextByItem: WeakMap<ThreadState, Map<string, string>>
  readonly threads: ReadonlyMap<string, {harness?:string; title?:string; subagent?:{nickname?:string}}>
  readonly currentHarness: string
  readonly metrics: RuntimeMetricsTracker
  readonly subagentTaskChildren: Map<string, string>
  readonly eventCursor: GatewayEventCursor
  readonly subagentReceipts: SubagentReceiptLedger
  readonly childLiveStates: ReadonlyMap<string, string>
  readonly frames: {
    flushAssistant(state: ThreadState, out: Frames, interrupted?: boolean, attachUsage?: boolean): void
    closeStep(state: ThreadState, out: Frames): void
    closeTurnAtBoundary(state: ThreadState, out: Frames, previousEventTime: number | undefined, nextTurnTime: number, live: boolean): void
    ensureTurn(state: ThreadState, out: Frames): void
    ensureStep(state: ThreadState, out: Frames): void
    userMessageContent(text: string, evImages: any[], evFiles: any[]): any[]
    emitWire(state: ThreadState, out: Frames, type: string, data: any, extra?: Record<string, unknown>): WireEvent
    closeTurn(state: ThreadState, out: Frames, reason: any, live?: boolean): void
    flushSegment(state: ThreadState, out: Frames): void
    flushCompletedToolSegment(state: ThreadState, out: Frames): void
    appendBlock(state: ThreadState, out: Frames, kind: "text" | "reasoning", text: string, live: boolean, tag?: string): void
    appendTextSnapshot(state: ThreadState, out: Frames, key: string, fallbackKey: string, text: string, live: boolean, tag: string | undefined): void
    recordCallEvent(state: ThreadState, id: string, event: any): void
    pushControlProjection(state: ThreadState): void
  }
  readonly models: {
    fetchTokenUsage(state: ThreadState, withGlobal?: boolean): Promise<void>
    parseModelRef(value: unknown): { provider?: string; model?: string; }
    applyAuthoritativeModel(state: ThreadState, rawModel: unknown, effortRaw: unknown, atMs: number | null): boolean
  }
  readonly children: {
    learnSpawnMeta(toolName: string, detailRaw: unknown): void
    dispatchChildState(detail: { taskId?: string; childId?: string; parentSessionId?: string; state?: string; }, authoritative?: boolean): void
    registerTaskPoll(taskId: string, parentId: string, stateLabel?: string): void
    refreshChildCatalog(childId: string, parentState?: ThreadState): void
    fetchRunningSubagents(): Promise<void>
  }
  readonly sidebar: {
    ensureThreadRow(threadId: string, force?: boolean): Promise<void>
  }
}

/** Semantic subagent-action kind for a wire tool name (native collab + gateway cross_harness_*), by dot-tail. */
export function subagentActionKindOf(name: string): string | undefined {
  const tail = String(name || '').toLowerCase().split('.').at(-1) ?? ''
  if (tail === 'spawn_agent') return 'spawn'
  if (tail === 'send_input') return 'send'
  if (tail === 'wait_agent' || tail === 'wait' || tail === 'cross_harness_wait') return 'wait'
  if (tail === 'close_agent') return 'close'
  if (tail === 'resume_agent') return 'resume'
  if (tail === 'cross_harness_start') return 'start'
  if (tail === 'cross_harness_status') return 'status'
  if (tail === 'cross_harness_followup') return 'followup'
  if (tail === 'cross_harness_stop') return 'stop'
  if (tail === 'cross_harness_peer_send' || tail === 'peer_send' || tail === 'send_peer_message') return 'peer'
  if (tail === 'send_message') return 'send'
  if (tail === 'followup_task') return 'followup'
  if (tail === 'interrupt_agent') return 'interrupt'
  if (tail === 'subagent_activity') return 'activity'
  return undefined
}

function parseTaskReceipts(output: string): Array<{ taskId?: string; childId?: string; state?: string }> {
  if (!output || output.length > 262144) return []
  const pick = (value: any): { taskId?: string; childId?: string; state?: string } | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    if (typeof value.taskId !== 'string' || !value.taskId) return undefined
    return {
      taskId: value.taskId,
      ...(typeof value.childId === 'string' && value.childId ? { childId: value.childId } : {}),
      ...(typeof value.state === 'string' && value.state ? { state: value.state } : {}),
    }
  }
  let value: any
  try { value = JSON.parse(output) } catch { return [] }
  const out: Array<{ taskId?: string; childId?: string; state?: string }> = []
  const direct = pick(value) || pick(value?.structuredContent)
  if (direct) out.push(direct)
  if (Array.isArray(value?.tasks)) {
    for (const task of value.tasks) { const receipt = pick(task); if (receipt) out.push(receipt) }
  }
  if (Array.isArray(value?.content)) {
    for (const block of value.content) {
      if (!block || typeof block !== 'object' || typeof (block as any).text !== 'string') continue
      try {
        const inner = JSON.parse((block as any).text)
        const receipt = pick(inner) || pick(inner?.structuredContent)
        if (receipt) out.push(receipt)
        if (Array.isArray(inner?.tasks)) for (const task of inner.tasks) { const r = pick(task); if (r) out.push(r) }
      } catch { /* non-JSON text block */ }
    }
  }
  return out
}

export async function convertEvent(host: ConversionHost, state: ThreadState, event: any, live: boolean): Promise<Frames> {
  const out: Frames = []
  // Live dedupe: a reconnected gateway socket replays the last ~100 store
  // events (flagged `replayed`); converting them again would duplicate
  // commentary/tool blocks. Fingerprints cover live-converted events too,
  // so exact re-deliveries are skipped here. History replay (live=false)
  // keeps its existing prepend-segment dedupe untouched.
  const type = String(event.type || '')
  // A queued user.message is not the visible copy: the gateway emits it
  // again without `queued` when the entry is promoted, and fingerprinting
  // the queued copy would dedupe that real message away. A user.message
  // matching a pre-registered pending echo is likewise never a replay:
  // two identical follow-ups in one turn (same text, same turnId, no
  // eventId/timestamp from the local sidecar) share a fingerprint, and
  // only the echo proves this delivery is the new send.
  const queuedUser = type === 'user.message' && event.status === 'queued'
  const echoPeek = type === 'user.message' && !queuedUser && state.pendingEchoes.some(e =>
    (event.requestId && e.requestId === String(event.requestId)) || (e.text !== '' && e.text === str(event.text ?? event.content)))
  const fp = fingerprint(event)
  // Native token fragments do not carry event IDs and can legitimately repeat within one item.
  const unlabeledDelta = live && type === 'message.delta' && !event.eventId && !event.createdAt && !event.time && !event.timestamp && !event.textComplete && !event.textSnapshot
  if (live && !queuedUser && !echoPeek && !unlabeledDelta && state.histFp.has(fp)) return out
  if (!queuedUser && !unlabeledDelta) state.histFp.add(fp)
  const at = numTime(event.createdAt ?? event.time ?? event.timestamp)
  const gatewayTurnId = str(event.turnId)
  // Turn binding for live content/tool events. A late replay of a previous
  // turn — history-form snapshot with its own eventId and trimmed text,
  // so the fingerprint dedupe above misses it — must not append into the
  // turn open now; that landed the old public commentary under the newest
  // tool. An event naming a different gateway turn than the open one, or
  // the last completed turn while no turn is open, is stale. Unlabelled
  // events (no turnId) keep their current-turn handling below, and
  // history replay (live=false) arrives in authoritative order.
  const turnScopedContent = type === 'message.delta' || type === 'reasoning.summary' || type === 'reasoning.delta' || type === 'reasoning.text' || type === 'tool.started' || type === 'tool.output' || type === 'tool.completed' || type === 'file.changed'
  if (live && turnScopedContent && gatewayTurnId
    && ((state.gatewayTurnId !== '' && gatewayTurnId !== state.gatewayTurnId)
      || (gatewayTurnId === state.lastGatewayCompletion && (!state.turnOpen || gatewayTurnId !== state.gatewayTurnId)))) return out
  // Same stale item without a turnId: its itemId was already published by
  // a finished turn (settled record, or the still-retained textByItem of
  // a just-closed turn) and the incoming text is that same public text.
  // Explicitly current-turn-bound events are exempt — a producer that
  // binds an item to the open turn wins over the settled record.
  if (live && type === 'message.delta' && !(gatewayTurnId && state.turnOpen && gatewayTurnId === state.gatewayTurnId)) {
    const itemId = str(event.itemId || '')
    const incoming = str(event.text ?? event.delta ?? '').trim()
    if (itemId && incoming) {
      const settledText = host.settledTextByItem.get(state)?.get(itemId)
        ?? (!state.turnOpen ? state.textByItem.get(itemId) : undefined)
      const settledValue = str(settledText).trim()
      if (settledValue && (incoming === settledValue || settledValue.includes(incoming) || incoming.includes(settledValue))) return out
    }
  }
  const previousEventTime = state.clockMs
  state.clockMs = at
  if (!queuedUser) {
    state.originEvents.push({
      fp, type, turnId: gatewayTurnId,
      itemId: str(event.itemId || event.callId || ''),
      text: str(event.text ?? event.detail ?? event.title ?? event.content ?? '').trim().slice(0, 240),
    })
  }
  if (type === 'user.message') {
    if (event.status === 'queued') return out
    const rawText = str(event.text ?? event.content)
    const evFiles: any[] = Array.isArray(event.files) ? [...event.files] : []
    const evImages: any[] = Array.isArray(event.images) ? [...event.images] : []
    // Rollout history carries gateway uploads as local-path attachments
    // instead of structured refs. Derive refs only from gateway upload
    // ids (uploads/<uuid.ext> basename, the files lease path, or an
    // uploads URL) so arbitrary local paths never become attachment ids;
    // the shell resolves those ids through the authorized bridge.
    for (const att of Array.isArray(event.attachments) ? event.attachments : []) {
      const attPath = str(att?.path)
      const base = attPath.split(/[\\/]/).pop() || ''
      const urlImageId = /\/api\/uploads\/images\/([^/?#]+)/.exec(str(att?.url))?.[1]
      const imageId = /^[a-f\d-]{36}\.(png|jpe?g|gif|webp)$/i.test(base) ? base
        : urlImageId && /^[a-f\d-]{36}\.(png|jpe?g|gif|webp)$/i.test(urlImageId) ? urlImageId : ''
      if (imageId) {
        if (!evImages.some((i: any) => str(i?.id) === imageId)) evImages.push({ id: imageId, name: str(att?.name) || '图片' })
        continue
      }
      const fileId = /[\\/]uploads[\\/]files[\\/]([a-f\d-]{36})[\\/]content$/i.exec(attPath)?.[1]
        || /\/api\/uploads\/files\/([a-f\d-]{36})(?:[/?#]|$)/.exec(str(att?.url))?.[1] || ''
      if (fileId && !evFiles.some((f: any) => str(f?.id) === fileId)) evFiles.push({ id: fileId, name: str(att?.name) || '附件' })
    }
    const text = displayUserText(rawText, evFiles.length > 0 || evImages.length > 0)
    const echoNow = Date.now()
    state.pendingEchoes = state.pendingEchoes.filter(e => e.at === undefined || echoNow - e.at <= 15 * 60_000)
    let echoIndex = event.requestId ? state.pendingEchoes.findIndex(e => e.requestId === String(event.requestId)) : -1
    if (echoIndex < 0) echoIndex = state.pendingEchoes.findIndex(e => e.text === rawText || e.text === text)
    if (echoIndex < 0 && !text && state.pendingEchoes.length === 1) echoIndex = 0
    const rpcId = echoIndex >= 0 ? state.pendingEchoes.splice(echoIndex, 1)[0].requestId : undefined
    // In-turn user inputs in the native Codex history may omit turnId.
    const inheritsCodexTurn = !gatewayTurnId && !!state.gatewayTurnId && (host.threads.get(state.realId)?.harness || host.currentHarness) === 'codex'
    const inline = state.turnOpen && (event.steer === true || event.questionReplyId || inheritsCodexTurn || (gatewayTurnId && gatewayTurnId === state.gatewayTurnId))
    const firstInput = state.turnOpen && !state.turnHasUser && (!gatewayTurnId || !state.gatewayTurnId || gatewayTurnId === state.gatewayTurnId)
    if ((inline || firstInput) && state.blocks.length) {
      // Commit the visible prefix before appending an in-turn user message.
      // The next streamed item continues the same turn at a new step.
      host.frames.flushAssistant(state, out)
      host.frames.closeStep(state, out)
      state.step++
    } else if (state.turnOpen && !inline && !firstInput) {
      host.frames.closeTurnAtBoundary(state, out, previousEventTime, at, live)
    }
    host.frames.ensureTurn(state, out)
    if (gatewayTurnId) state.gatewayTurnId = gatewayTurnId
    state.turnHasUser = true
    state.lastUserTime = at
    host.frames.ensureStep(state, out)
    const content = host.frames.userMessageContent(text, evImages, evFiles)
    host.frames.emitWire(state, out, 'user/message', {
      content,
      source: { kind: 'user', ...(rpcId ? { rpcId } : {}) }, role: 'user', id: `gw-user-${state.seq + 1}`,
    }, { surfaceOp: 'append' })
    return out
  }
  if (type === 'turn.started') {
    if (state.turnOpen && state.gatewayTurnId && gatewayTurnId && state.gatewayTurnId !== gatewayTurnId) {
      host.frames.closeTurnAtBoundary(state, out, previousEventTime, at, live)
    }
    host.frames.ensureTurn(state, out)
    if (gatewayTurnId) state.gatewayTurnId = gatewayTurnId
    return out
  }
  if (type === 'turn.completed') {
    if (state.gatewayTurnId && gatewayTurnId && state.gatewayTurnId !== gatewayTurnId) return out
    const status = str(event.status || event.reason || 'completed')
    const reason = status === 'error' || status === 'failed'
      ? { kind: 'error', error: { message: str(event.message || '执行失败'), code: str(event.code || 'UNKNOWN') } }
      : status === 'interrupted' || status === 'cancelled' || status === 'aborted'
        ? { kind: 'aborted', reason: { kind: 'user' } }
        : { kind: 'completed' }
    state.lastTurnCompleted = reason.kind === 'completed'
    if (!state.replaySegment) {
      host.metrics.onTurnCompleted(state.realId, `n${state.turn}`, at)
      if (live) {
        // Serialized per-thread snapshot fetch, bounded so settlement is
        // never dragged: on timeout the turn flushes without a sample and
        // the late snapshot still lands via the tokenUsage projection.
        await Promise.race([host.models.fetchTokenUsage(state), new Promise<void>(resolve => setTimeout(resolve, 600))])
      }
    }
    host.frames.closeTurn(state, out, reason, live)
    return out
  }
  if (type === 'reasoning.summary' || type === 'reasoning.delta' || type === 'reasoning.text') {
    const text = str(event.text ?? event.detail ?? event.content)
    if (text) {
      if (state.blocks.at(-1)?.kind === 'text') host.frames.flushSegment(state, out)
      else host.frames.flushCompletedToolSegment(state, out)
      // Real block identity travels as the block tag: gateway reasoning
      // events carry itemId per reasoning item (Pi blocks already split
      // by contentIndex server-side). Distinct ids stay distinct blocks
      // instead of gluing `**A****B**`; token deltas of one block share
      // the tag and splice seamlessly. No itemId keeps the legacy merge.
      const tag = str(event.itemId || '')
      host.frames.appendBlock(state, out, 'reasoning', text, live, tag || undefined)
    }
    return out
  }
  if (type === 'message.delta') {
    const text = str(event.text ?? event.delta ?? '')
    if (event.phase === 'commentary' && !text) return out
    // Segment by phase class before appending: explicit final_answer
    // starts the answer step, commentary/unphased progress stays in
    // process steps, and an unphased item following explicit commentary
    // (the ZCode history shape) is a new segment, not a continuation of
    // the progress text. Same-class consecutive items never flush, so a
    // multi-item final answer (or multi-item progress run) stays whole
    // in one step. An event continuing an item already accumulated in
    // the pending segment (its increments/snapshot) never flushes.
    const incomingClass: 'commentary' | 'final_answer' | 'unphased' = event.phase === 'commentary' ? 'commentary' : event.phase === 'final_answer' ? 'final_answer' : 'unphased'
    const classKey = incomingClass === 'commentary' ? str(event.itemId || `commentary-${state.turn}`) : str(event.itemId || `turn-${state.turn}`)
    if (!state.textByItem.get(classKey)) {
      host.frames.flushCompletedToolSegment(state, out)
      if (state.segmentPhase && state.segmentPhase !== incomingClass && state.blocks.some(block => block.kind === 'text' && block.text.trim() !== '')) {
        host.frames.flushSegment(state, out)
      }
    }
    if (incomingClass === 'commentary') {
      // Public updates keep their item identity so a completion snapshot
      // replaces the streamed text without merging it into the final reply.
      const key = classKey
      if (event.textComplete || event.textSnapshot) {
        host.frames.appendTextSnapshot(state, out, key, `commentary-${state.turn}`, text, live, key)
      } else {
        host.frames.appendBlock(state, out, 'text', text, live, key)
        state.textByItem.set(key, (state.textByItem.get(key) || '') + text)
      }
      if (text) state.segmentPhase = incomingClass
      return out
    }
    const key = classKey
    if (event.textComplete || event.textSnapshot) {
      host.frames.appendTextSnapshot(state, out, key, `turn-${state.turn}`, text, live, undefined)
    } else if (text) {
      host.frames.appendBlock(state, out, 'text', text, live)
      state.textByItem.set(key, (state.textByItem.get(key) || '') + text)
    }
    if (text) state.segmentPhase = incomingClass
    return out
  }
  if (type === 'tool.started') {
    host.frames.flushSegment(state, out)
    host.frames.ensureStep(state, out)
    const id = str(event.itemId || event.callId || event.id || `call-${state.tools.size}`)
    const wireCall = toolCallWire({
      turn: state.turn, step: state.step, callId: id,
      name: str(event.toolName || event.name || event.title || 'tool'),
      args: event.input ?? event.args ?? event.arguments,
      detail: str(event.detail || ''),
      command: event.command,
      files: event.files,
      detailsDeferred: event.detailsDeferred === true,
    })
    // Subagent-action rows name their target in the folded summary and
    // link to the real child session from the expanded body: enrich the
    // call arguments with the parent id plus the bound child identity
    // (taskId -> childId learned from receipts, label from its thread
    // row) whenever it is already known. Native spawn names its agent
    // in its own arguments (task_name), so only the parent id is added.
    if (subagentActionKindOf(wireCall.name) && wireCall.arguments) {
      try {
        const parsedArgs = JSON.parse(wireCall.arguments)
        if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
          const taskId = str(parsedArgs.taskId || '')
          const childId = str(parsedArgs.childId || '') || str(parsedArgs.agentThreadId || '') || (Array.isArray(parsedArgs.receiverThreadIds) ? str(parsedArgs.receiverThreadIds[0] || '') : '') || (taskId ? host.subagentTaskChildren.get(taskId) : undefined)
          const childRow = childId ? host.threads.get(childId) : undefined
          const agentLabel = childRow ? str(childRow.subagent?.nickname || childRow.title || '') : ''
          wireCall.arguments = JSON.stringify({
            ...parsedArgs,
            parentSessionId: state.realId,
            ...(childId ? { childId } : {}),
            ...(agentLabel ? { agentLabel: agentLabel.slice(0, 48) } : {}),
          })
        }
      } catch { /* non-object arguments keep their original form */ }
    }
    state.tools.set(id, { name: wireCall.name, args: wireCall.arguments, output: str(event.output ?? '') })
    host.children.learnSpawnMeta(wireCall.name, event.detail)
    host.frames.recordCallEvent(state, id, event)
    state.blocks.push({ kind: 'tool-call', id, name: wireCall.name, arguments: wireCall.arguments })
    if (!state.replaySegment) {
      host.metrics.onFirstToken(state.realId, `n${state.turn}`, state.step, at)
      host.metrics.onToolStarted(state.realId, `n${state.turn}`, state.step, id, at)
    }
    host.frames.emitWire(state, out, 'tool/call', wireCall)
    return out
  }
  if (type === 'tool.output') {
    const id = str(event.itemId || event.callId || event.id || '')
    host.frames.recordCallEvent(state, id, event)
    const tool = state.tools.get(id)
    if (tool) {
      tool.output += str(event.text ?? event.output ?? event.detail ?? event.delta ?? '')
      // Live partial output: throttled interim result for the same call
      // (patched client keeps name/args and renders meta.running rows).
      const now = Date.now()
      if (live && !state.replaySegment && tool.output && (tool.interimAt === undefined || now - tool.interimAt >= 500)) {
        tool.interimAt = now
        host.frames.emitWire(state, out, 'tool/result', toolResultWire({
          turn: state.turn, step: state.step, callId: id, output: tool.output, status: 'ok', running: true,
        }), { surfaceOp: 'append' })
      }
    }
    return out
  }
  if (type === 'file.changed') {
    // Applied diff for the open tool call with this exact itemId (live
    // patch progress publishes replacement snapshots, latest wins). The
    // diff rides on that call's tool/result meta, where the DSH diff card
    // reads applied diffs for multi-file patches. Orphan file changes —
    // no matching tool started in this turn — are dropped instead of
    // attaching to a neighbouring call.
    const id = str(event.itemId || event.callId || event.id || '')
    host.frames.recordCallEvent(state, id, event)
    const tool = id ? state.tools.get(id) : undefined
    if (tool) {
      const diffs = toolDiffsFromFileChange(Array.isArray(event.files) ? event.files.map((f: any) => str(f)) : [], str(event.diff || ''))
      if (diffs) tool.diffs = diffs
    }
    return out
  }
  if (type === 'tool.completed') {
    const itemId = str(event.itemId || event.callId || event.id || '')
    const subagentResult = itemId.startsWith('subagent-notification:')
    // Structured terminal receipts merge through one ledger: duplicate
    // or expired receipts drop whole, before any tool/step emission, so
    // a replay can never flip a finished subagent card. No/invalid
    // receipt keeps the legacy detail-text protocol below unchanged.
    const receipt = subagentResult && !state.replaySegment
      ? parseSubagentReceipt((event as any).subagentReceipt) : undefined
    // Scope isolates merges per gateway generation + parent session:
    // the same child/task under another parent or gateway is independent.
    const receiptScope = `${host.eventCursor.currentScope() ?? ''}|${state.realId}`
    if (receipt && !host.subagentReceipts.accept(receipt, receiptScope)) return out
    host.frames.ensureStep(state, out)
    const detailRoundId = subagentResult ? /^轮次：([^\r\n]+)$/m.exec(str(event.detail))?.[1] : undefined
    // Card identity prefers the detail round line (server round.id,
    // stable across live/history forms); the receipt's roundId is the
    // same round identity as fallback (its roundOrdinal only orders
    // rounds inside the ledger, never identifies a card).
    const roundId = detailRoundId ?? receipt?.roundId
    const id = roundId ? `${itemId}:${roundId}` : itemId
    if (subagentResult && !state.tools.has(id)) {
      const sourceName = str(event.messageSource?.name)
      const title = str(event.title || '子代理结果')
      const wireCall = toolCallWire({ turn: state.turn, step: state.step, callId: id, name: sourceName && sourceName !== '子代理' ? `${title} · ${sourceName}` : title })
      state.tools.set(id, { name: wireCall.name, args: wireCall.arguments, output: '' })
      state.blocks.push({ kind: 'tool-call', id, name: wireCall.name, arguments: wireCall.arguments })
      host.frames.emitWire(state, out, 'tool/call', wireCall)
    }
    host.frames.recordCallEvent(state, id, event)
    const tool = state.tools.get(id)
    const status = str(event.status || '')
    // An accepted structured receipt is authoritative for the terminal
    // outcome; without one the legacy event fields decide as before.
    const failed = receipt ? receipt.state === 'failed'
      : status === 'error' || !!event.error || (typeof event.exitCode === 'number' && event.exitCode !== 0)
    const cancelled = receipt ? receipt.state === 'interrupted' : status === 'cancelled'
    if (tool) tool.status = cancelled ? 'stopped' : failed ? 'error' : 'ok'
    const output = str(event.detail ?? event.output ?? event.outputText ?? event.result) || tool?.output || ''
    if (tool) tool.output = output
    host.children.learnSpawnMeta(tool?.name || str(event.toolName || ''), event.detail)
    if (receipt) {
      const prevLive = receipt.childId ? host.childLiveStates.get(receipt.childId) : undefined
      host.children.dispatchChildState({ taskId: receipt.taskId, childId: receipt.childId, state: receipt.state }, live)
      if (receipt.taskId) host.children.registerTaskPoll(receipt.taskId, state.realId, receipt.state)
      if (live && !state.replaySegment && receipt.childId && prevLive !== host.childLiveStates.get(receipt.childId)) {
        host.children.refreshChildCatalog(receipt.childId, state)
      }
    }
    // Cross-harness receipts teach the taskId -> childId binding and the
    // live child state: the creation card only knows its taskId (the
    // start receipt predates the binding), so status/followup receipts
    // and thread-row updates are the only sources that can move it past
    // the frozen `starting` registration response.
    if (output.includes('taskId')) {
      for (const receipt of parseTaskReceipts(output)) {
        if (receipt.childId) {
          const newlyBound = receipt.taskId ? !host.subagentTaskChildren.has(receipt.taskId) : false
          const prevLive = host.childLiveStates.get(receipt.childId)
          host.children.dispatchChildState({ taskId: receipt.taskId, childId: receipt.childId, state: receipt.state }, live)
          if (live && !state.replaySegment && newlyBound) {
            void host.sidebar.ensureThreadRow(receipt.childId, true).then(() => host.frames.pushControlProjection(state))
          } else if (live && !state.replaySegment && prevLive !== host.childLiveStates.get(receipt.childId)) {
            host.children.refreshChildCatalog(receipt.childId, state)
          }
        } else if (receipt.taskId && receipt.state) {
          const boundChildId = host.subagentTaskChildren.get(receipt.taskId)
          const prevLive = boundChildId ? host.childLiveStates.get(boundChildId) : undefined
          host.children.dispatchChildState({ taskId: receipt.taskId, childId: boundChildId, state: receipt.state }, live)
          if (live && !state.replaySegment && boundChildId && prevLive !== host.childLiveStates.get(boundChildId)) {
            host.children.refreshChildCatalog(boundChildId, state)
          }
        }
        // A receipt that is not yet terminal keeps its creation card
        // self-updating via the bounded status poll (registerTaskPoll
        // unregisters on terminal receipts).
        if (receipt.taskId) host.children.registerTaskPoll(receipt.taskId, state.realId, receipt.state)
      }
    }
    if (live && !state.replaySegment && tool?.name === 'cross_harness_start') void host.children.fetchRunningSubagents()
    const callId = id || 'tool'
    if (!state.replaySegment) host.metrics.onToolCompleted(state.realId, `n${state.turn}`, state.step, callId, at)
    const resultData = toolResultWire({
      turn: state.turn, step: state.step, callId, output,
      status: cancelled ? 'cancelled' : failed ? 'error' : 'ok',
      code: str(event.code || ''),
      diffs: tool?.diffs,
    })
    // Upstream wire validation rejects any tool/result carrying `error`
    // unless message.isError === true (cancelled results included). The
    // client tool reader checks error.code 'interrupted' (stopped)
    // before isError, so setting it keeps cancelled rows stopped.
    if (resultData.error) resultData.message.isError = true
    host.frames.emitWire(state, out, 'tool/result', resultData, { surfaceOp: 'append' })
    return out
  }
  if (type === 'model.changed') {
    const parsed = host.models.parseModelRef(event.toModelRef ?? event.toModel)
    if (parsed.provider || parsed.model) {
      state.modelSource = { ...(state.modelSource || {}), ...parsed }
      if (parsed.model) {
        // Authoritative actual-model move: reconcile next the same way a
        // settings refetch does (dated by the event), instead of leaving a
        // stale selectedModel to shadow it in the composer forever.
        host.models.applyAuthoritativeModel(state, str(event.toModel) || parsed.model,
          event.toEffort ?? event.thinkingLevel, at > 0 ? at : null)
      }
    }
    return out
  }
  if (type === 'plan.updated') {
    host.frames.emitWire(state, out, 'plugin:gateway-plan', { text: str(event.text) || (Array.isArray(event.steps) ? `${event.steps.length} 个计划步骤` : '') }, { ignorable: true })
    return out
  }
  if (type === 'approval.requested') {
    host.frames.emitWire(state, out, 'plugin:gateway-approval', { text: str(event.text || event.message || '等待审批') }, { ignorable: true })
    return out
  }
  if (type === 'context.compaction') {
    host.frames.emitWire(state, out, 'plugin:gateway-compaction', { text: str(event.text || '上下文已压缩') }, { ignorable: true })
    return out
  }
  if (type === 'error') {
    // Native Codex reports a transient stream disconnect as `error` with
    // willRetry=true inside the SAME turn ("Reconnecting... 1/5"); the
    // turn only settles at its turn.completed. Closing the turn here would
    // emit turn/end(error), and the recovery chunk would renumber into a
    // fresh turn — restarting the running clock (turn/start time), the
    // metrics turn, and the "深度求索中，用时 …" label at the recovery
    // moment. willRetry is the native lifecycle signal; never infer
    // retryability from message text. Exact replays are already dropped
    // by the fingerprint dedupe above, and an error naming a different
    // turn than the open one is stale (mirrors the turn.completed guard).
    if (gatewayTurnId && state.gatewayTurnId && gatewayTurnId !== state.gatewayTurnId) return out
    const message = str(event.message || event.text || '执行失败')
    if (event.willRetry === true) {
      host.frames.emitWire(state, out, 'plugin:gateway-error', {
        message: str(event.title) || message,
        ...(str(event.detail) ? { detail: str(event.detail) } : {}),
        code: str(event.code || 'UNKNOWN'), willRetry: true,
      }, { ignorable: true })
      return out
    }
    const reason = { kind: 'error', error: { message, code: str(event.code || 'UNKNOWN') } }
    if (state.turnOpen) {
      if (!state.replaySegment) {
        host.metrics.onTurnCompleted(state.realId, `n${state.turn}`, at)
        if (live) await Promise.race([host.models.fetchTokenUsage(state), new Promise<void>(resolve => setTimeout(resolve, 600))])
      }
      host.frames.closeTurn(state, out, reason, live)
    } else host.frames.emitWire(state, out, 'plugin:gateway-error', { message: reason.error.message, code: reason.error.code }, { ignorable: true })
    return out
  }
  return out
}
