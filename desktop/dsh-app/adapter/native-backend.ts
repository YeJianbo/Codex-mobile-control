import type { GatewayTransport } from '../gateway-adapter.ts'
import type { EndpointBackend } from './endpoint-backend.ts'
import { hostBus } from '../host-bus'
import { bridge, ok, fail, str, workspacePathKey, requestId, bytesToBase64, mediaTypeOfImageId, normalizeImageMediaType } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { gwReceipts } from './attachments.ts'
import { NATIVE_SESSION_ACTIONS, NATIVE_GOAL_ACTIONS, PLUGIN_ACTIONS } from './actions.ts'
import { ThreadState } from './session-state.ts'

export class NativeBackend implements EndpointBackend {

  // Native DSH passthrough state (deepseek scope only). nativeGeneration
  // mirrors the main-process generation: frames stamped with any other
  // generation belong to a previous native episode and are dropped, so a
  // harness switch can never deliver native frames into the wrong scope.
  nativeMode = false;
  private nativeGeneration = 0;
  private nativeCapabilities = /* @__PURE__ */ new Set();
  private nativeEnterFailure = null;
  private nativeEnterPromise = null;
  private nativeFrameBound = false;
  nativeFollowSeq = 0;
  nativeFollowQueues = /* @__PURE__ */ new Map();
  nativeRowIds = /* @__PURE__ */ new Set<string>();
  nativeInteractionCards = /* @__PURE__ */ new Map();
  private nativeInteractionContainer = null;

  constructor(private readonly host: GatewayTransport) {}

  // --- Native DSH passthrough -------------------------------------------
  // Active only while the selected harness is deepseek AND the Electron
  // shell bridge is present. Entering connects (in the main process) to
  // the running native DSH Host; leaving detaches every native follow
  // before the gateway scope takes over again.
  nativeBridgeAvailable() {
    return typeof bridge()?.nativeEnter === "function";
  }
  nativeActive() {
    return this.nativeMode && this.host.currentHarness === "deepseek";
  }
  private errorTimer?: ReturnType<typeof setTimeout>
  showNativeError(message: string) {
    hostBus().emit("cmc:native-error", { message });
    try {
      let toast = document.getElementById("cmc-native-error-toast");
      if (!toast) {
        toast = document.createElement("div");
        toast.id = "cmc-native-error-toast";
        toast.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:99999;max-width:min(640px,90vw);background:#1f2430;color:#fff;padding:10px 16px;border-radius:10px;font-size:13px;line-height:1.5;box-shadow:0 8px 28px rgba(0,0,0,.35);cursor:pointer";
        toast.addEventListener("click", () => toast.remove());
        document.body.appendChild(toast);
      }
      toast.textContent = message;
      clearTimeout(this.errorTimer);
      this.errorTimer = setTimeout(() => toast.remove(), 9e3);
    } catch {
    }
  }
  async ensureNativeMode() {
    if (this.nativeMode) return { ok: true };
    if (this.nativeEnterPromise) return this.nativeEnterPromise;
    this.nativeEnterPromise = this.doEnsureNativeMode().finally(() => { this.nativeEnterPromise = null; });
    return this.nativeEnterPromise;
  }
  // Settings forwarding joins an entry already in flight (triggered by
  // the harness follow/baseline paths) but never initiates one itself:
  // opening the settings panel must not be what starts a DeepSeek Host
  // the user has not entered. With no entry in flight the panel gets a
  // readable not-active refusal instead of a spawn.
  async nativeReadyWithoutEnter(): Promise<{ ok: boolean; code?: string; message?: string }> {
    if (this.nativeMode) return { ok: true };
    if (this.nativeEnterPromise) {
      const entered = await this.nativeEnterPromise;
      if (entered.ok) return { ok: true };
    }
    return { ok: false, code: 'native-dsh/not-active', message: '原生 DSH 未连接：请先在左上角选择 DeepSeek Harness 进入原生模式' };
  }
  async doEnsureNativeMode() {
    if (this.nativeMode) return { ok: true };
    if (!this.nativeBridgeAvailable()) {
      return { ok: false, code: "native-dsh/unavailable", message: "\u539F\u751F DSH \u5165\u53E3\u4E0D\u53EF\u7528\uFF1A\u8BF7\u5728 Codex Control \u684C\u9762\u58F3\u4E2D\u6253\u5F00" };
    }
    if (this.nativeEnterFailure && Date.now() - this.nativeEnterFailure.at < 5e3) {
      return { ok: false, code: this.nativeEnterFailure.code, message: this.nativeEnterFailure.message };
    }
    let envelope;
    try {
      envelope = await bridge().nativeEnter();
    } catch (error) {
      envelope = { ok: false, code: "native-dsh/unavailable", message: str(error?.message || error) };
    }
    if (!envelope?.ok) {
      const failure = { at: Date.now(), code: str(envelope?.code || "native-dsh/unavailable"), message: str(envelope?.message || "\u539F\u751F DSH \u8FDE\u63A5\u5931\u8D25") };
      this.nativeEnterFailure = failure;
      this.showNativeError(failure.message);
      return { ok: false, code: failure.code, message: failure.message };
    }
    this.nativeEnterFailure = null;
    this.nativeMode = true;
    this.nativeGeneration = Number(envelope.value?.generation) || 0;
    this.nativeCapabilities = new Set((Array.isArray(envelope.value?.capabilities) ? envelope.value.capabilities : []).map((c) => String(c)));
    if (!this.nativeFrameBound && typeof bridge().onNativeEvent === "function") {
      this.nativeFrameBound = true;
      bridge().onNativeEvent((payload) => this.onNativeEvent(payload));
    }
    return { ok: true };
  }
  async exitNativeMode() {
    for (const requestId of [...this.nativeInteractionCards.keys()]) this.dismissNativeInteraction(requestId)
    if (!this.nativeMode) return;
    this.nativeMode = false;
    this.nativeGeneration += 1
    this.nativeCapabilities.clear()
    this.nativeEnterFailure = null
    for (const queue of this.nativeFollowQueues.values()) queue.close()
    this.nativeFollowQueues.clear()
    try { await bridge().nativeExit?.() } catch { /* main process already dropped the link */ }
  }
  async nativeCallOrFail(op: string, payload: any): Promise<{ ok: true; value: any } | { ok: false; code: string; message: string }> {
    let envelope: any
    try {
      envelope = await bridge().nativeCall!(op, payload)
    } catch (error: any) {
      return { ok: false, code: 'native-dsh/unavailable', message: str(error?.message || error) }
    }
    if (!envelope?.ok) {
      return { ok: false, code: str(envelope?.code || 'native-dsh/unavailable'), message: str(envelope?.message || '原生 DSH 调用失败') }
    }
    return { ok: true, value: envelope.value }
  }
  nativeGlobalActions(): string[] {
    const actions = ['settings/describe', ...PLUGIN_ACTIONS, 'session/list', 'session/page', 'session/follow', 'session/control', 'session/create', 'session/prompt', 'session/cancel', 'session/selectModel', 'session/modelCatalog', 'models/catalog', 'session/search', 'session/projections', 'session/attachment']
    if (this.nativeCapabilities.has('goal')) actions.push(...NATIVE_GOAL_ACTIONS)
    if (this.nativeCapabilities.has('compact')) actions.push('commands/execute')
    if (this.nativeCapabilities.has('settings')) actions.push('settings/mutate', 'settings/update', 'settings/openSettingsDocument')
    return actions
  }
  nativeSessionActions(): string[] {
    const actions = [...NATIVE_SESSION_ACTIONS]
    if (this.nativeCapabilities.has('goal')) actions.push(...NATIVE_GOAL_ACTIONS)
    if (this.nativeCapabilities.has('compact')) actions.push('commands/execute')
    return actions
  }
  mergeNativeSessions(items: any[]): any[] {
    const rows: any[] = []
    const seen = new Set<string>()
    for (const item of Array.isArray(items) ? items : []) {
      const sessionId = str(item?.sessionId || '')
      if (!sessionId) continue
      seen.add(sessionId)
      this.nativeRowIds.add(sessionId)
      const updatedAt = Number(item.updatedAt) > 0 ? new Date(Number(item.updatedAt)).toISOString() : new Date().toISOString()
      const parentSessionId = str(item.parentSessionId || item.parentId || '')
      const row = {
        id: sessionId,
        harness: 'deepseek',
        title: str(item.title || ''),
        projectPath: str(item.cwd || ''),
        status: item.running === true ? 'running' : 'idle',
        createdAt: updatedAt,
        updatedAt,
        blank: item.blank === true,
        ...(parentSessionId ? { subagent: { parentThreadId: parentSessionId } } : {}),
      }
      this.host.sidebar.setThreadRow(row)
      rows.push(this.host.threads.get(sessionId) || row)
    }
    // Sessions the Host no longer lists leave the native scope cleanly.
    for (const staleId of [...this.nativeRowIds]) {
      if (seen.has(staleId)) continue
      this.nativeRowIds.delete(staleId)
      if (this.host.sidebar.announcedSessions.has(staleId)) {
        this.host.frames.emitFrame({ type: 'emit', event: 'api-session/removed', args: [staleId] })
        this.host.sidebar.announcedSessions.delete(staleId)
      }
      const staleState = this.host.byRealId.get(staleId)
      if (staleState) { for (const q of staleState.followQueues) q.close(); staleState.followQueues.clear() }
      this.host.sidebar.deleteThreadRow(staleId)
    }
    return rows
  }
  private onNativeEvent(payload: any): void {
    if (!payload || typeof payload !== 'object') return
    if (payload.type === 'frame') {
      if (!this.nativeMode || Number(payload.generation) !== this.nativeGeneration) return
      const followId = str(payload.followId || '')
      const queue = this.nativeFollowQueues.get(followId)
      if (payload.kind === 'agent-status') {
        const sessionId = str(payload.sessionId || '')
        const row = this.host.threads.get(sessionId)
        if (row) row.status = payload.status === 'running' ? 'running' : 'idle'
        this.host.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [sessionId, payload.status === 'running'] })
        return
      }
      if (!queue) return
      if (payload.kind === 'error') {
        queue.fail(new Error(str(payload.message || '原生 DSH 会话订阅失败')))
        return
      }
      if (payload.kind === 'snapshot' || payload.kind === 'event' || payload.kind === 'assistant-stream') {
        queue.push(payload.frame)
        if (payload.kind === 'snapshot') this.pushNativeControlProjection(payload.sessionId, payload.frame)
      }
      return
    }
    if (payload.type === 'sessions') {
      // Episode end after a failed reconnect: drop native mode locally so
      // the next deepseek call re-enters instead of hitting a dead host.
      if (payload.ended === true) {
        this.nativeMode = false
        this.nativeGeneration = Number(payload.generation) || this.nativeGeneration
        this.nativeCapabilities.clear()
        for (const requestId of [...this.nativeInteractionCards.keys()]) this.dismissNativeInteraction(requestId)
        for (const queue of this.nativeFollowQueues.values()) queue.close()
        this.nativeFollowQueues.clear()
        return
      }
      if (!this.nativeMode || Number(payload.generation) !== this.nativeGeneration) return
      const fresh = this.mergeNativeSessions(Array.isArray(payload.items) ? payload.items : [])
      for (const row of fresh) {
        if (!this.host.sidebar.announcedSessions.has(String(row.id)) && this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
      }
      return
    }
    if (payload.type === 'interaction') {
      const event = payload.event ?? payload
      hostBus().emit('cmc:native-interaction', event)
      if (this.nativeMode && event && typeof event === 'object') this.onNativeInteraction(event)
    }
  }
  // Native approval/question cards. The bridge plugin races its answer
  // against the Host waterfall, but the DSH web client's own approval card
  // is driven by the native Connection remote-event channel, which the
  // bridge does not speak — so in native mode the shell renders its own
  // cards and answers through the bridge HTTP endpoints instead. Nothing
  // is answered automatically: every outcome needs an explicit click.
  private onNativeInteraction(event: any): void {
    const kind = str(event.kind || '')
    const requestId = str(event.requestId || '')
    if (kind === 'approval.requested' && requestId) this.showNativeApproval(event)
    else if (kind === 'question.requested' && requestId) this.showNativeQuestion(event)
    else if ((kind === 'approval.resolved' || kind === 'question.resolved') && requestId) this.dismissNativeInteraction(requestId)
  }
  nativeCardShell(title: string): { card: any; body: any } | null {
    try {
      if (!this.nativeInteractionContainer) {
        const container = document.createElement('div')
        container.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:99998;display:flex;flex-direction:column;gap:10px;max-width:min(640px,92vw);width:min(640px,92vw)'
        document.body.appendChild(container)
        this.nativeInteractionContainer = container
      }
      const card = document.createElement('div')
      card.style.cssText = 'background:#1f2430;color:#fff;border-radius:12px;padding:14px 16px;box-shadow:0 10px 32px rgba(0,0,0,.4);font-size:13px;line-height:1.55;max-height:60vh;overflow:auto'
      const heading = document.createElement('div')
      heading.textContent = title
      heading.style.cssText = 'font-weight:600;margin-bottom:6px'
      const body = document.createElement('div')
      card.appendChild(heading)
      card.appendChild(body)
      this.nativeInteractionContainer.appendChild(card)
      return { card, body }
    } catch { return null }
  }
  nativeCardButton(label: string, primary: boolean, onClick: () => void): any {
    const button = document.createElement('button')
    button.textContent = label
    button.style.cssText = primary
      ? 'background:#3b82f6;color:#fff;border:none;border-radius:8px;padding:7px 14px;font-size:13px;cursor:pointer'
      : 'background:rgba(255,255,255,.12);color:#fff;border:1px solid rgba(255,255,255,.25);border-radius:8px;padding:7px 14px;font-size:13px;cursor:pointer'
    button.addEventListener('click', onClick)
    return button
  }
  dismissNativeInteraction(requestId: string): void {
    const card = this.nativeInteractionCards.get(requestId)
    if (!card) return
    this.nativeInteractionCards.delete(requestId)
    try { card.remove() } catch { /* already detached */ }
    if (this.nativeInteractionContainer && !this.nativeInteractionContainer.children?.length) {
      try { this.nativeInteractionContainer.remove() } catch { /* noop */ }
      this.nativeInteractionContainer = null
    }
  }
  private showNativeApproval(event: any): void {
    const requestId = str(event.requestId || '')
    if (!requestId || this.nativeInteractionCards.has(requestId)) return
    const shell = this.nativeCardShell('DSH 请求你的确认')
    if (!shell) return
    this.nativeInteractionCards.set(requestId, shell.card)
    const detail = document.createElement('div')
    detail.textContent = [str(event.toolName || '执行工具'), str(event.reason || '')].filter(Boolean).join('：')
    detail.style.cssText = 'opacity:.85;margin-bottom:10px;white-space:pre-wrap;word-break:break-word'
    shell.body.appendChild(detail)
    const actions = document.createElement('div')
    actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end'
    const answer = async (decision: 'allow' | 'reject', clicked: any) => {
      clicked.disabled = true
      const result = await this.nativeCallOrFail('approvalAnswer', { requestId, decision }).catch((error: any) => ({ ok: false as const, code: 'native-dsh/unavailable', message: str(error?.message || error) }))
      if (result.ok === false) {
        clicked.disabled = false
        this.showNativeError(`审批提交失败：${result.message}`)
        return
      }
      this.dismissNativeInteraction(requestId)
    }
    actions.appendChild(this.nativeCardButton('拒绝', false, () => { void answer('reject', actions.children[0]) }))
    actions.appendChild(this.nativeCardButton('允许一次', true, () => { void answer('allow', actions.children[1]) }))
    shell.body.appendChild(actions)
  }
  private showNativeQuestion(event: any): void {
    const requestId = str(event.requestId || '')
    if (!requestId || this.nativeInteractionCards.has(requestId)) return
    const questions = Array.isArray(event.questions) ? event.questions : []
    if (!questions.length) return
    const shell = this.nativeCardShell('DSH 需要你的回答')
    if (!shell) return
    this.nativeInteractionCards.set(requestId, shell.card)
    const selections = new Map<string, Set<string>>()
    const customs = new Map<string, any>()
    for (const question of questions) {
      const qid = str(question?.id || '')
      if (!qid) continue
      selections.set(qid, new Set())
      const block = document.createElement('div')
      block.style.cssText = 'margin-bottom:12px'
      const prompt = document.createElement('div')
      prompt.textContent = str(question.question || qid)
      prompt.style.cssText = 'font-weight:600;margin-bottom:6px;white-space:pre-wrap'
      block.appendChild(prompt)
      const optionsRow = document.createElement('div')
      optionsRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px'
      for (const option of Array.isArray(question.options) ? question.options : []) {
        const label = str(option?.label || '')
        if (!label) continue
        const chip = this.nativeCardButton(label, false, () => {
          const set = selections.get(qid) as Set<string>
          if (set.has(label)) { set.delete(label); chip.style.opacity = ''; chip.style.outline = '' } else { set.add(label); chip.style.opacity = '1'; chip.style.outline = '2px solid #3b82f6' }
          if (!set.size) chip.style.outline = ''
        })
        optionsRow.appendChild(chip)
      }
      block.appendChild(optionsRow)
      const custom = document.createElement('input')
      custom.placeholder = '或输入自定义回答'
      custom.style.cssText = 'margin-top:8px;width:100%;box-sizing:border-box;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.25);border-radius:8px;color:#fff;padding:7px 10px;font-size:13px'
      customs.set(qid, custom)
      block.appendChild(custom)
      shell.body.appendChild(block)
    }
    const actions = document.createElement('div')
    actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end'
    const submit = this.nativeCardButton('提交回答', true, () => {
      const answers: any[] = []
      for (const question of questions) {
        const qid = str(question?.id || '')
        const selected = [...(selections.get(qid) ?? [])]
        const customText = str((customs.get(qid) as any)?.value || '').trim()
        if (!selected.length && !customText) { this.showNativeError('请回答所有问题后再提交'); return }
        answers.push({ id: qid, selected, ...(customText ? { custom: customText } : {}) })
      }
      submit.disabled = true
      void this.nativeCallOrFail('questionAnswer', { requestId, answers })
        .then((result) => {
          if (result.ok === false) { submit.disabled = false; this.showNativeError(`回答提交失败：${result.message}`); return }
          this.dismissNativeInteraction(requestId)
        })
        .catch((error: any) => { submit.disabled = false; this.showNativeError(`回答提交失败：${str(error?.message || error)}`) })
    })
    actions.appendChild(submit)
    shell.body.appendChild(actions)
  }
  private pushNativeControlProjection(sessionId: string, snapshotFrame: any): void {
    const projections = snapshotFrame?.projections
    if (!projections || typeof projections !== 'object' || !this.host.controlQueues.size) return
    // Remember the Host's own inbox so a later adapter-side projection for
    // this session republishes it verbatim instead of an empty local one.
    const nativeInbox = (projections.values && typeof projections.values === 'object') ? projections.values.inbox : undefined
    if (nativeInbox && typeof nativeInbox === 'object' && !Array.isArray(nativeInbox)) {
      try { this.host.prompts.nativeInboxBySession.set(String(sessionId), JSON.parse(JSON.stringify(nativeInbox))) } catch { /* keep the previous inbox */ }
    }
    const values = projections.values && typeof projections.values === 'object' ? projections.values : {}
    const changes = Object.entries(values).map(([key, val]) => ({ key, val: val ?? null }))
    if (!changes.length) return
    const frame = { type: 'projection', sessionId: String(sessionId), seq: Number(projections.asOfSeq) || 0, changes }
    for (const queue of this.host.controlQueues) queue.push(frame)
  }
  private applyNativeGoal(state: ThreadState, goal: any): void {
    if (!goal || typeof goal !== 'object') {
      if (state.goalProj !== null) { state.goalProj = null; state.goalRaw = null; state.goalSeenKey = ''; this.host.goals.emitGoalActivation(state) }
      return
    }
    const phase = goal.phase === 'active' || goal.phase === 'paused' || goal.phase === 'complete' ? goal.phase : 'blocked'
    const id = str(goal.id || '') || `native-goal-${state.realId}`
    const objective = str(goal.objective || '')
    const now = Date.now()
    if (id !== state.goalId) {
      state.goalId = id
      state.goalRevision = Number(goal.revision) || 1
      state.goalFirstSeenMs = now
      state.goalRounds = 0
    } else if (typeof goal.revision === 'number') state.goalRevision = goal.revision
    else state.goalRevision++
    state.goalSeenKey = [id, objective, phase].join('|')
    state.goalChangedMs = now
    state.goalRaw = goal
    const goalWire: any = { id, revision: state.goalRevision, objective, phase, maxGoalRounds: 0 }
    if (phase === 'blocked') goalWire.blockedReason = { code: 'blocked', message: '目标受阻' }
    state.goalProj = { goal: goalWire, roundsStarted: state.goalRounds, createdAt: state.goalFirstSeenMs, updatedAt: now }
    this.host.goals.emitGoalActivation(state)
  }
  async nativeRefreshSessions(): Promise<any[]> {
    const listed = await this.nativeCallOrFail('sessions', {})
    if (listed.ok === false) throw new Error(listed.message)
    return this.mergeNativeSessions(Array.isArray(listed.value) ? listed.value : [])
  }
  async nativeSessionInScope(state: ThreadState): Promise<boolean> {
    const row = this.host.threads.get(state.realId)
    if (row) return this.nativeRowIds.has(state.realId) && String(row.harness || '') === 'deepseek'
    // Unknown to the renderer but possibly known to the Host (created in
    // the desktop UI after enter): one list refresh, then fail closed.
    await this.nativeRefreshSessions().catch(() => {})
    return this.nativeRowIds.has(state.realId)
  }
  async call(endpoint: string, args: any, _signal?: AbortSignal): Promise<RpcResult | undefined> {
    const nativeFail = (result: { code: string; message: string }): RpcResult => fail(result.message, result.code)
    switch (endpoint) {
      case 'session/list': {
        const listed = await this.nativeCallOrFail('sessions', {})
        if (listed.ok === false) return nativeFail(listed)
        this.mergeNativeSessions(Array.isArray(listed.value) ? listed.value : [])
        return ok({ items: Array.isArray(listed.value) ? listed.value : [] })
      }
      case 'session/page': {
        const state = this.host.resolve(this.host.addressId(args))
        if (!(await this.nativeSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
        const page = await this.nativeCallOrFail('page', {
          sessionId: state.realId,
          throughSeq: typeof args.throughSeq === 'number' ? args.throughSeq : undefined,
          beforeSeq: typeof args.beforeSeq === 'number' ? args.beforeSeq : undefined,
          maxMessages: typeof args.maxMessages === 'number' ? args.maxMessages : undefined,
        })
        if (page.ok === false) return nativeFail(page)
        return ok({ records: Array.isArray(page.value?.records) ? page.value.records : [], hasMore: page.value?.hasMore === true, cursor: typeof page.value?.cursor === 'number' ? page.value.cursor : -1 })
      }
      case 'session/create': {
        let cwd = args.cwd ? String(args.cwd) : undefined
        if (!cwd && args.workspaceId) {
          const views = await this.host.workspace.workspaces().catch(() => [] as any[])
          cwd = views.find(v => v.workspaceId === String(args.workspaceId))?.path
        }
        if (!cwd) return fail('新建会话需要选择工作区', 'native-dsh/invalid')
        const created = await this.nativeCallOrFail('create', { cwd })
        if (created.ok === false) return nativeFail(created)
        const sessionId = str(created.value?.sessionId || '')
        if (!sessionId) return fail('原生 DSH 未返回新会话编号', 'native-dsh/unavailable')
        const rows = this.mergeNativeSessions([{ sessionId, updatedAt: Date.now(), running: false, blank: true, cwd }])
        this.host.stateFor(sessionId)
        this.host.workspace.pushAccessGrant(sessionId)
        const row = rows[0]
        if (row && this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
        const views = await this.host.workspace.workspaces().catch(() => [] as any[])
        const view = views.find(v => workspacePathKey(v.path) === workspacePathKey(cwd))
        if (view) this.host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: { ...view, sessionIds: [...new Set([...view.sessionIds, sessionId])], updatedAt: new Date().toISOString() } })
        this.host.rememberHarnessSession('deepseek', sessionId)
        return ok({ sessionId })
      }
      case 'session/modelCatalog': {
        const catalog = await this.nativeCallOrFail('models', {})
        if (catalog.ok === false) return nativeFail(catalog)
        return ok(catalog.value)
      }
      case 'session/selectModel': {
        const state = this.host.resolve(this.host.addressId(args))
        const selection = { provider: String(args.provider || ''), model: String(args.model || ''), ...(args.reasoningEffort ? { reasoningEffort: String(args.reasoningEffort) } : {}) }
        const selected = await this.nativeCallOrFail('selectModel', { sessionId: state.realId, ...selection })
        if (selected.ok === false) return nativeFail(selected)
        state.selectedModel = selection
        state.selectedModelPinAt = Date.now()
        this.host.workspace.pushAccessGrant(state.localId)
        this.host.frames.pushControlProjection(state)
        return ok({ selected: selection })
      }
      case 'session/prompt': {
        const state = this.host.resolve(this.host.addressId(args))
        if (!(await this.nativeSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
        const parts = Array.isArray(args.content) ? args.content : []
        const content: any[] = []
        let text = ''
        for (const part of parts) {
          if (part?.type === 'text') { text += (text ? '\n' : '') + str(part.text); content.push({ type: 'text', text: str(part.text) }) }
          else if (typeof part?.receiptId === 'string' && part.receiptId) {
            const receipt = gwReceipts.get(part.receiptId)
            if (!receipt) return fail('附件已失效，请重新添加', 'attachment/missing-receipt')
            if (receipt.kind !== 'image') return fail('原生模式暂不支持文件附件：请在其他助手会话中发送该附件', 'native/attachment-unsupported')
            try {
              const result = await bridge().attachment?.('image', receipt.id)
              const bytes = result?.data instanceof Uint8Array ? result.data : new Uint8Array(result?.data || [])
              if (!bytes.length) return fail('图片附件读取失败，请重新添加', 'attachment/unavailable')
              content.push({
                type: 'image',
                mediaType: normalizeImageMediaType(str(receipt.mediaType || receipt.mime || result?.mime || mediaTypeOfImageId(receipt.id))),
                data: bytesToBase64(bytes),
              })
            } catch { return fail('图片附件读取失败，请重新添加', 'attachment/unavailable') }
          }
          else if (part?.type === 'image' && typeof part.data === 'string' && part.data) {
            content.push({ type: 'image', mediaType: normalizeImageMediaType(str(part.mediaType) || 'image/png'), data: part.data })
          } else if (part?.type === 'image' && part.attachment?.attachmentId) {
            try {
              const result = await bridge().attachment?.('image', str(part.attachment.attachmentId))
              const bytes = result?.data instanceof Uint8Array ? result.data : new Uint8Array(result?.data || [])
              if (!bytes.length) return fail('图片附件读取失败，请重新添加', 'attachment/unavailable')
              content.push({ type: 'image', mediaType: str(result?.mime || mediaTypeOfImageId(str(part.attachment.attachmentId))), data: bytesToBase64(bytes) })
            } catch { return fail('图片附件读取失败，请重新添加', 'attachment/unavailable') }
          } else if (part?.type === 'image' || part?.type === 'file') {
            return fail('原生模式暂不支持文件附件：请在其他助手会话中发送该附件', 'native/attachment-unsupported')
          }
        }
        if (!content.length) return fail('消息内容不能为空', 'native-dsh/invalid')
        const reqId = str(args.requestId || '') || requestId()
        // Native scope keeps the Host's own queue/steer policy and inbox:
        // the mode passes through untouched and no gateway queue data is
        // read or merged here.
        const mode = str(args.mode || '') === 'steer' ? 'steer' : 'queue'
        this.host.pendingByRequest.set(reqId, state.localId)
        this.host.pendingByRequestAt.set(reqId, Date.now())
        try {
          const sent = await this.nativeCallOrFail('prompt', { sessionId: state.realId, text, mode, requestId: reqId, content })
          if (sent.ok === false) return fail(sent.message, sent.code)
          this.host.sidebar.noteDerivedTitle(state, text)
          return ok({ accepted: true })
        } finally {
          this.host.pendingByRequest.delete(reqId)
          this.host.pendingByRequestAt.delete(reqId)
        }
      }
      case 'session/cancel': {
        const sessionId = str(args.sessionId || '') || this.host.addressId(args)
        if (!sessionId) return fail('会话编号缺失', 'native-dsh/invalid')
        const cancelled = await this.nativeCallOrFail('cancel', { sessionId })
        if (cancelled.ok === false) return nativeFail(cancelled)
        return ok({ accepted: true })
      }
      case 'session/search': {
        const query = str(args.query || '').toLowerCase()
        const rows = await this.nativeRefreshSessions().catch(() => null)
        if (!rows) return fail('原生 DSH 会话列表读取失败', 'native-dsh/unavailable')
        const matched = rows.filter((row: any) => !query || `${row.title || ''} ${row.projectPath || ''}`.toLowerCase().includes(query))
        for (const row of matched.slice(0, 20)) {
          if (!this.host.sidebar.announcedSessions.has(String(row.id)) && this.host.scopeVisible(row)) this.host.frames.emitAdded(row)
        }
        return ok({ items: matched.slice(0, 20).map((row: any) => ({ sessionId: String(row.id), snippet: str(row.title || row.projectPath || row.id).slice(0, 240) })), hasMore: matched.length > 20 })
      }
      case 'session/projections': {
        const sessionId = str(args.sessionId || '') || this.host.addressId(args)
        const projected = await this.nativeCallOrFail('projections', { sessionId })
        if (projected.ok === false) return nativeFail(projected)
        return ok({ kind: 'sequenced', asOfSeq: Number(projected.value?.asOfSeq) || 0, values: projected.value?.values ?? {} })
      }
      case 'commands/execute': {
        const sessionId = this.host.addressId(args)
        const line = str(args.line || args.request?.line || '').trim()
        if (line !== '/compact') return fail(`原生模式仅支持 /compact 命令：${line || '(空)'}`, 'native/unsupported-command')
        const executed = await this.nativeCallOrFail('control', { sessionId, kind: 'compact' })
        if (executed.ok === false) return nativeFail(executed)
        return ok(executed.value?.result ?? executed.value ?? { kind: 'success' })
      }
      case 'goals/get': {
        const state = this.host.resolve(this.host.addressId(args))
        const current = await this.nativeCallOrFail('control', { sessionId: state.realId, kind: 'goal' })
        if (current.ok === false) return nativeFail(current)
        this.applyNativeGoal(state, current.value?.goal ?? null)
        return ok(this.host.goals.goalViewOf(state))
      }
      case 'goals/create': {
        const state = this.host.resolve(this.host.addressId(args))
        const objective = str(args.request?.objective || args.objective || '')
        if (!objective) return fail('目标内容不能为空', 'goal/invalid')
        const created = await this.nativeCallOrFail('control', { sessionId: state.realId, kind: 'goal', objective })
        if (created.ok === false) return fail(created.message, 'goal/unavailable')
        this.applyNativeGoal(state, created.value?.goal ?? null)
        this.host.frames.pushControlProjection(state)
        return ok({ ref: { id: state.goalProj?.goal?.id || '', revision: state.goalProj?.goal?.revision || 0 } })
      }
      case 'goals/edit': {
        const state = this.host.resolve(this.host.addressId(args))
        const cas = this.host.goals.goalCas(state, args.ref)
        if (cas) return cas
        const objective = args.request?.objective
        if (typeof objective !== 'string' || !objective.trim()) return fail('目标内容不能为空', 'goal/invalid')
        const edited = await this.nativeCallOrFail('control', { sessionId: state.realId, kind: 'goal', objective: objective.trim() })
        if (edited.ok === false) return fail(edited.message, 'goal/unavailable')
        this.applyNativeGoal(state, edited.value?.goal ?? null)
        this.host.frames.pushControlProjection(state)
        return ok(this.host.goals.goalViewOf(state))
      }
      case 'goals/pause':
      case 'goals/resume':
      case 'goals/complete': {
        const state = this.host.resolve(this.host.addressId(args))
        const cas = this.host.goals.goalCas(state, args.ref)
        if (cas) return cas
        const status = endpoint === 'goals/pause' ? 'paused' : endpoint === 'goals/resume' ? 'active' : 'complete'
        const changed = await this.nativeCallOrFail('control', { sessionId: state.realId, kind: 'goal', status })
        if (changed.ok === false) return fail(changed.message, 'goal/unavailable')
        this.applyNativeGoal(state, changed.value?.goal ?? null)
        this.host.frames.pushControlProjection(state)
        return ok(this.host.goals.goalViewOf(state))
      }
      case 'goals/clear': {
        const state = this.host.resolve(this.host.addressId(args))
        const cas = this.host.goals.goalCas(state, args.ref)
        if (cas) return cas
        const ref = { id: state.goalProj.goal.id, revision: state.goalProj.goal.revision }
        const cleared = await this.nativeCallOrFail('control', { sessionId: state.realId, kind: 'goal', status: 'complete' })
        if (cleared.ok === false) return fail(cleared.message, 'goal/unavailable')
        this.applyNativeGoal(state, null)
        this.host.frames.pushControlProjection(state)
        return ok(ref)
      }
      default:
        return undefined
    }
  }
}
