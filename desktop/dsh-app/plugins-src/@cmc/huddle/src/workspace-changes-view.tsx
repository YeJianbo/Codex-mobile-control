// @cmc/huddle 工作区 Git 变更视图、分页状态与轻量 diff 渲染。
import * as React from 'react';
import type { AgentNode, HuddleSnapshot, HuddleViewId, WorkspaceChange, WorkspaceChangeDiff } from './types';
import { errorText, huddleApi, REQUEST_TIMEOUT_MS, str, timeText, timeTextSec, withTimeout } from './shared';
import { styles } from './styles';
import { agentLabel, isRealSession } from './agent-view-model';
import {
  buildWorkspaceChangeDiffPath,
  buildWorkspaceChangesPath,
  GIT_DIFF_PLAIN_LINE_LIMIT,
  gitDiffLineKind,
  normalizeWorkspaceChangeDiff,
  normalizeWorkspaceChangesPage,
  shortCommit,
  WORKSPACE_CHANGES_PAGE,
  workspaceChangeAgentText,
  workspaceChangeInitiatorText,
} from './workspace-changes';

/**
 * 轻量 Git diff 渲染：逐行红删/绿增、@@ 分块高亮；超过 1500 行只渲染单个纯文本块避免 DOM 过多。
 * 只在展开态挂载，折叠时由调用方不渲染本组件。
 */
export function GitDiffView({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  if (lines.length > GIT_DIFF_PLAIN_LINE_LIMIT) {
    return (
      <div>
        <p style={styles.rowMeta}>diff 共 {lines.length} 行，已以纯文本显示。</p>
        <pre style={{ ...styles.pre, maxHeight: '260px', overflow: 'auto', margin: '6px 0' }}>{diff}</pre>
      </div>
    );
  }
  return (
    <div className="cmc-huddle-git-diff" aria-label="Git diff">
      {lines.map((line, i) => {
        const kind = gitDiffLineKind(line);
        return <div key={i} className={`cmc-huddle-git-diff-line cmc-huddle-git-diff-${kind}`}>{line || '\u00a0'}</div>;
      })}
    </div>
  );
}

export interface WorkspaceChangesState {
  gitItems: WorkspaceChange[];
  gitNext: string | null;
  gitBusy: 'first' | 'more' | '';
  gitError: string;
  gitWorkspaceManual: string;
  setGitWorkspaceManual: (v: string) => void;
  gitAgentFilter: string;
  setGitAgentFilter: (v: string) => void;
  gitFileInput: string;
  setGitFileInput: (v: string) => void;
  gitFileFilter: string;
  setGitFileFilter: (v: string) => void;
  gitExpanded: Record<string, boolean>;
  gitDiffs: Record<string, WorkspaceChangeDiff>;
  gitDiffErrors: Record<string, string>;
  gitDiffBusy: string;
  gitSelectedCommit: string;
  setGitSelectedCommit: (v: string) => void;
  gitWorkspaceSessionId: string;
  gitWorkspaceOptions: Array<{ value: string; label: string }>;
  gitAgentFilterOptions: Array<{ value: string; label: string }>;
  loadGitChanges: (before: string | null, append: boolean) => Promise<void>;
  fetchGitDiff: (change: WorkspaceChange, sessionId: string) => void;
  toggleGitChange: (change: WorkspaceChange) => void;
}

export function useWorkspaceChangesState(opts: {
  view: HuddleViewId;
  snapshot: HuddleSnapshot | null;
  focusedAgent: AgentNode | null;
  gitMountedSessionId: string;
  gitFocusedSessionId: string;
}): WorkspaceChangesState {
  const { view, snapshot, focusedAgent, gitMountedSessionId, gitFocusedSessionId } = opts;
  // 工作区变更时间线：进入页签才读一页，展开单条才取 diff；工作区/过滤变化即作废旧展开与在途 diff。
  const [gitItems, setGitItems] = React.useState<WorkspaceChange[]>([]);
  const [gitNext, setGitNext] = React.useState<string | null>(null);
  const [gitBusy, setGitBusy] = React.useState<'first' | 'more' | ''>('');
  const [gitError, setGitError] = React.useState('');
  const [gitWorkspaceManual, setGitWorkspaceManual] = React.useState('');
  const [gitAgentFilter, setGitAgentFilter] = React.useState('');
  const [gitFileInput, setGitFileInput] = React.useState('');
  const [gitFileFilter, setGitFileFilter] = React.useState('');
  const [gitExpanded, setGitExpanded] = React.useState<Record<string, boolean>>({});
  const [gitDiffs, setGitDiffs] = React.useState<Record<string, WorkspaceChangeDiff>>({});
  const [gitDiffErrors, setGitDiffErrors] = React.useState<Record<string, string>>({});
  const [gitDiffBusy, setGitDiffBusy] = React.useState('');
  const [gitSelectedCommit, setGitSelectedCommit] = React.useState('');
  const gitTicketRef = React.useRef(0);
  const gitDiffTicketRef = React.useRef(0);

  const gitWorkspaceSessionId = gitWorkspaceManual || gitFocusedSessionId || gitMountedSessionId;

  const loadGitChanges = React.useCallback(async (before: string | null, append: boolean) => {
    const sessionId = gitWorkspaceSessionId;
    if (!sessionId) { setGitItems([]); setGitNext(null); return; }
    const ticket = ++gitTicketRef.current;
    setGitBusy(append ? 'more' : 'first');
    if (!append) setGitError('');
    try {
      const path = buildWorkspaceChangesPath(sessionId, {
        limit: WORKSPACE_CHANGES_PAGE,
        before: before || undefined,
        agentId: gitAgentFilter || undefined,
        file: gitFileFilter || undefined,
      });
      const payload = await withTimeout(huddleApi('GET', path), REQUEST_TIMEOUT_MS);
      if (ticket !== gitTicketRef.current) return;
      const page = normalizeWorkspaceChangesPage(payload);
      setGitItems((prev) => {
        if (!append) return page.items;
        const byCommit = new Map<string, WorkspaceChange>();
        for (const item of prev) byCommit.set(item.commit, item);
        for (const item of page.items) byCommit.set(item.commit, item);
        return [...byCommit.values()];
      });
      setGitNext(page.next);
      setGitError('');
    } catch (e) {
      if (ticket !== gitTicketRef.current) return;
      const message = str((e as { message?: unknown })?.message || e);
      setGitError(/404|not found|未提供此管理操作|不存在/i.test(message)
        ? '工作区变更接口未就绪（网关尚未提供该读取）'
        : errorText(e));
    } finally {
      if (ticket === gitTicketRef.current) setGitBusy('');
    }
  }, [gitWorkspaceSessionId, gitAgentFilter, gitFileFilter]);

  // 进入「工作区变更」才读第一页；工作区/Agent/文件过滤变化即清空旧展开与 diff 缓存并作废在途请求（防串页）。
  React.useEffect(() => {
    if (view !== 'changes') { gitTicketRef.current += 1; gitDiffTicketRef.current += 1; return; }
    gitDiffTicketRef.current += 1;
    setGitItems([]);
    setGitNext(null);
    setGitExpanded({});
    setGitDiffs({});
    setGitDiffErrors({});
    setGitDiffBusy('');
    setGitSelectedCommit('');
    if (!gitWorkspaceSessionId) {
      gitTicketRef.current += 1;
      setGitItems([]);
      setGitNext(null);
      setGitBusy('');
      return;
    }
    void loadGitChanges(null, false);
    return () => { gitTicketRef.current += 1; gitDiffTicketRef.current += 1; };
  }, [view, gitWorkspaceSessionId, gitAgentFilter, gitFileFilter, loadGitChanges]);

  // 单条 diff 按需拉取（只传 sessionId）：票据守卫使切工作区/切条目的旧响应不落到当前条目。
  const fetchGitDiff = React.useCallback((change: WorkspaceChange, sessionId: string) => {
    if (!sessionId || (gitDiffBusy && gitDiffBusy === change.commit)) return;
    const ticket = ++gitDiffTicketRef.current;
    setGitDiffBusy(change.commit);
    setGitDiffErrors((prev) => ({ ...prev, [change.commit]: '' }));
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi('GET', buildWorkspaceChangeDiffPath(change.commit, sessionId)), REQUEST_TIMEOUT_MS);
        if (ticket !== gitDiffTicketRef.current) return;
        setGitDiffs((prev) => ({ ...prev, [change.commit]: normalizeWorkspaceChangeDiff(payload) }));
      } catch (e) {
        if (ticket !== gitDiffTicketRef.current) return;
        const message = str((e as { message?: unknown })?.message || e);
        setGitDiffErrors((prev) => ({
          ...prev,
          [change.commit]: /404|not found|未提供此管理操作|不存在/i.test(message)
            ? '工作区变更 diff 接口未就绪（网关尚未提供该读取）'
            : errorText(e),
        }));
      } finally {
        if (ticket === gitDiffTicketRef.current) setGitDiffBusy('');
      }
    })();
  }, [gitDiffBusy]);

  const toggleGitChange = (change: WorkspaceChange) => {
    setGitSelectedCommit(change.commit);
    if (gitExpanded[change.commit]) {
      setGitExpanded((prev) => ({ ...prev, [change.commit]: false }));
      return;
    }
    setGitExpanded((prev) => ({ ...prev, [change.commit]: true }));
    if (!gitDiffs[change.commit]) fetchGitDiff(change, gitWorkspaceSessionId);
  };

  // 工作区下拉：自动跟随项在前，其余为快照中带真实会话的 Agent（值=该 Agent 会话 ID，即 API 的 sessionId）。
  const gitWorkspaceOptions: Array<{ value: string; label: string }> = (() => {
    const autoLabel = gitFocusedSessionId
      ? `跟随选中 Agent${focusedAgent ? ` · ${agentLabel(focusedAgent)}` : ''}`
      : gitMountedSessionId ? '当前会话' : '选择工作区';
    const out: Array<{ value: string; label: string }> = [{ value: '', label: autoLabel }];
    const seen = new Set<string>();
    const pushSession = (sid: string) => {
      if (!sid || seen.has(sid)) return;
      seen.add(sid);
      const agent = (snapshot?.agents || []).find((a) => a.sessionId === sid);
      out.push({ value: sid, label: agent ? `${agentLabel(agent)}${agent.harness ? ` · ${agent.harness}` : ''}` : sid === gitMountedSessionId ? '当前会话' : sid });
    };
    pushSession(gitMountedSessionId);
    pushSession(gitFocusedSessionId);
    for (const a of snapshot?.agents || []) if (isRealSession(a)) pushSession(a.sessionId);
    if (gitWorkspaceManual && !seen.has(gitWorkspaceManual)) out.push({ value: gitWorkspaceManual, label: gitWorkspaceManual });
    return out;
  })();

  // Agent 过滤下拉：值是 Agent 会话 ID（API agentId 口径）；来源为快照 Agent 与时间线实际出现的会话，未知来源条目无会话 ID 不入选项。
  const gitAgentFilterOptions: Array<{ value: string; label: string }> = (() => {
    const bySession = new Map<string, string>();
    for (const a of snapshot?.agents || []) {
      if (isRealSession(a)) bySession.set(a.sessionId, agentLabel(a));
    }
    for (const item of gitItems) {
      if (!item.sessionId) continue;
      bySession.set(item.sessionId, item.agentName || bySession.get(item.sessionId) || item.sessionId);
    }
    return [...bySession.entries()].map(([value, label]) => ({ value, label }));
  })();

  return {
    gitItems, gitNext, gitBusy, gitError,
    gitWorkspaceManual, setGitWorkspaceManual,
    gitAgentFilter, setGitAgentFilter,
    gitFileInput, setGitFileInput,
    gitFileFilter, setGitFileFilter,
    gitExpanded, gitDiffs, gitDiffErrors, gitDiffBusy,
    gitSelectedCommit, setGitSelectedCommit,
    gitWorkspaceSessionId, gitWorkspaceOptions, gitAgentFilterOptions,
    loadGitChanges, fetchGitDiff, toggleGitChange,
  };
}

export function renderWorkspaceChangesList(state: WorkspaceChangesState, onSelect: () => void) {
  const {
    gitItems, gitNext, gitBusy, gitError,
    gitWorkspaceManual, setGitWorkspaceManual,
    gitAgentFilter, setGitAgentFilter,
    gitFileInput, setGitFileInput,
    gitFileFilter, setGitFileFilter,
    gitExpanded, gitSelectedCommit, setGitSelectedCommit,
    gitWorkspaceSessionId, gitWorkspaceOptions, gitAgentFilterOptions,
    loadGitChanges, toggleGitChange,
  } = state;
  return (
    <>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
        <div style={styles.sectionTitle}>工作区变更</div>
        <span style={{ flex: '1' }} />
        <button type="button" style={styles.smallButton} disabled={gitBusy === 'first' || !gitWorkspaceSessionId} onClick={() => void loadGitChanges(null, false)}>{gitBusy === 'first' ? '读取中…' : '刷新'}</button>
      </div>
      <label style={{ display: 'block' }}>
        <span style={styles.rowMeta}>工作区</span>
        <select style={{ ...styles.input, width: '100%', marginTop: '2px' }} aria-label="工作区" value={gitWorkspaceManual} onChange={(e) => setGitWorkspaceManual(e.target.value)}>
          {gitWorkspaceOptions.map((o) => <option key={o.value || '__auto'} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      <label style={{ display: 'block' }}>
        <span style={styles.rowMeta}>Agent</span>
        <select style={{ ...styles.input, width: '100%', marginTop: '2px' }} aria-label="按 Agent 过滤" value={gitAgentFilter} onChange={(e) => setGitAgentFilter(e.target.value)}>
          <option value="">全部 Agent</option>
          {gitAgentFilterOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      <form onSubmit={(e) => { e.preventDefault(); setGitFileFilter(gitFileInput.trim()); }}>
        <label style={{ display: 'block' }}>
          <span style={styles.rowMeta}>文件（相对路径）</span>
          <input style={{ ...styles.input, width: '100%', marginTop: '2px' }} aria-label="按文件过滤" placeholder="如 src/client.tsx" value={gitFileInput} onChange={(e) => setGitFileInput(e.target.value)} />
        </label>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button type="submit" style={styles.smallButton}>过滤</button>
          {(gitFileInput || gitFileFilter) ? (
            <button type="button" style={styles.smallButton} onClick={() => { setGitFileInput(''); setGitFileFilter(''); }}>清除文件过滤</button>
          ) : null}
        </div>
      </form>
      {gitBusy === 'first' && !gitItems.length ? <p style={styles.note}>正在读取工作区变更…</p> : null}
      {!gitBusy && !gitWorkspaceSessionId ? <p style={styles.note}>当前没有可用的工作区会话：请选择 Agent，或打开一个会话后再查看变更。</p> : null}
      {!gitBusy && gitWorkspaceSessionId && !gitItems.length && !gitError ? (
        <p style={styles.note}>{(gitAgentFilter || gitFileFilter) ? '当前过滤条件下暂无工作区变更记录。' : '该工作区暂无提交记录。'}</p>
      ) : null}
      {gitItems.map((item) => (
        <button
          key={item.commit} type="button"
          style={{ ...styles.row, ...(gitSelectedCommit === item.commit ? styles.rowSelected : null) }}
          aria-pressed={gitSelectedCommit === item.commit ? 'true' : 'false'}
          onClick={() => { setGitSelectedCommit(item.commit); onSelect(); if (!gitExpanded[item.commit]) toggleGitChange(item); }}
        >
          <span style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
            <span style={styles.rowTitle} title={item.commit}>{item.summary || item.files[0] || shortCommit(item.commit)}</span>
            <span className="cmc-huddle-chip">{item.source === 'agent' ? 'Agent' : '未知来源'}</span>
          </span>
          <span style={styles.rowMetaLine}>{[timeTextSec(item.createdAt) || timeText(item.createdAt), workspaceChangeAgentText(item), item.files.length ? `${item.files.length} 个文件` : '无文件记录'].filter(Boolean).join(' · ')}</span>
        </button>
      ))}
      {gitNext && <button type="button" style={styles.smallButton} disabled={!!gitBusy} onClick={() => void loadGitChanges(gitNext, true)}>更早的变更</button>}
    </>
  );
}

export function renderWorkspaceChangesDetail(state: WorkspaceChangesState, onBackToList: () => void) {
  const {
    gitItems, gitBusy, gitError, gitAgentFilter, gitFileFilter,
    gitExpanded, gitDiffs, gitDiffErrors, gitDiffBusy,
    gitSelectedCommit, gitWorkspaceSessionId,
    setGitFileInput, setGitFileFilter, loadGitChanges, fetchGitDiff, toggleGitChange,
  } = state;

  const gitChangeItem = (change: WorkspaceChange) => {
    const expanded = Boolean(gitExpanded[change.commit]);
    const diff = gitDiffs[change.commit];
    const diffError = gitDiffErrors[change.commit] || '';
    const diffBusy = gitDiffBusy === change.commit;
    const stamp = timeTextSec(change.createdAt) || timeText(change.createdAt);
    const metaParts = [
      workspaceChangeAgentText(change),
      workspaceChangeInitiatorText(change),
      change.harness ? `助手 ${change.harness}` : '',
      change.taskId ? `任务 ${change.taskId.slice(0, 8)}` : '',
    ].filter(Boolean);
    return (
      <div key={change.commit} style={{ ...styles.card, marginBottom: '8px', ...(gitSelectedCommit === change.commit ? styles.rowSelected : null) }}>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' }}>
          <button
            type="button" style={{ ...styles.smallButton, border: '0', padding: '1px 2px', fontWeight: 600 }}
            aria-expanded={expanded ? 'true' : 'false'} title={change.commit}
            onClick={() => toggleGitChange(change)}
          >
            {expanded ? '▾ ' : '▸ '}{change.summary || change.files[0] || shortCommit(change.commit)}
          </button>
          <span className="cmc-huddle-chip">{change.source === 'agent' ? 'Agent 提交' : '未知来源'}</span>
          {stamp ? <span style={styles.rowMeta}>{stamp}</span> : null}
        </div>
        {metaParts.length ? <p style={styles.rowMetaLine}>{metaParts.join(' · ')}</p> : null}
        <details style={styles.rowMeta}><summary style={{ cursor: 'pointer' }}>提交 {shortCommit(change.commit)}</summary>
          <div style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>Git {change.commit}{change.sessionId && <div>会话 {change.sessionId}</div>}{change.taskId && <div>任务 {change.taskId}</div>}{change.turnId && <div>轮次 {change.turnId}</div>}{change.itemId && <div>操作 {change.itemId}</div>}</div>
        </details>
        {change.files.length ? (
          <div style={{ marginTop: '2px' }}>
            <span style={styles.rowMeta}>文件（{change.files.length}）</span>
            {change.files.map((f) => (
              <button
                key={f} type="button" className="cmc-huddle-git-file" title={`按此文件过滤：${f}`}
                onClick={() => { setGitFileInput(f); setGitFileFilter(f); onBackToList(); }}
              >{f}</button>
            ))}
          </div>
        ) : <p style={styles.rowMeta}>文件：未记录</p>}
        {expanded ? (
          diffBusy ? <p style={styles.rowMeta} role="status">正在读取 diff…</p>
          : diffError ? (
            <div>
              <p style={styles.error} role="alert">{diffError}</p>
              <button type="button" style={styles.smallButton} onClick={() => fetchGitDiff(change, gitWorkspaceSessionId)}>重试读取 diff</button>
            </div>
          ) : diff ? (
            <div>
              {diff.diff ? <GitDiffView diff={diff.diff} /> : <p style={styles.rowMeta}>（该提交没有 diff 文本）</p>}
              {diff.truncated ? <p style={styles.note}>diff 已截断，仅显示服务端返回的部分内容。</p> : null}
            </div>
          ) : (
            <div>
              <p style={styles.rowMeta}>尚未读取 diff。</p>
              <button type="button" style={styles.smallButton} onClick={() => fetchGitDiff(change, gitWorkspaceSessionId)}>读取 diff</button>
            </div>
          )
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div style={styles.sectionTitle}>工作区变更</div>
      <p style={styles.rowMeta}>
        {[gitAgentFilter ? '已按 Agent 过滤' : '', gitFileFilter ? `文件 ${gitFileFilter}` : ''].filter(Boolean).join(' · ')}
      </p>
      {gitError ? (
        <div>
          <p style={styles.error} role="alert">{gitError}</p>
          <button type="button" style={styles.smallButton} disabled={gitBusy === 'first' || !gitWorkspaceSessionId} onClick={() => void loadGitChanges(null, false)}>重试</button>
        </div>
      ) : null}
      {gitBusy === 'first' && !gitItems.length ? <p style={styles.note}>正在读取工作区变更…</p> : null}
      {!gitBusy && !gitWorkspaceSessionId ? <p style={styles.note}>当前没有可用的工作区会话：请选择 Agent，或打开一个会话后再查看变更。</p> : null}
      {!gitBusy && gitWorkspaceSessionId && !gitItems.length && !gitError ? (
        <p className="cmc-huddle-empty">{(gitAgentFilter || gitFileFilter) ? '当前过滤条件下暂无工作区变更记录。' : '该工作区暂无提交记录。'}</p>
      ) : null}
      {gitItems.length > 0 && gitChangeItem(gitItems.find((item) => item.commit === gitSelectedCommit) || gitItems[0])}
    </>
  );
}
