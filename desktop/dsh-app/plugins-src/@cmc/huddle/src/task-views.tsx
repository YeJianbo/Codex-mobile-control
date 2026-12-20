// @cmc/huddle 工作流、资源、监看与待审批四类专题视图。
import type {
  AgentNode,
  HuddleSnapshot,
  HuddleViewId,
  LeaseConflictSummary,
  PendingInteraction,
  WorkGroup,
  WriteLeaseSummary,
} from './types';
import { kindLabel, MAX_PANELS, statusLabel, timeText } from './shared';
import { styles } from './styles';
import {
  activeMembers,
  agentCurrentActionLine,
  agentDoingText,
  agentLabel,
  agentMetaLine,
  agentStatusText,
  agentTaskTitle,
  artifactSummaryText,
  blockingText,
  dependencyText,
  extractTaskTitle,
  filesSummary,
  formatDurationMs,
  isRealSession,
  queueText,
  stepsQuotaText,
} from './agent-view-model';
import { ApprovalCard, ConcurrencySettings, HuddleMessageSettings, stepsBar } from './components';
import { PanelTail } from './live-progress-view';

export function renderWorkflowList(opts: {
  snapshot: HuddleSnapshot | null;
  workflowGroupsNow: WorkGroup[];
  selectedWorkflowGroup: WorkGroup | null;
  onSelectGroup: (groupId: string) => void;
}) {
  const { snapshot, workflowGroupsNow, selectedWorkflowGroup, onSelectGroup } = opts;
  return (
    <>
      <div style={styles.sectionTitle}>工作流/批次</div>
      {workflowGroupsNow.map((group) => (
        <button
          key={group.groupId} type="button"
          style={{ ...styles.row, ...(selectedWorkflowGroup?.groupId === group.groupId ? styles.rowSelected : null) }}
          aria-pressed={selectedWorkflowGroup?.groupId === group.groupId ? 'true' : 'false'}
          onClick={() => onSelectGroup(group.groupId)}
        >
          <span style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
            <span style={styles.badge}>{kindLabel(group.kind)}</span>
            <span style={styles.rowTitle} title={group.title}>{extractTaskTitle(group.title) || group.title}</span>
            <span>{statusLabel(group.status)}</span>
          </span>
          <span style={styles.rowMetaLine}>{group.steps ? `${group.steps.done}/${group.steps.total} 步` : `${activeMembers(group).length} 个成员`}</span>
        </button>
      ))}
      {snapshot && !workflowGroupsNow.length ? <p style={styles.note}>暂无工作流或批次组。</p> : null}
    </>
  );
}

export function renderWorkflowDetail(selectedWorkflowGroup: WorkGroup | null) {
  return (
    <>
      <div style={styles.sectionTitle}>工作流视图</div>
      {!selectedWorkflowGroup ? <p style={styles.note}>暂无工作流或批次组。</p> : (
        <>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
            <span style={styles.badge}>{kindLabel(selectedWorkflowGroup.kind)}</span>
            <b style={styles.rowTitle} title={selectedWorkflowGroup.title}>{extractTaskTitle(selectedWorkflowGroup.title) || selectedWorkflowGroup.title}</b>
            <span>{statusLabel(selectedWorkflowGroup.status)}</span>
          </div>
          {stepsBar(selectedWorkflowGroup)}
          {stepsQuotaText(selectedWorkflowGroup) ? <p style={styles.rowMeta}>{stepsQuotaText(selectedWorkflowGroup)}</p> : <p style={styles.note}>该组暂无快照步数数据。</p>}
          <div style={styles.sectionTitle}>依赖拓扑</div>
          {selectedWorkflowGroup.members.map(dependencyText).filter(Boolean).length ? selectedWorkflowGroup.members.map(dependencyText).filter(Boolean).map((d) => <p key={d} style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>{d}</p>) : <p style={styles.note}>暂无快照依赖数据。</p>}
          <div style={styles.sectionTitle}>阻塞原因</div>
          {selectedWorkflowGroup.members.filter((m) => !m.terminalState && blockingText(m)).length ? selectedWorkflowGroup.members.filter((m) => !m.terminalState && blockingText(m)).map((m) => <p key={m.agentId} style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>{agentLabel(m)}：{blockingText(m)}</p>) : <p style={styles.note}>暂无阻塞成员。</p>}
          <div style={styles.sectionTitle}>共享工件</div>
          {(selectedWorkflowGroup.artifacts || []).length ? (selectedWorkflowGroup.artifacts || []).map((a) => (
            <p key={a.artifactId} style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>
              {artifactSummaryText(a)}{a.files.length ? ` · ${filesSummary(a.files)}` : ''}{a.updatedAt ? ` · ${timeText(a.updatedAt)}` : ''}
            </p>
          )) : <p style={styles.note}>暂无共享工件。</p>}
        </>
      )}
    </>
  );
}

export function renderResourcesList(opts: {
  snapshot: HuddleSnapshot | null;
  writeLeasesCount: number;
  leaseConflictsCount: number;
  queuedCount: number;
}) {
  const { snapshot, writeLeasesCount, leaseConflictsCount, queuedCount } = opts;
  return (
    <>
      <div style={styles.sectionTitle}>概览</div>
      <p style={{ ...styles.rowMeta, margin: '2px 0' }}>运行 {snapshot?.counts.running ?? '—'} · 待审批 {snapshot?.counts.pendingInteractions ?? '—'}</p>
      {writeLeasesCount ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>活跃写入租约 {writeLeasesCount}</p> : null}
      {leaseConflictsCount ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>租约冲突 {leaseConflictsCount}</p> : null}
      {queuedCount ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>排队成员 {queuedCount}</p> : null}
    </>
  );
}

export function renderResourcesDetail(opts: {
  writeLeasesNow: Array<{ lease: WriteLeaseSummary; groupId: string; holderLabel: string }>;
  leaseConflictsNow: Array<{ agent: AgentNode; conflict: LeaseConflictSummary }>;
  queuedNow: AgentNode[];
  durationsNow: AgentNode[];
}) {
  const { writeLeasesNow, leaseConflictsNow, queuedNow, durationsNow } = opts;
  return (
    <>
      <div style={styles.sectionTitle}>资源视图</div>
      <HuddleMessageSettings />
      <ConcurrencySettings />
      {writeLeasesNow.length ? (
        <>
          <div style={styles.sectionTitle}>活跃写入租约</div>
          {writeLeasesNow.map(({ lease, groupId, holderLabel }) => (
            <p key={lease.leaseId || lease.path} style={{ ...styles.rowMetaLine, margin: '2px 0' }} title={lease.path}>
              {lease.path}{holderLabel ? ` · ${holderLabel}` : ''}{lease.kind ? ` · ${lease.kind}` : ''}{lease.expiresAt ? ` · 到期 ${timeText(lease.expiresAt)}` : ''}{groupId ? ` · ${groupId}` : ''}
            </p>
          ))}
        </>
      ) : null}
      {leaseConflictsNow.length ? (
        <>
          <div style={styles.sectionTitle}>租约冲突</div>
          {leaseConflictsNow.map(({ agent, conflict }) => (
            <p key={agent.agentId} style={{ margin: '2px 0', overflowWrap: 'anywhere' }} role="alert">
              {agentLabel(agent)} 等待租约：{conflict.path}{conflict.holderLabel ? `（${conflict.holderLabel} 占用）` : conflict.holderTaskId ? `（${conflict.holderTaskId} 占用）` : ''}{conflict.expiresAt ? ` · 到期 ${timeText(conflict.expiresAt)}` : ''}
            </p>
          ))}
        </>
      ) : null}
      {queuedNow.length ? (
        <>
          <div style={styles.sectionTitle}>排队成员</div>
          {queuedNow.map((a) => (
            <p key={a.agentId} style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>
              {agentLabel(a)}{queueText(a) ? ` · ${queueText(a)}` : ''}{a.groupId ? ` · ${a.groupId}` : ''}
            </p>
          ))}
        </>
      ) : null}
      {durationsNow.length ? (
        <>
          <div style={styles.sectionTitle}>耗时（快照实测）</div>
          {durationsNow.map((a) => (
            <p key={a.agentId} style={{ ...styles.rowMeta, margin: '2px 0' }}>{agentLabel(a)} · 耗时 {formatDurationMs(a.durationMs)}{a.terminalState ? ` · ${agentStatusText(a)}` : ''}</p>
          ))}
        </>
      ) : null}
    </>
  );
}

export function renderSplitList(opts: {
  snapshot: HuddleSnapshot | null;
  panelsCount: number;
  panelIds: string[];
  onFocusAgent: (agentId: string) => void;
  togglePanel: (agentId: string) => void;
}) {
  const { snapshot, panelsCount, panelIds, onFocusAgent, togglePanel } = opts;
  return (
    <>
      <div style={styles.sectionTitle}>监看（{panelsCount}/{MAX_PANELS}）</div>
      {(snapshot?.agents || []).map((a) => {
        const inPanel = panelIds.includes(a.agentId);
        const panelFull = !inPanel && panelIds.length >= MAX_PANELS;
        return (
          <div key={a.agentId} style={{ display: 'flex', gap: '4px', alignItems: 'flex-start' }}>
            <button
              type="button" style={{ ...styles.row, flex: '1', minWidth: '0' }}
              onClick={() => onFocusAgent(a.agentId)}
            >
              <span style={styles.rowTitle} title={a.agentId}>{agentTaskTitle(a) || agentLabel(a)}</span>
              <span style={styles.rowMetaLine}>{agentCurrentActionLine(a)}</span>
            </button>
            <label style={{ ...styles.rowMeta, display: 'flex', gap: '2px', alignItems: 'center', paddingTop: '8px' }} title={panelFull ? `监看面板最多 ${MAX_PANELS} 路` : '加入监看'}>
              <input type="checkbox" checked={inPanel} disabled={panelFull} onChange={() => togglePanel(a.agentId)} />
              监看
            </label>
          </div>
        );
      })}
      {snapshot && !(snapshot.agents || []).length ? <p style={styles.note}>暂无 Agent。</p> : null}
    </>
  );
}

export function renderSplitDetail(opts: {
  view: HuddleViewId;
  panels: AgentNode[];
  openSession: (sessionId: string) => void;
  togglePanel: (agentId: string) => void;
}) {
  const { view, panels, openSession, togglePanel } = opts;
  return (
    <>
      <div style={styles.sectionTitle}>监看面板（{panels.length}/{MAX_PANELS}）</div>
      {panels.length ? (
        <div style={styles.panelGrid}>
          {panels.map((a) => (
            <div key={a.agentId} style={styles.card}>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
                <b style={styles.rowTitle} title={a.agentId}>{agentLabel(a)}</b>
                <span>{agentStatusText(a)}</span>
              </div>
              <div style={styles.rowMetaLine}>{agentMetaLine(a)}</div>
              {agentDoingText(a) ? <p style={styles.pre}>{agentDoingText(a)}</p> : null}
              {a.waitingSince ? <p style={styles.rowMeta}>等待自 {timeText(a.waitingSince)}</p> : null}
              {view === 'split' && isRealSession(a) ? <PanelTail sessionId={a.sessionId} /> : null}
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {isRealSession(a) ? (
                  <button type="button" style={styles.smallButton} onClick={() => openSession(a.sessionId)}>打开单聊</button>
                ) : <span style={styles.rowMeta} title="该节点尚无真实会话">无真实会话</span>}
                <button type="button" style={styles.smallButton} onClick={() => togglePanel(a.agentId)}>移除面板</button>
              </div>
            </div>
          ))}
        </div>
      ) : <p style={styles.note}>在列表勾选「监看」把成员放进分屏（最多 {MAX_PANELS} 路）。</p>}
    </>
  );
}

export function renderPendingList(opts: {
  snapshot: HuddleSnapshot | null;
  inspectorScope: 'global' | 'group';
  setInspectorScope: (scope: 'global' | 'group') => void;
  pendingVisible: PendingInteraction[];
  selectedPendingItem: PendingInteraction | null;
  agentNameById: (id: string) => string;
  onSelectPending: (requestId: string) => void;
}) {
  const {
    snapshot, inspectorScope, setInspectorScope, pendingVisible,
    selectedPendingItem, agentNameById, onSelectPending,
  } = opts;
  return (
    <>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
        <div style={styles.sectionTitle}>待审批</div>
        <span style={{ flex: '1' }} />
        <button type="button" style={{ ...styles.tab, ...(inspectorScope === 'global' ? styles.tabActive : null) }} aria-pressed={inspectorScope === 'global' ? 'true' : 'false'} onClick={() => setInspectorScope('global')}>全局</button>
        <button type="button" style={{ ...styles.tab, ...(inspectorScope === 'group' ? styles.tabActive : null) }} aria-pressed={inspectorScope === 'group' ? 'true' : 'false'} onClick={() => setInspectorScope('group')}>仅当前组</button>
      </div>
      {pendingVisible.map((item) => (
        <button
          key={item.requestId} type="button"
          style={{ ...styles.row, ...(selectedPendingItem?.requestId === item.requestId ? styles.rowSelected : null) }}
          aria-pressed={selectedPendingItem?.requestId === item.requestId ? 'true' : 'false'}
          onClick={() => onSelectPending(item.requestId)}
        >
          <span style={styles.rowTitle} title={item.summary}>{item.summary}</span>
          <span style={styles.rowMetaLine}>{[agentNameById(item.agentId), item.projectName, timeText(item.createdAt)].filter(Boolean).join(' · ')}</span>
        </button>
      ))}
      {snapshot && !pendingVisible.length ? <p style={styles.note}>没有{inspectorScope === 'group' ? '当前组的' : ''}待审批。</p> : null}
    </>
  );
}

export function renderPendingDetail(opts: {
  selectedPendingItem: PendingInteraction | null;
  inspectorScope: 'global' | 'group';
  unavailable: boolean;
  busyKey: string;
  respond: (item: PendingInteraction, body: Record<string, unknown>) => void;
}) {
  const { selectedPendingItem, inspectorScope, unavailable, busyKey, respond } = opts;
  return (
    <>
      <div style={styles.sectionTitle}>待审批</div>
      {selectedPendingItem ? (
        <ApprovalCard
          key={selectedPendingItem.requestId} item={selectedPendingItem} disabled={unavailable}
          busy={busyKey === 'respond:' + selectedPendingItem.requestId}
          onRespond={respond}
        />
      ) : <p style={styles.note}>没有{inspectorScope === 'group' ? '当前组的' : ''}待审批。</p>}
    </>
  );
}
