// @cmc/huddle 工作区 Git 变更契约归一、查询路径与 diff 行分类。
import type { WorkspaceChange, WorkspaceChangeDiff } from './types';
import { bool, str } from './shared';
import { normalizeFiles } from './snapshot';

export const WORKSPACE_CHANGES_PAGE = 50;
export const GIT_DIFF_PLAIN_LINE_LIMIT = 1500;

/** 工作区变更单条归一：无完整 commit 丢弃；可选字段只在服务端真实给出时建键，source 只认 agent，其余为 unknown。 */
export function normalizeWorkspaceChange(raw: unknown): WorkspaceChange | null {
  const c = raw && typeof raw === 'object' ? raw : null;
  if (!c) return null;
  const r = c as Record<string, unknown>;
  const commit = str(r.commit).trim();
  if (!commit) return null;
  const out: WorkspaceChange = {
    commit, createdAt: str(r.createdAt), files: normalizeFiles(r.files) || [],
    source: str(r.source) === 'agent' ? 'agent' : 'unknown',
  };
  const opt = (key: 'sessionId' | 'harness' | 'agentName' | 'parentId' | 'parentName' | 'taskId' | 'turnId' | 'itemId' | 'summary') => {
    const v = str(r[key]).trim();
    if (v) out[key] = key === 'summary' ? v.slice(0, 500) : v;
  };
  opt('sessionId'); opt('harness'); opt('agentName'); opt('parentId'); opt('parentName');
  opt('taskId'); opt('turnId'); opt('itemId'); opt('summary');
  return out;
}

/** 工作区变更页归一：按完整 commit 去重保序；next 为下一页 before 游标（完整 commit），缺失/"null" 不建。 */
export function normalizeWorkspaceChangesPage(payload: unknown): { items: WorkspaceChange[]; next: string | null } {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const list = Array.isArray(p.items) ? p.items : [];
  const items: WorkspaceChange[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const item = normalizeWorkspaceChange(raw);
    if (!item || seen.has(item.commit)) continue;
    seen.add(item.commit);
    items.push(item);
    if (items.length >= 500) break;
  }
  const next = str(p.next).trim();
  return { items, next: next && next !== 'null' ? next : null };
}

/** 变更列表路径（相对 huddleApi）：sessionId 必带，before/agentId（会话 ID）/file（相对路径）有值才附。 */
export function buildWorkspaceChangesPath(sessionId: string, opts: { limit?: number; before?: string; agentId?: string; file?: string }): string {
  let path = `changes?sessionId=${encodeURIComponent(sessionId)}&limit=${opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : WORKSPACE_CHANGES_PAGE}`;
  const before = str(opts.before).trim();
  if (before) path += `&before=${encodeURIComponent(before)}`;
  const agentId = str(opts.agentId).trim();
  if (agentId) path += `&agentId=${encodeURIComponent(agentId)}`;
  const file = str(opts.file).trim();
  if (file) path += `&file=${encodeURIComponent(file)}`;
  return path;
}

/** 单条 diff 路径：完整 commit 入路径段，工作区 sessionId 走查询。 */
export function buildWorkspaceChangeDiffPath(commit: string, sessionId: string): string {
  return `changes/${encodeURIComponent(commit)}?sessionId=${encodeURIComponent(sessionId)}`;
}

export function normalizeWorkspaceChangeDiff(payload: unknown): WorkspaceChangeDiff {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  return { diff: str(p.diff), truncated: bool(p.truncated) };
}

/** 短 commit 显示（完整值仍在 title/属性里）；非十六进制长串原样。 */
export function shortCommit(commit: string): string {
  return /^[0-9a-f]{12,}$/i.test(commit) ? commit.slice(0, 8) : commit;
}

/** Agent 文案：有真实 agentName/sessionId 用它；都没有时未知来源如实说未知，Agent 来源不编造名字。 */
export function workspaceChangeAgentText(change: WorkspaceChange): string {
  if (change.agentName) return `Agent ${change.agentName}`;
  if (change.sessionId) return `Agent ${change.sessionId}`;
  return change.source === 'unknown' ? '来源未知' : '';
}

/** 发起人文案：优先真实 parentName/parentId；未知的未知来源明说未知，Agent 来源无父级信息不显示。 */
export function workspaceChangeInitiatorText(change: WorkspaceChange): string {
  if (change.parentName) return `发起人 ${change.parentName}`;
  if (change.parentId) return `发起人 ${change.parentId}`;
  return change.source === 'unknown' ? '发起人 未知来源' : '';
}

/** diff 行分类：@@ 为分块头，diff --git/---/+++ 为文件头，+ 增、- 删，其余上下文。 */
export function gitDiffLineKind(line: string): 'add' | 'del' | 'hunk' | 'meta' | 'context' {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ') || line === '---' || line === '+++') return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'context';
}
