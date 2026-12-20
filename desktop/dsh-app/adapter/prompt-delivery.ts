import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, ok, fail, str } from './bridge.ts'
import type { RpcResult } from './bridge.ts'
import { ThreadState } from './session-state.ts'

export class PromptDelivery {

  // Busy-queue holds for the local Codex path (queue mode only): entries
  // wait here until the current turn's turn.completed reaches the adapter,
  // then drain one per turn through the sidecar in submit order. Keyed by
  // local session id; requestIds dedupe retries of one submission.
  localPromptQueues = /* @__PURE__ */ new Map();
  private localPromptDraining = /* @__PURE__ */ new Set();
  private localPromptRetryTimers = /* @__PURE__ */ new Map();
  // Gateway followup-queue mirror (gateway-served threads only): realId ->
  // normalized queued/failed entries last read from
  // GET /api/threads/:id/queue ('sending' entries are filtered out — the
  // gateway is already admitting those into a turn). Single-flight refresh
  // state per realId lives beside it; see refreshGatewayPromptQueue.
  private gatewayPromptQueues = /* @__PURE__ */ new Map<string, Array<{ id: string; text: string; images: any[]; files: any[]; status: string }>>();
  private gatewayPromptQueueFlights = /* @__PURE__ */ new Map<string, Promise<void>>();
  private gatewayPromptQueueDirty = /* @__PURE__ */ new Set<string>();
  // Last inbox projection the native DSH Host itself published, per
  // session (captured in pushNativeControlProjection): native queue data
  // is the Host's own and must never be overwritten by — or mixed with —
  // the local/gateway mirrors below.
  nativeInboxBySession = /* @__PURE__ */ new Map<string, any>();
  // Terminal-outcome cache for local prompts, keyed by channel + stable
  // requestId (bounded FIFO, 500): only confirmed-accepted (ok) and
  // uncertain (fail) outcomes are cached, and a retry returns the
  // ORIGINAL result without resending — an uncertain retry must never
  // be rewritten as accepted. Definite failures are not cached: the
  // host definitely did not accept, so a retry may legitimately resend.
  private localPromptResults = /* @__PURE__ */ new Map();

  constructor(private readonly host: GatewayTransport) {}

  rememberLocalPromptResult(channel, reqId, result) {
    if (!reqId || !channel) return;
    const key = `${channel}\0${reqId}`;
    this.localPromptResults.delete(key);
    this.localPromptResults.set(key, result);
    if (this.localPromptResults.size > 500) this.localPromptResults.delete(this.localPromptResults.keys().next().value);
  }
  localPromptCachedResult(channel, reqId) {
    if (!reqId || !channel) return undefined;
    return this.localPromptResults.get(`${channel}\0${reqId}`);
  }
  sessionRunning(state) {
    return state.running || state.turnOpen || this.host.threads.get(state.realId)?.status === "running";
  }
  // Bounded re-drive for queued local prompts: a head that came back busy
  // (or whose turn.completed trigger never arrived) retries with a capped
  // backoff (1s doubling to 15s) alongside the completion/hydration
  // triggers, so a stale running projection can never strand the queue.
  // One timer per session; cleared when the queue empties.
  scheduleLocalPromptRetry(state) {
    if (this.localPromptRetryTimers.has(state.localId)) return;
    const head = this.localPromptQueues.get(state.localId)?.[0];
    const attempts = typeof head?.busyAttempts === 'number' ? head.busyAttempts : 0;
    const delay = Math.min(1000 * 2 ** Math.min(attempts, 4), 15000);
    const timer = setTimeout(() => {
      this.localPromptRetryTimers.delete(state.localId);
      void this.drainLocalPromptQueue(state);
    }, delay);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as any).unref?.();
    this.localPromptRetryTimers.set(state.localId, timer);
  }
  private localPromptInbox(state: ThreadState) {
    const queue = this.localPromptQueues.get(state.localId) ?? []
    return { 'next-step': [], 'next-turn': queue.map(entry => ({
      id: entry.requestId, role: 'user', source: { kind: 'user', rpcId: entry.requestId },
      content: this.host.frames.userMessageContent(entry.text, entry.images ?? [], entry.files ?? []),
    })) }
  }
  // The inbox projection for one session, from exactly one owner: a held
  // local prompt queue wins, then the native Host's own published inbox,
  // then a sidecar-owned thread's (empty) local inbox; otherwise the
  // gateway followup queue mirrored from GET .../queue. The channels never
  // mix — in particular native DSH queue data is never replaced by, or
  // merged with, gateway followup entries.
  promptInbox(state: ThreadState) {
    if (this.localPromptQueues.get(state.localId)?.length) return this.localPromptInbox(state)
    if (this.host.native.nativeMode && this.host.native.nativeRowIds.has(state.realId)) {
      const native = this.nativeInboxBySession.get(state.realId)
      if (native && typeof native === 'object') {
        return {
          'next-step': Array.isArray(native['next-step']) ? native['next-step'] : [],
          'next-turn': Array.isArray(native['next-turn']) ? native['next-turn'] : [],
        }
      }
      return { 'next-step': [], 'next-turn': [] }
    }
    if (this.host.codex.localCodexOwnsThread(state.realId) || (this.host.agent.localAgentActive() && this.host.agent.localAgentOwnsState(state))) return this.localPromptInbox(state)
    const cached = this.gatewayPromptQueues.get(state.realId) ?? []
    return { 'next-step': [], 'next-turn': cached.map(entry => ({
      id: entry.id, role: 'user', source: { kind: 'user', rpcId: entry.id },
      content: this.host.frames.userMessageContent(entry.text, entry.images ?? [], entry.files ?? []),
    })) }
  }
  private gatewayQueueApplies(state: ThreadState): boolean {
    if (!state?.realId || this.host.pendingCreates.has(state.localId)) return false
    if (this.localPromptQueues.get(state.localId)?.length) return false
    if (this.host.native.nativeMode && this.host.native.nativeRowIds.has(state.realId)) return false
    if (this.host.codex.localCodexOwnsThread(state.realId)) return false
    if (this.host.agent.localAgentActive() && this.host.agent.localAgentOwnsState(state)) return false
    return true
  }
  gatewayQueuePath(state: ThreadState): string {
    return `/api/threads/${encodeURIComponent(state.realId)}/queue`
  }
  // Refresh the gateway queue mirror from the gateway's authoritative
  // followup list and (when it changed) republish the inbox projection.
  // Single-flight per thread with one trailing rerun for triggers that
  // land mid-flight; a failed read keeps the last mirror and the next
  // trigger (turn lifecycle, follow open, projections) retries it. The
  // epoch guard drops a read that resolves after a harness switch.
  refreshGatewayPromptQueue(state: ThreadState, push = true): Promise<void> {
    if (!this.gatewayQueueApplies(state)) return Promise.resolve()
    const key = state.realId
    const flight = this.gatewayPromptQueueFlights.get(key)
    if (flight) { this.gatewayPromptQueueDirty.add(key); return flight }
    const epoch = this.host.harnessEpoch
    const promise = (async () => {
      try {
        for (;;) {
          this.gatewayPromptQueueDirty.delete(key)
          let entries: Array<{ id: string; text: string; images: any[]; files: any[]; status: string }>
          try {
            const data = await bridge().api('GET', this.gatewayQueuePath(state))
            const messages = Array.isArray(data?.messages) ? data.messages : []
            entries = messages.flatMap((message: any) => {
              const id = str(message?.id || '')
              const status = str(message?.status || 'queued')
              if (!id || status === 'sending' || status === 'sent' || status === 'editing') return []
              if (message?.internal === 'subagent-result') return []
              return [{ id, text: str(message?.text || ''), images: Array.isArray(message?.images) ? message.images : [], files: Array.isArray(message?.files) ? message.files : [], status }]
            }).slice(0, 20)
          } catch { return }
          if (epoch !== this.host.harnessEpoch || !this.gatewayQueueApplies(state)) return
          const changed = JSON.stringify(entries) !== JSON.stringify(this.gatewayPromptQueues.get(key) ?? [])
          if (changed) {
            if (entries.length) this.gatewayPromptQueues.set(key, entries)
            else this.gatewayPromptQueues.delete(key)
            if (push) this.host.frames.pushControlProjection(state)
          }
          if (!this.gatewayPromptQueueDirty.has(key)) break
        }
      } finally {
        this.gatewayPromptQueueFlights.delete(key)
        this.gatewayPromptQueueDirty.delete(key)
      }
    })()
    this.gatewayPromptQueueFlights.set(key, promise)
    return promise
  }
  clearLocalPromptRetry(state) {
    const timer = this.localPromptRetryTimers.get(state.localId);
    if (timer !== undefined) { clearTimeout(timer); this.localPromptRetryTimers.delete(state.localId); }
  }
  // A local sidecar disconnected for good: settle held prompts with a
  // definite failure instead of leaving retry timers armed forever.
  failLocalPromptQueues(channel, message, code) {
    if (!channel) return
    for (const [localId, queue] of [...this.localPromptQueues]) {
      const matching = queue.filter(entry => entry.channel === channel)
      if (!matching.length) continue
      const remaining = queue.filter(entry => entry.channel !== channel)
      const state = this.host.states.get(localId)
      if (state) state.pendingEchoes = []
      const failure = fail(message, code)
      for (const entry of matching) entry.settle?.(failure)
      queue.splice(0, queue.length, ...remaining)
      if (remaining.length) {
        if (state) { this.scheduleLocalPromptRetry(state); this.host.frames.pushControlProjection(state) }
      } else {
        this.localPromptQueues.delete(localId)
        this.clearLocalPromptRetry(state ?? { localId })
        if (state) this.host.frames.pushControlProjection(state)
      }
    }
  }
  // Drain queued local prompts in submit order. A successful send starts
  // the next turn, so the following entry waits for that turn's completion
  // (or the bounded retry). Queued prompt calls stay unresolved until the
  // host accepts them here — a queued message never reports as submitted.
  // A definite failure removes the head, settles its held prompt with the
  // failure (the caller restores the draft), and draining CONTINUES with
  // the next entry instead of blocking behind it. An uncertain outcome is
  // removed and never retried (it may already have sent); the remaining
  // queue waits for the retry drive. Busy keeps the head queued and arms
  // the bounded retry.
  private sendQueuedLocalPrompt(state: ThreadState, entry: any, mode: "queue" | "steer") {
    const params = {
      threadId: state.realId, requestId: entry.requestId, text: entry.text, permission: entry.permission, mode,
      ...(entry.model ? { model: entry.model } : {}), ...(entry.effort ? { effort: entry.effort } : {}),
      ...(entry.images?.length ? { images: entry.images } : {}), ...(entry.files?.length ? { files: entry.files } : {}),
    }
    return entry.channel === 'codex' ? this.host.codex.localCallOrFail('send', params) : this.host.agent.localAgentCallOrFail('send', params)
  }
  private async updateLocalPromptQueue(args: any): Promise<RpcResult> {
    const id = str(args.sessionId || '')
    if (!id) return fail('会话编号缺失', 'session/invalid')
    const state = this.host.resolve(id)
    if (!(await this.host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
    const queue = this.localPromptQueues.get(state.localId)
    const index = queue?.findIndex(entry => entry.requestId === args.itemId) ?? -1
    if (!queue || index < 0) return fail('这条消息已离开队列', 'session/queue-item-missing')
    if (this.localPromptDraining.has(state.localId)) return fail('队列正在投递，请稍后重试', 'session/queue-busy')
    const entry = queue[index]
    const ownChannel = entry.channel === 'codex' ? this.host.codex.localCodexActive() : this.host.agent.localAgentActive() && this.host.agent.localAgentHarness === entry.channel
    if (!ownChannel) return fail('session out of scope', 'session/out-of-scope')
    const action = args.action
    if (action?.kind === 'edit') {
      const text = Array.isArray(action.content) && action.content.every(part => part?.type === 'text') ? action.content.map(part => str(part.text)).join('\n') : ''
      if (!text.trim()) return fail('请输入要发送的内容', 'session/queue-invalid')
      entry.text = text
      this.host.frames.pushControlProjection(state)
      return ok({ accepted: true })
    }
    if (action?.kind !== 'remove' && action?.kind !== 'steer') return fail('无效的队列操作', 'session/queue-invalid')
    this.localPromptDraining.add(state.localId)
    try {
      let outcome: RpcResult = ok({ accepted: true })
      let terminal = outcome
      if (action.kind === 'steer') {
        if (!this.sessionRunning(state)) return fail('当前没有正在运行的轮次', 'session/queue-not-running')
        state.pendingEchoes.push({ requestId: entry.requestId, text: entry.text, at: Date.now() })
        const sent = await this.sendQueuedLocalPrompt(state, entry, 'steer')
        if (sent.ok === false) {
          state.pendingEchoes = state.pendingEchoes.filter(echo => echo.requestId !== entry.requestId)
          outcome = fail(sent.message, sent.code)
          terminal = outcome
          if (!sent.code.endsWith('/uncertain')) return outcome
        }
      } else terminal = fail('已从发送队列移除', 'session/queue-removed')
      queue.splice(index, 1)
      this.rememberLocalPromptResult(entry.channel, entry.requestId, terminal)
      entry.settle?.(outcome)
      if (!queue.length) {
        this.localPromptQueues.delete(state.localId)
        this.clearLocalPromptRetry(state)
      } else this.scheduleLocalPromptRetry(state)
      this.host.frames.pushControlProjection(state)
      return outcome
    } finally { this.localPromptDraining.delete(state.localId) }
  }
  // Gateway queue-item actions (edit/remove/steer) against the gateway's
  // own followup entries. The pre-read makes existence/text authoritative
  // (a stale mirror entry that already left fails as missing instead of
  // acting on it); the gateway re-validates every write server-side, so a
  // 'sending' or already-sent entry can never be steered twice. After a
  // successful write the mirror is corrected optimistically and then
  // re-read, so the inbox projection settles on the gateway's truth.
  private async updateGatewayPromptQueue(args: any, state: ThreadState): Promise<RpcResult> {
    const itemId = str(args.itemId || '')
    if (!itemId) return fail('队列项编号缺失', 'session/queue-invalid')
    const itemPath = `${this.gatewayQueuePath(state)}/${encodeURIComponent(itemId)}`
    await this.refreshGatewayPromptQueue(state, false)
    const entry = (this.gatewayPromptQueues.get(state.realId) ?? []).find(item => item.id === itemId)
    if (!entry) return fail('这条消息已离开队列', 'session/queue-item-missing')
    const action = args.action
    if (action?.kind === 'edit') {
      const text = Array.isArray(action.content) && action.content.every(part => part?.type === 'text') ? action.content.map(part => str(part.text)).join('\n') : ''
      if (!text.trim()) return fail('请输入要发送的内容', 'session/queue-invalid')
      try {
        await bridge().api('PATCH', itemPath, { text })
      } catch (error: any) {
        await this.refreshGatewayPromptQueue(state)
        return fail(`队列编辑失败：${str(error?.message || error)}`, 'session/queue-failed')
      }
      entry.text = text
      this.host.frames.pushControlProjection(state)
      await this.refreshGatewayPromptQueue(state)
      return ok({ accepted: true })
    }
    if (action?.kind !== 'remove' && action?.kind !== 'steer') return fail('无效的队列操作', 'session/queue-invalid')
    if (action.kind === 'steer') {
      // Link the inline user.message the gateway publishes for a steered
      // entry to this client when the original echo is already gone
      // (cross-client entry); a failure drops only the echo added here.
      const addedEcho = !state.pendingEchoes.some(echo => echo.requestId === itemId)
      if (addedEcho) state.pendingEchoes.push({ requestId: itemId, text: entry.text, at: Date.now() })
      try {
        await bridge().api('POST', `${itemPath}/steer`, {})
      } catch (error: any) {
        if (addedEcho) state.pendingEchoes = state.pendingEchoes.filter(echo => echo.requestId !== itemId)
        await this.refreshGatewayPromptQueue(state)
        return fail(str(error?.message || error), 'session/queue-failed')
      }
    } else {
      try {
        await bridge().api('DELETE', itemPath)
      } catch (error: any) {
        await this.refreshGatewayPromptQueue(state)
        return fail(`队列消息移除失败：${str(error?.message || error)}`, 'session/queue-failed')
      }
      state.pendingEchoes = state.pendingEchoes.filter(echo => echo.requestId !== itemId)
    }
    const remaining = (this.gatewayPromptQueues.get(state.realId) ?? []).filter(item => item.id !== itemId)
    if (remaining.length) this.gatewayPromptQueues.set(state.realId, remaining)
    else this.gatewayPromptQueues.delete(state.realId)
    this.host.frames.pushControlProjection(state)
    await this.refreshGatewayPromptQueue(state)
    return ok({ accepted: true })
  }
  // session/updateQueue routing: a held local entry keeps the local
  // handler (its drain/steer semantics); native-Host and sidecar-owned
  // threads likewise stay on that fail-closed local path — their queue
  // data is never read from the gateway. Everything else is a gateway
  // followup entry.
  async updatePromptQueue(args: any): Promise<RpcResult> {
    const id = str(args.sessionId || '')
    if (!id) return fail('会话编号缺失', 'session/invalid')
    const state = this.host.resolve(id)
    const itemId = str(args.itemId || '')
    if (this.localPromptQueues.get(state.localId)?.some(entry => entry.requestId === itemId)) return this.updateLocalPromptQueue(args)
    if (this.host.pendingCreates.has(state.localId)) return this.updateLocalPromptQueue(args)
    if (this.host.native.nativeMode && this.host.native.nativeRowIds.has(state.realId)) return this.updateLocalPromptQueue(args)
    if (this.host.codex.localCodexOwnsThread(state.realId) || (this.host.agent.localAgentActive() && this.host.agent.localAgentOwnsState(state))) return this.updateLocalPromptQueue(args)
    if (!(await this.host.assertSessionInScope(state))) return fail('session out of scope', 'session/out-of-scope')
    return this.updateGatewayPromptQueue(args, state)
  }
  async drainLocalPromptQueue(state, force = false) {
    const queue = this.localPromptQueues.get(state.localId);
    if (!queue?.length || this.localPromptDraining.has(state.localId)) return;
    if (state.pendingEchoes.length > 0) { this.scheduleLocalPromptRetry(state); return; }
    // Channel ownership: a queued entry may only be sent through the
    // channel that queued it, and only while that scope is active. After
    // a scope switch the retry drive must never deliver a Codex entry
    // through an AgentHost sidecar (or vice versa) — it waits, armed,
    // for its own scope to come back.
    const channelActive = (entry) => entry.channel === 'codex'
      ? this.host.codex.localCodexActive()
      : entry.channel ? (this.host.agent.localAgentActive() && this.host.agent.localAgentHarness === entry.channel) : (this.host.agent.localAgentActive() || this.host.codex.localCodexActive());
    if (!channelActive(queue[0])) { this.scheduleLocalPromptRetry(state); return; }
    const headAgent = queue[0].channel ? queue[0].channel !== 'codex' : this.host.agent.localAgentActive();
    // The AgentHost sidecar steers a running turn instead of reporting
    // busy, so its running gate stays (with the retry armed). The Codex
    // host is the busy authority — queue-mode send fails busy while a
    // turn runs — so Codex attempts go through regardless of the
    // possibly-stale UI running projection.
    if (headAgent && !force && this.sessionRunning(state)) { this.scheduleLocalPromptRetry(state); return; }
    this.localPromptDraining.add(state.localId);
    try {
      while (queue.length) {
        const entry = queue[0];
        if (!channelActive(entry)) { this.scheduleLocalPromptRetry(state); break; }
        const agent = entry.channel ? entry.channel !== 'codex' : this.host.agent.localAgentActive();
        const uncertainCode = agent ? "agent-local/uncertain" : "codex-local/uncertain";
        const busyCode = agent ? "agent-local/busy" : "codex-local/busy";
        if (agent && !force && this.sessionRunning(state)) { this.scheduleLocalPromptRetry(state); break; }
        state.pendingEchoes.push({ requestId: entry.requestId, text: entry.text, at: Date.now() });
        const sent = await this.sendQueuedLocalPrompt(state, entry, "queue");
        if (queue[0] !== entry) break;
        if (sent.ok === true) {
          queue.shift();
          this.rememberLocalPromptResult(entry.channel || (agent ? (this.host.agent.localAgentHarness || 'agent') : 'codex'), entry.requestId, ok({ accepted: true }));
          entry.settle?.(ok({ accepted: true }));
          this.host.frames.pushControlProjection(state);
          if (!queue.length) { this.localPromptQueues.delete(state.localId); this.clearLocalPromptRetry(state); }
          else this.scheduleLocalPromptRetry(state);
          break;
        }
        state.pendingEchoes = state.pendingEchoes.filter((echo) => echo.requestId !== entry.requestId);
        if (sent.code === busyCode) {
          entry.busyAttempts = (entry.busyAttempts || 0) + 1;
          if (!agent && force && !entry.notifiedBusy) {
            entry.notifiedBusy = true;
            this.host.native.showNativeError('新一轮已开始，排队消息仍未发送。可在队列中选择插话，或等待本轮结束。');
          }
          this.scheduleLocalPromptRetry(state);
          break;
        }
        queue.shift();
        const failure = fail(sent.message, sent.code);
        if (sent.code === uncertainCode) this.rememberLocalPromptResult(entry.channel || (agent ? (this.host.agent.localAgentHarness || 'agent') : 'codex'), entry.requestId, failure);
        entry.settle?.(failure);
        this.host.frames.pushControlProjection(state);
        if (!queue.length) { this.localPromptQueues.delete(state.localId); this.clearLocalPromptRetry(state); break; }
        if (sent.code === uncertainCode) { this.scheduleLocalPromptRetry(state); break; }
        // Definite failure: keep draining — the next entry is not blocked.
      }
    } finally {
      this.localPromptDraining.delete(state.localId);
    }
  }
}
