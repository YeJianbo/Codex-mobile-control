// @cmc/huddle 「代理」列表/看板/动态视图与成员/协作组详情视图。
import type {
  AgentAction,
  AgentNode,
  AgentsActivityFeedItem,
  AgentsBoardBucket,
  AgentsDisplayMode,
  AgentStatusFilter,
  Contact,
  FileChange,
  HuddleSnapshot,
  HuddleViewId,
  SessionUsage,
  WorkGroup,
} from './types';
import { kindLabel, statusLabel, timeText, timeTextSec } from './shared';
import { styles } from './styles';
import {
  activeMembers,
  agentActivityTimeText,
  agentChangedFiles,
  agentCharterText,
  agentCurrentActionLine,
  agentDisplayName,
  agentDoingText,
  agentFilesLine,
  agentLabel,
  agentListActionText,
  agentMetaLine,
  agentStatusDotColor,
  agentStatusText,
  agentTaskInfoText,
  agentTaskTitle,
  agentTimeText,
  artifactSummaryText,
  blockingText,
  dependencyText,
  extractTaskTitle,
  filesSummary,
  filterAgentsForAgentsView,
  formatDurationMs,
  initiatorText,
  isRealSession,
  parentSessionIdOf,
  stepsQuotaText,
  terminalMembers,
} from './agent-view-model';
import { usageLine } from './usage-concurrency';
import { AgentActionControls, stepsBar } from './components';
import { DetailLiveProgress } from './live-progress-view';
import { ContactHistory } from './conversation-view';
import { HandoffSection } from './handoff-view';

export function renderAgentsListPane(opts: {
  snapshot: HuddleSnapshot | null;
  stateError: string;
  unavailable: boolean;
  busyKey: string;
  statusFilter: AgentStatusFilter;
  setStatusFilter: (f: AgentStatusFilter) => void;
  agentQuery: string;
  setAgentQuery: (q: string) => void;
  agentsDisplay: AgentsDisplayMode;
  changeAgentsDisplay: (mode: AgentsDisplayMode) => void;
  createOpen: boolean;
  setCreateOpen: (v: boolean) => void;
  createTitle: string;
  setCreateTitle: (v: string) => void;
  createMembers: string[];
  toggleCreateMember: (agentId: string) => void;
  createRoom: () => void;
  scopedAgentsForAgentsView: AgentNode[];
  activeGroupsNow: WorkGroup[];
  endedGroupsNow: WorkGroup[];
  historyOpen: boolean;
  soloVisibleForAgentsView: AgentNode[];
  boardPartitions: Record<AgentsBoardBucket, AgentNode[]>;
  boardEndedOpenEffective: boolean;
  setBoardEndedOpen: (v: boolean) => void;
  activityFeed: AgentsActivityFeedItem[];
  selectedGroupId: string;
  focusedAgentId: string;
  onSelectAgent: (agent: AgentNode, group: WorkGroup | null) => void;
  onSelectGroupHeader: (groupId: string) => void;
}) {
  const {
    snapshot, stateError, unavailable, busyKey,
    statusFilter, setStatusFilter, agentQuery, setAgentQuery,
    agentsDisplay, changeAgentsDisplay,
    createOpen, setCreateOpen, createTitle, setCreateTitle, createMembers, toggleCreateMember, createRoom,
    scopedAgentsForAgentsView, activeGroupsNow, endedGroupsNow, historyOpen, soloVisibleForAgentsView,
    boardPartitions, boardEndedOpenEffective, setBoardEndedOpen, activityFeed,
    selectedGroupId, focusedAgentId, onSelectAgent, onSelectGroupHeader,
  } = opts;

  const groupOfAgent = (agent: AgentNode): WorkGroup | null => {
    const groups = snapshot?.groups || [];
    return groups.find((g) => g.groupId === agent.groupId)
      || groups.find((g) => g.members.some((m) => m.agentId === agent.agentId) || g.memberAgentIds.includes(agent.agentId))
      || null;
  };

  const agentRow = (agent: AgentNode, group: WorkGroup | null) => {
    const selected = focusedAgentId === agent.agentId;
    const taskTitle = agentTaskTitle(agent);
    const charterText = agentCharterText(agent);
    const primary = agent.name ? agentLabel(agent) : (taskTitle || agentLabel(agent));
    const actionText = agentListActionText(agent);
    const actionTime = agentActivityTimeText(agent);
    const stateKey = agent.terminalState || agent.status;
    const filesLine = agentFilesLine(agent);
    const displayName = agentDisplayName(agent);
    const nameText = agent.name ? '' : (displayName && displayName !== primary ? displayName : '');
    const metaParts: string[] = [];
    if (nameText) metaParts.push(nameText);
    if (charterText && charterText !== primary) metaParts.push(`职责：${charterText}`);
    if (agent.harness) metaParts.push(agent.harness);
    const initiator = initiatorText(agent);
    if (initiator) metaParts.push(initiator);
    if (filesLine) metaParts.push(`文件 ${filesLine}`);
    const metaLine = metaParts.join(' · ');
    return (
      <button
        key={agent.agentId}
        type="button" className={`cmc-huddle-work-card${selected ? ' is-selected' : ''}`}
        aria-pressed={selected ? 'true' : 'false'}
        aria-label={`${primary}，${agentCurrentActionLine(agent)}`}
        onClick={() => onSelectAgent(agent, group)}
      >
        <span className="cmc-huddle-work-title">{primary}</span>
        <span className="cmc-huddle-work-meta">
          <span className="cmc-huddle-state" data-state={stateKey}>{agentStatusText(agent)}</span>
          {actionText ? <span className="cmc-huddle-work-progress">{actionText}</span> : null}
          {actionTime ? <span className="cmc-huddle-work-time">{actionTime}</span> : null}
        </span>
        {metaLine ? <span className="cmc-huddle-work-note" title={metaLine}>{metaLine}</span> : null}
      </button>
    );
  };

  const activityFeedCard = (item: AgentsActivityFeedItem, index: number) => {
    const agent = item.agent;
    const group = groupOfAgent(agent);
    const selected = focusedAgentId === agent.agentId;
    const stamp = timeTextSec(item.at) || timeText(item.at);
    const stateKey = agent.terminalState || agent.status;
    const filesLine = agentFilesLine(agent);
    const charterText = agentCharterText(agent);
    const metaParts: string[] = [];
    if (charterText && charterText !== agentLabel(agent)) metaParts.push(`职责：${charterText}`);
    const initiator = initiatorText(agent);
    if (initiator) metaParts.push(initiator);
    if (agent.projectName) metaParts.push(agent.projectName);
    if (filesLine) metaParts.push(`文件 ${filesLine}`);
    const metaLine = metaParts.join(' · ');
    return (
      <button
        key={`${agent.agentId}-${item.receipt ? 'receipt' : 'activity'}-${index}`}
        type="button" className={`cmc-huddle-work-card${selected ? ' is-selected' : ''}`}
        aria-pressed={selected ? 'true' : 'false'}
        aria-label={`${agentLabel(agent)}，${item.text}${stamp ? `，${stamp}` : ''}`}
        onClick={() => onSelectAgent(agent, group)}
      >
        <span className="cmc-huddle-work-title">{agentLabel(agent)}</span>
        <span className="cmc-huddle-work-meta">
          <span className="cmc-huddle-state" data-state={stateKey}>{agentStatusText(agent)}</span>
          {item.receipt ? <span className="cmc-huddle-chip">回执</span> : null}
          {stamp ? <span className="cmc-huddle-work-time">{stamp}</span> : null}
        </span>
        <span className="cmc-huddle-activity-text">{item.text}</span>
        {metaLine ? <span className="cmc-huddle-work-note" title={metaLine}>{metaLine}</span> : null}
      </button>
    );
  };

  const groupWorkBlock = (group: WorkGroup, directTerminal: boolean) => {
    const activeVisible = filterAgentsForAgentsView(activeMembers(group), statusFilter, agentQuery);
    const terminalVisible = filterAgentsForAgentsView(terminalMembers(group), statusFilter, agentQuery);
    if (!group.members.length) return null;
    if (!activeVisible.length && !terminalVisible.length) return null;
    const groupSelected = selectedGroupId === group.groupId;
    return (
      <div key={group.groupId} className="cmc-huddle-group-members" style={{ marginTop: '12px' }}>
        <button
          type="button" className="cmc-huddle-group-head"
          aria-pressed={groupSelected ? 'true' : 'false'}
          onClick={() => onSelectGroupHeader(group.groupId)}
        >
          <span className="cmc-huddle-group-tags">
            <span className="cmc-huddle-chip">{kindLabel(group.kind)}</span>
            <span style={styles.rowTitle} title={group.title}>{extractTaskTitle(group.title) || group.title}</span>
            <span className="cmc-huddle-tag">{statusLabel(group.status)}</span>
          </span>
          <span className="cmc-huddle-work-note" style={{ marginTop: '2px' }}>{activeMembers(group).length} 个成员{terminalMembers(group).length ? ` · ${terminalMembers(group).length} 已结束` : ''}{group.steps ? ` · ${group.steps.done}/${group.steps.total} 步` : ''}</span>
        </button>
        <div className="cmc-huddle-work-list">
          {activeVisible.map((m) => agentRow(m, group))}
          {directTerminal ? terminalVisible.map((m) => agentRow(m, group)) : null}
        </div>
        {!directTerminal && terminalVisible.length ? (
          <details>
            <summary className="cmc-huddle-ended-summary">{terminalVisible.length} 个已结束成员</summary>
            <div className="cmc-huddle-work-list">
              {terminalVisible.map((m) => agentRow(m, group))}
            </div>
          </details>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div className="cmc-huddle-toolbar">
        <select
          aria-label="状态筛选" style={{ ...styles.input, margin: 0 }}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as AgentStatusFilter)}
        >
          <option value="all">全部状态</option>
          <option value="running">执行中</option>
          <option value="waiting">等待中</option>
          <option value="ended">已结束</option>
        </select>
        <input
          type="text" aria-label="搜索成员" placeholder="成员、项目或文件"
          style={{ ...styles.input, margin: 0, flex: '1 1 150px' }}
          value={agentQuery} onChange={(e) => setAgentQuery(e.target.value)}
        />
        {agentQuery ? <button type="button" style={styles.smallButton} aria-label="清除搜索" onClick={() => setAgentQuery('')}>清除</button> : null}
      </div>
      <div className="cmc-huddle-agents-segments" role="group" aria-label="成员视图">
        {([['list', '列表'], ['board', '看板'], ['activity', '动态']] as const).map(([m, label]) => (
          <button
            key={m} type="button" className="cmc-huddle-agents-segment"
            aria-pressed={agentsDisplay === m ? 'true' : 'false'}
            onClick={() => changeAgentsDisplay(m)}
          >{label}</button>
        ))}
        <button type="button" style={{ ...styles.smallButton, marginLeft: 'auto' }} aria-expanded={createOpen ? 'true' : 'false'} disabled={unavailable} onClick={() => setCreateOpen(!createOpen)}>新建房间</button>
        {snapshot && (agentQuery.trim() || statusFilter !== 'all') ? <span style={styles.rowMeta}>显示 {scopedAgentsForAgentsView.length} 人</span> : null}
      </div>
      {createOpen ? (
        <form
          style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' }}
          onSubmit={(e) => { e.preventDefault(); createRoom(); }}
        >
          <input
            style={{ ...styles.input, margin: 0, flex: '1 1 140px', minWidth: '0' }} aria-label="房间标题" required
            value={createTitle} onChange={(e) => setCreateTitle(e.target.value)}
          />
          {(snapshot?.agents || []).map((a) => (
            <label key={a.agentId} style={styles.rowMeta}>
              <input type="checkbox" checked={createMembers.includes(a.agentId)} onChange={() => toggleCreateMember(a.agentId)} /> {agentLabel(a)}
            </label>
          ))}
          <button type="submit" style={styles.smallButton} disabled={unavailable || busyKey === 'create'}>创建</button>
        </form>
      ) : null}
      {!snapshot ? <p style={styles.note}>{stateError ? '网关离线时协作台不可用，DSH 单聊与会话列表不受影响。' : '正在读取协作台…'}</p> : null}
      {agentsDisplay === 'list' ? (
        <>
          {activeGroupsNow.map((group) => groupWorkBlock(group, false))}
          {snapshot && !scopedAgentsForAgentsView.length ? <p className="cmc-huddle-empty">{agentQuery.trim() || statusFilter !== 'all' ? '没有符合当前筛选的成员。' : '暂无成员快照。'}</p> : null}
          {soloVisibleForAgentsView.length ? (
            <>
              <div style={styles.sectionTitle}>独立运行</div>
              <div className="cmc-huddle-work-list">
                {soloVisibleForAgentsView.map((a) => agentRow(a, null))}
              </div>
            </>
          ) : null}
          {endedGroupsNow.length ? (
            <details open={historyOpen} style={{ marginTop: '16px' }}>
              <summary className="cmc-huddle-ended-summary" style={{ fontWeight: 600 }}>{endedGroupsNow.length} 个已结束组 · 历史</summary>
              {endedGroupsNow.map((group) => groupWorkBlock(group, true))}
            </details>
          ) : null}
        </>
      ) : null}
      {agentsDisplay === 'board' && snapshot ? (
        !scopedAgentsForAgentsView.length ? <p className="cmc-huddle-empty">没有符合当前筛选的成员。</p> : (
          <div className="cmc-huddle-board">
            <div className="cmc-huddle-board-grid">
              <section className="cmc-huddle-board-col" aria-label={`执行中 ${boardPartitions.running.length} 人`}>
                <span className="cmc-huddle-board-col-title">执行中 · {boardPartitions.running.length}</span>
                {boardPartitions.running.length ? (
                  <div className="cmc-huddle-board-cards">{boardPartitions.running.map((a) => agentRow(a, groupOfAgent(a)))}</div>
                ) : <p style={styles.rowMeta}>暂无执行中成员。</p>}
              </section>
              <section className="cmc-huddle-board-col" aria-label={`等待中 ${boardPartitions.waiting.length} 人`}>
                <span className="cmc-huddle-board-col-title">等待中 · {boardPartitions.waiting.length}</span>
                {boardPartitions.waiting.length ? (
                  <div className="cmc-huddle-board-cards">{boardPartitions.waiting.map((a) => agentRow(a, groupOfAgent(a)))}</div>
                ) : <p style={styles.rowMeta}>暂无等待中成员。</p>}
              </section>
              <section className="cmc-huddle-board-col" aria-label={`已结束 ${boardPartitions.ended.length} 人`}>
                <details open={boardEndedOpenEffective} onToggle={(e) => setBoardEndedOpen((e.currentTarget as HTMLDetailsElement).open)}>
                  <summary className="cmc-huddle-board-col-title">已结束 · {boardPartitions.ended.length}</summary>
                  {boardPartitions.ended.length ? (
                    <div className="cmc-huddle-board-cards">{boardPartitions.ended.map((a) => agentRow(a, groupOfAgent(a)))}</div>
                  ) : <p style={styles.rowMeta}>暂无已结束成员。</p>}
                </details>
              </section>
            </div>
          </div>
        )
      ) : null}
      {agentsDisplay === 'activity' && snapshot ? (
        !scopedAgentsForAgentsView.length ? <p className="cmc-huddle-empty">没有符合当前筛选的成员。</p>
          : !activityFeed.length ? <p style={styles.note}>暂无最近动态。</p>
            : <div className="cmc-huddle-activity-feed">{activityFeed.map((item, i) => activityFeedCard(item, i))}</div>
      ) : null}
    </>
  );
}

export function renderAgentDetail(opts: {
  agent: AgentNode;
  open: boolean;
  view: HuddleViewId;
  detailOpen: boolean;
  snapshot: HuddleSnapshot | null;
  focusedAgent: AgentNode | null;
  focusedAgentId: string;
  selectedGroup: WorkGroup | null;
  panelIds: string[];
  usageState: SessionUsage | null;
  unavailable: boolean;
  busyKey: string;
  agentActionBusy: string;
  desktopConsole: boolean;
  roleDraft: string;
  setRoleDraft: (v: string) => void;
  saveRole: () => void;
  patchMembers: (add: string[], remove: string[]) => void;
  confirmDissolve: boolean;
  setConfirmDissolve: (v: boolean) => void;
  dissolveGroup: () => void;
  changes: FileChange[];
  changesError: string;
  changesBusy: boolean;
  diffBusyPath: string;
  expandedPaths: Record<string, boolean>;
  loadChanges: () => void;
  loadChangeDiff: (change: FileChange) => void;
  runAgentAction: (agent: AgentNode, action: AgentAction, text?: string) => void;
  openSession: (sessionId: string) => void;
  togglePanel: (agentId: string) => void;
  commLabel: (agent?: AgentNode) => string;
  onSelectContactPeer: (sessionId: string, peer: Contact) => void;
  onClosePanel: () => void;
}) {
  const {
    agent, open, view, detailOpen, snapshot, focusedAgent, focusedAgentId,
    selectedGroup, panelIds, usageState, unavailable, busyKey, agentActionBusy, desktopConsole,
    roleDraft, setRoleDraft, saveRole, patchMembers, confirmDissolve, setConfirmDissolve, dissolveGroup,
    changes, changesError, changesBusy, diffBusyPath, expandedPaths, loadChanges, loadChangeDiff,
    runAgentAction, openSession, togglePanel, commLabel, onSelectContactPeer, onClosePanel,
  } = opts;

  const taskTitle = agentTaskTitle(agent);
  const charterText = agentCharterText(agent);
  const doing = agentDoingText(agent);
  const parentId = parentSessionIdOf(agent);
  const changed = agentChangedFiles(agent);
  const inPanel = panelIds.includes(agent.agentId);
  const usageText = focusedAgentId === agent.agentId ? usageLine(usageState) : '';
  const displayName = agentDisplayName(agent);
  const titleIsTask = Boolean(taskTitle) && !agent.name && Boolean(displayName)
    && (taskTitle === displayName || taskTitle.startsWith(displayName));
  const headerTitle = titleIsTask ? taskTitle : agentLabel(agent);

  return (
    <div key={agent.agentId}>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', minWidth: '0' }}>
        <span style={{ ...styles.statusDot, background: agentStatusDotColor(agent) }} aria-hidden="true" />
        <b style={{ ...styles.rowTitle, fontSize: '14px' }} title={agent.agentId}>{headerTitle}</b>
        <span style={{ flex: 'none' }}>{agentStatusText(agent)}</span>
      </div>
      {charterText && charterText !== headerTitle ? (
        <p style={{ ...styles.taskTitle, fontSize: '13px' }}>
          <span style={styles.rowMeta}>职责：</span>{charterText}
        </p>
      ) : taskTitle && !charterText && !titleIsTask && taskTitle !== displayName && taskTitle !== headerTitle ? (
        <p style={{ ...styles.taskTitle, fontSize: '13px' }}>
          <span style={styles.rowMeta}>任务目标：</span>{taskTitle}
        </p>
      ) : null}
      <DetailLiveProgress key={agent.sessionId || agent.agentId} agent={agent} />
      {open && view === 'agents' && detailOpen && isRealSession(agent) && (
        <ContactHistory
          key={agent.sessionId} sessionId={agent.sessionId} name={commLabel(agent)} preview
          onSelect={(peer) => onSelectContactPeer(agent.sessionId, peer)}
        />
      )}
      {agent.externalMail?.map((line, index) => (
        <p key={index} style={{ ...styles.rowMeta, margin: '4px 0', overflowWrap: 'anywhere' }}>{line}</p>
      ))}
      {!taskTitle && !doing ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{agentTaskInfoText(agent)}</p> : null}
      {agentMetaLine(agent) ? <p style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>{agentMetaLine(agent)}</p> : null}
      {parentId ? (
        <button type="button" style={styles.inlineButton} title={agent.initiator?.label || '父会话'} onClick={() => openSession(parentId)}>
          由 {agent.initiator?.label || '父会话'} 发起
        </button>
      ) : agent.initiator && initiatorText(agent) ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{initiatorText(agent)}</p> : null}
      {blockingText(agent) ? <p style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>{blockingText(agent)}</p> : null}
      {dependencyText(agent) ? <p style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>{dependencyText(agent)}</p> : null}
      {agent.terminalState ? (
        <p style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>
          {[agent.resultSummary || '已结束（无结果摘要）', formatDurationMs(agent.durationMs) ? `耗时 ${formatDurationMs(agent.durationMs)}` : '', agent.endedAt ? `结束 ${timeText(agent.endedAt)}` : ''].filter(Boolean).join(' · ')}
        </p>
      ) : null}
      {agentTimeText(agent) ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{agentTimeText(agent)}</p> : null}
      {usageText ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>用量 {usageText}</p> : null}
      {changed.length ? (
        <div style={{ marginTop: '4px' }}>
          <p style={{ ...styles.rowMeta, margin: '2px 0' }}>涉及文件</p>
          {changed.map((f) => (
            <span key={f} style={{ ...styles.rowMetaLine, paddingLeft: '2px' }} title={f}>{f}</span>
          ))}
        </div>
      ) : null}
      {agent.workspace ? <p style={{ ...styles.rowMetaLine, marginTop: '4px' }} title={agent.workspace}>{agent.workspace}</p> : null}
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' }}>
        <AgentActionControls key={agent.agentId} agent={agent} disabled={unavailable} busyAction={agentActionBusy} onAction={runAgentAction} />
        {isRealSession(agent) ? (
          <button type="button" style={styles.smallButton} onClick={() => openSession(agent.sessionId)}>打开会话</button>
        ) : null}
        <button type="button" style={styles.smallButton} onClick={() => togglePanel(agent.agentId)}>{inPanel ? '移除监看' : '加入监看'}</button>
      </div>
      <details style={styles.detailSection}>
        <summary style={styles.summary}>操作</summary>
        <label style={{ display: 'block', marginTop: '6px' }}>
          <span style={styles.rowMeta}>角色声明</span>
          <input style={{ ...styles.input, width: '100%' }} aria-label="角色声明" value={roleDraft} onChange={(e) => setRoleDraft(e.target.value)} placeholder="如：实现者" />
        </label>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" style={styles.smallButton} disabled={unavailable || busyKey === 'role' || !roleDraft.trim() || roleDraft.trim() === focusedAgent?.role} onClick={saveRole}>保存角色</button>
          {selectedGroup?.kind === 'huddle' && !selectedGroup.memberAgentIds.includes(agent.agentId) ? (
            <button type="button" style={styles.smallButton} disabled={unavailable || busyKey === 'members'} onClick={() => patchMembers([agent.agentId], [])}>加入当前组</button>
          ) : null}
          {selectedGroup?.kind === 'huddle' && selectedGroup.memberAgentIds.includes(agent.agentId) ? (
            <button type="button" style={styles.smallButton} disabled={unavailable || busyKey === 'members'} onClick={() => patchMembers([], [agent.agentId])}>移出当前组</button>
          ) : null}
          {selectedGroup?.kind === 'huddle' ? (
            confirmDissolve ? (
              <span style={{ display: 'flex', gap: '6px' }}>
                <button type="button" style={styles.smallButton} disabled={busyKey === 'dissolve'} onClick={dissolveGroup}>确认解散</button>
                <button type="button" style={styles.smallButton} onClick={() => setConfirmDissolve(false)}>取消</button>
              </span>
            ) : (
              <button type="button" style={styles.smallButton} disabled={unavailable} onClick={() => setConfirmDissolve(true)}>解散房间</button>
            )
          ) : null}
        </div>
        {selectedGroup?.kind === 'workflow' || selectedGroup?.kind === 'batch' ? <p style={styles.note}>工作流/批次成员由运行决定，不能手动加入或移出。</p> : null}
        <div style={styles.sectionTitle}>工作区改动</div>
        {focusedAgent && isRealSession(focusedAgent) ? (
          <div>
            <button type="button" style={styles.smallButton} disabled={changesBusy || busyKey === 'changes'} onClick={loadChanges}>
              {changesBusy ? '读取中…' : '加载改动'}
            </button>
            {changesError ? <p style={styles.error} role="alert">{changesError}</p> : null}
            {!changesBusy && !changes.length ? <p style={styles.note}>尚未加载，或最近三轮没有文件改动。</p> : null}
            {changes.map((c) => (
              <div key={c.path} style={{ margin: '4px 0' }}>
                <button type="button" style={{ ...styles.smallButton, border: '0', padding: '1px 2px' }} aria-expanded={expandedPaths[c.path] ? 'true' : 'false'} onClick={() => loadChangeDiff(c)}>
                  {expandedPaths[c.path] ? '▾ ' : '▸ '}{c.path}
                </button>
                {expandedPaths[c.path] ? (
                  diffBusyPath === c.path ? <p style={styles.rowMeta}>正在读取 diff…</p>
                  : c.diff ? <pre style={{ ...styles.pre, maxHeight: '220px', overflow: 'auto', margin: '4px 0' }}>{c.diff}</pre>
                  : <p style={styles.rowMeta}>该文件暂无 diff 文本。</p>
                ) : null}
              </div>
            ))}
          </div>
        ) : <p style={styles.note}>当前 Agent 没有真实会话时无法读取改动。</p>}
      </details>
      <HandoffSection
        open={open}
        focusedAgent={focusedAgent}
        focusedAgentId={focusedAgentId}
        snapshot={snapshot}
        desktopConsole={desktopConsole}
        onClosePanel={onClosePanel}
      />
    </div>
  );
}

export function renderGroupDetail(opts: {
  group: WorkGroup;
  unavailable: boolean;
  busyKey: string;
  confirmDissolve: boolean;
  setConfirmDissolve: (v: boolean) => void;
  dissolveGroup: () => void;
}) {
  const { group, unavailable, busyKey, confirmDissolve, setConfirmDissolve, dissolveGroup } = opts;
  return (
    <div key={group.groupId}>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'baseline' }}>
        <span style={styles.badge}>{kindLabel(group.kind)}</span>
        <b style={styles.rowTitle} title={group.title}>{extractTaskTitle(group.title) || group.title}</b>
        <span>{statusLabel(group.status)}</span>
      </div>
      {stepsBar(group)}
      {stepsQuotaText(group) ? <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{stepsQuotaText(group)}</p> : null}
      <p style={{ ...styles.rowMeta, margin: '2px 0' }}>{activeMembers(group).length} 个成员{terminalMembers(group).length ? ` · ${terminalMembers(group).length} 已结束` : ''}</p>
      {(group.artifacts || []).length ? (
        <>
          <div style={styles.sectionTitle}>共享工件</div>
          {(group.artifacts || []).map((a) => (
            <p key={a.artifactId} style={{ ...styles.rowMeta, margin: '2px 0', overflowWrap: 'anywhere' }}>
              {artifactSummaryText(a)}{a.files.length ? ` · ${filesSummary(a.files)}` : ''}{a.updatedAt ? ` · ${timeText(a.updatedAt)}` : ''}
            </p>
          ))}
        </>
      ) : null}
      {group.kind === 'huddle' ? (
        <details style={styles.detailSection}>
          <summary style={styles.summary}>操作</summary>
          {confirmDissolve ? (
            <span style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
              <button type="button" style={styles.smallButton} disabled={busyKey === 'dissolve'} onClick={dissolveGroup}>确认解散</button>
              <button type="button" style={styles.smallButton} onClick={() => setConfirmDissolve(false)}>取消</button>
            </span>
          ) : (
            <button type="button" style={styles.smallButton} disabled={unavailable} onClick={() => setConfirmDissolve(true)}>解散房间</button>
          )}
        </details>
      ) : <p style={{ ...styles.rowMeta, marginTop: '6px' }}>工作流/批次成员由运行决定</p>}
    </div>
  );
}
