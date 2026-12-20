// 管理台核心协同面板：
// 1. 统一「账号与额度」导航归属（#quotas 收敛入 #usage）
// 2. #usage 统一额度中心（全服务当前额度响应表 + 多平台统一趋势工作区 + 按需 Codex Credits/预热）
// 3. #statistics 配额趋势视图
// 4. #overview 首页状态条、网关与服务健康、额度瓷砖与最近请求
// 5. #harnesses 版本更新卡片 & #diagnostics 重复日志折叠
import {
  api,
  attachFormValidation,
  consumeRouteQuery,
  creditNumber,
  currentHashParts,
  esc,
  fetchQuotas,
  formatCompactNumber,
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

const CHART_COLORS = ['#285c46', '#6d59c9', '#0284c7', '#c25918', '#0f766e', '#a83878', '#3f6212', '#1d4ed8', '#9333ea', '#b91c1c'];
const TREND_PLATFORMS = [
  ['codex', 'Codex'],
  ['agy', 'Antigravity'],
  ['claude', 'Claude Code'],
  ['zcode', 'ZCode'],
  ['ecnu', 'ECNU'],
  ['opencode', 'OpenCode'],
];
const PROTOCOL = { response: 'response', anthropic: 'anthropic', completion: 'completion', gemini: 'gemini' };
const WARMUP_DEFAULTS = ['04:00', '09:00', '14:00', '19:00'];
const WARMUP_LABELS = {
  disabled: '已关闭',
  waiting: '等待额度重置',
  'waiting-idle': '已重置，等待任务结束',
  sending: '正在预热',
  complete: '本轮已预热',
  covered: '本轮已有正常请求',
  uncertain: '上次预热结果未确认',
  'waiting-time': '等待下一次暖机时间',
  'waiting-reset': '等待当前 5h 窗口重置',
  'no-account': '请先登录 Codex',
  unavailable: '暂无所选窗口数据',
  error: '读取失败',
};

// ---- 1. 账号与额度导航 ----

function syncAccountGroupChrome() {
  const { route, params } = currentHashParts();
  if (route === 'usage' || route === 'quotas') {
    setHashRoute('accounts', { surface: params.get('source') || 'all' });
    return;
  }
  if (route !== 'accounts') return;

  const navTabs = document.querySelector('main .management-tabs');
  if (navTabs) navTabs.hidden = true;
  const h1 = document.querySelector('main .heading h1');
  if (h1 && h1.textContent.trim() !== '账号与额度') {
    h1.textContent = '账号与额度';
  }
}

// ---- 2. 统一额度中心（#usage）与趋势（#usage / #statistics） ----

const quotaUi = {
  overview: null,
  catalog: [],
  showAllAccounts: false,
  platform: 'codex',
  account: '',
  // 空数组表示全部系列；非空时只画选中的系列。
  models: [],
  seriesMenuOpen: false,
  // 查不到额度窗口的服务：标签默认不显示，必须保留时排到最后。
  noQuotaSources: new Set(),
  availabilityLoaded: false,
  days: 7,
  historyPlatform: '',
  historyData: null,
  historyOverviewRows: [],
  historyAccounts: [],
  historyError: '',
  historyRequest: 0,
  loadingHistory: false,
  refreshingAll: false,
  refreshingHistory: false,
  trendChartState: null,
  statusMsg: '',
  statusTone: 'ok',
  // Credits (Codex)
  codexPayload: null,
  creditsExpanded: false,
  // Warmup (Codex)
  warmup: null,
  warmupBusy: false,
  warmupError: '',
  warmupExpanded: false,
  warmupPlanDirty: false,
  warmupRev: 0,
  warmupLastFetch: 0,
  warmupTimer: null,
  // Codex 之外的服务预热：AGY 与 OpenCode Go 各一份开关和模型。
  sourceWarmup: null,
  sourceWarmupBusy: false,
  sourceWarmupError: '',
  sourceWarmupRev: 0,
  sourceWarmupLastFetch: 0,
  sourceWarmupPlanDirty: false,
};

let historyDialog = null;

function currentHostTarget() {
  if (historyDialog?.isConnected && historyDialog.open) {
    return { mode: 'dialog', root: historyDialog };
  }
  const { route } = currentHashParts();
  if (route === 'statistics') {
    const isQuotaTab = document.querySelector('.analytics-tabs [data-tab="quota"][aria-pressed="true"]');
    return isQuotaTab ? { mode: 'statistics', root: document.querySelector('.analytics-panel') } : { mode: '', root: null };
  }
  return { mode: '', root: null };
}

// ---- 平台趋势图表 ----

function renderPlatformSummaryCards(points) {
  const list = quotaUi.historyOverviewRows.filter((a) => !quotaUi.account || String(a.id) === quotaUi.account);
  const picked = list.filter((a) => a.active);
  const targetRows = picked.length ? picked : list.slice(0, 2);
  const cards = [];
  for (const row of targetRows) {
    const labelPrefix = row.label || row.email || row.name || '';
    for (const w of (row.windows || []).slice(0, 2)) {
      if (!Number.isFinite(w?.remainingPercent)) continue;
      const winName = windowLabel(w.name, w.durationMins);
      const reset = w.resetsAt ? `重置 ${formatShortTime(w.resetsAt)}` : '';
      cards.push(`<article class="quota-platform-stat"><span>${esc(winName)}</span><strong>${formatPercent(w.remainingPercent)}%</strong><small>${esc([labelPrefix, reset].filter(Boolean).join(' · ') || '最近采样')}</small></article>`);
      if (cards.length >= 3) break;
    }
    if (cards.length >= 3) break;
  }
  if (points.length) {
    cards.push(`<article class="quota-platform-stat"><span>历史采样点</span><strong>${points.length}</strong><small>近 ${quotaUi.days} 天已记录</small></article>`);
  }
  return cards.length ? `<section class="quota-platform-summary" aria-label="当前额度摘要">${cards.join('')}</section>` : '';
}

function inferWindowPeriod(w) {
  const mins = Number(w?.durationMins);
  if (mins === 300) return '5 小时';
  if (mins === 10080) return '7 天';
  if (Number.isFinite(mins) && mins > 0) {
    if (mins % 1440 === 0) return `${mins / 1440} 天`;
    if (mins % 60 === 0) return `${mins / 60} 小时`;
    return `${mins} 分钟`;
  }
  const raw = String(w?.window || '').trim();
  const hint = `${raw} ${w?.seriesKey || ''} ${w?.key || ''} ${w?.poolId || ''} ${w?.name || ''} ${w?.label || ''}`;
  if (/\b300m\b|5\s*h|5\s*小时|[:_-]5h\b/i.test(hint)) return '5 小时';
  if (/\b10080m\b|7\s*d|7\s*天|weekly|每周|[:_-]weekly\b/i.test(hint)) return '7 天';
  if (/monthly|month|月度|本月|[:_-]monthly\b/i.test(hint)) return '月度';
  if (/daily|\bday\b|24\s*h|今日|[:_-]daily\b/i.test(hint)) return '今日';
  if (/^\d+m$/i.test(raw)) {
    const m = parseInt(raw, 10);
    if (m === 300) return '5 小时';
    if (m === 10080) return '7 天';
  }
  return raw;
}

function formatSeriesOptionName(w) {
  const name = w?.name || w?.label || w?.key || '额度';
  const period = inferWindowPeriod(w);
  return period && !name.includes(period) ? `${name} · ${period}` : name;
}

function shortAccountTag(accountId) {
  const hit = quotaUi.historyAccounts.find((a) => String(a.id) === String(accountId));
  const raw = String(hit?.label || hit?.email || hit?.name || accountId || '').trim();
  if (!raw) return '';
  const head = raw.includes('@') ? raw.split('@')[0] : raw;
  return head.length > 16 ? `${head.slice(0, 15)}…` : head;
}

function renderPlatformChart(points) {
  const dateFmt = (value) => formatShortTime(value);
  const rows = points.filter((p) => !quotaUi.account || String(p.accountId ?? '') === quotaUi.account).slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const selected = new Set(quotaUi.models || []);
  const groups = new Map();
  const snapshots = new Map();
  for (const point of rows) {
    const time = Date.parse(point.at);
    if (!Number.isFinite(time)) continue;
    for (const w of point.windows || []) {
      const value = w.remainingPercent;
      if (!Number.isFinite(value) || value < 0 || value > 100) continue;
      const optionName = formatSeriesOptionName(w);
      if (selected.size && !selected.has(optionName) && !selected.has(w.name || '') && !selected.has(w.key || '')) continue;
      const period = inferWindowPeriod(w);
      const seriesKey = w.seriesKey || w.key || w.poolId || optionName;
      const key = JSON.stringify([point.accountId ?? null, seriesKey, period]);
      if (!groups.has(key)) groups.set(key, { id: point.accountId, name: optionName, window: period, pointByTime: new Map() });
      groups.get(key).pointByTime.set(time, value);
      if (!snapshots.has(time)) snapshots.set(time, new Map());
      snapshots.get(time).set(key, value);
    }
  }
  const accountIds = new Set([...groups.values()].map((s) => s.id).filter(Boolean));
  const multiAccount = accountIds.size > 1;
  const series = [...groups.entries()].map(([key, s], i) => {
    const values = [...s.pointByTime.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time, value }));
    const acctPrefix = multiAccount && s.id ? shortAccountTag(s.id) : '';
    return {
      ...s,
      values,
      key,
      colorIndex: i % CHART_COLORS.length,
      color: CHART_COLORS[i % CHART_COLORS.length],
      label: acctPrefix ? `${acctPrefix} · ${s.name}` : s.name,
    };
  });
  const times = [...snapshots.keys()].sort((a, b) => a - b);
  if (!times.length) {
    quotaUi.trendChartState = null;
    return `<div class="quota-empty-card"><p class="empty">近 ${quotaUi.days} 天暂无采样记录；首次接入后每次读取或点「刷新全部额度」会自动记录。</p><button type="button" class="qc-btn" data-qc-refresh-trend ${quotaUi.refreshingHistory ? 'disabled' : ''}>${quotaUi.refreshingHistory ? '正在采样…' : '立即采样并刷新'}</button></div>`;
  }

  const min = times[0];
  const max = times.at(-1);
  const x = (t) => (times.length === 1 ? 580 : 88 + ((t - min) / Math.max(1, max - min)) * 1012);
  const y = (v) => 250 - v * 2.1;
  quotaUi.trendChartState = { series, snapshots, times, x, y };

  const ticks = times.length === 1 ? [min] : Array.from({ length: 6 }, (_, i) => min + ((max - min) * i) / 5);
  const tickLabel = (t) =>
    new Date(t).toLocaleString('zh-CN', max - min < 86400000 ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric' });
  const grid =
    [0, 25, 50, 75, 100]
      .map((v) => `<line x1="88" x2="1100" y1="${y(v)}" y2="${y(v)}" class="chart-grid"/><text x="76" y="${y(v) + 4}" text-anchor="end" class="chart-label">${v}%</text>`)
      .join('') +
    ticks.map((t) => `<line x1="${x(t)}" x2="${x(t)}" y1="40" y2="250" class="chart-grid vertical"/><text x="${x(t)}" y="292" text-anchor="middle" class="chart-label">${esc(tickLabel(t))}</text>`).join('');

  const paths = series
    .map((s) => {
      // 采样间隔受刷新频率和后台采样影响，断点大多是「没采到」而不是额度消失。
      // 30 分钟内的相邻样本画实线，更长的缺口用虚线接上，曲线不再碎成孤立点。
      const sampled = s.values;
      const size = sampled.length > 2400 ? Math.ceil(sampled.length / 900) : 0;
      let shown = sampled;
      if (size) {
        shown = [];
        for (let i = 0; i < sampled.length; i += size) {
          const bucket = sampled.slice(i, i + size);
          let low = 0, high = 0;
          for (let j = 1; j < bucket.length; j++) {
            if (bucket[j].value < bucket[low].value) low = j;
            if (bucket[j].value > bucket[high].value) high = j;
          }
          for (const index of [...new Set([0, low, high, bucket.length - 1])].sort((a, b) => a - b)) shown.push(bucket[index]);
        }
      }
      const solidRuns = [];
      const gaps = [];
      let run = [];
      for (const v of shown) {
        if (run.length && v.time - run.at(-1).time > 1800000) {
          solidRuns.push(run);
          const prev = run.at(-1);
          gaps.push(`M${x(prev.time).toFixed(2)},${y(prev.value).toFixed(2)} H${x(v.time).toFixed(2)} V${y(v.value).toFixed(2)}`);
          run = [];
        }
        run.push(v);
      }
      if (run.length) solidRuns.push(run);
      const polyline = (values) => {
        let d = `M${x(values[0].time).toFixed(2)},${y(values[0].value).toFixed(2)}`;
        for (const v of values.slice(1)) d += ` H${x(v.time).toFixed(2)} V${y(v.value).toFixed(2)}`;
        return d;
      };
      const line = solidRuns.map(polyline).join(' ');
      // 每段实体线单独闭合到底部；跨缺口不能连成一个面。
      const area = solidRuns
        .filter((values) => values.length > 1)
        .map((values) => `${polyline(values)} L${x(values.at(-1).time).toFixed(2)},250 L${x(values[0].time).toFixed(2)},250 Z`)
        .join(' ');
      const gapLine = gaps.map((d) => `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-dasharray="4 4" stroke-opacity=".55" stroke-linecap="round"/>`).join('');
      const single = sampled.length === 1 ? sampled[0] : null;
      const guide = single ? `<line x1="88" x2="1100" y1="${y(single.value).toFixed(2)}" y2="${y(single.value).toFixed(2)}" stroke="${s.color}" stroke-opacity=".35" stroke-width="1.5" stroke-dasharray="5 5"/>` : '';
      const last = sampled.at(-1);
      return `${guide}${area ? `<path d="${area}" fill="${s.color}" fill-opacity=".045"/>` : ''}<path d="${line}" fill="none" stroke="${s.color}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>${gapLine}<circle cx="${x(last.time)}" cy="${y(last.value)}" r="${single ? 5 : 3.5}" fill="${s.color}" stroke="#fff" stroke-width="1.5"/>`;
    })
    .join('');

  const legendItem = (s) => `<span class="quota-legend-item"><i class="qc-${s.colorIndex}"></i><span>${esc(s.label)}</span><b class="quota-legend-val">${formatPercent(s.values.at(-1).value)}%</b></span>`;
  const primaryLegend = series.slice(0, 6).map(legendItem).join('');
  const extraLegend = series.length > 6 ? `<details class="quota-legend-more"><summary>其余 ${series.length - 6} 个系列</summary><div class="quota-platform-legend">${series.slice(6).map(legendItem).join('')}</div></details>` : '';
  const tableSeries = series.slice(0, 6);
  const sampleRows = times
    .slice(-24)
    .reverse()
    .map((t) => {
      const snap = snapshots.get(t);
      return `<tr><th scope="row">${esc(dateFmt(t))}</th>${tableSeries.map((s) => {
        const v = snap.get(s.key);
        return `<td>${v === undefined ? '—' : formatPercent(v) + '%'}</td>`;
      }).join('')}</tr>`;
    })
    .join('');

  const sampleTable = `<details class="quota-samples-details"><summary>按时间采样明细（${times.length} 个时间点${times.length > 24 ? '，显示最近 24 条' : ''}）</summary><div tabindex="0" role="region" aria-label="额度采样时间表" class="qc-table-wrap"><table class="qc-table qc-table-compact"><caption>最近采样记录</caption><thead><tr><th scope="col">时间</th>${tableSeries.map((s) => `<th scope="col">${esc(s.label)}</th>`).join('')}</tr></thead><tbody>${sampleRows}</tbody></table></div></details>`;

  return `<figure class="quota-platform-plot"><div class="quota-platform-legend">${primaryLegend}</div>${extraLegend}<div class="quota-platform-graph"><svg class="quota-chart" data-platform-chart viewBox="0 0 1140 315" role="img" tabindex="0" aria-label="额度剩余趋势，左右方向键查看采样详情"><title>额度剩余按时间变化图（${times.length} 个采样点，${series.length} 条曲线）</title>${grid}${paths}<g data-platform-cursor visibility="hidden"><line data-platform-crosshair y1="40" y2="250" class="quota-crosshair"/>${series.map((s, i) => `<circle data-platform-marker="${i}" r="6" fill="${s.color}" stroke="#fff" stroke-width="2"/>`).join('')}</g></svg><div class="quota-platform-tooltip" role="tooltip" hidden></div></div><figcaption class="chart-accessible" data-platform-readout aria-live="polite">共 ${times.length} 个采样点，最新时间 ${esc(dateFmt(max))}</figcaption>${sampleTable}</figure>`;
}

function bindTrendChartEvents(host) {
  const svg = host.querySelector('[data-platform-chart]');
  const tip = host.querySelector('.quota-platform-tooltip');
  const cs = quotaUi.trendChartState;
  if (!svg || !cs) return;
  const { series, snapshots, times, x, y } = cs;
  let selected = times.length - 1;
  const hide = () => {
    svg.querySelector('[data-platform-cursor]')?.setAttribute('visibility', 'hidden');
    if (tip) tip.hidden = true;
  };
  const show = (index) => {
    selected = Math.max(0, Math.min(times.length - 1, index));
    const time = times[selected];
    const values = snapshots.get(time);
    const pos = x(time);
    svg.querySelector('[data-platform-cursor]')?.setAttribute('visibility', 'visible');
    const line = svg.querySelector('[data-platform-crosshair]');
    line?.setAttribute('x1', pos);
    line?.setAttribute('x2', pos);
    const shown = [];
    series.forEach((s, i) => {
      const marker = svg.querySelector(`[data-platform-marker="${i}"]`);
      const value = values.get(s.key);
      marker?.setAttribute('visibility', value === undefined ? 'hidden' : 'visible');
      if (value !== undefined) {
        marker?.setAttribute('cx', pos);
        marker?.setAttribute('cy', y(value));
        shown.push({ label: s.label, value, colorIndex: s.colorIndex });
      }
    });
    if (tip) {
      tip.innerHTML = `<strong>${esc(formatShortTime(time))}</strong>${shown.map((v) => `<span><i class="qc-${v.colorIndex}"></i><span>${esc(v.label)}</span><b>${formatPercent(v.value)}%</b></span>`).join('')}`;
      tip.hidden = false;
      tip.style.left = pos / 1140 > 0.65 ? 'auto' : `${(pos / 1140) * 100}%`;
      tip.style.right = pos / 1140 > 0.65 ? `${(1 - pos / 1140) * 100}%` : 'auto';
    }
    const readout = host.querySelector('[data-platform-readout]');
    if (readout) readout.textContent = `${formatShortTime(time)}；${shown.map((v) => `${v.label} ${formatPercent(v.value)}%`).join('；')}`;
  };
  const point = (e) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const target = ((e.clientX - rect.left) / rect.width) * 1140;
    let lo = 0, hi = times.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x(times[mid]) < target) lo = mid + 1;
      else hi = mid;
    }
    const prev = Math.max(0, lo - 1);
    show(Math.abs(x(times[prev]) - target) < Math.abs(x(times[lo]) - target) ? prev : lo);
  };
  svg.addEventListener('pointermove', point);
  svg.addEventListener('pointerdown', point);
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('focus', () => show(selected));
  svg.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Escape') hide();
    else show(e.key === 'Home' ? 0 : e.key === 'End' ? times.length - 1 : selected + (e.key === 'ArrowLeft' ? -1 : 1));
  });
}

// ---- Codex Credits 与 自动预热（收敛在 Codex 趋势区内） ----

function renderCreditsCard(host) {
  if (!host) return;
  const show = quotaUi.platform === 'codex';
  host.hidden = !show;
  if (!show) return;

  const value = quotaUi.codexPayload || { points: [] };
  const latest = value.latest;
  const credits = latest?.credits;
  const points = (value.points || []).filter((p) => p.credits && !p.credits.unlimited && typeof p.credits.balance === 'number');
  const balanceText = (c) => (c?.unlimited ? '不限额' : creditNumber(c?.balance));
  const est = (latest?.subscriptionEstimate?.windows || [{ name: '5h', state: 'collecting' }, { name: '7d', state: 'collecting' }])
    .map((row) => `<div><span>${esc(row.name)} 订阅折合下限</span><b>${row.state === 'estimated' ? '≥ ' + creditNumber(row.minimumCredits) + ' <small>Credits</small>' : '采集中'}</b>${row.requests ? `<small>${row.requests} 条请求 · ${creditNumber(row.observedPercent)}% 额度变化</small>` : ''}</div>`)
    .join('');

  host.innerHTML = `
    <header class="cm-heading"><h3>Codex Credits 余额</h3></header>
    <div class="credit-metrics">
      <div><span>官方 Credits 余额</span><b>${balanceText(credits || points.at(-1)?.credits)}</b><small>${latest?.at ? esc(new Date(latest.at).toLocaleString('zh-CN')) : points.length ? esc(new Date(points.at(-1).timestamp * 1000).toLocaleString('zh-CN')) : '尚未采集'}</small></div>
      <div><span>区间已观测消耗</span><b>${value.creditUsage?.intervals ? creditNumber(value.creditUsage.consumed) : '—'} <small>Credits</small></b><small>${value.creditUsage?.added ? '余额增加 ' + creditNumber(value.creditUsage.added) + ' Credits' : '按余额下降累计'}</small></div>
    </div>
    <div class="credit-plot" data-credit-plot></div>
    <details class="credit-estimates" ${quotaUi.creditsExpanded ? 'open' : ''}>
      <summary>订阅额度折合 Credits · 估算</summary>
      <div class="credit-metrics">${est}</div>
      <p class="cm-muted">仅按可归属的官方请求和同一周期的额度变化计算下限。Fast 和 Ultrafast 使用订阅倍率；账号切换、充值和重置不参与校准。</p>
      <a href="https://learn.chatgpt.com/docs/pricing" target="_blank" rel="noopener noreferrer">官方 Credits 计价</a>
    </details>
  `;
  const details = host.querySelector('.credit-estimates');
  if (details) details.ontoggle = () => { quotaUi.creditsExpanded = details.open; };

  const stage = host.querySelector('[data-credit-plot]');
  if (!stage) return;
  if (!points.length) {
    stage.innerHTML = '<p class="cm-muted">所选时间内暂无 Credits 记录。</p>';
    return;
  }
  const min = Math.min(...points.map((p) => p.credits.balance));
  const max = Math.max(...points.map((p) => p.credits.balance));
  const pad = Math.max(1, (max - min) * 0.12);
  const low = Math.max(0, min - pad);
  const high = max + pad;
  const timeline = (value.points || []).filter((p) => Number.isFinite(p.timestamp));
  const start = timeline[0].timestamp;
  const end = timeline.at(-1).timestamp;
  const span = Math.max(1, end - start);
  const w = 1140, h = 315;
  const x = (t) => (timeline.length === 1 ? 580 : 88 + ((t - start) / span) * 1012);
  const y = (b) => 250 - ((b - low) / (high - low)) * 210;
  const xy = (p) => [x(p.timestamp), y(p.credits.balance)];
  let drawing = '';
  let connected = false;
  for (const p of value.points) {
    if (!p.credits || p.credits.unlimited || typeof p.credits.balance !== 'number') {
      connected = false;
      continue;
    }
    const [px, py] = xy(p);
    drawing += (connected ? ' L' : ' M') + px.toFixed(2) + ' ' + py.toFixed(2);
    connected = true;
  }
  const ticks = timeline.length === 1 ? [start] : Array.from({ length: 6 }, (_, i) => start + ((end - start) * i) / 5);
  const tLabel = (t) => new Date(t * 1000).toLocaleString('zh-CN', end - start < 3600 ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } : end - start < 86400 ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric' });
  stage.innerHTML = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Credits 余额曲线"><title>Credits 余额走势</title>${[low, (low + high) / 2, high].map((b) => `<line x1="88" x2="1100" y1="${y(b)}" y2="${y(b)}" class="chart-grid"/><text x="76" y="${y(b) + 4}" text-anchor="end" class="chart-label">${creditNumber(b)}</text>`).join('')}${ticks.map((t) => `<line x1="${x(t)}" x2="${x(t)}" y1="40" y2="250" class="chart-grid vertical"/><text x="${x(t)}" y="292" text-anchor="middle" class="chart-label">${esc(tLabel(t))}</text>`).join('')}<path class="credit-line" d="${drawing}"/>${points.length === 1 ? `<circle class="credit-dot" cx="${xy(points[0])[0]}" cy="${xy(points[0])[1]}" r="4"/>` : ''}<line class="credit-crosshair" data-credit-cursor y1="40" y2="250" hidden/><circle class="credit-dot credit-selected" r="4" hidden/></svg><output hidden class="credit-tooltip"></output>`;

  const svg = stage.querySelector('svg');
  const tip = stage.querySelector('output');
  const line = stage.querySelector('[data-credit-cursor]');
  const dot = stage.querySelector('.credit-selected');
  const hide = () => {
    tip.hidden = line.hidden = dot.hidden = true;
    line.style.display = dot.style.display = 'none';
  };
  const showTip = (event) => {
    const bounds = svg.getBoundingClientRect();
    const rel = Math.max(0, Math.min(w, ((event.clientX - bounds.left) / bounds.width) * w));
    const at = start + ((rel - 60) / 1040) * span;
    let l = 0, r = points.length - 1;
    while (l < r) {
      const mid = (l + r) >> 1;
      if (points[mid].timestamp < at) l = mid + 1;
      else r = mid;
    }
    const pt = l > 0 && at - points[l - 1].timestamp < points[l].timestamp - at ? points[l - 1] : points[l];
    const [px, py] = xy(pt);
    line.setAttribute('x1', px);
    line.setAttribute('x2', px);
    dot.setAttribute('cx', px);
    dot.setAttribute('cy', py);
    tip.textContent = new Date(pt.timestamp * 1000).toLocaleString('zh-CN') + ' · ' + creditNumber(pt.credits.balance) + ' Credits';
    tip.hidden = line.hidden = dot.hidden = false;
    line.style.display = dot.style.display = '';
    tip.style.left = Math.min(Math.max(0, event.clientX - bounds.left - 120), Math.max(0, bounds.width - 240)) + 'px';
  };
  let touching = false;
  svg.onpointerdown = (e) => { touching = true; svg.setPointerCapture(e.pointerId); showTip(e); };
  svg.onpointermove = (e) => { if (e.pointerType === 'mouse' || touching) showTip(e); };
  svg.onpointerup = svg.onpointercancel = svg.onlostpointercapture = () => { touching = false; hide(); };
  svg.onpointerleave = () => { if (!touching) hide(); };
  hide();
}

function warmupPlan() {
  return quotaUi.warmup?.fiveHourSchedule || { enabled: false, times: WARMUP_DEFAULTS, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function renderWarmupTimeRows(host, times) {
  const box = host.querySelector('[data-warmup-times]');
  if (!box) return;
  box.dataset.times = JSON.stringify(times);
  box.replaceChildren(...times.map((time, index) => {
    const row = document.createElement('label');
    row.textContent = '暖机 ' + (index + 1);
    const input = document.createElement('input');
    input.type = 'time';
    input.name = 'warmupTime_' + index;
    input.required = true;
    input.value = time;
    input.disabled = quotaUi.warmupBusy || !quotaUi.warmup;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `删除第 ${index + 1} 个暖机时间`);
    remove.disabled = times.length === 1 || quotaUi.warmupBusy || !quotaUi.warmup;
    remove.addEventListener('click', () => {
      if (quotaUi.warmupBusy || !quotaUi.warmup) return;
      quotaUi.warmupPlanDirty = true;
      const remaining = [...box.querySelectorAll('input')].map((el) => el.value).filter((_, i) => i !== index);
      renderWarmupTimeRows(host, remaining);
      renderWarmupCard(host);
    });
    row.append(input, remove);
    return row;
  }));
}

function renderWarmupCard(host) {
  if (!host) return;
  // Codex 有官方窗口接口，面板随服务切换隐藏；其他服务的预热独立挂在同一处，
  // 所以弹窗里任何服务都要能看到这块，只是各自内容不同。
  const visible = currentHostTarget().mode === 'dialog';
  host.hidden = !visible;
  if (!visible) {
    // Source warmups live outside the Codex details: keep them built and
    // refreshing even while this card is not the visible dialog target, so
    // first entry into a non-Codex dialog never starts from stale state.
    renderSourceWarmup(host);
    void refreshSourceWarmup(host, false);
    return;
  }
  const codexOnly = quotaUi.platform === 'codex';
  host.querySelector('.qc-warmup-details')?.toggleAttribute('hidden', !codexOnly);

  if (!host.dataset.warmupBuilt) {
    host.dataset.warmupBuilt = '1';
    host.innerHTML = `<details class="qc-warmup-details">
      <summary>
        <span>Codex 自动预热</span>
        <span class="qc-warmup-summary-meta" data-warmup-summary>读取中…</span>
      </summary>
      <div class="qc-warmup-body">
        <div class="quota-warmup-heading">
          <div><h4>空闲自动预热</h4><p>当前登录 Codex 账号空闲时自动发送一次最小请求，触发新周期计时。</p></div>
          <button type="button" class="access-switch" role="switch" aria-label="自动预热" aria-checked="false" data-warmup-toggle><span></span></button>
        </div>
        <div class="quota-warmup-windows" role="group" aria-label="预热窗口">
          <button type="button" data-warmup-window="fiveHour" aria-pressed="false">5 小时</button>
          <button type="button" data-warmup-window="weekly" aria-pressed="true">7 天</button>
        </div>
        <label class="quota-warmup-model">暖机模型 <select data-warmup-model></select></label>
        <div data-warmup-plan hidden>
          <div class="quota-warmup-heading">
            <div><h4>5 小时定时暖机</h4><p>每天按指定时刻启动周期</p></div>
            <button type="button" class="access-switch" role="switch" aria-label="5 小时定时暖机" aria-checked="false" data-warmup-plan-toggle><span></span></button>
          </div>
          <form data-warmup-plan-form novalidate>
            <div data-warmup-times></div>
            <div class="quota-warmup-actions">
              <button type="button" data-warmup-add>添加时间</button>
              <button type="button" data-warmup-defaults>使用 04 / 09 / 14 / 19</button>
              <button type="submit" data-warmup-plan-save>保存时间</button>
            </div>
            <p>例如 04:00、09:00、14:00、19:00；窗口未重置时自动等待，任务运行中不打断。</p>
            <small data-warmup-zone></small>
          </form>
          <p data-warmup-next></p>
        </div>
        <div class="quota-warmup-status"><span data-warmup-status role="status"></span><small data-warmup-time></small></div>
      </div>
    </details>`;

    const details = host.querySelector('.qc-warmup-details');
    details.addEventListener('toggle', () => {
      quotaUi.warmupExpanded = details.open;
      if (details.open) void refreshWarmup(host, true);
    });
    const form = host.querySelector('[data-warmup-plan-form]');
    attachFormValidation(form);
    form.addEventListener('input', () => { quotaUi.warmupPlanDirty = true; renderWarmupCard(host); });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (quotaUi.warmupBusy || !quotaUi.warmup) return;
      const times = [...host.querySelectorAll('[data-warmup-times] input')].map((i) => i.value);
      if (!times.length || times.length > 24 || new Set(times).size !== times.length || times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) {
        quotaUi.warmupError = '请输入不重复的有效时间（HH:MM）';
        renderWarmupCard(host);
        return;
      }
      void saveWarmup(host, { fiveHourSchedule: { ...warmupPlan(), times } });
    });
    host.querySelector('[data-warmup-model]').addEventListener('change', (e) => {
      if (quotaUi.warmup && !quotaUi.warmupBusy) void saveWarmup(host, { model: e.target.value });
    });
    host.addEventListener('click', (e) => {
      if (quotaUi.warmupBusy || !quotaUi.warmup) return;
      if (e.target.closest('[data-warmup-toggle]')) void saveWarmup(host, { enabled: !quotaUi.warmup.enabled });
      else if (e.target.closest('[data-warmup-plan-toggle]')) void saveWarmup(host, { fiveHourSchedule: { ...warmupPlan(), enabled: !warmupPlan().enabled } });
      else if (e.target.closest('[data-warmup-defaults]')) {
        quotaUi.warmupPlanDirty = true;
        renderWarmupTimeRows(host, WARMUP_DEFAULTS);
        renderWarmupCard(host);
      } else if (e.target.closest('[data-warmup-add]')) {
        const times = [...host.querySelectorAll('[data-warmup-times] input')].map((i) => i.value);
        const last = times.at(-1);
        const mins = /^\d{2}:\d{2}$/.test(last) ? (Number(last.slice(0, 2)) * 60 + Number(last.slice(3)) + 300) % 1440 : 0;
        const next = String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');
        const avail = !times.includes(next) ? next : Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00').find((t) => !times.includes(t));
        if (times.length < 24 && avail) {
          quotaUi.warmupPlanDirty = true;
          renderWarmupTimeRows(host, [...times, avail]);
          renderWarmupCard(host);
        }
      } else {
        const btn = e.target.closest('[data-warmup-window]');
        if (!btn) return;
        const win = btn.dataset.warmupWindow;
        const sel = new Set(quotaUi.warmup.windows || ['weekly']);
        if (sel.has(win)) {
          if (sel.size === 1) return;
          sel.delete(win);
        } else {
          sel.add(win);
        }
        void saveWarmup(host, { windows: [...sel] });
      }
    });
  }

  const d = quotaUi.warmup;
  const b = quotaUi.warmupBusy;
  const enabled = d?.enabled === true;
  const selected = d?.windows || ['weekly'];
  const settings = warmupPlan();
  const stateLabel = d ? (enabled ? `已开启 · ${WARMUP_LABELS[d.status] || '待命中'}` : '已关闭') : (quotaUi.warmupError || '读取中…');
  host.querySelector('[data-warmup-summary]').textContent = stateLabel;

  const toggle = host.querySelector('[data-warmup-toggle]');
  toggle.setAttribute('aria-checked', String(enabled));
  toggle.disabled = b || !d;
  for (const btn of host.querySelectorAll('[data-warmup-window]')) {
    btn.setAttribute('aria-pressed', String(selected.includes(btn.dataset.warmupWindow)));
    btn.disabled = b || !d;
  }
  const modelSel = host.querySelector('[data-warmup-model]');
  const choices = [{ id: '', name: '默认 · 6.1 Sol' }, ...(d?.models || [])];
  if (d?.model && !choices.some((item) => item.id === d.model)) choices.push({ id: d.model, name: d.model + '（已不可用）' });
  const cKey = JSON.stringify(choices);
  if (modelSel.dataset.choices !== cKey) {
    modelSel.replaceChildren(...choices.map((item) => new Option(item.name.replace(/^gpt[- ]/i, ''), item.id)));
    modelSel.dataset.choices = cKey;
  }
  modelSel.value = d?.model || '';
  modelSel.disabled = b || !d;

  host.querySelector('[data-warmup-plan]').hidden = !selected.includes('fiveHour');
  const planToggle = host.querySelector('[data-warmup-plan-toggle]');
  planToggle.disabled = b || !d;
  planToggle.setAttribute('aria-checked', String(settings.enabled));
  host.querySelector('[data-warmup-plan-form]').hidden = !settings.enabled;

  const timesEl = host.querySelector('[data-warmup-times]');
  if (!quotaUi.warmupPlanDirty && timesEl.dataset.times !== JSON.stringify(settings.times)) {
    renderWarmupTimeRows(host, settings.times);
  }
  for (const ctrl of host.querySelectorAll('[data-warmup-plan-form] input,[data-warmup-add],[data-warmup-defaults]')) ctrl.disabled = b || !d;
  const rowsCount = host.querySelectorAll('[data-warmup-times] input').length;
  for (const rm of host.querySelectorAll('[data-warmup-times] button')) rm.disabled = b || !d || rowsCount === 1;
  host.querySelector('[data-warmup-zone]').textContent = settings.timeZone || '';
  host.querySelector('[data-warmup-plan-save]').disabled = b || !d || !quotaUi.warmupPlanDirty;
  host.querySelector('[data-warmup-next]').textContent = [
    d?.resets?.fiveHour ? '当前 5h 重置：' + new Date(d.resets.fiveHour * 1000).toLocaleString() : '',
    d?.nextFiveHourAt ? '下个计划：' + new Date(d.nextFiveHourAt).toLocaleString() : '',
  ].filter(Boolean).join(' · ');
  host.querySelector('[data-warmup-status]').textContent = quotaUi.warmupError || d?.lastError || (d ? WARMUP_LABELS[d.status] || '等待额度重置' : '');
  host.querySelector('[data-warmup-time]').textContent = d?.lastAttempt?.at ? '最近：' + new Date(d.lastAttempt.at).toLocaleString() : '';

  renderSourceWarmup(host);
  void refreshSourceWarmup(host, false);
}

// ---- 其余服务的预热（AGY / OpenCode Go） ----
//
// Codex 有官方窗口接口，能精确判断重置；这两个服务只能靠额度回升判断，
// 所以共用一套「重置即开窗」的语义，但发送方式不同：
// OpenCode 直接打 zen/go 的 HTTP 接口，AGY 用官方 CLI 的 --print 模式。
const SOURCE_WARMUP_LABELS = {
  disabled: '已关闭',
  waiting: '等待额度重置',
  sending: '正在预热',
  complete: '本轮已预热',
  uncertain: '上次预热结果未确认',
  'no-account': '未找到可用凭据',
};
const SOURCE_WARMUP_HINTS = {
  ecnu: '直连 ECNU API，不创建会话。每天定时最多发送一次。',
  opencode: '额度窗口重置后，空闲时自动发一次最小请求开启新周期。直接走 OpenCode Go 接口，不写会话记录。',
  agy: '额度窗口重置后，空闲时自动发一次最小请求开启新周期。经 AGY CLI 发送，会在 AGY 中留下一次会话记录，约 12 秒。',
};

function agyWarmupPlan(row) {
  return row?.fiveHourSchedule || { enabled: false, times: WARMUP_DEFAULTS, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function renderAgyWarmupTimeRows(host, times) {
  const box = host.querySelector('[data-source-times]');
  if (!box) return;
  box.dataset.times = JSON.stringify(times);
  box.replaceChildren(...times.map((time, index) => {
    const row = document.createElement('label');
    row.textContent = '暖机 ' + (index + 1);
    const input = document.createElement('input');
    input.type = 'time';
    input.name = 'agyWarmupTime_' + index;
    input.required = true;
    input.value = time;
    input.disabled = quotaUi.sourceWarmupBusy;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `删除第 ${index + 1} 个暖机时间`);
    remove.disabled = times.length === 1 || quotaUi.sourceWarmupBusy;
    remove.addEventListener('click', () => {
      if (quotaUi.sourceWarmupBusy) return;
      quotaUi.sourceWarmupPlanDirty = true;
      const remaining = [...box.querySelectorAll('input')].map((el) => el.value).filter((_, i) => i !== index);
      renderAgyWarmupTimeRows(host, remaining);
      renderSourceWarmup(host);
    });
    row.append(input, remove);
    return row;
  }));
}

function renderSourceWarmup(host) {
  let box = host.querySelector('[data-source-warmup]');
  if (!box) {
    box = document.createElement('div');
    box.className = 'qc-source-warmup';
    box.dataset.sourceWarmup = '1';
    box.innerHTML = `
      <div class="quota-warmup-heading">
        <div><h4>其他服务预热</h4><p>每项服务单独设置，系统空闲时发送。</p></div>
      </div>
      <div data-source-warmup-list></div>
      <p class="qc-source-warmup-error" data-source-warmup-error role="status"></p>`;
    box.addEventListener('click', (event) => {
      const toggle = event.target.closest('[data-source-warmup-toggle]');
      if (toggle) {
        const sourceId = toggle.dataset.sourceWarmupToggle;
        const row = sourceRow(sourceId);
        if (row && !quotaUi.sourceWarmupBusy) void saveSourceWarmup(host, sourceId, {enabled: !row.enabled});
        return;
      }
      if (quotaUi.sourceWarmupBusy) return;
      const mode = event.target.closest('[data-ecnu-mode]');
      if (mode) {
        const dailySchedule = sourceRow('ecnu').dailySchedule;
        const enabled = mode.dataset.ecnuMode === 'daily';
        if (enabled !== dailySchedule.enabled) void saveSourceWarmup(host, 'ecnu', {dailySchedule: {...dailySchedule, enabled}});
        return;
      }
      const winBtn = event.target.closest('[data-source-warmup-window]');
      if (winBtn) {
        const row = sourceRow('agy');
        if (!row) return;
        const win = winBtn.dataset.sourceWarmupWindow;
        if (!row.enabled) {
          void saveSourceWarmup(host, 'agy', { windows: [win], enabled: true });
          return;
        }
        const sel = new Set(row.windows || ['fiveHour', 'weekly']);
        if (sel.has(win)) sel.delete(win);
        else sel.add(win);
        const windows = ['fiveHour', 'weekly'].filter((w) => sel.has(w));
        // Backend rejects an empty windows list: closing the last window
        // only disables the master switch; the saved selection is retained
        // and restored when the master switch is turned back on.
        if (!windows.length) void saveSourceWarmup(host, 'agy', { enabled: false });
        else void saveSourceWarmup(host, 'agy', { windows });
        return;
      }
      if (event.target.closest('[data-source-plan-toggle]')) {
        const row = sourceRow('agy');
        if (row) void saveSourceWarmup(host, 'agy', { fiveHourSchedule: { ...agyWarmupPlan(row), enabled: !agyWarmupPlan(row).enabled } });
        return;
      }
      if (event.target.closest('[data-source-defaults]')) {
        quotaUi.sourceWarmupPlanDirty = true;
        renderAgyWarmupTimeRows(host, WARMUP_DEFAULTS);
        renderSourceWarmup(host);
        return;
      }
      if (event.target.closest('[data-source-add]')) {
        const times = [...box.querySelectorAll('[data-source-times] input')].map((i) => i.value);
        const last = times.at(-1);
        const mins = /^\d{2}:\d{2}$/.test(last) ? (Number(last.slice(0, 2)) * 60 + Number(last.slice(3)) + 300) % 1440 : 0;
        const next = String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');
        const avail = !times.includes(next) ? next : Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00').find((t) => !times.includes(t));
        if (times.length < 24 && avail) {
          quotaUi.sourceWarmupPlanDirty = true;
          renderAgyWarmupTimeRows(host, [...times, avail]);
          renderSourceWarmup(host);
        }
      }
    });
    box.addEventListener('input', (event) => {
      if (!event.target.closest('[data-source-plan-form]')) return;
      quotaUi.sourceWarmupPlanDirty = true;
      renderSourceWarmup(host);
    });
    box.addEventListener('submit', (event) => {
      const form = event.target.closest('[data-source-plan-form]');
      if (!form) return;
      event.preventDefault();
      if (quotaUi.sourceWarmupBusy) return;
      const row = sourceRow('agy');
      if (!row) return;
      const times = [...box.querySelectorAll('[data-source-times] input')].map((i) => i.value);
      if (!times.length || times.length > 24 || new Set(times).size !== times.length || times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) {
        quotaUi.sourceWarmupError = '请输入不重复的有效时间（HH:MM）';
        renderSourceWarmup(host);
        return;
      }
      void saveSourceWarmup(host, 'agy', { fiveHourSchedule: { ...agyWarmupPlan(row), times } });
    });
    box.addEventListener('change', (event) => {
      if (event.target.matches('[data-ecnu-time]') && !quotaUi.sourceWarmupBusy) {
        const dailySchedule = sourceRow('ecnu').dailySchedule;
        if (!event.target.value) event.target.value = dailySchedule.times[0];
        else void saveSourceWarmup(host, 'ecnu', {dailySchedule: {...dailySchedule, times: [event.target.value]}});
        return;
      }
      const model = event.target.closest('[data-source-warmup-model]');
      if (!model || quotaUi.sourceWarmupBusy) return;
      void saveSourceWarmup(host, model.dataset.sourceWarmupModel, {model: model.value});
    });
    host.append(box);
  }

  const list = box.querySelector('[data-source-warmup-list]');
  const sources = quotaUi.sourceWarmup?.sources || [];
  const error = quotaUi.sourceWarmupError || quotaUi.sourceWarmup?.error || '';
  box.querySelector('[data-source-warmup-error]').textContent = error;
  if (!sources.length) {
    if (list.dataset.stamp !== 'loading') {
      list.dataset.stamp = 'loading';
      list.innerHTML = '<p class="muted">正在读取其他服务的预热配置…</p>';
    }
    return;
  }

  const modelChoices = (row) => {
    // 服务端给了完整可选模型就用它；否则至少保留默认值和已选值。
    const items = Array.isArray(row.models) && row.models.length
      ? [...row.models]
      : [...new Set([row.model, row.defaultModel].filter(Boolean))];
    if (row.model && !items.includes(row.model)) items.unshift(row.model);
    return items;
  };
  const stamp = JSON.stringify(sources.map((row) => [row.sourceId, row.enabled, row.model, row.status, row.defaultModel, row.lastAttempt?.at || null, row.windows || null, row.fiveHourSchedule || null, row.dailySchedule, row.error]));
  if (list.dataset.stamp === stamp) {
    for (const el of box.querySelectorAll('[data-source-warmup-toggle],[data-source-warmup-window],[data-source-plan-toggle],[data-source-warmup-model],[data-ecnu-time],[data-ecnu-mode]')) el.disabled = quotaUi.sourceWarmupBusy;
    const planSave = box.querySelector('[data-source-plan-save]');
    if (planSave) planSave.disabled = quotaUi.sourceWarmupBusy || !quotaUi.sourceWarmupPlanDirty;
    return;
  }
  list.dataset.stamp = stamp;
  const dirtyTimes = quotaUi.sourceWarmupPlanDirty ? [...box.querySelectorAll('[data-source-times] input')].map((i) => i.value) : null;
  list.innerHTML = sources.map((row) => {
    const stateLabel = SOURCE_WARMUP_LABELS[row.status] || row.status || '待命中';
    const choices = modelChoices(row);
    const options = choices.map((model) => `<option value="${esc(model)}" ${model === row.model ? 'selected' : ''}>${esc(model)}${model === row.defaultModel ? '（默认）' : ''}</option>`).join('');
    const last = row.lastAttempt?.at ? `最近：${formatShortTime(row.lastAttempt.at)} · ${stateLabel}` : stateLabel;
    const agyWindows = row.windows || ['fiveHour', 'weekly'];
    const agyPlan = agyWarmupPlan(row);
    const agyControls = row.sourceId === 'agy' ? `
      <div class="quota-warmup-windows" role="group" aria-label="预热窗口">
        <button type="button" data-source-warmup-window="fiveHour" aria-pressed="${row.enabled && agyWindows.includes('fiveHour')}" ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}>5 小时</button>
        <button type="button" data-source-warmup-window="weekly" aria-pressed="${row.enabled && agyWindows.includes('weekly')}" ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}>7 天</button>
      </div>
      ${agyWindows.includes('fiveHour') ? `
      <div data-source-plan>
        <div class="quota-warmup-heading">
          <div><h4>5 小时定时暖机</h4></div>
          <button type="button" class="access-switch" role="switch" aria-label="5 小时定时暖机" aria-checked="${agyPlan.enabled === true}" data-source-plan-toggle ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}><span></span></button>
        </div>
        <form data-source-plan-form novalidate ${agyPlan.enabled ? '' : 'hidden'}>
          <div data-source-times></div>
          <div class="quota-warmup-actions">
            <button type="button" data-source-add ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}>添加时间</button>
            <button type="button" data-source-defaults ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}>使用 04 / 09 / 14 / 19</button>
            <button type="submit" data-source-plan-save ${quotaUi.sourceWarmupBusy || !quotaUi.sourceWarmupPlanDirty ? 'disabled' : ''}>保存时间</button>
          </div>
          <small>${esc(agyPlan.timeZone || '')}</small>
        </form>
      </div>` : ''}` : '';
    return `<div class="qc-source-warmup-row">
      <div class="qc-source-warmup-main">
        <div><strong>${esc(row.label || row.sourceId)}</strong><small>${esc(SOURCE_WARMUP_HINTS[row.sourceId] || '')}</small></div>
        <button type="button" class="access-switch" role="switch" aria-label="${esc(row.label || row.sourceId)} 自动预热" aria-checked="${row.enabled}" data-source-warmup-toggle="${esc(row.sourceId)}" ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}><span></span></button>
      </div>${agyControls}
      ${row.dailySchedule ? `<div class="quota-warmup-windows" role="group" aria-label="ECNU 预热方式">
        <button type="button" data-ecnu-mode="reset" aria-pressed="${!row.dailySchedule.enabled}">额度重置后</button>
        <button type="button" data-ecnu-mode="daily" aria-pressed="${row.dailySchedule.enabled}">每天定时</button>
        ${row.dailySchedule.enabled ? `<label class="qc-control-field"><input type="time" aria-label="每日预热时间" data-ecnu-time value="${esc(row.dailySchedule.times[0])}" required> 北京时间</label>` : ''}
      </div>` : ''}
      <div class="qc-source-warmup-foot">
        <label class="qc-control-field"><span>暖机模型</span><select data-source-warmup-model="${esc(row.sourceId)}" ${quotaUi.sourceWarmupBusy ? 'disabled' : ''}>${options}</select></label>
        <small>${esc(last)}${row.error ? ' · ' + esc(row.error) : ''}</small>
      </div>
    </div>`;
  }).join('');
  const agyRow = sources.find((row) => row.sourceId === 'agy');
  if (agyRow) renderAgyWarmupTimeRows(host, dirtyTimes?.length ? dirtyTimes : agyWarmupPlan(agyRow).times || WARMUP_DEFAULTS);
}

function sourceRow(sourceId) {
  return (quotaUi.sourceWarmup?.sources || []).find((row) => row.sourceId === sourceId) || null;
}

async function refreshSourceWarmup(host, force = false) {
  if (document.hidden || quotaUi.sourceWarmupBusy || (!force && Date.now() - quotaUi.sourceWarmupLastFetch < 12000)) return;
  quotaUi.sourceWarmupLastFetch = Date.now();
  const rev = quotaUi.sourceWarmupRev;
  try {
    const value = await api('usage/warmup-sources');
    if (rev === quotaUi.sourceWarmupRev && !quotaUi.sourceWarmupBusy) {
      quotaUi.sourceWarmup = value;
      quotaUi.sourceWarmupError = '';
    }
  } catch (error) {
    if (rev === quotaUi.sourceWarmupRev && !quotaUi.sourceWarmupBusy) quotaUi.sourceWarmupError = error.message;
  }
  renderSourceWarmup(host);
}

async function saveSourceWarmup(host, sourceId, patch) {
  quotaUi.sourceWarmupRev++;
  quotaUi.sourceWarmupBusy = true;
  quotaUi.sourceWarmupError = '';
  renderSourceWarmup(host);
  try {
    const value = await api('usage/warmup-sources', {sourceId, ...patch});
    quotaUi.sourceWarmup = value;
    if (patch.fiveHourSchedule) quotaUi.sourceWarmupPlanDirty = false;
  } catch (error) {
    quotaUi.sourceWarmupError = error.message;
  } finally {
    quotaUi.sourceWarmupBusy = false;
    renderSourceWarmup(host);
  }
}

async function refreshWarmup(host, force = false) {
  if (document.hidden || quotaUi.warmupBusy || (!force && Date.now() - quotaUi.warmupLastFetch < 12000)) return;
  quotaUi.warmupLastFetch = Date.now();
  const rev = quotaUi.warmupRev;
  try {
    const val = await api('usage/warmup');
    if (rev === quotaUi.warmupRev && !quotaUi.warmupBusy) {
      quotaUi.warmup = val;
      quotaUi.warmupError = '';
    }
  } catch (err) {
    if (rev === quotaUi.warmupRev && !quotaUi.warmupBusy) quotaUi.warmupError = err.message;
  }
  renderWarmupCard(host);
  // 仅在展开或正在发送暖机时才安排下一次轻轮询，避免空转请求。
  clearTimeout(quotaUi.warmupTimer);
  if (host.isConnected && !host.hidden && (quotaUi.warmupExpanded || quotaUi.warmup?.status === 'sending')) {
    quotaUi.warmupTimer = setTimeout(() => void refreshWarmup(host, true), 15000);
  }
}

async function saveWarmup(host, patch) {
  quotaUi.warmupRev++;
  quotaUi.warmupBusy = true;
  quotaUi.warmupError = '';
  renderWarmupCard(host);
  try {
    quotaUi.warmup = await api('usage/warmup', {
      enabled: quotaUi.warmup.enabled,
      windows: quotaUi.warmup.windows,
      ...patch,
    });
    if (patch.fiveHourSchedule) quotaUi.warmupPlanDirty = false;
  } catch (err) {
    quotaUi.warmupError = err.message;
  } finally {
    quotaUi.warmupBusy = false;
    renderWarmupCard(host);
  }
}

// ---- 趋势区渲染与加载 ----

function renderTrendSection(container) {
  const mode = currentHostTarget().mode;
  const points = quotaUi.historyData?.points || [];
  const models = [...new Set(points.flatMap((p) => (p.windows || []).map((w) => formatSeriesOptionName(w))))];
  const supported = ['codex', 'agy', 'claude', 'zcode', 'ecnu', 'opencode'].includes(quotaUi.platform);
  const codexNative = quotaUi.platform === 'codex' && mode === 'statistics';

  // 查不到额度窗口的服务通常不占标签位；当前正在看的服务保留在最后，
  // 否则从账号页点进去以后标签消失会让人以为页面坏了。
  const visible = TREND_PLATFORMS.filter(([id]) => !quotaUi.noQuotaSources.has(id) || id === quotaUi.platform);
  const ordered = quotaUi.noQuotaSources.has(quotaUi.platform)
    ? [...visible.filter(([id]) => id !== quotaUi.platform), ...visible.filter(([id]) => id === quotaUi.platform)]
    : visible;
  const serviceSelectOptions = ordered.map(([id, name]) =>
    `<button type="button" role="tab" data-platform-tab="${esc(id)}" aria-selected="${quotaUi.platform === id}" tabindex="${quotaUi.platform === id ? 0 : -1}">${esc(name)}</button>`
  ).join('');

  const accountOptions = quotaUi.historyAccounts.length
    ? `<label class="qc-control-field"><span>账号</span><select data-account><option value="">全部账号</option>${quotaUi.historyAccounts.map((a) => `<option value="${esc(a.id)}" ${String(a.id) === quotaUi.account ? 'selected' : ''}>${esc(a.label || a.email || a.name || a.id || '账号')}</option>`).join('')}</select></label>`
    : '';
  const picked = new Set(quotaUi.models || []);
  const modelOptions = models.length > 1
    ? `<details class="qc-series-picker" ${quotaUi.seriesMenuOpen ? 'open' : ''}><summary class="qc-pick-btn">${picked.size ? `已选 ${picked.size} 个系列` : `全部系列 (${models.length})`}</summary><div class="qc-series-menu" role="group" aria-label="选择要显示的系列">${models.map((m) => `<label><input type="checkbox" data-series-pick value="${esc(m)}" ${picked.has(m) ? 'checked' : ''}><span>${esc(m)}</span></label>`).join('')}<button type="button" class="qc-series-clear" data-series-clear>显示全部系列</button></div></details>`
    : '';
  const daysControl = `<div class="segments" role="group" aria-label="时间范围">${[1, 7, 30, 90].map((d) =>
    `<button type="button" data-days-choice="${d}" class="${quotaUi.days === d ? 'selected' : ''}">${d === 1 ? '近 24 小时' : `近 ${d} 天`}</button>`
  ).join('')}</div>`;

  const bodyHtml = codexNative
    ? ''
    : quotaUi.historyError
      ? `<p class="error" role="alert">${esc(quotaUi.historyError)}</p>`
      : !supported
        ? '<p class="muted">此服务暂不支持官方额度历史采集。</p>'
        : quotaUi.historyData
          ? `${renderPlatformSummaryCards(points)}${renderPlatformChart(points)}`
          : '<p class="muted">正在读取额度变化趋势…</p>';

  const claudeHint = quotaUi.platform === 'claude' && !codexNative
    ? '<p class="muted">Claude 历史按当前选中配置采样；切换外部配置前请先刷新。</p>'
    : '';

  const actions = mode === 'statistics'
    ? (container.parentElement?.querySelector('.analytics-panel-title .analytics-title-actions') || container.querySelector('.analytics-title-actions'))
    : null;

  container.classList.toggle('quota-non-codex', quotaUi.platform !== 'codex');
  container.classList.toggle('is-loading', !!quotaUi.loadingHistory && !!quotaUi.historyData);
  container.dataset.platform = quotaUi.platform;
  container.innerHTML = `
    <div class="qc-trend-head">
      <div class="qc-service-tabs" role="tablist" aria-label="切换查看趋势的服务">${serviceSelectOptions}</div>
      ${codexNative || !supported ? '' : `<div class="qc-trend-controls">${accountOptions}${modelOptions}${daysControl}<button type="button" class="qc-btn" data-qc-refresh-trend ${quotaUi.refreshingHistory || quotaUi.loadingHistory ? 'disabled' : ''}>${quotaUi.refreshingHistory ? '更新中…' : quotaUi.loadingHistory ? '加载中…' : '刷新趋势'}</button></div>`}
    </div>
    ${bodyHtml}
    ${claudeHint}
  `;

  if (actions) container.querySelector('.qc-trend-head')?.append(actions);
  if (!codexNative && quotaUi.historyData && !quotaUi.historyError) bindTrendChartEvents(container);

  const dialogEl = container.closest('.qc-history-dialog');
  if (dialogEl) {
    dialogEl.classList.toggle('quota-non-codex', quotaUi.platform !== 'codex');
  }
}

function normalizeUsageHistoryPoints(usageRes) {
  const rows = [];
  for (const pt of usageRes?.points || []) {
    if (!Number.isFinite(pt?.timestamp)) continue;
    const windows = [];
    if (pt.primary && pt.primary.used_percent != null) {
      windows.push({
        name: '5 小时',
        key: '5h',
        window: '300m',
        remainingPercent: Math.max(0, Math.min(100, 100 - Number(pt.primary.used_percent))),
        resetsAt: pt.primary.resetsAt || pt.primary.reset_at,
      });
    }
    if (pt.secondary && pt.secondary.used_percent != null) {
      windows.push({
        name: '7 天',
        key: '7d',
        window: '10080m',
        remainingPercent: Math.max(0, Math.min(100, 100 - Number(pt.secondary.used_percent))),
        resetsAt: pt.secondary.resetsAt || pt.secondary.reset_at,
      });
    }
    if (windows.length) {
      rows.push({
        at: new Date(pt.timestamp * 1000).toISOString(),
        accountId: pt.accountId || '',
        windows,
      });
    }
  }
  return rows;
}

async function loadPlatformTrend() {
  const ticket = ++quotaUi.historyRequest;
  const mode = currentHostTarget().mode;
  const platformChanged = quotaUi.historyPlatform && quotaUi.historyPlatform !== quotaUi.platform;
  if (platformChanged || !quotaUi.historyData) {
    quotaUi.historyData = null;
    quotaUi.historyOverviewRows = [];
    quotaUi.historyAccounts = [];
  }
  quotaUi.loadingHistory = true;
  quotaUi.historyError = '';
  const trendBox = document.querySelector('[data-qc-trend]');
  if (trendBox) renderTrendSection(trendBox);

  if (quotaUi.platform === 'codex' && mode === 'statistics') {
    quotaUi.loadingHistory = false;
    quotaUi.historyPlatform = quotaUi.platform;
    const nativeSel = document.querySelector('#usageAccount');
    if (nativeSel && quotaUi.account !== undefined) {
      const targetVal = quotaUi.account || '';
      if (nativeSel.value !== targetVal && [...nativeSel.options].some((o) => o.value === targetVal)) {
        nativeSel.value = targetVal;
        nativeSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    return;
  }
  if (!['codex', 'agy', 'claude', 'zcode', 'ecnu', 'opencode'].includes(quotaUi.platform)) return;

  try {
    const reqs = [
      api('quotas/history?' + new URLSearchParams({ source: quotaUi.platform, days: String(quotaUi.days) })),
      fetchQuotas({ source: quotaUi.platform }).catch(() => null),
    ];
    if (quotaUi.platform === 'codex') {
      const uParams = new URLSearchParams({ days: String(quotaUi.days) });
      if (quotaUi.account) uParams.set('account', quotaUi.account);
      reqs.push(api('usage/history?' + uParams).catch(() => null));
    }
    const [unified, overview, codexUsage] = await Promise.all(reqs);
    if (ticket !== quotaUi.historyRequest) return;

    const overviewAccounts = overview?.sources?.[0]?.accounts || [];
    quotaUi.historyOverviewRows = overviewAccounts;
    // 该来源当前有没有可显示的额度窗口，用来决定趋势标签是否还值得占位。
    // 只有读到了响应才判断：读取失败不等于没有额度。
    if (overview) {
      const withWindows = overviewAccounts.some((row) => (row.windows || []).some((w) => Number.isFinite(Number(w?.remainingPercent))));
      if (withWindows) quotaUi.noQuotaSources.delete(quotaUi.platform);
      else quotaUi.noQuotaSources.add(quotaUi.platform);
    }

    if (quotaUi.platform === 'codex' && codexUsage) {
      quotaUi.codexPayload = codexUsage;
      const creditsEl = document.querySelector('[data-qc-credits]');
      if (creditsEl) renderCreditsCard(creditsEl);
    }

    let points = (unified?.points || []).map((pt) => ({
      at: pt.at,
      accountId: pt.accountId,
      windows: (pt.windows || []).map((w) => ({
        name: w.label,
        key: w.key,
        seriesKey: w.key || w.poolId || w.label,
        durationMins: w.durationMins ?? null,
        window: w.durationMins ? w.durationMins + 'm' : inferWindowPeriod(w),
        remainingPercent: w.remainingPercent,
        resetsAt: w.resetsAt,
      })),
    }));

    if (!points.length && quotaUi.platform === 'codex' && codexUsage) {
      points = normalizeUsageHistoryPoints(codexUsage);
    }

    quotaUi.historyPlatform = quotaUi.platform;
    if (points.length) {
      const byId = new Map(overviewAccounts.map((a) => [String(a.id), a]));
      const ids = [...new Set([...overviewAccounts.map((a) => String(a.id)), ...points.map((p) => p.accountId).filter(Boolean).map(String)])];
      quotaUi.historyAccounts = ids.map((id) => byId.get(id) || { id, label: id });
      quotaUi.historyData = { points };
    } else if (quotaUi.platform === 'agy') {
      const [a, h] = await Promise.all([api('agy/accounts'), api('agy/history?days=' + quotaUi.days)]);
      if (ticket !== quotaUi.historyRequest) return;
      quotaUi.historyAccounts = a.items || [];
      quotaUi.historyData = h;
    } else if (quotaUi.platform === 'claude') {
      const c = await api('claude-accounts');
      if (ticket !== quotaUi.historyRequest) return;
      quotaUi.historyAccounts = [...(c.items || [])];
      const pts = (c.history || []).filter((p) => Date.parse(p.at) >= Date.now() - quotaUi.days * 86400000);
      quotaUi.historyData = { points: pts };
      const id = pts[0]?.accountId;
      if (id && !quotaUi.historyAccounts.some((a) => a.id === id)) {
        quotaUi.historyAccounts.push({ id, name: c.selected?.name || '当前账号' });
      }
    } else {
      quotaUi.historyAccounts = overviewAccounts;
      quotaUi.historyData = { points: [] };
    }
  } catch (e) {
    if (ticket !== quotaUi.historyRequest) return;
    quotaUi.historyError = e.message;
  }

  if (ticket === quotaUi.historyRequest) {
    quotaUi.loadingHistory = false;
  }
  const latestBox = document.querySelector('[data-qc-trend]');
  if (latestBox) renderTrendSection(latestBox);
}

function selectQuotaTarget(source, account = '', win = '') {
  if (!source) return;
  quotaUi.platform = source;
  quotaUi.account = account;
  quotaUi.models = win ? [win] : [];
  quotaUi.seriesMenuOpen = false;
  const trendBox = document.querySelector('[data-qc-trend]');
  if (trendBox) renderTrendSection(trendBox);
  const creditsBox = document.querySelector('[data-qc-credits]');
  if (creditsBox) renderCreditsCard(creditsBox);
  const warmupBox = document.querySelector('[data-qc-warmup]');
  if (warmupBox) {
    renderWarmupCard(warmupBox);
    if (source === 'codex' && !quotaUi.warmup) void refreshWarmup(warmupBox, false);
  }
  void loadPlatformTrend();
}

function openQuotaHistoryDialog({ source = '', account = '', window: win = '' } = {}) {
  installDialogDismissGuard();
  if (source) {
    quotaUi.platform = source;
    quotaUi.account = account || '';
    quotaUi.models = win ? [win] : [];
    quotaUi.seriesMenuOpen = false;
  }

  if (!historyDialog || !historyDialog.isConnected) {
    historyDialog = document.createElement('dialog');
    historyDialog.className = 'qc-history-dialog';
    historyDialog.setAttribute('closedby', 'any');
    historyDialog.setAttribute('aria-labelledby', 'qcHistoryDialogTitle');
    historyDialog.innerHTML = `
      <div class="qc-dialog-shell">
        <header class="qc-dialog-head">
          <div>
            <h2 id="qcHistoryDialogTitle">额度记录与趋势</h2>
            <p class="qc-sub">切换服务与时间范围查看历史采样趋势、Codex Credits 与自动预热。</p>
          </div>
          <button type="button" class="qc-dialog-close" data-qc-dialog-close aria-label="关闭额度记录弹窗" autofocus>×</button>
        </header>
        <div class="qc-dialog-body">
          <section class="panel quota-platform-history qc-trend" data-qc-trend="1"></section>
          <section class="panel credit-history" data-qc-credits="1"></section>
          <section class="panel quota-warmup-panel" data-qc-warmup="1"></section>
        </div>
      </div>
    `;
    historyDialog.addEventListener('click', (event) => {
      if (event.target.closest('[data-qc-dialog-close]')) {
        historyDialog.returnValue = 'close';
        historyDialog.close();
      }
    });
    historyDialog.addEventListener('close', () => {
      historyDialog.returnValue = '';
      clearTimeout(quotaUi.warmupTimer);
    });

    const trendEl = historyDialog.querySelector('[data-qc-trend]');
    bindTrendSectionEvents(trendEl);
    document.body.append(historyDialog);
  }

  if (!historyDialog.open) {
    historyDialog.showModal();
  }

  const trendEl = historyDialog.querySelector('[data-qc-trend]');
  const creditsEl = historyDialog.querySelector('[data-qc-credits]');
  const warmupEl = historyDialog.querySelector('[data-qc-warmup]');
  renderTrendSection(trendEl);
  renderCreditsCard(creditsEl);
  renderWarmupCard(warmupEl);
  if (quotaUi.platform === 'codex') void refreshWarmup(warmupEl, false);
  void loadPlatformTrend();
  void loadSourceAvailability();
}

// 一次并行读回各服务当前额度，用来决定趋势标签哪些值得占位。
// 单个来源失败只说明读不到，不能当成「没有额度」。
async function loadSourceAvailability() {
  if (quotaUi.availabilityLoaded) return;
  quotaUi.availabilityLoaded = true;
  const results = await Promise.all(TREND_PLATFORMS.map(async ([id]) => {
    try {
      const value = await fetchQuotas({ source: id });
      return [id, value?.sources?.[0]?.accounts || null];
    } catch {
      return [id, null];
    }
  }));
  let changed = false;
  for (const [id, accounts] of results) {
    if (!accounts) continue;
    const withWindows = accounts.some((row) => (row.windows || []).some((w) => Number.isFinite(Number(w?.remainingPercent))));
    const known = quotaUi.noQuotaSources.has(id);
    if (withWindows && known) { quotaUi.noQuotaSources.delete(id); changed = true; }
    else if (!withWindows && !known) { quotaUi.noQuotaSources.add(id); changed = true; }
  }
  if (!changed) return;
  const trendBox = document.querySelector('[data-qc-trend]');
  if (trendBox) renderTrendSection(trendBox);
}

function mountQuotaCenter() {
  const { route } = currentHashParts();
  if (route === 'statistics') {
    const params = consumeRouteQuery(route);
    const paramSource = params.get('source');
    const paramAccount = params.get('account');
    if (paramSource) {
      quotaUi.platform = paramSource;
      quotaUi.account = paramAccount || '';
      quotaUi.models = [];
    }
  }

  const target = currentHostTarget();
  if (target.mode !== 'statistics' || !target.root) {
    if (target.mode !== 'dialog') clearTimeout(quotaUi.warmupTimer);
    return;
  }

  // statistics -> quota tab
  const panel = target.root;
  let trendEl = panel.querySelector('[data-qc-trend]');
  if (!trendEl) {
    trendEl = document.createElement('section');
    trendEl.className = 'panel quota-platform-history';
    trendEl.dataset.qcTrend = '1';
    panel.querySelector('.analytics-panel-title')?.before(trendEl) || panel.prepend(trendEl);
    bindTrendSectionEvents(trendEl);
    renderTrendSection(trendEl);
    void loadPlatformTrend();
    void loadSourceAvailability();
  }
  let creditsEl = panel.querySelector('[data-qc-credits]');
  if (!creditsEl) {
    creditsEl = document.createElement('section');
    creditsEl.className = 'panel credit-history';
    creditsEl.dataset.qcCredits = '1';
    trendEl.after(creditsEl);
    renderCreditsCard(creditsEl);
  }
}

function bindTrendSectionEvents(trendEl) {
  trendEl.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-platform-tab]');
    if (tab) {
      selectQuotaTarget(tab.dataset.platformTab, '', '', false);
      trendEl.querySelector(`[data-platform-tab="${tab.dataset.platformTab}"]`)?.focus();
      return;
    }
    const dayBtn = event.target.closest('[data-days-choice]');
    if (dayBtn) {
      quotaUi.days = Number(dayBtn.dataset.daysChoice) || 7;
      void loadPlatformTrend();
      return;
    }
    if (event.target.closest('[data-series-clear]')) {
      quotaUi.models = [];
      renderTrendSection(trendEl);
      return;
    }
    if (event.target.closest('[data-qc-refresh-trend]')) {
      if (quotaUi.refreshingHistory) return;
      quotaUi.refreshingHistory = true;
      renderTrendSection(trendEl);
      api('quota-overview/refresh', { source: quotaUi.platform })
        .then(() => new Promise((r) => setTimeout(r, 700)))
        .catch((e) => { quotaUi.historyError = e.message; })
        .finally(() => {
          quotaUi.refreshingHistory = false;
          invalidateQuotasCache();
          void loadPlatformTrend();
        });
    }
  });
  trendEl.addEventListener('keydown', (event) => {
    const tab = event.target.closest('[data-platform-tab]');
    if (!tab) return;
    const tabs = [...trendEl.querySelectorAll('[data-platform-tab]')];
    const idx = tabs.indexOf(tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const t = tabs[next];
    if (t) {
      selectQuotaTarget(t.dataset.platformTab, '', '');
      trendEl.querySelector(`[data-platform-tab="${t.dataset.platformTab}"]`)?.focus();
    }
  });
  trendEl.addEventListener('change', (event) => {
    const target = event.target;
    if (target.matches('[data-account]')) {
      quotaUi.account = target.value;
      if (quotaUi.platform === 'codex' && currentHostTarget().mode === 'dialog') void loadPlatformTrend();
      else renderTrendSection(trendEl);
    } else if (target.matches('[data-series-pick]')) {
      const all = [...trendEl.querySelectorAll('[data-series-pick]')];
      const next = all.filter((box) => box.checked).map((box) => box.value);
      // 全选等价于不过滤，省得把每个系列都写进状态。
      quotaUi.models = next.length === all.length ? [] : next;
      quotaUi.seriesMenuOpen = true;
      renderTrendSection(trendEl);
      trendEl.querySelector('.qc-series-picker')?.setAttribute('open', '');
    }
  });
  trendEl.addEventListener('toggle', (event) => {
    if (event.target.matches?.('.qc-series-picker')) quotaUi.seriesMenuOpen = event.target.open;
  }, true);
}

document.addEventListener('console:quota-history', (event) => {
  quotaUi.codexPayload = event.detail;
  const host = document.querySelector('[data-qc-credits]');
  if (host) renderCreditsCard(host);
});

window.addEventListener('console:open-quota-history', (event) => {
  const d = event.detail || {};
  openQuotaHistoryDialog({ source: d.source || 'codex', account: d.account || '', window: d.window || '' });
});

document.addEventListener('click', (event) => {
  const agyBtn = event.target.closest?.('[data-agy-action="history"]');
  if (agyBtn) {
    event.preventDefault();
    event.stopImmediatePropagation();
    openQuotaHistoryDialog({ source: 'agy', account: agyBtn.dataset.id || '' });
  }
}, true);

// ---- 3. #harnesses 版本更新卡片 ----

(() => {
  const updatable = new Set(['codex', 'claude', 'grok', 'deepseek', 'opencode', 'pi', 'commandcode', 'antigravity', 'hermes']);
  let panel = null, appResult = null, jobs = {}, jobsAvailable = false, checking = false, checkStarted = false, poll = null;
  const starting = new Set(), refreshedJobs = new Set();
  let procInfo = {};
  const statusText = (value) => value?.state === 'available' ? `发现新版 · ${value.latestVersion}` : value?.state === 'current' ? `已是最新版本 · ${value.latestVersion}` : value?.error || '尚未检查';

  function draw() {
    const next = document.querySelector('[data-harness-health]');
    if (next !== panel) {
      panel = next;
      checkStarted = false;
      appResult = null;
    }
    if (!panel) return;
    const grid = panel.querySelector('.harness-health-grid');
    if (!grid) return;
    let own = grid.querySelector('[data-health-card="app-release"]');
    if (appResult && !own) {
      own = document.createElement('article');
      own.className = 'harness-health-card';
      own.dataset.healthCard = 'app-release';
      grid.append(own);
    }
    if (!appResult && own) {
      own.remove();
      own = null;
    }
    const ownHtml = `<div class="harness-health-card-head"><h3>电脑安装包</h3></div><dl><dt>本机版本</dt><dd>${esc(appResult?.installedVersion || '未读取')}</dd><dt>新版检查</dt><dd class="${appResult?.state === 'available' ? 'harness-update-available' : ''}">${esc(checking ? '检查中…' : statusText(appResult))}</dd></dl><div class="harness-health-source"><span>GitHub · 公开发行版</span>${appResult?.state === 'available' ? `<a class="harness-update-button" href="${esc(appResult.url)}" target="_blank" rel="noopener noreferrer">获取更新</a>` : ''}</div>`;
    if (own && own._updateMarkup !== ownHtml) {
      own._updateMarkup = ownHtml;
      own.innerHTML = ownHtml;
    }
    for (const card of grid.querySelectorAll('[data-health-card]')) {
      const id = card.dataset.healthCard;
      if (id === 'app-release') continue;
      renderProc(card, id);
      const available = !!card.querySelector('.harness-update-available');
      const job = jobs[id];
      const sourceCard = card.querySelector('.harness-health-source');
      const source = sourceCard?.querySelector('a');
      let action = card.querySelector('.harness-update-action');
      // npm 卡不等新版检测：更新接口可用就直接给更新按钮；接口不可用或
      // 非 npm 卡只在发现新版时给外部链接。后端再按固定包名与安装路径验来源。
      const direct = updatable.has(id) && !!sourceCard && (jobsAvailable || !!job);
      const sourceUrl = source?.href || '';
      const showExternal = !direct && available && /^https:\/\//i.test(sourceUrl);
      if (!direct && !job && !showExternal) {
        action?.remove();
        continue;
      }
      if (!action) {
        action = document.createElement('div');
        action.className = 'harness-update-action';
        card.append(action);
      }
      const running = job?.state === 'running' || starting.has(id);
      const html = direct || job
        ? `<button type="button" data-harness-update="${esc(id)}" ${running ? 'disabled' : ''}>${running ? '正在更新…' : '更新到最新版'}</button><span role="status">${running ? '' : esc(job?.message || '')}</span>`
        : `<a class="harness-update-button" href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">获取更新</a>`;
      if (action._updateMarkup !== html) {
        action._updateMarkup = html;
        action.innerHTML = html;
      }
    }
    if (!checkStarted) {
      checkStarted = true;
      void checkApp(false);
      void loadJobs();
      void loadProcInfo();
    }
  }

  // 只显示 PID 与后台服务标记，不暴露进程命令参数。
  function renderProc(card, id) {
    const proc = procInfo[id] || (id === 'desktop' ? procInfo['codex-desktop'] : null);
    let el = card.querySelector('.harness-health-proc');
    const bg = proc?.backgroundPids || [], all = proc?.pids || [];
    const text = bg.length ? `后台服务 PID ${bg.slice(0, 3).join('、')}` : all.length ? `PID ${all.slice(0, 3).join('、')}` : '';
    if (!text) { el?.remove(); return; }
    if (!el) {
      el = document.createElement('div');
      el.className = 'harness-health-proc';
      el.style.cssText = 'font-size:13px;color:var(--muted);margin-top:8px';
      card.append(el);
    }
    if (el.textContent !== text) el.textContent = text;
  }
  async function loadProcInfo() {
    try {
      const h = await api('harnesses/health');
      const next = {};
      for (const row of h?.agents || []) next[row.agent] = row.process;
      if (h?.desktop?.process) next['codex-desktop'] = h.desktop.process;
      procInfo = next;
      draw();
    } catch {}
  }
  async function checkApp(refresh) {
    if (checking) return;
    checking = true;
    draw();
    try { appResult = await api('app/update' + (refresh ? '?refresh=1' : '')); }
    catch { appResult = null; }
    finally { checking = false; draw(); }
  }
  async function loadJobs() {
    try {
      const fresh = await api('harnesses/update-jobs');
      const finished = [];
      // 合并而非替换：后端未记录的本地校验错误（如非 npm 全局安装）不能被轮询抹掉。
      for (const [id, job] of Object.entries(fresh || {})) {
        if (jobs[id]?.state === 'running' && job.state === 'done') finished.push(`${id}:${job.finishedAt || job.startedAt || ''}`);
        jobs[id] = job;
      }
      jobsAvailable = true;
      draw();
      const newlyFinished = finished.filter((key) => !refreshedJobs.has(key));
      if (newlyFinished.length) {
        newlyFinished.forEach((key) => refreshedJobs.add(key));
        document.querySelector('[data-health-refresh]')?.click();
        void loadProcInfo();
      }
      if (Object.values(jobs).some((j) => j.state === 'running')) {
        clearTimeout(poll);
        poll = setTimeout(loadJobs, 2500);
      }
    } catch {
      jobsAvailable = false;
      draw();
    }
  }
  document.addEventListener('click', (event) => {
    if (event.target.closest?.('[data-health-updates]')) void checkApp(true);
    const btn = event.target.closest?.('[data-harness-update]');
    if (!btn || btn.disabled) return;
    const agent = btn.dataset.harnessUpdate;
    if (!updatable.has(agent) || starting.has(agent) || jobs[agent]?.state === 'running') return;
    starting.add(agent);
    jobs[agent] = { state: 'running', message: '正在更新', startedAt: new Date().toISOString() };
    draw();
    void api('harnesses/update', { agent }, undefined, 60000)
      .then((job) => { if (job) jobs[agent] = job; void loadJobs(); })
      .catch((error) => { jobs[agent] = { state: 'error', message: error.message || '更新失败' }; })
      .finally(() => { starting.delete(agent); draw(); });
  });
  subscribeRouteMount(() => {
    if (currentHashParts().route === 'harnesses') draw();
  });
})();

// ---- 4. 分段栏水平滚动 hint ----

function updateScrollHints() {
  for (const el of document.querySelectorAll('.segments, .acct-tabs, .qc-service-tabs')) {
    el.classList.toggle('scroll-hint-x', el.scrollWidth > el.clientWidth + 6);
  }
}
document.addEventListener('scroll', updateScrollHints, { passive: true, capture: true });
window.addEventListener('resize', updateScrollHints);

// ---- 5. #overview 首页补充：状态条 / 网关与服务健康 / 额度瓷砖 / 最近请求 ----

(() => {
  const HOME_ROUTES = new Set(['', 'overview', 'home']);
  const HOME_QUOTA_LIMIT = 6;
  let strip = null, lower = null, stamp = '', loading = false, tried = 0, snapshot = {};

  const isHome = () => HOME_ROUTES.has(currentHashParts().route);
  const shortModel = (id) => String(id || '').split('::').pop().replace(/^local_/, '') || '—';
  const hostOf = (origin) => String(origin || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const clock = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  const cell = (href, label, strong, small) => `<a class="hs-cell" href="${href}"><span>${esc(label)}</span><strong>${esc(strong)}</strong><small>${esc(small)}</small></a>`;

  function statusHtml(state, sessions) {
    const cells = [];
    const pending = '读取中…';
    const gw = state?.gateway || {};
    cells.push(cell('#diagnostics', '网关', state ? (gw.running ? '运行中' : '未启动') : '—', state ? (hostOf(gw.origin) || '—') : pending));
    const cfg = state?.config || {};
    cells.push(cell('#modelAccounts', '默认模型', state ? (String(cfg.model || '').replace(/^[^:]{1,80}::/, '') || '未配置') : '—', state ? (cfg.provider || '—') : pending));
    if (sessions) {
      const threads = sessions.threads || [];
      const running = threads.filter((t) => t.status === 'inProgress' || t.activity === 'inProgress').length;
      cells.push(cell('#sessions', '会话', running + ' 进行中', '共 ' + (threads.length).toLocaleString('zh-CN') + ' 个'));
    } else {
      cells.push(cell('#sessions', '会话', '—', ''));
    }
    const metrics = state?.metrics || {};
    cells.push(state ? cell('#requests', '请求', Number(metrics.requests || 0).toLocaleString('zh-CN') + ' 次', (metrics.errors ? Number(metrics.errors).toLocaleString('zh-CN') + ' 失败 · ' : '') + '进行中 ' + Number(metrics.activeRequests || 0)) : cell('#requests', '请求', '—', pending));
    const liveUsage = state?.accounts?.liveUsage || null;
    const item = (state?.accounts?.items || []).find((r) => r.active) || state?.accounts?.items?.[0];
    if (liveUsage) {
      const weekly = liveUsage.secondary ? Number(liveUsage.secondary.used_percent || 0) : null;
      const plan = liveUsage.plan || item?.plan || '';
      const note = weekly === null ? '本周无记录' : weekly >= 99 ? '本周已用满' : '本周已用 ' + Math.round(weekly) + '%';
      cells.push(cell('#usage?source=codex', 'Codex 额度', Math.round(liveUsage.credits?.balance || 0).toLocaleString('zh-CN'), (plan ? plan + ' · ' : '') + note));
    } else {
      cells.push(cell('#accounts', 'Codex 账号', item ? String(item.plan || '已登录') : (state ? '未登录' : '—'), state ? '点击管理账号' : pending));
    }
    cells.push(state ? cell('#diagnostics', '本机', 'v' + (state.version || '—'), (state.memoryMB ? state.memoryMB + ' MB · ' : '') + '端口 ' + (state.port || '—')) : cell('#diagnostics', '本机', '—', pending));
    return cells.join('');
  }

  function accountName(account) {
    const raw = String(account?.label || account?.id || '');
    const tail = raw.includes(' · ') ? raw.split(' · ').pop() : raw;
    const name = tail.includes('@') ? tail.split('@')[0] : tail;
    return name.length > 16 ? name.slice(0, 15) + '…' : name;
  }

  function barRow(w) {
    const pct = Math.max(0, Math.min(100, Number(w?.remainingPercent ?? 0)));
    const raw = w?.resetsAt ? formatShortTime(w.resetsAt) : '';
    return `<div class="hq-row"><span>${esc(windowLabel(w?.name, w?.durationMins))}</span><i><b data-hq-w="${pct.toFixed(1)}"></b></i><em>${Math.round(pct)}%</em>${raw ? `<small class="hq-reset" title="额度重置时间">${esc(raw)} 重置</small>` : ''}</div>`;
  }

  function estimateLine(windows) {
    const est = windows.find((row) => row?.estimate)?.estimate;
    if (!est) return '';
    const observed = est.basis === 'observed-mix' || est.credits !== undefined;
    const remaining = est.remainingTokens == null ? Number.NaN : Number(est.remainingTokens);
    const tokens = Number(est.tokens);
    const parts = [];
    if (est.state !== 'estimated') {
      if (remaining === 0) return '<small class="hq-estimate">剩 0 Token</small>';
      return '';
    }
    if (observed) {
      if (Number.isFinite(remaining) && remaining >= 0) parts.push('约剩 ' + formatCompactNumber(remaining) + ' Token');
      else if (tokens > 0) parts.push('约可用 ' + formatCompactNumber(tokens) + ' Token');
    } else {
      if (tokens > 0) parts.push('本机折算 ' + formatCompactNumber(tokens) + ' Token');
      if (Number.isFinite(remaining) && remaining >= 0) parts.push('剩 ' + formatCompactNumber(remaining) + ' Token');
      if (typeof est.usd === 'number') parts.push((est.partial ? '部分金额 ' : '') + '$' + est.usd.toFixed(2));
    }
    return parts.length ? `<small class="hq-estimate">${esc(parts.join(' · '))}</small>` : '';
  }

  function quotaTile(source) {
    const accounts = source.accounts || [];
    const acc = accounts.find((r) => r.active) || accounts[0];
    if (!acc) return '';
    const windows = (Array.isArray(acc.windows) ? acc.windows : acc.windows ? [acc.windows] : [])
      .filter((w) => w?.remainingPercent != null && Number.isFinite(Number(w.remainingPercent)))
      .slice()
      .sort((a, b) => Number(a.remainingPercent) - Number(b.remainingPercent));
    // 当前账号没有可显示的额度窗口就整卡跳过；真实 0% 仍是有效窗口。
    if (!windows.length) return '';
    const name = accountName(acc);
    const body = windows.slice(0, 2).map(barRow).join('') + estimateLine(windows);
    const when = acc.updatedAt || source.checkedAt;
    const srcId = source.sourceId || source.source || '';
    return `<a class="hq-tile" href="#accounts?surface=${encodeURIComponent(srcId)}"><div class="hq-head"><strong>${esc(source.label || srcId)}</strong><span>${esc(name || '—')}</span></div>${body}<small>${when ? esc(formatRelativeTime(when)) + ' · 查看额度' : '查看额度'}</small></a>`;
  }

  function quotaTiles(overview) {
    return (overview?.sources || [])
      .filter((s) => s.supported && (s.accounts || []).length)
      .map(quotaTile)
      .filter(Boolean);
  }

  function quotaHtml(overview) {
    if (!overview) {
      return Array.from({ length: HOME_QUOTA_LIMIT }, () => '<div class="hq-tile hq-skeleton"><div class="hq-head"><strong>读取中</strong><span>—</span></div><div class="hq-row"><span>—</span><i><b></b></i><em>—</em></div><div class="hq-row"><span>—</span><i><b></b></i><em>—</em></div><small>—</small></div>').join('');
    }
    // 先剔除没有可显示窗口的来源，再截断，避免空来源占用卡片名额。
    const tiles = quotaTiles(overview).slice(0, HOME_QUOTA_LIMIT);
    return tiles.length ? tiles.join('') : '<p class="hx-empty">暂无额度数据</p>';
  }

  function recentHtml(records) {
    if (!records) {
      return Array.from({ length: 10 }, () => '<div class="hr-row hr-skeleton"><span class="hr-time">—</span><span class="hr-proto">—</span><span class="hr-model">读取中…</span><span class="hr-meta">—</span></div>').join('');
    }
    const rows = (records.rows || []).slice(0, 10);
    if (!rows.length) return '<p class="hx-empty">暂无请求记录</p>';
    return rows.map((row) => {
      const tokens = row.totalTokens ? formatCompactNumber(row.totalTokens) : '—';
      const live = !row.status && !row.durationMs;
      const duration = live ? '进行中' : row.durationMs ? (row.durationMs / 1000).toFixed(1) + 's' : '—';
      const meta = (row.failed ? '失败 · ' : '') + tokens + ' tok · ' + duration;
      return `<a class="hr-row${row.failed ? ' is-fail' : ''}" href="#requests"><span class="hr-time">${esc(clock(row.time))}</span><span class="hr-proto">${esc(PROTOCOL[row.protocol] || '—')}</span><span class="hr-model">${esc(shortModel(row.model))}</span><span class="hr-meta">${esc(meta)}</span></a>`;
    }).join('');
  }

  function memoryLabel(bytes) {
    const v = Number(bytes || 0);
    if (!v) return '0 B';
    if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
    if (v >= 1024 ** 2) return Math.round(v / 1024 ** 2) + ' MB';
    if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
    return Math.round(v) + ' B';
  }

  function healthHtml(data) {
    if (!data.agents || !data.state) {
      return '<section class="home-block home-health" data-home-health><header><h3>网关与服务</h3><span>读取中…</span></header><div class="hg-gateway"><div><span>网关内存</span><strong>—</strong><small>读取中…</small></div><div><span>请求</span><strong>—</strong><small>读取中…</small></div><div><span>负载</span><strong>—</strong><small>读取中…</small></div></div><div class="hg-list hg-skeleton">' + '<div class="hg-row"><div class="hg-name"><strong>读取中</strong><small>—</small></div><div class="hg-meta"><b>—</b><small>—</small></div></div>'.repeat(3) + '</div></section>';
    }
    const agents = [...(data.agents.agents || []), ...(data.agents.desktop ? [data.agents.desktop] : [])];
    const metrics = data.state.metrics || {};
    const active = Number(metrics.activeRequests || 0);
    const errors = Number(metrics.errors || 0);
    const load = active >= 5 ? '高' : active >= 2 ? '中' : active > 0 ? '低' : '空闲';
    const isRunning = (r) => r.process?.state === 'running' || Number(r.process?.count || 0) > 0;
    const rows = agents.slice().sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)) || Number(b.process?.memoryBytes || 0) - Number(a.process?.memoryBytes || 0));
    const serviceState = (r) => isRunning(r) ? '运行中' : r.installed === false ? '未安装' : r.state === 'ready' ? '可用 · 未运行' : r.state === 'unavailable' ? '不可用' : '未运行';
    const rowHtml = (r) => `<div class="hg-row" data-state="${isRunning(r) ? 'running' : 'stopped'}"><div class="hg-name"><strong>${esc(r.name || r.agent)}</strong><small>${esc(serviceState(r))}${r.version ? ' · ' + esc(r.version) : ''}</small></div><div class="hg-meta"><b>${esc(memoryLabel(r.process?.memoryBytes))}</b><small>${esc([Number(r.process?.count || 0) + ' 进程', Number(r.activeCount || 0) + ' 任务', Number(r.modelCount || 0) + ' 模型'].join(' · '))}</small></div></div>`;
    const running = rows.filter(isRunning);
    const stopped = rows.filter((r) => !isRunning(r));
    const gateway = `<div class="hg-gateway"><div><span>网关内存</span><strong>${esc(memoryLabel((Number(data.state.memoryMB || 0)) * 1024 * 1024))}</strong><small>${data.state.version ? 'v' + esc(data.state.version) : '版本未读取'}</small></div><div><span>请求</span><strong>${Number(metrics.requests || 0).toLocaleString('zh-CN')} 次</strong><small>并发 ${active} · 失败 ${errors}</small></div><div><span>负载</span><strong>${load}</strong><small>心跳 —</small></div></div>`;
    return `<section class="home-block home-health" data-home-health><header><h3>网关与服务</h3><span>${running.length} 个运行 · 合计 ${esc(memoryLabel(rows.reduce((s, r) => s + Number(r.process?.memoryBytes || 0), 0)))}</span><a href="#harnesses">运行控制</a><a href="#diagnostics">诊断</a></header>${gateway}${running.length ? `<div class="hg-list">${running.map(rowHtml).join('')}</div>` : ''}${stopped.length ? `<details class="hg-more"><summary>其余 ${stopped.length} 个服务</summary><div class="hg-list">${stopped.map(rowHtml).join('')}</div></details>` : ''}</section>`;
  }

  function renderHome(data) {
    const usage = document.querySelector('.workbench-overview > .workbench-usage');
    if (!usage) return;
    if (!strip) { strip = document.createElement('section'); strip.className = 'home-status'; strip.dataset.homeStatus = ''; }
    if (!lower) { lower = document.createElement('section'); lower.className = 'home-lower'; lower.dataset.homeLower = ''; }
    if (strip.parentElement !== usage.parentElement || strip.nextElementSibling !== usage) usage.before(strip);
    if (lower.previousElementSibling !== usage) usage.after(lower);

    const nextStamp = JSON.stringify([data.state?.metrics?.requests, data.agents?.agents?.length, data.overview?.sources?.length, data.records?.updatedAt, data.sessions?.threads?.length]);
    if (nextStamp === stamp) return;
    stamp = nextStamp;

    strip.innerHTML = statusHtml(data.state, data.sessions);
    const sourcesCount = quotaTiles(data.overview).length;
    const quotaNote = sourcesCount ? sourcesCount + ' 个来源' : (data.overview ? '暂无可显示额度' : '读取中…');
    lower.innerHTML = `${healthHtml(data)}<section class="home-block" data-home-quota><header><h3>额度</h3><span>${quotaNote}</span><button type="button" data-home-reload>刷新</button><a href="#usage">全部</a></header><div class="hq-grid">${quotaHtml(data.overview)}</div></section><section class="home-block" data-home-recent><header><h3>最近请求</h3><span>${data.records?.updatedAt ? '更新于 ' + esc(clock(data.records.updatedAt)) : '读取中…'}</span><button type="button" data-home-reload>刷新</button><a href="#requests">全部</a></header><div class="hr-list">${recentHtml(data.records)}</div></section>`;

    const stripCell = document.querySelector('.workbench-connection-strip');
    if (stripCell) stripCell.dataset.homeDup = '';
    for (const bar of lower.querySelectorAll('[data-hq-w]')) {
      const pct = Math.max(0, Math.min(100, Number(bar.dataset.hqW) || 0));
      bar.style.transform = `scaleX(${(pct / 100).toFixed(4)})`;
    }
  }

  async function loadHome() {
    if (loading || !isHome()) return;
    loading = true;
    const data = {};
    snapshot = data;
    const grab = (fn, key) => fn().then((v) => { data[key] = v; tried += 1; renderHome(data); }).catch(() => {});
    try {
      await Promise.all([
        grab(() => api('state'), 'state'),
        grab(() => api('harnesses/health'), 'agents'),
        grab(() => fetchQuotas({}), 'overview'),
        grab(() => api('usage/requests'), 'records'),
        grab(() => api('sessions?source=interactive'), 'sessions'),
      ]);
    } finally {
      loading = false;
    }
  }

  document.addEventListener('click', (event) => {
    const btn = event.target.closest?.('[data-home-reload]');
    if (!btn) return;
    event.preventDefault();
    stamp = '';
    tried = 0;
    btn.textContent = '刷新中…';
    invalidateQuotasCache();
    loadHome().finally(() => { btn.textContent = '刷新'; });
  });

  subscribeRouteMount(() => {
    if (!isHome()) {
      document.querySelectorAll('[data-home-status], [data-home-lower]').forEach((n) => n.remove());
      stamp = '';
      return;
    }
    if (!document.querySelector('.workbench-overview > .workbench-usage')) return;
    renderHome(snapshot);
    if (!tried) void loadHome();
  });
})();

// ---- 6. #diagnostics 维护页：折叠重复日志与历史备份 ----

subscribeRouteMount(() => {
  if (currentHashParts().route !== 'diagnostics') return;
  for (const panel of document.querySelectorAll('main section.panel')) {
    const title = (panel.querySelector(':scope > .panel-head > h3')?.textContent || '').trim();
    if (title === '配置备份' && !panel.querySelector('[data-diag-more]')) {
      const rows = [...panel.children].filter((node) => node.classList.contains('extension-row'));
      const keep = 4;
      if (rows.length <= keep) continue;
      rows.slice(keep).forEach((node) => { node.hidden = true; });
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'diag-more';
      more.setAttribute('data-diag-more', '');
      const label = `展开其余 ${rows.length - keep} 个`;
      more.textContent = label;
      more.addEventListener('click', () => {
        const open = rows[keep].hidden;
        rows.slice(keep).forEach((node) => { node.hidden = !open; });
        more.textContent = open ? '收起' : label;
      });
      panel.append(more);
    } else if (title === '模型恢复记录' && !panel.querySelector('[data-diag-dup]')) {
      const rows = [...panel.children].filter((node) => node.classList.contains('event'));
      let previous = null, folded = 0;
      rows.forEach((node) => {
        const stampNode = node.querySelector('time');
        const text = (stampNode ? node.textContent.replace(stampNode.textContent, '') : node.textContent).replace(/\s+/g, ' ').trim();
        if (previous !== null && text === previous) { node.hidden = true; folded += 1; return; }
        previous = text;
      });
      if (folded) {
        const note = document.createElement('p');
        note.className = 'diag-note';
        note.setAttribute('data-diag-dup', '');
        note.textContent = `已折叠 ${folded} 条重复记录`;
        panel.append(note);
      }
    }
  }
});

// ---- 统一挂载入口 ----

subscribeRouteMount(() => {
  syncAccountGroupChrome();
  mountQuotaCenter();
  updateScrollHints();
});
