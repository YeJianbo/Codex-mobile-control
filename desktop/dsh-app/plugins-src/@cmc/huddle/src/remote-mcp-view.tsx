// @cmc/huddle 远程 MCP 任务视图与分页/打开状态。
import * as React from 'react';
import type { HuddleViewId, RemoteMcpTask } from './types';
import {
  displayModelName,
  errorText,
  huddleApi,
  REQUEST_TIMEOUT_MS,
  statusLabel,
  str,
  timeText,
  withTimeout,
} from './shared';
import { styles } from './styles';
import { extractTaskTitle } from './agent-view-model';
import { normalizeRemoteMcpTasks, openRemoteMcpSession, REMOTE_MCP_PAGE } from './remote-mcp';

export interface RemoteMcpState {
  remoteTasks: RemoteMcpTask[];
  remoteCursor: string | null;
  remoteHasMore: boolean;
  remoteBusy: 'first' | 'more' | '';
  remoteError: string;
  remoteNotice: string;
  remoteOpeningId: string;
  selectedRemoteTask: RemoteMcpTask | null;
  setSelectedRemoteId: (id: string) => void;
  loadRemoteTasks: (cursor: string | null, append: boolean) => Promise<void>;
  openRemoteTask: (task: RemoteMcpTask) => void;
}

export function useRemoteMcpState(open: boolean, view: HuddleViewId, onOpenedSession: () => void): RemoteMcpState {
  // 「远程 MCP 任务」页签状态：进入页签才读一页，加载更多走游标，不轮询。
  const [remoteTasks, setRemoteTasks] = React.useState<RemoteMcpTask[]>([]);
  const [remoteCursor, setRemoteCursor] = React.useState<string | null>(null);
  const [remoteHasMore, setRemoteHasMore] = React.useState(false);
  const [remoteBusy, setRemoteBusy] = React.useState<'first' | 'more' | ''>('');
  const [remoteError, setRemoteError] = React.useState('');
  const [remoteNotice, setRemoteNotice] = React.useState('');
  const [remoteOpeningId, setRemoteOpeningId] = React.useState('');
  const [selectedRemoteId, setSelectedRemoteId] = React.useState('');
  const remoteTicketRef = React.useRef(0);

  const loadRemoteTasks = React.useCallback(async (cursor: string | null, append: boolean) => {
    const ticket = ++remoteTicketRef.current;
    setRemoteBusy(append ? 'more' : 'first');
    if (!append) setRemoteError('');
    try {
      const path = 'remote-mcp-tasks?limit=' + REMOTE_MCP_PAGE + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const payload = await withTimeout(huddleApi('GET', path), REQUEST_TIMEOUT_MS);
      if (ticket !== remoteTicketRef.current) return;
      const page = normalizeRemoteMcpTasks(payload);
      setRemoteTasks((prev) => {
        if (!append) return page.tasks;
        const byId = new Map<string, RemoteMcpTask>();
        for (const t of prev) byId.set(t.taskId, t);
        for (const t of page.tasks) byId.set(t.taskId, t);
        return [...byId.values()];
      });
      setRemoteCursor(page.nextCursor);
      setRemoteHasMore(page.hasMore && Boolean(page.nextCursor));
      setRemoteError('');
    } catch (e) {
      if (ticket !== remoteTicketRef.current) return;
      const message = str((e as { message?: unknown })?.message || e);
      setRemoteError(/404|not found|未提供此管理操作|不存在/i.test(message)
        ? '远程 MCP 任务接口未就绪（网关尚未提供该读取）'
        : errorText(e));
    } finally {
      if (ticket === remoteTicketRef.current) setRemoteBusy('');
    }
  }, []);

  // 进入「远程 MCP 任务」页签才读第一页；离开页签/关面板即作废在途请求。
  React.useEffect(() => {
    if (!open || view !== 'remote') return;
    void loadRemoteTasks(null, false);
    return () => { remoteTicketRef.current += 1; };
  }, [open, view, loadRemoteTasks]);

  // 远程 MCP 任务显式打开：先切助手并登记适配器授权，再走 open-session 桥；
  // 成功才关面板，失败留在列表里提示并可重试（不关面板、不静默丢请求）。
  const openRemoteTask = (task: RemoteMcpTask) => {
    if (!task.sessionId || remoteOpeningId) return;
    setRemoteOpeningId(task.taskId);
    setRemoteError('');
    setRemoteNotice(task.harness ? `正在切换到 ${task.harness} 并打开会话…` : '正在打开会话…');
    void (async () => {
      const result = await openRemoteMcpSession(task);
      setRemoteOpeningId('');
      if (result.ok) {
        setRemoteNotice('');
        onOpenedSession();
      } else {
        setRemoteNotice(`打开失败：${result.error || '未知错误'}（可直接重试）`);
      }
    })();
  };

  const selectedRemoteTask = remoteTasks.find((t) => t.taskId === selectedRemoteId) || remoteTasks[0] || null;
  return {
    remoteTasks, remoteCursor, remoteHasMore, remoteBusy, remoteError, remoteNotice,
    remoteOpeningId, selectedRemoteTask, setSelectedRemoteId, loadRemoteTasks, openRemoteTask,
  };
}

export function renderRemoteMcpList(state: RemoteMcpState, onSelect: () => void) {
  const { remoteTasks, remoteCursor, remoteHasMore, remoteBusy, remoteError, selectedRemoteTask, setSelectedRemoteId, loadRemoteTasks } = state;
  return (
    <>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
        <div style={styles.sectionTitle}>远程 MCP 任务</div>
        <span style={{ flex: '1' }} />
        <button type="button" style={styles.smallButton} disabled={remoteBusy === 'first'} onClick={() => void loadRemoteTasks(null, false)}>刷新</button>
      </div>
      {remoteTasks.map((t) => (
        <button
          key={t.taskId} type="button"
          style={{ ...styles.row, ...(selectedRemoteTask?.taskId === t.taskId ? styles.rowSelected : null) }}
          aria-pressed={selectedRemoteTask?.taskId === t.taskId ? 'true' : 'false'}
          onClick={() => { setSelectedRemoteId(t.taskId); onSelect(); }}
        >
          <span style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
            <span style={styles.rowTitle} title={t.title}>{extractTaskTitle(t.title) || '远程委派任务'}</span>
            <span>{statusLabel(t.status)}</span>
          </span>
          <span style={styles.rowMetaLine}>{[t.harness, displayModelName(t.model), t.effort ? `思考强度 ${t.effort}` : '', timeText(t.updatedAt)].filter(Boolean).join(' · ')}</span>
        </button>
      ))}
      {remoteBusy === 'first' && !remoteTasks.length ? <p style={styles.note}>正在读取远程 MCP 任务…</p> : null}
      {!remoteBusy && !remoteTasks.length && !remoteError ? <p style={styles.note}>暂无远程 MCP 任务。</p> : null}
      {remoteHasMore ? (
        <button type="button" style={styles.smallButton} disabled={remoteBusy === 'more'} onClick={() => void loadRemoteTasks(remoteCursor, true)}>
          {remoteBusy === 'more' ? '加载中…' : '加载更多'}
        </button>
      ) : null}
    </>
  );
}

export function renderRemoteMcpDetail(state: RemoteMcpState) {
  const { remoteNotice, remoteError, remoteBusy, selectedRemoteTask, remoteOpeningId, loadRemoteTasks, openRemoteTask } = state;
  return (
    <>
      <div style={styles.sectionTitle}>远程 MCP 任务</div>
      {remoteNotice ? <p style={styles.note} role="status">{remoteNotice}</p> : null}
      {remoteError ? (
        <div>
          <p style={styles.error} role="alert">{remoteError}</p>
          <button type="button" style={styles.smallButton} disabled={remoteBusy === 'first'} onClick={() => void loadRemoteTasks(null, false)}>重试</button>
        </div>
      ) : null}
      {selectedRemoteTask ? (
        <div style={styles.card}>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
            <b style={styles.rowTitle} title={selectedRemoteTask.title}>{extractTaskTitle(selectedRemoteTask.title) || '远程委派任务'}</b>
            <span>{statusLabel(selectedRemoteTask.status)}</span>
          </div>
          <div style={styles.rowMeta}>{[selectedRemoteTask.harness, displayModelName(selectedRemoteTask.model), selectedRemoteTask.effort ? `思考强度 ${selectedRemoteTask.effort}` : '', timeText(selectedRemoteTask.updatedAt)].filter(Boolean).join(' · ')}</div>
          {selectedRemoteTask.sessionId ? (
            <div style={{ marginTop: '6px' }}>
              <button type="button" style={styles.smallButton} disabled={Boolean(remoteOpeningId)} onClick={() => openRemoteTask(selectedRemoteTask)}>
                {remoteOpeningId === selectedRemoteTask.taskId ? '打开中…' : '打开会话'}
              </button>
            </div>
          ) : <div style={{ ...styles.rowMeta, marginTop: '6px' }}>尚无会话编号</div>}
        </div>
      ) : !remoteBusy ? <p style={styles.note}>暂无远程 MCP 任务。</p> : null}
    </>
  );
}
