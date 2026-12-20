import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

const prefix = '/api/cross-harness/gemini-web';
const port = 39422;
const capacity = 2;
const parentId = z.string().min(1).max(256);
const startInput = z.strictObject({
  parentId,
  clientRequestId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(7000),
  model: z.enum(['@deep', '@coding', '@fast', '@auto']).default('@deep'),
});
type Start = z.infer<typeof startInput>;
type Job = {
  taskId: string;
  state: 'starting' | 'running' | 'completed' | 'failed' | 'uncertain';
  actualModel?: string;
  result?: string;
  error?: string;
  notification?: 'queued' | 'failed';
};
type BotStatus = {
  cdpReachable: boolean;
  authState?: string;
  loggedIn?: boolean;
  currentModel?: string;
  cooldownRemainingSec?: number;
};
type Bot = {
  getStatus(port: number, dataDir: string): Promise<BotStatus>;
  submitGeminiTask(input: { prompt: string; model: string; newChat: true; port: number; dataDir: string; signal: AbortSignal }):
    Promise<{ ok: boolean; taskId?: string; model?: string }>;
  pollGeminiTask(input: { taskId: string; waitSec: number; port: number; dataDir: string; signal: AbortSignal }):
    Promise<{ status: string; model?: string; reply?: string; partialReply?: string }>;
};

export function registerGeminiWebAdvisor(app: FastifyInstance, options: {
  directory: string;
  assertLocal: (request: FastifyRequest) => void;
  assertParent: (parent: string) => Promise<unknown>;
  notify: (parent: string, job: Job) => Promise<void>;
}) {
  const entry = path.join(options.directory, 'gemini-web.mjs');
  const dataDir = path.join(options.directory, 'data');
  const jobs = new Map<string, { parent: string; key: string; fingerprint: string; job: Job }>();
  const shutdown = new AbortController();
  let active = 0;

  const load = () => import(pathToFileURL(entry).href) as Promise<Bot>;
  const isPending = (job: Job) => job.state === 'starting' || job.state === 'running';

  async function run(bot: Bot, input: Start, job: Job) {
    const signal = shutdown.signal;
    try {
      const sent = await bot.submitGeminiTask({ prompt: input.prompt, model: input.model, newChat: true, port, dataDir, signal });
      if (!sent.ok || !sent.taskId) throw Error('Gemini 网页未确认接收');
      job.actualModel = sent.model;
      job.state = 'running';
      while (!signal.aborted) {
        const answer = await bot.pollGeminiTask({ taskId: sent.taskId, port, dataDir, signal, waitSec: 20 });
        if (answer.status === 'running') continue;
        const result = answer.reply || answer.partialReply || '';
        job.actualModel = answer.model || job.actualModel;
        job.result = result.length > 100_000 ? `${result.slice(0, 100_000)}\n…（超过 100,000 字符）` : result;
        job.state = answer.status === 'done' && Boolean(answer.reply) ? 'completed' : 'failed';
        if (job.state === 'failed') job.error = `Gemini 网页未生成完整回复（${answer.status}）`;
        break;
      }
    } catch {
      job.state = 'uncertain';
      job.error = 'Gemini 网页提交或收取结果时断开，请检查对应网页会话后再决定是否重发';
    } finally {
      active--;
      if (!signal.aborted) {
        try {
          await options.notify(input.parentId, job);
          job.notification = 'queued';
        } catch {
          job.notification = 'failed';
        }
      }
    }
  }

  app.addHook('onClose', async () => { shutdown.abort(); });
  app.get(`${prefix}/status`, async request => {
    options.assertLocal(request);
    const bot = await load().catch(() => null);
    if (!bot) return { installed: false, ready: false };
    const status = await bot.getStatus(port, dataDir);
    return {
      installed: true, ready: Boolean(status.loggedIn && !status.cooldownRemainingSec),
      cdpReachable: status.cdpReachable, authState: status.authState,
      currentModel: status.currentModel, cooldownRemainingSec: status.cooldownRemainingSec,
    };
  });

  app.post(`${prefix}/tasks`, async (request, reply) => {
    options.assertLocal(request);
    const parsed = startInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '只接受纯文本、模型档位和有效的任务及会话编号' });
    const input = parsed.data;
    await options.assertParent(input.parentId);
    const bot = await load().catch(() => null);
    if (!bot) return reply.code(503).send({ error: '本机尚未安装 Gemini 网页参谋' });
    const key = `${input.parentId}:${input.clientRequestId}`;
    const fingerprint = createHash('sha256').update(JSON.stringify([input.model, input.prompt])).digest('hex');
    const prior = [...jobs.values()].find(entry => entry.key === key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return reply.code(409).send({ error: '相同请求编号的任务内容已变化' });
      return prior.job;
    }
    if (active >= capacity) return reply.code(429).send({ error: 'Gemini 网页参谋的两个槽位均在使用中' });
    if (jobs.size >= 128) {
      const oldestComplete = [...jobs].find(([, entry]) => !isPending(entry.job));
      if (oldestComplete) jobs.delete(oldestComplete[0]);
    }
    const job: Job = { taskId: randomUUID(), state: 'starting' };
    jobs.set(job.taskId, { parent: input.parentId, key, fingerprint, job });
    active++;
    void run(bot, input, job);
    return reply.code(202).send(job);
  });

  app.get(`${prefix}/tasks/:taskId`, async (request, reply) => {
    options.assertLocal(request);
    const { taskId } = z.object({ taskId: z.string().uuid() }).parse(request.params);
    const query = z.strictObject({ parentId }).parse(request.query);
    const entry = jobs.get(taskId);
    if (entry?.parent !== query.parentId) return reply.code(404).send({ error: '本次网关运行中没有此会话的 Gemini 网页任务' });
    return entry.job;
  });
}
