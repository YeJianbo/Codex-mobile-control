// @cmc/usage — 详细统计侧栏内容（Statistics）。
//
// 数据契约只用网关固定投影 /api/mobile-management/statistics/*
// （请求记录页的明细保留天数另读写同前缀 request-retention 的 {days}，
// 子代理会话保留天数读写同前缀 subagent-retention 的 {days}）
// （server/src/services/mobileStatistics.ts 的 tokens/requests/activity/
// speed/accounts/quota 六类）与安卓 NativeStatisticsDetails.kt /
// NativeRequestRecords.kt / LocalConsoleStatistics.kt + LocalConsoleTrend.kt、
// NativeUsage.kt 的实际字段与交互，不自造字段。面板默认今日；范围为服务端
// 实际支持的 today/yesterday/week/month/year/custom，活动视图固定今年，
// 配额用 days=1/7/30/90。来源为服务端 sourceIds（请求记录另含 router）。
//
// 交互：按页懒加载（仅当前页签发一次在途请求）、切换以序列号取消旧结果、
// 不后台轮询重接口（刷新替以手工重试；索引/额度动作完成后只重读当前页一次）、
// 加载中保留已有内容、错误重试与空态。样式限定 .cmc-statistics-panel、走宿主
// --dsw-alias-* 主题变量，容器查询适配约 330px 右栏至全屏，不弹窗不用 iframe。
import * as React from 'react';
import { UsageRefreshIcon, usageTitleStyles } from './UsagePanel';
import { ModelRanking } from './ModelRanking';
export { cacheHitRate, fmtCount, fmtInt, fmtPercent1, modelKey, providerDisplay, shortModelName, sourceLabel };

export type StatisticsApi = (method: string, path: string, body?: unknown) => Promise<any>;

const ROOT = '/api/mobile-management/statistics/';

type Row = Record<string, any>;
const obj = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const arr = (v: unknown): Row[] => (Array.isArray(v) ? v.map(obj) : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const str = (v: unknown): string => (typeof v === 'string' && v !== 'null' ? v : '');

// ---- 选项（与安卓 detailTabs/detailRanges/detailSources 一致）----
const TABS: Array<[string, string]> = [
  ['tokens', '用量'], ['rank', '模型排行'], ['requests', '调用明细'], ['analysis', '分析'], ['overview', '额度'],
];
const ANALYSIS: Array<[string, string]> = [
  ['speed', '速度'], ['activity', '活跃'], ['sessions', '会话'], ['tools', '工具'], ['skills', '技能'], ['changes', '改动'],
];
const RANGES: Array<[string, string]> = [
  ['today', '今天'], ['yesterday', '昨天'], ['week', '本周'], ['month', '本月'], ['year', '今年'], ['custom', '时间段'],
];
const REQUEST_RANGES: Array<[string, string]> = RANGES;
const SOURCES: Array<[string, string]> = [
  ['all', '全部来源'], ['codex', 'Codex'], ['agy', 'Antigravity'], ['claude', 'Claude Code'],
  ['zcode', 'ZCode'], ['grok', 'Grok'], ['hermes', 'Hermes'], ['deepseek', 'DeepSeek'],
  ['opencode', 'OpenCode'], ['pi', 'Pi'], ['research', '自动科研 Agent'],
];
const REQUEST_SOURCES: Array<[string, string]> = [
  ['all', '全部来源'], ['codex', 'Codex'], ['router', '网关请求'], ...SOURCES.slice(2),
];
const REQUEST_PURPOSES: Array<[string, string]> = [
  ['all', '全部请求'], ['normal', '日常'], ['compact', '压缩'], ['branch-summary', '分支摘要'], ['warmup', '预热'], ['test', '测试'],
];
const REQUEST_PROTOCOLS: Array<[string, string]> = [
  ['all', '全部协议'], ['response', 'Responses'], ['anthropic', 'Anthropic'], ['completion', 'Completions'], ['gemini', 'Gemini'],
];
const QUOTA_SOURCES: Array<[string, string]> = [
  ['codex', 'Codex'], ['agy', 'Antigravity'], ['claude', 'Claude Code'], ['zcode', 'ZCode'], ['ecnu', 'ECNU'], ['opencode', 'OpenCode'],
];
const QUOTA_DAYS: Array<[string, string]> = [['1', '近 24 小时'], ['7', '近 7 天'], ['30', '近 30 天'], ['90', '近 90 天']];
const sourceLabel = (id: string): string => SOURCES.find(([v]) => v === id)?.[1] || REQUEST_SOURCES.find(([v]) => v === id)?.[1] || id;

// ---- 格式化（移植安卓 nativeTokenCount/consoleMoney/detail* 规则）----
function fmtCount(v: unknown): string {
  const n = num(v);
  if (n == null) return '—';
  const value = Math.round(n);
  if (value >= 100_000_000) return trim1(value / 100_000_000) + '亿';
  if (value >= 10_000) return trim1(value / 10_000) + '万';
  return String(value);
}
function trim1(n: number): string {
  return n.toFixed(1).replace(/\.0$/, '');
}
function fmtInt(v: unknown): string {
  const n = num(v);
  return n == null ? '—' : Math.round(n).toLocaleString('en-US');
}
function fmtMoney(v: unknown): string {
  const n = num(v);
  if (n == null) return '—';
  if (n > 0 && n < 0.000001) return '<$0.000001';
  return '$' + n.toFixed(n > 0 && n < 0.01 ? 6 : 2);
}
function fmtPercent1(v: number | null): string {
  return v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(1)}%`;
}
function fmtRate(v: unknown): string {
  const n = num(v);
  return n == null ? '—' : `${n.toFixed(1)} Token/s`;
}
function fmtDurationMs(v: unknown): string {
  const n = num(v);
  return n == null ? '—' : `${(n / 1000).toFixed(2)} s`;
}
function fmtSeconds(v: unknown): string {
  const n = num(v);
  return n == null ? '—' : `${(n / 1000).toFixed(2)} 秒`;
}
/** 区服数值是秒、时序/技能时间是毫秒——由调用方选基数。 */
function fmtTimeMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (x: number): string => String(x).padStart(2, '0');
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${sameYear ? '' : `${d.getFullYear()}/`}${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtTimeFullMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (x: number): string => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const msOf = (v: unknown, seconds: boolean): number | null => {
  const n = num(v);
  return n == null ? null : n * (seconds ? 1000 : 1);
};
function fmtClock(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x: number): string => String(x).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function cacheHitRate(input: unknown, cached: unknown): string {
  const i = num(input);
  const c = num(cached);
  return i != null && c != null && i > 0 && c >= 0 && c <= i ? `${((c / i) * 100).toFixed(1)}%` : '—';
}
function shortModelName(raw: string): string {
  return raw.split(' · ').map((part) => part.split('::').pop()!.trim()).join(' · ');
}
function modelKey(raw: string): string {
  const key = shortModelName(raw).split(' · ').pop()!.split('/').pop()!.trim().toLowerCase();
  return /^gemini(?:[-\s]|$)/.test(key)
    ? key.replace(/\s*\((?:minimal|low|medium|high|xhigh|max|ultra|off|none|disabled)\)\s*$/, '').replace(/[-_\s](?:minimal|low|medium|high|xhigh|max|ultra|off|none|disabled)$/, '').replace(/\s+/g, '-')
    : key;
}
function providerDisplay(raw: string, source: string): string {
  const value = raw.trim();
  if (value.startsWith('local_')) return '本地网关';
  if (value.startsWith('account:')) return source || '账号';
  if (value) {
    switch (value.toLowerCase()) {
      case 'openai': return 'OpenAI';
      case 'anthropic': return 'Anthropic';
      case 'google': return 'Google';
      case 'deepseek': return 'DeepSeek';
      case 'xai': return 'xAI';
      default: return value;
    }
  }
  return '';
}
function providerLabel(row: Row): string {
  const named = str(row.providerName);
  if (named) return named;
  const provider = str(row.provider);
  if (provider) return providerDisplay(provider, '') || provider;
  switch (str(row.source)) {
    case 'codex': case 'router': return str(row.source) === 'router' ? '网关' : 'OpenAI';
    case 'agy': return 'Google';
    case 'claude': return 'Anthropic';
    case 'grok': return 'xAI';
    default: return sourceLabel(str(row.source)) === str(row.source) ? '' : sourceLabel(str(row.source));
  }
}
function tierLabel(v: string): string {
  return v === 'fast' || v === 'priority' ? 'Fast' : v === 'standard' || v === 'default' ? '标准' : v === 'ultrafast' ? 'Ultrafast' : v;
}
function effortLabel(v: string): string {
  return v; // 服务端已是可读强度文本；空值由调用方过滤。
}
function errorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return '电脑控制台暂不可用，请检查电脑连接';
  }
  return message ? message.slice(0, 300) : '统计暂时不可用，请重试';
}
function localInputValue(d: Date): string {
  const pad = (x: number): string => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function queryString(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}
function optLabel(options: Array<[string, string]>, value: string): string {
  return options.find(([v]) => v === value)?.[1] || (value === 'all' ? '全部' : value === 'missing' ? '无等级' : value === 'pending' ? '待回填' : value.replace(/^v:/, ''));
}
function serverOptions(rows: unknown): Array<[string, string]> {
  const base: Array<[string, string]> = [['all', '全部']];
  for (const row of arr(rows)) {
    const v = str(row.value);
    const l = str(row.label);
    if (v && l && !base.some(([x]) => x === v)) base.push([v, v === 'fast' ? 'Fast' : v === 'standard' ? '标准' : l]);
  }
  return base;
}

const css = [
  '.cmc-statistics-panel{container-type:inline-size;container-name:cmc-stats;min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.5}',
  '.cmc-statistics-panel button,.cmc-statistics-panel input,.cmc-statistics-panel select{font:inherit}',
  '.cmc-statistics-panel :focus-visible{outline:2px solid var(--dsw-alias-state-info-primary,#2563eb);outline-offset:2px}',
  '.cmc-statistics-panel .cmc-stat-seg{display:flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 10%,transparent);scrollbar-width:none}',
  '.cmc-statistics-panel .cmc-stat-seg::-webkit-scrollbar{display:none}',
  '.cmc-statistics-panel .cmc-stat-seg button{flex:1 0 auto;border:0;border-radius:7px;padding:5px 8px;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font-size:13px;white-space:nowrap;cursor:pointer}',
  '.cmc-statistics-panel .cmc-stat-seg button[aria-pressed="true"]{background:var(--dsw-alias-fill-l1,Canvas);color:var(--dsw-alias-state-info-primary,#2563eb);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12)}',
  '.cmc-statistics-panel .cmc-stat-card{padding:12px 14px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1,Canvas);min-width:0;box-sizing:border-box}',
  '.cmc-statistics-panel .cmc-stat-card-title{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;line-height:1.35;min-width:0}',
  '.cmc-statistics-panel .cmc-stat-muted{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
  '.cmc-statistics-panel .cmc-stat-error{color:var(--dsw-alias-state-error-primary,#d1242f);font-size:12px;overflow-wrap:anywhere}',
  '.cmc-statistics-panel .cmc-stat-ok{color:var(--dsw-alias-state-success-primary,#238636);font-size:12px;overflow-wrap:anywhere}',
  '.cmc-statistics-panel .cmc-stat-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(113px,100%),1fr));gap:10px 14px;margin-top:10px}',
  '.cmc-statistics-panel .cmc-stat-metric-label{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.cmc-statistics-panel .cmc-stat-metric-value{font-size:17px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
  '.cmc-statistics-panel .cmc-stat-hero-count{font-size:30px;font-weight:600;line-height:1.15;letter-spacing:-.5px;font-variant-numeric:tabular-nums}',
  '.cmc-statistics-panel .cmc-stat-rowline{display:flex;align-items:center;gap:8px;min-width:0}',
  '.cmc-statistics-panel .cmc-stat-hr{border:0;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));margin:10px 0}',
  '.cmc-statistics-panel .cmc-stat-btn{font-size:12px;padding:4px 10px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));background:transparent;color:inherit;line-height:18px;white-space:nowrap;flex:none}',
  '.cmc-statistics-panel .cmc-stat-icon-btn{width:28px;height:28px;padding:3px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));background:transparent;color:inherit;flex:none}',
  '.cmc-statistics-panel button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-fill-l2,rgba(128,128,128,.18)) 55%,var(--dsw-alias-fill-l1,transparent))}',
  '.cmc-statistics-panel button:disabled,.cmc-statistics-panel select:disabled,.cmc-statistics-panel input:disabled{opacity:.55;cursor:default}',
  '.cmc-statistics-panel .cmc-stat-field{display:flex;flex-direction:column;gap:4px;flex:1 1 120px;min-width:0;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}',
  '.cmc-statistics-panel .cmc-stat-field select,.cmc-statistics-panel .cmc-stat-field input{min-height:28px;padding:3px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));background:var(--dsw-alias-fill-l1,Canvas);color:inherit;min-width:0;width:100%;box-sizing:border-box;font-size:13px}',
  '.cmc-statistics-panel .cmc-stat-bar{height:3px;border-radius:999px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.3));overflow:hidden}',
  '.cmc-statistics-panel .cmc-stat-bar>i{display:block;height:100%;background:var(--dsw-alias-state-info-primary,#2563eb)}',
  '.cmc-statistics-panel .cmc-stat-tag{display:inline-flex;padding:1px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.4));border-radius:999px;font-size:11px;color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;flex:none}',
  '.cmc-statistics-panel .cmc-stat-heat{display:grid;grid-auto-flow:column;grid-template-rows:repeat(7,12px);gap:3px;width:max-content}',
  '.cmc-statistics-panel .cmc-stat-heat>i{width:11px;height:12px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 16%,transparent)}',
  '@container cmc-stats (max-width:480px){.cmc-statistics-panel .cmc-stat-hero-count{font-size:26px}.cmc-statistics-panel .cmc-stat-seg button{padding:5px 6px;font-size:12px}}',
  '.cmc-statistics-panel .cmc-stat-src{display:flex;align-items:center;gap:16px;margin-top:10px;min-width:0}',
  '.cmc-statistics-panel .cmc-stat-donut{position:relative;flex:none;width:148px;height:148px;border-radius:50%;corner-shape:round!important;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent)}',
  '.cmc-statistics-panel .cmc-stat-donut-hole{position:absolute;inset:22px;border-radius:50%;corner-shape:round!important;background:linear-gradient(var(--dsw-alias-fill-l1,Canvas),var(--dsw-alias-fill-l1,Canvas)),var(--dsw-alias-bg-base,Canvas);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:6px;box-sizing:border-box;overflow:hidden}',
  '.cmc-statistics-panel .cmc-stat-donut-num{font-size:22px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;max-width:100%}',
  '.cmc-statistics-panel .cmc-stat-donut-label{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit)}',
  '.cmc-statistics-panel .cmc-stat-src-legend{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:7px;margin:0;padding:0;list-style:none}',
  '.cmc-statistics-panel .cmc-stat-src-line{display:flex;align-items:center;gap:8px;min-width:0}',
  '.cmc-statistics-panel .cmc-stat-src-dot{width:9px;height:9px;border-radius:50%;corner-shape:round!important;flex:none}',
  '.cmc-statistics-panel .cmc-stat-src-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.cmc-statistics-panel .cmc-stat-src-qty{flex:none;font-variant-numeric:tabular-nums;font-weight:600}',
  '.cmc-statistics-panel .cmc-stat-src-pct{flex:none;width:52px;text-align:right;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums;font-size:12px}',
  '.cmc-statistics-panel .cmc-stat-src-sub{margin:1px 0 0 17px;color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;line-height:1.45;overflow-wrap:anywhere}',
  '.cmc-statistics-panel .cmc-stat-src-zero{margin-top:10px}',
  '.cmc-statistics-panel .cmc-stat-src-zero>summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px}',
  '.cmc-statistics-panel .cmc-stat-src-zero-list{display:flex;flex-direction:column;gap:4px;margin-top:6px}',
  '@container cmc-stats (max-width:480px){.cmc-statistics-panel .cmc-stat-src{flex-direction:column;align-items:stretch}.cmc-statistics-panel .cmc-stat-donut{margin:0 auto;width:132px;height:132px}.cmc-statistics-panel .cmc-stat-src-legend{width:100%}}',
  '.cmc-stat-tabs{display:flex;flex-wrap:wrap;gap:0 20px;flex:none;align-items:center;padding:0 16px;border-bottom:1px solid var(--dsw-alias-border-l1,#8884)}',
  '.cmc-stat-tabs>button{position:relative;padding:8px 2px 10px;border:0!important;border-radius:0!important;background:transparent!important;box-shadow:none!important;color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;font-size:13px;line-height:1.2;white-space:nowrap}',
  '.cmc-stat-tabs>button[aria-selected=true],.cmc-stat-tabs>button:hover{color:var(--dsw-alias-state-info-primary,#2563eb)}',
  '.cmc-stat-tabs>button[aria-selected=true]{font-weight:600}',
  '.cmc-stat-tabs>button[aria-selected=true]::after{content:"";position:absolute;inset:auto 0 -1px;height:2px;background:currentColor;border-radius:2px}',
  '.cmc-statistics-panel .cmc-stat-icon-btn{width:28px;height:28px;box-sizing:border-box;padding:4px;line-height:18px;flex:none}',
  '.cmc-statistics-panel [hidden]{display:none!important}',
  '.cmc-statistics-panel .cmc-stat-card{flex:none}',
  '@container cmc-stats (max-width: 606px){.cmc-stat-tabs{display:grid;grid-template-columns:repeat(5,auto);justify-content:space-between;gap:0 6px}.cmc-stat-tabs>button{padding:7px 1px;justify-self:start}.cmc-stat-updated{display:none}}',
  '@container cmc-stats (max-width:320px){.cmc-stat-tabs{gap:0 2px}.cmc-stat-tabs>button{font-size:12px}}',
  '@media (forced-colors:active){.cmc-statistics-panel .cmc-stat-card,.cmc-statistics-panel .cmc-stat-seg button[aria-pressed="true"]{border:1px solid CanvasText}.cmc-statistics-panel :focus-visible{outline-color:Highlight}.cmc-statistics-panel .cmc-stat-donut,.cmc-statistics-panel .cmc-stat-src-dot{forced-color-adjust:none}}',
].join('');

const PALETTE = ['var(--dsw-alias-state-info-primary,#2563eb)', '#7c5cd6', '#1593b0', '#c47b24', '#3a9a77', '#c65483', '#6b7f9e', '#947143', '#687dd5', '#9e718e'];

function Seg({ options, value, onChange, label }: { options: Array<[string, string]>; value: string; onChange: (v: string) => void; label: string }) {
  return (
    <div className="cmc-stat-seg" role="group" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v} type="button" aria-pressed={value === v ? 'true' : 'false'} onClick={() => { if (v !== value) onChange(v); }}>{l}</button>
      ))}
    </div>
  );
}

function Field({ label, value, options, onChange, disabled }: { label: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void; disabled?: boolean }) {
  const opts = options.some(([v]) => v === value) ? options : [...options, [value, optLabel(options, value)] as [string, string]];
  return (
    <label className="cmc-stat-field">
      {label}
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

function Card({ title, aside, children }: { title?: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="cmc-stat-card">
      {title || aside ? (
        <div className="cmc-stat-card-title" style={{ justifyContent: 'space-between' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</span>
          {aside ? <span style={{ flex: 'none', fontSize: 11, fontWeight: 400 }}>{aside}</span> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

function Metrics({ items }: { items: Array<[string, string]> }) {
  return (
    <div className="cmc-stat-metrics">
      {items.map(([label, value]) => (
        <div key={label} style={{ minWidth: 0 }}>
          <div className="cmc-stat-metric-label">{label}</div>
          <div className="cmc-stat-metric-value">{value}</div>
        </div>
      ))}
    </div>
  );
}

/** 多系列折线图（SVG）：点数过多时抽样，percent 时固定 0–100 纵轴。 */
function LineChart({ points, labels, percent }: { points: Array<{ label: string; values: Array<number | null> }>; labels: string[]; percent?: boolean }) {
  if (!points.length) return <div className="cmc-stat-muted" style={{ marginTop: 8 }}>当前范围暂无曲线记录</div>;
  const stride = points.length > 120 ? Math.ceil(points.length / 120) : 1;
  const shown = points.filter((_, i) => i % stride === 0 || i === points.length - 1);
  const max = percent ? 100 : Math.max(1, ...shown.flatMap((p) => p.values.filter((v): v is number => v != null)));
  const W = 320;
  const H = 150;
  const padL = 6;
  const padR = 6;
  const padT = 8;
  const padB = 16;
  const x = (i: number): number => (shown.length <= 1 ? W / 2 : padL + ((W - padL - padR) * i) / (shown.length - 1));
  const y = (v: number): number => padT + (1 - Math.min(v, max) / max) * (H - padT - padB);
  const ticks = [0, Math.floor(shown.length / 2), shown.length - 1].filter((v, i, a) => a.indexOf(v) === i);
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 10 }}>
        {labels.map((label, i) => (
          <span key={label} style={{ color: PALETTE[i % PALETTE.length] }}>● {label}</span>
        ))}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="150" role="img" aria-label={`${labels.join('、')}趋势图`}>
        {[padT, (padT + H - padB) / 2, H - padB].map((gy) => (
          <line key={gy} x1={padL} x2={W - padR} y1={gy} y2={gy} stroke="var(--dsw-alias-border-l1,rgba(128,128,128,.3))" strokeWidth="0.7" />
        ))}
        {labels.map((_, li) => {
          let prev: string | null = null;
          const segs: string[] = [];
          shown.forEach((p, i) => {
            const v = p.values[li];
            if (v == null) { prev = null; return; }
            const seg = `${prev ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
            segs.push(seg);
            prev = seg;
          });
          return segs.length ? <path key={li} d={segs.join(' ')} fill="none" stroke={PALETTE[li % PALETTE.length]} strokeWidth="1.8" vectorEffect="non-scaling-stroke" /> : null;
        })}
        {ticks.map((i) => (
          <text key={i} x={x(i)} y={H - 4} textAnchor={i === 0 ? 'start' : i === shown.length - 1 ? 'end' : 'middle'} fontSize="8" fill="var(--dsw-alias-label-tertiary,inherit)">
            {shown[i].label}
          </text>
        ))}
      </svg>
    </div>
  );
}

/** Token 趋势：每小时（今日）或每日（其余），按模型堆叠条；无模型序列时用总量单系列。 */
function TrendChart({ data, range, hourlySameDay }: { data: Row; range: string; hourlySameDay: boolean }) {
  const modelSeries = arr(data.modelSeries);
  const series = arr(data.series);
  const hourly = range === 'today' || range === 'yesterday' || hourlySameDay;
  type Bucket = { key: string; byModel: Map<string, number> };
  const buckets = new Map<string, Bucket>();
  const modelTotals = new Map<string, number>();
  if (hourly) {
    for (const row of modelSeries) {
      const hour = str(row.hour);
      const total = num(row.total) ?? 0;
      if (!hour || total <= 0) continue;
      const model = shortModelName(str(row.model) || '未记录模型');
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + total);
      const bucket = buckets.get(hour) || { key: hour, byModel: new Map<string, number>() };
      bucket.byModel.set(model, (bucket.byModel.get(model) ?? 0) + total);
      buckets.set(hour, bucket);
    }
    if (!buckets.size) return <Card title="每小时 Token"><div className="cmc-stat-muted">当前服务暂无小时明细，更新电脑网关后刷新</div></Card>;
  } else if (modelSeries.length) {
    for (const row of modelSeries) {
      const date = str(row.date);
      const total = num(row.total) ?? 0;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || total <= 0) continue;
      const model = shortModelName(str(row.model) || '全部模型');
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + total);
      const bucket = buckets.get(date) || { key: date, byModel: new Map<string, number>() };
      bucket.byModel.set(model, (bucket.byModel.get(model) ?? 0) + total);
      buckets.set(date, bucket);
    }
    // 补齐日期间隙（最多今年），与安卓趋势一致。
    if (buckets.size) {
      const keys = [...buckets.keys()].sort();
      const start = new Date(`${keys[0]}T00:00:00`).getTime();
      const end = new Date(`${keys[keys.length - 1]}T00:00:00`).getTime();
      for (let t = start; t <= end && buckets.size < 366; t += 86400000) {
        const d = new Date(t);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        if (!buckets.has(key)) buckets.set(key, { key, byModel: new Map() });
      }
    }
  }
  if (!hourly && !buckets.size) {
    for (const row of series) {
      const date = str(row.date);
      if (!date) continue;
      buckets.set(date, { key: date, byModel: new Map([['全部模型', num(row.total) ?? 0]]) });
    }
    if (!buckets.size) return <Card title="每日 Token"><div className="cmc-stat-muted">暂无用量记录</div></Card>;
    modelTotals.set('全部模型', [...buckets.values()].reduce((s, b) => s + (b.byModel.get('全部模型') ?? 0), 0));
  }
  const models = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const top = models.slice(0, 6);
  const rest = models.slice(6);
  const legend = rest.length ? [...top, `其他 ${rest.length} 个模型`] : top;
  const ordered = [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
  const max = Math.max(1, ...ordered.map((b) => [...b.byModel.values()].reduce((s, v) => s + v, 0)));
  const W = 320;
  const H = 150;
  const padT = 8;
  const padB = 16;
  const barW = Math.max(1, (W - 12) / Math.max(1, ordered.length));
  const yFor = (v: number): number => padT + (1 - v / max) * (H - padT - padB);
  return (
    <Card title={hourly ? '每小时 Token' : '每日 Token'}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 10, marginTop: 6 }}>
        {legend.map((label, i) => <span key={label} style={{ color: PALETTE[i % PALETTE.length] }}>■ {label}</span>)}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="150" role="img" aria-label={hourly ? '每小时按模型堆叠的 Token 趋势' : '每日按模型堆叠的 Token 趋势'}>
        {[0, 0.5, 1].map((f) => {
          const yy = padT + f * (H - padT - padB);
          return <line key={f} x1={6} x2={W - 6} y1={yy} y2={yy} stroke="var(--dsw-alias-border-l1,rgba(128,128,128,.3))" strokeWidth="0.7" />;
        })}
        {ordered.map((bucket, i) => {
          let cum = 0;
          const rects: React.ReactNode[] = [];
          const parts: Array<[string, number]> = top.map((m) => [m, bucket.byModel.get(m) ?? 0]);
          if (rest.length) parts.push([`其他 ${rest.length} 个模型`, rest.reduce((s, m) => s + (bucket.byModel.get(m) ?? 0), 0)]);
          parts.forEach(([model, value], mi) => {
            if (value <= 0) return;
            const y1 = yFor(cum + value);
            const y2 = yFor(cum);
            rects.push(<rect key={model} x={6 + i * barW} y={y1} width={Math.max(0.6, barW - 0.6)} height={Math.max(0.5, y2 - y1)} fill={PALETTE[mi % PALETTE.length]}><title>{`${bucket.key} · ${model} · ${fmtCount(value)} Token`}</title></rect>);
            cum += value;
          });
          return <g key={bucket.key}>{rects}</g>;
        })}
        {[0, Math.floor(ordered.length / 2), ordered.length - 1].filter((v, i, a) => a.indexOf(v) === i).map((i) => (
          <text key={i} x={6 + i * barW} y={H - 4} textAnchor={i === 0 ? 'start' : i === ordered.length - 1 ? 'end' : 'middle'} fontSize="8" fill="var(--dsw-alias-label-tertiary,inherit)">
            {hourly ? `${ordered[i].key.slice(11, 13)}:00` : ordered[i].key.slice(5).replace('-', '/')}
          </text>
        ))}
      </svg>
    </Card>
  );
}

function IndexCard({ data, busy, onAction }: { data: Row; busy: boolean; onAction: (action: 'refresh' | 'pause') => void }) {
  const progress = obj(data.progress ?? data.index);
  if (!Object.keys(progress).length) return null;
  const running = progress.running === true;
  const files = num(progress.completedFiles);
  const totalBytes = num(progress.totalBytes);
  const doneBytes = num(progress.doneBytes);
  const totalThreads = num(progress.totalThreads);
  const completedThreads = num(progress.completedThreads);
  const status = running ? '统计索引更新中…' : progress.cancelled === true ? '统计索引已暂停' : '统计索引';
  return (
    <Card title={status}>
      {files != null ? <div className="cmc-stat-muted">{fmtInt(files)} 个文件 · {fmtInt(doneBytes != null ? doneBytes / 1048576 : null)} / {fmtInt(totalBytes != null ? totalBytes / 1048576 : null)} MB</div> : null}
      {totalThreads != null && totalThreads > 0 && completedThreads != null ? <div className="cmc-stat-muted">会话 {fmtInt(completedThreads)}/{fmtInt(totalThreads)}{num(progress.items) != null ? ` · ${fmtInt(progress.items)} 段` : ''}</div> : null}
      {str(progress.error) ? <div className="cmc-stat-error">{str(progress.error)}</div> : null}
      <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
        <button type="button" className="cmc-stat-btn" disabled={busy || running} onClick={() => onAction('refresh')}>更新统计索引</button>
        {running ? <button type="button" className="cmc-stat-btn" disabled={busy} onClick={() => onAction('pause')}>暂停索引</button> : null}
      </div>
    </Card>
  );
}

function costLabel(cost: Row): string {
  const amounts: string[] = [];
  if (num(cost.usd) != null) amounts.push(fmtMoney(cost.usd));
  if (num(cost.cny) != null) amounts.push(`¥${num(cost.cny)!.toFixed(2)}`);
  const credits = num(cost.credits);
  const parts: string[] = [];
  if (amounts.length) parts.push(amounts.join(' + '));
  if (credits != null) parts.push(`${fmtInt(credits)} credits`);
  if ((num(cost.includedRecords) ?? 0) > 0) parts.push('订阅已包含');
  return parts.join(' + ') || '—';
}

function CostDetail({ data, routeKey }: { data: Row | null; routeKey: string }) {
  const [expanded, setExpanded] = React.useState(false);
  React.useEffect(() => setExpanded(false), [routeKey]);
  if (!data) return null;
  const parts: Array<[string, number | null]> = [['非缓存输入', num(data.inputUsd)], ['缓存输入', num(data.cachedUsd)], ['输出', num(data.outputUsd)]];
  return (
    <div style={{ marginTop: 6 }}>
      {parts.some(([, v]) => v != null) ? <div className="cmc-stat-muted">{parts.filter(([, v]) => v != null).map(([l, v]) => `${l} ${fmtMoney(v)}`).join(' · ')}</div> : null}
      <button type="button" className="cmc-stat-btn" style={{ border: 0, paddingLeft: 0 }} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>{expanded ? '收起计价依据' : '计价依据与单价'}</button>
      {expanded ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="cmc-stat-muted">{fmtInt(data.pricedSamples)} 条已计价 · {fmtInt(data.longContextSamples)} 条长上下文费率 · {fmtInt(data.unpricedTokens)} Token 未计价</div>
          <div className="cmc-stat-muted">{str(data.basis) === 'codex' ? '按 Codex 公布费率折算；Fast、缓存及长上下文按对应规则计算。' : '按 API 参考价估算；未计入工具费和地域加价。'}</div>
          <div className="cmc-stat-muted">{fmtInt(data.assumedStandardSamples)} 条缺等级的记录按 Standard 估算；参考金额与订阅实际扣费口径不同。</div>
          {arr(data.rates).map((rate, i) => (
            <div className="cmc-stat-muted" key={`${str(rate.model)}-${i}`}>{str(rate.model)} 输入 {fmtMoney(rate.input)} / 缓存 {fmtMoney(rate.cached)} / 输出 {fmtMoney(rate.output)}（每百万）</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ---- 来源用量圆环 ----
// 颜色按来源 id 固定（不随金额排序变化）：主来源 codex 蓝、pi 青绿、
// opencode 紫、zcode 琥珀、agy 玫红，其余来源取不冲突的 PALETTE 色。
const SOURCE_COLORS: Record<string, string> = {
  codex: PALETTE[0], pi: '#12a594', opencode: PALETTE[1], zcode: PALETTE[3], agy: PALETTE[5],
  claude: PALETTE[8], grok: PALETTE[4], hermes: PALETTE[9], deepseek: PALETTE[6], research: PALETTE[7],
};

type SourceEntry = { source: string; label: string; total: number; missingDb: boolean; costText: string; color: string };

function SourceUsageCard({ rows }: { rows: Row[] }) {
  const entries: SourceEntry[] = rows.map((row, i) => {
    const source = str(row.source);
    return {
      source,
      label: str(row.label) || sourceLabel(source),
      total: num(obj(row.totals).total) ?? 0,
      missingDb: obj(row.coverage).available === false,
      // Codex 不计价：费用/credits 只作低调次级文本（costLabel 含 credits）。
      costText: source === 'codex' ? '' : costLabel(obj(row.cost)),
      color: SOURCE_COLORS[source] ?? PALETTE[i % PALETTE.length],
    };
  });
  const grand = entries.reduce((sum, e) => sum + e.total, 0);
  const active = entries.filter((e) => e.total > 0).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
  const zero = entries.filter((e) => e.total <= 0);
  let acc = 0;
  const stops = active.map((e) => {
    const start = acc;
    acc += grand > 0 ? (e.total / grand) * 360 : 0;
    return `${e.color} ${start.toFixed(2)}deg ${acc.toFixed(2)}deg`;
  });
  const pctText = (total: number): string => {
    if (grand <= 0) return '—';
    const pct = (total / grand) * 100;
    return pct > 0 && pct < 0.05 ? '<0.1%' : fmtPercent1(pct);
  };
  const subText = (e: SourceEntry): string =>
    [e.missingDb ? '本机尚未发现此来源的用量数据库' : '', e.costText !== '—' ? e.costText : ''].filter(Boolean).join(' · ');
  return (
    <Card title="来源用量">
      <div className="cmc-stat-src">
        <div
          className="cmc-stat-donut"
          role="img"
          aria-label={`来源用量圆环图，共 ${fmtInt(grand)} Token`}
          style={grand > 0 ? { background: `conic-gradient(${stops.join(',')})` } : undefined}
        >
          <div className="cmc-stat-donut-hole">
            <div className="cmc-stat-donut-num" title={fmtInt(grand)}>{fmtCount(grand)}</div>
            <div className="cmc-stat-donut-label">总 Token</div>
          </div>
        </div>
        {active.length ? (
          <ul className="cmc-stat-src-legend">
            {active.map((e) => (
              <li key={e.source || e.label}>
                <div className="cmc-stat-src-line">
                  <span className="cmc-stat-src-dot" aria-hidden="true" style={{ background: e.color }} />
                  <span className="cmc-stat-src-name" title={e.label}>{e.label}</span>
                  <span className="cmc-stat-src-qty">{fmtCount(e.total)}</span>
                  <span className="cmc-stat-src-pct">{pctText(e.total)}</span>
                </div>
                {subText(e) ? <div className="cmc-stat-src-sub">{subText(e)}</div> : null}
              </li>
            ))}
          </ul>
        ) : (
          <div className="cmc-stat-muted" style={{ flex: '1 1 auto', minWidth: 0 }}>当前范围各来源用量均为 0</div>
        )}
      </div>
      {zero.length ? (
        <details className="cmc-stat-src-zero">
          <summary>无用量来源（{zero.length}）</summary>
          <div className="cmc-stat-src-zero-list">
            {zero.map((e) => (
              <div key={e.source || e.label}>
                <div className="cmc-stat-src-line">
                  <span className="cmc-stat-src-name" style={{ color: 'var(--dsw-alias-label-tertiary,inherit)' }} title={e.label}>{e.label}</span>
                  <span className="cmc-stat-src-qty" style={{ color: 'var(--dsw-alias-label-tertiary,inherit)' }}>0</span>
                </div>
                {subText(e) ? <div className="cmc-stat-src-sub">{subText(e)}</div> : null}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </Card>
  );
}

// ---- Token 页 ----
function TokensSection({ data, source, range, hourlySameDay, routeKey }: { data: Row; source: string; range: string; hourlySameDay: boolean; routeKey: string }) {
  const totals = obj(data.totals);
  const coverage = obj(data.coverage);
  const cost = obj(data.cost);
  const failed = (Array.isArray(data.failedSources) ? data.failedSources : []).map(String);
  const staleSources = (Array.isArray(data.staleSources) ? data.staleSources : []).map(String);
  if (coverage.available === false) {
    return <Card title="Token 总量"><div className="cmc-stat-muted">本机尚未发现此来源的用量数据库</div></Card>;
  }
  const input = num(totals.input);
  const cached = num(totals.cached);
  const hitOk = input != null && cached != null && input > 0 && cached <= input;
  const sourceTotals = arr(data.sourceTotals);
  const tokenCoverage = obj(data.tokenCoverage);
  const pending = (num(tokenCoverage.samples) ?? 0) - (num(tokenCoverage.enriched) ?? 0);
  const activity = data.activity && typeof data.activity === 'object' ? obj(data.activity) : null;
  return (
    <>
      <Card
        title="Token 总量"
        aside={data.refreshing === true ? '正在刷新最新用量…' : fmtClock(str(data.updatedAt)) || undefined}
      >
        <div className="cmc-stat-rowline" style={{ alignItems: 'flex-end', marginTop: 4 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div className="cmc-stat-hero-count">{fmtCount(totals.total)}</div>
            <div className="cmc-stat-muted">{fmtInt(totals.records) === '—' ? '' : `${fmtInt(totals.records)} 条记录`}</div>
          </div>
          <div style={{ textAlign: 'right', flex: 'none' }}>
            <div style={{ fontSize: 24, fontWeight: 600, color: PALETTE[1] }}>{hitOk ? `${((cached! / input!) * 100).toFixed(1)}%` : '—'}</div>
            <div className="cmc-stat-muted">缓存命中率</div>
          </div>
        </div>
        <hr className="cmc-stat-hr" />
        <Metrics items={[['输入', fmtCount(totals.input)], ['输出', fmtCount(totals.output)], ['缓存读取', fmtCount(totals.cached)], ['推理输出', fmtCount(totals.reasoning)]]} />
        <div className="cmc-stat-muted" style={{ marginTop: 6 }}>
          非缓存输入 {hitOk ? fmtCount((input ?? 0) - (cached ?? 0)) : '—'} · 缓存写入 {fmtCount(totals.cacheWrite)}
        </div>
        {input != null && cached != null && cached > input ? <div className="cmc-stat-error">日志缓存计数大于输入，当前无法计算命中率</div> : null}
        {coverage.stale === true ? <div className="cmc-stat-muted">该来源用量快照已过期，显示已有记录</div> : null}
      </Card>

      {failed.length ? <div className="cmc-stat-error">暂时无法读取 {failed.map(sourceLabel).join('、')}</div> : null}
      {staleSources.length ? <div className="cmc-stat-muted">快照已过期：{staleSources.map(sourceLabel).join('、')}</div> : null}
      {pending > 0 ? <div className="cmc-stat-muted">{fmtCount(pending)} 条记录待补充模型维度</div> : null}

      {(arr(data.series).length || arr(data.modelSeries).length) ? <TrendChart data={data} range={range} hourlySameDay={hourlySameDay} /> : null}

      {sourceTotals.length ? (
        <SourceUsageCard rows={sourceTotals} />
      ) : source === 'codex' ? null : (
        <Card title={source === 'hermes' || source === 'deepseek' || source === 'opencode' ? '费用与计费状态' : '参考金额'}>
          <div style={{ fontSize: 26, fontWeight: 600, marginTop: 6 }}>{costLabel(cost)}</div>
          <div className="cmc-stat-muted" style={{ marginTop: 4 }}>
            {[
              num(cost.actualUsd) != null ? `原生报告 ${fmtMoney(cost.actualUsd)}` : '',
              num(cost.estimatedUsd) != null ? `参考估算 ${fmtMoney(cost.estimatedUsd)}` : '',
              (num(cost.peakCredits) ?? 0) > 0 ? `峰时 ${fmtInt(cost.peakCredits)} credits` : '',
              (num(cost.offPeakCredits) ?? 0) > 0 ? `谷时 ${fmtInt(cost.offPeakCredits)} credits` : '',
              (num(cost.unpricedRecords) ?? 0) > 0 ? `${fmtInt(cost.unpricedRecords)} 条未计价` : '',
              (num(cost.partialRecords) ?? 0) > 0 ? `${fmtInt(cost.partialRecords)} 条费用不完整` : '',
            ].filter(Boolean).join(' · ')}
          </div>
          {str(cost.priceDate) ? <div className="cmc-stat-muted">价格核验 {str(cost.priceDate)}</div> : null}
          {source === 'opencode' ? <div className="cmc-stat-muted">OpenCode 本地记录金额</div> : null}
          <CostDetail data={data.costDetail && typeof data.costDetail === 'object' ? obj(data.costDetail) : null} routeKey={routeKey} />
        </Card>
      )}

      {arr(data.dimensions).length ? (
        <Card title="分组明细">
          {arr(data.dimensions).map((row, index) => {
            const pendingDim = row.pending === true;
            const dimRate = num(row.cacheHitRate);
            return (
              <div key={`${str(row.model)}-${str(row.tier)}-${index}`}>
                {index > 0 ? <hr className="cmc-stat-hr" /> : null}
                <div className="cmc-stat-rowline">
                  <span style={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere', fontWeight: 600 }}>{pendingDim ? '待回填' : shortModelName(str(row.model) || '—')}</span>
                  <b style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtCount(row.total)} Token</b>
                </div>
                {pendingDim ? <div className="cmc-stat-muted">模型与服务等级待回填</div> : (
                  <>
                    {[tierLabel(str(row.tier))].filter(Boolean).length && str(row.tier) ? <div className="cmc-stat-muted">{tierLabel(str(row.tier))}</div> : null}
                    <div className="cmc-stat-muted">{[`输入 ${fmtCount(row.input)}`, `输出 ${fmtCount(row.output)}`, `缓存 ${fmtCount(row.cached)}`].join(' · ')}</div>
                    <div className="cmc-stat-muted">{`${dimRate != null ? `命中 ${(dimRate * 100).toFixed(1)}% · ` : ''}${fmtInt(row.samples)} 条`}</div>
                  </>
                )}
              </div>
            );
          })}
          {data.dimensionsTruncated === true ? <div className="cmc-stat-muted" style={{ marginTop: 6 }}>显示用量最高的 100 组，可继续筛选。</div> : null}
        </Card>
      ) : null}

      {activity && (num(activity.minutes) != null || num(activity.toolCalls) != null) ? (
        <Card title="日志活动">
          <Metrics items={[['活跃分钟', fmtInt(activity.minutes)], ['工具调用', fmtInt(activity.toolCalls)], ['会话', fmtInt(activity.sessions)], ['活跃日期', fmtInt(activity.days)]]} />
          <div className="cmc-stat-muted" style={{ marginTop: 6 }}>活跃分钟按日志事件估算</div>
        </Card>
      ) : null}

      {source === 'hermes' ? <div className="cmc-stat-muted">Hermes 会话累计量按最近计量日期归档，时间段不拆分会话内部调用。</div> : null}
      {(num(coverage.activityOnlySessions) ?? 0) > 0 ? <div className="cmc-stat-muted">{fmtInt(coverage.activityOnlySessions)} 个会话只有活动记录，未计入 Token。</div> : null}
      {(num(coverage.skippedFiles) ?? 0) > 0 ? <div className="cmc-stat-muted">{fmtInt(coverage.skippedFiles)} 个文件或不完整记录未完全读取。</div> : null}
    </>
  );
}

// ---- 请求记录页 ----
function requestMoney(row: Row): string {
  const cost = obj(row.cost);
  if (!Object.keys(cost).length) return '—';
  if (str(cost.basis) === 'subscription_included') return '套餐内';
  if (cost.free === true) return '免费';
  const value = num(cost.usd);
  if (value == null) return '—';
  if (value === 0) return '免费';
  return '$' + value.toFixed(value < 0.01 ? 6 : 4);
}
function requestCostBasis(row: Row): string {
  const cost = obj(row.cost);
  if (cost.free === true) return '费用：供应商标注免费';
  switch (str(cost.basis)) {
    case 'subscription_included': return '费用：套餐内计量';
    case 'provider_reported': case 'reported': return '费用：供应商报告的实报金额';
    case 'native': return '费用：Harness 原生金额';
    case 'native_estimate': return '费用：Harness 提供的金额估算';
    case 'reference': return '费用：按模型参考单价折算';
    case 'official_reference': return '费用：按官方参考单价折算';
    default: return num(cost.usd) != null ? '费用：按参考单价估算' : '费用：未计价';
  }
}
function requestDurationLabel(row: Row): string {
  switch (str(row.timingBasis)) {
    case 'visible-text-estimate': return '可见文本输出时长';
    case 'model-output-estimate': return '模型输出时长（含推理）';
    case 'native-recorded': return '记录耗时';
    case 'request-observed': return '完整响应耗时';
    case 'not-recorded': return '';
    default: return '完整响应耗时';
  }
}
function requestTiming(row: Row): string {
  switch (str(row.timingBasis)) {
    case 'visible-text-estimate': return 'Token 数按 o200k_base 对可见文本编码估算；时长累计对应输出片段';
    case 'model-output-estimate': return '输出 Token 数来自响应记录并含推理；时长累计模型输出片段';
    case 'native-recorded': return '原生记录';
    case 'request-observed': return '网关从发送请求计时到完整响应';
    case 'not-recorded': return '来源记录未包含计时';
    default: return '输出 Token 数除以完整响应耗时';
  }
}
function requestSpeedUnavailable(row: Row): string {
  if (str(row.speedUnavailableReason)) return str(row.speedUnavailableReason);
  const hasTokens = num(row.speedTokens) != null || num(row.outputTokens) != null;
  const hasDuration = num(row.durationMs) != null;
  if (!hasTokens && !hasDuration) return '来源记录未提供输出 Token 数和耗时';
  if (!hasTokens) return '来源记录未提供输出 Token 数';
  return str(row.timingUnavailableReason) || '来源记录未提供耗时';
}
function purposeLabel(v: string): string {
  return v === 'warmup' ? '预热' : v === 'test' ? '测试' : v === 'compact' ? '压缩' : v === 'branch-summary' ? '分支摘要' : '';
}

const RETENTION_DEFAULT_DAYS = 30;
const SUBAGENT_RETENTION_DEFAULT_DAYS = 7;
const RETENTION_MIN_DAYS = 1;
const RETENTION_MAX_DAYS = 3650;
function parseRetentionDays(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isInteger(n) && n >= RETENTION_MIN_DAYS && n <= RETENTION_MAX_DAYS ? n : null;
}

/** 保留天数设置（明细与子代理会话各一实例、互不共享状态）：进入请求记录页时读服务端值，保存只 POST {days}。 */
function RetentionSetting({ api, path, label, defaultDays, hint, savedMessage }: {
  api: StatisticsApi;
  path: string;
  label: string;
  defaultDays: number;
  hint: string;
  savedMessage: (days: number) => string;
}) {
  const [draft, setDraft] = React.useState(String(defaultDays));
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const editedRef = React.useRef(false);
  const apiRef = React.useRef(api);
  apiRef.current = api;
  const parsed = parseRetentionDays(draft);
  const invalid = parsed === null;

  React.useEffect(() => {
    let cancelled = false;
    apiRef.current('GET', path)
      .then((payload) => {
        if (cancelled) return;
        const serverDays = parseRetentionDays(obj(payload).days);
        if (serverDays == null) {
          setError(`${label}暂时无法读取`);
          return;
        }
        if (!editedRef.current) setDraft(String(serverDays));
      })
      .catch((e) => { if (!cancelled) setError(errorText(e)); });
    return () => { cancelled = true; };
  }, []);

  const save = async () => {
    if (saving) return;
    const next = parseRetentionDays(draft);
    if (next == null) {
      setError(`请输入 ${RETENTION_MIN_DAYS} 至 ${RETENTION_MAX_DAYS} 的整数天数`);
      setNotice('');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const payload = await apiRef.current('POST', path, { days: next });
      const saved = parseRetentionDays(obj(payload).days) ?? next;
      editedRef.current = false;
      setDraft(String(saved));
      setNotice(savedMessage(saved));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label className="cmc-stat-field" style={{ flex: '0 1 150px' }}>{label}<input type="number" inputMode="numeric" aria-label={label} min={RETENTION_MIN_DAYS} max={RETENTION_MAX_DAYS} step={1} value={draft} disabled={saving} onChange={(e) => { editedRef.current = true; setDraft(e.target.value); setNotice(''); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } }} /></label>
        <button type="button" className="cmc-stat-btn" disabled={saving || invalid} onClick={() => void save()}>{saving ? '保存中…' : '保存'}</button>
      </div>
      <div className="cmc-stat-muted">{hint}</div>
      {invalid ? <div className="cmc-stat-error" role="alert">请输入 1 至 3650 的整数天数</div> : error ? <div className="cmc-stat-error" role="alert">{error}</div> : null}
      {notice ? <div className="cmc-stat-ok" role="status">{notice}</div> : null}
    </div>
  );
}

function RequestCard({ row }: { row: Row }) {
  const [expanded, setExpanded] = React.useState(false);
  const time = fmtTimeFullMs(msOf(row.time, false));
  const cost = obj(row.cost);
  const meta = [row.source !== 'codex' && row.cost ? requestMoney(row) : '', providerLabel(row), time === '—' ? '' : time, sourceLabel(str(row.source)), purposeLabel(str(row.purpose))].filter(Boolean).join(' · ');
  return (
    <section className="cmc-stat-card cmc-stat-request">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} style={{ display: 'block', width: '100%', textAlign: 'left', border: 0, background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer' }}>
        <div className="cmc-stat-rowline" style={{ alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div className="cmc-stat-rowline" style={{ flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{shortModelName(str(row.model) || '—')}</span>
              {str(row.effort) ? <span className="cmc-stat-tag">{effortLabel(str(row.effort))}</span> : null}
              {str(row.tier) ? <span className="cmc-stat-tag">{tierLabel(str(row.tier))}</span> : null}
              {str(row.protocol) && str(row.protocol) !== 'all' ? <span className="cmc-stat-tag">{str(row.protocol)}</span> : null}
            </div>
            <div className="cmc-stat-muted" style={{ fontSize: 11 }}>{meta}</div>
          </div>
          <span aria-hidden="true" style={{ color: 'var(--dsw-alias-label-tertiary,inherit)', flex: 'none' }}>{expanded ? '▴' : '▾'}</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: 8, marginTop: 8 }}>
          {[['Token', fmtCount(row.totalTokens)], ['Token/s', num(row.averageTPS) != null ? num(row.averageTPS)!.toFixed(1) : '—'], ['缓存命中', cacheHitRate(row.inputTokens, row.cachedTokens)]].map(([l, v]) => (
            <div key={l} style={{ minWidth: 0 }}>
              <div className="cmc-stat-metric-label">{l}</div>
              <div style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{v}</div>
            </div>
          ))}
        </div>
      </button>
      {row.failed === true ? <div className="cmc-stat-error" style={{ marginTop: 6 }}>请求失败{str(row.errorCode) ? ` · ${str(row.errorCode)}` : ''}</div> : null}
      {str(row.kind) === 'aggregate' ? <div className="cmc-stat-muted">汇总 {fmtInt(row.requestCount)} 次</div> : null}
      {expanded ? (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ overflowWrap: 'anywhere' }}>{str(row.model)} · {row.status != null ? '状态 ' + row.status : row.failed === true ? '失败' : '状态未记录'}</div>
          {str(row.resource) ? <div className="cmc-stat-muted">资源 {row.resource}</div> : null}
          <div className="cmc-stat-muted">Token 总量 {fmtInt(row.totalTokens)}</div>
          {num(row.durationMs) != null ? <div className="cmc-stat-muted">{requestDurationLabel(row)} {fmtSeconds(row.durationMs)}</div> : null}
          {num(row.averageTPS) == null ? <div className="cmc-stat-muted">速度无法计算：{requestSpeedUnavailable(row)}</div> : null}
          <div className="cmc-stat-muted">输入 {fmtInt(row.inputTokens)} · 输出 {fmtInt(row.outputTokens)}</div>
          <div className="cmc-stat-muted">缓存读取 {fmtInt(row.cachedTokens)} · 写入 {fmtInt(row.cacheWriteTokens)}</div>
          <div className="cmc-stat-muted">推理 {fmtInt(row.reasoningTokens)}</div>
          <div className="cmc-stat-muted">首字 {fmtSeconds(row.firstTextMs)} · 首输出 {fmtSeconds(row.firstOutputMs)} · 首字节 {fmtSeconds(row.firstByteMs)}</div>
          {num(row.afterFirstOutputMs) != null ? <div className="cmc-stat-muted">首输出后 {fmtSeconds(row.afterFirstOutputMs)}</div> : null}
          {str(row.id) ? <div className="cmc-stat-muted">记录 ID {str(row.id)}</div> : null}
          {str(row.requestedTier) ? <div className="cmc-stat-muted">请求服务档位 {tierLabel(str(row.requestedTier))}</div> : null}
          {row.source !== 'codex' && row.cost ? <div className="cmc-stat-muted">{requestCostBasis(row)}</div> : null}
          <div className="cmc-stat-muted">速度口径：{requestTiming(row)}</div>
          {str(row.sessionId) ? <div className="cmc-stat-muted" style={{ overflowWrap: 'anywhere' }}>会话 {str(row.sessionId)}</div> : null}
          {row.source !== 'codex' && Object.keys(cost).length && str(cost.window) ? <div className="cmc-stat-muted">计费窗口 {str(cost.window)}</div> : null}
        </div>
      ) : null}
    </section>
  );
}

// ---- 速度页 ----
type SpeedSummary = { model: string; provider: string; providerName: string; samples: number; sessions: number; outputTokens: number; durationMs: number; averageTPS: number | null };
function speedSummaries(groups: Row[], native: boolean): SpeedSummary[] {
  const map = new Map<string, SpeedSummary>();
  const sessionIds = new Map<string, Set<string>>();
  for (const row of groups) {
    const key = `${str(row.model)}\u0000${str(row.provider)}`;
    const prev = map.get(key);
    const ids = sessionIds.get(key) || new Set<string>();
    for (const s of arr(row.sessions)) if (str(s.id)) ids.add(str(s.id));
    sessionIds.set(key, ids);
    const samples = (prev?.samples ?? 0) + (num(row.samples) ?? 0);
    const outputTokens = (prev?.outputTokens ?? 0) + (num(row.outputTokens) ?? 0);
    const durationMs = (prev?.durationMs ?? 0) + (num(row.durationMs) ?? 0);
    map.set(key, {
      model: str(row.model), provider: str(row.provider), providerName: str(row.providerName),
      samples, sessions: ids.size || ((prev?.sessions ?? 0) + (num(row.sessionCount) ?? 0)),
      outputTokens, durationMs, averageTPS: durationMs > 0 ? (outputTokens / durationMs) * 1000 : null,
    });
  }
  void native;
  return [...map.values()].sort((a, b) => (b.averageTPS ?? -1) - (a.averageTPS ?? -1));
}
function speedGroupLabel(row: Row): string {
  const parts = [shortModelName(str(row.model) || '—'), str(row.tier) ? tierLabel(str(row.tier)) : '', str(row.effort), str(row.phase) === 'commentary' ? '进度说明' : str(row.phase) === 'final_answer' ? '最终回复' : ''];
  return parts.filter(Boolean).join(' · ');
}

function SpeedSection({ data }: { data: Row }) {
  const native = str(data.source) === 'native';
  const totals = obj(data.totals);
  const coverage = obj(data.coverage);
  const progress = obj(data.progress);
  const groups = arr(data.groups);
  const summaries = React.useMemo(() => speedSummaries(groups, native), [groups, native]);
  const [open, setOpen] = React.useState<Record<string, boolean>>({});
  const [visible, setVisible] = React.useState<Record<string, number>>({});
  const sessionCount = new Set(groups.flatMap((g) => arr(g.sessions).map((s) => str(s.id)).filter(Boolean))).size;
  const indexing = progress.running === true && (num(progress.totalThreads) ?? 0) > 0
    ? `索引 ${fmtInt(progress.completedThreads)}/${fmtInt(progress.totalThreads)}${num(progress.items) != null ? ` · ${fmtInt(progress.items)} 段` : ''}`
    : progress.running === true ? '正在检查记录…' : undefined;
  return (
    <>
      <Card title={native ? '可见回复速度' : '请求输出速度'} aside={indexing}>
        <div className="cmc-stat-rowline" style={{ alignItems: 'flex-end', marginTop: 4 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div style={{ fontSize: 28, fontWeight: 600, lineHeight: 1.2 }}>{fmtRate(totals.averageTPS)}</div>
            <div className="cmc-stat-muted">{native ? '可见回复平均速度' : '请求平均速率'}</div>
          </div>
          <div style={{ textAlign: 'right', flex: 'none' }}>
            <div style={{ fontSize: 18, fontWeight: 600 }}>{fmtRate(totals.p50TPS)}</div>
            <div className="cmc-stat-muted">速度 P50</div>
          </div>
        </div>
        <hr className="cmc-stat-hr" />
        <Metrics items={[
          ['有效计量', fmtInt(totals.samples)],
          native ? ['会话', sessionCount > 0 ? String(sessionCount) : '—'] : ['首字等待 P50', fmtDurationMs(totals.p50FirstTextMs)],
          ['耗时 P50', fmtDurationMs(totals.p50DurationMs)],
        ]} />
        <div className="cmc-stat-muted" style={{ marginTop: 6 }}>
          {native ? '按模型、思考强度和回复类型分组。可见文本 Token 估算 ÷ 整段回复耗时；Fast 来自会话记录。' : '输出 Token（含推理）÷ 请求总耗时，包含等待与思考。首字等待以正文首个增量为准；Fast 按上游返回等级记录。'}
        </div>
        <div className="cmc-stat-muted">{fmtInt(coverage.failed)} 次失败 · {fmtInt(coverage.unmeasured)} 条缺少有效用量或时间</div>
        {!native ? <div className="cmc-stat-muted">{fmtInt(coverage.excludedTests)} 次模型测试、{fmtInt(coverage.excludedCompact)} 次压缩请求未计入</div> : null}
        {str(progress.error) ? <div className="cmc-stat-error">{str(progress.error)}</div> : null}
      </Card>

      {!groups.length ? (
        <Card><div className="cmc-stat-muted">{coverage.available === false ? '本机尚未发现完整流式回复历史' : '当前范围暂无完整速度计量'}</div></Card>
      ) : null}

      {summaries.length ? (
        <Card title="各模型 TPS" aside="输出 Token ÷ 耗时">
          {summaries.map((m, i) => {
            const provider = m.providerName || m.provider;
            return (
              <div key={`${m.model}-${m.provider}-${i}`}>
                {i > 0 ? <hr className="cmc-stat-hr" /> : null}
                <div className="cmc-stat-rowline" style={{ alignItems: 'flex-start' }}>
                  <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                    <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{shortModelName(m.model || '—')}</div>
                    {provider ? <div className="cmc-stat-muted">{provider}</div> : null}
                  </div>
                  <div style={{ fontSize: 20, fontWeight: 600, flex: 'none' }}>{fmtRate(m.averageTPS)}</div>
                </div>
                <div className="cmc-stat-muted">{fmtInt(m.samples)} 条计量{native && m.sessions > 0 ? ` · ${m.sessions} 个会话` : ''} · 输出 {fmtCount(m.outputTokens)} Token</div>
              </div>
            );
          })}
        </Card>
      ) : null}

      {groups.length ? (
        <Card title="分组明细" aside={`${groups.length} 组`}>
          {groups.map((group, i) => {
            const key = `${str(group.model)}|${str(group.provider)}|${str(group.tier)}|${str(group.effort)}|${str(group.phase)}|${i}`;
            const expanded = native && open[key] === true;
            const showCount = visible[key] ?? 30;
            const sessions = arr(group.sessions);
            const provider = str(group.providerName) || str(group.provider);
            return (
              <div key={key}>
                {i > 0 ? <hr className="cmc-stat-hr" /> : null}
                <button type="button" aria-expanded={native ? expanded : undefined} onClick={native ? () => setOpen((p) => ({ ...p, [key]: !p[key] })) : undefined} style={{ display: 'block', width: '100%', textAlign: 'left', border: 0, background: 'transparent', color: 'inherit', padding: 0, cursor: native ? 'pointer' : 'default' }}>
                  <div className="cmc-stat-rowline">
                    <span style={{ flex: '1 1 auto', minWidth: 0, fontWeight: 600, overflowWrap: 'anywhere' }}>{speedGroupLabel(group)}</span>
                    <b style={{ flex: 'none', fontVariantNumeric: 'tabular-nums' }}>{fmtRate(group.averageTPS)}</b>
                  </div>
                  <div className="cmc-stat-muted">{fmtInt(group.samples)} 条计量{native ? ` · ${fmtInt(group.sessionCount)} 个会话 · ${expanded ? '收起' : '展开'}` : provider ? ` · ${provider}` : ''}</div>
                  {!native ? <div className="cmc-stat-muted">P50 {fmtRate(group.p50TPS)} · 首字等待 {fmtDurationMs(group.p50FirstTextMs)} · 耗时 P95 {fmtDurationMs(group.p95DurationMs)}</div> : null}
                </button>
                {expanded ? (
                  <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {sessions.slice(0, showCount).map((s, si) => (
                      <div key={`${str(s.id)}-${si}`}>
                        <div style={{ overflowWrap: 'anywhere' }}>{str(s.title) || `会话 ${str(s.id).slice(0, 8)}`}</div>
                        <div className="cmc-stat-muted">平均 {fmtRate(s.averageTPS)} · P50 {fmtRate(s.p50TPS)}</div>
                        <div className="cmc-stat-muted">{fmtInt(s.samples)} 段 · {fmtCount(s.outputTokens)} 可见 Token · {fmtTimeMs(msOf(s.lastAt, true))}</div>
                      </div>
                    ))}
                    {showCount < sessions.length ? <button type="button" className="cmc-stat-btn" onClick={() => setVisible((p) => ({ ...p, [key]: showCount + 30 }))}>显示更多会话（{sessions.length - showCount}）</button> : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </Card>
      ) : null}

      {!native && arr(data.recent).length ? (
        <Card title="最近完成请求">
          {arr(data.recent).map((row, i) => (
            <div key={i}>
              {i > 0 ? <hr className="cmc-stat-hr" /> : null}
              <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{speedGroupLabel(row)}</div>
              <div className="cmc-stat-muted">{fmtTimeMs(msOf(row.timestamp, true))} · {fmtInt(row.outputTokens)} 输出 Token</div>
              <div className="cmc-stat-muted">{fmtRate(row.endToEndTPS)} · 耗时 {fmtDurationMs(row.durationMs)} · 首字等待 {fmtDurationMs(row.firstTextMs)}</div>
            </div>
          ))}
        </Card>
      ) : null}
    </>
  );
}

// ---- 活跃类页（activity/sessions/tools/skills/changes）----
function ActivityHeatmap({ data }: { data: Row }) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const calendar = arr(data.calendar);
  const values = new Map(calendar.map((r) => [str(r.date), num(r.total) ?? 0]));
  const max = Math.max(1, ...values.values());
  const untilMs = msOf(data.until, false) ?? Date.now();
  const endDate = new Date(untilMs);
  endDate.setHours(0, 0, 0, 0);
  const first = new Date(endDate.getFullYear(), 0, 1);
  const shift = (first.getDay() + 6) % 7; // 周一为列首
  first.setDate(first.getDate() - shift);
  const days: string[] = [];
  for (let t = first.getTime(); t <= endDate.getTime(); t += 86400000) {
    const d = new Date(t);
    days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  }
  React.useEffect(() => {
    const el = ref.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [calendar.length]);
  if (!calendar.length) return <div className="cmc-stat-muted">今年暂无 Token 活动记录</div>;
  return (
    <div>
      <div ref={ref} style={{ overflowX: 'auto', maxWidth: '100%' }}>
        <div className="cmc-stat-heat">
          {days.map((day) => {
            const total = values.get(day) ?? 0;
            const level = total === 0 ? 0 : Math.min(1, 0.2 + (Math.ceil((total / max) * 4) * 0.2));
            return <i key={day} title={`${day} · ${fmtCount(total)} Token`} style={total > 0 ? { background: `color-mix(in srgb,var(--dsw-alias-state-info-primary,#2563eb) ${Math.round(level * 100)}%,transparent)` } : undefined} />;
          })}
        </div>
      </div>
      <div className="cmc-stat-muted" style={{ marginTop: 4 }}>每列一周 · 悬停查看每日用量</div>
    </div>
  );
}

function ActivitySection({ data, view }: { data: Row; view: string }) {
  const totals = obj(data.totals);
  const scope = obj(data.scope);
  const series = arr(data.series);
  const pointsFor = (fields: string[]) => series.map((r) => ({ label: str(r.date).slice(5).replace('-', '/'), values: fields.map((f) => num(r[f])) }));
  const failed = (Array.isArray(data.failedSources) ? data.failedSources : []).map(String);
  return (
    <>
      {view === 'activity' ? (
        <>
          <Card title="今年 Token 活动">
            <div style={{ marginTop: 8 }}><ActivityHeatmap data={data} /></div>
            {arr(data.sourceTotals).length ? (
              <div className="cmc-stat-muted" style={{ marginTop: 8 }}>
                {arr(data.sourceTotals).map((r) => `${sourceLabel(str(r.source))} ${fmtCount(r.total)}`).join(' · ')}
              </div>
            ) : null}
            {failed.length ? <div className="cmc-stat-error">暂时无法读取 {failed.map(sourceLabel).join('、')}</div> : null}
          </Card>
          <Card title="Codex 日志活动">
            <Metrics items={[['估算活跃分钟', fmtInt(totals.activeMinutes)], ['活跃日期', fmtInt(totals.activeDays)], ['发生过活动的会话', fmtInt(totals.activeSessions)]]} />
            <div className="cmc-stat-muted" style={{ marginTop: 6 }}>{str(data.activityDefinition) || '含日志事件的分钟数，用于估算记录活动。'}</div>
            <LineChart points={pointsFor(['activeMinutes']).slice(-14)} labels={['活跃分钟']} />
          </Card>
        </>
      ) : view === 'sessions' ? (
        <Card title="Codex 会话">
          <Metrics items={[['新建会话', fmtInt(totals.newSessions)], ['发生过活动的会话', fmtInt(totals.activeSessions)], ['本机索引会话', fmtInt(scope.sessions)]]} />
          <LineChart points={pointsFor(['newSessions', 'activeSessions'])} labels={['新建', '活跃']} />
        </Card>
      ) : view === 'skills' ? (
        <>
          <Card title="Skills 读取">
            <Metrics items={[['读取请求', fmtInt(obj(data.skills).totals?.reads)], ['涉及技能', fmtInt(obj(data.skills).totals?.skills)], ['涉及会话', fmtInt(obj(data.skills).totals?.sessions)]]} />
            <div className="cmc-stat-muted" style={{ marginTop: 6 }}>{str(obj(data.skills).definition) || '统计可识别的 SKILL.md 读取请求'}</div>
            {(num(obj(data.skills).coverage?.completed) ?? 0) < (num(obj(data.skills).coverage?.files) ?? 0) ? <div className="cmc-stat-muted">历史技能记录正在补充</div> : null}
          </Card>
          <Card title="技能明细">
            {!arr(obj(data.skills).ranking).length ? <div className="cmc-stat-muted">当前范围暂无可识别的技能读取</div> : null}
            {arr(obj(data.skills).ranking).map((row, i) => (
              <div key={`${str(row.name)}-${i}`} style={{ marginTop: i > 0 ? 8 : 0 }}>
                <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{str(row.name)}</div>
                <div className="cmc-stat-muted">{fmtInt(row.reads)} 次读取 · {fmtInt(row.sessions)} 个会话 · {fmtTimeMs(msOf(row.lastRead, false))}</div>
              </div>
            ))}
          </Card>
          {arr(obj(data.skills).recent).length ? (
            <Card title="最近读取">
              {arr(obj(data.skills).recent).map((row, i) => (
                <div key={i}>
                  {i > 0 ? <hr className="cmc-stat-hr" /> : null}
                  <div style={{ overflowWrap: 'anywhere' }}>{str(row.name)}</div>
                  <div className="cmc-stat-muted">{fmtTimeMs(msOf(row.time, false))} · 会话 {str(row.session).slice(0, 8)}</div>
                </div>
              ))}
            </Card>
          ) : null}
        </>
      ) : (
        <>
          <Card title={view === 'tools' ? 'Codex 工具调用' : 'Codex 读写与执行'}>
            <Metrics items={[['读取 / 检索', fmtInt(totals.reads)], ['写入 / 编辑', fmtInt(totals.writes)], ['执行调用', fmtInt(totals.commands)], ['其他', fmtInt(totals.other)]]} />
            {view === 'changes' ? (
              <>
                <LineChart points={pointsFor(['reads', 'writes', 'commands', 'other'])} labels={['读取', '写入', '执行', '其他']} />
                <div className="cmc-stat-muted">{str(data.changeDefinition) || '可识别调用次数，与 Git 变更行数口径不同。'}</div>
              </>
            ) : null}
          </Card>
          {view === 'tools' ? (
            <Card title={`调用排名 · ${fmtInt(totals.toolCalls)} 次`}>
              {!arr(data.tools).length ? <div className="cmc-stat-muted">当前范围没有已识别的工具调用</div> : null}
              {arr(data.tools).map((row, i) => {
                const max = Math.max(1, ...arr(data.tools).map((r) => num(r.count) ?? 0));
                return (
                  <div key={`${str(row.name)}-${i}`} style={{ marginTop: i > 0 ? 10 : 6 }}>
                    <div className="cmc-stat-rowline">
                      <span style={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }}>{str(row.name)}</span>
                      <b style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtInt(row.count)}</b>
                    </div>
                    <div className="cmc-stat-bar" style={{ marginTop: 4 }}><i style={{ width: `${(((num(row.count) ?? 0) / max) * 100).toFixed(1)}%`, background: PALETTE[1] }} /></div>
                  </div>
                );
              })}
            </Card>
          ) : null}
        </>
      )}
      {(num(scope.skippedRecords) ?? 0) > 0 ? <div className="cmc-stat-muted">{fmtInt(scope.skippedRecords)} 条过大或异常记录跳过</div> : null}
    </>
  );
}

// ---- 配额页 ----
function QuotaCodexSection({ data, busy, onAuto, onRefresh }: { data: Row; busy: boolean; onAuto: (enabled: boolean) => void; onRefresh: () => void }) {
  const points = arr(data.points);
  const latest = obj(data.latest);
  const primary = obj(latest.primary);
  const secondary = obj(latest.secondary);
  const last = points.length ? points[points.length - 1] : null;
  const remaining = (key: string): string => {
    const used = last ? num(last[key]) : null;
    return used == null ? '—' : `${Math.max(0, Math.min(100, 100 - used)).toFixed(1)}%`;
  };
  const routing = obj(data.routing);
  const measured = (num(routing.measuredRequests) ?? 0) > 0;
  const failedRecent = arr(routing.recent).filter((r) => r.failed === true);
  const [openErr, setOpenErr] = React.useState<Record<number, boolean>>({});
  if (!points.length && num(data.sampleCount) == null) {
    return (
      <Card title="账号额度历史">
        <div className="cmc-stat-muted">暂无额度采样记录，可刷新当前登录账号额度触发首次采样。</div>
        <div style={{ marginTop: 8 }}><button type="button" className="cmc-stat-btn" disabled={busy} onClick={onRefresh}>刷新当前登录账号额度</button></div>
      </Card>
    );
  }
  return (
    <>
      <Card title="账号额度历史" aside={fmtClock(str(data.updatedAt)) || undefined}>
        <Metrics items={[['5 小时额度剩余', remaining('primary')], ['每周额度剩余', remaining('secondary')], ['真实采样点', fmtInt(data.sampleCount)], ['转发请求', fmtInt(routing.requests)]]} />
        {str(latest.plan) ? <div className="cmc-stat-muted" style={{ marginTop: 6 }}>套餐 {str(latest.plan)}</div> : null}
        <div className="cmc-stat-muted">最新账号记录：5 小时重置 {fmtTimeMs(msOf(primary.reset_at, true))} · 每周重置 {fmtTimeMs(msOf(secondary.reset_at, true))}</div>
        <div className="cmc-stat-muted">图中 {points.length} 个采样点{(num(data.displayedCount) != null && num(data.sampleCount) != null && num(data.displayedCount)! < num(data.sampleCount)!) ? ' · 按时间抽样显示' : ''}</div>
        <LineChart
          percent
          labels={['5 小时剩余', '每周剩余']}
          points={points.map((p) => ({
            label: fmtTimeMs(msOf(p.timestamp, true)).slice(0, 10),
            values: [num(p.primary) != null ? Math.max(0, Math.min(100, 100 - num(p.primary)!)) : null, num(p.secondary) != null ? Math.max(0, Math.min(100, 100 - num(p.secondary)!)) : null],
          }))}
        />
        <div className="cmc-stat-rowline" style={{ marginTop: 10 }}>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div>每 5 分钟自动采样</div>
            <div className="cmc-stat-muted">记录电脑当前登录账号的真实额度</div>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none', cursor: busy ? 'default' : 'pointer' }}>
            <input type="checkbox" checked={data.autoSample !== false} disabled={busy} onChange={(e) => onAuto(e.target.checked)} aria-label="每 5 分钟自动采样" />
            {data.autoSample !== false ? '已开启' : '已关闭'}
          </label>
        </div>
        <div style={{ marginTop: 8 }}><button type="button" className="cmc-stat-btn" disabled={busy} onClick={onRefresh}>刷新当前登录账号额度</button></div>
        {str(data.lastError) ? <div className="cmc-stat-error" style={{ marginTop: 6 }}>{str(data.lastError)}</div> : null}
      </Card>
      <Card title="工作台转发用量">
        <Metrics items={[['输入 Token', measured ? fmtCount(routing.inputTokens) : '—'], ['输出 Token', measured ? fmtCount(routing.outputTokens) : '—'], ['收到用量的响应', fmtInt(routing.measuredRequests)], ['失败请求', fmtInt(routing.failed)]]} />
        <div className="cmc-stat-muted" style={{ marginTop: 6 }}>仅统计经过工作台的请求，绕过工作台的调用由对应来源的 Token 统计显示。</div>
      </Card>
      <Card title="最近请求中的失败记录">
        {!failedRecent.length ? <div className="cmc-stat-muted">最近请求中没有失败记录</div> : null}
        {failedRecent.map((row, i) => {
          const err = obj(row.error);
          const expanded = openErr[i] === true;
          return (
            <div key={i}>
              {i > 0 ? <hr className="cmc-stat-hr" /> : null}
              <button type="button" aria-expanded={expanded} onClick={() => setOpenErr((p) => ({ ...p, [i]: !p[i] }))} style={{ display: 'block', width: '100%', textAlign: 'left', border: 0, background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer' }}>
                <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{str(row.model) || '—'} · HTTP {fmtInt(row.status)}</div>
                <div className="cmc-stat-muted">{fmtTimeMs(msOf(row.timestamp, true))} · {str(err.label) || str(row.errorCode) || '请求失败'}</div>
              </button>
              {expanded ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>
                  <div className="cmc-stat-muted" style={{ color: 'inherit' }}>{str(err.message) || '旧记录未保存错误详情'}</div>
                  {str(err.hint) ? <div className="cmc-stat-muted">{str(err.hint)}</div> : null}
                  {str(err.requestId) ? <div className="cmc-stat-muted">请求 ID：{str(err.requestId)}</div> : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </Card>
    </>
  );
}

type QuotaHistorySeries = { key: string; label: string; points: Array<{ at: number; remaining: number }>; rows: Array<{ at: number; label: string; remaining: number; resetsAt: string; status: string }> };
function parseQuotaHistory(data: Row): { series: QuotaHistorySeries[]; rows: QuotaHistorySeries['rows']; note: string } {
  const byKey = new Map<string, QuotaHistorySeries>();
  const rows: QuotaHistorySeries['rows'] = [];
  for (const point of arr(data.points)) {
    const at = Date.parse(str(point.at));
    if (Number.isNaN(at)) continue;
    const status = str(point.status) || 'fresh';
    for (const w of arr(point.windows)) {
      const remaining = num(w.remainingPercent);
      if (remaining == null || remaining < 0 || remaining > 100) continue;
      const key = str(w.key) || str(w.label) || 'quota';
      const label = str(w.label) || key;
      let series = byKey.get(key);
      if (!series) { series = { key, label, points: [], rows: [] }; byKey.set(key, series); }
      series.points.push({ at, remaining });
      const row = { at, label, remaining, resetsAt: str(w.resetsAt), status };
      series.rows.push(row);
      rows.push(row);
    }
  }
  const series = [...byKey.values()];
  for (const s of series) { s.points.sort((a, b) => a.at - b.at); s.rows.sort((a, b) => b.at - a.at); }
  rows.sort((a, b) => b.at - a.at);
  return { series, rows, note: str(data.note) };
}

function QuotaUnifiedSection({ data, sourceId, days, busy, onRefresh }: { data: Row; sourceId: string; days: string; busy: boolean; onRefresh: () => void }) {
  const parsed = React.useMemo(() => parseQuotaHistory(data), [data]);
  const [selected, setSelected] = React.useState('all');
  React.useEffect(() => setSelected('all'), [sourceId, days]);
  const title = QUOTA_SOURCES.find(([v]) => v === sourceId)?.[1] || sourceId;
  const visibleSeries = selected === 'all' || !parsed.series.some((s) => s.key === selected) ? parsed.series : parsed.series.filter((s) => s.key === selected);
  const visibleRows = parsed.rows.filter((r) => visibleSeries.some((s) => s.rows.includes(r))).slice(0, 40);
  const latestAt = parsed.rows.length ? fmtTimeMs(parsed.rows[0].at) : '—';
  return (
    <Card title={`${title} · 额度变化表`}>
      <Metrics items={[['指标数', String(parsed.series.length)], ['采样点', String(parsed.series.reduce((n, s) => n + s.points.length, 0))], ['时间范围', `近 ${days} 天`], ['最新采集', latestAt]]} />
      {parsed.series.length > 1 ? (
        <div style={{ marginTop: 10 }}>
          <Field label="筛选指标" value={selected} options={[['all', `全部指标 (${parsed.series.length})`], ...parsed.series.map((s) => [s.key, s.label] as [string, string])]} onChange={setSelected} disabled={busy} />
        </div>
      ) : null}
      {visibleSeries.length ? (
        visibleSeries.map((s, si) => (
          <div key={s.key}>
            <div className="cmc-stat-rowline" style={{ marginTop: 10 }}>
              <span style={{ color: PALETTE[si % PALETTE.length] }}>●</span>
              <span style={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }}>{s.label}</span>
              <b>{s.points.length ? `${Math.round(s.points[s.points.length - 1].remaining)}%` : '—'}</b>
            </div>
            <LineChart percent labels={[s.label]} points={s.points.map((p) => ({ label: fmtTimeMs(p.at).slice(0, 10), values: [p.remaining] }))} />
          </div>
        ))
      ) : (
        <div className="cmc-stat-muted" style={{ marginTop: 8 }}>所选时间段内暂无采集记录，可先刷新当前账号额度触发首次采样。</div>
      )}
      {parsed.note ? <div className="cmc-stat-muted" style={{ marginTop: 6 }}>{parsed.note}</div> : null}
      {visibleRows.length ? (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontWeight: 600 }}>近期采样明细（最近 {visibleRows.length} 条）</div>
          {visibleRows.map((row, i) => (
            <div key={i} className="cmc-stat-rowline" style={{ padding: '7px 10px', marginTop: 6, borderRadius: 8, background: 'color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 8%,transparent)' }}>
              <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                <div style={{ overflowWrap: 'anywhere' }}>{row.label}</div>
                <div className="cmc-stat-muted" style={{ fontSize: 11 }}>{fmtTimeMs(row.at)}{row.status === 'stale' ? ' · 上次记录' : ''}{row.resetsAt ? ` · 重置 ${fmtTimeMs(Date.parse(row.resetsAt))}` : ''}</div>
              </div>
              <b style={{ color: row.remaining < 10 ? 'var(--dsw-alias-state-error-primary,#d1242f)' : undefined, fontVariantNumeric: 'tabular-nums' }}>{Math.round(row.remaining)}%</b>
            </div>
          ))}
        </div>
      ) : null}
      <div style={{ marginTop: 10 }}><button type="button" className="cmc-stat-btn" disabled={busy} onClick={onRefresh}>刷新 {title} 额度</button></div>
    </Card>
  );
}

// ---- 主组件 ----
export function Statistics({ api, quotaOverview, initialPage }: { api: StatisticsApi; quotaOverview: React.ReactNode; initialPage: string }) {
  const [tab, setTab] = React.useState(initialPage);
  const isOverview = tab === 'overview';
  const section = ANALYSIS.some(([id]) => tab === id) ? 'analysis' : tab === 'quota' ? 'overview' : tab;
  React.useEffect(() => {
    const openQuota = () => { setTab('overview'); setDrill(null); setMessage(''); };
    window.addEventListener('cmc-usage:show-quota', openQuota);
    return () => window.removeEventListener('cmc-usage:show-quota', openQuota);
  }, []);
  const [drill, setDrill] = React.useState<{model: string; data: Row; route: string} | null>(null);
  const rankScroll = React.useRef<number | null>(null);
  const content = React.useRef<HTMLDivElement>(null);
  const [range, setRange] = React.useState('today');
  const [source, setSource] = React.useState('all');
  const [tokenModel, setTokenModel] = React.useState('all');
  const [tokenTier, setTokenTier] = React.useState('all');
  const [tokenEffort, setTokenEffort] = React.useState('all');
  const [filtersOpen, setFiltersOpen] = React.useState(false);

  const [reqSource, setReqSource] = React.useState('all');
  const [reqPurpose, setReqPurpose] = React.useState('all');
  const [reqProtocol, setReqProtocol] = React.useState('all');
  const [reqModelDraft, setReqModelDraft] = React.useState('');
  const [reqModel, setReqModel] = React.useState('all');
  const [cursors, setCursors] = React.useState<string[]>(['']);

  const [speedSource, setSpeedSource] = React.useState('native');
  const [speedModel, setSpeedModel] = React.useState('all');
  const [speedProvider, setSpeedProvider] = React.useState('all');

  const [quotaSource, setQuotaSource] = React.useState('codex');
  const [quotaDays, setQuotaDays] = React.useState('7');
  const [quotaAccount, setQuotaAccount] = React.useState('');
  const [accounts, setAccounts] = React.useState<Array<[string, string]>>([]);
  const [accountsError, setAccountsError] = React.useState('');

  const [from, setFrom] = React.useState(() => localInputValue(new Date(Date.now() - 6 * 86400000)));
  const [to, setTo] = React.useState(() => localInputValue(new Date()));

  const [data, setData] = React.useState<Row | null>(null);
  const [dataRoute, setDataRoute] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [reloadTick, setReloadTick] = React.useState(0);
  const [tpsIndex, setTpsIndex] = React.useState<Map<string, number>>(new Map());
  const apiRef = React.useRef(api);
  apiRef.current = api;
  const seqRef = React.useRef(0);
  const accountsSeqRef = React.useRef(0);

  const isActivityView = tab === 'activity';
  const isQuota = tab === 'quota';
  const hourlySameDay = range === 'custom' && from.slice(0, 10) === to.slice(0, 10);

  const route = React.useMemo(() => {
    if (tab === 'overview') return '';
    const rangeParams: Record<string, string> = {};
    if (range === 'custom' && !isQuota && !isActivityView) {
      if (!from || !to || from > to) return null;
      rangeParams.from = from;
      rangeParams.to = to;
    }
    if (tab === 'tokens' || tab === 'rank') {
      return ROOT + 'tokens' + queryString({
        range, ...rangeParams, source,
        ...(tab === 'tokens' && source === 'codex' && [tokenModel, tokenTier, tokenEffort].some(v => v !== 'all') ? { model: tokenModel, tier: tokenTier, effort: tokenEffort } : {}),
      });
    }
    if (tab === 'requests') {
      return ROOT + 'requests' + queryString({
        range, ...rangeParams, source: reqSource, purpose: reqPurpose, protocol: reqProtocol,
        model: reqModel || 'all', cursor: cursors[cursors.length - 1] || '', limit: 50,
      });
    }
    if (tab === 'speed') {
      return ROOT + 'speed' + queryString({
        range, ...rangeParams, source: speedSource, model: speedModel,
        ...(speedSource === 'router' ? { provider: speedProvider } : {}),
      });
    }
    if (isQuota) {
      if (quotaSource === 'codex') return ROOT + 'quota' + queryString({ days: quotaDays, ...(quotaAccount ? { account: quotaAccount } : {}) });
      return ROOT + 'quotas/history' + queryString({ source: quotaSource, days: quotaDays, ...(quotaAccount ? { accountId: quotaAccount } : {}) });
    }
    // activity / sessions / tools / skills / changes：活跃固定今年，其余按所选范围。
    const view = tab;
    return ROOT + 'activity' + queryString({
      range: view === 'activity' ? 'year' : range,
      ...(!isActivityView && range === 'custom' ? rangeParams : {}),
      view, source: view === 'activity' ? source : 'codex',
    });
  }, [tab, range, from, to, source, tokenModel, tokenTier, tokenEffort, reqSource, reqPurpose, reqProtocol, reqModel, cursors, speedSource, speedModel, speedProvider, quotaSource, quotaDays, quotaAccount, isQuota, isActivityView]);

  // 首屏尚有来源在读时，接一次网关的完整结果；切换筛选后丢弃旧响应。
  React.useEffect(() => {
    const seq = ++seqRef.current;
    if (!route) {
      setLoading(false);
      setError(isOverview ? '' : '请选择有效的开始与结束时间');
      return undefined;
    }
    setLoading(true);
    setError('');
    apiRef.current('GET', route)
      .then(async (payload) => {
        if (seqRef.current !== seq) return;
        const result = obj(payload);
        if (drill && cursors.length === 1 && reqModel === drill.model && !arr(result.rows).length) {
          const original = arr(result.modelOptions).map(o => str(o.value)).find(id => modelKey(id) === modelKey(reqModel));
          if (original && original !== reqModel) {
            setReqModel(original);
            setReqModelDraft(original);
            return;
          }
        }
        setData(result);
        setDataRoute(route);
        if (arr(result.pendingSources).length) {
          const complete = await apiRef.current('GET', route);
          if (seqRef.current !== seq) return;
          setData(obj(complete));
        }
        setLoading(false);
      })
      .catch((e) => {
        if (seqRef.current !== seq) return;
        setError(errorText(e));
        setLoading(false);
      });
    return () => { seqRef.current += 1; };
  }, [route, reloadTick]);

  // 配额账号列表：仅配额页 Codex 来源时懒加载一次。
  React.useEffect(() => {
    if (!(tab === 'quota' && quotaSource === 'codex')) return undefined;
    const seq = ++accountsSeqRef.current;
    apiRef.current('GET', ROOT + 'accounts')
      .then((payload) => {
        if (accountsSeqRef.current !== seq) return;
        const items = arr(obj(payload).items).filter((r) => str(r.id)).map((r) => [str(r.id), `${str(r.label) || '已保存账号'}${r.active === true ? ' · 当前' : ''}`] as [string, string]);
        setAccounts(items);
        setAccountsError('');
      })
      .catch((e) => {
        if (accountsSeqRef.current !== seq) return;
        setAccountsError(errorText(e));
      });
    return () => { accountsSeqRef.current += 1; };
  }, [tab, quotaSource, reloadTick]);

  // Codex Token 的 TPS 索引：数据就绪后懒加载一次速度汇总（detail=summary），不轮询。
  const tpsRoute = React.useMemo(() => {
    if (tab !== 'rank' || (source !== 'all' && source !== 'codex')) return '';
    const params: Record<string, string> = { range, source: 'native', model: 'all', detail: 'summary' };
    if (range === 'custom') { params.from = from; params.to = to; }
    return ROOT + 'speed' + queryString(params);
  }, [tab, source, range, from, to]);
  React.useEffect(() => {
    setTpsIndex(new Map());
    if (!tpsRoute || !route || route !== dataRoute) return undefined;
    let cancelled = false;
    apiRef.current('GET', tpsRoute)
      .then((payload) => {
        if (cancelled) return;
        const byModel = new Map<string, { output: number; duration: number }>();
        for (const g of arr(obj(payload).groups)) {
          const k = modelKey(str(g.model));
          const output = num(g.outputTokens);
          const duration = num(g.durationMs);
          if (!k || output == null || duration == null || output <= 0 || duration <= 0) continue;
          const prev = byModel.get(k) || { output: 0, duration: 0 };
          prev.output += output;
          prev.duration += duration;
          byModel.set(k, prev);
        }
        const next = new Map<string, number>();
        for (const [k, v] of byModel) if (v.duration > 0) next.set(k, (v.output / v.duration) * 1000);
        setTpsIndex(next);
      })
      .catch(() => { /* 速度缺失时保留用量 */ });
    return () => { cancelled = true; };
  }, [tpsRoute, route, dataRoute, reloadTick]);

  const displayData = dataRoute === route ? data : null;
  const tokenOptions = obj(displayData?.options);
  const resetTokenFilters = (): void => { setTokenModel('all'); setTokenTier('all'); setTokenEffort('all'); };
  const resetRequests = (): void => setCursors(['']);

  const openCalls = (model: string, selectedSource: string) => {
    if (!displayData) return;
    rankScroll.current = content.current?.scrollTop ?? 0;
    setDrill({model, data: displayData, route: dataRoute});
    setReqSource(selectedSource);
    setReqModel(model);
    setReqModelDraft(model);
    setReqPurpose('all');
    setReqProtocol('all');
    resetRequests();
    setTab('requests');
  };
  const backToRanking = () => {
    if (!drill) return;
    setData(drill.data);
    setDataRoute(drill.route);
    setTab('rank');
    setDrill(null);
  };
  React.useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = tab === 'rank' ? rankScroll.current ?? 0 : 0;
    if (tab !== 'requests') rankScroll.current = null;
  }, [tab, route]);

  const runAction = React.useCallback(async (name: string, body: unknown, success: string) => {
    if (busy) return;
    setBusy(name);
    setError('');
    setMessage('');
    try {
      await apiRef.current('POST', ROOT + name, body);
      setMessage(success);
      setReloadTick((v) => v + 1);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  }, [busy]);

  const showIndex = displayData && tab !== 'rank' && tab !== 'speed' && tab !== 'quota' && tab !== 'requests' && (obj(displayData.progress ?? displayData.index) && Object.keys(obj(displayData.progress ?? displayData.index)).length > 0);

  return (
    <div className="cmc-statistics-panel" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', maxHeight: '100%', minWidth: 0, boxSizing: 'border-box' }}>
      <style>{css}</style>
      <header style={usageTitleStyles.bar}>
        <strong style={usageTitleStyles.title}>用量统计</strong>
        <span className="cmc-stat-updated" role="status" style={usageTitleStyles.summary}>
          {loading ? '正在读取…' : displayData?.refreshing ? '刷新中' : str(displayData?.updatedAt) ? `更新于 ${fmtClock(displayData!.updatedAt)}` : ''}
        </span>
        <span style={{flex:1}}/>
        {!isOverview && <button type="button" className="cmc-stat-icon-btn" aria-label="刷新用量统计" title="刷新用量统计" disabled={loading || Boolean(busy)} onClick={() => setReloadTick(v => v + 1)}><UsageRefreshIcon /></button>}
      </header>
      <div className="cmc-stat-tabs" role="tablist" aria-label="统计页签" onKeyDown={e => {
        const idx = TABS.findIndex(([id]) => id === section);
        const next = e.key === 'ArrowLeft' ? (idx + TABS.length - 1) % TABS.length : e.key === 'ArrowRight' ? (idx + 1) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
        if (next < 0) return;
        e.preventDefault();
        const button = e.currentTarget.querySelectorAll('button')[next];
        button.focus();
        button.click();
      }}>
        {TABS.map(([id,label]) => <button role="tab" key={id} type="button" id={'cmc-stat-tab-'+id} aria-controls="cmc-stat-body" aria-selected={id === section} tabIndex={id === section ? 0 : -1}
          onClick={() => {
            if (id === section) return;
            if (id === 'rank' && drill) { backToRanking(); return; }
            setDrill(null); setTab(id === 'analysis' ? 'speed' : id); setMessage('');
          }}>{label}</button>)}
      </div>
      <div style={{ flex: 'none', display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 16px', minWidth: 0, maxHeight: '45%', overflowY: 'auto' }}>
        {section === 'analysis' && <Seg label="分析类型" options={ANALYSIS} value={tab} onChange={setTab} />}
        {section === 'overview' && <Seg label="额度视图" options={[['overview', '当前额度'], ['quota', '历史趋势']]} value={tab} onChange={setTab} />}
        {drill && <div className="cmc-stat-rowline">
          <button type="button" className="cmc-stat-btn" onClick={backToRanking}>‹ 返回排行</button>
          <strong style={{overflowWrap:'anywhere'}}>{reqModel === 'all' ? '全部模型' : reqModel}</strong>
          <span className="cmc-stat-muted">{sourceLabel(reqSource)}</span>
        </div>}
        <div hidden={isOverview || isActivityView || tab === "requests"} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start', minWidth: 0 }}>
          {tab === 'tokens' || tab === 'rank' ? (
            <>
              <div style={{ flex: '1 1 307px', minWidth: 0, alignSelf: 'flex-end' }}><Seg label="时间范围" options={RANGES} value={range} onChange={v => { setRange(v); resetRequests(); }} /></div>
              <div style={{ flex: '1 1 110px', minWidth: 100 }}><Field label="来源" value={source} options={SOURCES} onChange={(v) => { setSource(v); resetTokenFilters(); }} /></div>
            </>
          ) : tab === 'requests' || isOverview ? null : tab === 'quota' ? (
            <div style={{ flex: '1 1 180px', minWidth: 0 }}><Seg label="配额时间" options={QUOTA_DAYS} value={quotaDays} onChange={setQuotaDays} /></div>
          ) : !isActivityView ? (
            <div style={{ flex: '1 1 100%', minWidth: 0 }}><Seg label="时间范围" options={RANGES} value={range} onChange={v => { setRange(v); resetRequests(); }} /></div>
          ) : null}
        </div>

        {range === 'custom' && section !== 'overview' && !isActivityView ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label className="cmc-stat-field">开始（电脑本地时间）<input type="datetime-local" value={from} onChange={(e) => { setFrom(e.target.value); resetRequests(); }} /></label>
            <label className="cmc-stat-field">结束<input type="datetime-local" value={to} onChange={(e) => { setTo(e.target.value); resetRequests(); }} /></label>
            {from && to && from > to ? <span className="cmc-stat-error">开始时间不能晚于结束时间</span> : null}
          </div>
        ) : null}

        {tab === 'requests' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ flex: '1 1 auto', minWidth: 0 }}><Seg label="请求时间范围" options={REQUEST_RANGES} value={range} onChange={(v) => { setRange(v); resetRequests(); }} /></div>
            <details key={drill ? 'drill' : 'direct'} open={!drill}>
              <summary style={{cursor:'pointer'}}>筛选调用</summary>
              <div style={{ display:'grid', gap:8, marginTop:8 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Field label="来源" value={reqSource} options={REQUEST_SOURCES} onChange={(v) => { setReqSource(v); resetRequests(); }} />
              <Field label="请求类型" value={reqPurpose} options={REQUEST_PURPOSES} onChange={(v) => { setReqPurpose(v); resetRequests(); }} />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Field label="协议" value={reqProtocol} options={REQUEST_PROTOCOLS} onChange={(v) => { setReqProtocol(v); resetRequests(); }} />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <Field label="模型" value={reqModel} options={[['all', '全部模型'], ...arr(displayData?.modelOptions).map((o) => [str(o.value), str(o.label) || str(o.value).split('::').pop() || str(o.value)] as [string, string]).filter(([v]) => v)]} onChange={(v) => { setReqModel(v); setReqModelDraft(v === 'all' ? '' : v); resetRequests(); }} />
              <label className="cmc-stat-field">模型 ID<input value={reqModelDraft} maxLength={300} placeholder="留空查看全部模型" onChange={(e) => setReqModelDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { setReqModel(reqModelDraft.trim() || 'all'); resetRequests(); } }} /></label>
              <button type="button" className="cmc-stat-btn" disabled={loading} onClick={() => { setReqModel(reqModelDraft.trim() || 'all'); resetRequests(); }}>查询模型</button>
            </div>
            {displayData?.modelOptionsTruncated === true ? <div className="cmc-stat-muted">模型候选过多已截断，可用模型 ID 直接查询。</div> : null}
              </div>
            </details>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                <RetentionSetting
                  api={api}
                  path={ROOT + 'request-retention'}
                  label="明细保留天数"
                  defaultDays={RETENTION_DEFAULT_DAYS}
                  hint="超过保留天数的明细将被清理；清理后只保留统计，扩大天数不能恢复已清理的明细。"
                  savedMessage={(days) => `明细保留天数已保存为 ${days} 天`}
                />
              </div>
              <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                <RetentionSetting
                  api={api}
                  path={ROOT + 'subagent-retention'}
                  label="子代理会话保留天数"
                  defaultDays={SUBAGENT_RETENTION_DEFAULT_DAYS}
                  hint="仅清理已结束的子代理会话；清理后，其用量归入原父会话的「已删除子代理」。"
                  savedMessage={(days) => `子代理会话保留天数已保存为 ${days} 天；仅清理已结束的子代理会话，其用量归入原父会话的「已删除子代理」。`}
                />
              </div>
            </div>
          </div>
        ) : null}

        {tab === 'speed' ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Field label="来源" value={speedSource} options={[['native', 'Codex 会话'], ['router', '工作台请求']]} onChange={(v) => { setSpeedSource(v); setSpeedModel('all'); setSpeedProvider('all'); }} />
            <Field label="模型" value={speedModel} options={serverOptions(obj(displayData?.options).model)} onChange={setSpeedModel} />
            {speedSource === 'router' ? <Field label="提供商" value={speedProvider} options={serverOptions(obj(displayData?.options).provider)} onChange={setSpeedProvider} /> : null}
          </div>
        ) : null}

        {isActivityView ? (
          <Field label="来源" value={source} options={SOURCES} onChange={(v) => { setSource(v); resetTokenFilters(); }} />
        ) : null}

        {tab === 'tokens' && source === 'codex' ? (
          <div className="cmc-stat-card" style={{ padding: '8px 12px' }}>
            <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((v) => !v)} style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, border: 0, background: 'transparent', color: 'inherit', padding: '2px 0', cursor: 'pointer', textAlign: 'left' }}>
              <span style={{ fontWeight: 600 }}>筛选</span>
              <span className="cmc-stat-muted" style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {(() => {
                  const active = [
                    tokenModel !== 'all' ? optLabel(serverOptions(tokenOptions.model), tokenModel) : '',
                    tokenTier !== 'all' ? optLabel(serverOptions(tokenOptions.tier).concat([['v:fast', 'Fast'], ['v:standard', '标准']]), tokenTier) : '',
                    tokenEffort !== 'all' ? optLabel(serverOptions(tokenOptions.effort), tokenEffort) : '',
                  ].filter(Boolean);
                  return active.length ? active.join(' · ') : '全部模型';
                })()}
              </span>
              <span aria-hidden="true">{filtersOpen ? '▴' : '▾'}</span>
            </button>
            {filtersOpen ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Field label="模型" value={tokenModel} options={serverOptions(tokenOptions.model)} onChange={setTokenModel} />
                  <Field label="服务等级" value={tokenTier} options={serverOptions(tokenOptions.tier).concat([['v:fast', 'Fast'], ['v:standard', '标准']])} onChange={setTokenTier} />
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  <Field label="推理强度" value={tokenEffort} options={serverOptions(tokenOptions.effort)} onChange={setTokenEffort} />
                  <button type="button" className="cmc-stat-btn" onClick={resetTokenFilters}>重置</button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {isQuota ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Field label="额度来源" value={quotaSource} options={QUOTA_SOURCES} onChange={(v) => { setQuotaSource(v); setQuotaAccount(''); }} />
            {quotaSource === 'codex' ? (
              <>
                <Field label="额度账号" value={quotaAccount} options={[['', '当前账号'], ...accounts]} onChange={setQuotaAccount} />
                {accountsError ? <div className="cmc-stat-error">{accountsError}</div> : null}
              </>
            ) : null}
          </div>
        ) : null}

      </div>

      <div id="cmc-stat-body" role="tabpanel" aria-labelledby={'cmc-stat-tab-'+section} ref={content} style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', display: 'flex', flexDirection: 'column', gap: 10, padding: isOverview ? 0 : '0 16px 16px', boxSizing: 'border-box', opacity: loading && displayData ? 0.55 : 1 }}>
        {error ? (
          <div className="cmc-stat-card" role="alert" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="cmc-stat-error" style={{ flex: '1 1 auto', minWidth: 0 }}>{error}</span>
            <button type="button" className="cmc-stat-btn" disabled={loading} onClick={() => setReloadTick((v) => v + 1)}>重试</button>
          </div>
        ) : null}
        {message ? <div className="cmc-stat-ok" role="status">{message}</div> : null}

        {(tab === 'rank' && displayData || drill) && (
          <div hidden={tab !== 'rank'}>
            <ModelRanking data={drill?.data ?? displayData} source={source} onCalls={openCalls} tpsIndex={tpsIndex} />
          </div>
        )}
        {isOverview ? quotaOverview : !displayData && error ? null : !displayData ? (
          <div className="cmc-stat-card" role="status" aria-label="正在读取">
            <div className="cmc-stat-muted">正在读取所选范围…</div>
          </div>
        ) : tab === 'rank' ? null : tab === 'tokens' ? (
          <TokensSection data={displayData} source={source} range={range} hourlySameDay={hourlySameDay} routeKey={route || ''} />
        ) : tab === 'requests' ? (
          <>
            <div className="cmc-stat-rowline">
              <span style={{ fontWeight: 600, flex: '1 1 auto' }}>请求记录</span>
              {loading ? <span className="cmc-stat-muted">正在读取</span> : null}
            </div>
            {arr(displayData.coverage).some((r) => r.available === false) ? (
              <div className="cmc-stat-muted">暂时无法读取 {arr(displayData.coverage).filter((r) => r.available === false).map((r) => sourceLabel(str(r.source))).join('、')}</div>
            ) : null}
            {!arr(displayData.rows).length && !loading ? <div className="cmc-stat-card"><div className="cmc-stat-muted">当前范围暂无请求记录</div></div> : null}
            {arr(displayData.rows).map((row, i) => <RequestCard key={`${str(row.id) || i}`} row={row} />)}
            <div className="cmc-stat-rowline" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="cmc-stat-btn" disabled={loading || cursors.length <= 1} onClick={() => setCursors((c) => c.slice(0, -1))}>上一页</button>
              <span className="cmc-stat-muted">第 {cursors.length} 页</span>
              <button type="button" className="cmc-stat-btn" disabled={loading || displayData.hasMore !== true || !str(displayData.nextCursor)} onClick={() => setCursors((c) => [...c, str(displayData.nextCursor)])}>下一页</button>
            </div>
          </>
        ) : tab === 'speed' ? (
          <SpeedSection data={displayData} />
        ) : isQuota ? (
          quotaSource === 'codex'
            ? <QuotaCodexSection data={displayData} busy={Boolean(busy)} onAuto={(enabled) => void runAction('quota/auto', { enabled }, enabled ? '已开启每 5 分钟自动采样' : '已关闭自动采样')} onRefresh={() => void runAction('quota/refresh', {}, '已刷新当前登录账号额度')} />
            : <QuotaUnifiedSection data={displayData} sourceId={quotaSource} days={quotaDays} busy={Boolean(busy)} onRefresh={() => void runAction('quotas/refresh', { source: quotaSource }, `已刷新 ${QUOTA_SOURCES.find(([v]) => v === quotaSource)?.[1] || quotaSource} 额度`)} />
        ) : (
          <ActivitySection data={displayData} view={tab} />
        )}

        {showIndex ? (
          <IndexCard data={displayData} busy={Boolean(busy)} onAction={(action) => void runAction('index', { action }, action === 'pause' ? '正在暂停统计索引' : '已请求更新统计索引')} />
        ) : null}
      </div>
    </div>
  );
}

export default Statistics;
