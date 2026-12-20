import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CordisHost,
  WorkspaceLease,
  isCredentialPath,
  registerCordisHostRoutes,
  scanDshPluginManifests,
  validateDshPluginManifest,
} from '../dist/services/cordisHost.js';

// Stage-4 embedded cordis host: manifest rejection (internal DB tables /
// native provider page), tool registry bridged onto a real MCP server
// (tools/list + tools/call), workspace lease confinement + credential
// filtering, session controller over the agent bus, and the controlled
// /api/dsh-plugins/* HTTP surface behind the injected admin guard.

const root = mkdtempSync(path.join(tmpdir(), 'cordis-host-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('manifest validation rejects DB-table and provider-page coupling readably', () => {
  assert.equal(validateDshPluginManifest({ name: '@x/ok', dsh: { client: { platform: 'web' } } }).ok, true);
  const db = validateDshPluginManifest({ name: '@x/db', dsh: { dbTables: ['threads'] } });
  assert.equal(db.ok, false);
  assert.match(db.reasons.join(';'), /internal database tables/);
  const svc = validateDshPluginManifest({ name: '@x/svc', dsh: { services: ['database'] } });
  assert.equal(svc.ok, false);
  assert.match(svc.reasons.join(';'), /internal database service/);
  const page = validateDshPluginManifest({ name: '@x/page', dsh: { providerPage: true } });
  assert.equal(page.ok, false);
  assert.match(page.reasons.join(';'), /model provider page/);
  assert.equal(validateDshPluginManifest({ dsh: {} }).ok, false, 'missing name rejected');
  assert.equal(validateDshPluginManifest('nope').ok, false);
});

test('scanDshPluginManifests splits accepted and rejected plugins', () => {
  const dir = path.join(root, 'scan');
  const write = (name, manifest) => {
    const pkgDir = path.join(dir, name);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  };
  write('good', { name: '@x/good', dsh: { client: { platform: 'web' } } });
  write('bad-db', { name: '@x/bad-db', dsh: { internalTables: ['sessions'] } });
  write('bad-page', { name: '@x/bad-page', dsh: { nativeModelProviderPage: true } });
  const { plugins, rejected } = scanDshPluginManifests([dir]);
  assert.deepEqual(plugins.map((p) => p.id), ['@x/good']);
  assert.deepEqual(rejected.map((r) => r.id).sort(), ['@x/bad-db', '@x/bad-page']);
  assert.ok(rejected.every((r) => r.reasons.length > 0));
});

test('registered DSH tool is listable and callable over real MCP tools/list + tools/call', async (t) => {
  const host = new CordisHost({});
  host.registerPlugin({ name: '@x/tools', dsh: { client: { platform: 'web' } } }, [
    {
      name: 'echo_plugin_tool',
      description: 'echoes text back',
      inputSchema: z.object({ text: z.string() }),
      readOnly: true,
      handler: async (args) => ({ echoed: args.text }),
    },
  ]);
  assert.throws(
    () => host.registerPlugin({ name: '@x/db', dsh: { database: true } }, []),
    /DSH plugin rejected/,
  );

  const mcp = new McpServer({ name: 'cordis-host-test', version: '1' });
  const registered = host.registerDshToolsOnMcp(mcp);
  assert.deepEqual(registered, ['echo_plugin_tool']);

  const client = new Client({ name: 'cordis-host-test-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(st), client.connect(ct)]);
  t.after(() => Promise.all([client.close(), mcp.close()]));

  const listed = await client.listTools();
  const tool = listed.tools.find((row) => row.name === 'echo_plugin_tool');
  assert.ok(tool, 'tools/list exposes the registered DSH tool');
  assert.ok(tool.inputSchema?.properties?.text);

  const called = await client.callTool({ name: 'echo_plugin_tool', arguments: { text: '你好' } });
  const payload = JSON.parse(called.content[0].text);
  assert.equal(payload.echoed, '你好');
});

test('workspace lease confines paths, enforces writable roots, and filters credentials', async () => {
  const leaseRoot = path.join(root, 'ws');
  mkdirSync(path.join(leaseRoot, 'src'), { recursive: true });
  writeFileSync(path.join(leaseRoot, 'src', 'ok.txt'), 'hello');
  writeFileSync(path.join(leaseRoot, '.env'), 'SECRET=1');
  const lease = new WorkspaceLease(leaseRoot, { writablePaths: ['src'] });

  assert.equal(await lease.readText('src/ok.txt'), 'hello');
  await lease.writeText('src/new.txt', 'written');
  assert.equal(readFileSync(path.join(leaseRoot, 'src', 'new.txt'), 'utf8'), 'written');

  await assert.rejects(() => lease.writeText('other/evil.txt', 'x'), /outside the writable lease/);
  assert.equal(existsSync(path.join(leaseRoot, 'other', 'evil.txt')), false);
  assert.throws(() => lease.resolve('../escape.txt'), /escapes the lease/);
  // Leading-slash inputs normalize into the lease (same convention as the
  // file-preview path normalizer) — containment is what matters, and the
  // result must stay inside the root either way.
  assert.ok(lease.resolve('/etc/passwd').startsWith(lease.root));
  assert.throws(() => lease.resolve('src/../../escape.txt'), /escapes the lease/);
  assert.ok(isCredentialPath('.env'));
  assert.ok(isCredentialPath('config/credentials.json'));
  assert.ok(isCredentialPath('.ssh/id_rsa'));
  assert.ok(isCredentialPath('certs/server.pem'));
  assert.throws(() => lease.resolve('.env'), /credential/);
  await assert.rejects(() => lease.readText('config/credentials.json'), /credential/);

  const readOnly = new WorkspaceLease(leaseRoot);
  await assert.rejects(() => readOnly.writeText('src/x.txt', 'y'), /read-only/);
});

test('session controller lists bus agents and publishes forced-identity events', async () => {
  const published = [];
  const fakeBus = {
    snapshot: async () => ({
      revision: 1,
      groups: [{ groupId: 'workflow:run-1', members: [{ agentId: 'sess-w', sessionId: 'sess-w', harness: 'pi', workspace: projPath('w'), status: 'running', role: null }] }],
      soloAgents: [{ agentId: 'sess-solo', sessionId: 'sess-solo', harness: 'zcode', workspace: projPath('s'), status: 'idle', role: '审' }],
      pendingInteractions: [],
      counts: { running: 1, pendingInteractions: 0 },
    }),
    publishBusEvent: (event) => { published.push(event); return { ...event, id: 'bus-x', createdAt: '2026-01-01T00:00:00.000Z' }; },
  };
  function projPath(name) { return path.join(root, 'proj-' + name); }
  const host = new CordisHost({ agentBus: fakeBus });
  const controller = host.ctx.get('sessionController');
  assert.ok(controller);
  const sessions = await controller.listSessions();
  assert.deepEqual(sessions.map((s) => s.agentId).sort(), ['sess-solo', 'sess-w']);
  controller.publishEvent({ type: 'turn.completed', agentId: 'sess-w', summary: 'done' });
  assert.equal(published.length, 1);
  assert.ok(host.ctx.has('tools') && host.ctx.has('workspaceFiles') && host.ctx.has('workspaceController'));
});

test('HTTP surface: /api/dsh-plugins/tools list+call behind injected admin guard', async (t) => {
  const host = new CordisHost({});
  host.registerPlugin({ name: '@x/http', dsh: { client: { platform: 'web' } } }, [
    { name: 'http_echo', description: 'echo', readOnly: true, handler: async (args) => ({ got: args }) },
  ]);
  const app = Fastify();
  t.after(() => app.close());
  registerCordisHostRoutes(app, host, {
    requireAdmin: async (request, reply) => {
      if (request.headers['x-admin'] === '1') return true;
      reply.code(401).send({ error: 'unauthorized' });
      return false;
    },
  });

  const denied = await app.inject({ url: '/api/dsh-plugins/tools' });
  assert.equal(denied.statusCode, 401);

  const listed = await app.inject({ url: '/api/dsh-plugins/tools', headers: { 'x-admin': '1' } });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.json().tools.map((tool) => tool.name), ['http_echo']);

  const called = await app.inject({
    method: 'POST', url: '/api/dsh-plugins/tools/http_echo/call', headers: { 'x-admin': '1' },
    payload: { args: { text: 'hi' } },
  });
  assert.equal(called.statusCode, 200);
  assert.deepEqual(called.json().result, { got: { text: 'hi' } });

  const unknown = await app.inject({
    method: 'POST', url: '/api/dsh-plugins/tools/nope/call', headers: { 'x-admin': '1' }, payload: { args: {} },
  });
  assert.equal(unknown.statusCode, 404);
});
