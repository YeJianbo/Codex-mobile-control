// Workflow Studio: a coordinator conversation plus an ordered list of
// executor steps. The console owns the definition/run ledger; execution is
// delegated to the gateway's local workflow-tasks route, so native AGY CLI
// models can be selected without pretending to be cross-harness subagents.
import {DatabaseSync} from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PLANNER_PREFIX = `[Dot · 工作流规划]
你是 Dot，用户在工作台里的协调角色：先和用户澄清需求，再把结果整理成可执行工作流。
- 规划期间不要修改文件、不要运行命令；只讨论和拆解任务。
- 先问清目标、范围、验收标准；信息足够后等用户点击“生成工作流”。
- 生成时只输出一个 JSON 对象，不要输出额外解释：
{"title":"...","goal":"...","steps":[{"title":"...","instruction":"...","acceptance":"..."}]}
- 3 到 8 步；每步是一个可以单独执行的任务，写清验收标准；不要写“等待用户确认”。
- 你只提交定义，不直接启动或改写运行；执行由工作流调度按用户确认后的定义推进。`;

const GENERATE_DIRECTIVE = `请现在根据当前对话生成工作流。只输出一个 JSON 对象，不要 Markdown 代码块、不要解释。格式：
{"title":"...","goal":"...","steps":[{"title":"...","instruction":"...","acceptance":"..."}]}
3 到 8 步；每步写清可执行的指令和验收标准。可同时开始的相邻步骤使用相同的 parallelGroup 字符串（每组最多 3 步），下一组等待上一组全部完成。需要彼此讨论的步骤写清找谁、讨论什么。不要写“等待用户确认”。`;

const AGENTS = new Set(['codex', 'claude', 'antigravity', 'grok', 'deepseek', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp']);
const PLAN_AGENTS = new Set(['codex', 'claude', 'antigravity', 'zcode']);
const FULL_ONLY_AGENTS = new Set(['pi', 'commandcode', 'acp']);
// Planning/execution is a small-model workflow, not the full provider catalog.
// Hermes/OpenCode alone contribute ~200 provider aliases; showing those in the
// step picker buries AGY and ECNU. Keep the harnesses this page is built around.
const WORKFLOW_HARNESSES = new Set(['codex', 'claude', 'antigravity', 'zcode', 'grok', 'pi']);
const TERMINAL_RUN = new Set(['completed', 'failed', 'stopped']);
const TERMINAL_NODE = new Set(['completed', 'failed', 'skipped']);
const NODE_POLL_INTERVAL_MS = 1200;
const NODE_IDLE_TIMEOUT_MS = 30 * 60_000;
const PEER_SETTLE_TIMEOUT_MS = 60_000;
// Bootstrap polls the same catalog while the gateway occasionally rebuilds it
// (multi-second /api/workflow-models). Keep the last good answer and refresh
// it in the background so a stale read never stalls the page.
const BOOTSTRAP_CATALOG_TTL_MS = 10_000;

/** ACP ids are a distinct dispatch binding, not an alias of the AGY CLI. */
function isAgyAcpModel(value = '') {
  return String(value).startsWith('antigravity::acp/');
}

function agentOf(model = '') {
  const prefix = String(model).split('::')[0];
  return AGENTS.has(prefix) && prefix !== 'codex' ? prefix : 'codex';
}
function now() { return new Date().toISOString(); }
function id(prefix) { return `${prefix}-${crypto.randomUUID()}`; }
function json(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}
function text(value, max) {
  return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max);
}
function projectKey(value) {
  const normalized = String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function normalizeStatus(value) {
  const raw = String(value || '').toLowerCase();
  if (['completed', 'complete', 'ok', 'success', 'succeeded'].includes(raw)) return 'completed';
  if (['interrupted', 'cancelled', 'canceled', 'paused'].includes(raw)) return 'interrupted';
  if (['error', 'failed', 'failure'].includes(raw)) return 'failed';
  if (['running', 'starting', 'working'].includes(raw)) return 'running';
  if (['waiting_approval', 'waiting'].includes(raw)) return 'waiting_approval';
  return raw || 'unknown';
}

/** Extract the last JSON object from a model reply. Tolerates fenced blocks. */
export function extractPlanJson(value) {
  const source = String(value || '');
  const fenced = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim());
  const balanced = [];
  for (let start = source.indexOf('{'); start >= 0; start = source.indexOf('{', start + 1)) {
    let depth = 0, quoted = false, escaped = false;
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') { quoted = true; continue; }
      if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        balanced.push(source.slice(start, index + 1));
        break;
      }
    }
  }
  // The outer object is the plan; nested step objects are valid JSON too, so
  // try the largest balanced span before any inner object.
  const candidates = [...fenced.reverse(), ...balanced.sort((left, right) => right.length - left.length)];
  const parsed = [];
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object') parsed.push(value);
    } catch {}
  }
  return parsed.find((value) => Array.isArray(value.steps)) || parsed[0] || null;
}

/** Validate and normalize a definition; throws a user-readable error. */
export function normalizeDefinition(value) {
  const rawSteps = Array.isArray(value?.steps) ? value.steps : [];
  const steps = [];
  const used = new Set();
  for (const raw of rawSteps.slice(0, 12)) {
    if (!raw || typeof raw !== 'object') continue;
    const instruction = text(raw.instruction ?? raw.task ?? raw.description ?? raw.prompt, 20000);
    if (!instruction) continue;
    let nodeId = text(raw.id || `node-${steps.length + 1}`, 60).replace(/[^\w.-]/g, '-') || `node-${steps.length + 1}`;
    while (used.has(nodeId)) nodeId = `${nodeId}-${steps.length + 1}`;
    used.add(nodeId);
    const parallelGroup = text(raw.parallelGroup, 60);
    steps.push({
      id: nodeId,
      title: text(raw.title || raw.name || `步骤 ${steps.length + 1}`, 120),
      instruction,
      acceptance: text(raw.acceptance || raw.done || '', 4000),
      model: text(raw.model || '', 400),
      effort: text(raw.effort || '', 40),
      ...(parallelGroup ? {parallelGroup} : {}),
    });
  }
  if (!steps.length) throw Error('工作流没有可执行步骤');
  const groups = batches(steps, (step) => step.parallelGroup);
  if (groups.some((group) => group.length > 3)) throw Error('每个并行组最多包含 3 个步骤');
  const groupNames = groups.map((group) => group[0].parallelGroup).filter(Boolean);
  if (new Set(groupNames).size !== groupNames.length) throw Error('同一个并行组的步骤必须相邻');
  return {
    version: 1,
    title: text(value?.title || '', 120),
    goal: text(value?.goal || '', 4000),
    steps,
  };
}

function batches(steps, key) {
  const result = [];
  for (const step of steps) {
    const group = key(step);
    const previous = result.at(-1);
    if (group && previous && key(previous[0]) === group) previous.push(step);
    else result.push([step]);
  }
  return result;
}

function runBatches(run, nodes) {
  const groups = new Map((json(run.definition, {}).steps || []).map((step) => [step.id, step.parallelGroup]));
  return batches(nodes, (node) => groups.get(node.node_id));
}

function coalesceMessages(events, stripPlanner = true) {
  const messages = [];
  const byKey = new Map();
  let lastAssistant = null;
  const strip = (value) => {
    let result = String(value || '');
    if (!stripPlanner) return result;
    const directive = '\n\n' + GENERATE_DIRECTIVE;
    if (result.endsWith(directive)) result = result.slice(0, -directive.length);
    const marker = result.lastIndexOf('\n用户：');
    if (marker >= 0) result = result.slice(marker + 4);
    else if (result.startsWith('用户：')) result = result.slice(3);
    else if (result.startsWith(PLANNER_PREFIX)) result = result.slice(PLANNER_PREFIX.length).replace(/^\s*用户：\s*/, '');
    return result.trim();
  };
  for (const event of events || []) {
    if (event.type === 'user.message' && event.text) {
      messages.push({role: 'user', text: strip(event.text), at: event.createdAt || null});
      continue;
    }
    if (event.type !== 'message.delta' || !event.text) continue;
    const key = event.itemId || event.turnId || 'assistant';
    let message = byKey.get(key);
    if (!message) {
      // AGY publishes a streaming item and then a `<turn>:final` snapshot for
      // the same answer. Folding the snapshot into the previous item keeps one
      // bubble instead of showing the reply twice.
      const final = Boolean(event.textComplete || event.textSnapshot);
      if (final && lastAssistant && lastAssistant.turnId && event.turnId && lastAssistant.turnId === event.turnId && lastAssistant.key !== key) {
        const previous = lastAssistant.text.trim();
        const current = String(event.text).trim();
        if (previous && current && (previous === current || previous.includes(current) || current.includes(previous))) {
          if (current.length > previous.length) lastAssistant.text = String(event.text);
          lastAssistant.at = event.createdAt || lastAssistant.at;
          byKey.set(key, lastAssistant);
          continue;
        }
      }
      message = {role: 'assistant', text: '', at: event.createdAt || null, key, turnId: event.turnId || ''};
      byKey.set(key, message);
      messages.push(message);
    }
    if (event.textComplete || event.textSnapshot) message.text = String(event.text);
    else message.text += String(event.text);
    message.at = event.createdAt || message.at;
    lastAssistant = message;
  }
  return messages.filter((message) => message.role === 'user' || message.text.trim()).map(({key, turnId, ...message}) => message);
}

function turnResult(events, {requestId, after, knownTurnId} = {}) {
  let start = null;
  let attribution = 'none';
  for (const event of events || []) {
    if (event.type !== 'turn.started') continue;
    if (requestId && event.requestId === requestId) { start = event; attribution = 'request'; break; }
    if (!requestId && (!after || String(event.createdAt || '') >= after)) { start = event; attribution = 'fallback'; }
  }
  if (!start && knownTurnId) {
    start = {turnId:knownTurnId};
    attribution = 'request';
  }
  if (!start) {
    // A terminal thread without an attributed turn is still useful: use the
    // last completed turn so a restart can settle a node instead of re-sending.
    for (let index = (events || []).length - 1; index >= 0; index--) {
      const event = events[index];
      if (event.type === 'turn.completed') { start = {turnId: event.turnId}; attribution = 'fallback'; break; }
    }
  }
  if (!start) return {state: 'unknown', text: '', error: '', attribution};
  let completion = null;
  for (const event of events || []) {
    if (event.type === 'turn.completed' && event.turnId && event.turnId === start.turnId) completion = event;
  }
  if (!completion) return {state: 'running', text: '', error: '', attribution, turnId:start.turnId};
  const state = normalizeStatus(completion.status);
  const fragments = [];
  for (const event of events || []) {
    if (event.type !== 'message.delta' || !event.text) continue;
    if (event.turnId && start.turnId && event.turnId !== start.turnId) continue;
    fragments.push(event);
  }
  let finalText = '';
  if (fragments.length) {
    const lastKey = fragments[fragments.length - 1].itemId;
    const selected = lastKey ? fragments.filter((event) => event.itemId === lastKey) : fragments;
    const snapshot = [...selected].reverse().find((event) => event.textComplete || event.textSnapshot);
    finalText = snapshot ? String(snapshot.text) : selected.map((event) => String(event.text || '')).join('');
  }
  if (!finalText.trim() && completion.text) finalText = String(completion.text);
  let error = '';
  if (state !== 'completed') {
    const failure = [...(events || [])].reverse().find((event) => event.type === 'error' && (!event.turnId || event.turnId === start.turnId));
    error = text(failure?.message || failure?.text || completion.text || '', 4000);
  }
  return {state, text: finalText.trim(), error, attribution, turnId:start.turnId};
}

// A cursor is usable only with its thread's cached projection. The gateway
// re-snapshots on gaps, new user input and completion, so we never splice
// live fragments onto rewritten native history.
const CHAT_CACHE_MAX_THREADS = 16;

function encodeChatCursor(threadId, fingerprint) {
  return Buffer.from(JSON.stringify({v: 1, t: threadId, f: fingerprint}), 'utf8').toString('base64url');
}

function decodeChatCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 512) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value?.v !== 1 || typeof value.t !== 'string' || typeof value.f !== 'string' || !/^[0-9a-f]{64}$/.test(value.f)) return null;
    return {threadId: value.t, fingerprint: value.f};
  } catch { return null; }
}

export class WorkflowStudio {
  constructor({directory, transport, pollIntervalMs = NODE_POLL_INTERVAL_MS, closeIdleTimeoutMs = PEER_SETTLE_TIMEOUT_MS}) {
    this.directory = directory;
    this.transport = transport;
    this.pollIntervalMs = Math.max(1, Number(pollIntervalMs) || NODE_POLL_INTERVAL_MS);
    this.closeIdleTimeoutMs = Math.max(0, Number.isFinite(Number(closeIdleTimeoutMs)) ? Number(closeIdleTimeoutMs) : PEER_SETTLE_TIMEOUT_MS);
    fs.mkdirSync(directory, {recursive: true});
    this.db = new DatabaseSync(path.join(directory, 'workflow-studio.sqlite'));
    this.db.exec('PRAGMA busy_timeout=100');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflows(
        id TEXT PRIMARY KEY,title TEXT NOT NULL,project_path TEXT NOT NULL,permission TEXT NOT NULL,
        coordinator_model TEXT NOT NULL,coordinator_effort TEXT,coordinator_thread_id TEXT,
        executor_model TEXT NOT NULL,executor_effort TEXT,goal TEXT,definition TEXT NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY,workflow_id TEXT NOT NULL,status TEXT NOT NULL,definition TEXT NOT NULL,
        goal TEXT,project_path TEXT NOT NULL,permission TEXT NOT NULL,error TEXT,
        owner TEXT,coordinator_model TEXT,
        created_at TEXT NOT NULL,updated_at TEXT NOT NULL,finished_at TEXT);
      CREATE INDEX IF NOT EXISTS runs_workflow ON runs(workflow_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS run_nodes(
        run_id TEXT NOT NULL,node_id TEXT NOT NULL,ordinal INTEGER NOT NULL,title TEXT NOT NULL,
        instruction TEXT NOT NULL,acceptance TEXT,model TEXT NOT NULL,effort TEXT,status TEXT NOT NULL,
        request_id TEXT,thread_id TEXT,output TEXT,error TEXT,started_at TEXT,ended_at TEXT,
        PRIMARY KEY(run_id,node_id));
      CREATE INDEX IF NOT EXISTS run_nodes_run ON run_nodes(run_id,ordinal);
      CREATE TABLE IF NOT EXISTS node_handoffs(
        run_id TEXT NOT NULL,handoff_id TEXT NOT NULL,from_node TEXT NOT NULL,to_node TEXT NOT NULL,
        to_request_id TEXT NOT NULL,text TEXT NOT NULL,created_at TEXT NOT NULL,delivered_at TEXT,
        PRIMARY KEY(run_id,handoff_id));
      CREATE INDEX IF NOT EXISTS node_handoffs_run ON node_handoffs(run_id,to_node);
      CREATE TABLE IF NOT EXISTS dot_plans(
        dot_id TEXT PRIMARY KEY,request_id TEXT NOT NULL,project_path TEXT NOT NULL,target_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dot_plan_applications(
        dot_id TEXT NOT NULL,request_id TEXT NOT NULL,workflow_id TEXT NOT NULL,
        PRIMARY KEY(dot_id,request_id));
      CREATE TABLE IF NOT EXISTS run_continuations(
        request_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,node_id TEXT NOT NULL,created_at TEXT NOT NULL);
    `);
    // Existing files predate the run-owner columns (runs created before this
    // build have no owner). ADD COLUMN touches only the schema; every row keeps
    // its previous workflow, definition and status.
    const runColumns = new Set(this.db.prepare('PRAGMA table_info(runs)').all().map((column) => column.name));
    for (const [name, definition] of [['owner', 'TEXT'], ['coordinator_model', 'TEXT'], ['retry_id', 'TEXT'], ['start_request_id', 'TEXT']]) {
      if (!runColumns.has(name)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${definition}`);
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS runs_start_request ON runs(start_request_id) WHERE start_request_id IS NOT NULL');
    const workflowColumns = new Set(this.db.prepare('PRAGMA table_info(workflows)').all().map((column) => column.name));
    if (!this.db.prepare('PRAGMA table_info(run_nodes)').all().some((column) => column.name === 'turn_id')) {
      this.db.exec('ALTER TABLE run_nodes ADD COLUMN turn_id TEXT');
    }
    if (!workflowColumns.has('source_thread_id')) {
      this.db.exec('ALTER TABLE workflows ADD COLUMN source_thread_id TEXT');
    }
    if (!workflowColumns.has('dot_key')) this.db.exec('ALTER TABLE workflows ADD COLUMN dot_key TEXT');
    if (!workflowColumns.has('dot_pending_request')) this.db.exec('ALTER TABLE workflows ADD COLUMN dot_pending_request TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS workflows_dot_key ON workflows(dot_key)');
    this.db.exec('CREATE INDEX IF NOT EXISTS workflows_source_thread ON workflows(source_thread_id, updated_at DESC)');
    this.closed = false;
    this.chatCache = new Map();
    this.catalogCacheFile = path.join(directory, 'bootstrap-catalog-cache.json');
    this.catalogCache = this.loadBootstrapCatalogCache();
    this.catalogLoading = null;
    this.nodeActivity = new Map();
    this.active = new Set();
    this.stopping = new Set();
    this.loops = new Map();
    this.runAddressQueue = new Map();
    this.closeWaiters = new Map();
    this.resumeTimer = setTimeout(() => this.resume().catch(() => {}), 1500);
    this.resumeTimer.unref?.();
  }

  close() {
    // A closed console must not start its startup resume afterwards: that work
    // would run against a database it no longer owns.
    this.closed = true;
    this.chatCache?.clear();
    clearTimeout(this.resumeTimer);
    for (const runId of [...this.closeWaiters.keys()]) this.wakeCloseWait(runId);
    this.db.close();
  }

  /**
   * Resolve once every run loop this instance started has finished. Shutdown and
   * tests wait for this before closing the database, so a loop never writes into
   * a closed handle.
   */
  async settled() {
    while (this.loops.size) await Promise.allSettled([...this.loops.values()]);
  }

  track(runId, promise, activeKey = runId) {
    // Failures are this run's outcome, not an unhandled rejection: the loop reports
    // them on the run, and the promise stays reachable so shutdown can wait for it.
    const settled = promise.catch((error) => this.failRun(runId, error)).finally(() => {
      this.active.delete(activeKey);
      this.loops.delete(runId);
    });
    this.loops.set(runId, settled);
    settled.catch(() => {});
    return settled;
  }

  workflowRow(id) {
    return this.db.prepare('SELECT * FROM workflows WHERE id=?').get(id);
  }
  workflowView(row) {
    if (!row) return null;
    return {
      // projectPath is the user's project and stays empty for a projectless
      // workflow. The isolated dispatch directory is internal and never shown
      // here as if it were a project.
      id: row.id, title: row.title, projectPath: row.project_path, projectless: !row.project_path, permission: row.permission,
      coordinator: {model: row.coordinator_model, effort: row.coordinator_effort || '', threadId: row.coordinator_thread_id || ''},
      executor: {model: row.executor_model, effort: row.executor_effort || ''},
      goal: row.goal || '', definition: json(row.definition, {version: 1, title: row.title, goal: row.goal || '', steps: []}),
      ...(row.source_thread_id ? {sourceThreadId: row.source_thread_id} : {}),
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  listWorkflows() {
    return this.db.prepare('SELECT * FROM workflows WHERE dot_key IS NULL ORDER BY updated_at DESC').all().map((row) => this.workflowView(row));
  }

  /**
   * Capability of a stored model id as currently declared.
   *
   * The model may be absent from the catalog (an old workflow whose harness is
   * offline, or a provider that reconnected with fewer entries). An unknown
   * entry reports `known:false`; callers then leave mode/permission alone rather
   * than guessing.
   */
  async modelCapabilities(model) {
    const catalog = await this.catalog(false);
    const entry = catalog.models.find((row) => row.id === model);
    return {
      known: Boolean(entry),
      transport: entry?.transport || (isAgyAcpModel(model) ? 'acp' : 'cli'),
      supportsPlan: entry?.supportsPlan === true,
      agyAcp: catalog.agyAcp,
    };
  }

  async catalog(refresh = false) {
    // /api/workflow-models is the workflow-only directory: it keeps the native
    // AGY CLI entries untouched and appends the live ACP models under an explicit
    // `antigravity::acp/` id, with the ACP capability block. /api/subagents/models
    // stays the cross-harness catalog and must not carry those ACP ids.
    const [rawModels, rawProjects] = await Promise.all([
      this.transport('/api/workflow-models' + (refresh ? '?refresh=1' : '')),
      this.transport('/api/projects'),
    ]);
    const seen = new Set();
    const models = [];
    for (const model of rawModels?.models || []) {
      if (!model || model.available === false) continue;
      const value = String(model.model || '');
      if (!value || seen.has(value) || value.startsWith('antigravity::desktop/')) continue;
      const harness = model.harness || agentOf(value);
      if (!WORKFLOW_HARNESSES.has(harness)) continue;
      // Only an explicit `antigravity::acp/<id>` goes over ACP. Every other AGY id
      // keeps the native CLI transport the catalog declares (or omits).
      const transport = isAgyAcpModel(value) ? 'acp' : 'cli';
      seen.add(value);
      models.push({
        id: value,
        label: model.displayName || value,
        harness,
        provider: model.providerName || model.modelProvider || '',
        efforts: (model.supportedReasoningEfforts || []).map((entry) => entry.reasoningEffort).filter(Boolean),
        defaultEffort: model.defaultReasoningEffort || '',
        transport,
        ...(transport === 'acp' ? {supportsPlan: model.supportsPlan === true} : {}),
      });
    }
    const projects = (rawProjects?.projects || []).map((project) => ({path: project.path, name: project.name || path.basename(project.path || '')}));
    // Defaults stay on the native CLI entries: ACP is opt-in by explicit pick.
    const cli = models.filter((model) => model.transport !== 'acp');
    const agy = cli.find((model) => model.harness === 'antigravity' && /gemini/i.test(model.id)) || cli.find((model) => model.harness === 'antigravity');
    const zcode = cli.find((model) => model.harness === 'zcode' && /ecnu/i.test(model.id + ' ' + model.label)) || cli.find((model) => model.harness === 'zcode');
    const coordinator = agy || zcode || cli[0] || null;
    const executor = zcode || coordinator;
    // The ACP capability block is what the page uses to say whether plan mode and
    // session resume are available. An unknown field is reported as unknown, not
    // guessed into a permission change.
    const rawAcp = rawModels?.agyAcp;
    const agyAcp = rawAcp && typeof rawAcp === 'object'
      ? {
        available: rawAcp.available === true,
        reason: String(rawAcp.reason || ''),
        supportsPlan: rawAcp.supportsPlan === true,
        supportsResume: rawAcp.supportsResume === true,
        reported: typeof rawAcp.supportsPlan === 'boolean' && typeof rawAcp.supportsResume === 'boolean',
      }
      : {available: false, reason: '网关没有返回 ACP 能力信息', supportsPlan: false, supportsResume: false, reported: false};
    return {models, projects, defaults: {coordinator, executor}, agyAcp};
  }

  loadBootstrapCatalogCache() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.catalogCacheFile, 'utf8'));
      if (parsed?.version === 1 && parsed.catalog && Array.isArray(parsed.catalog.models)) {
        // Seed as expired so the very first bootstrap returns immediately while refreshing in the background.
        return {at: 0, catalog: parsed.catalog};
      }
    } catch {}
    return null;
  }

  saveBootstrapCatalogCache(catalog) {
    try {
      if (!catalog || !Array.isArray(catalog.models)) return;
      const tmp = `${this.catalogCacheFile}.next`;
      fs.writeFileSync(tmp, JSON.stringify({version: 1, at: Date.now(), catalog}));
      fs.renameSync(tmp, this.catalogCacheFile);
    } catch {}
  }

  async bootstrapCatalog() {
    const entry = this.catalogCache;
    if (!entry) {
      if (!this.catalogLoading) {
        this.catalogLoading = this.catalog(false)
          .then((catalog) => {
            this.catalogCache = {at: Date.now(), catalog};
            this.saveBootstrapCatalogCache(catalog);
            return catalog;
          })
          .finally(() => { this.catalogLoading = null; });
      }
      return this.catalogLoading;
    }
    if (Date.now() - entry.at >= BOOTSTRAP_CATALOG_TTL_MS && !this.catalogLoading) {
      this.catalogLoading = this.catalog(false)
        .then((catalog) => {
          this.catalogCache = {at: Date.now(), catalog};
          this.saveBootstrapCatalogCache(catalog);
        })
        .catch(() => { entry.at = Date.now(); })
        .finally(() => { this.catalogLoading = null; });
    }
    return entry.catalog;
  }

  async bootstrap(workflowId) {
    const catalog = await this.bootstrapCatalog();
    const workflows = this.listWorkflows();
    const workflow = workflowId ? this.workflowView(this.workflowRow(workflowId)) : workflows[0] || null;
    const runs = workflow ? this.listRuns(workflow.id, 12) : [];
    return {...catalog, workflows, workflow, runs};
  }

  async create(value, dotKey = null, catalog = null) {
    catalog ??= await this.catalog(false);
    // A project is optional. Without one the run still gets a real, persistent
    // isolated workspace from the gateway (see workspaceId on dispatch), which
    // is not a user project and is never displayed as one.
    const projectPath = text(value?.projectPath, 4096);
    const sourceThreadId = value?.sourceThreadId
      ? await this.verifySourceThread(value.sourceThreadId, projectPath) : null;
    // The selected model has to be in the catalog we just read. Falling back to a
    // default here would silently bind the user's explicit "gpt-6.2-sol" pick to
    // a different model, and the picker cannot prove that binding later.
    const requestedCoordinator = text(value?.coordinatorModel, 400);
    const requestedExecutor = text(value?.executorModel, 400);
    const coordinator = requestedCoordinator
      ? catalog.models.find((model) => model.id === requestedCoordinator)
      : catalog.defaults.coordinator;
    const executor = requestedExecutor
      ? catalog.models.find((model) => model.id === requestedExecutor)
      : catalog.defaults.executor;
    if (requestedCoordinator && !coordinator) throw Error(`协调器模型不在当前目录：${requestedCoordinator}`);
    if (requestedExecutor && !executor) throw Error(`执行模型不在当前目录：${requestedExecutor}`);
    if (!coordinator || !executor) throw Error('当前没有可用的模型');
    const definition = Array.isArray(value?.definition?.steps) && value.definition.steps.length
      ? normalizeDefinition(value.definition)
      : {version: 1, title: text(value?.title || '新工作流', 120), goal: text(value?.goal || '', 4000), steps: []};
    const stamp = now();
    const workflow = {
      id: id('wf'), title: text(value?.title || definition.title || '新工作流', 120), projectPath,
      permission: value?.permission === 'full' ? 'full' : 'auto',
      coordinator: {model: coordinator.id, effort: value?.coordinatorEffort ?? coordinator.defaultEffort ?? '', threadId: ''},
      executor: {model: executor.id, effort: value?.executorEffort ?? executor.defaultEffort ?? ''},
      goal: text(value?.goal || '', 4000), definition, createdAt: stamp, updatedAt: stamp,
    };
    this.db.prepare(`INSERT INTO workflows(id,title,project_path,permission,coordinator_model,coordinator_effort,coordinator_thread_id,executor_model,executor_effort,goal,definition,created_at,updated_at,source_thread_id,dot_key)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dot_key) DO NOTHING`).run(workflow.id, workflow.title, workflow.projectPath, workflow.permission, workflow.coordinator.model, workflow.coordinator.effort, '', workflow.executor.model, workflow.executor.effort, workflow.goal, JSON.stringify(definition), stamp, stamp, sourceThreadId, dotKey);
    if (sourceThreadId) this.notifySource(workflow.id);
    return this.workflowView(dotKey ? this.dotRow() : this.workflowRow(workflow.id));
  }

  dotRow() {
    return this.db.prepare("SELECT * FROM workflows WHERE dot_key='global'").get();
  }

  async openDot() {
    const existing = this.dotRow();
    if (existing) return this.workflowView(existing);
    // Dot is global: it does not need a project to exist, and without one it
    // plans against its own isolated workspace instead of borrowing somebody
    // else's directory.
    const catalog = await this.catalog(false);
    return this.create({title:'Dot'}, 'global', catalog);
  }

  async recoverDotThread(dot) {
    if (!dot.dot_pending_request || dot.coordinator_thread_id) return dot;
    const receipt = await this.readReceipt(dot.dot_pending_request);
    if (receipt?.threadId || receipt?.state === 'failed') {
      this.db.prepare('UPDATE workflows SET coordinator_thread_id=?,dot_pending_request=NULL WHERE id=? AND dot_pending_request=?')
        .run(receipt.state === 'failed' ? '' : receipt.threadId, dot.id, dot.dot_pending_request);
    } else if (!receipt && Date.now() - Date.parse(dot.updated_at) > 120_000) {
      this.db.prepare('UPDATE workflows SET dot_pending_request=NULL WHERE id=? AND dot_pending_request=?')
        .run(dot.id, dot.dot_pending_request);
    }
    return this.workflowRow(dot.id);
  }

  async dotContext(value) {
    const targetId = text(value?.targetWorkflowId, 200);
    const target = targetId ? this.workflowRow(targetId) : null;
    if (targetId && (!target || target.dot_key)) throw Error('要调整的工作流不存在');
    const requested = text(value?.projectPath, 4096);
    if (target && requested && projectKey(requested) !== projectKey(target.project_path)) throw Error('所选项目与要调整的工作流不一致');
    if (target) return {projectPath:target.project_path,target};
    if (!requested) return {projectPath:'',target:null};
    const projects = (await this.transport('/api/projects'))?.projects || [];
    const project = projects.find((item) => projectKey(item.path) === projectKey(requested));
    if (!project) throw Error('请选择已添加的项目');
    return {projectPath:project.path,target:null};
  }

  async applyDot(value) {
    const dot = this.dotRow();
    if (!dot || dot.id !== value?.workflowId) throw Error('Dot 会话不存在');
    const requestId = text(value?.requestId, 160);
    if (!/^[\w-]{8,160}$/.test(requestId)) throw Error('请求 ID 无效');
    const draft = () => this.db.prepare('SELECT * FROM dot_plans WHERE dot_id=?').get(dot.id);
    const planned = draft();
    if (!planned) throw Error('请先生成工作流');
    if (text(value?.targetWorkflowId, 200) !== planned.target_id
      || value?.projectPath && projectKey(value.projectPath) !== projectKey(planned.project_path)) throw Error('项目或工作流已切换，请重新生成');
    const prior = () => this.db.prepare('SELECT workflow_id FROM dot_plan_applications WHERE dot_id=? AND request_id=?').get(dot.id, planned.request_id);
    const previous = prior();
    if (previous) return this.workflowView(this.workflowRow(previous.workflow_id));
    const chat = await this.chat(dot.id);
    if (!chat.plan || !['completed','idle'].includes(chat.status)) throw Error('Dot 还没有完成这份计划');
    if (draft()?.request_id !== planned.request_id) throw Error('Dot 已经开始生成新计划，请刷新');
    const definition = chat.plan;
    this.db.exec('BEGIN IMMEDIATE');
    let workflowId = planned.target_id;
    try {
      const concurrent = prior();
      if (concurrent) {
        this.db.exec('COMMIT');
        return this.workflowView(this.workflowRow(concurrent.workflow_id));
      }
      const stamp = now();
      if (workflowId) {
        const target = this.workflowRow(workflowId);
        if (!target || target.project_path !== planned.project_path) throw Error('要调整的工作流已变更');
        this.db.prepare('UPDATE workflows SET title=?,goal=?,definition=?,updated_at=? WHERE id=?')
          .run(definition.title || target.title, definition.goal, JSON.stringify(definition), stamp, workflowId);
      } else {
        workflowId = id('wf');
        this.db.prepare(`INSERT INTO workflows(id,title,project_path,permission,coordinator_model,coordinator_effort,executor_model,executor_effort,goal,definition,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(workflowId, definition.title || '新工作流', planned.project_path, dot.permission,
            dot.coordinator_model, dot.coordinator_effort, dot.executor_model, dot.executor_effort, definition.goal, JSON.stringify(definition), stamp, stamp);
      }
      this.db.prepare('INSERT INTO dot_plan_applications(dot_id,request_id,workflow_id) VALUES(?,?,?)').run(dot.id, planned.request_id, workflowId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.workflowView(this.workflowRow(workflowId));
  }

  async verifySourceThread(sourceThreadId, projectPath) {
    const threadId = text(sourceThreadId, 200);
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(threadId)) throw Error('来源会话无效');
    // Bounded by what is actually known: a projectless workflow has no project
    // to compare, so the source is verified as an entry point only.
    await this.transport('/api/workflow-source/verify', {threadId, ...(projectPath ? {projectPath} : {})});
    return threadId;
  }

  async bindSource(value) {
    const workflow = this.workflowRow(value?.workflowId);
    if (!workflow) throw Error('工作流不存在');
    const threadId = await this.verifySourceThread(value?.sourceThreadId, workflow.project_path);
    const result = this.db.prepare(`UPDATE workflows SET source_thread_id=?,updated_at=?
      WHERE id=? AND project_path=? AND (source_thread_id IS NULL OR source_thread_id=?)`)
      .run(threadId, now(), workflow.id, workflow.project_path, threadId);
    if (result.changes !== 1) throw Error('工作流已绑定其他会话或项目已变更');
    this.notifySource(workflow.id);
    return this.workflowView(this.workflowRow(workflow.id));
  }

  notifySource(workflowId) {
    if (!workflowId) return;
    const threadId = this.workflowRow(workflowId)?.source_thread_id;
    if (threadId) void this.transport('/api/workflow-source/changed',{threadId}).catch(() => {});
  }

  threadActivity(threadId) {
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(threadId)) throw Error('来源会话无效');
    const workflows = this.db.prepare(`SELECT id,title,definition FROM workflows WHERE source_thread_id=?
      AND json_array_length(definition,'$.steps')>0
      ORDER BY EXISTS(SELECT 1 FROM runs WHERE workflow_id=workflows.id AND status IN ('running','waiting_approval')) DESC,
      updated_at DESC LIMIT 3`).all(threadId);
    return {workflows: workflows.map((workflow) => {
      const run = this.db.prepare(`SELECT id,status,definition FROM runs WHERE workflow_id=?
        ORDER BY status IN ('running','waiting_approval') DESC, created_at DESC LIMIT 1`).get(workflow.id);
      const steps = json(run?.definition || workflow.definition, {}).steps || [];
      const recorded = run ? this.db.prepare('SELECT node_id,model,status FROM run_nodes WHERE run_id=? ORDER BY ordinal').all(run.id) : [];
      const byId = new Map(recorded.map((node) => [node.node_id, node]));
      const nodes = steps.map((step) => ({nodeId: step.id, title: step.title, model: byId.get(step.id)?.model || step.model,
        status: byId.get(step.id)?.status || 'pending', ...(step.parallelGroup ? {parallelGroup:step.parallelGroup} : {}),
        activity: run ? this.nodeActivity.get(`${run.id}:${step.id}`) || '' : ''}));
      return {id:workflow.id,title:workflow.title,runId:run?.id || '',
        status:nodes.some((node) => node.status === 'waiting_approval') && run?.status === 'running' ? 'waiting_approval' : run?.status || 'ready', nodes};
    })};
  }

  async viewer(workflowId, runId, draft = false) {
    const workflow = this.workflowRow(workflowId);
    if (!workflow || workflow.dot_key) throw Error('工作流不存在');
    if (draft) return {definition:json(workflow.definition, {steps:[]}),updatedAt:workflow.updated_at};
    if (runId && !this.db.prepare('SELECT 1 FROM runs WHERE id=? AND workflow_id=?').get(runId, workflowId)) {
      throw Error('运行不属于这个工作流');
    }
    // Direct run links keep their exact snapshot. A workflow opened from its
    // list prefers the active run, then the most recent run when none is active.
    const selected = runId || this.db.prepare(`SELECT id FROM runs WHERE workflow_id=?
      ORDER BY status IN ('running','waiting_approval') DESC, created_at DESC LIMIT 1`).get(workflowId)?.id;
    const run = selected ? await this.runDetail(selected) : null;
    const definition = json(workflow.definition, {steps:[]});
    const nodes = run?.nodes || definition.steps.map((step) => ({nodeId:step.id,title:step.title,
      instruction:step.instruction,model:step.model || workflow.executor_model,status:'pending',parallelGroup:step.parallelGroup}));
    const status = run?.status === 'running' && nodes.some((node) => node.status === 'waiting_approval')
      ? 'waiting_approval' : run?.status || 'ready';
    return {id:workflow.id,title:run?.definition?.title || workflow.title,projectPath:workflow.project_path,projectless:!workflow.project_path,runId:run?.id || '',
      status,nodes,...(run?.approvals?.length ? {approvals:run.approvals} : {}),...(run?.dependencies ? {dependencies:run.dependencies} : {}),messages:run?.messages || [],error:run?.error || ''};
  }

  async actorSession(workflowId, runId, nodeId) {
    const node = this.db.prepare(`SELECT n.thread_id, n.status FROM run_nodes n
      JOIN runs r ON r.id=n.run_id JOIN workflows w ON w.id=r.workflow_id
      WHERE w.id=? AND w.dot_key IS NULL AND r.id=? AND n.node_id=?`).get(workflowId, runId, nodeId);
    if (!node) throw Error('运行步骤不属于这个工作流');
    if (!node.thread_id) return {threadId:'',status:node.status,events:[],hasMore:false};
    const history = await this.transport('/api/threads/' + encodeURIComponent(node.thread_id) + '/events?turns=20');
    return {threadId:node.thread_id,status:history.status || node.status,events:history.events,hasMore:history.hasMore};
  }

  save(value) {
    const current = this.workflowRow(value?.id);
    if (!current) throw Error('工作流不存在');
    if (value?.expectedUpdatedAt && current.updated_at !== value.expectedUpdatedAt) throw Error('工作流已更新，请重新打开编辑');
    const definition = value?.definition ? normalizeDefinition(value.definition) : json(current.definition, null);
    if (!definition) throw Error('工作流定义无效');
    const title = text(value?.title ?? definition.title ?? current.title, 120) || current.title;
    const projectPath = text(value?.projectPath ?? current.project_path, 4096) || current.project_path;
    if (current.source_thread_id && projectPath !== current.project_path) throw Error('已绑定聊天的工作流不能更换项目');
    // The planning thread's cwd is fixed at creation, exactly like its model
    // transport. Moving the workflow to another project would make every later
    // continuation fail the gateway's directory check, so it is refused here
    // with a recoverable action instead.
    if (current.coordinator_thread_id && projectKey(projectPath) !== projectKey(current.project_path)) {
      throw Error('规划会话已开始，更换项目请先“重新开始规划”');
    }
    const permission = value?.permission === 'full' ? 'full' : value?.permission === 'auto' ? 'auto' : current.permission;
    const coordinatorModel = text(value?.coordinatorModel ?? current.coordinator_model, 400) || current.coordinator_model;
    if (current.coordinator_thread_id && coordinatorModel !== current.coordinator_model) {
      // A CLI thread and an ACP thread are different native sessions. Switching
      // transport is never applied silently to the running conversation.
      const transportChange = isAgyAcpModel(coordinatorModel) !== isAgyAcpModel(current.coordinator_model);
      throw Error(transportChange
        ? '规划会话在 AGY CLI 与 ACP 之间不能共用，请先“重新开始规划”'
        : '协调器会话已开始，换模型请先“重新开始规划”');
    }
    const coordinatorEffort = text(value?.coordinatorEffort ?? current.coordinator_effort, 40);
    const executorModel = text(value?.executorModel ?? current.executor_model, 400) || current.executor_model;
    const executorEffort = text(value?.executorEffort ?? current.executor_effort, 40);
    const goal = text(value?.goal || definition.goal || current.goal || '', 4000);
    const stamp = now();
    this.db.prepare(`UPDATE workflows SET title=?,project_path=?,permission=?,coordinator_model=?,coordinator_effort=?,executor_model=?,executor_effort=?,goal=?,definition=?,updated_at=? WHERE id=?`)
      .run(title, projectPath, permission, coordinatorModel, coordinatorEffort, executorModel, executorEffort, goal, JSON.stringify(definition), stamp, current.id);
    this.notifySource(current.id);
    return this.workflowView(this.workflowRow(current.id));
  }

  delete(value) {
    const current = this.workflowRow(value?.id);
    if (!current) throw Error('工作流不存在');
    if (this.active.has(current.id)) throw Error('工作流正在执行，请先停止');
    this.db.prepare('DELETE FROM workflows WHERE id=?').run(current.id);
    return {ok: true};
  }

  async sendChat(value) {
    let current = this.workflowRow(value?.workflowId);
    if (!current) throw Error('工作流不存在');
    const requestId = text(value?.requestId, 160);
    if (!/^[\w-]{8,160}$/.test(requestId)) throw Error('请求 ID 无效');
    const input = text(value?.text, 20000);
    const generate = value?.generate === true;
    if (!input && !generate) throw Error('请输入消息');
    if (current.dot_key && current.dot_pending_request) current = await this.recoverDotThread(current);
    if (current.dot_pending_request && current.dot_pending_request !== requestId) throw Error('Dot 正在建立会话，请稍候');
    const context = current.dot_key ? await this.dotContext(value) : null;
    const model = current.coordinator_model;
    const agent = agentOf(model);
    const threadId = current.coordinator_thread_id || '';
    // Plan mode is sent only when the chosen binding declares it. For an ACP
    // coordinator that means the catalog entry's `supportsPlan`; when the
    // capability is unknown, omitting `mode` keeps the session's permission and
    // mode untouched instead of guessing.
    const acp = isAgyAcpModel(model);
    const declared = await this.modelCapabilities(model);
    // An ACP planning session cannot be continued while the ACP transport is
    // gone, and it must not quietly resume on the CLI against the same thread.
    if (acp && !declared.agyAcp.available) {
      throw Error(`AGY ACP 当前不可用${declared.agyAcp.reason ? '：' + declared.agyAcp.reason : ''}；请先恢复 ACP 或重新开始规划`);
    }
    const supportsPlan = acp ? declared.supportsPlan === true : PLAN_AGENTS.has(agent);
    const mode = supportsPlan ? 'plan' : undefined;
    // 「生成工作流」在首轮就点下去时，第一条消息必须同时带上生成指令：
    // 否则协调器只收到规划前缀和空洞的“请先了解我的需求”，生成按钮的
    // 意图就丢了，回执里也永远等不到 JSON。
    // 已有会话时若用户同时输了文字，新文字同样要发出去；只发指令会让
    // 用户刚写下的补充条件静默丢失。
    let prompt = threadId
      ? [input, generate ? GENERATE_DIRECTIVE : ''].filter(Boolean).join('\n\n')
      : `${PLANNER_PREFIX}\n\n${current.project_path ? `项目目录：${current.project_path}` : '未指定项目：在 Dot 的专属隔离工作区中规划，不读取或修改其他项目。'}\n默认执行模型：${current.executor_model}\n\n用户：${input || '请先了解我的需求并等待我生成工作流。'}`
        + (generate ? `\n\n${GENERATE_DIRECTIVE}` : '');
    if (context) {
      const target = context.target;
      const scope = context.projectPath ? `讨论项目：${context.projectPath}\n` : '';
      const proposal = target ? `要调整的工作流：${target.title}\n${target.definition}\n` : '';
      prompt = [!threadId ? PLANNER_PREFIX : '', scope + proposal, `用户：${input || '生成工作流'}`, generate ? GENERATE_DIRECTIVE : ''].filter(Boolean).join('\n\n');
    }
    if (context && !threadId) {
      const claim = this.db.prepare(`UPDATE workflows SET dot_pending_request=?,updated_at=? WHERE id=?
        AND COALESCE(coordinator_thread_id,'')='' AND (dot_pending_request IS NULL OR dot_pending_request=?)`)
        .run(requestId,now(),current.id,requestId);
      if (claim.changes !== 1) throw Error('Dot 已在另一请求中建立会话，请刷新');
    }
    const result = await this.transport('/api/workflow-tasks', {
      requestId, text: prompt, model,
      workflowId: current.id,
      ...(current.project_path ? {projectPath: current.project_path} : {workspaceId: current.id}),
      ...(threadId ? {threadId} : {}),
      permission: current.permission, ...(mode ? {mode} : {}), ...(current.coordinator_effort ? {effort: current.coordinator_effort} : {}),
    }).catch((error) => {
      if (context && error.status >= 400 && error.status < 500 && ![408,409,429].includes(error.status)) {
        this.db.prepare('UPDATE workflows SET dot_pending_request=NULL WHERE id=? AND dot_pending_request=?').run(current.id,requestId);
      }
      throw error;
    });
    const receipt = result?.request || result;
    const nextThread = receipt?.threadId || threadId;
    if (nextThread && nextThread !== threadId) {
      this.db.prepare('UPDATE workflows SET coordinator_thread_id=?,dot_pending_request=NULL,updated_at=? WHERE id=?').run(nextThread, now(), current.id);
    } else if (context && receipt?.state === 'failed') {
      this.db.prepare('UPDATE workflows SET dot_pending_request=NULL WHERE id=? AND dot_pending_request=?').run(current.id,requestId);
    }
    if (context && generate && receipt?.state !== 'failed') {
      this.db.prepare(`INSERT INTO dot_plans(dot_id,request_id,project_path,target_id) VALUES(?,?,?,?)
        ON CONFLICT(dot_id) DO UPDATE SET request_id=excluded.request_id,project_path=excluded.project_path,target_id=excluded.target_id`)
        .run(current.id, requestId, context.projectPath, context.target?.id || '');
    }
    // The planning thread's transport is fixed at creation. Report it so the page
    // can say that switching between CLI and ACP needs a new planning session
    // instead of silently reusing a session that belongs to the other transport.
    return {
      requestId, threadId: nextThread, state: receipt?.state || 'starting',
      transport: declared.transport, mode: mode || '', supportsPlan: declared.supportsPlan,
    };
  }

  async chat(workflowId, cursor = null) {
    let current = this.workflowRow(workflowId);
    if (!current) throw Error('工作流不存在');
    if (current.dot_key && current.dot_pending_request) current = await this.recoverDotThread(current);
    const threadId = current.coordinator_thread_id || '';
    const presented = decodeChatCursor(cursor);
    // Every input the response derives from, in one fingerprint: a growing
    // streaming delta changes its event text, a settled turn appends
    // events, an approval or status flip changes its own field. Any miss
    // only costs a full payload, never a stale one.
    const fingerprintOf = (status, events, pending, appliedWorkflow) => crypto.createHash('sha256')
      .update(JSON.stringify({threadId, status, events, approvals: pending,
        appliedWorkflow: appliedWorkflow ? `${appliedWorkflow.id}@${appliedWorkflow.updatedAt}` : '',
        dotPending: current.dot_pending_request || ''}))
      .digest('hex');
    if (!threadId) {
      const status = current.dot_pending_request ? 'running' : 'idle';
      const fingerprint = fingerprintOf(status, [], [], null);
      const nextCursor = encodeChatCursor('', fingerprint);
      if (presented && presented.threadId === '' && presented.fingerprint === fingerprint) {
        return {unchanged: true, cursor: nextCursor};
      }
      return {threadId: '', status, messages: [], approvals: [], plan: null, cursor: nextCursor};
    }
    const cached = this.chatCache.get(threadId);
    const after = presented?.threadId === threadId && cached?.cursor === cursor ? cached.watermark : null;
    const [history, approvals] = await Promise.all([
      this.transport('/api/threads/' + encodeURIComponent(threadId) + '/events?count=500' +
        (current.dot_key ? '&chatAfter=' + encodeURIComponent(after || 'start') : '')),
      this.transport('/api/approvals?threadId=' + encodeURIComponent(threadId)),
    ]);
    const status = normalizeStatus(history?.status);
    const pending = (approvals?.approvals || []).filter((approval) => approval.status === 'pending');
    const applied = current.dot_key && this.db.prepare(`SELECT applied.workflow_id FROM dot_plans draft
      JOIN dot_plan_applications applied ON applied.dot_id=draft.dot_id AND applied.request_id=draft.request_id
      WHERE draft.dot_id=?`).get(current.id);
    const appliedWorkflow = applied ? this.workflowView(this.workflowRow(applied.workflow_id)) : null;
    const incremental = after && history?.chatDelta === true;
    const incoming = (history?.events || []).filter(event => event.type === 'user.message' || event.type === 'message.delta');
    const events = incremental ? cached.events.concat(incoming) : incoming;
    const contentVersion = incremental && incoming.length === 0 ? cached.contentVersion :
      (incremental && history.chatCursor || crypto.createHash('sha256').update(JSON.stringify(events)).digest('hex'));
    const fingerprint = fingerprintOf(status, contentVersion, pending, appliedWorkflow);
    const nextCursor = encodeChatCursor(threadId, fingerprint);
    if (current.dot_key && this.chatCache.get(threadId) === cached) {
      this.chatCache.delete(threadId);
      if (history?.chatCursor && events.length <= 1000) {
        this.chatCache.set(threadId, {events, watermark: history.chatCursor, contentVersion, cursor: nextCursor});
        while (this.chatCache.size > CHAT_CACHE_MAX_THREADS) this.chatCache.delete(this.chatCache.keys().next().value);
      }
    }
    if (presented?.threadId === threadId && presented.fingerprint === fingerprint) {
      return {unchanged: true, cursor: nextCursor};
    }
    const messages = coalesceMessages(events, true);
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const plan = [...messages.slice(lastUser + 1)].reverse()
      .filter((message) => message.role === 'assistant')
      .map((message) => extractPlanJson(message.text))
      .find((value) => value && Array.isArray(value.steps)) || null;
    return {
      threadId, status, messages, approvals: pending,
      plan: plan && !appliedWorkflow ? (() => { try { return normalizeDefinition(plan); } catch { return null; } })() : null,
      ...(appliedWorkflow ? {appliedWorkflow} : {}),
      cursor: nextCursor,
    };
  }

  apply(value) {
    const current = this.workflowRow(value?.workflowId);
    if (!current) throw Error('工作流不存在');
    const parsed = value?.definition ? value.definition : extractPlanJson(value?.text);
    if (!parsed) throw Error('没有识别到有效的工作流 JSON');
    const definition = normalizeDefinition(parsed);
    const stamp = now();
    this.db.prepare('UPDATE workflows SET title=?,goal=?,definition=?,updated_at=? WHERE id=?')
      .run(text(definition.title || current.title, 120), definition.goal, JSON.stringify(definition), stamp, current.id);
    this.notifySource(current.id);
    return this.workflowView(this.workflowRow(current.id));
  }

  resetChat(workflowId) {
    const current = this.workflowRow(workflowId);
    if (!current) throw Error('工作流不存在');
    this.db.prepare("UPDATE workflows SET coordinator_thread_id='',updated_at=? WHERE id=?").run(now(), current.id);
    return this.workflowView(this.workflowRow(current.id));
  }

  async approveChat(value) {
    const current = this.workflowRow(value?.workflowId);
    if (!current?.coordinator_thread_id) throw Error('协调器对话尚未开始');
    const approvals = (await this.transport('/api/approvals?threadId=' + encodeURIComponent(current.coordinator_thread_id)))?.approvals || [];
    const approval = approvals.find((item) => item.id === value?.approvalId && item.status === 'pending');
    if (!approval) throw Error('审批已失效');
    const route = '/api/approvals/' + encodeURIComponent(approval.id);
    return value?.answers !== undefined
      ? this.transport(route + '/answer', {threadId: current.coordinator_thread_id, answers: value.answers})
      : this.transport(route + '/resolve', {threadId: current.coordinator_thread_id, decision: value?.decision});
  }

  listRuns(workflowId, limit = 20) {
    const rows = this.db.prepare('SELECT * FROM runs WHERE workflow_id=? ORDER BY created_at DESC LIMIT ?').all(workflowId, Math.max(1, Math.min(50, Number(limit) || 20)));
    return rows.map((row) => this.runView(row, false));
  }

  /**
   * Live runs in one project, with their step state.
   *
   * The activity page needs the current step of every live run, but calling
   * runDetail per row would also fetch approvals and peer traffic — the part
   * that must wait for a click. This reads the run ledger and its nodes only.
   */
  projectRuns(projectPath, limit = 40) {
    const path = String(projectPath || '').trim();
    if (!path) return [];
    const rows = this.db.prepare(`SELECT * FROM runs
      WHERE project_path=? AND status IN ('running','waiting_approval')
      ORDER BY updated_at DESC LIMIT ?`).all(path, Math.max(1, Math.min(100, Number(limit) || 40)));
    return rows.map((row) => this.runView(row, true, false));
  }

  /**
   * Live runs grouped by project for the project list.
   *
   * One bounded read of the run ledger, not one request per project: only rows
   * the scheduler still advances are considered, so completed, stopped, failed
   * and uncertain runs never surface as activity. `runId`/`workflowId`/`state`
   * always describe the same run; an approval wait wins over a running sibling
   * because it is the one that needs the user, while `activeCount` still counts
   * every live run in that project.
   */
  projectActivity(limit = 200) {
    const rows = this.db.prepare(`SELECT id,workflow_id,project_path,status FROM runs
      WHERE status IN ('running','waiting_approval') ORDER BY updated_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(500, Number(limit) || 200)));
    const waitingRunIds = new Set();
    if (rows.length) {
      const placeholders = rows.map(() => '?').join(',');
      for (const node of this.db.prepare(`SELECT DISTINCT run_id FROM run_nodes
        WHERE status='waiting_approval' AND run_id IN (${placeholders})`).all(...rows.map((row) => row.id))) {
        waitingRunIds.add(node.run_id);
      }
    }
    const byProject = new Map();
    for (const row of rows) {
      const projectPath = String(row.project_path || '');
      if (!projectPath.trim()) continue;
      const key = projectPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const state = row.status === 'waiting_approval' || waitingRunIds.has(row.id) ? 'waiting_approval' : 'running';
      const entry = byProject.get(key);
      if (!entry) {
        byProject.set(key, {projectPath, workflowId: row.workflow_id, runId: row.id, activeCount: 1, state});
        continue;
      }
      entry.activeCount++;
      if (state === 'waiting_approval' && entry.state !== 'waiting_approval') {
        entry.workflowId = row.workflow_id;
        entry.runId = row.id;
        entry.state = state;
      }
    }
    return {projects: [...byProject.values()]};
  }

  /**
   * Live runs with their node ledger for the gateway Huddle snapshot.
   *
   * One bounded read of the run ledger plus each live run's nodes — no
   * per-run approvals fetch (runDetail does that per active node) and no
   * messages/output text, so a snapshot refresh stays a single local query
   * the gateway can cache. Node `activity` is the in-memory host summary
   * the scheduler already maintains; everything else is stored state.
   */
  huddleRuns(limit = 40) {
    const rows = this.db.prepare(`SELECT * FROM runs
      WHERE status IN ('running','waiting_approval') ORDER BY updated_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(100, Number(limit) || 40)));
    return {runs: rows.map((row) => {
      const view = this.runView(row, true, false);
      const nodes = view.nodes || [];
      return {
        runId: row.id, workflowId: row.workflow_id,
        title: view.definition?.title || row.goal || row.workflow_id, goal: row.goal || '',
        projectPath: row.project_path, permission: row.permission,
        status: nodes.some((node) => node.status === 'waiting_approval') && row.status === 'running' ? 'waiting_approval' : row.status,
        createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at || null,
        nodes: nodes.map((node) => ({
          nodeId: node.nodeId, title: node.title, model: node.model, status: node.status,
          threadId: node.threadId, startedAt: node.startedAt || null, endedAt: node.endedAt || null,
          activity: node.activity || '', error: node.error || '',
        })),
      };
    })};
  }

  /**
   * Runs a coordinator can pick up again, with the step that blocks each one.
   *
   * Dot has to say which existing run stopped where and what the next step is,
   * so this reads the ledgers only: the declared parallel groups, the handoffs
   * downstream steps were actually given, and node statuses. No dispatch, no
   * receipt read, no approvals fetch, no step instruction or output text, so a
   * refresh cannot start work and cannot leak a step's content.
   */
  orchestration(limit = 12) {
    const capped = Math.max(1, Math.min(40, Number(limit) || 12));
    const rows = this.db.prepare(`SELECT * FROM runs
      WHERE status IN ('running','waiting_approval','uncertain','failed','stopped')
      ORDER BY updated_at DESC LIMIT ?`).all(capped);
    return {runs: rows.map((row) => this.orchestrationRow(row))};
  }

  orchestrationRow(row) {
    const nodes = this.db.prepare('SELECT node_id,ordinal,title,status FROM run_nodes WHERE run_id=? ORDER BY ordinal').all(row.id);
    const definition = json(row.definition, {steps: []});
    const done = nodes.filter((node) => node.status === 'completed').length;
    const blocked = (statuses) => nodes.find((node) => statuses.includes(node.status)) || null;
    const waiting = nodes.find((node) => node.status === 'waiting_approval') || null;
    const failed = blocked(['failed']);
    const uncertain = blocked(['uncertain']);
    const running = blocked(['running']);
    const pending = blocked(['pending']);
    // A stopped run keeps the first step its loop did not finish; its later
    // siblings were skipped, so the earliest non-completed step is the resume point.
    const unfinished = nodes.find((node) => !['completed', 'skipped'].includes(node.status))
      || nodes.find((node) => node.status === 'skipped') || null;
    const live = this.active.has(row.workflow_id) || this.loops.has(row.id);
    let blocker = null;
    if (row.status === 'running') {
      const node = waiting || running || pending;
      blocker = node ? {nodeId: node.node_id, ordinal: Number(node.ordinal), title: node.title,
        kind: waiting ? 'approval' : running ? 'running' : 'between_steps', status: node.status} : null;
    } else if (row.status === 'waiting_approval') {
      const node = waiting || pending;
      blocker = node ? {nodeId: node.node_id, ordinal: Number(node.ordinal), title: node.title, kind: 'approval', status: node.status}
        : {nodeId: '', ordinal: 0, title: '', kind: 'approval', status: 'waiting_approval'};
    } else if (row.status === 'failed') {
      const node = failed || pending || unfinished;
      blocker = node ? {nodeId: node.node_id, ordinal: Number(node.ordinal), title: node.title, kind: 'failed', status: node.status} : null;
    } else if (row.status === 'uncertain') {
      const node = uncertain || pending || unfinished;
      blocker = node ? {nodeId: node.node_id, ordinal: Number(node.ordinal), title: node.title, kind: 'uncertain', status: node.status} : null;
    } else if (row.status === 'stopped') {
      const node = unfinished || pending;
      blocker = node ? {nodeId: node.node_id, ordinal: Number(node.ordinal), title: node.title, kind: 'stopped', status: node.status} : null;
    }
    const next = pending || (blocker?.nodeId ? nodes.find((node) => node.node_id === blocker.nodeId) || null : null);
    // Only a run the scheduler is not advancing may be continued, and only from
    // the step that actually stopped it. An uncertain step keeps its persisted
    // request id, so continuing re-reads that request instead of sending again.
    const resumable = blocker && ['failed', 'uncertain', 'stopped'].includes(blocker.kind)
      && ['failed', 'stopped', 'skipped', 'uncertain'].includes(blocker.status);
    const continuation = resumable && !live
      ? {action: 'retry', runId: row.id, nodeId: blocker.nodeId, keepsRequestId: blocker.status === 'uncertain',
        reason: `从「${blocker.title}」继续`}
      : {action: 'none', runId: row.id, nodeId: '', keepsRequestId: false,
        reason: live ? '调度器仍在推进这条运行'
          : row.status === 'running' ? '状态仍是执行中，但当前调度器没有在推进它，需在工作流面板重新打开'
            : blocker?.kind === 'approval' ? '等待用户审批当前步骤'
              : nodes.length && done === nodes.length ? '所有步骤已完成，不需要接续'
                : '没有可接续的步骤'};
    // The next step is the one a continuation would actually run, so a run that
    // stopped at a failed/uncertain step does not point past it at a later
    // pending step that depends on it.
    const nextStep = continuation.action === 'retry'
      ? nodes.find((node) => node.node_id === continuation.nodeId) || next
      : next;
    const statuses = new Map(nodes.map((node) => [node.node_id, node.status]));
    const groups = [];
    for (const group of runBatches(row, nodes)) {
      const ids = group.map((node) => node.node_id);
      const marks = ids.map((nodeId) => statuses.get(nodeId));
      groups.push({
        nodes: ids,
        parallel: ids.length > 1,
        status: marks.every((status) => status === 'completed') ? 'completed'
          : marks.includes('waiting_approval') ? 'waiting_approval'
            : marks.includes('running') ? 'running'
              : marks.every((status) => ['failed', 'stopped', 'skipped', 'uncertain'].includes(status)) ? 'blocked' : 'pending',
        dependsOn: groups.at(-1)?.nodes || [],
      });
    }
    return {
      runId: row.id, workflowId: row.workflow_id,
      title: definition.title || row.goal || row.workflow_id,
      projectPath: row.project_path, projectless: !row.project_path,
      permission: row.permission, status: row.status, active: live,
      updatedAt: row.updated_at, progress: {done, total: nodes.length},
      groups,
      // Only delivered handoffs: an edge exists when a downstream step was really
      // given the upstream text, never from step order alone.
      handoffs: this.listHandoffs(row.id).map((entry) => ({from: entry.from, to: entry.to})),
      blocker, next: nextStep ? {nodeId: nextStep.node_id, ordinal: Number(nextStep.ordinal), title: nextStep.title, status: nextStep.status} : null,
      completedNodeIds: nodes.filter((node) => node.status === 'completed').map((node) => node.node_id),
      uncertainNodeIds: nodes.filter((node) => node.status === 'uncertain').map((node) => node.node_id),
      continuation,
    };
  }

  runView(row, withNodes = true, withMessages = withNodes) {
    if (!row) return null;
    const view = {
      id: row.id, workflowId: row.workflow_id, status: row.status, goal: row.goal || '',
      projectPath: row.project_path, projectless: !row.project_path, permission: row.permission, error: row.error || '',
      // owner is the scheduler that advances this run; coordinator is only the
      // planning-session binding captured at start, never the executor.
      owner: row.owner || 'console', coordinator: {model: row.coordinator_model || ''},
      definition: json(row.definition, {steps: []}), createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at || '',
    };
    if (withNodes) {
      const nodes = this.db.prepare('SELECT * FROM run_nodes WHERE run_id=? ORDER BY ordinal').all(row.id);
      const groups = runBatches(row, nodes);
      const phases = new Map((view.definition?.steps || []).map((step) => [step.id, step.parallelGroup]));
      view.nodes = nodes.map((node) => ({
        nodeId: node.node_id, ordinal: node.ordinal, title: node.title, instruction: node.instruction,
        acceptance: node.acceptance || '', model: node.model, effort: node.effort || '', status: node.status,
        requestId: node.request_id || '', threadId: node.thread_id || '', turnId:node.turn_id || '', output: node.output || '',
        error: node.error || '', startedAt: node.started_at || '', endedAt: node.ended_at || '',
        activity: this.nodeActivity.get(`${row.id}:${node.node_id}`) || '',
        ...(phases.get(node.node_id) ? {parallelGroup:phases.get(node.node_id)} : {}),
      }));
      const active = view.nodes.filter((node) => node.status === 'running' || node.status === 'waiting_approval');
      view.activeNodeId = active.find((node) => node.status === 'waiting_approval')?.nodeId || active[0]?.nodeId || '';
      if (groups.some((group) => group.length > 1)) {
        view.activeNodeIds = active.map((node) => node.nodeId);
        view.dependencies = groups.slice(1).flatMap((group, i) => groups[i].flatMap((prior) =>
          group.map((node) => ({from:prior.node_id,to:node.node_id}))));
      }
      view.progress = {done: view.nodes.filter((node) => node.status === 'completed').length, total: view.nodes.length};
      // Real prior-result handoffs only: each row is text a downstream node was
      // actually given, so the graph can draw a message edge without inventing
      // a conversation. Runs recorded before this table simply have none.
      if (withMessages) view.messages = this.listHandoffs(row.id);
    }
    return view;
  }

  async startRun(value) {
    const requestId = value?.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[\w-]{8,160}$/.test(requestId))) throw Error('工作流请求 ID 无效');
    // expectedProjectPath is an optional optimistic-concurrency check, not a
    // required project. An empty value explicitly means "the projectless
    // workflow"; a non-empty value never matches a projectless run.
    const expectedProject = value?.expectedProjectPath;
    if (expectedProject !== undefined && typeof expectedProject !== 'string') throw Error('工作流项目目录无效');
    const matchesProject = (projectPath) => expectedProject === undefined || projectKey(projectPath) === projectKey(expectedProject);
    const replay = () => {
      if (!requestId) return;
      const row = this.db.prepare('SELECT * FROM runs WHERE start_request_id=?').get(requestId);
      if (!row) return;
      if (row.workflow_id !== value.workflowId || !matchesProject(row.project_path) ||
          (value.permission !== undefined && value.permission !== row.permission)) throw Error('请求 ID 已用于其他工作流启动');
      return this.runView(row);
    };
    const previous = replay();
    if (previous) return previous;
    const current = this.workflowRow(value?.workflowId);
    if (!current) throw Error('工作流不存在');
    if (!matchesProject(current.project_path)) throw Error('项目与工作流不一致');
    if (current.dot_key) throw Error('请先把 Dot 的计划保存为工作流');
    const definition = normalizeDefinition(json(current.definition, null));
    if (!definition.steps.length) throw Error('请先生成或添加步骤');
    if (this.active.has(current.id)) throw Error('这个工作流已有运行中的任务');
    const catalog = await this.catalog(false);
    const models = new Map(catalog.models.map((model) => [model.id, model]));
    // A run snapshot has to agree with the catalog about transport. An ACP pick
    // is only valid while the gateway reports ACP available; there is no silent
    // fall back to the CLI, so the run fails with the real reason instead.
    if ([...models.keys()].some(isAgyAcpModel) && !catalog.agyAcp.available) {
      throw Error(`AGY ACP 当前不可用${catalog.agyAcp.reason ? '：' + catalog.agyAcp.reason : ''}`);
    }
    const permission = value?.permission === 'full' || (value?.permission === undefined && current.permission === 'full') ? 'full' : 'auto';
    const resolved = definition.steps.map((step, index) => {
      const model = step.model || current.executor_model;
      const entry = models.get(model);
      if (!entry) throw Error(`步骤 ${index + 1} 的模型不在当前目录：${model}`);
      if (FULL_ONLY_AGENTS.has(entry.harness) && permission !== 'full') throw Error(`${entry.label} 需要完全访问权限`);
      // The effort is whatever the harness's own catalog declares; ACP models
      // keep their vendor level strings and are not remapped to CLI tiers.
      const effort = step.effort || (model === current.executor_model ? current.executor_effort : '') || entry.defaultEffort || '';
      return {...step, model, effort};
    });
    // Re-check after awaiting catalog: concurrent startRun calls for the same
    // workflow can pass the pre-await fast-reject while catalog() is in flight.
    const repeated = replay();
    if (repeated) return repeated;
    if (this.active.has(current.id)) throw Error('这个工作流已有运行中的任务');
    if (expectedProject !== undefined && !matchesProject(this.workflowRow(current.id)?.project_path)) throw Error('项目与工作流不一致');
    const stamp = now();
    const runId = id('run');
    // The coordinator model is a planning-session binding, recorded here as a
    // snapshot. The run itself is owned by this scheduler (owner='console'): a
    // step that needs the coordinator is an explicit later decision, not an
    // implicit wake-up of the planning session.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,owner,coordinator_model,created_at,updated_at,finished_at,start_request_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`).run(runId, current.id, 'running', JSON.stringify(definition), definition.goal || current.goal || '', current.project_path, permission, '', 'console', current.coordinator_model, stamp, stamp, requestId ?? null);
      const insert = this.db.prepare('INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status) VALUES(?,?,?,?,?,?,?,?,?)');
      resolved.forEach((step, index) => insert.run(runId, step.id, index + 1, step.title, step.instruction, step.acceptance || '', step.model, step.effort, 'pending'));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      const repeated = replay();
      if (repeated) return repeated;
      throw error;
    }
    this.active.add(current.id);
    this.track(runId, this.runLoop(runId, 1), current.id);
    this.notifySource(current.id);
    return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId));
  }

  async runDetail(runId) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row) throw Error('运行不存在');
    const view = this.runView(row);
    view.approvals = (await Promise.all(this.activeNodes(runId).filter((node) => node.thread_id).map(async (node) => {
      const result = await this.transport('/api/approvals?threadId=' + encodeURIComponent(node.thread_id)).catch(() => null);
      return (result?.approvals || []).filter((approval) => approval.status === 'pending');
    }))).flat();
    // Real peer traffic between this run's own bound steps. The gateway owns the
    // run scope and the delivery credentials; this side only maps what it returns
    // onto node ids it actually has, so a run without bound steps (or an older
    // gateway without the route) contributes nothing and handoffs stay as they are.
    const peers = await this.runPeerMessages(runId, new Set(view.nodes.map((node) => node.nodeId)));
    if (peers.length) {
      view.messages = [...view.messages, ...peers].sort((left, right) =>
        String(left.createdAt).localeCompare(String(right.createdAt)) || String(left.id).localeCompare(String(right.id)));
    }
    return view;
  }

  /**
   * Peer messages the gateway recorded for this run. Only rows the gateway
   * has made visible are returned by it (a mailbox row is visible from the
   * moment it lands inboxed; it stays returned while read/unreplied), and
   * every row must name two nodes of THIS run — an unknown node id is dropped
   * instead of drawing an edge to nowhere. `kind`/`state` are passed through
   * only when supplied; the gateway decides which asks are still pending.
   */
  async runPeerMessages(runId, knownNodes) {
    let payload;
    try {
      payload = await this.transport('/api/workflow-runs/' + encodeURIComponent(runId) + '/peer-messages');
    } catch { return []; }
    const rows = Array.isArray(payload?.messages) ? payload.messages : [];
    const messages = [];
    for (const row of rows) {
      const from = String(row?.from || ''), to = String(row?.to || '');
      if (!knownNodes.has(from) || !knownNodes.has(to) || from === to) continue;
      const text = typeof row.text === 'string' ? row.text : '';
      if (!text.trim() || typeof row.id !== 'string' || !row.id) continue;
      const kind = ['ask', 'tell', 'reply'].includes(row.kind) ? row.kind : '';
      const state = ['queued', 'sending', 'inboxed', 'read', 'delivered', 'failed', 'replied', 'processed', 'expired'].includes(row.state) ? row.state : '';
      messages.push({
        id: row.id, from, to, text, createdAt: String(row.createdAt || ''),
        ...(typeof row.replyTo === 'string' && row.replyTo ? {replyTo: row.replyTo} : {}),
        ...(kind ? {kind} : {}),
        ...(state ? {state} : {}),
      });
      if (messages.length >= 64) break;
    }
    return messages;
  }

  /**
   * Close this step's peer address on its own, for a step that is superseded while
   * its run is still alive. The normal path is closing the whole run below.
   */
  releaseNodeAddress(runId, nodeId) {
    void this.transport('/api/workflow-runs/' + encodeURIComponent(runId) + '/nodes/' + encodeURIComponent(nodeId) + '/release', {})
      .catch(() => {});
  }

  failRun(runId, error) {
    if (this.closed) return;
    const message = error instanceof Error ? error.message : String(error);
    this.db.prepare("UPDATE runs SET status='failed',error=?,retry_id='',updated_at=?,finished_at=? WHERE id=? AND status IN ('running','waiting_approval')").run(message, now(), now(), runId);
    // uncertain is not "not started either": keep it and its request id so a
    // retry can resolve that same request instead of issuing a second one.
    this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status IN ('pending','running','waiting_approval')").run(now(), runId);
    // The run is over, so its steps stop being peer addresses.
    return this.releaseRunAddresses(runId);
  }

  async runLoop(runId, startOrdinal = 1) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row) return;
    const nodes = this.db.prepare('SELECT * FROM run_nodes WHERE run_id=? AND ordinal>=? ORDER BY ordinal').all(runId, startOrdinal);
    for (const group of runBatches(row, nodes)) {
      if (this.closed || this.stopping.has(runId) || !this.runStillActive(runId)) return;
      const pending = group.filter((node) => node.status !== 'completed');
      const results = await Promise.allSettled(pending.map((node) => {
        if (node.status === 'uncertain') {
          return node.thread_id ? this.pollNode(row, node, node.request_id, node.thread_id) : 'uncertain';
        }
        return this.executeNode(row, node);
      }));
      if (this.closed || this.stopping.has(runId) || !this.runStillActive(runId)) return;
      const outcomes = results.map((outcome, index) => {
        if (outcome.status === 'fulfilled') return outcome.value;
        const message = String(outcome.reason?.message || outcome.reason);
        this.finishNode(row, pending[index], 'failed', '', message);
        return message;
      });
      const failure = outcomes.includes('uncertain') ? 'uncertain' : outcomes.find((result) => result !== 'completed');
      if (failure) {
        await this.settleRun(runId, failure);
        return;
      }
    }
    await this.completeRun(runId);
  }

  async executeNode(run, node) {
    // Reusing the persisted request id is what makes a lost response recoverable:
    // the gateway's receipt ledger answers for an id it has already accepted, so
    // re-submitting the same id replays the receipt instead of starting a second
    // turn. A brand-new id here would duplicate the work.
    const requestId = node.request_id || `wf-${run.id.slice(-8)}-${node.ordinal}-${Date.now().toString(36)}`;
    this.db.prepare("UPDATE run_nodes SET status='running',request_id=?,started_at=? WHERE run_id=? AND node_id=?").run(requestId, node.started_at || now(), run.id, node.node_id);
    let receipt;
    try {
      receipt = await this.readReceipt(requestId);
    } catch (error) {
      // The receipt could not be read, so whether the gateway has this request is
      // unknown. Keep the node and its id exactly as they are for a later check;
      // submitting now would risk a second execution of the same step.
      this.finishNode(run, node, 'uncertain', '', '提交记录暂时无法读取，已保留原请求；确认后再继续');
      return 'uncertain';
    }
    if (receipt?.threadId) this.db.prepare('UPDATE run_nodes SET thread_id=? WHERE run_id=? AND node_id=?').run(receipt.threadId, run.id, node.node_id);
    if (receipt?.threadId) this.markHandoffsDelivered(run.id, requestId, now());
    if (receipt?.state === 'accepted' || receipt?.state === 'starting' || receipt?.state === 'uncertain') {
      // The gateway already has this request. Keep polling its thread; never
      // submit again, even when the state is `uncertain` (the message may have
      // started, and a second id would duplicate the step).
      return this.pollNode(run, node, requestId, receipt.threadId || '');
    }
    if (receipt?.state === 'failed') {
      // A definitively-not-started failure is the only case that may be
      // re-submitted, and it issues a new id: the old one is burned.
      const fresh = `wf-${run.id.slice(-8)}-${node.ordinal}-${Date.now().toString(36)}`;
      this.db.prepare('UPDATE run_nodes SET request_id=? WHERE run_id=? AND node_id=?').run(fresh, run.id, node.node_id);
      return this.submitNode(run, node, fresh);
    }
    return this.submitNode(run, node, requestId);
  }

  async readReceipt(requestId) {
    try {
      const value = await this.transport('/api/assistant-tasks/' + encodeURIComponent(requestId));
      return value?.request || null;
    } catch (error) {
      // Only a known-absent request may fall through to a first submission. Any
      // other read failure leaves the question open, and the caller keeps the
      // persisted id instead of deciding the work never started.
      if (error?.status === 404) return null;
      throw error;
    }
  }

  async submitNode(run, node, requestId) {
    // The prior step results are the only thing carried into this node's own
    // prompt. Keep the exact truncated text that goes into it, keyed by the
    // request id that carries it, so the run view can show the real handoff
    // instead of guessing an edge from step order.
    const steps = json(run.definition, {}).steps;
    const group = steps?.[node.ordinal - 1]?.parallelGroup;
    const priorLimit = steps?.some((step) => step.parallelGroup) ? 3 : 2;
    const groupStart = group ? steps.findIndex((step) => step.parallelGroup === group) + 1 : node.ordinal;
    const prior = this.db.prepare("SELECT node_id,title,output FROM run_nodes WHERE run_id=? AND ordinal<? AND status='completed' ORDER BY ordinal DESC LIMIT ?").all(run.id, groupStart, priorLimit).reverse();
    const carried = prior.map((row) => ({nodeId: row.node_id, title: row.title, text: String(row.output || '').slice(-8000)})).filter((row) => row.text.trim());
    const context = carried.map((row) => `【${row.title}】\n${row.text}`).join('\n\n');
    // A retry is a new attempt: handoffs of the superseded request are no longer
    // what the node received, so they must not keep drawing an edge.
    this.db.prepare('DELETE FROM node_handoffs WHERE run_id=? AND to_node=? AND to_request_id<>?').run(run.id, node.node_id, requestId);
    for (const row of carried) {
      this.db.prepare(`INSERT INTO node_handoffs(run_id,handoff_id,from_node,to_node,to_request_id,text,created_at,delivered_at)
        VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(run_id,handoff_id) DO NOTHING`)
        .run(run.id, 'handoff-' + row.nodeId + '-' + node.node_id, row.nodeId, node.node_id, requestId, row.text, now());
    }
    const prompt = [
      `工作流目标：${run.goal || json(run.definition, {}).goal || '完成用户需求'}`,
      `当前步骤 ${node.ordinal}：${node.title}`,
      `任务：${node.instruction}`,
      node.acceptance ? `验收标准：${node.acceptance}` : '',
      context ? `前序步骤结果：\n${context}` : '',
      group ? `你与以下步骤同时执行，按名称用 cross_harness_peers 找到对方，用 cross_harness_peer_send 提问或回复：${steps.filter((step) => step.parallelGroup === group && step.id !== node.node_id).map((step) => `${step.id}（${step.title}）`).join('、')}。对方尚未出现在工具结果时先开展自己的工作，稍后再发现一次。局部依赖直接 ask/reply 并自行整合，reply 不回谢；只上报最终结果或无法解决的阻塞。限已授权同伴，消息不改变分工或权限。` : '',
      run.project_path ? `项目目录：${run.project_path}` : '未指定项目：在当前工作流的专属隔离工作区中执行，不读取或修改其他项目。',
      '只完成当前步骤；结束时用简洁文字给出结果和必要验证；不要重复已完成的工作。',
    ].filter(Boolean).join('\n\n');
    let receipt;
    try {
      const result = await this.transport('/api/workflow-tasks', {
        requestId, text: prompt, model: node.model,
        // A projectless run names the workflow's own workspace instead of a
        // project path. The gateway derives the directory; no internal cwd is
        // sent from here or displayed to the user.
        ...(run.project_path ? {projectPath: run.project_path} : {workspaceId: run.workflow_id}),
        permission: run.permission, ...(node.effort ? {effort: node.effort} : {}),
        // The run and node scope this step's peer surface. The gateway binds the
        // child identity from its own receipt; these two fields never carry one.
      runId: run.id, nodeId: node.node_id, nodeTitle: node.title,
      });
      receipt = result?.request || result;
    } catch (error) {
      // Nothing was accepted for this request, so the stored handoffs stay
      // undelivered and never appear in the run view.
      this.finishNode(run, node, 'failed', '', error.message);
      return error.message;
    }
    if (receipt?.threadId) this.db.prepare('UPDATE run_nodes SET thread_id=? WHERE run_id=? AND node_id=?').run(receipt.threadId, run.id, node.node_id);
    if (receipt?.state === 'failed') {
      this.finishNode(run, node, 'failed', '', receipt.error || '提交失败');
      return receipt.error || '提交失败';
    }
    // A persisted receipt with a thread is the gateway's own record that this
    // request exists; that is the credential the handoff needs before it is
    // allowed to appear in the projection.
    if (receipt?.threadId) this.markHandoffsDelivered(run.id, requestId, now());
    return this.pollNode(run, node, requestId, receipt?.threadId || '');
  }

  markHandoffsDelivered(runId, requestId, stamp) {
    this.db.prepare('UPDATE node_handoffs SET delivered_at=COALESCE(delivered_at,?) WHERE run_id=? AND to_request_id=?')
      .run(stamp, runId, requestId);
  }

  /**
   * Handoff messages for the run graph. Only delivered rows are projected: an
   * edge exists when the step that was given this text actually started (its
   * turn was observed) or the gateway persisted a receipt carrying it.
   */
  listHandoffs(runId, limit = 64) {
    return this.db.prepare(`SELECT handoff_id,from_node,to_node,text,created_at FROM node_handoffs
      WHERE run_id=? AND delivered_at IS NOT NULL ORDER BY created_at, handoff_id LIMIT ?`)
      .all(runId, Math.max(1, Math.min(200, Number(limit) || 64)))
      .map((row) => ({id: row.handoff_id, from: row.from_node, to: row.to_node, text: row.text, createdAt: row.created_at}));
  }

  async pollNode(run, node, requestId, seedThreadId) {
    if (seedThreadId && seedThreadId !== node.thread_id) {
      this.db.prepare('UPDATE run_nodes SET thread_id=? WHERE run_id=? AND node_id=?').run(seedThreadId, run.id, node.node_id);
    }
    let deadline = Date.now() + NODE_IDLE_TIMEOUT_MS;
    let lastActivity = 0;
    let knownTurnId = node.turn_id;
    let lastError = '';
    while (Date.now() < deadline) {
      if (this.closed) return 'stopped';
      if (this.stopping.has(run.id) || !this.runStillActive(run.id)) {
        await this.interruptNode(run, node);
        this.finishNode(run, node, 'stopped', '', '已停止');
        return 'stopped';
      }
      const threadId = this.db.prepare('SELECT thread_id FROM run_nodes WHERE run_id=? AND node_id=?').get(run.id, node.node_id)?.thread_id;
      if (!threadId) {
        // A receipt can be accepted before it exposes a thread id (a restart can
        // hit that window). Reading the same request id again is free and keeps
        // the node attached instead of spinning on an empty session forever.
        const receipt = await this.readReceipt(requestId).catch(() => null);
        if (receipt?.threadId) {
          this.db.prepare('UPDATE run_nodes SET thread_id=? WHERE run_id=? AND node_id=?').run(receipt.threadId, run.id, node.node_id);
        } else if (receipt?.state === 'failed') {
          this.finishNode(run, node, 'failed', '', receipt.error || '提交失败');
          return receipt.error || '提交失败';
        }
        await new Promise((resolve) => setTimeout(resolve, 800));
        continue;
      }
      try {
        const [history, approvalResult] = await Promise.all([
          this.transport('/api/threads/' + encodeURIComponent(threadId) + '/events?count=1000'),
          this.transport('/api/approvals?threadId=' + encodeURIComponent(threadId)),
        ]);
        const approvals = (approvalResult?.approvals || []).filter((approval) => approval.status === 'pending');
        if (approvals.length) {
          this.db.prepare("UPDATE run_nodes SET status='waiting_approval' WHERE run_id=? AND node_id=?").run(run.id, node.node_id);
          await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
          continue;
        }
        this.db.prepare("UPDATE run_nodes SET status='running' WHERE run_id=? AND node_id=? AND status='waiting_approval'").run(run.id, node.node_id);
        const result = turnResult(history?.events || [], {requestId, after:node.started_at || undefined, knownTurnId});
        if (!knownTurnId && result.attribution === 'request' && result.turnId) {
          knownTurnId = result.turnId;
          this.db.prepare('UPDATE run_nodes SET turn_id=? WHERE run_id=? AND node_id=?').run(knownTurnId,run.id,node.node_id);
        }
        if (result.state === 'running' && result.turnId) {
          const activityKey = `${run.id}:${node.node_id}`;
          const ended = new Set();
          let newest = lastActivity;
          let activity = '';
          for (const event of (history?.events || []).slice(-120).reverse()) {
            if (event.turnId !== result.turnId) continue;
            if (event.createdAt && ['tool.started','tool.completed','message.delta','reasoning.summary','file.changed'].includes(event.type)) {
              const stamp = Date.parse(event.createdAt);
              if (Number.isFinite(stamp)) newest = Math.max(stamp, newest);
            }
            if (event.type === 'tool.completed') ended.add(event.itemId);
            if (activity || event.type !== 'tool.started' || ended.has(event.itemId)) continue;
            const tool = String(event.toolName || event.title || '').toLowerCase();
            if (tool.includes('peer')) activity = '正在和其他 Agent 沟通';
            else if (/write|edit|patch|写入|编辑/.test(tool)) activity = '正在修改文件';
            else if (/read|读取/.test(tool)) activity = '正在读取文件';
            else if (/search|grep|glob|搜索/.test(tool)) activity = '正在查找资料';
            else if (/shell|exec|terminal|bash|powershell|命令/.test(tool)) activity = '正在执行命令';
            else activity = '正在使用工具';
          }
          if (newest > lastActivity && newest > Date.now() - NODE_IDLE_TIMEOUT_MS) deadline = Date.now() + NODE_IDLE_TIMEOUT_MS;
          lastActivity = newest;
          if (activity) this.nodeActivity.set(activityKey, activity);
          else this.nodeActivity.delete(activityKey);
        }
        // A turn stamped with this exact request id is the gateway's own proof
        // that the text this node was given actually started. Only then does the
        // handoff become visible; a queued draft or an unwritten step stays out.
        if (result.attribution === 'request') this.markHandoffsDelivered(run.id, requestId, now());
        if (result.state === 'completed') {
          this.finishNode(run, node, 'completed', result.text, '');
          return 'completed';
        }
        if (result.state === 'failed' || result.state === 'interrupted') {
          this.finishNode(run, node, result.state === 'interrupted' ? 'stopped' : 'failed', result.text, result.error || result.state);
          return result.state === 'interrupted' ? 'stopped' : (result.error || '步骤失败');
        }
        if (!result.state || result.state === 'unknown') {
          const status = normalizeStatus(history?.status);
          if (status === 'completed' || status === 'idle') {
            const textValue = coalesceMessages(history?.events || [], false).filter((message) => message.role === 'assistant').pop()?.text || '';
            this.finishNode(run, node, 'completed', textValue, '');
            return 'completed';
          }
          if (status === 'failed' || status === 'error') {
            this.finishNode(run, node, 'failed', '', '会话执行失败');
            return '会话执行失败';
          }
        }
        if (result.error) lastError = result.error;
      } catch (error) {
        lastError = error.message;
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
    this.finishNode(run, node, 'uncertain', '', lastError || '长时间没有新进展，已保留原请求');
    return 'uncertain';
  }

  finishNode(run, node, status, output, error) {
    this.nodeActivity.delete(`${run.id}:${node.node_id}`);
    const stamp = now();
    this.db.prepare('UPDATE run_nodes SET status=?,output=?,error=?,ended_at=? WHERE run_id=? AND node_id=?')
      .run(status, output || '', error || '', stamp, run.id, node.node_id);
  }

  enqueueRunAddressOp(runId, task) {
    const previous = this.runAddressQueue.get(runId) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    const tracked = current.catch(() => {}).finally(() => {
      if (this.runAddressQueue.get(runId) === tracked) this.runAddressQueue.delete(runId);
    });
    this.runAddressQueue.set(runId, tracked);
    return current;
  }

  /**
   * Close the run's peer surface. Peer traffic belongs to a live run: every step
   * stays addressable while the run works, so a step that finished earlier can
   * still be answered while later steps run. The run's own end closes them all at
   * once, and the gateway settles whatever was still queued inside it. Nothing can
   * wake a step of a finished, failed or stopped run.
   */
  releaseRunAddresses(runId) {
    return this.enqueueRunAddressOp(runId, () =>
      this.transport('/api/workflow-runs/' + encodeURIComponent(runId) + '/close', {}).catch(() => {}),
    );
  }

  sleepCloseWait(runId, ms) {
    if (ms <= 0 || this.closed || this.stopping.has(runId)) return Promise.resolve();
    return new Promise((resolve) => {
      let waiters = this.closeWaiters.get(runId);
      if (!waiters) {
        waiters = new Set();
        this.closeWaiters.set(runId, waiters);
      }
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (!waiters.size) this.closeWaiters.delete(runId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      waiters.add(done);
    });
  }

  wakeCloseWait(runId) {
    const waiters = this.closeWaiters.get(runId);
    if (!waiters) return;
    for (const done of [...waiters]) done();
  }

  /**
   * Settle a completed run's peer surface only once pending exchanges finish,
   * polling sequentially per runId for up to 60s before falling back to an
   * unconditional close. Stops or console shutdown interrupt the wait at once.
   *
   * After a pending response, transient failures must not shorten the wait.
   * If no response ever arrives, try the unconditional close after one retry.
   */
  async releaseRunAddressesWhenIdle(runId) {
    const deadline = Date.now() + this.closeIdleTimeoutMs;
    let failures = 0, awaitingPeers = false;
    for (;;) {
      if (this.closed || this.stopping.has(runId) || !this.runStillActive(runId)) return false;
      const result = await this.enqueueRunAddressOp(runId, () =>
        this.transport('/api/workflow-runs/' + encodeURIComponent(runId) + '/close', {whenIdle: true}).catch(() => null),
      );
      if (this.closed || this.stopping.has(runId) || !this.runStillActive(runId)) return false;
      if (!result) {
        failures++;
        if (!awaitingPeers && failures >= 2) break;
      } else {
        failures = 0;
        const pending = result.pending === true
          || Number(result.pendingCount) > 0 || result.closed === false;
        if (!pending) return true;
        awaitingPeers = true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this.sleepCloseWait(runId, Math.min(this.pollIntervalMs, remaining));
    }
    if (this.closed || this.stopping.has(runId) || !this.runStillActive(runId)) return false;
    await this.releaseRunAddresses(runId);
    return !this.closed && !this.stopping.has(runId) && this.runStillActive(runId);
  }

  async completeRun(runId) {
    const settled = await this.releaseRunAddressesWhenIdle(runId);
    if (!settled || this.closed || this.stopping.has(runId) || !this.runStillActive(runId)) return;
    this.db.prepare("UPDATE runs SET status='completed',retry_id='',updated_at=?,finished_at=? WHERE id=? AND status='running'").run(now(), now(), runId);
    this.notifySource(this.db.prepare('SELECT workflow_id FROM runs WHERE id=?').get(runId)?.workflow_id);
  }

  reopenRunAddresses(runId, body) {
    return this.enqueueRunAddressOp(runId, () =>
      this.transport('/api/workflow-runs/' + encodeURIComponent(runId) + '/reopen', body),
    );
  }

  async interruptNode(run, node) {
    const row = this.db.prepare('SELECT thread_id,request_id FROM run_nodes WHERE run_id=? AND node_id=?').get(run.id, node.node_id);
    if (!row?.thread_id) return;
    try {
      await this.transport('/api/assistant-threads/' + encodeURIComponent(row.thread_id) + '/interrupt', {requestId: row.request_id || undefined});
    } catch {}
  }

  activeNodes(runId) {
    return this.db.prepare("SELECT * FROM run_nodes WHERE run_id=? AND status IN ('running','waiting_approval') ORDER BY ordinal").all(runId);
  }

  async stopRun(runId) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row) throw Error('运行不存在');
    this.stopping.add(runId);
    this.wakeCloseWait(runId);
    await Promise.all(this.activeNodes(runId).map((node) => this.interruptNode(row, node)));
    this.db.prepare("UPDATE runs SET status='stopped',retry_id='',updated_at=?,finished_at=? WHERE id=? AND status NOT IN ('completed','failed')").run(now(), now(), runId);
    this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status='pending'").run(now(), runId);
    // A stopped run closes every step's peer address: nothing may wake it later.
    await this.releaseRunAddresses(runId);
    this.notifySource(row.workflow_id);
    setTimeout(() => this.stopping.delete(runId), 3000).unref?.();
    return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId));
  }

  async retryNode(value) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(value?.runId);
    if (!row) throw Error('运行不存在');
    const node = this.db.prepare('SELECT * FROM run_nodes WHERE run_id=? AND node_id=?').get(row.id, value?.nodeId);
    if (!node) throw Error('步骤不存在');
    if (!['failed', 'stopped', 'skipped', 'uncertain'].includes(node.status)) throw Error('只能重试失败或未执行的步骤');
    if (this.active.has(row.workflow_id)) throw Error('这个工作流已有运行中的任务');
    // Claim the workflow synchronously before awaiting reopen so concurrent
    // retryNode / startRun calls cannot re-enter across the await boundary.
    this.stopping.delete(row.id);
    this.active.add(row.workflow_id);
    const allNodes = this.db.prepare('SELECT node_id,ordinal,status,thread_id FROM run_nodes WHERE run_id=? ORDER BY ordinal').all(row.id);
    const group = runBatches(row, allNodes).find((entries) => entries.some((entry) => entry.node_id === node.node_id));
    const startOrdinal = group[0].ordinal;
    const endOrdinal = group.at(-1).ordinal;
    const preserve = group.filter((entry) => entry.status === 'completed' || entry.status === 'uncertain');
    const reset = allNodes.filter((entry) => entry.ordinal >= startOrdinal && !preserve.includes(entry));
    try {
      // Normal uncertain runs were never closed on the gateway: keep their
      // requestId and re-read without starting a new generation.
      if (row.status !== 'uncertain') {
        const keepNodeIds = allNodes
          .filter((entry) => (entry.ordinal <= endOrdinal && entry.status === 'completed') || (preserve.includes(entry) && entry.thread_id))
          .map((entry) => entry.node_id);
        const resetNodeIds = reset.map((entry) => entry.node_id);
        const prefix = `${node.node_id}:`;
        const retryId = typeof row.retry_id === 'string' && row.retry_id.startsWith(prefix)
          ? row.retry_id
          : `${prefix}${id('retry')}`;
        if (row.retry_id !== retryId) {
          this.db.prepare('UPDATE runs SET retry_id=? WHERE id=?').run(retryId, row.id);
        }
        await this.reopenRunAddresses(row.id, {retryId, keepNodeIds, resetNodeIds});
        if (this.stopping.has(row.id)) {
          await this.releaseRunAddresses(row.id);
          this.db.prepare("UPDATE runs SET retry_id='' WHERE id=? AND retry_id=?").run(row.id, retryId);
          throw Error('工作流已停止，无法重试');
        }
      }
      // Later nodes are fresh attempts: their ids belong to an attempt that is
      // being replaced.
      const clear = this.db.prepare("UPDATE run_nodes SET status='pending',output='',error='',request_id='',thread_id='',turn_id=NULL,started_at='',ended_at='' WHERE run_id=? AND node_id=?");
      for (const entry of reset) clear.run(row.id, entry.node_id);
      // Uncertain submissions retain the original ID so executeNode can recover
      // the receipt. Completed siblings in the same phase keep their output.
      this.db.prepare("UPDATE run_nodes SET status='pending',output='',error='',started_at='',ended_at='' WHERE run_id=? AND ordinal BETWEEN ? AND ? AND status='uncertain'")
        .run(row.id, startOrdinal, endOrdinal);
      this.db.prepare("UPDATE runs SET status='running',error='',retry_id='',updated_at=?,finished_at='' WHERE id=?").run(now(), row.id);
    } catch (error) {
      this.active.delete(row.workflow_id);
      throw error;
    }
    this.track(row.id, this.runLoop(row.id, startOrdinal), row.workflow_id);
    this.notifySource(row.workflow_id);
    return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(row.id));
  }

  /**
   * Continue one existing run from the step that stopped it.
   *
   * The user's click owns this call; nothing here is scheduled. It reuses
   * retryNode, so completed steps keep their output, an uncertain step keeps its
   * persisted request id, the run's permission is not touched, and no peer
   * message is sent. `requestId` makes a repeated click replay the same
   * continuation instead of starting a second attempt.
   */
  async continueRun(value) {
    const requestId = text(value?.requestId, 160);
    if (!/^[\w-]{8,160}$/.test(requestId)) throw Error('请求 ID 无效');
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(text(value?.runId, 200));
    if (!row) throw Error('运行不存在');
    const requestedNode = text(value?.nodeId, 200);
    const replay = () => {
      const prior = this.db.prepare('SELECT run_id,node_id FROM run_continuations WHERE request_id=?').get(requestId);
      if (!prior) return null;
      if (prior.run_id !== row.id || (requestedNode && prior.node_id !== requestedNode)) throw Error('请求 ID 已用于其他接续');
      return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(prior.run_id));
    };
    const previous = replay();
    if (previous) return previous;
    if (this.active.has(row.workflow_id) || this.loops.has(row.id)) throw Error('这个工作流正在执行，请等待当前步骤结束');
    const plan = this.orchestrationRow(row);
    if (plan.continuation.action !== 'retry') throw Error(plan.continuation.reason || '这条运行不需要接续');
    // The only steps a continuation may resume are the blocking one and the next
    // pending one; anything else would skip work or re-run a finished step.
    const candidates = new Set([plan.continuation.nodeId, plan.blocker?.nodeId, plan.next?.nodeId].filter(Boolean));
    const nodeId = requestedNode || plan.continuation.nodeId;
    if (!candidates.has(nodeId)) throw Error('只能从当前阻塞步骤继续');
    const result = await this.retryNode({runId: row.id, nodeId});
    this.db.prepare('INSERT INTO run_continuations(request_id,run_id,node_id,created_at) VALUES(?,?,?,?) ON CONFLICT(request_id) DO NOTHING')
      .run(requestId, row.id, nodeId, now());
    return result;
  }

  async approve(value) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(value?.runId);
    if (!row) throw Error('运行不存在');
    const pending = await Promise.all(this.activeNodes(row.id).filter((node) => node.thread_id).map(async (node) => {
      const result = await this.transport('/api/approvals?threadId=' + encodeURIComponent(node.thread_id)).catch(() => null);
      return (result?.approvals || []).some((item) => item.id === value.approvalId && item.status === 'pending') ? node : null;
    }));
    const active = pending.find(Boolean);
    if (!active) throw Error('当前没有等待审批的步骤');
    const route = '/api/approvals/' + encodeURIComponent(value.approvalId);
    if (value.answers !== undefined) return this.transport(route + '/answer', {threadId: active.thread_id, answers: value.answers});
    if (!['accept', 'decline'].includes(value.decision)) throw Error('审批决定无效');
    return this.transport(route + '/resolve', {decision: value.decision});
  }

  async resume() {
    // A console restart loses the local polling loop but the gateway thread may
    // still be executing. Each unfinished node keeps its persisted request id:
    // read the receipt first. An accepted/starting/uncertain request is
    // reattached and polled; only a definitively failed one is re-submitted,
    // and it gets a fresh id so the old one is never replayed.
    const rows = this.db.prepare("SELECT * FROM runs WHERE status IN ('running','waiting_approval') ORDER BY created_at").all();
    for (const row of rows) {
      if (this.active.has(row.workflow_id)) continue;
      this.active.add(row.workflow_id);
      setTimeout(() => {
        void this.resumeRun(row.id).catch((error) => this.failRun(row.id, error)).finally(() => this.active.delete(row.workflow_id));
      }, 0).unref?.();
    }
    // A run left ``uncertain`` by an earlier receipt-read failure is not
    // auto-resumed: its request may already be running, so settling it needlessly
    // would again hide a step behind a status guess. The user retries it, and
    // retry re-reads the same id.
  }

  async resumeRun(runId) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row || !['running', 'waiting_approval'].includes(row.status)) return;
    if (row.status === 'waiting_approval') this.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
    await this.runLoop(runId);
  }

  runStillActive(runId) {
    return this.db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status === 'running';
  }

  async settleRun(runId, result) {
    const workflowId = this.db.prepare('SELECT workflow_id FROM runs WHERE id=?').get(runId)?.workflow_id;
    if (result === 'stopped') {
      this.db.prepare("UPDATE runs SET status='stopped',retry_id='',updated_at=?,finished_at=? WHERE id=?").run(now(), now(), runId);
      this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status='pending'").run(now(), runId);
      await this.releaseRunAddresses(runId);
      this.notifySource(workflowId);
      return;
    }
    if (result === 'uncertain') {
      // Whether the gateway has this step is unknown. Stop here without
      // closing the run or skipping remaining nodes so retry keeps requestId.
      const issue = this.db.prepare("SELECT error FROM run_nodes WHERE run_id=? AND status='uncertain' ORDER BY ordinal LIMIT 1").get(runId)?.error;
      this.db.prepare("UPDATE runs SET status='uncertain',error=?,updated_at=? WHERE id=?").run(issue || '提交记录暂时无法读取，已保留原请求；确认后再继续', now(), runId);
      this.notifySource(workflowId);
      return;
    }
    this.db.prepare("UPDATE runs SET status='failed',error=?,retry_id='',updated_at=?,finished_at=? WHERE id=? AND status NOT IN ('stopped','completed')").run(result || '步骤失败', now(), now(), runId);
    this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status='pending'").run(now(), runId);
    await this.releaseRunAddresses(runId);
    this.notifySource(workflowId);
  }
}
