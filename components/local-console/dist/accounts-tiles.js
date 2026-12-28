// 账号管理页：集中管理 Codex / AGY / Claude / ZCode / OpenCode / ECNU 的登录身份、切换与隔离策略。
import {
  api,
  attachFormValidation,
  confirmModal,
  consumeRouteQuery,
  currentHashParts,
  esc,
  expiryStatus,
  fetchQuotas,
  formatPercent,
  formatRelativeTime,
  formatShortTime,
  installDialogDismissGuard,
  invalidateQuotasCache,
  planLabel,
  quotaTone,
  quotaToneLabel,
  setHashRoute,
  subscribeRouteMount,
  windowLabel,
} from './console-management-client.js';
import {serviceIcon} from './service-icons.js';

const TAB_ACCOUNTS = 'accounts';

const SURFACES = [
  { id: 'all', label: '全部', actions: ['all-refresh'] },
  { id: 'codex', label: 'Codex', actions: ['codex-login'] },
  { id: 'agy', label: 'AGY', actions: ['agy-save-current', 'agy-import', 'agy-refresh'] },
  { id: 'claude', label: 'Claude Code', actions: ['claude-import', 'claude-refresh'] },
  { id: 'zcode', label: 'ZCode', actions: [] },
  { id: 'opencode', label: 'OpenCode', actions: [] },
  { id: 'ecnu', label: 'ECNU', actions: [] },
];

const ACTION_LABELS = {
  'all-refresh': '刷新全部额度',
  'codex-login': '重新登录 ChatGPT',
  'agy-save-current': '保存当前账号',
  'agy-import': '从 Tools 导入',
  'agy-refresh': '刷新 AGY 额度',
  'claude-import': '保存当前配置',
  'claude-refresh': '读取 CLI 额度',
};

const CATEGORY = {
  aggregator: '聚合中转',
  cn_official: '国内官方',
  official: '官方',
  custom: '自定义',
};

let shell = null;
let surface = 'all';
let busy = '';
let statusNotice = { text: '', tone: 'ok' };
let claudeFilter = '';
let loadRevision = 0;
let isolationDraft = null;
let isolationServerKey = '';
let configDialog = null;
let configModalState = { target: '', loading: false, busy: false, notice: null, harnesses: null, claude: null, zcode: null, opencode: null };
const raw = { quotas: null, state: null, agy: null, claude: null };

function initials(label) {
  const source = String(label || '?').trim();
  const at = source.indexOf('@');
  return (at > 0 ? source.slice(0, 1) : source.slice(0, 2)).toUpperCase();
}

function sourceOf(id) {
  const list = raw.quotas?.sources || [];
  return list.find((row) => (row.sourceId || row.source) === id) || null;
}

function agyBaseModelId(id) {
  return String(id || '')
    .replace(/^antigravity::(?:desktop\/|acp\/)?/, '')
    .replace(/-(low|medium|high|xhigh|max)$/, '')
    .trim();
}

function serializeIsolation(iso) {
  if (!iso) return '';
  return JSON.stringify({
    enabled: !!iso.enabled,
    systemModels: [...new Set((iso.systemModels || []).map((m) => String(m || '').trim()).filter(Boolean))].sort(),
  });
}

function syncIsolationDraft(agy, force = false) {
  const iso = agy?.isolation;
  if (!iso) return;
  const serverSnap = {
    enabled: !!iso.enabled,
    systemModels: [...new Set((iso.systemModels || agy?.systemModels || []).map((m) => String(m || '').trim()).filter(Boolean))].sort(),
  };
  const nextServerKey = JSON.stringify(serverSnap);
  const dirty = isolationDraft && serializeIsolation(isolationDraft) !== isolationServerKey;
  if (!force && dirty) {
    isolationServerKey = nextServerKey;
    return;
  }
  isolationServerKey = nextServerKey;
  isolationDraft = {
    enabled: serverSnap.enabled,
    systemModels: [...serverSnap.systemModels],
    customModel: force ? '' : (isolationDraft?.customModel || ''),
  };
}

function isIsolationDirty() {
  return Boolean(isolationDraft && isolationServerKey && serializeIsolation(isolationDraft) !== isolationServerKey);
}

function agyCandidateModels() {
  const seen = new Set(isolationDraft?.systemModels || []);
  for (const row of raw.state?.models || []) {
    const id = String(row?.id || row?.slug || row?.model || '');
    if (!id.startsWith('antigravity::')) continue;
    const base = agyBaseModelId(id);
    if (base && base !== 'default') seen.add(base);
  }
  return [...seen].sort();
}

function compactWindows(windows) {
  return (windows || [])
    .filter((w) => w && typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent))
    .slice(0, 4)
    .map((w) => {
      const pct = Math.max(0, Math.min(100, Math.round(w.remainingPercent * 10) / 10));
      const tone = quotaTone(pct);
      const reset = formatShortTime(w.resetsAt || w.reset_at);
      return {
        label: windowLabel(w.name || w.label, w.durationMins),
        pct,
        tone,
        toneText: quotaToneLabel(tone, pct),
        reset: reset === '—' ? '' : reset,
      };
    });
}

// ---- 视图模型 ----

function codexView() {
  const src = sourceOf('codex');
  const stateAccounts = raw.state?.accounts || {};
  const info = expiryStatus(stateAccounts.expiresAt);
  const quotaById = new Map((src?.accounts || []).map((row) => [String(row.accountId ?? row.id ?? ''), row]));
  const stateItems = Array.isArray(stateAccounts.items) ? stateAccounts.items : [];

  const mergedIds = new Set();
  const cards = [];

  for (const item of stateItems) {
    const id = String(item.id || item.email || '');
    mergedIds.add(id);
    const q = quotaById.get(id) || (item.active ? src?.accounts?.[0] : null);
    const isActive = !!item.active;
    const liveWindows = isActive && stateAccounts.liveUsage
      ? [
          stateAccounts.liveUsage.primary && { name: '5h', remainingPercent: 100 - Number(stateAccounts.liveUsage.primary.used_percent ?? 100), resetsAt: stateAccounts.liveUsage.primary.resetsAt || stateAccounts.liveUsage.primary.reset_at },
          stateAccounts.liveUsage.secondary && { name: '7d', remainingPercent: 100 - Number(stateAccounts.liveUsage.secondary.used_percent ?? 100), resetsAt: stateAccounts.liveUsage.secondary.resetsAt || stateAccounts.liveUsage.secondary.reset_at },
        ].filter(Boolean)
      : (q?.windows || [
          item.primary && { name: '5h', remainingPercent: 100 - Number(item.primary.used_percent ?? 100), resetsAt: item.primary.resetsAt || item.primary.reset_at },
          item.secondary && { name: '7d', remainingPercent: 100 - Number(item.secondary.used_percent ?? 100), resetsAt: item.secondary.resetsAt || item.secondary.reset_at },
        ].filter(Boolean));
    cards.push({
      key: id,
      serviceId: 'codex',
      name: item.alias || item.email || q?.label || 'Codex 账号',
      sub: [item.alias && item.email ? item.email : '', planLabel(item.plan || q?.plan), item.workspace].filter(Boolean).join(' · ') || 'ChatGPT',
      active: isActive,
      badges: isActive ? [{ text: '当前使用', tone: 'cli' }] : [{ text: '已保存快照', tone: 'neutral' }],
      windows: compactWindows(liveWindows),
      meta: q?.error || (q?.updatedAt ? `采样于 ${formatRelativeTime(q.updatedAt)}` : item.updatedAt ? `更新于 ${formatRelativeTime(item.updatedAt)}` : ''),
      metaTone: q?.stale ? 'warn' : '',
      quotaLink: { source: 'codex', account: id },
      actions: isActive ? [] : [{ type: 'codex-switch', id, label: '设为当前账号', name: item.alias || item.email || id }],
    });
  }

  for (const row of src?.accounts || []) {
    const id = String(row.accountId ?? row.id ?? row.label ?? '');
    if (mergedIds.has(id)) continue;
    cards.push({
      key: id,
      serviceId: 'codex',
      name: row.accountLabel || row.label || row.email || 'Codex 账号',
      sub: planLabel(row.plan) || 'ChatGPT',
      active: !!row.active,
      badges: row.active ? [{ text: '当前使用', tone: 'cli' }] : [],
      windows: compactWindows(row.windows),
      meta: row.error || (row.updatedAt ? `采样于 ${formatRelativeTime(row.updatedAt)}` : ''),
      metaTone: row.stale ? 'warn' : '',
      quotaLink: { source: 'codex', account: id },
      actions: [],
    });
  }

  let status = '尚未登录 ChatGPT';
  let statusTone = 'danger';
  if (stateAccounts.hasLogin) {
    status = info
      ? info.expired
        ? `登录凭据已过期（${info.text}），请重新登录`
        : info.soon
          ? `登录凭据即将到期 · ${info.text}`
          : `登录凭据有效 · 到期 ${info.text}`
      : 'ChatGPT 登录凭据有效';
    statusTone = info?.expired ? 'danger' : info?.soon ? 'warn' : 'ok';
  } else if (cards.length) {
    status = '已检测到账号记录，登录状态待刷新';
    statusTone = 'warn';
  }

  return { items: cards, status, statusTone };
}

function agyView() {
  const src = sourceOf('agy');
  const current = raw.agy?.current;
  const desktop = raw.agy?.desktop;
  const iso = raw.agy?.isolation;
  const quotaById = new Map((src?.accounts || []).map((row) => [String(row.accountId ?? row.id), row]));
  const targets = raw.agy?.targets || [];
  const targetOk = (targetId) => !!targets.find((t) => t.id === targetId)?.available;

  const cards = (raw.agy?.items || []).map((item) => {
    const q = quotaById.get(String(item.id));
    const isCli = current?.accountId ? item.id === current.accountId : !!item.active;
    const isDesktop = !!item.desktopActive;
    const isAcp = !!item.acpActive;
    const badges = [];
    if (isCli) badges.push({ text: 'CLI 当前', tone: 'cli' });
    if (isDesktop) badges.push({ text: '桌面 当前', tone: 'desktop' });
    if (isAcp) badges.push({ text: 'ACP 当前', tone: 'acp' });
    const actions = [];
    if (!item.disabled) {
      if (!isCli && targetOk('cli')) actions.push({ type: 'agy-select', target: 'cli', id: item.id, label: '切为 CLI', name: item.email || item.id });
      if (!isDesktop && targetOk('desktop')) actions.push({ type: 'agy-select', target: 'desktop', id: item.id, label: '切为桌面', name: item.email || item.id });
      if (!isAcp && targetOk('acp')) actions.push({ type: 'agy-select', target: 'acp', id: item.id, label: '切为 ACP', name: item.email || item.id });
    }
    return {
      key: item.id,
      serviceId: 'agy',
      name: item.email || item.name || q?.accountLabel || 'AGY 账号',
      sub: [item.source === 'tools' ? 'Antigravity Tools' : 'AGY 本机登录', item.disabled ? '已停用' : ''].filter(Boolean).join(' · '),
      active: isCli || isDesktop || isAcp,
      badges,
      windows: compactWindows(q?.windows),
      disabled: !!item.disabled,
      meta: q?.error || q?.reason || (q?.updatedAt ? `采样于 ${formatRelativeTime(q.updatedAt)}` : item.importedAt ? `导入于 ${formatRelativeTime(item.importedAt)}` : ''),
      metaTone: q?.stale || q?.reason ? 'warn' : '',
      quotaLink: q?.windows?.length || q?.accountId || item.id ? { source: 'agy', account: item.id } : null,
      actions,
    };
  });
  const detailIds = new Set(cards.map((card) => String(card.key)));
  for (const card of genericView('agy')?.items || []) {
    if (!detailIds.has(card.key)) cards.push(card);
  }

  const parts = [];
  if (current?.configured) parts.push(`${iso?.enabled ? 'CLI ' : '当前 '}：${current.email || '已配置'}`);
  if (iso?.enabled && desktop?.configured) parts.push(`桌面端：${desktop.email || '已配置'}`);
  const missingCli = iso?.enabled && !iso?.credentialExists;
  if (missingCli) parts.push('CLI 独立凭据未生成（请选择任一账号「切为 CLI」）');
  const hasErr = raw.agy?.error || (!missingCli && current?.error);
  if (hasErr) parts.push(hasErr);

  const status = !raw.agy
    ? '正在读取 AGY 账号…'
    : parts.length
      ? parts.join(' · ')
      : cards.length
        ? '已导入账号，尚未选定当前运行账号'
        : '尚未导入 AGY 账号，可保存当前登录或从 Tools 导入';

  return {
    items: cards,
    status,
    statusTone: hasErr || missingCli ? 'warn' : current?.configured ? 'ok' : 'warn',
  };
}

function visibleClaudeProfiles(payload) {
  return (payload?.externalProfiles || []).filter((profile) => profile.cliOnly || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(profile.baseUrl || ''));
}

function claudeView() {
  const payload = raw.claude || {};
  const current = payload.current || {};
  const src = sourceOf('claude');
  const quota = src?.accounts?.find((item) => item.active);
  const reason = quota?.reason || current.usageReason;

  const headCard = current.configured ? {
    key: 'claude-current',
    serviceId: 'claude',
    name: current.serviceHost || current.name || '当前生效配置',
    avatar: initials(current.serviceHost || current.baseUrl || 'CL'),
    sub: [current.authMethod, current.baseUrl].filter(Boolean).join(' · '),
    active: true,
    badges: [{ text: '当前生效', tone: 'cli' }],
    windows: compactWindows(quota?.windows),
    meta: [
      current.model ? `模型：${current.model}` : '',
      quota?.updatedAt ? `采样于 ${formatRelativeTime(quota.updatedAt)}` : '',
    ].filter(Boolean).join(' · '),
    quotaLink: current.usageAvailable ? { source: 'claude', account: quota?.id || '' } : null,
    configTarget: 'claude',
    actions: [],
  } : null;

  const needle = claudeFilter.trim().toLowerCase();
  const profiles = visibleClaudeProfiles(payload)
    .filter((p) => !needle || [p.name, p.baseUrl, p.model, CATEGORY[p.category]].join(' ').toLowerCase().includes(needle))
    .map((profile) => {
      const active = profile.id === payload.selectedId;
      return {
        key: profile.id,
        serviceId: 'claude',
        name: profile.name,
        sub: [profile.baseUrl, profile.model].filter(Boolean).join(' · '),
        active,
        badges: active ? [{ text: '已选中', tone: 'cli' }] : [],
        windows: [],
        meta: CATEGORY[profile.category] || profile.category || '外部配置',
        actions: active ? [] : [{ type: 'claude-switch', id: profile.id, label: '切换此配置', name: profile.name }],
      };
    });

  return {
    headCard,
    totalProfiles: visibleClaudeProfiles(payload).length,
    items: profiles,
    status: current.configured ? reason : '尚未配置 Claude Code',
    statusTone: !current.configured || quota?.stale ? 'warn' : 'neutral',
  };
}

function genericView(id) {
  const src = sourceOf(id);
  if (!src) return null;
  const rows = (src.accounts || []).map((item) => {
    const key = String(item.accountId ?? item.id ?? item.label ?? '');
    const isActive = !!item.active;
    return {
      key,
      serviceId: id,
      name: item.accountLabel || item.label || item.email || item.name || '账号',
      sub: [planLabel(item.plan), item.configured === false ? '未配置' : ''].filter(Boolean).join(' · '),
      active: isActive,
      badges: isActive ? [{ text: '当前', tone: 'cli' }] : [],
      windows: compactWindows(item.windows),
      disabled: !!item.disabled,
      meta: item.error || item.reason || (item.updatedAt ? `采样于 ${formatRelativeTime(item.updatedAt)}` : ''),
      metaTone: item.status === 'stale' || item.stale || item.reason ? 'warn' : '',
      quotaLink: src.supported ? { source: id, account: key } : null,
      configTarget: id === 'zcode' || id === 'opencode' ? id : null,
      actions: [],
    };
  });
  return {
    items: rows,
    error: src.error || '',
    status: rows.length
      ? `${rows.length} 个账号 · ${src.supported ? '已接入额度监测' : '暂未提供额度接口'}`
      : src.error
        ? `读取失败：${src.error}`
        : `尚未检测到 ${SURFACES.find((s) => s.id === id)?.label || id} 账号`,
    statusTone: src.error ? 'warn' : rows.length ? 'ok' : 'warn',
  };
}

function countOfSurface(id) {
  if (id === 'all') {
    return ['codex', 'agy', 'claude', 'zcode', 'opencode', 'ecnu'].reduce((sum, s) => sum + countOfSurface(s), 0);
  }
  if (id === 'codex') return codexView().items.length;
  if (id === 'agy') return agyView().items.length;
  if (id === 'claude') {
    const ext = visibleClaudeProfiles(raw.claude).length;
    return ext + (raw.claude?.current?.configured ? 1 : 0);
  }
  return sourceOf(id)?.accounts?.length || 0;
}

function allView() {
  const connectedServices = [];
  const items = [];
  const inactive = [];

  const addService = (label, list) => {
    connectedServices.push(label);
    for (const item of list) items.push({ ...item, service: label });
  };

  const codex = codexView();
  if (codex.items.length) {
    addService('Codex', codex.items);
  } else {
    inactive.push({ id: 'codex', label: 'Codex', reason: '尚未登录' });
  }

  const agy = agyView();
  if (agy.items.length) {
    addService('Antigravity (AGY)', agy.items);
  } else {
    inactive.push({ id: 'agy', label: 'Antigravity (AGY)', reason: '未导入账号' });
  }

  const claude = claudeView();
  const claudeItems = [];
  if (claude.headCard) claudeItems.push(claude.headCard);
  if (claudeItems.length || claude.totalProfiles > 0) {
    addService('Claude Code', claudeItems.length ? claudeItems : claude.items.slice(0, 2));
  } else {
    inactive.push({ id: 'claude', label: 'Claude Code', reason: '尚未配置' });
  }

  for (const [id, label] of [['zcode', 'ZCode'], ['opencode', 'OpenCode'], ['ecnu', 'ECNU']]) {
    const view = genericView(id);
    if (view?.items?.length) {
      addService(label, view.items);
    } else {
      inactive.push({ id, label, reason: view?.error ? view.error : view ? '未检测到登录' : '暂未启用' });
    }
  }

  return {
    items,
    inactive,
    status: `已连接 ${connectedServices.length} 项服务 · 共展示 ${items.length} 个运行身份（全部平台合计 ${countOfSurface('all')} 项）`,
    statusTone: connectedServices.length ? 'ok' : 'warn',
  };
}

// ---- 渲染 ----

// 每张账号卡一个稳定强调色，按服务名取，同一家的多个账号同色，
// 不同服务之间颜色分得开。用于卡片左缘色条与头像底色。
const ACCENTS=['#10b981','#3b82f6','#a855f7','#f59e0b','#f43f5e','#14b8a6','#8b5cf6','#ec4899','#0ea5e9'];
function accentOf(item){
  const key=String(item.serviceId||item.key||item.name||'');
  let h=0;
  for(let i=0;i<key.length;i++)h=(h*31+key.charCodeAt(i))>>>0;
  return ACCENTS[h%ACCENTS.length];
}

function cardHtml(item) {
  const classes = ['acct-card'];
  if (item.active) classes.push('is-active');
  if (item.disabled) classes.push('is-disabled');

  const badgesHtml = [
    item.service ? `<span class="acct-badge is-neutral">${esc(item.service)}</span>` : '',
    ...(item.badges || []).map((b) => `<span class="acct-badge is-${esc(b.tone || 'cli')}">${esc(b.text)}</span>`),
  ].join('');

  const quotaHtml = item.windows?.length
    ? `<div class="acct-quotas">${item.windows.map((w) =>
        `<div class="acct-qitem is-${esc(w.tone)}">
          <div class="acct-qhead"><span>${esc(w.label)}</span><b>${w.pct}% · ${esc(w.toneText)}</b></div>
          <progress class="acct-qmeter" max="100" value="${w.pct}" aria-label="${esc(w.label)} 剩余额度"></progress>
          ${w.reset ? `<div class="acct-qreset">重置 ${esc(w.reset)}</div>` : ''}
        </div>`
      ).join('')}</div>`
    : '';

  const actionsHtml = [];
  for (const act of item.actions || []) {
    if (act.type === 'codex-switch') {
      actionsHtml.push(`<button type="button" class="acct-btn is-primary" data-codex-switch="${esc(act.id)}" data-name="${esc(act.name)}" ${busy ? 'disabled' : ''}>${esc(act.label)}</button>`);
    } else if (act.type === 'agy-select') {
      actionsHtml.push(`<button type="button" class="acct-btn" data-agy-select="${esc(act.target)}:${esc(act.id)}" data-name="${esc(act.name)}" ${busy ? 'disabled' : ''}>${esc(act.label)}</button>`);
    } else if (act.type === 'claude-switch') {
      actionsHtml.push(`<button type="button" class="acct-btn is-primary" data-claude-switch="${esc(act.id)}" data-name="${esc(act.name)}" ${busy ? 'disabled' : ''}>${esc(act.label)}</button>`);
    }
  }
  if (item.quotaLink) {
    actionsHtml.push(`<button type="button" class="acct-btn is-ghost" data-goto-quota="${esc(item.quotaLink.source)}" data-account="${esc(item.quotaLink.account)}">额度记录</button>`);
  }
  if (item.configTarget) {
    actionsHtml.push(`<button type="button" class="acct-btn is-ghost" data-open-config="${esc(item.configTarget)}" data-account="${esc(item.key || '')}">管理配置</button>`);
  } else if (item.configLink) {
    actionsHtml.push(`<a class="acct-btn is-ghost" href="#${esc(item.configLink)}">服务配置</a>`);
  }

  return `<article class="${classes.join(' ')}" data-key="${esc(item.key)}" data-accent="${accentOf(item)}">
    <header>
      <span class="acct-avatar" aria-hidden="true">${esc(item.avatar || initials(item.name))}</span>
      <div class="acct-id">
        <div class="acct-name" title="${esc(item.name)}"><span class="acct-name-text">${esc(item.name)}</span>${badgesHtml}</div>
        ${item.sub ? `<div class="acct-sub" title="${esc(item.sub)}">${esc(item.sub)}</div>` : ''}
      </div>
    </header>
    ${quotaHtml}
    ${item.meta ? `<div class="acct-meta ${item.metaTone ? 'is-' + esc(item.metaTone) : ''}">${esc(item.meta)}</div>` : ''}
    ${actionsHtml.length ? `<div class="acct-actions">${actionsHtml.join('')}</div>` : ''}
  </article>`;
}

function buildSkeleton() {
  shell.innerHTML = `
    <div class="acct-toolbar">
      <div class="acct-tabs" role="tablist" aria-label="服务账号列表">
        ${SURFACES.map((s) => `<button type="button" role="tab" id="acct-tab-${s.id}" data-surface="${s.id}" aria-controls="acct-panel" aria-selected="${s.id === surface}" tabindex="${s.id === surface ? 0 : -1}">${s.id === 'all' ? '' : serviceIcon(s.id)}<span>${esc(s.label)}</span><span class="acct-count" data-tab-count="${s.id}">—</span></button>`).join('')}
      </div>
      <div class="acct-actions-bar" data-toolbar-actions></div>
    </div>
    <p class="acct-status is-neutral" role="status" aria-live="polite" data-acct-notice hidden></p>
    <div role="tabpanel" id="acct-panel" tabindex="0" aria-labelledby="acct-tab-${surface}" data-acct-panel></div>
  `;
}

function updateToolbar() {
  if (!shell) return;
  for (const tab of shell.querySelectorAll('.acct-tabs [role="tab"]')) {
    const id = tab.dataset.surface;
    const active = id === surface;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    const countEl = tab.querySelector(`[data-tab-count="${id}"]`);
    if (countEl) countEl.textContent = String(countOfSurface(id));
  }
  const panel = shell.querySelector('[data-acct-panel]');
  if (panel) panel.setAttribute('aria-labelledby', `acct-tab-${surface}`);

  const bar = shell.querySelector('[data-toolbar-actions]');
  if (bar) {
    const actions = (SURFACES.find((s) => s.id === surface)?.actions || [])
      .map((name) => `<button type="button" class="acct-btn ${name === 'all-refresh' ? 'is-primary' : ''}" data-act="${esc(name)}" ${busy ? 'disabled' : ''}>${esc(name === 'all-refresh' && busy === 'all-refresh' ? '刷新中…' : ACTION_LABELS[name] || name)}</button>`)
      .join('');
    const historyBtn = `<button type="button" class="acct-btn" data-open-history="${esc(surface === 'all' ? 'codex' : surface)}">额度记录与预热</button>`;
    const reloadBtn = surface === 'all' || surface === 'claude' ? '' : `<button type="button" class="acct-btn" data-act="reload" ${busy ? 'disabled' : ''}>${busy === 'load' ? '读取中…' : '刷新'}</button>`;
    bar.innerHTML = `${historyBtn}${actions}${reloadBtn}`;
  }

  const noticeEl = shell.querySelector('[data-acct-notice]');
  if (noticeEl) {
    if (statusNotice.text) {
      noticeEl.hidden = false;
      noticeEl.className = `acct-status is-${statusNotice.tone || 'ok'}`;
      noticeEl.textContent = statusNotice.text;
    } else {
      noticeEl.hidden = true;
      noticeEl.textContent = '';
    }
  }
}

function renderAgyIsolationSection(container) {
  const iso = raw.agy?.isolation;
  if (!iso || !isolationDraft) return;
  const dirty = isIsolationDirty();
  const candidates = agyCandidateModels();
  const pinned = new Set(isolationDraft.systemModels);

  const section = document.createElement('section');
  section.className = 'acct-isolation';
  section.setAttribute('aria-label', 'AGY 双账号隔离设置');

  section.innerHTML = `
    <div class="acct-iso-head">
      <label class="acct-iso-toggle" for="agyIsoEnabled">
        <input id="agyIsoEnabled" type="checkbox" data-agy-iso-enabled ${isolationDraft.enabled ? 'checked' : ''} ${busy ? 'disabled' : ''}>
        <span>
          <strong>启用 CLI / 桌面端双账号隔离</strong>
          <small>开启后 CLI 使用独立令牌 <code>~/.gemini/antigravity-cli/antigravity-oauth-token</code>，桌面端保留系统凭据。</small>
        </span>
      </label>
      <div class="acct-actions-bar">
        ${dirty ? '<span class="acct-dirty-pill">有未保存修改</span><button type="button" class="acct-btn" data-act="agy-reset-isolation">还原</button>' : ''}
        <button type="button" class="acct-btn is-primary" data-act="agy-save-isolation" ${busy || !dirty ? 'disabled' : ''}>${busy === 'agy-save-isolation' ? '保存中…' : '保存隔离设置'}</button>
      </div>
    </div>
    <details class="acct-iso-advanced" ${pinned.size ? 'open' : ''}>
      <summary>桌面模型分流（<span data-iso-summary-count>${pinned.size ? `已固定 ${pinned.size} 个模型走桌面账号` : '默认全部走 CLI 账号'}</span>）</summary>
      <div class="acct-iso-models">
        <div class="acct-iso-label">勾选需要强制走桌面账号的模型（未勾选全部走独立 CLI 账号）：</div>
        <div class="acct-model-pills" data-iso-pills>
          ${candidates.length
            ? candidates.map((modelId) => {
                const checked = pinned.has(modelId);
                return `<label class="acct-model-pill ${checked ? 'is-pinned' : ''}">
                  <input type="checkbox" data-agy-system-model="${esc(modelId)}" ${checked ? 'checked' : ''} ${busy ? 'disabled' : ''}>
                  <span>${esc(modelId)}</span>
                </label>`;
              }).join('')
            : '<span class="acct-note">暂未检测到其它模型，可下方手动添加</span>'}
        </div>
        <form class="acct-iso-add" data-agy-add-form novalidate>
          <div class="acct-field">
            <label for="agyCustomModelInput">添加桌面分流模型 ID</label>
            <span id="agyCustomModelHint" class="acct-field-hint">仅允许字母、数字、点、短横线或下划线（如 gemini-4-argon）</span>
            <div class="acct-field-row">
              <input id="agyCustomModelInput" name="modelId" type="text" required pattern="[A-Za-z0-9._-]+" autocomplete="off" spellcheck="false" placeholder="gemini-4-argon" value="${esc(isolationDraft.customModel || '')}" aria-describedby="agyCustomModelHint" data-error="agyCustomModelError" ${busy ? 'disabled' : ''}>
              <button type="submit" class="acct-btn" ${busy ? 'disabled' : ''}>添加</button>
              <button type="button" class="acct-btn" data-act="agy-clear-system-models" ${isolationDraft.systemModels.length ? '' : 'hidden'} ${busy ? 'disabled' : ''}>清空已选</button>
            </div>
            <div id="agyCustomModelError" class="acct-field-error">请填写有效的模型 ID（仅含字母、数字、._-）</div>
          </div>
        </form>
      </div>
    </details>
  `;

  attachFormValidation(section.querySelector('[data-agy-add-form]'));
  container.append(section);
}

// 仅做局部增量刷新，避免勾选 AGY 模型或输入过滤词时破坏焦点。
function syncIsolationUi() {
  if (!shell || surface !== 'agy' || !isolationDraft) return;
  const isoSection = shell.querySelector('.acct-isolation');
  if (!isoSection) return;
  const dirty = isIsolationDirty();
  const saveBtn = isoSection.querySelector('[data-act="agy-save-isolation"]');
  if (saveBtn) {
    saveBtn.disabled = !!busy || !dirty;
    saveBtn.textContent = busy === 'agy-save-isolation' ? '保存中…' : '保存隔离设置';
  }
  const headBar = isoSection.querySelector('.acct-iso-head .acct-actions-bar');
  const dirtyEl = headBar?.querySelector('.acct-dirty-pill');
  const resetBtn = headBar?.querySelector('[data-act="agy-reset-isolation"]');
  if (dirty && !dirtyEl && headBar && saveBtn) {
    saveBtn.insertAdjacentHTML('beforebegin', '<span class="acct-dirty-pill">有未保存修改</span><button type="button" class="acct-btn" data-act="agy-reset-isolation">还原</button>');
  } else if (!dirty) {
    dirtyEl?.remove();
    resetBtn?.remove();
  }
  const summaryCount = isoSection.querySelector('[data-iso-summary-count]');
  if (summaryCount) {
    summaryCount.textContent = isolationDraft.systemModels.length
      ? `已固定 ${isolationDraft.systemModels.length} 个模型走桌面账号`
      : '默认全部走 CLI 账号';
  }
  for (const label of isoSection.querySelectorAll('.acct-model-pill')) {
    const cb = label.querySelector('input[data-agy-system-model]');
    if (cb) label.classList.toggle('is-pinned', cb.checked);
  }
  const clearBtn = isoSection.querySelector('[data-act="agy-clear-system-models"]');
  if (clearBtn) {
    clearBtn.hidden = !isolationDraft.systemModels.length;
    clearBtn.disabled = !!busy || !isolationDraft.systemModels.length;
  }
}

function emptyStateHtml(message, actionHtml = '') {
  return `<div class="acct-empty"><p>${esc(message)}</p>${actionHtml ? `<div class="acct-empty-actions">${actionHtml}</div>` : ''}</div>`;
}

function renderPanelBody() {
  if (!shell) return;
  updateToolbar();
  const panel = shell.querySelector('[data-acct-panel]');
  if (!panel) return;
  panel.setAttribute('aria-busy', String(Boolean(busy)));

  if (!raw.quotas && !raw.agy && !raw.claude && !raw.state) {
    panel.setAttribute('aria-busy', 'true');
    panel.innerHTML = '<div class="acct-empty">正在读取账号信息…</div>';
    return;
  }

  let data;
  if (surface === 'all') data = allView();
  else if (surface === 'codex') data = codexView();
  else if (surface === 'agy') data = agyView();
  else if (surface === 'claude') data = claudeView();
  else data = genericView(surface);

  if (!data) {
    panel.setAttribute('aria-busy', 'true');
    panel.innerHTML = '<div class="acct-empty">正在读取账号信息…</div>';
    return;
  }

  panel.replaceChildren();
  if (data.status) {
    const banner = document.createElement('div');
    banner.className = `acct-status is-${data.statusTone || 'ok'}`;
    banner.textContent = data.status;
    panel.append(banner);
  }

  if (surface === 'all') {
    if (!data.items.length) {
      const empty = document.createElement('div');
      empty.className = 'acct-empty';
      empty.textContent = '暂未检测到已登录或已导入的服务账号';
      panel.append(empty);
    } else {
      const grid = document.createElement('div');
      grid.className = 'acct-grid';
      grid.innerHTML = data.items.map(cardHtml).join('');
      panel.append(grid);
    }
    if (data.inactive.length) {
      const idle = document.createElement('details');
      idle.className = 'acct-inactive-details';
      idle.innerHTML = `<summary>未登录或未配置的服务（${data.inactive.length}）</summary>
        <div class="acct-inactive-list">${data.inactive.map((it) => `<button type="button" class="acct-inactive-chip" data-switch-surface="${esc(it.id)}"><strong>${esc(it.label)}</strong><span>${esc(it.reason)}</span></button>`).join('')}</div>`;
      panel.append(idle);
    }
    return;
  }

  if (surface === 'agy') {
    renderAgyIsolationSection(panel);
  }

  if (surface === 'claude') {
    if (data.headCard) {
      const currentWrap = document.createElement('section');
      currentWrap.className = 'acct-section';
      currentWrap.innerHTML = `<h3>当前生效配置</h3><div class="acct-grid">${cardHtml(data.headCard)}</div>`;
      panel.append(currentWrap);
    }
    const extWrap = document.createElement('section');
    extWrap.className = 'acct-section';
    const hasQuery = claudeFilter.trim() !== '';
    const filterMarkup = data.totalProfiles > 4 || hasQuery
      ? `<search class="acct-search"><label class="visually-hidden" for="claudeProfileSearch">筛选 Claude 外部配置</label><input id="claudeProfileSearch" type="search" placeholder="筛选配置名称、地址或模型…" value="${esc(claudeFilter)}" autocomplete="off" spellcheck="false" aria-controls="acct-claude-grid"></search>`
      : '';
    const countText = hasQuery ? `${data.items.length} / ${data.totalProfiles}` : String(data.totalProfiles);
    extWrap.innerHTML = `<div class="acct-section-head"><h3>外部配置档案（<span data-claude-count aria-live="polite">${countText}</span>）</h3>${filterMarkup}</div><div class="acct-grid" id="acct-claude-grid" data-claude-grid></div>`;
    const grid = extWrap.querySelector('[data-claude-grid]');
    const countEl = extWrap.querySelector('[data-claude-count]');
    const renderClaudeGrid = () => {
      if (!grid) return;
      const next = claudeView();
      const query = claudeFilter.trim();
      if (next.items.length) {
        grid.innerHTML = next.items.map(cardHtml).join('');
      } else if (!next.totalProfiles) {
        grid.innerHTML = emptyStateHtml('暂无外部配置档案');
      } else {
        grid.innerHTML = emptyStateHtml('没有匹配的外部配置档案', '<button type="button" class="acct-btn" data-claude-clear-filter>清除筛选</button>');
      }
      if (countEl) countEl.textContent = query ? `${next.items.length} / ${next.totalProfiles}` : String(next.totalProfiles);
    };
    renderClaudeGrid();
    panel.append(extWrap);
    const searchInput = extWrap.querySelector('#claudeProfileSearch');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        claudeFilter = e.target.value;
        renderClaudeGrid();
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !searchInput.value) return;
        e.preventDefault();
        searchInput.value = '';
        claudeFilter = '';
        renderClaudeGrid();
      });
    }
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'acct-grid';
  let emptyAction = '';
  if (surface === 'codex') {
    emptyAction = `<button type="button" class="acct-btn is-primary" data-act="codex-login" ${busy ? 'disabled' : ''}>重新登录 ChatGPT</button>`;
  } else if (surface === 'zcode' || surface === 'opencode') {
    emptyAction = `<button type="button" class="acct-btn" data-open-config="${surface}" ${busy ? 'disabled' : ''}>${surface === 'zcode' ? '查看 ZCode 配置' : '查看 OpenCode 配置'}</button>`;
  }
  const emptyMessage = surface === 'codex'
    ? '尚未登录 ChatGPT'
    : surface === 'agy'
      ? '尚未导入 AGY 账号'
      : '当前来源暂未检测到已登录账号';
  grid.innerHTML = data.items.length
    ? data.items.map(cardHtml).join('')
    : emptyStateHtml(emptyMessage, emptyAction);
  panel.append(grid);
}

// ---- 数据加载与操作 ----

async function completePendingQuotas(revision) {
  const until = Date.now() + 60000;
  let delay = 1200;
  while (Date.now() < until) {
    const pending = (raw.quotas?.sources || []).filter((row) => row.supported !== false && row.refreshing);
    if (!pending.length || revision !== loadRevision || !shell?.isConnected) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = 2500;
    if (revision !== loadRevision || !shell?.isConnected || Date.now() >= until) return;
    const completed = await Promise.allSettled(pending.map((row) => fetchQuotas({ source: row.sourceId || row.source, force: true, priority: 'low' })));
    if (revision !== loadRevision || !shell?.isConnected) return;
    const rows = new Map(completed.flatMap((result) => result.status === 'fulfilled' ? (result.value.sources || []).map((row) => [row.sourceId || row.source, row]) : []));
    let changed = false;
    const sources = raw.quotas.sources.map((row) => {
      const next = rows.get(row.sourceId || row.source);
      if (!next || JSON.stringify(row) === JSON.stringify(next)) return row;
      changed = true;
      return next;
    });
    if (changed) {
      raw.quotas = { ...raw.quotas, sources };
      renderPanelBody();
    }
  }
}

function setPanelBusyFlag() {
  const panel = shell?.querySelector('[data-acct-panel]');
  if (!panel) return;
  const active = Boolean(busy);
  panel.setAttribute('aria-busy', String(active));
  if (!active) return;
  for (const control of panel.querySelectorAll('button, input, select, textarea')) control.disabled = true;
}

async function load(silent = false, force = false) {
  if (busy === 'load') return;
  busy = 'load';
  const revision = ++loadRevision;
  if (!silent) {
    statusNotice = { text: '', tone: 'ok' };
    updateToolbar();
  }
  setPanelBusyFlag();

  const extraErrors = [];
  const extras = [
    ['state', '/api/state'],
    ['agy', '/api/agy/accounts'],
    ['claude', '/api/claude-accounts'],
  ].map(([key, path]) =>
    api(path)
      .then((payload) => {
        if (revision !== loadRevision) return;
        raw[key] = payload;
        if (key === 'agy') syncIsolationDraft(payload);
      })
      .catch((error) => {
        if (revision !== loadRevision) return;
        extraErrors.push(`${key === 'state' ? 'Codex 登录状态' : key === 'claude' ? 'Claude 配置' : 'AGY 账号'}：${error.message}`);
        if (key === 'agy') raw.agy = { ...raw.agy, error: error.message };
      })
      .finally(() => {
        if (revision === loadRevision && shell) renderPanelBody();
      })
  );

  let quotaError = null;
  try {
    const quotas = await fetchQuotas({ force });
    if (revision === loadRevision) {
      raw.quotas = quotas;
      if (shell) renderPanelBody();
      void completePendingQuotas(revision);
    }
  } catch (error) {
    quotaError = error;
  }
  await Promise.allSettled(extras);
  if (revision === loadRevision) {
    if (quotaError) {
      const hasAnyData = !!(raw.quotas?.sources?.length || raw.state || raw.agy?.items?.length || raw.claude?.current);
      statusNotice = hasAnyData
        ? { text: `部分额度读取超时或失败（${quotaError.message}），已保留已获取账号数据，可稍后点刷新重试`, tone: 'warn' }
        : { text: `账号读取失败：${quotaError.message}`, tone: 'danger' };
    } else if (extraErrors.length) {
      statusNotice = { text: `部分账号读取失败（${extraErrors.join('；')}）`, tone: 'warn' };
    }
    busy = '';
    renderPanelBody();
  }
}

async function applyClaudeProfileSwitch(id, claudePayload) {
  const isImported = (claudePayload?.items || []).some((item) => item.id === id);
  if (isImported) {
    const preview = await api('/api/claude-accounts/preview-switch', { id });
    if (preview?.canSwitch === false || !preview?.planId) throw new Error(preview?.message || '当前无法切换此账号');
    await api('/api/claude-accounts/switch', { id, planId: preview.planId, confirm: true });
  } else {
    const preview = await api('/api/harnesses/switch-preview', { app: 'claude', id });
    if (preview?.canSwitch === false || !preview?.planId) throw new Error(preview?.message || '当前无法切换此配置');
    await api('/api/harnesses/switch', { app: 'claude', id, planId: preview.planId, confirm: true });
  }
}

async function performAction(name, meta = {}) {
  if (busy) return;
  if (name === 'agy-clear-system-models') {
    if (!isolationDraft) return;
    isolationDraft.systemModels = [];
    const isoSection = shell?.querySelector('.acct-isolation');
    for (const input of isoSection?.querySelectorAll('[data-agy-system-model]') || []) input.checked = false;
    syncIsolationUi();
    return;
  }
  if (name === 'agy-reset-isolation') {
    syncIsolationDraft(raw.agy, true);
    renderPanelBody();
    return;
  }

  if (name.startsWith('codex-switch:')) {
    const id = name.slice('codex-switch:'.length);
    const ok = await confirmModal({
      title: '切换 Codex 当前账号？',
      description: '切换后将立即作用于后续 Codex 对话与调度请求，进行中的轮次不受影响。',
      details: [['目标账号', meta.name || id]],
      confirmLabel: '确认切换',
    });
    if (!ok) return;
    ++loadRevision;
    busy = 'codex-switch';
    statusNotice = { text: '', tone: 'ok' };
    renderPanelBody();
    setPanelBusyFlag();
    try {
      const preview = await api('/api/account/switch-preview', { id });
      if (preview?.canSwitch === false || !preview?.planId) throw new Error(preview?.message || '当前无法切换此账号');
      await api('/api/account/switch', { id, planId: preview.planId, confirm: true });
      invalidateQuotasCache();
      statusNotice = { text: `已将 Codex 当前账号切换为 ${meta.name || id}`, tone: 'ok' };
    } catch (error) {
      statusNotice = { text: `切换失败：${error.message}`, tone: 'danger' };
    } finally {
      busy = '';
      await load(true);
    }
    return;
  }

  if (name.startsWith('agy-select:')) {
    const [, target, accountId] = name.split(':');
    const targetNames = { cli: 'Antigravity CLI', desktop: 'Antigravity 桌面端', acp: 'Antigravity ACP' };
    const ok = await confirmModal({
      title: `切换 ${targetNames[target] || target} 账号？`,
      description: target === 'desktop'
        ? '会更新系统桌面端的当前登录账号，确认当前没有需要保持原账号的桌面窗口。'
        : '将更新对应运行通道的当前凭据并刷新额度映射。',
      details: [['目标通道', targetNames[target] || target], ['目标账号', meta.name || accountId]],
      confirmLabel: '确认切换',
    });
    if (!ok) return;
    ++loadRevision;
    busy = 'agy-select';
    statusNotice = { text: '', tone: 'ok' };
    renderPanelBody();
    setPanelBusyFlag();
    try {
      const preview = await api('/api/agy/accounts/select-preview', { target, accountId });
      if (!preview?.canSwitch || !preview?.planId) throw new Error(preview?.message || '当前无法切换此账号');
      const result = await api('/api/agy/accounts/select', { target, accountId, planId: preview.planId });
      invalidateQuotasCache();
      statusNotice = { text: result?.message || `已将 ${targetNames[target] || target} 切换为 ${meta.name || accountId}`, tone: 'ok' };
    } catch (error) {
      statusNotice = { text: `操作失败：${error.message}`, tone: 'danger' };
    } finally {
      busy = '';
      await load(true);
    }
    return;
  }

  if (name.startsWith('claude-switch:')) {
    const id = name.slice('claude-switch:'.length);
    const ok = await confirmModal({
      title: '切换 Claude Code 配置档案？',
      description: '将改写当前生效的 Claude 服务地址、密钥与模型路由配置。',
      details: [['目标配置', meta.name || id]],
      confirmLabel: '确认切换',
    });
    if (!ok) return;
    ++loadRevision;
    busy = 'claude-switch';
    statusNotice = { text: '', tone: 'ok' };
    renderPanelBody();
    setPanelBusyFlag();
    try {
      await applyClaudeProfileSwitch(id, raw.claude);
      invalidateQuotasCache();
      statusNotice = { text: `已切换到 Claude 配置：${meta.name || id}`, tone: 'ok' };
    } catch (error) {
      statusNotice = { text: `切换失败：${error.message}`, tone: 'danger' };
    } finally {
      busy = '';
      await load(true);
    }
    return;
  }

  ++loadRevision;
  busy = name;
  statusNotice = { text: '', tone: 'ok' };
  renderPanelBody();
  setPanelBusyFlag();
  try {
    if (name === 'all-refresh') {
      const results = await Promise.allSettled([
        api('quota-overview/refresh', {}),
        api('/api/agy/accounts/refresh', {}),
      ]);
      await new Promise((r) => setTimeout(r, 700));
      invalidateQuotasCache();
      const failed = results.filter((result) => result.status === 'rejected');
      statusNotice = !failed.length
        ? { text: '已触发全部服务刷新', tone: 'ok' }
        : failed.length === results.length
          ? { text: `刷新全部服务失败：${failed[0].reason?.message || '未知错误'}`, tone: 'danger' }
          : { text: `部分服务刷新失败：${failed[0].reason?.message || '未知错误'}`, tone: 'warn' };
    } else if (name === 'agy-save-current') {
      const result = await api('/api/agy/accounts/import', { source: 'current' });
      statusNotice = { text: result?.message || '已保存当前 AGY 账号', tone: 'ok' };
    } else if (name === 'agy-import') {
      const result = await api('/api/agy/accounts/import', { source: 'tools' });
      statusNotice = { text: `已导入 ${result?.imported ?? 0} 个 AGY 账号`, tone: 'ok' };
    } else if (name === 'agy-refresh') {
      const result = await api('/api/agy/accounts/refresh', {});
      invalidateQuotasCache();
      statusNotice = { text: result?.message || '已刷新 AGY 额度', tone: 'ok' };
    } else if (name === 'agy-save-isolation') {
      const result = await api('/api/agy/accounts/isolation', {
        enabled: !!isolationDraft?.enabled,
        systemModels: isolationDraft?.systemModels || [],
      });
      if (result?.isolation) syncIsolationDraft(result, true);
      statusNotice = { text: result?.message || '已保存 AGY 双账号隔离设置', tone: 'ok' };
    } else if (name === 'claude-refresh') {
      const result = await api('/api/claude-accounts/refresh', { id: 'current' });
      invalidateQuotasCache();
      statusNotice = { text: result.message, tone: result.sample?.status === 'ok' ? 'ok' : 'warn' };
    } else if (name === 'claude-import') {
      const label = raw.claude?.current?.serviceHost || raw.claude?.current?.model || 'Claude 配置快照';
      await api('/api/claude-accounts/import-current', { name: label });
      statusNotice = { text: '已保存当前 Claude 配置到外部档案', tone: 'ok' };
    } else if (name === 'codex-login') {
      await api('/api/login/start', {});
      statusNotice = { text: '已发起 ChatGPT 登录流程，请在弹出的授权页面完成登录', tone: 'ok' };
    }
  } catch (error) {
    statusNotice = { text: `操作失败：${error.message}`, tone: 'danger' };
  } finally {
    busy = '';
    await load(true);
  }
}

// ---- 服务配置弹窗（不跳离 #accounts） ----

const CONFIG_TITLES = {
  claude: { title: 'Claude Code 服务配置' },
  opencode: { title: 'OpenCode 服务配置' },
  zcode: { title: 'ZCode 服务配置与额度' },
};

function renderConfigDialog() {
  if (!configDialog || !configDialog.isConnected) return;
  const target = configModalState.target;
  const meta = CONFIG_TITLES[target] || { title: '服务配置' };
  const titleEl = configDialog.querySelector('#acctConfigTitle');
  const subEl = configDialog.querySelector('[data-acct-config-sub]');
  const bodyEl = configDialog.querySelector('[data-acct-config-body]');
  if (titleEl) titleEl.textContent = meta.title;
  if (subEl) subEl.textContent = meta.sub || '';
  if (!bodyEl) return;

  const noticeHtml = configModalState.notice
    ? `<p class="acct-config-notice is-${esc(configModalState.notice.tone || 'ok')}" role="status" aria-live="polite">${esc(configModalState.notice.text)}</p>`
    : '';

  if (configModalState.loading && !configModalState[target] && !configModalState.harnesses) {
    bodyEl.innerHTML = `${noticeHtml}<div class="acct-config-box"><p class="muted">正在读取配置详情…</p></div>`;
    return;
  }

  let sectionsHtml = '';
  if (target === 'claude') {
    const claude = configModalState.claude || raw.claude || {};
    const cur = claude.current || {};
    const profiles = visibleClaudeProfiles(claude);
    const activeClaudeProfileId = configModalState.harnesses?.apps?.claude?.activeId || claude.selectedId;
    const profileRows = profiles.length
      ? profiles.map((p) => {
          const active = p.id === activeClaudeProfileId;
          const sub = [p.baseUrl, p.model, CATEGORY[p.category] || p.category].filter(Boolean).join(' · ');
          return `<div class="acct-config-row ${active ? 'is-active' : ''}">
            <div class="acct-config-row-info">
              <div class="acct-config-row-title">${esc(p.name || p.id)}</div>
              ${sub ? `<div class="acct-config-row-sub">${esc(sub)}</div>` : ''}
            </div>
            ${active
              ? '<span class="acct-badge is-cli">当前使用</span>'
              : `<button type="button" class="acct-btn is-primary" data-cfg-action="claude-switch" data-id="${esc(p.id)}" data-name="${esc(p.name || p.id)}" ${configModalState.busy ? 'disabled' : ''}>切换此配置</button>`}
          </div>`;
        }).join('')
      : '<p class="muted">暂无外部配置档案</p>';

    sectionsHtml = `
      <section class="acct-config-box">
        <h3>当前生效状态</h3>
        <dl class="acct-config-kv">
          <div><dt>当前配置名称</dt><dd>${esc(cur.name || (cur.configured ? '自定义配置' : '未配置'))}</dd></div>
          <div><dt>默认模型</dt><dd>${esc(cur.model || '未指定')}</dd></div>
          <div><dt>服务地址</dt><dd>${esc(cur.baseUrl || '官方默认')}</dd></div>
          <div><dt>认证方式</dt><dd>${esc(cur.authMethod || '未登录')}</dd></div>
        </dl>
      </section>
      <section class="acct-config-box">
        <h3>外部配置档案 (${profiles.length})</h3>
        <div class="acct-config-list">${profileRows}</div>
      </section>
      <div class="acct-config-actions">
        <div class="acct-field-row">
          <button type="button" class="acct-btn" data-cfg-action="claude-import" ${configModalState.busy ? 'disabled' : ''}>保存当前为新档案</button>
          <button type="button" class="acct-btn is-ghost" data-cfg-action="refresh-source" data-source="claude" ${configModalState.busy ? 'disabled' : ''}>读取 CLI 额度</button>
        </div>
        <a class="acct-btn is-ghost" href="#modelAccounts?harness=claude" data-cfg-link>打开模型与中继页</a>
      </div>`;
  } else if (target === 'opencode') {
    const oc = configModalState.harnesses?.opencode || configModalState.opencode || {};
    const profiles = oc.profiles || [];
    const providers = oc.providers || [];
    const src = configModalState.opencode?.accounts ? configModalState.opencode : sourceOf('opencode');

    const providerRows = providers.length
      ? providers.map((p) => {
          const modelCount = (p.models || []).length;
          const sub = [p.baseUrl, modelCount ? `${modelCount} 个模型` : '', p.hasKey ? `已认证 (${p.authType || 'api'})` : '未配置密钥'].filter(Boolean).join(' · ');
          return `<div class="acct-config-row ${p.enabled ? 'is-active' : ''}">
            <div class="acct-config-row-info">
              <div class="acct-config-row-title">${esc(p.name || p.id)}</div>
              <div class="acct-config-row-sub">${esc(sub || p.id)}</div>
            </div>
            <span class="acct-badge ${p.enabled ? 'is-cli' : 'is-warn'}">${p.enabled ? '已启用' : '已停用'}</span>
          </div>`;
        }).join('')
      : '<p class="muted">本机尚未配置自定义 OpenCode 供应商。</p>';

    const profileRows = profiles.length
      ? profiles.map((p) => `<div class="acct-config-row ${p.active ? 'is-active' : ''}">
          <div class="acct-config-row-info">
            <div class="acct-config-row-title">${esc(p.name || p.id)}</div>
            <div class="acct-config-row-sub">${esc(p.source || 'CC Switch')}</div>
          </div>
          ${p.active
            ? '<span class="acct-badge is-cli">当前生效</span>'
            : `<button type="button" class="acct-btn is-primary" data-cfg-action="opencode-switch" data-id="${esc(p.id)}" data-name="${esc(p.name || p.id)}" ${configModalState.busy ? 'disabled' : ''}>切换此配置</button>`}
        </div>`).join('')
      : '';

    const quotaNote = src?.accounts?.length
      ? src.accounts.map((a) => `${a.accountLabel || a.label || 'OpenCode'} · ${(a.windows || []).map((w) => `${windowLabel(w.name, w.durationMins)} ${formatPercent(w.remainingPercent)}%`).join(' / ') || (a.error || '暂无窗口')}`).join('；')
      : (src?.error || '暂无额度采样');

    sectionsHtml = `
      <section class="acct-config-box">
        <h3>当前状态</h3>
        <dl class="acct-config-kv">
          <div><dt>默认模型</dt><dd>${esc(oc.model || '未设置')}</dd></div>
          <div><dt>小模型</dt><dd>${esc(oc.smallModel || '未设置')}</dd></div>
          <div><dt>配置文件</dt><dd>${esc(oc.file || '未检测到')}</dd></div>
          <div><dt>额度概览</dt><dd>${esc(quotaNote)}</dd></div>
        </dl>
      </section>
      <section class="acct-config-box">
        <h3>已配置供应商 (${providers.length})</h3>
        <div class="acct-config-list">${providerRows}</div>
      </section>
      ${profileRows ? `<section class="acct-config-box"><h3>可切换配置档案 (${profiles.length})</h3><div class="acct-config-list">${profileRows}</div></section>` : ''}
      <div class="acct-config-actions">
        <button type="button" class="acct-btn" data-cfg-action="refresh-source" data-source="opencode" ${configModalState.busy ? 'disabled' : ''}>刷新 OpenCode 额度</button>
        <a class="acct-btn is-ghost" href="#modelAccounts?harness=opencode" data-cfg-link>打开模型与中继页</a>
      </div>`;
  } else if (target === 'zcode') {
    const src = configModalState.zcode || sourceOf('zcode') || {};
    const accounts = src.accounts || [];
    const rows = accounts.length
      ? accounts.map((a) => {
          const wins = (a.windows || []).map((w) => `${windowLabel(w.name, w.durationMins)} ${formatPercent(w.remainingPercent)}%`).join(' · ');
          const sub = [planLabel(a.plan), wins, a.error || a.reason || (a.updatedAt ? `采样于 ${formatRelativeTime(a.updatedAt)}` : '')].filter(Boolean).join(' · ');
          return `<div class="acct-config-row ${a.active ? 'is-active' : ''}">
            <div class="acct-config-row-info">
              <div class="acct-config-row-title">${esc(a.accountLabel || a.label || a.email || 'ZCode 账号')}</div>
              <div class="acct-config-row-sub">${esc(sub || '已接入')}</div>
            </div>
            <span class="acct-badge ${a.active ? 'is-cli' : 'is-warn'}">${a.active ? '当前' : '待刷新'}</span>
          </div>`;
        }).join('')
      : `<p class="muted">${esc(src.error || '暂未读取到 ZCode 账号状态')}</p>`;

    sectionsHtml = `
      <section class="acct-config-box">
        <h3>ZCode 账号与采样状态</h3>
        <div class="acct-config-list">${rows}</div>
      </section>
      <section class="acct-config-box">
        <h3>账号来源</h3>
        <p class="acct-config-row-sub">ZCode 账号由本机客户端登录，此页只读。</p>
      </section>
      <div class="acct-config-actions">
        <button type="button" class="acct-btn is-primary" data-cfg-action="zcode-refresh" ${configModalState.busy ? 'disabled' : ''}>${configModalState.busy ? '正在刷新…' : '刷新 ZCode 额度'}</button>
        <button type="button" class="acct-btn is-ghost" data-cfg-action="open-history" data-source="zcode">查看历史趋势</button>
      </div>`;
  }

  bodyEl.innerHTML = `${noticeHtml}${sectionsHtml}`;
}

async function fetchConfigDialogData(target) {
  configModalState.loading = true;
  renderConfigDialog();
  const failures = [];
  const failureText = (result) => result.reason?.message || '读取失败';
  try {
    if (target === 'claude') {
      const [claudeRes, harnessesRes] = await Promise.allSettled([api('/api/claude-accounts'), api('/api/harnesses')]);
      if (claudeRes.status === 'fulfilled') {
        configModalState.claude = claudeRes.value;
        raw.claude = claudeRes.value;
      } else failures.push(`Claude 账号：${failureText(claudeRes)}`);
      if (harnessesRes.status === 'fulfilled') configModalState.harnesses = harnessesRes.value;
      else failures.push(`Harness 配置：${failureText(harnessesRes)}`);
    } else if (target === 'opencode') {
      const [harnessesRes, quotaRes] = await Promise.allSettled([api('/api/harnesses'), fetchQuotas({ source: 'opencode', force: true })]);
      if (harnessesRes.status === 'fulfilled') configModalState.harnesses = harnessesRes.value;
      else failures.push(`Harness 配置：${failureText(harnessesRes)}`);
      if (quotaRes.status === 'fulfilled') configModalState.opencode = quotaRes.value?.sources?.[0] || null;
      else failures.push(`OpenCode 额度：${failureText(quotaRes)}`);
    } else if (target === 'zcode') {
      const quotaRes = await fetchQuotas({ source: 'zcode', force: true });
      configModalState.zcode = quotaRes?.sources?.[0] || null;
    }
  } catch (error) {
    configModalState.notice = { text: `读取配置失败：${error.message}`, tone: 'danger' };
  }
  if (failures.length && configModalState.notice?.tone !== 'danger') {
    const prefix = configModalState.notice?.text ? `${configModalState.notice.text}；` : '';
    configModalState.notice = { text: `${prefix}部分配置读取失败（${failures.join('；')}）`, tone: 'warn' };
  }
  configModalState.loading = false;
  renderConfigDialog();
}

async function handleConfigAction(btn) {
  if (configModalState.busy) return;
  const act = btn.dataset.cfgAction;
  if (act === 'claude-switch' || act === 'opencode-switch') {
    const appName = act === 'claude-switch' ? 'Claude Code' : 'OpenCode';
    const ok = await confirmModal({
      title: `切换 ${appName} 配置？`,
      description: act === 'claude-switch'
        ? '将改写当前生效的 Claude 服务地址、密钥与模型路由配置。'
        : '将改写当前生效的 OpenCode 配置与模型路由。',
      details: [['目标配置', btn.dataset.name || btn.dataset.id || '']],
      confirmLabel: '确认切换',
    });
    if (!ok) return;
  }
  configModalState.busy = true;
  configModalState.notice = null;
  renderConfigDialog();
  try {
    if (act === 'claude-switch') {
      const id = btn.dataset.id;
      const name = btn.dataset.name || id;
      await applyClaudeProfileSwitch(id, configModalState.claude || raw.claude);
      invalidateQuotasCache();
      configModalState.notice = { text: `已切换到 Claude 配置：${name}`, tone: 'ok' };
    } else if (act === 'claude-import') {
      const cur = (configModalState.claude || raw.claude)?.current;
      await api('/api/claude-accounts/import-current', { name: cur?.serviceHost || cur?.model || 'Claude 配置快照' });
      configModalState.notice = { text: '已保存当前 Claude 配置到外部档案', tone: 'ok' };
    } else if (act === 'opencode-switch') {
      const id = btn.dataset.id;
      const name = btn.dataset.name || id;
      const preview = await api('/api/harnesses/switch-preview', { app: 'opencode', id });
      await api('/api/harnesses/switch', { app: 'opencode', id, planId: preview?.planId, confirm: true });
      invalidateQuotasCache();
      configModalState.notice = { text: `已切换到 OpenCode 配置：${name}`, tone: 'ok' };
    } else if (act === 'zcode-refresh') {
      const results = await Promise.allSettled([
        api('/api/zcode/desktop/refresh', {}),
        api('quota-overview/refresh', { source: 'zcode' }),
      ]);
      await new Promise((r) => setTimeout(r, 700));
      invalidateQuotasCache();
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length === results.length) throw failed[0].reason || new Error('ZCode 刷新失败');
      configModalState.notice = failed.length
        ? { text: `部分刷新失败：${failed[0].reason?.message || '未知错误'}`, tone: 'warn' }
        : { text: '已刷新 ZCode 额度', tone: 'ok' };
    } else if (act === 'refresh-source') {
      const src = btn.dataset.source;
      if (!src) throw new Error('缺少刷新来源');
      await api('quota-overview/refresh', { source: src });
      await new Promise((r) => setTimeout(r, 700));
      invalidateQuotasCache();
      configModalState.notice = { text: '已触发刷新，正在读取最新状态', tone: 'ok' };
    } else if (act === 'open-history') {
      const src = btn.dataset.source || 'zcode';
      configModalState.busy = false;
      configDialog?.close();
      window.dispatchEvent(new CustomEvent('console:open-quota-history', { detail: { source: src, account: '' } }));
      return;
    }
    await Promise.allSettled([fetchConfigDialogData(configModalState.target), load(true)]);
  } catch (error) {
    configModalState.notice = { text: `操作失败：${error.message}`, tone: 'danger' };
  } finally {
    configModalState.busy = false;
    renderConfigDialog();
  }
}

function openConfigDialog(target) {
  if (!target) return;
  installDialogDismissGuard();
  if (!configDialog || !configDialog.isConnected) {
    configDialog = document.createElement('dialog');
    configDialog.className = 'acct-config-dialog';
    configDialog.setAttribute('closedby', 'any');
    configDialog.setAttribute('aria-labelledby', 'acctConfigTitle');
    configDialog.innerHTML = `
      <div class="acct-config-shell">
        <header class="acct-config-head">
          <div>
            <h2 id="acctConfigTitle">服务配置</h2>
            <p class="acct-config-sub" data-acct-config-sub></p>
          </div>
          <button type="button" class="cm-confirm-x" data-acct-config-close aria-label="关闭配置弹窗" autofocus>×</button>
        </header>
        <div class="acct-config-body" data-acct-config-body></div>
      </div>
    `;
    configDialog.addEventListener('click', (event) => {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (!targetEl) return;
      if (targetEl.closest('[data-acct-config-close]') || targetEl.closest('[data-cfg-link]')) {
        configDialog.close();
        return;
      }
      const actionBtn = targetEl.closest('[data-cfg-action]');
      if (actionBtn) void handleConfigAction(actionBtn);
    });
    configDialog.addEventListener('close', () => {
      configModalState.busy = false;
    });
    document.body.append(configDialog);
  }

  configModalState = {
    target,
    loading: true,
    busy: false,
    notice: null,
    harnesses: null,
    claude: target === 'claude' ? raw.claude : null,
    zcode: target === 'zcode' ? sourceOf('zcode') : null,
    opencode: target === 'opencode' ? sourceOf('opencode') : null,
  };
  if (!configDialog.open) configDialog.showModal();
  void fetchConfigDialogData(target);
}

// ---- 事件绑定与交互 ----

function selectSurface(id, focus = false) {
  if (!SURFACES.some((s) => s.id === id)) return;
  surface = id;
  statusNotice = { text: '', tone: 'ok' };
  renderPanelBody();
  if (focus) {
    const tab = shell?.querySelector(`.acct-tabs [data-surface="${id}"]`);
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    tab?.focus();
  }
}

function bindShellEvents(rootEl) {
  rootEl.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const tab = target.closest('.acct-tabs [role="tab"]');
    if (tab) {
      selectSurface(tab.dataset.surface, true);
      return;
    }
    const switchBtn = target.closest('[data-switch-surface]');
    if (switchBtn) {
      selectSurface(switchBtn.dataset.switchSurface, true);
      return;
    }
    const clearClaude = target.closest('[data-claude-clear-filter]');
    if (clearClaude) {
      claudeFilter = '';
      const input = shell?.querySelector('#claudeProfileSearch');
      if (input) {
        input.value = '';
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        renderPanelBody();
      }
      return;
    }
    const openHistoryBtn = target.closest('[data-open-history]');
    if (openHistoryBtn) {
      window.dispatchEvent(new CustomEvent('console:open-quota-history', {
        detail: { source: openHistoryBtn.dataset.openHistory || 'codex', account: '' },
      }));
      return;
    }
    const gotoBtn = target.closest('[data-goto-quota]');
    if (gotoBtn) {
      window.dispatchEvent(new CustomEvent('console:open-quota-history', {
        detail: { source: gotoBtn.dataset.gotoQuota || 'codex', account: gotoBtn.dataset.account || '' },
      }));
      return;
    }
    const cfgBtn = target.closest('[data-open-config]');
    if (cfgBtn) {
      openConfigDialog(cfgBtn.dataset.openConfig);
      return;
    }
    const actionBtn = target.closest('[data-act]');
    if (actionBtn) {
      const name = actionBtn.dataset.act;
      if (name === 'reload') load(false, true);
      else performAction(name);
      return;
    }
    const codexBtn = target.closest('[data-codex-switch]');
    if (codexBtn) {
      performAction('codex-switch:' + codexBtn.dataset.codexSwitch, { name: codexBtn.dataset.name });
      return;
    }
    const agyBtn = target.closest('[data-agy-select]');
    if (agyBtn) {
      performAction('agy-select:' + agyBtn.dataset.agySelect, { name: agyBtn.dataset.name });
      return;
    }
    const claudeBtn = target.closest('[data-claude-switch]');
    if (claudeBtn) {
      performAction('claude-switch:' + claudeBtn.dataset.claudeSwitch, { name: claudeBtn.dataset.name });
    }
  });

  rootEl.addEventListener('change', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !isolationDraft) return;
    if (target.matches('[data-agy-iso-enabled]')) {
      isolationDraft.enabled = !!target.checked;
      syncIsolationUi();
    } else if (target.matches('[data-agy-system-model]')) {
      const id = target.getAttribute('data-agy-system-model');
      if (target.checked) {
        if (id && !isolationDraft.systemModels.includes(id)) isolationDraft.systemModels.push(id);
      } else {
        isolationDraft.systemModels = isolationDraft.systemModels.filter((m) => m !== id);
      }
      syncIsolationUi();
    }
  });

  rootEl.addEventListener('input', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !isolationDraft) return;
    if (target.matches('#agyCustomModelInput')) {
      isolationDraft.customModel = target.value;
    }
  });

  rootEl.addEventListener('submit', (event) => {
    const form = event.target instanceof Element ? event.target.closest('[data-agy-add-form]') : null;
    if (!form || !isolationDraft) return;
    event.preventDefault();
    const input = form.querySelector('#agyCustomModelInput');
    if (!input) return;
    const cleaned = input.value.trim();
    if (!cleaned || !/^[A-Za-z0-9._-]+$/.test(cleaned)) {
      input.setCustomValidity('请输入合法的模型 ID（仅含字母、数字、._-）');
      input.reportValidity();
      input.focus();
      return;
    }
    input.setCustomValidity('');
    if (!isolationDraft.systemModels.includes(cleaned)) {
      isolationDraft.systemModels.push(cleaned);
    }
    isolationDraft.customModel = '';
    renderPanelBody();
    shell?.querySelector('#agyCustomModelInput')?.focus();
  });

  rootEl.addEventListener('keydown', (event) => {
    const tab = event.target instanceof Element ? event.target.closest('.acct-tabs [role="tab"]') : null;
    if (!tab) return;
    const tabs = [...rootEl.querySelectorAll('.acct-tabs [role="tab"]')];
    const index = tabs.indexOf(tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const nextTab = tabs[next];
    if (nextTab) selectSurface(nextTab.dataset.surface, true);
  });
}

// ---- 挂载与旧面板清理 ----

function suppressLegacyAccountDom(main) {
  const heading = main.querySelector('.heading');
  if (heading) {
    const h1 = heading.querySelector('h1');
    if (h1 && h1.textContent.trim() !== '账号与额度') h1.textContent = '账号与额度';
    const actions = heading.querySelector('.actions');
    if (actions && !actions.hidden) {
      actions.hidden = true;
      actions.dataset.acctHidden = '1';
    }
    const navTabs = heading.querySelector('.management-tabs');
    if (navTabs && !navTabs.hidden) {
      navTabs.hidden = true;
      navTabs.dataset.acctHidden = '1';
    }
  }
  for (const child of [...main.children]) {
    if (child.classList.contains('acct-shell') || child === heading) continue;
    if (!child.hidden) child.hidden = true;
    child.dataset.acctHidden = '1';
  }
}

function mount() {
  const { route } = currentHashParts();
  if (route !== TAB_ACCOUNTS) {
    if (shell) {
      shell.remove();
      shell = null;
      document.querySelectorAll('[data-acct-hidden]').forEach((n) => {
        n.hidden = false;
        delete n.dataset.acctHidden;
      });
    }
    document.documentElement.dataset.acctTab = '';
    return;
  }

  const params = consumeRouteQuery(route);
  const targetSurface = params.get('surface');
  if (targetSurface && SURFACES.some((s) => s.id === targetSurface)) {
    surface = targetSurface;
  }
  const openHistory = params.get('openHistory') === '1';
  const openSource = params.get('source') || '';
  const openAccount = params.get('account') || '';

  document.documentElement.dataset.acctTab = 'accounts';
  const main = document.querySelector('main');
  if (!main) return;

  const existing = main.querySelector('.acct-shell');
  suppressLegacyAccountDom(main);
  if (existing && existing === shell) {
    if (targetSurface) renderPanelBody();
    if (openHistory) {
      window.dispatchEvent(new CustomEvent('console:open-quota-history', {
        detail: { source: openSource || 'codex', account: openAccount },
      }));
    }
    return;
  }

  shell = existing || document.createElement('section');
  shell.className = 'acct-shell';
  const anchor = main.querySelector('.heading');
  if (anchor) anchor.after(shell);
  else main.prepend(shell);

  buildSkeleton();
  bindShellEvents(shell);
  renderPanelBody();
  void load(false);
  if (openHistory) {
    queueMicrotask(() => {
      window.dispatchEvent(new CustomEvent('console:open-quota-history', {
        detail: { source: openSource || 'codex', account: openAccount },
      }));
    });
  }
}

subscribeRouteMount(mount);
