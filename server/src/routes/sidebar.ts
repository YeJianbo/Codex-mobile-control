import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ServerConfig } from '../types.js';
import type { StateStore } from '../services/stateStore.js';
import type { SessionManager } from '../services/sessionManager.js';
import type { EventHub } from '../services/eventHub.js';
import type { CloudSnapshots } from '../services/cloudSnapshots.js';
import { isCloudSnapshot } from '../services/cloudSnapshots.js';
import type { CloudThreads } from '../services/cloudThreads.js';
import { isCloudThread } from '../services/cloudThreads.js';
import type { CrossHarnessTasks } from '../services/crossHarnessTasks.js';
import type { SidebarDeltaCache } from '../services/sidebarDelta.js';
import type { SidebarStatusCache } from '../services/sidebarStatus.js';
import { addProject, canonicalProjectPath, listProjects } from '../services/projects.js';
import { permitProjectRoots } from './workspace.js';
import { desktopPinnedThreads, desktopSidebar } from '../services/desktopSidebar.js';
import { agyDesktopSessions, agySessionHarness } from '../services/agyDesktopSessions.js';
import { threadAgent } from '../services/agentProtocol.js';
import { buildSidebarThreadsResponse, nativeSidebarAgents, normalizeProjectPath, sidebarPage, sidebarPageQuery } from '../services/sidebarPage.js';
import { listThreadsWithCodexHistory, listThreadsWithSources, readCodexThreadCompletion, readRecentSearchEvents } from '../services/codexSessions.js';
import { withThreadReadState } from '../services/threadReadState.js';
import { codexGoalSnapshot } from '../services/codexGoalSnapshot.js';
import type { GatewayGoalsService } from '../services/gatewayGoals.js';
import { historyCompression } from '../services/historyCompression.js';
import { getGatewayIdentity, isSanitizableSystemError, isSignedPairedDevice, requireAdmin } from './roleAuth.js';
import path from 'node:path';
import { replyDirectReadPermit } from './auth.js';

// Sidebar caches and the view revision still live in index.ts next to the
// other gateway state; this object only carries those same instances (and a
// live revision reader) to the two registrations below.
export interface SidebarState {
  deltas: SidebarDeltaCache;
  statuses: SidebarStatusCache;
  revision: () => number;
}

export interface SidebarRouteDeps {
  config: ServerConfig;
  store: StateStore;
  sidebar: SidebarState;
}

export function registerSidebarRoutes(app: FastifyInstance, deps: SidebarRouteDeps): void {
  const { config, store } = deps;
  const sidebarDeltas = deps.sidebar.deltas;
  app.get('/api/projects', async (request,reply) => {
    if (permitProjectRoots(request,reply,config)) return;
    return {projects:await listProjects(config)};
  });
  app.get('/api/sidebar/pins', async (request, reply) => {
    if (replyDirectReadPermit(request, reply)) return;
    return { pinned: await desktopPinnedThreads() };
  });
  app.get('/api/sidebar', { compress: historyCompression }, async (request) => {
    const query = sidebarPageQuery.parse(request.query);
    const [desktop, allowed] = await Promise.all([desktopSidebar(400), listProjects(config)]);
    const normCache = new Map<string, string>();
    const normalize = (value: string) => {
      let hit = normCache.get(value);
      if (hit === undefined) { hit = normalizeProjectPath(value); normCache.set(value, hit); }
      return hit;
    };
    const allowedByNorm = new Map(allowed.map(p => [normalize(p.path), p]));
    const projects = desktop.projects.map(project => ({ ...project, ...allowedByNorm.get(normalize(project.path)), name: project.name }));
    const seenProjects = new Set(projects.map(p => normalize(p.path)));
    for (const project of allowed) {
      const key = normalize(project.path);
      if (!seenProjects.has(key)) { seenProjects.add(key); projects.push(project); }
    }
    if (query.limit !== undefined) {
      const recency = new Map<string, number>();
      for (const thread of desktop.threads) if (thread.cwd) { const key = normalize(thread.cwd); const ts = Number(thread.recency_at_ms || thread.updated_at_ms || 0); if (ts > (recency.get(key) || 0)) recency.set(key, ts); }
      // Mobile-created threads carry their own workspace path and timestamps.
      for (const thread of store.threads) if (thread.projectPath) { const key = normalize(thread.projectPath); const at = Date.parse(thread.updatedAt || thread.createdAt || '') || 0; if (at > (recency.get(key) || 0)) recency.set(key, at); }
      // Projects without any usage stay reachable: newest-added roots first, then name.
      const addedAt = new Map<string, number>();
      (config.projectRoots || []).forEach((root, index) => addedAt.set(normalize(root), index));
      projects.sort((a, b) => {
        const na = normalize(a.path), nb = normalize(b.path);
        const diff = (recency.get(nb) || 0) - (recency.get(na) || 0);
        if (diff) return diff;
        const added = (addedAt.get(nb) ?? -1) - (addedAt.get(na) ?? -1);
        return added || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      });
    }
    const selectedPath = query.threadId ? (desktop.threads.find(t => t.id === query.threadId)?.cwd || store.visibleThread(query.threadId)?.projectPath) : undefined;
    const selectedNorm = selectedPath ? normalize(selectedPath) : undefined;
    const retained = new Set(query.keep?.split(',').filter(Boolean) || []);
    const page = sidebarPage(projects, query.limit, p => p.id === query.include || retained.has(p.id) || Boolean(selectedNorm && normalize(p.path) === selectedNorm));
    const visibleNorms = new Set(page.rows.map(row => normalize(row.path)));
    const result = { projects: page.rows, allowedProjects: allowed.filter(p => p.id === query.include || visibleNorms.has(normalize(p.path))), pinned: desktop.pinned, hasMore: page.hasMore };
    return query.delta ? sidebarDeltas.reply('projects:' + JSON.stringify({ ...query, since: undefined }), result, ['projects', 'allowedProjects'], query.since) : result;
  });
}

export const addProjectSchema = z.object({ path: z.string().min(1), create: z.boolean().optional() });

// AGY desktop rows report their harness from session meta instead of the id
// prefix; everything else follows the thread id. Shared with index.ts,
// whose channel/archive handlers annotate rows the same way.
export function sidebarHarnessFor(store: StateStore, id: string): string {
  return threadAgent(id) === 'antigravity' ? agySessionHarness(store.readAgentMeta(id)) : threadAgent(id);
}

export function registerProjectCreationRoutes(app: FastifyInstance, deps: { config: ServerConfig; hub: EventHub }): void {
  const { config, hub } = deps;
  app.post('/api/projects', async (request, reply) => {
    const body = addProjectSchema.parse(request.body);
    // Paired devices can create an empty workspace beside or inside a configured project.
    // addProject uses non-recursive mkdir, so an existing directory cannot be enrolled this way.
    const parent = path.dirname(path.resolve(body.path));
    const pairedCreate = body.create && getGatewayIdentity(request)?.deviceId && path.isAbsolute(body.path)
      && config.projectRoots.some(root => !path.relative(root, parent) || !path.relative(path.dirname(path.resolve(root)), parent));
    // Re-selecting an already registered project stays idempotent; adding a new
    // arbitrary root still requires an administrator.
    const registeredProject = !body.create && isSignedPairedDevice(getGatewayIdentity(request)) && path.isAbsolute(body.path)
      && config.projectRoots.some(root => canonicalProjectPath(root).toLowerCase() === canonicalProjectPath(body.path).toLowerCase());
    if (!pairedCreate && !registeredProject && !await requireAdmin(request, reply, { message: '需要管理员权限才能添加项目目录' })) return;
    try {
      const project = await addProject(config, body.path, body.create);
      hub.publish({ type: 'project.changed', project });
      hub.publish({ type: 'projects.changed' });
      return { project };
    } catch (error) {
      if (isSanitizableSystemError(error)) return reply.code(400).send({ error: '项目目录不存在或无法创建' });
      throw error;
    }
  });
}

export interface ThreadListRouteDeps {
  store: StateStore;
  sessions: SessionManager;
  cloudThreads: CloudThreads;
  cloudSnapshots: CloudSnapshots;
  sidebar: SidebarState;
  hub: EventHub;
  gatewayGoals?: GatewayGoalsService;
  crossHarnessTasks: () => CrossHarnessTasks | undefined;
  currentThreadStatus: (id: string, events: Parameters<SessionManager['currentThreadStatus']>[1]) => Promise<string>;
  assertCrossHarnessLocal: (request: FastifyRequest) => void;
}

export function registerThreadListRoutes(app: FastifyInstance, deps: ThreadListRouteDeps): void {
  const { store, sessions, cloudThreads, cloudSnapshots, sidebar, hub, gatewayGoals, currentThreadStatus, assertCrossHarnessLocal } = deps;
  const crossHarnessTasks = deps.crossHarnessTasks;

  const sidebarHarness = (id: string) => sidebarHarnessFor(store, id);

  app.get('/api/threads', { compress: historyCompression }, async (request) => {
    const query = sidebarPageQuery.parse(request.query);
    const activity = (request.query as { activity?: string } | undefined)?.activity === '1';
    if (activity) {
      assertCrossHarnessLocal(request);
      if (query.filter !== 'running' || query.delta || !query.limit || query.limit > 60) throw Error('活动列表只提供有限的运行中会话');
    }
    const included = new Set(query.include?.split(',').filter(Boolean) || []);
    const nativeAgents = nativeSidebarAgents(query.agent, included);
    const activeIds = store.threads.filter(t => sessions.ownsThread(t.id)).map(t => t.id);
    await crossHarnessTasks()?.warmLinks();
    const result = await buildSidebarThreadsResponse(query, {
      listSources: () => listThreadsWithSources(store.threads, false, activeIds, nativeAgents, { onBackgroundReady: () => hub.publish({ type: 'thread.read-state.changed' }, false) }),
      probeSources: roots => listThreadsWithSources(store.threads, false, activeIds, nativeSidebarAgents(query.agent, roots), {
        onBackgroundReady: () => hub.publish({ type: 'thread.read-state.changed' }, false),
        family: { roots, linkedTask: id => crossHarnessTasks()?.sidebarLinksRevision()?.get(id) },
      }),
      cloudList: async () => { const threads = await cloudThreads.cachedList(); return { threads, error: cloudThreads.error, status: cloudThreads.error ? 'unavailable' : 'fresh' }; },
      cloudSnapshotsList: () => cloudSnapshots.list(),
      isHidden: id => store.isThreadHidden(id),
      sideParent: id => store.sideParent(id),
      ownsThread: id => sessions.ownsThread(id),
      linkedTask: id => crossHarnessTasks()?.linked(id),
      readAgentMetaBatch: ids => store.readAgentMetaBatch(ids),
      readAgentMetaProjectionBatch: ids => store.sidebarAgentMeta(ids),
      hasAgentHistoryBatch: ids => store.hasAgentHistoryBatch(ids),
      terminalStates: ids => crossHarnessTasks()?.sidebarTerminalStates(ids),
      readStatus: thread => sidebar.statuses.read(thread, async () => currentThreadStatus(thread.id, store.recentEventsForThread(thread.id))),
      withReadState: threads => withThreadReadState(threads, store),
      readGoals: () => {
        const base = codexGoalSnapshot.goals();
        const extra = gatewayGoals?.activePublicGoals();
        if (!extra?.size) return base;
        const merged = new Map(base);
        for (const [id, goal] of extra) merged.set(id, goal);
        return merged;
      },
      deltaCache: sidebar.deltas,
      linksRevision: () => crossHarnessTasks()?.sidebarLinksRevision(),
      goalsRevision: () => codexGoalSnapshot.snapshot(),
      viewRevision: () => [sidebar.revision(), sidebar.statuses.revision, sidebar.statuses.recheckRevision(), store.sidebarReadStateRevision(), gatewayGoals?.revision() ?? 0].join(':'),
    });
    if (!activity || !Array.isArray(result.threads)) return result;
    const running = result.threads.filter(thread => thread.status === 'running');
    const metadata = await store.sidebarAgentMeta(running.map(thread => thread.id));
    return {
      ...result, threads: running.map(thread => {
        const meta = metadata.get(thread.id);
        const task = crossHarnessTasks()?.linked(thread.id);
        const total = meta?.tokens?.total;
        return {
          ...thread, harness: threadAgent(thread.id) === 'antigravity' ? agySessionHarness(meta) : threadAgent(thread.id),
          model: meta?.actualModel || meta?.model || task?.model || undefined,
          ...(typeof total === 'number' && Number.isFinite(total) && total > 0 ? { tokens: total } : {}),
        };
      }),
    };
  });

  app.post('/api/threads/:threadId/read', async request => {
    const { threadId } = z.object({ threadId: z.string().min(1).max(200) }).parse(request.params);
    const { completedAt } = z.object({ completedAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).parse(request.body);
    // Resolve the desktop history only if the local ledger cannot confirm
    // the requested timestamp. The writer checks again after the async read.
    let result = await store.markThreadReadAsync(threadId, completedAt);
    if (!result.applied && completedAt > result.readThrough) {
      const native = await readCodexThreadCompletion(threadId).catch(() => 0);
      if (native < completedAt) return { readThrough: result.readThrough };
      result = await store.markThreadReadAsync(threadId, completedAt, native);
    }
    const { readThrough } = result;
    if (result.applied) hub.publish({ type: 'thread.read', threadId, readThrough });
    return { readThrough };
  });

  function threadSearchSnippet(text: string, needle: string): string {
    const lowered = text.toLowerCase();
    const index = lowered.indexOf(needle);
    const compact = (value: string) => value.replace(/\s+/g, ' ').trim();
    if (index < 0) return compact(text).slice(0, 120);
    const start = Math.max(0, index - 40);
    const end = Math.min(text.length, index + needle.length + 80);
    return (start > 0 ? '…' : '') + compact(text.slice(start, end)) + (end < text.length ? '…' : '');
  }

  app.get('/api/threads/search', async (request, reply) => {
    const query = z.object({
      q: z.string().trim().min(1).max(120),
      agent: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(30).optional(),
    }).parse(request.query);
    const controller = new AbortController();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once('close', closed);
    if (reply.raw.destroyed || request.raw.aborted) controller.abort();
    try {
      const needle = query.q.toLowerCase();
      const limit = query.limit ?? 12;
      const candidates = [...await cloudSnapshots.list(), ...await cloudThreads.cachedList(), ...await listThreadsWithCodexHistory(store.threads, false, [], nativeSidebarAgents(query.agent))]
        .filter((thread) => !thread.subagent && !store.isThreadHidden(thread.id) && !store.sideParent(thread.id) && (!query.agent || sidebarHarness(thread.id) === query.agent))
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      controller.signal.throwIfAborted();
      const matches: { threadId: string; title: string; snippet: string; updatedAt: string }[] = [];
      const seen = new Set<string>();
      const candidatesById = new Map<string, (typeof candidates)[number]>();
      for (const thread of candidates) if (!candidatesById.has(thread.id)) candidatesById.set(thread.id, thread);
      for (const thread of candidates.filter(t => isCloudThread(t.id) && t.title.toLowerCase().includes(needle)).slice(0, limit)) { matches.push({ threadId: thread.id, title: thread.title, snippet: thread.title, updatedAt: thread.updatedAt }); seen.add(thread.id); }
      const hits = matches.length < limit && candidates.length ? await store.searchMessageEvents(needle, 200) : [];
      controller.signal.throwIfAborted();
      for (const event of hits) {
        if (matches.length >= limit) break;
        if (event.type !== 'user.message' && event.type !== 'message.delta') continue;
        if (!event.text.toLowerCase().includes(needle)) continue;
        if (!event.threadId || seen.has(event.threadId)) continue;
        const thread = candidatesById.get(event.threadId);
        if (!thread) continue;
        seen.add(thread.id);
        matches.push({ threadId: thread.id, title: thread.title, snippet: threadSearchSnippet(event.text, needle), updatedAt: thread.updatedAt });
      }
      if (matches.length < limit) {
        const rest = candidates.filter((thread) => !isCloudThread(thread.id) && !seen.has(thread.id) && threadAgent(thread.id) === 'codex').slice(0, 24);
        for (let offset = 0; offset < rest.length && matches.length < limit; offset += 6) {
          controller.signal.throwIfAborted();
          const found = await Promise.all(rest.slice(offset, offset + 6).map(async (thread) => {
            try {
              const history = isCloudSnapshot(thread.id) ? (await cloudSnapshots.read(thread.id)).events : await readRecentSearchEvents(thread.id, controller.signal);
              controller.signal.throwIfAborted();
              let hit: { threadId: string; text: string } | null = null;
              for (let index = history.length - 1; index >= 0; index--) {
                const event = history[index];
                if (event.type === 'user.message' || event.type === 'message.delta') {
                  if (event.text.toLowerCase().includes(needle)) {
                    hit = { threadId: event.threadId, text: event.text };
                    break;
                  }
                }
              }
              return hit ? { thread, text: hit.text } : null;
            } catch (error) {
              if (controller.signal.aborted) throw error;
              return null;
            }
          }));
          for (const result of found) {
            if (!result || matches.length >= limit) continue;
            seen.add(result.thread.id);
            matches.push({ threadId: result.thread.id, title: result.thread.title, snippet: threadSearchSnippet(result.text, needle), updatedAt: result.thread.updatedAt });
          }
        }
      }
      matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { matches: matches.slice(0, limit).map(match => ({ ...match, harness: sidebarHarness(match.threadId) })) };
    } catch (error) { if (controller.signal.aborted) { reply.hijack(); return; } throw error; }
    finally { reply.raw.off('close', closed); }
  });
}
