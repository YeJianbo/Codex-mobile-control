// 管理台共享前端基础层：统一请求封装、格式化、状态配色、模态关闭守卫与单一调度观察器。

export const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

export const creditNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value)
    : '—';

export function apiUrl(route) {
  const base = document.querySelector('meta[name="local-api-base"]')?.content || '/api/';
  const normalizedBase = base.replace(/\/+$/, '');
  const raw = String(route || '');
  const tail = raw.startsWith('/api/') ? raw.slice('/api/'.length) : raw.replace(/^\/+/, '');
  return `${normalizedBase}/${tail}`;
}

export function authHeaders(hasBody = false) {
  const gateway = document.querySelector('meta[name="console-gateway"]')?.content === 'true';
  const token = gateway
    ? localStorage.getItem('cmc.token') || ''
    : document.querySelector('meta[name="local-token"]')?.content || '';
  return {
    ...(gateway ? { Authorization: `Bearer ${token}` } : { 'X-Local-Token': token }),
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

export async function api(route, body, signal, timeoutMs = 25000) {
  const initKeys = ['method', 'body', 'signal', 'timeoutMs', 'priority'];
  const keys = body && typeof body === 'object' ? Object.keys(body) : [];
  const isInit = keys.length > 0 && keys.every((key) => initKeys.includes(key));
  const payloadBody = isInit ? body.body : body;
  const method = isInit && body.method ? body.method : (payloadBody !== undefined ? 'POST' : 'GET');
  const effSignal = (isInit ? body.signal : signal) || undefined;
  const effTimeout = (isInit && body.timeoutMs) || timeoutMs;
  const timeoutSignal = AbortSignal.timeout(effTimeout);
  const combinedSignal = effSignal ? AbortSignal.any([effSignal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(apiUrl(route), {
    method,
    headers: authHeaders(payloadBody !== undefined),
    body: payloadBody !== undefined ? JSON.stringify(payloadBody) : undefined,
    signal: combinedSignal,
    priority: isInit ? body.priority : undefined,
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(value.error?.message || value.error || `请求失败（HTTP ${response.status}）`);
  return value;
}

// ---- Hash 路由与查询参数 ----

const ROUTE_QUERY_KEY = 'cmc.routeParams';
const routeQueries = new Map();

function saveRouteQuery(route, qs) {
  if (qs) {
    routeQueries.set(route, qs);
    try {
      sessionStorage.setItem(ROUTE_QUERY_KEY, JSON.stringify({ route, qs }));
    } catch {}
  } else {
    routeQueries.delete(route);
    try {
      const saved = JSON.parse(sessionStorage.getItem(ROUTE_QUERY_KEY) || 'null');
      if (saved?.route === route) sessionStorage.removeItem(ROUTE_QUERY_KEY);
    } catch {}
  }
}

function readStoredRouteQuery(route) {
  if (routeQueries.has(route)) return routeQueries.get(route) || '';
  try {
    const saved = JSON.parse(sessionStorage.getItem(ROUTE_QUERY_KEY) || 'null');
    if (saved?.route === route && typeof saved.qs === 'string') {
      routeQueries.set(route, saved.qs);
      return saved.qs;
    }
  } catch {}
  return '';
}

function normalizeHashWithQuery(dispatchOnChange = false) {
  if (typeof location === 'undefined') return false;
  const raw = (location.hash || '').replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  if (qIndex < 0) return false;
  const route = raw.slice(0, qIndex);
  const qs = raw.slice(qIndex + 1);
  if (route) saveRouteQuery(route, qs);
  try {
    history.replaceState(null, '', `#${route}`);
    if (dispatchOnChange) window.dispatchEvent(new HashChangeEvent('hashchange'));
  } catch {}
  return true;
}

normalizeHashWithQuery(false);

export function currentHashParts() {
  const raw = (location.hash || '').replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  const route = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const qs = qIndex >= 0 ? raw.slice(qIndex + 1) : readStoredRouteQuery(route);
  return { route, params: new URLSearchParams(qs) };
}

export function consumeRouteQuery(route) {
  const { route: activeRoute, params } = currentHashParts();
  const target = route || activeRoute;
  const qs = target === activeRoute ? params.toString() : readStoredRouteQuery(target);
  if (qs) saveRouteQuery(target, '');
  return new URLSearchParams(qs);
}

export function setHashRoute(route, query = {}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && String(v) !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  saveRouteQuery(route, qs);
  const next = `#${route}`;
  if (location.hash !== next) {
    location.hash = next;
  } else {
    scheduleFlush();
  }
}

// ---- 共享数据读取与短周期并发去重 ----

const inflightQuotas = new Map();
const quotaCache = new Map();
const QUOTA_TTL_MS = 4000;

export async function fetchQuotas({ source = '', catalog = false, force = false, priority } = {}) {
  const params = new URLSearchParams();
  if (catalog) params.set('catalog', '1');
  if (source) params.set('source', source);
  const key = params.toString() || 'all';
  const now = Date.now();
  if (!force) {
    const cached = quotaCache.get(key);
    if (cached && now - cached.at < QUOTA_TTL_MS) return cached.data;
    if (inflightQuotas.has(key)) return inflightQuotas.get(key);
  }
  const url = `quotas${params.toString() ? '?' + params.toString() : ''}`;
  const req = api(url, priority ? { priority, timeoutMs: 4000 } : undefined).then((data) => {
    quotaCache.set(key, { at: Date.now(), data });
    return data;
  }).finally(() => {
    if (inflightQuotas.get(key) === req) inflightQuotas.delete(key);
  });
  inflightQuotas.set(key, req);
  return req;
}

export function invalidateQuotasCache() {
  quotaCache.clear();
}

// ---- 统一日期、数字与额度语义格式化 ----

export function formatShortTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  const ts = date.getTime();
  // 过滤 Unix 0（如 1970/01/01）及明显无效的占位时间戳
  if (Number.isNaN(ts) || ts < Date.UTC(2020, 0, 1)) return '—';
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleString('zh-CN', sameYear
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatRelativeTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const diffSec = Math.round((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 2592000) return `${Math.floor(diffSec / 86400)} 天前`;
  return formatShortTime(value);
}

export function formatCompactNumber(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(n % 1e8 === 0 ? 0 : 2) + ' 亿';
  if (abs >= 1e4) return (n / 1e4).toFixed(n % 1e4 === 0 ? 0 : 1) + ' 万';
  return Math.round(n).toLocaleString('zh-CN');
}

export function formatPercent(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const rounded = Math.round(Number(value) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function quotaTone(percent) {
  const n = Number(percent);
  if (percent == null || !Number.isFinite(n)) return 'muted';
  if (n <= 5) return 'danger';
  if (n <= 25) return 'warn';
  return 'ok';
}

export function quotaToneLabel(tone, percent) {
  // danger 只表示「不多了」，0 才是真的用完。原来两者共用「即将耗尽」，
  // 0% 的额度条于是显示成一件还没发生的事。
  if (tone === 'muted') return '未知';
  const n = Number(percent);
  if (Number.isFinite(n) && n <= 0) return '已耗尽';
  return tone === 'danger' ? '即将耗尽' : tone === 'warn' ? '偏低' : '充足';
}

export function windowLabel(name, durationMins) {
  const text = String(name || '');
  if (durationMins === 300 || /^5\s*(h|小时)|5\s*小时额度/i.test(text)) return '5 小时';
  if (durationMins === 10080 || /^7\s*(d|天)|weekly|每周额度|7\s*天/i.test(text)) return /3p|claude|gpt/i.test(text) ? 'Claude/GPT 周' : '7 天';
  if (/month|30\s*(d|天)/i.test(text)) return '本月';
  if (/day|24\s*h|今日/i.test(text)) return '今日';
  return text || '额度';
}

export function planLabel(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^20x\s*pro$/i.test(text)) return 'Pro 20x';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function expiryStatus(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const hours = (date.getTime() - Date.now()) / 3600000;
  return { text: formatShortTime(value), expired: hours <= 0, soon: hours <= 72 };
}

// ---- 唯一全局 DOM / 路由挂载调度器（替代各模块独立 MutationObserver） ----

const subscribers = new Set();
let observerStarted = false;
let flushQueued = false;

function scheduleFlush() {
  if (flushQueued) return;
  flushQueued = true;
  queueMicrotask(() => {
    flushQueued = false;
    for (const entry of subscribers) {
      try {
        entry();
      } catch (err) {
        console.error('[console-mount]', err);
      }
    }
  });
}

function ensureObserver() {
  if (observerStarted || typeof document === 'undefined') return;
  observerStarted = true;
  new MutationObserver(scheduleFlush).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('hashchange', (event) => {
    if (normalizeHashWithQuery(true)) {
      event.stopImmediatePropagation();
      return;
    }
    scheduleFlush();
  }, true);
}

export function subscribeRouteMount(callback) {
  subscribers.add(callback);
  ensureObserver();
  queueMicrotask(callback);
  return () => subscribers.delete(callback);
}

// ---- 原生模态框统一规范：light-dismiss 指针降级 + 未保存表单拦截 + 无障碍确认框 ----

export function formHasUnsavedChanges(form) {
  const fields = form?.elements || [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field.name || field.disabled || field.type === 'submit' || field.type === 'button') continue;
    if (field.type === 'checkbox' || field.type === 'radio') {
      if (field.checked !== field.defaultChecked) return true;
    } else if (field instanceof HTMLSelectElement) {
      for (let j = 0; j < field.options.length; j++) {
        if (field.options[j].selected !== field.options[j].defaultSelected) return true;
      }
    } else if (typeof field.value === 'string' && field.defaultValue !== undefined && field.value !== field.defaultValue) {
      return true;
    }
  }
  return false;
}

let dialogGuardInstalled = false;
export function installDialogDismissGuard() {
  if (dialogGuardInstalled || typeof document === 'undefined') return;
  dialogGuardInstalled = true;
  const isOutside = (event, dialog) => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };
  let pressedOutsideDialog = null;
  document.addEventListener('pointerdown', (event) => {
    const target = event.target;
    if (target instanceof HTMLDialogElement && target.open && isOutside(event, target)) {
      pressedOutsideDialog = target;
    } else {
      pressedOutsideDialog = null;
    }
  }, true);
  document.addEventListener('pointerup', (event) => {
    const dialog = pressedOutsideDialog;
    pressedOutsideDialog = null;
    if (!dialog || !dialog.open || event.target !== dialog || !isOutside(event, dialog)) return;
    if (dialog.getAttribute('closedby') === 'none') return;
    const forms = dialog.querySelectorAll('form');
    for (const form of forms) {
      if (formHasUnsavedChanges(form)) return;
    }
    dialog.returnValue = '';
    dialog.close();
  }, true);
}

/**
 * 打开符合无障碍与安全聚焦规范的确认模态框。
 * 默认聚焦取消按钮以防误触，读取 returnValue 后清空以避免旧值残留。
 */
export function confirmModal({ title, description = '', details = [], confirmLabel = '确认执行', cancelLabel = '取消', danger = false }) {
  return new Promise((resolve) => {
    installDialogDismissGuard();
    const dialog = document.createElement('dialog');
    dialog.className = 'cm-confirm-dialog';
    dialog.setAttribute('closedby', 'any');
    const headingId = 'cm-confirm-' + Math.random().toString(36).slice(2, 8);
    dialog.setAttribute('aria-labelledby', headingId);

    const detailHtml = details.length
      ? `<dl class="cm-confirm-details">${details.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`
      : '';
    dialog.innerHTML = `<form method="dialog" class="cm-confirm-form">
      <div class="cm-confirm-head"><h2 id="${headingId}">${esc(title)}</h2><button type="submit" value="cancel" class="cm-confirm-x" aria-label="关闭确认框">×</button></div>
      ${description ? `<p class="cm-confirm-desc">${esc(description)}</p>` : ''}
      ${detailHtml}
      <div class="cm-confirm-actions">
        <button type="submit" value="cancel" class="acct-btn" autofocus>${esc(cancelLabel)}</button>
        <button type="submit" value="confirm" class="acct-btn ${danger ? 'is-danger' : 'is-primary'}">${esc(confirmLabel)}</button>
      </div>
    </form>`;

    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.returnValue = '';
      dialog.remove();
      resolve(ok);
    };
    // 桌面端内置浏览器（Electron 44）关闭 dialog 只派发 toggle，不派发
    // close；只等 close 会让确认框永远不返回，删除按钮看起来没反应。
    dialog.addEventListener('close', () => finish(dialog.returnValue === 'confirm'), { once: true });
    dialog.addEventListener('toggle', (event) => {
      if (event.newState === 'closed') finish(dialog.returnValue === 'confirm');
    });

    document.body.append(dialog);
    dialog.showModal();
  });
}

// ---- `:user-invalid` 与 ARIA 无障碍状态同步 ----

export function attachFormValidation(form) {
  if (!form || form.dataset.ariaValidationBound) return;
  form.dataset.ariaValidationBound = '1';
  const flagged = new WeakSet();
  const linkError = (el, shown) => {
    const errorId = el.dataset?.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };
  const sync = (el) => {
    if (!el?.matches?.('input, select, textarea')) return;
    const supportsUserInvalid = typeof CSS !== 'undefined' && CSS.supports?.('selector(:user-invalid)');
    const invalid = supportsUserInvalid ? el.matches(':user-invalid') : el.classList.contains('user-invalid-fallback');
    if (invalid) {
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
    }
  };
  form.querySelectorAll('input, select, textarea').forEach((el) => {
    if (!el.hasAttribute('aria-invalid')) el.setAttribute('aria-invalid', 'false');
  });
  form.addEventListener('blur', (e) => {
    const el = e.target;
    if (el?.checkValidity && !(typeof CSS !== 'undefined' && CSS.supports?.('selector(:user-invalid)'))) {
      el.classList.toggle('user-invalid-fallback', !el.validity.valid);
    }
    sync(el);
  }, true);
  form.addEventListener('input', (e) => {
    const el = e.target;
    if (el?.setCustomValidity) el.setCustomValidity('');
    if (el?.checkValidity && el.classList.contains('user-invalid-fallback')) {
      el.classList.toggle('user-invalid-fallback', !el.validity.valid);
    }
    if (el?.hasAttribute?.('aria-invalid')) sync(el);
  });
  form.addEventListener('invalid', (e) => {
    if (e.target?.classList && !(typeof CSS !== 'undefined' && CSS.supports?.('selector(:user-invalid)'))) {
      e.target.classList.add('user-invalid-fallback');
    }
    sync(e.target);
  }, true);
}

if (typeof document !== 'undefined') installDialogDismissGuard();

