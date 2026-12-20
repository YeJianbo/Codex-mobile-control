// @cmc/huddle 基础常量、原生类型转换、标签映射与统一网关请求封装。

export const MAX_PANELS = 4;
export const EVENTS_PAGE = 50;
export const REQUEST_TIMEOUT_MS = 10000;
export const MESSAGE_MAX = 8000;

export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
export const bool = (v: unknown): boolean => v === true;

export function finiteNonNegative(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

export const AGENT_STATUS_LABELS: Record<string, string> = {
  idle: '待命', running: '执行中', waiting_approval: '等待确认',
  waiting_lease: '等待租约', error: '错误',
  starting: '启动中', waiting: '等待中', queued: '等待中', pending: '等待中', failed: '失败',
  interrupted: '已停止', cancelled: '已停止', canceled: '已停止', timeout: '超时',
};

export const GROUP_STATUS_LABELS: Record<string, string> = {
  idle: '待命', running: '执行中', waiting_approval: '等待确认',
  waiting_lease: '等待租约', error: '错误', completed: '已完成', settled: '已完成',
};

export function statusLabel(status: string): string {
  return AGENT_STATUS_LABELS[status] || GROUP_STATUS_LABELS[status] || status || '状态未知';
}

export function kindLabel(kind: string): string {
  if (kind === 'workflow') return '工作流';
  if (kind === 'batch') return '批次';
  if (kind === 'huddle') return 'Huddle';
  return kind || '组';
}

export const WAITING_REASON_LABELS: Record<string, string> = {
  waiting_lease: '等待租约', waiting_dependency: '等待依赖',
  waiting_approval: '等待确认', queued: '排队中',
};

export function waitingReasonLabel(reason: string): string {
  return WAITING_REASON_LABELS[reason] || reason || '';
}

export const TERMINAL_STATE_LABELS: Record<string, string> = {
  completed: '已完成', failed: '失败', interrupted: '已中断', skipped: '已跳过',
};

export function terminalStateLabel(state: string): string {
  return TERMINAL_STATE_LABELS[state] || state || '';
}

export const AGENT_ACTION_LABELS: Record<string, string> = {
  steer: '引导', pause: '暂停', resume: '恢复', retry: '重试', cancel: '取消',
};

export function agentActionLabel(action: string): string {
  return AGENT_ACTION_LABELS[action] || action;
}

/** 群事件类别文案：提问/回复走 peer_message，交接与状态变更单独标注。 */
export function eventKindLabel(kind: string): string {
  if (kind === 'handoff') return '交接';
  if (kind === 'status') return '状态';
  if (kind === 'peer_message') return '消息';
  return kind || '消息';
}

export function timeText(value: unknown): string {
  const raw = typeof value === 'number' ? value : Date.parse(str(value));
  if (!Number.isFinite(raw) || raw <= 0) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 带秒时间（详情实时进展用）：与 timeText 同口径解析，补到秒。 */
export function timeTextSec(value: unknown): string {
  const raw = typeof value === 'number' ? value : Date.parse(str(value));
  if (!Number.isFinite(raw) || raw <= 0) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function errorText(error: unknown): string {
  const message = String((error as { message?: unknown })?.message || error || '').trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时/i.test(message)) {
    return '网关离线，协作台暂时不可用；单聊不受影响';
  }
  if (/404|not found|未提供此管理操作|不存在/i.test(message)) {
    return '协作台接口未就绪（网关尚未提供 huddle 服务）';
  }
  return message ? message.slice(0, 200) : '读取失败';
}

export function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('网关请求超时')), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

export function newRequestId(prefix: string): string {
  let suffix = '';
  try {
    const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid) suffix = uuid;
  } catch { /* fall through */ }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}-${Date.now().toString(36)}-${suffix}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 160);
}

/** 展示用模型名：去掉 harness/provider 前缀（`pi::provider/model` → `model`），无前缀时原样。 */
export function displayModelName(raw: unknown): string {
  const text = str(raw).trim();
  if (!text) return '';
  let name = text.includes('::') ? text.slice(text.indexOf('::') + 2) : text;
  if (name.includes('/')) name = name.split('/').pop() || name;
  return name.trim();
}

/** 桌面 bridge（main 精确白名单）或浏览器同源 fetch + cmc.token。path 为 huddle 下相对路径或 / 开头的绝对路径。 */
export async function huddleApi(method: string, path: string, body?: unknown): Promise<unknown> {
  const full = path.startsWith('/') ? path : '/api/console-management/huddle/' + path;
  const bridge = (window as unknown as { dshChat?: { api?: (m: string, p: string, b?: unknown) => Promise<unknown> } }).dshChat;
  if (bridge && typeof bridge.api === 'function') {
    return body === undefined ? bridge.api(method, full) : bridge.api(method, full, body);
  }
  const headers: Record<string, string> = {};
  try {
    const token = window.localStorage?.getItem('cmc.token') || '';
    if (token) headers.Authorization = 'Bearer ' + token;
  } catch { /* localStorage 不可用时无 token 请求，服务端会拒绝 */ }
  const init: RequestInit = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await window.fetch(full, init);
  let data: unknown = null;
  try { data = await response.json(); } catch { /* 非 JSON 响应按失败处理 */ }
  if (!response.ok) {
    const err = (data as { error?: unknown })?.error;
    const code = typeof err === 'string' ? err : '';
    const detail = (err as { message?: string })?.message || str((data as { message?: unknown })?.message);
    // code 与服务端 message、状态码一并透出：501 未接通等结构化错误要能被上层准确识别（不只剩错误码）。
    throw new Error([code, detail].filter(Boolean).join(': ') || `请求失败（${response.status}）`);
  }
  return data;
}

/** 当前助手作用域：与 open-session 补丁同源读法（catalog.current，缺省 cmc.dsh.harness）。 */
export function currentHarnessId(): string {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem('cmc.dsh.harness.catalog') || 'null') as { current?: unknown } | null;
    const cur = str(parsed?.current);
    if (cur) return cur;
  } catch { /* localStorage 不可用时走原始键 */ }
  try { return str(window.localStorage?.getItem('cmc.dsh.harness')); } catch { return ''; }
}

/** 等待一个窗口事件的 detail（谓词命中或超时返回 null）；无 addEventListener 时立即按超时处理。 */
export function waitForWindowEvent(
  eventName: string,
  predicate: (detail: any) => boolean,
  timeoutMs: number,
): Promise<any> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: any) => {
      if (settled) return;
      settled = true;
      try { window.removeEventListener(eventName, onEvent as EventListener); } catch { /* 已退订 */ }
      clearTimeout(timer);
      resolve(value);
    };
    const onEvent = (event: any) => {
      let matched = false;
      try { matched = predicate(event?.detail); } catch { matched = false; }
      if (matched) finish(event?.detail ?? null);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    try {
      if (typeof window.addEventListener !== 'function') { finish(null); return; }
      window.addEventListener(eventName, onEvent as EventListener);
    } catch { finish(null); }
  });
}

/** 等待助手切换落定：cmc:harness 的 current 命中目标（或已被 rejected）。已在目标作用域直接成功。 */
export async function waitForHarness(target: string, timeoutMs: number): Promise<boolean> {
  if (!target || currentHarnessId() === target) return true;
  const detail = await waitForWindowEvent('cmc:harness', (d) => d?.current === target || d?.rejected === target, timeoutMs);
  return !!detail && detail.current === target;
}
