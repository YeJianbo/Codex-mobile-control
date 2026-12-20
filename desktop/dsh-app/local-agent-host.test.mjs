import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalAgentHost, resolveLocalAgentSidecarPaths } from './local-agent-host.mjs';

// Fake sidecar speaking the desktop-local-agent stdio protocol; records the
// env it was spawned with so the scope/agents wiring is asserted, not assumed.
const FAKE = `
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync(process.env.FAKE_AGENT_ENV_FILE, JSON.stringify({
  agents: process.env.CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_AGENTS,
  scope: process.env.CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_SCOPE,
  writes: process.env.CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_ALLOW_WRITES,
}));
const token = process.env.CODEX_MOBILE_CONTROL_DESKTOP_LOCAL_AGENT_TOKEN;
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'hello') {
    const ok = m.params?.token === token;
    send({ id: m.id, type: 'hello', ok, value: ok ? { protocol: 'desktop-local-agent-stdio-v1', methods: ['status', 'send'], writeEnabled: true } : null, error: ok ? null : { code: 'agent-local/forbidden', message: 'bad token' } });
    return;
  }
  if (m.method === 'status') { send({ id: m.id, ok: true, value: { connected: true } }); return; }
  if (m.method === 'send') {
    send({ type: 'event', event: { type: 'message.delta', threadId: 'pi-1', text: 'hi' } });
    if (m.params?.text === 'slow') return; // never answers: host must say uncertain
    send({ id: m.id, ok: true, value: { threadId: 'pi-1', delivery: 'start' } });
    return;
  }
  send({ id: m.id, ok: true, value: null });
});
process.stdin.on('close', () => process.exit(0));
`;

test('host spawns the sidecar with scope/agents, proxies calls and events, uncertain on write timeout', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cmc-local-agent-'));
  const script = path.join(dir, 'fake-sidecar.mjs');
  const envFile = path.join(dir, 'env.json');
  await fs.writeFile(script, FAKE);
  const events = [];
  const host = new LocalAgentHost({
    nodePath: process.execPath,
    scriptPath: script,
    scope: '',
    agents: ['pi'],
    env: { FAKE_AGENT_ENV_FILE: envFile },
    requestTimeoutMs: 400,
    onEvent: payload => events.push(payload),
  });
  try {
    const entered = await host.enter();
    assert.equal(entered.protocol, 'desktop-local-agent-stdio-v1');
    assert.equal(entered.writeEnabled, true);
    const env = JSON.parse(await fs.readFile(envFile, 'utf8'));
    assert.equal(env.agents, 'pi');
    assert.equal(env.scope, '');
    assert.equal(env.writes, '1');

    const sent = await host.call('send', { threadId: 'pi-1', text: '你好' });
    assert.deepEqual(sent, { threadId: 'pi-1', delivery: 'start' });
    assert.equal(events.length, 1);
    assert.equal(events[0].event.text, 'hi');
    assert.equal(events[0].generation, entered.generation);

    await assert.rejects(
      host.call('send', { threadId: 'pi-1', text: 'slow' }),
      error => error.code === 'agent-local/uncertain',
    );
    await assert.rejects(
      host.call('nope', {}),
      error => error.code === 'agent-local/unknown-method',
    );
  } finally {
    await host.exit();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('path resolution prefers the installed layout and reports missing scripts', () => {
  const seen = [];
  const existsSync = candidate => { seen.push(candidate); return candidate.includes('gateway'); };
  const resolved = resolveLocalAgentSidecarPaths({ installRoot: 'C:\\install', existsSync, platform: 'win32' });
  assert.equal(resolved.layout, 'installed');
  assert.equal(resolved.nodePath, null); // packaged node absent: fail readably upstream
  assert.match(resolved.scriptPath, /gateway\\dist\\services\\desktopLocalAgentTransport\.js$/);
  const missing = resolveLocalAgentSidecarPaths({ installRoot: 'C:\\install', existsSync: () => false, platform: 'win32' });
  assert.equal(missing.scriptPath, null);
});
