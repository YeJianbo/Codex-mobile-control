import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, fail, str, workspaceDisplayPath } from './bridge.ts'
import type { RpcResult, HistoryBudget } from './bridge.ts'
import { ThreadState } from './session-state.ts'

export class SessionGoals {
  constructor(private readonly host: GatewayTransport) {}

  setGoalFromRaw(state: ThreadState, raw: any): void {
    if (!raw || typeof raw !== 'object' || (!str(raw.objective) && !str(raw.status))) {
      if (state.goalProj !== null) { state.goalProj = null; state.goalRaw = null; state.goalSeenKey = ''; this.emitGoalActivation(state) }
      return
    }
    const status = str(raw.status || '')
    const objective = str(raw.objective || '')
    // Forks may share a Codex goalId but have different objectives and phases.
    const id = `gw-goal-${state.realId}:${str(raw.goalId || '')}`
    const key = JSON.stringify([id, objective, status, raw.tokenBudget ?? null])
    if (key === state.goalSeenKey && state.goalProj) return
    const now = Date.now()
    if (id !== state.goalId) {
      state.goalId = id
      state.goalRevision = 1
      state.goalFirstSeenMs = typeof raw.createdAtMs === 'number' ? raw.createdAtMs : now
      state.goalRounds = 0
    } else if (key !== state.goalSeenKey) state.goalRevision++
    state.goalSeenKey = key
    state.goalChangedMs = typeof raw.updatedAtMs === 'number' ? raw.updatedAtMs : now
    state.goalRaw = raw
    const phase = status === 'active' ? 'active' : status === 'paused' ? 'paused' : status === 'complete' ? 'complete' : 'blocked'
    const goal: any = { id, revision: state.goalRevision, objective, phase, maxGoalRounds: typeof raw.tokenBudget === 'number' ? raw.tokenBudget : 0 }
    if (phase === 'blocked') goal.blockedReason = { code: status || 'blocked', message: status === 'usage_limited' ? '用量受限' : status === 'budget_limited' ? '预算受限' : (status || 'blocked') }
    state.goalProj = { goal, roundsStarted: state.goalRounds, createdAt: state.goalFirstSeenMs, updatedAt: state.goalChangedMs }
    this.emitGoalActivation(state)
  }
  goalViewOf(state: ThreadState): any {
    const proj = state.goalProj
    if (!proj?.goal) return undefined
    return { ...proj.goal, roundsStarted: state.goalRounds, createdAt: proj.createdAt, updatedAt: proj.updatedAt, activation: proj.goal.phase === 'active' ? 'armed' : 'disarmed' }
  }
  emitGoalActivation(state: ThreadState): void {
    const goal = state.goalProj?.goal
    this.host.frames.emitFrame({ type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: state.localId, ...(goal ? { goal: { id: goal.id, revision: goal.revision, activation: goal.phase === 'active' ? 'armed' : 'disarmed' } } : {}) }] })
  }
  goalCas(state: ThreadState, ref: any): RpcResult<never> | null {
    const goal = state.goalProj?.goal
    if (!goal) return fail('当前会话没有目标', 'goal/no-current')
    if (ref && (str(ref.id) !== goal.id || Number(ref.revision) !== goal.revision)) return fail('目标已变化，请刷新后重试', 'goal/stale-ref')
    return null
  }
  async patchGoal(state: ThreadState, body: any): Promise<any> {
    const data = await bridge().api('PATCH', `/api/threads/${encodeURIComponent(state.realId)}/goal`, body)
    state.goalRead++
    return data?.goal
  }
  isCodexGoal(state: ThreadState): boolean {
    return !this.host.pendingCreates.has(state.localId) && (this.host.threads.get(state.realId)?.harness || this.host.currentHarness) === 'codex'
  }
  async syncCodexGoal(state: ThreadState, invalidate = false): Promise<void> {
    if (!this.isCodexGoal(state)) return
    const id = state.realId
    const pending = state.goalPending
    if (!invalidate && pending?.id === id && pending.read === state.goalRead) return pending.promise
    const read = ++state.goalRead
    const promise = (async () => {
      try {
        const data = await bridge().api('GET', `/api/threads/${encodeURIComponent(id)}/goal`)
        if (read !== state.goalRead || state.realId !== id || data?.threadId !== id) return
        const before = state.goalSeenKey
        this.setGoalFromRaw(state, data.goal)
        if (before !== state.goalSeenKey && state.followQueues.size) this.host.frames.pushControlProjection(state)
      } catch { /* A disconnected gateway is not a cleared goal. */ }
    })()
    state.goalPending = { id, read, promise }
    try { await promise } finally {
      if (state.goalPending?.read === read) state.goalPending = undefined
    }
  }
  async refreshGoal(state: ThreadState): Promise<void> {
    if (this.isCodexGoal(state)) return this.syncCodexGoal(state)
    try {
      await this.host.sidebar.ensureThreadRow(state.realId, true)
      this.setGoalFromRaw(state, this.host.threads.get(state.realId)?.goal ?? null)
    } catch { /* keep the last known goal */ }
  }
  projectionsOf(state: ThreadState): any {
    return {
      asOfSeq: Math.max(0, state.seq),
      values: {
        sessionListMetadata: { blank: state.events.length === 0, lastPromptAt: state.lastUserTime },
        ...(this.host.sidebar.effectiveTitleForState(state) ? { title: this.host.sidebar.effectiveTitleForState(state) } : {}),
        modelSelection: { lastUsed: state.lastUsedModel ?? null, next: state.selectedModel ?? null },
        sessionStats: this.host.models.sessionStatsOf(state),
        goal: state.goalProj ?? null,
        inbox: this.host.prompts.promptInbox(state),
        subagentCatalog: this.host.children.catalogOf(state),
        ...(this.host.children.childIdentityOf(state) ? { subagent: this.host.children.childIdentityOf(state) } : {}),
        ...(state.tokenUsage ? { tokenUsage: this.host.models.tokenUsageValue(state) } : {}),
        ...(state.tokenSnap ? {
          contextPressure: {
            ...(typeof state.tokenSnap.context === 'number' ? { pressureTokens: state.tokenSnap.context } : {}),
            ...(typeof state.tokenSnap.contextWindow === 'number' ? { contextWindow: state.tokenSnap.contextWindow } : {}),
          },
        } : {}),
      },
    }
  }
  snapshotFrame(state: ThreadState, budget: HistoryBudget): any {
    // A session discovered by a delta or a deep link can arrive after
    // remoteAccess/follow's baseline. Use the same actions as the list,
    // keyed by the id the composer actually opened, after its scope check.
    this.host.workspace.pushAccessGrant(state.localId)
    if (state.realId && state.realId !== state.localId) this.host.workspace.pushAccessGrant(state.realId)
    const tail = this.host.history.historyRecords(state, Infinity, budget)
    return {
      type: 'snapshot',
      header: { version: 4, id: state.localId, createdAt: state.createdAt, ...(state.cwd ? { cwd: workspaceDisplayPath(state.cwd) } : {}), isSeeded: false },
      // Empty log: cursor is the journal empty cursor (-1), never the
      // unspent history base — the client asserts page tail == cursor.
      cursor: state.events.length ? state.seq : -1,
      records: tail.records,
      hasMore: tail.hasMore,
      projections: this.projectionsOf(state),
      assistantStream: {
        revision: state.streamRev,
        ...(state.attempt ? {
          activeAttempt: {
            attemptId: state.attempt.attemptId, startedAfterSeq: state.attempt.startedAfterSeq,
            turn: state.attempt.turn, step: state.attempt.step,
            nextIndex: state.attempt.nextIndex, stream: state.attempt.stream,
          },
        } : {}),
      },
    }
  }
}
