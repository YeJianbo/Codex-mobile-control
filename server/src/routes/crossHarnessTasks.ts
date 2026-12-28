import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import type { ThreadRecord } from '../types.js';
import type { CrossHarnessTasks, PeerHistoryOptions, PeerTargetsOptions } from '../services/crossHarnessTasks.js';
import { huddleSettingsSchema, cacheHotWindowMs, cacheReuseWindowMs, cleanTaskDisplayName, completionResultVersion } from '../services/crossHarnessTasks.js';
import { compactSubagentResult, receiptEvidence } from '../services/subagentPrompt.js';
import type { EventHub } from '../services/eventHub.js';
import type { StateStore } from '../services/stateStore.js';
import type { SubagentRoles } from '../services/subagentRoles.js';
import { renderSubagentRole, subagentNeed } from '../services/subagentRoles.js';
import { defaultDelegationPolicy, narrowSubagentPolicy } from '../services/subagentPolicy.js';
import { requireAdmin } from './roleAuth.js';
import { replyDirectReadPermit } from './auth.js';
import { yieldToEventLoop } from '../services/sqliteWriteRetry.js';

// Task detail enrichment: expose the child session's real token usage and the
// model the harness actually ran. Missing values stay absent so clients can
// show 未上报/未知 instead of inventing a zero.
type TaskInspect = Awaited<ReturnType<CrossHarnessTasks['inspect']>>;
type TaskReuse = NonNullable<TaskInspect['reuse']>;
type ChildMeta = { tokens?: Record<string, number | null>; actualModel?: string; zcodeSchedule?: unknown };
// AGY native usage and Pi both count cache reads in cumulative input.
function mergeTaskReuse(task: { model?: string; reuse?: TaskReuse }, meta?: ChildMeta): TaskReuse | undefined {
  const base = task.reuse;
  const computed: TaskReuse = {};
  // Compute when serving the response, never cache the countdown in a listing.
  if (base?.lastModelAt) {
    const age = Date.now() - Date.parse(base.lastModelAt);
    if (age >= 0) {
      computed.idleSinceModelSec = Math.floor(age / 1000);
      computed.cacheRemainingSec = Math.max(0, Math.ceil((cacheHotWindowMs - age) / 1000));
      computed.cacheAffinity = age < cacheHotWindowMs ? 'hot' :
        age < cacheReuseWindowMs(task.model ?? '') ? 'recent' : 'unconfirmed';
    }
  }
  const inclusive = /^(pi|antigravity|zcode)::/.test(task.model || '') || /^pi::/.test(meta?.actualModel || '');
  if (inclusive && meta?.tokens) {
    const context = meta.tokens.context, input = meta.tokens.input, cached = meta.tokens.cached;
    if (typeof context === 'number' && Number.isFinite(context) && context >= 0) computed.contextTokens = context;
    if (typeof input === 'number' && Number.isFinite(input) && input > 0 && typeof cached === 'number' && Number.isFinite(cached) && cached >= 0)
      computed.cacheHitPct = Math.min(100, Math.max(0, Math.round((100 * cached / input) * 10) / 10));
  }
  const merged = Object.fromEntries(Object.entries({ ...(base ?? {}), ...computed }).filter(([, value]) => value !== undefined)) as TaskReuse;
  return Object.keys(merged).length ? merged : undefined;
}
function withChildMeta<T extends object>(task: T, meta?: ChildMeta) {
  const reuse = mergeTaskReuse(task as T & { model?: string; reuse?: TaskReuse }, meta);
  return { ...task, ...(meta?.actualModel ? { actualModel: meta.actualModel } : {}), ...(meta?.tokens ? { usage: meta.tokens } : {}), ...(meta?.zcodeSchedule ? { schedule: meta.zcodeSchedule } : {}), ...(reuse ? { reuse } : {}) };
}
function crossTaskDetail(store: StateStore, task: TaskInspect) {
  return task.childId ? withChildMeta(task, store.readAgentMeta(task.childId)) : task;
}
async function assertCrossTaskParent(tasks: CrossHarnessTasks, managedThread: (threadId: string) => Promise<ThreadRecord>, taskId: string, parentId: string) {
  await managedThread(parentId);
  if (!tasks.belongsTo(taskId, parentId)) throw Error('子任务不存在或不属于当前会话');
}

// Query budget for parent-facing reads. HTTP callers that omit `detail`
// keep the historical full payload; an explicit detail=compact returns a
// ~250-char conclusion plus capped file/evidence/reference lists and never
// carries logs, policy or round history. The MCP parent surface requests
// compact by default and full only on request; the MCP card stays full.
const compactResultLimit = 250;
const compactFileLimit = 8;
const compactRefLimit = 4;
const compactTerminalStates = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
type CompactableTask = {
  id: string; parentId?: string; childId?: string | null; name?: string | null; model?: string; effort?: string | null;
  execution?: string; accessMode?: string; state: string; result?: unknown; error?: unknown; createdAt?: string;
  rounds?: Array<{ id: string }>; turnId?: string; batchId?: string; key?: string; dependsOn?: unknown; afterTaskId?: string;
  queueReason?: string; queuePosition?: number | null; queuedAt?: string; lastActivityAt?: string; activityStale?: boolean;
  actualModel?: string; usage?: unknown; schedule?: unknown; parentNotification?: unknown; reuse?: TaskReuse;
};
function boundedText(value: unknown, limit = compactResultLimit) {
  const text = typeof value === 'string' ? value : '';
  const points = [...text];
  return { text: points.length > limit ? points.slice(0, limit).join('') : text, truncated: points.length > limit, chars: points.length };
}
function compactRefs(text: string) {
  const clean = (value: string) => value.replace(/[),.;]+$/, '').slice(0, 200);
  const collect = (pattern: RegExp, limit: number) => {
    const out: string[] = [];
    for (const match of text.matchAll(pattern)) {
      const value = clean(match[0]);
      if (value && !out.includes(value)) out.push(value);
      if (out.length >= limit) break;
    }
    return out;
  };
  return {
    files: collect(/(?:[A-Za-z]:[\\/][^\s'"`<>]+|[\w.%/-]+\.[A-Za-z0-9]{1,12}(?::\d+)?)/g, compactFileLimit),
    evidence: collect(/[\w.%/-]+\.[A-Za-z0-9]{1,12}:\d+/g, compactRefLimit),
    references: collect(/https?:\/\/[^\s'"`<>]+/g, compactRefLimit),
  };
}
function compactable(task: unknown): CompactableTask { return task as CompactableTask; }
function taskRoundId(task: CompactableTask, addressed?: string) {
  if (addressed) return addressed;
  const rounds = Array.isArray(task.rounds) ? task.rounds : [];
  return rounds.length ? rounds[rounds.length - 1]?.id : undefined;
}
function taskResultVersion(task: CompactableTask) {
  if (!compactTerminalStates.has(task.state)) return undefined;
  return completionResultVersion(task.state, typeof task.result === 'string' ? task.result : '', task.error ? String(task.error) : undefined);
}
type ResultPreview = { verification: string; summary: ReturnType<typeof boundedText>; refs: ReturnType<typeof compactRefs> };
function compactTask(taskIn: TaskInspect, addressedRoundId?: string, previews?: Map<string, ResultPreview>) {
  const task = compactable(taskIn);
  const displayName = cleanTaskDisplayName(task.name);
  const result = typeof task.result === 'string' ? task.result : '';
  const version = taskResultVersion(task);
  // Do not cache session metadata, delivery status or the full result. Avoid
  // retaining slices of oversized strings through the extracted references.
  const key = previews && version && result.length <= 16384 ? task.id + ':' + version : undefined;
  let preview = key && previews?.get(key);
  if (!preview) {
    preview = { verification:receiptEvidence(result).label, summary: compactSubagentResult(result), refs: compactRefs(result) };
    if (key && previews) {
      previews.set(key, preview);
      if (previews.size > 512) previews.delete(previews.keys().next().value!);
    }
  }
  const {summary, refs} = preview;
  const roundId = taskRoundId(task, addressedRoundId);
  const errorSummary = task.error ? boundedText(String(task.error)) : undefined;
  return {
    id: task.id, ...(task.parentId ? { parentId: task.parentId } : {}), ...(task.childId ? { childId: task.childId } : {}),
    ...(displayName ? { name: displayName } : {}), model: task.model, ...(task.effort ? { effort: task.effort } : {}), execution: task.execution || 'direct',
    ...(task.accessMode ? { accessMode: task.accessMode } : {}), state: task.state, terminal: compactTerminalStates.has(task.state),
    ...(roundId ? { roundId } : {}), ...(version ? { version } : {}),
    ...(compactTerminalStates.has(task.state)?{verification:preview.verification}:{}),
    resultSummary: summary.text, resultTruncated: summary.truncated, resultChars: summary.chars,
    files: refs.files, evidence: refs.evidence, references: refs.references,
    ...(errorSummary ? { error: errorSummary.text, errorTruncated: errorSummary.truncated } : {}),
    createdAt: task.createdAt,
    ...(task.queueReason ? { queueReason: task.queueReason } : {}), ...(task.queuePosition !== undefined && task.queuePosition !== null ? { queuePosition: task.queuePosition } : {}), ...(task.queuedAt ? { queuedAt: task.queuedAt } : {}),
    ...(task.batchId ? { batchId: task.batchId } : {}), ...(task.key ? { key: task.key } : {}), ...(Array.isArray(task.dependsOn) && task.dependsOn.length ? { dependsOn: task.dependsOn } : {}), ...(task.afterTaskId ? { afterTaskId: task.afterTaskId } : {}),
    ...(task.lastActivityAt ? { lastActivityAt: task.lastActivityAt } : {}), ...(task.activityStale ? { activityStale: true } : {}),
    ...(task.actualModel ? { actualModel: task.actualModel } : {}), ...(task.usage ? { usage: task.usage } : {}), ...(task.schedule ? { schedule: task.schedule } : {}), ...(task.reuse ? { reuse: task.reuse } : {}),
    ...(task.turnId ? { turnId: task.turnId } : {}),
    ...(task.parentNotification ? { parentNotification: task.parentNotification } : {}),
    detail: 'compact' as const,
  };
}
function shortTask(taskIn: TaskInspect, addressedRoundId?: string) {
  const task = compactable(taskIn);
  const displayName = cleanTaskDisplayName(task.name);
  const version = taskResultVersion(task);
  const roundId = taskRoundId(task, addressedRoundId);
  return {
    id: task.id, ...(task.parentId ? { parentId: task.parentId } : {}), ...(task.childId ? { childId: task.childId } : {}),
    ...(displayName ? { name: displayName } : {}), model: task.model, state: task.state, terminal: compactTerminalStates.has(task.state),
    ...(roundId ? { roundId } : {}), ...(version ? { version } : {}), ...(task.reuse ? { reuse: task.reuse } : {}), createdAt: task.createdAt, unchanged: true as const, detail: 'compact' as const,
  };
}
function compactTextFields(value: unknown) {
  const result = typeof value === 'string' ? value : '';
  const summary = compactSubagentResult(result);
  return { ...(result?{verification:receiptEvidence(result).label}:{}),resultSummary: summary.text, resultTruncated: summary.truncated, resultChars: summary.chars, ...compactRefs(result) };
}

export interface CrossHarnessPeerRouteDeps {
  tasks: CrossHarnessTasks;
  store: StateStore;
  assertCrossHarnessLocal: (request: FastifyRequest) => void;
  assertAssistantLocal: (request: FastifyRequest) => void;
  assertPeerSessionProof: (request: { headers: Record<string, unknown> }, reply: { code: (status: number) => { send: (payload: unknown) => unknown } }, childId: string) => Promise<'verified' | 'legacy' | false>;
}

// Sibling peer channel for gateway-managed child sessions. The childId here is
// only a lookup key: the service resolves the real sender from its own task
// link, so a caller cannot name someone else's mailbox.
const peerCaller = z.object({ childId: z.string().min(1).max(256) }).strict();
const peerTargetId = z.string().min(1).max(256);

export function registerCrossHarnessPeerRoutes(app: FastifyInstance, deps: CrossHarnessPeerRouteDeps): void {
  const { tasks: crossHarnessTasks, store, assertCrossHarnessLocal, assertAssistantLocal, assertPeerSessionProof: assertPeer } = deps;
  const settingsPath='/api/mobile-management/huddle/settings';
  app.get(settingsPath, async () => crossHarnessTasks.huddleSettings);
  app.post(settingsPath, async (request,reply) => {
    const patch=huddleSettingsSchema.partial().strict().safeParse(request.body);
    if(!patch.success)return reply.code(400).send({error:'Huddle 设置无效，请检查字段和取值范围'});
    return crossHarnessTasks.updateHuddleSettings(patch.data);
  });
  // Passive inbox summary for peer tool returns: a pure read of the caller's
  // own unread mail. It never marks anything read and never wakes anyone;
  // if it cannot be computed the primary payload still returns without it
  // (additive field, older clients simply ignore its absence).
  const inboxSummaryFor = async (childId: string) => {
    try { return await crossHarnessTasks.peerInboxSummary(childId); } catch { return undefined; }
  };

  app.get('/api/subagents/overview', async request => {
    assertAssistantLocal(request);
    const { limit, detail: detailMode } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(50), detail: z.enum(['compact', 'full']).optional() }).strict().parse(request.query);
    const tasks = await crossHarnessTasks.overview(limit);
    if (detailMode === 'compact') return { tasks: tasks.map(task => compactTask(task as TaskInspect)) };
    const meta = await store.taskAgentMeta(tasks.flatMap(task => task.childId ? [task.childId] : []));
    return { tasks: tasks.map(task => ({ ...withChildMeta(task, task.childId ? meta.get(task.childId) : undefined), result: task.result.slice(-2000) })) };
  });

  // Peer discovery/history options live in CrossHarnessTasks
  // (query/limit/includeIdle for targets, markRead/markProcessed for
  // history): discovery is a read-only projection, and history only marks
  // mail read (markRead=1) or handled (markProcessed=1) when the recipient
  // explicitly asks for it; panel/monitor/internal reads omit both.
  app.get('/api/cross-harness/peer/targets', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const { childId, query, limit, includeIdle } = z.object({
      childId: z.string().min(1).max(256),
      query: z.string().trim().min(1).max(256).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      includeIdle: z.enum(['0', '1']).optional(),
    }).strict().parse(request.query);
    if (!await assertPeer(request, reply, childId)) return;
    const options: PeerTargetsOptions = { ...(query ? { query } : {}), ...(limit !== undefined ? { limit } : {}), ...(includeIdle !== undefined ? { includeIdle: includeIdle === '1' } : {}) };
    const targets = await crossHarnessTasks.peerTargets(childId, options);
    const inboxSummary = await inboxSummaryFor(childId);
    return { targets, ...(inboxSummary ? { inboxSummary } : {}) };
  });
  app.get('/api/cross-harness/peer/history', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const { childId, limit, messageId, markRead, markProcessed } = z.object({
      childId: z.string().min(1).max(256),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      messageId: z.string().trim().min(1).max(256).optional(),
      markRead: z.enum(['0', '1']).optional(),
      markProcessed: z.enum(['0', '1']).optional(),
    }).strict().parse(request.query);
    if (!await assertPeer(request, reply, childId)) return;
    if (markProcessed === '1' && !messageId) return reply.code(400).send({ error: '确认已处理需要指定 messageId' });
    const options: PeerHistoryOptions = { markRead: markRead === '1', markProcessed: markProcessed === '1', ...(messageId ? { messageId } : {}) };
    return crossHarnessTasks.peerHistoryPage(childId, limit, options);
  });
  app.post('/api/cross-harness/peer/send', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const body = z.object({
      childId: z.string().min(1).max(256),
      targetTaskId: peerTargetId,
      // Older clients may still send this flag. It has no effect on delivery or permissions.
      delegate: z.boolean().optional(),
      text: z.string().trim().min(1).max(20000),
      kind: z.enum(['ask', 'tell', 'reply']).optional(),
      ackPolicy: z.enum(['none','received','completed']).optional(),
      ackStatus: z.enum(['received','completed','blocked']).optional(),
      replyTo: z.string().min(1).max(256).optional(),
      replaceMessageId: z.string().trim().min(1).max(256).optional(),
      clientRequestId: z.string().min(1).max(160).optional(),
      expiresAt: z.string().min(1).max(64).optional(),
      rootAskId: z.string().min(1).max(256).optional(),
      parentAskId: z.string().min(1).max(256).optional(),
      budget: z.number().int().min(1).max(64).optional(),
    }).strict().parse(request.body);
    if (!await assertPeer(request, reply, body.childId)) return;
    const { childId, delegate: _legacyDelegate, ...input } = body;
    const proof=request.headers['x-peer-session-proof'];
    const sent = await crossHarnessTasks.peerSend(childId, input, typeof proof==='string'?proof:undefined);
    const inboxSummary = await inboxSummaryFor(childId);
    return reply.code(202).send({ ...sent, ...(inboxSummary ? { inboxSummary } : {}) });
  });
  // A host starting a real prompt can carry fresh peer mail before the
  // first model request. Leave parent progress and idle wake reservations alone.
  app.post('/api/cross-harness/peer/resume', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const {childId}=z.object({childId:z.string().min(1).max(256)}).strict().parse(request.body);
    const proof=request.headers['x-peer-session-proof'];
    if(typeof proof!=='string'||!await crossHarnessTasks.verifyPeerProof(childId,proof))
      return reply.code(403).send({error:'会话证明无效'});
    if(request.raw.aborted||reply.raw.destroyed)return;
    const mail=await crossHarnessTasks.claimPeerMail(childId,false,false,undefined,true);
    if(!mail)return {};
    if(request.raw.aborted||reply.raw.destroyed){
      await crossHarnessTasks.finishPeerMail(childId,mail.claim,'release');
      return;
    }
    return {claim:mail.claim,text:mail.text};
  });
  app.post('/api/cross-harness/peer/injected', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const { childId, claim } = z.object({
      childId: z.string().min(1).max(256),
      claim: z.string().min(1).max(256),
    }).strict().parse(request.body);
    const proof = request.headers['x-peer-session-proof'];
    if (typeof proof !== 'string' || !await crossHarnessTasks.verifyPeerProof(childId, proof))
      return reply.code(403).send({ error: '会话证明无效' });
    const injected=await crossHarnessTasks.confirmPeerMail(childId,claim);
    // The confirmation already landed, so a failed schedule lookup must not
    // turn it into an error response: the hints are additive only, and the
    // progress stream still wakes the client if mail lands during the
    // lookup. When nothing was injected the lookup is skipped entirely.
    let pending:Awaited<ReturnType<CrossHarnessTasks['peerMailSchedule']>>=undefined;
    if(injected&&childId.startsWith('pi-')){
      try{pending=await crossHarnessTasks.peerMailSchedule(childId);}catch{pending=undefined;}
    }
    return {injected,...(pending?.fresh?{more:true}:{}),...(pending?.remindAt?{nextAt:pending.remindAt}:{})};
  });
  // Running-only peer discovery. With childId it is scoped to that trusted
  // sender (same-parent / same-project / grant / workflow); without it, it is
  // the local activity surface's whole running projection. Entries carry only
  // the safe LivePeerTarget fields plus their authorization scope.
  app.get('/api/cross-harness/peer/live-targets', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const { childId } = peerCaller.parse(request.query);
    if (!await assertPeer(request, reply, childId)) return;
    const targets = await crossHarnessTasks.peerLiveTargetsAsync(childId);
    const inboxSummary = await inboxSummaryFor(childId);
    return { targets, ...(inboxSummary ? { inboxSummary } : {}) };
  });
  app.get('/api/cross-harness/peer/live', async (request, reply) => {
    assertCrossHarnessLocal(request);
    const { childId } = z.object({ childId: z.string().min(1).max(256).optional() }).strict().parse(request.query);
    if (childId) { if (!await assertPeer(request, reply, childId)) return; const targets = await crossHarnessTasks.peerLiveTargetsAsync(childId); const inboxSummary = await inboxSummaryFor(childId); return { targets, ...(inboxSummary ? { inboxSummary } : {}) }; }
    if (!await requireAdmin(request, reply)) return;
    return { sessions: await crossHarnessTasks.peerLiveProjectionAsync() };
  });
  // Local management read for the console activity surface: one bound
  // session's peer history with sender/target labels, capped at 24. Unknown
  // or unbound sessions answer 404 so the surface can leave the list empty.
  app.get('/api/cross-harness/peer/activity', async (request, reply) => {
    assertCrossHarnessLocal(request);
    if (!await requireAdmin(request, reply)) return;
    const { sessionId } = z.object({ sessionId: z.string().min(1).max(256) }).strict().parse(request.query);
    const activity = await crossHarnessTasks.peerActivityFor(sessionId, 24);
    if (!activity) return reply.code(404).send({ error: '找不到此会话的 peer 记录' });
    return activity;
  });
  app.get('/api/cross-harness/peer-grants', async (request, reply) => {
    assertCrossHarnessLocal(request);
    if (!await requireAdmin(request, reply)) return;
    return { grants: await crossHarnessTasks.listPeerGrantsAsync() };
  });
  app.post('/api/cross-harness/peer-grants', async (request, reply) => {
    assertCrossHarnessLocal(request);
    if (!await requireAdmin(request, reply)) return;
    const body = z.object({ firstTaskId: z.string().min(1).max(256), secondTaskId: z.string().min(1).max(256), maxMessages: z.number().int().min(1).max(24).default(12) }).strict().parse(request.body);
    return reply.code(201).send({ grant: await crossHarnessTasks.addPeerGrant(body) });
  });
  app.get('/api/cross-harness/peer-grants/:grantId/messages', async (request, reply) => {
    assertCrossHarnessLocal(request);
    if (!await requireAdmin(request, reply)) return;
    const { grantId } = z.object({ grantId: z.string().uuid() }).parse(request.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(24) }).parse(request.query);
    if (replyDirectReadPermit(request, reply)) return;
    return { messages: await crossHarnessTasks.readPeerGrantMessages(grantId, limit) };
  });
  app.post('/api/cross-harness/peer-grants/:grantId/revoke', async (request, reply) => {
    assertCrossHarnessLocal(request);
    if (!await requireAdmin(request, reply)) return;
    const { grantId } = z.object({ grantId: z.string().uuid() }).parse(request.params);
    await crossHarnessTasks.revokePeerGrant(grantId);
    return { ok: true };
  });
}

export interface CrossHarnessTaskRouteDeps {
  parentQuestionNotices?: (parentId:string)=>{id:string;text:string}[];
  takePiWake?: (childId:string,claim:string)=>Promise<string|undefined>;
  onDispatched?: (sessionId:string,label:string)=>void;
  tasks: CrossHarnessTasks;
  store: StateStore;
  hub: EventHub;
  managedThread: (threadId: string) => Promise<ThreadRecord>;
  assertProjectAccess: (projectPath?: string, threadId?: string, allowProjectlessAgyDesktop?: boolean) => Promise<string>;
  subagentRoles: SubagentRoles;
  observeCrossTasks: () => void;
  assertCrossHarnessLocal: (request: FastifyRequest) => void;
  assertAssistantLocal: (request: FastifyRequest) => void;
}

const crossTaskId = z.string().uuid();
const taskListQuery = z.object({
  parentId: z.string().min(1).max(256), consume: z.enum(['0', '1']).optional(),
  detail: z.enum(['compact', 'full','reuse']).optional(),
  harness: z.enum(['pi','zcode','antigravity']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), cursor: z.string().min(1).max(256).optional(),
}).strict().refine(q => q.limit ? q.consume !== '1' : !q.cursor, '分页查询须指定 limit，且不能同时确认回执');
const crossRequestId = z.string().min(1).max(160);
function dispatchOptions(request:FastifyRequest,isMcpPrefix:boolean,limitMs:number){
  const raw=request.headers['x-cmc-dispatch-deadline-ms'];
  const local=Date.now()+limitMs;
  const deadlineMs=raw===undefined?local:Math.min(local,z.coerce.number().int().positive().safe().parse(raw));
  if(deadlineMs<=Date.now())throw Object.assign(Error('派发请求已过期，未提交任务'),{statusCode:408});
  return {acceptEarly:isMcpPrefix,deadlineMs};
}
const crossBatchId = z.string().min(1).max(160);
const terminalTaskStates = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const fallbackModelsSchema = z.array(z.string().min(1).max(512)).max(8).optional();
const parentContextSchema = z.string().trim().min(1).max(1600).optional();
const maxRetriesSchema = z.number().int().min(0).max(5).optional();
const maxBatchWaitTasks = 16;
// A wait target is one task pinned to one round. The round is frozen when the
// wait is opened, so a follow-up that starts a newer round while the parent is
// still waiting can never be read back as the round it is waiting for.
type WaitEntry = { taskId: string; roundId?: string };
function encodeBatchCursor(batchId: string, delivered: string[]) {
  return Buffer.from(JSON.stringify({ v: 1, batchId, delivered: [...new Set(delivered)] }), 'utf8').toString('base64url');
}
function decodeBatchCursor(raw: string | undefined, batchId: string) {
  if (!raw) return new Set<string>();
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { v?: unknown; batchId?: unknown; delivered?: unknown };
    if (parsed?.v !== 1 || parsed.batchId !== batchId) throw Error('cursor');
    return new Set(Array.isArray(parsed.delivered) ? parsed.delivered.filter((value): value is string => typeof value === 'string').slice(0, maxBatchWaitTasks) : []);
  } catch { throw Error('等待游标无效或不属于此批次'); }
}

export function registerCrossHarnessTaskRoutes(app: FastifyInstance, deps: CrossHarnessTaskRouteDeps): void {
  const progressStreams=new Set<PassThrough>();
  app.addHook('preClose',async()=>{for(const stream of progressStreams)stream.end();});
  const { tasks: crossHarnessTasks, store, hub, managedThread, assertProjectAccess, subagentRoles, observeCrossTasks, assertCrossHarnessLocal, assertAssistantLocal } = deps;
  // Native OpenCode owns the run. Only mirror completed public messages and
  // bind the ACP session so a mobile continuation resumes the same history.
  const nativeWrites = new Map<string,Promise<unknown>>();
  app.post('/api/opencode/native-session', async request => {
    assertCrossHarnessLocal(request);
    const body = z.object({
      sessionId:z.string().regex(/^ses_(?!cmc)[\w-]{1,120}$/),
      projectPath:z.string().min(1).max(2048),title:z.string().max(300),
      model:z.string().regex(/^opencode::[^\s/]+\/.+$/).max(320),
      messages:z.array(z.object({id:z.string().regex(/^msg_[\w-]{1,128}$/),
        role:z.enum(['user','assistant']),text:z.string().min(1).max(160000),
        createdAt:z.number().int().positive().max(8640000000000000)})).max(60),
    }).strict().parse(request.body);
    const id='opencode-native-'+body.sessionId;
    const write=(nativeWrites.get(id)??Promise.resolve()).catch(()=>{}).then(async()=>{
      const projectPath=await assertProjectAccess(body.projectPath);
      const prior=store.findStoredThread(id);
      const meta=store.readAgentMeta(id);
      if(store.isThreadHidden(id)||prior?.closureKind||prior?.projectPath&&prior.projectPath!==projectPath||
        (prior||meta?.session)&&meta?.session!==body.sessionId)throw Error('原生会话绑定不可用');
      const title=body.title.trim()||prior?.title||'OpenCode';
      if(!prior)store.writeAgentMeta(id,{model:body.model,session:body.sessionId,transport:'acp',hostScope:'opencode'});
      const seen=new Set<string>(meta?.nativeMessageIds??[]);
      const fresh=body.messages.filter(m=>!seen.has(m.id)&&(!meta?.nativeThrough||m.createdAt>=meta.nativeThrough));
      if(!prior||prior.title!==title||fresh.length){
        const thread=await store.upsertThread({id,title,projectPath,...(!prior?{status:'idle' as const}:{})});
        if(!prior)hub.publish({type:'thread.started',threadId:id,thread});
      }
      let turnId=meta?.nativeTurnId;
      for(const m of fresh){
        if(seen.has(m.id))continue;
        seen.add(m.id);
        if(m.role==='user'||!turnId)turnId=m.id;
        const common={threadId:id,turnId,itemId:m.id,text:m.text,eventId:id+':'+m.id,createdAt:new Date(m.createdAt).toISOString()};
        const event=m.role==='user'?{...common,type:'user.message' as const}:{...common,type:'message.delta' as const,textComplete:true};
        await store.appendEvent(event);
        hub.publish(event,false);
      }
      if(fresh.length)store.writeAgentMeta(id,{...store.readAgentMeta(id),model:body.model,nativeTurnId:turnId,
        nativeThrough:Math.max(...fresh.map(m=>m.createdAt)),nativeMessageIds:[...seen].slice(-120)});
      return {threadId:id};
    });
    nativeWrites.set(id,write);
    try{return await write;}finally{if(nativeWrites.get(id)===write)nativeWrites.delete(id);}
  });
  const fullTask = (task: TaskInspect, addressedRoundId?: string) => {
    const version = taskResultVersion(compactable(task));
    const roundId = taskRoundId(compactable(task), addressedRoundId);
    return { ...task, name: cleanTaskDisplayName(task.name), ...(version ? { version } : {}), ...(roundId ? { roundId } : {}) };
  };
  const detail = (task: TaskInspect, addressedRoundId?: string) => fullTask(crossTaskDetail(store, task), addressedRoundId);
  const previews = new Map<string, ResultPreview>();
  // The service reuses immutable terminal rows until its task DB changes.
  // Session usage lives in a different DB and must stay outside this cache.
  const listCards = new WeakMap<TaskInspect, { full?: ReturnType<typeof fullTask>; compact?: ReturnType<typeof compactTask> }>();
  const presentTask = async (task: TaskInspect, mode: 'compact' | 'full', addressedRoundId?: string) => {
    if(mode==='full')return detail(task,addressedRoundId);
    const card=compactTask(crossTaskDetail(store,task),addressedRoundId,previews);
    if(!card.terminal||!card.roundId||card.verification!=='待补证')return card;
    const hint=await crossHarnessTasks.acceptanceHint(card.id,card.roundId,task.result??'');
    return hint?{...card,acceptanceHint:hint}:card;
  };
  type InspectOptions = Parameters<CrossHarnessTasks['inspect']>[1];
  // One inspect per entry, each pinned to its own round; results stay in entry
  // order so a caller can zip them back to its own member list.
  const inspectEntries = async (entries: WaitEntry[], options?: InspectOptions) => {
    const inspected: TaskInspect[] = [];
    for (let index = 0; index < entries.length; index += 4)
      inspected.push(...await Promise.all(entries.slice(index, index + 4).map(entry => {
        const pinned = entry.roundId || options ? { ...(options || {}), ...(entry.roundId ? { roundId: entry.roundId } : {}) } : undefined;
        return crossHarnessTasks.inspect(entry.taskId, pinned);
      })));
    return inspected;
  };
  const inspectMany = async (taskIds: string[], options?: InspectOptions) => inspectEntries(taskIds.map(taskId => ({ taskId })), options);
  const satisfied = (tasks: TaskInspect[], mode: 'any' | 'all') => mode === 'any'
    ? tasks.some(task => terminalTaskStates.has(task.state))
    : tasks.every(task => terminalTaskStates.has(task.state));
  // One blocking wait for a fixed entry set: 'any' resolves as soon as any
  // entry reaches a terminal state, 'all' only when every entry has. Polling
  // reads stay read-only (no consume options); the caller performs the single
  // final consuming read, so only terminal results actually returned to the
  // parent are ever claimed.
  // `timedOut` is true only when the deadline (not satisfaction, disconnect
  // or error) ended the wait, so anti-spin counting never mistakes an early
  // return for a timeout; `blocked` is true only when the wait actually
  // entered its blocking phase (not an already-satisfied immediate return).
  const waitForEntries = async (entries: WaitEntry[], mode: 'any' | 'all', timeoutMs: number, reply: FastifyReply, inspectOptions?: InspectOptions, opening?: TaskInspect[]): Promise<{ timedOut: boolean; blocked: boolean }> => {
    if (!entries.length) return { timedOut: false, blocked: false };
    if (satisfied(opening ?? await inspectEntries(entries, inspectOptions), mode)) return { timedOut: false, blocked: false };
    return new Promise<{ timedOut: boolean; blocked: boolean }>(resolve => {
      let done = false, checking = false, dirty = false, timedOut = false, debounce: NodeJS.Timeout | undefined;
      const finish = () => { if (done) return; done = true; clearTimeout(deadline); if (debounce) clearTimeout(debounce); unsubscribe(); reply.raw.removeListener('close', finish); resolve({ timedOut, blocked: true }); };
      const check = async () => {
        if (done) return; if (checking) { dirty = true; return; } checking = true;
        try { if (satisfied(await inspectEntries(entries, inspectOptions), mode)) finish(); }
        catch { finish(); }
        finally { checking = false; if (dirty && !done) { dirty = false; void check(); } }
      };
      const unsubscribe = hub.subscribe(event => {
        if (!entries.some(entry => crossHarnessTasks.matches(entry.taskId, event))) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => void check(), 150);
      }, { skipDeltas: true });
      const deadline = setTimeout(() => { timedOut = true; finish(); }, timeoutMs);
      reply.raw.once('close', finish);
      void check();
    });
  };
  const waitForCondition = (taskIds: string[], mode: 'any' | 'all', timeoutMs: number, reply: FastifyReply, inspectOptions?: InspectOptions, opening?: TaskInspect[]) =>
    waitForEntries(taskIds.map(taskId => ({ taskId })), mode, timeoutMs, reply, inspectOptions, opening);
  // P0 anti-spin: per parent+task+fixed-round deadline timeouts that still
  // return `running`. The second consecutive one attaches explicit guidance
  // to stop short polling; callback deliveries wait for the push, while
  // wait-only deliveries keep their durable unread receipt (never lost) and
  // resume with one long wait. Terminal states and round changes reset it.
  interface WaitGuidance { action: 'stop_polling'; consecutiveTimeouts: number; taskId: string; roundId?: string; state: string; delivery: 'callback' | 'wait-only'; message: string }
  type WaitOutcome = { taskId: string; roundId?: string; state: string };
  const waitStreaks = new Map<string, number>();
  const waitStreakKey = (parentId: string, taskId: string, roundId?: string) => `${parentId}\u0000${taskId}\u0000${roundId || ''}`;
  const clearWaitStreaksForTask = (parentId: string, taskId: string) => {
    const prefix = `${parentId}\u0000${taskId}\u0000`;
    for (const key of [...waitStreaks.keys()]) if (key.startsWith(prefix)) waitStreaks.delete(key);
  };
  // External wait metering: exactly one record per external wait request
  // that actually blocked — never per internal poll iteration and never
  // per task/member inside a multi-task or batch wait. A timeout that
  // still returns a running round is an active (spin) poll; any other
  // blocking wait is genuinely blocked time.
  const recordWaitMetric = (scope: { parentThreadId: string; batchId?: string; taskId?: string }, elapsedMs: number, spin: boolean) => {
    if (spin) crossHarnessTasks.recordActivePoll(scope, elapsedMs);
    else crossHarnessTasks.recordBlockedWait(scope, elapsedMs);
  };
  const recordWaitOutcomes = (parentId: string, entries: WaitOutcome[], timedOut: boolean, deliveryOf: (entry: WaitOutcome) => 'callback' | 'wait-only') => {
    const guidance = new Map<string, WaitGuidance>();
    for (const entry of entries) {
      const key = waitStreakKey(parentId, entry.taskId, entry.roundId);
      if (terminalTaskStates.has(entry.state)) { clearWaitStreaksForTask(parentId, entry.taskId); continue; }
      if (!timedOut) continue;
      if (entry.state !== 'running') { waitStreaks.delete(key); continue; }
      const count = (waitStreaks.get(key) || 0) + 1;
      waitStreaks.set(key, count);
      while (waitStreaks.size > 2000) { const oldest = waitStreaks.keys().next().value; if (!oldest) break; waitStreaks.delete(oldest); }
      if (count >= 2) {
        const delivery = deliveryOf(entry);
        guidance.set(entry.taskId, {
          action: 'stop_polling', consecutiveTimeouts: count, taskId: entry.taskId, ...(entry.roundId ? { roundId: entry.roundId } : {}), state: entry.state, delivery,
          message: delivery === 'callback'
            ? '同一父会话、同一轮次已连续两次等待超时仍在运行：请停止短轮询并结束本轮，等待完成回调推送；仅缺证时按原任务和轮次补查。'
            : '同一父会话、同一轮次已连续两次等待超时仍在运行：请停止连续短轮询。本任务为 wait-only，完成不会自动推送接续，但结果会保存在未读回执中、不会丢失；稍后用一次长等（timeoutMs 180000-300000）或 status 读取。',
        });
      }
    }
    return guidance;
  };
  // Batch wait: members and their rounds come from the persisted batch, so the
  // wait addresses exactly the dispatched rounds. Only members not yet handed
  // over are candidates in 'any' mode (the cursor carries what was already
  // delivered); 'all' waits on the whole fixed set and reports what is still
  // open plus why. Claiming stays limited to the MCP lane and the final read.
  const runBatchWait = async (batchId: string, parentId: string, requestedMode: 'any' | 'all' | undefined, timeoutMs: number, consume: boolean, cursorRaw: string | undefined, reply: FastifyReply, mcpLane: boolean, detailMode: 'compact' | 'full' = 'full', knownVersion?: string) => {
    const plan = await crossHarnessTasks.batchWaitPlan(batchId, parentId);
    const mode = requestedMode ?? (plan.wakeOn === 'all' ? 'all' : 'any');
    const delivered = decodeBatchCursor(cursorRaw, plan.batchId);
    const candidates = mode === 'any' ? plan.members.filter(member => !delivered.has(member.roundId)) : plan.members;
    const entries: WaitEntry[] = candidates.map(member => ({ taskId: member.taskId, roundId: member.roundId }));
    const waitStartedAt = Date.now();
    const { timedOut, blocked: waitBlocked } = await waitForEntries(entries, mode, timeoutMs, reply);
    const waitElapsedMs = Math.max(0, Date.now() - waitStartedAt);
    const clientGone = reply.raw.destroyed || reply.raw.writableEnded;
    const snapshots = new Map<string, TaskInspect>();
    for (const member of plan.members) {
      const [snapshot] = await inspectEntries([{ taskId: member.taskId, roundId: member.roundId }]);
      snapshots.set(member.roundId, snapshot);
    }
    // Explicit version-unchanged short response: the caller already holds
    // this batch receipt version, so nothing is claimed again here.
    // The barrier may have committed while the wait was subscribed. Keep
    // the original round bindings and read the new receipt before claiming.
    const receipt = plan.receipt ?? (plan.members.every(member => terminalTaskStates.has(snapshots.get(member.roundId)!.state))
      ? (await crossHarnessTasks.batchWaitPlan(batchId, parentId)).receipt : undefined);
    const unchanged = Boolean(knownVersion && receipt?.version && receipt.version === knownVersion);
    const consumeOptions = !unchanged && !clientGone && !reply.raw.destroyed && !reply.raw.writableEnded && mcpLane && consume ? { consumeByParentId: parentId } : undefined;
    if (consumeOptions)
      for (const member of candidates) {
        const current = snapshots.get(member.roundId);
        if (!current || !terminalTaskStates.has(current.state)) continue;
        const [claimed] = await inspectEntries([{ taskId: member.taskId, roundId: member.roundId }], consumeOptions);
        snapshots.set(member.roundId, claimed);
      }
    const nowDelivered = new Set(delivered);
    for (const member of candidates) if (terminalTaskStates.has(snapshots.get(member.roundId)?.state || '')) nowDelivered.add(member.roundId);
    const guidances = recordWaitOutcomes(parentId, candidates.map(member => ({ taskId: member.taskId, roundId: member.roundId, state: snapshots.get(member.roundId)!.state })), timedOut, () => plan.delivery === 'callback' || plan.delivery === 'passive_then_barrier' ? 'callback' : 'wait-only');
    if (waitBlocked) recordWaitMetric({ parentThreadId: parentId, batchId: plan.batchId }, waitElapsedMs, timedOut && candidates.some(member => snapshots.get(member.roundId)!.state === 'running'));
    const members = plan.members.map(member => {
      const snapshot = snapshots.get(member.roundId)!;
      const failure = 'error' in snapshot ? snapshot.error : undefined;
      const guidance = guidances.get(member.taskId);
      return {
        taskId: member.taskId, roundId: member.roundId, ordinal: member.ordinal, label: cleanTaskDisplayName(member.label) || cleanTaskDisplayName(snapshot.name) || member.label,
        state: snapshot.state, terminal: terminalTaskStates.has(snapshot.state),
        delivered: nowDelivered.has(member.roundId),
        ...(failure ? { error: failure } : {}),
        ...(guidance ? { waitGuidance: guidance } : {}),
      };
    });
    return {
      batchId: plan.batchId, wakeOn: plan.wakeOn, delivery: plan.delivery, mode,
      tasks: unchanged
        ? plan.members.map(member => shortTask(snapshots.get(member.roundId)!, member.roundId))
        : await Promise.all(plan.members.map(async member => { const presented = await presentTask(snapshots.get(member.roundId)!, detailMode, member.roundId); const guidance = guidances.get(member.taskId); return guidance ? { ...presented, waitGuidance: guidance } : presented; })),
      members,
      pending: members.filter(member => !member.terminal).map(member => ({ taskId: member.taskId, roundId: member.roundId, label: member.label, state: member.state, ...(member.error ? { error: member.error } : {}) })),
      blocked: members.filter(member => !member.terminal && member.state === 'waiting_approval').map(member => ({ taskId: member.taskId, roundId: member.roundId, label: member.label, reason: '等待审批' })),
      cursor: encodeBatchCursor(plan.batchId, [...nowDelivered]),
      ...(unchanged && receipt ? { unchanged: true, version: receipt.version } : {}),
      ...(guidances.size ? { waitGuidance: [...guidances.values()] } : {}),
      ...(receipt ? { receipt } : {}),
    };
  };

  // Console clients use the normal authenticated LAN channel; MCP stays loopback
  // only. Both entry points share one task service and parent ownership checks.
  // Count the final parent-facing response, not internal wait probes or panel reads.
  const reads=new Map<string,{since:string;requests:number;fullRequests:number;versionedRows:number;repeatRows:number;unchangedRows:number;resultRows:number;repeatResultRows:number;seen:Map<string,boolean>}>();
  const observeRead=async(request:FastifyRequest,reply:FastifyReply,payload:unknown)=>{
    const {parentId,detail,consume}=request.query as {parentId:string;detail?:string;consume?:string};
    if(reply.statusCode!==200||consume==='0'||!detail||!parentId||!payload)return payload;
    const counters=reads.get(parentId)??{since:new Date().toISOString(),requests:0,fullRequests:0,versionedRows:0,repeatRows:0,unchangedRows:0,resultRows:0,repeatResultRows:0,seen:new Map<string,boolean>()};
    reads.delete(parentId);reads.set(parentId,counters);
    if(reads.size>256)reads.delete(reads.keys().next().value!);
    counters.requests++;
    if(detail==='full')counters.fullRequests++;
    type Row={id:string;roundId?:string;version?:string;progressVersion?:string;unchanged?:boolean;result?:string;resultSummary?:string};
    const {task,tasks}=payload as {task?:Row;tasks?:Row[]};
    for(const row of task?[task]:tasks??[]){
      const version=row.version||row.progressVersion;
      if(!row.id||!row.roundId||!version)continue;
      const key=JSON.stringify([row.id,row.roundId,version,detail]);
      counters.versionedRows++;
      // Progress snapshots can be collapsed by MCP after this route returns.
      // Only terminal bodies count as result reads; an unchanged probe never
      // establishes that this parent has received the original body.
      const hadBody=counters.seen.get(key);
      const hasBody=!!row.version&&!row.unchanged&&!!(row.resultSummary||row.result);
      if(counters.seen.delete(key))counters.repeatRows++;
      if(row.unchanged)counters.unchangedRows++;
      if(hasBody){
        counters.resultRows++;
        if(hadBody)counters.repeatResultRows++;
      }
      counters.seen.set(key,hasBody||!!hadBody);
      if(counters.seen.size>64)counters.seen.delete(counters.seen.keys().next().value!);
    }
    return payload;
  };
  for (const prefix of ['/api/cross-harness', '/api/subagents']) {
    const assertTaskCaller = prefix === '/api/cross-harness' ? assertCrossHarnessLocal : assertAssistantLocal;
    const isMcpPrefix = prefix === '/api/cross-harness';
    const readHooks=isMcpPrefix?{preSerialization:observeRead}:{};
    const postDispatch = (suffix:string, limitMs:number, handle:(request:FastifyRequest, options:ReturnType<typeof dispatchOptions>)=>Promise<unknown>) => {
      app.post(`${prefix}/tasks${suffix}`, async (request, reply) => {
        assertTaskCaller(request);
        const options=dispatchOptions(request,isMcpPrefix,limitMs);
        // The receipt can stall before or after COMMIT. Only the former may
        // roll back; a late result must never send a second HTTP response.
        let timer:NodeJS.Timeout;
        const timeout=new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(Object.assign(Error('派发等待超时，收件状态待确认，请先核对原请求'),{statusCode:504})),Math.max(0,options.deadlineMs-Date.now()));
        });
        try {
          const result=await Promise.race([handle(request,options),timeout]);
          return reply.code(202).send(result);
        } finally { clearTimeout(timer!); }
      });
    };
    app.get(`${prefix}/tasks`, async request => {
      assertTaskCaller(request);
      const { parentId, consume, detail: detailMode, limit, cursor, harness } = taskListQuery.parse(request.query);
      await managedThread(parentId);
      if (detailMode === 'reuse') {
        const recent = (await crossHarnessTasks.listPage(parentId,64)).rows
          .filter(t => t.childId && !t.workflowRunId && (!harness || t.model.startsWith(harness+'::')) &&
            ['completed','interrupted','failed'].includes(t.state))
          .sort((a,b) => (b.reuse?.lastModelAt ?? b.reuse?.lastActivityAt ?? b.rounds.at(-1)?.createdAt ?? b.createdAt)
            .localeCompare(a.reuse?.lastModelAt ?? a.reuse?.lastActivityAt ?? a.rounds.at(-1)?.createdAt ?? a.createdAt)).slice(0,8);
        const meta = await store.taskAgentMeta(recent.map(t => t.childId!));
        return { tasks: recent.map(t => ({
          id:t.id,parentId,name:t.name,projectPath:t.projectPath,workstream:t.workstream??undefined,model:t.model,effort:t.effort,state:t.state,
          reuse:mergeTaskReuse(t,meta.get(t.childId!)),
          ...(t.piAuto!=null?{modelMode:t.piAuto?'auto':'fixed'}:{}),
        })) };
      }
      // The list is a monitoring surface (panel, console, internal polling):
      // read-only by default so listing never consumes a round the parent has
      // not explicitly read. Consumption requires consume=1 here; the explicit
      // single-task status/wait reads below remain the default ACK on MCP.
      const consumeOptions = consume === '1' ? { consumeByParentId: parentId } : undefined;
      const { rows, nextCursor } = limit
        ? await crossHarnessTasks.listPage(parentId, limit, cursor)
        : { rows: await crossHarnessTasks.list(parentId, consumeOptions), nextCursor: undefined };
      const meta = await store.taskAgentMeta(rows.flatMap(row => row.childId ? [row.childId] : []));
      const tasks = [];
      let slice = performance.now();
      for (let offset = 0; offset < rows.length; offset += 128) {
        const page = rows.slice(offset, offset + 128);
        for (const row of page) {
          if (performance.now() - slice >= 6) {
            await yieldToEventLoop();
            slice = performance.now();
          }
          let cards = listCards.get(row);
          if (!cards) { cards = {}; listCards.set(row, cards); }
          const card = detailMode === 'compact'
            ? (cards.compact ??= compactTask(row, undefined, previews))
            : (cards.full ??= fullTask(row));
          tasks.push(row.childId ? withChildMeta(card, meta.get(row.childId)) : card);
        }
      }
      return { tasks, ...(nextCursor ? { nextCursor } : {}), concurrency: await crossHarnessTasks.readConcurrencyStatus(), orchestrationMetrics: crossHarnessTasks.orchestrationMetrics({ parentThreadId: parentId }) };
    });
    if(isMcpPrefix)app.post(`${prefix}/tasks/progress-stream`,async(request,reply)=>{
      assertCrossHarnessLocal(request);
      const {parentId}=z.object({parentId:z.string().min(1).max(256)}).strict().parse(request.body);
      const proof=request.headers['x-peer-session-proof'];
      if(typeof proof!=='string'||!await crossHarnessTasks.verifyPeerProof(parentId,proof))return reply.code(403).send({error:'会话证明无效'});
      // One dirty bit, never a message body. All claims still go through /progress.
      const stream=new PassThrough();
      const unsubscribe=crossHarnessTasks.subscribeProgress(parentId,()=>{
        if(!stream.destroyed&&!stream.writableNeedDrain)stream.write(Buffer.from([1]));
      });
      progressStreams.add(stream);
      const expiry=setTimeout(()=>stream.end(),25*60_000).unref();
      stream.once('close',()=>{clearTimeout(expiry);unsubscribe();progressStreams.delete(stream);});
      reply.raw.once('close',()=>stream.destroy());
      stream.write(Buffer.from([0]));
      return reply.type('application/octet-stream').header('cache-control','no-store').send(stream);
    });
    if(isMcpPrefix)app.post(`${prefix}/peer/pi-wake`,async(request,reply)=>{
      assertCrossHarnessLocal(request);
      const {childId,claim}=z.object({childId:z.string().min(1).max(256),claim:z.string().max(80)}).strict().parse(request.body);
      const proof=request.headers['x-peer-session-proof'];
      if(typeof proof!=='string'||!await crossHarnessTasks.verifyPeerProof(childId,proof))return reply.code(403).send({error:'会话证明无效'});
      const text=await deps.takePiWake?.(childId,claim);
      if(!text)return reply.code(409).send({error:'Huddle 唤醒已失效'});
      return {text};
    });
    if(isMcpPrefix)app.post(`${prefix}/tasks/progress`, async (request,reply) => {
      assertCrossHarnessLocal(request);
      const {parentId,mail:includeMail,progressAck}=z.object({parentId:z.string().min(1).max(256),mail:z.boolean().optional(),progressAck:z.string().max(8192).nullable().optional()}).strict().parse(request.body);
      // Use the host's session proof and the indexed parentId. Rebuilding
      // the entire managed thread directory on every tool would defeat the hook.
      const proof=request.headers['x-peer-session-proof'];
      if(typeof proof!=='string'||!await crossHarnessTasks.verifyPeerProof(parentId,proof))return reply.code(403).send({error:'会话证明无效'});
      if(request.raw.aborted||reply.raw.destroyed)return;
      // Older clients only render lines and cannot acknowledge a mail claim.
      const mail=includeMail?await crossHarnessTasks.claimPeerMail(parentId):undefined;
      // Scheduling hints are optional. A lookup failure must not hide progress.
      let schedule:Awaited<ReturnType<CrossHarnessTasks['peerMailSchedule']>>=undefined;
      if(!mail&&includeMail&&parentId.startsWith('pi-')){
        try{schedule=await crossHarnessTasks.peerMailSchedule(parentId);}catch{schedule=undefined;}
      }
      // Only consume parent progress once all worker I/O is done and the
      // original tool can still receive it.
      if(request.raw.aborted||reply.raw.destroyed){
        if(mail)await crossHarnessTasks.finishPeerMail(parentId,mail.claim,'release');
        return;
      }
      const claimed=await crossHarnessTasks.claimParentProgress(parentId,progressAck).catch(async error=>{
        if(mail)await crossHarnessTasks.finishPeerMail(parentId,mail.claim,'release');
        throw error;
      });
      if(request.raw.aborted||reply.raw.destroyed){
        if(mail)await crossHarnessTasks.finishPeerMail(parentId,mail.claim,'release');
        return;
      }
      const lines=claimed.lines;
      if(!includeMail&&lines.length<3){
        const hint=await crossHarnessTasks.takeExternalHint(parentId);
        if(hint)lines.push(hint);
      }
      const questions=deps.parentQuestionNotices?.(parentId);
      return {lines,progressAck:claimed.progressAck,...(mail?{mail:{claim:mail.claim,text:mail.text}}:{}),
        ...(questions?.length?{questions}:{}),
        ...(lines.length===3?{more:true}:{}),
        ...(schedule?{nextAt:schedule.delay?Date.now()+schedule.delay:schedule.remindAt}:{})};
    });
    app.get(`${prefix}/tasks/unread`, async request => {
      assertTaskCaller(request);
      const { parentId, limit } = z.object({ parentId: z.string().min(1).max(256), limit: z.coerce.number().int().min(1).max(100).default(20) }).strict().parse(request.query);
      await managedThread(parentId);
      // Read-only persisted-receipt query for the parent's next tool result:
      // terminal rounds not yet consumed by this parent, per round, capped,
      // oldest first. No task inspect, no consumption; explicit status/wait
      // remain the only claim. Registered before :taskId so 'unread' is not
      // parsed as a task id.
      return { unreadNotifications: await crossHarnessTasks.unreadParentNotifications(parentId, limit) };
    });
    // Batch D/P1-3 status surfaces: live multi-dimensional concurrency pool
    // plus real-count orchestration metrics. Registered before :taskId so
    // the static segments win over the task-id parameter.
    app.get(`${prefix}/concurrency`, async request => {
      assertTaskCaller(request);
      const { parentId, batchId, taskId } = z.object({ parentId: z.string().min(1).max(256).optional(), batchId: crossBatchId.optional(), taskId: crossTaskId.optional() }).strict().parse(request.query);
      if (parentId) await managedThread(parentId);
      return { concurrency: await crossHarnessTasks.readConcurrencyStatus(), orchestrationMetrics: crossHarnessTasks.orchestrationMetrics({ parentThreadId: parentId, batchId, taskId }) };
    });
    app.get(`${prefix}/tasks/metrics`, async request => {
      assertTaskCaller(request);
      const { parentId, batchId, taskId } = z.object({ parentId: z.string().min(1).max(256).optional(), batchId: crossBatchId.optional(), taskId: crossTaskId.optional() }).strict().parse(request.query);
      if (parentId) await managedThread(parentId);
      const r=parentId&&!batchId&&!taskId?reads.get(parentId):undefined;
      return { orchestrationMetrics: crossHarnessTasks.orchestrationMetrics({ parentThreadId: parentId, batchId, taskId }),
        automaticDispatch:await crossHarnessTasks.automaticDispatchMetrics({parentId,batchId,taskId}),
        ...(r?{parentReads:{since:r.since,requests:r.requests,fullRequests:r.fullRequests,fullRequestRate:r.fullRequests/r.requests,
          versionedRows:r.versionedRows,repeatRows:r.repeatRows,repeatRowRate:r.versionedRows?r.repeatRows/r.versionedRows:null,
          unchangedRows:r.unchangedRows,resultRows:r.resultRows,repeatResultRows:r.repeatResultRows,
          repeatResultRate:r.resultRows?r.repeatResultRows/r.resultRows:null}}:{}) };
    });
    app.post(`${prefix}/concurrency-policy`, async (request, reply) => {
      assertTaskCaller(request);
      if (!await requireAdmin(request, reply)) return;
      const positive = z.number().int().min(1).max(100000);
      const body = z.object({
        globalMax: positive.optional(), perParentMax: positive.optional(), defaultPerHarness: positive.optional(),
        perHarness: z.record(z.string(), positive).optional(), perModel: z.record(z.string().min(1).max(512), positive).optional(),
        maxQueue: z.number().int().min(0).max(100000).optional(),
        sharedGroups: z.array(z.object({
          name: z.string().min(1).max(128).optional(), max: positive,
          models: z.array(z.string().min(1).max(512)).max(64).optional(),
          harnesses: z.array(z.string().min(1).max(64)).max(64).optional(),
          members: z.array(z.string().min(1).max(512)).max(64).optional(),
        }).strict()).max(32).optional(),
      }).strict().parse(request.body);
      return { concurrency: await crossHarnessTasks.updateConcurrencyPolicy(body) };
    });
    // Batch wait: one blocking request for up to 16 tasks instead of N
    // single-task polls. taskIds accepts a comma-separated value or a
    // repeated query parameter; duplicates collapse, order is preserved.
    // Registered before :taskId so 'wait' is not parsed as a task id.
    // Round-specific claiming (roundId/expectedVersion) stays a
    // single-task-only concept and is not accepted here.
    app.get(`${prefix}/tasks/wait`, readHooks, async (request, reply) => {
      assertTaskCaller(request);
      const { timeoutMs, parentId, consume, mode, taskIds, batchId, cursor, detail: detailMode, knownVersion } = z.object({
        timeoutMs: z.coerce.number().int().min(1).max(300000).default(15000), parentId: z.string().min(1).max(256),
        consume: z.enum(['0', '1']).optional(), mode: z.enum(['any', 'all']).optional(), detail: z.enum(['compact', 'full']).optional(), knownVersion: z.string().min(1).max(128).optional(),
        batchId: crossBatchId.optional(), cursor: z.string().min(1).max(4096).optional(),
        taskIds: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(maxBatchWaitTasks)])
          .transform(value => Array.from(new Set((Array.isArray(value) ? value : [value]).flatMap(entry => entry.split(',')).map(entry => entry.trim()).filter(Boolean))))
          .pipe(z.array(crossTaskId).min(1).max(maxBatchWaitTasks)).optional(),
      }).strict().refine(body => Boolean(body.batchId) !== Boolean(body.taskIds), 'batchId 与 taskIds 二选一').parse(request.query);
      await managedThread(parentId);
      if (batchId) return runBatchWait(batchId, parentId, mode, timeoutMs, consume !== '0', cursor, reply, isMcpPrefix, detailMode ?? 'full', knownVersion);
      if (cursor) throw Error('等待游标只能用于批次等待');
      const ids = taskIds!;
      if (knownVersion && ids.length > 1) throw Error('knownVersion 仅适用于单个任务或批次回执等待');
      for (const taskId of ids) if (!crossHarnessTasks.belongsTo(taskId, parentId)) throw Error('子任务不存在或不属于当前会话');
      const opening = await inspectMany(ids);
      const waitStartedAt = Date.now();
      const { timedOut, blocked: waitBlocked } = await waitForCondition(ids, mode ?? 'any', timeoutMs, reply, undefined, opening);
      const waitElapsedMs = Math.max(0, Date.now() - waitStartedAt);
      const clientGone = reply.raw.destroyed || reply.raw.writableEnded;
      const consumeOptions = !clientGone && isMcpPrefix && consume !== '0' ? { consumeByParentId: parentId } : undefined;
      const finalTasks = await inspectMany(ids, knownVersion ? { ...consumeOptions, knownVersion } : consumeOptions);
      const unchangedVersion = knownVersion && taskResultVersion(compactable(finalTasks[0]!)) === knownVersion ? knownVersion : undefined;
      const guidances = recordWaitOutcomes(parentId, finalTasks.map(task => ({ taskId: task.id, roundId: taskRoundId(compactable(task)), state: task.state })), timedOut, entry => compactable(finalTasks.find(task => task.id === entry.taskId)!).parentNotification ? 'callback' : 'wait-only');
      if (waitBlocked) recordWaitMetric(ids.length === 1 ? { parentThreadId: parentId, taskId: ids[0] } : { parentThreadId: parentId }, waitElapsedMs, timedOut && finalTasks.some(task => task.state === 'running'));
      if (unchangedVersion) return { tasks: finalTasks.map(task => shortTask(task)), mode: mode ?? 'any', unchanged: true, version: unchangedVersion };
      return { tasks: await Promise.all(finalTasks.map(async task => { const presented = await presentTask(task, detailMode ?? 'full'); const guidance = guidances.get(task.id); return guidance ? { ...presented, waitGuidance: guidance } : presented; })), mode: mode ?? 'any', ...(guidances.size ? { waitGuidance: [...guidances.values()] } : {}) };
    });
    app.get(`${prefix}/tasks/:taskId`, readHooks, async request => {
      assertTaskCaller(request);
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const { parentId, consume, roundId, expectedVersion, detail: detailMode, knownVersion } = z.object({ parentId: z.string().min(1).max(256), consume: z.enum(['0', '1']).optional(), roundId: z.string().min(1).max(256).optional(), expectedVersion: z.string().min(1).max(128).optional(), detail: z.enum(['compact', 'full']).optional(), knownVersion: z.string().min(1).max(128).optional() }).strict().parse(request.query);
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, parentId);
      // Explicit status read: roundId addresses one exact round (older rounds
      // come from their persisted receipt) and only that round is confirmed;
      // without roundId the latest round is read as before. expectedVersion,
      // when given, must match that round's current version to claim it.
      // The writer compares knownVersion with the terminal result it commits.
      const inspectOptions = { ...(isMcpPrefix && consume !== '0' ? { consumeByParentId: parentId } : {}), ...(roundId ? { roundId } : {}), ...(expectedVersion ? { expectedVersion } : {}), ...(knownVersion ? { knownVersion } : {}) };
      const snapshot = await crossHarnessTasks.inspect(taskId, Object.keys(inspectOptions).length ? inspectOptions : undefined);
      if (knownVersion && (!expectedVersion || expectedVersion === knownVersion) && taskResultVersion(compactable(snapshot)) === knownVersion) {
        const selected = taskRoundId(compactable(snapshot), roundId);
        return { task: shortTask(snapshot, roundId), unchanged: true, version: knownVersion, ...(selected ? { roundId: selected } : {}) };
      }
      const task = await presentTask(snapshot, detailMode ?? 'full', roundId);
      if (!isMcpPrefix || !task.roundId || !['starting', 'queued', 'running'].includes(task.state)) return { task };
      // Fingerprint the full result before truncation. Heartbeats alone do not
      // advance progress; a stale transition, queue move or model change does.
      const raw = compactable(snapshot);
      const context = JSON.stringify([taskId, task.roundId, task.state, raw.childId, raw.turnId,
        raw.queuePosition, raw.queueReason, !!raw.activityStale, compactable(task).actualModel, raw.error]);
      const progressVersion = 'progress:' + completionResultVersion(context, typeof raw.result === 'string' ? raw.result : '');
      return { task: { ...task, progressVersion } };
    });
    app.get(`${prefix}/tasks/:taskId/wait`, readHooks, async (request, reply) => {
      assertTaskCaller(request);
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const { timeoutMs, parentId, consume, roundId, expectedVersion, detail: detailMode, knownVersion } = z.object({ timeoutMs: z.coerce.number().int().min(1).max(300000).default(15000), parentId: z.string().min(1).max(256), consume: z.enum(['0', '1']).optional(), roundId: z.string().min(1).max(256).optional(), expectedVersion: z.string().min(1).max(128).optional(), detail: z.enum(['compact', 'full']).optional(), knownVersion: z.string().min(1).max(128).optional() }).strict().parse(request.query);
      const roundOptions = roundId ? { roundId } : undefined;
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, parentId);
      // Internal wait polling is read-only: observing the terminal round during
      // a poll must not consume it (a disconnect before the final response
      // would lose the wake without the parent ever seeing the result). Only
      // the final read returned below consumes, by task+round+version, and it
      // is skipped entirely when the client has already gone away.
      const opening = await crossHarnessTasks.inspect(taskId, roundOptions);
      // Already holding this exact terminal version: answer short now,
      // without waiting or claiming, unless an explicit expectedVersion
      // contradicts it (that claim check keeps its historical refusal).
      if (knownVersion) {
        const version = taskResultVersion(compactable(opening));
        if (version && version === knownVersion && (!expectedVersion || expectedVersion === version))
          return { task: shortTask(opening, roundId), unchanged: true, version };
      }
      const waitStartedAt = Date.now();
      const { timedOut, blocked: waitBlocked } = await waitForCondition([taskId], 'any', timeoutMs, reply, roundOptions, [opening]);
      const waitElapsedMs = Math.max(0, Date.now() - waitStartedAt);
      const clientGone = reply.raw.destroyed || reply.raw.writableEnded;
      const consumeOptions = { ...(!clientGone && isMcpPrefix && consume !== '0' ? { consumeByParentId: parentId } : {}), ...(roundId ? { roundId } : {}), ...(expectedVersion ? { expectedVersion } : {}) };
      const finalTask = await crossHarnessTasks.inspect(taskId, knownVersion ? { ...consumeOptions, knownVersion } : Object.keys(consumeOptions).length ? consumeOptions : undefined);
      const unchangedVersion = knownVersion && (!expectedVersion || expectedVersion === knownVersion) && taskResultVersion(compactable(finalTask)) === knownVersion ? knownVersion : undefined;
      const finalRoundId = taskRoundId(compactable(finalTask), roundId);
      const guidances = recordWaitOutcomes(parentId, [{ taskId, roundId: finalRoundId, state: finalTask.state }], timedOut, () => compactable(finalTask).parentNotification ? 'callback' : 'wait-only');
      if (waitBlocked) recordWaitMetric({ parentThreadId: parentId, taskId }, waitElapsedMs, timedOut && finalTask.state === 'running');
      const guidance = guidances.get(taskId);
      if (unchangedVersion) return { task: shortTask(finalTask, roundId), unchanged: true, version: unchangedVersion };
      const presented = await presentTask(finalTask, detailMode ?? 'full', roundId);
      return { task: guidance ? { ...presented, waitGuidance: guidance } : presented, ...(guidance ? { waitGuidance: guidance } : {}) };
    });
    // Batch dispatch: every member is validated first, then the batch, its
    // ordered members, their task rows, rounds and directory claims are written
    // in one transaction before anything is submitted. A replayed
    // clientRequestId returns the same batch; different parameters conflict.
    postDispatch('/batch', 20000, async (request, options) => {
      const body = z.object({
        id: crossRequestId.optional(), clientRequestId: crossRequestId.optional(),
        parentId: z.string().min(1).max(256),
        parentContext: parentContextSchema,
        wakeOn: z.enum(['each', 'all']).default('all'),
        delivery: z.enum(['wait','callback','passive','passive_then_barrier']).optional(),
        fallbackModels: fallbackModelsSchema, maxRetries: maxRetriesSchema,
        tasks: z.array(z.object({
          taskId: crossTaskId.optional(), workstream: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/).optional(),
          model: z.string().min(1).max(512).optional(), effort: z.string().max(80).optional(), role: z.string().max(64).optional(), need: subagentNeed.optional(),
          label: z.string().trim().min(1).max(80).optional(),
          text: z.string().trim().min(1).max(200000),
          approval: z.enum(['ask', 'auto', 'full']).optional(),
          readOnly: z.boolean().optional(), writablePaths: z.array(z.string().min(1).max(1024)).max(32).optional(),
          execution: z.enum(['direct', 'native-schedule']).optional(),
          key: z.string().trim().min(1).max(80).regex(/^[^\s\u0000-\u001f\u007f]+$/).optional(),
          dependsOn: z.array(z.string().trim().min(1).max(256)).max(16).optional(),
          afterTaskId: z.string().trim().min(1).max(256).optional(),
          fallbackModels: fallbackModelsSchema, maxRetries: maxRetriesSchema,
        }).strict()).min(1).max(maxBatchWaitTasks),
      }).strict().parse(request.body);
      const parent = await managedThread(body.parentId);
      if (!parent.projectPath) throw Error('父会话没有可用的项目目录');
      const projectPath = await assertProjectAccess(parent.projectPath, body.parentId);
      const members: Parameters<CrossHarnessTasks['batchStart']>[0]['tasks'] = [];
      const reusedTaskIds = new Set<string>();
      const presets = body.tasks.some(m => m.need && !m.model && !m.role) ? await subagentRoles.list() : undefined;
      for (const [index, member] of body.tasks.entries()) {
        if (member.taskId) {
          if (member.workstream !== undefined) throw Error('工作线标识不能与 taskId 同时指定');
          if (member.need !== undefined) throw Error(`批次成员 #${index + 1}：续派沿用原任务，不接受 need`);
          if (member.role !== undefined) throw Error(`批次成员 #${index + 1}：续派不能指定 role，原任务沿用既有角色和会话`);
          if (member.execution !== undefined) throw Error(`批次成员 #${index + 1}：续派不能指定 execution，原任务沿用既有执行方式`);
          if (reusedTaskIds.has(member.taskId)) throw Error(`批次成员 #${index + 1}：同一任务在一个批次中只能续派一次`);
          reusedTaskIds.add(member.taskId);
          if (member.afterTaskId === member.taskId) throw Error(`批次成员 #${index + 1}：续派成员不能依赖自身任务`);
          const requestedModel = member.model === undefined ? undefined : member.model.trim();
          const requestedEffort = member.effort === undefined ? undefined : member.effort.trim();
          if (requestedModel !== undefined && requestedModel !== 'auto' && !/^pi::[^/\s]+\/\S+$/.test(requestedModel))
            throw Error(`批次成员 #${index + 1}：续派只能指定 Pi 模型（pi::提供方/型号）或 auto`);
          if (requestedEffort !== undefined && !requestedEffort) throw Error(`批次成员 #${index + 1}：续派思考等级不能为空`);
          members.push({
            taskId: member.taskId, text: member.text,
            ...(requestedModel !== undefined ? { model: requestedModel } : {}),
            ...(requestedEffort !== undefined ? { effort: requestedEffort } : {}),
            ...(member.approval !== undefined ? { approval: member.approval } : {}),
            ...(member.readOnly !== undefined ? { accessMode: member.readOnly ? 'read' as const : 'write' as const } : {}),
            ...(member.writablePaths !== undefined ? { writablePaths: member.writablePaths } : {}),
            ...(member.label !== undefined ? { name: member.label } : {}),
            ...(member.key !== undefined ? { key: member.key } : {}),
            ...(member.dependsOn !== undefined ? { dependsOn: member.dependsOn } : {}),
            ...(member.afterTaskId !== undefined ? { afterTaskId: member.afterTaskId } : {}),
            ...(member.fallbackModels !== undefined ? { fallbackModels: member.fallbackModels } : {}),
            ...(member.maxRetries !== undefined ? { maxRetries: member.maxRetries } : {}),
          });
          continue;
        }
        const role = await subagentRoles.resolve(member.role, member.model ? undefined : member.need, presets);
        const model = member.model ?? role?.model;
        const rolePolicy = role ? narrowSubagentPolicy(defaultDelegationPolicy(), projectPath, role) : undefined;
        const writablePaths = rolePolicy && member.writablePaths !== undefined ? narrowSubagentPolicy(rolePolicy, projectPath, { writablePaths: member.writablePaths }).writablePaths ?? undefined : member.writablePaths ?? role?.writablePaths;
        if (role?.readOnly && member.readOnly === false) throw Error(`批次成员 #${index + 1} 不能扩大所选角色的只读权限`);
        const readOnly = role?.readOnly === true ? true : member.readOnly;
        members.push({
          workstream: member.workstream, model, effort: member.effort ?? role?.effort, text: member.text, execution: member.execution,
          accessMode: readOnly === undefined ? undefined : readOnly ? 'read' as const : 'write' as const,
          writablePaths, approval: member.approval,
          roleContext: role ? renderSubagentRole(role) : undefined, name: member.label ?? role?.name,
          key: member.key, dependsOn: member.dependsOn, afterTaskId: member.afterTaskId,
          fallbackModels: member.fallbackModels ?? body.fallbackModels, maxRetries: member.maxRetries ?? body.maxRetries,
        });
      }
      observeCrossTasks();
      const batch = await crossHarnessTasks.batchStart({
        id: body.id ?? body.clientRequestId ?? randomUUID(), parentId: body.parentId, projectPath,
        parentContext: body.parentContext, wakeOn: body.wakeOn, delivery: body.delivery, tasks: members,
        fallbackModels: body.fallbackModels, maxRetries: body.maxRetries,
      }, options);
      if (isMcpPrefix) deps.onDispatched?.(body.parentId, body.tasks.map(t => t.label).filter(Boolean).slice(0, 3).join('、'));
      return batch;
    });
    // Read-back of one batch (members, persisted rounds and the logical
    // receipt). Registered as a static segment, so it never collides with
    // :taskId; nothing here inspects live tasks or claims a result.
    app.get(`${prefix}/tasks/batches/:batchId`, async request => {
      assertTaskCaller(request);
      const { batchId } = z.object({ batchId: crossBatchId }).parse(request.params);
      const { parentId, detail: detailMode, knownVersion } = z.object({ parentId: z.string().min(1).max(256), detail: z.enum(['compact', 'full']).optional(), knownVersion: z.string().min(1).max(128).optional() }).strict().parse(request.query);
      await managedThread(parentId);
      const snapshot = await crossHarnessTasks.batchSnapshot(batchId, parentId, knownVersion);
      // Batch handoff/receipt budget: knownVersion against the logical
      // receipt version answers with member states only, no result text.
      if (knownVersion && snapshot.receipt?.version === knownVersion)
        return { batch: { batchId: snapshot.batchId, parentId: snapshot.parentId, wakeOn: snapshot.wakeOn, delivery: snapshot.delivery, unchanged: true, receipt: { receiptId: snapshot.receipt.receiptId, version: snapshot.receipt.version, state: snapshot.receipt.state }, members: snapshot.members.map(member => ({ taskId: member.taskId, roundId: member.roundId, ordinal: member.ordinal, label: cleanTaskDisplayName(member.label) || member.label, state: member.state, resultVersion: member.resultVersion })) }, unchanged: true, version: snapshot.receipt.version };
      if (detailMode !== 'compact') return { batch: snapshot };
      return { batch: { ...snapshot, detail: 'compact' as const, members: snapshot.members.map(member => { const { result, ...rest } = member; return { ...rest, ...compactTextFields(result), terminal: terminalTaskStates.has(member.state) }; }), ...(snapshot.receipt ? { receipt: { ...snapshot.receipt, members: snapshot.receipt.members.map(member => { const { result, ...rest } = member; return { ...rest, ...compactTextFields(result) }; }) } } : {}) } };
    });
    // Explicit acknowledgement of one receipt version. Idempotent for the same
    // version; an older version can never settle a newer result. The historical
    // single-task status/wait claim path is unchanged and keeps working.
    app.post(`${prefix}/tasks/ack`, async request => {
      assertTaskCaller(request);
      const body = z.object({
        parentId: z.string().min(1).max(256),
        receiptId: z.string().min(1).max(256),
        version: z.string().min(1).max(128),
      }).strict().parse(request.body);
      await managedThread(body.parentId);
      return crossHarnessTasks.ackReceipt(body);
    });
    postDispatch('', 20000, async (request, options) => {
      const body = z.object({
        id: crossRequestId.optional(), clientRequestId: crossRequestId.optional(),
        parentId: z.string().min(1).max(256), model: z.string().min(1).max(512).optional(), effort: z.string().max(80).optional(), role: z.string().max(64).optional(), label: z.string().trim().min(1).max(80).optional(),
        need: subagentNeed.optional(), parentContext: parentContextSchema, text: z.string().trim().min(1).max(200000),
        approval: z.enum(['ask', 'auto', 'full']).optional(),
        readOnly: z.boolean().optional(), writablePaths: z.array(z.string().min(1).max(1024)).max(32).optional(),
        execution: z.enum(['direct', 'native-schedule']).optional(),
        fallbackModels: fallbackModelsSchema, maxRetries: maxRetriesSchema,
      }).strict().parse(request.body);
      const parent = await managedThread(body.parentId);
      if (!parent.projectPath) throw Error('父会话没有可用的项目目录');
      const projectPath = await assertProjectAccess(parent.projectPath, body.parentId);
      const role = await subagentRoles.resolve(body.role, body.model ? undefined : body.need);
      const model = body.model ?? role?.model;
      const rolePolicy = role ? narrowSubagentPolicy(defaultDelegationPolicy(), projectPath, role) : undefined;
      const writablePaths = rolePolicy && body.writablePaths !== undefined ? narrowSubagentPolicy(rolePolicy, projectPath, { writablePaths: body.writablePaths }).writablePaths ?? undefined : body.writablePaths ?? role?.writablePaths;
      if (role?.readOnly && body.readOnly === false) throw Error('本次任务不能扩大所选角色的只读权限');
      const readOnly = role?.readOnly === true ? true : body.readOnly;
      observeCrossTasks();
      const task = await crossHarnessTasks.create({
        id: body.id ?? body.clientRequestId ?? randomUUID(), parentId: body.parentId, projectPath,
        model, effort: body.effort ?? role?.effort, text: body.text, parentContext: body.parentContext, execution: body.execution,
        accessMode: readOnly === undefined ? undefined : readOnly ? 'read' : 'write', writablePaths, approval: body.approval,
        roleContext: role ? renderSubagentRole(role) : undefined, name: body.label ?? role?.name,
        fallbackModels: body.fallbackModels, maxRetries: body.maxRetries,
        intent: JSON.stringify(body),
      }, options);
      if (isMcpPrefix && body.label) deps.onDispatched?.(body.parentId, body.label);
      return { task };
    });
    postDispatch('/:taskId/followup', 10000, async (request, options) => {
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const body = z.object({
        id: crossRequestId.optional(), clientRequestId: crossRequestId.optional(),
        parentId: z.string().min(1).max(256), text: z.string().trim().min(1).max(200000),
        model: z.string().trim().min(1).max(512).optional(), effort: z.string().trim().min(1).max(80).optional(),
        approval: z.enum(['ask', 'auto', 'full']).optional(),
        readOnly: z.boolean().optional(),
        writablePaths: z.array(z.string().min(1).max(1024)).max(32).optional(),
        fallbackModels: fallbackModelsSchema, maxRetries: maxRetriesSchema,
      }).strict().parse(request.body);
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, body.parentId);
      return { task: detail(await crossHarnessTasks.followup(taskId, { id: body.id ?? body.clientRequestId ?? randomUUID(), text: body.text, model: body.model, effort: body.effort, accessMode: body.readOnly === undefined ? undefined : body.readOnly ? 'read' : 'write', writablePaths: body.writablePaths, approval: body.approval, fallbackModels: body.fallbackModels, maxRetries: body.maxRetries }, options)) };
    });
    // Parent-only round peek/steer: ownership is asserted here
    // (managedThread + belongsTo) before the service is touched, and the
    // service payload is returned verbatim as the top-level object
    // (parentId/taskId/roundId included). Peek is a non-consuming preview;
    // claiming a terminal result stays with the explicit status/wait reads.
    app.post(`${prefix}/tasks/:taskId/peek`, async request => {
      assertTaskCaller(request);
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const body = z.object({
        parentId: z.string().min(1).max(256),
        roundId: z.string().min(1).max(256).optional(),
        lines: z.number().int().min(1).max(100).default(20),
      }).strict().parse(request.body);
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, body.parentId);
      return crossHarnessTasks.peek(taskId, { parentId: body.parentId, ...(body.roundId ? { roundId: body.roundId } : {}), lines: body.lines });
    });
    app.post(`${prefix}/tasks/:taskId/steer`, async request => {
      assertTaskCaller(request);
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const body = z.object({
        id: crossRequestId.optional(), clientRequestId: crossRequestId.optional(),
        parentId: z.string().min(1).max(256),
        roundId: z.string().min(1).max(256),
        text: z.string().trim().min(1).max(16000),
      }).strict().parse(request.body);
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, body.parentId);
      return crossHarnessTasks.steer(taskId, { parentId: body.parentId, roundId: body.roundId, text: body.text, id: body.id ?? body.clientRequestId ?? randomUUID() });
    });
    app.post(`${prefix}/tasks/:taskId/stop`, async request => {
      assertTaskCaller(request);
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const { parentId } = z.object({ parentId: z.string().min(1).max(256) }).strict().parse(request.body);
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, parentId);
      return { task: detail(await crossHarnessTasks.stop(taskId,parentId)) };
    });
    app.post(`${prefix}/tasks/:taskId/hide`, async request => {
      assertTaskCaller(request);
      const { taskId } = z.object({ taskId: crossTaskId }).parse(request.params);
      const { parentId } = z.object({ parentId: z.string().min(1).max(256) }).strict().parse(request.body);
      await assertCrossTaskParent(crossHarnessTasks, managedThread, taskId, parentId);
      await crossHarnessTasks.hide(taskId); return { ok: true };
    });
  }
}
