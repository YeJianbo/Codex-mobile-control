// Static wiring parity for the local AgentHost desktop entry: preload
// channels, main-process handlers, method/harness allowlists, exit on
// reload/quit, and the WorkflowStudio gateway whitelist staying intact.
// No Electron import: main.js/preload.js are asserted as text contracts.
// Run: node --test desktop/dsh-app/local-agent-wiring.test.mjs
import { registerSidecarIpc, methods } from '../ipc/sidecar.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(here, '..', rel), 'utf8');
const preload = read('preload.js');
const main = read('main.js');

const HARNESSES = ['claude', 'antigravity', 'grok', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp'];
const METHODS = ['status', 'list', 'projects', 'models', 'open', 'history', 'create', 'send', 'cancel', 'subscribe', 'unsubscribe', 'respond'];

test('preload exposes the four localAgent bridges on dsh-local-agent channels', () => {
  for (const fragment of [
    "localAgentEnter: (harness) => ipcRenderer.invoke('dsh-local-agent:enter', {harness})",
    "localAgentExit: (harness) => ipcRenderer.invoke('dsh-local-agent:exit', {harness})",
    "localAgentCall: (harness, method, params) => ipcRenderer.invoke('dsh-local-agent:call', {harness, method, params})",
    "ipcRenderer.on('dsh-local-agent:event', listener)",
    "ipcRenderer.removeListener('dsh-local-agent:event', listener)",
  ]) {
    assert.ok(preload.includes(fragment), `preload missing: ${fragment}`);
  }
});

test('main owns one LocalAgentHost per harness with provider-aware scope and handles enter/exit/call', () => {
  for (const harness of HARNESSES) assert.ok(main.includes(`'${harness}'`), `main harness set missing ${harness}`);
  assert.match(main, /const LOCAL_AGENT_HARNESSES = new Set\(\['claude', 'antigravity', 'grok', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp'\]\)/);
  // Antigravity desktop mirrors stay on the gateway native channel: the
  // agy-desktop harness id must never enter the CLI sidecar set.
  const harnessSetLine = main.split('\n').find((line) => line.includes('const LOCAL_AGENT_HARNESSES'));
  assert.ok(harnessSetLine && !harnessSetLine.includes('agy-desktop'), 'agy-desktop must not be in LOCAL_AGENT_HARNESSES');
  assert.match(main, /agents: \[harness\]/);
  // scope=auto only for the scoped harnesses (sidecar follows the gateway
  // outdated rule per operation); everyone else stays primary '' so an
  // outdated host can never spawn a second duplicate executor.
  assert.match(main, /scope: harness === 'zcode' \|\| harness === 'opencode' \? 'auto' : ''/);
  assert.match(main, /resolveLocalAgentSidecarPaths\(\{installRoot\}\)/);
  assert.match(main, /import\('\.\/dsh-app\/local-agent-host\.mjs'\)/);
  assert.ok(main.includes("require('./ipc/sidecar.js').registerSidecarIpc("));
  const channels = new Map();
  const host = {getHost: async () => ({enter: () => ({}), call: method => method}), exit: async () => {}};
  registerSidecarIpc({
    ipcMain: {handle: (key, fn) => channels.set(key, fn)}, isChatSender: sender => sender === 'chat',
    nativeEnvelope: run => run(), agents: new Set(HARNESSES), agent: host, codex: host,
  });
  for (const kind of ['codex','agent']) {
    for (const op of ['enter','exit','call']) {
      const fn = channels.get('dsh-local-' + kind + ':' + op);
      assert.equal(fn('unknown').code, kind + '-local/forbidden');
      if (kind === 'agent') assert.equal(fn('chat', {harness:'invalid'}).code, 'agent-local/unsupported-agent');
    }
    const call = channels.get('dsh-local-' + kind + ':call');
    assert.equal(call('chat',{harness:'pi', method:'invalid'}).code,kind+'-local/unknown-method');
    assert.equal(call('chat',{harness:'pi', method:'send', params:{text:'a'.repeat(1024*1024)}}).code,kind+'-local/invalid-argument');
  }
  assert.ok(main.includes("window.webContents.send('dsh-local-agent:event', {harness, ...payload})"));
  assert.deepEqual(methods, METHODS);
});

test('main exits every localAgent sidecar on renderer reload and on quit', () => {
  assert.ok(main.includes('void localAgentExitQuietly();'), 'reload/quit exit-all call present');
  // Stage 2: mgmtView overlay is gone; before-quit still exits sidecars and closes the preview server.
  assert.ok(main.includes('void localAgentExitQuietly(); dshServer?.server.close();'), 'before-quit exit call present');
});

test('WorkflowStudio gateway whitelist routes survive alongside the local entry', () => {
  const chat = read('ipc/chat.js');
  for (const fragment of [
    '\\/api\\/console-management\\/workflow-studio\\/workflows$',
    '\\/api\\/console-management\\/workflow-studio\\/runs\\?workflowId=',
    '\\/api\\/console-management\\/workflow-studio\\/runs\\/detail\\?runId=',
    'const WORKFLOW_RUN_ACTION_ROUTE = /^\\/api\\/console-management\\/workflow-studio\\/runs\\/(?:stop|retry|approve|continue)$/',
    "method === 'POST' && WORKFLOW_RUN_ACTION_ROUTE.test(target)",
  ]) {
    assert.ok(chat.includes(fragment), `WorkflowStudio route missing: ${fragment}`);
  }
});
