import { hostBus } from '../../../../host-bus'
// @cmc/session-tools — 安卓原生已有的会话/工作区操作补齐到 DSH 上下文菜单。
//
// 只注册两个菜单贡献，不自制面板：ctx.contextMenus.register 的 session 菜单
// （移动项目/分区、快模式开关、自动续跑、发起侧聊）和 workspace 菜单（复制
// 工作区路径）。项目/分区清单与状态都以子菜单行内呈现，菜单框架负责定位、
// 子菜单展开和失败提示，不开居中弹层、不进右侧坞。重命名/归档/分叉/置顶/
// 已读不在本插件内（由既有菜单贡献处理），这里不重复注册。
//
// 数据只走网关真实路由（桌面端经 preload 的 dshChat.api，由 main.js 的
// chat:api 精确放行，主进程实现见 dsh-app/android-session.cjs；浏览器走
// 同源 fetch + cmc.token）：
//   GET  /api/projects                              项目清单
//   GET  /api/thread-sections                       分区清单
//   POST /api/threads/:id/move        {projectPath} | {sectionId|null}（服务端仅 Codex 会话支持）
//   GET  /api/threads/:id/fast       / PUT 同路径 {fast}（PUT 返回服务端确认后的 fast 才算成功）
//   GET  /api/threads/:id/auto-continue / POST {enabled, minutes?}
//   POST /api/threads/:id/side        {}（服务端已绑定侧聊时返回既有侧聊 id）
// 会话菜单的 sessionId 即网关 thread id（gateway-adapter 以 thread.id 作为
// DSH sessionId 呈现，空白新会话没有菜单触发）；工作区菜单的 path 即工作区
// cwd。菜单 resolve 有宿主解析时限：清单与状态读取只给短预算，超时先按
// 缓存/未知态组菜单（状态读取在点击时实读再操作），不把菜单打开拖过时限。
// 任何操作只有在网关返回确认后才报成功：移动看 POST 结果、快模式看 PUT
// 返回的 fast 与请求一致、自动续跑看 POST 返回的 enabled 一致、侧聊看
// cmc:open-session-ack 确认主视图已切过去；复制路径看 clipboard 写入完成。
// 侧聊已创建但打开未确认时明确提示未确认，不假报已打开。

const REQUEST_TIMEOUT_MS = 15000;
const WRITE_TIMEOUT_MS = 35000;
const RESOLVE_BUDGET_MS = 800;
const LIST_TTL_MS = 30000;
const STATE_TTL_MS = 15000;
const OPEN_ACK_TIMEOUT_MS = 6000;
const AUTO_CONTINUE_PRESETS: { minutes: number; label: string }[] = [
  { minutes: 30, label: '30 分钟' },
  { minutes: 60, label: '1 小时' },
  { minutes: 120, label: '2 小时' },
  { minutes: 240, label: '4 小时' },
];

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exceeded = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('请求超时，请稍后重试')), ms);
  });
  return Promise.race([promise, exceeded]).finally(() => { if (timer) clearTimeout(timer); });
}

async function sessionApi(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (bridge && typeof bridge.api === 'function') {
    const pending = body === undefined ? bridge.api(method, path) : bridge.api(method, path, body);
    return withTimeout(Promise.resolve(pending), timeoutMs);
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
  const pending = (async () => {
    const response = await window.fetch(path, init);
    let data: any = null;
    try { data = await response.json(); } catch { /* 非 JSON 按失败处理 */ }
    if (!response.ok) {
      const message = typeof data?.error === 'string' ? data.error : data?.error?.message;
      throw new Error(message || `请求失败（${response.status}）`);
    }
    return data;
  })();
  return withTimeout(pending, timeoutMs);
}

function threadPath(threadId: string, suffix: string): string {
  return `/api/threads/${encodeURIComponent(threadId)}/${suffix}`;
}

function normalizeProjects(payload: any): { id: string; name: string; path: string }[] {
  const rows = Array.isArray(payload?.projects) ? payload.projects : [];
  return rows
    .map((row: any) => ({ id: str(row?.id), name: str(row?.name || row?.path), path: str(row?.path) }))
    .filter((row: { path: string }) => row.path !== '');
}

function normalizeSections(payload: any): { id: string; name: string }[] {
  const rows = Array.isArray(payload?.sections) ? payload.sections : [];
  return rows
    .map((row: any) => ({ id: str(row?.id), name: str(row?.name || row?.id) }))
    .filter((row: { id: string }) => row.id !== '');
}

function fastLabel(fast: boolean | null): string {
  if (fast === true) return '关闭快模式';
  if (fast === false) return '开启快模式';
  return '切换快模式';
}

function formatUntil(until: unknown): string {
  const value = typeof until === 'number' && Number.isFinite(until) && until > 0 ? until : 0;
  if (!value) return '';
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

function autoContinueLabel(state: { enabled: boolean; until: number } | null): string {
  if (!state?.enabled) return '自动续跑';
  const time = formatUntil(state.until);
  return time ? `自动续跑（到 ${time}）` : '自动续跑（已开启）';
}

function validThreadId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9:_-]{1,200}$/.test(value);
}

async function copyText(text: string): Promise<void> {
  const clipboard = (window as unknown as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<unknown> } } }).navigator?.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('剪贴板不可用');
  await clipboard.writeText(text);
}

interface MenuAction {
  id: string;
  label: string;
  disabled?: boolean;
  separatorBefore?: boolean;
  failureLabel?: string;
  children?: MenuAction[];
  run?: () => unknown;
}

interface ContextMenusLike {
  register: (input: {
    id: string;
    target: string;
    order: number;
    resolve: (value: any, signal?: AbortSignal) => MenuAction[] | Promise<MenuAction[]>;
  }) => () => void;
  notify?: (text: string, success?: boolean) => unknown;
}

interface SessionToolsCtx {
  contextMenus?: ContextMenusLike;
  effect?: (fn: () => unknown, label?: string) => unknown;
}

type ProjectRow = { id: string; name: string; path: string };
type SectionRow = { id: string; name: string };
type AutoContinueState = { enabled: boolean; until: number };

let projectsCache: { at: number; rows: ProjectRow[] } | null = null;
let sectionsCache: { at: number; rows: SectionRow[] } | null = null;
const fastCache = new Map<string, { at: number; fast: boolean | null }>();
const autoContinueCache = new Map<string, { at: number; state: AutoContinueState }>();
const pendingReads = new Set<Promise<unknown>>();

function trackRead(promise: Promise<unknown>): void {
  pendingReads.add(promise);
  void promise.then(() => { pendingReads.delete(promise); }, () => { pendingReads.delete(promise); });
}

function refreshProjects(): void {
  if (projectsCache && Date.now() - projectsCache.at < LIST_TTL_MS) return;
  trackRead(sessionApi('GET', '/api/projects')
    .then((payload: any) => { projectsCache = { at: Date.now(), rows: normalizeProjects(payload) }; })
    .catch(() => { /* 读取失败保留旧缓存或空缺，菜单按未知态呈现 */ }));
}

function refreshSections(): void {
  if (sectionsCache && Date.now() - sectionsCache.at < LIST_TTL_MS) return;
  trackRead(sessionApi('GET', '/api/thread-sections')
    .then((payload: any) => { sectionsCache = { at: Date.now(), rows: normalizeSections(payload) }; })
    .catch(() => { /* 读取失败保留旧缓存或空缺，菜单按未知态呈现 */ }));
}

function refreshThreadState(threadId: string): void {
  const fast = fastCache.get(threadId);
  if (!fast || Date.now() - fast.at >= STATE_TTL_MS) {
    trackRead(sessionApi('GET', threadPath(threadId, 'fast'))
      .then((payload: any) => {
        if (typeof payload?.fast === 'boolean' || payload?.fast === null) {
          fastCache.set(threadId, { at: Date.now(), fast: typeof payload?.fast === 'boolean' ? payload.fast : null });
        }
      })
      .catch(() => { /* 非 Codex 会话等读取失败按未知态呈现 */ }));
  }
  const auto = autoContinueCache.get(threadId);
  if (!auto || Date.now() - auto.at >= STATE_TTL_MS) {
    trackRead(sessionApi('GET', threadPath(threadId, 'auto-continue'))
      .then((payload: any) => {
        if (typeof payload?.enabled === 'boolean') {
          autoContinueCache.set(threadId, { at: Date.now(), state: { enabled: payload.enabled, until: typeof payload?.until === 'number' ? payload.until : 0 } });
        }
      })
      .catch(() => { /* 读取失败保留旧缓存或空缺，菜单按未知态呈现 */ }));
  }
}

function cachedFast(threadId: string): boolean | null {
  const entry = fastCache.get(threadId);
  return entry && Date.now() - entry.at < STATE_TTL_MS ? entry.fast : null;
}

function cachedAutoContinue(threadId: string): AutoContinueState | null {
  const entry = autoContinueCache.get(threadId);
  return entry && Date.now() - entry.at < STATE_TTL_MS ? entry.state : null;
}

async function readFast(threadId: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<boolean> {
  const payload = await sessionApi('GET', threadPath(threadId, 'fast'), undefined, timeoutMs);
  if (typeof payload?.fast !== 'boolean') throw new Error('快模式状态未知，无法切换');
  fastCache.set(threadId, { at: Date.now(), fast: payload.fast });
  return payload.fast;
}

function apply(ctx: SessionToolsCtx): void {
  const menus = ctx.contextMenus;
  if (!menus || typeof menus.register !== 'function') {
    console.warn('[cmc/session-tools] contextMenus 不可用，跳过菜单注册');
    return;
  }
  const notify = (text: string, success = false) => {
    try { menus.notify?.(text, success); } catch { /* 菜单提示失败不回滚已确认的操作 */ }
  };

  const moveToProject = async (threadId: string, project: ProjectRow) => {
    await sessionApi('POST', threadPath(threadId, 'move'), { projectPath: project.path }, WRITE_TIMEOUT_MS);
    projectsCache = { at: Date.now(), rows: projectsCache?.rows ?? [] };
    notify(`已移动到项目「${project.name}」`, true);
  };

  const moveToSection = async (threadId: string, section: SectionRow | null) => {
    await sessionApi('POST', threadPath(threadId, 'move'), { sectionId: section ? section.id : null }, WRITE_TIMEOUT_MS);
    notify(section ? `已移动到分区「${section.name}」` : '已移回默认分区', true);
  };

  const toggleFast = async (threadId: string) => {
    const known = cachedFast(threadId);
    const current = known !== null ? known : await readFast(threadId, WRITE_TIMEOUT_MS);
    const targetFast = !current;
    const payload = await sessionApi('PUT', threadPath(threadId, 'fast'), { fast: targetFast }, WRITE_TIMEOUT_MS);
    if (payload?.fast !== targetFast) throw new Error('快模式未确认，请重新打开菜单查看');
    fastCache.set(threadId, { at: Date.now(), fast: targetFast });
    notify(`快模式已${targetFast ? '开启' : '关闭'}`, true);
  };

  const setAutoContinue = async (threadId: string, enabled: boolean, minutes?: number) => {
    const body = enabled && minutes !== undefined ? { enabled: true, minutes } : { enabled };
    const payload = await sessionApi('POST', threadPath(threadId, 'auto-continue'), body, WRITE_TIMEOUT_MS);
    if (typeof payload?.enabled !== 'boolean' || payload.enabled !== enabled) throw new Error('自动续跑状态未确认，请重新打开菜单查看');
    const state: AutoContinueState = { enabled, until: typeof payload?.until === 'number' ? payload.until : 0 };
    autoContinueCache.set(threadId, { at: Date.now(), state });
    if (!enabled) {
      notify('自动续跑已关闭', true);
    } else {
      const time = formatUntil(state.until);
      notify(time ? `自动续跑已开启，到 ${time}` : '自动续跑已开启', true);
    }
  };

  const openSideChat = async (threadId: string) => {
    const payload = await sessionApi('POST', threadPath(threadId, 'side'), {}, WRITE_TIMEOUT_MS);
    const sideId = str(payload?.thread?.id);
    if (!validThreadId(sideId)) throw new Error('侧聊已创建，但未返回会话标识');
    const ack = await hostBus().requestWithAck('cmc:open-session', {sessionId: sideId}, OPEN_ACK_TIMEOUT_MS);
    if (ack && ack.ok === true) {
      notify('侧聊已打开', true);
    } else {
      notify('侧聊已创建，但打开未确认；请稍后在会话列表中查找', false);
    }
  };

  const resolveSession = async (value: any, signal?: AbortSignal): Promise<MenuAction[]> => {
    const threadId = value?.sessionId;
    if (!validThreadId(threadId)) return [];
    refreshProjects();
    refreshSections();
    refreshThreadState(threadId);
    if (pendingReads.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise((resolve) => { timer = setTimeout(resolve, RESOLVE_BUDGET_MS); });
      await Promise.race([Promise.allSettled([...pendingReads]), budget]);
      clearTimeout(timer);
    }
    if (signal?.aborted) return [];

    const projectChildren: MenuAction[] = !projectsCache
      ? [{ id: 'projects-unavailable', label: '项目列表读取中，重新打开菜单重试', disabled: true }]
      : projectsCache.rows.length
        ? projectsCache.rows.map((project, index) => ({
          id: `project-${index}`,
          label: project.name,
          failureLabel: `移动到项目「${project.name}」失败，请重试`,
          run: () => moveToProject(threadId, project),
        }))
        : [{ id: 'projects-empty', label: '暂无项目，请先在侧栏添加项目', disabled: true }];

    const sectionChildren: MenuAction[] = !sectionsCache
      ? [{ id: 'sections-unavailable', label: '分区列表读取中，重新打开菜单重试', disabled: true }]
      : [
        {
          id: 'section-default',
          label: '默认分区',
          failureLabel: '移动到默认分区失败，请重试',
          run: () => moveToSection(threadId, null),
        },
        ...sectionsCache.rows.map((section, index) => ({
          id: `section-${index}`,
          label: section.name,
          failureLabel: `移动到分区「${section.name}」失败，请重试`,
          run: () => moveToSection(threadId, section),
        })),
      ];

    const autoState = cachedAutoContinue(threadId);
    const autoChildren: MenuAction[] = [
      ...(autoState?.enabled ? [{
        id: 'auto-continue-off',
        label: '关闭自动续跑',
        failureLabel: '关闭自动续跑失败，请重试',
        run: () => setAutoContinue(threadId, false),
      } satisfies MenuAction] : []),
      ...AUTO_CONTINUE_PRESETS.map((preset) => ({
        id: `auto-continue-${preset.minutes}`,
        label: preset.label,
        failureLabel: '开启自动续跑失败，请重试',
        run: () => setAutoContinue(threadId, true, preset.minutes),
      })),
    ];

    return [
      {
        id: 'move-project',
        label: '移动到项目',
        separatorBefore: true,
        children: projectChildren,
      },
      {
        id: 'move-section',
        label: '移动到分区',
        children: sectionChildren,
      },
      {
        id: 'fast-toggle',
        label: fastLabel(cachedFast(threadId)),
        failureLabel: '切换快模式失败，请重试',
        run: () => toggleFast(threadId),
      },
      {
        id: 'auto-continue',
        label: autoContinueLabel(autoState),
        children: autoChildren,
      },
      {
        id: 'side-chat',
        label: '发起侧聊',
        failureLabel: '发起侧聊失败，请重试',
        run: () => openSideChat(threadId),
      },
    ];
  };

  const resolveWorkspace = (value: any): MenuAction[] => {
    const path = str(value?.path);
    if (!path || path.length > 4096) return [];
    return [{
      id: 'copy-path',
      label: '复制工作区路径',
      failureLabel: '复制路径失败，请检查剪贴板权限',
      run: async () => {
        await copyText(path);
        notify('工作区路径已复制', true);
      },
    }];
  };

  const registerSession = () => menus.register({
    id: 'cmc.sessionTools.session',
    target: 'session',
    order: 300,
    resolve: resolveSession,
  });
  const registerWorkspace = () => menus.register({
    id: 'cmc.sessionTools.workspace',
    target: 'workspace',
    order: 300,
    resolve: resolveWorkspace,
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(registerSession, '@cmc/session-tools: session menu');
    ctx.effect(registerWorkspace, '@cmc/session-tools: workspace menu');
  } else {
    registerSession();
    registerWorkspace();
  }
}

const inject = ['contextMenus'];
const __cmcSessionTools = {
  sessionApi,
  threadPath,
  normalizeProjects,
  normalizeSections,
  fastLabel,
  autoContinueLabel,
  formatUntil,
  validThreadId,
  copyText,
  AUTO_CONTINUE_PRESETS,
  RESOLVE_BUDGET_MS,
  LIST_TTL_MS,
  STATE_TTL_MS,
};

export { apply, inject, __cmcSessionTools };
