import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {WorkflowDagStudio} from '../services/workflowDagStudio.js';
import {replyDirectReadPermit} from './auth.js';
import {requireAdmin} from './roleAuth.js';

// Workflow Studio DAG routes live at the exact gateway paths
// /api/console-management/workflow-studio/dag/*. They are registered as
// concrete Fastify routes, so they win over the console-management wildcard
// forwarder (same pattern as the Huddle routes), and keep the existing local
// administrator identity check. Strict schemas reject any client-supplied
// command/cwd/env fields outright.

const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const conditionSchema = z.object({
  field: z.enum(['success', 'exitCode', 'diffStat.filesChanged', 'status']),
  equals: z.union([z.boolean(), z.number(), z.string().max(256)]).optional(),
  gt: z.number().finite().optional(),
}).strict().refine((value) => ('equals' in value) !== (value.gt !== undefined), {message: 'condition 必须恰好包含 equals 或 gt 之一'});
const nodeSchema = z.object({
  id: z.string().regex(idPattern),
  type: z.enum(['agent', 'diff', 'condition', 'barrier', 'handoff', 'build', 'test', 'verify']),
  dependsOn: z.array(z.string().regex(idPattern)).max(64).optional(),
  label: z.string().max(120).optional(),
  model: z.string().min(1).max(512).optional(),
  effort: z.string().max(80).optional(),
  text: z.string().max(200000).optional(),
  contextMode: z.enum(['none', 'handoff', 'selective']).optional(),
  paths: z.array(z.string().min(1).max(1024)).max(32).optional(),
  mode: z.enum(['all_success', 'all_settled', 'any_success']).optional(),
  condition: conditionSchema.optional(),
  summary: z.string().max(8000).optional(),
}).strict();
const startSchema = z.object({
  parentId: z.string().min(1).max(256),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
  title: z.string().max(200).optional(),
  wakeOn: z.enum(['each', 'all']).optional(),
  // Uncheck in the composer = false (keep the submitted graph exact);
  // omitted/true = default acceptance chain for multi-agent runs.
  autoAccept: z.boolean().optional(),
  nodes: z.array(nodeSchema).min(1).max(64),
}).strict();

export function registerWorkflowDagStudioRoutes(app: FastifyInstance, deps: {service: WorkflowDagStudio}): void {
  const {service} = deps;
  const prefix = '/api/console-management/workflow-studio/dag';

  app.get(`${prefix}/catalog`, async (request, reply) => {
    if (!await requireAdmin(request, reply, {localOnly: true})) return;
    return reply.header('Cache-Control', 'no-store').send(await service.catalog());
  });

  app.get(`${prefix}/runs`, async (request, reply) => {
    if (!await requireAdmin(request, reply, {localOnly: true})) return;
    reply.header('Cache-Control', 'no-store');
    if (await service.readyForDirectRead() && replyDirectReadPermit(request, reply)) return;
    return reply.send({runs: await service.listRunsAsync()});
  });

  app.post(`${prefix}/start`, async (request, reply) => {
    if (!await requireAdmin(request, reply, {localOnly: true})) return;
    const body = startSchema.parse(request.body);
    const {run, duplicate} = await service.startRun({...body, nodes: body.nodes.map((node) => ({...node, dependsOn: node.dependsOn ?? []}))});
    return reply.code(duplicate ? 200 : 201).header('Cache-Control', 'no-store').send({run});
  });

  app.get(`${prefix}/detail`, async (request, reply) => {
    if (!await requireAdmin(request, reply, {localOnly: true})) return;
    const {runId} = z.object({runId: z.string().min(1).max(256)}).strict().parse(request.query);
    reply.header('Cache-Control', 'no-store');
    if (await service.readyForDirectRead() && replyDirectReadPermit(request, reply)) return;
    return reply.send({run: await service.detailRunAsync(runId)});
  });

  app.post(`${prefix}/stop`, async (request, reply) => {
    if (!await requireAdmin(request, reply, {localOnly: true})) return;
    const {runId} = z.object({runId: z.string().min(1).max(256)}).strict().parse(request.body);
    return reply.header('Cache-Control', 'no-store').send({run: await service.stopRun(runId)});
  });
}
