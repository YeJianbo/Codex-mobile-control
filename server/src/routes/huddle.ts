import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AgentBus, HuddleError, type HuddleSnapshot } from '../services/agentBus.js';
import type { HuddleConversationsPage, RemoteMcpTaskPage } from '../services/crossHarnessTasks.js';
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
  // History reads never consume mail or change peer permissions.
  huddleConversations?: (options: {
    sessionId: string;
    peerId?: string;
    limit: number;
    cursor?: string;
  }, request: FastifyRequest) => HuddleConversationsPage | Promise<HuddleConversationsPage>;
  assertCrossHarnessLocal: (request: FastifyRequest) => void;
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
    toAgentId: agentId,
    text: z.string().trim().min(1).max(8000),
    requestId,
    replyTo: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
const directMessageSchema = z.object({
  toAgentId: z.string().trim().min(1).max(200).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), '目标编号无效'),
  text: z.string().trim().min(1).max(8000),
  requestId: z.string().trim().min(1).max(160),
}).strict();
const roleSchema = z.object({ role: z.string().trim().min(1).max(80).nullable() }).strict();
const agentActionSchema = z
  .object({
    action: z.enum(['steer', 'pause', 'resume', 'retry', 'cancel']),
    text: z.string().trim().min(1).max(8000).optional(),
  })
  .strict();
const respondSchema = z.union([
  z.object({ decision: z.enum(['accept', 'decline']) }).strict(),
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
        const {agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,activity,files} = row;
        if (!sessionId || !visible(sessionId)) return [];
        return [{agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,
          activity:activity && {label:activity.label},files}];
      });
      const groups = snapshot.groups.map(group => ({members:members(group.members)})).filter(group => group.members.length);
      return reply.header('Cache-Control','no-store').send({revision:snapshot.revision,soloAgents:members(snapshot.soloAgents),groups});
    }
    if (!(await requireAdmin(request, reply))) return;
    const snapshot=await bus.snapshot();
    reply.header('Cache-Control', 'no-store');
    if ((request.query as {view?:string}).view==='members') {
      const member=({agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,activity,files,initiator,externalMail}:HuddleSnapshot['soloAgents'][number])=>
        ({agentId,sessionId,taskId,name,charter,doing,doingSource,status,terminalState,activity,files,initiator,externalMail});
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

  app.get(`${prefix}/stream`, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return;
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    let scheduled: NodeJS.Timeout | undefined;
    let lastRevision = -1;
    let lastSentAt = 0;
    const send = async () => {
      scheduled = undefined;
      if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
      try {
        // Shared snapshot: AgentBus coalesces concurrent builds and serves
        // the fresh cache, so N streams never recompute N times per burst.
        const snapshot: HuddleSnapshot = await bus.snapshot();
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
        if (snapshot.revision === lastRevision) return;
        lastRevision = snapshot.revision;
        lastSentAt = Date.now();
        reply.raw.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      } catch {
        // A failed refresh keeps the stream open; the next invalidation retries.
      }
    };
    // At most one recompute per second per stream: hub invalidations arrive
    // on every streamed token, and a trailing call still delivers the final
    // state after the burst settles.
    const schedule = () => {
      if (scheduled || closed) return;
      const wait = Math.max(250, 1000 - (Date.now() - lastSentAt));
      scheduled = setTimeout(() => void send(), wait);
      scheduled.unref?.();
    };
    const unsubscribe = bus.subscribe(schedule);
    const heartbeat = setInterval(() => {
      if (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(': heartbeat\n\n');
    }, 25_000);
    heartbeat.unref?.();
    const cleanup = () => {
      closed = true;
      unsubscribe();
      clearInterval(heartbeat);
      if (scheduled) clearTimeout(scheduled);
      streamCleanups.delete(cleanup);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    };
    streamCleanups.add(cleanup);
    reply.raw.once('close', cleanup);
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
      const result = await bus.sendGroupMessage(params.groupId, { ...body, operator: 'human' });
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

  // Internal MCP surface for block B. Actions are closed; anything else is
  // a 404 rather than a guess.
  app.post('/api/cross-harness/huddle/:action', async (request, reply) => {
    const { action } = request.params as { action: string };
    const knownActions = ['me', 'declare-role', 'discover-agents', 'read-handoff', 'agent-discover', 'publish-event', 'put-handoff'] as const;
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
      const data = body as { childId: string; handoffId: string; expectedGeneration?: number };
      return { handoff: await bus.readHandoff(data.childId, data.handoffId, data.expectedGeneration) };
    } catch (error) {
      return fail(error, reply);
    }
  });
}
