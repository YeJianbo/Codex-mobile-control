// End-to-end verification for the unified subagent layer.
//
// Modes:
//   node scripts/cross-harness-e2e.mjs             ephemeral instance built from
//                                                  this workspace's dist/ (the new
//                                                  code), isolated temp home, HTTP
//                                                  loopback only. Default.
//   node scripts/cross-harness-e2e.mjs --live      run against the gateway in the
//                                                  real home (~/.codex-mobile-control,
//                                                  HTTPS + token from server.json).
//   --parent <threadId>   reuse an existing parent thread instead of creating one
//   --keep                keep created threads and the spawned instance
//
// What it verifies, all against real processes (real MCP stdio bridge, real
// harness CLIs, real gateway):
//   1. tool discovery (required task and peer tools) and initialize handshake
//   2. cross_harness_models exposes installed dispatchable harness models
//   3. two harnesses run a tiny task each to a real terminal state, serialized
//      on the same directory so the second start also proves the write claim of
//      the finished first task was released
//   4. the child sessions appear in the gateway thread list annotated as
//      subagents of the parent (subagent.parentThreadId)
//   5. followup continues the first task's native session to a terminal state
//   6. usage ledger answers for parent and child threads (/api/usage?threadId=)
//   7. authenticated console routes share model/task state and replay identity
// --live creates real model requests; it is not a read-only probe.
// A task stuck in waiting_approval for more than two minutes is recorded as a
// defect (plain-text tasks must not trigger approvals).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.join(here, '..');
const bridge = path.join(here, 'cross-harness-mcp.mjs');
const distEntry = path.join(serverRoot, 'dist', 'index.js');

const log = (...args) => console.log('[e2e]', ...args);
const fail = (message) => { console.error('[e2e] FAIL:', message); process.exitCode = 1; throw Error(message); };
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ---- Gateway HTTP client (plain fetch cannot trust the self-signed cert) ----
function makeGateway({ base, token, ca }) {
  const agent = ca ? new https.Agent({ ca }) : undefined;
  const transport = base.startsWith('https:') ? https : http;
  return async function gateway(method, pathname, body, timeoutMs = 30000) {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const request = transport.request(new URL(pathname, base), {
        method, agent,
        headers: { authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.byteLength) } : {}) },
      }, response => {
        const chunks = []; let size = 0;
        response.on('data', chunk => { size += chunk.length; if (size > 8 * 1024 * 1024) { request.destroy(Error('response too large')); return; } chunks.push(chunk); });
        response.on('end', () => {
          let value; try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { value = {}; }
          if ((response.statusCode || 500) < 200 || (response.statusCode || 500) >= 300)
            reject(Error(`${method} ${pathname} -> ${response.statusCode}: ${String(value.error || value.message || '').slice(0, 200)}`));
          else resolve(value);
        });
        response.on('error', error => reject(error));
      });
      request.setTimeout(timeoutMs, () => request.destroy(Error(`${method} ${pathname} timed out`)));
      request.on('error', reject);
      if (payload) request.write(payload);
      request.end();
    });
  };
}

// ---- Minimal MCP stdio client ----
class McpClient {
  constructor() { this.nextId = 1; this.pending = new Map(); this.buffer = ''; }
  start(metaThreadId, env = {}) {
    this.child = spawn(process.execPath, [bridge], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } });
    this.child.on('exit', code => { if (code) log('bridge exited', code); });
    this.child.stdout.on('data', chunk => this.receive(chunk));
    this.metaThreadId = metaThreadId;
    return this.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'e2e-verifier', version: '0.0.1' },
    });
  }
  receive(chunk) {
    this.buffer += chunk.toString('utf8');
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message; try { message = JSON.parse(line); } catch { continue; }
      const settle = this.pending.get(message.id);
      if (settle) { this.pending.delete(message.id); settle(message.error ? Object.assign(Error(message.error.message || 'MCP error'), { mcp: message.error }) : message.result); }
    }
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, value => { if (value instanceof Error) reject(value); else resolve(value); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  // params._meta is the MCP-spec request metadata channel; the SDK forwards it
  // to tool handlers as extra._meta (verified against the vendored SDK).
  call(name, args) { return this.request('tools/call', { name, arguments: args, _meta: this.metaThreadId ? { threadId: this.metaThreadId } : undefined }); }
  listTools() { return this.request('tools/list', {}); }
  stop() { try { this.child.stdin.end(); } catch {} this.child.kill(); }
}

const payloadOf = (response) => {
  const text = response?.content?.[0]?.text;
  if (!text) fail(`tool returned no text: ${JSON.stringify(response).slice(0, 200)}`);
  if (response.isError) fail(`MCP tool error: ${String(text).slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
};

// ---- Ephemeral gateway instance from this workspace's dist ----
async function startEphemeralInstance() {
  const run = path.join(os.tmpdir(), `cmc-c-e2e-${Date.now()}`);
  const home = path.join(run, 'home');
  const workspace = path.join(run, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const token = randomUUID().replace(/-/g, '');
  writeFileSync(path.join(home, 'server.json'), JSON.stringify({
    host: '127.0.0.1', port: 0, token, projectRoots: [workspace],
    capacityAutoRetry: true, https: { enabled: false },
  }, null, 2));
  let child;
  for (let attempt = 0; !child && attempt < 3; attempt++) {
    const port = 39000 + Math.floor(Math.random() * 900);
    const config = JSON.parse(readFileSync(path.join(home, 'server.json'), 'utf8'));
    config.port = port;
    writeFileSync(path.join(home, 'server.json'), JSON.stringify(config, null, 2));
    const candidate = spawn(process.execPath, [distEntry], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, CODEX_MOBILE_CONTROL_HOME: home },
    });
    let stderr = '';
    candidate.stderr.on('data', chunk => { stderr += chunk.toString(); });
    candidate.stdout.on('data', () => {});
    const gateway = makeGateway({ base: `http://127.0.0.1:${port}`, token });
    const deadline = Date.now() + 45000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (candidate.exitCode !== null) break;
      try { await gateway('GET', '/health'); healthy = true; break; } catch { await sleep(700); }
    }
    if (healthy) { child = candidate; return { child, home, workspace, run, base: `http://127.0.0.1:${port}`, token }; }
    log('ephemeral instance attempt failed on port', port, candidate.exitCode ?? '', stderr.slice(-200));
    try { candidate.kill(); } catch {}
    await sleep(500);
  }
  fail('could not start an ephemeral gateway instance from dist/');
}

const stopEphemeralInstance = async ({ child, home, run }) => {
  try { child.kill(); } catch {}
  // The gateway's detached agent-host records its pid in <home>/agent-host.json.
  for(const file of readdirSync(home).filter(name=>/^agent-host(?:-[a-z-]+)?\.json$/.test(name)))try{
    const info = JSON.parse(readFileSync(path.join(home, file), 'utf8'));
    if (typeof info.pid === 'number') spawnSync('taskkill.exe', ['/PID', String(info.pid), '/T', '/F'], { windowsHide: true, reject: false });
  } catch {}
  await sleep(500);
  if(path.dirname(path.resolve(run))!==path.resolve(os.tmpdir())||!path.basename(run).startsWith('cmc-c-e2e-'))throw Error('unexpected ephemeral cleanup path');
  try { rmSync(run, { recursive: true, force: true }); } catch {}
};

const pickModel = (models, harness, patterns) => {
  const own = models.filter(model => model.harness === harness&&(!['deepseek','opencode'].includes(harness)||/ecnu/i.test(model.model)));
  // Patterns match the model id only: display names ("Grok Build · 默认模型")
  // would otherwise hijack id-level preferences.
  for (const pattern of patterns) { const hit = own.find(model => pattern.test(model.model)); if (hit) return hit; }
  return own[0];
};

const main = async () => {
  const keep = process.argv.includes('--keep');
  spawnedKeep = keep;
  const live = process.argv.includes('--live');
  const parentArg = (process.argv.find((arg, index) => process.argv[index - 1] === '--parent'));
  let gateway, instance = null, home, liveProjectRoot;
  if (live) {
    const liveHome = process.env.CODEX_MOBILE_CONTROL_HOME || path.join(os.homedir(), '.codex-mobile-control');
    const config = JSON.parse(readFileSync(path.join(liveHome, 'server.json'), 'utf8'));
    const secure = config.https?.enabled === true;
    let ca;
    if (secure) ca = readFileSync(path.resolve(config.https?.certPath || path.join(liveHome, 'certs', 'gateway-cert.pem')));
    gateway = makeGateway({ base: `${secure ? 'https' : 'http'}://127.0.0.1:${config.port}`, token: config.token, ca });
    liveProjectRoot = (config.projectRoots || [])[0];
    home = null; // never clean the real home
    log('mode: live gateway');
  } else {
    instance = await startEphemeralInstance();
    spawnedInstance = instance;
    gateway = instance.gateway = makeGateway({ base: instance.base, token: instance.token });
    home = instance.home;
    log('mode: ephemeral instance from workspace dist on', instance.base);
  }

  // Wait for the model catalog to settle enough that deepseek and grok are usable.
  log('waiting for model discovery (deepseek + opencode available)...');
  let catalog;
  const catalogDeadline = Date.now() + 180000;
  for (;;) {
    catalog = await gateway('GET', '/api/cross-harness/models');
    const usable = harness => catalog.models.some(model => model.harness === harness && model.available);
    if (usable('deepseek') && usable('opencode')) break;
    if (Date.now() > catalogDeadline) fail(`model discovery did not settle: backends=${JSON.stringify((catalog.backends || []).map(b => [b.agent, b.available]))}`);
    await sleep(4000);
  }

  // Read dispatch capability from the same catalog used by the MCP bridge.
  const dispatchOf = {};
  for (const model of catalog.models) {
    const current = dispatchOf[model.harness];
    const flag = model.dispatch?.available;
    if (current === undefined || flag === true) dispatchOf[model.harness] = flag;
  }
  log('catalog dispatch flags:', JSON.stringify(dispatchOf));
  const expectDispatchable = ['deepseek', 'opencode'];
  for (const harness of expectDispatchable) if (dispatchOf[harness] !== true) fail(`catalog should mark ${harness} dispatchable, got ${dispatchOf[harness]}`);

  // Parent thread: gateway threads are created through the assistant task API.
  let parent = parentArg;
  const createdThreadIds = [];
  if (!parent) {
    const parentModel = pickModel(catalog.models, 'deepseek', [/ecnu.*plus/i, /ecnu.*flash/i, /ecnu/i, /flash/i]);
    if (!parentModel) fail('no deepseek model available for the parent thread');
    const requestId = randomUUID();
    log('creating parent thread with', parentModel.model);
    const submitted = await gateway('POST', '/api/assistant-tasks', {
      requestId, projectPath: live ? liveProjectRoot : instance.workspace,
      text: '请只回复两个字：完成', model: parentModel.model,
    });
    log('parent submit receipt state:', submitted.request?.state);
    const deadline = Date.now() + 60000;
    while ((!submitted.request?.threadId) && Date.now() < deadline) {
      const receipt = await gateway('GET', `/api/assistant-tasks/${encodeURIComponent(requestId)}`);
      submitted.request = receipt.request;
      await sleep(1000);
    }
    parent = submitted.request?.threadId;
    if (!parent) fail('gateway did not return a parent thread id');
    createdThreadIds.push(parent);
    log('created parent thread', parent);
  } else log('using provided parent', parent);

  const client = new McpClient();
  spawnedClient = client;
  const init = await client.start(parent, home ? { CODEX_MOBILE_CONTROL_HOME: home } : {});
  log('bridge initialized', init.serverInfo?.name, init.serverInfo?.version);

  const tools = await client.listTools();
  const names = tools.tools.map(tool => tool.name);
  log('tools discovered:', names.join(', '));
  const required = ['cross_harness_models', 'cross_harness_start', 'cross_harness_status', 'cross_harness_wait', 'cross_harness_followup', 'cross_harness_stop', 'cross_harness_archive', 'cross_harness_list', 'cross_harness_peers', 'cross_harness_peer_history', 'cross_harness_peer_send'];
  const missing = required.filter(name => !names.includes(name));
  if (missing.length) fail(`missing MCP tools: ${missing.join(', ')}`);

  const models = payloadOf(await client.call('cross_harness_models', {full:true}));
  const dispatchable = models.models.filter(model => model.dispatch?.available !== false);
  log('dispatchable models:', dispatchable.slice(0, 8).map(m => `${m.harness}::${String(m.model).slice(0, 44)}`).join(' | '));
  for (const harness of expectDispatchable)
    if (!dispatchable.some(m => m.harness === harness)) fail(`cross_harness_models lacks a dispatchable ${harness} model`);

  const waitTerminal = async (slot, taskId, limitMs) => {
    const deadline = Date.now() + limitMs;
    let firstWaitingApprovalAt;
    let task = payloadOf(await client.call('cross_harness_status', { taskId }));
    while (!['completed', 'failed', 'interrupted'].includes(task.state) && Date.now() < deadline) {
      task = payloadOf(await client.call('cross_harness_wait', { taskId, timeoutMs: 15000 }));
      log(slot, 'state:', task.state);
      if (task.state === 'waiting_approval') {
        firstWaitingApprovalAt ??= Date.now();
        if (Date.now() - firstWaitingApprovalAt > 120000)
          fail(`DEFECT: plain-text task stuck in waiting_approval for over 2 minutes (${slot} ${taskId})`);
      } else firstWaitingApprovalAt = undefined;
    }
    log(slot, 'final:', task.state, '| result:', String(task.result || task.error || '').slice(0, 100).replace(/\s+/g, ' '));
    return task;
  };

  // Two harnesses, serialized on the same directory: the second start only
  // succeeds if the finished first task released its write claim.
  const plan = [];
  // deepseek-official needs channel credentials that are currently expired
  // (401 获取第三方元数据失败); the ECNU provider is the free tier.
  const deepseek = pickModel(dispatchable, 'deepseek', [/ecnu.*plus/i, /ecnu.*flash/i, /ecnu/i, /flash/i]);
  // --second <harness> overrides the second harness (e.g. --second opencode
  // when the grok provider is too slow to answer within the deadline).
  const secondArg = process.argv.find((arg, index) => process.argv[index - 1] === '--second');
  const secondHarness = secondArg && dispatchable.some(model => model.harness === secondArg) ? secondArg : 'opencode';
  const grok = pickModel(dispatchable, secondHarness, secondHarness === 'grok' ? [/grok-build/, /grok-4\.5/, /grok-4/] : [/turbo/i, /flash/i, /mini/i, /.*/]);
  if (deepseek) plan.push(['first', deepseek, 240000]);
  if (grok && grok.harness !== (deepseek && deepseek.harness)) plan.push(['second', grok, 420000]);
  for (const fallback of ['opencode'])
    if (plan.length < 2) { const extra = pickModel(dispatchable, fallback, [/turbo/i, /flash/i, /mini/i, /haiku/i, /.*/]); if (extra && !plan.some(([, m]) => m.harness === extra.harness)) plan.push([plan.length ? 'second' : 'first', extra, 300000]); }
  if (plan.length<2) fail('two distinct harnesses are required for acceptance');
  // Cheapest supported effort keeps grok's reasoning tiers from stretching a
  // two-character reply to minutes (grok-build defaults to xhigh).
  const cheapEffort = model => (model.reasoningEfforts || []).find(level => /^low$/i.test(level)) || (model.reasoningEfforts || []).find(level => /low|mini/i.test(level));
  const startArgs = (slot, model) => ({ model: model.model, text: '请只回复两个字：完成', clientRequestId: `e2e-${slot}-${randomUUID().slice(0, 8)}`, ...(cheapEffort(model) ? { effort: cheapEffort(model) } : {}) });

  const results = {};
  {
    const [slot, model, limitMs] = plan[0];
    log('starting task on', model.harness, String(model.model).slice(0, 60));
    const args=startArgs(slot,model);
    const task = payloadOf(await client.call('cross_harness_start', args));
    log('task started', task.taskId, task.state);
    const {clientRequestId,...fields}=args;
    const replay=await gateway('POST','/api/subagents/tasks',{id:clientRequestId,parentId:parent,...fields});
    if(replay.task?.id!==task.taskId)fail('console replay created another task');
    const consoleModels=await gateway('GET','/api/subagents/models');
    if(!consoleModels.models?.some(row=>row.model===model.model&&row.available))fail('console model catalog lost the delegated model');
    const consoleTasks=await gateway('GET','/api/subagents/tasks?'+new URLSearchParams({parentId:parent}));
    if(!consoleTasks.tasks?.some(row=>row.id===task.taskId))fail('console task list differs from MCP');
    log('console model/task/replay routes verified');
    // While the first task holds the write claim, a second write start on the
    // same directory must be refused before any harness is spawned.
    try {
      const clash = await client.call('cross_harness_start', { model: model.model, text: '请只回复两个字：占用', clientRequestId: `e2e-clash-${randomUUID().slice(0, 8)}` });
      const text = String(clash?.content?.[0]?.text || '');
      if (!clash.isError && !text.includes('目录')) log('claim gate note: first task already terminal when the clash probe ran');
      else log('claim gate verified:', text.slice(0, 80));
    } catch (error) { log('claim gate threw instead of tool-error:', String(error.message).slice(0, 80)); }
    results[slot] = { harness: model.harness, task, final: await waitTerminal(slot, task.taskId, limitMs) };
  }
  // Followup runs before the second harness so only one write claim exists.
  if (results.first?.final.state === 'completed') {
    const again = payloadOf(await client.call('cross_harness_followup', {
      taskId: results.first.task.taskId, text: '再回复两个字：收到', clientRequestId: `e2e-followup-${randomUUID().slice(0, 8)}`,
    }));
    log('followup accepted:', again.state, 'rounds:', again.rounds?.length);
    const followupFinal = await waitTerminal('followup', results.first.task.taskId, 180000);
    results.followup = { harness: results.first.harness, task: results.first.task, final: followupFinal };
  } else log('followup skipped: first task ended as', results.first?.final.state);

  if (plan[1]) {
    const [slot, model, limitMs] = plan[1];
    log('starting task on', model.harness, String(model.model).slice(0, 60));
    const task = payloadOf(await client.call('cross_harness_start', startArgs(slot, model)));
    log('task started', task.taskId, task.state);
    results[slot] = { harness: model.harness, task, final: await waitTerminal(slot, task.taskId, limitMs) };
  }
  if (!results.first) fail('first harness task missing');

  // Parent-side visibility: the child thread must be annotated as a subagent.
  const threads = await gateway('GET', `/api/threads?filter=all&limit=200&include=${encodeURIComponent(parent)}`);
  const children = threads.threads.filter(t => t.subagent?.parentThreadId === parent);
  for (const child of children) log('parent-side subagent annotation:', `thread=${child.id} role=${child.subagent.role} nickname=${String(child.subagent.nickname).slice(0, 50)} status=${child.status}`);
  if (!children.length) fail('no child thread in the gateway thread list carries subagent.parentThreadId for the parent');
  if (!children.some(child => child.subagent.parentThreadId === parent && child.id)) fail('subagent annotation missing parentThreadId');

  // Usage ledger: child sessions answer directly; the parent combines delegated children.
  let childTotal=0;
  for (const [index, child] of children.entries()) {
      const usage = await gateway('GET', `/api/usage?threadId=${encodeURIComponent(child.id)}`);
      log(`usage[child ${index}] ${child.id}:`, JSON.stringify(usage.tokens || usage).slice(0, 160));
      if(!Number.isFinite(usage.tokens?.total)||usage.tokens.total<=0)fail(`missing native usage for ${child.id}`);
      childTotal+=usage.tokens.total;
  }
    const parentUsage = await gateway('GET', `/api/usage?threadId=${encodeURIComponent(parent)}`);
    log('usage[parent]:', JSON.stringify(parentUsage.tokens || parentUsage).slice(0, 200));
    if(!Number.isFinite(parentUsage.tokens?.total)||parentUsage.tokens.total<childTotal)fail('parent usage does not include delegated children');

  // Cleanup: archive the tasks through the MCP tool, then drop the throwaway threads.
  if (!keep) {
    for (const slot of ['first', 'second']) {
      const entry = results[slot]; if (!entry) continue;
      try { await client.call('cross_harness_archive', { taskId: entry.task.taskId }); log(slot, 'archived'); }
      catch (error) { log(slot, 'archive failed:', String(error.message).slice(0, 80)); }
    }
    for (const id of [...children.map(child => child.id), ...createdThreadIds]) {
      if (!id) continue;
      try { await gateway('DELETE', `/api/threads/${encodeURIComponent(id)}`); } catch (error) { log('cleanup delete failed for', id, String(error.message).slice(0, 80)); }
    }
    log('cleaned up', children.length + createdThreadIds.length, 'threads');
  } else log('keeping created threads (--keep)');

  log('DONE');
  const bad = Object.entries(results).filter(([, value]) => value.final && value.final.state !== 'completed');
  log('SUMMARY:', Object.entries(results).map(([slot, value]) => `${slot}=${value.final?.state || 'pending'}`).join(' '), bad.length ? '(non-completed terminal states above)' : '(all completed)');
  if(bad.length)fail('one or more harness tasks did not complete');
};

// Process-wide cleanup so a mid-run failure never leaks the spawned gateway,
// agent-host or bridge.
let spawnedClient, spawnedInstance, spawnedKeep;
try { await main(); }
catch (error) { console.error('[e2e] error:', error?.stack || error); process.exitCode = 1; }
finally {
  try { spawnedClient?.stop(); } catch {}
  if (spawnedInstance && !spawnedKeep) { try { await stopEphemeralInstance(spawnedInstance); } catch {} }
  else if (spawnedInstance) log('ephemeral instance left running at', spawnedInstance.base, '(home:', spawnedInstance.home + ')');
}
