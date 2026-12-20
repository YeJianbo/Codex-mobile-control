// @cmc/huddle 会话尾部活动行、详情实时进展步骤与近期改动文件归一。
import type { FileChange, LiveStep } from './types';
import { str } from './shared';
import { isDispatchTemplateLine } from './agent-view-model';

/** 单条会话事件 → 尾部行（无代表文本返回 null；delta/output 碎片跳过）。 */
export function tailEntryForEvent(raw: unknown): { id: string; text: string } | null {
  const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const type = str(e.type);
  if (type === 'message.delta' || type === 'tool.output') return null;
  let text = '';
  if (type === 'file.changed') {
    const files = Array.isArray(e.files) ? e.files.map((f) => str(f)).filter(Boolean) : [];
    text = files.length ? '改 ' + files.join(', ') : '';
  } else if (type === 'tool.started') {
    text = [str(e.toolName || e.name || e.title), str(e.detail)].filter(Boolean).join(' ');
  } else if (type === 'user.message') {
    text = '你：' + str(e.text || e.message);
  } else {
    text = str(e.text || e.message || e.detail || e.title || e.output);
  }
  if (/项目目录[:：]/.test(text) && /本轮权限（父会话实际授予）/.test(text)) return null;
  text = text.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!text) return null;
  return { id: str(e.eventId || e.id), text };
}

/** 会话尾部活动行：只取有文本的代表性事件（跳过 delta/output 流式碎片），留最后 4 行。 */
export function tailEntries(events: unknown): Array<{ id: string; text: string }> {
  const list = Array.isArray(events) ? events : [];
  const seen = new Set<string>();
  const out: Array<{ id: string; text: string }> = [];
  for (const raw of list) {
    const entry = tailEntryForEvent(raw);
    if (!entry) continue;
    if (entry.id) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
    }
    out.push(entry);
  }
  return out;
}

export function tailLines(events: unknown): string[] {
  return tailEntries(events).slice(-4).map((e) => e.text);
}

const LIVE_PLACEHOLDER_RE = /^(处理中|正在处理|正在思考|思考中|thinking|processing|working)[.…]*$/i;
const LIVE_SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,}|(api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*\S{4,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

/** 公开助手文本清洗：去围栏代码块、派发模板行、秘密与占位符，折叠空白，有界保留最近部分。 */
export function cleanLiveProgressText(raw: unknown): string {
  let text = str(raw);
  if (!text.trim()) return '';
  if (text.includes('```')) {
    text = text.replace(/```[\s\S]*?```/g, ' ');
    if (!text.trim()) return '';
  }
  if (LIVE_SECRET_RE.test(text)) return '';
  if (/本轮权限（父会话实际授予）/.test(text) && /项目目录[:：]/.test(text)) return '';
  const lines = text.split('\n').map((l) => l.trim())
    .filter((l) => l && !isDispatchTemplateLine(l) && !LIVE_SECRET_RE.test(l) && !LIVE_PLACEHOLDER_RE.test(l));
  const joined = lines.join(' ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
  if (!joined || LIVE_SECRET_RE.test(joined) || LIVE_PLACEHOLDER_RE.test(joined)) return '';
  return joined.length > 360 ? '…' + joined.slice(-359) : joined;
}

/** 结构化文件目标（脱敏为文件名）：只读 files/path/file/target 等结构化字段，绝不取 command 参数。 */
export function liveFileTargets(e: Record<string, unknown>): string[] {
  const out: string[] = [];
  const pushRaw = (v: unknown) => {
    const s = typeof v === 'string' ? v.trim()
      : v && typeof v === 'object' ? str((v as Record<string, unknown>).path) || str((v as Record<string, unknown>).file) || str((v as Record<string, unknown>).name) : '';
    if (!s) return;
    const base = s.split(/[\\/]/).filter(Boolean).pop() || s;
    if (base && !out.includes(base)) out.push(base);
  };
  const input = (e.input && typeof e.input === 'object' ? e.input : {}) as Record<string, unknown>;
  const args = (e.args && typeof e.args === 'object' ? e.args : {}) as Record<string, unknown>;
  for (const key of ['files', 'filePaths', 'paths'] as const) {
    if (Array.isArray(e[key])) for (const f of e[key] as unknown[]) pushRaw(f);
  }
  for (const src of [e, input, args] as Array<Record<string, unknown>>) {
    for (const key of ['path', 'file', 'filePath', 'filepath', 'target'] as const) pushRaw(src[key]);
    if (Array.isArray(src.files)) for (const f of src.files) pushRaw(f);
  }
  return out.slice(0, 6);
}

const LIVE_TOOL_ACTION_LABELS: Record<string, string> = {
  read: '读取', edit: '编辑', write: '写入', apply_patch: '编辑', patch: '编辑', str_replace: '编辑',
  exec_command: '执行命令', write_stdin: '等待命令输出', view_image: '查看图片', bash: '执行命令', exec: '执行命令', shell: '执行命令', run: '执行命令',
  grep: '搜索', search: '搜索', glob: '查找文件', list: '列出', ls: '列出',
  webfetch: '获取', fetch: '获取', websearch: '搜索',
  todowrite: '更新计划', todo: '更新计划', task: '调用子任务',
};

/** 工具名 → 展示动作（只用工具名本身，不读命令参数；未知工具名清洗后原样短名）。 */
function liveToolActionLabel(toolName: string): string {
  const seg = (toolName.split(/[.:/]/).pop() || toolName).trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (LIVE_TOOL_ACTION_LABELS[seg]) return LIVE_TOOL_ACTION_LABELS[seg];
  const clean = toolName.trim().replace(/\s+/g, ' ').slice(0, 32);
  return clean ? `工具 ${clean}` : '执行工具';
}

/** 事件时间戳归一：数值转 ISO，字符串原样（展示层再解析到秒）。 */
export function liveEventAt(e: Record<string, unknown>): string {
  const raw = e.updatedAt ?? e.createdAt ?? e.timestamp ?? e.time ?? e.at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw).toISOString();
  return str(raw);
}

/**
 * 单条会话事件 → 实时步骤（0..n）：delta 在 acc 内按 item 累积（兼容增量块与累计快照），
 * plan.updated 展开步骤，tool.started/completed 同 itemId 后合并者覆盖，file.changed 为完成步。
 */
export function liveStepsFromEvent(raw: unknown, acc: Map<string, string>): LiveStep[] {
  const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const type = str(e.type);
  if (!type) return [];
  const at = liveEventAt(e);
  const phase = str(e.phase).toLowerCase();
  const role = str(e.role).toLowerCase();
  const itemKey = str(e.itemId) || str(e.callId) || str(e.toolCallId) || str(e.messageId) || str(e.id) || str(e.eventId);
  // 轮次边界由 DetailLiveProgress 处理（turn.started 清空旧轮、turn.completed 转最近），此处不产步。
  if (type === 'turn.started' || type === 'turn.completed') return [];
  // Conversation replies stay in chat. Only explicit updates belong here.
  if (type === 'message.delta') {
    if (role === 'system' || role === 'user') return [];
    if (phase && phase !== 'commentary') return [];
    const key = itemKey || 'current';
    const chunk = str(e.delta) || str(e.text) || str(e.content);
    const prev = acc.get(key) || '';
    let combined = prev;
    if (chunk) {
      if (e.textSnapshot === true || e.textComplete === true || (prev && chunk.startsWith(prev))) combined = chunk;
      else if (prev && prev.startsWith(chunk)) combined = prev;
      else combined = prev + chunk;
      acc.set(key, combined.slice(-2048));
    }
    const report = /^\s*进展[:：]\s*([^\r\n]+)/.exec(combined);
    const text = report ? cleanLiveProgressText(report[1]).slice(0, 120) : '';
    return text ? [{ id: 'msg:' + key, kind: 'progress', text, state: 'info', at }] : [];
  }
  if (type === 'plan.updated') {
    const arrRaw = [e.plan, e.steps, e.items, e.tasks].find((v) => Array.isArray(v)) as unknown[] | undefined;
    const out: LiveStep[] = [];
    const currentIndex = typeof e.currentStepIndex === 'number' ? e.currentStepIndex
      : typeof e.activeStepIndex === 'number' ? e.activeStepIndex : -1;
    if (arrRaw) {
      arrRaw.forEach((item, i) => {
        const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const text = cleanLiveProgressText(str(o.text) || str(o.title) || str(o.content) || str(o.step) || (typeof item === 'string' ? item : ''));
        if (!text) return;
        const st = str(o.status || o.state).toLowerCase();
        if (['completed', 'complete', 'done', 'finished'].includes(st)) {
          out.push({ id: 'plan-done:' + text, kind: 'plan', text, state: 'done', at });
        } else if (['in_progress', 'running', 'current', 'active', 'doing'].includes(st) || i === currentIndex) {
          out.push({ id: 'plan-current', kind: 'plan', text, state: 'running', at });
        }
      });
      return out;
    }
    const activeLine = /^(?:进行中\s*|[-*]\s*\[[\/~]\]\s*)(.+)$/m.exec(str(e.text));
    const text = cleanLiveProgressText(str(e.currentStep) || str(e.activeStep) || activeLine?.[1]);
    return text ? [{ id: 'plan-current', kind: 'plan', text, state: 'running', at }] : [];
  }
  if (type === 'tool.started' || type === 'tool.completed' || type === 'tool.failed' || type === 'tool.cancelled' || type === 'tool.canceled') {
    const toolName = str(e.toolName) || str(e.name) || str(e.tool) || str(e.title);
    const targets = liveFileTargets(e);
    const action = liveToolActionLabel(toolName);
    const text = targets.length ? `${action} ${targets[0]}${targets.length > 1 ? ` 等 ${targets.length} 个文件` : ''}` : action;
    const key = itemKey || `${toolName}|${targets[0] || ''}`;
    // completed 的失败/取消不得标成已完成：按 status/state/result 与 ok/error 判 failed/cancelled。
    const st = str(e.status || e.state || e.result).toLowerCase();
    let state: LiveStep['state'] = 'running';
    if (type === 'tool.failed' || ((type === 'tool.completed') && (['error', 'failed', 'failure'].includes(st) || e.ok === false || Boolean(e.error)))) {
      state = 'failed';
    } else if (type === 'tool.cancelled' || type === 'tool.canceled' || ((type === 'tool.completed') && ['cancelled', 'canceled', 'aborted'].includes(st))) {
      state = 'cancelled';
    } else if (type === 'tool.completed') {
      state = 'done';
    }
    return [{ id: 'tool:' + key, kind: 'tool', text, state, at }];
  }
  if (type === 'file.changed') {
    const targets = liveFileTargets(e);
    if (!targets.length) return [];
    const text = targets.length > 2 ? `改 ${targets[0]}、${targets[1]} 等 ${targets.length} 个文件` : `改 ${targets.join('、')}`;
    return [{ id: 'file:' + (str(e.eventId) || str(e.id) || `${targets.join(',')}|${at}`), kind: 'file', text, state: 'done', at }];
  }
  // 整条助手消息不再从正文猜测当前工作：公开 commentary 已由上面的 delta 分支处理，
  // 显式上报以服务端 doing（doingSource=reported）为准；整条到达仅清理该 item 的 delta 累积。
  if (['message.completed', 'message.done', 'assistant.message', 'final_answer', 'message.final'].includes(type) || phase === 'final_answer') {
    acc.delete(itemKey || 'current');
  }
  return [];
}

/** 合并实时步骤：同 id 更新者胜出并刷新时序，同文完成步去重，按时间（缺时按到达序）倒序保留最近 40 步。 */
export function mergeLiveSteps(prev: LiveStep[], incoming: LiveStep[]): LiveStep[] {
  if (!incoming.length) return prev;
  let seq = prev.reduce((m, s) => Math.max(m, s.seq || 0), 0);
  const byId = new Map<string, LiveStep>();
  for (const s of prev) byId.set(s.id, s);
  for (const s of incoming) {
    seq += 1;
    // 同 id 更新（tool.completed 等）：新步只剩动作名而旧步带文件目标时保住旧文本，只更新状态/时间。
    const prevStep = byId.get(s.id);
    if (prevStep && Date.parse(prevStep.at) > Date.parse(s.at)) continue;
    const text = prevStep && s.kind === 'tool' && (s.text === '执行工具' || prevStep.text.startsWith(s.text)) ? prevStep.text : s.text;
    byId.set(s.id, { ...s, text, seq });
  }
  const stamp = (s: LiveStep): number => { const t = Date.parse(s.at); return Number.isFinite(t) ? t : 0; };
  const deduped = new Map<string, LiveStep>();
  // 先按时序升序过一遍：同状态同文本的完成步只留最新一条。
  for (const s of [...byId.values()].sort((a, b) => (stamp(a) - stamp(b)) || ((a.seq || 0) - (b.seq || 0)))) {
    const key = s.state + ':' + s.text;
    const terminal = s.state === 'done' || s.state === 'failed' || s.state === 'cancelled';
    if (terminal) deduped.delete(key);
    deduped.set(terminal ? key : s.id, s);
  }
  return [...deduped.values()]
    .sort((a, b) => (stamp(b) - stamp(a)) || ((b.seq || 0) - (a.seq || 0)))
    .slice(0, 40);
}

/** 从会话事件里归一文件改动：file.changed（带 diff 时优先）与工具事件的 files[]，按路径去重。 */
export function normalizeChanges(events: unknown): FileChange[] {
  const list = Array.isArray(events) ? events : [];
  const byPath = new Map<string, FileChange>();
  for (const raw of list) {
    const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const paths = Array.isArray(e.files) ? e.files.map((f) => str(f)).filter(Boolean) : [];
    if (!paths.length) continue;
    const change: FileChange = {
      path: '', eventId: str(e.eventId), groupId: str(e.activityGroupId), diff: str(e.diff),
    };
    for (const p of paths) {
      const existing = byPath.get(p);
      if (!existing || (!existing.diff && change.diff)) byPath.set(p, { ...change, path: p });
    }
  }
  return [...byPath.values()];
}
