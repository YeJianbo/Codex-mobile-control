import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const sidecar = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cordis-mcp-sidecar.mjs');

async function connect(projectRoot, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [sidecar],
    env: {
      ...process.env,
      CMC_CORDIS_PROJECT_ROOT: projectRoot,
      CMC_CORDIS_PLUGINS: 'tool-todo',
      CMC_CORDIS_ALLOW_PARALLEL: '0',
      // Credential-shaped variable: the sidecar must scrub it, never use it.
      FAKE_SMOKE_API_KEY: 'must-not-be-forwarded',
      ...extraEnv,
    },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'cordis-mcp-smoke', version: '0.1.0' });
  await client.connect(transport);
  return client;
}

const textOf = (result) => (result.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');

test('official dsh-tool-todo works over MCP stdio from a non-DSH client', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cordis-mcp-fixture-'));
  try {
    fs.writeFileSync(path.join(fixture, 'marker.txt'), 'fixture');

    let client = await connect(fixture);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name), ['todo_write']);
      assert.equal(tools[0].inputSchema.type, 'object');
      assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['todos']);
      const itemProps = tools[0].inputSchema.properties.todos.items.properties;
      assert.deepEqual(Object.keys(itemProps).sort(), ['content', 'status']);
      assert.deepEqual(itemProps.status.enum, ['pending', 'in_progress', 'completed']);
      assert.match(tools[0].description, /exactly one todo `in_progress`/);

      const first = await client.callTool({
        name: 'todo_write',
        arguments: {
          todos: [
            { content: '  write the sidecar  ', status: 'in_progress' },
            { content: 'verify over MCP', status: 'pending' },
          ],
        },
      });
      assert.notEqual(first.isError, true);
      assert.deepEqual(first.structuredContent, {
        todos: [
          { content: 'write the sidecar', status: 'in_progress' },
          { content: 'verify over MCP', status: 'pending' },
        ],
        counts: { pending: 1, inProgress: 1, completed: 0 },
      });
      assert.match(textOf(first), /1 pending, 1 in progress, 0 completed/);

      // Whole-list replacement (last-write-wins) through the real plugin.
      const second = await client.callTool({
        name: 'todo_write',
        arguments: {
          todos: [
            { content: 'write the sidecar', status: 'completed' },
            { content: 'verify over MCP', status: 'in_progress' },
          ],
        },
      });
      assert.deepEqual(second.structuredContent.counts, { pending: 0, inProgress: 1, completed: 1 });

      // Plugin policy errors surface as MCP tool errors, not transport errors.
      const twoActive = await client.callTool({
        name: 'todo_write',
        arguments: {
          todos: [
            { content: 'a', status: 'in_progress' },
            { content: 'b', status: 'in_progress' },
          ],
        },
      });
      assert.equal(twoActive.isError, true);
      assert.match(textOf(twoActive), /at most one task may be in_progress/);

      const badStatus = await client.callTool({
        name: 'todo_write',
        arguments: { todos: [{ content: 'a', status: 'doing' }] },
      });
      assert.equal(badStatus.isError, true);
      assert.match(textOf(badStatus), /must be one of/);

      const unknown = await client.callTool({ name: 'nope', arguments: {} });
      assert.equal(unknown.isError, true);
      assert.match(textOf(unknown), /unknown tool "nope"/);
    } finally {
      await client.close();
    }

    // State persisted inside the authorized fixture root only, as the real
    // DSH session log the plugin appended to.
    const stateFile = path.join(fixture, '.cordis-mcp', 'todos-session.json');
    assert.ok(fs.existsSync(stateFile), 'session state file exists in fixture root');
    const events = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const writes = events.filter((e) => e.type === 'todo/write');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1].data.todos, [
      { content: 'write the sidecar', status: 'completed' },
      { content: 'verify over MCP', status: 'in_progress' },
    ]);

    // Restart replays the session and the tool keeps working.
    client = await connect(fixture);
    try {
      const again = await client.callTool({
        name: 'todo_write',
        arguments: { todos: [{ content: 'after restart', status: 'pending' }] },
      });
      assert.notEqual(again.isError, true);
      assert.deepEqual(again.structuredContent.todos, [{ content: 'after restart', status: 'pending' }]);
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

// Flat-layout proof against a real isolated npm install of the pinned
// official packages (server/scripts/cordis-mcp-runtime). Opt-in because it
// needs that install to exist: npm install --prefix server/scripts/cordis-mcp-runtime
// then CMC_CORDIS_TEST_FLAT_ROOT=<that dir> node --test scripts/cordis-mcp.test.mjs
const FLAT_ROOT = process.env.CMC_CORDIS_TEST_FLAT_ROOT;
test('pinned npm flat layout works via explicit CMC_DSH_ROOT', { skip: FLAT_ROOT ? false : 'set CMC_CORDIS_TEST_FLAT_ROOT to an installed cordis-mcp-runtime dir' }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'cordis-mcp-flat-'));
  try {
    const client = await connect(fixture, { CMC_DSH_ROOT: FLAT_ROOT });
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name), ['todo_write']);
      const result = await client.callTool({
        name: 'todo_write',
        arguments: { todos: [{ content: 'flat layout', status: 'in_progress' }] },
      });
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.structuredContent, {
        todos: [{ content: 'flat layout', status: 'in_progress' }],
        counts: { pending: 0, inProgress: 1, completed: 0 },
      });
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('explicit CMC_DSH_ROOT at wrong versions is rejected, never silently enabled', () => {
  const bogus = fs.mkdtempSync(path.join(os.tmpdir(), 'cordis-mcp-bogus-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cordis-mcp-bogus-proj-'));
  try {
    const names = [
      '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-system-prompt',
      '@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/dsh-session-projection',
      '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tool-todo',
    ];
    for (const name of names) {
      const dir = path.join(bogus, 'node_modules', ...name.split('/'));
      fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'lib', 'index.js'), 'export {};\n');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.2.0-rc.2', license: 'MIT' }));
    }
    const run = spawnSync(process.execPath, [sidecar], {
      env: { ...process.env, CMC_CORDIS_PROJECT_ROOT: project, CMC_DSH_ROOT: bogus },
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.notEqual(run.status, 0, 'sidecar must exit nonzero on version mismatch');
    assert.equal(run.stdout, '', 'stdout stays reserved for MCP');
    assert.match(run.stderr, /version mismatch/);
    assert.match(run.stderr, /expected 0\.2\.2-rc\.1, found 0\.2\.0-rc\.2/);
    assert.match(run.stderr, /npm install --prefix server\/scripts\/cordis-mcp-runtime/);
  } finally {
    fs.rmSync(bogus, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});
