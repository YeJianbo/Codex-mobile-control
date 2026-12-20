// @cmc/huddle — 协作台 DSH 插件入口（插槽注册、热键/事件中继与测试导出聚合）。
// 唯一界面是 DSH 原生右侧页签（kind cmcHuddle，sidebarRightTabs）：页脚入口、
// 全局统筹、命令回执主动打开与定向打开（cmc-huddle:open）都只打开/聚焦这同一页签，
// 无弹窗、无遮罩、无强制焦点。
// 按业务边界拆分为：
// - 列表与状态：types.ts / shared.ts / styles.ts / agent-view-model.ts / snapshot.ts / host-nav.ts / usage-concurrency.ts / agents-view.tsx / task-views.tsx
// - 对话与实时进展：live-progress.ts / live-progress-view.tsx / commands.ts / conversation-view.tsx
// - 远程 MCP / 接续 / 变更：remote-mcp.ts / remote-mcp-view.tsx / handoff.ts / handoff-view.tsx / workspace-changes.ts / workspace-changes-view.tsx
import type { InputTriggerSourceLike, SidebarRightLikeForHuddle } from './types';
import {
  currentHarnessId,
  displayModelName,
  errorText,
  EVENTS_PAGE,
  huddleApi,
  kindLabel,
  eventKindLabel,
  MAX_PANELS,
  statusLabel,
  terminalStateLabel,
  timeTextSec,
  agentActionLabel,
  waitingReasonLabel,
  waitForHarness,
  waitForWindowEvent,
} from './shared';
import { RIGHT_PANEL_CSS, styles } from './styles';
import {
  activeMembers,
  activityEntryText,
  activityText,
  agentActivityTimeText,
  agentChangedFiles,
  agentCharterText,
  agentCurrentActionLine,
  agentCurrentActionText,
  agentDisplayName,
  agentDoingSourceLabel,
  agentDoingText,
  agentFilesLine,
  agentLabel,
  agentListActionText,
  agentMetaLine,
  agentRecentActivities,
  AGENTS_ACTIVITY_FEED_LIMIT,
  AGENTS_DISPLAY_STORAGE_KEY,
  agentsBoardBucket,
  agentsDisplayModeFromStorage,
  agentServerDoingText,
  agentStatusDotColor,
  agentStatusText,
  agentTaskInfoText,
  agentTaskTitle,
  agentTimeText,
  agentMatchesAgentsSearch,
  agentMatchesStatusFilter,
  artifactSummaryText,
  blockingText,
  buildAgentsActivityFeed,
  cleanAgentName,
  cleanTaskText,
  currentActivityEntry,
  dependencyText,
  extractTaskTitle,
  filesSummary,
  filterAgentsByStatus,
  filterAgentsForAgentsView,
  formatDurationMs,
  initiatorText,
  isBadAgentName,
  isGenericActivityLabel,
  isRealSession,
  isTerminalAgent,
  isEndedGroup,
  loadAgentsDisplayMode,
  meaningfulActivityText,
  parentSessionIdOf,
  partitionAgentsForBoard,
  progressActivityEntry,
  queueText,
  saveAgentsDisplayMode,
  sortGroupsForDisplay,
  sortRightAgents,
  stepsQuotaText,
  terminalMembers,
  toolActivityEntry,
  waitingText,
} from './agent-view-model';
import {
  currentMountedSessionId,
  getRightDirectedTarget,
  HUDDLE_OPEN_EVENT,
  HUDDLE_OPEN_FULL_EVENT,
  HUDDLE_OPEN_RIGHT_EVENT,
  HUDDLE_TAB_ID,
  HUDDLE_TAB_KIND,
  HUDDLE_TAB_TITLE,
  huddleTabDefinition,
  normalizeHuddleOpenDetail,
  openHuddleFullPanel,
  openHuddlePanel,
  openHuddleRightPanel,
  openHuddleRightTab,
  PENDING_GROUP_WAIT_MS,
  resolvePendingGroup,
  setRightDirectedTarget,
  setRightPanelMountedGetter,
  workflowRunGroupId,
} from './host-nav';
import {
  CONCURRENCY_DEFAULTS,
  fetchConcurrencyPolicy,
  fetchSessionUsage,
  formatTokenCount,
  normalizeConcurrency,
  normalizeSessionUsage,
  parseConcurrencyForm,
  saveConcurrencyPolicy,
  usageLine,
} from './usage-concurrency';
import {
  availableAgentActions,
  buildAgentActionBody,
  collectLeaseConflicts,
  collectQueuedAgents,
  collectWriteLeases,
  filterPending,
  mergeEvents,
  normalizeActivity,
  normalizeAgent,
  normalizeArtifacts,
  normalizeEventsPage,
  normalizeFiles,
  normalizeGroup,
  normalizeInitiator,
  normalizeLeaseConflict,
  normalizePending,
  normalizeRecentActivities,
  normalizeSnapshot,
  normalizeStringList,
  normalizeWriteLeases,
  panelAgents,
  performAgentAction,
  resolveFocusedAgentId,
  resolveRightScope,
  subscribeHuddleStream,
} from './snapshot';
import {
  cleanLiveProgressText,
  liveFileTargets,
  liveStepsFromEvent,
  mergeLiveSteps,
  normalizeChanges,
  tailEntries,
  tailEntryForEvent,
  tailLines,
} from './live-progress';
import { DetailLiveProgress, PanelTail } from './live-progress-view';
import {
  composerCardStore,
  countUnreadRightEvents,
  dismissComposerCard,
  executeSlashCommand,
  huddleSlashSource,
  latestEventCursor,
  parseCommand,
  parseComposerCommand,
  pushComposerCard,
  readRightSeenCursor,
  receiptText,
  wrapAnswers,
  writeRightSeenCursor,
} from './commands';
import {
  normalizeRemoteMcpTasks,
  openRemoteMcpSession,
  REMOTE_MCP_PAGE,
  requestRemoteMcpOpenGrant,
} from './remote-mcp';
import {
  attemptHandoffQuery,
  attemptHandoffSubmit,
  buildHandoffBody,
  canQueryHandoff,
  classifyHandoffSubmitError,
  fetchHandoffPreview,
  fetchHandoffReceipt,
  filterHandoffTargets,
  handoffStateLabel,
  isStaleHandoffPreview,
  normalizeModelCatalog,
  normalizeSourceThreads,
  openHandoffChildSession,
  parseHandoffPreview,
  parseHandoffReceipt,
  sourceOptionFromAgent,
  submitHandoffContinue,
} from './handoff';
import {
  buildWorkspaceChangeDiffPath,
  buildWorkspaceChangesPath,
  GIT_DIFF_PLAIN_LINE_LIMIT,
  gitDiffLineKind,
  normalizeWorkspaceChange,
  normalizeWorkspaceChangeDiff,
  normalizeWorkspaceChangesPage,
  shortCommit,
  WORKSPACE_CHANGES_PAGE,
  workspaceChangeAgentText,
  workspaceChangeInitiatorText,
} from './workspace-changes';
import { GitDiffView } from './workspace-changes-view';
import {
  AgentActionControls,
  ApprovalCard,
  ConcurrencySettings,
  HuddleMoreIcon,
} from './components';
import {
  HuddleConsole,
  HuddlePanel,
  HuddleRightPanelBody,
  HuddleRightTabTitle,
} from './console';

export type {
  AgentActivity,
  AgentInitiator,
  WriteLeaseSummary,
  LeaseConflictSummary,
  ArtifactSummary,
  AgentDoingSource,
  AgentNode,
  WorkGroup,
  PendingInteraction,
  GroupEvent,
  RemoteMcpTask,
  WorkspaceChange,
  WorkspaceChangeDiff,
  HuddleSnapshot,
  AgentStatusFilter,
  AgentsDisplayMode,
  AgentsBoardBucket,
  AgentsActivityFeedItem,
  AgentAction,
  AgentActionOutcome,
  SessionUsage,
  ConcurrencyPolicyView,
  ConcurrencyView,
  RightSeenCursor,
  ParsedCommand,
  ComposerCard,
  HuddleOpenTarget,
  LiveStep,
  FileChange,
  HandoffTargetOption,
  SourceThreadOption,
  HandoffPreviewData,
  HandoffReceipt,
} from './types';

function apply(ctx: {
  slots: { inject: (name: string, factory: () => unknown) => void; register: (options: Record<string, unknown>, component: unknown) => unknown };
  inputTriggers?: { registerSource: (src: InputTriggerSourceLike) => unknown };
  sidebarRight?: SidebarRightLikeForHuddle;
  sidebarRightTabs?: { register: (definition: ReturnType<typeof huddleTabDefinition>) => unknown };
  get?: (name: string) => unknown;
  effect?: (fn: () => unknown, label?: string) => unknown;
}) {
  try {
    ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action',
      id: 'cmc-huddle',
      // 页脚横排首位：order 靠后会被侧栏宽度裁掉（总览 20 / 额度 30 / 活动 40 …）。
      order: 10,
      inject: () => ({}),
    }, HuddlePanel));
  } catch (error) {
    console.error('[cmc-huddle] 注册失败：', error);
  }
  // 无悬浮回执通道：所有界面（含命令回执）只在原生右侧页签内，折叠时经页脚原生入口打开。
  // 原生右侧协作面板：向宿主右栏注册页签类型（kind cmcHuddle 单例），正文/标题
  // 走 sidebar.right.pane.tab 键控插槽，打开/聚焦/关闭全是宿主 Dock 原生行为。
  try {
    if (typeof ctx.sidebarRightTabs?.register === 'function') {
      const registerTabType = () => ctx.sidebarRightTabs!.register(huddleTabDefinition());
      if (typeof ctx.effect === 'function') ctx.effect(registerTabType, 'huddle: right tab type');
      else registerTabType();
    }
  } catch (error) {
    console.error('[cmc-huddle] 右侧页签类型注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: HUDDLE_TAB_ID,
    }, HuddleRightPanelBody));
  } catch (error) {
    console.error('[cmc-huddle] 右侧面板正文注册失败：', error);
  }
  try {
    ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: HUDDLE_TAB_ID,
    }, HuddleRightTabTitle));
  } catch (error) {
    console.error('[cmc-huddle] 右侧面板标题注册失败：', error);
  }
  try {
    setRightPanelMountedGetter(
      typeof ctx.sidebarRight?.mounted?.getSnapshot === 'function'
        ? () => ctx.sidebarRight!.mounted!.getSnapshot!()
        : undefined,
    );
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOpenRight = () => { openHuddleRightTab(ctx); };
      // 注册阶段统一入口：页签尚未挂载时，Dot/全局统筹派发的 cmc-huddle:open 也能被接住——
      // 先把定向目标（groupId/runId）缓存进模块状态，再派发 open-right 打开原生页签；
      // 外壳冷挂载首帧读取缓存，已挂载时由 open-right 同步消费。open/open-full 只在这里监听一次。
      const onOpenRelay = (event: Event) => {
        const raw = (event as CustomEvent).detail;
        const target = normalizeHuddleOpenDetail(raw);
        if (target) setRightDirectedTarget(target);
        openHuddleRightPanel();
      };
      const relay = () => {
        window.addEventListener(HUDDLE_OPEN_EVENT, onOpenRelay);
        window.addEventListener(HUDDLE_OPEN_FULL_EVENT, onOpenRelay);
        window.addEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
        return () => {
          window.removeEventListener(HUDDLE_OPEN_EVENT, onOpenRelay);
          window.removeEventListener(HUDDLE_OPEN_FULL_EVENT, onOpenRelay);
          window.removeEventListener(HUDDLE_OPEN_RIGHT_EVENT, onOpenRight);
        };
      };
      if (typeof ctx.effect === 'function') ctx.effect(relay, 'huddle: open relay');
      else relay();
    }
  } catch (error) {
    console.error('[cmc-huddle] 右侧面板入口注册失败：', error);
  }
  try {
    const triggers = ctx.inputTriggers
      ?? (typeof ctx.get === 'function' ? ctx.get('inputTriggers') as typeof ctx.inputTriggers : undefined);
    if (triggers && typeof triggers.registerSource === 'function') {
      const source = huddleSlashSource();
      if (typeof ctx.effect === 'function') ctx.effect(() => triggers.registerSource(source), 'huddle: slash source');
      else triggers.registerSource(source);
    }
  } catch (error) {
    console.error('[cmc-huddle] composer 命令源注册失败：', error);
  }
}

const inject = ['slots', 'inputTriggers', 'sidebarRight', 'sidebarRightTabs'];
const __cmcHuddle = {
  huddleApi, normalizeSnapshot, normalizeAgent, normalizeGroup, normalizePending,
  normalizeEventsPage, mergeEvents, filterPending, panelAgents, parseCommand,
  isRealSession, agentLabel, statusLabel, errorText, HuddlePanel, HuddleConsole, ApprovalCard,
  wrapAnswers, receiptText, parseComposerCommand, executeSlashCommand,
  normalizeModelCatalog, buildHandoffBody, parseHandoffReceipt,
  handoffStateLabel, submitHandoffContinue, fetchHandoffReceipt, styles, RIGHT_PANEL_CSS,
  normalizeSourceThreads, sourceOptionFromAgent, filterHandoffTargets,
  parseHandoffPreview, fetchHandoffPreview, openHandoffChildSession,
  classifyHandoffSubmitError, canQueryHandoff, isStaleHandoffPreview,
  attemptHandoffSubmit, attemptHandoffQuery,
  subscribeHuddleStream, tailLines, tailEntries, tailEntryForEvent, normalizeChanges, huddleSlashSource,
  composerCardStore, pushComposerCard, dismissComposerCard, HUDDLE_OPEN_EVENT, openHuddlePanel,
  normalizeHuddleOpenDetail, resolvePendingGroup, workflowRunGroupId, PENDING_GROUP_WAIT_MS,
  normalizeActivity, normalizeInitiator, normalizeFiles, agentMetaLine, activityText, initiatorText, filesSummary, resolveFocusedAgentId,
  cleanTaskText, extractTaskTitle, agentTaskTitle, agentDoingText, agentTaskInfoText, agentCharterText, agentServerDoingText, agentDoingSourceLabel,
  normalizeRecentActivities, agentRecentActivities, currentActivityEntry, agentCurrentActionText,
  agentCurrentActionLine, meaningfulActivityText, isGenericActivityLabel, activityEntryText, agentStatusDotColor,
  progressActivityEntry, toolActivityEntry, agentListActionText, agentActivityTimeText,
  cleanAgentName, agentDisplayName, isBadAgentName, parentSessionIdOf,
  agentMatchesStatusFilter, filterAgentsByStatus, agentFilesLine,
  agentsDisplayModeFromStorage, loadAgentsDisplayMode, saveAgentsDisplayMode, AGENTS_DISPLAY_STORAGE_KEY,
  agentMatchesAgentsSearch, filterAgentsForAgentsView, agentsBoardBucket, partitionAgentsForBoard,
  buildAgentsActivityFeed, AGENTS_ACTIVITY_FEED_LIMIT, HuddleMoreIcon,
  normalizeStringList, normalizeWriteLeases, normalizeLeaseConflict, normalizeArtifacts,
  isTerminalAgent, activeMembers, terminalMembers, isEndedGroup, agentStatusText, queueText, formatDurationMs,
  agentChangedFiles, blockingText, dependencyText, stepsQuotaText, artifactSummaryText, sortGroupsForDisplay,
  collectWriteLeases, collectLeaseConflicts, collectQueuedAgents,
  availableAgentActions, buildAgentActionBody, performAgentAction, agentActionLabel, waitingReasonLabel, terminalStateLabel,
  kindLabel, eventKindLabel, AgentActionControls,
  setRightDirectedTarget, getRightDirectedTarget,
  PanelTail, DetailLiveProgress, liveStepsFromEvent, mergeLiveSteps, cleanLiveProgressText, liveFileTargets, timeTextSec,
  normalizeRemoteMcpTasks, displayModelName, currentHarnessId, waitForWindowEvent, waitForHarness,
  normalizeWorkspaceChange, normalizeWorkspaceChangesPage, buildWorkspaceChangesPath, buildWorkspaceChangeDiffPath,
  normalizeWorkspaceChangeDiff, shortCommit, workspaceChangeAgentText, workspaceChangeInitiatorText, WORKSPACE_CHANGES_PAGE,
  GitDiffView, gitDiffLineKind, GIT_DIFF_PLAIN_LINE_LIMIT,
  requestRemoteMcpOpenGrant, openRemoteMcpSession,
  HUDDLE_TAB_ID, HUDDLE_TAB_KIND, HUDDLE_TAB_TITLE, HUDDLE_OPEN_RIGHT_EVENT,
  huddleTabDefinition, openHuddleRightTab, openHuddleRightPanel, openHuddleFullPanel,
  HUDDLE_OPEN_FULL_EVENT, currentMountedSessionId,
  HuddleRightPanelBody, HuddleRightTabTitle,
  resolveRightScope, sortRightAgents, waitingText, agentTimeText,
  normalizeSessionUsage, fetchSessionUsage, formatTokenCount, usageLine,
  ConcurrencySettings, normalizeConcurrency, parseConcurrencyForm, fetchConcurrencyPolicy, saveConcurrencyPolicy, CONCURRENCY_DEFAULTS,
  readRightSeenCursor, writeRightSeenCursor, latestEventCursor, countUnreadRightEvents,
  MAX_PANELS, EVENTS_PAGE, REMOTE_MCP_PAGE,
};

export { apply, inject, __cmcHuddle, HuddlePanel };
