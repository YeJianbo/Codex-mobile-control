// @cmc/huddle 领域与契约类型定义（纯类型，无运行时依赖）。

export interface AgentActivity {
  kind: string;
  label: string;
  status?: string;
  updatedAt: string;
}

export interface AgentInitiator {
  kind: 'session' | 'workflow' | 'remote_mcp' | 'unknown';
  label: string;
  sessionId?: string;
  agentId?: string;
  harness?: string;
}

export interface WriteLeaseSummary {
  leaseId: string;
  scopeKey: string;
  holderTaskId: string;
  holderLabel: string;
  path: string;
  kind: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface LeaseConflictSummary {
  leaseId?: string;
  holderTaskId?: string;
  holderLabel?: string;
  path: string;
  kind?: string;
  expiresAt?: string;
}

export interface ArtifactSummary {
  scopeKey: string;
  artifactId: string;
  revision: number;
  scopeRevision?: number;
  producerTaskId: string;
  summary: string;
  files: string[];
  contracts: string[];
  breaking: boolean;
  updatedAt: string;
}

export type AgentDoingSource = 'reported' | 'plan' | 'commentary' | 'observed';

export type AgentAction = 'steer' | 'pause' | 'resume' | 'retry' | 'cancel';

export interface AgentActionOutcome {
  ok: boolean;
  unsupported: boolean;
  message: string;
}

export interface AgentNode {
  agentId: string;
  sessionId: string;
  harness: string;
  workspace: string;
  projectName: string;
  model: string;
  role: string;
  currentTask: string;
  status: string;
  groupId: string;
  startedAt: string;
  waitingSince: string;
  updatedAt: string;
  name?: string;
  charter?: string;
  doing?: string;
  doingSource?: AgentDoingSource;
  externalMail?: string[];
  effort?: string;
  activity?: AgentActivity;
  recentActivities?: AgentActivity[];
  files?: string[];
  initiator?: AgentInitiator;
  taskId?: string;
  availableActions?: AgentAction[];
  waitingReason?: string;
  dependsOn?: string[];
  dependencyMode?: string;
  queuePosition?: number;
  terminalState?: string;
  resultSummary?: string;
  changedFiles?: string[];
  endedAt?: string;
  durationMs?: number;
  writeLeases?: WriteLeaseSummary[];
  leaseConflict?: LeaseConflictSummary;
}

export interface WorkGroup {
  groupId: string;
  kind: string;
  title: string;
  status: string;
  memberAgentIds: string[];
  members: AgentNode[];
  grantIds: string[];
  steps: { done: number; total: number; running: number; waiting: number; queued: number; failed: number } | null;
  updatedAt: string;
  writeLeases?: WriteLeaseSummary[];
  artifacts?: ArtifactSummary[];
}

export interface PendingInteraction {
  requestId: string;
  kind: string;
  agentId: string;
  groupId: string;
  projectName: string;
  summary: string;
  createdAt: string;
  questions: Array<Record<string, unknown>>;
}

export interface GroupEvent {
  id: string;
  groupId: string;
  kind: string;
  fromAgentId: string;
  toAgentId: string;
  text: string;
  generation: number;
  mentions?: string[];
  blindRoundId?: string | null;
  createdAt: string;
}

export interface RemoteMcpTask {
  taskId: string;
  sessionId: string;
  harness: string;
  model: string;
  effort: string;
  title: string;
  status: string;
  updatedAt: string;
}

export interface WorkspaceChange {
  commit: string;
  createdAt: string;
  files: string[];
  sessionId?: string;
  harness?: string;
  agentName?: string;
  parentId?: string;
  parentName?: string;
  taskId?: string;
  turnId?: string;
  itemId?: string;
  source: 'agent' | 'unknown';
  summary?: string;
}

export interface WorkspaceChangeDiff {
  diff: string;
  truncated: boolean;
}

export interface HuddleSnapshot {
  revision: number;
  groups: WorkGroup[];
  soloAgents: AgentNode[];
  agents: AgentNode[];
  pendingInteractions: PendingInteraction[];
  counts: { running: number; pendingInteractions: number };
}

export type AgentStatusFilter = 'all' | 'running' | 'waiting' | 'ended';
export type AgentsDisplayMode = 'list' | 'board' | 'activity';
export type AgentsBoardBucket = 'running' | 'waiting' | 'ended';

export interface AgentsActivityFeedItem {
  agent: AgentNode;
  text: string;
  at: string;
  atMs: number;
  receipt: boolean;
  entry?: AgentActivity;
}

export interface RightScope {
  currentAgent: AgentNode | null;
  group: WorkGroup | null;
  members: AgentNode[];
  scope: 'group' | 'project' | 'none';
  directed?: boolean;
}

export interface SessionUsage {
  total?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  context?: number;
  contextWindow?: number;
}

export interface ConcurrencyPolicyView {
  globalMax: number;
  perParentMax: number;
  defaultPerHarness: number;
}

export interface ConcurrencyView {
  policy: ConcurrencyPolicyView;
  activeCount: number | null;
  queuedCount: number | null;
}

export interface RightSeenCursor {
  id: string;
  createdAt: string;
}

export interface SidebarRightLikeForHuddle {
  openTab?: (kind: string, options?: Record<string, unknown>) => void;
  mounted?: { getSnapshot?: () => string | undefined };
}

export interface RightTabInfoLike {
  tab?: { visible?: boolean };
}

export type ParsedCommand =
  | { kind: 'huddle'; toAgentId: string; text: string }
  | { kind: 'delegate'; model: string; text: string }
  | { kind: 'message'; text: string }
  | { kind: 'invalid'; reason: string }
  | null;

export interface ComposerCard {
  id: string;
  sessionId: string;
  kind: string;
  title: string;
  body: string;
  status: 'pending' | 'ok' | 'error';
}

export interface HuddleOpenTarget {
  groupId: string;
  runId: string;
  workflowId: string;
}

export interface LiveStep {
  id: string;
  kind: 'progress' | 'plan' | 'tool' | 'file';
  text: string;
  state: 'running' | 'done' | 'info' | 'failed' | 'cancelled';
  at: string;
  seq?: number;
}

export interface FileChange {
  path: string;
  eventId: string;
  groupId: string;
  diff: string;
}

export interface HandoffTargetOption {
  model: string;
  harness: string;
  label: string;
  effort?: string;
  activeLabel: string;
}

export interface SourceThreadOption {
  id: string;
  title: string;
  harness: string;
  projectPath: string;
  projectName: string;
  status: string;
  updatedAt: string;
}

export interface HandoffPreviewData {
  context: string;
  selectedItemIds: string[];
  omittedItemIds: string[];
  omittedCount: number;
  itemCount: number;
  budgetBytes: number;
  coveredFrom: string;
  coveredTo: string;
  previewHash: string;
  sourceThreadId: string;
  sourceHarness: string;
  targetModel: string;
}

export interface HandoffReceipt {
  requestId: string;
  state: string;
  sourceThreadId: string;
  sourceHarness: string;
  targetModel: string;
  taskId: string;
  childId: string;
  selectedCount: number;
  omittedCount: number;
  coveredFrom: string;
  coveredTo: string;
  budgetBytes: number;
  error: string;
}

export interface CommandCard {
  id: string;
  kind: string;
  title: string;
  body: string;
  status: 'pending' | 'ok' | 'error';
  requestId: string;
  retryBody: Record<string, unknown> | null;
  retryPath: string;
  retryMethod: string;
}

export type Contact = {
  peerId: string;
  name: string;
  preview: string;
  createdAt: string;
  count: number;
};

export type DirectMessage = {
  id: string;
  direction: 'incoming' | 'outgoing';
  text: string;
  createdAt: string;
  kind?: string;
  state?: string;
  deliveryState?: string;
  processedAt?: string;
  repliedAt?: string;
  readAt?: string;
  injectedAt?: string;
};

export type HuddleViewId = 'agents' | 'changes' | 'workflow' | 'comm' | 'resources' | 'split' | 'remote' | 'pending';

export interface HuddleConsoleProps {
  active?: boolean;
  directedTarget?: HuddleOpenTarget | null;
  mountedSessionId?: string;
  onClearDirected?: () => void;
}

export interface InputTriggerSourceLike {
  trigger: string;
  name: string;
  candidates: (session: unknown, req: unknown) => Promise<unknown[]>;
  onPick: (pick: unknown) => void;
  matchSpace: (session: unknown, token: string) => unknown;
  matchClaim: (session: unknown, token: string, signal: unknown) => Promise<unknown>;
  matchEnter: (session: { sessionId?: unknown }, line: string, signal: { aborted?: boolean }, envelope: { attachments?: number }) => Promise<unknown>;
  warm: (session: unknown) => void;
}
