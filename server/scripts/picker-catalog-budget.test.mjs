import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cmc-picker-budget-'));
const before = {
  CODEX_HOME: process.env.CODEX_HOME,
  CODEX_MOBILE_CONTROL_AGENTS: process.env.CODEX_MOBILE_CONTROL_AGENTS,
  CODEX_MOBILE_CONTROL_HOME: process.env.CODEX_MOBILE_CONTROL_HOME,
  USERPROFILE: process.env.USERPROFILE,
};
process.env.CODEX_HOME = home;
process.env.CODEX_MOBILE_CONTROL_HOME = home;
process.env.USERPROFILE = home;
process.env.CODEX_MOBILE_CONTROL_AGENTS = 'antigravity';
after(async () => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await fs.rm(home, {recursive: true, force: true});
});

const catalogValue = {
  models: [{model: 'claude::x', displayName: 'X', supportedReasoningEfforts: []}],
  pending: [],
  backends: [{agent: 'claude', name: 'Claude Code', installed: true, available: true}],
};

function fakeClient(scope, behavior) {
  return {
    scope,
    outdated: false,
    connected: true,
    closed: false,
    async connect() {},
    close() { this.closed = true; },
    request(method, params) { return behavior(method, params); },
  };
}

test('remote pickerCatalog honors its budget, then serves the cached snapshot while the host is slow', async () => {
  let slow = true;
  let release;
  let gate = new Promise(resolve => { release = resolve; });
  const createClient = (_events, _running, _created, scope) => fakeClient(scope, method => {
    if (method !== 'pickerCatalog') return Promise.resolve({});
    return slow ? gate : Promise.resolve(catalogValue);
  });
  const remote = new RemoteAgentSessions(() => {}, createClient);

  const started = performance.now();
  const timedOut = await remote.pickerCatalog(false, false, {budgetMs: 60});
  assert(performance.now() - started < 2000, 'budgeted pickerCatalog must return promptly');
  assert.deepEqual(timedOut.models, []);
  assert(timedOut.pending.length > 0, 'timeout snapshot must report pending sources');

  slow = false;
  release(catalogValue);
  const real = await remote.pickerCatalog(false, false);
  assert(real.models.some(model => model.model === 'claude::x'));

  // Host goes slow again: the budgeted read falls back to the last snapshot.
  slow = true;
  gate = new Promise(() => {});
  const cached = await remote.pickerCatalog(false, false, {budgetMs: 60});
  assert(cached.models.some(model => model.model === 'claude::x'), 'slow host falls back to the cached catalog');
});

test('host pickerCatalog does not wait unboundedly on the DSH bridge ensure', async () => {
  const discover = async (_command, args) => {
    if (args[0] === 'models') return {exitCode: 0, stdout: 'gemini-4-flash-high\tGemini 4 Flash (High)', stderr: ''};
    return {exitCode: 0, stdout: '{}', stderr: ''};
  };
  const agents = new AgentSessions({}, {publish() {}}, undefined, discover, undefined, async () => ({command: 'fixture-agy', source: 'fixture'}));
  let releaseEnsure;
  const ensureGate = new Promise(resolve => { releaseEnsure = resolve; });
  agents.dshBridge.ensure = async () => { await ensureGate; return false; };
  try {
    const started = performance.now();
    const result = await agents.pickerCatalog(false, false);
    assert(performance.now() - started < 3000, 'pickerCatalog must budget the DSH bridge ensure');
    assert(Array.isArray(result.models) && Array.isArray(result.backends));
  } finally {
    releaseEnsure();
    await agents.close();
  }
});
