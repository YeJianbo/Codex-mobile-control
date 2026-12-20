import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CrossHandoffContinue, HandoffContinueError } from '../services/crossHandoffContinue.js';

// Cross-harness continuation entry (preliminary). Local-only like the other
// cross-harness task routes: the Desktop main process, Bot/workflow wiring
// and MCP clients all reach it over loopback with the gateway credential;
// there is deliberately no public-proxy surface and no model-facing tool
// that can name another session as its source without this route's checks.
//
// POST /api/cross-harness/handoff-continue
//   {sourceThreadId, targetModel, requestId, continuationText?, effort?, budgetBytes?, previewHash?}
//   -> 202 {handoff: HandoffRecord}  (explicit receipt; poll the GET below)
//   previewHash binds the submit to a preview's exact selection: mismatched
//   (source changed since preview) answers 409 before any record/dispatch.
//   Without it, submit re-reads and re-selects at submit time.
// POST /api/cross-harness/handoff-preview (same auth, no model call)
//   {sourceThreadId, targetModel, budgetBytes?}
//   -> {preview: {context, selectedItemIds, omittedItemIds, omittedCount,
//                 budgetBytes, coveredFrom, coveredTo, itemCount,
//                 previewHash, sourceThreadId, sourceHarness, targetModel}}
// GET /api/cross-harness/handoffs/:requestId
//   -> {handoff: HandoffRecord} with the target task's latest state

export interface CrossHandoffRouteDeps {
  service: CrossHandoffContinue;
  assertCrossHarnessLocal: (request: FastifyRequest) => void;
}

const createSchema = z
  .object({
    sourceThreadId: z.string().trim().min(1).max(256),
    targetModel: z.string().trim().min(1).max(400),
    requestId: z.string().trim().min(1).max(160),
    continuationText: z.string().max(20000).optional(),
    effort: z.string().trim().min(1).max(40).optional(),
    budgetBytes: z.number().int().min(4096).max(64000).optional(),
    previewHash: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
const previewSchema = z
  .object({
    sourceThreadId: z.string().trim().min(1).max(256),
    targetModel: z.string().trim().min(1).max(400),
    budgetBytes: z.number().int().min(4096).max(64000).optional(),
  })
  .strict();

function fail(error: unknown, reply: FastifyReply): unknown {
  if (error instanceof HandoffContinueError) return reply.code(error.status).send({ error: error.message });
  throw error;
}

export function registerCrossHandoffRoutes(app: FastifyInstance, deps: CrossHandoffRouteDeps): void {
  // The shared local-only assertion throws a plain Error (which the global
  // handler would map to 400); authentication failures are 403 here.
  const assertLocal = (request: FastifyRequest, reply: FastifyReply): boolean => {
    try {
      deps.assertCrossHarnessLocal(request);
      return true;
    } catch (error) {
      reply.code(403).send({ error: error instanceof Error ? error.message : '仅允许本机调用' });
      return false;
    }
  };
  app.post('/api/cross-harness/handoff-preview', async (request, reply) => {
    if (!assertLocal(request, reply)) return;
    const parsed = previewSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request', issues: parsed.error.issues });
    try {
      const preview = await deps.service.preview(parsed.data);
      return reply.header('Cache-Control', 'no-store').send({ preview });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.post('/api/cross-harness/handoff-continue', async (request, reply) => {
    if (!assertLocal(request, reply)) return;
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request', issues: parsed.error.issues });
    try {
      const handoff = await deps.service.continue(parsed.data);
      return reply.code(202).header('Cache-Control', 'no-store').send({ handoff });
    } catch (error) {
      return fail(error, reply);
    }
  });

  app.get('/api/cross-harness/handoffs/:requestId', async (request, reply) => {
    if (!assertLocal(request, reply)) return;
    const { requestId } = z.object({ requestId: z.string().min(1).max(160) }).parse(request.params);
    try {
      const handoff = await deps.service.receipt(requestId);
      if (!handoff) return reply.code(404).send({ error: '接续记录不存在' });
      return reply.header('Cache-Control', 'no-store').send({ handoff });
    } catch (error) {
      return fail(error, reply);
    }
  });
}
