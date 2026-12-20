/**
 * DSH Cordis -> MCP (stdio) sidecar: run one allowlisted official DeepSeek
 * Harness tool plugin in an independent Cordis process and expose it to any
 * MCP-capable harness through standard MCP tools/list + tools/call.
 *
 * First plugin: @deepseek-ai/dsh-tool-todo (todo_write) — MIT, no network,
 * no shell, no filesystem access of its own. The plugin body, tool registry
 * (dsh-tools), native executor, session-projection registry and Session are
 * the official packages, loaded at runtime from an isolated npm install
 * of the pinned official packages (scripts/cordis-mcp-runtime) or a local
 * fork checkout; no DSH code is copied into this repository.
 * DeepSeek Harness is MIT-licensed (Copyright (c) 2026 DeepSeek); see the
 * LICENSE in the runtime tree this sidecar loads from.
 *
 * Configuration (environment only, nothing is registered anywhere):
 *   CMC_CORDIS_PROJECT_ROOT   required. Authorized project root. The only
 *                             file this process writes is
 *                             <root>/.cordis-mcp/todos-session.json (the
 *                             replayed DSH session log), inside this root.
 *   CMC_CORDIS_PLUGINS        optional, default "tool-todo". Comma list that
 *                             must stay within the built-in allowlist below.
 *   CMC_CORDIS_ALLOW_PARALLEL optional "0"|"1", default "0". Mirrors the
 *                             todo plugin's allowParallelInProgress policy.
 *   CMC_DSH_ROOT              trusted DSH runtime to load from, verified
 *                             against exact pinned versions (see
 *                             EXPECTED_PACKAGES; older/incompatible installs
 *                             are rejected with an explicit error, never
 *                             silently enabled): either the install dir made
 *                             from scripts/cordis-mcp-runtime/package.json
 *                             (`npm install --prefix
 *                             server/scripts/cordis-mcp-runtime`), a flat
 *                             @deepseek-ai install dir (contains
 *                             @deepseek-ai/* or node_modules/), or a fork
 *                             checkout root (contains packages/ + vendor/).
 *                             When unset, the local cordis-mcp-runtime
 *                             install, then the repo fork checkout, are
 *                             probed — again only at the exact versions.
 *
 * Credentials are not used or forwarded: known credential-shaped variables
 * are scrubbed from this process environment at startup, and the sidecar
 * opens no network connection and spawns no subprocess. Stdout is reserved
 * for MCP; diagnostics go to stderr.
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Drop credential-shaped variables before any plugin loads. CMC_* config
// (including CMC_DSH_ROOT) is kept; everything the todo plugin needs is
// in-process state, never environment.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CMC_')) continue;
  if (/(^|_)(API_KEY|ACCESS_TOKEN|AUTH_TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY)$|^(DSH_|DEEPSEEK_|OPENAI_|ANTHROPIC_|ECNU_)/i.test(key)) {
    delete process.env[key];
  }
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');

// Only plugins whose ctx surface the sidecar can honestly provide are
// allowlisted. Names are never resolved from the environment as paths.
const ALLOWED_PLUGINS = new Set(['tool-todo']);

const FORK_FILES = {
  cordis: 'vendor/cordis/lib/index.js',
  tools: 'packages/core/tools/lib/index.js',
  systemPrompt: 'packages/core/system-prompt/lib/index.js',
  nativeExecutor: 'packages/core/tool-executor-native/lib/index.js',
  sessionProjection: 'packages/session/session-projection/lib/index.js',
  session: 'packages/core/session/lib/index.js',
  llm: 'packages/llm/llm/lib/index.js',
  toolTodo: 'packages/todo/tool-todo/lib/index.js',
};
const FLAT_NAMES = {
  cordis: '@deepseek-ai/cordis',
  tools: '@deepseek-ai/dsh-tools',
  systemPrompt: '@deepseek-ai/dsh-system-prompt',
  nativeExecutor: '@deepseek-ai/dsh-tool-executor-native',
  sessionProjection: '@deepseek-ai/dsh-session-projection',
  session: '@deepseek-ai/dsh-session',
  llm: '@deepseek-ai/dsh-llm',
  toolTodo: '@deepseek-ai/dsh-tool-todo',
};

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The one verified-compatible set: published on npm at these exact
// versions (MIT). cordis is versioned independently of the dsh-* packages.
const EXPECTED_PACKAGES = {
  cordis: ['@deepseek-ai/cordis', '4.1.0'],
  tools: ['@deepseek-ai/dsh-tools', '0.2.2-rc.1'],
  systemPrompt: ['@deepseek-ai/dsh-system-prompt', '0.2.2-rc.1'],
  nativeExecutor: ['@deepseek-ai/dsh-tool-executor-native', '0.2.2-rc.1'],
  sessionProjection: ['@deepseek-ai/dsh-session-projection', '0.2.2-rc.1'],
  session: ['@deepseek-ai/dsh-session', '0.2.2-rc.1'],
  llm: ['@deepseek-ai/dsh-llm', '0.2.2-rc.1'],
  toolTodo: ['@deepseek-ai/dsh-tool-todo', '0.2.2-rc.1'],
};
const INSTALL_HINT = 'install the pinned runtime with: npm install --prefix server/scripts/cordis-mcp-runtime';

function forkCandidate(root) {
  if (!root || !isDir(root)) return undefined;
  const files = {};
  for (const [key, rel] of Object.entries(FORK_FILES)) {
    const file = path.join(root, rel);
    if (!isFile(file)) return undefined;
    files[key] = file;
  }
  return { layout: 'fork', root, files };
}

function flatCandidate(nodeModulesRoot) {
  if (!nodeModulesRoot || !isDir(nodeModulesRoot)) return undefined;
  const files = {};
  for (const [key, name] of Object.entries(FLAT_NAMES)) {
    const file = path.join(nodeModulesRoot, name, 'lib/index.js');
    if (!isFile(file)) return undefined;
    files[key] = file;
  }
  return { layout: 'flat', root: nodeModulesRoot, files };
}

/** Exact name+version check per package; problems are reported, never patched over. */
function inspectCandidate(candidate) {
  const problems = [];
  for (const [key, [expectedName, expectedVersion]] of Object.entries(EXPECTED_PACKAGES)) {
    const pkgFile = path.join(path.dirname(path.dirname(candidate.files[key])), 'package.json');
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')); }
    catch { problems.push(`${expectedName}: missing or unreadable ${pkgFile}`); continue; }
    if (pkg.name !== expectedName) problems.push(`${expectedName}: package at ${pkgFile} is named "${pkg.name}" instead`);
    else if (pkg.version !== expectedVersion) problems.push(`${expectedName}: version mismatch — expected ${expectedVersion}, found ${pkg.version ?? '(none)'} (incompatible versions are not enabled)`);
  }
  return problems;
}

function resolveRuntime() {
  const expectedSummary = Object.values(EXPECTED_PACKAGES).map(([n, v]) => `${n}@${v}`).join(', ');
  const explicit = process.env.CMC_DSH_ROOT;
  if (explicit) {
    const shapes = [
      forkCandidate(explicit),
      flatCandidate(path.join(explicit, 'node_modules')),
      flatCandidate(explicit),
    ].filter(Boolean);
    if (shapes.length === 0) {
      throw new Error(`CMC_DSH_ROOT=${explicit} holds no complete DSH runtime layout (need: ${expectedSummary}). ${INSTALL_HINT}, or point CMC_DSH_ROOT at the install directory.`);
    }
    for (const candidate of shapes) {
      if (inspectCandidate(candidate).length === 0) return candidate;
    }
    const problems = inspectCandidate(shapes[0]);
    throw new Error(`CMC_DSH_ROOT=${explicit} rejected:\n  - ${problems.join('\n  - ')}\nExpected exact versions: ${expectedSummary}. ${INSTALL_HINT}.`);
  }
  const autodetect = [
    flatCandidate(path.join(scriptDir, 'cordis-mcp-runtime', 'node_modules')),
    forkCandidate(path.join(repoRoot, '.tmp', 'dsh-fork', 'src')),
  ].filter(Boolean);
  for (const candidate of autodetect) {
    if (inspectCandidate(candidate).length === 0) return candidate;
  }
  throw new Error(`no verified DSH runtime found (expected exact: ${expectedSummary}). ${INSTALL_HINT} and set CMC_DSH_ROOT to that directory, or set CMC_DSH_ROOT to a fork checkout at the same versions.`);
}

function requireProjectRoot() {
  const raw = process.env.CMC_CORDIS_PROJECT_ROOT;
  if (!raw || !raw.trim()) {
    throw new Error('CMC_CORDIS_PROJECT_ROOT is required: authorize exactly one project root for the sidecar state file');
  }
  const root = fs.realpathSync(path.resolve(raw.trim()));
  if (!isDir(root)) throw new Error(`CMC_CORDIS_PROJECT_ROOT is not a directory: ${root}`);
  return root;
}

function enabledPlugins() {
  const raw = process.env.CMC_CORDIS_PLUGINS || 'tool-todo';
  const names = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of names) {
    if (!ALLOWED_PLUGINS.has(name)) {
      throw new Error(`plugin "${name}" is not allowlisted (allowed: ${[...ALLOWED_PLUGINS].join(', ')})`);
    }
  }
  return names;
}

const pluginOf = (mod) => mod?.default ?? mod;

function statePathStat(file, type) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (type === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new Error(`invalid todo state ${type}: ${file}`);
  }
  return stat;
}

async function main() {
  const projectRoot = requireProjectRoot();
  const plugins = enabledPlugins();
  const allowParallel = process.env.CMC_CORDIS_ALLOW_PARALLEL === '1';
  const runtime = resolveRuntime();
  console.error(`[cordis-mcp] runtime layout=${runtime.layout} root=${runtime.root} versions=exact plugins=${plugins.join(',')} allowParallel=${allowParallel}`);

  const load = async (key) => import(pathToFileURL(runtime.files[key]).href);
  const [cordis, toolsMod, systemPromptMod, nativeMod, projectionMod, sessionMod, llmMod] = await Promise.all([
    load('cordis'), load('tools'), load('systemPrompt'), load('nativeExecutor'),
    load('sessionProjection'), load('session'), load('llm'),
  ]);
  const { Context } = cordis;
  const { Session, SessionId } = sessionMod;
  const { ToolCallId } = llmMod;

  // Durable state: the real DSH Session event log for the one authorized
  // project root. Restarting the sidecar replays it (last-write-wins), so
  // todo_write keeps working across MCP client sessions.
  const stateDir = path.join(projectRoot, '.cordis-mcp');
  const stateFile = path.join(stateDir, 'todos-session.json');
  let seedEvents;
  if (statePathStat(stateDir, 'directory') && statePathStat(stateFile, 'file')) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch { throw new Error(`existing sidecar state is unreadable, refusing to discard it: ${stateFile}`); }
    if (!Array.isArray(parsed)) throw new Error(`existing sidecar state is not an event array, refusing to discard it: ${stateFile}`);
    seedEvents = parsed;
  }
  const session = Session.create(SessionId('mcp-todo-sidecar'), seedEvents);
  // The todo plugin writes through exec.agent.session.append(...). The fake
  // agent carries the real Session above — same stand-in the official
  // dsh-tool-todo unit tests use; tool, registry and session are shipping code.
  const agent = { id: SessionId('mcp-todo-sidecar'), session };

  let persistChain = Promise.resolve();
  const persist = () => {
    const write = persistChain.then(() => {
      fs.mkdirSync(stateDir, { recursive: true });
      statePathStat(stateDir, 'directory');
      statePathStat(stateFile, 'file');
      const tmp = `${stateFile}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(session.snapshotEvents()), { flag: 'wx' });
      try { fs.renameSync(tmp, stateFile); }
      catch (error) {
        fs.rmSync(tmp, { force: true });
        throw error;
      }
    });
    persistChain = write.catch(() => {});
    return write;
  };

  // Independent Cordis process: only the services the first plugin actually
  // injects are mounted (tools, sessionProjections — via their official
  // registry plugins, plus the systemPrompt/native-executor plumbing those
  // registries require). No LLM, no fs/shell/web/subagent services exist.
  const ctx = new Context();
  await ctx.plugin(pluginOf(systemPromptMod));
  await ctx.plugin(pluginOf(toolsMod));
  await ctx.plugin(pluginOf(nativeMod));
  await ctx.plugin(pluginOf(projectionMod));
  if (plugins.includes('tool-todo')) {
    const todoMod = await load('toolTodo');
    await ctx.plugin(todoMod, { allowParallelInProgress: allowParallel });
  }
  console.error(`[cordis-mcp] registered tools: ${ctx.tools.schemas().map((s) => s.name).join(', ')}`);

  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

  const server = new Server(
    { name: 'dsh-cordis-sidecar', version: '0.1.0' },
    { capabilities: { tools: { listChanged: false } } },
  );

  const toInputSchema = (parameters) => {
    if (parameters && typeof parameters === 'object' && parameters.type === 'object') return parameters;
    const convert = toolsMod.parameterSchemaSpecToJsonSchema;
    if (typeof convert === 'function' && parameters && typeof parameters === 'object') return convert(parameters);
    return { type: 'object', properties: {} };
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ctx.tools.schemas().map((schema) => ({
      name: schema.name,
      description: schema.description,
      inputSchema: toInputSchema(schema.parameters),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    })),
  }));

  let callCounter = 0;
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const text = (value) => ({ type: 'text', text: value });
    try {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: ToolCallId(`mcp-${++callCounter}`),
          name,
          arguments: JSON.stringify(args ?? {}),
        }],
        // MCP cancellation (notifications/cancelled) surfaces as
        // extra.signal; forward it into the DSH pipeline unchanged.
        signal: extra?.signal ?? new AbortController().signal,
        agent,
      });
      const outcome = batch.results[0]?.result;
      if (!outcome) return { content: [text(`tool "${name}" produced no result`)], isError: true };
      if (!outcome.isError) await persist();
      const content = (outcome.content ?? []).map((block) => (
        block?.type === 'text' && typeof block.text === 'string'
          ? text(block.text)
          : text(JSON.stringify(block))
      ));
      return {
        content: content.length > 0 ? content : [text(outcome.error?.message ?? 'ok')],
        ...(outcome.isError ? { isError: true } : {}),
        ...(outcome.value !== undefined ? { structuredContent: outcome.value } : {}),
      };
    } catch (error) {
      return { content: [text(error instanceof Error ? error.message : String(error))], isError: true };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[cordis-mcp] MCP stdio server ready');

  const shutdown = async () => {
    try { await server.close(); } catch { /* already closed */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

await main().catch((error) => {
  console.error(`[cordis-mcp] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
