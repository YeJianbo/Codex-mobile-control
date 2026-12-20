import { hostBus } from '../../../../host-bus'
// @cmc/model-accounts — 模型账户配置 DSH 插件（替代 #modelAccounts 管理叠层）。
//
// 唯一界面是 DSH 原生右侧页签（kind cmcModelAccounts，sidebarRightTabs
// 单例）：页脚/「更多工具」入口与 cmc:open-panel{kind:'models'} 都只打开/
// 聚焦这同一原生页签，正文走 sidebar.right.pane.tab 键控插槽、标题走
// sidebar.right.pane.tab.title 插槽（单例标题），无弹窗、无遮罩、无强制
// 焦点；面板始终嵌入 DSH 原生可调宽侧栏，内容不卸载、表单与状态保留。左栏只留触发按钮，点击后「更多
// 工具」浮层由宿主关闭，右侧页签独立打开、可切换、可重开。
//
// 页签内按渠道组织，视觉统一到协作台（@cmc/huddle 的 styles 与
// RIGHT_PANEL_CSS 为唯一标准，见下方 MODEL_ACCOUNTS_PANEL_CSS 来源注释）：
// 顶行工具名+灰色摘要、紧凑 SVG 刷新按钮，渠道与账户用协作台工作卡
// （主标题、状态徽章+灰色元信息、底部操作行）。只读账户列表（Codex/AGY/
// Claude 等 readonly 来源）按 app 分组，+ 可编辑的 DeepSeek/Hermes 渠道
// 卡点选展开其设置表单（服务地址/供应商/模型/协议、保存、测试、获取
// 模型、OpenAI OAuth 起停与状态）。
// 数据走网关 console-management 转发：桌面端经 preload 的 dshChat.api 走
// main 精确白名单（token 不进 renderer，API Key 只在保存/测试时单向提交、
// 永不回显），浏览器走同源 fetch + cmc.token。网关离线只在本面板内提示，
// 不阻塞单聊与本地直连；写操作每次只发一次，失败不自动重发（超时按结果
// 待确认提示先看状态）。
import * as React from 'react';

const REQUEST_TIMEOUT_MS = 35000;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

// 原生右侧面板页签类型（sidebar-right 原生 dock，kind 单例，与 @cmc/usage、
// @cmc/assistant 同形态）。
const MODEL_ACCOUNTS_TAB_ID = '@cmc/model-accounts/right';
const MODEL_ACCOUNTS_TAB_KIND = 'cmcModelAccounts';
const MODEL_ACCOUNTS_TAB_TITLE = '模型账户';
const MODEL_ACCOUNTS_OPEN_RIGHT_EVENT = 'cmc-model-accounts:open-right';
const MODEL_ACCOUNTS_PANEL_KIND = 'models';

function errorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时|离线/i.test(message)) {
    return '网关离线，模型账户暂时读不到；单聊不受影响';
  }
  return message ? message.slice(0, 200) : '请求失败';
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('请求超时，结果待确认，请先刷新查看，勿重复提交')), ms); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

async function accountsApi(method: string, path: string, body?: unknown): Promise<any> {
  const full = '/api/console-management/' + path;
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (bridge && typeof bridge.api === 'function') {
    const pending = body === undefined ? bridge.api(method, full) : bridge.api(method, full, body);
    return withTimeout(pending, REQUEST_TIMEOUT_MS);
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

async function accountsGet(path: string): Promise<any> {
  return accountsApi('GET', path);
}

type AccountRow = {
  app: string; name: string; installed: boolean; configured: boolean;
  provider: string; baseUrl: string; model: string; apiMode: string;
  hasKey: boolean; error: string;
  providerChoices: { id: string; name: string }[];
  modelChoices: string[];
};

function normalizeAccounts(payload: any): AccountRow[] {
  const rows = Array.isArray(payload?.accounts) ? payload.accounts : [];
  return rows.map((row: any) => ({
    app: str(row?.app || row?.id),
    name: str(row?.name || row?.label || row?.app || row?.id) || '账户',
    installed: row?.installed !== false,
    configured: row?.configured === true,
    provider: str(row?.provider || row?.providerId || ''),
    baseUrl: str(row?.baseUrl || row?.baseURL || row?.endpoint || ''),
    model: str(row?.model || row?.modelId || ''),
    apiMode: str(row?.apiMode || row?.api || ''),
    hasKey: row?.hasKey === true,
    error: str(row?.error || ''),
    providerChoices: (Array.isArray(row?.providerChoices) ? row.providerChoices : [])
      .map((c: any) => typeof c === 'string'
        ? { id: c, name: c }
        : { id: str(c?.id || ''), name: str(c?.name || c?.id || '') })
      .filter((c: { id: string }) => c.id),
    modelChoices: (Array.isArray(row?.modelChoices) ? row.modelChoices : []).map((m: any) => str(m)).filter(Boolean),
  }));
}

function normalizeOauth(payload: any): { state: string; verificationUrl: string; userCode: string; message: string } {
  return {
    state: str(payload?.state || 'idle'),
    verificationUrl: str(payload?.verificationUrl || ''),
    userCode: str(payload?.userCode || ''),
    message: str(payload?.message || ''),
  };
}

function normalizeModels(payload: any): string[] {
  const rows = Array.isArray(payload?.models) ? payload.models : [];
  return rows.map((m: any) => (typeof m === 'string' ? m : str(m?.id || m?.model || ''))).filter(Boolean);
}

const HERMES_PROVIDERS = ['openrouter', 'openai-api', 'openai-codex', 'deepseek', 'anthropic', 'custom'];
const DEEPSEEK_API_MODES = ['anthropic-messages', 'openai-responses', 'openai-completions'];
const HERMES_API_MODES = ['anthropic_messages', 'codex_responses', 'chat_completions'];

type StatusTone = 'ok' | 'warn' | 'error' | 'unknown';

/** 状态点色档（纯函数）：文案本身照常显示，点只补充语义。 */
function accountStatusTone(row: Pick<AccountRow, 'installed' | 'configured' | 'error'>): StatusTone {
  if (row.error) return 'error';
  if (!row.installed) return 'error';
  return row.configured ? 'ok' : 'warn';
}

// 状态徽章映射：协作台工作行用 .cmc-huddle-state 的 data-state 双编码
// （形状 ::before + 颜色）。账户四档 tone 映射到协作台既有键：
// ok→completed（✓ 绿）、warn→waiting_approval（! 琥珀）、
// error→failed（× 红）、unknown→idle（圆点灰）。
function workStateKey(row: Pick<AccountRow, 'installed' | 'configured' | 'error'>): string {
  const tone = accountStatusTone(row);
  if (tone === 'ok') return 'completed';
  if (tone === 'warn') return 'waiting_approval';
  if (tone === 'error') return 'failed';
  return 'idle';
}

/** 标题栏刷新图标（装饰，按钮 aria-label 给可达名）：与协作台 HuddleRefreshIcon 同路径。 */
function ModelAccountsRefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 12a8 8 0 1 1-2.34-5.66" />
      <path d="M20 3v5h-5" />
    </svg>
  );
}

/** 账户按真实 app 分组（保持首次出现顺序），全部账户区按组分节渲染。 */
function groupAccountsByApp(rows: AccountRow[]): Array<{ app: string; rows: AccountRow[] }> {
  const groups: Array<{ app: string; rows: AccountRow[] }> = [];
  const byApp = new Map<string, { app: string; rows: AccountRow[] }>();
  for (const row of rows) {
    const app = row.app || '未知';
    let group = byApp.get(app);
    if (!group) {
      group = { app, rows: [] };
      byApp.set(app, group);
      groups.push(group);
    }
    group.rows.push(row);
  }
  return groups;
}

function statusTextOf(row: Pick<AccountRow, 'installed' | 'configured'>): string {
  return row.installed ? (row.configured ? '已配置' : '未配置') : '未安装';
}

// 视觉唯一标准：协作台 @cmc/huddle 的 styles 与 RIGHT_PANEL_CSS
// （huddle/src/client.tsx 2530-2606 一带）：容器/焦点（info 主色描边）、
// .cmc-huddle-work-list 工作列表、.cmc-huddle-work-card 工作卡（主题面板
// 底、1px 细边、12px 圆角、padding 12px 14px）、work-title/work-meta/
// work-progress/work-time/work-note 三行结构、.cmc-huddle-state 状态徽章
// （data-state 颜色+形状双编码）、.cmc-huddle-empty 空态、max-width:480px
// 容器查询收紧。类名按本插件前缀 cmc-model-accounts-work-*，每条选择器
// 都限定在 .cmc-model-accounts-right 作用域内；卡内按钮的底色/边框同时
// 由内联 huddle 风格 styles.smallButton/iconButton/input 兜底，避免宿主
// 全局 button CSS 覆盖（工作卡本身为 div/article 不受其影响）。
// 本插件无内部页签视图（渠道/授权/账户同页滚动），故不引入协作台的
// 标签导航次行；顶部灰色摘要对应协作台标题栏右侧的 rowMeta 运行计数，
// ≤480px 时按协作台同款隐藏。展开表单双列沿用容器查询（≥640px）。
const MODEL_ACCOUNTS_PANEL_CSS = `
.cmc-model-accounts-right { container-type: inline-size; container-name: cmc-model-accounts-right; }
.cmc-model-accounts-right button, .cmc-model-accounts-right input, .cmc-model-accounts-right select { min-height: 24px; }
.cmc-model-accounts-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-model-accounts-right [hidden] { display: none !important; }
.cmc-model-accounts-right .cmc-model-accounts-work-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; min-width: 0; }
.cmc-model-accounts-right .cmc-model-accounts-work-card { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: inherit; font: inherit; font-size: 13px; line-height: 1.5; box-sizing: border-box; min-width: 0; box-shadow: none; }
.cmc-model-accounts-right .cmc-model-accounts-work-card.is-selected { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)); }
.cmc-model-accounts-right .cmc-model-accounts-work-title { display: block; margin: 0; font-size: 14px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-work-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; margin-top: 6px; min-width: 0; }
.cmc-model-accounts-right .cmc-model-accounts-work-progress { flex: 1 1 150px; min-width: 0; font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-work-time { flex: none; font-size: 12px; color: var(--dsw-alias-label-tertiary, inherit); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmc-model-accounts-right .cmc-model-accounts-work-note { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-model-accounts-right .cmc-model-accounts-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="running"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="starting"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="queued"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="pending"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="running"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="completed"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="settled"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="completed"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="settled"]::before { content: "✓"; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_approval"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_lease"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_approval"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="waiting_lease"]::before { content: "!"; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="failed"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="error"], .cmc-model-accounts-right .cmc-model-accounts-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="failed"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="error"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="timeout"]::before { content: "×"; }
.cmc-model-accounts-right .cmc-model-accounts-state[data-state="interrupted"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="cancelled"]::before, .cmc-model-accounts-right .cmc-model-accounts-state[data-state="canceled"]::before { content: "■"; }
.cmc-model-accounts-right .cmc-model-accounts-empty { padding: 32px 16px; color: var(--dsw-alias-label-tertiary, inherit); text-align: center; overflow-wrap: anywhere; }
.cmc-model-accounts-right .cmc-model-accounts-fields { display: flex; flex-direction: column; gap: 8px; min-width: 0; margin-top: 8px; }
@container cmc-model-accounts-right (min-width: 640px) {
  .cmc-model-accounts-right .cmc-model-accounts-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: start; }
}
@container cmc-model-accounts-right (max-width: 480px) {
  .cmc-model-accounts-right .cmc-model-accounts-top-summary { display: none !important; }
  .cmc-model-accounts-right .cmc-model-accounts-work-card { padding: 10px 12px; }
}
@container cmc-model-accounts-right (min-width: 720px) {
  .cmc-model-accounts-right .cmc-model-accounts-work-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 8px; align-items: start; }
}
@media (forced-colors: active) {
  .cmc-model-accounts-right .cmc-model-accounts-work-card, .cmc-model-accounts-right .cmc-model-accounts-state { border: 1px solid CanvasText; }
  .cmc-model-accounts-right :focus-visible { outline-color: Highlight; }
}
`;

// 内联 styles 照协作台 @cmc/huddle styles 同名键原值（topBar/headTitle/
// sectionTitle/rowMeta/note/error/smallButton/iconButton/input/tab/
// tabActive）；scroll 对应协作台 listPane（flex 改 1 1 auto 占满页签高度，
// padding 8px 16px）。卡内按钮一律用 smallButton/input 内联底色边框兜底，
// 抵御宿主全局 button CSS 覆盖。
const styles: Record<string, React.CSSProperties> = {
  trigger: {
    fontSize: '12px', padding: '2px 6px', borderRadius: '6px', border: '1px solid transparent',
    background: 'transparent', cursor: 'pointer', color: 'inherit', whiteSpace: 'nowrap',
    display: 'flex', width: '100%', boxSizing: 'border-box', alignItems: 'center', justifyContent: 'flex-start', gap: '4px', textAlign: 'left',
  },
  rightShell: {
    width: '100%', height: '100%', minWidth: 0, boxSizing: 'border-box',
    display: 'flex', flexDirection: 'column', overflow: 'hidden',
    fontSize: '13px', lineHeight: '20px', color: 'inherit',
  },
  shell: {
    display: 'flex', flexDirection: 'column', flex: '1', minHeight: 0, height: '100%', minWidth: 0,
    fontSize: '13px', lineHeight: '20px',
  },
  topBar: {
    display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 16px', flexWrap: 'nowrap',
    overflow: 'hidden', minWidth: 0, boxSizing: 'border-box',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))', flex: 'none',
  },
  headTitle: { fontSize: '15px', fontWeight: 600, lineHeight: '20px', whiteSpace: 'nowrap', flex: 'none' },
  sectionTitle: { fontWeight: 600, margin: '16px 0 4px', fontSize: '12px' },
  rowMeta: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
  rowMetaLine: {
    color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px', lineHeight: '18px', display: 'block',
    overflowWrap: 'anywhere',
  },
  note: { color: 'var(--dsw-alias-label-tertiary, inherit)', padding: '8px 2px' },
  error: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', padding: '8px 2px' },
  smallButton: {
    fontSize: '12px', padding: '4px 8px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
  },
  iconButton: {
    fontSize: '12px', padding: '4px', borderRadius: '6px', cursor: 'pointer',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', flex: 'none', lineHeight: '18px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '28px', height: '28px', boxSizing: 'border-box',
  },
  input: {
    boxSizing: 'border-box', margin: '4px 0 8px', padding: '4px 8px', borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))',
    background: 'transparent', color: 'inherit', fontSize: '13px', lineHeight: '20px', minWidth: 0,
  },
  scroll: {
    flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
    padding: '8px 16px', boxSizing: 'border-box', minWidth: 0,
  },
  tab: {
    fontSize: '13px', padding: '8px 2px 10px', borderRadius: '0', cursor: 'pointer',
    border: '0',
    background: 'transparent', color: 'inherit', whiteSpace: 'nowrap', lineHeight: '1.2', position: 'relative', flex: '0 0 auto',
  },
  tabActive: { color: 'var(--dsw-alias-state-info-primary, #2563eb)', fontWeight: 600 },
};

interface ModelAccountsPanelProps {
  active?: boolean;
}

function ModelAccountsPanel(props?: ModelAccountsPanelProps) {
  const active = props?.active !== false;
  const [accounts, setAccounts] = React.useState<AccountRow[]>([]);
  const [editable, setEditable] = React.useState<AccountRow[]>([]);
  const [oauth, setOauth] = React.useState(normalizeOauth(null));
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [app, setApp] = React.useState('deepseek');
  const [provider, setProvider] = React.useState('deepseek-official');
  const [baseUrl, setBaseUrl] = React.useState('');
  const [model, setModel] = React.useState('');
  const [apiMode, setApiMode] = React.useState('');
  const [apiKey, setApiKey] = React.useState('');
  const [fetchedModels, setFetchedModels] = React.useState<string[]>([]);
  // 展开中的渠道（设置表单跟随该渠道）；默认 DeepSeek，与表单默认 app 一致。
  // 再次点选已展开渠道收起；点其他渠道切换展开。
  const [expandedApp, setExpandedApp] = React.useState('deepseek');

  const applyEditable = React.useCallback((rows: AccountRow[]) => {
    setEditable(rows);
    const first = rows.find((r) => r.app === app) || rows[0];
    if (first) {
      setProvider(first.provider || (first.app === 'hermes' ? 'openrouter' : 'deepseek-official'));
      setBaseUrl(first.baseUrl);
      setModel(first.model);
      setApiMode(first.apiMode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app]);

  const load = React.useCallback(async (refresh = false) => {
    setError('');
    const [all, edit, oauthResult] = await Promise.allSettled([
      accountsGet('model-accounts'),
      accountsGet('model-accounts?editable=1' + (refresh ? '&refresh=1' : '')),
      accountsGet('model-accounts/oauth'),
    ]);
    if (all.status === 'fulfilled') setAccounts(normalizeAccounts(all.value));
    if (edit.status === 'fulfilled') applyEditable(normalizeAccounts(edit.value));
    if (oauthResult.status === 'fulfilled') setOauth(normalizeOauth(oauthResult.value));
    const failed = [all, edit, oauthResult].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) setError(errorText(failed.reason));
  }, [applyEditable]);

  // 页签首次可见（含切回本页签）时读取；手动刷新在标题栏。
  React.useEffect(() => {
    if (active) void load(false);
  }, [active, load]);

  React.useEffect(() => {
    if (!active || oauth.state !== 'waiting') return undefined;
    const timer = setInterval(() => { if (!document.hidden) void load(false); }, 5000);
    return () => clearInterval(timer);
  }, [active, oauth.state, load]);

  const formBody = React.useCallback(() => ({
    app,
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    ...(apiKey ? { apiKey } : {}),
    provider,
    ...(apiMode ? { apiMode } : {}),
  }), [app, baseUrl, model, apiKey, provider, apiMode]);

  const runAction = async (key: string, path: string) => {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      const result = await accountsApi('POST', path, path === 'model-accounts/oauth/start' || path === 'model-accounts/oauth/cancel' ? {} : formBody());
      if (path === 'model-accounts/models') {
        const ids = normalizeModels(result);
        setFetchedModels(ids);
        setNotice(ids.length ? `已获取 ${ids.length} 个模型` : '服务未返回模型列表');
      } else if (path.startsWith('model-accounts/oauth')) {
        setOauth(normalizeOauth(result));
        setNotice(path.endsWith('/start') ? '授权已发起' : '授权已取消');
      } else {
        setNotice(path === 'model-accounts/save' ? '已保存' : '测试通过');
        await load(true);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
    }
  };

  const currentEditable = editable.find((r) => r.app === app);
  const providerChoices = app === 'hermes'
    ? HERMES_PROVIDERS.map((id) => ({ id, name: id }))
    : (currentEditable?.providerChoices?.length ? currentEditable.providerChoices : [{ id: 'deepseek-official', name: 'deepseek-official' }]);
  const apiModes = app === 'hermes' ? HERMES_API_MODES : DEEPSEEK_API_MODES;
  const modelChoices = fetchedModels.length ? fetchedModels : (currentEditable?.modelChoices || []);

  const pickEditable = (nextApp: string) => {
    setApp(nextApp);
    setFetchedModels([]);
    const row = editable.find((r) => r.app === nextApp);
    if (row) {
      setProvider(row.provider || (nextApp === 'hermes' ? 'openrouter' : 'deepseek-official'));
      setBaseUrl(row.baseUrl);
      setModel(row.model);
      setApiMode(row.apiMode);
    }
  };

  const toggleChannel = (nextApp: string) => {
    if (expandedApp === nextApp) {
      setExpandedApp('');
      return;
    }
    pickEditable(nextApp);
    setExpandedApp(nextApp);
  };

  const settingsOpen = expandedApp !== '';
  const oauthText = oauth.state === 'waiting'
    ? `等待授权：${oauth.userCode || ''}（${oauth.verificationUrl}）`
    : oauth.message || `状态：${oauth.state}`;
  const accountGroups = groupAccountsByApp(accounts);

  // 顶部灰色摘要（协作台标题栏 rowMeta 运行计数同位）：只报已配置计数，
  // 各卡状态细节只在工作卡徽章出现一次，不重复。
  const topSummary = editable.length
    ? `${editable.filter((row) => row.configured).length}/${editable.length} 已配置`
    : (accounts.length ? `${accounts.length} 个账户` : '');

  // 设置表单字段（协作台展开区同款：rowMeta 标签在上、input 输入行在下），
  // 展开的渠道卡与「列表为空时的兜底表单」共用同一渲染，字段与请求不变。
  const renderSettingsFields = (withAssistantSelect: boolean) => (
    <div className="cmc-model-accounts-fields">
      {withAssistantSelect ? (
        <label htmlFor="cmc-mc-app" style={{ display: 'block' }}>
          <span style={styles.rowMeta}>助手</span>
          <select id="cmc-mc-app" style={{ ...styles.input, width: '100%' }} value={app} onChange={(e) => { pickEditable(e.target.value); setExpandedApp(e.target.value); }}>
            <option value="deepseek">DeepSeek Harness</option>
            <option value="hermes">Hermes</option>
          </select>
        </label>
      ) : null}
      <label htmlFor="cmc-mc-provider" style={{ display: 'block' }}>
        <span style={styles.rowMeta}>供应商</span>
        <select id="cmc-mc-provider" style={{ ...styles.input, width: '100%' }} value={provider} onChange={(e) => setProvider(e.target.value)}>
          {providerChoices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label htmlFor="cmc-mc-baseurl" style={{ display: 'block' }}>
        <span style={styles.rowMeta}>服务地址</span>
        <input id="cmc-mc-baseurl" style={{ ...styles.input, width: '100%' }} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://…" />
      </label>
      <label htmlFor="cmc-mc-model" style={{ display: 'block' }}>
        <span style={styles.rowMeta}>模型</span>
        <input id="cmc-mc-model" style={{ ...styles.input, width: '100%' }} value={model} onChange={(e) => setModel(e.target.value)} placeholder="模型 ID" list="cmc-model-choices" />
        <datalist id="cmc-model-choices">
          {modelChoices.map((m) => <option key={m} value={m} />)}
        </datalist>
      </label>
      <label htmlFor="cmc-mc-apimode" style={{ display: 'block' }}>
        <span style={styles.rowMeta}>接口协议</span>
        <select id="cmc-mc-apimode" style={{ ...styles.input, width: '100%' }} value={apiMode} onChange={(e) => setApiMode(e.target.value)}>
          <option value="">自动（按供应商默认）</option>
          {apiModes.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </label>
      <label htmlFor="cmc-mc-apikey" style={{ display: 'block' }}>
        <span style={styles.rowMeta}>API Key</span>
        <input id="cmc-mc-apikey" type="password" style={{ ...styles.input, width: '100%' }} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={currentEditable?.hasKey ? '已配置；更换时填写新 Key' : '填写 API Key'} autoComplete="off" />
      </label>
    </div>
  );

  const renderSettingsActions = () => (
    <>
      <button type="button" style={{ ...styles.smallButton, fontWeight: 600 }} disabled={!!busy} onClick={() => void runAction('save', 'model-accounts/save')}>保存</button>
      <button type="button" style={styles.smallButton} disabled={!!busy} onClick={() => void runAction('test', 'model-accounts/test')}>测试连接</button>
      <button type="button" style={styles.smallButton} disabled={!!busy} onClick={() => void runAction('models', 'model-accounts/models')}>获取模型</button>
    </>
  );

  // 工作卡头三行（协作台 work-card 同构）：主标题、状态徽章+进度元信息、
  // 灰色备注行。状态文案只出现在徽章一次；app/供应商/模型进进度位，
  // 地址/密钥/协议或错误进备注位，均为真实字段。
  const renderWorkHead = (row: AccountRow) => {
    const progress = [row.app, row.provider, row.model].filter(Boolean).join(' · ');
    const note = row.error || [row.baseUrl, row.hasKey ? '已配置 API Key' : '', row.apiMode].filter(Boolean).join(' · ');
    return (
      <>
        <span className="cmc-model-accounts-work-title">{row.name}</span>
        <span className="cmc-model-accounts-work-meta">
          <span className="cmc-model-accounts-state" data-state={workStateKey(row)}>{statusTextOf(row)}</span>
          {progress ? <span className="cmc-model-accounts-work-progress">{progress}</span> : null}
        </span>
        {note ? <span className="cmc-model-accounts-work-note">{note}</span> : null}
      </>
    );
  };

  return (
    <div style={styles.shell}>
      <header style={styles.topBar}>
        <span style={styles.headTitle}>模型账户</span>
        {topSummary ? <span className="cmc-model-accounts-top-summary" style={{ ...styles.rowMeta, flex: 'none', whiteSpace: 'nowrap' }}>{topSummary}</span> : null}
        <span style={{ flex: '1', minWidth: '0' }} />
        <button
          type="button"
          style={styles.iconButton}
          aria-label="刷新模型账户"
          title="刷新模型账户"
          disabled={!!busy}
          onClick={() => void load(true)}
        >
          <ModelAccountsRefreshIcon />
        </button>
      </header>

      <div style={styles.scroll}>
        <div style={styles.sectionTitle}>可编辑渠道（DeepSeek / Hermes）</div>
        {editable.length ? (
          <div className="cmc-model-accounts-work-list">
            {editable.map((row) => {
              const selected = expandedApp === row.app;
              const statusText = statusTextOf(row);
              return (
                <article
                  key={row.app}
                  className={`cmc-model-accounts-work-card${selected ? ' is-selected' : ''}`}
                  aria-label={row.name}
                >
                  {renderWorkHead(row)}
                  {selected ? renderSettingsFields(false) : null}
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' }}>
                    <button
                      type="button"
                      style={{ ...styles.smallButton, fontWeight: 600 }}
                      aria-expanded={selected ? 'true' : 'false'}
                      aria-label={`${row.name}，${statusText}，${selected ? '收起设置' : '展开设置'}`}
                      onClick={() => toggleChannel(row.app)}
                    >
                      {selected ? '收起设置' : '展开设置'}
                    </button>
                    {selected ? renderSettingsActions() : null}
                  </div>
                </article>
              );
            })}
          </div>
        ) : settingsOpen ? (
          <article className="cmc-model-accounts-work-card is-selected" aria-label={app === 'hermes' ? 'Hermes' : 'DeepSeek Harness'}>
            {renderWorkHead({
              app,
              name: app === 'hermes' ? 'Hermes' : 'DeepSeek Harness',
              installed: true,
              configured: currentEditable?.configured === true,
              provider: '', baseUrl: '', model: '', apiMode: '', hasKey: currentEditable?.hasKey === true,
              error: '', providerChoices: [], modelChoices: [],
            })}
            {renderSettingsFields(true)}
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' }}>
              {renderSettingsActions()}
            </div>
          </article>
        ) : <p style={styles.note}>暂无可编辑渠道</p>}

        <div style={styles.sectionTitle}>OpenAI 授权（Hermes）</div>
        <p style={{ ...styles.rowMeta, margin: '2px 0' }} role="status">{oauthText}</p>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' }}>
          <button type="button" style={{ ...styles.smallButton, fontWeight: 600 }} disabled={!!busy || oauth.state === 'waiting'} onClick={() => void runAction('oauth-start', 'model-accounts/oauth/start')}>开始授权</button>
          <button type="button" style={styles.smallButton} disabled={!!busy || oauth.state !== 'waiting'} onClick={() => void runAction('oauth-cancel', 'model-accounts/oauth/cancel')}>取消授权</button>
        </div>

        <div style={styles.sectionTitle}>全部账户</div>
        {accounts.length ? accountGroups.map((group) => (
          <div key={group.app}>
            <div style={styles.sectionTitle}>{`${group.app}（${group.rows.length}）`}</div>
            <div className="cmc-model-accounts-work-list">
              {group.rows.map((row, i) => (
                <article key={`${row.app}-${row.name}-${i}`} className="cmc-model-accounts-work-card" aria-label={row.name}>
                  {renderWorkHead(row)}
                </article>
              ))}
            </div>
          </div>
        )) : <p style={styles.note}>暂无账户</p>}

        {notice ? <p style={{ ...styles.note, margin: 0 }} role="status">{notice}</p> : null}
        {error ? <p style={{ ...styles.error, margin: 0 }} role="alert">{error}</p> : null}
      </div>
    </div>
  );
}

interface RightTabInfoLike {
  tab?: { visible?: boolean };
}

/**
 * 原生右侧面板外壳（sidebar-right 原生页签，唯一界面）：正文就是模型账户
 * 控制台本身，不另造弹窗/遮罩；面板始终嵌入宿主原生可调宽侧栏，
 * 组件不卸载、表单原样保留。
 */
function ModelAccountsRightBody(props?: { useTabInfo?: () => RightTabInfoLike }) {
  const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined;
  const tabActive = tabInfo?.tab?.visible !== false;

  return (
    <div
      className="cmc-model-accounts-right"
      style={styles.rightShell}
    >
      <style>{MODEL_ACCOUNTS_PANEL_CSS}</style>
      <ModelAccountsPanel active={tabActive} />
    </div>
  );
}

/** 页签标题：静态「模型账户」（与页签类型定义一致，插槽缺失时宿主回退页签记录标题）。 */
function ModelAccountsRightTabTitle() {
  return <span>{MODEL_ACCOUNTS_TAB_TITLE}</span>;
}

const ModelAccountsTabTitle = ModelAccountsRightTabTitle;

/** 页签类型定义：只声明 kind/id/title，走宿主原生页签路径（与 @cmc/usage、@cmc/assistant 同形态）。 */
function modelAccountsTabDefinition(): { id: string; kind: string; priority: string; title: (address: string) => string } {
  return { id: MODEL_ACCOUNTS_TAB_ID, kind: MODEL_ACCOUNTS_TAB_KIND, priority: 'extension', title: () => MODEL_ACCOUNTS_TAB_TITLE };
}

interface SidebarRightLike {
  openTab?: (kind: string, options?: Record<string, unknown>) => void;
}

/** 经宿主原生导航开/聚焦模型账户页签；无挂载会话时宿主 openTab 抛错，只记录并返回 false。 */
function openModelAccountsTab(ctx: { sidebarRight?: SidebarRightLike }): boolean {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== 'function') return false;
    ctx.sidebarRight.openTab(MODEL_ACCOUNTS_TAB_KIND);
    return true;
  } catch (error) {
    console.error('[cmc-model-accounts] 打开模型账户失败：', error);
    return false;
  }
}

/** 打开右侧面板的窗口事件：页脚入口与 apply 的中继共用，翻译成原生 openTab。 */
function openModelAccountsRightPanel(): void {
  try {
    window.dispatchEvent(new CustomEvent(MODEL_ACCOUNTS_OPEN_RIGHT_EVENT));
  } catch { /* 无 DOM 环境忽略 */ }
}

/** 页脚入口（sidebar.footer.action）：点击只打开原生右侧页签，不渲染弹窗。 */
function ModelAccountsTrigger() {
  return (
    <button type="button" style={styles.trigger} title="模型账户" aria-label="模型账户" onClick={() => openModelAccountsRightPanel()}>
      模型账户
    </button>
  );
}

interface ModelAccountsPluginCtx {
  slots: { inject: (name: string, factory: () => unknown) => void; register: (options: Record<string, unknown>, component: unknown) => unknown };
  sidebarRight?: SidebarRightLike;
  sidebarRightTabs?: { register: (definition: ReturnType<typeof modelAccountsTabDefinition>) => unknown };
  effect?: (fn: () => unknown, label?: string) => unknown;
}

function effectOrRun(ctx: ModelAccountsPluginCtx, fn: () => unknown, label: string): void {
  if (typeof ctx.effect === 'function') ctx.effect(fn, label);
  else fn();
}

function apply(ctx: ModelAccountsPluginCtx) {
  try {
    ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'cmc-model-accounts',
      order: 50,
      inject: () => ({}),
    }, ModelAccountsTrigger));
  } catch (error) {
    console.error('[cmc-model-accounts] 注册失败：', error);
  }
  try {
    effectOrRun(ctx, () => ctx.sidebarRightTabs?.register(modelAccountsTabDefinition()), 'model-accounts: right tab type');
  } catch (error) {
    console.error('[cmc-model-accounts] 右侧页签类型注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: MODEL_ACCOUNTS_TAB_ID,
    }, ModelAccountsRightBody));
  } catch (error) {
    console.error('[cmc-model-accounts] 右侧面板正文注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: MODEL_ACCOUNTS_TAB_ID,
    }, ModelAccountsRightTabTitle));
  } catch (error) {
    console.error('[cmc-model-accounts] 右侧面板标题注册失败：', error);
  }
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOpenRight = (event: Event) => {
        void event;
        openModelAccountsTab(ctx);
      };
      const onOpenPanel = (event: Event) => {
        const raw = (event as CustomEvent).detail;
        if (raw?.kind === MODEL_ACCOUNTS_PANEL_KIND) {
          openModelAccountsRightPanel();
        }
      };
      const relay = () => {
        window.addEventListener(MODEL_ACCOUNTS_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel([MODEL_ACCOUNTS_PANEL_KIND], onOpenPanel);
        return () => {
          window.removeEventListener(MODEL_ACCOUNTS_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      effectOrRun(ctx, relay, 'model-accounts: open relay');
    }
  } catch (error) {
    console.error('[cmc-model-accounts] 右侧面板入口注册失败：', error);
  }
}

const inject = ['slots', 'sidebarRight', 'sidebarRightTabs'];
const __cmcModelAccounts = {
  accountsGet, accountsApi, normalizeAccounts, normalizeOauth, normalizeModels, errorText,
  ModelAccountsPanel, ModelAccountsTrigger, ModelAccountsRightBody,
  ModelAccountsRightTabTitle, ModelAccountsTabTitle, modelAccountsTabDefinition,
  openModelAccountsTab, openModelAccountsRightPanel, accountStatusTone,
  workStateKey, groupAccountsByApp, statusTextOf, ModelAccountsRefreshIcon,
  MODEL_ACCOUNTS_TAB_ID, MODEL_ACCOUNTS_TAB_KIND, MODEL_ACCOUNTS_TAB_TITLE,
  MODEL_ACCOUNTS_OPEN_RIGHT_EVENT, MODEL_ACCOUNTS_PANEL_CSS, styles,
};

export { apply, inject, __cmcModelAccounts, ModelAccountsPanel, ModelAccountsTrigger, ModelAccountsRightBody, ModelAccountsTabTitle };
