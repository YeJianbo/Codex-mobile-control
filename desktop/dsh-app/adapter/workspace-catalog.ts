import type { GatewayTransport } from '../gateway-adapter.ts'
import { bridge, str, workspaceDisplayPath, workspacePathKey, requestId, readStorage, writeStorage } from './bridge.ts'
import { SESSION_ACTIONS, SESSION_MENU_ACTIONS, WORKSPACE_MENU_ACTIONS, PIN_ACTIONS } from './actions.ts'
import { settingsMirrorSeeded } from './settings.ts'
/**
 * True only for paths UNDER a system temporary root — never for a real
 * project that merely contains "temp" in its name or a folder segment
 * (e.g. D:\work\temp-app or /work/tmp/demo stay ordinary projects).
 * Renderer builds have no reliable process env, so the well-known system
 * roots are matched structurally; an exposed TMP/TEMP/TMPDIR is honoured
 * additionally when the host provides one.
 */
function isSystemTempWorkspacePath(value: unknown): boolean {
  const display = workspaceDisplayPath(value)
  if (!display) return false
  const lower = display.replace(/\\/g, '/').toLowerCase()
  try {
    const env = (globalThis as any).process?.env
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
      const root = typeof env?.[name] === 'string' ? env[name].replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '') : ''
      if (root && (lower === root || lower.startsWith(`${root}/`))) return true
    }
  } catch { /* env roots are best-effort only */ }
  if (/^[a-z]:\/windows\/temp(\/|$)/.test(lower)) return true
  if (/^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(\/|$)/.test(lower)) return true
  if (lower === '/tmp' || lower.startsWith('/tmp/')) return true
  if (lower === '/private/tmp' || lower.startsWith('/private/tmp/')) return true
  if (lower === '/var/tmp' || lower.startsWith('/var/tmp/')) return true
  // macOS $TMPDIR shape: /var/folders/<xx>/<hash>/T/...
  if (/^\/var\/folders\/[^/]+\/[^/]+\/t(\/|$)/.test(lower)) return true
  return false
}
export class WorkspaceCatalog {

  extraWorkspaces = /* @__PURE__ */ new Map();
  workspaceTitles = /* @__PURE__ */ new Map();
  workspaceOrder = [];
  // In-flight re-read of the durable-storage mirror seed (see
  // ensureWorkspaceOrderSeeded): the constructor parses localStorage
  // synchronously, which on a fresh preview port predates the seed, so
  // concurrent first reads all await the same promise before ranking.
  private workspaceOrderSeedPromise = null;
  // Stable recency snapshot for the default (no custom order) project
  // ranking: taken only on explicit workspace-list refreshes (follow
  // baseline / harness-apply replace), so late streaming or subagent
  // activity between refreshes cannot reshuffle the viewed list.
  private workspaceRecencySnapshot: Map<string, number> | null = null;
  // Last real user open per workspace path (persisted), preferred over
  // thread activity when ranking projects without a custom order.
  workspaceOpenedAt = new Map<string, number>();
  archivedSessions = /* @__PURE__ */ new Set();
  pinnedSessions = [];
  // Scope-ensure for pinned rows beyond the recent window: the recency
  // page (threadsLimit) and per-project pages only merge rows they happen
  // to contain, so an old pin outside both would never reach the threads
  // map that syncPinnedSessions derives IDs from. ensureScopePinnedRows
  // batch-fetches the authoritative pinned rows for the current harness
  // and merges only those (never the whole archive) into the map.
  private pinnedEnsureInFlight;
  private pinnedEnsureKey = "";
  pinnedEnsuredAt = 0;
  // Gateway capability set from one /health read at follow time (no polling);
  // drives the non-codex branch of the Web pin rule.
  private gatewayCapabilities = [];
  private gatewayCapabilitiesPromise;

  constructor(private readonly host: GatewayTransport) {}

  pinAllowedFor(sessionId: string): boolean {
    const row = this.host.threads.get(String(sessionId))
    const parent = row?.subagent?.parentThreadId ? this.host.threads.get(String(row.subagent.parentThreadId)) : undefined
    const harness = str(row?.harness || parent?.harness || this.host.currentHarness || '')
    return harness === 'codex' || this.gatewayCapabilities.includes('harness-thread-pins')
  }
  sessionActionsFor(sessionId: string): string[] {
    if (this.host.native.nativeMode) return this.host.native.nativeSessionActions()
    const actions = [...SESSION_ACTIONS]
    // Right-click menu actions ride the gateway thread channel. Pending
    // creates have no gateway thread yet, so they keep the menu hidden;
    // fork is additionally limited to the harnesses the gateway fork
    // endpoint actually serves (codex/pi), matching its own refusal.
    const menuState = this.host.states.get(String(sessionId)) || this.host.byRealId.get(String(sessionId))
    const pending = this.host.pendingCreates.has(String(sessionId)) || (menuState ? this.host.pendingCreates.has(menuState.localId) : false)
    if (!pending) {
      const row = this.host.threads.get(String(sessionId)) || (menuState ? this.host.threads.get(menuState.realId) : undefined)
      const parent = row?.subagent?.parentThreadId ? this.host.threads.get(String(row.subagent.parentThreadId)) : undefined
      const harness = str(row?.harness || parent?.harness || '')
      for (const action of SESSION_MENU_ACTIONS) {
        if (action === 'session/fork' && harness && harness !== 'codex' && harness !== 'pi') continue
        actions.push(action)
      }
    }
    if (this.pinAllowedFor(sessionId)) actions.push(...PIN_ACTIONS)
    return actions
  }
  ensureGatewayCapabilities(): Promise<void> {
    if (!this.gatewayCapabilitiesPromise) {
      this.gatewayCapabilitiesPromise = (async () => {
        try {
          const data = await bridge().api('GET', '/health')
          if (Array.isArray(data?.capabilities)) this.gatewayCapabilities = data.capabilities.map((c: any) => String(c))
        } catch { /* unknown set: codex pins stay allowed, others stay hidden */ }
        for (const id of this.host.threads.keys()) this.pushAccessGrant(id)
        for (const id of this.host.states.keys()) this.pushAccessGrant(id)
      })()
    }
    return this.gatewayCapabilitiesPromise
  }
  gatewayPinnedSessions(): string[] {
    return [...this.host.threads.values()]
      .filter((row: any) => row && !row.subagent && this.host.harnessMatches(row) && typeof row.pinnedIndex === 'number' && row.pinnedIndex >= 0)
      .sort((a: any, b: any) => (a.pinnedIndex - b.pinnedIndex) || (String(a.id) < String(b.id) ? -1 : 1))
      .map((row: any) => String(row.id))
  }
  syncPinnedSessions(): void {
    const next = this.gatewayPinnedSessions()
    if (next.length === this.pinnedSessions.length && next.every((id, index) => id === this.pinnedSessions[index])) return
    this.pinnedSessions = next
    this.pushWorkspaceFrame({ type: 'pinned', pinnedSessionIds: next })
  }
  // Merge the current harness's pinned rows into the threads map even when
  // they fall outside the recent window and every collapsed project page.
  // Returns the in-scope pinned rows held afterwards; callers announce the
  // ones the client has not seen yet. A fetch resolving after a harness
  // switch (epoch moved) merges nothing. Rows are filtered to the current
  // harness and to ordinary (non-subagent) pinned entries before merging,
  // so include/family page-mates from another harness can never leak in.
  ensureScopePinnedRows(epoch = this.host.harnessEpoch, force = false): Promise<any[]> {
    if (this.host.native.nativeMode) return Promise.resolve([])
    // Local-agent sidecar rows carry no pinnedIndex and the direct scope
    // must never serve gateway list rows, so there is no in-scope pinned
    // source to merge here; those harnesses keep their existing behavior.
    if (this.host.agent.localAgentActive()) return Promise.resolve([])
    const harness = this.host.currentHarness || ''
    if (!harness) return Promise.resolve([])
    const stale = () => epoch !== this.host.harnessEpoch || harness !== (this.host.currentHarness || '')
    const key = `${epoch}\u0000${harness}\u0000${this.host.codex.localCodexActive() ? 'local-codex' : this.host.agent.localAgentActive() ? 'local-agent' : 'gateway'}`
    if (!force && key === this.pinnedEnsureKey && Date.now() - this.pinnedEnsuredAt < 5000) {
      return Promise.resolve(this.gatewayPinnedSessions().map(id => this.host.threads.get(id)).filter(Boolean))
    }
    if (this.pinnedEnsureInFlight?.key === key) return this.pinnedEnsureInFlight.promise
    const promise = (async (): Promise<any[]> => {
      const collected: any[] = []
      let resolved = false
      let complete = false
      let pinIds: string[] = []
      if (this.host.codex.localCodexActive()) {
        // Local Codex pins are the native desktop pinned section. Match
        // its authoritative IDs through the gateway include read (pinned
        // rows ride along regardless of the recent window there), and fall
        // back to scanning sidecar pages for pinnedIndex rows when the
        // gateway is unreachable in local mode. Only pinned rows merge;
        // the full scan stays inside this process and never reaches the UI.
        try {
          const pinsData = await bridge().api('GET', '/api/sidebar/pins')
          // A reply without the pinned array is not an authoritative empty
          // result (bridge error bodies and partial reads land here): treat
          // it as unresolved so the sidecar scan below still runs.
          if (!Array.isArray(pinsData?.pinned)) throw new Error('pinned ids unavailable')
          pinIds = pinsData.pinned.map((id: any) => str(id)).filter(Boolean)
          if (stale()) return []
          resolved = true
          const pinSet = new Set(pinIds)
          for (let index = 0; index < pinIds.length; index += 40) {
            const chunk = pinIds.slice(index, index + 40)
            const data = await bridge().api('GET', `/api/threads?limit=1&subagents=running&agent=codex&include=${encodeURIComponent(chunk.join(','))}`)
            if (stale()) return []
            for (const row of Array.isArray(data?.threads) ? data.threads : []) {
              const id = str(row?.id || '')
              if (id && pinSet.has(id) && row.harness === 'codex' && !row.subagent) collected.push(row)
            }
          }
        } catch { resolved = false }
        // Scan when the authoritative read failed, and also when it named
        // ids the include read did not return (a cold sidecar/gateway
        // snapshot can lag the pin list): the scan fills only pinned rows.
        const collectedIds = new Set(collected.map((row: any) => str(row?.id || '')))
        const missingPins = resolved ? pinIds.filter(id => !collectedIds.has(id) && !this.host.threads.has(id)) : []
        let scanComplete = false
        if ((!resolved || missingPins.length) && !stale()) {
          let cursor: string | null = null
          scanComplete = true
          for (let guard = 0; guard < 8 && !stale(); guard++) {
            const data = await this.host.codex.localCall('list', { limit: 500, ...(cursor ? { cursor } : {}) }).catch(() => null)
            if (!data || stale()) { scanComplete = false; break }
            for (const row of Array.isArray(data.threads) ? data.threads : []) {
              if (typeof row?.pinnedIndex === 'number' && row.pinnedIndex >= 0 && !row.subagent) collected.push(row)
            }
            cursor = typeof data.nextCursor === 'string' ? data.nextCursor : null
            if (!cursor || data.hasMore !== true) break
            if (guard === 7) scanComplete = false
          }
        }
        if (stale()) return []
        this.host.codex.mergeLocalCodexRows(collected)
        // Only a fill that accounts for every authoritative pin (or a
        // completed scan when no authoritative list was read) may stamp
        // the ensure cache; an incomplete fill retries on the next delta
        // instead of hiding pins behind the TTL window.
        const heldPins = new Set(this.gatewayPinnedSessions())
        complete = pinIds.length ? pinIds.every(id => heldPins.has(id)) : resolved || scanComplete
      } else {
        // Gateway scope: the gateway page keeps pinned rows outside the
        // limit, so a limit=1 read for this harness returns exactly its
        // pinned rows plus one ordinary row, which the filter drops.
        let data: any
        try {
          data = await bridge().api('GET', `/api/threads?limit=1&subagents=running&agent=${encodeURIComponent(harness)}`)
        } catch { return [] }
        if (stale()) return []
        for (const row of Array.isArray(data?.threads) ? data.threads : []) {
          if (typeof row?.pinnedIndex !== 'number' || row.pinnedIndex < 0 || row.subagent) continue
          if (str(row.harness || '') !== harness) continue
          collected.push(row)
        }
        this.host.sidebar.mergeThreadRows(collected)
      }
      if (stale()) return []
      this.syncPinnedSessions()
      // The gateway branch above only reaches here after a successful
      // read, so it is complete by construction; the local branch sets
      // `complete` from its authoritative coverage check.
      if (!this.host.codex.localCodexActive() || complete) {
        this.pinnedEnsureKey = key
        this.pinnedEnsuredAt = Date.now()
      }
      return this.gatewayPinnedSessions().map(id => this.host.threads.get(id)).filter(Boolean)
    })().finally(() => {
      if (this.pinnedEnsureInFlight?.promise === promise) this.pinnedEnsureInFlight = undefined
    })
    this.pinnedEnsureInFlight = { key, promise }
    return promise
  }
  rememberSubagentParents(taskId?: string, childId?: string, parentId?: string): void {
    if (!parentId) return
    if (taskId) this.host.children.subagentTaskParents.set(taskId, parentId)
    if (childId) this.host.children.subagentChildParents.set(childId, parentId)
    for (const map of [this.host.children.subagentTaskParents, this.host.children.subagentChildParents]) {
      while (map.size > 2048) {
        const oldest = map.keys().next().value as string | undefined
        if (!oldest) break
        map.delete(oldest)
      }
    }
  }
  pushAccessGrant(sessionId: string): void {
    const frame = { type: 'upsert', grant: { resource: { kind: 'session', id: sessionId }, actions: this.sessionActionsFor(sessionId) } }
    for (const queue of this.host.remoteAccessQueues) queue.push(frame)
  }
  // Workspace-kind grants for the actions the UI gates on (ProjectRow
  // create/reorder via useWorkspaceAccess, plus the project right-click
  // menu). Without these the remoteAccess snapshot answers false and
  // project rows never become draggable or show their menu, in every
  // scope served by this transport. archiveAllSessions archives member
  // threads through the gateway, so it stays ungranted in native scope
  // (rename is adapter-persisted and works in every scope).
  pushWorkspaceAccessGrants(views: any[]): void {
    const actions = ['session/create', 'workspace/insertBefore', ...WORKSPACE_MENU_ACTIONS.filter(action => action === 'workspace/rename' || !this.host.native.nativeMode)]
    for (const view of views) {
      if (!view?.workspaceId) continue
      const frame = { type: 'upsert', grant: { resource: { kind: 'workspace', id: String(view.workspaceId) }, actions } }
      for (const queue of this.host.remoteAccessQueues) queue.push(frame)
    }
  }
  // Re-read the persisted drag order / open stamps after the durable
  // mirror seeding lands. Conservative by design: corrupt or non-object
  // payloads leave current state untouched, and only values that differ
  // from what is already held report a change — a stale/repeated seeded
  // event therefore cannot churn (or refreeze) the current snapshot.
  rereadPersistedWorkspaceOrder(): { orderChanged: boolean; openedChanged: boolean; titlesChanged: boolean } {
    let orderChanged = false
    let openedChanged = false
    let titlesChanged = false
    try {
      const savedOrder = JSON.parse(readStorage('cmc.dsh.workspace-order') || '[]')
      if (Array.isArray(savedOrder)) {
        const ids = savedOrder.filter((id) => typeof id === 'string' && id)
        if (JSON.stringify(ids) !== JSON.stringify(this.workspaceOrder)) {
          this.workspaceOrder = ids
          orderChanged = true
        }
      }
    } catch { /* corrupt saved order: keep current */ }
    try {
      const savedOpened = JSON.parse(readStorage('cmc.dsh.workspace-opened') || '{}')
      if (savedOpened && typeof savedOpened === 'object' && !Array.isArray(savedOpened)) {
        for (const [k, v] of Object.entries(savedOpened)) {
          if (typeof v !== 'number' || !Number.isFinite(v)) continue
          if (this.workspaceOpenedAt.get(k) !== v) openedChanged = true
          this.workspaceOpenedAt.set(k, v)
        }
      }
    } catch { /* corrupt saved opens: keep current */ }
    try {
      const savedTitles = JSON.parse(readStorage('cmc.dsh.workspace-titles') || '{}')
      if (savedTitles && typeof savedTitles === 'object' && !Array.isArray(savedTitles)) {
        for (const [k, v] of Object.entries(savedTitles)) {
          if (typeof v !== 'string' || !v.trim()) continue
          if (this.workspaceTitles.get(k) !== v) titlesChanged = true
          this.workspaceTitles.set(k, v)
        }
      }
    } catch { /* corrupt saved titles: keep current */ }
    return { orderChanged, openedChanged, titlesChanged }
  }
  persistWorkspaceTitles(): void {
    writeStorage('cmc.dsh.workspace-titles', JSON.stringify(Object.fromEntries(this.workspaceTitles)))
  }
  // Local sidecars own the session list but have no gateway read receipts.
  // Merge only reading flags, never replace local lifecycle or title data.
  private readingTimer?: ReturnType<typeof setTimeout>
  private readingRevision = 0
  private readingPending = false
  refreshLocalReading(): void {
    if (!this.host.readingQueues.size || !(this.host.codex.localCodexActive() || this.host.agent.localAgentActive())) return
    this.readingRevision++
    if (this.readingTimer || this.readingPending) return
    this.readingTimer = setTimeout(async () => {
      this.readingTimer = undefined
      const host = this.host
      if (!host.readingQueues.size || !(host.codex.localCodexActive() || host.agent.localAgentActive())) return
      const epoch = host.harnessEpoch
      const revision = this.readingRevision
      this.readingPending = true
      try {
        const agent = host.currentHarness ? '&agent=' + encodeURIComponent(host.currentHarness) : ''
        const data = await bridge().api('GET', '/api/threads?filter=unread&subagents=running&limit=' + Math.max(40, host.sidebar.threadsLimit) + agent)
        if (epoch !== host.harnessEpoch || revision !== this.readingRevision || !Array.isArray(data?.threads)) return
        const unread = new Map<string, any>()
        for (const row of data.threads) if (row.unread === true) unread.set(row.id, row)
        for (const [id, row] of host.threads) {
          if (row.subagent || !host.scopeVisible(row)) continue
          const hit = unread.get(id)
          if (!hit && (!row.unread || data.hasMore)) continue
          if (hit && row.unread && hit.completedAt === row.readingCompletedAt) continue
          const next = {...row, unread: !!hit, readingCompletedAt: hit?.completedAt ?? row.readingCompletedAt}
          host.threads.set(id, next)
          this.pushReadingState(this.readingItemOf(next))
        }
      } catch {
        // A transient disconnect keeps the last confirmed receipts until reconnect.
      } finally {
        this.readingPending = false
        if (revision !== this.readingRevision) this.refreshLocalReading()
      }
    }, 180)
  }
  // DSH reading-state item synthesized from a gateway thread row: the
  // gateway watermark (completedAt ms) rides as completedTurn and the
  // client only round-trips it back to sessionStatus/mark, where the
  // adapter maps it onto the gateway read receipt again.
  readingItemOf(row: any): any {
    const completedAt = Number(row?.readingCompletedAt ?? row?.completedAt) || 0
    const unread = row?.unread === true
    return {
      sessionId: String(row?.id || ''),
      completedTurn: completedAt,
      failed: unread && (row?.status === 'failed' || row?.status === 'error'),
      readTurn: unread ? 0 : completedAt,
      manualUnread: unread && !completedAt,
    }
  }
  pushReadingState(item: any): void {
    if (!item?.sessionId) return
    for (const queue of this.host.readingQueues) queue.push({ type: 'state', state: item })
  }
  // Gateway archive for one thread. With stopActivity the current turn
  // is interrupted first and the archive retried against the gateway's
  // own running check (bounded); every other refusal propagates.
  async archiveGatewayThread(realId: string, stopActivity: boolean): Promise<void> {
    const isRunningRefusal = (error: any) => /仍在运行|running|active/i.test(str(error?.message || error))
    const attempt = () => bridge().api('POST', `/api/threads/${encodeURIComponent(realId)}/archive`, {})
    try { await attempt(); return } catch (error: any) {
      if (!stopActivity || !isRunningRefusal(error)) throw error
    }
    const ws = await this.host.ensureSocket()
    ws.send(JSON.stringify({ type: 'turn.interrupt', threadId: realId, requestId: requestId() }))
    let lastError: any
    for (let i = 0; i < 12; i++) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 300))
      try { await attempt(); return } catch (error: any) {
        lastError = error
        if (!isRunningRefusal(error)) break
      }
    }
    throw lastError
  }
  // First workspace read waits for the mirror seed (when an IPC store
  // exists) and re-reads the durable drag order, so the very first
  // baseline already reflects the user's order across restarts/port
  // changes instead of flashing recency/name order and correcting later.
  private async ensureWorkspaceOrderSeeded(): Promise<void> {
    if (!this.workspaceOrderSeedPromise) {
      this.workspaceOrderSeedPromise = (async () => {
        try { await settingsMirrorSeeded() } catch { /* seeding is best-effort */ }
        this.rereadPersistedWorkspaceOrder()
      })()
    }
    return this.workspaceOrderSeedPromise
  }
  async workspaces(loadedOnly = false, refreshRecency = false): Promise<any[]> {
    // A read that started in an older harness scope must never refreeze
    // the snapshot for the scope that superseded it.
    const epochAtStart = this.host.harnessEpoch
    await this.ensureWorkspaceOrderSeeded()
    const [projectsData, threads] = await Promise.all([
      this.host.codex.localCodexActive()
        ? this.host.codex.localCall('projects', {}).catch(() => ({ projects: [] }))
        : this.host.agent.localAgentActive()
          ? this.host.agent.localAgentCall('projects', {}).catch(() => ({ projects: [] }))
          : bridge().api('GET', '/api/projects').catch(() => ({ projects: [] })),
      // Native scope reads only the Host-merged rows: a gateway page fetch
      // here would mix prefixed gateway thread ids into the workspace
      // session lists next to the Host's raw session ids.
      loadedOnly ? Promise.resolve([]) : this.host.native.nativeMode ? Promise.resolve([...this.host.threads.values()]) : this.host.sidebar.ensureThreads().catch(() => []),
    ])
    const projects = Array.isArray(projectsData?.projects) ? projectsData.projects : []
    const byPath = new Map<string, any>()
    for (const project of projects) {
      if (project?.path) byPath.set(workspacePathKey(project.path), project)
    }
    const threadsByPath = new Map<string, any[]>()
    const threadsByProjectId = new Map<string, any[]>()
    for (const thread of loadedOnly ? this.host.threads.values() : threads) {
      if (thread?.projectPath) {
        const key = workspacePathKey(thread.projectPath)
        if (!byPath.has(key)) byPath.set(key, { path: thread.projectPath })
        const members = threadsByPath.get(key) ?? []
        members.push(thread)
        threadsByPath.set(key, members)
      }
      if (thread?.projectId) {
        const key = String(thread.projectId)
        const members = threadsByProjectId.get(key) ?? []
        members.push(thread)
        threadsByProjectId.set(key, members)
      }
    }
    for (const extra of this.extraWorkspaces.values()) {
      const key = workspacePathKey(extra.path)
      if (!byPath.has(key)) byPath.set(key, { id: extra.workspaceId, path: extra.path, name: extra.title })
    }
    const nowIso = new Date().toISOString()
    const recencyRank = new Map<string, number>()
    // Per-view ranking metadata: ordinary-activity presence (subagent /
    // guardian rows never count), any-thread presence, and the system-temp
    // demotion flag computed below.
    const rankMeta = new Map<string, { hasOrdinary: boolean; hasAnyThread: boolean; openedAt: number; demoted: boolean }>()
    const extraPathKeys = new Set<string>()
    const extraIds = new Set<string>()
    for (const extra of this.extraWorkspaces.values()) {
      extraPathKeys.add(workspacePathKey(extra.path))
      extraIds.add(String(extra.workspaceId))
    }
    const views = [...byPath].map(([key, project]) => {
      const workspaceId = String(project.id && !(this.extraWorkspaces.has(String(project.id))) ? project.id : (this.extraWorkspaces.get(String(project.id))?.workspaceId || project.path))
      const title = this.workspaceTitles.get(workspaceId) || project.name || String(project.path).split(/[\\/]/).filter(Boolean).at(-1) || String(project.path)
      // Default (no custom drag order) rank: latest ORDINARY thread activity
      // only. Subagent/guardian rows carry metadata and never bump a
      // project, so late child activity cannot jump the viewed list.
      let latest = 0
      let hasOrdinary = false
      let hasAnyThread = false
      for (const thread of [...(threadsByPath.get(key) ?? []), ...(threadsByProjectId.get(workspaceId) ?? [])]) {
        hasAnyThread = true
        if (thread?.subagent) continue
        hasOrdinary = true
        const ts = Date.parse(thread?.updatedAt || thread?.createdAt || '')
        if (Number.isFinite(ts)) latest = Math.max(latest, ts)
      }
      // Local sidecars return the full-list latest ORDINARY activity per
      // project (lastActivityAt, subagents excluded): take the effective
      // maximum of first-screen threads, that metadata, and the user's
      // last open. Metadata presence counts as ordinary activity even
      // when the activity itself fell beyond the first-screen page.
      // Gateway projects carry no such field and keep page-derived ranks.
      const metaTs = Date.parse(typeof project?.lastActivityAt === 'string' ? project.lastActivityAt : '')
      if (Number.isFinite(metaTs)) {
        hasOrdinary = true
        hasAnyThread = true
        latest = Math.max(latest, metaTs)
      }
      const openedAt = this.workspaceOpenedAt.get(workspacePathKey(String(project.path || ''))) || 0
      latest = Math.max(latest, openedAt)
      recencyRank.set(workspaceId, latest)
      rankMeta.set(workspaceId, { hasOrdinary, hasAnyThread, openedAt, demoted: false })
      return {
        workspaceId,
        path: workspaceDisplayPath(project.path),
        title: String(title),
        sessionIds: (() => {
          const inWorkspace = new Map<string, any>()
          for (const thread of threadsByPath.get(key) ?? []) inWorkspace.set(String(thread.id), thread)
          for (const thread of threadsByProjectId.get(workspaceId) ?? []) inWorkspace.set(String(thread.id), thread)
          const visible = [...inWorkspace.values()].filter(t => {
            if (!this.host.scopeVisible(t)) return false
            if (!t.subagent?.parentThreadId) return true
            return Boolean(inWorkspace.get(String(t.subagent.parentThreadId)))
          })
          return [...new Set([...visible.map((t: any) => String(t.id)), ...(this.host.pendingMembers.get(workspaceId) || [])])]
        })(),
        createdAt: typeof project.createdAt === 'string' ? project.createdAt : nowIso,
        updatedAt: typeof project.updatedAt === 'string' ? project.updatedAt : nowIso,
      }
    })
    const snapshotDue = refreshRecency || !this.workspaceRecencySnapshot
    // Demotion: system-temp projects and projects
    // holding only subagent/guardian rows never squeeze ahead of real
    // projects. A project the user explicitly added (workspace/create)
    // is exempt and stays reachable in its natural place. A custom drag
    // order always wins over this — demotion only breaks ties among
    // projects with no drag rank.
    for (const view of views) {
      const meta = rankMeta.get(view.workspaceId)
      if (!meta) continue
      const userAdded = extraIds.has(view.workspaceId) || extraPathKeys.has(workspacePathKey(view.path))
      const subagentOnly = meta.hasAnyThread && !meta.hasOrdinary && !meta.openedAt
      meta.demoted = !userAdded && (isSystemTempWorkspacePath(view.path) || subagentOnly)
    }
    const demotedOf = (id: string) => (rankMeta.get(id)?.demoted ? 1 : 0)
    if (this.workspaceOrder.length) {
      const rank = new Map(this.workspaceOrder.map((id, i) => [id, i]))
      // Projects with no drag rank (new, or first seen in this scope)
      // fall back to the frozen recency snapshot, demoted tier last,
      // instead of the underlying alphabetical project order.
      const fallback = this.workspaceRecencySnapshot ?? recencyRank
      views.sort((a, b) => {
        const ra = rank.get(a.workspaceId)
        const rb = rank.get(b.workspaceId)
        if (ra !== undefined || rb !== undefined) return (ra ?? 1e9) - (rb ?? 1e9)
        const da = demotedOf(a.workspaceId)
        const db = demotedOf(b.workspaceId)
        if (da !== db) return da - db
        return (fallback.get(b.workspaceId) ?? 0) - (fallback.get(a.workspaceId) ?? 0)
      })
    } else {
      let snapshot: Map<string, number>
      if (loadedOnly && !this.workspaceRecencySnapshot) {
        // Incidental loaded-cache read before any explicit baseline:
        // use the current ranks for this call only — never freeze a
        // partial snapshot that later live refreshes would inherit.
        snapshot = recencyRank
      } else if (snapshotDue && epochAtStart === this.host.harnessEpoch) {
        this.workspaceRecencySnapshot = new Map(recencyRank)
        snapshot = this.workspaceRecencySnapshot
      } else {
        // Not due, or a stale-scope completion: keep the current frozen
        // snapshot untouched (fall back to this call's ranks only when
        // no snapshot exists yet, without freezing them).
        snapshot = this.workspaceRecencySnapshot ?? recencyRank
      }
      views.sort((a, b) => {
        const da = demotedOf(a.workspaceId)
        const db = demotedOf(b.workspaceId)
        if (da !== db) return da - db
        return (snapshot.get(b.workspaceId) ?? 0) - (snapshot.get(a.workspaceId) ?? 0)
      })
    }
    return views
  }
  pushWorkspaceFrame(frame: any): void { for (const queue of this.host.workspaceQueues) queue.push(frame) }
}
