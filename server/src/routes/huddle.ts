import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createGzip, constants } from 'node:zlib';
import { z } from 'zod';
import { AgentBus, HuddleError, type HuddleSnapshot } from '../services/agentBus.js';
import type { HuddleConversationsPage, HuddleThreadSendInput, HuddleThreadSendResult, RemoteMcpTaskPage } from '../services/crossHarnessTasks.js';
import { getGatewayIdentity, requireAdmin } from './roleAuth.js';
import type { WorkspaceHistory } from '../services/workspaceHistory.js';
import type { ParentDelegation } from '../services/subagentThreads.js';

// Human Huddle routes live at the exact gateway paths in
// docs/huddle-agent-collaboration.md (/api/console-management/huddle/...).
// They are registered as concrete Fastify routes, so they win over the
// console-management wildcard forwarder without changing its allow-list,
// and keep management behind requireAdmin. Paired devices only receive
// visible members with the explicit members query. The stream is a direct SSE
// route for the same reason: the loopback forwarder buffers whole bodies
// and can never carry a never-ending stream.
//
// POST /api/cross-harness/huddle/:action is the internal MCP surface for
// block B. It reuses the existing cross-harness local-only registration
// (assertCrossHarnessLocal, passed in from index.ts) plus the per-session
// peer proof. The actor is always resolved from the bound childId; any
// actor field in the body is rejected by the strict schemas below.

export interface HuddleRouteDeps {
  bus: AgentBus;
  isLinkedTask: (sessionId: string) => boolean;
  parentDelegation: (sessionId: string) => Promise<ParentDelegation | undefined> | ParentDelegation | undefined;
  workspaceHistory?: WorkspaceHistory;
  // Local-admin read of tasks delegated through the remote Gemini MCP
  // listener. Optional so older registrations keep working; the route then
  // answers 404 instead of inventing an empty list. The remote MCP listener
  // itself never gets this route: it is a separate app with OAuth scoping.
  remoteMcpTasks?: (options: { limit: number; cursor?: string }) => Promise<RemoteMcpTaskPage>;
  visibleMembers?: (request: FastifyRequest) => Promise<(sessionId: string) => {title:string} | undefined>;
  authorizeThreadRead?: (request: FastifyRequest, reply: FastifyReply, threadId: string) => Promise<boolean>;
  // User-initiated send in one already-authorized main session's own Huddle
  // conversation. The route verifies admin + thread access; the service
  // keeps the session's own mailbox and ordinary peer ACL, never an Agent proof.
  huddleThreadSend?: (threadId: string, input: HuddleThreadSendInput) => Promise<HuddleThreadSendResult>;
  huddleThreadTargets?: (threadId: string) => Promise<{peerId:string;name:string}[]>;
  // History reads never consume mail or change peer permissions.
  huddleConversations?: (options: {
    sessionId: string;
    peerId?: string;
    limit: number;
    cursor?: string;
  }, request: FastifyRequest) => HuddleConversationsPage | Promise<HuddleConversationsPage>;
  assertCrossHarnessLocal: (request: FastifyRequest) => void;
  /**本机宿主机标识，用于联邦事件拉取帧的来源 hostId；默认 'local'。*/
  localHostId?: string;
  assertPeerSession: (
    request: FastifyRequest,
    reply: FastifyReply,
    childId: string,
  ) => Promise<'verified' | 'legacy' | false>;
}

const agentId = z.string().trim().min(1).max(512);
const requestId = z.string().trim().min(1).max(160);

const createGroupSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    memberAgentIds: z.array(agentId).max(16).optional(),
    requestId: requestId.optional(),
  })
  .strict();
const patchMembersSchema = z
  .object({
    add: z.array(agentId).max(16).optional(),
    remove: z.array(agentId).max(16).optional(),
  })
  .strict();
const sendMessageSchema = z
  .object({
    toAgentId: agentId.optional(),
    mentions: z.array(agentId).max(16).optional(),
    text: z.string().trim().min(1).max(8000),
    requestId,
    replyTo: z.string().trim().min(1).max(256).optional(),
    rootAskId: z.string().trim().min(1).max(256).optional(),
    parentAskId: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
const directMessageSchema = z.object({
  toAgentId: z.string().trim().min(1).max(200).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), '目标编号无效'),
  text: z.string().trim().min(1).max(8000),
  requestId: z.string().trim().min(1).max(160),
}).strict();
const threadMessageSchema = z
  .object({
    peerId: z.string().trim().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), '目标编号无效'),
    kind: z.enum(['tell', 'ask', 'reply']),
    text: z.string().trim().min(1).max(20000),
    replyTo: z.string().trim().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), '回复引用无效').optional(),
    clientRequestId: z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/, '请求编号无效'),
  })
  .strict()
  .refine((body) => (body.kind === 'reply' ? Boolean(body.replyTo) : !body.replyTo), {
    message: '回复必须且只有 reply 携带 replyTo',
    path: ['replyTo'],
  });
const roleSchema = z.object({ role: z.string().trim().min(1).max(80).nullable() }).strict();
const agentActionSchema = z
  .object({
    action: z.enum(['steer', 'pause', 'resume', 'retry', 'cancel']),
    text: z.string().trim().min(1).max(8000).optional(),
  })
  .strict();
const seatTierEnum = z.enum(['ask', 'plan', 'readonly', 'auto_edit', 'full']);
const respondSchema = z.union([
  z.object({
    decision: z.enum(['accept', 'decline']),
    scope: z.enum(['once', 'turn', 'group']).optional(),
    turnId: z.string().trim().min(1).max(256).optional(),
    isDangerous: z.boolean().optional(),
    isOutOfBounds: z.boolean().optional(),
    pattern: z.string().max(200).optional(),
  }).strict(),
  z
    .object({
      answers: z.record(z.string(), z.object({ answers: z.array(z.string().max(20000)).length(1) })),
    })
    .strict(),
]);
const groupParams = z.object({ groupId: z.string().min(1).max(256) });
const agentParams = z.object({ agentId });
const interactionParams = z.object({ requestId: z.string().min(1).max(256) });

function parse<T>(schema: z.ZodType<T>, value: unknown, reply: FastifyReply): T | undefined {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  reply.code(400).send({ error: 'bad_request', issues: result.error.issues });
  return undefined;
}

async function fail(error: unknown, reply: FastifyReply): Promise<unknown> {
  if (error instanceof HuddleError) return reply.code(error.status).send({ error: error.message });
  throw error;
}

export function registerHuddleRoutes(app: FastifyInstance, deps: HuddleRouteDeps): void {
  const { bus } = deps;
  const prefix = '/api/console-management/huddle';
  // Live SSE cleanups, released together on app close so a hijacked stream
  // can never keep the server (or this registration) alive past shutdown.
  const streamCleanups = new Set<() => void>();
  // Subscribers share a snapshot object, but revisions can repeat across rebuilds.
  const streamFrames = new WeakMap<HuddleSnapshot, Buffer>();
  app.addHook('onClose', async () => {
    for (const cleanup of [...streamCleanups]) cleanup();
    streamCleanups.clear();
  });

  app.get(`${prefix}/state`, async (request, reply) => {
    const identity = getGatewayIdentity(request);
    const query = request.query as {view?: string};
    if (request.method === 'GET' && query.view === 'members' && Object.keys(query).length === 1 &&
        identity?.deviceId && identity.certificate && deps.visibleMembers) {
      // The shell verifies the device signature. Never include admin mail,
      // initiator metadata, raw activities or non-visible group membership.
      const [snapshot, visible] = await Promise.all([bus.snapshot(), deps.visibleMembers(request)]);
      const members = (rows: HuddleSnapshot['soloAgents']) => rows.flatMap(row => {
        const {agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,activity,files,currentTask} = row;
        if (!sessionId || !visible(sessionId)) return [];
        return [{agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,currentTask,
          activity:activity && {label:activity.label},files}];
      });
      const groups = snapshot.groups.map(group => ({members:members(group.members)})).filter(group => group.members.length);
      return reply.header('Cache-Control','no-store').send({revision:snapshot.revision,soloAgents:members(snapshot.soloAgents),groups});
    }
    if (!(await requireAdmin(request, reply))) return;
    const snapshot=await bus.snapshot();
    reply.header('Cache-Control', 'no-store');
    if ((request.query as {view?:string}).view==='members') {
      const member=({agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,activity,recentActivities,files,initiator,externalMail,workspace,projectName,groupId,harness,role,currentTask}:HuddleSnapshot['soloAgents'][number])=>
        ({agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,activity,recentActivities,files,initiator,externalMail,workspace,projectName,groupId,harness,role,currentTask});
      return reply.send({revision:snapshot.revision,soloAgents:snapshot.soloAgents.map(member),
        groups:snapshot.groups.map(group=>({members:group.members.map(member)}))});
    }
    return reply.send(snapshot);
  });

  const commit = z.string().regex(/^[a-f0-9]{40}$/);
  const session = z.object({sessionId:agentId}).strict();
  const changeList = session.extend({
    limit:z.coerce.number().int().min(1).max(100).default(50),
    before:commit.optional(),agentId:agentId.optional(),
    file:z.string().min(1).max(4096).refine(file=>!file.startsWith('/')&&!file.split('/').includes('..')&&!/[\\:\x00-\x1f]/.test(file)).optional(),
  });
  app.get(prefix+'/changes', async (request,reply)=>{
    if(!(await requireAdmin(request,reply,{localOnly:true})))return;
    const query=parse(changeList,request.query,reply);
    if(!query)return;
    const repo=await deps.workspaceHistory?.repository(query.sessionId);
    if(!repo)return reply.code(404).send({error:'找不到会话工作区'});
    try{return reply.header('Cache-Control','no-store').send(await repo.list(query));}
    catch{return reply.code(500).send({error:'读取工作区变更失败'});}
  });
  app.get(prefix+'/changes/:commit',async(request,reply)=>{
    if(!(await requireAdmin(request,reply,{localOnly:true})))return;
    const query=parse(session,request.query,reply);
    if(!query)return;
    const params=parse(z.object({commit}),request.params,reply);
    if(!params)return;
    const repo=await deps.workspaceHistory?.repository(query.sessionId);
    if(!repo)return reply.code(404).send({error:'找不到会话工作区'});
    try{return reply.header('Cache-Control','no-store').send(await repo.detail(params.commit));}
    catch{return reply.code(404).send({error:'未找到这次变更'});}
  });

  // Delegated remote-MCP tasks for the local management page. Same admin
  // identity as Huddle state, tightened to loopback-only (no public proxy,
  // no forwarded headers): the list carries real child session ids, so only
  // a trusted local administrator may read it. Read-only; it reuses the
  // CrossHarnessTasks rows the remote listener already wrote.
  app.get(`${prefix}/remote-mcp-tasks`, async (request, reply) => {
    if (!(await requireAdmin(request, reply, { localOnly: true }))) return;
    const query = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(100).default(20),
        cursor: z.string().min(1).max(512).optional(),
      }),
      request.query,
      reply,
    );
    if (!query) return;
    if (!deps.remoteMcpTasks) return reply.code(404).send({ error: '未提供此远程任务列表' });
    try {
      return reply.header('Cache-Control', 'no-store').send(await deps.remoteMcpTasks(query));
    } catch (error) {
      if (error instanceof Error && /cursor/i.test(error.message)) return reply.code(400).send({ error: 'cursor 无效' });
      throw error;
    }
  });

  const conversationPage = z.object({
    peerId: agentId.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  });
  const adminPage = conversationPage.extend({ sessionId: agentId });
  async function readConversations(query: z.infer<typeof adminPage>, reply: FastifyReply) {
    if (!deps.huddleConversations) return reply.code(404).send({ error: '未提供此会话列表' });
    try {
      return reply.header('Cache-Control', 'no-store').send(await deps.huddleConversations(query,reply.request));
    } catch (error) {
      if (error instanceof Error && /cursor/i.test(error.message)) return reply.code(400).send({ error: 'cursor 无效' });
      throw error;
    }
  }

  app.get(`${prefix}/conversations`, async (request, reply) => {
    if (!(await requireAdmin(request, reply, { localOnly: true }))) return;
    const query = parse(adminPage, request.query, reply);
    if (query) return readConversations(query, reply);
  });

  app.get('/api/threads/:threadId/huddle/conversations', async (request, reply) => {
    if (!deps.authorizeThreadRead) return reply.code(404).send({ error: '未提供此会话列表' });
    const { threadId } = request.params as { threadId: string };
    const page = parse(conversationPage.strict(), request.query, reply);
    if (!page || !(await deps.authorizeThreadRead(request, reply, threadId))) return;
    return readConversations({ ...page, sessionId: threadId }, reply);
  });

  // Local authenticated user send inside one thread's Huddle conversation.
  // Same authorization split as direct-message: the admin identity speaks for
  // the fixed human operator, and the thread access check proves the user may
  // manage this session. The sender stays the session's own mailbox, so the
  // reply binding, workspace scope and real delivery receipt run through the
  // ordinary peer queue without minting an Agent proof.
  app.post('/api/threads/:threadId/huddle/messages', async (request, reply) => {
    if (!deps.huddleThreadSend || !deps.authorizeThreadRead) {
      return reply.code(404).send({ error: '未提供此会话发送' });
    }
    if (!(await requireAdmin(request, reply, { localOnly: true }))) return;
    const { threadId } = request.params as { threadId: string };
    if (!threadId || threadId.length > 512) return reply.code(400).send({ error: 'bad_request' });
    if (!(await deps.authorizeThreadRead(request, reply, threadId))) return;
    const body = parse(threadMessageSchema, request.body, reply);
    if (!body) return;
    try {
      const result = await deps.huddleThreadSend(threadId, {
        peerId: body.peerId,
        kind: body.kind,
        text: body.text,
        ...(body.replyTo ? { replyTo: body.replyTo } : {}),
        clientRequestId: body.clientRequestId,
      });
      const autoWake = typeof result.message.autoWake === 'boolean' ? result.message.autoWake : undefined;
      return reply.code(result.duplicate ? 200 : 202).header('Cache-Control', 'no-store').send({
        message: result.message,
        duplicate: result.duplicate,
        state: result.message.state,
        deliveryState: result.message.deliveryState,
        ...(autoWake === undefined ? {} : { autoWake }),
      });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get('/api/threads/:threadId/huddle/targets', async (request, reply) => {
    if (!deps.huddleThreadTargets || !deps.authorizeThreadRead) return reply.code(404).send({ error: '未提供联系人发现' });
    if (!(await requireAdmin(request, reply, { localOnly: true }))) return;
    const { threadId } = request.params as { threadId: string };
    if (!threadId || threadId.length > 512) return reply.code(400).send({ error: 'bad_request' });
    if (!(await deps.authorizeThreadRead(request, reply, threadId))) return;
    const peers = await deps.huddleThreadTargets(threadId);
    return reply.header('Cache-Control', 'no-store').send({ peers });
  });

  app.get(`${prefix}/stream`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    if (reply.raw.destroyed || reply.raw.writableEnded) return;
    const acceptsGzip=request.headers['accept-encoding']?.split(',').some(value=>
      /^gzip(?:\s*;\s*q\s*=\s*(?:1(?:\.0{0,3})?|0\.\d{1,3}))?$/i.test(value.trim())&&!/;\s*q\s*=\s*0(?:\.0*)?\s*$/i.test(value));
    // Flush each SSE record immediately and keep dictionaries independent.
    const gzip=acceptsGzip?createGzip({level:1,flush:constants.Z_FULL_FLUSH}):undefined;
    const output=gzip??reply.raw;
    const blocked=()=>reply.raw.writableNeedDrain||output.writableNeedDrain;
    reply.raw.writeHead(200, {
      Vary:'Accept-Encoding',
      ...(gzip?{'Content-Encoding':'gzip'}:{}),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    let scheduled: NodeJS.Timeout | undefined;
    let lastRevision = -1;
    let lastSentAt = 0;
    let sending = false;
    let dirty = true;
    let retryMs = 0;
    const send = async () => {
      scheduled = undefined;
      if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
      if (blocked()) return;
      dirty = false;
      sending = true;
      try {
        // Shared snapshot: AgentBus coalesces concurrent builds and serves
        // the fresh cache, so N streams never recompute N times per burst.
        const snapshot: HuddleSnapshot = await bus.snapshot();
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
        retryMs = 0;
        if (snapshot.revision === lastRevision) return;
        if (blocked()) { dirty = true; return; }
        let frame = streamFrames.get(snapshot);
        if (!frame) {
          frame = Buffer.from(`data: ${JSON.stringify(snapshot)}\n\n`);
          streamFrames.set(snapshot, frame);
        }
        output.write(frame);
        lastRevision = snapshot.revision;
        lastSentAt = Date.now();
      } catch {
        // Initial and terminal snapshots may have no later invalidation.
        dirty = true;
        retryMs = Math.min(15000, retryMs ? retryMs * 2 : 1000);
      } finally {
        sending = false;
        if (dirty) schedule();
      }
    };
    // At most one recompute per second per stream: hub invalidations arrive
    // on every streamed token, and a trailing call still delivers the final
    // state after the burst settles.
    const schedule = () => {
      if (closed) return;
      dirty = true;
      if (scheduled || sending || blocked()) return;
      const wait = Math.max(250, retryMs, 1000 - (Date.now() - lastSentAt));
      scheduled = setTimeout(() => void send(), wait);
      scheduled.unref?.();
    };
    const drained = () => { if (dirty) schedule(); };
    reply.raw.on('drain', drained);
    gzip?.on('drain',drained);
    const unsubscribe = bus.subscribe(schedule);
    const heartbeat = setInterval(() => {
      if (!closed && !sending && !blocked() && !reply.raw.writableEnded && !reply.raw.destroyed) output.write(': heartbeat\n\n');
    }, 25_000);
    heartbeat.unref?.();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      gzip?.off('drain',drained);
      gzip?.destroy();
      reply.raw.off('drain', drained);
      reply.raw.off('close', cleanup);
      reply.raw.off('error', cleanup);
      unsubscribe();
      clearInterval(heartbeat);
      if (scheduled) clearTimeout(scheduled);
      streamCleanups.delete(cleanup);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    };
    streamCleanups.add(cleanup);
    reply.raw.once('close', cleanup);
    reply.raw.once('error', cleanup);
    if(gzip){gzip.once('error',cleanup);gzip.pipe(reply.raw,{end:false});}
    void send();
    // Returning the raw response keeps Fastify from trying to serialize the
    // (already sent) reply again; the socket lives until the client closes.
    return reply.hijack();
  });

  app.post(`${prefix}/groups`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const body = parse(createGroupSchema, request.body, reply);
    if (!body) return;
    try {
      const group = await bus.createGroup({ ...body, operator: 'human' });
      return reply.code(201).header('Cache-Control', 'no-store').send({ group });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.patch(`${prefix}/groups/:groupId/members`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    const body = parse(patchMembersSchema, request.body, reply);
    if (!params || !body) return;
    try {
      const group = await bus.patchMembers(params.groupId, body, 'human');
      return reply.header('Cache-Control', 'no-store').send({ group });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.delete(`${prefix}/groups/:groupId`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    if (!params) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.dissolveGroup(params.groupId, 'human'));
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get(`${prefix}/groups/:groupId/events`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    if (!params) return;
    const query = parse(
      z.object({
        cursor: z.string().max(256).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }),
      request.query,
      reply,
    );
    if (!query) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.groupEvents(params.groupId, query));
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/groups/:groupId/message`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    const body = parse(sendMessageSchema, request.body, reply);
    if (!params || !body) return;
    try {
      // Broadcast mode when `toAgentId` is omitted or `mentions` are supplied.
      if (!body.toAgentId || (body.mentions && body.mentions.length)) {
        const mentions = body.mentions ?? (body.toAgentId ? [body.toAgentId] : []);
        const result = await bus.postGroupBroadcast(params.groupId, {
          text: body.text,
          requestId: body.requestId,
          mentions,
          operator: 'human',
          rootAskId: body.rootAskId,
          parentAskId: body.parentAskId,
        });
        return reply.code(result.duplicate ? 200 : 202).header('Cache-Control', 'no-store').send({
          event: result.event,
          wakeTargets: result.wakeTargets,
          receipts: result.receipts,
          receipt: result.receipts[0] ?? null,
          state: result.receipts[0]?.state ?? 'broadcast',
          duplicate: result.duplicate,
        });
      }
      const result = await bus.sendGroupMessage(params.groupId, { ...body, toAgentId: body.toAgentId, operator: 'human' });
      return reply.code(result.duplicate ? 200 : 202).header('Cache-Control', 'no-store').send({
        event: result.event,
        receipt: result.receipt,
        message: result.receipt,
        // The receipt fields are also flattened for clients that only render
        // the queue state.
        state: result.receipt.state,
        duplicate: result.duplicate,
      });
    } catch (error) {
      return fail(error, reply);
    }
  });

  // ---- Agent Hive Phase 2 & 3 routes ----------------------------------------
  app.get(`${prefix}/groups/:groupId/tasks`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    if (!params) return;
    try {
      return reply.header('Cache-Control', 'no-store').send({ tasks: await bus.listRoomTasks(params.groupId) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/groups/:groupId/tasks`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    const body = parse(z.object({
      tasks: z.array(z.object({
        taskId: z.string().trim().min(1).max(128).optional(),
        title: z.string().trim().min(1).max(200),
        files: z.array(z.string().max(512)).max(64).optional(),
      }).strict()).min(1).max(64),
    }).strict(), request.body, reply);
    if (!params || !body) return;
    try {
      return reply.code(201).header('Cache-Control', 'no-store').send({ tasks: await bus.createRoomTasks(params.groupId, body.tasks) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/groups/:groupId/tasks/:taskId/claim`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(z.object({ groupId: z.string().min(1).max(256), taskId: z.string().min(1).max(128) }), request.params, reply);
    const body = parse(z.object({
      assigneeAgentId: agentId,
      expectedRevision: z.number().int().min(1).optional(),
      files: z.array(z.string().max(512)).max(64).optional(),
    }).strict(), request.body, reply);
    if (!params || !body) return;
    try {
      return reply.header('Cache-Control', 'no-store').send({ task: await bus.claimRoomTask(params.groupId, params.taskId, body) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/groups/:groupId/tasks/:taskId/complete`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(z.object({ groupId: z.string().min(1).max(256), taskId: z.string().min(1).max(128) }), request.params, reply);
    const body = parse(z.object({
      expectedRevision: z.number().int().min(1).optional(),
      files: z.array(z.string().max(512)).max(64).optional(),
      status: z.enum(['done', 'closed', 'open']).optional(),
    }).strict(), request.body, reply);
    if (!params || !body) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.completeRoomTask(params.groupId, params.taskId, body));
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get(`${prefix}/groups/:groupId/blind-rounds`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    if (!params) return;
    try {
      return reply.header('Cache-Control', 'no-store').send({ rounds: await bus.listBlindRounds(params.groupId, true) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/groups/:groupId/blind-rounds`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    const body = parse(z.object({
      prompt: z.string().trim().min(1).max(8000),
      participantIds: z.array(agentId).max(16).optional(),
    }).strict(), request.body, reply);
    if (!params || !body) return;
    try {
      return reply.code(201).header('Cache-Control', 'no-store').send(await bus.startBlindRound(params.groupId, { ...body, operator: 'human' }));
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get(`${prefix}/groups/:groupId/policies`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(groupParams, request.params, reply);
    if (!params) return;
    try {
      return reply.header('Cache-Control', 'no-store').send({ seatPolicies: await bus.listSeatPolicies(params.groupId) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.patch(`${prefix}/groups/:groupId/members/:agentId/policy`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(z.object({ groupId: z.string().min(1).max(256), agentId }), request.params, reply);
    const body = parse(z.object({ tier: seatTierEnum }).strict(), request.body, reply);
    if (!params || !body) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.setSeatPolicy(params.groupId, params.agentId, body.tier));
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get(`${prefix}/proposals`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const query = parse(z.object({ status: z.enum(['pending', 'approved', 'rejected']).optional() }), request.query, reply);
    if (!query) return;
    try {
      return reply.header('Cache-Control', 'no-store').send({ proposals: await bus.listRoomProposals(query.status) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/proposals/:proposalId/decide`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(z.object({ proposalId: z.string().min(1).max(160) }), request.params, reply);
    const body = parse(z.object({ decision: z.enum(['approved', 'rejected']) }).strict(), request.body, reply);
    if (!params || !body) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.decideRoomProposal(params.proposalId, body.decision));
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get(`${prefix}/approval-rules`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const query = parse(z.object({ groupId: z.string().max(256).optional() }), request.query, reply);
    if (!query) return;
    try {
      return reply.header('Cache-Control', 'no-store').send({ rules: await bus.listApprovalRules(query.groupId) });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.delete(`${prefix}/approval-rules/:ruleId`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(z.object({ ruleId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/) }), request.params, reply);
    if (!params) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.revokeApprovalRule(params.ruleId));
    } catch (error) {
      return fail(error, reply);
    }
  });

  // Human-operator direct message to one explicitly named, ungrouped main
  // session. This is intentionally separate from group routing: no room or
  // grant is invented, the sender is the fixed host operator, and the
  // snapshot/peer layer rejects ambiguous names, grouped targets and
  // non-main sessions.
  app.post(`${prefix}/direct-message`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const body = parse(directMessageSchema, request.body, reply);
    if (!body) return;
    try {
      const result = await bus.sendDirectMessage({ ...body });
      return reply.code(result.duplicate ? 200 : 202).header('Cache-Control', 'no-store').send({
        receipt: result,
        message: result,
        state: result.state,
        duplicate: result.duplicate ?? false,
      });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/agents/:agentId/role`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(agentParams, request.params, reply);
    const body = parse(roleSchema, request.body, reply);
    if (!params || !body) return;
    try {
      const agent = await bus.setRole(params.agentId, body.role, 'human');
      return reply.header('Cache-Control', 'no-store').send({ agent });
    } catch (error) {
      return fail(error, reply);
    }
  });

  // Human intervention for one agent, forwarded through AgentBus to the
  // host port. Unconfigured hosts answer a structured 501 (never a
  // silent no-op), so the management UI can say so instead of pretending.
  app.post(`${prefix}/agents/:agentId/action`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(agentParams, request.params, reply);
    const body = parse(agentActionSchema, request.body, reply);
    if (!params || !body) return;
    try {
      const result = await bus.agentAction(params.agentId, body.action, { text: body.text, operator: 'human' });
      return reply.header('Cache-Control', 'no-store').send(result);
    } catch (error) {
      if (error instanceof HuddleError && error.status === 501) {
        return reply.code(501).header('Cache-Control', 'no-store').send({
          error: 'agent_action_not_supported',
          message: error.message,
          agentId: params.agentId,
          action: body.action,
        });
      }
      return fail(error, reply);
    }
  });

  app.post(`${prefix}/interactions/:requestId/respond`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    const params = parse(interactionParams, request.params, reply);
    const body = parse(respondSchema, request.body, reply);
    if (!params || !body) return;
    try {
      return reply.header('Cache-Control', 'no-store').send(await bus.respondInteraction(params.requestId, body));
    } catch (error) {
      return fail(error, reply);
    }
  });

  // Phase 4 read-only federation incremental stream endpoint for paired hosts.
  // Allows either a verified mTLS client certificate (`TLSSocket.authorized`)
  // or a loopback SSH tunnel (`assertCrossHarnessLocal`). Never trusts bare headers.
  app.get('/api/cross-harness/federation/events', async (request, reply) => {
    const tlsSocket = request.raw.socket as { encrypted?: boolean; authorized?: boolean };
    const verifiedMtls = Boolean(tlsSocket?.encrypted && tlsSocket?.authorized);
    if (!verifiedMtls) {
      deps.assertCrossHarnessLocal(request);
    }
    const query = parse(z.object({
      groupId: z.string().trim().min(1).max(256),
      afterEventId: z.string().trim().min(1).max(256).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }), request.query, reply);
    if (!query) return;
    try {
      // 来源 hostId 必须来自本机配置，绝不能取调用方传入的 x-peer-host-id。
      const hostId = deps.localHostId || 'local';
      const page = await bus.federationEvents(query.groupId, { afterEventId: query.afterEventId, limit: query.limit });
      const events = page.events.map((e) => ({ eventId: e.id, hostId, groupId: e.groupId, payload: e, createdAt: e.createdAt }));
      return reply.header('Cache-Control', 'no-store').send({
        events,
        lastEventId: page.lastEventId,
        hasMore: page.hasMore,
        ...(page.cursorMissing ? { cursorMissing: true } : {}),
        hostId,
      });
    } catch (error) {
      return fail(error, reply);
    }
  });

  // Internal MCP surface for block B. Actions are closed; anything else is
  // a 404 rather than a guess.
  app.post('/api/cross-harness/huddle/:action', async (request, reply) => {
    const { action } = request.params as { action: string };
    const knownActions = [
      'me', 'declare-role', 'discover-agents', 'read-handoff', 'agent-discover', 'publish-event', 'put-handoff',
      'broadcast', 'group-events', 'room-tasks', 'claim-task', 'complete-task', 'blind-answer', 'propose-room',
    ] as const;
    if (!(knownActions as readonly string[]).includes(action)) {
      return reply.code(404).send({ error: '未提供此 Huddle 操作' });
    }
    deps.assertCrossHarnessLocal(request);
    const schemas = {
      me: z.object({
        childId: z.string().min(1).max(256),
        name: z.string().trim().min(1).max(80).optional(),
        charter: z.string().trim().max(500).optional(),
        doing: z.string().trim().max(500).optional(),
      }).strict(),
      'declare-role': z.object({ childId: z.string().min(1).max(256), role: z.string().trim().min(1).max(80) }).strict(),
      'discover-agents': z.object({ childId: z.string().min(1).max(256) }).strict(),
      'read-handoff': z.object({ childId: z.string().min(1).max(256), handoffId: z.string().min(1).max(256), expectedGeneration: z.number().int().min(1).optional() }).strict(),
      'agent-discover': z.object({
        childId: z.string().min(1).max(256),
        harness: z.string().trim().min(1).max(128).optional(),
        status: z.enum(['idle', 'running', 'waiting_approval', 'waiting_lease', 'error']).optional(),
        workspacePrefix: z.string().trim().min(1).max(4096).optional(),
        scope: z.string().trim().max(256).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }).strict(),
      'publish-event': z.object({
        childId: z.string().min(1).max(256),
        type: z.enum(['turn.completed', 'approval.requested', 'error', 'artifact.ready', 'agent.registered', 'agent.status', 'agent.expired', 'peer.message', 'handoff.written']),
        summary: z.string().max(500).optional(),
        data: z.record(z.string(), z.unknown()).optional(),
        generation: z.number().int().min(1).optional(),
      }).strict(),
      'put-handoff': z.object({
        childId: z.string().min(1).max(256),
        toAgentId: z.string().trim().min(1).max(512).optional(),
        groupId: z.string().trim().min(1).max(256).optional(),
        text: z.string().min(1).max(8000),
        generation: z.number().int().min(1).optional(),
        requestId: z.string().trim().min(1).max(160).optional(),
      }).strict(),
      broadcast: z.object({
        childId: z.string().min(1).max(256),
        groupId: z.string().trim().min(1).max(256),
        text: z.string().trim().min(1).max(8000),
        requestId: z.string().trim().min(1).max(160),
        mentions: z.array(agentId).max(16).optional(),
        rootAskId: z.string().trim().min(1).max(256).optional(),
        parentAskId: z.string().trim().min(1).max(256).optional(),
      }).strict(),
      'group-events': z.object({
        childId: z.string().min(1).max(256),
        groupId: z.string().trim().min(1).max(256),
        cursor: z.string().max(256).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }).strict(),
      'room-tasks': z.object({
        childId: z.string().min(1).max(256),
        groupId: z.string().trim().min(1).max(256),
      }).strict(),
      'claim-task': z.object({
        childId: z.string().min(1).max(256),
        groupId: z.string().trim().min(1).max(256),
        taskId: z.string().trim().min(1).max(128),
        expectedRevision: z.number().int().min(1).optional(),
        files: z.array(z.string().max(512)).max(64).optional(),
      }).strict(),
      'complete-task': z.object({
        childId: z.string().min(1).max(256),
        groupId: z.string().trim().min(1).max(256),
        taskId: z.string().trim().min(1).max(128),
        expectedRevision: z.number().int().min(1).optional(),
        files: z.array(z.string().max(512)).max(64).optional(),
      }).strict(),
      'blind-answer': z.object({
        childId: z.string().min(1).max(256),
        groupId: z.string().trim().min(1).max(256),
        roundId: z.string().trim().min(1).max(128),
        text: z.string().trim().min(1).max(8000),
      }).strict(),
      'propose-room': z.object({
        childId: z.string().min(1).max(256),
        title: z.string().trim().min(1).max(120),
        mode: z.enum(['free', 'split_work', 'blind']),
        memberAgentIds: z.array(agentId).min(1).max(16),
        seatPolicies: z.record(z.string(), seatTierEnum).optional(),
        requestId: z.string().trim().min(1).max(160).optional(),
      }).strict(),
    } as const;
    const body = parse(schemas[action as (typeof knownActions)[number]], request.body, reply);
    if (!body) return;
    const identity = await deps.assertPeerSession(request, reply, body.childId);
    if (!identity) return;
    try {
      if (action === 'me') {
        const {childId,...patch}=body as z.infer<typeof schemas.me>;
        // The ordinary peer gate may skip unregistered IDs. Only a proof for
        // this exact desktop thread permits a lookup outside the live registry.
        const desktop=z.string().uuid().safeParse(childId).success;
        const verified=desktop && identity==='verified';
        if(desktop && !verified && !deps.isLinkedTask(childId))
          throw new HuddleError(403,'普通会话缺少有效的会话证明');
        const agent=await bus.huddleMe(childId,patch);
        if(!agent){
          const parentDelegation=verified && !Object.keys(patch).length && await deps.parentDelegation(childId);
          if(!parentDelegation)throw new HuddleError(403,'当前会话未绑定，不能声明身份');
          return {agent:{agentId:childId,sessionId:childId,harness:'codex',parentDelegation}};
        }
        // Older MCP clients forward only the nested agent from this proof-bound response.
        const parentDelegation=agent.taskId || (agent.initiator && agent.initiator.kind!=='unknown')
          ? {mode:'worker'}
          : verified && agent.sessionId===childId && agent.harness==='codex'
            ? await deps.parentDelegation(childId)??{mode:'explicit'} : {mode:'explicit'};
        return {agent:{...agent,parentDelegation}};
      }
      if (action === 'declare-role') {
        const data = body as { childId: string; role: string };
        return { agent: await bus.declareRole(data.childId, data.role) };
      }
      if (action === 'discover-agents') {
        const data = body as { childId: string };
        return { agents: await bus.discoverAgents(data.childId) };
      }
      if (action === 'agent-discover') {
        const data = body as { childId: string; harness?: string; status?: string; workspacePrefix?: string; scope?: string; limit?: number };
        return { agents: await bus.discoverAgentsWide(data.childId, data) };
      }
      if (action === 'publish-event') {
        const data = body as { childId: string; type: never; summary?: string; data?: unknown; generation?: number };
        return { event: await bus.publishEventForCaller(data.childId, data) };
      }
      if (action === 'put-handoff') {
        const data = body as { childId: string; toAgentId?: string; groupId?: string; text: string; generation?: number; requestId?: string };
        return { handoff: await bus.putHandoff(data.childId, data) };
      }
      if (action === 'broadcast') {
        const data = body as z.infer<typeof schemas.broadcast>;
        const caller = (await bus.huddleMe(data.childId, {}))?.agentId || data.childId;
        return await bus.postGroupBroadcast(data.groupId, {
          text: data.text,
          requestId: data.requestId,
          mentions: data.mentions,
          fromAgentId: caller,
          rootAskId: data.rootAskId,
          parentAskId: data.parentAskId,
        });
      }
      if (action === 'group-events') {
        const data = body as z.infer<typeof schemas['group-events']>;
        // Caller identity comes ONLY from the verified host binding, never client params.
        const caller = (await bus.huddleMe(data.childId, {}))?.agentId || data.childId;
        const snapshot = await bus.snapshot(true);
        const group = snapshot.groups.find((g) => g.groupId === data.groupId);
        if (!group) throw new HuddleError(404, '协作组不存在');
        if (!group.memberAgentIds.includes(caller)) throw new HuddleError(403, '当前 Agent 不在该协作组中');
        return await bus.groupEvents(data.groupId, { cursor: data.cursor, limit: data.limit, callerAgentId: caller, includeUnrevealed: false });
      }
      if (action === 'room-tasks') {
        const data = body as z.infer<typeof schemas['room-tasks']>;
        const caller = (await bus.huddleMe(data.childId, {}))?.agentId || data.childId;
        const snapshot = await bus.snapshot(true);
        const group = snapshot.groups.find((g) => g.groupId === data.groupId);
        if (!group) throw new HuddleError(404, '协作组不存在');
        if (!group.memberAgentIds.includes(caller)) throw new HuddleError(403, '当前 Agent 不在该协作组中');
        return { tasks: await bus.listRoomTasks(data.groupId) };
      }
      if (action === 'claim-task') {
        const data = body as z.infer<typeof schemas['claim-task']>;
        const caller = (await bus.huddleMe(data.childId, {}))?.agentId || data.childId;
        return { task: await bus.claimRoomTask(data.groupId, data.taskId, { assigneeAgentId: caller, expectedRevision: data.expectedRevision, files: data.files }) };
      }
      if (action === 'complete-task') {
        const data = body as z.infer<typeof schemas['complete-task']>;
        const caller = (await bus.huddleMe(data.childId, {}))?.agentId || data.childId;
        return await bus.completeRoomTask(data.groupId, data.taskId, { actorAgentId: caller, expectedRevision: data.expectedRevision, files: data.files, status: 'done' });
      }
      if (action === 'blind-answer') {
        const data = body as z.infer<typeof schemas['blind-answer']>;
        const caller = (await bus.huddleMe(data.childId, {}))?.agentId || data.childId;
        return await bus.submitBlindAnswer(data.groupId, data.roundId, { fromAgentId: caller, text: data.text });
      }
      if (action === 'propose-room') {
        const data = body as z.infer<typeof schemas['propose-room']>;
        return { proposal: await bus.proposeRoom(data.childId, data) };
      }
      const data = body as { childId: string; handoffId: string; expectedGeneration?: number };
      return { handoff: await bus.readHandoff(data.childId, data.handoffId, data.expectedGeneration) };
    } catch (error) {
      return fail(error, reply);
    }
  });
}
