// @cmc/huddle 协作台主控制台容器、原生右栏外壳与页脚入口。
import { hostBus } from '../../../../host-bus';
import * as React from 'react';
import type {
  AgentAction,
  AgentNode,
  AgentStatusFilter,
  AgentsDisplayMode,
  CommandCard,
  ComposerCard,
  Contact,
  FileChange,
  GroupEvent,
  HuddleConsoleProps,
  HuddleOpenTarget,
  HuddleSnapshot,
  HuddleViewId,
  ParsedCommand,
  PendingInteraction,
  RightTabInfoLike,
  SessionUsage,
  WorkGroup,
} from './types';
import {
  errorText,
  EVENTS_PAGE,
  huddleApi,
  MAX_PANELS,
  newRequestId,
  REQUEST_TIMEOUT_MS,
  str,
  withTimeout,
} from './shared';
import { RIGHT_PANEL_CSS, styles } from './styles';
import { HiveRoomPanel } from './hive-room-panel';
import {
  agentDisplayName,
  agentLabel,
  buildAgentsActivityFeed,
  extractTaskTitle,
  filterAgentsForAgentsView,
  isEndedGroup,
  isRealSession,
  loadAgentsDisplayMode,
  partitionAgentsForBoard,
  saveAgentsDisplayMode,
  sortGroupsForDisplay,
} from './agent-view-model';
import {
  currentMountedSessionId,
  getRightDirectedTarget,
  HUDDLE_OPEN_RIGHT_EVENT,
  HUDDLE_TAB_TITLE,
  openHuddleRightPanel,
  PENDING_GROUP_WAIT_MS,
  resolvePendingGroup,
  setRightDirectedTarget,
} from './host-nav';
import { fetchSessionUsage } from './usage-concurrency';
import {
  collectLeaseConflicts,
  collectQueuedAgents,
  collectWriteLeases,
  filterPending,
  mergeEvents,
  normalizeEventsPage,
  normalizeSnapshot,
  panelAgents,
  performAgentAction,
  resolveFocusedAgentId,
  resolveRightScope,
  STREAM_BACKOFF_MS,
  STREAM_FALLBACK_POLL_MS,
  subscribeHuddleStream,
} from './snapshot';
import { normalizeChanges } from './live-progress';
import {
  composerCardStore,
  dismissComposerCard,
  EVENTS_POLL_MS,
  parseCommand,
  receiptText,
  resolveDirectTarget,
} from './commands';
import { HuddleMoreIcon, HuddleRefreshIcon } from './components';
import { renderRemoteMcpDetail, renderRemoteMcpList, useRemoteMcpState } from './remote-mcp-view';
import {
  renderWorkspaceChangesDetail,
  renderWorkspaceChangesList,
  useWorkspaceChangesState,
} from './workspace-changes-view';
import { BROADCAST_TARGET, extractBroadcastMentions, renderCommDetail, renderCommList, renderComposerCards } from './conversation-view';
import { renderAgentDetail, renderAgentsListPane, renderGroupDetail } from './agents-view';
import {
  renderPendingDetail,
  renderPendingList,
  renderResourcesDetail,
  renderResourcesList,
  renderSplitDetail,
  renderSplitList,
  renderWorkflowDetail,
  renderWorkflowList,
} from './task-views';

/**
 * 原生右侧协作面板外壳（sidebar-right 原生页签，唯一控制台入口）：
 * 正文体就是完整控制台（HuddleConsole），本身不另造弹窗/遮罩；
 */
export function HuddleRightPanelBody(props?: { useTabInfo?: () => RightTabInfoLike }) {
  const tabInfo = typeof props?.useTabInfo === 'function' ? props.useTabInfo() : undefined;
  const tabActive = tabInfo?.tab?.visible !== false;
  const [mountedId, setMountedId] = React.useState(() => currentMountedSessionId());
  const [directedTarget, setDirectedTarget] = React.useState<HuddleOpenTarget | null>(() => getRightDirectedTarget());

  // 当前会话切换没有事件源：低频读 mounted 快照（值未变时 React 不重渲染）。
  React.useEffect(() => {
    const timer = setInterval(() => setMountedId(currentMountedSessionId()), 3000);
    return () => clearInterval(timer);
  }, []);

  React.useEffect(() => {
    const onOpenRight = () => {
      setDirectedTarget(getRightDirectedTarget());
    };
    window.addEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
    return () => window.removeEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
  }, []);

  const clearDirected = React.useCallback(() => {
    setRightDirectedTarget(null);
    setDirectedTarget(null);
  }, []);

  return (
    <div className="cmc-huddle-right" style={styles.rightShell}>
      <style>{RIGHT_PANEL_CSS}</style>
      <HuddleConsole
        active={tabActive}
        directedTarget={directedTarget}
        mountedSessionId={mountedId}
        onClearDirected={clearDirected}
      />
    </div>
  );
}

/** 页签标题：静态「协作台」（与页签类型定义一致，插槽缺失时宿主回退到页签记录标题）。 */
export function HuddleRightTabTitle() {
  return <span>{HUDDLE_TAB_TITLE}</span>;
}

export function HuddleConsole(props?: HuddleConsoleProps) {
  const active = props?.active !== false;
  const open = active;
  const setOpen = (_next: boolean): void => {};
  const [snapshot, setSnapshot] = React.useState<HuddleSnapshot | null>(null);
  const [stateError, setStateError] = React.useState('');
  const [selectedGroupId, setSelectedGroupId] = React.useState('');
  const [focusedAgentId, setFocusedAgentId] = React.useState('');
  const [commGroups, setCommGroups] = React.useState(false);
  const [commSession, setCommSession] = React.useState('');
  const [commPeer, setCommPeer] = React.useState<Contact | undefined>(undefined);
  const [panelIds, setPanelIds] = React.useState<string[]>([]);
  const [view, setView] = React.useState<HuddleViewId>('agents');
  const [agentActionBusy, setAgentActionBusy] = React.useState('');
  const [inspectorScope, setInspectorScope] = React.useState<'global' | 'group'>('global');
  const [events, setEvents] = React.useState<GroupEvent[]>([]);
  const [eventsCursor, setEventsCursor] = React.useState<string | null>(null);
  const [eventsError, setEventsError] = React.useState('');
  const [eventsBusy, setEventsBusy] = React.useState(false);
  const [composerText, setComposerText] = React.useState('');
  const [composerTarget, setComposerTarget] = React.useState('');
  const [cards, setCards] = React.useState<CommandCard[]>([]);
  // 单聊 composer 命令回执：模块存储订阅，渲染在右栏正常文流顶部（无浮层），逐条可关闭。
  const [composerCards, setComposerCards] = React.useState<ComposerCard[]>(() => composerCardStore.slice());
  const [actionError, setActionError] = React.useState('');
  const [actionNotice, setActionNotice] = React.useState('');
  const [busyKey, setBusyKey] = React.useState('');
  const [detailOpen, setDetailOpen] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const [statusFilter, setStatusFilter] = React.useState<AgentStatusFilter>('all');
  // 「代理」展示方式与本地搜索：方式切换即持久化（默认列表），搜索只过滤已连接快照、不发请求。
  const [agentsDisplay, setAgentsDisplay] = React.useState<AgentsDisplayMode>(() => loadAgentsDisplayMode());
  const [agentQuery, setAgentQuery] = React.useState('');
  const [boardEndedOpen, setBoardEndedOpen] = React.useState(false);
  const changeAgentsDisplay = (mode: AgentsDisplayMode) => { setAgentsDisplay(mode); saveAgentsDisplayMode(mode); };
  const [selectedPendingId, setSelectedPendingId] = React.useState('');
  const [usageState, setUsageState] = React.useState<SessionUsage | null>(null);
  const manualSelectRef = React.useRef(false);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [createTitle, setCreateTitle] = React.useState('新的 Huddle');
  const [createMembers, setCreateMembers] = React.useState<string[]>([]);
  const [confirmDissolve, setConfirmDissolve] = React.useState(false);
  const [roleDraft, setRoleDraft] = React.useState('');
  const [streamLive, setStreamLive] = React.useState(false);
  const [changes, setChanges] = React.useState<FileChange[]>([]);
  const [changesError, setChangesError] = React.useState('');
  const [changesBusy, setChangesBusy] = React.useState(false);
  const [diffBusyPath, setDiffBusyPath] = React.useState('');
  const [expandedPaths, setExpandedPaths] = React.useState<Record<string, boolean>>({});
  const commandRef = React.useRef<HTMLInputElement | null>(null);
  const stateTicketRef = React.useRef(0);
  const eventsTicketRef = React.useRef(0);
  const [pendingTarget, setPendingTarget] = React.useState<HuddleOpenTarget | null>(null);
  const [missingTarget, setMissingTarget] = React.useState<HuddleOpenTarget | null>(null);
  const pendingTargetRef = React.useRef<HuddleOpenTarget | null>(null);
  const pendingSinceRef = React.useRef(0);
  const snapshotRef = React.useRef<HuddleSnapshot | null>(null);
  const openRef = React.useRef(false);
  const arrivedTargetRef = React.useRef<HuddleOpenTarget | null>(null);
  const arrivedRevisionRef = React.useRef(0);
  const selectedGroupRef = React.useRef('');

  const remoteState = useRemoteMcpState(open, view, () => setOpen(false));

  // 订阅命令回执存储：push/dismiss 都派发 cmc-huddle:card，已打开的右栏即时增删对应文流条目。
  React.useEffect(() => {
    const onCard = () => setComposerCards(composerCardStore.slice());
    window.addEventListener('cmc-huddle:card', onCard);
    return () => window.removeEventListener('cmc-huddle:card', onCard);
  }, []);

  const applySnapshot = React.useCallback((next: HuddleSnapshot) => {
    snapshotRef.current = next;
    setSnapshot(next);
    setStateError('');
    const pending = pendingTargetRef.current;
    let pendingGroupId = '';
    let effectiveSelectedGroupId = selectedGroupRef.current;
    if (pending) {
      pendingGroupId = pending.groupId;
      const resolution = resolvePendingGroup(next, pending, Date.now() - pendingSinceRef.current);
      if (resolution === 'found') {
        pendingTargetRef.current = null;
        setPendingTarget(null);
        setMissingTarget(null);
        arrivedTargetRef.current = pending;
        arrivedRevisionRef.current = next.revision;
        setSelectedGroupId(pending.groupId);
        selectedGroupRef.current = pending.groupId;
        effectiveSelectedGroupId = pending.groupId;
      } else if (resolution === 'missing') {
        pendingTargetRef.current = null;
        setPendingTarget(null);
        setMissingTarget(pending);
        setSelectedGroupId('');
        selectedGroupRef.current = '';
        effectiveSelectedGroupId = '';
      } else {
        setSelectedGroupId('');
        selectedGroupRef.current = '';
        effectiveSelectedGroupId = '';
      }
    } else {
      const arrived = arrivedTargetRef.current;
      const arrivedGone = Boolean(arrived) && !next.groups.some((g) => g.groupId === arrived!.groupId)
        && !(next.revision > 0 && arrivedRevisionRef.current > 0 && next.revision < arrivedRevisionRef.current);
      if (arrived && arrivedGone) {
        arrivedTargetRef.current = null;
        pendingGroupId = arrived.groupId;
        setMissingTarget(arrived);
        setSelectedGroupId('');
        selectedGroupRef.current = '';
        effectiveSelectedGroupId = '';
      } else {
        setSelectedGroupId((prev) => (prev && next.groups.some((g) => g.groupId === prev) ? prev : prev ? '' : prev));
      }
    }
    setFocusedAgentId((prev) => resolveFocusedAgentId(next, effectiveSelectedGroupId, prev, pendingGroupId));
    setPanelIds((prev) => prev.filter((id) => next.agents.some((a) => a.agentId === id)).slice(0, MAX_PANELS));
  }, []);

  const loadState = React.useCallback(async (keep: boolean) => {
    const ticket = ++stateTicketRef.current;
    try {
      const payload = await withTimeout(huddleApi('GET', 'state'), REQUEST_TIMEOUT_MS);
      if (ticket !== stateTicketRef.current) return;
      applySnapshot(normalizeSnapshot(payload));
    } catch (e) {
      if (ticket !== stateTicketRef.current) return;
      setStateError(errorText(e));
      if (!keep) { setSnapshot(null); snapshotRef.current = null; }
    }
  }, [applySnapshot]);

  const cancelDirectedTarget = () => {
    pendingTargetRef.current = null;
    setPendingTarget(null);
    setMissingTarget(null);
    arrivedTargetRef.current = null;
  };

  const selectGroupManually = (groupId: string) => {
    cancelDirectedTarget();
    manualSelectRef.current = true;
    setSelectedGroupId(groupId);
    selectedGroupRef.current = groupId;
  };

  const returnToRunDetail = (target: HuddleOpenTarget) => {
    cancelDirectedTarget();
    setOpen(false);
    const detail: { kind: 'workflows'; workflowId?: string; runId?: string } = { kind: 'workflows' };
    if (target.runId) detail.runId = target.runId;
    if (target.workflowId) detail.workflowId = target.workflowId;
    hostBus().emit('cmc:open-panel', detail);
  };

  const loadEvents = React.useCallback(async (groupId: string, cursor: string | null, append: boolean) => {
    const ticket = ++eventsTicketRef.current;
    setEventsBusy(true);
    try {
      const path = 'groups/' + encodeURIComponent(groupId) + '/events?limit=' + EVENTS_PAGE
        + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const payload = await withTimeout(huddleApi('GET', path), REQUEST_TIMEOUT_MS);
      if (ticket !== eventsTicketRef.current) return;
      const page = normalizeEventsPage(payload);
      setEvents((prev) => (append ? mergeEvents(prev, page.events) : (cursor ? mergeEvents(prev, page.events) : page.events)));
      setEventsCursor(page.nextCursor);
      setEventsError('');
    } catch (e) {
      if (ticket !== eventsTicketRef.current) return;
      setEventsError(errorText(e));
    } finally {
      if (ticket === eventsTicketRef.current) setEventsBusy(false);
    }
  }, []);

  React.useEffect(() => { void loadState(false); }, [loadState]);

  React.useEffect(() => {
    const target = props?.directedTarget || null;
    if (!target) return;
    if (pendingTargetRef.current?.groupId === target.groupId) return;
    pendingTargetRef.current = target;
    pendingSinceRef.current = Date.now();
    setPendingTarget(target);
    setMissingTarget(null);
  }, [props?.directedTarget?.groupId]); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    if (!active || !snapshot || manualSelectRef.current) return;
    if (pendingTargetRef.current || selectedGroupId) return;
    const scope = resolveRightScope(snapshot, props?.mountedSessionId || currentMountedSessionId(), '');
    if (scope.group) {
      selectedGroupRef.current = scope.group.groupId;
      setSelectedGroupId(scope.group.groupId);
    }
    if (scope.currentAgent && !focusedAgentId) setFocusedAgentId(scope.currentAgent.agentId);
  }, [active, snapshot, props?.mountedSessionId, selectedGroupId, focusedAgentId]); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    if (!open) return;
    void loadState(true);
  }, [open, loadState]);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const disconnect = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
    };
    const connect = () => {
      if (cancelled || document.hidden) return;
      unsubscribe = subscribeHuddleStream({
        onSnapshot: (payload) => {
          if (cancelled) return;
          attempt = 0;
          setStreamLive(true);
          applySnapshot(normalizeSnapshot(payload));
        },
        onStatus: (live) => {
          if (cancelled) return;
          if (live) { attempt = 0; setStreamLive(true); return; }
          setStreamLive(false);
          const delay = STREAM_BACKOFF_MS[Math.min(attempt, STREAM_BACKOFF_MS.length - 1)];
          attempt += 1;
          retryTimer = setTimeout(() => { if (!document.hidden) connect(); }, delay);
        },
      });
    };
    const onVisibility = () => {
      if (document.hidden) { disconnect(); setStreamLive(false); }
      else { attempt = 0; connect(); }
    };
    connect();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      disconnect();
      setStreamLive(false);
    };
  }, [open, applySnapshot]);

  React.useEffect(() => {
    if (!pendingTarget) return;
    const timer = setTimeout(() => {
      if (pendingTargetRef.current?.groupId !== pendingTarget.groupId) return;
      pendingTargetRef.current = null;
      setPendingTarget(null);
      setMissingTarget(pendingTarget);
      setFocusedAgentId('');
    }, PENDING_GROUP_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pendingTarget]);

  React.useEffect(() => {
    openRef.current = open;
    selectedGroupRef.current = selectedGroupId;
    if (!open) cancelDirectedTarget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedGroupId]);

  React.useEffect(() => {
    if (!open || streamLive) return;
    const timer = setInterval(() => { if (!document.hidden) void loadState(true); }, STREAM_FALLBACK_POLL_MS);
    return () => clearInterval(timer);
  }, [open, streamLive, loadState]);

  const selectedGroup = snapshot?.groups.find((g) => g.groupId === selectedGroupId) || null;
  const contactGroups = (snapshot?.groups || []).filter((group) => group.members.length || group.kind === 'huddle');
  const hasContactGroup = !!selectedGroup && contactGroups.includes(selectedGroup);
  const focusedAgent = snapshot?.agents.find((a) => a.agentId === focusedAgentId) || null;

  React.useEffect(() => {
    setConfirmDissolve(false);
    setActionError('');
    if (selectedGroup) {
      setFocusedAgentId((prev) => (prev && selectedGroup.members.some((m) => m.agentId === prev)
        ? prev : selectedGroup.members[0]?.agentId || ''));
      setPanelIds(selectedGroup.memberAgentIds.slice(0, MAX_PANELS));
      setComposerTarget(selectedGroup.memberAgentIds[0] || '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGroupId]);

  React.useEffect(() => {
    if (!open || view !== 'comm' || !commGroups || !hasContactGroup) return;
    void loadEvents(selectedGroupId, null, false);
    const timer = setInterval(() => { if (!document.hidden) void loadEvents(selectedGroupId, null, false); }, EVENTS_POLL_MS);
    return () => { eventsTicketRef.current += 1; clearInterval(timer); };
  }, [open, view, commGroups, hasContactGroup, selectedGroupId, loadEvents]);

  React.useEffect(() => {
    setRoleDraft(focusedAgent?.role || '');
  }, [focusedAgentId]); // eslint-disable-line react-hooks/exhaustive-deps

  const unavailable = !snapshot;
  const panels = panelAgents(snapshot, panelIds);
  const pendingVisible = snapshot ? filterPending(snapshot.pendingInteractions, inspectorScope, selectedGroupId) : [];
  const composerCardList = Array.isArray(composerCards) && composerCards.length ? composerCards : composerCardStore.slice();

  const openPluginPanel = (kind: 'models' | 'quota' | 'manage') => {
    setOpen(false);
    hostBus().emit('cmc:open-panel', { kind });
  };

  const desktopConsole = Boolean((window as unknown as { dshChat?: { api?: unknown } }).dshChat?.api);

  const openSession = (sessionId: string) => {
    setOpen(false);
    hostBus().emit('cmc:open-session', { sessionId });
  };

  const togglePanel = (agentId: string) => {
    setPanelIds((prev) => {
      if (prev.includes(agentId)) return prev.filter((id) => id !== agentId);
      if (prev.length >= MAX_PANELS) return prev;
      return [...prev, agentId];
    });
  };

  const toggleCreateMember = (agentId: string) => {
    setCreateMembers((prev) => (prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]));
  };

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    setActionError('');
    setActionNotice('');
    try {
      await fn();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusyKey('');
    }
  };

  const respond = (item: PendingInteraction, body: Record<string, unknown>) => {
    void runAction('respond:' + item.requestId, async () => {
      await withTimeout(huddleApi('POST', 'interactions/' + encodeURIComponent(item.requestId) + '/respond', body), REQUEST_TIMEOUT_MS);
      await loadState(true);
    });
  };

  const runAgentAction = (agent: AgentNode, action: AgentAction, text?: string) => {
    if (agentActionBusy) return;
    setAgentActionBusy(agent.agentId + ':' + action);
    setActionError('');
    setActionNotice('');
    void (async () => {
      const outcome = await performAgentAction(agent.agentId, action, text);
      setAgentActionBusy('');
      if (outcome.ok) {
        setActionNotice(`${outcome.message}：${agentLabel(agent)}`);
        await loadState(true);
      } else if (outcome.unsupported) {
        setActionError(`${outcome.message}（${agentLabel(agent)}）`);
      } else {
        setActionError(`介入失败：${outcome.message}（${agentLabel(agent)}）`);
      }
    })();
  };

  const createRoom = () => {
    const title = createTitle.trim();
    if (!title) { setActionError('房间标题不能为空'); return; }
    void runAction('create', async () => {
      const payload = await withTimeout(
        huddleApi('POST', 'groups', { title, memberAgentIds: createMembers }), REQUEST_TIMEOUT_MS);
      const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      const group = (p.group && typeof p.group === 'object' ? p.group : {}) as Record<string, unknown>;
      const newId = str(group.groupId) || str(p.groupId) || str(p.id);
      setCreateOpen(false);
      await loadState(true);
      if (newId) setSelectedGroupId(newId);
    });
  };

  const dissolveGroup = () => {
    if (!selectedGroup) return;
    void runAction('dissolve', async () => {
      await withTimeout(huddleApi('DELETE', 'groups/' + encodeURIComponent(selectedGroup.groupId)), REQUEST_TIMEOUT_MS);
      setSelectedGroupId('');
      setConfirmDissolve(false);
      await loadState(true);
    });
  };

  const patchMembers = (add: string[], remove: string[]) => {
    if (!selectedGroup) return;
    const body: Record<string, unknown> = {};
    if (add.length) body.add = add;
    if (remove.length) body.remove = remove;
    void runAction('members', async () => {
      await withTimeout(huddleApi('PATCH', 'groups/' + encodeURIComponent(selectedGroup.groupId) + '/members', body), REQUEST_TIMEOUT_MS);
      await loadState(true);
    });
  };

  const saveRole = () => {
    if (!focusedAgent) return;
    const role = roleDraft.trim();
    if (!role) { setActionError('角色声明不能为空'); return; }
    void runAction('role', async () => {
      await withTimeout(huddleApi('POST', 'agents/' + encodeURIComponent(focusedAgent.agentId) + '/role', { role }), REQUEST_TIMEOUT_MS);
      setActionNotice('角色已更新');
      await loadState(true);
    });
  };

  const loadChanges = () => {
    const sessionId = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : '';
    if (!sessionId) { setChangesError('当前 Agent 没有真实会话，无法读取改动。'); return; }
    void runAction('changes', async () => {
      setChangesBusy(true);
      setChangesError('');
      try {
        const payload = await withTimeout(huddleApi('GET',
          `/api/threads/${encodeURIComponent(sessionId)}/events?turns=3&activityDetails=per-event`),
          REQUEST_TIMEOUT_MS);
        setChanges(normalizeChanges((payload as { events?: unknown })?.events));
        setExpandedPaths({});
      } catch (e) {
        setChangesError(errorText(e));
      } finally {
        setChangesBusy(false);
      }
    });
  };

  const loadChangeDiff = (change: FileChange) => {
    const sessionId = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : '';
    if (!sessionId || diffBusyPath) return;
    if (expandedPaths[change.path]) {
      setExpandedPaths((prev) => ({ ...prev, [change.path]: false }));
      return;
    }
    setExpandedPaths((prev) => ({ ...prev, [change.path]: true }));
    if (change.diff) return;
    void (async () => {
      setDiffBusyPath(change.path);
      setChangesError('');
      try {
        const payload = await withTimeout(huddleApi('GET', change.groupId
          ? `/api/threads/${encodeURIComponent(sessionId)}/activity?groupId=${encodeURIComponent(change.groupId)}`
          : `/api/threads/${encodeURIComponent(sessionId)}/activity?eventIds=${encodeURIComponent(JSON.stringify([change.eventId]))}`),
          REQUEST_TIMEOUT_MS);
        const found = normalizeChanges((payload as { events?: unknown })?.events)
          .find((c) => c.path === change.path && c.diff);
        if (found) {
          setChanges((prev) => prev.map((c) => (c.path === change.path ? { ...c, diff: found.diff } : c)));
        } else {
          setChangesError('该文件的 diff 暂不可用（事件记录已更新，请重新加载改动）。');
        }
      } catch (e) {
        setChangesError(errorText(e));
      } finally {
        setDiffBusyPath('');
      }
    })();
  };

  const gitMountedSessionId = str(props?.mountedSessionId) || currentMountedSessionId();
  const gitFocusedSessionId = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : '';
  const commSessions = new Map<string, AgentNode>();
  for (const agent of snapshot?.agents || []) {
    if (isRealSession(agent) && !commSessions.has(agent.sessionId)) commSessions.set(agent.sessionId, agent);
  }
  const commId = commSession || gitMountedSessionId || gitFocusedSessionId || commSessions.keys().next().value || '';
  const commLabel = (agent?: AgentNode) => agentDisplayName(agent) || (agent?.harness ? agent.harness + ' 会话' : '当前会话');
  const commName = commLabel(snapshot?.agents.find((a) => a.sessionId === commId));
  const pickSession = (id: string, peer?: Contact) => {
    setCommSession(id); setCommPeer(peer); setCommGroups(false); setDetailOpen(Boolean(peer));
  };
  React.useEffect(() => { setCommSession(''); setCommPeer(undefined); setCommGroups(false); }, [gitMountedSessionId]);

  const gitState = useWorkspaceChangesState({
    view,
    snapshot,
    focusedAgent,
    gitMountedSessionId,
    gitFocusedSessionId,
  });

  const addCard = (card: Omit<CommandCard, 'id'>) => {
    const id = newRequestId('cmc-huddle-card');
    setCards((prev) => [{ ...card, id }, ...prev].slice(0, 20));
    return id;
  };

  const updateCard = (id: string, patch: Partial<CommandCard>) => {
    setCards((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const sendParsed = async (parsed: Exclude<ParsedCommand, null | { kind: 'invalid' }>, requestId: string): Promise<unknown> => {
    if (parsed.kind === 'delegate') {
      const parentAgent = focusedAgent && isRealSession(focusedAgent)
        ? focusedAgent
        : snapshot?.agents.find((a) => isRealSession(a)) || null;
      if (!parentAgent) throw new Error('delegate 需要一个已有会话作为父会话：先打开一个已有会话再试');
      return withTimeout(huddleApi('POST', '/api/cross-harness/tasks', {
        parentId: parentAgent.sessionId, model: parsed.model, text: parsed.text, clientRequestId: requestId,
      }), REQUEST_TIMEOUT_MS);
    }
    if (parsed.kind === 'message' && composerTarget === BROADCAST_TARGET) {
      if (!selectedGroup) throw new Error('群播需要先选择一个协作组');
      const mentions = extractBroadcastMentions(parsed.text, selectedGroup.memberAgentIds);
      return withTimeout(huddleApi('POST', 'groups/' + encodeURIComponent(selectedGroup.groupId) + '/message', {
        text: parsed.text, mentions, requestId,
      }), REQUEST_TIMEOUT_MS);
    }
    const toAgentId = parsed.kind === 'huddle' ? parsed.toAgentId : composerTarget;
    if (!toAgentId) throw new Error('请选择消息目标');
    if (selectedGroup && selectedGroup.memberAgentIds.includes(toAgentId)) {
      return withTimeout(huddleApi('POST', 'groups/' + encodeURIComponent(selectedGroup.groupId) + '/message', {
        toAgentId, text: parsed.text, requestId,
      }), REQUEST_TIMEOUT_MS);
    }
    if (parsed.kind === 'huddle') {
      if (!snapshot) throw new Error('协作台状态尚未加载，暂时无法直聊');
      const target = resolveDirectTarget(snapshot, parsed.toAgentId);
      return withTimeout(huddleApi('POST', '/api/console-management/huddle/direct-message', {
        toAgentId: target.agentId, text: parsed.text, requestId,
      }), REQUEST_TIMEOUT_MS);
    }
    if (!selectedGroup) throw new Error('/huddle 需要先选择一个协作组');
    throw new Error('目标不在当前协作组内');
  };

  const retryCard = (card: CommandCard) => {
    if (!card.retryBody) return;
    updateCard(card.id, { status: 'pending', body: '重试中…' });
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi(card.retryMethod, card.retryPath, card.retryBody), REQUEST_TIMEOUT_MS);
        updateCard(card.id, { status: 'ok', body: receiptText(payload) });
        await loadState(true);
        if (selectedGroupId) void loadEvents(selectedGroupId, null, false);
      } catch (e) {
        updateCard(card.id, { status: 'error', body: errorText(e) });
      }
    })();
  };

  const submitComposer = () => {
    const parsed = parseCommand(composerText);
    if (!parsed) return;
    if (parsed.kind === 'invalid') {
      addCard({ kind: '命令', title: composerText.trim().slice(0, 60), body: parsed.reason, status: 'error', requestId: '', retryBody: null, retryPath: '', retryMethod: '' });
      return;
    }
    const requestId = newRequestId('cmc-huddle-msg');
    const isDelegate = parsed.kind === 'delegate';
    const directHuddle = parsed.kind === 'huddle'
      && !(selectedGroup && selectedGroup.memberAgentIds.includes(parsed.toAgentId));
    const retryPath = isDelegate
      ? '/api/cross-harness/tasks'
      : directHuddle
        ? '/api/console-management/huddle/direct-message'
        : selectedGroup ? 'groups/' + encodeURIComponent(selectedGroup.groupId) + '/message' : '';
    const isBroadcast = parsed.kind === 'message' && composerTarget === BROADCAST_TARGET;
    const parentForRetry = !isDelegate && (directHuddle || selectedGroup)
      ? (isBroadcast && selectedGroup
          ? { text: parsed.text, mentions: extractBroadcastMentions(parsed.text, selectedGroup.memberAgentIds), requestId }
          : { toAgentId: parsed.kind === 'huddle' ? parsed.toAgentId : composerTarget, text: parsed.text, requestId })
      : null;
    const cardId = addCard({
      kind: isDelegate ? 'delegate' : 'huddle', title: composerText.trim().slice(0, 80),
      body: '发送中…', status: 'pending', requestId,
      retryBody: parentForRetry, retryPath, retryMethod: 'POST',
    });
    void (async () => {
      try {
        const payload = await sendParsed(parsed, requestId);
        updateCard(cardId, { status: 'ok', body: receiptText(payload), retryBody: null });
        setComposerText('');
        await loadState(true);
        if (!isDelegate && selectedGroupId) void loadEvents(selectedGroupId, null, false);
      } catch (e) {
        updateCard(cardId, { status: 'error', body: errorText(e) });
      }
    })();
  };

  const agentNameById = (id: string): string => {
    const found = snapshot?.agents.find((a) => a.agentId === id);
    return found ? agentLabel(found) : id;
  };

  const workflowGroupsNow = sortGroupsForDisplay((snapshot?.groups || []).filter((g) => g.kind === 'workflow' || g.kind === 'batch'));
  const selectedWorkflowGroup = workflowGroupsNow.find((g) => g.groupId === selectedGroupId) || workflowGroupsNow[0] || null;
  const writeLeasesNow = snapshot ? collectWriteLeases(snapshot) : [];
  const leaseConflictsNow = snapshot ? collectLeaseConflicts(snapshot) : [];
  const queuedNow = snapshot ? collectQueuedAgents(snapshot) : [];
  const durationsNow = (snapshot?.agents || []).filter((a) => a.durationMs !== undefined);
  const selectedPendingItem = pendingVisible.find((p) => p.requestId === selectedPendingId) || pendingVisible[0] || null;

  const taskViews = [['workflow', '工作流'], ['remote', '远程任务'], ['split', '监看'], ['resources', '资源']] as const;
  const section = taskViews.some(([id]) => id === view) ? 'workflow' : view;
  const onViewTabKeyDown = (event: React.KeyboardEvent) => {
    const ids = ['agents', 'changes', 'comm', 'workflow', 'pending'] as const;
    const target = event.target as HTMLElement;
    const index = ids.findIndex((v) => target.id === 'cmc-huddle-view-tab-' + v);
    if (index < 0) return;
    let nextIndex: number;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % ids.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + ids.length) % ids.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = ids.length - 1;
    else return;
    event.preventDefault();
    const next = ids[nextIndex];
    setView(next);
    setDetailOpen(false);
    document.getElementById('cmc-huddle-view-tab-' + next)?.focus();
  };

  React.useEffect(() => {
    setUsageState(null);
    if (!active) return;
    const sid = focusedAgent && isRealSession(focusedAgent) ? focusedAgent.sessionId : '';
    if (!sid) return;
    let cancelled = false;
    void fetchSessionUsage(sid)
      .then((next) => { if (!cancelled) setUsageState(next); })
      .catch(() => { if (!cancelled) setUsageState(null); });
    return () => { cancelled = true; };
  }, [active, focusedAgentId]); // eslint-disable-line react-hooks/exhaustive-deps

  const sortedGroupsNow = sortGroupsForDisplay(snapshot?.groups || []);
  const groupVisibleUnderFilter = (group: WorkGroup): boolean => Boolean(group.members.length)
    && (filterAgentsForAgentsView(group.members.filter((m) => !m.terminalState), statusFilter, agentQuery).length > 0
      || filterAgentsForAgentsView(group.members.filter((m) => Boolean(m.terminalState)), statusFilter, agentQuery).length > 0);
  const activeGroupsNow = sortedGroupsNow.filter((g) => !isEndedGroup(g));
  const endedGroupsNow = sortedGroupsNow.filter((g) => isEndedGroup(g) && groupVisibleUnderFilter(g));
  const historyOpen = statusFilter === 'ended' || endedGroupsNow.some((g) => g.groupId === selectedGroupId);
  const scopedAgentsForAgentsView = filterAgentsForAgentsView(snapshot?.agents || [], statusFilter, agentQuery);
  const boardPartitions = partitionAgentsForBoard(scopedAgentsForAgentsView);
  const activityFeed = buildAgentsActivityFeed(scopedAgentsForAgentsView);
  const soloVisibleForAgentsView = filterAgentsForAgentsView(snapshot?.soloAgents || [], statusFilter, agentQuery);
  const boardEndedOpenEffective = boardEndedOpen || statusFilter === 'ended' || Boolean(focusedAgent?.terminalState);

  const running = snapshot?.counts.running || 0;
  const pendingCount = snapshot?.counts.pendingInteractions || 0;

  return (
    <div className="cmc-huddle-console" data-cmc-huddle-detail-open={detailOpen ? 'true' : 'false'} data-cmc-huddle-agents-display={view === 'agents' ? agentsDisplay : 'list'} style={styles.shell}>
      <header style={styles.topBar}>
        <span style={styles.headTitle}>协作台</span>
        {snapshot && running > 0 ? <span className="cmc-huddle-running-count" style={{ ...styles.rowMeta, flex: 'none', whiteSpace: 'nowrap' }}>{running} 个在跑</span> : null}
        {pendingCount > 0 ? (
          <button type="button" className="cmc-huddle-topbar-pending" style={styles.smallButton} aria-label={`${pendingCount} 项待审批`} onClick={() => { setView('pending'); setDetailOpen(false); }}>{pendingCount} 待审批</button>
        ) : null}
        <span style={{ flex: '1', minWidth: '0' }} />
        <details
          style={{ position: 'relative', flex: 'none' }} open={moreOpen}
          onToggle={(e) => setMoreOpen((e.currentTarget as HTMLDetailsElement).open)}
          onKeyDown={(e) => { if (e.key === 'Escape') setMoreOpen(false); }}
        >
          <summary style={{ ...styles.iconButton, cursor: 'pointer', listStyle: 'none' }} aria-label="更多工具" title="更多工具"><HuddleMoreIcon /></summary>
          <div style={styles.menu} className="cmc-huddle-topbar-more-menu">
            <button type="button" style={styles.smallButton} title="打开模型账户" onClick={() => { setMoreOpen(false); openPluginPanel('models'); }}>账号/模型</button>
            <button type="button" style={styles.smallButton} title="打开用量统计的额度页" onClick={() => { setMoreOpen(false); openPluginPanel('quota'); }}>额度</button>
            <button type="button" style={styles.smallButton} title="打开管理总览" onClick={() => { setMoreOpen(false); openPluginPanel('manage'); }}>总览</button>
          </div>
        </details>
        <button
          type="button" style={styles.iconButton} aria-label="刷新协作台" title="刷新协作台"
          onClick={() => { void loadState(false); if (view === 'remote') void remoteState.loadRemoteTasks(null, false); if (view === 'changes') void gitState.loadGitChanges(null, false); }}
        ><HuddleRefreshIcon /></button>
      </header>
      {stateError ? <p style={{ ...styles.error, padding: '4px 16px 0', margin: 0 }} role="alert">{stateError}</p> : null}
      {actionError ? <p style={{ ...styles.error, padding: '4px 16px 0', margin: 0 }} role="alert">{actionError}</p> : null}
      {actionNotice ? <p style={{ ...styles.note, padding: '4px 16px 0', margin: 0 }} role="status">{actionNotice}</p> : null}
      {renderComposerCards(composerCardList, (id) => { dismissComposerCard(id); setComposerCards(composerCardStore.slice()); })}
      {pendingTarget || missingTarget ? (
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', padding: '4px 16px 0', flexWrap: 'wrap' }}>
          {pendingTarget ? <span style={styles.rowMeta} role="status">正在定位本次运行的协作组…</span> : null}
          {missingTarget ? <span style={styles.rowMeta} role="alert">{missingTarget.runId ? '本次运行的协作组已结束或暂不存在。' : '目标协作组已结束或暂不存在。'}</span> : null}
          {(pendingTarget?.runId || missingTarget?.runId) ? (
            <button type="button" style={styles.smallButton} onClick={() => returnToRunDetail((missingTarget || pendingTarget)!)}>
              返回本次运行详情
            </button>
          ) : null}
          <button type="button" style={styles.smallButton} onClick={() => { cancelDirectedTarget(); setDetailOpen(false); props?.onClearDirected?.(); }}>返回本会话</button>
        </div>
      ) : null}
      <div role="tablist" aria-label="协作台视图" className="cmc-huddle-tabs" onKeyDown={onViewTabKeyDown}>
        {([
          ['agents', '代理'], ['changes', '变更'], ['comm', '通信'], ['workflow', '任务'], ['pending', '待审批'],
        ] as const).map(([v, label]) => (
          <button
            key={v} type="button" role="tab" title={v === 'changes' ? '工作区变更' : label} id={'cmc-huddle-view-tab-' + v}
            aria-selected={section === v ? 'true' : 'false'}
            aria-controls={'cmc-huddle-view-panel-' + (section === v ? view : v)}
            tabIndex={section === v ? 0 : -1}
            onClick={() => { setView(v); setDetailOpen(false); }}
          >
            {label}{v === 'pending' && pendingCount > 0 ? <span style={{ marginLeft: '4px' }}>{pendingCount}</span> : null}
          </button>
        ))}
      </div>
      {section === 'workflow' && (
        <div role="group" aria-label="任务类型" className="cmc-huddle-agents-segments" style={{ margin: '10px 16px 0' }}>
          {taskViews.map(([id, label]) => (
            <button
              type="button" key={id} className="cmc-huddle-agents-segment" aria-pressed={id === view}
              onClick={() => { setView(id); setDetailOpen(id === 'resources'); }}
            >{label}</button>
          ))}
        </div>
      )}
      <div className="cmc-huddle-md">
        <div className="cmc-huddle-md-list" style={styles.listPane} aria-label="列表">
          {view === 'agents' ? renderAgentsListPane({
            snapshot, stateError, unavailable, busyKey,
            statusFilter, setStatusFilter, agentQuery, setAgentQuery,
            agentsDisplay, changeAgentsDisplay,
            createOpen, setCreateOpen, createTitle, setCreateTitle, createMembers, toggleCreateMember, createRoom,
            scopedAgentsForAgentsView, activeGroupsNow, endedGroupsNow, historyOpen, soloVisibleForAgentsView,
            boardPartitions, boardEndedOpenEffective, setBoardEndedOpen, activityFeed,
            selectedGroupId, focusedAgentId,
            onSelectAgent: (agent, group) => {
              setFocusedAgentId(agent.agentId);
              if (isRealSession(agent)) pickSession(agent.sessionId);
              selectGroupManually(group ? group.groupId : '');
              setDetailOpen(true);
            },
            onSelectGroupHeader: (groupId) => { selectGroupManually(groupId); setDetailOpen(false); },
          }) : null}
          {view === 'changes' ? renderWorkspaceChangesList(gitState, () => setDetailOpen(true)) : null}
          {view === 'comm' ? renderCommList({
            open, snapshot, commGroups, setCommGroups, setDetailOpen,
            commId, commName, commPeer, commSessions, commLabel, gitMountedSessionId,
            pickSession, contactGroups, selectedGroupId, selectGroupManually,
          }) : null}
          {view === 'workflow' ? renderWorkflowList({
            snapshot, workflowGroupsNow, selectedWorkflowGroup,
            onSelectGroup: (groupId) => { selectGroupManually(groupId); setDetailOpen(true); },
          }) : null}
          {view === 'resources' ? renderResourcesList({
            snapshot,
            writeLeasesCount: writeLeasesNow.length,
            leaseConflictsCount: leaseConflictsNow.length,
            queuedCount: queuedNow.length,
          }) : null}
          {view === 'split' ? renderSplitList({
            snapshot, panelsCount: panels.length, panelIds,
            onFocusAgent: (agentId) => { setFocusedAgentId(agentId); manualSelectRef.current = true; setDetailOpen(true); },
            togglePanel,
          }) : null}
          {view === 'remote' ? renderRemoteMcpList(remoteState, () => setDetailOpen(true)) : null}
          {view === 'pending' ? renderPendingList({
            snapshot, inspectorScope, setInspectorScope, pendingVisible,
            selectedPendingItem, agentNameById,
            onSelectPending: (requestId) => { setSelectedPendingId(requestId); setDetailOpen(true); },
          }) : null}
        </div>
        <div className="cmc-huddle-md-detail" style={styles.detailPane}>
          <button type="button" className="cmc-huddle-detail-back" style={{ ...styles.smallButton, marginBottom: '8px' }} onClick={() => setDetailOpen(false)}>返回列表</button>
          <div role="tabpanel" id="cmc-huddle-view-panel-agents" aria-labelledby="cmc-huddle-view-tab-agents" hidden={view !== 'agents'}>
            {focusedAgent ? renderAgentDetail({
              agent: focusedAgent, open, view, detailOpen, snapshot, focusedAgent, focusedAgentId,
              selectedGroup, panelIds, usageState, unavailable, busyKey, agentActionBusy, desktopConsole,
              roleDraft, setRoleDraft, saveRole, patchMembers, confirmDissolve, setConfirmDissolve, dissolveGroup,
              changes, changesError, changesBusy, diffBusyPath, expandedPaths, loadChanges, loadChangeDiff,
              runAgentAction, openSession, togglePanel, commLabel,
              onSelectContactPeer: (sessionId, peer) => { pickSession(sessionId, peer); setView('comm'); },
              onClosePanel: () => setOpen(false),
            }) : selectedGroup ? (
              <>
                {renderGroupDetail({
                  group: selectedGroup, unavailable, busyKey, confirmDissolve, setConfirmDissolve, dissolveGroup,
                })}
                <HiveRoomPanel groupId={selectedGroup.groupId} members={selectedGroup.members} events={events} disabled={unavailable} />
              </>
            ) : <p style={styles.note}>选择成员查看详情。</p>}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-changes" aria-labelledby="cmc-huddle-view-tab-changes" hidden={view !== 'changes'}>
            {renderWorkspaceChangesDetail(gitState, () => setDetailOpen(false))}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-comm" aria-labelledby="cmc-huddle-view-tab-comm" hidden={view !== 'comm'}>
            {renderCommDetail({
              open, view, commGroups, commPeer, commId, commName,
              hasContactGroup, selectedGroup, events, eventsCursor, eventsError, eventsBusy,
              loadEvents, focusedAgentId, agentNameById, commandRef,
              composerTarget, setComposerTarget, composerText, setComposerText,
              unavailable, submitComposer, cards, retryCard,
            })}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-workflow" aria-labelledby="cmc-huddle-view-tab-workflow" hidden={view !== 'workflow'}>
            {renderWorkflowDetail(selectedWorkflowGroup)}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-resources" aria-labelledby="cmc-huddle-view-tab-workflow" hidden={view !== 'resources'}>
            {renderResourcesDetail({ writeLeasesNow, leaseConflictsNow, queuedNow, durationsNow })}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-split" aria-labelledby="cmc-huddle-view-tab-workflow" hidden={view !== 'split'}>
            {renderSplitDetail({ view, panels, openSession, togglePanel })}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-remote" aria-labelledby="cmc-huddle-view-tab-workflow" hidden={view !== 'remote'}>
            {renderRemoteMcpDetail(remoteState)}
          </div>
          <div role="tabpanel" id="cmc-huddle-view-panel-pending" aria-labelledby="cmc-huddle-view-tab-pending" hidden={view !== 'pending'}>
            {renderPendingDetail({ selectedPendingItem, inspectorScope, unavailable, busyKey, respond })}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 页脚入口（sidebar.footer.action 首位）：只显示运行点与待审批数，点击只打开原生右侧页签，不渲染弹窗、不抢焦点。 */
export function HuddlePanel() {
  const [running, setRunning] = React.useState(0);
  const [pendingCount, setPendingCount] = React.useState(0);
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const payload = await withTimeout(huddleApi('GET', 'state'), REQUEST_TIMEOUT_MS);
        if (cancelled) return;
        const snap = normalizeSnapshot(payload);
        setRunning(snap.counts.running);
        setPendingCount(snap.counts.pendingInteractions);
      } catch { /* 离线时入口照常，计数留 0 */ }
    })();
    return () => { cancelled = true; };
  }, []);
  // Cmd/Ctrl+K：打开/聚焦同一原生页签（不聚焦任何输入框）。
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        openHuddleRightPanel();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return (
    <button
      type="button" style={styles.trigger} title="协作台"
      aria-label="协作台"
      onClick={() => openHuddleRightPanel()}
    >
      {running > 0 ? <span style={styles.dot} aria-hidden="true" /> : null}
      <span>协作台</span>
      {pendingCount > 0 ? <span style={styles.badge}>{pendingCount}</span> : null}
    </button>
  );
}
