import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import fs from 'node:fs/promises';
import type { ServerConfig, GatewayEvent, ThreadRecord } from '../types.js';
import type { StateStore } from '../services/stateStore.js';
import type { SessionManager } from '../services/sessionManager.js';
import type { CodexAppServerClient } from '../codex/appServerClient.js';
import type { CloudSnapshots } from '../services/cloudSnapshots.js';
import { isCloudSnapshot } from '../services/cloudSnapshots.js';
import type { CloudThreads } from '../services/cloudThreads.js';
import { isCloudThread } from '../services/cloudThreads.js';
import type { SidebarStatusCache } from '../services/sidebarStatus.js';
import type { MobileActivityHistory } from '../services/mobileActivityHistory.js';
import { historyCompression } from '../services/historyCompression.js';
import { listProjects } from '../services/projects.js';
import {
  readAgyDesktopPage, readCodexActivityEventsByIds, readCodexConversationPreview, readCodexHistoryImageSource,
  readCodexOutputSourceEventById, readCodexThreadEvents, selectConversationPage,
  selectConversationTurns, selectConversationWindow, mobileDeferredActivityTypes,
} from '../services/codexSessions.js';
import { readCodexTurnCount } from '../codex/threadTurnCount.js';
import { confirmedToolChanges } from '../services/fileChanges.js';
import { enrichMessageSources } from '../services/messageSource.js';
import {
  latestMobileThreadLifecycle, mergeDeepSeekThreadEvents, mergeMobileThreadEvents,
  mergeZcodeThreadEvents, recoverMobileUploadFiles, recoverMobileUploadImages,
} from '../services/mobileHistory.js';
import { coalesceMessageDeltas } from '../services/historyEventFold.js';
import { deferLiveActivityDetails, deferMobileActivityDetails, isVisibleMobileThreadEvent } from '../services/mobileActivityDetails.js';
import {
  activityOutputImageText, listThreadOutputDirectory, resolveMarkdownOutputImage,
  maxOutputFileBytes, maxOutputImageBytes,
  resolvePublicOutputImage, resolveThreadDirectoryFile, resolveThreadOutputFile,
} from '../services/threadOutputFiles.js';
import { rawFileResponseHeaders } from '../services/rawFileHeaders.js';
import { replyFilePermit } from './workspace.js';
import { desktopSidebar, desktopThreadSettings } from '../services/desktopSidebar.js';
import { agyDesktopSessions, agyDesktopPageSelection } from '../services/agyDesktopSessions.js';
import { deepseekNativeSessions } from '../services/deepseekNativeSessions.js';
import { readZcodeMobileQueueInputs, zcodeNativeSessions } from '../services/zcodeNativeSessions.js';
import { claudeDesktopSessions } from '../services/claudeDesktopSessions.js';
import { threadAgent } from '../services/agentProtocol.js';
import { codexGoalSnapshot } from '../services/codexGoalSnapshot.js';
import { toPublicGoal, usesGatewayGoal, type GatewayGoalsService } from '../services/gatewayGoals.js';
import { readSubmissionStatus } from '../services/messageSubmissions.js';
import { readFlightIdentity } from './roleAuth.js';
import { isPublicProxyRequest, replyDirectReadPermit } from './auth.js';

// Thread transcript reads. Everything with its own service already lives in
// services/ and is imported directly; index.ts keeps ownership of the store,
// sessions, cloud mirrors and the small local helpers below, passed in here.
export interface ThreadReadingDeps {
  store: StateStore;
  sessions: SessionManager;
  codex: CodexAppServerClient;
  cloudSnapshots: CloudSnapshots;
  cloudThreads: CloudThreads;
  sidebarStatuses: SidebarStatusCache;
  activityHistory: MobileActivityHistory;
  config: ServerConfig;
  gatewayGoals?: GatewayGoalsService;
  assertProjectAccess: (projectPath?: string, threadId?: string, allowProjectlessAgyDesktop?: boolean) => Promise<string>;
  currentThreadStatus: (id: string, events: GatewayEvent[]) => Promise<string>;
  recoverPiHistory: (threadId: string, events: GatewayEvent[]) => Promise<GatewayEvent[]>;
  contentTypeFor: (fileName: string) => string;
}

export function registerThreadReadingRoutes(app: FastifyInstance, deps: ThreadReadingDeps): void {
  const { store, sessions, codex, cloudSnapshots, cloudThreads, sidebarStatuses, activityHistory,config, gatewayGoals, assertProjectAccess, currentThreadStatus, recoverPiHistory, contentTypeFor } = deps;

  // The history workers dedupe their own reads, but every identical concurrent
  // request still re-ran the main-thread merge/enrich/compact pass and the
  // native-session list scans in the events handler below. One flight per
  // (thread,window) shares that pass; nothing is retained after it settles,
  // and the shared signal aborts only when the last waiter disconnects.
  type EventsFlight={controller:AbortController;promise:Promise<Record<string,unknown>>;waiters:number};
  const eventsFlights=new Map<string,EventsFlight>();
  const joinEventsFlight=(flight:EventsFlight,signal:AbortSignal):Promise<Record<string,unknown>>=>{
    flight.waiters++;
    return new Promise((resolve,reject)=>{
      let settled=false;
      const done=(callback:(value:any)=>void,value:any)=>{
        if(settled)return;
        settled=true;signal.removeEventListener('abort',aborted);flight.waiters--;callback(value);
      };
      const aborted=()=>{
        done(reject,new DOMException('历史读取已取消','AbortError'));
        if(!flight.waiters)flight.controller.abort();
      };
      signal.addEventListener('abort',aborted,{once:true});
      flight.promise.then(value=>done(resolve,value),error=>done(reject,error));
      if(signal.aborted)aborted();
    });
  };

  app.get('/api/threads/:threadId/goal', async (request, reply) => {
    const {threadId} = request.params as {threadId:string};
    const agent = threadAgent(threadId);
    if (agent !== 'codex') {
      if (!gatewayGoals || !usesGatewayGoal(agent)) return reply.code(404).send({error:'非 Codex 会话'});
      await assertProjectAccess(undefined,threadId);
      const record = gatewayGoals.get(threadId);
      return {threadId,goal:!record||record.status==='complete'?null:toPublicGoal(record)};
    }
    await assertProjectAccess(undefined,threadId);
    if(replyDirectReadPermit(request,reply))return;
    const snapshot=await codexGoalSnapshot.latest();
    if(!snapshot)return reply.code(503).send({error:'目标暂时不可用'});
    const goal=snapshot.get(threadId);
    return {threadId,goal:goal?.status==='complete'?null:goal??null};
  });

  app.get('/api/threads/:threadId/events', { compress: historyCompression }, async (request, reply) => {
    const params = request.params as { threadId: string };
    if ((request.query as { summary?: string }).summary === '1') {
      const { threadId } = params;
      await assertProjectAccess(undefined, threadId);
      if (isCloudThread(threadId) || isCloudSnapshot(threadId)) return {};
      const agent = threadAgent(threadId);
      const sideChat = store.isEphemeral(threadId) || Boolean(store.sideParent(threadId));
      if (agent === 'codex' && !sideChat) {
        try { return { totalTurns: await readCodexTurnCount(codex, threadId) }; }
        catch { /* 执行器不可用时用网关已存事件计数回退，避免摘要请求直接失败 */ }
      }
      const storedOnly = sideChat || !['claude', 'zcode', 'antigravity', 'deepseek'].includes(agent);
      if (storedOnly) {
        const totalTurns = await store.readStoredTurnSummary(threadId);
        if (totalTurns !== undefined) return { totalTurns };
      }
      const stored = await store.readThreadEvents(threadId, true);
      const native = !sideChat && ['claude', 'zcode', 'antigravity', 'deepseek'].includes(agent)
        ? await readCodexThreadEvents(threadId) : [];
      const events = mergeMobileThreadEvents(native, stored).filter(isVisibleMobileThreadEvent);
      const turns = new Set(events.flatMap(event =>
        (event.type === 'turn.started' || event.type === 'turn.completed') && event.turnId ? [event.turnId] : []));
      const totalTurns = turns.size || events.filter(event => event.type === 'user.message' && !event.status && !event.steer && !event.questionReplyId).length;
      return { totalTurns };
    }
    if (store.isEphemeral(params.threadId) || store.sideParent(params.threadId)) {
      await assertProjectAccess(undefined, params.threadId);
      let events = store.isEphemeral(params.threadId) ? store.eventsForThread(params.threadId, 1000) : await store.readThreadEvents(params.threadId);
      if (store.sideParent(params.threadId)) {
        // A gateway restart can miss the tail of a running reply. The durable
        // fork rollout fills that gap, while turn IDs exclude inherited parent turns.
        const ownTurns = new Set(events.flatMap(event => 'turnId' in event && event.turnId ? [event.turnId] : []));
        if (ownTurns.size) {
          const history = await readCodexThreadEvents(params.threadId, 20000, 'interactive');
          events = mergeMobileThreadEvents(history.filter(event => 'turnId' in event && !!event.turnId && ownTurns.has(event.turnId)), events);
        }
      }
      const status = await currentThreadStatus(params.threadId, events);
      return { events, status, hasMore: false };
    }
    const { count, turns, activityDetails } = z.object({ count: z.coerce.number().int().min(20).max(20000).optional(), turns: z.coerce.number().int().min(1).max(2000).optional(), activityDetails: z.enum(['deferred', 'per-event', 'full']).optional() }).parse(request.query);
    if (isCloudSnapshot(params.threadId)) return cloudSnapshots.read(params.threadId, count, turns);
    if (isCloudThread(params.threadId)) return cloudThreads.read(params.threadId, turns ?? Math.max(10, Math.ceil((count ?? 200) / 20)));
    // A console cursor is the last committed event in this thread's replay
    // ring. A missed window or terminal transition needs canonical history.
    const chatAfter=(request.query as {chatAfter?:unknown}).chatAfter;
    const chat=typeof chatAfter==='string'&&chatAfter.length>0&&chatAfter.length<=256&&count===500&&!turns;
    let watermark:string|undefined;
    if(chat){
      await assertProjectAccess(undefined,params.threadId);
      const recent=store.recentEventsForThread(params.threadId);
      watermark=recent.at(-1)?.eventId;
      const offset=recent.findIndex(e=>e.eventId===chatAfter);
      if(offset>=0&&watermark&&recent.length-offset<=501){
        const delta=recent.slice(offset+1);
        if(!delta.some(e=>e.type==='turn.completed'||e.type==='thread.started'||e.type==='user.message')){
          const events=delta.filter(e=>e.type==='message.delta'&&isVisibleMobileThreadEvent(e));
          return {events,chatDelta:true,chatCursor:watermark,status:await sessions.currentThreadStatus(params.threadId,recent,false)};
        }
      }
    }
    const controller = new AbortController();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once('close', closed);
    if (reply.raw.destroyed || request.raw.aborted) controller.abort();
    try {
      const load=async(signal:AbortSignal):Promise<Record<string,unknown>>=>{
        // Only Codex rollouts and the four native mirrors live outside agent_history.
        // Other CLIs (Pi, AGY, OpenCode…) have no Codex rollout, and asking for one
        // made the first page scan every Codex session file (~600ms) just to return [].
        const historyAgent = threadAgent(params.threadId);
        const nativePreview = historyAgent === 'codex' || historyAgent === 'zcode' || params.threadId.startsWith('claude-desktop-') || historyAgent === 'deepseek';
        const [agyPage,otherEvents,storedPage] = await Promise.all([
          historyAgent==='antigravity' ? readAgyDesktopPage(params.threadId,turns,count,signal) : null,
          !nativePreview ? [] : turns === undefined ? readCodexThreadEvents(params.threadId, count, 'interactive', signal) : readCodexConversationPreview(params.threadId, turns, signal),
          turns === undefined ? undefined : store.readThreadEvents(params.threadId,true,signal,{turns:turns+1}),
        ]);
        const historicalEvents=agyPage?.events??otherEvents;
        // History is already available locally. A backend status RPC can wait 60s;
        // reconcile it in the existing cache without holding the transcript response.
        const snapshotStatus = await sessions.currentThreadStatus(params.threadId, historicalEvents, false);
        const storedThread = store.visibleThread(params.threadId);
        // Native history and gateway receipts are cut at the same turn boundary so
        // attachment receipt recovery still sees the whole overlap. Reading the
        // entire stored log here cost ~2s on a 23MB thread and every row outside the
        // page was discarded by the selection below anyway. One extra turn keeps the
        // hasMore probe and merge mapping intact.
        const storedWindow = count !== undefined ? { count } :
          historicalEvents.length ? undefined : (threadAgent(params.threadId) !== 'codex') ? { count: 200 } : undefined;
        const storedRaw = await recoverPiHistory(params.threadId, storedPage ?? await store.readThreadEvents(params.threadId, activityDetails === 'deferred' ? 'live' : false, signal, storedWindow));
        // Claude Desktop's JSONL transcript is the authoritative copy of every
        // desktop turn, including turns the gateway ran by resuming that session.
        // Its native reader re-derives these event types from the same messages,
        // so keeping the gateway's mirror would double every reply and terminal.
        const storedEvents = params.threadId.startsWith('claude-desktop-')
          ? storedRaw.filter(event => !['message.delta','reasoning.summary','tool.started','tool.output','tool.completed','turn.started','turn.completed'].includes(event.type))
          : storedRaw;
        const lifecycle = latestMobileThreadLifecycle(historicalEvents, storedEvents);
        const status = lifecycle?.type === 'turn.completed' && lifecycle.eventId?.startsWith('pi-recovered:') ? lifecycle.status :
          sidebarStatuses.read({ id: params.threadId, status: snapshotStatus as ThreadRecord['status'], updatedAt: [storedThread?.updatedAt, lifecycle?.createdAt].filter(Boolean).sort().at(-1) || '' }, () => currentThreadStatus(params.threadId, historicalEvents));
        const expiredApprovals = new Set(store.approvals.filter(a => a.threadId === params.threadId && a.status === 'expired').map(a => a.id));
        const nativeDeepSeek = params.threadId.startsWith('deepseek-') ? (await deepseekNativeSessions.list()).find(session => session.thread.id === params.threadId) : null;
        const nativeZcode = params.threadId.startsWith('zcode-') ? (await zcodeNativeSessions.list()).find(session => session.thread.id === params.threadId) : null;
        const nativeClaude = params.threadId.startsWith('claude-desktop-') ? await claudeDesktopSessions.find(params.threadId) : null;
        const nativeAgy = agyPage && !sessions.agents.owns(params.threadId) ? agyPage : null;
        // The native preview already contains the model. Asking AgentHost
        // for it again reads the same generation blob on its RPC thread.
        const agyMeta=nativeAgy?.indexed&&nativeAgy.model?store.readAgentMeta(params.threadId)??{}:null;
        const agySettings=agyMeta&&nativeAgy&&!agyMeta.subagentPolicy&&!agyMeta.transport&&!agyMeta.session
          ?{...agyDesktopPageSelection(nativeAgy,agyMeta),permission:agyMeta.permission,...(agyMeta.extUi?{extUi:agyMeta.extUi}:{})}:null;
        const merged = confirmedToolChanges((nativeAgy ? mergeDeepSeekThreadEvents(historicalEvents, storedEvents, sessions.agents.owns(params.threadId), true) : nativeZcode ? mergeZcodeThreadEvents(historicalEvents, storedEvents, sessions.agents.owns(params.threadId)) : nativeDeepSeek ? mergeDeepSeekThreadEvents(historicalEvents, storedEvents, sessions.agents.owns(params.threadId)) : mergeMobileThreadEvents(historicalEvents, storedEvents)).filter(isVisibleMobileThreadEvent).map(event => event.type === 'approval.resolved' && event.decision === 'decline' && expiredApprovals.has(event.approvalId) ? { ...event, decision: 'resolved' as const } : event));
        const external = (threadAgent(params.threadId) !== 'codex');
        const selected = turns !== undefined ? selectConversationTurns(merged, turns) : count === undefined && !external ? selectConversationWindow(merged) : selectConversationPage(merged, count ?? 200);
        const nativeInputs = nativeZcode ? await readZcodeMobileQueueInputs(nativeZcode.sessionId, selected.flatMap(event => event.type === 'user.message' && event.status === 'queued' && event.requestId ? [event.requestId] : [])) : undefined;
        const resolvedQueue = nativeInputs?.size ? selected.map(event => {
          if (event.type !== 'user.message' || event.status !== 'queued' || !event.requestId) return event;
          const input = nativeInputs.get(event.requestId);
          if (input === 'admitted') return { ...event, canSendNow: true as const };
          if (input === 'promoted') return { ...event, status: undefined, canSendNow: undefined };
          if (input === 'cancelled' || input === 'discarded') return { ...event, status: 'queue.cancelled', canSendNow: undefined };
          if (input === 'failed') return { ...event, status: 'queue.failed', canSendNow: undefined };
          return event;
        }) : selected;
        const restoredAttachments = await recoverMobileUploadImages(await recoverMobileUploadFiles(resolvedQueue.map(event => event.type === 'user.message' && event.eventId?.startsWith('history:') ? {
          ...event, attachments: event.attachments?.map((file, index) => ({
            ...file, url: /\.(png|jpe?g|webp|gif)$/i.test(file.path)
              ? `/api/threads/${encodeURIComponent(params.threadId)}/history-image?eventId=${encodeURIComponent(event.eventId!)}&index=${index}`
              : undefined,
          })),
        } : event)));
        return {
          status,
          // AGY desktop conversations run in the desktop's language server and accept
          // native guidance, so canSteer follows the running status instead of being
          // hard-disabled. Desktop ZCode turns guide the same way: without the field
          // the composer read it as false and parked the send in the queue even while
          // the turn was visibly running. Desktop Claude sessions are resume-able
          // from the phone while no desktop peer owns them, so they stay writable
          // and only the desktop-owned turn itself is non-steerable.
          settings: nativeAgy ? { ...(agySettings??await sessions.agents.settings(params.threadId)), ...(nativeAgy.model ? { actualModel: nativeAgy.model } : {}), canSteer: status === 'running' } : nativeDeepSeek ? { ...await sessions.agents.settings(params.threadId), model: nativeDeepSeek.model, effort: nativeDeepSeek.effort || '' } : nativeClaude && !sessions.agents.owns(params.threadId) ? { ...await sessions.agents.settings(params.threadId), ...(nativeClaude.modelLabel ? { modelLabel: nativeClaude.modelLabel } : {}) } : nativeZcode && !sessions.agents.owns(params.threadId) ? { model: nativeZcode.model, effort: nativeZcode.effort || '', canSteer: status === 'running' } : external ? await sessions.agents.settings(params.threadId) : await desktopThreadSettings(params.threadId),
          hasMore: merged.length > selected.length,
          ...(nativeAgy ? { runningTasks: status==='running'?nativeAgy.runningTasks:0 } : {}),
          // A streaming harness stores one row per token fragment. Send the folded
          // text instead: the phone folds the same runs back together, so both sides
          // paid for thousands of rows that never render on their own.
          events: await enrichMessageSources(coalesceMessageDeltas(
            activityDetails === 'full' ? restoredAttachments :
            activityDetails === 'per-event' ? restoredAttachments.map(deferMobileActivityDetails) :
            turns !== undefined ? activityHistory.compact(restoredAttachments) :
            activityDetails === 'deferred' ? restoredAttachments.map(deferLiveActivityDetails) : restoredAttachments
          )),
        };
      };
      const key=JSON.stringify([readFlightIdentity(request),isPublicProxyRequest(request.headers),params.threadId,count,turns,activityDetails,chat?chatAfter:null,store.recentEventsForThread?.(params.threadId).at(-1)?.eventId]);
      let flight=eventsFlights.get(key);
      const openedHere=!flight||flight.controller.signal.aborted;
      if(!flight||flight.controller.signal.aborted){
        const shared=new AbortController();
        flight={controller:shared,promise:load(shared.signal),waiters:0};
        eventsFlights.set(key,flight);
        const clear=()=>{if(eventsFlights.get(key)===flight)eventsFlights.delete(key);};
        flight.promise.then(clear,clear);
        flight.promise.catch(()=>{});
      }
      const page=await joinEventsFlight(flight,controller.signal);
      // A shared read could predate our watermark. Only the caller that
      // opened a stable snapshot may use it as the next incremental base.
      if(chat&&watermark&&watermark===store.recentEventsForThread(params.threadId).at(-1)?.eventId&&openedHere)
        return {...page,chatCursor:watermark};
      return page;
    } catch (error) { if (controller.signal.aborted) { reply.hijack(); return; } throw error; }
    finally { reply.raw.off('close', closed); }
  });

  app.get('/api/threads/:threadId/activity', { compress: historyCompression }, async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const { eventIds, groupId } = z.object({ eventIds: z.string().max(32000).optional(), groupId: z.string().max(4000).optional() }).parse(request.query);
    if (groupId) {
      const events = activityHistory.group(threadId, groupId);
      return events ? { events } : reply.code(404).send({ error: '这组操作记录已更新，请重新加载后重试' });
    }
    if (!eventIds) return reply.code(400).send({ error: '请选择需要读取的操作' });
    const ids = z.array(z.string().min(1).max(2000)).min(1).max(100).parse(JSON.parse(eventIds));
    const controller = new AbortController();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once('close', closed);
    if (reply.raw.destroyed || request.raw.aborted) controller.abort();
    try {
      const stored = new Map((await store.eventsForIds(threadId, ids)).filter(event => mobileDeferredActivityTypes.has(event.type)).map(event => [event.eventId, event]));
      const missing = [...new Set(ids.filter(id => !stored.has(id)))];
      const historical = await readCodexActivityEventsByIds(threadId, missing, controller.signal);
      const resolved = new Map(missing.map((id, index) => [id, historical[index]]));
      const events = ids.map(id => stored.get(id) ?? resolved.get(id) ?? null);
      if (events.some(event => !event)) return reply.code(404).send({ error: '这条命令记录暂不可用，请重新加载后重试' });
      return { events };
    } finally { reply.raw.off('close', closed); }
  });

  app.get('/api/threads/:threadId/submission', async request => {
    const { threadId } = request.params as { threadId: string };
    const { requestId } = z.object({ requestId: z.string().min(1).max(200) }).parse(request.query);
    const submission = await readSubmissionStatus(requestId, store.events, sessions.receipts, threadId === '_new' ? undefined : threadId);
    return { submission, ...(submission.state === 'accepted' && submission.threadId ? { status: await currentThreadStatus(submission.threadId, store.recentEventsForThread(submission.threadId)) } : {}) };
  });

  app.get('/api/threads/:threadId/output-file/:name', async (request, reply) => {
    const viaPublic = isPublicProxyRequest(request.headers);
    const { threadId, name } = request.params as { threadId: string; name: string };
    if (viaPublic && !/\.(png|jpe?g|webp|gif)$/i.test(name)) return reply.code(403).send({ error: '公网会话输出只支持已授权项目中的图片' });
    if (threadId.startsWith('cloud-snapshot:') || isCloudThread(threadId)) return reply.code(403).send({ error: '云端会话不提供电脑文件访问' });
    const query = z.object({ eventId: z.string().min(1), itemId: z.string().max(256).optional(), path: z.string().max(4096), source: z.string().min(1).max(4096).optional(), directory: z.string().min(1).max(4096).optional(), browse: z.literal('1').optional() }).parse(request.query);
    if (!query.path && !query.directory) throw new Error('文件路径不能为空');
    if (viaPublic && (query.source || query.directory || query.browse)) return reply.code(403).send({ error: '关联文件请通过已授权项目或内网读取' });
    if (query.source && (query.directory || query.browse)) throw new Error('文件来源参数不兼容');
    const controller = new AbortController();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once('close', closed);
    if (reply.raw.destroyed || request.raw.aborted) controller.abort();
    try {
      let event = await store.readThreadOutputEvent(threadId, query.eventId, controller.signal)
        || await readCodexOutputSourceEventById(threadId, query.eventId, controller.signal);
      // Live event ids expire when the rollout becomes authoritative. A
      // stable message id can locate the original reply, never grant a path.
      if (!event && query.itemId && threadAgent(threadId)==='codex' &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(query.eventId) &&
          /\.(png|jpe?g|webp|gif)$/i.test(name) && !query.source && !query.directory && !query.browse) {
        const page = await readCodexConversationPreview(threadId, 12, controller.signal);
        const matching = page.filter(row=>row.type==='message.delta' && row.threadId===threadId &&
          row.itemId===query.itemId && row.eventId?.startsWith(`history:${threadId}:`));
        if (matching.length===1) event=matching[0];
      }
      const activityText = event?.type === 'message.delta' ? null : activityOutputImageText(
        event);
      const text = event?.type === 'message.delta' ? event.text : activityText;
      if (text == null) return reply.code(404).send({ error: '找不到这条回复或图片操作记录' });
      if (activityText && (!/\.(png|jpe?g|webp|gif)$/i.test(name) || query.source || query.directory || query.browse)) return reply.code(403).send({ error: '操作预览仅支持该记录中的图片' });
      const cwd = store.visibleThread(threadId)?.projectPath
        || (await desktopSidebar(400)).threads.find(thread => thread.id === threadId)?.cwd
        || (threadId.startsWith('antigravity-') ? (await agyDesktopSessions.readAsync(threadId,undefined,{threadOnly:true}))?.thread.projectPath : '')
        || (threadId.startsWith('zcode-') ? (await zcodeNativeSessions.find(threadId))?.thread.projectPath : '') || '';
      if (viaPublic) {
        try {
          const file = await resolvePublicOutputImage(text, query.path, cwd, (await listProjects(config)).map(project => project.path), event?.type === 'message.delta' ? threadId : undefined);
          if (replyFilePermit(request,reply,file.absolutePath,{type:file.mime,cache:'output',limit:maxOutputImageBytes,image:true})) return;
          return reply.type(file.mime).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(await fs.readFile(file.absolutePath, { signal: controller.signal }));
        } catch (error) { return reply.code(403).send({ error: error instanceof Error ? error.message : '图片不可读取' }); }
      }
      if (query.browse) return reply.header('Cache-Control', 'private, no-store').send(await listThreadOutputDirectory(text, query.directory ?? query.path, cwd, query.directory ? query.path : ''));
      const file = query.directory ? await resolveThreadDirectoryFile(text, query.directory, cwd, query.path) : query.source ? await resolveMarkdownOutputImage(text, query.source, query.path, cwd) : await resolveThreadOutputFile(text, query.path, cwd);
      const type = contentTypeFor(file.fileName);
      if (replyFilePermit(request,reply,file.absolutePath,{type,cache:'output',limit:query.source?maxOutputImageBytes:maxOutputFileBytes})) return;
      return reply.headers(rawFileResponseHeaders(type)).type(type).header('Cache-Control', 'private, no-store').send(await fs.readFile(file.absolutePath, { signal: controller.signal }));
    } finally { reply.raw.off('close', closed); }
  });

  app.get('/api/threads/:threadId/history-image', async (request, reply) => {
    const { threadId } = request.params as { threadId: string };
    const { eventId, index } = z.object({ eventId: z.string().min(1), index: z.coerce.number().int().min(0).max(20) }).parse(request.query);
    const controller = new AbortController();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once('close', closed);
    if (reply.raw.destroyed || request.raw.aborted) controller.abort();
    try {
      const source = await readCodexHistoryImageSource(threadId, eventId, index, (await listProjects(config)).map(project => project.path), controller.signal, true);
      if (!source) return reply.code(404).send({ error: 'not_found' });
      if (source.embedded) return reply.type(source.embedded.mime).header('Content-Length', String(source.embedded.bytes.length))
        .header('Cache-Control', 'private, max-age=300').send(source.embedded.bytes);
      const file = source.file!;
      const type = file.mime ?? contentTypeFor(file.absolutePath);
      if (replyFilePermit(request,reply,file.absolutePath,{type,cache:'history',limit:file.size})) return;
      return reply.type(type).header('Content-Length', String(file.size))
        .header('Cache-Control', 'private, max-age=300')
        .send((await import('node:fs')).createReadStream(file.absolutePath));
    } finally { reply.raw.off('close', closed); }
  });
}
