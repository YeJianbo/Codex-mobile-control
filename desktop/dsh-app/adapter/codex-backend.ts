import type { GatewayTransport } from '../gateway-adapter.ts'
import type { EndpointBackend } from './endpoint-backend.ts'
import { bridge, ok, fail, str, numTime, workspacePathKey, requestId } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { resolveDirectPromptAttachments } from './attachments.ts'
import { deriveThreadTitle } from './history.ts'
import { ThreadState } from './session-state.ts'

export class CodexBackend implements EndpointBackend {

  // Local Codex state (codex scope only). localCodexGeneration mirrors the
  // main-process sidecar generation; frames from another generation are
  // dropped so a scope switch can never deliver stale Codex frames.
  localCodexMode = false;
  private localCodexGeneration = 0;
  private localCodexEnterFailure = null;
  // Adapter-local episode identity for the adopted Codex connection.
  // Host generations can be shared by concurrent enters that the main
  // process coalesced, so only this monotonic id tells a stale caller
  // which adoption it owns: a conditional exit for an older episode must
  // never close a newer one. Enter tokens work the same way for a
  // handshake still in flight (an exit invalidates the live token).
  private localCodexEpisode = 0;
  private localCodexEpisodeSeq = 0;
  private localCodexEnterSeq = 0;
  localCodexEnterToken = 0;
  private localCodexEnterPromise = null;
  private localCodexFrameBound = false;
  localSubscribed = /* @__PURE__ */ new Set();
  private localSendLocks = /* @__PURE__ */ new Map<string, Promise<void>>();
  // Same-item text fragments buffered briefly at the localCodex entry so a
  // token burst becomes one convert+follow frame instead of one per token.
  // Keyed by thread+item+phase+turn+request; flushed in arrival order
  // before any boundary event for the thread (see offerLocalDelta).
  private localDeltaBuf = /* @__PURE__ */ new Map<string, { event: any; timer: ReturnType<typeof setTimeout> }>();
  localRowIds = /* @__PURE__ */ new Set();
  // A local index scan only knows turns observed since this sidecar started.
  // The gateway also sees turns started on another client or before launch.
  readonly gatewayRunning = new Set<string>()
  private localCodexWorkspaceRefreshQueued = false

  constructor(private readonly host: GatewayTransport) {}

  // --- Local Codex sidecar (codex scope only) ---------------------------
  // Active only while the selected harness is codex AND the Electron shell
  // bridge is present. Entering spawns (in the main process) the Node
  // sidecar; leaving unsubscribes local threads and exits it. Reads that
  // have a gateway equivalent (pins, goals, subagent history, tool
  // details, server search) keep their gateway paths in call()/streams:
  // the sidecar only owns list/projects/models/history/open plus
  // create/send/cancel, and a failure in those never falls back to the
  // gateway (a send must never be submitted twice).
  localCodexBridgeAvailable(): boolean {
    return this.localCodexEnterFailure?.code !== 'codex-local/not-installed' && typeof bridge()?.localCodexEnter === 'function'
  }
  localCodexActive(): boolean {
    return this.localCodexMode && this.host.currentHarness === 'codex'
  }
  localCodexOwnsThread(threadId: string): boolean {
    return this.localCodexActive() && this.localRowIds.has(threadId)
  }
  async readLocalCodexHistory(threadId: string, options: Record<string, unknown>): Promise<any> {
    if (!this.localCodexOwnsThread(threadId)) return undefined
    const result = await this.localCallOrFail('history', { threadId, ...options })
    if (result.ok === true) return result.value
    if (result.code !== 'codex-local/unsupported-thread') throw new Error(result.message)
    this.localRowIds.delete(threadId)
    return undefined
  }
  localCodexEpisodeAlive(episode: number | undefined): boolean {
    return episode !== undefined && this.localCodexMode && this.localCodexEpisode === episode
  }
  async ensureLocalCodexMode(): Promise<{ ok: true; episode: number } | { ok: false; code: string; message: string; episode?: number }> {
    if (this.localCodexMode) return { ok: true, episode: this.localCodexEpisode }
    // Join the handshake already in flight instead of issuing a second
    // enter for the same intent (the main process coalesces them too);
    // an exit clears the slot below, so a later ensure never joins a
    // handshake an exit has already invalidated.
    if (this.localCodexEnterPromise && this.localCodexEnterToken) return this.localCodexEnterPromise
    if (!this.localCodexBridgeAvailable()) {
      return { ok: false, code: 'codex-local/unavailable', message: '本机 Codex 入口不可用：请在 Codex Control 桌面壳中打开' }
    }
    if (this.localCodexEnterFailure && Date.now() - this.localCodexEnterFailure.at < 5000) {
      return { ok: false, code: this.localCodexEnterFailure.code, message: this.localCodexEnterFailure.message }
    }
    const token = ++this.localCodexEnterSeq
    this.localCodexEnterToken = token
    const promise = this.doEnsureLocalCodexMode(token).finally(() => {
      if (this.localCodexEnterToken === token) this.localCodexEnterToken = 0
      if (this.localCodexEnterPromise === promise) this.localCodexEnterPromise = null
    })
    this.localCodexEnterPromise = promise
    return promise
  }
  private async doEnsureLocalCodexMode(token: number): Promise<{ ok: true; episode: number } | { ok: false; code: string; message: string; episode?: number }> {
    let envelope: any
    try {
      envelope = await bridge().localCodexEnter!()
    } catch (error: any) {
      envelope = { ok: false, code: 'codex-local/unavailable', message: str(error?.message || error) }
    }
    // An exit (or a superseding enter) bumped the sequence while this
    // handshake was in flight: its outcome belongs to a scope the user
    // already left. Adopt nothing, cache no failure, show no toast.
    if (token !== this.localCodexEnterSeq) {
      return { ok: false, code: 'codex-local/stale', message: '本机 Codex 连接已作废' }
    }
    if (!envelope?.ok) {
      const failure = { at: Date.now(), code: str(envelope?.code || 'codex-local/unavailable'), message: str(envelope?.message || '本机 Codex 连接失败') }
      this.localCodexEnterFailure = failure
      if (failure.code !== 'codex-local/not-installed') this.host.native.showNativeError(failure.message)
      return { ok: false, code: failure.code, message: failure.message }
    }
    this.localCodexEnterFailure = null
    const episode = ++this.localCodexEpisodeSeq
    this.localCodexEpisode = episode
    this.localCodexMode = true
    this.localCodexGeneration = Number(envelope.value?.generation) || 0
    if (!this.localCodexFrameBound && typeof (bridge() as any).onLocalCodexEvent === 'function') {
      this.localCodexFrameBound = true
      ;(bridge() as any).onLocalCodexEvent((payload: any) => this.onLocalCodexEvent(payload))
    }
    return { ok: true, episode }
  }
  // With an episode argument only that adoption may be torn down: a
  // stale caller whose scope was superseded must not close the newer
  // connection (or invalidate its in-flight enter). Without one this is
  // a latest-intent teardown of whatever is current. The host's exit
  // already unsubscribes locally, so no adapter unsubscribe round-trip
  // precedes it — waiting for those settles first only opened a window
  // in which a re-entered handshake could be closed by this exit. The
  // bridge exit is issued synchronously with the invalidation below, so
  // no re-enter can slip between them.
  async exitLocalCodexMode(episode?: number): Promise<void> {
    if (episode !== undefined && !this.localCodexEpisodeAlive(episode)) return
    const hadMode = this.localCodexMode
    const hadEnter = this.localCodexEnterToken !== 0
    if (!hadMode && !hadEnter) return
    this.localCodexEnterSeq += 1
    this.localCodexEnterToken = 0
    this.localCodexEnterPromise = null
    this.localCodexEnterFailure = null
    let flushed: Promise<void>[] = []
    if (hadMode) {
      flushed = this.flushLocalDeltas('')
      this.localCodexMode = false
      this.localCodexGeneration += 1
      this.localCodexEpisode = 0
      this.localSubscribed.clear()
      this.gatewayRunning.clear()
    }
    // Issue the bridge exit before any waiting (see above), then let the
    // flushed deltas settle into their follow queues while this apply
    // still owns the teardown: bounded, and a re-enter started meanwhile
    // is no longer exposed to this exit. Without the settle, the caller
    // could close the follow queues before the conversion lands and the
    // buffered text would vanish from the open follow.
    const exiting = (async () => { try { await bridge().localCodexExit?.() } catch { /* main process already dropped the sidecar */ } })()
    if (flushed.length) {
      await Promise.race([
        Promise.allSettled([...flushed, exiting]),
        new Promise(resolve => setTimeout(resolve, 1200)),
      ])
    } else await exiting
  }
  async localCallOrFail(method: string, params: any): Promise<{ ok: true; value: any } | { ok: false; code: string; message: string }> {
    let envelope: any
    try {
      envelope = await bridge().localCodexCall!(method, params)
    } catch (error: any) {
      return { ok: false, code: 'codex-local/unavailable', message: str(error?.message || error) }
    }
    if (!envelope?.ok) {
      return { ok: false, code: str(envelope?.code || 'codex-local/unavailable'), message: str(envelope?.message || '本机 Codex 调用失败') }
    }
    if (method === 'list' && Array.isArray(envelope.value?.threads)) {
      for (const row of envelope.value.threads) {
        // On list (unlike subscribe), this is the scan time, not a turn end.
        delete row.localSettledAtMs
        if (row.status === 'idle' && !row.completedAt && this.gatewayRunning.has(row.id)) row.status = 'running'
      }
    }
    return { ok: true, value: envelope.value }
  }
  async localCall(method: string, params: any): Promise<any> {
    const result = await this.localCallOrFail(method, params)
    if (result.ok === false) throw Object.assign(new Error(result.message), { code: result.code })
    return result.value
  }
  private flushLocalDeltas(threadId: string): Promise<void>[] {
    const flushed: Promise<void>[] = []
    for (const [key, entry] of [...this.localDeltaBuf.entries()]) {
      if (threadId && !key.startsWith(`${threadId}\u0000`)) continue
      clearTimeout(entry.timer)
      this.localDeltaBuf.delete(key)
      flushed.push(this.host.onGatewayEvent(entry.event, 'local').catch(() => undefined))
    }
    return flushed
  }
  // Buffer one same-item text fragment for the 16ms coalescing window.
  // Returns false for anything that must not merge (snapshots, completions,
  // unidentified fragments): the caller flushes this thread's buffer first
  // so delivery order always matches arrival order. A fragment for a new
  // item on the same thread flushes older buffered items first — merging
  // never reorders across items, phases, turns, requests, or threads.
  private offerLocalDelta(event: any): boolean {
    if (event.type !== 'message.delta' || event.textComplete || event.textSnapshot) return false
    const threadId = str(event.threadId)
    const itemId = str(event.itemId)
    if (!threadId || !itemId) return false
    const incoming = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : null
    if (incoming === null) return false
    const key = `${threadId}\u0000${itemId}\u0000${str(event.phase)}\u0000${str(event.turnId)}\u0000${str(event.requestId)}`
    const current = this.localDeltaBuf.get(key)
    if (!current) this.flushLocalDeltas(threadId)
    else {
      current.event.text = `${str(current.event.text)}${incoming}`
      current.event.delta = undefined
      if (current.event.text.length >= 65536) {
        clearTimeout(current.timer)
        this.localDeltaBuf.delete(key)
        void this.host.onGatewayEvent(current.event, 'local').catch(() => undefined)
      }
      return true
    }
    const entry = { event: { ...event, text: incoming }, timer: undefined as unknown as ReturnType<typeof setTimeout> }
    entry.timer = setTimeout(() => {
      if (this.localDeltaBuf.get(key) === entry) this.localDeltaBuf.delete(key)
      void this.host.onGatewayEvent(entry.event, 'local').catch(() => undefined)
    }, 16)
    this.localDeltaBuf.set(key, entry)
    return true
  }
  private onLocalCodexEvent(payload: any): void {
    if (!payload || typeof payload !== 'object') return
    if (payload.type === 'exit') {
      if (!this.localCodexMode || (payload.generation !== undefined && Number(payload.generation) !== this.localCodexGeneration)) return
      this.flushLocalDeltas('')
      const message = str(payload.message || '本机 Codex 边车已退出')
      const disconnected = new Set<string>([...this.localSubscribed, ...this.localRowIds])
      for (const [localId, pending] of this.host.pendingCreates) if (!pending.harness || pending.harness === 'codex') disconnected.add(localId)
      this.localCodexMode = false
      this.localCodexGeneration += 1
      this.localCodexEpisode = 0
      this.localCodexEnterFailure = null
      this.localSubscribed.clear()
      this.gatewayRunning.clear()
      this.host.sidebar.settleLocalDisconnect(disconnected, `本机 Codex 已断开：${message}`, 'codex-local/unavailable')
      this.host.prompts.failLocalPromptQueues('codex', `本机 Codex 已断开：${message}`, 'codex-local/unavailable')
      void this.host.sidebar.deltaRefresh()
      this.host.native.showNativeError(`本机 Codex 已断开：${message}。消息没有被转发到网关，请切换助手后重新进入 Codex`)
      return
    }
    if (payload.type !== 'event' || !this.localCodexMode || Number(payload.generation) !== this.localCodexGeneration) return
    const event = payload.event
    if (!event?.type) return
    if (event.type === 'codex.status' && event.status === 'running') void this.host.sidebar.deltaRefresh()
    // Goal can start the next turn before history conversion catches up.
    // Race the idle window from the live event, using queue-only host admission.
    if (event.type === 'turn.completed') {
      const state = this.host.byRealId.get(str(event.threadId))
      // Only the currently open gateway turn may release the local queue;
      // a delayed completion from an older turnId must not drain into a
      // newer running turn (queue-only host would reject anyway, but the
      // drain would also disturb FIFO timing and retry state).
      const turnMatches = !!event.turnId && !!state?.gatewayTurnId && event.turnId === state.gatewayTurnId
        && state.lastGatewayCompletion !== event.turnId
      if (state && turnMatches && this.host.prompts.localPromptQueues.get(state.localId)?.[0]?.channel === 'codex') {
        void this.host.prompts.drainLocalPromptQueue(state, true)
      }
    }
    if (this.offerLocalDelta(event)) return
    this.flushLocalDeltas(str(event.threadId))
    void this.host.onGatewayEvent(event, 'local').catch(() => undefined)
  }
  mergeLocalCodexRows(rows: any[]): any[] {
    const merged: any[] = []
    let membershipChanged = false
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = str(row?.id || '')
      if (!id) continue
      this.localRowIds.add(id)
      const prior = this.host.threads.get(id)
      const mapped: any = { ...row, projectPath: row.projectPath || prior?.projectPath, projectId: row.projectId || prior?.projectId, harness: 'codex' }
      this.host.sidebar.setThreadRow(mapped)
      const next = this.host.threads.get(id) || mapped
      membershipChanged ||= !prior || workspacePathKey(prior.projectPath) !== workspacePathKey(next.projectPath) || prior.projectId !== next.projectId
      merged.push(next)
    }
    if (membershipChanged) this.scheduleLocalCodexWorkspaceRefresh()
    return merged
  }
  private scheduleLocalCodexWorkspaceRefresh(): void {
    if (!this.host.workspaceQueues.size || this.localCodexWorkspaceRefreshQueued) return
    this.localCodexWorkspaceRefreshQueued = true
    const epoch = this.host.harnessEpoch
    queueMicrotask(async () => {
      this.localCodexWorkspaceRefreshQueued = false
      if (epoch !== this.host.harnessEpoch || !this.localCodexActive()) return
      const items = await this.host.workspace.workspaces(true).catch(() => null)
      if (!items || epoch !== this.host.harnessEpoch || !this.localCodexActive()) return
      this.host.workspace.pushWorkspaceFrame({ type: 'replace', value: { items, archivedSessionIds: [...this.host.workspace.archivedSessions], pinnedSessionIds: this.host.workspace.gatewayPinnedSessions() } })
    })
  }
  localDeltaRefresh(): Promise<void> {
    if (this.host.localDeltaPromise) return this.host.localDeltaPromise
    this.host.localDeltaPromise = (async () => {
      try {
        const epoch = this.host.harnessEpoch
        const data = await this.localCall('list', { limit: this.host.sidebar.threadsLimit })
        if (epoch !== this.host.harnessEpoch || !this.localCodexActive()) return
        const rows = this.mergeLocalCodexRows(Array.isArray(data?.threads) ? data.threads : [])
        this.host.sidebar.threadsHasMore = data?.hasMore === true
        this.host.workspace.syncPinnedSessions()
        const pinnedRows = await this.host.workspace.ensureScopePinnedRows(epoch).catch(() => [] as any[])
        if (epoch !== this.host.harnessEpoch || !this.localCodexActive()) return
        for (const row of pinnedRows) {
          if (this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
        }
        this.host.sidebar.publishLocalRows(rows)
        // Cross-harness children are gateway threads the local list cannot
        // hold; refresh the gateway running scope so the header catalog of
        // an open local parent tracks them (see fetchRunningSubagents).
        await this.host.children.fetchRunningSubagents()
      } catch { /* local delta refresh is opportunistic; list reads stay cached */ }
    })().finally(() => { this.host.localDeltaPromise = undefined })
    return this.host.localDeltaPromise
  }
  async localModelCatalogData(): Promise<any> {
    const local = await this.localCallOrFail('models', {})
    const localEntries = (local.ok && Array.isArray(local.value?.models) ? local.value.models : [])
      .map((entry: any) => ({ ...entry, harness: 'codex', available: true }))
    let gatewayModels: any[] = []
    let gatewayAgents: any[] = []
    let gatewayBackends: any[] = []
    let gatewayPending: any = false
    try {
      const data = await bridge().api('GET', '/api/models?agents=all&partial=1')
      gatewayModels = (Array.isArray(data?.models) ? data.models : []).filter((entry: any) => entry?.harness !== 'codex')
      gatewayAgents = Array.isArray(data?.agents) ? data.agents : []
      gatewayBackends = Array.isArray(data?.backends) ? data.backends : []
      gatewayPending = data?.pending ?? false
    } catch {
      // Gateway unreachable at read time (startup degradation window):
      // the local group still serves this read, but the result counts as
      // pending so it is never stamped as the complete catalog and the
      // bounded retry/reconnect republish can fill the switcher in.
      gatewayPending = true
    }
    if (local.ok === false && !gatewayModels.length) throw new Error(local.message)
    if (!gatewayAgents.some((a: any) => String(a?.agent || a?.id || '') === 'codex')) {
      gatewayAgents = [...gatewayAgents, { agent: 'codex', id: 'codex', name: 'Codex' }]
    }
    return { models: [...gatewayModels, ...localEntries], agents: gatewayAgents, backends: gatewayBackends, pending: gatewayPending }
  }
  async localSubscribe(state: ThreadState): Promise<void> {
    const snap = await this.localCall('subscribe', { threadId: state.realId })
    this.localSubscribed.add(state.realId)
    // The subscribe snapshot carries the thread's current status (the
    // sidecar open record): apply it instead of discarding it, so an idle
    // snapshot never leaves a stale running flag (or row) behind.
    if (snap?.thread?.id) this.mergeLocalCodexRows([snap.thread])
    const merged = this.host.threads.get(state.realId)
    const snapRow = snap?.thread
    if (merged) {
      const rowRunning = merged.goal?.status === 'active' || merged.status === 'running'
      const snapAt = numTime(snapRow?.updatedAt ?? merged.updatedAt ?? merged.createdAt)
      const staleByTime = rowRunning && state.settledAtMs > 0 && state.turnStartMs <= state.settledAtMs && snapAt <= state.settledAtMs
      const staleRow = rowRunning && !!snapRow && this.host.sidebar.staleRunningSnapshot(snapRow)
      state.running = rowRunning && !staleByTime && !staleRow
    } else {
      const status = str(snap?.status || snap?.thread?.status || '')
      const snapAt = numTime(snap?.thread?.updatedAt)
      const staleByTime = status === 'running' && state.settledAtMs > 0 && snapAt <= state.settledAtMs
      if (status) state.running = status === 'running' && !staleByTime
    }
  }
  holdLiveEvents(realId: string): void {
    if (realId && !this.host.liveHoldQueues.has(realId)) this.host.liveHoldQueues.set(realId, [])
  }
  releaseLiveEvents(realId: string): Array<{ event: any; source: 'gateway' | 'local' }> {
    const held = this.host.liveHoldQueues.get(realId) ?? []
    this.host.liveHoldQueues.delete(realId)
    return held
  }
  async localUnsubscribe(threadId: string): Promise<void> {
    if (!this.localSubscribed.delete(threadId)) return
    await this.localCallOrFail('unsubscribe', { threadId })
  }
  async call(endpoint: string, args: any): Promise<RpcResult | undefined> {
    const localFail = (result: { code: string; message: string }): RpcResult => fail(result.message, result.code)
    switch (endpoint) {
      case 'session/create':
        // Clicking New only registers a generic pending create (below);
        // the sidecar thread is created by the first prompt's
        // create(initialText) branch, never as an empty session here.
        return undefined
      case 'session/prompt': {
        const state = this.host.resolve(this.host.addressId(args))
        const lockKey = state.localId
        const priorLock = this.localSendLocks.get(lockKey) ?? Promise.resolve()
        let releaseLock!: () => void
        const lockGate = new Promise<void>(resolve => { releaseLock = resolve })
        const myLock = priorLock.then(() => lockGate)
        this.localSendLocks.set(lockKey, myLock)
        await priorLock
        try {
        if (!(await this.host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
        const reqId = str(args.requestId || '') || requestId()
        // A retry of an already-attempted direct write (same stable
        // requestId) is never resent and returns its ORIGINAL terminal
        // result: accepted stays accepted, uncertain stays uncertain —
        // uncertainty must never be rewritten as success.
        const cachedPrompt = this.host.prompts.localPromptCachedResult('codex', reqId)
        if (cachedPrompt) return cachedPrompt
        const held = this.host.prompts.localPromptQueues.get(state.localId)?.find(entry => entry.channel === 'codex' && entry.requestId === reqId)
        if (held) return held.promise
        const parts = Array.isArray(args.content) ? args.content : []
        let text = ''
        for (const part of parts) {
          if (part?.type === 'text') text += (text ? '\n' : '') + str(part.text)
        }
        // Attachments resolve (receipts/upload bridge) and validate before
        // any sidecar write; an unresolvable part fails the prompt here
        // instead of being dropped or sent without its files.
        const resolvedAttachments = await resolveDirectPromptAttachments(parts)
        if (resolvedAttachments.ok === false) return fail(resolvedAttachments.message, resolvedAttachments.code)
        const { images, files } = resolvedAttachments
        if (!text.trim() && !images.length && !files.length) return fail('消息内容不能为空', 'codex-local/invalid')
        // Register the echo before the model lookup await below: the
        // sidecar can emit this message's user.message before the send
        // call resolves, and convert() links it by this requestId.
        state.pendingEchoes.push({ requestId: reqId, text, at: Date.now() })
        const dropEcho = () => { state.pendingEchoes = state.pendingEchoes.filter(echo => echo.requestId !== reqId) }
        const permission = (window as any).localStorage?.getItem('cmc.dsh.permission') || 'auto'
        const pending = this.host.pendingCreates.has(state.localId)
        const threadHarness = this.host.threads.get(state.realId)?.harness ? String(this.host.threads.get(state.realId).harness) : undefined
        const sessionHarness = pending ? 'codex' : threadHarness
        const selection = state.selectedModel && (!sessionHarness || state.selectedModel.provider === sessionHarness)
          ? state.selectedModel : undefined
        let modelField: string | undefined
        let effortField: string | undefined
        if (selection) {
          modelField = selection.model
          effortField = selection.reasoningEffort
        } else if (pending) {
          const hint = await this.host.models.threadStartModel(state)
          modelField = hint.model || undefined
          effortField = hint.effort
          if (!modelField) { dropEcho(); return fail('no available model for new session', 'codex-local/no-model') }
        }
        if (modelField) state.lastUsedModel = { provider: selection?.provider || sessionHarness || 'codex', model: modelField, ...(effortField ? { reasoningEffort: effortField } : {}) }
        // Primary submissions never steer, whatever the client asked for
        // (see the AgentHost handler): queue mode only, host busy enqueues.
        const mode: "queue" = 'queue'
        // Queued prompts stay unresolved until the host actually accepts
        // them: a queued message must never report as submitted. The held
        // call settles ok on host acceptance, or with the definite failure
        // (draft restored by the caller); busy keeps it queued behind the
        // bounded retry / turn completion drive.
        const enqueueHeld = (): Promise<RpcResult<any>> => {
          dropEcho()
          const localQueue = this.host.prompts.localPromptQueues.get(state.localId) ?? []
          const existing = localQueue.find(entry => entry.requestId === reqId)
          if (existing) { this.host.prompts.scheduleLocalPromptRetry(state); return existing.promise }
          if (localQueue.length >= 20) return Promise.resolve(fail('每个会话最多排队 20 条消息', 'session/queue-full'))
          let settle!: (result: RpcResult<any>) => void
          const promise = new Promise<RpcResult<any>>(resolve => { settle = resolve })
          localQueue.push({ requestId: reqId, channel: 'codex', text, ...(modelField ? { model: modelField } : {}), ...(effortField ? { effort: effortField } : {}), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), permission, busyAttempts: 0, settle, promise })
          this.host.prompts.localPromptQueues.set(state.localId, localQueue)
          this.host.frames.pushControlProjection(state)
          this.host.prompts.scheduleLocalPromptRetry(state)
          return promise
        }
        // Keep FIFO, but let the sidecar decide busy: an upload can outlast
        // the active turn while the renderer still projects it as running.
        if (!pending && this.host.prompts.localPromptQueues.get(state.localId)?.length) return enqueueHeld()
        if (pending) {
          const cwd = this.host.pendingCreates.get(state.localId)?.cwd || await this.host.models.firstProjectPath()
          if (!(await this.host.assertSessionInScope(state))) { dropEcho(); return fail('session out of scope', 'session/out-of-scope') }
          const created = await this.localCallOrFail('create', {
            cwd,
            ...(modelField ? { model: modelField } : {}),
            ...(effortField ? { effort: effortField } : {}),
            permission, initialText: text, requestId: reqId,
            ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
          })
          if (created.ok === false) { dropEcho(); const failure = localFail(created); if (created.code === 'codex-local/uncertain') this.host.prompts.rememberLocalPromptResult('codex', reqId, failure); return failure }
          const threadId = str(created.value?.threadId || '')
          if (!threadId) { dropEcho(); return fail('本机 Codex 未返回会话编号', 'codex-local/unavailable') }
          const pendingWorkspaceId = this.host.pendingWorkspaceOf.get(state.localId)
          this.host.adoptOrphanState(state, threadId)
          state.realId = threadId
          this.host.byRealId.set(threadId, state)
          this.host.pendingCreates.delete(state.localId)
          this.host.pendingWorkspaceOf.delete(state.localId)
          if (pendingWorkspaceId) this.host.pendingMembers.get(pendingWorkspaceId)?.delete(state.localId)
          this.host.sidebar.noteDerivedTitle(state, text)
          const fallback = { id: threadId, title: deriveThreadTitle(text) || '新对话', projectPath: cwd, status: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          const rows = this.mergeLocalCodexRows([created.value?.thread || fallback])
          this.host.workspace.pushAccessGrant(threadId)
          this.host.rememberHarnessSession('codex', threadId)
          const row = rows[0]
          if (row && this.host.scopeVisible(row) && !this.host.sidebar.announcedSessions.has(threadId)) this.host.frames.emitAdded(row)
          if (pendingWorkspaceId) void (async () => {
            const views = await this.host.workspace.workspaces().catch(() => [] as any[])
            const view = views.find(v => v.workspaceId === pendingWorkspaceId)
            if (view) this.host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: { ...view, sessionIds: [...new Set(view.sessionIds.filter((id: string) => id !== state.localId))] } })
          })()
          this.host.prompts.rememberLocalPromptResult('codex', reqId, ok({ accepted: true }))
          return ok({ accepted: true })
        }
        const sent = await this.localCallOrFail('send', {
          threadId: state.realId, text, mode,
          ...(modelField ? { model: modelField } : {}),
          ...(effortField ? { effort: effortField } : {}),
          ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
          permission, requestId: reqId,
        })
        if (sent.ok === false) {
          if (mode === 'queue' && sent.code === 'codex-local/busy') return enqueueHeld()
          dropEcho(); const failure = localFail(sent); if (sent.code === 'codex-local/uncertain') this.host.prompts.rememberLocalPromptResult('codex', reqId, failure); return failure
        }
        this.host.sidebar.noteDerivedTitle(state, text)
        this.host.prompts.rememberLocalPromptResult('codex', reqId, ok({ accepted: true }))
        return ok({ accepted: true })
        } finally {
          releaseLock()
          if (this.localSendLocks.get(lockKey) === myLock) this.localSendLocks.delete(lockKey)
        }
      }
      case 'session/cancel': {
        const sessionId = str(args.sessionId || '') || this.host.addressId(args)
        if (!sessionId) return fail('会话编号缺失', 'codex-local/invalid')
        const state = this.host.resolve(sessionId)
        const cancelled = await this.localCallOrFail('cancel', { threadId: state.realId })
        if (cancelled.ok === false) return localFail(cancelled)
        return ok({ accepted: true })
      }
      default:
        return undefined
    }
  }
}
