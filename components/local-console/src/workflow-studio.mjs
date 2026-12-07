// Workflow Studio: a coordinator conversation plus an ordered list of
// executor steps. The console owns the definition/run ledger; execution is
// delegated to the gateway's local workflow-tasks route, so native AGY CLI
// models can be selected without pretending to be cross-harness subagents.
import {DatabaseSync} from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PLANNER_PREFIX = `[工作流协调器]
你负责和用户澄清需求，并把结果整理成可执行工作流。
- 规划期间不要修改文件、不要运行命令；只讨论和拆解任务。
- 先问清目标、范围、验收标准；信息足够后等用户点击“生成工作流”。
- 生成时只输出一个 JSON 对象，不要输出额外解释：
{"title":"...","goal":"...","steps":[{"title":"...","instruction":"...","acceptance":"..."}]}
- 3 到 8 步；每步是一个可以单独执行的任务，写清验收标准；不要写“等待用户确认”。`;

const GENERATE_DIRECTIVE = `请现在根据当前对话生成工作流。只输出一个 JSON 对象，不要 Markdown 代码块、不要解释。格式：
{"title":"...","goal":"...","steps":[{"title":"...","instruction":"...","acceptance":"..."}]}
3 到 8 步；每步写清可执行的指令和验收标准；不要写“等待用户确认”。`;

const AGENTS = new Set(['codex', 'claude', 'antigravity', 'grok', 'deepseek', 'hermes', 'opencode', 'zcode', 'pi', 'commandcode', 'acp']);
const PLAN_AGENTS = new Set(['codex', 'claude', 'antigravity', 'zcode']);
const FULL_ONLY_AGENTS = new Set(['pi', 'commandcode', 'acp']);
// Planning/execution is a small-model workflow, not the full provider catalog.
// Hermes/OpenCode alone contribute ~200 provider aliases; showing those in the
// step picker buries AGY and ECNU. Keep the harnesses this page is built around.
const WORKFLOW_HARNESSES = new Set(['codex', 'claude', 'antigravity', 'zcode', 'grok', 'pi']);
const TERMINAL_RUN = new Set(['completed', 'failed', 'stopped']);
const TERMINAL_NODE = new Set(['completed', 'failed', 'skipped']);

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
    steps.push({
      id: nodeId,
      title: text(raw.title || raw.name || `步骤 ${steps.length + 1}`, 120),
      instruction,
      acceptance: text(raw.acceptance || raw.done || '', 4000),
      model: text(raw.model || '', 400),
      effort: text(raw.effort || '', 40),
    });
  }
  if (!steps.length) throw Error('工作流没有可执行步骤');
  return {
    version: 1,
    title: text(value?.title || '', 120),
    goal: text(value?.goal || '', 4000),
    steps,
  };
}

function coalesceMessages(events, stripPlanner = true) {
  const messages = [];
  const byKey = new Map();
  let lastAssistant = null;
  const strip = (value) => {
    let result = String(value || '');
    if (!stripPlanner) return result;
    const marker = result.lastIndexOf('\n用户：');
    if (marker >= 0) result = result.slice(marker + 4);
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

function turnResult(events, {requestId, after} = {}) {
  let start = null;
  for (const event of events || []) {
    if (event.type !== 'turn.started') continue;
    if (requestId && event.requestId === requestId) { start = event; break; }
    if (!requestId && (!after || String(event.createdAt || '') >= after)) start = event;
  }
  if (!start) {
    // A terminal thread without an attributed turn is still useful: use the
    // last completed turn so a restart can settle a node instead of re-sending.
    for (let index = (events || []).length - 1; index >= 0; index--) {
      const event = events[index];
      if (event.type === 'turn.completed') { start = {turnId: event.turnId}; break; }
    }
  }
  if (!start) return {state: 'unknown', text: '', error: ''};
  let completion = null;
  for (const event of events || []) {
    if (event.type === 'turn.completed' && event.turnId && event.turnId === start.turnId) completion = event;
  }
  if (!completion) return {state: 'running', text: '', error: ''};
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
    const failure = [...(events || [])].reverse().find((event) => event.type === 'error');
    error = text(failure?.message || failure?.text || completion.text || '', 4000);
  }
  return {state, text: finalText.trim(), error};
}

export class WorkflowStudio {
  constructor({directory, transport}) {
    this.directory = directory;
    this.transport = transport;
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
        created_at TEXT NOT NULL,updated_at TEXT NOT NULL,finished_at TEXT);
      CREATE INDEX IF NOT EXISTS runs_workflow ON runs(workflow_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS run_nodes(
        run_id TEXT NOT NULL,node_id TEXT NOT NULL,ordinal INTEGER NOT NULL,title TEXT NOT NULL,
        instruction TEXT NOT NULL,acceptance TEXT,model TEXT NOT NULL,effort TEXT,status TEXT NOT NULL,
        request_id TEXT,thread_id TEXT,output TEXT,error TEXT,started_at TEXT,ended_at TEXT,
        PRIMARY KEY(run_id,node_id));
      CREATE INDEX IF NOT EXISTS run_nodes_run ON run_nodes(run_id,ordinal);
    `);
    this.active = new Set();
    this.stopping = new Set();
    setTimeout(() => this.resume().catch(() => {}), 1500).unref?.();
  }

  close() { this.db.close(); }

  workflowRow(id) {
    return this.db.prepare('SELECT * FROM workflows WHERE id=?').get(id);
  }
  workflowView(row) {
    if (!row) return null;
    return {
      id: row.id, title: row.title, projectPath: row.project_path, permission: row.permission,
      coordinator: {model: row.coordinator_model, effort: row.coordinator_effort || '', threadId: row.coordinator_thread_id || ''},
      executor: {model: row.executor_model, effort: row.executor_effort || ''},
      goal: row.goal || '', definition: json(row.definition, {version: 1, title: row.title, goal: row.goal || '', steps: []}),
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  listWorkflows() {
    return this.db.prepare('SELECT * FROM workflows ORDER BY updated_at DESC').all().map((row) => this.workflowView(row));
  }

  async catalog(refresh = false) {
    const [rawModels, rawProjects] = await Promise.all([
      this.transport('/api/subagents/models' + (refresh ? '?refresh=1' : '')),
      this.transport('/api/projects'),
    ]);
    const seen = new Set();
    const models = [];
    for (const model of rawModels?.models || []) {
      if (!model || model.available === false) continue;
      const value = String(model.model || '');
      if (!value || seen.has(value) || value.startsWith('antigravity::desktop/') || value.startsWith('antigravity::acp/')) continue;
      const harness = model.harness || agentOf(value);
      if (!WORKFLOW_HARNESSES.has(harness)) continue;
      seen.add(value);
      models.push({
        id: value,
        label: model.displayName || value,
        harness,
        provider: model.providerName || model.modelProvider || '',
        efforts: (model.supportedReasoningEfforts || []).map((entry) => entry.reasoningEffort).filter(Boolean),
        defaultEffort: model.defaultReasoningEffort || '',
      });
    }
    const projects = (rawProjects?.projects || []).map((project) => ({path: project.path, name: project.name || path.basename(project.path || '')}));
    const agy = models.find((model) => model.harness === 'antigravity' && /gemini/i.test(model.id)) || models.find((model) => model.harness === 'antigravity');
    const zcode = models.find((model) => model.harness === 'zcode' && /ecnu/i.test(model.id + ' ' + model.label)) || models.find((model) => model.harness === 'zcode');
    const coordinator = agy || zcode || models[0] || null;
    const executor = zcode || coordinator;
    return {models, projects, defaults: {coordinator, executor}};
  }

  async bootstrap(workflowId) {
    const catalog = await this.catalog(false);
    const workflows = this.listWorkflows();
    const workflow = workflowId ? this.workflowView(this.workflowRow(workflowId)) : workflows[0] || null;
    const runs = workflow ? this.listRuns(workflow.id, 12) : [];
    return {...catalog, workflows, workflow, runs};
  }

  async create(value) {
    const catalog = await this.catalog(false);
    const projectPath = text(value?.projectPath, 4096);
    if (!projectPath) throw Error('请选择项目目录');
    const coordinator = catalog.models.find((model) => model.id === value?.coordinatorModel) || catalog.defaults.coordinator;
    const executor = catalog.models.find((model) => model.id === value?.executorModel) || catalog.defaults.executor;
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
    this.db.prepare(`INSERT INTO workflows(id,title,project_path,permission,coordinator_model,coordinator_effort,coordinator_thread_id,executor_model,executor_effort,goal,definition,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(workflow.id, workflow.title, workflow.projectPath, workflow.permission, workflow.coordinator.model, workflow.coordinator.effort, '', workflow.executor.model, workflow.executor.effort, workflow.goal, JSON.stringify(definition), stamp, stamp);
    return this.workflowView(this.workflowRow(workflow.id));
  }

  save(value) {
    const current = this.workflowRow(value?.id);
    if (!current) throw Error('工作流不存在');
    const definition = value?.definition ? normalizeDefinition(value.definition) : json(current.definition, null);
    if (!definition) throw Error('工作流定义无效');
    const title = text(value?.title ?? definition.title ?? current.title, 120) || current.title;
    const projectPath = text(value?.projectPath ?? current.project_path, 4096) || current.project_path;
    const permission = value?.permission === 'full' ? 'full' : value?.permission === 'auto' ? 'auto' : current.permission;
    const coordinatorModel = text(value?.coordinatorModel ?? current.coordinator_model, 400) || current.coordinator_model;
    if (current.coordinator_thread_id && coordinatorModel !== current.coordinator_model) throw Error('协调器会话已开始，换模型请先“重新开始规划”');
    const coordinatorEffort = text(value?.coordinatorEffort ?? current.coordinator_effort, 40);
    const executorModel = text(value?.executorModel ?? current.executor_model, 400) || current.executor_model;
    const executorEffort = text(value?.executorEffort ?? current.executor_effort, 40);
    const goal = text(value?.goal || definition.goal || current.goal || '', 4000);
    const stamp = now();
    this.db.prepare(`UPDATE workflows SET title=?,project_path=?,permission=?,coordinator_model=?,coordinator_effort=?,executor_model=?,executor_effort=?,goal=?,definition=?,updated_at=? WHERE id=?`)
      .run(title, projectPath, permission, coordinatorModel, coordinatorEffort, executorModel, executorEffort, goal, JSON.stringify(definition), stamp, current.id);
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
    const current = this.workflowRow(value?.workflowId);
    if (!current) throw Error('工作流不存在');
    const requestId = text(value?.requestId, 160);
    if (!/^[\w-]{8,160}$/.test(requestId)) throw Error('请求 ID 无效');
    const input = text(value?.text, 20000);
    const generate = value?.generate === true;
    if (!input && !generate) throw Error('请输入消息');
    const model = current.coordinator_model;
    const agent = agentOf(model);
    const threadId = current.coordinator_thread_id || '';
    const mode = PLAN_AGENTS.has(agent) ? 'plan' : undefined;
    const prompt = threadId ? (generate ? GENERATE_DIRECTIVE : input) : `${PLANNER_PREFIX}\n\n项目目录：${current.project_path}\n默认执行模型：${current.executor_model}\n\n用户：${input || '请先了解我的需求并等待我生成工作流。'}`;
    const result = await this.transport('/api/workflow-tasks', {
      requestId, text: prompt, model, ...(threadId ? {threadId} : {projectPath: current.project_path}),
      permission: current.permission, ...(mode ? {mode} : {}), ...(current.coordinator_effort ? {effort: current.coordinator_effort} : {}),
    });
    const receipt = result?.request || result;
    const nextThread = receipt?.threadId || threadId;
    if (nextThread && nextThread !== threadId) {
      this.db.prepare('UPDATE workflows SET coordinator_thread_id=?,updated_at=? WHERE id=?').run(nextThread, now(), current.id);
    }
    return {requestId, threadId: nextThread, state: receipt?.state || 'starting'};
  }

  async chat(workflowId) {
    const current = this.workflowRow(workflowId);
    if (!current) throw Error('工作流不存在');
    const threadId = current.coordinator_thread_id || '';
    if (!threadId) return {threadId: '', status: 'idle', messages: [], approvals: [], plan: null};
    const [history, approvals] = await Promise.all([
      this.transport('/api/threads/' + encodeURIComponent(threadId) + '/events?count=500'),
      this.transport('/api/approvals?threadId=' + encodeURIComponent(threadId)),
    ]);
    const messages = coalesceMessages(history?.events || [], true);
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const plan = [...messages.slice(lastUser + 1)].reverse()
      .filter((message) => message.role === 'assistant')
      .map((message) => extractPlanJson(message.text))
      .find((value) => value && Array.isArray(value.steps)) || null;
    return {
      threadId, status: normalizeStatus(history?.status), messages,
      approvals: (approvals?.approvals || []).filter((approval) => approval.status === 'pending'),
      plan: plan ? (() => { try { return normalizeDefinition(plan); } catch { return null; } })() : null,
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

  runView(row, withNodes = true) {
    if (!row) return null;
    const view = {
      id: row.id, workflowId: row.workflow_id, status: row.status, goal: row.goal || '',
      projectPath: row.project_path, permission: row.permission, error: row.error || '',
      definition: json(row.definition, {steps: []}), createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at || '',
    };
    if (withNodes) {
      view.nodes = this.db.prepare('SELECT * FROM run_nodes WHERE run_id=? ORDER BY ordinal').all(row.id).map((node) => ({
        nodeId: node.node_id, ordinal: node.ordinal, title: node.title, instruction: node.instruction,
        acceptance: node.acceptance || '', model: node.model, effort: node.effort || '', status: node.status,
        requestId: node.request_id || '', threadId: node.thread_id || '', output: node.output || '',
        error: node.error || '', startedAt: node.started_at || '', endedAt: node.ended_at || '',
      }));
      const active = view.nodes.find((node) => node.status === 'running' || node.status === 'waiting_approval');
      view.activeNodeId = active?.nodeId || '';
      view.progress = {done: view.nodes.filter((node) => node.status === 'completed').length, total: view.nodes.length};
    }
    return view;
  }

  async startRun(value) {
    const current = this.workflowRow(value?.workflowId);
    if (!current) throw Error('工作流不存在');
    const definition = normalizeDefinition(json(current.definition, null));
    if (!definition.steps.length) throw Error('请先生成或添加步骤');
    if (this.active.has(current.id)) throw Error('这个工作流已有运行中的任务');
    const catalog = await this.catalog(false);
    const models = new Map(catalog.models.map((model) => [model.id, model]));
    const permission = value?.permission === 'full' || (value?.permission === undefined && current.permission === 'full') ? 'full' : 'auto';
    const resolved = definition.steps.map((step, index) => {
      const model = step.model || current.executor_model;
      const entry = models.get(model);
      if (!entry) throw Error(`步骤 ${index + 1} 的模型不在当前目录：${model}`);
      if (FULL_ONLY_AGENTS.has(entry.harness) && permission !== 'full') throw Error(`${entry.label} 需要完全访问权限`);
      const effort = step.effort || (model === current.executor_model ? current.executor_effort : '') || entry.defaultEffort || '';
      return {...step, model, effort};
    });
    const stamp = now();
    const runId = id('run');
    this.db.prepare(`INSERT INTO runs(id,workflow_id,status,definition,goal,project_path,permission,error,created_at,updated_at,finished_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`).run(runId, current.id, 'running', JSON.stringify(definition), definition.goal || current.goal || '', current.project_path, permission, '', stamp, stamp);
    const insert = this.db.prepare('INSERT INTO run_nodes(run_id,node_id,ordinal,title,instruction,acceptance,model,effort,status) VALUES(?,?,?,?,?,?,?,?,?)');
    resolved.forEach((step, index) => insert.run(runId, step.id, index + 1, step.title, step.instruction, step.acceptance || '', step.model, step.effort, 'pending'));
    this.active.add(current.id);
    void this.runLoop(runId, 1).catch((error) => this.failRun(runId, error)).finally(() => this.active.delete(current.id));
    return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId));
  }

  async runDetail(runId) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row) throw Error('运行不存在');
    const view = this.runView(row);
    const active = view.nodes.find((node) => node.nodeId === view.activeNodeId);
    if (active?.threadId && ['running', 'waiting_approval'].includes(active.status)) {
      try {
        const result = await this.transport('/api/approvals?threadId=' + encodeURIComponent(active.threadId));
        view.approvals = (result?.approvals || []).filter((approval) => approval.status === 'pending');
      } catch { view.approvals = []; }
    } else view.approvals = [];
    return view;
  }

  failRun(runId, error) {
    const message = error instanceof Error ? error.message : String(error);
    this.db.prepare("UPDATE runs SET status='failed',error=?,updated_at=?,finished_at=? WHERE id=? AND status IN ('running','waiting_approval')").run(message, now(), now(), runId);
    this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status IN ('pending','running','waiting_approval')").run(now(), runId);
  }

  async runLoop(runId, startOrdinal = 1) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row) return;
    const nodes = this.db.prepare('SELECT * FROM run_nodes WHERE run_id=? AND ordinal>=? ORDER BY ordinal').all(runId, startOrdinal);
    for (const node of nodes) {
      if (this.stopping.has(runId) || this.db.prepare('SELECT status FROM runs WHERE id=?').get(runId)?.status !== 'running') return;
      if (node.status === 'completed') continue;
      const result = await this.executeNode(row, node);
      if (result !== 'completed') {
        if (result === 'stopped') {
          this.db.prepare("UPDATE runs SET status='stopped',updated_at=?,finished_at=? WHERE id=?").run(now(), now(), runId);
          this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status='pending'").run(now(), runId);
        } else {
          this.db.prepare("UPDATE runs SET status='failed',error=?,updated_at=?,finished_at=? WHERE id=? AND status NOT IN ('stopped','completed')").run(result || '步骤失败', now(), now(), runId);
          this.db.prepare("UPDATE run_nodes SET status='skipped',ended_at=? WHERE run_id=? AND status='pending'").run(now(), runId);
        }
        return;
      }
    }
    this.db.prepare("UPDATE runs SET status='completed',updated_at=?,finished_at=? WHERE id=? AND status='running'").run(now(), now(), runId);
  }

  async executeNode(run, node) {
    const requestId = `wf-${run.id.slice(-8)}-${node.ordinal}-${Date.now().toString(36)}`;
    this.db.prepare("UPDATE run_nodes SET status='running',request_id=?,started_at=? WHERE run_id=? AND node_id=?").run(requestId, now(), run.id, node.node_id);
    const prior = this.db.prepare("SELECT title,output FROM run_nodes WHERE run_id=? AND ordinal<? AND status='completed' ORDER BY ordinal DESC LIMIT 2").all(run.id, node.ordinal).reverse();
    const context = prior.map((row) => `【${row.title}】\n${String(row.output || '').slice(-8000)}`).join('\n\n');
    const prompt = [
      `工作流目标：${run.goal || json(run.definition, {}).goal || '完成用户需求'}`,
      `当前步骤 ${node.ordinal}：${node.title}`,
      `任务：${node.instruction}`,
      node.acceptance ? `验收标准：${node.acceptance}` : '',
      context ? `前序步骤结果：\n${context}` : '',
      `项目目录：${run.project_path}`,
      '只完成当前步骤；结束时用简洁文字给出结果和必要验证；不要重复已完成的工作。',
    ].filter(Boolean).join('\n\n');
    let receipt;
    try {
      const result = await this.transport('/api/workflow-tasks', {
        requestId, projectPath: run.project_path, text: prompt, model: node.model,
        permission: run.permission, ...(node.effort ? {effort: node.effort} : {}),
      });
      receipt = result?.request || result;
    } catch (error) {
      this.finishNode(run, node, 'failed', '', error.message);
      return error.message;
    }
    if (receipt?.threadId) this.db.prepare('UPDATE run_nodes SET thread_id=? WHERE run_id=? AND node_id=?').run(receipt.threadId, run.id, node.node_id);
    if (receipt?.state === 'failed') {
      this.finishNode(run, node, 'failed', '', receipt.error || '提交失败');
      return receipt.error || '提交失败';
    }
    const deadline = Date.now() + 30 * 60_000;
    let lastError = '';
    while (Date.now() < deadline) {
      if (this.stopping.has(run.id)) {
        await this.interruptNode(run, node);
        this.finishNode(run, node, 'stopped', '', '已停止');
        return 'stopped';
      }
      const threadId = this.db.prepare('SELECT thread_id FROM run_nodes WHERE run_id=? AND node_id=?').get(run.id, node.node_id)?.thread_id;
      if (!threadId) {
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
          await new Promise((resolve) => setTimeout(resolve, 1200));
          continue;
        }
        this.db.prepare("UPDATE run_nodes SET status='running' WHERE run_id=? AND node_id=? AND status='waiting_approval'").run(run.id, node.node_id);
        const result = turnResult(history?.events || [], {requestId, after: node.started_at || undefined});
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
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    this.finishNode(run, node, 'failed', '', lastError || '执行超时');
    return lastError || '执行超时';
  }

  finishNode(run, node, status, output, error) {
    const stamp = now();
    this.db.prepare('UPDATE run_nodes SET status=?,output=?,error=?,ended_at=? WHERE run_id=? AND node_id=?')
      .run(status, output || '', error || '', stamp, run.id, node.node_id);
  }

  async interruptNode(run, node) {
    const row = this.db.prepare('SELECT thread_id,request_id FROM run_nodes WHERE run_id=? AND node_id=?').get(run.id, node.node_id);
    if (!row?.thread_id) return;
    try {
      await this.transport('/api/assistant-threads/' + encodeURIComponent(row.thread_id) + '/interrupt', {requestId: row.request_id || undefined});
    } catch {}
  }

  async stopRun(runId) {
    this.stopping.add(runId);
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
    if (!row) throw Error('运行不存在');
    const active = this.db.prepare("SELECT * FROM run_nodes WHERE run_id=? AND status IN ('running','waiting_approval') ORDER BY ordinal LIMIT 1").get(runId);
    if (active) await this.interruptNode(row, active);
    this.db.prepare("UPDATE runs SET status='stopped',updated_at=?,finished_at=? WHERE id=? AND status NOT IN ('completed','failed')").run(now(), now(), runId);
    setTimeout(() => this.stopping.delete(runId), 3000).unref?.();
    return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(runId));
  }

  async retryNode(value) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(value?.runId);
    if (!row) throw Error('运行不存在');
    const node = this.db.prepare('SELECT * FROM run_nodes WHERE run_id=? AND node_id=?').get(row.id, value?.nodeId);
    if (!node) throw Error('步骤不存在');
    if (!['failed', 'stopped', 'skipped'].includes(node.status)) throw Error('只能重试失败或未执行的步骤');
    if (this.active.has(row.workflow_id)) throw Error('这个工作流已有运行中的任务');
    this.db.prepare("UPDATE run_nodes SET status='pending',output='',error='',request_id='',thread_id='',started_at='',ended_at='' WHERE run_id=? AND ordinal>=?").run(row.id, node.ordinal);
    this.db.prepare("UPDATE runs SET status='running',error='',updated_at=?,finished_at='' WHERE id=?").run(now(), row.id);
    this.active.add(row.workflow_id);
    void this.runLoop(row.id, node.ordinal).catch((error) => this.failRun(row.id, error)).finally(() => this.active.delete(row.workflow_id));
    return this.runView(this.db.prepare('SELECT * FROM runs WHERE id=?').get(row.id));
  }

  async approve(value) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(value?.runId);
    if (!row) throw Error('运行不存在');
    const active = this.db.prepare("SELECT * FROM run_nodes WHERE run_id=? AND status IN ('running','waiting_approval') ORDER BY ordinal LIMIT 1").get(value?.runId);
    if (!active?.thread_id) throw Error('当前没有等待审批的步骤');
    const route = '/api/approvals/' + encodeURIComponent(value.approvalId);
    if (value.answers !== undefined) return this.transport(route + '/answer', {threadId: active.thread_id, answers: value.answers});
    if (!['accept', 'decline'].includes(value.decision)) throw Error('审批决定无效');
    return this.transport(route + '/resolve', {decision: value.decision});
  }

  async resume() {
    // A console restart loses the local polling loop but the gateway thread may
    // still be executing. Re-sending would duplicate the step, so settle these
    // runs as interrupted and let the user retry the first unfinished node.
    const rows = this.db.prepare("SELECT * FROM runs WHERE status IN ('running','waiting_approval') ORDER BY created_at").all();
    for (const row of rows) this.failRun(row.id, Error('控制台服务重启，本次运行已中断；请从失败步骤重试'));
  }
}
