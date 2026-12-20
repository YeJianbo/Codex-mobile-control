// 全局活动页。挂载在控制台侧栏的「活动」下，首屏只显示运行中的条目，
// 点开一条才读它的节点、消息和 peer 问答。
//
// 数据都来自服务端已有的投影：ZCode 的 dwf_* 表、WorkflowStudio 的运行账本、
// 网关的 SidebarStatusCache 与 peer-grants。这个模块不推断状态，也不补造
// 一个「大概在跑」的列表。
const SOURCE_LABELS = {zcode: 'ZCode', studio: '工作流', thread: '会话'};
const STATUS_LABELS = {
  running: '执行中', waiting_approval: '等待确认', pending: '等待开始',
  completed: '已完成', failed: '失败', stopped: '已停止', cancelled: '已停止',
};
const NODE_STATUS = {
  running: '执行中', waiting_approval: '等待确认', completed: '已完成', failed: '失败',
  pending: '待执行', skipped: '未执行', queued: '等待中',
};

let host = null;
let state = null;
let generation = 0;
let loadTicket = 0;
let detailTicket = 0;
let visibilityHandler = null;

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function api(path) {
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
  return fetch(base + path, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(25000),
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

/** 实测 token 写成紧凑数字；没有数据就不显示，不写 0。 */
function tokenText(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '';
  if (number >= 1e8) return (number / 1e8).toFixed(1).replace(/\.0$/, '') + ' 亿';
  if (number >= 1e4) return (number / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万';
  return String(Math.round(number));
}

function agoText(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const minutes = Math.floor((Date.now() - ms) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function normalize(payload) {
  const projects = Array.isArray(payload?.projects) ? payload.projects : [];
  return {
    projects: projects.map((group) => ({
      project: typeof group.project === 'string' ? group.project : '',
      projectPath: typeof group.projectPath === 'string' ? group.projectPath : '',
      entries: (Array.isArray(group.entries) ? group.entries : []).map((entry) => ({
        source: typeof entry.source === 'string' ? entry.source : '',
        id: typeof entry.id === 'string' ? entry.id : '',
        title: typeof entry.title === 'string' ? entry.title : '',
        status: typeof entry.status === 'string' ? entry.status : '',
        tokens: Number.isFinite(Number(entry.tokens)) && Number(entry.tokens) > 0 ? Number(entry.tokens) : null,
        current: typeof entry.current === 'string' ? entry.current : '',
        model: typeof entry.model === 'string' ? entry.model : '',
        actor: typeof entry.actor === 'string' ? entry.actor : '',
        harness: typeof entry.harness === 'string' ? entry.harness : '',
        updatedAt: Number(entry.updatedAt) || 0,
        steps: entry.steps && typeof entry.steps === 'object'
          ? {done: Number(entry.steps.done) || 0, total: Number(entry.steps.total) || 0, running: Number(entry.steps.running) || 0, failed: Number(entry.steps.failed) || 0}
          : null,
      })).filter((entry) => entry.id),
    })).filter((group) => group.entries.length),
    counts: payload?.counts && typeof payload.counts === 'object' ? payload.counts : {},
    peerGrants: (Array.isArray(payload?.peerGrants) ? payload.peerGrants : [])
      .filter((grant) => grant && typeof grant.id === 'string'),
    readAt: Number(payload?.readAt) || 0,
  };
}

function head(running) {
  return '<div class="ga-head"><h1>活动</h1>'
    + (running ? `<p>${running} 个在跑</p>` : '')
    + '</div>';
}

function rowKey(entry) {
  return entry.source + ':' + entry.id;
}

function entryRow(entry) {
  const tokens = tokenText(entry.tokens);
  const steps = entry.steps && entry.steps.total
    ? `${entry.steps.done}/${entry.steps.total} 步`
    : '';
  const detail = [entry.actor, entry.model].filter(Boolean).join(' · ');
  const meta = [entry.current ? '正在：' + entry.current : '', detail, steps]
    .filter(Boolean).map((part) => '<span>' + escapeHtml(part) + '</span>').join('');
  const selected = state.selected === rowKey(entry);
  return '<button type="button" class="ga-row" data-ga-open="' + escapeHtml(rowKey(entry)) + '"'
    + ' aria-pressed="' + (selected ? 'true' : 'false') + '">'
    + '<span class="ga-row-top"><span class="ga-source" data-source="' + escapeHtml(entry.source) + '">'
    + escapeHtml(SOURCE_LABELS[entry.source] || entry.source) + '</span>'
    + '<span class="ga-title">' + escapeHtml(entry.title) + '</span>'
    + '<span class="ga-status" data-state="' + escapeHtml(entry.status) + '">'
    + escapeHtml(STATUS_LABELS[entry.status] || entry.status) + '</span></span>'
    + (meta ? '<span class="ga-row-meta">' + meta + '</span>' : '')
    + '<span class="ga-row-foot">'
    + (tokens ? '<span class="ga-tokens">' + escapeHtml(tokens) + ' token</span>' : '')
    + (entry.harness ? '<span>' + escapeHtml(entry.harness) + '</span>' : '')
    + (entry.updatedAt ? '<span>' + escapeHtml(agoText(entry.updatedAt)) + '</span>' : '')
    + '</span></button>';
}

function grantRow(grant) {
  const key = 'grant:' + grant.id;
  const selected = state.selected === key;
  return '<button type="button" class="ga-row ga-row-grant" data-ga-grant="' + escapeHtml(grant.id) + '"'
    + ' aria-pressed="' + (selected ? 'true' : 'false') + '">'
    + '<span class="ga-row-top"><span class="ga-source" data-source="peer">跨项目</span>'
    + '<span class="ga-title">' + escapeHtml(grant.leftProject || '?') + ' ⇄ ' + escapeHtml(grant.rightProject || '?') + '</span>'
    + '</span>'
    + '<span class="ga-row-foot"><span>上限 ' + escapeHtml(String(grant.maxMessages || 0)) + ' 条</span>'
    + '<span>' + escapeHtml(agoText(Date.parse(grant.createdAt || ''))) + '</span></span></button>';
}

function renderDetail() {
  const slot = host?.querySelector('[data-ga-detail]');
  if (!slot) return;
  if (!state.detail) {
    slot.innerHTML = state.detailError
      ? '<p class="ga-note is-error" role="alert">' + escapeHtml(state.detailError) + '</p>'
      : '';
    return;
  }
  const detail = state.detail;
  const tokens = tokenText(detail.tokens);
  const nodes = Array.isArray(detail.nodes) ? detail.nodes : [];
  const peers = Array.isArray(detail.peerMessages) ? detail.peerMessages : [];
  // 运行自己的过程记录与跨项目授权的消息是两份不同的数据：前者按运行读，
  // 后者按授权读。别用同一个字段兜住两种来源。
  const events = Array.isArray(detail.events) ? detail.events : Array.isArray(state.grantMessages) ? state.grantMessages : null;
  const headLine = '<div class="ga-detail-head"><h2>' + escapeHtml(detail.title || '运行') + '</h2>'
    + '<span class="ga-status" data-state="' + escapeHtml(detail.status || '') + '">'
    + escapeHtml(STATUS_LABELS[detail.status] || detail.status || '') + '</span>'
    + (tokens ? '<span class="ga-tokens">' + escapeHtml(tokens) + ' token</span>' : '') + '</div>';

  if (detail.openPath) {
    slot.innerHTML = headLine + '<p><a class="ga-link" href="' + escapeHtml(detail.openPath) + '">打开会话 ↗</a></p>';
    return;
  }

  const nodeList = nodes.length
    ? '<ul class="ga-nodes">' + nodes.map((node) => '<li>'
      + '<span class="ga-status" data-state="' + escapeHtml(node.status) + '">'
      + escapeHtml(NODE_STATUS[node.status] || node.status) + '</span>'
      + '<span class="ga-node-title">' + escapeHtml(node.title || '') + '</span>'
      + (node.model ? '<small>' + escapeHtml(node.model) + '</small>' : '')
      + (node.activity ? '<small>' + escapeHtml(node.activity) + '</small>' : '')
      + '</li>').join('') + '</ul>'
    : '';

  const peerList = peers.length
    ? '<div class="ga-messages">' + peers.map((message) => '<article class="ga-message">'
      + '<div class="ga-message-route"><b>' + escapeHtml(message.fromName || message.from || '') + '</b>'
      + '<span aria-hidden="true">→</span>'
      + '<b>' + escapeHtml(message.toName || message.to || '') + '</b>'
      + (message.createdAt ? '<time>' + escapeHtml(agoText(Date.parse(message.createdAt))) + '</time>' : '')
      + '</div><p>' + escapeHtml(message.text || '') + '</p></article>').join('') + '</div>'
    : '';

  slot.innerHTML = headLine
    + nodeList
    + peerList
    + (state.detailError ? '<p class="ga-note is-error" role="alert">' + escapeHtml(state.detailError) + '</p>' : '')
    + (state.peerLoading ? '<p class="ga-note">读取中…</p>' : '')
    + (events?.length ? '<details class="ga-events" open><summary>'
      + (state.selected.startsWith('grant:') ? '协作消息' : '过程记录')
      + `<small>${events.length} 条</small></summary>`
      + '<div class="ga-events-list">' + events.map((event) => '<p>'
        + '<span>' + escapeHtml(event.kind || '') + '</span>'
        + escapeHtml(event.text || '')
        + (event.at ? '<time>' + escapeHtml(agoText(Number(event.at))) + '</time>' : '')
        + '</p>').join('') + '</div></details>' : '');
}

function render() {
  if (!host) return;
  host.setAttribute('aria-busy', 'false');
  if (state.error) {
    host.innerHTML = head(0)
      + '<section class="ga-panel"><p class="ga-note is-error" role="alert">' + escapeHtml(state.error) + '</p>'
      + '<div class="ga-foot"><button type="button" data-ga-reload>重新读取</button></div></section>';
    return;
  }
  const total = state.projects.reduce((sum, group) => sum + group.entries.length, 0);
  const sections = state.projects.map((group) => '<section class="ga-panel">'
    + '<header class="ga-project"><h2>' + escapeHtml(group.project || group.projectPath) + '</h2>'
    + '<small>' + escapeHtml(group.projectPath) + '</small>'
    + '<span>' + group.entries.length + '</span></header>'
    + '<div class="ga-rows">' + group.entries.map(entryRow).join('') + '</div></section>').join('');

  const grants = state.peerGrants.length
    ? '<section class="ga-panel"><header class="ga-project"><h2>跨项目</h2>'
      + '<span>' + state.peerGrants.length + '</span></header>'
      + '<div class="ga-rows">' + state.peerGrants.map(grantRow).join('') + '</div></section>'
    : '';

  const empty = total
    ? ''
    : '<section class="ga-panel"><p class="ga-note">现在没有在跑的运行。</p></section>';

  host.innerHTML = head(total)
    + '<div class="ga-body"><div class="ga-list">' + sections + empty + grants + '</div>'
    + '<div class="ga-detail" data-ga-detail aria-live="polite"></div></div>';
  renderDetail();
}

async function load({keep = false} = {}) {
  if (!host) return;
  const target = host;
  const ticket = ++loadTicket;
  const mine = generation;
  if (!keep) {
    state.error = '';
    target.setAttribute('aria-busy', 'true');
    target.innerHTML = head(0)
      + '<section class="ga-panel"><p class="ga-note">正在读取活动…</p></section>';
  }
  let payload;
  try {
    payload = await api('activity');
  } catch (error) {
    if (mine !== generation || ticket !== loadTicket || target !== host) return;
    state.error = error.message;
    render();
    return;
  }
  if (mine !== generation || ticket !== loadTicket || target !== host) return;
  const next = normalize(payload);
  // 刷新时保留用户已经点开的那一条；它可能已经结束，但页面不该自己把
  // 阅读位置收起来。
  state.projects = next.projects;
  state.counts = next.counts;
  state.peerGrants = next.peerGrants;
  state.readAt = next.readAt;
  state.error = '';
  render();
}

function findEntry(key) {
  for (const group of state.projects) {
    for (const entry of group.entries) if (rowKey(entry) === key) return entry;
  }
  return null;
}

async function openDetail(key) {
  const entry = findEntry(key);
  if (!entry) return;
  state.selected = key;
  state.detail = null;
  state.detailError = '';
  state.grantMessages = null;
  state.peerLoading = false;
  render();
  const ticket = ++detailTicket;
  const mine = generation;
  const slot = host?.querySelector('[data-ga-detail]');
  if (slot) slot.innerHTML = '<p class="ga-note">读取中…</p>';
  let payload;
  try {
    payload = await api('activity/detail?source=' + encodeURIComponent(entry.source) + '&id=' + encodeURIComponent(entry.id));
  } catch (error) {
    if (mine !== generation || ticket !== detailTicket) return;
    state.detailError = error.message;
    state.detail = null;
    renderDetail();
    return;
  }
  if (mine !== generation || ticket !== detailTicket) return;
  state.detail = payload && typeof payload === 'object' ? {...payload, title:payload.title || entry.title} : null;
  renderDetail();
}

async function openGrant(grantId) {
  state.selected = 'grant:' + grantId;
  state.detail = {id: grantId, title: '跨项目通信', status: '', nodes: [], peerMessages: [], openPath: ''};
  state.grantMessages = null;
  state.detailError = '';
  render();
  const ticket = ++detailTicket;
  const mine = generation;
  state.peerLoading = true;
  renderDetail();
  let payload;
  try {
    payload = await api('activity/peer-grant?grantId=' + encodeURIComponent(grantId));
  } catch (error) {
    if (mine !== generation || ticket !== detailTicket) return;
    state.peerLoading = false;
    state.detailError = error.message;
    renderDetail();
    return;
  }
  if (mine !== generation || ticket !== detailTicket) return;
  const grant = state.peerGrants.find((item) => item.id === grantId);
  const label = (taskId) => taskId === grant?.leftTaskId ? grant.leftProject : taskId === grant?.rightTaskId ? grant.rightProject : '';
  state.peerLoading = false;
  state.grantMessages = (Array.isArray(payload?.messages) ? payload.messages : []).map((row) => ({
    kind: [row.fromName || label(row.from), row.toName || label(row.to)].filter(Boolean).join(' → '),
    text: row.text || '',
    at: Date.parse(row.createdAt || '') || null,
  }));
  renderDetail();
}

function onClick(event) {
  const open = event.target.closest('[data-ga-open]');
  if (open) { void openDetail(open.dataset.gaOpen); return; }
  const grant = event.target.closest('[data-ga-grant]');
  if (grant) { void openGrant(grant.dataset.gaGrant); return; }
  if (event.target.closest('[data-ga-reload]')) { void load(); return; }
}

export function bind(container) {
  const target = container?.querySelector?.('[data-global-activity]');
  if (!target) return;
  if (host === target && target.dataset.gaBound === '1') return;
  // 侧栏换页只替换 #app 的子节点，模块本身还活着：上一个实例的文档级监听
  // 必须先摘掉，否则每进一次页面就多一个。
  if (visibilityHandler) document.removeEventListener('visibilitychange', visibilityHandler);
  host = target;
  host.dataset.gaBound = '1';
  state = {projects: [], peerGrants: [], counts: {}, selected: '', detail: null, detailError: '', grantMessages: null, peerLoading: false, error: '', readAt: 0};
  const mine = ++generation;
  host.addEventListener('click', onClick);
  void load();
  // 活动变化不快，不值得后台轮询：切回这个标签页时重读一次，其余靠重读按钮。
  // 这样点开的那一条也不会被定时刷新打断。
  visibilityHandler = () => {
    if (mine !== generation || !host?.isConnected || document.visibilityState === 'hidden') return;
    if (!state.selected) void load({keep: true});
  };
  document.addEventListener('visibilitychange', visibilityHandler);
}

window.globalActivityBind = bind;

// 页面自己挂载：侧栏路由用 innerHTML 换页，没有给这个模块留 binder 调用点。
// 监听整个文档的子树变化，只在这个页面出现且未绑定时接管一次。
function mountWhenPresent() {
  // 侧栏图标表由 vendor bundle 拥有，另外两个页面补丁已经各占住它的尾部，
  // 再插一项会破坏它们的完整匹配。这里只替换「活动」这一个链接里的 svg。
  const link = document.querySelector('.sidebar-nav a[href="#activity"] svg path');
  if (link && !link.closest('[data-ga-icon]')) {
    link.setAttribute('d', 'M4 13h4v7H4z M10 6h4v14h-4z M16 10h4v10h-4z');
    link.parentElement?.setAttribute('data-ga-icon', '1');
  }
  const page = document.querySelector('[data-global-activity]');
  if (!page || page.dataset.gaBound === '1') return;
  bind(page.closest('#app') || page.parentElement || document.body);
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountWhenPresent, {once: true});
} else {
  mountWhenPresent();
}
if (typeof MutationObserver === 'function') {
  new MutationObserver(mountWhenPresent).observe(document.documentElement, {childList: true, subtree: true});
}

