import type { GatewayTransport } from '../gateway-adapter.ts'
import type { EndpointBackend } from './endpoint-backend.ts'
import { bridge, ok, fail, str, requestId } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { harnessLabel } from './model-names.ts'
import { resolveDirectPromptAttachments } from './attachments.ts'
import { deriveThreadTitle } from './history.ts'
import { LOCAL_AGENT_HARNESSES } from './actions.ts'
import { ThreadState } from './session-state.ts'
import { shouldEnqueuePrompt } from './prompt-queue.ts'

export class AgentBackend implements EndpointBackend {

  // Local AgentHost sidecar state (LOCAL_AGENT_HARNESSES scopes only).
  // localAgentMode tracks the entered harness; events are only forwarded
  // for explicitly subscribed threads (routing slice subscribes), so an
  // entered-but-unrouted sidecar can never duplicate gateway frames.
  localAgentMode = false;
  localAgentHarness = "";
  private localAgentGeneration = 0;
  private localAgentEnterFailure = null;
  // Same episode/token discipline as the Codex channel above, plus the
  // harness the in-flight enter belongs to (hosts are per-harness).
  private localAgentEpisode = 0;
  private localAgentEpisodeSeq = 0;
  private localAgentEnterSeq = 0;
  localAgentEnterToken = 0;
  private localAgentEnterPromise = null;
  localAgentEnterHarness = "";
  private localAgentFrameBound = false;
  localAgentSubscribed = /* @__PURE__ */ new Set();
  localAgentRowIds = /* @__PURE__ */ new Set();
  private localSendLocks = /* @__PURE__ */ new Map<string, Promise<void>>();
  private localAgentApprovalIds = /* @__PURE__ */ new Set<string>();

  constructor(private readonly host: GatewayTransport) {}

  // --- Local AgentHost sidecar (LOCAL_AGENT_HARNESSES) ------------------
  // Lifecycle mirrors the Codex sidecar: entering spawns (in the main
  // process) the Node sidecar attached to the shared AgentHost (scope
  // auto for zcode/opencode, primary otherwise — owned by the sidecar
  // transport, mirroring the gateway outdated rule), leaving
  // unsubscribes and exits it. Call/stream routing lives below; these
  // hooks only own connect/disconnect so the routing slice can subscribe
  // without touching scope switching.
  localAgentBridgeAvailable(): boolean {
    return typeof bridge()?.localAgentEnter === 'function'
  }
  localAgentActive(): boolean {
    return this.localAgentMode && this.host.currentHarness === this.localAgentHarness
  }
  // Desktop-mirror rows the sidecar must never read/write through the
  // AgentHost: claude-desktop-* (read-only mirror in the native app) and
  // AGY desktop sessions (harness 'agy-desktop' / antigravity::desktop/*
  // models; their executor is the Antigravity desktop language service
  // behind the gateway, not the CLI host). ZCode native rows are NOT
  // mirrors here: the sidecar merges them read-side and the host's own
  // writer_occupied guard still rejects concurrent desktop turns.
  localAgentMirrorRow(row: any): boolean {
    const id = str(row?.id || '')
    if (id.startsWith('claude-desktop-')) return true
    return str(row?.harness || '') === 'agy-desktop' || str(row?.model || '').startsWith('antigravity::desktop/')
  }
  // Provider-aware ownership, decided from the cached row BEFORE any
  // write is attempted: only an ordinary (non-subagent), non-mirror row
  // of the entered harness belongs to the sidecar. Subagent/delegation
  // rows (incl. cross-harness children on independent hosts), desktop
  // mirrors and other-harness rows keep the existing gateway routing —
  // the sidecar is never asked first and then retried via the gateway.
  localAgentOwnsRow(row: any, harness: string): boolean {
    if (!row || row.subagent) return false
    if (!harness || String(row.harness || '') !== harness) return false
    return !this.localAgentMirrorRow(row)
  }
  localAgentOwnsState(state: ThreadState, harness = this.localAgentHarness || this.host.currentHarness): boolean {
    const pending = this.host.pendingCreates.get(state.localId)
    if (pending) return pending.harness ? pending.harness === harness : false
    return this.localAgentOwnsRow(this.host.threads.get(state.realId), harness)
  }
  localAgentEpisodeAlive(episode: number | undefined, harness: string): boolean {
    return episode !== undefined && this.localAgentMode && this.localAgentHarness === harness && this.localAgentEpisode === episode
  }
  async ensureLocalAgentMode(harness: string): Promise<{ ok: true; episode: number } | { ok: false; code: string; message: string; episode?: number }> {
    if (this.localAgentMode && this.localAgentHarness === harness) return { ok: true, episode: this.localAgentEpisode }
    if (this.localAgentMode) await this.exitLocalAgentMode()
    // Join an in-flight handshake for this harness; one for another
    // harness is superseded here and torn down first (its result will
    // be discarded by token, never adopted over this scope).
    if (this.localAgentEnterPromise && this.localAgentEnterToken) {
      if (this.localAgentEnterHarness === harness) return this.localAgentEnterPromise
      await this.exitLocalAgentMode()
    }
    if (!LOCAL_AGENT_HARNESSES.has(harness) || !this.localAgentBridgeAvailable()) {
      return { ok: false, code: 'agent-local/unavailable', message: '本机助手入口不可用：请在 Codex Control 桌面壳中打开' }
    }
    if (this.localAgentEnterFailure?.harness === harness && Date.now() - this.localAgentEnterFailure.at < 5000) {
      return { ok: false, code: this.localAgentEnterFailure.code, message: this.localAgentEnterFailure.message }
    }
    const token = ++this.localAgentEnterSeq
    this.localAgentEnterToken = token
    this.localAgentEnterHarness = harness
    const promise = this.doEnsureLocalAgentMode(token, harness).finally(() => {
      if (this.localAgentEnterToken === token) this.localAgentEnterToken = 0
      if (this.localAgentEnterPromise === promise) this.localAgentEnterPromise = null
    })
    this.localAgentEnterPromise = promise
    return promise
  }
  private async doEnsureLocalAgentMode(token: number, harness: string): Promise<{ ok: true; episode: number } | { ok: false; code: string; message: string; episode?: number }> {
    let envelope: any
    try {
      envelope = await bridge().localAgentEnter!(harness)
    } catch (error: any) {
      envelope = { ok: false, code: 'agent-local/unavailable', message: str(error?.message || error) }
    }
    // Superseded while in flight (scope switch / exit): adopt nothing,
    // cache no failure for this harness, show no toast.
    if (token !== this.localAgentEnterSeq) {
      return { ok: false, code: 'agent-local/stale', message: '本机助手连接已作废' }
    }
    if (!envelope?.ok) {
      const failure = { at: Date.now(), harness, code: str(envelope?.code || 'agent-local/unavailable'), message: str(envelope?.message || '本机助手连接失败') }
      this.localAgentEnterFailure = failure
      if (failure.code !== 'agent-local/not-installed') this.host.native.showNativeError(failure.message)
      return { ok: false, code: failure.code, message: failure.message }
    }
    this.localAgentEnterFailure = null
    const episode = ++this.localAgentEpisodeSeq
    this.localAgentEpisode = episode
    this.localAgentMode = true
    this.localAgentHarness = harness
    this.localAgentGeneration = Number(envelope.value?.generation) || 0
    if (!this.localAgentFrameBound && typeof (bridge() as any).onLocalAgentEvent === 'function') {
      this.localAgentFrameBound = true
      ;(bridge() as any).onLocalAgentEvent((payload: any) => this.onLocalAgentEvent(payload))
    }
    return { ok: true, episode }
  }
  // Episode/harness-conditional teardown mirrors exitLocalCodexMode:
  // only the named adoption may be closed, and the host exit (which
  // already unsubscribes locally) is issued immediately — no adapter
  // unsubscribe wait for a re-enter to be caught in.
  async exitLocalAgentMode(episode?: number, harness?: string): Promise<void> {
    if (episode !== undefined && !this.localAgentEpisodeAlive(episode, harness || '')) return
    const hadMode = this.localAgentMode
    const hadEnter = this.localAgentEnterToken !== 0
    if (!hadMode && !hadEnter) return
    const exitHarness = hadMode ? this.localAgentHarness : this.localAgentEnterHarness
    this.localAgentEnterSeq += 1
    this.localAgentEnterToken = 0
    this.localAgentEnterPromise = null
    this.localAgentEnterHarness = ''
    this.localAgentEnterFailure = null
    if (hadMode) {
      this.localAgentMode = false
      this.localAgentHarness = ''
      this.localAgentGeneration += 1
      this.localAgentEpisode = 0
      this.localAgentSubscribed.clear()
      this.dismissAllLocalAgentApprovals()
    }
    try { await bridge().localAgentExit?.(exitHarness) } catch { /* main process already dropped the sidecar */ }
  }
  private onLocalAgentEvent(payload: any): void {
    if (!payload || typeof payload !== 'object') return
    if (payload.type === 'exit') {
      if (!this.localAgentMode || (payload.harness && payload.harness !== this.localAgentHarness) || (payload.generation !== undefined && Number(payload.generation) !== this.localAgentGeneration)) return
      const message = str(payload.message || '本机助手边车已退出')
      const harness = this.localAgentHarness
      const disconnected = new Set<string>(this.localAgentSubscribed)
      for (const id of this.localAgentRowIds) if (this.host.threads.get(id)?.harness === harness) disconnected.add(id)
      for (const [localId, pending] of this.host.pendingCreates) if (pending.harness === harness) disconnected.add(localId)
      this.localAgentMode = false
      this.localAgentHarness = ''
      this.localAgentGeneration += 1
      this.localAgentEpisode = 0
      this.localAgentEnterFailure = null
      this.localAgentSubscribed.clear()
      this.dismissAllLocalAgentApprovals()
      this.host.sidebar.settleLocalDisconnect(disconnected, `本机助手已断开：${message}`, 'agent-local/unavailable')
      this.host.prompts.failLocalPromptQueues(harness, `本机助手已断开：${message}`, 'agent-local/unavailable')
      void this.host.sidebar.deltaRefresh()
      this.host.native.showNativeError(`本机助手已断开：${message}。消息没有被转发到网关，请切换助手后重新进入`)
      return
    }
    if (payload.type !== 'event' || !this.localAgentMode || Number(payload.generation) !== this.localAgentGeneration) return
    const event = payload.event
    if (!event?.type || !this.localAgentSubscribed.has(str(event.threadId))) return
    if (event.type === 'approval.requested') this.showLocalAgentApproval(event)
    else if (event.type === 'approval.resolved') this.dismissLocalAgentApproval(str(event.approvalId))
    void this.host.onGatewayEvent(event, 'local').catch(() => undefined)
  }
  async localAgentCallOrFail(method: string, params: any): Promise<{ ok: true; value: any } | { ok: false; code: string; message: string }> {
    let envelope: any
    try {
      envelope = await bridge().localAgentCall!(this.localAgentHarness || this.host.currentHarness || '', method, params)
    } catch (error: any) {
      return { ok: false, code: 'agent-local/unavailable', message: str(error?.message || error) }
    }
    if (!envelope?.ok) {
      return { ok: false, code: str(envelope?.code || 'agent-local/unavailable'), message: str(envelope?.message || '本机助手调用失败') }
    }
    return { ok: true, value: envelope.value }
  }
  async localAgentCall(method: string, params: any): Promise<any> {
    const result = await this.localAgentCallOrFail(method, params)
    if (result.ok === false) throw Object.assign(new Error(result.message), { code: result.code })
    return result.value
  }
  mergeLocalAgentRows(rows: any[], authoritativeAt?: number): any[] {
    const harness = this.localAgentHarness || this.host.currentHarness || ''
    const merged: any[] = []
    let taskByChild: Map<string, string> | null = null
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = str(row?.id || '')
      if (!id) continue
      this.localAgentRowIds.add(id)
      // Sidecar rows carry no parent linkage (native session headers have
      // none): enrich from the prior gateway row for the same id, else
      // from the learned task/child parent bindings, so a cross-harness
      // child merged here is classified subagent instead of leaking into
      // this harness's ordinary list (and never overwrites linkage away).
      let subagent = row?.subagent
      if (!subagent) {
        const prior = this.host.threads.get(id)
        let parentId = prior?.subagent?.parentThreadId ? String(prior.subagent.parentThreadId) : ''
        if (!parentId) parentId = this.host.children.subagentChildParents.get(id) || ''
        if (!parentId) {
          taskByChild ??= new Map([...this.host.subagentTaskChildren].map(([taskId, childId]) => [childId, taskId]))
          const boundTask = taskByChild.get(id)
          if (boundTask) parentId = this.host.children.subagentTaskParents.get(boundTask) || ''
        }
        if (parentId) subagent = { ...(prior?.subagent || {}), parentThreadId: parentId }
        else if (prior?.subagent) subagent = prior.subagent
      }
      const mapped: any = { ...row, harness, ...(subagent ? { subagent } : {}) }
      if (authoritativeAt !== undefined && mapped.goal?.status !== 'active' && mapped.status !== 'running' && mapped.localSettledAtMs === undefined) {
        mapped.localSettledAtMs = authoritativeAt
      }
      this.host.sidebar.setThreadRow(mapped)
      merged.push(this.host.threads.get(id) || mapped)
    }
    return merged
  }
  async localAgentSubscribe(state: ThreadState): Promise<void> {
    await this.localAgentCall('subscribe', { threadId: state.realId })
    this.localAgentSubscribed.add(state.realId)
  }
  async localAgentUnsubscribe(threadId: string): Promise<void> {
    if (!this.localAgentSubscribed.delete(threadId)) return
    await this.localAgentCallOrFail('unsubscribe', { threadId })
  }
  // Local approval/question cards: the sidecar forwards the shared
  // AgentHost's approval.requested events, and in direct mode the answer
  // goes back through the same sidecar (`respond`) — never the gateway.
  // Nothing is answered automatically; every outcome needs a click, and
  // an approval.resolved frame (from any client) dismisses the card.
  private dismissLocalAgentApproval(approvalId: string): void {
    if (!approvalId) return
    this.localAgentApprovalIds.delete(approvalId)
    this.host.native.dismissNativeInteraction(approvalId)
  }
  private dismissAllLocalAgentApprovals(): void {
    for (const id of [...this.localAgentApprovalIds]) this.host.native.dismissNativeInteraction(id)
    this.localAgentApprovalIds.clear()
  }
  private showLocalAgentApproval(event: any): void {
    const approvalId = str(event.approvalId || '')
    if (!approvalId || this.host.native.nativeInteractionCards.has(approvalId)) return
    const threadId = str(event.threadId || '')
    if (str(event.approvalType || '') === 'question') {
      this.showLocalAgentQuestion(event, approvalId, threadId)
      return
    }
    const shell = this.host.native.nativeCardShell(str(event.title || '本机助手请求你的确认'))
    if (!shell) return
    this.host.native.nativeInteractionCards.set(approvalId, shell.card)
    this.localAgentApprovalIds.add(approvalId)
    const detailRaw = str(event.detail || '')
    let detailText = detailRaw
    try { const parsed = detailRaw ? JSON.parse(detailRaw) : null; if (parsed && typeof parsed === 'object') detailText = JSON.stringify(parsed, null, 2) } catch { /* plain-text detail stays as-is */ }
    if (detailText) {
      const detail = document.createElement('div')
      detail.textContent = detailText.slice(0, 4000)
      detail.style.cssText = 'opacity:.85;margin-bottom:10px;white-space:pre-wrap;word-break:break-word'
      shell.body.appendChild(detail)
    }
    const actions = document.createElement('div')
    actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end'
    const answer = async (decision: 'accept' | 'decline', clicked: any) => {
      clicked.disabled = true
      const result = await this.localAgentCallOrFail('respond', { approvalId, threadId, decision })
      if (result.ok === false) {
        clicked.disabled = false
        this.host.native.showNativeError(`审批提交失败：${result.message}`)
        return
      }
      this.dismissLocalAgentApproval(approvalId)
    }
    actions.appendChild(this.host.native.nativeCardButton('拒绝', false, () => { void answer('decline', actions.children[0]) }))
    actions.appendChild(this.host.native.nativeCardButton('允许一次', true, () => { void answer('accept', actions.children[1]) }))
    shell.body.appendChild(actions)
  }
  private showLocalAgentQuestion(event: any, approvalId: string, threadId: string): void {
    let questions: any[] = []
    try { const parsed = JSON.parse(str(event.detail || '')); if (Array.isArray(parsed?.questions)) questions = parsed.questions } catch { /* unparseable detail: decline-only card below */ }
    const shell = this.host.native.nativeCardShell(str(event.title || '本机助手需要你的回答'))
    if (!shell) return
    this.host.native.nativeInteractionCards.set(approvalId, shell.card)
    this.localAgentApprovalIds.add(approvalId)
    if (!questions.length) {
      const detailText = str(event.detail || '')
      if (detailText) {
        const detail = document.createElement('div')
        detail.textContent = detailText.slice(0, 4000)
        detail.style.cssText = 'opacity:.85;margin-bottom:10px;white-space:pre-wrap;word-break:break-word'
        shell.body.appendChild(detail)
      }
      const actions = document.createElement('div')
      actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end'
      const declineButton = this.host.native.nativeCardButton('拒绝', false, async () => {
        declineButton.disabled = true
        const result = await this.localAgentCallOrFail('respond', { approvalId, threadId, decision: 'decline' })
        if (result.ok === false) { declineButton.disabled = false; this.host.native.showNativeError(`审批提交失败：${result.message}`); return }
        this.dismissLocalAgentApproval(approvalId)
      })
      actions.appendChild(declineButton)
      shell.body.appendChild(actions)
      return
    }
    const selections = new Map<string, string>()
    const customs = new Map<string, any>()
    for (const question of questions) {
      const qid = str(question?.id || '')
      if (!qid) continue
      const block = document.createElement('div')
      block.style.cssText = 'margin-bottom:12px'
      const prompt = document.createElement('div')
      prompt.textContent = str(question.question || qid)
      prompt.style.cssText = 'font-weight:600;margin-bottom:6px;white-space:pre-wrap'
      block.appendChild(prompt)
      const optionsRow = document.createElement('div')
      optionsRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px'
      for (const option of Array.isArray(question.options) ? question.options : []) {
        const label = str(typeof option === 'string' ? option : (option?.label ?? option?.value ?? ''))
        if (!label) continue
        let chip: any
        chip = this.host.native.nativeCardButton(label, false, () => {
          selections.set(qid, label)
          for (const sibling of optionsRow.children) (sibling as any).style.opacity = sibling === chip ? '1' : ''
          for (const sibling of optionsRow.children) (sibling as any).style.outline = sibling === chip ? '2px solid #3b82f6' : ''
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
    const submit = this.host.native.nativeCardButton('提交回答', true, () => {
      const answers: Record<string, { answers: string[] }> = {}
      for (const question of questions) {
        const qid = str(question?.id || '')
        if (!qid) continue
        const customText = str((customs.get(qid) as any)?.value || '').trim()
        const answer = customText || selections.get(qid) || ''
        if (!answer) { this.host.native.showNativeError('请回答所有问题后再提交'); return }
        answers[qid] = { answers: [answer] }
      }
      submit.disabled = true
      void this.localAgentCallOrFail('respond', { approvalId, threadId, answers })
        .then((result) => {
          if (result.ok === false) { submit.disabled = false; this.host.native.showNativeError(`回答提交失败：${result.message}`); return }
          this.dismissLocalAgentApproval(approvalId)
        })
        .catch((error: any) => { submit.disabled = false; this.host.native.showNativeError(`回答提交失败：${str(error?.message || error)}`) })
    })
    actions.appendChild(submit)
    shell.body.appendChild(actions)
  }
  async call(endpoint: string, args: any): Promise<RpcResult | undefined> {
    const localFail = (result: { code: string; message: string }): RpcResult => fail(result.message, result.code)
    const harness = this.localAgentHarness || this.host.currentHarness || ''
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
        const cachedPrompt = this.host.prompts.localPromptCachedResult(harness, reqId)
        if (cachedPrompt) return cachedPrompt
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
        if (!text.trim() && !images.length && !files.length) return fail('消息内容不能为空', 'agent-local/invalid')
        // Register the echo before the model lookup await below: the
        // sidecar can emit this message's user.message before the send
        // call resolves, and convert() links it by this requestId.
        state.pendingEchoes.push({ requestId: reqId, text, at: Date.now() })
        const dropEcho = () => { state.pendingEchoes = state.pendingEchoes.filter(echo => echo.requestId !== reqId) }
        const permission = (window as any).localStorage?.getItem('cmc.dsh.permission') || 'auto'
        const pending = this.host.pendingCreates.has(state.localId)
        const threadHarness = this.host.threads.get(state.realId)?.harness ? String(this.host.threads.get(state.realId).harness) : undefined
        const sessionHarness = pending ? harness : threadHarness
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
          if (!modelField) { dropEcho(); return fail('no available model for new session', 'agent-local/no-model') }
        }
        if (modelField) state.lastUsedModel = { provider: selection?.provider || sessionHarness || harness, model: modelField, ...(effortField ? { reasoningEffort: effortField } : {}) }
        // Primary submissions never steer, whatever the client asked for
        // (DSH busy-Enter may send mode 'steer', and the adapter's running
        // projection can lag the host): the sidecar's queue-only contract
        // answers busy while a turn runs, and the fallback below enqueues
        // the held prompt. Steering is reserved for the explicit
        // queue-item action in session/updateQueue.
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
          localQueue.push({ requestId: reqId, channel: harness, text, ...(modelField ? { model: modelField } : {}), ...(effortField ? { effort: effortField } : {}), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), permission, busyAttempts: 0, settle, promise })
          this.host.prompts.localPromptQueues.set(state.localId, localQueue)
          this.host.frames.pushControlProjection(state)
          this.host.prompts.scheduleLocalPromptRetry(state)
          return promise
        }
        // The AgentHost sidecar steers instead of reporting busy, so the
        // running gate stays here; with an existing queue, submit order wins.
        // Busy primary submissions always queue (any requested mode) —
        // steering into the active turn is reserved for the explicit
        // queue-item steer action, mirroring Android/Web primary send.
        if (shouldEnqueuePrompt({ running: this.host.prompts.sessionRunning(state), queued: !!this.host.prompts.localPromptQueues.get(state.localId)?.length, pendingCreate: pending })) return enqueueHeld()
        if (pending) {
          const cwd = this.host.pendingCreates.get(state.localId)?.cwd || await this.host.models.firstProjectPath()
          if (!(await this.host.assertSessionInScope(state))) { dropEcho(); return fail('session out of scope', 'session/out-of-scope') }
          const created = await this.localAgentCallOrFail('create', {
            cwd,
            ...(modelField ? { model: modelField } : {}),
            ...(effortField ? { effort: effortField } : {}),
            permission, initialText: text, requestId: reqId,
            ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
          })
          if (created.ok === false) { dropEcho(); const failure = localFail(created); if (created.code === 'agent-local/uncertain') this.host.prompts.rememberLocalPromptResult(harness, reqId, failure); return failure }
          const threadId = str(created.value?.threadId || '')
          if (!threadId) { dropEcho(); return fail('本机助手未返回会话编号', 'agent-local/unavailable') }
          const pendingWorkspaceId = this.host.pendingWorkspaceOf.get(state.localId)
          this.host.adoptOrphanState(state, threadId)
          state.realId = threadId
          this.host.byRealId.set(threadId, state)
          this.host.pendingCreates.delete(state.localId)
          this.host.pendingWorkspaceOf.delete(state.localId)
          if (pendingWorkspaceId) this.host.pendingMembers.get(pendingWorkspaceId)?.delete(state.localId)
          this.host.sidebar.noteDerivedTitle(state, text)
          const fallback = { id: threadId, title: deriveThreadTitle(text) || '新对话', projectPath: cwd, status: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
          const rows = this.mergeLocalAgentRows([created.value?.thread || fallback])
          this.host.workspace.pushAccessGrant(threadId)
          this.host.rememberHarnessSession(harness, threadId)
          const row = rows[0]
          if (row && this.host.scopeVisible(row) && !this.host.sidebar.announcedSessions.has(threadId)) this.host.frames.emitAdded(row)
          if (pendingWorkspaceId) void (async () => {
            const views = await this.host.workspace.workspaces().catch(() => [] as any[])
            const view = views.find(v => v.workspaceId === pendingWorkspaceId)
            if (view) this.host.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: { ...view, sessionIds: [...new Set(view.sessionIds.filter((id: string) => id !== state.localId))] } })
          })()
          this.host.prompts.rememberLocalPromptResult(harness, reqId, ok({ accepted: true }))
          state.running = true
          return ok({ accepted: true })
        }
        const sent = await this.localAgentCallOrFail('send', {
          threadId: state.realId, text, mode,
          ...(modelField ? { model: modelField } : {}),
          ...(effortField ? { effort: effortField } : {}),
          ...(images.length ? { images } : {}), ...(files.length ? { files } : {}),
          permission, requestId: reqId,
        })
        if (sent.ok === false) {
          if (mode === 'queue' && sent.code === 'agent-local/busy') return enqueueHeld()
          dropEcho(); const failure = localFail(sent); if (sent.code === 'agent-local/uncertain') this.host.prompts.rememberLocalPromptResult(harness, reqId, failure); return failure
        }
        this.host.sidebar.noteDerivedTitle(state, text)
        if (sent.value?.delivery !== 'queue') state.running = true
        this.host.prompts.rememberLocalPromptResult(harness, reqId, ok({ accepted: true }))
        return ok({ accepted: true })
        } finally {
          releaseLock()
          if (this.localSendLocks.get(lockKey) === myLock) this.localSendLocks.delete(lockKey)
        }
      }
      case 'session/cancel': {
        const sessionId = str(args.sessionId || '') || this.host.addressId(args)
        if (!sessionId) return fail('会话编号缺失', 'agent-local/invalid')
        const state = this.host.resolve(sessionId)
        const cancelled = await this.localAgentCallOrFail('cancel', { threadId: state.realId })
        if (cancelled.ok === false) return localFail(cancelled)
        return ok({ accepted: true })
      }
      default:
        return undefined
    }
  }
  localAgentDeltaRefresh(): Promise<void> {
    if (this.host.localDeltaPromise) return this.host.localDeltaPromise
    this.host.localDeltaPromise = (async () => {
      try {
        const epoch = this.host.harnessEpoch
        const listedAt = Date.now()
        const data = await this.localAgentCall('list', { limit: this.host.sidebar.threadsLimit })
        if (epoch !== this.host.harnessEpoch || !this.localAgentActive()) return
        const rows = this.mergeLocalAgentRows(Array.isArray(data?.threads) ? data.threads : [], listedAt)
        this.host.sidebar.threadsHasMore = data?.hasMore === true
        this.host.workspace.syncPinnedSessions()
        const pinnedRows = await this.host.workspace.ensureScopePinnedRows(epoch).catch(() => [] as any[])
        if (epoch !== this.host.harnessEpoch || !this.localAgentActive()) return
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
  async localAgentModelCatalogData(): Promise<any> {
    const harness = this.localAgentHarness || this.host.currentHarness || ''
    const local = await this.localAgentCallOrFail('models', {})
    const localEntries = (local.ok && Array.isArray(local.value?.models) ? local.value.models : [])
      .map((entry: any) => ({ ...entry, harness, available: true }))
    let gatewayModels: any[] = []
    let gatewayAgents: any[] = []
    let gatewayBackends: any[] = []
    let gatewayPending: any = false
    try {
      const data = await bridge().api('GET', '/api/models?agents=all&partial=1')
      gatewayModels = (Array.isArray(data?.models) ? data.models : []).filter((entry: any) => entry?.harness !== harness)
      gatewayAgents = Array.isArray(data?.agents) ? data.agents : []
      gatewayBackends = Array.isArray(data?.backends) ? data.backends : []
      gatewayPending = data?.pending ?? false
    } catch {
      // Gateway unreachable at read time: serve the local group now, but
      // count the read as pending so the partial catalog is not cached
      // as complete (see localModelCatalogData).
      gatewayPending = true
    }
    if (local.ok === false && !gatewayModels.length) throw new Error(local.message)
    if (!gatewayAgents.some((a: any) => String(a?.agent || a?.id || '') === harness)) {
      gatewayAgents = [...gatewayAgents, { agent: harness, id: harness, name: harnessLabel(harness) }]
    }
    return { models: [...gatewayModels, ...localEntries], agents: gatewayAgents, backends: gatewayBackends, pending: gatewayPending }
  }
}
