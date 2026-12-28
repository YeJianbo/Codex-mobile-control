// 模型与供应商：把各 harness 的配置面板统一成「状态 + 额度摘要 + 原生配置区」结构。
// 复用 console-management-client.js 共享契约与读取缓存，避免重复请求和工具函数。
import {
  api,
  currentHashParts,
  esc,
  fetchQuotas,
  formatCompactNumber,
  formatPercent,
  formatRelativeTime,
  formatShortTime,
  planLabel,
  quotaTone,
  subscribeRouteMount,
  windowLabel,
} from './console-management-client.js';

const HASH = 'modelAccounts';
const LABELS = {
  codex: 'Codex',
  claude: 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  deepseek: 'DeepSeek Harness',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  gemini: 'Gemini CLI',
  'grok build': 'Grok Build',
  grokbuild: 'Grok Build',
  pi: 'Pi',
};
const SOURCE_BY_PANE = {
  codex: 'codex',
  claude: 'claude',
  'claude-desktop': 'claude',
  deepseek: 'deepseek',
  opencode: 'opencode',
  hermes: 'hermes',
  gemini: null,
  'grok build': 'grok',
  grokbuild: 'grok',
};
const APP_BY_PANE = {
  codex: 'codex',
  claude: 'claude',
  'claude-desktop': 'claude-desktop',
  opencode: 'opencode',
  hermes: 'hermes',
  gemini: 'gemini',
  'grok build': 'grokbuild',
  grokbuild: 'grokbuild',
};

let overview = null;
let harnesses = null;
let loading = false;
let tried = false;

function bars(windows, max = 2) {
  const usable = (Array.isArray(windows) ? windows : windows ? [windows] : [])
    .filter((row) => row && row.remainingPercent != null);
  if (!usable.length) return '<p class="ht-empty">暂无额度记录</p>';
  const list = usable.slice(0, max);
  const rows = list.map((row) => {
    const state = quotaTone(row.remainingPercent);
    const pct = formatPercent(row.remainingPercent);
    const value = row.total
      ? `${pct}% · ${formatCompactNumber(row.remaining)}/${formatCompactNumber(row.total)}`
      : `${pct}%`;
    const reset = row.resetsAt ? `<small>重置 ${esc(formatShortTime(row.resetsAt))}</small>` : '';
    const fill = Math.max(0, Math.min(100, Number(row.remainingPercent) || 0));
    return `<div class="ht-bar is-${state}">
      <div class="ht-bar-head"><span>${esc(windowLabel(row.name || row.label, row.durationMins))}</span><b>${esc(value)}</b></div>
      <div class="ht-bar-track"><i data-ht-pct="${fill}"></i></div>
      ${reset}
    </div>`;
  }).join('');
  const hidden = usable.length - list.length;
  return `<div class="ht-bars">${rows}${hidden > 0 ? `<p class="ht-note">另有 ${hidden} 项额度</p>` : ''}</div>`;
}

function appFor(key) {
  const id = APP_BY_PANE[key];
  return id ? (harnesses?.apps?.[id] || null) : null;
}

function currentName(app, key, pane) {
  const profiles = app?.profiles || [];
  if (key === 'claude-desktop') {
    // 优先读取实时 DOM 中高亮为「当前」的行，避免切换后缓存未刷新导致错显 CC Switch 的默认项（如 Krill copy）。
    const liveRow = [...(pane?.querySelectorAll('.harness-profile') || [])]
      .find((row) => row.querySelector('.badge.green, .badge')?.textContent?.trim() === '当前');
    const liveName = liveRow?.querySelector('b')?.textContent?.trim();
    if (liveName) return liveName;
    const desktop = harnesses?.desktop;
    if (desktop?.mode === '1p') return profiles.find((row) => row.category === 'official')?.name || '官方模式';
    if (desktop?.profileApplied && desktop?.providerId) {
      const hit = profiles.find((row) => row.id === desktop.providerId);
      if (hit) return hit.name;
    }
  }
  if (app?.activeId) {
    const hit = profiles.find((row) => row.id === app.activeId);
    if (hit) return hit.name;
  }
  const marked = profiles.find((row) => row.selectedInCCSwitch);
  if (marked) return marked.name;
  const cc = profiles.find((row) => row.id === app?.ccSwitchCurrentId);
  if (cc) return cc.name;
  if (profiles.length === 1) return profiles[0].name;
  return profiles.length ? '未选择' : '';
}

function statusTile(key) {
  const app = appFor(key);
  const pane = document.querySelector(`[data-harness-pane="${key}"]`);
  const rows = pane ? pane.querySelectorAll('.hrow').length : 0;
  const piCards = key === 'pi' && pane ? pane.querySelectorAll('.pi-provider-card').length : 0;
  const profiles = (app?.profiles?.length || 0) || rows || piCards;
  const current = (key === 'pi' ? '' : currentName(app, key, pane))
    || pane?.querySelector('.hrow strong')?.textContent?.trim()
    || pane?.querySelector('.model-account-card .panel-head .muted, .model-account-card .panel-head span')?.textContent?.trim()
    || '';
  const source = key === 'pi' ? 'models.json' : app ? (app.external ? 'CC Switch' : app.managed ? 'Local Console' : '本机') : '本机配置';
  const configured = profiles > 0 || /已配置|已找到|已识别/.test(pane?.textContent || '');
  const level = configured ? 'ok' : 'warn';
  return `<article class="ht-tile ht-status" data-ht-tile="status">
    <header><h3>${esc(LABELS[key] || key)}</h3><span class="ht-chip is-${level}">${configured ? '已配置' : '未配置'}</span></header>
    <dl class="ht-kv">
      <div><dt>配置</dt><dd>${profiles ? profiles + ' 项' : '—'}</dd></div>
      <div><dt>当前</dt><dd>${esc(current || '—')}</dd></div>
      <div><dt>来源</dt><dd>${esc(source)}</dd></div>
    </dl>
  </article>`;
}

function sourceFor(key) {
  const id = SOURCE_BY_PANE[key];
  if (!id) return null;
  return overview?.sources?.find((row) => (row.sourceId || row.source) === id) || null;
}

function quotaTile(key) {
  const id = SOURCE_BY_PANE[key];
  if (!id || !overview) return '';
  const row = sourceFor(key);
  const accounts = Array.isArray(row?.accounts) ? row.accounts : [];
  const account = accounts.find((item) => item.active) || accounts.find((item) => item.configured !== false) || accounts[0] || null;
  if (row && (row.disabled || row.status === 'disabled')) {
    return `<article class="ht-tile ht-quota" data-ht-tile="quota"><header><h3>当前额度</h3><span class="ht-tag">${esc(row.label || id)}</span></header><p class="ht-empty">该 Harness 已在运行状态页关闭</p></article>`;
  }
  if (!row || !row.supported || !account) return '';
  const label = row.label || id;
  const windows = Array.isArray(account.windows) ? account.windows : account.windows ? [account.windows] : [];
  const accountId = account.accountId ?? account.id ?? '';
  return `<article class="ht-tile ht-quota" data-ht-tile="quota">
    <header><h3>当前额度</h3><span class="ht-tag">${esc(label)}</span><a class="ht-refresh" href="#usage?source=${encodeURIComponent(id)}&account=${encodeURIComponent(accountId)}">额度中心 →</a></header>
    <p class="ht-who">${esc(account.accountLabel || account.label || account.email || account.name || '当前账号')}${account.plan ? `<span class="ht-plan">${esc(planLabel(account.plan))}</span>` : ''}</p>
    ${windows.length ? bars(windows, 2) : `<p class="ht-empty">${esc(account.error || account.reason || '暂无额度记录')}</p>`}
    <small class="ht-foot">${account.updatedAt ? '更新 ' + esc(formatRelativeTime(account.updatedAt)) : row.updatedAt ? '检查 ' + esc(formatRelativeTime(row.updatedAt)) : ''}</small>
  </article>`;
}

function decorate(pane) {
  const key = pane.dataset.harnessPane;
  const providers = pane.querySelector(':scope > .harness-codex-providers');
  if (providers) providers.dataset.htWide = '1';
  // 不再把 Claude Desktop 的「混合供应商」「Codex 额度」强行搬进 codex pane，
  // 它们属于 Claude Desktop 自己，各自留在所属 pane 内展示。
  for (const panel of pane.querySelectorAll(':scope > .panel')) {
    const heavy = panel.matches('.claude-profile-manager, .desktop-mixed-route') || Boolean(panel.querySelector('form, .hlist'));
    if (heavy) panel.dataset.htWide = '1';
    else delete panel.dataset.htWide;
  }
  const card = pane.querySelector(':scope > .model-account-card');
  const statusHtml = card ? '' : statusTile(key);
  const quotaHtml = quotaTile(key);
  const status = pane.querySelector(':scope > [data-ht-tile="status"]');
  const quota = pane.querySelector(':scope > [data-ht-tile="quota"]');
  if (!statusHtml && status) status.remove();
  else if (statusHtml && !status) pane.insertAdjacentHTML('afterbegin', statusHtml);
  else if (status && status.outerHTML !== statusHtml) status.outerHTML = statusHtml;
  if (!quotaHtml && quota) quota.remove();
  else if (quotaHtml && !quota) pane.insertAdjacentHTML('afterbegin', quotaHtml);
  else if (quota && quota.htMarkup !== quotaHtml) quota.outerHTML = quotaHtml;
  const renderedQuota = pane.querySelector(':scope > [data-ht-tile="quota"]');
  if (renderedQuota) {
    renderedQuota.htMarkup = quotaHtml;
    for (const bar of renderedQuota.querySelectorAll('[data-ht-pct]')) bar.style.width = bar.dataset.htPct + '%';
  }
  const tiles = [...pane.children].filter((node) => !node.hasAttribute('data-ht-wide')).length;
  if (pane.dataset.htCount !== String(tiles)) pane.dataset.htCount = String(tiles);
}

function labelChips() {
  for (const chip of document.querySelectorAll('.harness-chip')) {
    if (chip.dataset.htLabel) continue;
    const key = chip.dataset.harness;
    if (!LABELS[key]) continue;
    const label = document.createElement('span');
    label.className = 'ht-chip-label';
    label.textContent = LABELS[key];
    chip.append(label);
    chip.dataset.htLabel = '1';
  }
}

async function load() {
  if (loading) return;
  loading = true;
  tried = true;
  try {
    if (!overview) overview = await fetchQuotas({});
    if (!harnesses) harnesses = await api('harnesses').catch(() => null);
  } catch { /* retain partial */ }
  loading = false;
  mount();
}

function mount() {
  labelChips();
  if (currentHashParts().route !== HASH) return;
  const panes = [...document.querySelectorAll('.harness-workspace-pane')];
  if (!panes.length) return;
  for (const pane of panes) decorate(pane);
  if (!overview && !loading && !tried) void load();
}

document.addEventListener('change', (event) => {
  if (event.target.matches?.('select[data-harness-choice]')) mount();
});

subscribeRouteMount(mount);
