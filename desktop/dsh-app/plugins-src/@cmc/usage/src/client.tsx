import { hostBus } from '../../../../host-bus'
// 用量统计与额度共用一个原生页签。保留旧额度页签类型供宿主恢复已打开的工作区。
// 数据层留在本文件：容器组件 QuotaTabBody 拉取网关 console-management
// 的 quota-overview 投影（桌面端经 preload 的 dshChat.api 走 main 精确
// 白名单，token 不进 renderer；浏览器走同源 fetch + cmc.token），把
// sources/updatedAt/error/notice/loading 与刷新回调传给受控展示组件
// UsagePanel（./UsagePanel）。网关离线只在本页签内提示，不阻塞单聊。
//
// 刷新终态：POST quota-overview/refresh 只启动上游刷新，紧随的 GET 若
// 仍返回 refreshing=true，容器按 3s 延迟轮询确认（仅页签活动且浏览器
// 未隐藏时），到达上限或读错即停并恢复手工刷新按钮，不无限轮询。
//
// 右栏几何按宿主契约：push 模式 pane 宽度由 ui-layout 持有（首开默认
// viewport 45%、拖拽后保留，openTab placement 无宽度选项），与原生页签
// 同几何；正文左右 16px 内边距按协作台标准下沉到标题栏/列表区自身（外壳不加内边距）。
//
// 无会话生命周期按宿主契约：sidebarRight.openTab 作用于当前在屏会话
// （mounted）。空白新会话页在宿主里已有空会话进入主视图，mounted 有值，
// 可直接打开；真正没有任何会话在屏时 openTab 抛错，本插件只记录日志并
// 返回失败，不自制浮层兜底（与 @cmc/file-preview 无挂载会话时 ack
// 失败、保持原生点击语义的失败模式一致）。
import * as React from 'react';
import { UsagePanel } from './UsagePanel';
import { Statistics } from './Statistics';
import type { QuotaSource } from './UsagePanel';

const REQUEST_TIMEOUT_MS = 15000;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 原生页签类型的注册 id（插槽键控键，与 definition.id 一致）。 */
const QUOTA_TAB_ID = '@cmc/usage/quota';
/** 原生页签类型 kind：openTab 以此命名，记录地址 sidebar://cmcQuota。 */
const QUOTA_TAB_KIND = 'cmcQuota';
const QUOTA_TAB_TITLE = '额度总览';
const STATS_TAB = { id: '@cmc/usage/statistics', kind: 'cmcStatistics', priority: 'extension', title: () => '用量统计' };
const QUOTA_PANEL_KIND = 'quota';
const QUOTA_OPEN_RIGHT_EVENT = 'cmc-usage:open-right';

function errorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return '网关离线，额度暂时读不到；单聊不受影响';
  }
  return message ? message.slice(0, 200) : '读取失败';
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('网关请求超时')), ms); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

async function usageApi(method: string, path: string, body?: unknown): Promise<any> {
  return requestApi(method, '/api/console-management/' + path, body);
}

async function requestApi(method: string, full: string, body?: unknown): Promise<any> {
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (bridge && typeof bridge.api === 'function') {
    const pending = body === undefined ? bridge.api(method, full) : bridge.api(method, full, body);
    return withTimeout(pending, full.startsWith('/api/mobile-management/statistics/') ? 35000 : REQUEST_TIMEOUT_MS);
  }
  const headers: Record<string, string> = {};
  try {
    const token = window.localStorage?.getItem('cmc.token') || '';
    if (token) headers.Authorization = 'Bearer ' + token;
  } catch { /* 无 token 时服务端拒绝 */ }
  const init: RequestInit = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await window.fetch(full, init);
  let data: any = null;
  try { data = await response.json(); } catch { /* 非 JSON 按失败处理 */ }
  if (!response.ok) {
    const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
    throw new Error(message || `请求失败（${response.status}）`);
  }
  return data;
}

async function usageGet(path: string): Promise<any> {
  return usageApi('GET', path);
}

function normalizeQuota(payload: any): { sources: QuotaSource[]; updatedAt: string } {
  const sources = (Array.isArray(payload?.sources) ? payload.sources : []).map((row: any) => ({
    source: str(row?.source || row?.sourceId || row?.id),
    label: str(row?.label || row?.name || row?.source || row?.sourceId) || '额度',
    enabled: row?.enabled !== false,
    supported: row?.supported !== false,
    refreshing: row?.refreshing === true,
    error: str(row?.error || ''),
    accounts: (Array.isArray(row?.accounts) ? row.accounts : []).map((account: any) => ({
      name: str(account?.label || account?.name || account?.email || account?.id) || '账户',
      active: account?.active === true,
      stale: account?.stale === true,
      error: str(account?.error || account?.reason || ''),
      windows: (Array.isArray(account?.windows) ? account.windows : []).map((w: any) => ({
        name: str(w?.name || w?.window || w?.label) || '窗口',
        remainingPercent: typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) ? w.remainingPercent : null,
        resetsAt: str(w?.resetsAt || w?.reset_at || ''),
        detail: str(w?.detail || ''),
      })),
    })),
  }));
  return { sources, updatedAt: str(payload?.updatedAt || '') };
}

interface QuotaTabDefinition {
  id: string;
  kind: string;
  priority: string;
  title: (address: string) => string;
}

/** 额度页的原生页签类型定义：只声明 kind/id/title，走 openTab 页签路径，不占用 file 资源路由。 */
function quotaTabDefinition(): QuotaTabDefinition {
  return {
    id: QUOTA_TAB_ID,
    kind: QUOTA_TAB_KIND,
    priority: 'extension',
    title: () => QUOTA_TAB_TITLE,
  };
}

interface SidebarRightLike {
  openTab?: (kind: string, options?: Record<string, unknown>) => void;
  mounted?: { getSnapshot?: () => string | undefined };
}

interface UsagePluginCtx {
  slots?: {
    inject: (name: string, factory: () => unknown) => unknown;
    register: (options: Record<string, unknown>, component: unknown) => unknown;
  };
  sidebarRight?: SidebarRightLike;
  sidebarRightTabs?: { register: (definition: QuotaTabDefinition) => unknown };
  effect?: (fn: () => unknown, label?: string) => unknown;
}

/**
 * 两个入口共用的打开动作：经宿主原生导航开/聚焦额度页签。
 * 无会话在屏时宿主 openTab 抛错，这里记录后返回 false，不开自制浮层。
 */
let initialPage = 'tokens';
function openQuotaTab(ctx: UsagePluginCtx): boolean {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== 'function') return false;
    initialPage = 'overview';
    ctx.sidebarRight.openTab(STATS_TAB.kind);
    window.dispatchEvent(new CustomEvent('cmc-usage:show-quota'));
    return true;
  } catch (error) {
    console.error('[cmc-usage] 打开额度总览失败：', error);
    return false;
  }
}

/** 打开右侧面板的窗口事件：页脚入口与 apply 的中继共用，翻译成原生 openTab。 */
function openQuotaRightPanel(): void {
  window.dispatchEvent(new CustomEvent(QUOTA_OPEN_RIGHT_EVENT));
}

const QUOTA_PANEL_CSS = `
.cmc-usage-right { container-type: inline-size; container-name: cmc-usage-right; }
.cmc-usage-right button, .cmc-usage-right input, .cmc-usage-right select { min-height: 24px; }
.cmc-usage-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
`;

function effectOrRun(ctx: UsagePluginCtx, fn: () => unknown, label: string): void {
  if (typeof ctx.effect === 'function') ctx.effect(fn, label);
  else fn();
}

interface TabInfoLike {
  tab?: {
    visible?: boolean;
    actions?: {
      bindCommands?: (commands: { refresh?: () => void }) => (() => void) | void;
    };
  };
}

/** 刷新确认轮询间隔：POST 只启动刷新，轮询 GET 直到 refreshing 结束。 */
const POLL_INTERVAL_MS = 3000;
/** 轮询确认上限：约 60 秒后停走终态，避免无服务端终态时无限请求。 */
const POLL_MAX_ATTEMPTS = 20;

interface QuotaPollState {
  active: boolean;
  anyRefreshing: boolean;
  pendingConfirm: boolean;
  exhausted: boolean;
  attempts: number;
}

/**
 * 刷新轮询决策（纯函数）：只在页签活动且（服务端仍在刷新或刚触发待确认）
 * 时轮询；次数耗尽走终态停轮询；其余情况不调度。
 */
function quotaPollDecision(state: QuotaPollState): 'poll' | 'exhausted' | 'idle' {
  if (!state.active || state.exhausted) return 'idle';
  if (!state.anyRefreshing && !state.pendingConfirm) return 'idle';
  if (state.attempts >= POLL_MAX_ATTEMPTS) return 'exhausted';
  return 'poll';
}

/**
 * 页签正文容器：自持投影拉取状态并把结果传给受控的 UsagePanel 渲染。
 * 宿主插槽会注入 useTabInfo 时用页签可见性门控刷新轮询，并顺带绑定
 * 原生「刷新当前页面」命令；无钩子上下文（测试直渲）时视为页签活动、
 * 跳过命令绑定，正文拉取不受影响。
 */
function QuotaTabBody(props: { useTabInfo?: () => TabInfoLike }) {
  const [sources, setSources] = React.useState<QuotaSource[] | undefined>(undefined);
  const [updatedAt, setUpdatedAt] = React.useState('');
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [pendingConfirm, setPendingConfirm] = React.useState(false);
  const [pollExhausted, setPollExhausted] = React.useState(false);
  const [pollTick, setPollTick] = React.useState(0);
  const attemptsRef = React.useRef(0);
  const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined;
  const tabActive = tabInfo?.tab?.visible !== false;
  const documentHidden = typeof document !== 'undefined' && document.hidden;

  const load = React.useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const payload = normalizeQuota(await usageGet('quota-overview'));
      setSources(payload.sources);
      setUpdatedAt(payload.updatedAt);
      if (!payload.sources.some((s) => s.refreshing)) {
        setPendingConfirm(false);
        setNotice('');
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshAll = React.useCallback(async () => {
    attemptsRef.current = 0;
    setPollExhausted(false);
    setLoading(true);
    setError('');
    setNotice('');
    try {
      await usageApi('POST', 'quota-overview/refresh', { source: 'all' });
      setPendingConfirm(true);
      setNotice('已触发刷新，稍后自动更新');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
    void load();
  }, [load]);

  // 手工刷新（面板按钮与原生刷新命令共用）：重置轮询计数与终态后再读一次。
  const manualRefresh = React.useCallback(() => {
    attemptsRef.current = 0;
    setPollExhausted(false);
    setNotice('');
    void load();
  }, [load]);

  // 静默轮询读：不置 loading，只更新投影；读错或确认结束即收束。
  const pollOnce = React.useCallback(async () => {
    attemptsRef.current += 1;
    try {
      const payload = normalizeQuota(await usageGet('quota-overview'));
      setSources(payload.sources);
      setUpdatedAt(payload.updatedAt);
      setError('');
      if (!payload.sources.some((s) => s.refreshing)) {
        setPendingConfirm(false);
        setNotice('');
      }
    } catch (e) {
      setError(errorText(e));
      setNotice('自动确认刷新失败，已停止；可点击刷新再试');
      setPendingConfirm(false);
      setPollExhausted(true);
    }
  }, []);

  // 浏览器可见性变化时重新评估轮询门控（隐藏期间不发请求）。
  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onVisibility = () => setPollTick((v) => v + 1);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const anyRefreshing = (sources ?? []).some((s) => s.refreshing);
  React.useEffect(() => {
    const decision = quotaPollDecision({
      active: tabActive && !documentHidden,
      anyRefreshing,
      pendingConfirm,
      exhausted: pollExhausted,
      attempts: attemptsRef.current,
    });
    if (decision === 'exhausted') {
      setPollExhausted(true);
      setPendingConfirm(false);
      setNotice('额度仍在刷新中，自动确认已停止；可点击刷新再试');
      return undefined;
    }
    if (decision !== 'poll') return undefined;
    const timer = setTimeout(() => {
      if (typeof document !== 'undefined' && document.hidden) {
        setPollTick((v) => v + 1);
        return;
      }
      void pollOnce();
    }, POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [tabActive, documentHidden, anyRefreshing, pendingConfirm, pollExhausted, pollTick, pollOnce, sources]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const bindCommands = tabInfo?.tab?.actions?.bindCommands;
  React.useEffect(() => {
    if (typeof bindCommands !== 'function') return undefined;
    return bindCommands({ refresh: manualRefresh });
  }, [bindCommands, manualRefresh]);

  // 轮询耗尽/失败终态：展示投影不再按 refreshing 禁用按钮，保留手工刷新入口。
  const displaySources = pollExhausted && sources
    ? sources.map((s) => (s.refreshing ? { ...s, refreshing: false } : s))
    : sources;

  return (
    <div
      className="cmc-usage-right"
      style={{
        width: '100%', height: '100%', minWidth: 0, boxSizing: 'border-box',
      }}
    >
      <style>{QUOTA_PANEL_CSS}</style>
      <UsagePanel
        sources={displaySources}
        updatedAt={updatedAt}
        error={error}
        notice={notice}
        loading={loading}
        onRefresh={manualRefresh}
        onRefreshAll={() => void refreshAll()}
      />
    </div>
  );
}

/** 页签标题：与 definition.title 一致的静态标题（插槽缺失时宿主回退到页签记录标题）。 */
function QuotaTabTitle() {
  return <span>{QUOTA_TAB_TITLE}</span>;
}

const triggerStyle: React.CSSProperties = {
  fontSize: '12px', padding: '2px 6px', borderRadius: '6px', border: '1px solid transparent',
  background: 'transparent', cursor: 'pointer', color: 'inherit',
  display: 'flex', width: '100%', boxSizing: 'border-box', alignItems: 'center', justifyContent: 'flex-start', gap: '4px', textAlign: 'left', whiteSpace: 'nowrap',
};

function StatisticsTabBody(props: { useTabInfo?: () => TabInfoLike }) {
  return (
    <div className="cmc-usage-right" data-cmc-statistics="" style={{width:'100%',height:'100%',minWidth:0,minHeight:0}}>
      <style>{QUOTA_PANEL_CSS}</style>
      <Statistics api={requestApi} initialPage={initialPage} quotaOverview={<QuotaTabBody useTabInfo={props?.useTabInfo} />} />
    </div>
  );
}

function apply(ctx: UsagePluginCtx): void {
  const register = (fn: () => unknown, label: string) => {
    try {
      effectOrRun(ctx, fn, label);
    } catch (error) {
      console.error('[cmc-usage] 注册失败：', error);
    }
  };

  const openStats = () => { initialPage = 'tokens'; ctx.sidebarRight?.openTab?.(STATS_TAB.kind); };
  register(() => ctx.sidebarRightTabs?.register(STATS_TAB), 'cmc-usage: statistics tab type');
  register(() => ctx.slots?.inject('sidebar.right.pane.tab', () => ctx.slots?.register({
    name: 'sidebar.right.pane.tab', key: STATS_TAB.id,
  }, StatisticsTabBody)), 'cmc-usage: statistics tab body');
  register(() => ctx.slots?.inject('sidebar.right.pane.tab.title', () => ctx.slots?.register({
    name: 'sidebar.right.pane.tab.title', key: STATS_TAB.id,
  }, () => <span>用量统计</span>)), 'cmc-usage: statistics tab title');
  register(() => ctx.slots?.inject('sidebar.footer.action', () => ctx.slots?.register({
    name: 'sidebar.footer.action', id: 'cmc-statistics', order: 29, inject: () => ({}),
  }, () => <button type="button" style={triggerStyle} onClick={openStats}>用量统计</button>)), 'cmc-usage: statistics trigger');
  register(
    () => ctx.sidebarRightTabs?.register(quotaTabDefinition()),
    'cmc-usage: quota tab type',
  );
  register(
    () => ctx.slots?.inject('sidebar.right.pane.tab', () => ctx.slots?.register({
      name: 'sidebar.right.pane.tab',
      key: QUOTA_TAB_ID,
    }, QuotaTabBody)),
    'cmc-usage: quota tab body',
  );
  register(
    () => ctx.slots?.inject('sidebar.right.pane.tab.title', () => ctx.slots?.register({
      name: 'sidebar.right.pane.tab.title',
      key: QUOTA_TAB_ID,
    }, QuotaTabTitle)),
    'cmc-usage: quota tab title',
  );
  register(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onOpenRight = () => openQuotaTab(ctx);
    const onOpenPanel = (event: Event) => {
      const raw = (event as CustomEvent).detail;
      if (raw?.kind === 'statistics') openStats();
      if (raw?.kind === QUOTA_PANEL_KIND) {
        openQuotaRightPanel();
      }
    };
    window.addEventListener(QUOTA_OPEN_RIGHT_EVENT, onOpenRight);
    const offPanel = hostBus().onPanel(['statistics',QUOTA_PANEL_KIND], onOpenPanel);
    return () => {
      window.removeEventListener(QUOTA_OPEN_RIGHT_EVENT, onOpenRight);
      offPanel();
    };
  }, 'cmc-usage: open relay');
}

const inject = ['slots', 'sidebarRight', 'sidebarRightTabs'];
const __cmcUsage = {
  usageGet,
  usageApi,
  normalizeQuota,
  errorText,
  UsagePanel,
  QuotaTabBody,
  QuotaTabTitle,
  openQuotaTab,
  quotaTabDefinition,
  quotaPollDecision,
  POLL_INTERVAL_MS,
  POLL_MAX_ATTEMPTS,
  QUOTA_TAB_ID,
  QUOTA_TAB_KIND,
  QUOTA_TAB_TITLE,
  QUOTA_OPEN_RIGHT_EVENT,
  openQuotaRightPanel,
  QUOTA_PANEL_CSS,
};

export { apply, inject, __cmcUsage, UsagePanel, QuotaTabBody, QUOTA_TAB_ID, QUOTA_TAB_KIND };
