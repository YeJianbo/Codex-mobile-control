// Workflow Studio frontend. Loaded as a standalone module so it survives the
// vendor console bundle: app.js only names the page and calls bind().
import {mountWorkflowRunGraph} from './workflow-run-graph.js';
import {markdownNode, renderMarkdown, renderMarkdownInto} from './safe-markdown.js';
import {loadZcodeMount} from './workflow-zcode/bridge.js';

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
  errored: '失败', cancelled: '已停止', settled: '已完成', done: '已完成', queued: '等待中',
};
const ACTIVE_RUN = new Set(['running', 'waiting_approval']);
// uncertain 是终态：轮询到它要停，节点要显示「待确认」并给出重试，而不是
// 一直转圈等一个不会再变化的状态。
const TERMINAL_RUN = new Set(['completed', 'failed', 'stopped', 'uncertain']);
const ACTIVE_NODE = new Set(['running', 'waiting_approval']);
const ATTENTION_NODE = new Set(['failed', 'errored', 'error', 'interrupted', 'uncertain']);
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
let activeChatPoll = null;
// 运行轮询同一时刻只发一条：叠到的节拍只记一次，当前这条回来后立刻补发。
let runPollReading = false;
let runPollQueued = false;
let visibilityListenerBound = false;
let selectedStepId = '';
// 运行图是命令式挂载的：同一运行内只 update，换运行或离开页面才 destroy。
let runGraph = null;
let runGraphRunId = '';
let runGraphSignature = '';
// ZCode 原版时间线与阶段列表同样命令式挂载：同一运行内 update，换运行才重挂。
let zcodeTimeline = null;
let zcodePhases = null;
let zcodeRunId = '';
let zcodeSignature = '';
// 按钮文案只在真变化时才写 innerHTML：轮询顺手调用的同步函数不能每拍换节点，
// 否则正在聚焦的开始/停止按钮会被换掉。按元素记上次写过的串，序列化差异不参与比较。
const buttonHtmlCache = new WeakMap();

function setCachedHtml(element, html) {
  if (!element || buttonHtmlCache.get(element) === html) return;
  buttonHtmlCache.set(element, html);
  element.innerHTML = html;
}

function isDocumentHidden() {
  return Boolean(document.hidden) || document.visibilityState === 'hidden';
}
// 保存/启动按工作流 ID 记在途提交：同一条流在回执前不再接受第二次点击；
// 不同工作流各自独立，切过去仍可操作。
const submissions = new Map();
// 协调器动作（发送/生成/应用计划）共享同一生命周期：点击时捕获目标工作流和
// 页面，等待设置保存期间切走就作废；已发出的请求保留旧 ID，回执只认原页面。
let chatSubmit = null;
// 项目列表的直达链接只在首次挂载时消费一次；之后页内切流、刷新不能被同一个
// query 再带走。
let linkedTargetRead = false;

function createState() {
  return {
    models: [], projects: [], workflows: [], workflow: null, defaults: null, agyAcp: null,
    // chat 读失败只影响协调器：已读到的对话、草稿和同页编排都不清，
    // 错误与重试留在协调器区。
    chat: null, chatError: '', chatReading: false, chatRequest: 0,
    runs: [], run: null, chatBusy: false, view: 'studio', runNode: '',
    // 一条记录点下去到读回来之前，列表要能显示读取中；失败时保留上一条
    // 已加载的详情，只把错误落在被点的那一项上。
    runPendingId: '', runError: '', runErrorId: '', runRequest: 0,
    // 列表刷新有自己的票据：同一条流连点刷新、轮询收尾和切流前的请求都可能
    // 重叠，只有最近一次发出的结果能改写列表；失败只落在当前页面。
    runsError: '', runsRequest: 0,
    // 新建页的目录读取单独记票据和在途状态：一次只发一条，迟到的回执
    // 只认发起时的那张表单。
    catalogReading: false, catalogRequest: 0,
    nativeRuns: null, nativeRun: null, nativePhaseOpen: Object.create(null), nativeRequest: 0, nativeError: '',
    // ZCode 参与者会话：点右侧阶段列表的参与者打开，只读显示 actor-session 事件，
    // 返回后回到之前的节点详情。请求票据避免迟到回执盖掉新打开的会话。
    zcodeActor: null, zcodeLanding: null, zcodeActorRequest: 0,
  };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

// Inline 16px strokes, one path each. They inherit currentColor so state colors
// carry into the icon without a second palette.
const ICON_PATHS = {
  play: 'M6 4.5v11l9-5.5z',
  stop: 'M5.5 5.5h9v9h-9z',
  save: 'M4 4h9l3 3v9H4z M7 4v4h6V4 M7 13h6',
  plus: 'M8 3.5v9 M3.5 8h9',
  trash: 'M3.5 4.5h9 M6 4.5V3h4v1.5 M5 6.5v6 M8 6.5v6 M11 6.5v6',
  close: 'M4 4l8 8 M12 4l-8 8',
  refresh: 'M12.5 8a4.5 4.5 0 1 1-1.4-3.2 M12.5 2.5v3h-3',
  more: 'M4 8h.01 M8 8h.01 M12 8h.01',
  chat: 'M3.5 3.5h9v7h-5l-3 2.5v-2.5h-1z',
  layers: 'M8 2.5 13 5.5 8 8.5 3 5.5z M3 8.5 8 11.5 13 8.5',
  arrow: 'M3 8h9 M8.5 4.5 12 8l-3.5 3.5',
  back: 'M13 8H4 M7.5 4.5 4 8l3.5 3.5',
  check: 'M3.5 8.5 6.5 11.5 12.5 5',
  alert: 'M8 2.5 14 13H2z M8 6.5v3 M8 11.2v.01',
  clock: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z M8 5v3.5l2.2 1.3',
  pin: 'M8 2.5 9.5 5l2.8.4-2 2 .5 2.8L8 8.9 5.2 10.2 5.7 7.4l-2-2L6.5 5z',
};
function icon(name, className = '') {
  const path = ICON_PATHS[name] || ICON_PATHS.more;
  return '<svg class="wf-icon' + (className ? ' ' + className : '') + '" viewBox="0 0 16 16" aria-hidden="true" focusable="false">'
    + '<path d="' + path + '" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function api(action, body, native = false) {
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
  return fetch(native ? '/api/workflows' + action : base + 'workflow-studio/' + action, {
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

function isAcpModel(id) {
  return String(id || '').startsWith('antigravity::acp/');
}

function modelInfo(id) {
  const found = state.models.find((model) => model.id === id);
  if (found) return found;
  const harness = String(id || '').includes('::') ? String(id).split('::')[0] : 'codex';
  // A saved id that has left the catalog is still addressed by prefix: an
  // `antigravity::acp/` session keeps using ACP, and an AGY id keeps the CLI.
  const transport = isAcpModel(id) ? 'acp' : 'cli';
  return {id: id || '', label: id || harnessName(harness), harness, efforts: [], defaultEffort: '', transport, supportsPlan: false, known: false};
}

function modelOptions(selected) {
  if (!state.models.length) return '<option value="">没有可用模型</option>';
  // ACP is a separate dispatch binding, not a variant of the AGY CLI entry. It
  // gets its own group so a pick reads "ACP" before the workflow is saved; the
  // native CLI models stay where they were and remain the default.
  const groups = new Map();
  for (const model of state.models) {
    const key = model.transport === 'acp' ? 'antigravity-acp' : model.harness;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(model);
  }
  const current = selected && !state.models.some((model) => model.id === selected)
    ? `<option value="${escapeHtml(selected)}" selected>${escapeHtml(isAcpModel(selected) ? selected + '（ACP，目录未加载）' : selected + '（当前配置，目录未加载）')}</option>`
    : '';
  const order = ['antigravity', 'antigravity-acp', 'zcode', 'codex', 'claude', 'grok', 'pi'];
  const sorted = [...groups].sort((left, right) => {
    const a = order.indexOf(left[0]), b = order.indexOf(right[0]);
    return (a < 0 ? 99 : a) - (b < 0 ? 99 : b);
  });
  const groupLabel = (key) => key === 'antigravity-acp' ? 'AGY · ACP' : harnessName(key);
  return current + sorted.map(([key, models]) => '<optgroup label="' + escapeHtml(groupLabel(key)) + '">'
    + models.map((model) => {
      const kind = model.transport === 'acp' ? 'ACP' : harnessName(model.harness);
      return `<option value="${escapeHtml(model.id)}" ${model.id === selected ? 'selected' : ''}>${escapeHtml(model.label)} · ${escapeHtml(kind)}</option>`;
    }).join('')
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
  if (['completed', 'settled', 'done'].includes(status)) return 'green';
  if (['failed', 'errored', 'error', 'interrupted'].includes(status)) return 'red';
  if (['running', 'waiting_approval', 'starting'].includes(status)) return 'amber';
  return '';
}
function statusTag(status) { return `<span class="wf-tag ${statusClass(status)}">${escapeHtml(statusLabel(status))}</span>`; }

const WORKFLOW_VIEWS = {studio: '编排', runs: '运行记录', native: 'ZCode 原生'};

function workflowViews(hasWorkflow) {
  return '<nav class="wf-views" role="tablist" aria-label="工作流视图">'
    + Object.entries(WORKFLOW_VIEWS).filter(([key]) => hasWorkflow || key !== 'runs')
      .map(([key, label]) => `<button type="button" role="tab" data-wf-view="${key}" aria-pressed="false">${label}</button>`).join('')
    + '</nav>';
}

function selectWorkflowView(view) {
  state.view = view;
  for (const panel of host.querySelectorAll('[data-wf-view-panel]')) panel.hidden = panel.dataset.wfViewPanel !== view;
  for (const button of host.querySelectorAll('[data-wf-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.wfView === view));
  }
  if (view !== 'native') return;
  renderNativeRuns();
  if (state.nativeRuns === null && !state.nativeError) void loadNativeRuns();
}

function nativeWorkflowPanel() {
  return '<section class="panel wf-runs-panel" data-wf-view-panel="native" hidden>'
    + '<header class="panel-head"><h2>ZCode 运行</h2><button type="button" data-wf-native-refresh>' + icon('refresh') + '刷新</button></header>'
    + '<div class="wf-runs-grid"><div class="wf-run-list" data-wf-native-list></div><div class="wf-run-detail" data-wf-native-detail></div></div></section>';
}

/**
 * 编排流程图。相邻同组步骤合成一个并行块，块与块之间是顺序。
 * 图只表达执行关系：顺序、并行、每一步的状态；说明和表单都在选中后出现。
 */
function stepGraph(nodes, selectedId, action) {
  if (!nodes.length) return '';
  const reorder = action === 'graph-step';
  const groups = [];
  for (const node of nodes) {
    const key = node.parallelGroup || '';
    const last = groups.at(-1);
    if (key && last?.key === key) last.nodes.push(node);
    else groups.push({key, nodes: [node]});
  }
  let ordinal = 0;
  const nodeHtml = (node) => {
    ordinal += 1;
    const selected = node.id === selectedId;
    return `<li${reorder ? ' data-wf-graph-item="' + escapeHtml(node.id) + '"' : ''}><button type="button" class="wf-graph-node" data-wf-${action}="${escapeHtml(node.id)}"
      ${node.status ? `data-status="${escapeHtml(node.status)}"` : ''}${reorder ? ' draggable="true"' : ''} aria-pressed="${selected}"><span class="wf-graph-order">${ordinal}</span>
      <span class="wf-graph-text"><strong>${escapeHtml(node.title || '步骤 ' + ordinal)}</strong>
      ${node.status ? statusTag(node.status) : ''}</span></button></li>`;
  };
  return '<ol class="wf-graph" aria-label="执行顺序">' + groups.map((group) => {
    if (group.nodes.length === 1) return nodeHtml(group.nodes[0]);
    // 并行块：外层 li 是执行阶段，内层 ol 同时开始的三步。
    return '<li class="wf-graph-group" data-wf-graph-group="' + escapeHtml(group.key) + '">'
      + '<span class="wf-graph-group-label">' + icon('layers') + '同时执行 ' + group.nodes.length + ' 步</span>'
      + '<ol class="wf-graph-parallel">' + group.nodes.map(nodeHtml).join('') + '</ol></li>';
  }).join('') + '</ol>';
}

function planGraph(steps, selectedId) {
  return stepGraph(steps, selectedId, 'graph-step');
}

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

// 助手回复按 Markdown 渲染（加粗、列表、代码、链接），规划 JSON 单独成卡。
// 原始 HTML 在 renderMarkdown 里即被转义、再经 DOMPurify，注入通不过。
function assistantHtml(text) {
  const source = String(text ?? '');
  const plan = extractPlan(source);
  if (plan) {
    // 计划卡只吞掉承载计划的那段 JSON；其余围栏（真正的示例代码）原样保留
    // 成代码块，不能因为一条回复里有计划就把所有代码都当 JSON。
    const planJson = JSON.stringify(plan);
    const blocks = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    const planBlock = blocks.find((match) => {
      try { return JSON.stringify(JSON.parse(match[1].trim())) === planJson; } catch { return false; }
    });
    let rest = source;
    if (planBlock) rest = source.slice(0, planBlock.index) + source.slice(planBlock.index + planBlock[0].length);
    else {
      const start = source.indexOf('{');
      if (start >= 0) {
        const balanced = extractBalanced(source, start);
        if (balanced && JSON.stringify(safeParse(balanced)) === planJson) rest = source.slice(0, start) + source.slice(balanced.end);
      }
    }
    const prefix = renderMarkdown(rest.trim());
    return prefix + planCard(plan) + '<details class="wf-json"><summary>查看工作流 JSON</summary><pre>'
      + escapeHtml(JSON.stringify(plan, null, 2)) + '</pre></details>';
  }
  return renderMarkdown(source);
}

function safeParse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function extractBalanced(source, start) {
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
    else if (char === '}' && --depth === 0) return {text: source.slice(start, index + 1), end: index + 1};
  }
  return null;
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
  return '<div class="wf-header"><h1>工作流</h1></div>'
    + '<section class="panel wf-panel" aria-busy="true"><p class="wf-empty" role="status">正在读取工作流…</p></section>';
}

export function bind(container) {
  const target = container?.querySelector?.('[data-workflow-studio]');
  if (!target) return;
  if (host === target && target.dataset.wfBound === '1') return;
  stopTimers();
  host = target;
  host.dataset.wfBound = '1';
  // 页面的基础样式都挂在 .workflow-studio 下；vendor 模板只给了 data 属性，
  // 类由模块自己补，独立夹具和真实页面才有同一套样式。
  host.classList.add('workflow-studio');
  state = createState();
  selectedStepId = '';
  submissions.clear();
  chatSubmit = null;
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
  if (!visibilityListenerBound) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityListenerBound = true;
  }
  const linked = linkedRunTarget();
  void load(linked?.workflowId || '', mine, linked?.runId || '');
}

/**
 * 项目列表生成的直达链接（?workflowId=<id>&runId=<id>#workflows）。
 * 两个 id 缺一不可：只有 runId 无法证明它属于哪条工作流，宁可走默认入口。
 */
function linkedRunTarget() {
  if (linkedTargetRead) return null;
  linkedTargetRead = true;
  let params;
  try { params = new URLSearchParams(window.location.search); } catch { return null; }
  const workflowId = String(params.get('workflowId') || '').trim();
  const runId = String(params.get('runId') || '').trim();
  return workflowId && runId ? {workflowId, runId} : null;
}

window.workflowStudioBind = bind;

function stopTimers() {
  if (timers.chat) clearInterval(timers.chat);
  if (timers.run) clearInterval(timers.run);
  activeChatPoll = null;
  runPollQueued = false;
  timers = {chat: null, run: null};
  destroyRunGraph();
  destroyZcode();
}

/**
 * 页面隐藏时只停低价值轮询的节拍：在途请求照常回来，轮询句柄保留，
 * 回到前台立刻补一次同步并续上节拍。终态在隐藏期间落地的轮询已停，
 * 回来不会被重新拉起。
 */
function onVisibilityChange() {
  if (isDocumentHidden()) {
    if (timers.chat) clearInterval(timers.chat);
    timers.chat = null;
    if (timers.run) clearInterval(timers.run);
    timers.run = null;
    return;
  }
  resumePolls();
}

function resumePolls() {
  if (!host?.isConnected) return;
  if (activeChatPoll) {
    if (!chatAlive(activeChatPoll.target)) {
      stopChatPoll();
    } else {
      const poll = activeChatPoll;
      if (!timers.chat) timers.chat = setInterval(() => void pollChat(poll), 1200);
      // 在途时 pollChat 自己会挡住重复请求，回来这次不叠请求、只补同步。
      void pollChat(poll);
    }
  }
  if (state.run?.id && ACTIVE_RUN.has(state.run.status)) {
    if (timers.run) void pollRun();
    else startRunPoll();
  }
}

async function load(workflowId, mine = generation, linkedRunId = '') {
  if (!host) return;
  // 切流/重载先作废在途提交：还没发出的启动不再发出，迟到的回执也不落到新页面。
  cancelPageActions();
  stopTimers();
  state.chatBusy = false;
  state.chat = null;
  state.chatError = '';
  state.chatReading = false;
  state.chatRequest++;
  state.run = null;
  state.runNode = '';
  state.runPendingId = '';
  state.runError = '';
  state.runErrorId = '';
  state.runRequest++;
  // 列表刷新同样作废：旧流在途的 GET 不能落到新流。
  state.runsError = '';
  state.runsRequest++;
  // 离开新建页同理：目录读取的迟到回执不再改任何页面。
  state.catalogRequest++;
  state.catalogReading = false;
  state.nativePhaseOpen = Object.create(null);
  state.view = 'studio';
  selectedStepId = '';
  host.innerHTML = skeleton();
  try {
    const data = await api('bootstrap' + (workflowId ? '?workflowId=' + encodeURIComponent(workflowId) : ''));
    if (mine !== generation || !host) return;
    state.models = data.models || [];
    state.agyAcp = data.agyAcp || null;
    state.projects = data.projects || [];
    state.defaults = data.defaults || null;
    state.workflows = data.workflows || [];
    state.workflow = data.workflow || null;
    state.runs = data.runs || [];
    if (!state.workflow) { renderCreate(); return; }
    // 聊天和运行记录各自读自己的：协调器读失败只把错误留在协调器区，
    // 编排步骤、草稿和已读到的运行记录不受影响。先发起聊天读取，
    // 这样首次渲染就显示“正在读取”，不会先闪一下“还没有对话”。
    const chatLoad = refreshChat();
    render();
    const initialRunRequest = state.runRequest;
    await Promise.all([chatLoad, refreshRuns()]);
    if (mine !== generation || !host) return;
    // 先打开直达链接指定的运行，其次选活动运行或最近一次运行。
    if (state.runRequest !== initialRunRequest || state.view !== 'studio') return;
    if (linkedRunId && await openLinkedRun(linkedRunId, workflowId)) return;
    const initialRun = state.runs.find((run) => ACTIVE_RUN.has(run.status)) || state.runs[0];
    if (initialRun) {
      selectWorkflowView('runs');
      await openRun(initialRun.id);
    }
  } catch (error) {
    if (mine !== generation || !host) return;
    renderError(error.message);
  }
}

function renderError(message) {
  destroyRunGraph();
  host.innerHTML = '<div class="wf-header"><div class="wf-header-main"><h1>工作流</h1></div></div>' + workflowViews(false)
    + '<section class="panel wf-panel" data-wf-view-panel="studio"><p class="notice" role="alert">' + escapeHtml(message)
    + '</p><button data-wf-reload>重试</button></section>' + nativeWorkflowPanel();
  selectWorkflowView('studio');
}

function renderCreate() {
  // 新建页也是离开当前工作流：在途保存的回执不再落到这里。
  cancelPageActions();
  destroyRunGraph();
  // 重新渲染即换了一张表单：在途的目录读取连同旧页面的归属一起作废。
  state.catalogRequest++;
  state.catalogReading = false;
  const coordinator = state.defaults?.coordinator || modelInfo(state.models[0]?.id);
  const executor = state.defaults?.executor || state.models.find((model) => model.harness === 'zcode') || state.models[0] || coordinator;
  host.innerHTML = '<div class="wf-header"><div class="wf-header-main"><h1>新建工作流</h1>'
    + '<p class="wf-sub">定义目标和验收标准，交给 Dot 拆成可执行步骤。</p></div>'
    + (state.workflows.length ? '<div class="wf-picker"><select data-wf-picker aria-label="切换工作流">' + state.workflows.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`).join('') + '</select><button data-wf-cancel-create>' + icon('back') + '返回</button></div>' : '')
    + '</div>' + workflowViews(false)
    + '<section class="panel wf-create" data-wf-view-panel="studio">'
    + '<p class="notice" data-wf-create-catalog-notice ' + (modelCatalogComplete() ? 'hidden' : '') + '>模型目录正在重连，AGY 或 ECNU 可能暂时不在列表。可以点“重新读取模型”。</p>'
    + acpNotice()
    + '<form data-wf-create-form class="wf-create-grid">'
    + '<label class="wf-field wf-wide">名称<input name="title" maxlength="120" value="新工作流" autocomplete="off"></label>'
    + '<label class="wf-field wf-wide">项目目录<select name="projectPath">' + projectOptions('') + '</select></label>'
    + '<p class="wf-create-hint">不选项目时，工作流在自己的独立工作区运行，不需要先接入任何目录。</p>'
    + '<label class="wf-field">规划模型<select name="coordinatorModel" data-wf-model-for="wf-create-coordinator">' + modelOptions(coordinator.id) + '</select></label>'
    + '<label class="wf-field">规划思考强度<select id="wf-create-coordinator" name="coordinatorEffort">' + effortOptions(coordinator.id, coordinator.defaultEffort) + '</select></label>'
    + '<label class="wf-field">默认执行模型<select name="executorModel" data-wf-model-for="wf-create-executor">' + modelOptions(executor.id) + '</select></label>'
    + '<label class="wf-field">执行思考强度<select id="wf-create-executor" name="executorEffort">' + effortOptions(executor.id, executor.defaultEffort) + '</select></label>'
    + '<label class="wf-field">权限<select name="permission"><option value="auto">自动审批</option><option value="full">完全访问（谨慎）</option></select></label>'
    + '<div class="wf-create-actions"><button class="primary" type="submit">' + icon('plus') + '创建工作流</button><button type="button" data-wf-refresh-catalog>' + icon('refresh') + '重新读取模型</button><span class="wf-feedback" data-wf-create-feedback></span></div>'
    + '</form></section>' + nativeWorkflowPanel();
  selectWorkflowView('studio');
}

function modelChip(model) {
  const kind = model.transport === 'acp' ? 'ACP' : harnessName(model.harness);
  return '<span class="wf-chip" draggable="true" data-wf-chip="' + escapeHtml(model.id) + '" data-wf-tray-key="' + escapeHtml((model.label + ' ' + kind).toLowerCase()) + '" title="拖到步骤：' + escapeHtml(model.label) + ' · ' + escapeHtml(kind) + '"><span>' + escapeHtml(model.label) + '</span><small>' + escapeHtml(kind) + '</small></span>';
}

function modelCatalogComplete() {
  return state.models.some((model) => model.harness === 'antigravity' && model.transport !== 'acp') && state.models.some((model) => model.harness === 'zcode');
}

// ACP 能力由网关透传。available=false 时给出原因；supportsPlan/Resume 未知时
// 明确写“未知”，不把未知当成支持，也不因此改权限。
function acpNotice() {
  const acp = state.agyAcp;
  if (!acp) return '';
  if (!acp.available) {
    return '<p class="notice" data-wf-acp-notice>AGY ACP 当前不可用' + (acp.reason ? '：' + escapeHtml(acp.reason) : '。')
      + ' 下方只列出 AGY CLI 模型。</p>';
  }
  const plan = acp.reported ? (acp.supportsPlan ? '支持规划模式' : '不支持规划模式') : '规划能力未知';
  const resume = acp.reported ? (acp.supportsResume ? '可续接原会话' : '不可续接原会话') : '续接能力未知';
  return '<p class="notice" data-wf-acp-notice>AGY ACP 可用：' + escapeHtml(plan) + '，' + escapeHtml(resume)
    + '。ACP 模型需显式选择；CLI 模型仍走原 AGY CLI，两种传输不共用同一会话。</p>';
}

// 目录回执只换这张表单里的模型/档位选项：名称、项目、权限和用户输入
// 都留在原来的控件上，不重建表单，也不重设默认值。
function updateCreateCatalog(form) {
  for (const role of ['coordinator', 'executor']) {
    syncModelControls(form.elements[role + 'Model'], form.elements[role + 'Effort'], state.defaults?.[role]?.id);
  }
  const notice = form.closest('.wf-create').querySelector('[data-wf-create-catalog-notice]');
  if (notice) notice.hidden = modelCatalogComplete();
}

async function refreshCreateCatalog(form) {
  // 一次只读一条目录：连点不会叠请求，回执只认发起时的那张表单。
  if (state.catalogReading || form !== host?.querySelector('[data-wf-create-form]')) return;
  const mine = generation;
  const request = ++state.catalogRequest;
  state.catalogReading = true;
  const button = form.querySelector('[data-wf-refresh-catalog]');
  const feedback = form.querySelector('[data-wf-create-feedback]');
  const sameForm = () => request === state.catalogRequest && mine === generation && Boolean(host)
    && form.isConnected && form === host.querySelector('[data-wf-create-form]');
  if (feedback) feedback.textContent = '';
  if (button) {
    button.disabled = true;
    button.textContent = '读取中…';
  }
  try {
    const data = await api('catalog?refresh=1');
    if (!sameForm()) return;
    state.models = data.models || [];
    state.agyAcp = data.agyAcp || null;
    state.defaults = data.defaults || null;
    updateCreateCatalog(form);
  } catch (error) {
    // 失败只写这张表单的反馈行；表单本身不动，用户填的内容还在。
    if (!sameForm()) return;
    if (feedback) feedback.textContent = error.message;
  } finally {
    if (sameForm()) {
      state.catalogReading = false;
      if (button) {
        button.disabled = false;
        button.textContent = '重新读取模型';
      }
    } else if (request === state.catalogRequest) {
      // 表单已经离开这页：只收掉自己的在途标记，不碰后来那张表单的状态。
      state.catalogReading = false;
    }
  }
}

// 两种表单都只更新选项，目录暂缺时保留已有值。
function syncModelControls(modelSelect, effortSelect, preferred = '') {
  const selected = modelSelect.value;
  modelSelect.innerHTML = modelOptions(selected || preferred);
  // 掉线模型保留显式选项，不静默换成目录里的第一个。
  if (selected && ![...modelSelect.options].some((option) => option.value === selected)) {
    modelSelect.insertAdjacentHTML('afterbegin',
      `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)}（当前配置，目录未加载）</option>`);
  }
  if (selected) modelSelect.value = selected;
  const model = modelSelect.value;
  const effort = selected ? effortSelect.value : modelInfo(model).defaultEffort || '';
  effortSelect.innerHTML = effortOptions(model, effort);
  if (effort && ![...effortSelect.options].some((option) => option.value === effort)) {
    effortSelect.insertAdjacentHTML('afterbegin',
      `<option value="${escapeHtml(effort)}" selected>${escapeHtml(effort)}（当前配置）</option>`);
  }
  effortSelect.value = effort;
}

function updateWorkflowCatalog() {
  syncModelControls(host.querySelector('[data-wf-coordinator-model]'), host.querySelector('[data-wf-coordinator-effort]'));
  syncModelControls(host.querySelector('[data-wf-executor-model]'), host.querySelector('[data-wf-executor-effort]'));
  for (const card of host.querySelectorAll('[data-step-id]')) {
    syncModelControls(card.querySelector('[data-step-model]'), card.querySelector('[data-step-effort]'));
  }
  // 托盘和计数跟着目录走；展开外壳不重建，用户展开和搜索词都还在。
  const tray = host.querySelector('[data-wf-tray]');
  if (tray) {
    tray.querySelectorAll('[data-wf-chip]').forEach((chip) => chip.remove());
    tray.insertAdjacentHTML('beforeend', state.models.map(modelChip).join(''));
    const search = tray.querySelector('[data-wf-tray-search]');
    const term = search?.value.trim().toLowerCase() || '';
    tray.querySelectorAll('[data-wf-tray-key]').forEach((chip) => {
      chip.hidden = Boolean(term) && !chip.dataset.wfTrayKey.includes(term);
    });
  }
  const count = host.querySelector('[data-wf-tray-wrap] summary small');
  if (count) count.textContent = state.models.length + ' 个可用，展开后拖动或点击';
}

async function refreshWorkflowCatalog(button) {
  const workflowId = state.workflow?.id;
  if (!workflowId || state.catalogReading) return;
  const mine = generation;
  const currentHost = host;
  const request = ++state.catalogRequest;
  state.catalogReading = true;
  const samePage = () => request === state.catalogRequest && mine === generation && currentHost === host
    && Boolean(currentHost?.isConnected) && state.workflow?.id === workflowId;
  if (button) {
    button.disabled = true;
    button.textContent = '读取中…';
  }
  try {
    // 与新建页同一个契约：只读目录，不重跑 bootstrap。
    const data = await api('catalog?refresh=1');
    if (!samePage()) return;
    state.models = data.models || [];
    state.agyAcp = data.agyAcp || null;
    state.defaults = data.defaults || null;
    updateWorkflowCatalog();
  } catch (error) {
    // 失败只落在设置附近，草稿和编辑页不动；按钮恢复即可重试。
    if (samePage()) setFeedback(error.message, 'plan');
  } finally {
    if (samePage()) state.catalogReading = false;
    if (button) {
      button.disabled = false;
      button.textContent = '刷新模型';
    }
  }
}

function render() {
  // 整页重绘会换掉运行详情的 DOM，先释放挂在旧容器上的图实例。
  destroyRunGraph();
  const workflow = state.workflow;
  const coordinator = modelInfo(workflow.coordinator.model);
  const executor = modelInfo(workflow.executor.model);
  const threadId = workflow.coordinator.threadId;
  const hasUser = state.chat?.messages?.some((message) => message.role === 'user');
  const busy = state.chatBusy;
  const running = ACTIVE_RUN.has(state.run?.status);
  // 状态先看已打开的运行详情，再落回运行记录里最新一条：bootstrap 只带摘要，
  // 详情还没读回来时页头也不能写“未运行”。
  const latest = latestRun();
  const statusText = latest ? statusLabel(latest.status) : '未运行';
  const statusTone = latest ? statusClass(latest.status) : '';
  const statusLabelText = latest && latest.status === 'running' && state.run?.progress
    ? statusText + ' · ' + state.run.progress.done + '/' + state.run.progress.total + ' 步'
    : statusText;
  // 页头只放当前状态、明确主操作和切流；保存/新建/删除属于次要操作，
  // 和模型、执行设置一起收进下面的工具行，主体先交给流程图。
  const primary = running
    ? '<button class="wf-btn wf-btn-stop" data-wf-stop>' + icon('stop') + '停止执行</button>'
    : '<button class="wf-btn wf-btn-primary" data-wf-run>' + icon('play') + '开始执行</button>';
  const planner = '<section class="panel wf-panel wf-planner"><div class="panel-head"><div><h3>Dot</h3><small>规划角色 · 只提交定义，不直接启动作业</small></div>'
    + '<div class="wf-actions"><span class="wf-tag">' + escapeHtml(harnessName(coordinator.harness)) + '</span><button data-wf-refresh-models>' + icon('refresh') + '刷新模型</button><button data-wf-reset-chat ' + (threadId ? '' : 'hidden') + '>重新开始</button></div></div>'
    + '<div class="wf-model-row"><label>规划模型<select data-wf-coordinator-model ' + (threadId ? 'disabled' : '') + '>' + modelOptions(coordinator.id) + '</select></label>'
    + '<label>思考强度<select data-wf-coordinator-effort>' + effortOptions(coordinator.id, workflow.coordinator.effort) + '</select></label></div>'
    + acpNotice()
    + '<div class="wf-thread" data-wf-thread></div>'
    + '<form class="wf-chat-form" data-wf-chat-form><textarea name="text" rows="3" aria-label="发给 Dot" placeholder="输入任务目标和验收标准" ' + (busy ? 'disabled' : '') + '></textarea>'
    + '<div class="wf-actions"><button type="button" data-wf-generate ' + (busy || !hasUser ? 'disabled' : '') + '>' + icon('spark') + '生成工作流</button>'
    + '<button class="primary" type="submit" ' + (busy ? 'disabled' : '') + '>' + icon('arrow') + '发送</button></div></form>'
    + '<p class="wf-feedback" data-wf-chat-feedback></p></section>';
  host.innerHTML = '<div class="wf-header"><div class="wf-header-main">'
    + '<h1>' + escapeHtml(workflow.title || '工作流') + '</h1>'
    + '<span class="wf-header-status"><span class="wf-dot ' + (statusTone === 'amber' ? 'live' : statusTone === 'green' ? 'ok' : statusTone === 'red' ? 'bad' : '') + '"></span>'
    + escapeHtml(statusText) + ' · <span data-wf-plan-summary>' + escapeHtml(summaryText(workflow, state.run?.progress)) + '</span></span></div>'
    + '<div class="wf-header-actions"><div class="wf-header-primary" data-wf-header-primary data-mode="' + (running ? 'stop' : 'run') + '">' + primary + '</div>'
    + '<div class="wf-picker"><select data-wf-picker aria-label="切换工作流">'
    + state.workflows.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === workflow.id ? 'selected' : ''}>${escapeHtml(item.title)}</option>`).join('')
    + '</select><button data-wf-new>' + icon('plus') + '新建</button><button class="wf-btn-quiet wf-danger" data-wf-delete aria-label="删除工作流" title="删除工作流">' + icon('trash') + '</button></div>'
    + '</div></div>'
    + workflowViews(true) + '<div class="wf-layout" data-wf-view-panel="studio">'
    + '<section class="panel wf-panel wf-plan-panel">'
    + '<div class="wf-plan-head"><h2>流程</h2><div class="wf-actions"><button data-wf-apply ' + (state.chat?.plan ? '' : 'hidden') + '>' + icon('check') + '应用计划</button>'
    + '<button data-wf-save>' + icon('save') + '保存</button></div></div>'
    + '<div class="wf-graph-board" data-wf-plan-graph></div>'
    + '<div class="wf-steps" data-wf-steps></div>'
    + '<div class="wf-plan-tools"><button data-wf-add-step>' + icon('plus') + '添加步骤</button><span class="wf-run-note" data-wf-run-status>' + (state.run ? escapeHtml(statusLabel(state.run.status)) : '尚未运行') + '</span></div>'
    + '<details class="wf-tray-wrap wf-execution-options"><summary><span>执行设置</span></summary>'
    + '<div class="wf-model-row"><label>默认执行模型<select data-wf-executor-model>' + modelOptions(executor.id) + '</select></label>'
    + '<label>执行思考强度<select data-wf-executor-effort>' + effortOptions(executor.id, workflow.executor.effort) + '</select></label>'
    + '<label>权限<select data-wf-permission><option value="auto" ' + (workflow.permission !== 'full' ? 'selected' : '') + '>自动审批</option><option value="full" ' + (workflow.permission === 'full' ? 'selected' : '') + '>完全访问（谨慎）</option></select></label></div></details>'
    + '<details class="wf-tray-wrap" data-wf-tray-wrap><summary><span>选择执行模型</span><small>' + state.models.length + ' 个可用，展开后拖动或点击</small></summary>'
    + '<div class="wf-tray" data-wf-tray><label class="wf-tray-search">搜索<input type="search" data-wf-tray-search placeholder="模型名或 Harness" aria-label="搜索执行模型"></label>'
    + state.models.map(modelChip).join('')
    + '</div></details><div class="wf-run-bar"><label class="wf-field">本次权限<select data-wf-run-permission><option value="auto" ' + (workflow.permission !== 'full' ? 'selected' : '') + '>自动审批</option><option value="full" ' + (workflow.permission === 'full' ? 'selected' : '') + '>完全访问</option></select></label>'
    + '<p class="wf-feedback" data-wf-feedback></p></div></section>' + planner + '</div>'
    + '<section class="panel wf-runs-panel" data-wf-view-panel="runs" hidden><div class="panel-head"><h2>运行记录</h2><button data-wf-runs-refresh>' + icon('refresh') + '刷新</button></div>'
    + '<div class="wf-runs-grid"><div class="wf-run-list" data-wf-runs></div><div class="wf-run-detail" data-wf-run-detail></div></div></section>'
    + nativeWorkflowPanel();
  selectWorkflowView(state.view);
  renderSteps();
  renderChat();
  renderRunsList();
  renderRunDetail();
  syncSubmitButtons();
}

/** 页头摘要：执行中显示真实进度，否则显示计划步数，模型与 Harness 只写一次。 */
function summaryText(workflow, progress = null) {
  const steps = workflow.definition?.steps || [];
  const executor = modelInfo(workflow.executor.model);
  const scope = progress?.total ? progress.done + '/' + progress.total + ' 步' : steps.length + ' 步';
  return scope + ' · ' + executor.label + ' · ' + harnessName(executor.harness);
}

function renderSteps() {
  const target = host.querySelector('[data-wf-steps]');
  if (!target) return;
  const workflow = state.workflow;
  const definition = workflow.definition || {steps: []};
  const steps = definition.steps || [];
  if (!steps.length) {
    selectedStepId = '';
    target.innerHTML = '<p class="wf-empty">还没有步骤。和 Dot 对话后点“生成工作流”，或手动添加一步。</p>';
  } else {
    if (!steps.some((step) => step.id === selectedStepId)) selectedStepId = steps[0].id;
    target.innerHTML = steps.map((step, index) => {
      const model = step.model || workflow.executor.model;
      const first = index === 0, last = index === steps.length - 1;
      return '<article class="wf-step" data-step-id="' + escapeHtml(step.id) + '" data-step-index="' + index + '"'
        + (step.id === selectedStepId ? '' : ' hidden') + '>'
        // 一张卡一次只显示一步，卡内拖柄没有可落点；排序走上方可见的步骤图，
        // 键盘和触屏用这组按钮。
        + '<div class="wf-step-head"><span class="wf-step-no">' + String(index + 1).padStart(2, '0') + '</span>'
        + '<input class="wf-step-title" data-step-title value="' + escapeHtml(step.title || '') + '" maxlength="120" aria-label="步骤标题">'
        + '<span class="wf-step-tools"><button data-wf-step-up title="上移" aria-label="上移" ' + (first ? 'disabled' : '') + '>↑</button>'
        + '<button data-wf-step-down title="下移" aria-label="下移" ' + (last ? 'disabled' : '') + '>↓</button>'
        + '<button class="wf-danger" data-wf-step-remove title="删除" aria-label="删除">×</button></span></div>'
        + '<label class="wf-field">任务<textarea data-step-instruction rows="3" placeholder="这一步具体做什么">' + escapeHtml(step.instruction || '') + '</textarea></label>'
        + '<label class="wf-field">验收标准<input data-step-acceptance value="' + escapeHtml(step.acceptance || '') + '" placeholder="怎样算完成" maxlength="4000"></label>'
        + '<div class="wf-step-model-row"><label class="wf-field">执行模型<select data-step-model>' + modelOptions(model) + '</select></label>'
        + '<label class="wf-field">思考强度<select data-step-effort>' + effortOptions(model, step.effort || '') + '</select></label></div></article>';
    }).join('');
  }
  renderPlanGraph(steps);
  const summary = host.querySelector('[data-wf-plan-summary]');
  if (summary) summary.textContent = summaryText(workflow);
}

function renderPlanGraph(steps) {
  const target = host?.querySelector('[data-wf-plan-graph]');
  if (!target) return;
  const left = target.querySelector('.wf-graph')?.scrollLeft || 0;
  // 拖动后焦点落在被拖的节点上：重绘会替换 DOM，先把焦点目标记下来再恢复。
  const focused = target.contains(document.activeElement) ? document.activeElement.dataset.wfGraphStep : '';
  target.innerHTML = planGraph(steps, selectedStepId);
  const graph = target.querySelector('.wf-graph');
  if (graph) graph.scrollLeft = left;
  if (focused) target.querySelector('[data-wf-graph-step="' + CSS.escape(focused) + '"]')?.focus({preventScroll: true});
}

function selectPlanStep(id) {
  selectedStepId = id;
  for (const card of host.querySelectorAll('[data-step-id]')) {
    card.hidden = card.dataset.stepId !== id;
    card.classList.toggle('is-selected', !card.hidden);
  }
  for (const button of host.querySelectorAll('[data-wf-graph-step]')) {
    button.setAttribute('aria-pressed', String(button.dataset.wfGraphStep === id));
  }
}

function nativePhaseKey(runId, phase, index) {
  return runId + '::' + (phase || '#' + index);
}

function nativePhaseGroups(run) {
  const groups = new Map((run.phases || []).map((name) => [name, []]));
  for (const node of run.nodes || []) {
    const phase = node.phase || '';
    if (!groups.has(phase)) groups.set(phase, []);
    groups.get(phase).push(node);
  }
  return groups;
}

function phaseNeedsAttention(steps) {
  return steps.some((node) => ACTIVE_NODE.has(node.status) || ATTENTION_NODE.has(node.status));
}

function renderNativeRuns() {
  const list = host?.querySelector('[data-wf-native-list]');
  const detail = host?.querySelector('[data-wf-native-detail]');
  if (!list || !detail) return;
  const rows = state.nativeRuns || [];
  list.innerHTML = rows.map((run) => `<button type="button" class="wf-run-item" data-wf-native-run="${escapeHtml(run.id)}"
    aria-current="${run.id === state.nativeRun?.id}"><strong>${escapeHtml(run.name)}</strong>
    <small>${escapeHtml(formatTime(run.createdAt))}</small>${statusTag(run.status)}</button>`).join('')
    || '<p class="wf-empty">' + (state.nativeRuns === null ? '正在读取…' : '暂无运行记录') + '</p>';
  const run = state.nativeRun;
  const notice = state.nativeError
    ? '<p class="notice" role="alert">' + escapeHtml(state.nativeError) + '</p>'
    : '';
  if (!run) { detail.innerHTML = notice; return; }
  const nodes = run.nodes || [];
  const groups = nativePhaseGroups(run);
  const progress = run.progress;
  // 展开状态按「运行 + 阶段名」记，刷新同一条运行时阶段顺序变化也不会错位。
  // 用户没点过的阶段按当前数据推默认值：有运行中或失败的步骤就展开。
  // 阶段名是稳定键，不落在 DOM 属性上：HTML 属性会把分隔符之类的字符
  // 归一化，点击时按运行和阶段名重新算，才不会读错别人的展开状态。
  const isOpen = (phase, index, steps) => {
    const stored = state.nativePhaseOpen[nativePhaseKey(run.id, phase, index)];
    return stored === undefined ? phaseNeedsAttention(steps) : stored;
  };
  // 页面滚动在窗口上，不是详情块自己；重绘前后同步取回，用户停下来看的位置不动。
  const page = document.scrollingElement;
  const pageScroll = page?.scrollTop || 0;
  detail.innerHTML = notice + '<div class="wf-run-head"><h3>' + escapeHtml(run.name) + '</h3>' + statusTag(run.status)
    + (progress?.total ? '<small>' + progress.done + '/' + progress.total + ' 步</small>' : '') + '</div>'
    + (run.error ? '<p class="notice" role="alert">' + escapeHtml(run.error) + '</p>' : '')
    + '<ol class="wf-phase-graph" aria-label="执行阶段">'
    + [...groups].map(([phase, steps], index) => {
      const label = phase || (groups.size === 1 ? '步骤记录' : '未归入阶段');
      return `<li class="${phase ? 'is-phase' : ''}"><details ${isOpen(phase, index, steps) ? 'open' : ''}
        data-wf-native-phase="${index}"><summary><strong>${escapeHtml(label)}</strong><small>${steps.length} 步</small></summary>`
        + '<ul class="wf-phase-nodes">' + steps.map((node) => `<li>
          <div><b>${escapeHtml(node.actor || ({ask: '子代理任务', 'world-run': '运行工具'}[node.kind]) || node.kind || '步骤')}</b>
          ${node.tokens > 0 ? '<small>' + Number(node.tokens).toLocaleString() + ' Token</small>' : ''}
          ${node.error ? '<small class="wf-feedback">' + escapeHtml(node.error) + '</small>' : ''}</div>
          ${statusTag(node.status)}</li>`).join('') + '</ul></details></li>';
    }).join('') + '</ol>'
    + (run.conclusion ? '<section class="wf-native-result"><h3>结论</h3><p>' + escapeHtml(run.conclusion) + '</p></section>' : '');
  if (page) page.scrollTop = pageScroll;
}

async function loadNativeRuns() {
  const current = state;
  const request = ++current.nativeRequest;
  current.nativeError = '';
  const refresh = host?.querySelector('[data-wf-native-refresh]');
  if (refresh) refresh.disabled = true;
  try {
    const data = await api('?limit=40', undefined, true);
    if (current !== state || request !== current.nativeRequest) return;
    current.nativeRuns = data.runs || [];
    const id = current.nativeRun?.id || current.nativeRuns[0]?.id;
    if (id) await openNativeRun(id);
    else { current.nativeRun = null; renderNativeRuns(); }
  } catch (error) {
    if (current !== state || request !== current.nativeRequest) return;
    current.nativeRuns ||= [];
    current.nativeError = error.message;
    renderNativeRuns();
  } finally {
    if (refresh) refresh.disabled = false;
  }
}

async function openNativeRun(id) {
  const current = state;
  const request = ++current.nativeRequest;
  try {
    const data = await api('/' + encodeURIComponent(id), undefined, true);
    if (current !== state || request !== current.nativeRequest) return;
    current.nativeError = '';
    current.nativeRun = data;
  } catch (error) {
    // 自动刷新失败时保留上一次读到的数据，只把错误挂出来。
    if (current !== state || request !== current.nativeRequest) return;
    current.nativeError = error.message;
  }
  renderNativeRuns();
}

function renderChat() {
  const thread = host?.querySelector('[data-wf-thread]');
  if (!thread) return;
  const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
  const savedScrollTop = thread.scrollTop;
  const chat = state.chat;
  const messages = chat?.messages || [];
  // 读失败留在协调器区：对话区顶部挂错误和重试，下面仍是上次读到的消息；
  // 还没读到过对话时只留这块局部错误，不冒充“还没有对话”。
  const errorHtml = state.chatError
    ? '<p class="notice" role="alert" data-wf-chat-error>' + escapeHtml(state.chatError)
      + '</p><button type="button" data-wf-chat-retry>重试</button>'
    : '';
  let bodyHtmls;
  if (!messages.length) {
    if (state.chatError) bodyHtmls = [];
    else if (state.chatReading) bodyHtmls = ['<p class="wf-empty" role="status">正在读取 Dot 的规划对话…</p>'];
    else bodyHtmls = ['<p class="wf-empty">还没有对话。告诉 Dot 你要完成什么；它会先问清范围，再生成可执行步骤。</p>'
      + '<div class="wf-actions">' + SUGGESTIONS.map((text) => '<button type="button" data-wf-suggest="' + escapeHtml(text) + '">' + escapeHtml(text) + '</button>').join('') + '</div>'];
  } else {
    // 双方消息都可以带 Markdown：用户输入同样走安全渲染，静态文本不预转义，
    // 由 renderMarkdown 统一处理转义与净化。
    bodyHtmls = messages.map((message) => message.role === 'user'
      ? '<div class="wf-msg user"><span class="wf-msg-label">你</span><div class="wf-msg-body wf-md">' + renderMarkdown(message.text) + '</div></div>'
      : '<div class="wf-msg assistant"><span class="wf-msg-label">Dot</span><div class="wf-msg-body">' + assistantHtml(message.text) + '</div></div>');
  }
  const approvals = approvalsHtml(chat?.approvals, 'chat');
  const statusHtml = chat?.status
    ? '<div class="wf-status-line"><span class="wf-dot ' + (['running', 'starting'].includes(chat.status) ? 'live' : ['error', 'failed', 'interrupted'].includes(chat.status) ? 'bad' : 'ok') + '"></span>'
      + escapeHtml(statusLabel(chat.status)) + (state.chatBusy ? ' · Dot 正在思考' : '') + '</div>'
    : '';
  const cached = thread.__wfChatRender || null;
  // 上次渲染的消息原样在前缀里时只动变化的块：已有消息节点不换，确认表单里
  // 正在输入的回答、文本选择和滚动都保住；消息被改写或清空才整块重建。
  const bodyExtendsCache = Boolean(cached && bodyHtmls.length >= cached.bodyHtmls.length
    && cached.bodyHtmls.every((html, index) => bodyHtmls[index] === html));
  if (cached && bodyExtendsCache) {
    const unchanged = cached.errorHtml === errorHtml && cached.bodyHtmls.length === bodyHtmls.length
      && cached.approvalsHtml === approvals && cached.statusHtml === statusHtml;
    if (unchanged) return;
    if (bodyHtmls.length > cached.bodyHtmls.length) {
      const added = bodyHtmls.slice(cached.bodyHtmls.length).join('');
      const tail = thread.querySelector('.wf-approvals') || thread.querySelector('.wf-status-line');
      if (added && tail) tail.insertAdjacentHTML('beforebegin', added);
      else if (added) thread.insertAdjacentHTML('beforeend', added);
    }
    if (cached.errorHtml !== errorHtml) {
      thread.querySelector('[data-wf-chat-error]')?.remove();
      thread.querySelector('[data-wf-chat-retry]')?.remove();
      if (errorHtml) thread.insertAdjacentHTML('afterbegin', errorHtml);
    }
    if (cached.approvalsHtml !== approvals) {
      thread.querySelector('.wf-approvals')?.remove();
      if (approvals) {
        const status = thread.querySelector('.wf-status-line');
        if (status) status.insertAdjacentHTML('beforebegin', approvals);
        else thread.insertAdjacentHTML('beforeend', approvals);
      }
    }
    if (cached.statusHtml !== statusHtml) {
      thread.querySelector('.wf-status-line')?.remove();
      if (statusHtml) thread.insertAdjacentHTML('beforeend', statusHtml);
    }
    thread.__wfChatRender = {errorHtml, bodyHtmls, approvalsHtml: approvals, statusHtml};
    // 只有本来就贴着底部时才跟随新内容；用户已滚上去看历史时保持位置，
    // 不能因为 Dot 还在忙就每拍把人拽回底部。
    if (nearBottom) thread.scrollTop = thread.scrollHeight;
    else thread.scrollTop = savedScrollTop;
    return;
  }
  thread.innerHTML = errorHtml + bodyHtmls.join('') + approvals + statusHtml;
  thread.__wfChatRender = {errorHtml, bodyHtmls, approvalsHtml: approvals, statusHtml};
  if (nearBottom) thread.scrollTop = thread.scrollHeight;
}

function chatPending() {
  return Boolean(chatSubmit && chatSubmit.target.mine === generation && state.workflow?.id === chatSubmit.target.id);
}

function chatTarget(workflow) {
  return {id: workflow.id, mine: generation, host};
}

function chatAlive(target) {
  return target.mine === generation && target.host === host && Boolean(target.host?.isConnected)
    && state.workflow?.id === target.id;
}

function cancelChatSubmit() {
  if (!chatSubmit) return;
  chatSubmit.cancelled = true;
  chatSubmit = null;
}

function updateChatButtons() {
  const busy = state.chatBusy || chatPending();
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
  if (apply) {
    apply.hidden = !state.chat?.plan;
    // 应用在途时按钮的锁由 syncSubmitButtons 管；这里保证两次调用不会互相放开。
    apply.disabled = busy || Boolean(state.workflow && submissions.has(state.workflow.id));
  }
  // 重新开始规划走的是同一把 chat 提交锁，按钮状态跟着一起锁。
  const reset = host?.querySelector('[data-wf-reset-chat]');
  if (reset) reset.disabled = busy;
}

async function refreshChat({resume = false} = {}) {
  const workflowId = state.workflow?.id;
  if (!workflowId) return;
  const mine = generation;
  const currentHost = host;
  const request = ++state.chatRequest;
  const samePage = () => request === state.chatRequest && mine === generation
    && currentHost === host && Boolean(currentHost?.isConnected) && state.workflow?.id === workflowId;
  state.chatReading = true;
  // 重试时先把上次的读错误收起来，读取中的状态才不会被旧错误盖住；
  // 对话本身留在 state.chat 里，读回来之前不闪空。
  if (state.chatError) {
    state.chatError = '';
    renderChat();
  }
  try {
    const chat = await api('chat?workflowId=' + encodeURIComponent(workflowId));
    if (!samePage()) return;
    state.chat = chat;
    state.chatError = '';
    if (resume && !activeChatPoll && ACTIVE_RUN.has(chat.status)) startChatPoll();
  } catch (error) {
    // 读失败只落在协调器区：同一条流保留上次读到的对话，未发送的输入在
    // 表单里原样留着，编排步骤和运行记录不受影响。
    if (!samePage()) return;
    state.chatError = error.message;
  } finally {
    if (samePage()) {
      state.chatReading = false;
      renderChat();
      updateChatButtons();
    }
  }
}

function startChatPoll() {
  stopChatPoll();
  const poll = {target: chatTarget(state.workflow), startedAt: Date.now(), idleTicks: 0, reading: false};
  activeChatPoll = poll;
  state.chatBusy = true;
  updateChatButtons();
  renderChat();
  timers.chat = setInterval(() => void pollChat(poll), 1200);
  setTimeout(() => void pollChat(poll), 450);
}

function stopChatPoll() {
  if (timers.chat) clearInterval(timers.chat);
  timers.chat = null;
  activeChatPoll = null;
  state.chatBusy = false;
  updateChatButtons();
  renderChat();
}

async function pollChat(poll) {
  // 页面隐藏时不发新请求：节拍已停，这里挡住 450ms 那次首轮和手动触发；
  // 恢复可见时 resumePolls 会立刻补一次。
  if (isDocumentHidden()) return;
  if (activeChatPoll !== poll || poll.reading || state.chatReading) return;
  if (!chatAlive(poll.target)) { stopChatPoll(); return; }
  poll.reading = true;
  const request = ++state.chatRequest;
  const current = () => activeChatPoll === poll && request === state.chatRequest && chatAlive(poll.target);
  try {
    const chat = await api('chat?workflowId=' + encodeURIComponent(poll.target.id));
    if (!current()) return;
    state.chat = chat;
    state.chatError = '';
    renderChat();
    const terminal = ['idle', 'completed', 'error', 'failed', 'interrupted', 'command_unknown'].includes(chat.status);
    poll.idleTicks = terminal ? poll.idleTicks + 1 : 0;
    const timedOut = Date.now() - poll.startedAt > 180000;
    if (poll.idleTicks >= 2 || timedOut) {
      stopChatPoll();
      if (timedOut && !chat.plan) {
        setFeedback('Dot 长时间没有结束，可以点“生成工作流”重试，或停止后刷新。', 'chat');
      }
    }
    updateChatButtons();
  } catch (error) {
    if (!current()) return;
    // 轮询也是一种读失败：同样留在协调器区，不混进提交反馈行。
    // stopChatPoll 里的重绘会把错误和上次读到的消息一起显示。
    state.chatError = error.message;
    stopChatPoll();
  } finally {
    poll.reading = false;
  }
}

// 发送消息和生成计划先保存设置，再向点击时所在的协调器发请求。
async function runChatAction(workflow, task) {
  const target = chatTarget(workflow);
  const current = {target, cancelled: false};
  chatSubmit = current;
  updateChatButtons();
  try {
    const saved = await saveSettings();
    if (current.cancelled || !saved || !chatAlive(target)) return;
    await task(target);
  } catch (error) {
    if (chatAlive(target)) setFeedback(error.message, 'chat');
  } finally {
    if (chatSubmit === current) {
      chatSubmit = null;
      updateChatButtons();
    }
  }
}

// 重新开始规划只换协调器会话：复用 chat 提交锁，回执只认点击时的工作流和页面，
// 不整页重绘，步骤与聊天输入草稿都留在原来的控件上。
async function resetPlanning() {
  const workflow = state.workflow;
  if (!workflow || state.chatBusy || chatPending()) return;
  if (!window.confirm('重新开始规划？当前规划对话会保留在历史中，但不再作为这个工作流的规划会话。')) return;
  const target = chatTarget(workflow);
  const current = {target, cancelled: false};
  chatSubmit = current;
  updateChatButtons();
  try {
    const saved = await api('workflows/reset-chat', {workflowId: target.id});
    if (!chatAlive(target)) return;
    stopChatPoll();
    state.workflow.coordinator = saved.coordinator;
    // 旧会话的读请求和对话都不再属于这条流：作废票据，按新会话重读。
    state.chatRequest++;
    state.chat = null;
    state.chatError = '';
    const modelSelect = host.querySelector('[data-wf-coordinator-model]');
    if (modelSelect) modelSelect.disabled = false;
    const reset = host.querySelector('[data-wf-reset-chat]');
    if (reset) reset.hidden = true;
    renderChat();
    setFeedback('已重置规划会话。', 'chat');
    void refreshChat();
  } catch (error) {
    if (chatAlive(target)) setFeedback(error.message, 'chat');
  } finally {
    if (chatSubmit === current) {
      chatSubmit = null;
      updateChatButtons();
    }
  }
}

async function sendChat(text) {
  const workflow = state.workflow;
  const message = String(text ?? '').trim();
  if (!workflow || state.chatBusy || chatPending() || !message) return;
  setFeedback('', 'chat');
  await runChatAction(workflow, async (target) => {
    try {
      const result = await api('workflows/chat', {
        workflowId: target.id, text: message,
        requestId: 'wf-chat-' + crypto.randomUUID(),
      });
      if (!chatAlive(target)) return;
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
      if (chatAlive(target)) setFeedback(error.message, 'chat');
    }
  });
}

async function generatePlan() {
  const workflow = state.workflow;
  if (!workflow || state.chatBusy || chatPending()) return;
  if (!state.chat?.messages?.some((message) => message.role === 'user')) {
    setFeedback('先和 Dot 说明需求，再生成工作流。', 'chat');
    return;
  }
  setFeedback('', 'chat');
  await runChatAction(workflow, async (target) => {
    try {
      await api('workflows/generate', {workflowId: target.id, requestId: 'wf-gen-' + crypto.randomUUID()});
      if (!chatAlive(target)) return;
      startChatPoll();
    } catch (error) {
      if (chatAlive(target)) setFeedback(error.message, 'chat');
    }
  });
}

async function applyPlan() {
  const workflow = state.workflow;
  const plan = state.chat?.plan;
  if (!workflow || !plan || state.chatBusy || chatPending()) return;
  const workflowId = workflow.id;
  // 应用计划和保存/开始共用同一条流的提交锁：一次在途只发一个 apply，
  // 等待期间保存和开始也不会拿页面上的旧定义交叉覆盖这条流。
  if (submissions.has(workflowId)) return;
  const currentHost = host;
  const mine = generation;
  let savedResolve;
  const savedDone = new Promise((resolve) => { savedResolve = resolve; });
  const submission = {workflowId, run: false, apply: true, cancelled: false, stage: 'applying', promise: null, savedDone};
  const alive = () => !submission.cancelled && mine === generation && currentHost === host && currentHost.isConnected
    && state.workflow?.id === workflowId;
  submissions.set(workflowId, submission);
  syncSubmitButtons();
  submission.promise = (async () => {
    try {
      // 应用的是点击时看到的计划：切流或重新生成后，旧计划不再写进别的流。
      const saved = await api('workflows/apply', {workflowId, definition: plan});
      if (!alive()) return null;
      // 回执会重绘整页，输入框随之重建。重绘前取此刻（不是点击时）的草稿
      // 和光标，等待期间继续输入的句子不会被旧副本盖掉。
      const textarea = host.querySelector('[data-wf-chat-form] textarea');
      const draft = textarea
        ? {value: textarea.value, focused: document.activeElement === textarea, start: textarea.selectionStart, end: textarea.selectionEnd}
        : null;
      state.workflow = saved;
      updateWorkflowInList(saved);
      render();
      const restored = host.querySelector('[data-wf-chat-form] textarea');
      if (restored && draft) {
        restored.value = draft.value;
        if (draft.focused) {
          restored.focus({preventScroll: true});
          restored.setSelectionRange(draft.start, draft.end);
        }
      }
      setFeedback('计划已应用到步骤，可拖动调整或直接执行。', 'plan');
      return saved;
    } catch (error) {
      // 失败只解锁，不重绘：输入框还是用户正在编辑的那个，稿子原样留着。
      if (alive()) setFeedback(error.message, 'plan');
      return null;
    } finally {
      savedResolve();
      if (submissions.get(workflowId) === submission) submissions.delete(workflowId);
      syncSubmitButtons();
    }
  })();
  return submission.promise;
}

function collectDefinition(workflow) {
  const original = new Map((workflow.definition?.steps || []).map((step) => [step.id, step]));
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
      ...(original.get(card.dataset.stepId)?.parallelGroup ? {parallelGroup:original.get(card.dataset.stepId).parallelGroup} : {}),
    };
  });
  if (!steps.length) throw Error('工作流还没有步骤');
  const empty = steps.findIndex((step) => !step.instruction);
  if (empty >= 0) throw Error('第 ' + (empty + 1) + ' 步还没有任务内容');
  const definition = workflow.definition || {};
  return {
    version: 1, title: definition.title || workflow.title || '工作流',
    goal: definition.goal || workflow.goal || '', steps,
  };
}

function formValue(selector) {
  return host.querySelector(selector)?.value ?? '';
}

function captureSettings(workflow) {
  const coordinatorModel = formValue('[data-wf-coordinator-model]') || workflow.coordinator.model;
  const executorModel = formValue('[data-wf-executor-model]') || workflow.executor.model;
  const coordinatorKnown = state.models.some((model) => model.id === coordinatorModel);
  const executorKnown = state.models.some((model) => model.id === executorModel);
  return {
    coordinatorModel,
    coordinatorEffort: coordinatorKnown ? formValue('[data-wf-coordinator-effort]') : workflow.coordinator.effort,
    executorModel,
    executorEffort: executorKnown ? formValue('[data-wf-executor-effort]') : workflow.executor.effort,
    permission: formValue('[data-wf-permission]') || workflow.permission,
  };
}

async function saveSettings() {
  const workflow = state.workflow;
  if (!workflow) return;
  const mine = generation;
  const currentHost = host;
  const samePage = () => mine === generation && currentHost === host && Boolean(currentHost?.isConnected)
    && state.workflow?.id === workflow.id;
  // chat 的“仅设置”保存等正在进行的一次提交落地，避免两次保存互相覆盖。
  // 那次提交被切流作废时不必再补一次只含设置的保存。
  const pending = submissions.get(workflow.id);
  if (pending) {
    await pending.savedDone;
    if (pending.cancelled || !samePage()) return;
  }
  const saved = await api('workflows/save', {id: workflow.id, ...captureSettings(workflow)});
  // 切流、离页或切回同 ID 但页面已重载：这次设置回执不落到当前页面。
  if (!samePage()) return;
  state.workflow.coordinator = saved.coordinator;
  state.workflow.executor = saved.executor;
  state.workflow.permission = saved.permission;
  updateWorkflowInList({...state.workflow, ...saved, definition: state.workflow.definition});
  return saved;
}

// 保存与开始执行共用一次提交：点击时把工作流 ID、定义、设置和本次权限定下来，
// 校验通过后写一条 workflows/save。await 之后不再读全局 state 或表单，避免
// 用户切走以后旧回执落到新页面上。
async function submitWorkflow({run = false} = {}) {
  const workflow = state.workflow;
  if (!workflow) return null;
  const workflowId = workflow.id;
  const currentHost = host;
  const mine = generation;
  if (submissions.has(workflowId)) return null;
  setFeedback('', 'plan');
  let settings, definition, permission = 'auto';
  try {
    settings = captureSettings(workflow);
    definition = collectDefinition(workflow);
    if (run) permission = formValue('[data-wf-run-permission]') || 'auto';
  } catch (error) {
    setFeedback(error.message, 'plan');
    return null;
  }
  // chat 只需要设置落盘，不等这条提交后续的启动；用单独的完成信号等保存阶段。
  let savedResolve;
  const savedDone = new Promise((resolve) => { savedResolve = resolve; });
  const submission = {workflowId, run, cancelled: false, stage: 'saving', promise: null, savedDone};
  const alive = () => !submission.cancelled && mine === generation && currentHost === host && currentHost.isConnected
    && state.workflow?.id === workflowId;
  submissions.set(workflowId, submission);
  syncSubmitButtons();
  submission.promise = (async () => {
    try {
      const saved = await api('workflows/save', {
        id: workflowId, ...settings, definition, title: definition.title, goal: definition.goal,
      });
      // 切流期间返回的保存回执只确认旧工作流已落盘，不碰当前页面。
      if (!alive()) return null;
      state.workflow = {...saved, definition};
      updateWorkflowInList(state.workflow);
      setFeedback('已保存 ' + definition.steps.length + ' 个步骤。', 'plan');
      savedResolve();
      if (!run) return saved;
      submission.stage = 'starting';
      syncSubmitButtons();
      // 请求一旦发出就照常归属点击时的工作流；只有上面的保存阶段可被切流取消。
      const started = await api('runs/start', {workflowId, permission});
      if (!alive()) return null;
      state.runRequest++;
      state.runPendingId = '';
      state.runError = '';
      state.runErrorId = '';
      state.run = started;
      state.runNode = '';
      renderRunDetail();
      renderRunsList();
      selectWorkflowView('runs');
      startRunPoll();
      void refreshRuns();
      setFeedback('', 'plan');
      return started;
    } catch (error) {
      if (alive()) setFeedback(error.message, 'plan');
      return null;
    } finally {
      savedResolve();
      if (submissions.get(workflowId) === submission) submissions.delete(workflowId);
      syncSubmitButtons();
    }
  })();
  return submission.promise;
}

/**
 * 这个页面当前的运行：已打开的详情优先，其次列表里仍在跑的，最后是最新一条。
 * 页头状态和主操作都从这里取，收起详情时不会一边显示执行中、一边给出开始按钮。
 */
function latestRun() {
  const runs = state.runs || [];
  return state.run || runs.find((run) => ACTIVE_RUN.has(run.status)) || runs[0] || null;
}

function syncSubmitButtons() {
  const workflow = state.workflow;
  const busy = workflow ? submissions.get(workflow.id) : null;
  const save = host?.querySelector('[data-wf-save]');
  if (save) {
    save.disabled = Boolean(busy);
    setCachedHtml(save, icon('save') + (busy && !busy.run && !busy.apply ? '保存中…' : '保存'));
  }
  const start = host?.querySelector('[data-wf-run]');
  if (start) {
    start.disabled = Boolean(busy);
    setCachedHtml(start, busy?.run
      ? (busy.stage === 'starting' ? icon('play') + '启动中…' : icon('save') + '保存中…')
      : icon('play') + '开始执行');
  }
  // 应用在途时它自己也锁住：同一份旧定义不能连发两次。
  const apply = host?.querySelector('[data-wf-apply]');
  if (apply) {
    apply.disabled = Boolean(busy || state.chatBusy || chatPending());
    setCachedHtml(apply, icon('check') + (busy?.apply ? '应用中…' : '应用计划'));
  }
  syncPrimaryAction();
}

/**
 * 页头主操作是“开始执行”和“停止执行”的唯一入口：运行进行中换成停止，
 * 运行结束后换回开始；提交在途时同一个按钮显示当前阶段。
 */
function syncPrimaryAction() {
  const slot = host?.querySelector('[data-wf-header-primary]');
  if (!slot) return;
  const workflow = state.workflow;
  const busy = workflow ? submissions.get(workflow.id) : null;
  const current = latestRun();
  const running = Boolean(current && ACTIVE_RUN.has(current.status));
  const mode = running ? 'stop' : 'run';
  if (slot.dataset.mode !== mode) {
    slot.dataset.mode = mode;
    slot.innerHTML = running
      ? '<button class="wf-btn wf-btn-stop" data-wf-stop>' + icon('stop') + '停止执行</button>'
      : '<button class="wf-btn wf-btn-primary" data-wf-run>' + icon('play') + '开始执行</button>';
    return;
  }
  if (running) {
    const stop = slot.querySelector('[data-wf-stop]');
    if (stop) stop.disabled = false;
    return;
  }
  const start = slot.querySelector('[data-wf-run]');
  if (!start) return;
  start.disabled = Boolean(busy);
  setCachedHtml(start, busy?.run
    ? (busy.stage === 'starting' ? icon('play') + '启动中…' : icon('save') + '保存中…')
    : icon('play') + '开始执行');
}

function cancelSubmissions() {
  // 只标作废、不摘锁：离开这条流时取消尚未发出的启动，迟到的回执也不落地；
  // 锁留到请求自己在 finally 释放，切回来时不会与还没回来的保存并发写同一条流。
  for (const submission of submissions.values()) submission.cancelled = true;
}

function cancelPageActions() {
  // 协调器动作也属于这个页面生命周期：保存阶段没结束时切走，请求不再发出。
  cancelSubmissions();
  cancelChatSubmit();
}

async function saveDefinition() {
  return submitWorkflow({run: false});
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
  const workflowId = state.workflow?.id;
  if (!workflowId) return;
  const mine = generation;
  const targetHost = host;
  const request = ++state.runsRequest;
  const samePage = () => request === state.runsRequest && mine === generation
    && targetHost === host && Boolean(targetHost?.isConnected) && state.workflow?.id === workflowId;
  try {
    const data = await api('runs?workflowId=' + encodeURIComponent(workflowId));
    // 切流后才回来的旧列表属于上一条工作流，不能盖掉新流已经显示的记录。
    if (!samePage()) return;
    state.runs = data.runs || [];
    state.runsError = '';
    renderRunsList();
  } catch (error) {
    // 保留已显示的列表，只把读取失败挂出来；旧页面的失败不打扰新页面。
    if (!samePage()) return;
    state.runsError = error.message;
    renderRunsList();
  }
}

function renderRunsList() {
  const target = host?.querySelector('[data-wf-runs]');
  if (!target) return;
  const notice = state.runsError
    ? '<p class="wf-feedback" role="alert">' + escapeHtml(state.runsError) + '</p>'
    : '';
  const html = !state.runs.length
    ? notice || '<p class="wf-empty">还没有运行记录。</p>'
    : notice + state.runs.map((run) => {
      const pending = run.id === state.runPendingId;
      const failed = run.id === state.runErrorId && state.runError;
      return '<button class="wf-run-item" data-wf-run-open="' + escapeHtml(run.id) + '" aria-current="' + String(run.id === state.run?.id) + '"'
        + ' aria-busy="' + String(Boolean(pending)) + '">'
        + '<span>' + statusTag(run.status) + ' <b>' + escapeHtml(run.goal || '运行') + '</b></span>'
        + '<small>' + escapeHtml(formatTime(run.createdAt)) + (run.finishedAt ? ' · 结束 ' + escapeHtml(formatTime(run.finishedAt)) : '')
        + (pending ? ' · 读取中' : failed ? ' · 读取失败' : '') + '</small></button>';
    }).join('');
  // 轮询每拍都会走到这里：内容没变就不换列表节点，焦点和列表滚动原样留着。
  if (target.__wfRunsHtml === html) return;
  target.__wfRunsHtml = html;
  target.innerHTML = html;
}

/** 运行里与本步骤有关的真实消息条数；只数后端给的 messages，不从状态推断。 */
function nodeMessageCount(run, nodeId) {
  return (run?.messages || []).filter((message) => message?.from === nodeId || message?.to === nodeId).length;
}

// 运行详情只写这一步的结论：状态、谁在做、验收、错误和折叠的原始输出。
// 正文按 Markdown 渲染，节点名用后端记录的真实标题。
function nodeHtml(node, run) {
  const active = ['running', 'waiting_approval'].includes(node.status);
  // uncertain 的原请求可能已经在网关执行，重试会先回读同一回执；这里给出
  // 入口而不是让用户只能新建运行。
  const canRetry = ['failed', 'stopped', 'skipped', 'uncertain'].includes(node.status) && !ACTIVE_RUN.has(run.status);
  const info = modelInfo(node.model);
  const messages = nodeMessageCount(run, node.nodeId);
  // 当前在做什么先用后端记录的真实 activity；没有记录时才回退到状态合成行，
  // 不拿“执行中…”冒充具体活动。
  const activity = node.activity ? '正在：' + node.activity
    : node.status === 'running' ? '执行中…'
      : node.status === 'waiting_approval' ? '等待确认权限'
        : '';
  return '<div class="wf-node" data-status="' + escapeHtml(node.status) + '"><div class="wf-node-head"><b>' + node.ordinal + '. ' + escapeHtml(node.title) + '</b>'
    + statusTag(node.status) + (activity ? '<span class="wf-node-meta wf-node-live">' + escapeHtml(activity) + '</span>' : '')
    + '<span class="wf-node-meta">' + escapeHtml(info.label) + ' · ' + escapeHtml(harnessName(info.harness)) + (node.effort ? ' · ' + escapeHtml(node.effort) : '') + '</span>'
    + (messages ? '<span class="wf-node-meta">' + messages + ' 条消息</span>' : '') + '</div>'
    + (node.acceptance ? '<span class="wf-node-meta">验收：' + escapeHtml(node.acceptance) + '</span>' : '')
    + (node.instruction ? '<details><summary>任务说明</summary><div class="wf-md">' + renderMarkdown(node.instruction) + '</div></details>' : '')
    + (node.error ? '<div class="wf-md wf-node-error">' + renderMarkdown(node.error) + '</div>' : '')
    + (node.output ? '<details><summary>查看输出</summary><div class="wf-md">' + renderMarkdown(node.output) + '</div></details>' : '')
    + (node.status === 'uncertain' ? '<span class="wf-node-meta">原请求保留，重试会先核对回执，不会直接重发。</span>' : '')
    + ((canRetry || node.threadId) ? '<div>'
      + (node.threadId ? '<button data-wf-open-session="' + escapeHtml(node.nodeId) + '">打开会话</button> ' : '')
      + (canRetry ? '<button data-wf-retry-node="' + escapeHtml(node.nodeId) + '">' + (node.status === 'uncertain' ? '核对并继续' : '重试此步') + '</button>' : '')
      + '</div>' : '')
    + '</div>';
}

/** 首屏进度条：完成数用后端 progress，不按节点顺序猜。 */
function runProgressHtml(run, progress) {
  const total = Number(progress?.total) || 0;
  const done = Number(progress?.done) || 0;
  if (!total) return '';
  const failed = (run.nodes || []).filter((node) => node.status === 'failed').length;
  const pct = Math.round((done / total) * 100);
  return '<div class="wf-run-progress" role="group" aria-label="运行进度">'
    + '<div class="wf-run-bar-track"><span style="width:' + pct + '%"></span></div>'
    + '<span class="wf-node-meta">' + done + '/' + total + ' 步' + (failed ? ' · ' + failed + ' 步失败' : '') + '</span></div>';
}

/** 首屏的“谁在做什么”：当前执行的步骤、它的 Harness 与模型。 */
function runActiveLine(run) {
  const nodes = run.nodes || [];
  const active = nodes.find((node) => node.nodeId === run.activeNodeId)
    || nodes.find((node) => ['running', 'waiting_approval'].includes(node.status));
  if (!active) {
    if (!ACTIVE_RUN.has(run.status)) return '';
    return '<span class="wf-node-meta">还没有步骤开始</span>';
  }
  const info = modelInfo(active.model);
  return '<span class="wf-node-meta wf-node-live">' + (active.status === 'waiting_approval' ? '等待确认：' : '正在执行：')
    + escapeHtml(active.title) + ' · ' + escapeHtml(harnessName(info.harness)) + ' · ' + escapeHtml(info.label)
    + (active.effort ? ' · ' + escapeHtml(active.effort) : '') + '</span>';
}

/**
 * 协作消息：后端记录的每条步骤间消息，一条一对真实节点名。消息正文按
 * Markdown 渲染，双方都可能带列表、代码和链接；空正文不占位。
 */
function runCollabItems(run) {
  const messages = Array.isArray(run.messages) ? run.messages : [];
  const nodes = new Map((run.nodes || []).map((node) => [node.nodeId, node]));
  const title = (id) => nodes.get(id)?.title || id || '未知步骤';
  return messages.map((message) => {
    const at = formatTime(message.createdAt);
    return '<li class="wf-collab-item"><div class="wf-msg-route"><b>' + escapeHtml(title(message.from))
      + '</b><span aria-hidden="true">' + icon('arrow') + '</span><b>' + escapeHtml(title(message.to)) + '</b>'
      + (at ? '<time>' + escapeHtml(at) + '</time>' : '') + '</div>'
      + '<div class="wf-collab-body wf-md">' + renderMarkdown(message.text) + '</div></li>';
  });
}

function collabSectionHtml(items) {
  if (!items.length) return '';
  return '<section class="wf-collab" aria-label="协作消息">'
    + '<header class="wf-collab-head"><h3>协作消息</h3><small>' + items.length + ' 条</small></header>'
    + '<ol class="wf-collab-list">' + items.join('') + '</ol></section>';
}

function runMessagesHtml(run) {
  return collabSectionHtml(runCollabItems(run));
}

function selectedRunNode(run) {
  const nodes = run?.nodes || [];
  return nodes.find((node) => node.nodeId === state.runNode)
    || nodes.find((node) => ACTIVE_RUN.has(node.status)) || nodes.find((node) => node.status === 'failed') || nodes[0] || null;
}

// 运行图只接收后端真实记录：旧顺序定义显式传 sequence；依赖和消息字段
// 真的存在才传，缺字段时留空，不由节点顺序反推。
function runGraphOptions(run) {
  const nodes = run.nodes || [];
  const options = {nodes};
  if (Array.isArray(run.dependencies)) options.dependencies = run.dependencies;
  else options.sequence = nodes.map((node) => node.nodeId || node.id).filter(Boolean);
  const messages = Array.isArray(run.messages)
    ? run.messages.filter((message) => message && message.id && message.from && message.to
      && typeof message.text === 'string')
    : [];
  if (messages.length) options.messages = messages;
  return options;
}

function runGraphSignatureOf(options, selectedNodeId) {
  return JSON.stringify({
    nodes: options.nodes || [],
    sequence: options.sequence || [],
    dependencies: options.dependencies || [],
    messages: options.messages || [],
    selected: selectedNodeId || '',
  });
}

function updateRunGraph(run, selected) {
  if (!runGraph || runGraphRunId !== run.id) return;
  const options = runGraphOptions(run);
  // 轮询数据没变就不碰图：节点、缩放和平移的 DOM 原样保留。
  const signature = runGraphSignatureOf(options, selected?.nodeId || '');
  if (signature === runGraphSignature) return;
  runGraphSignature = signature;
  // 显式清空未提供的字段：上一次运行可能带依赖，这一次是旧顺序定义。
  runGraph.update({
    nodes: options.nodes,
    sequence: options.sequence || [],
    dependencies: options.dependencies || [],
    messages: options.messages || [],
    renderMessageHtml: (text) => renderMarkdown(text),
    selectedNodeId: selected?.nodeId || '',
  });
}

function mountRunGraph(board, run, selected) {
  runGraphRunId = run.id;
  const options = runGraphOptions(run);
  runGraphSignature = runGraphSignatureOf(options, selected?.nodeId || '');
  runGraph = mountWorkflowRunGraph(board, {
    ...options,
    selectedNodeId: selected?.nodeId || '',
    // 图内消息弹窗与下方协作消息用同一套安全 Markdown（转义原始 HTML + DOMPurify）。
    renderMessageHtml: (text) => renderMarkdown(text),
    onSelectNode: (raw) => {
      const id = raw?.nodeId || raw?.id || '';
      if (!id || id === state.runNode) return;
      state.runNode = id;
      renderRunDetail({select: true});
    },
  });
}

function destroyRunGraph() {
  if (runGraph) runGraph.destroy();
  runGraph = null;
  runGraphRunId = '';
  runGraphSignature = '';
}

function destroyZcode() {
  if (zcodeTimeline) {
    try { zcodeTimeline.destroy(); } catch {}
  }
  if (zcodePhases) {
    try { zcodePhases.destroy(); } catch {}
  }
  zcodeTimeline = null;
  zcodePhases = null;
  zcodeRunId = '';
  zcodeSignature = '';
  host?.classList.remove('wf-actor-open');
}

// 挂载 ZCode 时间线和可展开的参与者列表，点参与者读取对应会话。
// jsdom 单测里 bridge 返回 null，旧图与节点详情照常工作。
function zcodeViewOf(run) {
  return {
    id: run.id, status: run.status,
    nodes: (run.nodes || []).map((n) => ({
      nodeId: n.nodeId, title: n.title, instruction: n.instruction, model: n.model,
      status: n.status, threadId: n.threadId || '', parallelGroup: n.parallelGroup || '',
      hidden: n.hidden, visible: n.visible,
    })),
    messages: Array.isArray(run.messages) ? run.messages : [],
  };
}

async function ensureZcode(run) {
  const timelineHost = host?.querySelector('[data-wf-zcode-timeline]');
  const phasesHost = host?.querySelector('[data-wf-zcode-phases]');
  if (!timelineHost || !phasesHost || !run) return;
  // 同一运行内只 update，避免 React 状态（展开/滚动）丢失；
  // 数据和落点都没变时连 update 都不发，轮询不重建列表。
  if (zcodeTimeline && zcodePhases && zcodeRunId === run.id) {
    const view = zcodeViewOf(run);
    const signature = JSON.stringify(view) + '|' + (state.zcodeLanding?.key || '');
    if (signature === zcodeSignature) return;
    zcodeSignature = signature;
    zcodeTimeline.update(view);
    zcodePhases.update(view, state.zcodeLanding || undefined);
    return;
  }
  destroyZcode();
  let bridge = null;
  try {
    bridge = await loadZcodeMount();
  } catch {
    bridge = null;
  }
  // 异步加载期间用户已切走：容器不在当前页就不挂，旧图作 fallback 露面。
  if (!bridge || !timelineHost.isConnected || !phasesHost.isConnected) {
    const board = host?.querySelector('[data-wf-run-graph]');
    if (board) board.hidden = false;
    return;
  }
  if (state.run?.id !== run.id) return;
  const view = zcodeViewOf(run);
  zcodeSignature = JSON.stringify(view) + '|' + (state.zcodeLanding?.key || '');
  zcodeRunId = run.id;
  zcodeTimeline = bridge.mountZcodeTimeline(timelineHost, {
    view,
    onOpenPill: (ref) => openZcodeActor(ref.siteId),
    onOpenMore: (phaseId) => {
      state.zcodeLanding = {phaseId, key: phaseId + '@' + Date.now()};
      const roster = phasesHost.closest('details');
      if (roster) roster.open = true;
      if (zcodePhases && zcodeRunId === state.run?.id) {
        zcodePhases.update(zcodeViewOf(state.run), state.zcodeLanding);
      }
    },
  });
  zcodePhases = bridge.mountZcodePhaseList(phasesHost, {
    view,
    ...(state.zcodeLanding ? {landing: state.zcodeLanding} : {}),
    onOpenActor: (ref) => openZcodeActor(ref.siteId),
  });
}

function zcodeActorEventsHtml(events) {
  const rows = Array.isArray(events) ? events : [];
  // 只读展示：用户消息与助手增量按到达序渲染 Markdown，空正文不占位。
  const bubbles = [];
  for (const event of rows) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'user.message' && event.text) {
      bubbles.push('<div class="wf-msg user"><span class="wf-msg-label">你</span><div class="wf-msg-body wf-md">' + renderMarkdown(event.text) + '</div></div>');
    } else if (event.type === 'message.delta' && event.text && (event.textComplete || event.textSnapshot || !event.itemId)) {
      // 流式增量只收快照/终稿，避免同一句话出现多次。
      bubbles.push('<div class="wf-msg assistant"><span class="wf-msg-label">子代理</span><div class="wf-msg-body wf-md">' + renderMarkdown(event.text) + '</div></div>');
    } else if (event.type === 'turn.completed' && event.status && event.status !== 'completed') {
      bubbles.push('<div class="wf-status-line"><span class="wf-dot bad"></span>' + escapeHtml(statusLabel(event.status)) + '</div>');
    }
  }
  return bubbles.join('') || '<p class="wf-empty">暂无会话内容。</p>';
}

function renderZcodeSession() {
  // 参与者会话是独立视图：host 级标记在打开期间隐藏图、运行列表与节点详情，
  // 返回（closeZcodeActor）后原图、原 run/node 选择都还在原位。
  host?.classList.toggle('wf-actor-open', Boolean(state.zcodeActor));
  const box = host?.querySelector('[data-wf-zcode-session]');
  if (!box) return;
  const actor = state.zcodeActor;
  if (!actor) {
    box.replaceChildren();
    return;
  }
  const node = (state.run?.nodes || []).find((n) => n.nodeId === actor.nodeId);
  const title = node?.title || actor.nodeId;
  if (actor.loading) {
    box.innerHTML = '<div class="wf-zcode-session-head"><button data-wf-zcode-back>' + icon('back') + '返回</button>'
      + '<strong>' + escapeHtml(title) + '</strong>' + statusTag(node?.status || '') + '</div>'
      + '<p class="wf-empty" role="status">正在读取会话…</p>';
    return;
  }
  if (actor.error) {
    box.innerHTML = '<div class="wf-zcode-session-head"><button data-wf-zcode-back>' + icon('back') + '返回</button>'
      + '<strong>' + escapeHtml(title) + '</strong></div>'
      + '<p class="notice" role="alert">' + escapeHtml(actor.error) + '</p>'
      + '<button data-wf-zcode-retry>重试</button>';
    return;
  }
  box.innerHTML = '<div class="wf-zcode-session-head"><button data-wf-zcode-back>' + icon('back') + '返回</button>'
    + '<strong>' + escapeHtml(title) + '</strong>' + statusTag(actor.status || node?.status || '')
    + (actor.threadId ? '<span class="wf-node-meta">会话 ' + escapeHtml(actor.threadId.slice(0, 12)) + '</span>' : '')
    + (actor.hasMore ? '<span class="wf-node-meta">仅最近 20 轮</span>' : '') + '</div>'
    + '<div class="wf-thread wf-zcode-thread">' + zcodeActorEventsHtml(actor.events) + '</div>';
}

async function openZcodeActor(nodeId) {
  const workflowId = state.workflow?.id;
  const runId = state.run?.id;
  if (!workflowId || !runId || !nodeId) return;
  if (state.runNode !== nodeId) {
    state.runNode = nodeId;
    renderRunDetail({select: true});
  }
  const request = ++state.zcodeActorRequest;
  state.zcodeActor = {nodeId, loading: true};
  renderZcodeSession();
  host?.querySelector('[data-wf-zcode-session]')?.scrollIntoView?.({block:'nearest'});
  try {
    const data = await api('actor-session?workflowId=' + encodeURIComponent(workflowId)
      + '&runId=' + encodeURIComponent(runId) + '&nodeId=' + encodeURIComponent(nodeId));
    if (request !== state.zcodeActorRequest || state.run?.id !== runId) return;
    state.zcodeActor = {
      nodeId, loading: false, threadId: data.threadId || '',
      status: data.status || '', events: data.events || [], hasMore: Boolean(data.hasMore),
    };
  } catch (error) {
    if (request !== state.zcodeActorRequest || state.run?.id !== runId) return;
    state.zcodeActor = {nodeId, loading: false, error: error.message};
  }
  renderZcodeSession();
}

// 运行轮询时静默刷新已打开的参与者会话：不进 loading 态、不关面板，
// 失败保留已读内容；图与返回点都留在原地。
function refreshZcodeActor() {
  const actor = state.zcodeActor;
  const workflowId = state.workflow?.id;
  const runId = state.run?.id;
  if (!actor || actor.loading || actor.error || !workflowId || !runId) return;
  if (!ACTIVE_RUN.has(state.run.status)) return;
  const ticket = state.zcodeActorRequest;
  const nodeId = actor.nodeId;
  void (async () => {
    try {
      const data = await api('actor-session?workflowId=' + encodeURIComponent(workflowId)
        + '&runId=' + encodeURIComponent(runId) + '&nodeId=' + encodeURIComponent(nodeId));
      if (ticket !== state.zcodeActorRequest || state.run?.id !== runId || state.zcodeActor?.nodeId !== nodeId) return;
      state.zcodeActor = {
        nodeId, loading: false, threadId: data.threadId || '',
        status: data.status || '', events: data.events || [], hasMore: Boolean(data.hasMore),
      };
    } catch {
      return;
    }
    renderZcodeSession();
  })();
}

function closeZcodeActor() {
  state.zcodeActorRequest++;
  state.zcodeActor = null;
  renderZcodeSession();
}

function renderRunDetail({poll = false, select = false} = {}) {
  const target = host?.querySelector('[data-wf-run-detail]');
  if (!target) { destroyRunGraph(); destroyZcode(); return; }
  const run = state.run;
  const pending = Boolean(state.runPendingId) && state.run?.id !== state.runPendingId;
  const notice = state.runError
    ? '<p class="wf-feedback" role="alert">' + escapeHtml(state.runError) + '</p>'
    : pending
      ? '<p class="wf-empty" role="status">正在读取所选运行…</p>'
      : '';
  if (!run) {
    destroyRunGraph();
    destroyZcode();
    target.workflowMarkup = 'empty';
    target.__wfRunRegions = {};
    target.innerHTML = notice || (state.runs.length ? '<p class="wf-empty">选择一条运行记录查看每一步的会话结果。</p>' : '');
    return;
  }
  if (poll && target.contains(document.activeElement) && document.activeElement.closest('form')) return;
  const nodes = run.nodes || [];
  const progress = run.progress || {done: nodes.filter((node) => node.status === 'completed').length, total: nodes.length};
  const selected = selectedRunNode(run);
  // 首屏先回答四件事：哪条运行、到哪一步、谁在做、有没有真实消息；
  // 失败原因紧跟状态，不埋在节点细节里。详情右上角始终能收起回列表。
  const head = '<div class="wf-run-head"><h3>' + escapeHtml(run.goal || state.workflow?.title || '运行详情') + '</h3>' + statusTag(run.status)
    + '<span class="wf-node-meta">' + escapeHtml(formatTime(run.createdAt)) + '</span>'
    + (ACTIVE_RUN.has(run.status) ? '<button data-wf-stop>' + icon('stop') + '停止</button>' : '')
    + '<button class="wf-btn-quiet wf-run-close" data-wf-run-close aria-label="关闭运行详情" title="关闭运行详情">' + icon('close') + '</button>'
    + (run.error ? '<div class="wf-md wf-run-error" role="alert">' + renderMarkdown(run.error) + '</div>' : '')
    + '</div>'
    + runProgressHtml(run, progress)
    + '<div class="wf-run-now">' + runActiveLine(run) + '</div>';
  const approvals = approvalsHtml(run.approvals, 'run');
  const collabItems = runCollabItems(run);
  const messages = collabSectionHtml(collabItems);
  const nodeMarkup = selected ? nodeHtml(selected, run) : '<p class="wf-empty">暂无步骤记录</p>';
  const board = target.querySelector('[data-wf-run-graph]');
  // 同一运行内的轮询与节点选中只更新内容：图实例保留缩放、平移和焦点。
  if (runGraph && runGraphRunId === run.id && board && (poll || select)) {
    if (select) runGraph.setSelectedNode(selected?.nodeId || '');
    else updateRunGraph(run, selected);
    // ZCode 时间线与阶段列表同样只 update；已打开的参与者会话在轮询时静默刷新。
    void ensureZcode(run);
    if (poll) refreshZcodeActor();
    const outputWasOpen = Boolean(target.querySelector('[data-wf-run-node] details[open]'));
    // 无变化的区不写 DOM：确认表单的输入、输出折叠、选择和焦点都留在原节点上；
    // 协作消息只追加新条，已有条目不换节点。
    const regions = target.__wfRunRegions || (target.__wfRunRegions = {});
    const page = document.scrollingElement;
    const pageScroll = page?.scrollTop || 0;
    const set = (key, selector, markup) => {
      if (regions[key] === markup) return;
      const region = target.querySelector(selector);
      if (region) region.innerHTML = markup;
      regions[key] = markup;
    };
    set('notice', '[data-wf-run-notice]', notice);
    set('head', '[data-wf-run-head]', head);
    set('approvals', '[data-wf-run-approvals]', approvals);
    if (regions.messages !== messages) {
      const region = target.querySelector('[data-wf-run-messages]');
      const list = region?.querySelector('.wf-collab-list');
      const previousItems = Array.isArray(regions.collabItems) ? regions.collabItems : [];
      const canAppend = Boolean(region && list && previousItems.length
        && collabItems.length > previousItems.length
        && previousItems.every((item, index) => collabItems[index] === item));
      if (canAppend) {
        list.insertAdjacentHTML('beforeend', collabItems.slice(previousItems.length).join(''));
        const count = region.querySelector('.wf-collab-head small');
        if (count) count.textContent = collabItems.length + ' 条';
      } else if (region) region.innerHTML = messages;
      regions.messages = messages;
      regions.collabItems = collabItems;
    }
    set('node', '[data-wf-run-node]', nodeMarkup);
    if (poll && outputWasOpen && regions.node === nodeMarkup) {
      const disclosure = target.querySelector('[data-wf-run-node] .wf-node details');
      if (disclosure) disclosure.open = true;
    }
    if (page) page.scrollTop = pageScroll;
    return;
  }
  destroyRunGraph();
  destroyZcode();
  const zcodeMarkup = selected
    ? '<div class="wf-zcode-run"><div data-wf-zcode-timeline></div>'
      + '<div data-wf-zcode-session></div><details class="wf-zcode-roster"><summary>参与者</summary>'
      + '<div data-wf-zcode-phases></div></details></div>'
    : '';
  // 图是主体：ZCode 时间线排在最前，选中节点详情紧跟其后；旧 run-graph 只作
  // fallback（初始 hidden，桥加载失败时在 ensureZCode 里露面），不再与 ZCode 双图并存。
  const markup = '<div data-wf-run-notice>' + notice + '</div><div data-wf-run-head>' + head + '</div>'
    + '<div data-wf-run-approvals>' + approvals + '</div>'
    + zcodeMarkup
    + '<div data-wf-run-node>' + nodeMarkup + '</div>'
    + (selected ? '<div class="wf-graph-board" data-wf-run-graph hidden></div>' : '')
    + '<div data-wf-run-messages>' + messages + '</div>';
  target.workflowMarkup = markup;
  target.__wfRunRegions = {notice, head, approvals, messages, node: nodeMarkup, collabItems};
  target.innerHTML = markup;
  const mounted = target.querySelector('[data-wf-run-graph]');
  if (selected && mounted) mountRunGraph(mounted, run, selected);
  if (selected) {
    renderZcodeSession();
    void ensureZcode(run);
  }
  syncHeaderStatus();
}

/** 页头状态跟着运行走：详情读回、轮询推进、停止和关闭都刷新这一行。 */
function syncHeaderStatus() {
  const node = host?.querySelector('.wf-header-status');
  if (!node) return;
  const latest = latestRun();
  const text = latest ? statusLabel(latest.status) : '未运行';
  const dot = node.querySelector('.wf-dot');
  if (dot) {
    const dotClass = 'wf-dot ' + (latest && ACTIVE_RUN.has(latest.status) ? 'live'
      : latest && statusClass(latest.status) === 'green' ? 'ok'
        : latest && statusClass(latest.status) === 'red' ? 'bad' : '');
    if (dot.className !== dotClass) dot.className = dotClass;
  }
  // 状态文字是元素里的第一个文本节点；摘要子元素只换自己的文本。
  const labelNode = [...node.childNodes].find((child) => child.nodeType === 3 && child.nodeValue.trim());
  if (labelNode && labelNode.nodeValue !== text + ' · ') labelNode.nodeValue = text + ' · ';
  const summary = node.querySelector('[data-wf-plan-summary]');
  if (summary && state.workflow) {
    const summaryValue = summaryText(state.workflow, state.run?.progress);
    if (summary.textContent !== summaryValue) summary.textContent = summaryValue;
  }
}

async function openLinkedRun(runId, workflowId, mine = generation) {
  const listed = state.runs.find((run) => run.id === runId);
  let detail = null;
  // 列表外（分页之外或刚创建）只补一次详情确认归属；跨工作流或失效的链接
  // 不打开任何记录，也不改当前页面状态。
  if (listed?.workflowId !== workflowId) {
    try { detail = await api('runs/detail?runId=' + encodeURIComponent(runId)); } catch { return false; }
    if (mine !== generation || state.workflow?.id !== workflowId) return false;
    if (detail?.workflowId !== workflowId) return false;
  }
  if (mine !== generation || state.workflow?.id !== workflowId) return false;
  // 直达运行：落到运行记录视图，详情在读回前显示“读取中”。
  selectWorkflowView('runs');
  await openRun(runId, detail);
  return true;
}

/**
 * 关闭运行详情只收起这一块的选中态，不删记录、不停轮询之外的状态；
 * 列表仍是全部历史，随时可以再打开。
 */
function closeRunDetail() {
  stopRunPoll();
  state.run = null;
  state.runNode = '';
  state.runPendingId = '';
  state.runError = '';
  state.runErrorId = '';
  state.runRequest++;
  state.zcodeActor = null;
  state.zcodeLanding = null;
  state.zcodeActorRequest++;
  destroyRunGraph();
  destroyZcode();
  renderRunsList();
  renderRunDetail();
  syncPrimaryAction();
}

async function openRun(id, preloaded = null) {
  if (!id) return;
  const targetHost = host;
  const workflow = state.workflow?.id;
  const mine = generation;
  const request = ++state.runRequest;
  state.runPendingId = id;
  state.runError = '';
  state.runErrorId = '';
  renderRunsList();
  renderRunDetail();
  try {
    // 直达链接已经为确认归属读过这条详情：直接用它，不再重复请求。
    const detail = preloaded || await api('runs/detail?runId=' + encodeURIComponent(id));
    // 连点两条时只让最后一次点选落地；慢的旧响应直接丢弃。切回同 ID 但页面
    // 已重载时 generation 变了，旧回执也不能认。
    if (request !== state.runRequest || targetHost !== host || !targetHost?.isConnected || mine !== generation || state.workflow?.id !== workflow) return;
    if (state.run?.id !== id) {
      state.runNode = '';
      // 换一条运行：参与者会话与落点不带到新运行。
      state.zcodeActor = null;
      state.zcodeLanding = null;
      state.zcodeActorRequest++;
    }
    state.runPendingId = '';
    state.run = detail;
    renderRunDetail();
    renderRunsList();
    syncPrimaryAction();
    if (ACTIVE_RUN.has(detail.status)) startRunPoll();
    else stopRunPoll();
  } catch (error) {
    if (request !== state.runRequest || targetHost !== host || !targetHost?.isConnected || mine !== generation || state.workflow?.id !== workflow) return;
    state.runPendingId = '';
    state.runError = error.message;
    state.runErrorId = id;
    renderRunDetail();
    renderRunsList();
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
  runPollQueued = false;
}

async function pollRun() {
  // 页面隐藏时不发新请求（节拍已停）；在途的那条靠下面的在途标记收尾，
  // 恢复可见时 resumePolls 立刻补发，不叠请求。
  if (isDocumentHidden()) return;
  if (!host?.isConnected || !state.run?.id) { stopRunPoll(); return; }
  if (runPollReading) { runPollQueued = true; return; }
  const target = runActionTarget();
  if (!target) return;
  const {runId} = target;
  const timer = timers.run;
  const stillPolling = () => timers.run === timer && runActionAlive(target);
  runPollReading = true;
  try {
    const detail = await api('runs/detail?runId=' + encodeURIComponent(runId));
    if (!stillPolling()) return;
    state.run = detail;
    state.runError = '';
    state.runErrorId = '';
    renderRunDetail({poll: true});
    renderRunsList();
    const note = host.querySelector('[data-wf-run-status]');
    if (note) {
      const noteText = statusLabel(detail.status) + (detail.progress ? ' · ' + detail.progress.done + '/' + detail.progress.total : '');
      if (note.textContent !== noteText) note.textContent = noteText;
    }
    if (state.run?.id === detail.id) state.run = detail;
    syncPrimaryAction();
    syncHeaderStatus();
    if (TERMINAL_RUN.has(detail.status)) {
      stopRunPoll();
      void refreshRuns();
    }
  } catch (error) {
    if (!stillPolling()) return;
    stopRunPoll();
    state.runError = error.message;
    state.runErrorId = runId;
    renderRunDetail();
    renderRunsList();
  } finally {
    runPollReading = false;
    // 叠到的节拍合并成一次补发；终态和停轮询已清掉标记，不再续发。
    if (runPollQueued) {
      runPollQueued = false;
      if (host?.isConnected && state.run?.id && !isDocumentHidden()) void pollRun();
    }
  }
}

async function startRun() {
  await submitWorkflow({run: true});
}

// 停止和重试发出去之后就属于点击时的那条运行：回执只更新仍选中的同一页同一
// 记录。请求本身不重放、不改后端语义，晚到的回执直接丢弃。
function runActionTarget() {
  const runId = state.run?.id;
  if (!runId || state.runPendingId) return null;
  return {runId, mine: generation, host, workflowId: state.workflow?.id, selection: state.runRequest};
}

function runActionAlive(target) {
  return target.mine === generation && target.host === host && Boolean(target.host?.isConnected)
    && target.selection === state.runRequest && state.workflow?.id === target.workflowId && state.run?.id === target.runId;
}

async function stopRun() {
  // 页头停止可能在详情收起时点击：没有打开的详情就落到列表里仍在跑的那条，
  // 并把它打开，回执才有归属。
  if (!state.run?.id) {
    const active = latestRun();
    if (!active || !ACTIVE_RUN.has(active.status)) return;
    await openRun(active.id);
    if (!state.run?.id) return;
  }
  const target = runActionTarget();
  if (!target) return;
  try {
    const run = await api('runs/stop', {runId: target.runId});
    // 用户已经切到别的流或别的记录：旧回执只代表那条运行已停，不碰当前页。
    if (!runActionAlive(target)) return;
    state.run = {...state.run, ...run};
    renderRunDetail();
    renderRunsList();
    startRunPoll();
  } catch (error) {
    if (runActionAlive(target)) setFeedback(error.message, 'plan');
  }
}

async function retryNode(nodeId) {
  const target = runActionTarget();
  if (!target) return;
  try {
    const run = await api('runs/retry', {runId: target.runId, nodeId});
    if (!runActionAlive(target)) return;
    state.run = run;
    renderRunDetail();
    renderRunsList();
    startRunPoll();
  } catch (error) {
    if (runActionAlive(target)) setFeedback(error.message, 'plan');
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
  // 一张表单在途只发一次；回执只认点击时的那张表单和页面，离页后不导航、不碰当前流。
  if (form.dataset.wfSubmitting === '1') return;
  const mine = generation;
  const currentHost = host;
  const feedback = form.querySelector('[data-wf-create-feedback]');
  const button = form.querySelector('button[type="submit"]');
  const sameForm = () => mine === generation && currentHost === host && Boolean(currentHost?.isConnected)
    && form.isConnected && form === currentHost.querySelector('[data-wf-create-form]');
  form.dataset.wfSubmitting = '1';
  if (feedback) feedback.textContent = '';
  if (button) button.disabled = true;
  try {
    // 空项目目录不发给后端：省略字段就是“在自己的独立工作区运行”，
    // 不让空字符串被当成一个项目路径。
    const projectPath = form.elements.projectPath.value.trim();
    const created = await api('workflows/new', {
      title: form.elements.title.value.trim() || '新工作流',
      ...(projectPath ? {projectPath} : {}),
      coordinatorModel: form.elements.coordinatorModel.value,
      coordinatorEffort: form.elements.coordinatorEffort.value,
      executorModel: form.elements.executorModel.value,
      executorEffort: form.elements.executorEffort.value,
      permission: form.elements.permission.value,
    });
    // 用户已经离开新建页：记录照常留在后端，等列表刷新时出现，这里不重放也不撤销。
    if (!sameForm()) return;
    generation++;
    host.dataset.wfBound = '0';
    host.replaceChildren();
    await load(created.id, generation);
  } catch (error) {
    if (!sameForm()) return;
    if (feedback) feedback.textContent = error.message;
  } finally {
    if (sameForm()) {
      delete form.dataset.wfSubmitting;
      if (button) button.disabled = false;
    }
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
  const cards = [...host.querySelectorAll('[data-step-id]')];
  cards.forEach((card, index) => {
    const number = card.querySelector('.wf-step-no');
    if (number) number.textContent = String(index + 1).padStart(2, '0');
    card.dataset.stepIndex = String(index);
    // 排序变了，首末位的移动按钮跟着变；拖动后选中卡也重新对齐。
    const up = card.querySelector('[data-wf-step-up]');
    const down = card.querySelector('[data-wf-step-down]');
    if (up) up.disabled = index === 0;
    if (down) down.disabled = index === cards.length - 1;
  });
  if (cards.length && !cards.some((card) => card.dataset.stepId === selectedStepId)) {
    selectPlanStep(cards[0].dataset.stepId);
  }
  renderPlanGraph(cards.map((card) => ({id: card.dataset.stepId, title: card.querySelector('[data-step-title]').value})));
  // 图重绘后把选中卡和 aria-pressed 一起对齐，避免图和编辑区短暂不一致。
  if (cards.length) selectPlanStep(selectedStepId || cards[0].dataset.stepId);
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
  // 阶段展开是用户决定，先记下来再让 details 自己切换；刷新时优先用它。
  // 这里按当前渲染阶段重新算键：DOM 属性只用于找到 details 和序号。
  const phaseSummary = event.target.closest('[data-wf-native-phase] > summary');
  if (phaseSummary) {
    const details = phaseSummary.parentElement;
    const run = state.nativeRun;
    if (!run) return;
    const index = Number(details.dataset.wfNativePhase);
    const entry = [...nativePhaseGroups(run)][index];
    if (!entry) return;
    state.nativePhaseOpen[nativePhaseKey(run.id, entry[0], index)] = !details.open;
    return;
  }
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
  if (action.wfView) { selectWorkflowView(action.wfView); return; }
  if (action.wfGraphStep) { selectPlanStep(action.wfGraphStep); return; }
  if (action.wfNativeRefresh !== undefined) { void loadNativeRuns(); return; }
  if (action.wfNativeRun) { void openNativeRun(action.wfNativeRun); return; }
  if (action.wfReload !== undefined) { generation++; void load('', generation); return; }
  if (action.wfChatRetry !== undefined) { void refreshChat({resume: true}); return; }
  if (action.wfNew !== undefined) { renderCreate(); return; }
  if (action.wfRefreshCatalog !== undefined) {
    const form = button.closest('[data-wf-create-form]');
    if (form) void refreshCreateCatalog(form);
    return;
  }
  if (action.wfCancelCreate !== undefined) { generation++; void load(state.workflows[0]?.id || '', generation); return; }
  if (action.wfDelete !== undefined) {
    if (!confirm('删除这个工作流？已有运行记录会保留，但不会再显示在工作流列表。')) return;
    void api('workflows/delete', {id: state.workflow.id}).then(() => { generation++; void load('', generation); }).catch((error) => setFeedback(error.message, 'plan'));
    return;
  }
  if (action.wfResetChat !== undefined) {
    void resetPlanning();
    return;
  }
  if (action.wfSave !== undefined) { void saveDefinition(); return; }
  if (action.wfRefreshModels !== undefined) { void refreshWorkflowCatalog(button); return; }
  if (action.wfApply !== undefined) { void applyPlan(); return; }
  if (action.wfGenerate !== undefined) { void generatePlan(); return; }
  if (action.wfRun !== undefined) { void startRun(); return; }
  if (action.wfStop !== undefined) { void stopRun(); return; }
  if (action.wfRunsRefresh !== undefined) { void refreshRuns(); return; }
  if (action.wfAddStep !== undefined) {
    const steps = [...host.querySelectorAll('[data-step-id]')];
    const id = 'node-' + Date.now().toString(36);
    const definition = state.workflow.definition || {steps: []};
    const groups = new Map(definition.steps.map((step) => [step.id, step.parallelGroup]));
    definition.steps = steps.map((card) => ({
      id: card.dataset.stepId,
      title: card.querySelector('[data-step-title]').value,
      instruction: card.querySelector('[data-step-instruction]').value,
      acceptance: card.querySelector('[data-step-acceptance]').value,
      model: card.querySelector('[data-step-model]').value,
      effort: card.querySelector('[data-step-effort]').value,
      ...(groups.get(card.dataset.stepId) ? {parallelGroup:groups.get(card.dataset.stepId)} : {}),
    }));
    definition.steps.push({id, title: '新步骤', instruction: '', acceptance: '', model: state.workflow.executor.model, effort: ''});
    state.workflow.definition = definition;
    selectedStepId = id;
    renderSteps();
    return;
  }
  if (action.wfRunOpen) { void openRun(action.wfRunOpen); return; }
  if (action.wfRunClose !== undefined) { closeRunDetail(); return; }
  if (action.wfRetryNode) { void retryNode(action.wfRetryNode); return; }
  if (action.wfOpenSession) { void openZcodeActor(action.wfOpenSession); return; }
  if (action.wfZcodeBack !== undefined) { closeZcodeActor(); return; }
  if (action.wfZcodeRetry !== undefined) {
    const nodeId = state.zcodeActor?.nodeId;
    if (nodeId) void openZcodeActor(nodeId);
    return;
  }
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
  // 模型托盘按输入过滤：40 多个模型全展开太长，搜索是最快的定位方式。
  const search = event.target.closest('[data-wf-tray-search]');
  if (search) {
    const tray = search.closest('.wf-tray');
    const term = search.value.trim().toLowerCase();
    tray?.querySelectorAll('[data-wf-tray-key]').forEach((chip) => {
      chip.hidden = Boolean(term) && !chip.dataset.wfTrayKey.includes(term);
    });
    return;
  }
  if (event.target.closest('[data-step-id]')) {
    const card = event.target.closest('[data-step-id]');
    selectedStepId = card.dataset.stepId;
    if (event.target.matches('[data-step-title]')) {
      const button = host.querySelector('[data-wf-graph-step="' + CSS.escape(selectedStepId) + '"] strong');
      if (button) button.textContent = event.target.value.trim() || '步骤 ' + (Number(card.dataset.stepIndex) + 1);
    }
  }
}

function onDragStart(event) {
  const handle = event.target.closest('[data-wf-graph-item], .wf-chip');
  if (!handle) return;
  event.stopPropagation();
  if (handle.classList.contains('wf-chip')) {
    drag = {type: 'model', model: handle.dataset.wfChip};
  } else {
    // 桌面排序从步骤图开始：拖动的是可见节点，落点也是节点。
    drag = {type: 'step', id: handle.dataset.wfGraphItem};
    handle.classList.add('is-dragging');
    selectedStepId = drag.id;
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
  const graphItem = event.target.closest('[data-wf-graph-item]');
  const card = event.target.closest('[data-step-id]');
  if ((!graphItem && !card) || !drag) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  // 步骤排序只在图节点之间；模型只落到编辑卡。
  if (drag.type === 'step' && !graphItem) return;
  const target = drag.type === 'step' ? graphItem : card;
  host.querySelectorAll('.is-drop-target').forEach((element) => { if (element !== target) element.classList.remove('is-drop-target'); });
  target.classList.add('is-drop-target');
}

function onDragLeave(event) {
  const target = event.target.closest('[data-wf-graph-item], [data-step-id]');
  if (!target) return;
  if (event.relatedTarget && target.contains(event.relatedTarget)) return;
  target.classList.remove('is-drop-target');
}

function onDrop(event) {
  const graphItem = event.target.closest('[data-wf-graph-item]');
  const card = event.target.closest('[data-step-id]');
  if ((!graphItem && !card) || !drag) return;
  event.preventDefault();
  host.querySelectorAll('.is-drop-target').forEach((element) => element.classList.remove('is-drop-target'));
  if (drag.type === 'model') {
    applyModelToStep(card, drag.model);
  } else if (drag.type === 'step' && graphItem && drag.id !== graphItem.dataset.wfGraphItem) {
    // 拖动改的是编辑卡在 DOM 里的顺序；renderPlanGraph/renumberSteps 再从同一
    // DOM 重建图，所以图和出站定义不会出现两套顺序。
    const source = host.querySelector('[data-step-id="' + CSS.escape(drag.id) + '"]');
    const targetCard = host.querySelector('[data-step-id="' + CSS.escape(graphItem.dataset.wfGraphItem) + '"]');
    if (source && targetCard) {
      const rect = graphItem.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) targetCard.parentNode.insertBefore(source, targetCard);
      else targetCard.parentNode.insertBefore(source, targetCard.nextSibling);
      selectedStepId = drag.id;
      renumberSteps();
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
  for (const button of host.querySelectorAll('[data-wf-graph-step]')) {
    button.setAttribute('aria-pressed', String(button.dataset.wfGraphStep === selectedStepId));
  }
}
