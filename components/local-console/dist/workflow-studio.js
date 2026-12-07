// Workflow Studio frontend. Loaded as a standalone module so it survives the
// vendor console bundle: app.js only names the page and calls bind().
const HARNESS_NAMES = {
  codex: 'Codex', claude: 'Claude', antigravity: 'AGY', zcode: 'ZCode',
  grok: 'Grok', deepseek: 'DeepSeek', hermes: 'Hermes', opencode: 'OpenCode',
  pi: 'Pi', commandcode: 'Command Code', acp: 'ACP',
};
const STATUS_LABELS = {
  idle: '待命', starting: '启动中', accepted: '已提交', running: '执行中',
  completed: '已完成', failed: '失败', stopped: '已停止', skipped: '未执行',
  waiting_approval: '等待确认', interrupted: '已中断', error: '执行失败',
  uncertain: '待确认', submitted: '已提交', pending: '待执行', unknown: '状态未知',
};
const ACTIVE_RUN = new Set(['running', 'waiting_approval']);
const TERMINAL_RUN = new Set(['completed', 'failed', 'stopped']);
const SUGGESTIONS = [
  '先问我 3 个关键问题，再拆工作流',
  '按最小改动拆分步骤，每步写清验收标准',
  '先做只读排查，确认根因后再改代码',
];

let host = null;
let state = createState();
let generation = 0;
let timers = {chat: null, run: null};
let drag = null;
let chatStartedAt = 0;
let chatIdleTicks = 0;
let selectedStepId = '';

function createState() {
  return {
    models: [], projects: [], workflows: [], workflow: null, defaults: null,
    chat: null, runs: [], run: null, chatBusy: false,
  };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function api(action, body) {
  const management = Boolean(document.querySelector('meta[name="local-api-base"]'));
  const base = document.querySelector('meta[name="local-api-base"]')?.content || '/api/';
  const headers = {};
  if (management) {
    const token = (() => { try { return localStorage.getItem('cmc.token') || ''; } catch { return ''; } })();
    if (!token) throw Error('请先在聊天页连接电脑');
    headers.Authorization = 'Bearer ' + token;
  } else {
    const token = document.querySelector('meta[name="local-token"]')?.content || '';
    if (token) headers['x-local-token'] = token;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(base + 'workflow-studio/' + action, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  }).then(async (response) => {
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
      throw Error(message || `请求失败（${response.status}）`);
    }
    return data;
  });
}

function harnessName(value) {
  return HARNESS_NAMES[value] || value || 'Codex';
}

function modelInfo(id) {
  const found = state.models.find((model) => model.id === id);
  if (found) return found;
  const harness = String(id || '').includes('::') ? String(id).split('::')[0] : 'codex';
  return {id: id || '', label: id || harnessName(harness), harness, efforts: [], defaultEffort: ''};
}

function modelOptions(selected) {
  if (!state.models.length) return '<option value="">没有可用模型</option>';
  const groups = new Map();
  for (const model of state.models) {
    if (!groups.has(model.harness)) groups.set(model.harness, []);
    groups.get(model.harness).push(model);
  }
  // The catalog is partial while harnesses reconnect (common right after a
  // gateway restart). Without this placeholder the browser would select the
  // first Codex model and the next save would silently overwrite the workflow.
  const current = selected && !state.models.some((model) => model.id === selected)
    ? `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)}（当前配置，目录未加载）</option>`
    : '';
  const order = ['antigravity', 'zcode', 'codex', 'claude', 'grok', 'pi'];
  const sorted = [...groups].sort((left, right) => {
    const a = order.indexOf(left[0]), b = order.indexOf(right[0]);
    return (a < 0 ? 99 : a) - (b < 0 ? 99 : b);
  });
  return current + sorted.map(([harness, models]) => '<optgroup label="' + escapeHtml(harnessName(harness)) + '">'
    + models.map((model) => `<option value="${escapeHtml(model.id)}" ${model.id === selected ? 'selected' : ''}>${escapeHtml(model.label)} · ${escapeHtml(harnessName(harness))}</option>`).join('')
    + '</optgroup>').join('');
}

function effortOptions(modelId, selected) {
  const model = modelInfo(modelId);
  const efforts = model.efforts || [];
  if (!efforts.length) return '<option value="">默认</option>';
  return '<option value="">默认</option>' + efforts.map((effort) => `<option value="${escapeHtml(effort)}" ${effort === selected ? 'selected' : ''}>${escapeHtml(effort)}</option>`).join('');
}

function projectOptions(selected) {
  if (!state.projects.length) return '<option value="">没有已配置的项目目录</option>';
  return state.projects.map((project) => `<option value="${escapeHtml(project.path)}" ${project.path === selected ? 'selected' : ''}>${escapeHtml(project.path)}</option>`).join('');
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
}

function statusLabel(status) { return STATUS_LABELS[status] || status || '待确认'; }
function statusClass(status) {
  if (status === 'completed') return 'green';
  if (['failed', 'error', 'interrupted'].includes(status)) return 'red';
  if (['running', 'waiting_approval', 'starting'].includes(status)) return 'amber';
  return '';
}
function statusTag(status) { return `<span class="wf-tag ${statusClass(status)}">${escapeHtml(statusLabel(status))}</span>`; }

function extractPlan(value) {
  const text = String(value || '');
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim());
  const candidates = [...fenced].reverse();
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0, quoted = false, escaped = false;
    for (let index = start; index < text.length; index++) {
      const char = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') { quoted = true; continue; }
      if (char === '{') depth++;
      else if (char === '}' && --depth === 0) { candidates.push(text.slice(start, index + 1)); break; }
    }
  }
  const parsed = [];
  for (const candidate of candidates) {
    try { parsed.push(JSON.parse(candidate)); } catch {}
  }
  return parsed.find((value) => Array.isArray(value?.steps)) || null;
}

function planCard(plan) {
  const steps = plan.steps || [];
  return '<div class="wf-plan-card"><b>' + escapeHtml(plan.title || '工作流计划') + '</b><span>'
    + steps.length + ' 个步骤</span><ol>' + steps.map((step) => '<li>' + escapeHtml(step.title || step.name || '未命名步骤') + '</li>').join('') + '</ol></div>';
}

function assistantHtml(text) {
  const plan = extractPlan(text);
  if (plan) {
    const rest = String(text).replace(/```(?:json)?\s*[\s\S]*?```/gi, '').trim();
    const prefix = rest && rest !== String(text).trim() && !rest.startsWith('{') ? escapeHtml(rest) : '';
    return prefix + planCard(plan) + '<details class="wf-json"><summary>查看工作流 JSON</summary><pre>'
      + escapeHtml(JSON.stringify(plan, null, 2)) + '</pre></details>';
  }
  const parts = String(text || '').split(/```(?:json)?\s*([\s\S]*?)```/gi);
  return parts.map((part, index) => index % 2
    ? '<details class="wf-json"><summary>查看 JSON</summary><pre>' + escapeHtml(part) + '</pre></details>'
    : escapeHtml(part)).join('');
}

function approvalsHtml(approvals, scope) {
  if (!approvals?.length) return '';
  return '<div class="wf-approvals">' + approvals.map((approval) => {
    let detail = null;
    try { detail = JSON.parse(approval.detail || '{}'); } catch {}
    const questions = Array.isArray(detail?.questions) ? detail.questions : [];
    const body = questions.length
      ? '<form data-wf-answer-form="' + escapeHtml(approval.id) + '">' + questions.map((question) => '<label class="wf-field">' + escapeHtml(question.question || question.header || '请回答')
        + '<input data-question-id="' + escapeHtml(question.id) + '" required autocomplete="off"></label>').join('')
        + '<button type="submit">提交回答</button></form>'
      : '<div class="wf-approval-actions"><button class="primary" data-wf-' + scope + '-approve="' + escapeHtml(approval.id) + '">允许</button>'
        + '<button data-wf-' + scope + '-decline="' + escapeHtml(approval.id) + '">拒绝</button></div>';
    return '<div class="wf-approval"><b>' + escapeHtml(approval.title || '需要你的确认') + '</b>'
      + (approval.detail && !questions.length ? '<pre>' + escapeHtml(approval.detail) + '</pre>' : '')
      + body + '</div>';
  }).join('') + '</div>';
}

function skeleton() {
  return '<div class="wf-header"><div><h1>工作流</h1><p>上层模型对话澄清并生成计划，执行模型按步骤完成。</p></div></div>'
    + '<section class="panel wf-panel"><p class="wf-empty">正在读取工作流…</p></section>';
}

export function bind(container) {
  const target = container?.querySelector?.('[data-workflow-studio]');
  if (!target) return;
  if (host === target && target.dataset.wfBound === '1') return;
  stopTimers();
  host = target;
  host.dataset.wfBound = '1';
  state = createState();
  selectedStepId = '';
  const mine = ++generation;
  host.addEventListener('click', onClick);
  host.addEventListener('submit', onSubmit);
  host.addEventListener('change', onChange);
  host.addEventListener('input', onInput);
  host.addEventListener('dragstart', onDragStart);
  host.addEventListener('dragend', onDragEnd);
  host.addEventListener('dragover', onDragOver);
  host.addEventListener('dragleave', onDragLeave);
  host.addEventListener('drop', onDrop);
  void load('', mine);
}

window.workflowStudioBind = bind;

function stopTimers() {
  if (timers.chat) clearInterval(timers.chat);
  if (timers.run) clearInterval(timers.run);
  timers = {chat: null, run: null};
}

async function load(workflowId, mine = generation) {
  if (!host) return;
  stopTimers();
  state.chatBusy = false;
  state.chat = null;
  state.run = null;
  host.innerHTML = skeleton();
  try {
    const data = await api('bootstrap' + (workflowId ? '?workflowId=' + encodeURIComponent(workflowId) : ''));
    if (mine !== generation || !host) return;
    state.models = data.models || [];
    state.projects = data.projects || [];
    state.defaults = data.defaults || null;
    state.workflows = data.workflows || [];
    state.workflow = data.workflow || null;
    state.runs = data.runs || [];
    if (!state.workflow) { renderCreate(); return; }
    render();
    await Promise.all([refreshChat(), refreshRuns()]);
    if (mine !== generation || !host) return;
    const active = state.runs.find((run) => ACTIVE_RUN.has(run.status));
    if (active) await openRun(active.id);
  } catch (error) {
    if (mine !== generation || !host) return;
    renderError(error.message);
  }
}

function renderError(message) {
  host.innerHTML = '<div class="wf-header"><div><h1>工作流</h1><p>读取工作流失败。</p></div></div>'
    + '<section class="panel wf-panel"><p class="notice">' + escapeHtml(message) + '</p><button data-wf-reload>重试</button></section>';
}

function renderCreate() {
  const coordinator = state.defaults?.coordinator || modelInfo(state.models[0]?.id);
  const executor = state.defaults?.executor || state.models.find((model) => model.harness === 'zcode') || state.models[0] || coordinator;
  const complete = state.models.some((model) => model.harness === 'antigravity') && state.models.some((model) => model.harness === 'zcode');
  host.innerHTML = '<div class="wf-header"><div><h1>工作流</h1><p>上层模型负责澄清和规划，执行模型按步骤落地。先选一个项目目录。</p></div>'
    + (state.workflows.length ? '<div class="wf-picker"><select data-wf-picker>' + state.workflows.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`).join('') + '</select><button data-wf-cancel-create>取消</button></div>' : '')
    + '</div>'
    + '<section class="panel wf-create"><h2>新建工作流</h2>'
    + (state.projects.length ? '' : '<p class="notice">没有已配置的项目目录。先在“接入”或网关配置中添加项目目录。</p>')
    + (complete ? '' : '<p class="notice">模型目录正在重连，AGY 或 ECNU 可能暂时不在列表。可以点“重新读取模型”。</p>')
    + '<form data-wf-create-form class="wf-create-grid">'
    + '<label class="wf-field wf-wide">名称<input name="title" maxlength="120" value="新工作流" autocomplete="off"></label>'
    + '<label class="wf-field wf-wide">项目目录<select name="projectPath" required>' + projectOptions('') + '</select></label>'
    + '<label class="wf-field">协调器模型<select name="coordinatorModel" data-wf-model-for="wf-create-coordinator">' + modelOptions(coordinator.id) + '</select></label>'
    + '<label class="wf-field">协调器思考强度<select id="wf-create-coordinator" name="coordinatorEffort">' + effortOptions(coordinator.id, coordinator.defaultEffort) + '</select></label>'
    + '<label class="wf-field">默认执行模型<select name="executorModel" data-wf-model-for="wf-create-executor">' + modelOptions(executor.id) + '</select></label>'
    + '<label class="wf-field">执行思考强度<select id="wf-create-executor" name="executorEffort">' + effortOptions(executor.id, executor.defaultEffort) + '</select></label>'
    + '<label class="wf-field">权限<select name="permission"><option value="auto">自动审批</option><option value="full">完全访问（谨慎）</option></select></label>'
    + '<div class="wf-create-actions"><button class="primary" type="submit" ' + (state.projects.length ? '' : 'disabled') + '>创建工作流</button><button type="button" data-wf-refresh-catalog>重新读取模型</button><span class="wf-feedback" data-wf-create-feedback></span></div>'
    + '</form></section>';
}

function render() {
  const workflow = state.workflow;
  const coordinator = modelInfo(workflow.coordinator.model);
  const executor = modelInfo(workflow.executor.model);
  const threadId = workflow.coordinator.threadId;
  const hasUser = state.chat?.messages?.some((message) => message.role === 'user');
  const busy = state.chatBusy;
  host.innerHTML = '<div class="wf-header"><div><h1>' + escapeHtml(workflow.title || '工作流') + '</h1><p>'
    + (coordinator.harness === 'antigravity' ? 'AGY 负责只读规划；生成计划后交给执行模型逐步完成。' : '协调器负责澄清和规划；生成计划后交给执行模型逐步完成。')
    + '</p></div><div class="wf-picker"><select data-wf-picker aria-label="切换工作流">'
    + state.workflows.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === workflow.id ? 'selected' : ''}>${escapeHtml(item.title)}</option>`).join('')
    + '</select><button data-wf-new>新建</button><button class="wf-danger" data-wf-delete>删除</button></div></div>'
    + '<div class="wf-layout">'
    + '<section class="panel wf-panel"><div class="panel-head"><div><h3>协调器</h3><small>规划模式 · 不修改文件</small></div>'
    + '<div class="wf-actions"><span class="wf-tag">' + escapeHtml(harnessName(coordinator.harness)) + '</span><button data-wf-refresh-models>刷新模型</button><button data-wf-reset-chat ' + (threadId ? '' : 'hidden') + '>重新开始</button></div></div>'
    + '<div class="wf-model-row"><label>模型<select data-wf-coordinator-model ' + (threadId ? 'disabled' : '') + '>' + modelOptions(coordinator.id) + '</select></label>'
    + '<label>思考强度<select data-wf-coordinator-effort>' + effortOptions(coordinator.id, workflow.coordinator.effort) + '</select></label></div>'
    + '<div class="wf-thread" data-wf-thread></div>'
    + '<form class="wf-chat-form" data-wf-chat-form><textarea name="text" rows="3" placeholder="说清目标、范围和验收标准；协调器会先和你确认。" ' + (busy ? 'disabled' : '') + '></textarea>'
    + '<div class="wf-actions"><span class="wf-chat-hint">' + (threadId ? '已建立规划会话' : '发送后创建规划会话') + '</span><div class="wf-actions">'
    + '<button type="button" data-wf-generate ' + (busy || !hasUser ? 'disabled' : '') + '>生成工作流</button>'
    + '<button class="primary" type="submit" ' + (busy ? 'disabled' : '') + '>发送</button></div></div></form>'
    + '<p class="wf-feedback" data-wf-chat-feedback></p></section>'
    + '<section class="panel wf-panel"><div class="panel-head"><div><h3>执行步骤</h3><small data-wf-plan-summary>'
    + escapeHtml(executor.label) + ' · ' + escapeHtml(harnessName(executor.harness)) + '</small></div>'
    + '<div class="wf-actions"><button data-wf-apply ' + (state.chat?.plan ? '' : 'hidden') + '>应用计划</button><button data-wf-save>保存</button></div></div>'
    + '<div class="wf-model-row"><label>默认执行模型<select data-wf-executor-model>' + modelOptions(executor.id) + '</select></label>'
    + '<label>执行思考强度<select data-wf-executor-effort>' + effortOptions(executor.id, workflow.executor.effort) + '</select></label>'
    + '<label>权限<select data-wf-permission><option value="auto" ' + (workflow.permission !== 'full' ? 'selected' : '') + '>自动审批</option><option value="full" ' + (workflow.permission === 'full' ? 'selected' : '') + '>完全访问（谨慎）</option></select></label></div>'
    + '<div class="wf-steps" data-wf-steps></div>'
    + '<div class="wf-actions wf-step-add"><button data-wf-add-step>添加步骤</button></div>'
    + '<div class="wf-tray" data-wf-tray><span class="wf-tray-label">拖动模型到步骤，或先选步骤再点模型</span>'
    + state.models.map((model) => '<span class="wf-chip" draggable="true" data-wf-chip="' + escapeHtml(model.id) + '" title="拖到步骤：' + escapeHtml(model.label) + '"><span>' + escapeHtml(model.label) + '</span><small>' + escapeHtml(harnessName(model.harness)) + '</small></span>').join('')
    + '</div><div class="wf-run-bar"><label class="wf-field">本次权限<select data-wf-run-permission><option value="auto" ' + (workflow.permission !== 'full' ? 'selected' : '') + '>自动审批</option><option value="full" ' + (workflow.permission === 'full' ? 'selected' : '') + '>完全访问</option></select></label>'
    + '<button class="primary" data-wf-run>开始执行</button><button data-wf-stop ' + (ACTIVE_RUN.has(state.run?.status) ? '' : 'hidden') + '>停止</button>'
    + '<span class="wf-run-note" data-wf-run-status>' + (state.run ? escapeHtml(statusLabel(state.run.status)) : '尚未运行') + '</span></div>'
    + '<p class="wf-feedback" data-wf-feedback></p></section></div>'
    + '<section class="panel wf-runs-panel"><div class="panel-head"><div><h3>运行记录</h3><small>每一步都有独立会话，可查看结果或重试。</small></div><button data-wf-runs-refresh>刷新</button></div>'
    + '<div class="wf-runs-grid"><div class="wf-run-list" data-wf-runs></div><div class="wf-run-detail" data-wf-run-detail></div></div></section>';
  renderSteps();
  renderChat();
  renderRunsList();
  renderRunDetail();
}

function renderSteps() {
  const target = host.querySelector('[data-wf-steps]');
  if (!target) return;
  const workflow = state.workflow;
  const definition = workflow.definition || {steps: []};
  const steps = definition.steps || [];
  if (!steps.length) {
    target.innerHTML = '<p class="wf-empty">还没有步骤。和协调器对话后点“生成工作流”，或手动添加一步。</p>';
  } else {
    target.innerHTML = steps.map((step, index) => {
      const model = step.model || workflow.executor.model;
      return '<article class="wf-step" data-step-id="' + escapeHtml(step.id) + '" data-step-index="' + index + '">'
        + '<div class="wf-step-head"><span class="wf-drag" draggable="true" title="拖动排序" aria-label="拖动排序">⋮⋮</span>'
        + '<span class="wf-step-no">' + String(index + 1).padStart(2, '0') + '</span>'
        + '<input class="wf-step-title" data-step-title value="' + escapeHtml(step.title || '') + '" maxlength="120" aria-label="步骤标题">'
        + '<span class="wf-step-tools"><button data-wf-step-up title="上移">↑</button><button data-wf-step-down title="下移">↓</button><button class="wf-danger" data-wf-step-remove title="删除">×</button></span></div>'
        + '<label class="wf-field">任务<textarea data-step-instruction rows="3" placeholder="这一步具体做什么">' + escapeHtml(step.instruction || '') + '</textarea></label>'
        + '<label class="wf-field">验收标准<input data-step-acceptance value="' + escapeHtml(step.acceptance || '') + '" placeholder="怎样算完成" maxlength="4000"></label>'
        + '<div class="wf-step-model-row"><label class="wf-field">执行模型<select data-step-model>' + modelOptions(model) + '</select></label>'
        + '<label class="wf-field">思考强度<select data-step-effort>' + effortOptions(model, step.effort || '') + '</select></label></div></article>';
    }).join('');
  }
  const summary = host.querySelector('[data-wf-plan-summary]');
  if (summary) {
    const executor = modelInfo(workflow.executor.model);
    summary.textContent = steps.length + ' 步 · ' + executor.label + ' · ' + harnessName(executor.harness);
  }
}

function renderChat() {
  const thread = host?.querySelector('[data-wf-thread]');
  if (!thread) return;
  const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
  const chat = state.chat;
  const messages = chat?.messages || [];
  let html = '';
  if (!messages.length) {
    html = '<p class="wf-empty">还没有对话。告诉协调器你要完成什么；它会先问清范围，再生成可执行步骤。</p>'
      + '<div class="wf-actions">' + SUGGESTIONS.map((text) => '<button type="button" data-wf-suggest="' + escapeHtml(text) + '">' + escapeHtml(text) + '</button>').join('') + '</div>';
  } else {
    html = messages.map((message) => message.role === 'user'
      ? '<div class="wf-msg user"><span class="wf-msg-label">你</span><div class="wf-msg-body">' + escapeHtml(message.text) + '</div></div>'
      : '<div class="wf-msg assistant"><span class="wf-msg-label">协调器</span><div class="wf-msg-body">' + assistantHtml(message.text) + '</div></div>').join('');
  }
  html += approvalsHtml(chat?.approvals, 'chat');
  if (chat?.status) {
    html += '<div class="wf-status-line"><span class="wf-dot ' + (['running', 'starting'].includes(chat.status) ? 'live' : ['error', 'failed', 'interrupted'].includes(chat.status) ? 'bad' : 'ok') + '"></span>'
      + escapeHtml(statusLabel(chat.status)) + (state.chatBusy ? ' · 协调器正在思考' : '') + '</div>';
  }
  thread.innerHTML = html;
  if (nearBottom || state.chatBusy) thread.scrollTop = thread.scrollHeight;
}

function updateChatButtons() {
  const busy = state.chatBusy;
  const hasUser = state.chat?.messages?.some((message) => message.role === 'user');
  const form = host?.querySelector('[data-wf-chat-form]');
  if (form) {
    form.querySelector('textarea').disabled = busy;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = busy;
    const generate = form.querySelector('[data-wf-generate]');
    if (generate) generate.disabled = busy || !hasUser;
  }
  const apply = host?.querySelector('[data-wf-apply]');
  if (apply) apply.hidden = !state.chat?.plan;
}

async function refreshChat() {
  if (!state.workflow) return;
  const chat = await api('chat?workflowId=' + encodeURIComponent(state.workflow.id));
  state.chat = chat;
  renderChat();
  updateChatButtons();
}

function startChatPoll() {
  stopChatPoll();
  state.chatBusy = true;
  chatStartedAt = Date.now();
  chatIdleTicks = 0;
  updateChatButtons();
  renderChat();
  timers.chat = setInterval(() => void pollChat(), 1200);
  setTimeout(() => void pollChat(), 450);
}

function stopChatPoll() {
  if (timers.chat) clearInterval(timers.chat);
  timers.chat = null;
  state.chatBusy = false;
  updateChatButtons();
  renderChat();
}

async function pollChat() {
  if (!host?.isConnected || !state.workflow) { stopChatPoll(); return; }
  try {
    const chat = await api('chat?workflowId=' + encodeURIComponent(state.workflow.id));
    if (!host) return;
    state.chat = chat;
    renderChat();
    const terminal = ['idle', 'completed', 'error', 'failed', 'interrupted', 'command_unknown'].includes(chat.status);
    chatIdleTicks = terminal ? chatIdleTicks + 1 : 0;
    if ((terminal && chatIdleTicks >= 2) || Date.now() - chatStartedAt > 180000) {
      stopChatPoll();
      if (Date.now() - chatStartedAt > 180000 && !chat.plan) {
        setFeedback('协调器长时间没有结束，可以点“生成工作流”重试，或停止后刷新。', 'chat');
      }
    }
    updateChatButtons();
  } catch (error) {
    stopChatPoll();
    setFeedback(error.message, 'chat');
  }
}

async function sendChat(text) {
  if (!state.workflow || state.chatBusy || !text.trim()) return;
  setFeedback('', 'chat');
  try {
    await saveSettings();
    const result = await api('workflows/chat', {
      workflowId: state.workflow.id, text: text.trim(),
      requestId: 'wf-chat-' + crypto.randomUUID(),
    });
    if (result.threadId) {
      state.workflow.coordinator.threadId = result.threadId;
      const modelSelect = host.querySelector('[data-wf-coordinator-model]');
      if (modelSelect) modelSelect.disabled = true;
      const reset = host.querySelector('[data-wf-reset-chat]');
      if (reset) reset.hidden = false;
    }
    const form = host.querySelector('[data-wf-chat-form]');
    if (form) form.reset();
    startChatPoll();
  } catch (error) {
    setFeedback(error.message, 'chat');
  }
}

async function generatePlan() {
  if (!state.workflow || state.chatBusy) return;
  if (!state.chat?.messages?.some((message) => message.role === 'user')) {
    setFeedback('先和协调器说明需求，再生成工作流。', 'chat');
    return;
  }
  setFeedback('', 'chat');
  try {
    await saveSettings();
    await api('workflows/generate', {workflowId: state.workflow.id, requestId: 'wf-gen-' + crypto.randomUUID()});
    startChatPoll();
  } catch (error) {
    setFeedback(error.message, 'chat');
  }
}

async function applyPlan() {
  if (!state.workflow || !state.chat?.plan) return;
  try {
    const saved = await api('workflows/apply', {workflowId: state.workflow.id, definition: state.chat.plan});
    state.workflow = saved;
    updateWorkflowInList(saved);
    render();
    setFeedback('计划已应用到步骤，可拖动调整或直接执行。', 'plan');
  } catch (error) {
    setFeedback(error.message, 'plan');
  }
}

function collectDefinition() {
  const original = new Map((state.workflow.definition?.steps || []).map((step) => [step.id, step]));
  const steps = [...host.querySelectorAll('[data-step-id]')].map((card) => {
    const model = card.querySelector('[data-step-model]').value;
    const known = state.models.some((entry) => entry.id === model);
    return {
      id: card.dataset.stepId,
      title: card.querySelector('[data-step-title]').value.trim(),
      instruction: card.querySelector('[data-step-instruction]').value.trim(),
      acceptance: card.querySelector('[data-step-acceptance]').value.trim(),
      model,
      effort: card.querySelector('[data-step-effort]').value || (known ? '' : original.get(card.dataset.stepId)?.effort || ''),
    };
  });
  if (!steps.length) throw Error('工作流还没有步骤');
  const empty = steps.findIndex((step) => !step.instruction);
  if (empty >= 0) throw Error('第 ' + (empty + 1) + ' 步还没有任务内容');
  const definition = state.workflow.definition || {};
  return {
    version: 1, title: definition.title || state.workflow.title || '工作流',
    goal: definition.goal || state.workflow.goal || '', steps,
  };
}

function formValue(selector) {
  return host.querySelector(selector)?.value ?? '';
}

async function saveSettings() {
  if (!state.workflow) return;
  const coordinatorModel = formValue('[data-wf-coordinator-model]') || state.workflow.coordinator.model;
  const executorModel = formValue('[data-wf-executor-model]') || state.workflow.executor.model;
  const coordinatorKnown = state.models.some((model) => model.id === coordinatorModel);
  const executorKnown = state.models.some((model) => model.id === executorModel);
  const saved = await api('workflows/save', {
    id: state.workflow.id,
    coordinatorModel,
    coordinatorEffort: coordinatorKnown ? formValue('[data-wf-coordinator-effort]') : state.workflow.coordinator.effort,
    executorModel,
    executorEffort: executorKnown ? formValue('[data-wf-executor-effort]') : state.workflow.executor.effort,
    permission: formValue('[data-wf-permission]') || state.workflow.permission,
  });
  state.workflow.coordinator = saved.coordinator;
  state.workflow.executor = saved.executor;
  state.workflow.permission = saved.permission;
  updateWorkflowInList({...state.workflow, ...saved, definition: state.workflow.definition});
  return saved;
}

async function saveDefinition() {
  if (!state.workflow) return;
  await saveSettings();
  const definition = collectDefinition();
  const saved = await api('workflows/save', {id: state.workflow.id, definition, title: definition.title, goal: definition.goal});
  state.workflow = {...saved, definition};
  updateWorkflowInList(state.workflow);
  setFeedback('已保存 ' + definition.steps.length + ' 个步骤。', 'plan');
  return saved;
}

function updateWorkflowInList(workflow) {
  const index = state.workflows.findIndex((item) => item.id === workflow.id);
  if (index >= 0) state.workflows[index] = {...state.workflows[index], ...workflow};
  else state.workflows.push(workflow);
  const picker = host?.querySelector('[data-wf-picker]');
  if (picker) {
    const current = picker.value;
    picker.innerHTML = state.workflows.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === current ? 'selected' : ''}>${escapeHtml(item.title)}</option>`).join('');
  }
}

async function refreshRuns() {
  if (!state.workflow) return;
  const data = await api('runs?workflowId=' + encodeURIComponent(state.workflow.id));
  state.runs = data.runs || [];
  renderRunsList();
}

function renderRunsList() {
  const target = host?.querySelector('[data-wf-runs]');
  if (!target) return;
  if (!state.runs.length) {
    target.innerHTML = '<p class="wf-empty">还没有运行记录。</p>';
    return;
  }
  target.innerHTML = state.runs.map((run) => '<button class="wf-run-item" data-wf-run-open="' + escapeHtml(run.id) + '" aria-current="' + String(run.id === state.run?.id) + '">'
    + '<span>' + statusTag(run.status) + ' <b>' + escapeHtml(run.goal || '运行') + '</b></span>'
    + '<small>' + escapeHtml(formatTime(run.createdAt)) + (run.finishedAt ? ' · 结束 ' + escapeHtml(formatTime(run.finishedAt)) : '') + '</small></button>').join('');
}

function nodeHtml(node, run) {
  const active = ['running', 'waiting_approval'].includes(node.status);
  const canRetry = ['failed', 'stopped', 'skipped'].includes(node.status) && !ACTIVE_RUN.has(run.status);
  const info = modelInfo(node.model);
  return '<div class="wf-node" data-status="' + escapeHtml(node.status) + '"><div class="wf-node-head"><b>' + node.ordinal + '. ' + escapeHtml(node.title) + '</b>'
    + statusTag(node.status) + '<span class="wf-node-meta">' + escapeHtml(info.label) + ' · ' + escapeHtml(harnessName(info.harness)) + '</span></div>'
    + (node.acceptance ? '<span class="wf-node-meta">验收：' + escapeHtml(node.acceptance) + '</span>' : '')
    + (node.error ? '<p class="wf-feedback">' + escapeHtml(node.error) + '</p>' : '')
    + (node.output ? '<details><summary>查看结果</summary><pre>' + escapeHtml(node.output) + '</pre></details>' : '')
    + (active && node.status === 'running' ? '<span class="wf-node-meta">执行中…</span>' : '')
    + (node.status === 'waiting_approval' ? '<span class="wf-node-meta">等待你在下方处理权限请求</span>' : '')
    + (canRetry ? '<div><button data-wf-retry-node="' + escapeHtml(node.nodeId) + '">重试此步</button></div>' : '')
    + '</div>';
}

function renderRunDetail() {
  const target = host?.querySelector('[data-wf-run-detail]');
  if (!target) return;
  const run = state.run;
  if (!run) {
    target.innerHTML = '<p class="wf-empty">选择一条运行记录查看每一步的会话结果。</p>';
    return;
  }
  const nodes = run.nodes || [];
  const progress = run.progress || {done: nodes.filter((node) => node.status === 'completed').length, total: nodes.length};
  target.innerHTML = '<div class="wf-run-head"><h4>运行 ' + escapeHtml(run.id.slice(-8)) + '</h4>' + statusTag(run.status)
    + '<span class="wf-node-meta">' + progress.done + '/' + progress.total + ' 步完成 · ' + escapeHtml(formatTime(run.createdAt)) + '</span>'
    + (ACTIVE_RUN.has(run.status) ? '<button data-wf-stop>停止</button>' : '')
    + '</div>'
    + (run.error ? '<p class="wf-feedback">' + escapeHtml(run.error) + '</p>' : '')
    + approvalsHtml(run.approvals, 'run')
    + '<div class="wf-steps">' + (nodes.length ? nodes.map((node) => nodeHtml(node, run)).join('') : '<p class="wf-empty">这次运行没有步骤记录。</p>') + '</div>';
}

async function openRun(id) {
  if (!id) return;
  try {
    const detail = await api('runs/detail?runId=' + encodeURIComponent(id));
    state.run = detail;
    renderRunDetail();
    renderRunsList();
    if (ACTIVE_RUN.has(detail.status)) startRunPoll();
    else stopRunPoll();
  } catch (error) {
    setFeedback(error.message, 'run');
  }
}

function startRunPoll() {
  stopRunPoll();
  timers.run = setInterval(() => void pollRun(), 1500);
  void pollRun();
}

function stopRunPoll() {
  if (timers.run) clearInterval(timers.run);
  timers.run = null;
}

async function pollRun() {
  if (!host?.isConnected || !state.run?.id) { stopRunPoll(); return; }
  try {
    const detail = await api('runs/detail?runId=' + encodeURIComponent(state.run.id));
    if (!host) return;
    state.run = detail;
    renderRunDetail();
    renderRunsList();
    const note = host.querySelector('[data-wf-run-status]');
    if (note) note.textContent = statusLabel(detail.status) + (detail.progress ? ' · ' + detail.progress.done + '/' + detail.progress.total : '');
    const stopButton = host.querySelector('[data-wf-run-bar] [data-wf-stop]') || host.querySelector('.wf-run-bar [data-wf-stop]');
    if (stopButton) stopButton.hidden = !ACTIVE_RUN.has(detail.status);
    if (TERMINAL_RUN.has(detail.status)) {
      stopRunPoll();
      void refreshRuns();
    }
  } catch (error) {
    stopRunPoll();
    setFeedback(error.message, 'run');
  }
}

async function startRun() {
  if (!state.workflow) return;
  try {
    await saveDefinition();
    const permission = formValue('[data-wf-run-permission]') || 'auto';
    const run = await api('runs/start', {workflowId: state.workflow.id, permission});
    state.run = run;
    renderRunDetail();
    renderRunsList();
    startRunPoll();
    void refreshRuns();
    setFeedback('', 'plan');
  } catch (error) {
    setFeedback(error.message, 'plan');
  }
}

async function stopRun() {
  if (!state.run?.id) return;
  try {
    const run = await api('runs/stop', {runId: state.run.id});
    state.run = {...state.run, ...run};
    renderRunDetail();
    startRunPoll();
  } catch (error) {
    setFeedback(error.message, 'plan');
  }
}

async function retryNode(nodeId) {
  if (!state.run?.id) return;
  try {
    const run = await api('runs/retry', {runId: state.run.id, nodeId});
    state.run = run;
    renderRunDetail();
    startRunPoll();
  } catch (error) {
    setFeedback(error.message, 'plan');
  }
}

async function approve(scope, approvalId, decision) {
  try {
    if (scope === 'run') {
      await api('runs/approve', {runId: state.run?.id, approvalId, decision});
      await pollRun();
    } else {
      await api('workflows/approve', {workflowId: state.workflow.id, approvalId, decision});
      await refreshChat();
    }
  } catch (error) {
    setFeedback(error.message, scope === 'run' ? 'plan' : 'chat');
  }
}

async function answerQuestions(scope, approvalId, form) {
  const answers = {};
  for (const field of form.querySelectorAll('[data-question-id]')) answers[field.dataset.questionId] = field.value;
  try {
    if (scope === 'run') {
      await api('runs/approve', {runId: state.run?.id, approvalId, answers});
      await pollRun();
    } else {
      await api('workflows/approve', {workflowId: state.workflow.id, approvalId, answers});
      await refreshChat();
    }
  } catch (error) {
    setFeedback(error.message, scope === 'run' ? 'plan' : 'chat');
  }
}

async function createWorkflow(form) {
  const feedback = form.querySelector('[data-wf-create-feedback]');
  const button = form.querySelector('button[type="submit"]');
  if (feedback) feedback.textContent = '';
  button.disabled = true;
  try {
    const created = await api('workflows/new', {
      title: form.elements.title.value.trim() || '新工作流',
      projectPath: form.elements.projectPath.value,
      coordinatorModel: form.elements.coordinatorModel.value,
      coordinatorEffort: form.elements.coordinatorEffort.value,
      executorModel: form.elements.executorModel.value,
      executorEffort: form.elements.executorEffort.value,
      permission: form.elements.permission.value,
    });
    generation++;
    host.dataset.wfBound = '0';
    host.replaceChildren();
    await load(created.id, generation);
  } catch (error) {
    if (feedback) feedback.textContent = error.message;
    button.disabled = false;
  }
}

function setFeedback(message, scope) {
  const selector = scope === 'chat' ? '[data-wf-chat-feedback]' : scope === 'plan' ? '[data-wf-feedback]' : '[data-wf-feedback]';
  const target = host?.querySelector(selector);
  if (target) target.textContent = message || '';
}

function markStep(card) {
  if (!card) return;
  card.classList.add('is-drop-target');
  setTimeout(() => card.classList.remove('is-drop-target'), 450);
}

function renumberSteps() {
  [...host.querySelectorAll('[data-step-id]')].forEach((card, index) => {
    const number = card.querySelector('.wf-step-no');
    if (number) number.textContent = String(index + 1).padStart(2, '0');
    card.dataset.stepIndex = String(index);
  });
}

function moveStep(card, direction) {
  if (!card) return;
  const sibling = direction < 0 ? card.previousElementSibling : card.nextElementSibling;
  if (!sibling || !sibling.matches('[data-step-id]')) return;
  if (direction < 0) card.parentNode.insertBefore(card, sibling);
  else card.parentNode.insertBefore(sibling, card);
  renumberSteps();
}

function onClick(event) {
  const clickedCard = event.target.closest('[data-step-id]');
  if (clickedCard && !event.target.closest('button')) {
    selectedStepId = clickedCard.dataset.stepId;
    host.querySelectorAll('.wf-step.is-selected').forEach((element) => element.classList.remove('is-selected'));
    clickedCard.classList.add('is-selected');
  }
  const button = event.target.closest('button, [data-wf-chip]');
  if (!button || !host.contains(button)) return;
  if (button.dataset.wfChip) {
    if (!selectedStepId) { setFeedback('先在左侧选择一个步骤，再点模型；也可以直接拖动。', 'plan'); return; }
    const card = host.querySelector('[data-step-id="' + CSS.escape(selectedStepId) + '"]');
    applyModelToStep(card, button.dataset.wfChip);
    return;
  }
  const action = button.dataset;
  if (action.wfReload !== undefined) { generation++; void load('', generation); return; }
  if (action.wfNew !== undefined) { renderCreate(); return; }
  if (action.wfRefreshCatalog !== undefined) {
    void api('catalog?refresh=1').then((data) => {
      state.models = data.models || [];
      state.defaults = data.defaults || null;
      renderCreate();
    }).catch((error) => {
      const feedback = host?.querySelector('[data-wf-create-feedback]');
      if (feedback) feedback.textContent = error.message;
    });
    return;
  }
  if (action.wfCancelCreate !== undefined) { generation++; void load(state.workflows[0]?.id || '', generation); return; }
  if (action.wfDelete !== undefined) {
    if (!confirm('删除这个工作流？已有运行记录会保留，但不会再显示在工作流列表。')) return;
    void api('workflows/delete', {id: state.workflow.id}).then(() => { generation++; void load('', generation); }).catch((error) => setFeedback(error.message, 'plan'));
    return;
  }
  if (action.wfResetChat !== undefined) {
    if (!confirm('重新开始规划？当前协调器对话会保留在历史中，但不再作为这个工作流的规划会话。')) return;
    void api('workflows/reset-chat', {workflowId: state.workflow.id}).then((saved) => {
      state.workflow = saved;
      state.chat = null;
      render();
      setFeedback('已重置规划会话。', 'chat');
    }).catch((error) => setFeedback(error.message, 'chat'));
    return;
  }
  if (action.wfSave !== undefined) { void saveDefinition().catch((error) => setFeedback(error.message, 'plan')); return; }
  if (action.wfRefreshModels !== undefined) { generation++; void load(state.workflow.id, generation); return; }
  if (action.wfApply !== undefined) { void applyPlan(); return; }
  if (action.wfGenerate !== undefined) { void generatePlan(); return; }
  if (action.wfRun !== undefined) { void startRun(); return; }
  if (action.wfStop !== undefined) { void stopRun(); return; }
  if (action.wfRunsRefresh !== undefined) { void refreshRuns().catch((error) => setFeedback(error.message, 'plan')); return; }
  if (action.wfAddStep !== undefined) {
    const steps = [...host.querySelectorAll('[data-step-id]')];
    const id = 'node-' + Date.now().toString(36);
    const definition = state.workflow.definition || {steps: []};
    definition.steps = steps.map((card) => ({
      id: card.dataset.stepId,
      title: card.querySelector('[data-step-title]').value,
      instruction: card.querySelector('[data-step-instruction]').value,
      acceptance: card.querySelector('[data-step-acceptance]').value,
      model: card.querySelector('[data-step-model]').value,
      effort: card.querySelector('[data-step-effort]').value,
    }));
    definition.steps.push({id, title: '新步骤', instruction: '', acceptance: '', model: state.workflow.executor.model, effort: ''});
    state.workflow.definition = definition;
    renderSteps();
    return;
  }
  if (action.wfRunOpen) { void openRun(action.wfRunOpen); return; }
  if (action.wfRetryNode) { void retryNode(action.wfRetryNode); return; }
  if (action.wfRunApprove) { void approve('run', action.wfRunApprove, 'accept'); return; }
  if (action.wfRunDecline) { void approve('run', action.wfRunDecline, 'decline'); return; }
  if (action.wfChatApprove) { void approve('chat', action.wfChatApprove, 'accept'); return; }
  if (action.wfChatDecline) { void approve('chat', action.wfChatDecline, 'decline'); return; }
  if (action.wfSuggest) {
    const textarea = host.querySelector('[data-wf-chat-form] textarea');
    if (textarea) { textarea.value = button.dataset.wfSuggest; textarea.focus(); }
    return;
  }
  const card = button.closest('[data-step-id]');
  if (action.wfStepUp !== undefined) { moveStep(card, -1); return; }
  if (action.wfStepDown !== undefined) { moveStep(card, 1); return; }
  if (action.wfStepRemove !== undefined) {
    card?.remove();
    renumberSteps();
    if (!host.querySelector('[data-step-id]')) renderSteps();
    return;
  }
}

function onSubmit(event) {
  const create = event.target.closest('[data-wf-create-form]');
  if (create) { event.preventDefault(); void createWorkflow(create); return; }
  const chat = event.target.closest('[data-wf-chat-form]');
  if (chat) {
    event.preventDefault();
    const textarea = chat.querySelector('textarea');
    void sendChat(textarea.value);
    return;
  }
  const answer = event.target.closest('[data-wf-answer-form]');
  if (answer) {
    event.preventDefault();
    const scope = answer.closest('[data-wf-run-detail]') ? 'run' : 'chat';
    void answerQuestions(scope, answer.dataset.wfAnswerForm, answer);
  }
}

function onChange(event) {
  const target = event.target;
  if (target.matches('[data-wf-picker]')) {
    generation++;
    void load(target.value, generation);
    return;
  }
  if (target.matches('[data-wf-model-for]')) {
    const effort = host.querySelector('#' + CSS.escape(target.dataset.wfModelFor));
    if (effort) {
      const info = modelInfo(target.value);
      effort.innerHTML = effortOptions(target.value, info.defaultEffort);
    }
    return;
  }
  if (target.matches('[data-wf-coordinator-model]')) {
    const effort = host.querySelector('[data-wf-coordinator-effort]');
    if (effort) { const info = modelInfo(target.value); effort.innerHTML = effortOptions(target.value, info.defaultEffort); }
    return;
  }
  if (target.matches('[data-wf-executor-model]')) {
    state.workflow.executor.model = target.value;
    const effort = host.querySelector('[data-wf-executor-effort]');
    if (effort) { const info = modelInfo(target.value); effort.innerHTML = effortOptions(target.value, info.defaultEffort); }
    return;
  }
  if (target.matches('[data-step-model]')) {
    const card = target.closest('[data-step-id]');
    const effort = card?.querySelector('[data-step-effort]');
    if (effort) { const info = modelInfo(target.value); effort.innerHTML = effortOptions(target.value, info.defaultEffort); }
    return;
  }
  if (target.matches('[data-wf-run-permission]')) {
    const note = host.querySelector('[data-wf-run-status]');
    if (note) note.textContent = target.value === 'full' ? '完全访问：执行模型可跳过审批' : statusLabel(state.run?.status || 'idle');
    return;
  }
  if (target.matches('[data-wf-permission]')) return;
}

function onInput(event) {
  if (event.target.closest('[data-step-id]')) {
    const card = event.target.closest('[data-step-id]');
    selectedStepId = card.dataset.stepId;
  }
}

function onDragStart(event) {
  const handle = event.target.closest('[data-wf-drag], .wf-chip');
  if (!handle) return;
  event.stopPropagation();
  if (handle.classList.contains('wf-chip')) {
    drag = {type: 'model', model: handle.dataset.wfChip};
  } else {
    const card = handle.closest('[data-step-id]');
    if (!card) return;
    drag = {type: 'step', id: card.dataset.stepId};
    card.classList.add('is-dragging');
    selectedStepId = card.dataset.stepId;
  }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    try { event.dataTransfer.setData('text/plain', drag.id || drag.model || ''); } catch {}
  }
}

function onDragEnd() {
  drag = null;
  host?.querySelectorAll('.is-dragging,.is-drop-target').forEach((element) => element.classList.remove('is-dragging', 'is-drop-target'));
}

function onDragOver(event) {
  const card = event.target.closest('[data-step-id]');
  if (!card || !drag) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  host.querySelectorAll('.wf-step.is-drop-target').forEach((element) => { if (element !== card) element.classList.remove('is-drop-target'); });
  card.classList.add('is-drop-target');
}

function onDragLeave(event) {
  const card = event.target.closest('[data-step-id]');
  if (!card) return;
  if (event.relatedTarget && card.contains(event.relatedTarget)) return;
  card.classList.remove('is-drop-target');
}

function onDrop(event) {
  const card = event.target.closest('[data-step-id]');
  if (!card || !drag) return;
  event.preventDefault();
  card.classList.remove('is-drop-target');
  if (drag.type === 'model') {
    applyModelToStep(card, drag.model);
  } else if (drag.type === 'step' && drag.id !== card.dataset.stepId) {
    const source = host.querySelector('[data-step-id="' + CSS.escape(drag.id) + '"]');
    if (source) {
      const rect = card.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) card.parentNode.insertBefore(source, card);
      else card.parentNode.insertBefore(source, card.nextSibling);
      renumberSteps();
      selectedStepId = drag.id;
    }
  }
  drag = null;
}

function applyModelToStep(card, modelId) {
  if (!card || !modelId) return;
  const select = card.querySelector('[data-step-model]');
  if (!select) return;
  select.value = modelId;
  const effort = card.querySelector('[data-step-effort]');
  if (effort) { const info = modelInfo(modelId); effort.innerHTML = effortOptions(modelId, info.defaultEffort); }
  markStep(card);
  host.querySelectorAll('.wf-step.is-selected').forEach((element) => element.classList.remove('is-selected'));
  card.classList.add('is-selected');
  selectedStepId = card.dataset.stepId;
}
