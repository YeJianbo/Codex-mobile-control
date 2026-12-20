import type { GatewayTransport } from '../gateway-adapter.ts'
import { cacheAccountingForHarness, globalRangeForDays, globalUsageFromStatistics, type ProviderTokenCounts } from '../runtime-metrics-data.ts'
import { bridge, str, workspacePathKey } from './bridge.ts'
import { HARNESS_LABELS, harnessLabel, modelDisplayNameFor } from './model-names.ts'
import { ThreadState } from './session-state.ts'

export class ModelCatalog {

  private globalUsage;
  private globalAttemptAt = 0;
  private globalPromise;
  catalogCache: { at: number; harnessItems?: any[]; groups: any[]; failures: any[]; defaultSelection: any; byKey: Map<string, any> } | undefined
  private catalogPromise: Promise<any> | undefined
  catalogRetryTimer: ReturnType<typeof setTimeout> | undefined
  catalogRetryAttempt = 0

  constructor(private readonly host: GatewayTransport) {}

  // The gateway partial directory reports still-loading backends as a
  // pending harness-id list (older shapes used a boolean). A read whose
  // pending harnesses already have available models/backends is complete
  // for switcher purposes (background refresh may still be running);
  // only a pending harness with neither is treated as still loading:
  // such reads are served as-is but never stamped into the 60s cache,
  // and a bounded retry republishes the harness catalog once loading
  // finishes, so a cold start fills the switcher in by itself.
  private scheduleCatalogRetry(): void {
    if (this.catalogRetryTimer) return
    // Bounded episode: once exhausted, only a complete fetch (which
    // resets the counter below) or a gateway (re)connect (which resets
    // it in the socket handler) may start a new one. Resetting here on
    // every exhaust would turn a long offline stretch into an endless
    // short-period poll.
    if (this.catalogRetryAttempt >= 10) return
    const delay = Math.min(1000 * 2 ** this.catalogRetryAttempt, 8000)
    this.catalogRetryAttempt += 1
    this.catalogRetryTimer = setTimeout(() => {
      this.catalogRetryTimer = undefined
      this.catalogCache = undefined
      void this.host.publishHarnessCatalog()
    }, delay)
    if (typeof (this.catalogRetryTimer as any)?.unref === 'function') (this.catalogRetryTimer as any).unref()
  }
  async modelCatalogData(): Promise<any> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < 60000) return this.catalogCache
    // Single-flight: concurrent opens (model catalog + harness publish) share
    // one partial-catalog fetch instead of duplicating a ~1s gateway read.
    if (this.catalogPromise) return this.catalogPromise
    this.catalogPromise = this.fetchModelCatalog().finally(() => { this.catalogPromise = undefined })
    return this.catalogPromise
  }
  private async fetchModelCatalog(): Promise<any> {
    let data: any
    try {
      data = this.host.codex.localCodexActive()
        ? await this.host.codex.localModelCatalogData()
        : this.host.agent.localAgentActive()
          ? await this.host.agent.localAgentModelCatalogData()
          : await bridge().api('GET', '/api/models?agents=all&partial=1')
    } catch (error) {
      // Gateway-direct read rejected (startup degradation): schedule the
      // same bounded recovery retry before surfacing the failure, so a
      // later publish happens by itself once the gateway is back.
      this.scheduleCatalogRetry()
      throw error
    }
    const entries = (Array.isArray(data?.models) ? data.models : [])
    const groups = new Map<string, any>()
    const failures = new Map<string, any>()
    const byKey = new Map<string, any>()
    for (const entry of entries) {
      if (!entry?.model) continue
      const provider = String(entry.harness || 'unknown')
      if (entry.available === false) {
        if (!groups.has(provider)) failures.set(provider, { id: provider, name: provider, message: 'no available models' })
        continue
      }
      let group = groups.get(provider)
      if (!group) { group = { id: provider, name: provider, models: [] }; groups.set(provider, group); failures.delete(provider) }
      const efforts = (Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [])
        .map((level: any) => ({ id: String(level?.reasoningEffort ?? level), name: String(level?.reasoningEffort ?? level) }))
        .filter((level: any) => level.id)
      const modelEntry: any = {
        id: String(entry.model),
        name: modelDisplayNameFor(entry, provider),
        ...(efforts.length ? { reasoning: { efforts, ...(entry.defaultReasoningEffort ? { defaultEffort: String(entry.defaultReasoningEffort) } : {}) } } : {}),
      }
      group.models.push(modelEntry)
      byKey.set(`${provider}\u0000${entry.model}`, { provider, model: String(entry.model), reasoningEffort: entry.defaultReasoningEffort ? String(entry.defaultReasoningEffort) : undefined })
    }
    const agentLabels = new Map<string, string>()
    if (Array.isArray(data?.agents)) for (const a of data.agents) {
      const aid = String(a?.agent || a?.id || '')
      if (aid && typeof a?.name === 'string' && a.name) agentLabels.set(aid, a.name)
    }
    // Backend availability is the gateway's harness enumeration: a
    // backend that is installed (or already available) earns a switcher
    // item even before its first models land, instead of vanishing from
    // the dropdown until some later read happens to include it.
    const backendShown = new Set<string>()
    const backendAvailable = new Set<string>()
    if (Array.isArray(data?.backends)) for (const b of data.backends) {
      const aid = String(b?.agent || b?.id || '')
      if (!aid) continue
      if (typeof b?.name === 'string' && b.name && !agentLabels.has(aid)) agentLabels.set(aid, b.name)
      if (b.available === true) backendAvailable.add(aid)
      if (b.available === true || b.installed === true) backendShown.add(aid)
    }
    const harnessIds = [...new Set([...Object.keys(HARNESS_LABELS), ...groups.keys(), ...failures.keys(), ...agentLabels.keys(), ...backendShown])]
    const harnessItems = harnessIds.filter(id => groups.has(id) || failures.has(id) || agentLabels.has(id) || backendShown.has(id)).map(id => ({ id, label: agentLabels.get(id) || harnessLabel(id), available: groups.has(id) || backendAvailable.has(id) }))
    const firstGroup = [...groups.values()][0]
    const firstModel = firstGroup?.models[0]
    const catalog = {
      at: Date.now(),
      groups: [...groups.values()],
      failures: [...failures.values()],
      defaultSelection: firstModel ? byKey.get(`${firstGroup.id}\u0000${firstModel.id}`) : undefined,
      harnessItems,
      byKey,
    }
    const pendingIds = Array.isArray(data?.pending) ? data.pending.map((id: any) => String(id)) : []
    const pendingMissing = data?.pending === true || pendingIds.some((id: string) => !groups.has(id) && !backendAvailable.has(id))
    if (pendingMissing) {
      this.scheduleCatalogRetry()
    } else {
      this.catalogRetryAttempt = 0
      if (this.catalogRetryTimer) { clearTimeout(this.catalogRetryTimer); this.catalogRetryTimer = undefined }
      this.catalogCache = catalog
    }
    return catalog
  }
  // The rc.1 model seat loads one Host-generation catalog via
  // `models/catalog` (no session id) and combines it with each session's
  // modelSelection projection. Gateway/local scopes serve the current
  // harness slice of the shared cached directory (the same value
  // session/modelCatalog always returned), so picks stay routable
  // through session/selectModel's per-harness check and repeated menu
  // opens reuse the single-flight cache instead of refetching.
  async currentHarnessModelCatalog(): Promise<any> {
    const catalog = await this.modelCatalogData()
    void this.host.publishHarnessCatalog()
    const harness = this.host.currentHarness || (catalog.harnessItems.find((entry: any) => entry.id === 'codex' && entry.available) || catalog.harnessItems.find((entry: any) => entry.available))?.id
    const groups = catalog.groups.filter((group: any) => group.id === harness)
    const harnessDefault = groups[0]?.models[0] ? catalog.byKey.get(`${harness}\u0000${groups[0].models[0].id}`) : undefined
    return {
      default: harnessDefault ?? { provider: harness || 'gateway', model: '' },
      routableProviders: groups.map((group: any) => group.id),
      groups,
      failures: catalog.failures.filter((failure: any) => failure.id === harness),
    }
  }
  async threadStartModel(state: ThreadState): Promise<{ model: string; effort?: string }> {
    if (state.selectedModel && (!this.host.currentHarness || state.selectedModel.provider === this.host.currentHarness)) {
      return { model: state.selectedModel.model, ...(state.selectedModel.reasoningEffort ? { effort: state.selectedModel.reasoningEffort } : {}) }
    }
    const catalog = await this.modelCatalogData().catch(() => null)
    const threads = [...this.host.threads.values()]
    const wanted = this.host.currentHarness
    const cwd = state.cwd || this.host.pendingCreates.get(state.localId)?.cwd
    const key = workspacePathKey(cwd)
    const sameWorkspace = threads.find(t => key && workspacePathKey(t.projectPath) === key && t.model && (!wanted || String(t.harness || '') === wanted))
    if (sameWorkspace?.model) return { model: String(sameWorkspace.model) }
    const sameHarnessThread = threads.find(t => t.model && (!wanted ? t.harness : String(t.harness || '') === wanted))
    if (sameHarnessThread?.model) return { model: String(sameHarnessThread.model) }
    const group = wanted ? catalog?.groups?.find((g: any) => g.id === wanted) : undefined
    const groupDefault = group?.models?.[0] ? catalog?.byKey?.get(`${wanted}\u0000${group.models[0].id}`) : undefined
    const fallback = wanted ? groupDefault : catalog?.defaultSelection
    return { model: fallback?.model || '', ...(fallback?.reasoningEffort ? { effort: fallback.reasoningEffort } : {}) }
  }
  async firstProjectPath(): Promise<string> {
    try {
      if (this.host.codex.localCodexActive()) {
        const data = await this.host.codex.localCall('projects', {})
        return data?.projects?.[0]?.path || ''
      }
      if (this.host.agent.localAgentActive()) {
        const data = await this.host.agent.localAgentCall('projects', {})
        return data?.projects?.[0]?.path || ''
      }
      const data = await bridge().api('GET', '/api/projects')
      const first = (data?.projects || [])[0]
      return first?.path || ''
    } catch { return '' }
  }
  modelSourceOf(state: ThreadState): { provider?: string; model?: string } {
    // Attribution names the model that actually executed: lastUsedModel /
    // the settings-derived source first. The composer's next selection
    // (`selectedModel`) is only a fallback for a session that has not run
    // yet — it must never relabel already-executed turns.
    if (state.lastUsedModel) return { provider: state.lastUsedModel.provider, model: state.lastUsedModel.model }
    if (state.modelSource?.model) return state.modelSource
    const row = this.host.threads.get(state.realId)
    if (row) {
      const parsed = this.parseModelRef(row.model)
      if (parsed.model && parsed.model !== 'default' && !Object.hasOwn(HARNESS_LABELS, parsed.model)) return { ...(row.harness ? { provider: String(row.harness) } : { ...(parsed.provider ? { provider: parsed.provider } : {}) }), ...parsed }
    }
    const selected = state.selectedModel
    if (selected) return { provider: selected.provider, model: selected.model }
    return {}
  }
  parseModelRef(value: unknown): { provider?: string; model?: string } {
    if (typeof value === 'string' && value) {
      const at = value.indexOf('::')
      return at > 0 ? { provider: value.slice(0, at), model: value.slice(at + 2) } : { model: value }
    }
    if (value && typeof value === 'object') {
      const ref = value as any
      const provider = typeof ref.provider === 'string' ? ref.provider : undefined
      const model = typeof ref.model === 'string' ? ref.model : undefined
      return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
    }
    return {}
  }
  /**
   * Apply an authoritative model/effort (thread settings or a model.changed
   * event) to one session's modelSelection projection state.
   * `lastUsed` is the model that actually runs; `next` (selectedModel) is an
   * explicit local next-turn pick and the composer displays next ?? lastUsed,
   * so a stale next must not shadow a remote actual model forever:
   * - next matching the authoritative actual is consumed (cleared);
   * - a local pick newer than the remote event that carried this sync wins;
   * - a next that merely echoes the previous actual is stale once the
   *   authoritative actual moves (cleared);
   * - a dated remote event newer than the pick clears it; an undated
   *   refetch (reconnect/catch-up) keeps a distinct explicit pick.
   * Returns true when the projected model state changed.
   */
  applyAuthoritativeModel(state: ThreadState, rawModel: unknown, effortRaw: unknown, atMs: number | null): boolean {
    const parsed = this.parseModelRef(rawModel)
    const parsedModel = str(parsed.model)
    if (!parsedModel || parsedModel === 'default' || Object.hasOwn(HARNESS_LABELS, parsedModel)) return false
    const thread = this.host.threads.get(state.realId)
    const provider = parsed.provider || str(thread?.harness || '') || this.host.currentHarness || 'codex'
    const modelText = typeof rawModel === 'string' && rawModel ? rawModel : parsedModel
    const tail = (v: string): string => v.split('/').at(-1) || ''
    const sameModel = (a: string, b: string): boolean => tail(a) !== '' && tail(a) === tail(b)
    const effortCompatible = (a: string | undefined, b: string | undefined): boolean => !a || !b || a === b
    const prev = state.lastUsedModel
    let effort = str(effortRaw).trim()
    if (!effort && prev && sameModel(prev.model, modelText)) effort = prev.reasoningEffort || ''
    let changed = false
    const nextLastUsed = { provider, model: modelText, ...(effort ? { reasoningEffort: effort } : {}) }
    if (!prev || prev.provider !== nextLastUsed.provider || prev.model !== nextLastUsed.model || prev.reasoningEffort !== nextLastUsed.reasoningEffort) {
      state.lastUsedModel = nextLastUsed
      changed = true
    }
    const source = { ...(state.modelSource || {}), provider, model: parsedModel }
    if (!state.modelSource || state.modelSource.provider !== source.provider || state.modelSource.model !== source.model) {
      state.modelSource = source
      changed = true
    }
    const next = state.selectedModel
    if (next) {
      const matchesActual = sameModel(next.model, modelText) && effortCompatible(next.reasoningEffort, effort || undefined)
      const matchesPrev = Boolean(prev) && sameModel(next.model, prev!.model) && effortCompatible(next.reasoningEffort, prev!.reasoningEffort)
      const pinFresh = atMs !== null && state.selectedModelPinAt !== undefined && state.selectedModelPinAt > atMs
      if (!matchesActual && !pinFresh && (matchesPrev || atMs !== null)) {
        state.selectedModel = undefined
        state.selectedModelPinAt = undefined
        changed = true
      } else if (matchesActual) {
        state.selectedModel = undefined
        state.selectedModelPinAt = undefined
        changed = true
      }
    }
    return changed
  }
  /** Choose the authoritative actual from a fetched thread settings object (same precedence as loadHistory) and apply it. */
  applyThreadSettings(state: ThreadState, settings: { model?: string; actualModel?: string; effort?: string } | undefined, atMs: number | null): boolean {
    if (!settings) return false
    const thread = this.host.threads.get(state.realId)
    const chosen = [settings.actualModel, settings.model, thread?.model]
      .map(raw => ({ raw, parsed: this.parseModelRef(raw) }))
      .find(candidate => candidate.parsed.model && candidate.parsed.model !== 'default' && !Object.hasOwn(HARNESS_LABELS, candidate.parsed.model))
    if (!chosen?.raw) return false
    const tailOf = (value: string | undefined): string => value?.split('/').at(-1) ?? ''
    const settingsTail = tailOf(this.parseModelRef(settings.model).model)
    const effortBelongs = !settings.model || (settingsTail !== '' && settingsTail === tailOf(chosen.parsed.model))
    const effort = effortBelongs ? settings.effort : undefined
    return this.applyAuthoritativeModel(state, chosen.raw, effort, atMs)
  }
  /**
   * Incremental authoritative model sync for one already-open session:
   * refetch thread settings (turns=1 window; only settings are consumed)
   * and reconcile lastUsed/next. Serialized by a per-state sequence so a
   * slow earlier refetch can never overwrite a newer sync; other sessions
   * are never touched.
   */
  async syncThreadModelSettings(state: ThreadState, atMs: number | null): Promise<void> {
    const seq = ++state.modelSyncSeq
    let settings: { model?: string; actualModel?: string; effort?: string } | undefined
    try {
      settings = (await this.host.history.fetchHistoryWindow(state, 1)).settings
    } catch { return }
    if (seq !== state.modelSyncSeq) return
    if (this.applyThreadSettings(state, settings, atMs)) this.host.frames.pushControlProjection(state)
  }
  sessionStatsOf(state: ThreadState): any {
    const s = state.stats
    // Only the turn count has a whole-session summary. Steps and timings
    // describe the events observed by this adapter.
    const measured = this.host.metrics.sessionStats(state.realId)
    return {
      turns: state.totalTurns ?? s.turns, steps: s.steps, llmMs: s.llmMs, toolMs: s.toolMs,
      ...(measured.ttftMs !== undefined ? { ttftMs: measured.ttftMs, ttftSteps: measured.ttftSteps } : {}),
      ...(measured.decodeMs !== undefined ? { decodeMs: measured.decodeMs, decodeTokens: measured.decodeTokens } : {}),
    }
  }
  /** Session tokenUsage projection value with the optional global extension attached. */
  tokenUsageValue(state: ThreadState): any {
    if (!state.tokenUsage) return undefined
    const base: Record<string, unknown> = { ...state.tokenUsage }
    for (const key of Object.keys(base)) if (base[key] === undefined) delete base[key]
    // The DSH projection contract reads cacheWriteTokens as a number;
    // dialects that fold it into input report an explicit zero.
    if (typeof base.cacheWriteTokens !== 'number') base.cacheWriteTokens = 0
    return this.globalUsage ? { ...base, globalUsage: this.globalUsage } : base
  }
  /** All-sessions 7-day total from the management statistics cache route (60s throttle, single-flight). */
  private fetchGlobalUsage(): Promise<void> {
    if (this.globalPromise) return this.globalPromise
    // Throttle applies to attempts, not just successes: the attempt time is
    // recorded before the request, so a 502 or empty response also backs off
    // for 60s instead of retrying on every session-usage refresh. A failure
    // keeps any previously fetched global value.
    if (Date.now() - this.globalAttemptAt < 60000) return Promise.resolve()
    this.globalAttemptAt = Date.now()
    this.globalPromise = (async () => {
      try {
        const range = globalRangeForDays(7)
        if (!range) return
        const data = await bridge().api('GET', `/api/mobile-management/statistics/tokens?source=all&range=${range}&pricing=codex&model=all&tier=all&effort=all`)
        const snapshot = globalUsageFromStatistics(data, 7)
        if (snapshot) {
          this.globalUsage = snapshot
          for (const state of this.host.states.values()) if (state.tokenUsage) this.host.frames.pushControlProjection(state)
        }
      } catch { /* global total stays absent, never a fabricated zero */ }
    })().finally(() => { this.globalPromise = undefined })
    return this.globalPromise
  }
  fetchTokenUsage(state: ThreadState, withGlobal = false): Promise<void> {
    if (state.tokenPromise) return state.tokenPromise
    if (state.tokenTimer) { clearTimeout(state.tokenTimer); state.tokenTimer = undefined }
    state.tokenPromise = (async () => {
    if (!state.realId || this.host.pendingCreates.has(state.localId)) return
    // Global stats are fetched only at the session-usage entry (follow open),
    // not on every usage refresh or turn-end settlement fetch.
    if (withGlobal) void this.fetchGlobalUsage()
    try {
      const data = await bridge().api('GET', `/api/usage?threadId=${encodeURIComponent(state.realId)}&tokensOnly=1`)
      const tokens = data?.tokens
      if (!tokens || typeof tokens !== 'object') return
      state.tokenSnap = {
        ...(typeof tokens.context === 'number' ? { context: tokens.context } : {}),
        ...(typeof tokens.contextWindow === 'number' ? { contextWindow: tokens.contextWindow } : {}),
        ...(typeof tokens.contextState === 'string' ? { contextState: tokens.contextState } : {}),
        ...(typeof tokens.total === 'number' ? { total: tokens.total } : {}),
        ...(typeof tokens.reasoning === 'number' ? { reasoning: tokens.reasoning } : {}),
      }
      const accounting = cacheAccountingForHarness(String(this.host.threads.get(state.realId)?.harness || state.selectedModel?.provider || state.lastUsedModel?.provider || ''))
      if (accounting !== 'unknown') this.host.metrics.setAccounting(state.realId, accounting)
      const counts: ProviderTokenCounts = {
        input: tokens.input, cached: tokens.cached, cacheWrite: tokens.cacheWrite,
        output: tokens.output, reasoning: tokens.reasoning, total: tokens.total,
        cacheAccounting: tokens.cacheAccounting,
      }
      // Unreported buckets stay unreported: the tracker only replaces the
      // served session value when a snapshot reconciles under its dialect.
      const session = this.host.metrics.onCumulativeSnapshot(state.realId, counts, Date.now())
      if (session) state.tokenUsage = session
    } catch { /* usage stays absent (pill hidden), never a fabricated zero */ }
    })().finally(() => { state.tokenPromise = undefined })
    return state.tokenPromise
  }
  scheduleTokenFetch(state: ThreadState): void {
    if (state.tokenPromise || state.tokenTimer) return
    state.tokenTimer = setTimeout(() => {
      state.tokenTimer = undefined
      void this.fetchTokenUsage(state).then(() => this.host.frames.pushControlProjection(state))
    }, 300)
  }
}
