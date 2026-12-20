// @cmc/usage — 额度总览侧栏内容（UsagePanel）。
//
// 布局与格式化规则迁移自本机 25818 前端（~/.codex/tools/local-console/dist，只读参照）：
// - accounts-tiles.css 的 .acct-grid/.acct-card/.acct-avatar/.acct-badge/.acct-quotas/
//   .acct-qitem/.acct-qhead/.acct-qmeter/.acct-qreset/.acct-actions/.acct-btn 与按服务
//   强调色卡片左缘色条，及 accounts-tiles.js cardHtml/accentOf 的实际结构；
// - console-management-client.js 的 quotaTone/quotaToneLabel 分档（≤5 危险、≤25 偏低、
//   其余充足，未知/已耗尽单独文案）与 formatShortTime/formatRelativeTime/windowLabel 纯规则。
// 迁移为 React 版并全部限定在 .cmc-usage-panel 作用域，颜色映射到宿主 --dsw-alias-*
// 变量继承浅/暗色，不嵌 iframe、不引入全局样式：紧凑标题栏（15px 600、刷新/全屏图标
// 带可访问名）保留宿主全屏契约，额度池单列/双列与卡片网格改由容器查询驱动以适应
// 320px 窄栏与全屏宽屏；余量用原生 <progress> 轨道按分档着色，重置时间单独成行。
// DSH 投影（client.tsx normalizeQuota）未保留 estimate / durationMins /
// 单账户 updatedAt / checkedAt：估算行不虚构，windowLabel 按 name 正则走
// Web 无 durationMins 时的同名路径，脚注相对时间用面板级 updatedAt。
//
// 受控展示组件：宿主传入 sources / updatedAt / error / notice 与刷新回调。
import * as React from 'react';

export type QuotaWindow = {
  name: string;
  remainingPercent: number | null;
  resetsAt: string;
  detail: string;
};

export type QuotaAccount = {
  name: string;
  active: boolean;
  stale: boolean;
  error: string;
  windows: QuotaWindow[];
};

export type QuotaSource = {
  source: string;
  label: string;
  enabled: boolean;
  supported: boolean;
  refreshing: boolean;
  error: string;
  accounts: QuotaAccount[];
};

export type UsagePanelProps = {
  /** 未传（undefined）视为尚未读到数据；空数组视为已读到但暂无额度。 */
  sources?: QuotaSource[];
  /** 采样时间：ISO 字符串或任意可读文本，ISO 由本组件按 Web 规则格式化。 */
  updatedAt?: string;
  error?: string;
  notice?: string;
  /** 自身读取/刷新请求在途（宿主 load/refreshAll 进行中）：禁用按钮防重复；已有 sources 时继续呈现已有内容。 */
  loading?: boolean;
  /** 触发一次全部来源刷新（原 POST quota-overview/refresh {source:'all'}）。 */
  onRefreshAll?: () => void;
  /** 重新读取当前投影（不触发上游刷新）。 */
  onRefresh?: () => void;
  className?: string;
};

// ---- Web 纯格式化规则移植（console-management-client.js）----

/** 同年 MM/DD HH:mm、跨年带 YYYY/MM/DD HH:mm；无效/早于2020 返回「—」。 */
function formatShortTime(value: string): string {
  if (!value) return '—';
  const date = new Date(value);
  const ts = date.getTime();
  if (Number.isNaN(ts) || ts < Date.UTC(2020, 0, 1)) return '—';
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleString('zh-CN', sameYear
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 刚刚 / X 分钟前 / X 小时前 / X 天前；超过30天回退绝对短时间；无效返回空。 */
function formatRelativeTime(value: string): string {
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

/** Web windowLabel 的无 durationMins 路径：按名称正则给短标签。 */
function windowShortLabel(name: string): string {
  const text = String(name || '');
  if (/^5\s*(h|小时)|5\s*小时额度/i.test(text)) return '5 小时';
  if (/^7\s*(d|天)|weekly|每周额度|7\s*天/i.test(text)) return /3p|claude|gpt/i.test(text) ? 'Claude/GPT 周' : '7 天';
  if (/month|30\s*(d|天)/i.test(text)) return '本月';
  if (/day|24\s*h|今日/i.test(text)) return '今日';
  return text || '额度';
}

/** Web accountName：取「 · 」末段、邮箱取 @ 前、超过16字截断加省略号。 */
function accountShortName(name: string): string {
  const raw = String(name || '');
  const tail = raw.includes(' · ') ? raw.split(' · ').pop() || '' : raw;
  const short = tail.includes('@') ? tail.split('@')[0] : tail;
  return short.length > 16 ? `${short.slice(0, 15)}…` : short;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function hasFinitePercent(quotaWindow: QuotaWindow): boolean {
  return typeof quotaWindow.remainingPercent === 'number' && Number.isFinite(quotaWindow.remainingPercent);
}

/** Web 瓷砖口径：有限百分比按剩余升序在前，无百分比窗口排后（DSH 展开区保留显示）。 */
function sortedWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const finite = windows.filter(hasFinitePercent)
    .sort((a, b) => Number(a.remainingPercent) - Number(b.remainingPercent));
  const rest = windows.filter((w) => !hasFinitePercent(w));
  return [...finite, ...rest];
}

// ---- 额度轨道分档（迁移自本机 25818 前端 console-management-client.js quotaTone/quotaToneLabel）----
type QuotaTone = 'ok' | 'warn' | 'danger' | 'muted';
export function quotaTone(percent: number | null): QuotaTone {
  if (percent == null || !Number.isFinite(Number(percent))) return 'muted';
  const n = Number(percent);
  if (n <= 5) return 'danger';
  if (n <= 25) return 'warn';
  return 'ok';
}
export function quotaToneLabel(tone: QuotaTone, percent: number | null): string {
  if (tone === 'muted') return '未知';
  const n = Number(percent);
  if (Number.isFinite(n) && n <= 0) return '已耗尽';
  return tone === 'danger' ? '即将耗尽' : tone === 'warn' ? '偏低' : '充足';
}

// ---- 标题栏图标（照搬 huddle HuddleRefreshIcon 的 SVG 路径，装饰用途，按钮 aria-label 给可达名）----
export function UsageRefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 3v5h-5" />
    </svg>
  );
}
/** 账号展示名：UUID/裸长标识不直显（工具界面不展示裸 UUID），回退为通用称呼。 */
function looksLikeBareId(name: string): boolean {
  const text = String(name || '').trim();
  return /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(text) || /^[0-9a-f]{32,}$/i.test(text);
}
function displayAccountName(name: string): string {
  return looksLikeBareId(name) ? '其他账号' : name;
}

// ---- 视觉标准照搬 huddle（desktop/dsh-app/plugins-src/@cmc/huddle/src/client.tsx RIGHT_PANEL_CSS + styles）：
// 标题栏 topBar(8px 16px padding、极细下边线、15px/600 标题+灰色摘要、右侧 28px 描边图标按钮)、
// 工作行 work-card（主题面板底、1px 极细边、12px 圆角、12px 14px 内边距、主标题 14px/600、
// 状态 pill[data-state] 颜色+形状双编码、动作行、灰色元信息行）、空状态与焦点圈。
// 全部限定在 .cmc-usage-panel 作用域并走 --dsw-alias-* 主题变量；宿主全局 button 样式
// 由这里的 font:inherit + 各按钮显式规格覆盖。保留上一轮迁移的额度轨道结构
// （.acct-qitem/.acct-qhead/.acct-qmeter/.acct-qreset 与 ≤5/≤25 分档），
// 仅去掉灰底池与强调色粗边，池改为卡内分隔线下的无底色网格；
// 原 accounts 页 @media 520px 单列改由卡片容器查询驱动，网格下限兜住 320px 窄栏。 ----
const usageCss = [
  '.cmc-usage-panel button{font:inherit}',
  '.cmc-usage-panel .cmc-usage-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(290px,100%),1fr));gap:8px;align-items:stretch}',
  '.cmc-usage-panel .cmc-usage-work-card{display:flex;flex-direction:column;width:100%;min-width:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35));border-radius:12px;background:var(--dsw-alias-fill-l1, Canvas);color:inherit;font:inherit;font-size:13px;line-height:1.5;box-sizing:border-box;container-type:inline-size;container-name:cmc-usage-card}',
  '.cmc-usage-panel .cmc-usage-work-card.is-disabled{opacity:.64}',
  '.cmc-usage-panel .cmc-usage-work-title{display:block;margin:0;font-size:14px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}',
  '.cmc-usage-panel .cmc-usage-work-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-top:6px;min-width:0}',
  '.cmc-usage-panel .cmc-usage-work-progress{flex:1 1 150px;min-width:0;font-size:12.5px;line-height:1.5;overflow-wrap:anywhere}',
  '.cmc-usage-panel .cmc-usage-work-time{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary, inherit);font-variant-numeric:tabular-nums;white-space:nowrap}',
  '.cmc-usage-panel .cmc-usage-work-note{display:block;margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary, inherit);overflow-wrap:anywhere}',
  '.cmc-usage-panel .cmc-usage-work-note.is-danger{color:var(--dsw-alias-state-error-primary,#d1242f)}',
  '.cmc-usage-panel .cmc-usage-state{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid transparent;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;white-space:nowrap;flex:none}',
  '.cmc-usage-panel .cmc-usage-state::before{flex:none;font-weight:700;line-height:1}',
  '.cmc-usage-panel .cmc-usage-state[data-state="running"]::before,.cmc-usage-panel .cmc-usage-state[data-state="pending"]::before{content:"";width:.5em;height:.5em;border-radius:50%;background:currentColor}',
  '.cmc-usage-panel .cmc-usage-state[data-state="running"]{color:var(--dsw-alias-state-success-primary,#238636)}',
  '.cmc-usage-panel .cmc-usage-state[data-state="waiting_approval"]{color:#855300;border-color:color-mix(in srgb,#855300 40%,transparent);background:color-mix(in srgb,#855300 10%,transparent)}',
  '.cmc-usage-panel .cmc-usage-state[data-state="waiting_approval"]::before{content:"!"}',
  '.cmc-usage-panel .cmc-usage-state[data-state="failed"]{color:var(--dsw-alias-state-error-primary,#d1242f);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 8%,transparent)}',
  '.cmc-usage-panel .cmc-usage-state[data-state="failed"]::before{content:"×"}',
  '.cmc-usage-panel .cmc-usage-state[data-state="cancelled"]::before{content:"■"}',
  '.cmc-usage-panel .cmc-usage-chip{padding:2px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-fill-l2,rgba(128,128,128,.18)) 60%,transparent);color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;white-space:nowrap;flex:none}',
  '.cmc-usage-panel .acct-quotas{display:grid;grid-template-columns:minmax(0,1fr);gap:10px 16px;margin-top:10px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))}',
  '@container cmc-usage-card (min-width: 360px){.cmc-usage-panel .acct-quotas{grid-template-columns:repeat(2,minmax(0,1fr))}}',
  '.cmc-usage-panel .acct-qitem{display:flex;flex-direction:column;gap:6px;min-width:0}',
  '.cmc-usage-panel .acct-qhead{display:flex;align-items:baseline;justify-content:space-between;gap:6px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary, inherit)}',
  '.cmc-usage-panel .acct-qhead>span{min-width:0;overflow-wrap:anywhere}',
  '.cmc-usage-panel .acct-qhead>b{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary, inherit);font-weight:650}',
  '.cmc-usage-panel .acct-qitem.is-warn .acct-qhead>b{color:#855300}',
  '.cmc-usage-panel .acct-qitem.is-danger .acct-qhead>b{color:var(--dsw-alias-state-error-primary,#d1242f)}',
  '.cmc-usage-panel .acct-qmeter{appearance:none;-webkit-appearance:none;display:block;width:100%;height:5px;border:0;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.25));overflow:hidden}',
  '.cmc-usage-panel .acct-qmeter::-webkit-progress-bar{background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.25));border-radius:999px}',
  '.cmc-usage-panel .acct-qmeter::-webkit-progress-value{background:var(--dsw-alias-state-success-primary,#2da44e);border-radius:999px}',
  '.cmc-usage-panel .acct-qmeter::-moz-progress-bar{background:var(--dsw-alias-state-success-primary,#2da44e);border-radius:999px}',
  '.cmc-usage-panel .acct-qitem.is-warn .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qitem.is-warn .acct-qmeter::-moz-progress-bar{background:#855300}',
  '.cmc-usage-panel .acct-qitem.is-danger .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qitem.is-danger .acct-qmeter::-moz-progress-bar{background:var(--dsw-alias-state-error-primary,#d1242f)}',
  '.cmc-usage-panel .acct-qitem.is-muted .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qitem.is-muted .acct-qmeter::-moz-progress-bar{background:var(--dsw-alias-border-l1, rgba(128,128,128,.4))}',
  '.cmc-usage-panel .acct-qreset{font-size:11px;line-height:1.35;color:var(--dsw-alias-label-tertiary, inherit);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
  '.cmc-usage-panel .cmc-usage-subhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:10px;min-width:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary, inherit)}',
  '.cmc-usage-panel .cmc-usage-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:10px;min-width:0}',
  '.cmc-usage-panel .cmc-usage-empty{padding:32px 16px;color:var(--dsw-alias-label-tertiary, inherit);text-align:center;overflow-wrap:anywhere;font-size:13px}',
  '.cmc-usage-panel .cmc-usage-btn{font-size:12px;padding:4px 8px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4));background:transparent;color:inherit;flex:none;line-height:18px;white-space:nowrap}',
  '.cmc-usage-panel .cmc-usage-icon-btn{font-size:12px;padding:4px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4));background:transparent;color:inherit;flex:none;line-height:18px;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;box-sizing:border-box}',
  '.cmc-usage-panel button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-fill-l2,rgba(128,128,128,.18)) 55%,var(--dsw-alias-fill-l1,transparent))}',
  '.cmc-usage-panel button:focus-visible{outline:2px solid var(--dsw-alias-state-info-primary,#2563eb);outline-offset:2px}',
  '.cmc-usage-panel button:disabled{opacity:.55;cursor:default}',
  '.cmc-usage-panel .cmc-usage-skeleton .acct-qreset{opacity:.6}',
  '@container cmc-usage-right (max-width: 480px){.cmc-usage-panel .cmc-usage-summary{display:none !important}.cmc-usage-panel .cmc-usage-work-card{padding:10px 12px}}',
  '@media (forced-colors: active){.cmc-usage-panel .cmc-usage-work-card,.cmc-usage-panel .cmc-usage-state,.cmc-usage-panel .cmc-usage-chip{border:1px solid CanvasText}.cmc-usage-panel .acct-qmeter{border:1px solid CanvasText;forced-color-adjust:none}.cmc-usage-panel .acct-qmeter::-webkit-progress-value,.cmc-usage-panel .acct-qmeter::-moz-progress-bar{background:Highlight}.cmc-usage-panel :focus-visible{outline-color:Highlight}}',
].join('');


const styles: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex', flexDirection: 'column', width: '100%', height: '100%', maxHeight: '100%',
    minWidth: 0, boxSizing: 'border-box', fontSize: '13px', lineHeight: '20px',
    color: 'var(--dsw-alias-label-primary, inherit)',
  },
  // 照搬 huddle topBar：8px 16px 内边距、极细下边线、禁止换行，窄于 480px 时摘要由容器查询隐藏。
  titleBar: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 16px', flexWrap: 'nowrap',
    overflow: 'hidden', minWidth: 0, boxSizing: 'border-box',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none',
  },
  title: { fontSize: '15px', fontWeight: 600, lineHeight: '20px', whiteSpace: 'nowrap', flex: 'none' },
  summary: {
    color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px',
    flex: 'none', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0,
  },
  body: {
    flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden',
    display: 'flex', flexDirection: 'column', gap: '8px', padding: '8px 16px', boxSizing: 'border-box',
  },
  error: {
    flex: 'none', overflowWrap: 'anywhere', marginTop: '8px', fontSize: '12px', lineHeight: '16px',
    color: 'var(--dsw-alias-state-error-primary, #d1242f)',
  },
  notice: {
    flex: 'none', marginTop: '8px', overflowWrap: 'anywhere', fontSize: '12px', lineHeight: '16px',
    color: 'var(--dsw-alias-label-secondary, inherit)',
  },
};

/**
 * 额度池单项（迁移自 accounts-tiles.js cardHtml 的 quotaHtml 片段）：
 * .acct-qitem.is-{tone} > .acct-qhead(标签 + 百分比·分档文案) + progress.acct-qmeter + .acct-qreset。
 * 分档与 toneText 取 console-management-client.js 的 quotaTone/quotaToneLabel（≤5 危险、≤25 偏低）。
 */
function QuotaItem({ quotaWindow }: { quotaWindow: QuotaWindow }) {
  const hasPercent = hasFinitePercent(quotaWindow);
  const pct = hasPercent ? clampPercent(Number(quotaWindow.remainingPercent)) : null;
  const tone = quotaTone(pct);
  const label = windowShortLabel(quotaWindow.name);
  const resetText = quotaWindow.resetsAt ? formatShortTime(quotaWindow.resetsAt) : '';
  const meta = [resetText && resetText !== '—' ? `重置 ${resetText}` : '', quotaWindow.detail].filter(Boolean).join(' · ');

  return (
    <div className={`acct-qitem is-${tone}`}>
      <div className="acct-qhead">
        <span title={quotaWindow.name}>{label}</span>
        <b>{pct != null ? `${Math.round(pct)}% · ${quotaToneLabel(tone, pct)}` : '— · 未知'}</b>
      </div>
      <progress className="acct-qmeter" max={100} value={pct ?? 0} aria-label={`${label}剩余`} />
      {meta ? <div className="acct-qreset" title="额度重置时间">{meta}</div> : null}
    </div>
  );
}

/** 展开区其余账号：小节标题 + 该账号自己的额度池（与主账号池同结构）。 */
function AccountPool({ account }: { account: QuotaAccount }) {
  const displayName = displayAccountName(account.name);
  return (
    <>
      <div className="cmc-usage-subhead">
        <span title={looksLikeBareId(account.name) ? undefined : account.name}>{displayName}</span>
        {account.active ? <span className="cmc-usage-chip">当前账号</span> : null}
        {account.stale ? <span className="cmc-usage-chip">已过期快照</span> : null}
      </div>
      {account.windows.length ? (
        <div className="acct-quotas">
          {sortedWindows(account.windows).map((w, j) => (
            <QuotaItem key={`${w.name}-${j}`} quotaWindow={w} />
          ))}
        </div>
      ) : <div className="cmc-usage-work-note">暂无额度窗口</div>}
      {account.error ? <div className="cmc-usage-work-note is-danger">{account.error}</div> : null}
    </>
  );
}

function SourceTile({
  source, updatedAt, expanded, onToggle,
}: {
  source: QuotaSource;
  updatedAt: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const accounts = source.accounts;
  const primaryIndex = accounts.length ? Math.max(0, accounts.findIndex((a) => a.active)) : -1;
  const primary = primaryIndex >= 0 ? accounts[primaryIndex] : undefined;
  const others = primary ? accounts.filter((_, i) => i !== primaryIndex) : [];

  const finite = primary ? primary.windows.filter(hasFinitePercent)
    .sort((a, b) => Number(a.remainingPercent) - Number(b.remainingPercent)) : [];
  const ordered = primary ? sortedWindows(primary.windows) : [];
  const shown = finite.length ? finite.slice(0, 2) : ordered.slice(0, 2);
  const shownSet = new Set(shown);
  const extraPrimary = ordered.filter((w) => !shownSet.has(w));
  const hiddenCount = extraPrimary.length + others.reduce((n, a) => n + 1 + a.windows.length, 0);

  const poolWindows = expanded ? [...shown, ...extraPrimary] : shown;
  const primaryName = primary ? displayAccountName(primary.name) : '';
  const actionText = primary
    ? [primaryName ? accountShortName(primaryName) : '', primary.active ? '当前账号' : ''].filter(Boolean).join(' · ')
    : '暂无账户';
  const noteParts = [
    primary?.stale ? '已过期快照' : '',
    !source.enabled ? '已停用' : '',
    !source.supported ? '不支持刷新' : '',
  ].filter(Boolean);

  return (
    <article className={`cmc-usage-work-card${source.enabled ? '' : ' is-disabled'}`}>
      <span className="cmc-usage-work-title" title={source.label}>{source.label}</span>
      <span className="cmc-usage-work-meta">
        {source.refreshing ? <span className="cmc-usage-state" data-state="running">刷新中…</span> : null}
        {primary?.stale ? <span className="cmc-usage-state" data-state="waiting_approval">已过期快照</span> : null}
        {!source.enabled ? <span className="cmc-usage-state" data-state="cancelled">已停用</span> : null}
        {actionText ? <span className="cmc-usage-work-progress">{actionText}</span> : null}
        {formatRelativeTime(updatedAt) ? <span className="cmc-usage-work-time">{formatRelativeTime(updatedAt)}</span> : null}
      </span>
      {noteParts.length ? <span className="cmc-usage-work-note">{noteParts.join(' · ')}</span> : null}
      {source.error ? <span className="cmc-usage-work-note is-danger">{source.error}</span> : null}
      {primary ? (
        <>
          {poolWindows.length ? (
            <div className="acct-quotas">
              {poolWindows.map((w, j) => (
                <QuotaItem key={`${w.name}-${j}`} quotaWindow={w} />
              ))}
            </div>
          ) : <div className="cmc-usage-work-note">暂无额度窗口</div>}
          {primary.error ? <div className="cmc-usage-work-note is-danger">{primary.error}</div> : null}
          {expanded ? others.map((account, i) => (
            <AccountPool key={`${account.name}-${i}`} account={account} />
          )) : null}
        </>
      ) : !source.error ? <div className="cmc-usage-work-note">暂无账户</div> : null}
      {hiddenCount > 0 ? (
        <div className="cmc-usage-actions">
          <span style={{ flex: '1 1 auto' }} />
          <button type="button" className="cmc-usage-btn" aria-expanded={expanded} onClick={onToggle}>
            {expanded ? '收起' : `展开其余 ${hiddenCount} 个`}
          </button>
        </div>
      ) : null}
    </article>
  );
}

/** 未就绪骨架：读取中卡片（窄栏只渲染一张），结构与真实卡一致避免跳动。 */
function SkeletonTile() {
  return (
    <article className="cmc-usage-work-card cmc-usage-skeleton" role="status" aria-label="正在读取">
      <span className="cmc-usage-work-title">读取中</span>
      <span className="cmc-usage-work-meta">
        <span className="cmc-usage-work-progress">—</span>
      </span>
      <div className="acct-quotas">
        {[0, 1].map((i) => (
          <div className="acct-qitem is-muted" key={i}>
            <div className="acct-qhead"><span>—</span><b>—</b></div>
            <progress className="acct-qmeter" max={100} value={35} style={{ opacity: 0.45 }} />
            <div className="acct-qreset">—</div>
          </div>
        ))}
      </div>
    </article>
  );
}

export function UsagePanel({
  sources,
  updatedAt = '',
  error = '',
  notice = '',
  loading = false,
  onRefreshAll,
  onRefresh,
  className = '',
}: UsagePanelProps) {
  const list = sources ?? [];
  const sampledShort = formatShortTime(updatedAt);
  const sampledAt = !updatedAt ? '' : sampledShort === '—' ? updatedAt.trim() : sampledShort;
  // 已有内容时不因刷新在途整片替换；仅首次无数据且无错误时显示读取中骨架，首次失败只呈现错误。
  const hasSources = sources !== undefined;
  const showReading = !hasSources && !error;
  // 手工刷新只防自身请求重复；刷新全部在自身在途或服务端刷新中时禁用。
  const refreshingAll = loading || list.some((source) => source.refreshing);
  const [expandedMap, setExpandedMap] = React.useState<Record<string, boolean>>({});

  return (
    <div className={`cmc-usage-panel${className ? ` ${className}` : ''}`} style={styles.root}>
      <style>{usageCss}</style>
      <div style={styles.titleBar}>
        <span style={styles.title}>额度总览</span>
        <span className="cmc-usage-summary" style={styles.summary}>
          {sampledAt ? `更新于 ${sampledAt}` : list.length ? `${list.length} 个来源` : ''}
        </span>
        <span style={{ flex: '1 1 auto', minWidth: '0' }} />
        {onRefreshAll ? (
          <button type="button" className="cmc-usage-btn" disabled={refreshingAll} onClick={onRefreshAll}>
            刷新所有额度
          </button>
        ) : null}
        {onRefresh ? (
          <button
            type="button"
            className="cmc-usage-icon-btn"
            aria-label="刷新额度"
            title="刷新额度"
            disabled={loading}
            onClick={onRefresh}
          ><UsageRefreshIcon /></button>
        ) : null}
      </div>
      <div style={styles.body}>
        {showReading ? (
          <div className="cmc-usage-grid"><SkeletonTile /></div>
        ) : !hasSources ? null : list.length ? (
          <div className="cmc-usage-grid">
            {list.map((source, i) => {
              const key = `${source.source || source.label}-${i}`;
              return (
                <SourceTile
                  key={key}
                  source={source}
                  updatedAt={updatedAt}
                  expanded={expandedMap[key] === true}
                  onToggle={() => setExpandedMap((prev) => ({ ...prev, [key]: !prev[key] }))}
                />
              );
            })}
          </div>
        ) : (
          <p className="cmc-usage-empty">暂无额度数据</p>
        )}
      </div>
      {notice ? <div style={styles.notice} role="status">{notice}</div> : null}
      {error ? <div style={styles.error} role="alert">{error}</div> : null}
    </div>
  );
}

export const usageTitleStyles = { bar: styles.titleBar, title: styles.title, summary: styles.summary };
export default UsagePanel;
