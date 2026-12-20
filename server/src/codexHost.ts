import fs from 'node:fs';
import {writeSync} from 'node:fs';
import { CodexAppServerClient, type CodexConnectionState } from './codex/appServerClient.js';
import { AgentHostServer, randomHostToken } from './services/agentHostProtocol.js';

/**
 * 本机 Codex 执行入口（scope `codex`，loopback NDJSON，与其它 AgentHost 同协议）。
 *
 * 单一执行者：本进程独占一个 CodexAppServerClient。本机桌面客户端与网关
 * （RemoteCodexAppServerClient）都是它的 AgentHostClient，任一方断开都不
 * 终止执行者；事件按 hostId+seq 向每个客户端重放补投影（见
 * agentHostProtocol 的多客户端 ack 水位），thread/turn 身份不变。
 *
 * 方法（params 为数组）：
 *  - request [method, params]   透传 App Server 请求；method=initialize 时幂等
 *                               返回当前连接状态，不向同一 app-server 重复握手
 *  - notify [method, params]
 *  - respond [id, result] / respondError [id, code, message]
 *  - start / restart / stop / startFromUser []
 *  - status / connectionState / desktopApprovalStatus / compatibilityStats []
 * 事件（publish）: {kind:'notification'|'serverRequest'|'ready'|'exit'|
 *  'stderr'|'processError'|'autorestart'|'autorestarted'|'malformed', ...}
 * 历史读取走 request 的 thread/list、thread/read、thread/turns/list 等原生方法。
 */
const version = String((JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version || '');
const codex = new CodexAppServerClient();
const runningThreads = new Set<string>();

let server: AgentHostServer;
const publish = (event: unknown) => server.publish(event);

codex.on('notification', (message: { method?: string; params?: Record<string, any> }) => {
  const params = (message?.params ?? {}) as Record<string, any>;
  const threadId = typeof params.threadId === 'string' ? params.threadId : typeof params.thread?.id === 'string' ? params.thread.id : undefined;
  if (threadId) {
    if (message?.method === 'turn/started') runningThreads.add(threadId);
    else if (message?.method === 'turn/completed') runningThreads.delete(threadId);
    else if (message?.method === 'thread/status/changed' && params.status?.type !== 'active') runningThreads.delete(threadId);
  }
  publish({ kind: 'notification', message });
});
codex.on('serverRequest', (message: unknown) => publish({ kind: 'serverRequest', message }));
codex.on('ready', (state: CodexConnectionState) => publish({ kind: 'ready', state }));
codex.on('approvalStatus', (status: { connected?: boolean }) => publish({ kind: 'approvalStatus', connected: status?.connected === true }));
codex.on('exit', (code: unknown, context?: unknown) => publish({ kind: 'exit', code: code ?? null, context }));
codex.on('stderr', (text: unknown) => publish({ kind: 'stderr', text: String(text) }));
codex.on('processError', (error: unknown) => publish({ kind: 'processError', message: error instanceof Error ? error.message : String(error) }));
codex.on('autorestart', (event: unknown) => publish({ kind: 'autorestart', event }));
codex.on('autorestarted', (event: unknown) => publish({ kind: 'autorestarted', event }));
codex.on('malformed', (line: unknown) => publish({ kind: 'malformed', line: String(line) }));

const requireString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value) throw Error(`缺少${label}`);
  return value;
};

const methods: Record<string, (params: unknown[]) => Promise<unknown>> = {
  request: async ([method, params]) => {
    const name = requireString(method, '请求方法');
    if (name === 'initialize') {
      await codex.start();
      return codex.connectionState();
    }
    return codex.request(name, params);
  },
  notify: async ([method, params]) => {
    codex.notify(requireString(method, '通知方法'), params);
    return null;
  },
  respond: async ([id, result]) => {
    if (typeof id !== 'string' && typeof id !== 'number') throw Error('缺少审批请求编号');
    await codex.respond(id, result);
    return null;
  },
  respondError: async ([id, code, message]) => {
    if (typeof id !== 'string' && typeof id !== 'number') throw Error('缺少审批请求编号');
    codex.respondError(id, typeof code === 'number' ? code : -32601, typeof message === 'string' ? message : 'request failed');
    return null;
  },
  start: async () => { await codex.start(); return codex.connectionState(); },
  startFromUser: async () => { await codex.startFromUser(); return codex.connectionState(); },
  restart: async () => { await codex.restart(); return codex.connectionState(); },
  stop: async () => { await codex.stop(); return null; },
  status: async () => codex.status(),
  connectionState: async () => codex.connectionState(),
  desktopApprovalStatus: async () => codex.desktopApprovalStatus(),
  compatibilityStats: async () => codex.compatibilityStats(),
};

server = new AgentHostServer(randomHostToken(), version, async (method, params) => {
  const handler = methods[method];
  if (!handler) throw Error(`Codex 本机执行入口不支持 ${method}`);
  return handler(Array.isArray(params) ? params : []);
}, () => [...runningThreads], () => {});

await server.listen();

let idleSince = Date.now();
setInterval(() => {
  if (server.clients > 0 || runningThreads.size > 0) { idleSince = Date.now(); return; }
  if (Date.now() - idleSince > 60000) void shutdown(0);
}, 10000).unref();

let closing = false;
async function shutdown(code: number) {
  if (closing) return;
  closing = true;
  try{writeSync(2,`[codex-host-exit] ${new Date().toISOString()} pid=${process.pid} code=${code}\n`);}catch{}
  await codex.stop().catch(() => {});
  server.close();
  process.exit(code);
}
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
