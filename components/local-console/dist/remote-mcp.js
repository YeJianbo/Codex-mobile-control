// Remote MCP page. Loaded as a standalone module so it survives the vendor
// console bundle: app.js only names the page and calls bind().
const ACCESS_LABELS = {read: '只读', write: '可编辑'};
const TASK_STATES = {
  starting: '启动中', running: '运行中', waiting_approval: '等待审批',
  completed: '已完成', failed: '失败', interrupted: '已停止', unknown: '待确认',
};
const HARNESS_LABELS = {
  codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity Cli', grok: 'Grok Build',
  deepseek: 'DeepSeek Harness', hermes: 'Hermes', opencode: 'OpenCode', zcode: 'ZCode',
  pi: 'Pi', commandcode: 'Command Code', acp: '自定义 ACP',
};

let host = null;
let state = null;
let generation = 0;
let busy = false;
let notice = '';
let copyTimer = 0;
// At most one write is in flight for the whole module. A page that leaves while
// it runs must not let the user start a second one from the new page, and its
// settlement is what tells the new page to re-read the server.
let write = null;
let readTicket = 0;
// 已委派任务是独立懒加载的一页：配置读写不触发它，只有用户点入口才读，
// 所以配置页原有的读取节奏与焦点行为保持不变。
function freshTaskState() {
  return {loaded: false, loading: false, tasks: [], hasMore: false, nextCursor: undefined, error: '', errorAppend: false};
}
let taskState = freshTaskState();

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function api(path, body) {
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
  return fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    signal: AbortSignal.timeout(25000),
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

// The response crosses a process boundary: keep only fields the page renders
// so a partial gateway deploy cannot make the list throw mid-render.
function normalize(value) {
  const workspaces = Array.isArray(value?.workspaces)
    ? value.workspaces.filter((row) => row && typeof row.id === 'string')
    : [];
  const availableProjects = Array.isArray(value?.availableProjects)
    ? value.availableProjects.filter((row) => row && typeof row.id === 'string')
    : [];
  return {
    configured: value?.configured === true,
    publicUrl: typeof value?.publicUrl === 'string' ? value.publicUrl : '',
    workspaces,
    availableProjects,
    consoleUrl: typeof value?.consoleUrl === 'string' ? value.consoleUrl : '',
  };
}

// Same defensive projection as normalize(): only fields the page renders,
// so a partial deploy cannot break the list mid-render. sessionId is the
// real child session id from the server row, never the task id.
function normalizeTasks(value) {
  const tasks = Array.isArray(value?.tasks)
    ? value.tasks.filter((row) => row && typeof row.taskId === 'string' && row.taskId)
      .map((row) => ({
        taskId: row.taskId,
        sessionId: typeof row.sessionId === 'string' && row.sessionId && row.sessionId !== 'unknown' ? row.sessionId : '',
        harness: typeof row.harness === 'string' ? row.harness : '',
        model: typeof row.model === 'string' ? row.model : '',
        title: typeof row.title === 'string' ? row.title : '',
        status: typeof row.status === 'string' && row.status ? row.status : 'unknown',
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
      }))
    : [];
  return {
    tasks,
    hasMore: value?.hasMore === true,
    nextCursor: typeof value?.nextCursor === 'string' && value.nextCursor ? value.nextCursor : undefined,
  };
}

// 子会话跳转与子代理管理页同一约定：聊天页用 #thread=<childId> 打开会话。
// 网关内嵌模式直接用本站 /console；独立本机控制台用服务端给的 consoleUrl。
function conversationUrl(id) {
  if (!id) return '';
  const remote = document.querySelector('meta[name="console-gateway"]')?.content === 'true';
  const url = new URL(remote ? '/console' : state?.consoleUrl || '/console', location.origin);
  url.hash = 'thread=' + encodeURIComponent(id);
  return url.href;
}

function taskTime(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return typeof value === 'string' ? value.slice(0, 32) : '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function head(hint) {
  return '<div class="rmcp-head"><h1>远程 MCP</h1>'
    + (hint ? '<p>在 Gemini 里用 @ 选择这个应用，再选择项目。</p>' : '')
    + '</div>';
}

function taskRow(task) {
  const statusLabel = TASK_STATES[task.status] || task.status || '待确认';
  const meta = [HARNESS_LABELS[task.harness] || task.harness, task.model, taskTime(task.updatedAt)]
    .filter(Boolean).join(' · ');
  const link = task.sessionId
    ? '<a class="rmcp-task-link" href="' + escapeHtml(conversationUrl(task.sessionId)) + '" target="_blank" rel="noopener">查看会话</a>'
    : '<span class="rmcp-task-nolink">尚未建立会话</span>';
  return '<li class="rmcp-item rmcp-task-item">'
    + '<div class="rmcp-item-main"><b>' + escapeHtml(task.title || '远程委派任务') + '</b>'
    + (meta ? '<small>' + escapeHtml(meta) + '</small>' : '')
    + '</div>'
    + '<span class="rmcp-tag" data-status="' + escapeHtml(task.status) + '">' + escapeHtml(statusLabel) + '</span>'
    + link + '</li>';
}

function tasksPanel() {
  const headRow = '<div class="rmcp-tasks-head"><h2 id="rmcp-tasks-title" tabindex="-1">已委派任务</h2>'
    + (taskState.loaded && !taskState.loading ? '<button type="button" data-rmcp-tasks-refresh>刷新</button>' : '')
    + '</div>';
  let body = '';
  if (taskState.error) {
    body += '<p class="rmcp-message" role="alert">' + escapeHtml(taskState.error)
      + ' <button type="button" data-rmcp-tasks-retry>重试</button></p>';
  }
  if (!taskState.loaded) {
    if (!taskState.error) {
      body += '<p class="rmcp-note">查看通过远程 MCP 派发的任务，点击子会话可进入对应会话。</p>'
        + '<div class="rmcp-form-foot"><button type="button" data-rmcp-tasks-load' + (taskState.loading ? ' disabled' : '') + '>'
        + (taskState.loading ? '正在读取…' : '查看已委派任务') + '</button></div>';
    } else if (taskState.loading) {
      body += '<p class="rmcp-note">正在读取…</p>';
    }
  } else if (!taskState.tasks.length) {
    if (!taskState.error) body += '<p class="rmcp-note">暂无已委派任务。</p>';
  } else {
    body += '<ul class="rmcp-list">' + taskState.tasks.map(taskRow).join('') + '</ul>';
    if (taskState.hasMore) {
      body += '<div class="rmcp-form-foot"><button type="button" data-rmcp-tasks-more' + (taskState.loading ? ' disabled' : '') + '>'
        + (taskState.loading ? '正在读取…' : '加载更多') + '</button></div>';
    }
  }
  return '<section class="rmcp-panel" aria-labelledby="rmcp-tasks-title">' + headRow + body + '</section>';
}

function render(refreshError = '') {
  if (!state.configured) {
    host.innerHTML = head(false)
      + '<section class="rmcp-panel"><h2>尚未配置</h2>'
      + '<p class="rmcp-note">网关数据目录中没有 <code>gemini-mcp.json</code>。</p>'
      + '<div class="rmcp-form-foot"><button type="button" data-rmcp-retry>重新读取</button></div></section>';
    host.setAttribute('aria-busy', 'false');
    return;
  }

  const url = state.publicUrl
    ? '<section class="rmcp-panel"><h2>MCP 地址</h2><div class="rmcp-url-row">'
      + '<input class="rmcp-url" type="text" readonly value="' + escapeHtml(state.publicUrl) + '" aria-label="MCP 地址" spellcheck="false">'
      + '<button type="button" data-rmcp-copy>复制</button>'
      + '<span class="rmcp-copy-status" data-rmcp-copy-status role="status"></span>'
      + '</div></section>'
    : '';

  // The list only earns a panel when there is something to list; with no
  // registered projects the reason belongs here, not an empty list.
  // 每行给出 Gemini 侧实际使用的项目代号：连接后它只会看到代号和权限，
  // 不会看到本地目录，所以代号必须在这里可见、可复制。
  const rows = state.workspaces.map((row) => '<li class="rmcp-item">'
    + '<div class="rmcp-item-main"><b>' + escapeHtml(row.label || row.id) + '</b>'
    + '<small>' + escapeHtml(row.path) + '</small>'
    + '<button type="button" class="rmcp-code" data-rmcp-code="' + escapeHtml(row.id) + '" title="复制项目代号 ' + escapeHtml(row.id) + '">'
    + '代号 <code>' + escapeHtml(row.id) + '</code></button></div>'
    + '<span class="rmcp-tag" data-access="' + escapeHtml(row.access) + '">' + escapeHtml(ACCESS_LABELS[row.access] || row.access) + '</span>'
    + '</li>').join('');
  const projects = state.workspaces.length
    ? '<section class="rmcp-panel">'
      + '<h2 id="rmcp-projects-title" tabindex="-1" data-rmcp-projects-title>已开放的项目</h2>'
      + (notice ? '<p class="rmcp-message is-ok" role="status">' + escapeHtml(notice) + '</p>' : '')
      + '<ul class="rmcp-list">' + rows + '</ul></section>'
    : state.availableProjects.length
      ? ''
      : '<section class="rmcp-panel"><h2 tabindex="-1" data-rmcp-projects-title>已开放的项目</h2>'
        + '<p class="rmcp-note">网关还没有登记项目。</p></section>';

  // A write started on a previous page may still be running. Disabling the
  // controls keeps that page from being duplicated while we wait for it.
  const blocked = Boolean(write);
  const fieldset = '<fieldset class="rmcp-access"><legend>权限</legend>'
    + '<label><input type="radio" name="access" value="read" checked' + (blocked ? ' disabled' : '') + '> 只读</label>'
    + '<label><input type="radio" name="access" value="write"' + (blocked ? ' disabled' : '') + '> 可编辑</label>'
    + '</fieldset>';
  const form = state.availableProjects.length
    ? '<section class="rmcp-panel"><h2 id="rmcp-add-title">添加项目</h2>'
      + '<form data-rmcp-form aria-labelledby="rmcp-add-title" aria-busy="' + blocked + '">'
      + '<label class="rmcp-field">项目<select name="projectId" required' + (blocked ? ' disabled' : '') + '>'
      + state.availableProjects.map((project) => '<option value="' + escapeHtml(project.id) + '">'
        + escapeHtml(project.name || project.path) + ' · ' + escapeHtml(project.path) + '</option>').join('')
      + '</select></label>'
      + fieldset
      + '<div class="rmcp-form-foot"><button class="primary" type="submit"' + (blocked ? ' disabled' : '') + '>'
      + (blocked ? '添加中…' : '添加项目') + '</button>'
      + '<p class="rmcp-message" data-rmcp-message role="alert" aria-live="assertive" tabindex="-1"></p></div>'
      + '</form></section>'
    : '';

  const retry = refreshError
    ? '<p class="rmcp-message is-error" role="alert">' + escapeHtml(refreshError)
      + ' <button type="button" data-rmcp-retry>重新读取</button></p>'
    : '';
  host.innerHTML = head(true) + retry + url + projects + form + tasksPanel();
  host.setAttribute('aria-busy', 'false');
}

function renderError(message) {
  host.innerHTML = head(false) + '<section class="rmcp-panel">'
    + '<p class="rmcp-message is-error" role="alert" tabindex="-1">' + escapeHtml(message) + '</p>'
    + '<div class="rmcp-form-foot"><button type="button" data-rmcp-retry>重试</button></div></section>';
  host.setAttribute('aria-busy', 'false');
}

// A read belongs to the host and generation that started it. Anything that has
// since changed belongs to a different page instance and must not be rendered,
// even when the request itself already succeeded on the server. A newer read
// also supersedes older ones, so the slowest response cannot overwrite a fresher
// list whether the older read started on this page or a previous one.
function stale(mine, target) {
  return mine !== generation || !target || target !== host || !target.isConnected;
}

async function load(mine = generation, {keep = false} = {}) {
  const target = host;
  if (!target) return;
  const ticket = ++readTicket;
  busy = false;
  notice = '';
  target.setAttribute('aria-busy', 'true');
  // A background re-read after another page's write keeps what is on screen
  // until the new list arrives; wiping it would flash an unnecessary spinner.
  if (!keep) {
    target.innerHTML = head(false)
      + '<section class="rmcp-panel"><p class="rmcp-note">正在读取远程 MCP 配置…</p></section>';
  }
  let value;
  let failure;
  try {
    value = await api('gemini-mcp/workspaces');
  } catch (error) {
    failure = error;
  }
  if (ticket !== readTicket || stale(mine, target)) return;
  if (failure && (!keep || !state)) {
    renderError(failure.message);
    return;
  }
  const copyFocused = target.contains(document.activeElement)
    && document.activeElement.matches('[data-rmcp-copy]');
  if (!failure) state = normalize(value);
  render(failure?.message);
  if (copyFocused) target.querySelector('[data-rmcp-copy]')?.focus({preventScroll: true});
}

// One service interface for both hosts: api() already routes the management
// base (/api/console-management/) and the standalone console base (/api/,
// forwarded by the local console server) to the same gateway handler.
async function loadTasks({append = false} = {}) {
  if (!host || taskState.loading) return;
  if (append && !taskState.hasMore) return;
  const mine = generation;
  const target = host;
  taskState.loading = true;
  taskState.error = '';
  taskState.errorAppend = false;
  render();
  const params = new URLSearchParams({limit: '20'});
  if (append && taskState.nextCursor) params.set('cursor', taskState.nextCursor);
  try {
    const value = await api('huddle/remote-mcp-tasks?' + params.toString());
    if (stale(mine, target)) return;
    const page = normalizeTasks(value);
    taskState.tasks = append
      ? [...taskState.tasks, ...page.tasks.filter((row) => !taskState.tasks.some((seen) => seen.taskId === row.taskId))]
      : page.tasks;
    taskState.hasMore = page.hasMore;
    taskState.nextCursor = page.nextCursor;
    taskState.loaded = true;
  } catch (error) {
    if (stale(mine, target)) return;
    taskState.error = error.message || '读取失败';
    taskState.errorAppend = append;
    // A failed refresh keeps the rows on screen; a failed first load stays
    // unloaded so the entry point offers a retry instead of an empty list.
    if (!append && !taskState.loaded) taskState.tasks = [];
  } finally {
    if (!stale(mine, target)) {
      taskState.loading = false;
      render();
      const control = target.querySelector('[data-rmcp-tasks-more]')
        || target.querySelector('[data-rmcp-tasks-refresh]')
        || target.querySelector('[data-rmcp-tasks-load]')
        || target.querySelector('#rmcp-tasks-title');
      control?.focus?.({preventScroll: true});
    }
  }
}

export function bind(container) {
  const target = container?.querySelector?.('[data-remote-mcp]');
  if (!target) return;
  if (host === target && target.dataset.rmcpBound === '1') return;
  host = target;
  host.dataset.rmcpBound = '1';
  state = null;
  busy = false;
  notice = '';
  taskState = freshTaskState();
  clearTimeout(copyTimer);
  host.addEventListener('click', onClick);
  host.addEventListener('submit', onSubmit);
  void load(++generation);
}

window.remoteMcpBind = bind;

function onClick(event) {
  const retry = event.target.closest('[data-rmcp-retry]');
  if (retry) {
    retry.disabled = true;
    retry.textContent = '正在读取…';
    void load(++generation);
    return;
  }
  const copy = event.target.closest('[data-rmcp-copy]');
  if (copy) {
    const input = host?.querySelector('.rmcp-url');
    if (input) void copyText(copy, input.value);
    return;
  }
  const tasksRetry = event.target.closest('[data-rmcp-tasks-retry]');
  if (tasksRetry) { void loadTasks({append: taskState.errorAppend}); return; }
  const tasksLoad = event.target.closest('[data-rmcp-tasks-load]');
  if (tasksLoad) { void loadTasks(); return; }
  const tasksMore = event.target.closest('[data-rmcp-tasks-more]');
  if (tasksMore) { void loadTasks({append: true}); return; }
  const tasksRefresh = event.target.closest('[data-rmcp-tasks-refresh]');
  if (tasksRefresh) { void loadTasks(); return; }
  const code = event.target.closest('[data-rmcp-code]');
  if (code) void copyText(code, code.dataset.rmcpCode || '');
}

async function copyText(button, value) {
  let copied = false;
  try {
    await navigator.clipboard.writeText(value);
    copied = true;
  } catch {
    copied = legacyCopy(value);
  }
  const status = button.parentElement?.querySelector('[data-rmcp-copy-status]');
  if (status) {
    status.textContent = copied ? '已复制' : '复制失败';
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { status.textContent = ''; }, 2000);
    return;
  }
  // 代号按钮没有单独的状态行：把结果直接写在按钮上，两秒后恢复原文。
  if (!button.dataset.rmcpLabel) button.dataset.rmcpLabel = button.innerHTML;
  button.textContent = copied ? '已复制代号' : '复制失败';
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    if (button.isConnected) button.innerHTML = button.dataset.rmcpLabel;
    delete button.dataset.rmcpLabel;
  }, 2000);
}

// Clipboard access can be denied even on a secure origin; this path keeps
// copying available without leaving focus on the temporary field.
function legacyCopy(text) {
  const previousFocus = document.activeElement;
  const field = Object.assign(document.createElement('textarea'), {value: text});
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({preventScroll: true});
  }
}

function setFormBusy(form, on) {
  for (const control of form.querySelectorAll('select, input, button')) control.disabled = on;
  form.setAttribute('aria-busy', String(on));
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.textContent = on ? '添加中…' : '添加项目';
  if (on) form.querySelector('[data-rmcp-message]')?.replaceChildren();
}

async function onSubmit(event) {
  const form = event.target.closest('[data-rmcp-form]');
  if (!form) return;
  event.preventDefault();
  // One write at a time for the module: a submission from a detached page and
  // a new submission on the current page must never race each other.
  if (!host?.isConnected || !host.contains(form) || busy || write) return;
  const data = new FormData(form);
  const projectId = String(data.get('projectId') || '');
  const access = data.get('access') === 'write' ? 'write' : 'read';
  if (!projectId) return;
  const project = state?.availableProjects.find((row) => row.id === projectId);
  // Snapshot the page instance this submission belongs to. If the user leaves
  // and comes back, bind() swaps host and bumps generation; the response below
  // then belongs to a page nobody is looking at and must change nothing.
  const mine = generation;
  const target = host;
  busy = true;
  notice = '';
  setFormBusy(form, true);
  let value = null;
  let failure = null;
  try {
    // api() throws synchronously when the page has no console token, so the
    // call itself belongs inside this try: otherwise the form would stay busy
    // forever with no way to retry.
    write = api('gemini-mcp/workspaces/add', {projectId, access});
    value = await write;
  } catch (error) {
    failure = error;
  }
  write = null;
  if (stale(mine, target)) {
    // This submission belonged to a page that is gone: only the page on screen
    // now may re-read. Do not touch its form, busy flag or focus.
    if (host?.isConnected) void load(generation, {keep: true});
    return;
  }
  busy = false;
  if (failure) {
    // The write settled on the page that started it: restore the form there and
    // show the error in place. No server state is assumed to have changed.
    setFormBusy(form, false);
    const message = form.querySelector('[data-rmcp-message]');
    if (message) {
      message.textContent = failure.message;
      message.focus();
    }
    return;
  }
  // Same page, successful add: show the confirmation and keep the existing
  // focus behaviour. A re-read is unnecessary because this response is fresh.
  state = normalize(value);
  notice = '已添加“' + (project?.name || project?.path || '项目') + '”。';
  render();
  const select = target.querySelector('[data-rmcp-form] select');
  if (select) select.focus();
  else target.querySelector('[data-rmcp-projects-title]')?.focus();
}
