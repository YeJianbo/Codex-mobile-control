import { hostBus } from '../../../../host-bus'
// @cmc/file-preview — 聊天内本地文件链接走原生 DSH 文档预览的中继插件，
// 并在原生预览页眉下方给文本文件加安卓同款的文件操作条。
//
// gateway-adapter 的 installFilePreview 捕获本地文件链接/tool-row 文件按钮后
// 同步派发 cmc:open-file-preview；本插件在持有 ctx 的作用域内把它翻译成
// ctx.sidebarRight.openResource(dsh-resource://file/session/<id>/<path>)，
// 由 DSH 原生右栏 dock 打开文件页（标题、关闭、渲染分发全是原生实现）。
// 会话取 sidebarRight.mounted（与 openResource 内部 require() 的会话一致），
// 工作目录取 sessions.list 的 cwd 并以 workingDirectory 投影兜底，与上游
// ui-chat 的 openFile（fileAddressFor + resolveWorkspacePath）同语义。
//
// 预览字节仍经 workspaceFiles/read RPC 到 gateway-adapter，再走主进程
// preview:file-grant 的项目包含校验后由网关项目文件 API 返回。操作条
// （编辑保存 / 查看差异 / 接受 / 回滚）不直接读盘：它只经 preload 的
// dshChat.api 调用主进程 chat:api，令牌留在主进程；主进程拿到请求后先
// 交 dsh-app/android-files.cjs 的精确白名单（与安卓 GatewayClient 同一
// 组 /api/projects/:id/... 路由），由网关再做项目包含校验。项目归属按
// 网关项目列表的最长路径前缀解析（与主进程 readWorkspacePreview 同义）。
// 路径含 .. 段、为空、超长或无挂载会话时同步 ack ok:false，adapter 不吞
// 点击、没有自制面板兜底。ack 在派发返回前同步发出，adapter 据此决定
// 是否 preventDefault。

const OPEN_EVENT = 'cmc:open-file-preview';
const ACK_EVENT = 'cmc:open-file-preview-ack';
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/';

/** Component-encode one id or path segment, keeping `:` literal for drive letters. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':');
}
/** Encode a `/`-separated path segment by segment. */
function encodePath(path: string): string {
  return path.split('/').map(encodeSegment).join('/');
}
/**
 * Build the address of a file read through one Session.
 * @returns the `dsh-resource://file/session/<sessionId>/<path>` address.
 */
function sessionFileAddress(sessionId: string, path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`;
}
/** Whether a path uses a Windows drive or UNC prefix. */
function isWindowsStylePath(value: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\');
}
/** Whether a path is absolute in either spelling the Host accepts. */
function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || isWindowsStylePath(path);
}
/**
 * Resolve a Workspace-relative path into the Host-facing spelling used by
 * path operations (mirrors ui-chat's openFile).
 */
function resolveWorkspacePath(cwd: string | undefined, path: string): string {
  if (isAbsoluteWorkspacePath(path)) return path;
  if (cwd === undefined || cwd === '') return path;
  const separator = isWindowsStylePath(cwd) && cwd.includes('\\') ? '\\' : '/';
  return `${cwd.replace(/[/\\]+$/, '')}${separator}${path.replace(/^(?:\.?[/\\])+/, '')}`;
}
/**
 * The address for a path as a caller holds it: a relative path, or an
 * absolute path inside the Session's workspace, becomes a `session`-scoped
 * address; an absolute path outside it keeps its absolute path in that
 * Session's address (mirrors ui-chat's fileAddressFor).
 */
function fileAddressFor(sessionId: string, cwd: string | undefined, path: string): string {
  const normalized = path.replace(/\\/g, '/');
  if (!isAbsoluteWorkspacePath(normalized)) return sessionFileAddress(sessionId, normalized);
  const root = cwd === undefined ? '' : cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (root !== '' && normalized === root) return sessionFileAddress(sessionId, '');
  if (root !== '' && normalized.startsWith(`${root}/`)) return sessionFileAddress(sessionId, normalized.slice(root.length + 1));
  return sessionFileAddress(sessionId, normalized);
}

/**
 * Fail-closed shape check before an address is built. The RPC layer repeats
 * containment (session scope + project grant), so this only keeps obviously
 * invalid paths out of the native dock.
 */
function validPreviewPath(path: unknown): path is string {
  return typeof path === 'string'
    && path.length > 0
    && path.length <= 1024
    && !path.includes('\0')
    && !path.replace(/\\/g, '/').split('/').includes('..');
}

// --- 安卓同款文件操作（编辑保存 / 差异 / 接受 / 回滚） -------------------
// 工具条挂在原生预览页眉下方：页眉是 PathLabel 的父元素，PathLabel 的
// title 即预览的绝对路径（data-textpreview-path）。只在文本预览状态
// （data-textpreview-state=text 的预览根）出现；目录/不支持/加载状态
// 没有可编辑的文本，不挂。所有请求只走 dshChat.api -> 主进程 chat:api
// -> android-files.cjs 白名单 -> gatewayRequest，渲染进程不持有令牌、
// 不按本地路径读盘。
const FILE_ACTIONS_ATTR = 'data-cmc-file-actions';
type DiffViewMode = 'file' | 'project';
interface ResolvedProjectPath { projectId: string; relPath: string }
interface GatewayBridgeLike { api: (method: string, path: string, body?: unknown) => Promise<any> }

/** Normalize a host absolute path to the `/`-separated spelling project resolution uses. */
function normalizeAbsolutePath(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined;
  const normalized = path.trim().replace(/\\/g, '/').replace(/^\/([a-zA-Z]:\/)/, '$1');
  if (!normalized || normalized.length > 2048 || normalized.includes('\0')) return undefined;
  if (normalized.split('/').includes('..')) return undefined;
  return normalized;
}
/**
 * Resolve an absolute file path to its gateway project + relative path:
 * the longest project-path prefix wins (mirrors the main process's
 * readWorkspacePreview), and a file at the project root directory
 * itself never resolves.
 */
function resolveProjectForPath(projects: unknown, absolutePath: unknown): ResolvedProjectPath | undefined {
  const normalized = normalizeAbsolutePath(absolutePath);
  if (!normalized || !Array.isArray(projects)) return undefined;
  let best: (ResolvedProjectPath & { base: string }) | undefined;
  for (const entry of projects) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, path } = entry as { id?: unknown; path?: unknown };
    if (typeof id !== 'string' || !id || typeof path !== 'string' || !path) continue;
    const base = normalizeAbsolutePath(path)?.replace(/\/+$/, '');
    if (!base) continue;
    const lowerPath = normalized.toLowerCase();
    const lowerBase = base.toLowerCase();
    if (lowerPath === lowerBase || !lowerPath.startsWith(`${lowerBase}/`)) continue;
    if (best && base.length <= best.base.length) continue;
    const relPath = normalized.slice(base.length + 1);
    if (!validPreviewPath(relPath)) continue;
    best = { projectId: id, relPath, base };
  }
  return best ? { projectId: best.projectId, relPath: best.relPath } : undefined;
}
/** `/api/projects/:id/file?path=<rel>` — the Android client's read/save target. */
function projectFileTarget(projectId: string, relPath: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(relPath)}`;
}
/** `/api/projects/:id/diff` — whole-project diff target. */
function projectDiffTarget(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/diff`;
}
/** `/api/projects/:id/diff/file?path=<rel>` — one file's patch target. */
function projectFileDiffTarget(projectId: string, relPath: string): string {
  return `${projectDiffTarget(projectId)}/file?path=${encodeURIComponent(relPath)}`;
}
/** `/api/projects/:id/diff/file/(accept|revert)?path=<rel>` — keep/discard one file's changes. */
function projectFileDiffActionTarget(projectId: string, relPath: string, action: 'accept' | 'revert'): string {
  return `${projectDiffTarget(projectId)}/file/${action}?path=${encodeURIComponent(relPath)}`;
}
function gatewayBridge(): GatewayBridgeLike | undefined {
  try {
    const bridge = (window as unknown as { dshChat?: { api?: unknown } }).dshChat;
    return bridge && typeof bridge.api === 'function' ? bridge as unknown as GatewayBridgeLike : undefined;
  } catch { return undefined; }
}
async function gatewayApi(method: string, target: string, body?: unknown): Promise<any> {
  const bridge = gatewayBridge();
  if (!bridge) throw new Error('网关连接不可用');
  return body === undefined ? bridge.api(method, target) : bridge.api(method, target, body);
}
function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error || '操作失败');
}

/**
 * Build the per-file action bar for one native text preview. The bar owns
 * its editor/diff state in the closure: the first 编辑 click loads the
 * gateway copy (`content` string only — anything else is reported, never
 * saved over), 保存 PUTs back only when the draft differs, 查看差异 shows
 * this file's patch by default and the whole project's on request, 接受
 * keeps the file's changes, and 回滚 always goes through the inline
 * two-step confirmation before it discards them.
 */
function createFileActionsToolbar(absolutePath: string): HTMLElement {
  const root = document.createElement('div');
  root.setAttribute(FILE_ACTIONS_ATTR, '');
  root.dataset.cmcFileActionsFor = absolutePath;
  root.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:6px 10px;font-size:12px;border-top:1px solid rgba(127,127,127,0.25)';
  const makeButton = (text: string): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.style.cssText = 'padding:2px 8px;border-radius:6px;border:1px solid rgba(127,127,127,0.45);background:transparent;color:inherit;cursor:pointer';
    return button;
  };
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center';
  const editBtn = makeButton('编辑');
  const saveBtn = makeButton('保存');
  const diffBtn = makeButton('查看差异');
  const acceptBtn = makeButton('接受');
  const revertBtn = makeButton('回滚');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.style.cssText = 'opacity:0.85';
  for (const node of [editBtn, saveBtn, diffBtn, acceptBtn, revertBtn, status]) bar.appendChild(node);

  const confirmRow = document.createElement('div');
  confirmRow.style.cssText = 'display:none;gap:6px;align-items:center;flex-wrap:wrap';
  const confirmText = document.createElement('span');
  confirmText.textContent = '回滚将还原此文件，确定继续吗？';
  const confirmBtn = makeButton('确认回滚');
  const cancelBtn = makeButton('取消');
  for (const node of [confirmText, confirmBtn, cancelBtn]) confirmRow.appendChild(node);

  const editor = document.createElement('textarea');
  editor.rows = 10;
  editor.spellcheck = false;
  editor.style.cssText = 'display:none;width:100%;box-sizing:border-box;min-height:160px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.5;padding:8px;resize:vertical';

  const diffWrap = document.createElement('div');
  diffWrap.style.cssText = 'display:none;flex-direction:column;gap:6px';
  const diffModes = document.createElement('div');
  diffModes.style.cssText = 'display:flex;gap:6px';
  const fileDiffBtn = makeButton('此文件');
  const projectDiffBtn = makeButton('全部项目');
  diffModes.appendChild(fileDiffBtn);
  diffModes.appendChild(projectDiffBtn);
  const diffView = document.createElement('pre');
  diffView.style.cssText = 'margin:0;max-height:320px;overflow:auto;padding:8px;font-size:12px;line-height:1.5;background:rgba(127,127,127,0.12);white-space:pre';
  diffWrap.appendChild(diffModes);
  diffWrap.appendChild(diffView);

  root.appendChild(bar);
  root.appendChild(confirmRow);
  root.appendChild(editor);
  root.appendChild(diffWrap);

  let busy = false;
  let loadedContent: string | null = null;
  let resolved: ResolvedProjectPath | null = null;
  let diffMode: DiffViewMode = 'file';

  const setStatus = (text: string): void => { status.textContent = text; };
  const refreshDisabled = (): void => {
    editBtn.disabled = busy;
    diffBtn.disabled = busy;
    acceptBtn.disabled = busy;
    revertBtn.disabled = busy;
    confirmBtn.disabled = busy;
    fileDiffBtn.disabled = busy;
    projectDiffBtn.disabled = busy;
    saveBtn.disabled = busy || loadedContent === null || editor.value === loadedContent;
  };
  const refreshDiffModes = (): void => {
    fileDiffBtn.setAttribute('aria-pressed', diffMode === 'file' ? 'true' : 'false');
    projectDiffBtn.setAttribute('aria-pressed', diffMode === 'project' ? 'true' : 'false');
  };
  const resolveProject = async (): Promise<ResolvedProjectPath> => {
    if (resolved) return resolved;
    const data = await gatewayApi('GET', '/api/projects');
    const list = Array.isArray(data?.projects) ? data.projects : [];
    const found = resolveProjectForPath(list, absolutePath);
    if (!found) throw new Error('此文件不在已授权的项目中，请在电脑网关添加对应目录后重试');
    resolved = found;
    return found;
  };
  const readCurrentContent = async (): Promise<string> => {
    const project = await resolveProject();
    const data = await gatewayApi('GET', projectFileTarget(project.projectId, project.relPath));
    if (typeof data?.content !== 'string') throw new Error('此文件不是可编辑的文本文件');
    return data.content;
  };
  const run = async (operation: () => Promise<string | undefined>): Promise<void> => {
    if (busy) return;
    busy = true;
    refreshDisabled();
    try {
      const message = await operation();
      if (message) setStatus(message);
    } catch (error) {
      setStatus(errorText(error));
    } finally {
      busy = false;
      refreshDisabled();
    }
  };
  const loadDiff = async (): Promise<string> => {
    const project = await resolveProject();
    if (diffMode === 'project') {
      const data = await gatewayApi('GET', projectDiffTarget(project.projectId));
      const stat = typeof data?.stat === 'string' ? data.stat : '';
      const diff = typeof data?.diff === 'string' ? data.diff : '';
      diffView.textContent = [stat, diff].filter(Boolean).join('\n') || '项目没有未提交的改动';
      return '已载入项目差异';
    }
    const data = await gatewayApi('GET', projectFileDiffTarget(project.projectId, project.relPath));
    const diff = typeof data?.diff === 'string' ? data.diff : '';
    diffView.textContent = diff || '此文件没有未提交的改动';
    return '已载入此文件差异';
  };
  // After a disk-side change (accept/revert), refresh an untouched draft
  // from the gateway; an unsaved draft is the user's text and stays put.
  const refreshDraftAfterDiskChange = async (): Promise<void> => {
    if (loadedContent === null || editor.value !== loadedContent) return;
    try {
      const content = await readCurrentContent();
      loadedContent = content;
      editor.value = content;
    } catch { /* keep the last loaded text; the caller's success status still stands */ }
  };

  editor.addEventListener('input', refreshDisabled);
  editBtn.addEventListener('click', () => {
    void run(async () => {
      if (loadedContent !== null) {
        editor.style.display = editor.style.display === 'none' ? 'block' : 'none';
        return editor.style.display === 'block' ? '继续编辑未保存的内容' : '已收起编辑器';
      }
      const content = await readCurrentContent();
      loadedContent = content;
      editor.value = content;
      editor.style.display = 'block';
      return '已载入文件内容';
    });
  });
  saveBtn.addEventListener('click', () => {
    void run(async () => {
      if (loadedContent === null) throw new Error('请先点击编辑载入文件');
      const content = editor.value;
      if (content.length > 1024 * 1024) throw new Error('文件内容过大，无法保存');
      if (content === loadedContent) return '没有未保存的修改';
      const project = await resolveProject();
      await gatewayApi('PUT', projectFileTarget(project.projectId, project.relPath), { content });
      loadedContent = content;
      return '已保存';
    });
  });
  diffBtn.addEventListener('click', () => {
    void run(async () => {
      if (diffWrap.style.display !== 'none') {
        diffWrap.style.display = 'none';
        return '已收起差异';
      }
      const message = await loadDiff();
      diffWrap.style.display = 'flex';
      return message;
    });
  });
  fileDiffBtn.addEventListener('click', () => {
    void run(async () => {
      diffMode = 'file';
      refreshDiffModes();
      const message = await loadDiff();
      diffWrap.style.display = 'flex';
      return message;
    });
  });
  projectDiffBtn.addEventListener('click', () => {
    void run(async () => {
      diffMode = 'project';
      refreshDiffModes();
      const message = await loadDiff();
      diffWrap.style.display = 'flex';
      return message;
    });
  });
  acceptBtn.addEventListener('click', () => {
    void run(async () => {
      const project = await resolveProject();
      await gatewayApi('POST', projectFileDiffActionTarget(project.projectId, project.relPath, 'accept'), {});
      await refreshDraftAfterDiskChange();
      if (diffWrap.style.display !== 'none') await loadDiff();
      return '已接受此文件的改动';
    });
  });
  revertBtn.addEventListener('click', () => {
    confirmRow.style.display = 'flex';
    setStatus('等待确认回滚');
    try { confirmBtn.focus(); } catch { /* focus is best-effort */ }
  });
  cancelBtn.addEventListener('click', () => {
    confirmRow.style.display = 'none';
    setStatus('');
  });
  confirmBtn.addEventListener('click', () => {
    void run(async () => {
      const project = await resolveProject();
      await gatewayApi('POST', projectFileDiffActionTarget(project.projectId, project.relPath, 'revert'), {});
      confirmRow.style.display = 'none';
      await refreshDraftAfterDiskChange();
      if (diffWrap.style.display !== 'none') await loadDiff();
      return '已回滚此文件';
    });
  });

  refreshDisabled();
  refreshDiffModes();
  return root;
}

/**
 * Watch the native dock for text previews and mount one action bar per
 * preview header. React owns the header, so mounting is repeated after
 * every mutation that leaves a header unmarked; the header's
 * `cmcFileActionsFor` mark (and a path change that reuses the header
 * node) keeps exactly one bar per header. Returns the teardown, which
 * disconnects the observer and removes every mounted bar.
 */
function installFileActionsToolbar(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined'
    || !document.documentElement || typeof document.querySelectorAll !== 'function') return () => {};
  const scan = (): void => {
    document.querySelectorAll('[data-textpreview-path]').forEach((label) => {
      const rootEl = label.closest?.('[data-textpreview-url]') as HTMLElement | null | undefined;
      const state = rootEl?.dataset?.textpreviewState;
      if (state && state !== 'text') return;
      const absolutePath = normalizeAbsolutePath(label.getAttribute?.('title') || label.textContent || '');
      if (!absolutePath || !validPreviewPath(absolutePath)) return;
      const header = label.parentElement as HTMLElement | null;
      if (!header || !header.dataset) return;
      if (header.dataset.cmcFileActionsFor === absolutePath) return;
      const sibling = header.nextElementSibling as HTMLElement | null;
      if (sibling?.dataset?.cmcFileActionsFor === absolutePath) {
        header.dataset.cmcFileActionsFor = absolutePath;
        return;
      }
      if (sibling && typeof sibling.hasAttribute === 'function' && sibling.hasAttribute(FILE_ACTIONS_ATTR)) {
        try { sibling.remove(); } catch { /* a stale bar from a previous path; replacing it below */ }
      }
      const toolbar = createFileActionsToolbar(absolutePath);
      header.dataset.cmcFileActionsFor = absolutePath;
      const headerAny = header as unknown as { after?: (node: Node) => void };
      if (typeof headerAny.after === 'function') headerAny.after(toolbar);
      else if (header.parentElement) header.parentElement.insertBefore(toolbar, header.nextSibling);
    });
  };
  let observer: MutationObserver | undefined;
  let frame = 0;
  const scheduleScan = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; scan(); });
  };
  try {
    observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-textpreview-state', 'data-textpreview-path', 'title'],
    });
  } catch { observer = undefined; }
  scan();
  return () => {
    if (frame) cancelAnimationFrame(frame);
    try { observer?.disconnect(); } catch { /* already disconnected */ }
    document.querySelectorAll(`[${FILE_ACTIONS_ATTR}]`).forEach((el) => {
      const node = el as unknown as { remove?: () => void };
      if (typeof node.remove === 'function') node.remove();
    });
  };
}

interface SidebarRightLike {
  mounted?: { getSnapshot: () => string | undefined };
  openResource: (address: string, options?: { params?: { line: number } }) => void;
}
interface SessionsLike {
  list?: { getSnapshot: () => { byId?: Record<string, { cwd?: unknown }> } };
  binding?: (sessionId: string) => {
    session?: { projections?: { faceOf: (key: string) => { getSnapshot: () => unknown } } };
  } | undefined;
}
interface FilePreviewCtx {
  sidebarRight: SidebarRightLike;
  sessions?: SessionsLike;
  effect?: (fn: () => unknown, label?: string) => unknown;
}

function workingDirectoryOf(ctx: FilePreviewCtx, sessionId: string): string | undefined {
  try {
    const value = ctx.sessions?.binding?.(sessionId)?.session?.projections?.faceOf('workingDirectory')?.getSnapshot?.();
    return typeof value === 'string' && value ? value : undefined;
  } catch { return undefined; }
}

function apply(ctx: FilePreviewCtx): void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent).detail || {};
    const requestId = typeof detail.requestId === 'string' ? detail.requestId : '';
    const ack = (ok: boolean, error?: string) => {
      try {
        hostBus().emit(ACK_EVENT, { requestId, ok, ...(error ? { error } : {}) });
      } catch { /* ack is best-effort; the click decision already settled */ }
    };
    if (!validPreviewPath(detail.path)) { ack(false, 'invalid-path'); return; }
    let sessionId: string | undefined;
    try { sessionId = ctx.sidebarRight?.mounted?.getSnapshot?.(); } catch { sessionId = undefined; }
    if (typeof sessionId !== 'string' || !sessionId) { ack(false, 'no-mounted-session'); return; }
    const cwdValue = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.cwd;
    const cwd = typeof cwdValue === 'string' && cwdValue ? cwdValue : undefined;
    const address = fileAddressFor(sessionId, cwd, resolveWorkspacePath(workingDirectoryOf(ctx, sessionId), detail.path));
    try {
      const line = detail.line;
      if (Number.isSafeInteger(line) && line >= 1) ctx.sidebarRight.openResource(address, { params: { line } });
      else ctx.sidebarRight.openResource(address);
    } catch (error) {
      ack(false, error instanceof Error ? error.message : String(error));
      return;
    }
    ack(true);
  };
  const register = () => {
    window.addEventListener(OPEN_EVENT, handler);
    const stopToolbar = installFileActionsToolbar();
    return () => {
      window.removeEventListener(OPEN_EVENT, handler);
      stopToolbar();
    };
  };
  if (typeof ctx.effect === 'function') ctx.effect(register, '@cmc/file-preview: native preview relay');
  else register();
}

const inject = ['sidebarRight', 'sessions'];
const __cmcFilePreview = {
  OPEN_EVENT,
  ACK_EVENT,
  FILE_ACTIONS_ATTR,
  sessionFileAddress,
  resolveWorkspacePath,
  fileAddressFor,
  validPreviewPath,
  normalizeAbsolutePath,
  resolveProjectForPath,
  projectFileTarget,
  projectDiffTarget,
  projectFileDiffTarget,
  projectFileDiffActionTarget,
  installFileActionsToolbar,
  apply,
};

export { apply, inject, __cmcFilePreview };
