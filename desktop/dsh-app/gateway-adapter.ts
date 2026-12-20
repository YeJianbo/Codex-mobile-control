/**
 * CMC gateway transport for the forked DeepSeek Harness web client.
 *
 * Installed as `window.__DSH_TRANSPORT__.rpc` before the app entry runs
 * (see preview-server.mjs injection order). This is the upstream-documented
 * seam: "Already decoded logical RPC carrier. When present it replaces the
 * HTTP caller outright" (@deepseek-ai/dsh-client-connection ClientTransportHooks).
 * No DSH Host is started: session/*, commands/* and subagents/* logical RPC
 * endpoints are served from the Codex Mobile Control gateway over the
 * Electron main-process bridge (window.dshChat: ws ticket + allowlisted
 * GETs; the long-lived token never reaches the page), and logical streams
 * (session/control, session/follow, $events) are synthesized from the same
 * gateway WebSocket the web console uses (thread.focus, turn.start,
 * turn.interrupt only).
 * Backend ownership is selected before dispatch. Domain modules share this
 * renderer’s state, queues and event ordering through the transport.
 */
import { TerminalBackend } from './adapter/terminal.ts'
import { convertEvent } from './adapter/event-converter.ts'
import { hostBus } from './host-bus'
import { RuntimeMetricsTracker } from './runtime-metrics-data.ts'
import { bridge, fail, str, workspaceDisplayPath, workspacePathKey, numTime, readStorage, writeStorage } from './adapter/bridge.ts'
import type { RpcResult } from './adapter/bridge.ts'
import { installFilePreview, installSettingsRelay } from './adapter/attachments.ts'
import { LOCAL_AGENT_HARNESSES, unwrapArgs, GLOBAL_ACTIONS } from './adapter/actions.ts'
import { FrameQueue, ThreadState } from './adapter/session-state.ts'
import { GatewayEventCursor } from './adapter/gateway-cursor.ts'
import { WsReconnectPolicy } from './adapter/reconnect-policy.ts'
import { SubagentReceiptLedger } from './adapter/subagent-receipt.ts'
import { SessionTailHub } from './session-tail.mjs'
import { PromptDelivery } from './adapter/prompt-delivery.ts'
import { NativeBackend } from './adapter/native-backend.ts'
import { CodexBackend } from './adapter/codex-backend.ts'
import { AgentBackend } from './adapter/agent-backend.ts'
import { WorkspaceCatalog } from './adapter/workspace-catalog.ts'
import { SidebarIndex } from './adapter/sidebar-index.ts'
import { ModelCatalog } from './adapter/model-catalog.ts'
import { SessionFrames } from './adapter/session-frames.ts'
import { SessionHistory } from './adapter/session-history.ts'
import { SubagentCatalog } from './adapter/subagent-catalog.ts'
import { SessionGoals } from './adapter/session-goals.ts'
import { dispatchDirect } from './adapter/endpoint-backend.ts'
import { dispatchGateway } from './adapter/rpc-routes.ts'
import { workspaceFiles, officeKit } from './adapter/rpc-workspace-files.ts'

/**
 * The ONLY parent identity a remote-MCP explicit-open grant may attach to:
 * the gateway's remote-parent scope `gemini-remote:<64 hex>` (the same
 * strict shape CrossHarnessTasks.remoteMcpTasks selects on). Any other
 * unresolvable parent — an ordinary orphan row, a forged event detail, a
 * missing parent — gets no grant and keeps the fail-closed old rule.
 */
const REMOTE_MCP_PARENT_RE = /^gemini-remote:[0-9a-f]{64}$/

export class GatewayTransport {
  readonly prompts = new PromptDelivery(this)
  readonly native = new NativeBackend(this)
  readonly codex = new CodexBackend(this)
  readonly agent = new AgentBackend(this)
  readonly workspace = new WorkspaceCatalog(this)
  readonly sidebar = new SidebarIndex(this)
  readonly models = new ModelCatalog(this)
  readonly frames = new SessionFrames(this)
  readonly history = new SessionHistory(this)
  readonly children = new SubagentCatalog(this)
  readonly goals = new SessionGoals(this)

  ws = null;
  // Socket identity that actually received gateway `connected`. Only its
  // close may start a fresh reconnect backoff chain; handshake failures are
  // already advanced by scheduleWsReconnect's catch chain.
  connectedWs = null;
  // Date.now() when the current socket received gateway `connected`.
  // Only a socket that survives the stability window (30s, past one
  // server heartbeat cycle) resets the reconnect backoff; a socket that
  // dies seconds after connecting is a failed attempt, so a flapping
  // gateway escalates 800ms -> 30s and exhausts instead of hot-looping
  // on the first delay forever (each cycle also replays events and
  // re-syncs followed sessions, which saturates the renderer).
  connectedAt: number | undefined;
  wsReconnectTimer;
  // Reconnect backoff policy (bounded chain + stability window); see
  // adapter/reconnect-policy.ts. A transient close keeps the $events
  // queues registered (last valid snapshot stays on screen); only
  // exhaustion of the bounded chain fails them.
  wsReconnect = new WsReconnectPolicy();
  connecting = null;
  // Gateway WS replay cursor (single last sendable eventId, scoped to
  // the ticket identity); see adapter/gateway-cursor.ts.
  eventCursor = new GatewayEventCursor();
  threads = /* @__PURE__ */ new Map();
  // taskId -> childId bindings learned from cross-harness tool receipts
  // (the start receipt predates the binding): lets a later child-state
  // dispatch reach the creation card, which only knows its taskId.
  subagentTaskChildren = /* @__PURE__ */ new Map();
  // Per-state itemId -> text rendered by already-finished turns (live
  // in the adapter only; the session state itself is unchanged). The
  // per-turn textByItem map is cleared when a turn opens, which used to
  // erase the proof that a previous turn's public item was already
  // published — a late history-form snapshot of it then appended again
  // into whatever turn was open when it landed.
  settledTextByItem = new WeakMap<ThreadState, Map<string, string>>();
  // childId -> latest authoritative live task state ('starting' | 'running'),
  // learned from live receipts, task polls and running thread rows. The
  // catalog/summary classification consults it so a child that is still
  // starting (its thread row is not 'running' yet, so the gateway running
  // scope omits it) is listed as an active child instead of falling into
  // the finished-history window — and the header counts it as live rather
  // than falling back to the finished-history total. Terminal states
  // delete the entry; history replay never writes it.
  childLiveStates = /* @__PURE__ */ new Map();
  // Structured terminal subagent receipts already merged (see
  // adapter/subagent-receipt.ts): duplicates and expired receipts are
  // dropped before they can flip a finished subagent card.
  subagentReceipts = new SubagentReceiptLedger();
  // Explicit-open grants for remote-MCP task sessions (@cmc/huddle
  // 「远程 MCP 任务」clicked one session): sessionId -> its own harness.
  // Remote delegates hang off the strict virtual parent identity
  // gemini-remote:<64 hex> with no chat thread, so the parent-recursion
  // scope rule can never pass for them. A grant is recorded only after
  // the child row resolves AND its parent field matches that identity
  // exactly (handleRemoteMcpOpen — ordinary orphans never qualify), and
  // scopeVisible additionally requires the row's own harness to be the
  // current scope — a grant alone never makes a session visible across
  // harnesses, and a real parent keeps the old rule. Bounded FIFO (32).
  explicitRemoteOpens = /* @__PURE__ */ new Map<string, string>();
  // Bumped on every harness scope change so an in-flight search captured
  // under the previous scope can be recognised as stale even after
  // switching away and back to the same harness id.
  harnessEpoch = 0;
  currentHarness;
  harnessMemory = /* @__PURE__ */ new Map();
  pendingMembers = /* @__PURE__ */ new Map();
  pendingWorkspaceOf = /* @__PURE__ */ new Map();
  states = /* @__PURE__ */ new Map();
  // localId -> state
  byRealId = /* @__PURE__ */ new Map();
  pendingCreates = /* @__PURE__ */ new Map();
  remoteAccessQueues = /* @__PURE__ */ new Set<FrameQueue<any>>();
  pendingByRequest = /* @__PURE__ */ new Map();
  pendingByRequestAt = /* @__PURE__ */ new Map();
  harnessApplyInFlight = null;
  private readonly terminal = new TerminalBackend(async sessionId => {
    const state = this.resolve(sessionId)
    if (!await this.assertSessionInScope(state)) return null
    return workspaceDisplayPath(state.cwd || this.threads.get(state.realId)?.projectPath || this.pendingCreates.get(sessionId)?.cwd)
  })
  workspaceQueues = /* @__PURE__ */ new Set<FrameQueue<any>>();
  // sessionStatus/follow queues (read/unread menu state): baseline items
  // are synthesized from gateway thread rows, mark calls push updates.
  readingQueues = /* @__PURE__ */ new Set<FrameQueue<any>>();
  eventQueues = /* @__PURE__ */ new Set<FrameQueue<any>>();
  controlQueues = /* @__PURE__ */ new Set<FrameQueue<any>>();
  metrics = new RuntimeMetricsTracker();
  // Live events held while a Codex follow reconciles history: subscribe +
  // history fetch run under the hold so the fetched window converts in
  // authoritative order first; held events replay after it (deduped by the
  // existing completion/turn guards) instead of converting live-first
  // into a half-loaded journal.
  liveHoldQueues = new Map<string, Array<{ event: any; source: 'gateway' | 'local' }>>();
  // Passive tail tap for @cmc/huddle split panels: observes the same
  // onGatewayEvent funnel (post-suppression) without owning any upstream
  // subscription; releasing a tail subscriber never touches followQueues
  // or the local subscribe sets above.
  tailHub = new SessionTailHub();
  private interactionListeners = new Set<(event: any) => void>()
  localDeltaPromise;
  stateFor(localId) {
    let state = this.states.get(localId);
    if (!state) {
      state = new ThreadState(localId, this.pendingCreates.has(localId) ? localId : localId);
      this.states.set(localId, state);
      this.byRealId.set(state.realId, state);
    }
    return state;
  }
  resolve(localId) {
    return this.states.get(localId) ?? this.byRealId.get(localId) ?? this.stateFor(localId);
  }
  // Events for a just-created session can race ahead of the create /
  // thread.started receipt that binds the pending local id to the real
  // thread id. Those events convert into a throwaway state keyed by the
  // real id (resolve() cannot know the binding yet); when the binding
  // lands, fold that orphan's converted log into the bound state — and
  // replay it to the bound state's follow queues — instead of stranding
  // the messages in a state nobody reads again.
  adoptOrphanState(state, realId) {
    const orphan = this.byRealId.get(realId) ?? this.states.get(realId);
    if (!orphan || orphan === state) return;
    for (const queue of orphan.followQueues) state.followQueues.add(queue);
    orphan.followQueues.clear();
    for (const fp of orphan.histFp) state.histFp.add(fp);
    if (!state.events.length && orphan.events.length) {
      state.events = orphan.events;
      state.seq = orphan.seq;
      state.turn = orphan.turn;
      state.step = orphan.step;
      state.turnOpen = orphan.turnOpen;
      state.gatewayTurnId = orphan.gatewayTurnId;
      state.turnHasUser = orphan.turnHasUser;
      state.stepOpen = orphan.stepOpen;
      state.blocks = orphan.blocks;
      state.tools = orphan.tools;
      state.textByItem = orphan.textByItem;
      const orphanSettled = this.settledTextByItem.get(orphan);
      if (orphanSettled?.size) this.settledTextByItem.set(state, new Map(orphanSettled));
      state.originEvents = orphan.originEvents;
      state.headerEmitted = orphan.headerEmitted;
      state.streamRev = orphan.streamRev;
      state.attempt = orphan.attempt;
      state.lastUserTime = orphan.lastUserTime;
      state.clockMs = orphan.clockMs;
      state.lastTurnCompleted = orphan.lastTurnCompleted;
      if (!state.derivedTitle && orphan.derivedTitle) state.derivedTitle = orphan.derivedTitle;
      if (orphan.settledAtMs > state.settledAtMs) state.settledAtMs = orphan.settledAtMs;
      state.turnStartMs = orphan.turnStartMs;
      state.stats = orphan.stats;
      for (const [callId, entry] of orphan.callIndex) if (!state.callIndex.has(callId)) state.callIndex.set(callId, entry);
      for (const ev of state.events) {
        if (ev.type !== "user/message" || ev.data?.source?.rpcId) continue;
        const parts = Array.isArray(ev.data?.content) ? ev.data.content : [];
        const text = parts.filter((p) => p?.type === "text").map((p) => str(p.text)).join("\n");
        const echoIndex = state.pendingEchoes.findIndex((e) => e.text === text);
        if (echoIndex >= 0) ev.data.source = { ...ev.data.source, rpcId: state.pendingEchoes.splice(echoIndex, 1)[0].requestId };
      }
      for (const queue of state.followQueues) for (const ev of state.events) queue.push({ type: "event", event: ev });
    }
    if (orphan.localId === realId) {
      if (this.states.get(orphan.localId) === orphan) this.states.delete(orphan.localId);
      if (this.byRealId.get(realId) === orphan) this.byRealId.delete(realId);
    }
  }
  // Scoped Remote methods inject the agent identity as the address parameter
  // itself (a bare SessionId string), while direct methods carry the
  // SessionAddress object — accept both shapes.
  addressId(args) {
    if (typeof args?.address === "string") return args.address;
    return str(args?.address?.childSessionId || args?.address?.sessionId || args?.sessionId || args?.agentId || "");
  }
  constructor() {
    const stored = readStorage('cmc.dsh.harness')
    if (stored) this.currentHarness = stored
    try {
      const parsed = JSON.parse(readStorage('cmc.dsh.harness.memory') || '{}')
      if (parsed && typeof parsed === 'object') for (const [k, v] of Object.entries(parsed)) this.harnessMemory.set(k, v as any)
    } catch { /* memory starts empty */ }
    try {
      const savedOrder = JSON.parse(readStorage('cmc.dsh.workspace-order') || '[]')
      if (Array.isArray(savedOrder)) this.workspace.workspaceOrder = savedOrder.filter((id) => typeof id === 'string' && id)
    } catch { /* no saved workspace order */ }
    try {
      const savedOpened = JSON.parse(readStorage('cmc.dsh.workspace-opened') || '{}')
      if (savedOpened && typeof savedOpened === 'object') for (const [k, v] of Object.entries(savedOpened)) if (typeof v === 'number' && Number.isFinite(v)) this.workspace.workspaceOpenedAt.set(k, v)
    } catch { /* no saved workspace opens */ }
    try {
      const savedTitles = JSON.parse(readStorage('cmc.dsh.workspace-titles') || '{}')
      if (savedTitles && typeof savedTitles === 'object' && !Array.isArray(savedTitles)) for (const [k, v] of Object.entries(savedTitles)) if (typeof v === 'string' && v.trim()) this.workspace.workspaceTitles.set(k, v)
    } catch { /* no saved workspace titles */ }
    if (typeof window !== 'undefined') {
      window.addEventListener('cmc:harness-change', (event: any) => {
        const id = str(event?.detail?.harness || '')
        if (id) void this.applyHarness(id)
      })
      // Durable mirror seeding lands async (IPC store): adopt the seeded
      // drag order and, if a baseline already went out, correct it once
      // with an order frame. With no manual order, recovered open stamps
      // correct once via an explicit replace (which refreezes the recency
      // snapshot with them). Unchanged/corrupt payloads and stale-scope
      // completions push nothing and leave the current snapshot alone.
      // Live thread refreshes never re-read this.
      window.addEventListener('cmc:settings-seeded', () => {
        const { orderChanged, openedChanged, titlesChanged } = this.workspace.rereadPersistedWorkspaceOrder()
        if (!this.workspaceQueues.size) return
        if (orderChanged && this.workspace.workspaceOrder.length) {
          this.workspace.pushWorkspaceFrame({ type: 'order', workspaceIds: [...this.workspace.workspaceOrder] })
          return
        }
        if (!openedChanged && !titlesChanged) return
        const epoch = this.harnessEpoch
        void (async () => {
          const views = await this.workspace.workspaces(false, true).catch(() => null)
          if (!views || epoch !== this.harnessEpoch || !this.workspaceQueues.size) return
          this.workspace.pushWorkspaceFrame({
            type: 'replace',
            value: { items: views, archivedSessionIds: [...this.workspace.archivedSessions], pinnedSessionIds: this.workspace.gatewayPinnedSessions() },
          })
        })()
      })
      // @cmc/huddle remote-MCP explicit opens: resolve the clicked child
      // row (and its parent) on demand — one include read for the selected
      // session only, never a history sweep — then record the bounded
      // same-harness grant when the parent proves virtual. The ack lets
      // the plugin dispatch the ordinary cmc:open-session afterwards.
      window.addEventListener('cmc:remote-mcp-open', (event: any) => {
        void this.handleRemoteMcpOpen(event?.detail || {})
      })
      // Sidebar project expansion/more requests from the workspace browser
      // patch: fetch that project's own prefix page on demand only.
      window.addEventListener('cmc:project-expand', (event: any) => {
        const path = str(event?.detail?.path || '')
        if (path && path.length <= 4096) void this.sidebar.ensureProjectPage(path, 5)
      })
      window.addEventListener('cmc:project-more', (event: any) => {
        const path = str(event?.detail?.path || '')
        const limit = Number(event?.detail?.limit)
        if (path && path.length <= 4096 && Number.isFinite(limit) && limit > 0) void this.sidebar.ensureProjectPage(path, Math.min(Math.ceil(limit), 20000))
      })
      // Tool card expanded without details (deferred history placeholder):
      // fetch only that call's full events on demand (see onToolDetailRequest).
      window.addEventListener('cmc:tool-detail', (event: any) => {
        const callId = str(event?.detail?.callId || '')
        if (callId) void this.frames.onToolDetailRequest(callId).catch(() => undefined)
      })
      // Subagent catalog "load earlier" from the ui-subagent menu patch:
      // appends the next finished page for the already-open parent only.
      window.addEventListener('cmc:subagent-more', (event: any) => {
        const parentSessionId = str(event?.detail?.parentSessionId || '')
        const state = parentSessionId ? this.byRealId.get(parentSessionId) : undefined
        if (state) void this.children.fetchSubagentHistory(state, true).then(() => this.frames.pushControlProjection(state))
      })
    }
  }
  persistHarnessMemory(): void {
    writeStorage('cmc.dsh.harness.memory', JSON.stringify(Object.fromEntries(this.harnessMemory)))
  }
  rememberHarnessSession(harness: string | undefined, sessionId: string): void {
    if (!harness || !sessionId) return
    const entry = { ...(this.harnessMemory.get(harness) || {}), sessionId }
    this.harnessMemory.set(harness, entry)
    this.persistHarnessMemory()
    const row = this.threads.get(sessionId)
    if (row?.projectPath && !row.subagent) {
      this.workspace.workspaceOpenedAt.set(workspacePathKey(String(row.projectPath)), Date.now())
      writeStorage('cmc.dsh.workspace-opened', JSON.stringify(Object.fromEntries(this.workspace.workspaceOpenedAt)))
    }
  }
  harnessMatches(row: any): boolean {
    // Strict ordinary-row ownership: a missing harness field is not a
    // pass (rows without provenance leaked across scopes).
    return !!this.currentHarness && !!row?.harness && String(row.harness) === this.currentHarness
  }
  // Single scope rule for lists/search/broadcasts/opens: ordinary rows
  // belong to their own harness; subagent rows belong only through their
  // parent session, and only while that parent is in scope. Unknown
  // parents fail closed here (direct opens resolve metadata first).
  scopeVisible(row: any): boolean {
    if (!row) return false
    const parentId = row.subagent?.parentThreadId ? String(row.subagent.parentThreadId) : ''
    if (parentId) {
      const parent = this.threads.get(parentId)
      if (parent) return this.scopeVisible(parent)
      // Unresolvable parent: fail closed under the old rule EXCEPT for a
      // session the user explicitly opened from the remote-MCP list under
      // the strict remote-parent identity (handleRemoteMcpOpen grants
      // only /^gemini-remote:[0-9a-f]{64}$/ parents — ordinary orphans and
      // forged details never reach the grant map). The grant additionally
      // requires the row's own harness to match the current scope, so
      // visibility in another harness's scope is unchanged.
      return REMOTE_MCP_PARENT_RE.test(parentId)
        && this.harnessMatches(row)
        && this.explicitRemoteOpens.get(String(row.id)) === String(row.harness || '')
    }
    // Subagent metadata without a resolvable parent (guardian review rows
    // carry subagent={} and no parentThreadId): never an ordinary row.
    // Parented subagents resolve through their parent above, and the
    // explicit remote-MCP grant path only exists inside the parentId
    // branch, so legitimate explicit opens are unaffected.
    if (row.subagent) return false
    return this.harnessMatches(row)
  }
  // One explicit remote-MCP open: resolve the selected child row through
  // the existing bounded include read, then decide from THAT row's parent
  // field alone — only the strict gemini-remote virtual parent identity
  // earns a grant, and it is never include-fetched (it is not a thread).
  // A resolved real parent keeps the old parent-scope rule; any other
  // parent (ordinary orphan, missing, or forged detail) gets no grant.
  // Always acks (never throws).
  private async handleRemoteMcpOpen(detail: any): Promise<void> {
    const sessionId = str(detail?.sessionId || '')
    const harness = str(detail?.harness || '')
    const requestId = str(detail?.requestId || '')
    const ack = (ok: boolean, error = '') => {
      try {
        if (requestId) hostBus().emit('cmc:remote-mcp-open-ack', {
          sessionId, harness, requestId, ok, ...(error ? { error } : {}),
        })
      } catch { /* ack is best-effort; the plugin still tries the open */ }
    }
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId) || !harness || harness.length > 40) { ack(false, 'invalid-open'); return }
    await this.sidebar.ensureThreadRow(sessionId, true).catch(() => {})
    const row = this.threads.get(sessionId)
    if (!row) { ack(false, 'row-not-found'); return }
    const parentId = row.subagent?.parentThreadId ? String(row.subagent.parentThreadId) : ''
    if (parentId && this.threads.has(parentId)) { ack(false, 'parent-resolved'); return }
    if (!REMOTE_MCP_PARENT_RE.test(parentId)) { ack(false, 'parent-not-remote'); return }
    if (String(row.harness || '') !== harness) { ack(false, 'harness-mismatch'); return }
    this.explicitRemoteOpens.delete(sessionId)
    this.explicitRemoteOpens.set(sessionId, harness)
    while (this.explicitRemoteOpens.size > 32) {
      const oldest = this.explicitRemoteOpens.keys().next().value
      if (oldest === undefined) break
      this.explicitRemoteOpens.delete(oldest)
    }
    if (this.scopeVisible(row) && !this.sidebar.announcedSessions.has(sessionId)) this.frames.emitAdded(row)
    ack(true)
  }
  async assertSessionInScope(state: ThreadState): Promise<boolean> {
    const pending = this.pendingCreates.get(state.localId)
    if (pending) return pending.harness ? pending.harness === this.currentHarness : false
    let row = this.threads.get(state.realId)
    if (!row?.harness && !row?.subagent) {
      await this.sidebar.ensureThreadRow(state.realId, true).catch(() => {})
      row = this.threads.get(state.realId)
    }
    // Unknown persistent sessions fail closed: resolve() mints a local
    // state for any id, so a missing gateway row is not evidence of scope.
    if (!row) return false
    const parentId = row.subagent?.parentThreadId ? String(row.subagent.parentThreadId) : ''
    if (parentId && !this.threads.has(parentId)) {
      await this.sidebar.ensureThreadRow(parentId, true).catch(() => {})
      row = this.threads.get(state.realId) || row
    }
    return this.scopeVisible(row)
  }
  async publishHarnessCatalog(epochAtStart = this.harnessEpoch): Promise<void> {
    const catalog = await this.models.modelCatalogData().catch(() => null)
    if (!catalog) return
    // A switch that landed during the catalog fetch supersedes this
    // publish; its own apply publishes the winning current id.
    if (epochAtStart !== this.harnessEpoch) return
    if (!this.currentHarness) {
      const preferred = catalog.harnessItems.find((i: any) => i.id === 'codex' && i.available) || catalog.harnessItems.find((i: any) => i.available)
      if (preferred) {
        // Cold start with no stored harness: merely recording the
        // preferred id publishes the switcher but never bootstraps the
        // scope. Streams that baselined before this point already
        // emitted an empty scope (no harness matched), and page-external
        // pinned rows never arrive until some later activity. Delegate
        // to a real apply so the page fetch, pin fill, summary restore
        // and workspace replace all run for the chosen scope; its
        // closing publish writes catalog + storage and dispatches.
        await this.applyHarness(preferred.id).catch(() => false)
        return
      }
    }
    const payload = { current: this.currentHarness, items: catalog.harnessItems }
    writeStorage('cmc.dsh.harness.catalog', JSON.stringify(payload))
    // Catalog and selected-id storage are written together so overlapped
    // publishes can never leave them naming different harnesses.
    writeStorage('cmc.dsh.harness', this.currentHarness || '')
    hostBus().emit('cmc:harness', payload)
  }
  private prunePendingRequests(): void {
    const now = Date.now()
    for (const [reqId, at] of this.pendingByRequestAt) {
      if (now - at > 30000) { this.pendingByRequest.delete(reqId); this.pendingByRequestAt.delete(reqId) }
    }
  }
  private applyHarness(id: string): Promise<boolean> {
    if (!id) return Promise.resolve(true)
    // Same target already applying: coalesce onto its promise.
    if (this.harnessApplyInFlight?.id === id) return this.harnessApplyInFlight.promise
    if (id === this.currentHarness && !this.harnessApplyInFlight) {
      return this.publishHarnessCatalog().then(() => true)
    }
    // Latest intent wins immediately: bump epoch (in-flight older applies
    // abort at their next await), then start this target's load without
    // waiting for the previous harness's fetches/emits to settle.
    const epoch = ++this.harnessEpoch
    if (this.models.catalogCache?.harnessItems?.length) {
      const payload = {current: id, items: this.models.catalogCache.harnessItems}
      writeStorage('cmc.dsh.harness.catalog', JSON.stringify(payload))
      writeStorage('cmc.dsh.harness', id)
      hostBus().emit('cmc:harness', payload)
    }
    const promise = this.applyHarnessNow(id, epoch).finally(() => {
      if (this.harnessApplyInFlight?.epoch === epoch) this.harnessApplyInFlight = null
    })
    this.harnessApplyInFlight = {id, epoch, promise}
    return promise
  }
  private async applyHarnessNow(id: string, epoch: number): Promise<boolean> {
    if (epoch !== this.harnessEpoch) return false
    this.prunePendingRequests()
    if (this.pendingByRequest.size) {
      writeStorage('cmc.dsh.harness', this.currentHarness || '')
      hostBus().emit('cmc:harness', { current: this.currentHarness, rejected: id })
      return false
    }
    if (id !== 'deepseek' && this.native.nativeMode) await this.native.exitNativeMode()
    // Teardown also covers a handshake still in flight for the scope
    // being left: exiting invalidates its token synchronously, so its
    // late outcome can neither adopt a stray connection nor toast a
    // failure for a scope that is no longer current.
    if (id !== 'codex' && (this.codex.localCodexMode || this.codex.localCodexEnterToken)) await this.codex.exitLocalCodexMode()
    if ((this.agent.localAgentMode && this.agent.localAgentHarness !== id) || (this.agent.localAgentEnterToken && this.agent.localAgentEnterHarness !== id)) await this.agent.exitLocalAgentMode()
    // A newer switch may have landed while exits were in flight: this
    // apply is superseded and must not overwrite currentHarness.
    if (epoch !== this.harnessEpoch) return false
    const previousHarness = this.currentHarness
    this.currentHarness = id
    writeStorage('cmc.dsh.harness', id)
    this.sidebar.threadsAt = 0
    this.sidebar.sidebarRevision = undefined
    this.sidebar.sidebarRevisionScope = undefined
    // End other-scope follow streams now, but keep their summaries in the
    // client store until the new scope's page is ready: the restore stage
    // below removes + re-adds + replaces the workspace snapshot in one
    // synchronous batch. Clearing summaries here blanked the sidebar for
    // the whole target fetch and flickered on failure/quick switch-back.
    for (const row of this.threads.values()) {
      if (!this.scopeVisible(row) && this.sidebar.announcedSessions.has(String(row.id))) {
        const stale = this.byRealId.get(String(row.id))
        if (stale) { for (const q of stale.followQueues) q.close(); stale.followQueues.clear() }
      }
    }
    // Native deepseek scope: enter the Host passthrough before any page
    // read. A failed enter rejects the switch with the Host's readable
    // message instead of silently serving gateway deepseek rows, and no
    // prompt can be in flight here (the pending check above), so leaving
    // native mode never orphans a send.
    let nativePage: { rows: any[]; hasMore: boolean } | undefined
    let nativeFailure: { code: string; message: string } | undefined
    let pageAsOf = 0
    if (id === 'deepseek' && this.native.nativeBridgeAvailable()) {
      const entered = await this.native.ensureNativeMode()
      if (epoch !== this.harnessEpoch) { if (entered.ok) await this.native.exitNativeMode(); return false }
      if (!entered.ok) nativeFailure = entered
      else {
        pageAsOf = Date.now()
        const listed = await this.native.nativeCallOrFail('sessions', {})
        if (epoch !== this.harnessEpoch) { await this.native.exitNativeMode(); return false }
        if (listed.ok === false) nativeFailure = listed
        else nativePage = { rows: this.native.mergeNativeSessions(listed.value), hasMore: false }
      }
    }
    // Local Codex scope: enter the sidecar before any page read. Unlike the
    // native deepseek scope, a failed enter/list falls back to the gateway
    // Codex scope (same sessions, a supported entry) with a visible error;
    // once entered, local send failures never fall back (see call()).
    let localPage: { rows: any[]; hasMore: boolean } | undefined
    if (id === 'codex' && this.codex.localCodexBridgeAvailable()) {
      const entered = await this.codex.ensureLocalCodexMode()
      // Stale enter: only clean up the exact episode this apply adopted,
      // and only when no newer apply has claimed the codex scope (a
      // newer codex apply may share this episode through a coalesced
      // handshake). Otherwise the connection belongs to the new scope.
      if (epoch !== this.harnessEpoch) {
        if (entered.ok && entered.episode !== undefined && this.currentHarness !== 'codex') await this.codex.exitLocalCodexMode(entered.episode)
        return false
      }
      if (entered.ok) {
        const episode = entered.episode
        const listedAt = Date.now()
        pageAsOf = listedAt
        const listed = await this.codex.localCallOrFail('list', { limit: this.sidebar.threadsLimit })
        if (epoch !== this.harnessEpoch) {
          if (episode !== undefined && this.currentHarness !== 'codex') await this.codex.exitLocalCodexMode(episode)
          return false
        }
        if (listed.ok === true) {
          if (this.codex.localCodexEpisodeAlive(episode)) {
            localPage = { rows: this.codex.mergeLocalCodexRows(Array.isArray(listed.value?.threads) ? listed.value.threads : []), hasMore: listed.value?.hasMore === true }
          }
          // Episode superseded during the list (host exit / re-enter):
          // merge nothing from the stale reply; the gateway page below
          // serves this scope instead.
        } else if (this.codex.localCodexEpisodeAlive(episode)) {
          this.native.showNativeError(listed.message)
          await this.codex.exitLocalCodexMode(episode)
        }
        // A list failure from a superseded episode is neither shown nor
        // allowed to close the current connection.
      }
    }
    // Local AgentHost scopes: enter the sidecar before any page read. Like
    // Codex, a failed enter falls back to the gateway scope (same sessions,
    // a supported entry, no write attempted yet); once entered, list reads
    // come from the sidecar and write failures never fall back (see call()).
    let localAgentPage: { rows: any[]; hasMore: boolean } | undefined
    if (LOCAL_AGENT_HARNESSES.has(id) && this.agent.localAgentBridgeAvailable()) {
      const enteredAgent = await this.agent.ensureLocalAgentMode(id)
      if (epoch !== this.harnessEpoch) {
        if (enteredAgent.ok && enteredAgent.episode !== undefined && this.currentHarness !== id) await this.agent.exitLocalAgentMode(enteredAgent.episode, id)
        return false
      }
      if (enteredAgent.ok) {
        const episode = enteredAgent.episode
        const listedAt = Date.now()
        pageAsOf = listedAt
        const listed = await this.agent.localAgentCallOrFail('list', { limit: this.sidebar.threadsLimit })
        // Bail before the slow gateway merges below: a superseded apply
        // must not spend them, merge stale rows, or close a connection a
        // newer apply for this same harness (currentHarness === id, the
        // episode shared through a coalesced handshake) is using.
        if (epoch !== this.harnessEpoch) {
          if (episode !== undefined && this.currentHarness !== id) await this.agent.exitLocalAgentMode(episode, id)
          return false
        }
        if (listed.ok === true) {
          if (this.agent.localAgentEpisodeAlive(episode, id)) {
            // Merge gateway rows first so sidecar merges can enrich from
            // their subagent linkage instead of leaking children whose
            // binding metadata has not been learned in this instance yet.
            // The ordinary page and the running-children page are
            // independent reads: fetch them concurrently and await both
            // before the sidecar merge below. No ensureThreads() here:
            // in the local-agent scope it would re-list the sidecar page
            // `listed` already fetched (and its pinned read is a no-op
            // in this scope); the restore stage stamps threadsAt before
            // workspaces() reads the cache, and mergeLocalAgentRows
            // merges `listed` itself, so nothing is lost.
            await Promise.all([
              this.children.mergeGatewayAgentPage(epoch).catch(() => undefined),
              this.children.fetchRunningSubagents().catch(() => undefined),
            ])
            if (epoch !== this.harnessEpoch) {
              if (episode !== undefined && this.currentHarness !== id) await this.agent.exitLocalAgentMode(episode, id)
              return false
            }
            if (this.agent.localAgentEpisodeAlive(episode, id)) {
              localAgentPage = { rows: this.agent.mergeLocalAgentRows(Array.isArray(listed.value?.threads) ? listed.value.threads : [], listedAt), hasMore: listed.value?.hasMore === true }
            }
          }
        } else if (this.agent.localAgentEpisodeAlive(episode, id)) {
          this.native.showNativeError(listed.message)
          await this.agent.exitLocalAgentMode(episode, id)
        }
      }
    }
    let page: Awaited<ReturnType<GatewayTransport['sidebar']['fetchThreadRowsPage']>>
    const cachedCandidate = nativePage || localPage || localAgentPage ? undefined : this.sidebar.threadPageCache.get(id)
    // A cached page is not fresh evidence for settling an open projection:
    // refetch when any followed state still projects a live turn.
    const cachedPage = cachedCandidate && Date.now() - cachedCandidate.at < 60000
      && ![...this.byRealId.values()].some(st => st.running || st.turnOpen) ? cachedCandidate : undefined
    if (nativeFailure) {
      this.currentHarness = previousHarness
      this.harnessEpoch++
      writeStorage('cmc.dsh.harness', previousHarness || '')
      const items = this.models.catalogCache?.harnessItems
      if (items?.length) {
        writeStorage('cmc.dsh.harness.catalog', JSON.stringify({current: previousHarness, items}))
      }
      for (const row of this.threads.values()) {
        if (row.harness === previousHarness && !row.subagent && !this.sidebar.announcedSessions.has(String(row.id))) this.frames.emitAdded(row)
      }
      this.workspace.syncPinnedSessions()
      hostBus().emit('cmc:harness', { current: previousHarness, rejected: id, nativeError: nativeFailure.message })
      return false
    }
    if (nativePage) {
      page = nativePage
    } else if (localPage || localAgentPage) {
      page = localPage || localAgentPage as { rows: any[]; hasMore: boolean }
    } else if (cachedPage) {
      pageAsOf = cachedPage.at
      page = {
        rows: cachedPage.ids.map(rowId => this.threads.get(rowId)).filter(Boolean),
        hasMore: cachedPage.hasMore,
        ...(cachedPage.sidebarRevision ? {sidebarRevision: cachedPage.sidebarRevision} : {}),
      }
    } else {
      try {
        pageAsOf = Date.now()
        const fetchPromise = this.sidebar.fetchThreadRowsPage(this.sidebar.threadsLimit, id, undefined, true)
        this.sidebar.pageFetchPromise = fetchPromise
        try {
          page = await fetchPromise
        } finally {
          if (this.sidebar.pageFetchPromise === fetchPromise) this.sidebar.pageFetchPromise = undefined
        }
      } catch {
        if (epoch !== this.harnessEpoch) return false
        this.currentHarness = previousHarness
        this.harnessEpoch++
        writeStorage('cmc.dsh.harness', previousHarness || '')
        const items = this.models.catalogCache?.harnessItems
        if (items?.length) {
          writeStorage('cmc.dsh.harness.catalog', JSON.stringify({current: previousHarness, items}))
        }
        for (const row of this.threads.values()) {
          if (row.harness === previousHarness && !row.subagent && !this.sidebar.announcedSessions.has(String(row.id))) this.frames.emitAdded(row)
        }
        this.workspace.syncPinnedSessions()
        hostBus().emit('cmc:harness', { current: previousHarness, rejected: id })
        return false
      }
    }
    if (epoch !== this.harnessEpoch) return false
    this.sidebar.mergeThreadRows(page.rows)
    this.sidebar.convergePageRows(page.rows, pageAsOf || undefined)
    if (!cachedPage || Date.now() - cachedPage.at >= 60000) {
      this.sidebar.threadPageCache.set(id, {ids: page.rows.map(row => String(row.id)), at: Date.now(), hasMore: page.hasMore, sidebarRevision: page.sidebarRevision})
    }
    this.workspace.syncPinnedSessions()
    this.sidebar.threadsHasMore = page.hasMore
    this.sidebar.sidebarRevision = page.sidebarRevision
    this.sidebar.sidebarRevisionScope = page.sidebarRevision ? this.sidebar.deltaScopeKey(this.sidebar.threadsLimit, id) : undefined
    this.sidebar.threadsAt = Date.now()
    // Pinned rows outside the recency page (local scopes) merge here so
    // the restore below announces them with the rest of the scope.
    const pinnedRows = await this.workspace.ensureScopePinnedRows(epoch, true).catch(() => [] as any[])
    if (epoch !== this.harnessEpoch) return false
    // Restore summaries for the bounded page of the new scope (cached or
    // freshly fetched): rows removed by a previous scope switch have no
    // client summary until re-added, even when the cache already held them.
    // Bound/opened sessions and subagent lineage rows ride along; other
    // cached rows stay silent until searched or opened, and rows the
    // client never announced need no removed frame.
    try {
      const emitIds = new Set<string>(page.rows.map(row => String(row.id)))
      for (const row of pinnedRows) emitIds.add(String(row.id))
      // Per-project pages fetched on expand ride along in their own scope:
      // switching back restores their summaries without a re-expand click.
      for (const entry of this.sidebar.projectPages.values()) {
        if (entry.harness !== id) continue
        for (const pid of entry.ids) emitIds.add(pid)
      }
      for (const row of this.threads.values()) {
        if (row.subagent || this.byRealId.has(String(row.id))) emitIds.add(String(row.id))
      }
      // Compute the replacement workspace snapshot BEFORE emitting any
      // removal, so removals + additions + replace go out back-to-back
      // with no await between them (one synchronous swap, no blank gap).
      const views = await this.workspace.workspaces(false, true).catch(() => [] as any[])
      if (epoch !== this.harnessEpoch) return false
      for (const row of this.threads.values()) {
        if (row?.harness && String(row.harness) !== id && !row.subagent && this.sidebar.announcedSessions.has(String(row.id))) {
          this.frames.emitFrame({ type: 'emit', event: 'api-session/removed', args: [row.id] })
          this.sidebar.announcedSessions.delete(String(row.id))
        }
      }
      for (const rid of emitIds) {
        const row = this.threads.get(rid)
        if (!row || !this.scopeVisible(row)) continue
        if (!this.sidebar.announcedSessions.has(rid)) this.frames.emitAdded(row)
        // The client drops the projection store with a removed summary;
        // re-seed rows for sessions that stay bound across the switch.
        const restoredState = this.byRealId.get(rid)
        if (restoredState) {
          // Re-seed projections only; token usage loads lazily when the
          // session is actually followed/opened, not for every bound
          // session on every switch.
          this.frames.pushControlProjection(restoredState)
        }
      }
      this.workspace.pushWorkspaceFrame({
        type: 'replace',
        value: { items: views, archivedSessionIds: [...this.workspace.archivedSessions], pinnedSessionIds: [...this.workspace.pinnedSessions] },
      })
      this.frames.emitFrame({ type: 'emit', event: 'llm/models-updated', args: [] })
    } catch { /* emit/workspace failures must not skip the catalog publish below */ }
    if (epoch !== this.harnessEpoch) return false
    await this.publishHarnessCatalog(epoch).catch(() => {})
    return true
  }
  private rememberGatewayEventId(event: any): void {
    this.eventCursor.remember(event?.eventId)
  }
  private gatewayEventCursorFor(scope: string): string | undefined {
    return this.eventCursor.forScope(scope)
  }
  async ensureSocket(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws
    if (this.connecting) { await this.connecting; return this.ws as WebSocket }
    this.connecting = (async () => {
      const { ticket, port, secure, gatewaySession } = await bridge().ticket()
      const url = new URL('/ws', `${secure ? 'wss' : 'ws'}://127.0.0.1:${port}`)
      if (ticket) url.searchParams.set('ticket', ticket)
      url.searchParams.set('device', 'Desktop DSH (CMC fork)')
      // Scope switch (endpoint or gatewaySession generation) clears the
      // cursor BEFORE the new socket exists, so neither the reconnect URL
      // nor any frame arriving afterwards can carry the previous scope's
      // eventId. URLSearchParams encodes the id legally (a raw '&'/'='
      // in an id must not split params). Preview or legacy mains without
      // a gatewaySession fall back to the endpoint identity alone.
      const scope = gatewaySession ? `${url.origin}#${gatewaySession}` : url.origin
      const lastEventId = this.gatewayEventCursorFor(scope)
      if (lastEventId) url.searchParams.set('lastEventId', lastEventId)
      const ws = new WebSocket(url)
      this.ws = ws
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const settle = (action: () => void) => { if (settled) return; settled = true; clearTimeout(timer); action() }
        const timer = setTimeout(() => settle(() => { try { ws.close() } catch { /* already closed */ } reject(new Error('gateway ws connect timeout')) }), 10000)
        ws.onmessage = (message) => {
          // A superseded socket must not feed the new scope: once a newer
          // socket owns this.ws, late frames from the old one are dropped
          // whole (no cursor write, no conversion).
          if (this.ws !== ws) return
          let event: any
          try { event = JSON.parse(String(message.data)) } catch { return }
          if (event.type === 'connected') {
            if (this.ws === ws) this.connectedWs = ws
            this.connectedAt = Date.now()
            settle(resolve)
            // Gateway (re)connected: with no complete catalog stamped
            // (startup degradation or an exhausted retry episode), start
            // a fresh bounded recovery now instead of waiting for the
            // backoff or a user-triggered read. A stamped complete cache
            // makes this a no-op.
            if (!this.models.catalogCache) {
              this.models.catalogRetryAttempt = 0
              if (this.models.catalogRetryTimer) { clearTimeout(this.models.catalogRetryTimer); this.models.catalogRetryTimer = undefined }
              void this.publishHarnessCatalog()
            }
            // (Re)connected: model choices may have moved on other clients
            // while the socket was down. Undated settings sync for followed
            // sessions only — updates the actual model without clobbering a
            // distinct explicit local next-turn pick.
            void this.sidebar.deltaRefresh()
            this.workspace.refreshLocalReading()
            for (const followed of this.byRealId.values()) {
              if (followed.followQueues.size > 0) {
                void this.models.syncThreadModelSettings(followed, null)
                void this.goals.syncCodexGoal(followed, true)
                if (followed.historyLoaded) void this.history.catchUpTail(followed).catch(() => undefined)
                for (const notify of this.interactionListeners) notify({type:'reconcile',threadId:followed.realId})
              }
            }
            return
          }
          // Record before dispatch: onGatewayEvent is fire-and-forget, and
          // a close racing its async conversion must still leave the
          // cursor at the last frame actually received. Local sidecar
          // events reach onGatewayEvent directly and never pass here, so
          // they cannot pollute the gateway cursor.
          if (event.type !== 'goal.changed') this.rememberGatewayEventId(event)
          void this.onGatewayEvent(event).catch(() => undefined)
        }
        ws.onerror = () => settle(() => reject(new Error('gateway ws connect failed')))
        ws.onclose = (event: any) => {
          // A close before 'connected' must settle the pending attempt —
          // otherwise ensureSocket() callers hang forever.
          settle(() => reject(new Error('gateway ws closed before connected')))
          // A superseded socket's late close must not tear down the new
          // scope: the queues, connectedWs and reconnect chain now belong
          // to the socket that replaced it. Only its own pending attempt
          // (settled above) is its to finish.
          if (this.ws !== ws) return
          const wasConnected = this.connectedWs === ws
          if (wasConnected) this.connectedWs = null
          if (this.ws === ws) this.ws = null
          const hadStreams = this.eventQueues.size > 0 || this.controlQueues.size > 0 || this.workspaceQueues.size > 0 || this.remoteAccessQueues.size > 0 || [...this.states.values()].some(st => st.followQueues.size > 0)
          // Transient drops (observed flap is peer_close/1006 seconds
          // after connect) must not fail the $events queues: failing them
          // makes the host tear down and reopen $events, whose background
          // pass replays every session and restarts the flicker cycle.
          // Keep queues registered and resume the same streams through the
          // bounded reconnect chain; exhaustion fails them for real.
          const livedMs = wasConnected && this.connectedAt !== undefined ? Date.now() - this.connectedAt : undefined
          if (wasConnected) this.connectedAt = undefined
          console.warn('[gateway-ws] closed', { code: event?.code, reason: event?.reason || '', wasConnected, hadStreams, attempt: this.wsReconnect.attempt, livedMs })
          if (hadStreams) {
            // Reset only when the socket proved stable; a short-lived
            // flap keeps the escalated attempt count (see connectedAt).
            if (wasConnected) this.wsReconnect.noteSocketClosed(livedMs)
            this.scheduleWsReconnect()
          }
        }
      })
    })()
    try { await this.connecting } catch (error) {
      // Ticket/main failures reject before any socket exists, so no
      // onclose will start the reconnect chain. Start it here when
      // streams are registered; a handshake close already scheduled
      // one from onclose, and scheduleWsReconnect's timer guard keeps
      // that single chain (no double-counted attempt).
      const hadStreams = this.eventQueues.size > 0 || this.controlQueues.size > 0 || this.workspaceQueues.size > 0 || this.remoteAccessQueues.size > 0 || [...this.states.values()].some(st => st.followQueues.size > 0)
      if (hadStreams) this.scheduleWsReconnect()
      throw error
    } finally { this.connecting = null }
    return this.ws as WebSocket
  }
  private scheduleWsReconnect(): void {
    if (this.wsReconnectTimer) return
    const delay = this.wsReconnect.nextDelay()
    if (delay === undefined) {
      // Real communication failure: the bounded chain is exhausted, so
      // fail the $events queues now (not on the first transient drop)
      // and start a fresh episode for the next subscription.
      for (const queue of this.eventQueues) queue.fail(new Error('gateway ws closed'))
      this.eventQueues.clear()
      return
    }
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = undefined
      if (this.ws && this.ws.readyState === WebSocket.OPEN) return
      void this.ensureSocket().catch(() => this.scheduleWsReconnect())
    }, delay)
  }
  async onGatewayEvent(event: any, source: 'gateway' | 'local' = 'gateway'): Promise<void> {
    // Terminal PTY output is not chat timeline content: forward it only
    // to native attach subscriptions for that gateway session.
    if (event.type === 'terminal.output') {
      this.terminal.output(event)
      return
    }
    const threadId = String(event.threadId || '')
    if (event.type === 'goal.changed') {
      const state = this.byRealId.get(threadId)
      if (state?.followQueues.size) void this.goals.syncCodexGoal(state, true)
      return
    }
    if (event.type === 'thread.read-state.changed' || event.type === 'turn.completed') this.workspace.refreshLocalReading()
    if (event.type === 'usage.updated' && threadId) {
      const st = this.byRealId.get(threadId)
      if (st && st.followQueues.size > 0) this.models.scheduleTokenFetch(st)
      return
    }
    if (threadId && (event.type === 'approval.requested' || event.type === 'approval.resolved' ||
        event.type === 'user.message' && event.questionReplyId || event.type === 'turn.completed' || event.type === 'turn.started')) {
      const desktop = String(event.approvalId || '').startsWith('desktop-question:')
      const localCodex = this.codex.localCodexOwnsThread(threadId)
      const state = this.byRealId.get(threadId)
      if (!(this.agent.localAgentActive() && state && this.agent.localAgentOwnsState(state)) &&
          (source === 'local' || !localCodex || desktop || event.questionReplyId)) {
        const frame = { ...event, local: source === 'local' && !desktop }
        for (const listener of this.interactionListeners) listener(frame)
      }
    }
    // While the local sidecar owns the Codex scope, the same native events
    // also arrive over the gateway socket (the gateway's own client sees
    // them on the shared app-server). Delivering both copies would append
    // every delta twice, so gateway-sourced Codex events are suppressed
    // here; local-sourced events always pass. Other harnesses unaffected.
    if (source === 'gateway' && this.codex.localCodexOwnsThread(threadId)) {
      // An indexed thread need not be subscribed locally. Reconcile its
      // sidebar state without replaying the gateway copy into the journal.
      if (event.type === 'turn.started' || event.type === 'turn.completed') {
        const state = this.byRealId.get(threadId)
        if (event.type === 'turn.completed' && (!state?.gatewayTurnId || !event.turnId || event.turnId === state.gatewayTurnId)) {
          this.codex.gatewayRunning.delete(threadId)
        }
        if (!this.codex.localSubscribed.has(threadId)) void this.children.fetchRunningSubagents()
      }
      return
    }
    // Same double-delivery rule for the AgentHost scopes: the gateway's own
    // client sees the same host events the sidecar forwards, so while a
    // local harness owns its scope the gateway copy is suppressed and the
    // sidecar copy (source 'local') is the one that converts. Only owned
    // rows suppress: subagent and desktop-mirror rows ride the gateway
    // channel, so their gateway copies are the ones that must convert.
    if (source === 'gateway' && this.agent.localAgentActive() && threadId) {
      const row = this.threads.get(threadId)
      if (this.agent.localAgentOwnsRow(row, this.agent.localAgentHarness)) return
    }
    // Huddle split-panel tail tap (passive; dedupes replays by eventId).
    this.tailHub.publish(threadId, event)
    if (event.type.startsWith('thread.') || event.type === 'turn.started' || event.type === 'turn.completed') void this.sidebar.deltaRefresh()
    if (threadId && !this.threads.has(threadId)) this.sidebar.ensureThreadRow(threadId)
    if (event.type === 'thread.started' && threadId) {
      // Bind only on the thread.start requestId receipt: the gateway echoes
      // it for both Codex and external harness starts. A thread.started
      // without a matching requestId is a bypass import/open — never bind it
      // to a pending local session (that would cross-wire two sessions).
      // A byRealId hit does not block the bind: it may be an orphan state
      // the racing user.message created before this receipt landed.
      const pending = event.requestId ? this.pendingByRequest.get(String(event.requestId)) : undefined
      if (pending) {
        const state = this.stateFor(pending)
        if (this.byRealId.get(threadId) !== state) {
          this.adoptOrphanState(state, threadId)
          state.realId = threadId
          this.byRealId.set(threadId, state)
        }
        this.pendingCreates.delete(pending)
        this.pendingByRequest.delete(String(event.requestId))
        this.pendingByRequestAt.delete(String(event.requestId))
        this.workspace.pushAccessGrant(threadId)
      }
      void (async () => {
        if (!this.threads.has(threadId)) await this.sidebar.ensureThreadRow(threadId, true)
        const thread = this.threads.get(threadId)
        if (thread && !thread.subagent) this.rememberHarnessSession(thread.harness ? String(thread.harness) : undefined, threadId)
        const wid = pending ? this.pendingWorkspaceOf.get(pending) : undefined
        if (wid) {
          const views = await this.workspace.workspaces().catch(() => [] as any[])
          const view = views.find(v => v.workspaceId === wid)
          if (view) this.workspace.pushWorkspaceFrame({ type: 'upsert', workspace: view })
        }
      })()
    }
    if (event.type === 'user.message' && threadId) this.frames.emitFrame({ type: 'emit', event: 'api-session/activity', args: [threadId, numTime(event.createdAt)] })
    if (event.type === 'error' && threadId && event.willRetry !== true) this.frames.emitFrame({ type: 'emit', event: 'api-session/error', args: [threadId, str(event.message || event.text || '执行失败')] })
    if (!threadId) return
    // Follow handoff hold: while history reconciles for this thread, live
    // events queue here in arrival order and replay after the fetched
    // window has converted (see the Codex session/follow branch).
    const heldQueue = this.liveHoldQueues.get(threadId)
    if (heldQueue) {
      if (heldQueue.length < 10000) heldQueue.push({ event, source })
      else console.error('[gateway-adapter] live hold buffer full; dropping held live event for', threadId)
      return
    }
    const state = this.byRealId.get(threadId) ?? this.resolve(threadId)
    if (event.type !== 'thread.title.updated' && event.type !== 'thread.updated' && event.type !== 'thread.history.changed'
      && event.type !== 'thread.status.changed' && !event.type.startsWith('goal.') && event.type !== 'usage.updated') {
      const liveAt = numTime(event.createdAt ?? event.time ?? event.timestamp)
      this.sidebar.noteLiveEvent(state, liveAt > 0 ? liveAt : Date.now())
    }
    // First real user message: derive the fallback title now so the
    // sidebar stops showing the unnamed placeholder as soon as the
    // first exchange lands, not only once an upstream name arrives.
    if (event.type === 'user.message' && event.status !== 'queued') this.sidebar.noteDerivedTitle(state, str(event.text ?? event.content))
    // Title-bearing events learn the authoritative upstream title
    // directly from the payload (thread.title.updated, Codex
    // thread/name/updated republished as thread.started): the delta
    // round-trip they also trigger can race the server's own store
    // write and come back with the old empty title. Empty/placeholder
    // payload titles (thread.started snapshots carry title:'') never
    // overwrite a learned name.
    if (event.type === 'thread.title.updated' || event.type === 'thread.updated' || event.type === 'thread.started') {
      const evTitle = str(event.title || '') || str((event as any).thread?.title || '')
      if (evTitle && this.sidebar.rememberUpstreamTitle(threadId, evTitle)) {
        this.sidebar.syncStateTitle(state)
        const row = this.threads.get(threadId)
        if (row) this.frames.emitAdded(row)
        if (state.followQueues.size) this.frames.pushControlProjection(state)
      }
    }
    const run = state.convertChain.then(async () => {
      const completion = event.type === 'turn.completed'
      const eventAt = numTime(event.createdAt ?? event.time ?? event.timestamp)
      let skipConvert = false
      if (completion && event.turnId) {
        // Current-turn mismatch wins over duplicate dedupe: a replayed
        // old completion must never settle or drain into a newer turn.
        if (state.gatewayTurnId && event.turnId !== state.gatewayTurnId) return []
        if (event.turnId === state.lastGatewayCompletion) skipConvert = true
        else state.lastGatewayCompletion = event.turnId
      }
      if (event.type === 'turn.started') state.running = true
      else if (event.type === 'thread.started') {
        // A thread.started receipt is a subscribe/open snapshot, not a turn
        // start: it must never force running on an idle thread (that strands
        // the trailing history turn open). Trust its status snapshot when
        // present; without one, only a running row may raise the flag, and
        // never while a turn is already open or before the latest settle.
        const snapRow = (event as any).thread
        const snapStatus = str(snapRow?.status || event.status || '')
        if (snapStatus) {
          const snapAt = eventAt > 0 ? eventAt : numTime(snapRow?.updatedAt ?? snapRow?.createdAt)
          const staleRunning = snapStatus === 'running'
            && ((state.settledAtMs > 0 && (eventAt <= state.settledAtMs || (eventAt === 0 && snapAt > 0 && snapAt <= state.settledAtMs)))
              || (!!snapRow && this.sidebar.staleRunningSnapshot(snapRow)))
          if (staleRunning) state.running = false
          else if (!state.turnOpen || snapStatus === 'running') state.running = snapStatus === 'running'
        } else if (!state.turnOpen && this.threads.get(threadId)?.status === 'running'
          && (state.settledAtMs <= 0 || eventAt > state.settledAtMs)
          && !this.sidebar.staleRunningSnapshot(this.threads.get(threadId))) state.running = true
        if (snapStatus && snapStatus !== 'running' && !state.turnOpen && eventAt > 0) state.settledAtMs = Math.max(state.settledAtMs, eventAt)
      }
      if (completion && !skipConvert) {
        state.running = false
        this.codex.gatewayRunning.delete(threadId)
        if (eventAt > 0) state.settledAtMs = Math.max(state.settledAtMs, eventAt)
      }
      if (event.type === 'turn.started' || event.type === 'turn.completed' && !skipConvert) {
        this.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [threadId, state.running] })
      } else if (event.type === 'thread.started' && str((event as any).thread?.status || event.status || '')) {
        this.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [threadId, state.running] })
      }
      if (event.type === 'turn.completed' && !skipConvert && source === 'local' && !state.running
        && this.prompts.localPromptQueues.get(state.localId)?.[0]?.channel !== 'codex') void this.prompts.drainLocalPromptQueue(state, true)
      const out = skipConvert ? [] : await convertEvent(this, state, event, true)
      if (completion && state.turnOpen && !skipConvert) {
        // This completion was deduped above (replayed duplicate) or
        // convert returned without closing the wire turn: the explicit
        // completion still settles it, or turnOpen strands the session
        // in the running section forever. A completion naming another
        // turn never reaches here (returned above).
        const turnMatches = !event.turnId || !state.gatewayTurnId || event.turnId === state.gatewayTurnId
        if (turnMatches) {
          const status = str(event.status || event.reason || 'completed')
          const reason = status === 'error' || status === 'failed'
            ? { kind: 'error', error: { message: str(event.message || '执行失败'), code: str(event.code || 'UNKNOWN') } }
            : status === 'interrupted' || status === 'cancelled' || status === 'aborted'
              ? { kind: 'aborted', reason: { kind: 'user' } }
              : { kind: 'completed' }
          state.lastTurnCompleted = reason.kind === 'completed'
          this.frames.closeTurn(state, out, reason, true)
        }
      }
      return out
    })
    state.convertChain = run.catch(() => undefined)
    const frames = await run
    for (const frame of frames) {
      if (frame.wire) for (const queue of state.followQueues) queue.push({ type: 'event', event: frame.wire })
      if (frame.stream) for (const queue of state.followQueues) queue.push({ type: 'assistant-stream', frame: frame.stream })
    }
    const structural = frames.some(frame => frame.wire && ['turn/start', 'turn/end', 'step/start', 'step/end', 'assistant/message', 'tool/call', 'tool/result', 'user/message'].includes(frame.wire.type))
    if (structural || event.type === 'model.changed') this.frames.pushControlProjection(state)
    // Gateway queue entries are admitted/removed around turn boundaries
    // (the gateway wakes its followup queue on completion, then publishes
    // the admitted user.message / turn.started): re-read the authoritative
    // queue after those gateway events so the next-turn dock tracks the
    // gateway instead of the last local mirror. The refresh helper
    // no-ops for local-owned and native threads.
    if (source !== 'local' && (event.type === 'turn.completed' || event.type === 'turn.started' || event.type === 'user.message')) {
      void this.prompts.refreshGatewayPromptQueue(state)
    }
    // A remote next turn just started: its actual model/effort is whatever
    // thread settings now say (turn.started itself carries no model).
    // Sync this open session incrementally — no remount, no page jump —
    // dated by the event so a fresher explicit local pick survives.
    if (event.type === 'turn.started') {
      const atMs = numTime(event.createdAt ?? event.time ?? event.timestamp)
      void this.models.syncThreadModelSettings(state, atMs > 0 ? atMs : null)
    }
    if (state.historyLoaded && (state.histHasMore || state.totalTurns !== undefined)
      && (event.type === 'turn.started' || event.type === 'turn.completed' || event.type === 'thread.history.changed')) {
      void this.history.refreshTurnCount(state)
    }
    const childParentId = this.threads.get(threadId)?.subagent?.parentThreadId
    if (structural && childParentId) {
      const parentState = this.byRealId.get(String(childParentId))
      if (parentState && parentState !== state) this.frames.pushControlProjection(parentState)
    }
    if (event.type === 'turn.completed' && !state.running) {
      const row = this.threads.get(threadId)
      if (row && row.status !== 'idle') {
        const updated = { ...row, status: 'idle' }
        this.sidebar.setThreadRow(updated)
        this.frames.emitAdded(updated)
      } else if (row) {
        // Row already idle but the sidebar may still hold the running
        // summary from before the settle (stale running snapshot
        // merged after the last announce): re-emit the settled
        // summary (signature-gated) plus an explicit status frame.
        this.frames.emitAdded(row)
        this.frames.emitFrame({ type: 'emit', event: 'api-session/status', args: [threadId, false] })
      }
    }
  }
  private async call(endpoint: string, payload: any, signal?: AbortSignal): Promise<RpcResult> {
    // goals/* and fileUploads/upload carry a `request` parameter beside the
    // agent id / CAS ref, so unwrapArgs' single-request rule would drop the
    // addressing fields; those endpoints read the raw args object instead.
    let args = endpoint.startsWith('goals/') || endpoint === 'fileUploads/upload'
      ? (payload?.args ?? unwrapArgs(payload))
      : unwrapArgs(payload)
    // rc.1 split continuable-subagent picks onto
    // subagents/selectModelByUser({childSessionId, ...selection}); the
    // selection itself is the same session-scoped sticky choice the
    // adapter already applies on the next prompt, in every scope
    // (native passthrough included), so normalize it onto
    // session/selectModel before routing.
    if (endpoint === 'subagents/selectModelByUser') {
      endpoint = 'session/selectModel'
      args = { ...args, sessionId: str(args?.childSessionId || args?.sessionId) }
    }
    try {
      if (endpoint.startsWith('workspaceFiles/')) {
        const result = await workspaceFiles(this, endpoint, args, signal)
        if (result !== undefined) return result
      }
      // Office document preview (officeKit/generation|render): gateway
      // scope has no host office service, so the adapter converts
      // locally (see rpc-workspace-files.ts). Native scope keeps the
      // real DSH host service via the normal dispatch below.
      if (endpoint.startsWith('officeKit/') && !this.native.nativeMode) {
        const result = await officeKit(this, endpoint, args, signal)
        if (result !== undefined) return result
      }
      if (endpoint.startsWith('terminal/')) {
        const termResult = await this.terminal.call(endpoint, args)
        if (termResult !== undefined) return termResult
      }
      const direct = await dispatchDirect(this, endpoint, args, signal)
      if (direct !== undefined) return direct
      return await dispatchGateway(this, endpoint, args, signal)
    } catch (error) {
      if (signal?.aborted) return fail('gateway adapter: aborted', 'gateway/cancelled')
      return fail(error instanceof Error ? error.message : String(error))
    }
  }
  private async *openStream(endpoint: string, payload: any, signal: AbortSignal, uplink?: any): AsyncGenerator<any> {
    if (endpoint === '$events') {
      const queue = new FrameQueue<any>()
      this.eventQueues.add(queue)
      try {
        // Ready first: session/thread replay follows in the background so
        // client boot never serializes behind socket + thread fetch.
        queue.push({ type: 'ready', clientId: 'gw-desktop-1', host: { home: '' } })
        void (async () => {
          try {
            if (this.currentHarness === 'deepseek' && this.native.nativeBridgeAvailable()) {
              const entered = await this.native.ensureNativeMode()
              if (!entered.ok) return
              const rows = await this.native.nativeRefreshSessions().catch(() => [])
              for (const thread of rows) {
                if (signal.aborted) return
                if (!this.scopeVisible(thread)) continue
                this.sidebar.announcedSessions.add(String(thread.id))
                const replaySummary = this.sidebar.summaryOf(thread)
                this.sidebar.announcedSigs.set(String(thread.id), JSON.stringify([(replaySummary as any).projections?.values?.title ?? '', replaySummary.running === true, replaySummary.cwd ?? '', replaySummary.blank === true]))
                this.frames.pushEventsFrame(queue, { type: 'emit', event: 'api-session/added', args: [replaySummary] })
                if (this.sidebar.childRowRunning(thread)) this.frames.pushEventsFrame(queue, { type: 'emit', event: 'api-session/status', args: [thread.id, true] })
              }
              return
            }
            if (this.currentHarness === 'codex' && this.codex.localCodexBridgeAvailable()) {
              await this.codex.ensureLocalCodexMode()
            }
            if (this.currentHarness && LOCAL_AGENT_HARNESSES.has(this.currentHarness) && this.agent.localAgentBridgeAvailable()) {
              await this.agent.ensureLocalAgentMode(this.currentHarness)
              // Running cross-harness children merge ahead of the sidecar
              // list below so their linkage is known before classification;
              // the ordinary list itself stays sidecar-served.
              if (this.agent.localAgentActive()) await this.children.fetchRunningSubagents().catch(() => undefined)
            }
            await this.ensureSocket()
            const rows = await this.sidebar.ensureThreads().catch(() => [])
            for (const thread of rows) {
              if (signal.aborted) return
              if (!this.scopeVisible(thread)) continue
              this.sidebar.announcedSessions.add(String(thread.id))
              const replaySummary = this.sidebar.summaryOf(thread)
              this.sidebar.announcedSigs.set(String(thread.id), JSON.stringify([(replaySummary as any).projections?.values?.title ?? '', replaySummary.running === true, replaySummary.cwd ?? '', replaySummary.blank === true]))
              this.frames.pushEventsFrame(queue, { type: 'emit', event: 'api-session/added', args: [replaySummary] })
              if (this.sidebar.childRowRunning(thread)) this.frames.pushEventsFrame(queue, { type: 'emit', event: 'api-session/status', args: [thread.id, true] })
            }
          } catch { /* live events still flow via emitFrame */ }
        })()
        yield* queue.iterate(signal)
      } finally { this.eventQueues.delete(queue); queue.close() }
      return
    }
    if (endpoint === 'session/control') {
      const queue = new FrameQueue<any>()
      queue.push({ type: 'baseline', value: { projections: {} } })
      this.controlQueues.add(queue)
      try {
        if (this.currentHarness === 'deepseek' && this.native.nativeBridgeAvailable()) {
          const entered = await this.native.ensureNativeMode()
          if (!entered.ok) throw new Error(entered.message)
        } else if (this.currentHarness === 'codex' && this.codex.localCodexBridgeAvailable()) {
          await this.codex.ensureLocalCodexMode()
        } else if (this.currentHarness && LOCAL_AGENT_HARNESSES.has(this.currentHarness) && this.agent.localAgentBridgeAvailable()) {
          await this.agent.ensureLocalAgentMode(this.currentHarness)
        } else {
          await this.ensureSocket()
        }
        yield* queue.iterate(signal)
      } finally { this.controlQueues.delete(queue); queue.close() }
      return
    }
    if (endpoint === 'sessionStatus/follow') {
      const queue = new FrameQueue<any>()
      try {
        if (this.native.nativeMode || (this.currentHarness === 'deepseek' && this.native.nativeBridgeAvailable())) throw new Error('sessionStatus unavailable in native scope')
        // Snapshot first, subscribe second (same rule as workspace/follow):
        // a mark landing during the thread read must not deliver its
        // update ahead of the baseline that already reflects it.
        await this.sidebar.ensureThreads().catch(() => [])
        signal?.throwIfAborted()
        const items = [...this.threads.values()].filter(t => this.scopeVisible(t)).map(t => this.workspace.readingItemOf(t))
        this.readingQueues.add(queue)
        this.workspace.refreshLocalReading()
        queue.push({ type: 'baseline', items })
        yield* queue.iterate(signal)
      } finally { this.readingQueues.delete(queue); queue.close() }
      return
    }
    if (endpoint === 'workspace/follow') {
      const queue = new FrameQueue<any>()
      try {
        // Read the current workspace snapshot before subscribing to updates.
        // A pin or workspace delta from that read must not precede the baseline.
        await this.workspace.ensureScopePinnedRows().catch(() => [])
        const views = await this.workspace.workspaces(false, true).catch(() => [])
        signal?.throwIfAborted()
        this.workspace.pinnedSessions = this.workspace.gatewayPinnedSessions()
        this.workspaceQueues.add(queue)
        queue.push({ type: 'baseline', value: { items: views, archivedSessionIds: [...this.workspace.archivedSessions], pinnedSessionIds: [...this.workspace.pinnedSessions] } })
        void this.ensureSocket().catch(() => {})
        yield* queue.iterate(signal)
      } finally { this.workspaceQueues.delete(queue); queue.close() }
      return
    }
    if (endpoint === 'remoteAccess/follow') {
      const queue = new FrameQueue<any>()
      this.remoteAccessQueues.add(queue)
      try {
        const nativeScope = this.currentHarness === 'deepseek' && this.native.nativeBridgeAvailable()
        if (nativeScope) {
          const entered = await this.native.ensureNativeMode()
          if (!entered.ok) throw new Error(entered.message)
        }
        // Grant baseline first from cache: gated UI (settings trigger)
        // must not wait on socket connect or the thread page fetch.
        // Session grants for freshly loaded rows follow via upserts.
        const cached = [...this.threads.values()]
        void this.workspace.ensureGatewayCapabilities()
        const grants = [
          { resource: { kind: 'global' }, actions: nativeScope ? this.native.nativeGlobalActions() : [...GLOBAL_ACTIONS, 'models/catalog'] },
          ...cached.map((t: any) => ({ resource: { kind: 'session', id: String(t.id) }, actions: this.workspace.sessionActionsFor(String(t.id)) })),
          ...[...this.states.keys()].filter(id => id && !cached.some((t: any) => String(t.id) === id))
            .map(id => ({ resource: { kind: 'session', id }, actions: this.workspace.sessionActionsFor(id) })),
        ]
        queue.push({ type: 'baseline', owner: false, grants })
        void (async () => {
          try {
            if (nativeScope) {
              const rows = await this.native.nativeRefreshSessions().catch(() => [])
              for (const t of rows) this.workspace.pushAccessGrant(String(t.id))
              const views = await this.workspace.workspaces().catch(() => [] as any[])
              this.workspace.pushWorkspaceAccessGrants(views)
              return
            }
            await this.ensureSocket()
            const rows = await this.sidebar.ensureThreads().catch(() => [])
            for (const t of rows) this.workspace.pushAccessGrant(String(t.id))
            const views = await this.workspace.workspaces().catch(() => [] as any[])
            this.workspace.pushWorkspaceAccessGrants(views)
          } catch { /* baseline already delivered */ }
        })()
        yield* queue.iterate(signal)
      } finally { this.remoteAccessQueues.delete(queue); queue.close() }
      return
    }
    if (endpoint === 'session/follow') {
      if (this.currentHarness === 'deepseek' && this.native.nativeBridgeAvailable()) {
        const followArgs = unwrapArgs(payload)
        const followState = this.resolve(this.addressId(followArgs))
        const entered = await this.native.ensureNativeMode()
        if (!entered.ok) throw new Error(entered.message)
        if (!(await this.native.nativeSessionInScope(followState))) throw new Error('session-out-of-scope')
        signal?.throwIfAborted()
        if (!this.native.nativeActive()) throw new Error('session-out-of-scope')
        const followRow = this.threads.get(followState.realId)
        if (followRow && !followRow.subagent) this.rememberHarnessSession('deepseek', followState.realId)
        const queue = new FrameQueue<any>()
        const followId = `nf-${++this.native.nativeFollowSeq}-${Date.now()}`
        this.native.nativeFollowQueues.set(followId, queue)
        followState.followQueues.add(queue)
        try {
          const opened = await bridge().nativeFollowOpen!(followId, followState.realId).catch((error: any) => ({ ok: false, message: str(error?.message || error) }))
          if (!opened?.ok) throw new Error(str((opened as any)?.message || '原生 DSH 会话打开失败'))
          signal?.throwIfAborted()
          if (!this.native.nativeActive() || this.native.nativeFollowQueues.get(followId) !== queue) throw new Error('session-out-of-scope')
          yield* queue.iterate(signal)
        } finally {
          this.native.nativeFollowQueues.delete(followId)
          followState.followQueues.delete(queue)
          queue.close()
          try { bridge().nativeFollowClose?.(followId) } catch { /* renderer is going away anyway */ }
        }
        return
      }
      if (this.currentHarness === 'codex' && this.codex.localCodexBridgeAvailable()) await this.codex.ensureLocalCodexMode()
      if (this.codex.localCodexActive()) {
        const followArgs = unwrapArgs(payload)
        const followState = this.resolve(this.addressId(followArgs))
        if (!(await this.assertSessionInScope(followState))) throw new Error('session-out-of-scope')
        if (this.pendingCreates.has(followState.localId)) {
          const queue = new FrameQueue<any>()
          followState.followQueues.add(queue)
          try {
            yield this.goals.snapshotFrame(followState, this.history.resolveHistoryBudget(followArgs))
            yield* queue.iterate(signal)
          } finally { followState.followQueues.delete(queue); queue.close() }
          return
        }
        if (this.codex.localCodexOwnsThread(followState.realId)) {
          const followRow = this.threads.get(followState.realId)
          if (followRow && !followRow.subagent) this.rememberHarnessSession('codex', followState.realId)
          // Subscribe first and hold live events while history reconciles:
          // the fetched window (plus any unseen tail on re-follow) converts
          // in authoritative order, held tail events replay after it
          // (deduped by the existing completion/turn guards) instead of
          // converting live-first into a half-loaded journal or being lost
          // in the gap between history and subscribe.
          this.codex.holdLiveEvents(followState.realId)
          try {
            await this.codex.localSubscribe(followState)
            signal?.throwIfAborted()
            if (!this.codex.localCodexActive() || !this.codex.localSubscribed.has(followState.realId)) throw new Error('session-out-of-scope')
            await this.history.catchUpCodexHistory(followState)
            signal?.throwIfAborted()
            if (!(await this.assertSessionInScope(followState))) throw new Error('session-out-of-scope')
            if (!this.codex.localCodexActive()) throw new Error('session-out-of-scope')
          } finally {
            const held = this.codex.releaseLiveEvents(followState.realId)
            for (const item of held) void this.onGatewayEvent(item.event, item.source).catch(() => undefined)
            // Settle replayed conversions before the opening snapshot so
            // it carries the reconciled journal exactly once.
            await followState.convertChain.catch(() => undefined)
          }
          const opening = this.goals.snapshotFrame(followState, this.history.resolveHistoryBudget(followArgs))
          const queue = new FrameQueue<any>()
          followState.followQueues.add(queue)
          void this.goals.syncCodexGoal(followState)
          void this.models.fetchTokenUsage(followState, true).then(() => { if (this.scopeVisible(this.threads.get(followState.realId))) this.frames.pushControlProjection(followState) })
          try {
            yield opening
            yield* queue.iterate(signal)
          } finally {
            followState.followQueues.delete(queue)
            queue.close()
            if (!followState.followQueues.size && this.codex.localCodexMode) void this.codex.localUnsubscribe(followState.realId)
          }
          return
        }
      }
      if (this.currentHarness && LOCAL_AGENT_HARNESSES.has(this.currentHarness) && this.agent.localAgentBridgeAvailable()) await this.agent.ensureLocalAgentMode(this.currentHarness)
      if (this.agent.localAgentActive()) {
        const followArgs = unwrapArgs(payload)
        const followState = this.resolve(this.addressId(followArgs))
        // Owned ordinary rows ride the sidecar; subagent/delegation and
        // desktop-mirror rows fall through to the gateway follow below
        // (same scope assert, gateway history, gateway live events) so
        // the sidecar never queries the wrong host for them.
        if ((await this.assertSessionInScope(followState)) && this.agent.localAgentOwnsState(followState)) {
          if (this.pendingCreates.has(followState.localId)) {
            const queue = new FrameQueue<any>()
            followState.followQueues.add(queue)
            try {
              yield this.goals.snapshotFrame(followState, this.history.resolveHistoryBudget(followArgs))
              yield* queue.iterate(signal)
            } finally { followState.followQueues.delete(queue); queue.close() }
            return
          }
          if (followState.historyLoaded) await this.history.catchUpTail(followState)
          else await this.history.ensureHistory(followState)
          signal?.throwIfAborted()
          if (!(await this.assertSessionInScope(followState))) throw new Error('session-out-of-scope')
          if (!this.agent.localAgentActive()) throw new Error('session-out-of-scope')
          const followRow = this.threads.get(followState.realId)
          if (followRow && !followRow.subagent) this.rememberHarnessSession(this.agent.localAgentHarness, followState.realId)
          await this.agent.localAgentSubscribe(followState)
          signal?.throwIfAborted()
          if (!this.agent.localAgentActive() || !this.agent.localAgentSubscribed.has(followState.realId)) throw new Error('session-out-of-scope')
          const opening = this.goals.snapshotFrame(followState, this.history.resolveHistoryBudget(followArgs))
          const queue = new FrameQueue<any>()
          followState.followQueues.add(queue)
          void this.models.fetchTokenUsage(followState, true).then(() => { if (this.scopeVisible(this.threads.get(followState.realId))) this.frames.pushControlProjection(followState) })
          try {
            yield opening
            yield* queue.iterate(signal)
          } finally {
            followState.followQueues.delete(queue)
            queue.close()
            if (!followState.followQueues.size && this.agent.localAgentMode) void this.agent.localAgentUnsubscribe(followState.realId)
          }
          return
        }
      }
      const args = unwrapArgs(payload)
      const state = this.resolve(this.addressId(args))
      if (!(await this.assertSessionInScope(state))) throw new Error('session-out-of-scope')
      const queue = new FrameQueue<any>()
      try {
        void this.ensureSocket().catch(() => undefined)
        if (state.historyLoaded) await this.history.catchUpTail(state)
        else await this.history.ensureHistory(state)
        signal?.throwIfAborted()
        // Scope may have changed while history loaded: never commit the
        // opening snapshot for a session that has left the current scope.
        if (!(await this.assertSessionInScope(state))) throw new Error('session-out-of-scope')
        const row = this.threads.get(state.realId)
        if (row && !row.subagent) this.rememberHarnessSession(row.harness ? String(row.harness) : undefined, state.realId)
        // Seed the opening snapshot's inbox from the gateway queue (the
        // refresh helper no-ops for local-owned threads, whose snapshot
        // inbox comes from the held local queue).
        await this.prompts.refreshGatewayPromptQueue(state, false)
        signal?.throwIfAborted()
        if (!(await this.assertSessionInScope(state))) throw new Error('session-out-of-scope')
        // The journal accepts one opening cursor per follow stream.
        const opening = this.goals.snapshotFrame(state, this.history.resolveHistoryBudget(args))
        state.followQueues.add(queue)
        void this.goals.syncCodexGoal(state)
        void this.models.fetchTokenUsage(state, true).then(() => { if (this.scopeVisible(this.threads.get(state.realId))) this.frames.pushControlProjection(state) })
        yield opening
        yield* queue.iterate(signal)
      } finally { state.followQueues.delete(queue); queue.close() }
      return
    }
    if (endpoint === 'workspaceFiles/changes') {
      const cargs: any = unwrapArgs(payload)
      const cid = str(cargs?.workspaceFileScopeId || cargs?.sessionId || cargs?.[0] || '')
      const cpath = typeof cargs?.path === 'string' ? cargs.path : (typeof cargs?.[1] === 'string' ? cargs[1] : '')
      const cstate = cid ? this.resolve(cid) : null
      if (!cstate || !(await this.assertSessionInScope(cstate))) throw Object.assign(new Error('session/out-of-scope'), { code: 'session/out-of-scope' })
      if (!cpath || cpath.length > 1024 || cpath.split(/[\\/]/).includes('..')) throw Object.assign(new Error('workspace-file/outside-workspace'), { code: 'workspace-file/outside-workspace' })
      // No real watch channel is bridged in this scope: fail with the
      // native downgrade code instead of faking live frames. The file
      // resource still previews statically via read/stat, and the
      // directory watcher treats this code as degraded, not failed.
      throw Object.assign(new Error('workspace-file/watch-unsupported'), { code: 'workspace-file/watch-unsupported' })
    }
    if (endpoint === 'terminal/attach') {
      yield* this.terminal.attach(payload, signal, uplink)
      return
    }
    throw new Error(`gateway adapter: unsupported stream ${endpoint}`)
  }
  install(): void {
    const rpc = {
      call: (_channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => this.call(endpoint, payload, signal),
      open: (_channel: string, endpoint: string, payload: unknown, signal: AbortSignal, uplink?: any) => this.openStream(endpoint, payload, signal, uplink),
    }
    ;(window as any).__DSH_TRANSPORT__ = { rpc }
    ;(window as any).__CMC_GATEWAY_TRANSPORT__ = rpc
    // The composer subscribes only while visible. Resolve draft IDs again
    // when thread.started binds the real thread to the local session.
    hostBus().interactions = {
      watch: (id: string, listener: (event: any) => void) => {
        const accept = (event: any) => {
          const state = this.states.get(id)
          if (!event.threadId || event.threadId === (state?.realId || id)) listener(event)
        }
        this.interactionListeners.add(accept)
        // Async Codex questions can be rollout-only, with no item notification.
        // Only the visible composer needs to reconcile while its turn is live.
        const reconcile = () => {
          if (document.hidden || this.currentHarness !== 'codex' || this.pendingCreates.has(id)) return
          const state = this.states.get(id) ?? this.byRealId.get(id)
          const row = this.threads.get(state?.realId || id)
          if (row?.status === 'running' || state?.running || state?.turnOpen) listener({type:'reconcile'})
        }
        const timer = setInterval(reconcile, 3000)
        document.addEventListener('visibilitychange', reconcile)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', reconcile)
          this.interactionListeners.delete(accept)
        }
      },
      pending: async (id: string) => {
        const state = this.states.get(id)
        const threadId = state?.realId || id
        if (this.native.nativeMode || this.pendingCreates.has(id) || !threadId || this.agent.localAgentActive() && state && this.agent.localAgentOwnsState(state)) return []
        const data = await bridge().api('GET', '/api/approvals?threadId=' + encodeURIComponent(threadId))
        return (data?.approvals || []).filter((r: any) => r.threadId === threadId && r.status === 'pending'
          && (!this.codex.localCodexOwnsThread(threadId) || r.id.startsWith('desktop-question:')))
      },
      respond: async (id: string, request: any, answer: any) => {
        const threadId = this.states.get(id)?.realId || id
        if (threadId !== request.threadId || this.native.nativeMode) throw Error('会话已切换')
        if (request.local) {
          if (!this.codex.localCodexOwnsThread(threadId)) throw Error('本机连接已变更')
          return this.codex.localCall('respond', {approvalId:request.id, threadId, ...answer})
        }
        return bridge().api('POST', '/api/approvals/' + encodeURIComponent(request.id) + (answer.answers ? '/answer' : '/resolve'), {threadId, ...answer})
      },
    }
    // Narrow read-only tail interface for visible-session panels: subscribe
    // returns an unsubscribe that only detaches this tap.
    hostBus().sessionTail = {
      subscribe: (sessionId: string, callback: (event: unknown) => void) => this.tailHub.subscribe(sessionId, callback),
      snapshot: (sessionId: string) => this.tailHub.snapshot(sessionId),
    }
    installFilePreview()
    installSettingsRelay()
  }
}

new GatewayTransport().install()
