import {gatewayPolicy} from './gatewayPolicy.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runSqliteWriteSync } from './sqliteWriteRetry.js';
import { batchScopeKey, projectScopeKey } from './collaborationArtifacts.js';
import { HuddleMailWriter, HuddleSubagents } from './huddleSubagents.js';
import { rustRead } from './rustRead.js';
import { intersectSubagentPolicies, seatTierCapabilities, seatTierToPolicy, validateSeatTierForHarness, type HiveSeatTier, type SubagentPolicy } from './subagentPolicy.js';
import type { Agent } from './agentProtocol.js';

// Huddle / collaboration-bus service (Gateway block A).
//
// This service owns only the shared projection and the persisted Huddle
// rooms: it projects live WorkflowStudio runs, gateway-hosted solo agents
// and pending host interactions into the DTOs in
// docs/huddle-agent-collaboration.md, and persists manual Huddle groups,
// their membership, the peer grants created *for those groups*, bounded
// role declarations and the group timeline in SQLite (the existing
// cross-harness.sqlite, alongside peer_messages / peer_grants).
//
// It deliberately does not invent its own messaging ACL. Every real
// delivery goes through the injected port, which in production is wired to
// CrossHarnessTasks.peerSend (agent senders) or the trusted session submit
// path (the human operator). Group membership here only decides which
// agents a caller may address inside a group; the peer layer still
// re-checks parentage / project / grant / workflow scope, budgets and
// idempotency. A grant that existed before a Huddle group is never recorded
// as group-owned, so dissolving a group cannot revoke it.
//
// Sources are refreshed through the injected ports with a short TTL cache
// and explicit invalidation from the gateway event hub; a snapshot never
// scans session history. Workflow runs come from one bounded aggregate
// query in the local console (WorkflowStudio.huddleRuns).

export type AgentStatus = 'idle' | 'running' | 'waiting_approval' | 'waiting_lease' | 'error';

/** Why an active node is not progressing; finer than `status`. */
export type WaitingReason = 'waiting_lease' | 'waiting_dependency' | 'waiting_approval' | 'queued';

/** Exact terminal state of a retained finished node (see AgentNode.terminalState). */
export type TerminalState = 'completed' | 'failed' | 'interrupted' | 'skipped';

export type AgentActionKind = 'steer' | 'pause' | 'resume' | 'retry' | 'cancel';

/** Human intervention routed to the host through AgentBusPort.agentAction. */
export interface AgentActionInput {
  agentId: string;
  action: AgentActionKind;
  /** Required for `steer`; bounded by the bus before forwarding. */
  text?: string;
  sessionId?: string;
  childId?: string;
  participantId?: string;
  taskId?: string;
  groupId?: string | null;
  operator?: string;
}

/** Resolved node context the host capability probe answers from. */
export interface AgentActionCapabilityInput {
  agentId: string;
  sessionId?: string;
  childId?: string;
  participantId?: string;
  taskId?: string;
  groupId?: string | null;
  harness: string;
  status: AgentStatus;
  terminalState?: TerminalState;
  waitingReason?: WaitingReason;
}

const AGENT_ACTION_KINDS: AgentActionKind[] = ['steer', 'pause', 'resume', 'retry', 'cancel'];

/** Keep only real action kinds, de-duplicated, in canonical order. */
function sanitizeAgentActions(values: unknown): AgentActionKind[] {
  if (!Array.isArray(values)) return [];
  return AGENT_ACTION_KINDS.filter((kind) => values.includes(kind));
}

/** Bounded write-lease row projected into the snapshot (path is workspace-relative). */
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

/** The lease a `waiting_lease` node is blocked on, when resolvable. */
export interface LeaseConflictSummary {
  leaseId?: string;
  holderTaskId?: string;
  holderLabel?: string;
  path: string;
  kind?: string;
  expiresAt?: string;
}

/** Latest-revision summary of one shared collaboration artifact. */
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

/**
 * Live "what is it doing right now" projection, fed only by bounded hot
 * gateway events (tool.started/completed, turn lifecycle, file.changed,
 * approval, error) — never by scanning history and never from raw tool
 * arguments/output/thinking/diff. `status` is the tool/turn outcome
 * ('running' while a tool runs, then 'ok'|'error'|'cancelled'|'completed'),
 * so a finished tool is never still shown as running. This is separate
 * from `currentTask`/`name`, which carry the dispatched intent (title).
 */
export interface AgentActivity {
  kind: string;
  label: string;
  status?: string;
  updatedAt: string;
  progressSource?: 'plan' | 'commentary' | 'reported';
}

export type AgentInitiatorKind = 'session' | 'workflow' | 'remote_mcp' | 'unknown';

/**
 * Who verifiably started this agent, stamped by the host only:
 * a CrossHarnessTasks parentId or a native Codex subagent parent thread
 * ('session', label = the parent's current title when resolvable),
 * a real workflow run ('workflow', label = run title), a verifiable
 * remote-MCP binding ('remote_mcp', label only — no ids), or an ordinary
 * independent chat ('unknown', label '独立会话') which must never pose
 * as dispatched. On agent-facing discovery, an initiator outside the
 * caller's group keeps only kind + a generic label: no session/agent id,
 * no harness, no other group's text.
 */
export interface AgentInitiator {
  kind: AgentInitiatorKind;
  label: string;
  sessionId?: string;
  agentId?: string;
  harness?: string;
}

/** Provenance of an agent's current-round work line (`doing`). */
export type AgentDoingSource = 'reported' | 'plan' | 'commentary' | 'observed';

export interface AgentNode {
  agentId: string;
  sessionId?: string;
  harness: string;
  workspace: string;
  projectName: string;
  model: string;
  role: string | null;
  currentTask: string | null;
  status: AgentStatus;
  groupId: string | null;
  startedAt: string | null;
  waitingSince: string | null;
  updatedAt: string;
  /** Display/task name (dispatched name or thread title); intent, not live activity. */
  name?: string;
  /** Explicit self-declared duty charter (huddle me), persisted across rounds. */
  charter?: string;
  /** Current-round work line only (never history): cleared on turn start/completion. */
  doing?: string;
  /** Where `doing` came from; absent whenever `doing` is absent. */
  doingSource?: AgentDoingSource;
  /** Reasoning effort as reported by the host source (task/meta/subagent/hot level). */
  effort?: string;
  /** Current/last actual tool or turn activity from hot events; absent before any event. */
  activity?: AgentActivity;
  /**
   * Same-turn hot timeline for the local Huddle snapshot only: newest
   * first, at most 5 entries, tool start/end collapsed to one entry with
   * its terminal status retained. Cleared on the next turn and never
   * carried by peer/discovery projections. Labels come from structured
   * tool kinds only (and a safe file basename for file changes) — never
   * raw arguments, commands, output or thinking. While the turn runs,
   * one extra newest entry (kind 'progress') may carry the latest public
   * commentary/plan step pulled from the in-memory recent-events index.
   */
  recentActivities?: AgentActivity[];
  /** Admin snapshot only. Never projected into another agent's discovery. */
  externalMail?: string[];
  /**
   * Files actually changed this turn (file.changed), bounded to 12,
   * project-relative only: absolute paths are relativized against the
   * agent workspace and anything outside it (or escaping via `..`) is
   * dropped. Never absolute paths, diffs or file contents.
   */
  files?: string[];
  /** Verifiable initiator provenance (see AgentInitiator). */
  initiator?: AgentInitiator;
  /** Cross-harness task id for batch members (peer addressing identity). */
  taskId?: string;
  /** Why an active node waits (lease / dependency / approval / queue). */
  waitingReason?: WaitingReason;
  /** Prerequisite member ids (task or agent ids) this node waits on. */
  dependsOn?: string[];
  /** Dependency gate semantics as reported by the source ('all' | 'any' | …). */
  dependencyMode?: string;
  /** 0-based position in the dispatch queue when the source reports one. */
  queuePosition?: number;
  /**
   * Retained terminal nodes (workflow/batch groups only): exact terminal
   * state. `status` stays inside AgentStatus for wire compatibility
   * (completed/skipped read 'idle', failed/interrupted read 'error'), so
   * presence of this field — not status — marks a node as finished and
   * NOT active/addressable: terminal members never enter `memberAgentIds`,
   * `soloAgents`, discovery, the registry, counts, or message addressing.
   */
  terminalState?: TerminalState;
  /** Bounded one-line outcome of a terminal node (result or error summary). */
  resultSummary?: string;
  /** Project-relative files a terminal node changed (mirrors `files`). */
  changedFiles?: string[];
  endedAt?: string | null;
  durationMs?: number;
  /** Active write leases held by this node (holder-matched, bounded). */
  writeLeases?: WriteLeaseSummary[];
  /** Resolvable lease conflict for a `waiting_lease` node. */
  leaseConflict?: LeaseConflictSummary;
  /**
   * Real host-supported interventions for this exact node, recomputed on
   * every snapshot (empty = none). The frontend renders a button only for
   * listed actions; the action endpoint re-derives this same list from the
   * same source at operation time instead of trusting the client's claim.
   */
  availableActions: AgentActionKind[];
}

export interface WorkGroupSteps {
  done: number;
  total: number;
  running: number;
  waiting: number;
  failed: number;
  /** Active members whose waitingReason is 'queued' (not yet dispatched). */
  queued: number;
}

export interface WorkGroup {
  groupId: string;
  kind: string;
  title: string;
  status: string;
  /** Active/addressable member ids only. Retained terminal nodes (below) are excluded. */
  memberAgentIds: string[];
  /**
   * Active members plus, for workflow/batch groups, the most recent
   * terminal nodes (AgentNode.terminalState set, capped per group).
   * Consumers that need only live agents must filter terminalState out;
   * `memberAgentIds` remains the addressable set.
   */
  members: AgentNode[];
  grantIds: string[];
  steps?: WorkGroupSteps;
  /** Active write leases in this group's collaboration scope(s), bounded. */
  writeLeases?: WriteLeaseSummary[];
  /** Latest shared-artifact summaries for this group's scope(s), bounded. */
  artifacts?: ArtifactSummary[];
  updatedAt: string;
}

export interface GroupEvent {
  id: string;
  groupId: string;
  kind: 'peer_message' | 'handoff' | 'status';
  fromAgentId: string | null;
  toAgentId: string | null;
  text: string;
  generation: number;
  mentions?: string[];
  blindRoundId?: string | null;
  createdAt: string;
}

export type RoomTaskStatus = 'open' | 'claimed' | 'done' | 'reviewing' | 'closed';

export interface HiveRoomTask {
  taskId: string;
  groupId: string;
  title: string;
  status: RoomTaskStatus;
  assigneeAgentId: string | null;
  files: string[];
  revision: number;
  reviewRound: number;
  createdAt: string;
  updatedAt: string;
}

export interface HiveBlindAnswer {
  id: string;
  fromAgentId: string | null;
  text: string;
  createdAt: string;
}

export interface HiveBlindRound {
  roundId: string;
  groupId: string;
  promptEventId: string;
  participantIds: string[];
  submittedIds: string[];
  answers?: HiveBlindAnswer[];
  status: 'open' | 'revealed';
  createdAt: string;
  revealedAt: string | null;
}

export interface HiveSeatPolicy {
  groupId: string;
  agentId: string;
  tier: HiveSeatTier;
  updatedAt: string;
}

export type HiveRoomMode = 'free' | 'split_work' | 'blind';

export interface HiveRoomProposal {
  proposalId: string;
  callerAgentId: string;
  title: string;
  mode: HiveRoomMode;
  memberAgentIds: string[];
  seatPolicies: Record<string, HiveSeatTier>;
  status: 'pending' | 'approved' | 'rejected';
  createdGroupId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HiveApprovalRule {
  id: string;
  scope: 'turn' | 'group';
  groupId: string | null;
  turnId: string | null;
  agentId: string | null;
  approvalType: string;
  pattern: string | null;
  decision: 'accept' | 'decline';
  createdAt: string;
  expiresAt: string | null;
}

export interface PendingInteraction {
  requestId: string;
  kind: 'approval' | 'question';
  agentId: string;
  groupId: string | null;
  turnId?: string | null;
  projectName: string;
  summary: string;
  createdAt: string;
  // Original question/option payload for question interactions only. Host
  // routing (rpc ids, methods, thread ownership) stays server-side.
  questions?: unknown;
}

export interface HuddleSnapshot {
  revision: number;
  groups: WorkGroup[];
  soloAgents: AgentNode[];
  pendingInteractions: PendingInteraction[];
  counts: { running: number; pendingInteractions: number };
}

// ---- Stage-3 agent bus: discovery registry, standardized events, bounded handoffs ----

/** Machine-wide agent card maintained by the discovery registry. */
export interface AgentCard {
  agentId: string;
  harness: string;
  workspace: string;
  role: string | null;
  capabilities: string[];
  status: AgentStatus;
  scope: string;
  updatedAt: string;
  sessionId?: string;
  participantId?: string;
  childId?: string;
  parentId?: string;
  model?: string;
  kind?: string;
  name?: string;
  charter?: string;
  doing?: string;
  doingSource?: AgentDoingSource;
  effort?: string;
  initiator?: AgentInitiator;
  heartbeatAt: string;
  expiresAt: string;
}

export interface RegisterAgentInput extends Partial<Pick<AgentCard,
  'role' | 'capabilities' | 'scope' | 'sessionId' | 'participantId' | 'childId' | 'parentId' |
  'model' | 'kind' | 'name' | 'charter' | 'doing' | 'doingSource' | 'effort' | 'initiator'>> {
  agentId: string;
  harness: string;
  workspace: string;
  status?: string;
}

export interface AgentCardFilter {
  harness?: string;
  status?: string;
  workspacePrefix?: string;
  scope?: string;
  limit?: number;
}

export type BusEventType =
  | 'turn.completed'
  | 'approval.requested'
  | 'error'
  | 'artifact.ready'
  | 'agent.registered'
  | 'agent.status'
  | 'agent.expired'
  | 'peer.message'
  | 'handoff.written';

export interface BusEvent {
  id: string;
  type: BusEventType;
  agentId?: string;
  threadId?: string;
  workspace?: string;
  summary?: string;
  data?: unknown;
  generation?: number;
  createdAt: string;
}

export interface BusEventFilter {
  types?: readonly string[];
  agentId?: string;
  workspacePrefix?: string;
}

export interface PutHandoffInput {
  toAgentId?: string;
  groupId?: string;
  text: string;
  generation?: number;
  requestId?: string;
}

const BUS_EVENT_TYPES = new Set<string>([
  'turn.completed', 'approval.requested', 'error', 'artifact.ready',
  'agent.registered', 'agent.status', 'agent.expired', 'peer.message', 'handoff.written',
]);
const DEFAULT_REGISTRY_TTL_MS = 120_000;
const BUS_RING_LIMIT = 200;

/** Normalize a raw gateway event into the standardized bus event shape. */
export function normalizeGatewayBusEvent(event: { type?: unknown; threadId?: unknown; turnId?: unknown; title?: unknown; detail?: unknown; message?: unknown; error?: unknown }): Omit<BusEvent, 'id' | 'createdAt'> | undefined {
  const type = event?.type;
  if (type !== 'turn.completed' && type !== 'approval.requested' && type !== 'error') return undefined;
  const threadId = typeof event?.threadId === 'string' && event.threadId ? event.threadId : undefined;
  const text = bound(event?.title || event?.detail || event?.message || event?.error, SUMMARY_LIMIT);
  if (type === 'turn.completed') return { type: 'turn.completed', agentId: threadId, threadId, summary: text || 'turn completed' };
  if (type === 'approval.requested') return { type: 'approval.requested', agentId: threadId, threadId, summary: text || 'approval requested' };
  return { type: 'error', agentId: threadId, threadId, summary: text || 'error' };
}

// ---- Raw host sources (implemented by the gateway wiring in index.ts) ----

export interface WorkflowNodeSummary {
  nodeId: string;
  title: string;
  model: string;
  status: string;
  threadId?: string;
  startedAt?: string | null;
  endedAt?: string | null;
  activity?: string;
  error?: string;
  effort?: string;
  name?: string;
  /** Bounded outcome text for terminal nodes (result preferred over error). */
  resultSummary?: string;
  result?: string;
  /** Files this node changed (absolute-in-workspace or relative). */
  changedFiles?: string[];
  files?: string[];
  /** Prerequisite node ids this node waits on. */
  dependsOn?: string[];
  dependencyMode?: string;
  waitingReason?: WaitingReason | string;
  queuePosition?: number;
  waitingSince?: string | null;
  durationMs?: number;
  /** Lease conflict hints when the host already resolved the blocker. */
  blockedBy?: string;
  blockedByLeaseId?: string;
  conflictPath?: string;
}

export interface WorkflowRunSummary {
  runId: string;
  workflowId: string;
  title: string;
  goal?: string;
  projectPath: string;
  permission?: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  nodes: WorkflowNodeSummary[];
}

/**
 * One dispatched batch member as reported by the gateway host source
 * (AgentBusPort.batchGroups). Identity resolution order for the projected
 * agentId is agentId → sessionId → childId → `batch:<batchId>:<taskId>`.
 * `status` is the raw host state ('running', 'queued', 'pending',
 * 'waiting_lease', 'waiting_approval', 'completed', 'failed',
 * 'interrupted', 'skipped', …); terminal states are retained as
 * summaries exactly like workflow nodes.
 */
export interface HuddleBatchMemberSummary {
  taskId: string;
  roundId?: string;
  ordinal?: number;
  label?: string | null;
  agentId?: string;
  sessionId?: string;
  childId?: string;
  participantId?: string;
  harness?: string;
  model?: string;
  workspace?: string;
  status: string;
  name?: string | null;
  currentTask?: string | null;
  role?: string | null;
  effort?: string | null;
  parentId?: string;
  parentTitle?: string | null;
  parentHarness?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  updatedAt?: string | null;
  waitingSince?: string | null;
  dependsOn?: string[];
  dependencyMode?: string;
  waitingReason?: WaitingReason | string;
  queuePosition?: number;
  resultSummary?: string;
  result?: string;
  error?: string;
  changedFiles?: string[];
  files?: string[];
  durationMs?: number;
  blockedBy?: string;
  blockedByLeaseId?: string;
  conflictPath?: string;
}

/** One conversation batch (`batch:<batchId>`) projected like a workflow run. */
export interface HuddleBatchGroupSummary {
  batchId: string;
  title?: string;
  parentId?: string;
  parentTitle?: string | null;
  parentHarness?: string | null;
  projectPath: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  wakeOn?: string;
  delivery?: string;
  members: HuddleBatchMemberSummary[];
}

/** Structural lease row compatible with collaborationArtifacts.WriteLease. */
export interface CollaborationLeaseInput {
  leaseId: string;
  scopeKey: string;
  holderTaskId: string;
  holderLabel?: string;
  path: string;
  kind?: string;
  acquiredAt?: string;
  expiresAt?: string;
}

/** Structural artifact row compatible with collaborationArtifacts.CollaborationArtifact. */
export interface CollaborationArtifactInput {
  scopeKey: string;
  artifactId: string;
  revision: number;
  scopeRevision?: number;
  producerTaskId: string;
  summary?: string;
  files?: string[];
  contracts?: string[];
  breaking?: boolean;
  updatedAt?: string;
  createdAt?: string;
}

/**
 * Lease source for the snapshot projection. Function form returns every
 * active lease (scope filtering happens in the bus); instance form is a
 * WriteLeaseRegistry (or structural equivalent) queried per group scope.
 */
export type WriteLeaseSource =
  | (() => Promise<readonly CollaborationLeaseInput[]> | readonly CollaborationLeaseInput[])
  | {
      listActive(scopeKey?: string): readonly CollaborationLeaseInput[];
      listActiveScopes?(scopeKeys: readonly string[]): readonly CollaborationLeaseInput[];
    };

/**
 * Artifact source for the snapshot projection. Function form is queried
 * per group scopeKey; instance form is an ArtifactRegistry (or structural
 * equivalent) read through batched `listLatestScopesAsync` or `listLatest`.
 */
export type ArtifactSummarySource =
  | ((scopeKey: string) => Promise<readonly CollaborationArtifactInput[]> | readonly CollaborationArtifactInput[])
  | {
      listLatest(scopeKey: string): readonly CollaborationArtifactInput[];
      listLatestScopesAsync?(scopeKeys: readonly string[], summaryLimit?: number): Promise<Record<string, readonly CollaborationArtifactInput[]>>;
    };

export interface LiveAgentSource {
  agentId: string;
  sessionId?: string;
  participantId?: string;
  childId?: string;
  harness: string;
  workspace: string;
  model?: string | null;
  name?: string | null;
  currentTask?: string | null;
  role?: string | null;
  status: string;
  startedAt?: string | null;
  waitingSince?: string | null;
  updatedAt?: string | null;
  workflowRunId?: string | null;
  workflowNodeId?: string | null;
  kind?: 'task' | 'live';
  parentId?: string;
  running?: boolean;
  effort?: string | null;
  /** Host-resolved label for initiator.parentId (parent thread title/title map); null when unresolvable or remote. */
  parentTitle?: string | null;
  parentHarness?: string | null;
  /** Host-stamped: parentId belongs to a verifiable remote-MCP binding. */
  remoteParent?: boolean;
  /** Conversation batch that dispatched this agent, when the host knows it. */
  batchId?: string | null;
  dependsOn?: string[];
  dependencyMode?: string;
  waitingReason?: WaitingReason | string;
  queuePosition?: number;
}

export interface GroupGrantPair {
  leftAgentId: string; rightAgentId: string;
  firstTaskId: string; secondTaskId: string;
  firstChild: string; secondChild: string;
  maxMessages: number;
}

export interface ParticipantInfo {
  agentId: string;
  participantId: string;
  childId?: string;
  sessionId?: string;
  projectPath: string;
  model?: string | null;
  harness?: string;
  workflowRunId?: string | null;
  workflowNodeId?: string | null;
  kind?: 'task' | 'live';
  parentId?: string;
  effort?: string | null;
  parentTitle?: string | null;
  parentHarness?: string | null;
  remoteParent?: boolean;
  batchId?: string | null;
}

/** Persisted explicit self-introduction row (huddle_me). */
interface AgentMeRow {
  agentId: string;
  sessionId: string | null;
  participantId: string | null;
  name: string | null;
  charter: string | null;
}

export interface RawPendingInteraction {
  requestId: string;
  kind: 'approval' | 'question';
  agentId: string;
  projectName?: string;
  summary: string;
  createdAt: string;
  questions?: unknown;
}

export interface PeerReceipt {
  messageId: string;
  state: string;
  duplicate?: boolean;
  deliveryMode?: string;
  grantId?: string;
}

export interface SendMessageInput {
  groupId: string;
  kind: 'peer_message' | 'handoff';
  fromAgentId: string | null;
  operator?: string;
  fromChildId?: string;
  fromParticipantId?: string;
  toAgentId: string;
  toParticipantId: string;
  toChildId?: string;
  toSessionId?: string;
  toWorkflow?: { runId: string; nodeId: string };
  text: string;
  requestId: string;
  replyTo?: string;
  // Stable derived ids the delivery port must use for its own idempotency:
  // peerSend's clientRequestId for agent senders, the submission request id
  // for the human session path.
  peerClientRequestId: string;
  deliveryRequestId: string;
  generation: number;
  peerKind?: 'ask' | 'tell' | 'reply';
  rootAskId?: string;
  parentAskId?: string;
}

export interface RawWorkflowMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  createdAt: string;
  replyTo?: string;
}

/** Current persisted identity fed into one Rust-owned merge/normalize pass. */
export interface HuddleIdentityInput {
  name: string | null;
  charter: string | null;
  patch: { name?: string; charter?: string };
  nameLimit: number;
  charterLimit: number;
}

export interface HuddleIdentityResult {
  name: string | null;
  charter: string | null;
}

export interface AgentBusPort {
  workflowRuns?: () => Promise<WorkflowRunSummary[]>;
  /**
   * Conversation batches (`batch:<batchId>`) from the host (in production:
   * CrossHarnessTasks batch rows). Projected into the same WorkGroup
   * topology as workflow runs; their active members never appear in
   * `soloAgents`. Absent = no batch groups (fully backward compatible).
   */
  batchGroups?: () => Promise<HuddleBatchGroupSummary[]> | HuddleBatchGroupSummary[];
  /**
   * Active write leases for projection (WriteLeaseRegistry instance or a
   * callback returning every active lease). Optional; absent = no lease
   * fields in the snapshot.
   */
  writeLeases?: WriteLeaseSource;
  /**
   * Shared-artifact summaries for projection (ArtifactRegistry instance or
   * a per-scope callback). Optional; absent = no artifact fields.
   */
  artifactSummaries?: ArtifactSummarySource;
  /**
   * Human intervention forwarding (steer/pause/resume/retry/cancel).
   * Absent = agentAction answers a structured 501, never a silent no-op.
   */
  agentAction?: (input: AgentActionInput) => Promise<unknown> | unknown;
  /**
   * Rust-owned huddleMe identity merge/normalize: an absent patch field
   * keeps the stored value, a present value replaces it (empty clears).
   * Absent = the bus lazily creates its own HuddleSubagents worker and
   * closes it with the bus; an injected shared worker stays host-owned.
   */
  identity?: (input: HuddleIdentityInput) => Promise<HuddleIdentityResult>;
  /**
   * Real capability probe behind AgentNode.availableActions: the host
   * returns only actions it can execute right now for that exact node
   * (native support only — never pause-as-stop or resume/retry-as-new-send).
   * Absent = conservative status-based derivation (agentAction port only);
   * no agentAction port at all = every node reports [] and actions answer 501.
   */
  agentActions?: (input: AgentActionCapabilityInput) => AgentActionKind[] | Promise<AgentActionKind[]>;
  liveAgents?: () => LiveAgentSource[] | Promise<LiveAgentSource[]>;
  /**
   * Latest public progress for one thread in its current running turn,
   * pulled at snapshot build time from the host's in-memory recent-events
   * index — never a subscription, disk scan or poll. The result is
   * re-sanitized by the bus and only ever lands in the local snapshot's
   * `recentActivities` (kind 'progress'); absent = no progress entry.
   */
  threadProgress?: (threadId: string) => AgentActivity | undefined;
  pendingInteractions?: () => Promise<RawPendingInteraction[]>;
  respondInteraction?: (
    requestId: string,
    payload: { decision?: 'accept' | 'decline'; answers?: Record<string, { answers: string[] }> },
  ) => Promise<unknown>;
  resolveAgent?: (agentId: string, purpose?: 'join' | 'inspect') => Promise<ParticipantInfo | undefined> | ParticipantInfo | undefined;
  sendMessage?: (input: SendMessageInput) => Promise<PeerReceipt>;
  // Available when the group and peer tables share the gateway database.
  prepareGroupGrants?: (pairs: GroupGrantPair[]) => object[] | Promise<object[]>;
  createPeerGrant?: (
    firstParticipantId: string,
    secondParticipantId: string,
    maxMessages: number,
  ) => { id: string; created?: boolean } | string | Promise<{ id: string; created?: boolean } | string>;
  revokePeerGrant?: (grantId: string) => void | Promise<void>;
  listPeerGrants?: () => { id: string; revokedAt?: string | null }[] | Promise<{ id: string; revokedAt?: string | null }[]>;
  /**
   * Identifiers the existing peer authorization already allows this caller
   * to address (CrossHarnessTasks.peerLiveTargets scopes in production).
   * peerSend re-checks that authorization on every send.
   */
  peerAuthorizedAgents?: (
    callerChildId: string,
  ) => PeerAddress[] | Promise<PeerAddress[]>;
  workflowMessages?: (runId: string, limit: number) => RawWorkflowMessage[] | Promise<RawWorkflowMessage[]>;
  workflowGeneration?: (runId: string) => number | undefined;
  workflowClosed?: (runId: string) => boolean;
  // markRead is forwarded only for an explicit recipient read; discovery,
  // handoff lookup and management surfaces must leave it unset.
  peerHistory?: (childId: string, limit: number, options?: { markRead?: boolean; messageId?: string }) => unknown[] | Promise<unknown[]>;
  externalMailPreviews?: () => {sessionId:string|null;workspace:string;preview:string}[] | Promise<{sessionId:string|null;workspace:string;preview:string}[]>;
}

interface PeerAddress {
  agentId?: string;
  sessionId?: string;
  participantId?: string;
  crossGroupGrant?: boolean;
}

export class HuddleError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const TEXT_LIMIT = 8000;

const DANGEROUS_APPROVAL_RE = /\b(?:rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r[a-z]*\s+-[a-z]*f|-[a-z]*f[a-z]*\s+-[a-z]*r)|del\s+\/s|rmdir\s+\/s|format\s+[a-z]:|mkfs\.|dd\s+if=|git\s+push\s+(?:--force|-f)\b|git\s+reset\s+--hard\b|git\s+clean\s+-[a-z]*f|drop\s+table\b|truncate\s+table\b|chmod\s+-r\s+777|chown\s+-r\b|shutdown\b|reboot\b|reg\s+delete\b)/i;
const OUT_OF_BOUNDS_APPROVAL_RE = /(?:^|[\s"'=<>;&|(:])(?:\.\.[/\\]|\/etc\/|\/usr\/|\/bin\/|\/sbin\/|\/root\/|c:[/\\]windows[/\\]|c:[/\\]program\s+files|\.ssh[/\\]|\.gnupg[/\\]|id_rsa|credentials?\.json|\.env\b)/i;

/** Detect destructive commands whose approvals must never be widened beyond `once`. */
export function isDangerousApprovalSummary(summary: string): boolean {
  return Boolean(summary) && DANGEROUS_APPROVAL_RE.test(summary);
}

/** Detect system/credential/traversal paths whose approvals must never be widened beyond `once`. */
export function isOutOfBoundsApprovalSummary(summary: string): boolean {
  return Boolean(summary) && OUT_OF_BOUNDS_APPROVAL_RE.test(summary);
}
const SUMMARY_LIMIT = 500;
const TASK_LIMIT = 240;
const ROLE_LIMIT = 80;
const TITLE_LIMIT = 120;
const MAX_MEMBERS = 16;
const MAX_RUNS = 100;
const MAX_LIVE_AGENTS = 200;
const MAX_PENDING = 200;
const GRANT_MAX_MESSAGES = 48;
const DEFAULT_SNAPSHOT_TTL_MS = 1500;
const MAX_HOT_AGENTS = 256;
const MAX_HOT_TOOLS = 32;
/** Stored per-turn hot timeline bound; the snapshot projects only the newest 5. */
const MAX_HOT_TIMELINE = 32;
const MAX_RECENT_ACTIVITIES = 5;
/** Backward scan bound for the snapshot-time progress pull; beyond it, no reliable current turn. */
const PROGRESS_SCAN_LIMIT = 8192;
const PROGRESS_LABEL_LIMIT = 120;
const MAX_HOT_FILES = 24;
const MAX_PROJECTED_FILES = 12;
const EFFORT_LIMIT = 40;
const MAX_BATCH_GROUPS = 100;
const MAX_BATCH_MEMBERS = 128;
/** Most recent terminal nodes retained per workflow/batch group. */
const MAX_TERMINAL_MEMBERS = 24;
const MAX_GROUP_LEASES = 32;
const MAX_NODE_LEASES = 8;
const MAX_GROUP_ARTIFACTS = 16;
const MAX_DEPENDENCY_IDS = 16;

const nowIso = () => new Date().toISOString();
const bound = (value: unknown, limit: number): string => String(value ?? '').replace(/\u0000/g, '').trim().slice(0, limit);
const projectNameOf = (workspace: string): string => {
  const parts = String(workspace || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.at(-1) || '';
};
const pathKey = (value: string): string => {
  const normalized = String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};
const sameProject = (left: string, right: string): boolean => Boolean(left && right) && pathKey(left) === pathKey(right);
const harnessOfModel = (model: string): string => String(model || '').split('::')[0]?.trim() || 'unknown';
const isAgentStatus = (value: string): value is AgentStatus =>
  value === 'idle' || value === 'running' || value === 'waiting_approval' || value === 'waiting_lease' || value === 'error';

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

function sanitizeActivityKind(value: unknown, fallback = 'tool'): string {
  const kind = bound(value, 64).toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  return kind || fallback;
}

// Event titles can themselves be command lines, search queries or errors.
// Only known operation types cross the collaboration boundary.
const toolActivities: Record<string, { kind: string; label: string }> = {
  read: { kind: 'read', label: '读取文件' },
  read_file: { kind: 'read', label: '读取文件' },
  view_file: { kind: 'read', label: '查看文件' },
  list_dir: { kind: 'read', label: '浏览目录' },
  read_resource: { kind: 'read', label: '读取资源' },
  list_resources: { kind: 'read', label: '列出资源' },
  edit: { kind: 'file', label: '编辑文件' },
  edit_file: { kind: 'file', label: '编辑文件' },
  replace_file_content: { kind: 'file', label: '修改文件' },
  multi_replace_file_content: { kind: 'file', label: '修改文件' },
  write: { kind: 'file', label: '写入文件' },
  write_file: { kind: 'file', label: '写入文件' },
  write_to_file: { kind: 'file', label: '写入文件' },
  delete: { kind: 'file', label: '删除文件' },
  move: { kind: 'file', label: '移动文件' },
  apply_patch: { kind: 'file', label: '编辑文件' },
  filechange: { kind: 'file', label: '编辑文件' },
  execute: { kind: 'exec', label: '运行命令' },
  run_command: { kind: 'exec', label: '运行命令' },
  command: { kind: 'exec', label: '运行命令' },
  bash: { kind: 'exec', label: '运行命令' },
  shell: { kind: 'exec', label: '运行命令' },
  powershell: { kind: 'exec', label: '运行命令' },
  terminal: { kind: 'exec', label: '运行命令' },
  exec: { kind: 'exec', label: '运行命令' },
  exec_command: { kind: 'exec', label: '运行命令' },
  commandexecution: { kind: 'exec', label: '运行命令' },
  search: { kind: 'search', label: '搜索项目' },
  grep: { kind: 'search', label: '搜索项目' },
  grep_search: { kind: 'search', label: '搜索代码' },
  glob: { kind: 'search', label: '查找文件' },
  find: { kind: 'search', label: '查找文件' },
  find_by_name: { kind: 'search', label: '查找文件' },
  web_search: { kind: 'search', label: '搜索网页' },
  websearch: { kind: 'search', label: '搜索网页' },
  search_web: { kind: 'search', label: '搜索网页' },
  fetch: { kind: 'search', label: '读取网页' },
  read_url_content: { kind: 'search', label: '读取网页' },
  think: { kind: 'plan', label: '思考规划' },
  update_steps: { kind: 'plan', label: '更新步骤' },
  update_plan: { kind: 'plan', label: '更新计划' },
  todo_write: { kind: 'plan', label: '更新计划' },
  todowrite: { kind: 'plan', label: '更新计划' },
  write_todos: { kind: 'plan', label: '更新计划' },
  view_image: { kind: 'image', label: '查看图片' },
  imageview: { kind: 'image', label: '查看图片' },
  collabagenttoolcall: { kind: 'collab', label: '联络子代理' },
  spawn_agent: { kind: 'collab', label: '启动子代理' },
  invoke_subagent: { kind: 'collab', label: '派发子代理' },
  manage_subagents: { kind: 'collab', label: '管理子代理' },
  send_message: { kind: 'collab', label: '发送消息' },
  wait_agent: { kind: 'collab', label: '等待子代理' },
  mcptoolcall: { kind: 'mcp', label: '调用 MCP 工具' },
  call_mcp_tool: { kind: 'mcp', label: '调用 MCP 工具' },
};

const GENERIC_ACTIVITY_LABELS = new Set([
  '调用工具', '运行命令', '执行命令', '编辑文件', '写入文件', '读取文件', '更新文件',
  '搜索项目', '查找文件', '搜索网页', '调用 MCP 工具', '处理中', '进行中', '运行中',
]);

interface HotTimelineEntry {
  /** Lifecycle key: `tool:<itemId>`, `turn`, `approval`, `error`, or `file:<names>`. */
  key: string;
  activity: AgentActivity;
}

interface HotAgentActivity {
  progress?: AgentActivity;
  activity?: AgentActivity;
  /** Current-round work line (see AgentNode.doing); never carried across turns. */
  doing?: string;
  doingSource?: AgentDoingSource;
  turnId?: string;
  startedAt?: string;
  settled?: boolean;
  tools: Map<string, AgentActivity>;
  /** Chronological same-turn timeline (oldest first); projected newest-first, capped at 5. */
  recent: HotTimelineEntry[];
  files: string[];
  effort?: string;
  model?: string;
}

/**
 * Basename-only file label fragment for timeline entries: directory and
 * drive components are stripped before anything is shown, control
 * characters and traversal segments are rejected, and the result is
 * bounded. The full (workspace-relativized) path stays in `files` only.
 */
function safeActivityFileName(value: unknown): string | undefined {
  const raw = asText(value).trim();
  if (!raw || raw.length > 1024) return undefined;
  const segment = raw.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || '';
  if (!segment || segment === '.' || segment === '..') return undefined;
  if (/[\u0000-\u001f\u007f]/.test(segment) || /^[A-Za-z]:/.test(segment)) return undefined;
  const clean = bound(segment, 128);
  return clean && clean !== '.' && clean !== '..' ? clean : undefined;
}

/**
 * Credential / dispatch-template shapes that must never become a progress
 * label, even if an agent repeats them in public commentary.
 */
const PROGRESS_REJECT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key|credentials?)\b\s*[:=]/i,
  /\bbearer\s+[A-Za-z0-9._~+/-]{8,}/i,
  /:\/\/(?:[^/\s:@]+:[^/\s:@]+@)/,
  /\b(?:taskId|childId|participantId|clientRequestId|requestId|sessionId)\b\s*[:：]/i,
  /按约定格式回报|按分工执行|本轮权限（|父会话实际授予|常规读写与命令无需再次确认/,
];

/** Collapse raw public text to one bounded, human-readable progress label; undefined when unsafe/empty. */
function sanitizeProgressLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || GENERIC_ACTIVITY_LABELS.has(text)) return undefined;
  if (PROGRESS_REJECT_PATTERNS.some((pattern) => pattern.test(text))) return undefined;
  if (text.length <= PROGRESS_LABEL_LIMIT) return text;
  // Prefer the last complete sentence in the tail over a mid-sentence cut.
  const tail = text.slice(-240);
  let cut = -1;
  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '.' || ch === '!' || ch === '?') cut = i;
  }
  if (cut >= 0) {
    const segment = tail.slice(cut + 1).trim();
    if (segment) return segment.slice(0, PROGRESS_LABEL_LIMIT);
  }
  return text.slice(0, PROGRESS_LABEL_LIMIT);
}

/**
 * Pi has no phased commentary: its public progress arrives as plain
 * message text lines prefixed with「进展：」. Returns the sanitized
 * remainder, or undefined for anything else (final/unphased text and
 * reasoning never qualify through this path).
 */
function piProgressLabel(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const match = text.trim().match(/^进展[:：]\s*([^\r\n]+)/);
  return match ? sanitizeProgressLabel(match[1]) : undefined;
}

const explicitProgress = (event: ThreadProgressEvent) => {
  const phase = asText(event.phase);
  // Phased public commentary already carries the agent's own status text;
  // sanitizeProgressLabel still strips secrets, templates and placeholders.
  if (phase === 'commentary') return piProgressLabel(event.text) ?? sanitizeProgressLabel(event.text);
  return !phase ? piProgressLabel(event.text) : undefined;
};

/** Count only marked plan entries. A planned item is never an active step. */
function progressLabelFromPlan(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  let total = 0, done = 0;
  const active: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^(?:(✓|进行中|待开始|跳过|失败)\s+|[-*]\s*\[([xX /~])\]\s*)(.+)$/.exec(line.trim());
    if (!match) continue;
    total++;
    if (match[1] === '✓' || /[xX]/.test(match[2] || '')) done++;
    if (match[1] === '进行中' || /[\/~]/.test(match[2] || '')) {
      const label = sanitizeProgressLabel(match[3]);
      if (label) active.push(label);
    }
  }
  if (!active.length) return;
  const label = active.join('、');
  return (total > 1 ? `已完成 ${done}/${total} · ` : '') + label.slice(0, PROGRESS_LABEL_LIMIT - 22);
}

type ThreadProgressEvent = {
  type?: unknown; threadId?: unknown; turnId?: unknown; itemId?: unknown; phase?: unknown;
  text?: unknown; textComplete?: unknown; textSnapshot?: unknown; createdAt?: unknown; updatedAt?: unknown;
};

/** Only explicit reports and the current plan step describe progress. */
export function latestThreadProgressActivity(events: readonly unknown[], threadId?: string): AgentActivity | undefined {
  const floor = Math.max(0, events.length - PROGRESS_SCAN_LIMIT);
  let candidate: ThreadProgressEvent | undefined;
  let label: string | undefined;
  for (let i = events.length - 1; i >= floor; i--) {
    const event = events[i] as ThreadProgressEvent | null;
    if (!event || (threadId && event.threadId && event.threadId !== threadId)) continue;
    if (event.type === 'turn.completed') return;
    if (event.type === 'turn.started') {
      if (!candidate || !label || (event.turnId && candidate.turnId && event.turnId !== candidate.turnId)) return;
      const stamp = asText(candidate.updatedAt) || asText(candidate.createdAt);
      return { kind: 'progress', label, progressSource: candidate.type === 'plan.updated' ? 'plan' : 'commentary', status: 'running', updatedAt: stamp && !Number.isNaN(Date.parse(stamp)) ? stamp : '' };
    }
    if (candidate) continue;
    if (event.type === 'plan.updated') {
      candidate = event;
      label = progressLabelFromPlan(event.text);
    } else if (event.type === 'message.delta') {
      label = explicitProgress(event);
      if (label) candidate = event;
    }
  }
}

function sanitizeEffort(value: unknown): string | undefined {
  const effort = bound(value, EFFORT_LIMIT);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(effort) ? effort : undefined;
}

const genericInitiatorLabel = (kind: AgentInitiatorKind): string =>
  kind === 'session' ? '父会话' : kind === 'workflow' ? '工作流' : kind === 'remote_mcp' ? '远程 MCP' : '独立会话';

/** Label-only initiator for surfaces that must not leak ids or another group's text. */
function labelOnlyInitiator(initiator: AgentInitiator): AgentInitiator {
  return { kind: initiator.kind, label: genericInitiatorLabel(initiator.kind) };
}

/**
 * Project raw file.changed paths to bounded project-relative paths:
 * absolute paths inside the workspace relativize, anything outside or
 * escaping via `..` is dropped, duplicates collapse, order preserved.
 */
function projectFiles(rawFiles: readonly string[], workspace: string): string[] | undefined {
  const wsKey = pathKey(workspace);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawFiles) {
    if (out.length >= MAX_PROJECTED_FILES) break;
    let p = String(raw || '').trim().replace(/\\/g, '/');
    if (!p || p.length > 512) continue;
    const isAbsolute = /^[A-Za-z]:\//.test(p) || p.startsWith('//') || p.startsWith('/');
    if (/^[A-Za-z]:[^/]/.test(p)) continue;
    if (isAbsolute) {
      if (!wsKey || !pathKey(p).startsWith(`${wsKey}/`)) continue;
      p = p.slice(wsKey.length + 1);
    }
    const segments: string[] = [];
    let escapes = false;
    for (const segment of p.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (!segments.length) { escapes = true; break; }
        segments.pop();
      } else segments.push(segment);
    }
    if (escapes || !segments.length) continue;
    const rel = segments.join('/');
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out.length ? out : undefined;
}

function initiateFromParent(input: {
  parentId?: string | null;
  parentTitle?: string | null;
  parentHarness?: string | null;
  remoteParent?: boolean;
  selfIds: ReadonlySet<string>;
}): AgentInitiator {
  const parentId = asText(input.parentId).trim();
  // Synthetic self-parent markers (`live:<own id>`) and absent/self parentage
  // are ordinary independent chats: never presented as dispatched.
  if (!parentId || input.selfIds.has(parentId) || parentId.startsWith('live:')) {
    return { kind: 'unknown', label: '独立会话' };
  }
  if (input.remoteParent || parentId.startsWith('gemini-remote:')) {
    return { kind: 'remote_mcp', label: '远程 MCP' };
  }
  if (parentId.startsWith('workflow-run:')) {
    return { kind: 'workflow', label: '工作流' };
  }
  const harness = bound(input.parentHarness, 128);
  return {
    kind: 'session',
    label: bound(input.parentTitle, TITLE_LIMIT) || '父会话',
    sessionId: parentId,
    agentId: parentId,
    ...(harness ? { harness } : {}),
  };
}

function mapRawStatus(raw: string): AgentStatus {
  const value = String(raw || '').toLowerCase();
  if (isAgentStatus(value)) return value;
  if (value === 'waiting' || value === 'waiting_approval') return 'waiting_approval';
  if (value === 'starting' || value === 'working' || value === 'active') return 'running';
  if (value === 'failed' || value === 'error' || value === 'uncertain' || value === 'interrupted') return 'error';
  if (value === 'pending') return 'waiting_lease';
  return 'idle';
}

const WAITING_REASONS = new Set<string>(['waiting_lease', 'waiting_dependency', 'waiting_approval', 'queued']);
function validWaitingReason(value: unknown): WaitingReason | undefined {
  const reason = bound(value, 32);
  return WAITING_REASONS.has(reason) ? (reason as WaitingReason) : undefined;
}

/** Exact terminal state for a raw host node/member status, or undefined when active. */
function terminalStateOf(rawStatus: string): TerminalState | undefined {
  const value = String(rawStatus || '').toLowerCase();
  if (value === 'completed') return 'completed';
  if (value === 'skipped') return 'skipped';
  if (value === 'failed' || value === 'error_failed') return 'failed';
  if (value === 'interrupted' || value === 'cancelled' || value === 'canceled' || value === 'aborted') return 'interrupted';
  return undefined;
}

function durationMsOf(startedAt: string | null | undefined, endedAt: string | null | undefined, explicit: number | undefined): number | undefined {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  const start = startedAt ? Date.parse(startedAt) : NaN;
  const end = endedAt ? Date.parse(endedAt) : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined;
}

function sanitizeDependsOn(values: readonly string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  const out: string[] = [];
  for (const value of values) {
    const clean = bound(value, 512);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= MAX_DEPENDENCY_IDS) break;
  }
  return out.length ? out : undefined;
}

/** Lease path for display: workspace-relative when inside, else last segment only. */
function leaseDisplayPath(rawPath: string, workspace: string): string {
  const raw = String(rawPath || '').trim();
  const relative = projectFiles([raw], workspace)?.[0];
  if (relative) return relative;
  const segments = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return bound(segments.at(-1) || raw, 512);
}

function summarizeLease(lease: CollaborationLeaseInput, workspace: string): WriteLeaseSummary {
  return {
    leaseId: bound(lease.leaseId, 128),
    scopeKey: bound(lease.scopeKey, 1024),
    holderTaskId: bound(lease.holderTaskId, 512),
    holderLabel: bound(lease.holderLabel || lease.holderTaskId, 256),
    path: leaseDisplayPath(lease.path, workspace),
    kind: bound(lease.kind || 'write', 32),
    acquiredAt: bound(lease.acquiredAt, 64),
    expiresAt: bound(lease.expiresAt, 64),
  };
}

function summarizeArtifact(artifact: CollaborationArtifactInput, workspace: string): ArtifactSummary | undefined {
  const artifactId = bound(artifact.artifactId, 256);
  const revision = Number(artifact.revision);
  if (!artifactId || !Number.isFinite(revision) || revision < 1) return undefined;
  return {
    scopeKey: bound(artifact.scopeKey, 1024),
    artifactId,
    revision: Math.floor(revision),
    ...(artifact.scopeRevision !== undefined && Number.isFinite(Number(artifact.scopeRevision)) ? { scopeRevision: Math.floor(Number(artifact.scopeRevision)) } : {}),
    producerTaskId: bound(artifact.producerTaskId, 512),
    summary: bound(artifact.summary, SUMMARY_LIMIT),
    files: projectFiles(artifact.files || [], workspace) || [],
    contracts: [...new Set((artifact.contracts || []).map((contract) => bound(contract, 256)).filter(Boolean))].slice(0, 16),
    breaking: artifact.breaking === true,
    updatedAt: bound(artifact.updatedAt || artifact.createdAt, 64),
  };
}

/** Drop oldest terminal nodes beyond the per-group cap, preserving node order. */
function trimTerminalMembers(ordered: AgentNode[]): AgentNode[] {
  const terminals = ordered.filter((node) => node.terminalState);
  if (terminals.length <= MAX_TERMINAL_MEMBERS) return ordered;
  const stampOf = (node: AgentNode): number => {
    const parsed = Date.parse(node.endedAt || node.startedAt || '');
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const keep = new Set(
    terminals
      .map((node, index) => ({ node, index }))
      .sort((a, b) => stampOf(b.node) - stampOf(a.node) || b.index - a.index)
      .slice(0, MAX_TERMINAL_MEMBERS)
      .map(({ node }) => node),
  );
  return ordered.filter((node) => !node.terminalState || keep.has(node));
}

export const workflowGroupId = (runId: string): string => `workflow:${runId}`;
export const workflowAgentId = (runId: string, nodeId: string): string => `workflow:${runId}:${nodeId}`;
export const batchGroupId = (batchId: string): string => `batch:${batchId}`;
export const batchAgentId = (batchId: string, memberKey: string): string => `batch:${batchId}:${memberKey}`;

function parseWorkflowAgentId(agentId: string): { runId: string; nodeId: string } | undefined {
  if (!agentId.startsWith('workflow:')) return undefined;
  const rest = agentId.slice('workflow:'.length);
  const split = rest.indexOf(':');
  if (split <= 0 || split === rest.length - 1) return undefined;
  return { runId: rest.slice(0, split), nodeId: rest.slice(split + 1) };
}

interface HuddleGroupRow {
  groupId: string;
  title: string;
  status: string;
  memberAgentIds: string[];
  grantLinks: { grantId: string; leftAgentId: string; rightAgentId: string; owned: boolean; active?: boolean }[];
  requestId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface MembershipInterval {
  agentId: string;
  participantId: string;
  kind: string;
  parentId: string;
  projectPath: string;
  joinedAt: string;
  leftAt: string | null;
}

interface HuddleEventRow {
  id: string;
  groupId: string;
  kind: GroupEvent['kind'];
  fromAgentId: string | null;
  toAgentId: string | null;
  text: string;
  generation: number;
  clientRequestId: string | null;
  peerMessageId: string | null;
  createdAt: string;
}

const eventDto = (row: HuddleEventRow): GroupEvent => ({
  id: row.id,
  groupId: row.groupId,
  kind: row.kind,
  fromAgentId: row.fromAgentId,
  toAgentId: row.toAgentId,
  text: row.text,
  generation: row.generation,
  createdAt: row.createdAt,
});

const HUDDLE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS huddle_groups(
    groupId TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
    memberAgentIds TEXT NOT NULL, grantLinks TEXT NOT NULL DEFAULT '[]',
    requestId TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS huddle_groups_request ON huddle_groups(requestId) WHERE requestId IS NOT NULL;
  CREATE TABLE IF NOT EXISTS huddle_roles(
    agentId TEXT PRIMARY KEY, role TEXT, updatedAt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS huddle_me(
    agentId TEXT PRIMARY KEY, sessionId TEXT, participantId TEXT, name TEXT, charter TEXT, updatedAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS huddle_me_session ON huddle_me(sessionId);
  CREATE INDEX IF NOT EXISTS huddle_me_participant ON huddle_me(participantId);
  CREATE TABLE IF NOT EXISTS huddle_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    groupId TEXT NOT NULL, kind TEXT NOT NULL, fromAgentId TEXT, toAgentId TEXT,
    text TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
    clientRequestId TEXT, peerMessageId TEXT, createdAt TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS huddle_events_group ON huddle_events(groupId, seq);
  CREATE INDEX IF NOT EXISTS huddle_events_group_time ON huddle_events(groupId, createdAt, id);
  CREATE TABLE IF NOT EXISTS huddle_memberships(
    groupId TEXT NOT NULL, agentId TEXT NOT NULL, participantId TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT '', parentId TEXT NOT NULL DEFAULT '', projectPath TEXT NOT NULL DEFAULT '',
    joinedAt TEXT NOT NULL, leftAt TEXT);
  CREATE INDEX IF NOT EXISTS huddle_memberships_group ON huddle_memberships(groupId, agentId, joinedAt);
  CREATE UNIQUE INDEX IF NOT EXISTS huddle_events_client ON huddle_events(groupId, clientRequestId)
    WHERE clientRequestId IS NOT NULL;
  CREATE TABLE IF NOT EXISTS huddle_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export class AgentBus {
  private db?: DatabaseSync;
  private schemaReady?: Promise<void>;
  private meCache: AgentMeRow[] = [];
  private closed = false;
  // One in-flight host delivery per (group, requestId): concurrent retries
  // with the same requestId await the original send instead of handing the
  // same message to the host twice. Entries are dropped on settle, so a
  // failed delivery can be retried with the same requestId.
  private groupSendInflight = new Map<string, { promise: Promise<{ event: GroupEvent; receipt: PeerReceipt; duplicate: boolean }>; fromAgentId: string | null; toAgentId: string; text: string }>();
  private handoffInflight = new Map<string, { promise: Promise<GroupEvent>; fromAgentId: string; toAgentId: string | null; text: string }>();
  private snapshotCache: { at: number; generation: number; value: HuddleSnapshot } | undefined;
  private snapshotInflight: { generation: number; promise: Promise<HuddleSnapshot> } | undefined;
  private snapshotGeneration = 0;
  private lastFingerprint = '';
  private revisionCache: number | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly participants = new Map<string, ParticipantInfo>();
  private readonly lastGood = new Map<string, { at: number; value: unknown }>();
  private readonly registry = new Map<string, AgentCard>();
  private readonly busListeners = new Set<{ listener: (event: BusEvent) => void; filter?: BusEventFilter }>();
  private readonly busRing: BusEvent[] = [];
  /** Bounded hot activity per thread id: latest tool/turn state + this-turn files + effort. Live events only, never history. */
  private readonly hotActivity = new Map<string, HotAgentActivity>();
  /** Lazily created own identity worker (only when port.identity is absent); closed with the bus. */
  private identityWorker?: HuddleSubagents;
  /** Lazily created Rust writer process (`cmc-write --huddle`) for atomic bus transactions. */
  private busWriter?: HuddleMailWriter;
  /** Per-agent chain serializing huddle_me read-merge-write so concurrent patches cannot overwrite each other. */
  private readonly meWriteChains = new Map<string, Promise<void>>();

  constructor(
    private readonly file: string,
    private readonly port: AgentBusPort = {},
    private readonly options: { snapshotTtlMs?: number; registryTtlMs?: number; now?: () => number } = {},
  ) {}

  private database(): DatabaseSync {
    if (this.closed) throw new HuddleError(503, '协作服务已关闭');
    if (this.db) return this.db;
    const db = new DatabaseSync(this.file);
    db.exec('PRAGMA busy_timeout = 100');
    db.exec(HUDDLE_SCHEMA_SQL);
    return (this.db = db);
  }

  // All file-backed callers share the first writer transaction.
  private async ensureSchema(): Promise<void> {
    if (this.closed) throw new HuddleError(503, '协作服务已关闭');
    this.schemaReady ??= (async () => {
      await mkdir(path.dirname(this.file), {recursive: true});
      // The shared writer deliberately opens only existing databases.
      await (await open(this.file, 'a', 0o600)).close();
      if (this.closed) throw new HuddleError(503, '协作服务已关闭');
      const result = await this.getBusWriter().busWrite<{ready: boolean}>({op: 'busWrite', action: 'ensure'});
      if (!result?.ready) throw new HuddleError(503, '协作库初始化失败');
    })().catch(error => { this.schemaReady = undefined; throw error; });
    await this.schemaReady;
    if (this.closed) throw new HuddleError(503, '协作服务已关闭');
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    this.busListeners.clear();
    this.registry.clear();
    this.hotActivity.clear();
    const stopped = Promise.all([this.identityWorker?.close(), this.busWriter?.close()]);
    this.identityWorker = undefined;
    this.busWriter = undefined;
    this.meWriteChains.clear();
    this.db?.close();
    this.db = undefined;
    await stopped;
  }

  /** Project live events without copying tool titles, commands or output. */
  noteGatewayEvent(event: {
    type?: unknown;
    threadId?: unknown;
    turnId?: unknown;
    itemId?: unknown;
    toolName?: unknown;
    toolKind?: unknown;
    detail?: unknown;
    status?: unknown;
    level?: unknown;
    toEffort?: unknown;
    toModel?: unknown;
    toModelRef?: unknown;
    files?: unknown;
    editPaths?: unknown;
    phase?: unknown;
    text?: unknown;
    textComplete?: unknown;
    textSnapshot?: unknown;
    createdAt?: unknown;
    updatedAt?: unknown;
  }): void {
    const type = asText(event?.type);
    const threadId = asText(event?.threadId).trim();
    if (!threadId || threadId.length > 512) return;
    const stampRaw = asText(event?.updatedAt) || asText(event?.createdAt);
    const stamp = stampRaw && !Number.isNaN(Date.parse(stampRaw)) ? stampRaw : nowIso();
    let entry = this.hotActivity.get(threadId);
    const turnId = asText(event.turnId) || undefined;
    const itemId = asText(event.itemId) || '';
    const ensure = () => {
      if (!entry) entry = { turnId, tools: new Map(), files: [], recent: [] };
      return entry;
    };
    // Upsert one lifecycle entry at the newest end: a repeated key (tool
    // start -> completion, approval request -> resolution, turn start ->
    // completion) collapses into a single entry carrying its latest
    // status, so terminal states are retained instead of duplicated.
    const recordRecent = (key: string, activity: AgentActivity): void => {
      const e = ensure();
      e.recent = e.recent.filter((item) => item.key !== key);
      e.recent.push({ key, activity: { ...activity } });
      while (e.recent.length > MAX_HOT_TIMELINE) e.recent.shift();
    };
    const touchRecent = (key: string, activity: AgentActivity): void => {
      if (!entry?.recent.some((item) => item.key === key)) return;
      entry.recent = entry.recent.filter((item) => item.key !== key);
      entry.recent.push({ key, activity: { ...activity } });
    };
    const lastTool = (tools: Map<string, AgentActivity>) => [...tools.values()].at(-1);
    const toolActivity = (status: string): AgentActivity => {
      const name = sanitizeActivityKind(event.toolName);
      const kind = sanitizeActivityKind(event.toolKind);
      const operation = Object.hasOwn(toolActivities, name) ? toolActivities[name]
        : Object.hasOwn(toolActivities, kind) ? toolActivities[kind] : { kind: 'tool', label: '调用工具' };
      // Concrete object from already-safe structured paths or explicit toolSummary
      // (never raw titles, commands or arguments): sanitized via sanitizeProgressLabel.
      const rawPaths = [...(Array.isArray(event.files) ? event.files : []), ...(Array.isArray(event.editPaths) ? event.editPaths : [])];
      let summaryLabel: string | undefined;
      if (typeof event.detail === 'string' && event.detail.startsWith('{') && event.detail.length <= 4096) {
        try {
          const input = JSON.parse(event.detail) as Record<string, unknown>;
          if (typeof input?.toolSummary === 'string' && input.toolSummary.trim()) {
            const candidate = sanitizeProgressLabel(input.toolSummary);
            if (candidate && !/(?:curl|wget|powershell|bash|sh\s+-c|token=|secret|password|key=|https?:\/\/)/i.test(candidate)) {
              summaryLabel = candidate.slice(0, 64);
            }
          }
          if (!rawPaths.length && operation.kind !== 'exec') {
            for (const key of ['Path', 'TargetFile', 'AbsolutePath', 'file_path', 'filePath', 'path']) {
              if (typeof input?.[key] === 'string' && input[key]) rawPaths.push(input[key]);
            }
          }
        } catch {}
      }
      const names = [...new Set(rawPaths.map(safeActivityFileName).filter(Boolean) as string[])];
      const baseLabel = names.length === 1 ? `${operation.label} ${names[0]}`
        : names.length > 1 ? `${operation.label} ${names[0]} 等 ${names.length} 个文件` : operation.label;
      const label = summaryLabel && !baseLabel.includes(summaryLabel)
        ? `${baseLabel} · ${summaryLabel}`
        : baseLabel;
      return { ...operation, label, status, updatedAt: stamp };
    };
    if (type === 'thinking.level' || type === 'model.changed') {
      const effort = sanitizeEffort(type === 'thinking.level' ? event.level : event.toEffort);
      const model = type === 'model.changed' ? bound(event.toModelRef || event.toModel, 256) : '';
      if ((!effort || entry?.effort === effort) && (!model || entry?.model === model)) return;
      const e = ensure();
      if (effort) e.effort = effort;
      if (model) e.model = model;
    } else if (type === 'turn.started') {
      const e = ensure();
      if (turnId && turnId === e.turnId && e.startedAt) return;
      if (e.startedAt && Date.parse(stamp) < Date.parse(e.startedAt)) return;
      e.turnId = turnId;
      e.startedAt = stamp;
      e.settled = false;
      e.tools.clear();
      e.files = [];
      // A new round never inherits the previous round's timeline.
      e.recent = [];
      e.progress = undefined;
      e.doing = undefined;
      e.doingSource = undefined;
      e.activity = { kind: 'turn', label: '处理中', status: 'running', updatedAt: stamp };
      recordRecent('turn', e.activity);
    } else if (entry?.turnId && turnId && entry.turnId !== turnId) {
      return;
    } else if (type === 'plan.updated') {
      const e = ensure();
      if (e.settled) return;
      if (!e.turnId && turnId) e.turnId = turnId;
      const label = progressLabelFromPlan(event.text);
      if (label || e.doingSource === 'plan') this.setHotDoing(e, label, 'plan', stamp);
    } else if (type === 'message.delta') {
      const label = explicitProgress(event);
      if (!label) return;
      const e = ensure();
      if (e.settled) return;
      if (!e.turnId && turnId) e.turnId = turnId;
      if ((e.startedAt && Date.parse(stamp) < Date.parse(e.startedAt)) || (e.progress && Date.parse(stamp) < Date.parse(e.progress.updatedAt))) return;
      // Keep the latest public update outside the five tool slots. A burst
      // of commands must not evict it or copy it to non-Huddle projections.
      this.setHotDoing(e, label, 'commentary', stamp);
    } else if (type === 'tool.started') {
      const e = ensure();
      if (e.settled || e.tools.has(itemId)) return;
      const activity = toolActivity('running');
      e.tools.set(itemId, activity);
      if (e.tools.size > MAX_HOT_TOOLS) e.tools.delete(e.tools.keys().next().value!);
      recordRecent(`tool:${itemId}`, activity);
      if (e.activity?.status !== 'waiting_approval') e.activity = activity;
    } else if (type === 'tool.completed') {
      const e = ensure();
      if (e.settled) return;
      const started = e.tools.get(itemId);
      if (!started && (e.tools.size || (itemId && !turnId && e.startedAt))) return;
      const raw = bound(event.status, 32).toLowerCase();
      const status = raw === 'error' || raw === 'failed' ? 'error' : raw === 'cancelled' || raw === 'canceled' ? 'cancelled' : raw === 'ok' ? 'ok' : 'completed';
      // Collapse start+completion into one terminal entry (moved newest),
      // even while another tool is still running and owns `activity`.
      recordRecent(`tool:${itemId}`, started ? { ...started, status, updatedAt: stamp } : toolActivity(status));
      e.tools.delete(itemId);
      if (e.activity?.status !== 'waiting_approval') {
        e.activity = lastTool(e.tools) ?? (started ? { ...started, status, updatedAt: stamp } : toolActivity(status));
      }
    } else if (type === 'turn.completed') {
      const e = ensure();
      if (e.settled) return;
      const raw = asText(event.status).toLowerCase();
      const failed = raw === 'error' || raw === 'failed';
      const stopped = raw === 'interrupted' || raw === 'cancelled' || raw === 'canceled' || raw === 'aborted';
      e.tools.clear();
      e.settled = true;
      e.progress = undefined;
      e.doing = undefined;
      e.doingSource = undefined;
      const terminalStatus = failed ? 'error' : stopped ? 'cancelled' : 'completed';
      e.activity = { kind: 'turn', label: failed ? '回合出错' : stopped ? '回合已中断' : '回合完成',
        status: terminalStatus, updatedAt: stamp };
      recordRecent('turn', e.activity);
      // The round is over: no timeline entry may still read as running /
      // awaiting approval below the terminal turn entry. Order is kept;
      // only the dangling statuses settle to the turn outcome.
      for (const item of e.recent) {
        if (item.key === 'turn') continue;
        if (item.activity.status === 'running' || item.activity.status === 'waiting_approval') {
          item.activity = { ...item.activity, status: terminalStatus, updatedAt: stamp };
        }
      }
    } else if (type === 'file.changed') {
      const e = ensure();
      const rawFiles = Array.isArray(event.files) ? event.files : [];
      for (const file of rawFiles) {
        const value = asText(file).trim().slice(0, 1024);
        if (value && e.files.length < MAX_HOT_FILES && !e.files.includes(value)) e.files.push(value);
      }
      let fileLabel = '更新文件';
      if (!e.settled) {
        // Timeline label prefers a safe basename (never a directory/drive
        // path); repeated changes to the same name set collapse to one.
        const names = [...new Set(rawFiles.slice(0, MAX_HOT_FILES).map(safeActivityFileName).filter(Boolean) as string[])];
        fileLabel = names.length === 1
          ? `更新文件 ${names[0]}`
          : names.length > 1 ? `更新文件 ${names[0]} 等 ${names.length} 个文件` : '更新文件';
        recordRecent(`file:${names.join('\n')}`, { kind: 'file', label: fileLabel, status: 'completed', updatedAt: stamp });
      }
      if (!e.settled && !e.tools.size && e.activity?.status !== 'waiting_approval') {
        e.activity = { kind: 'file', label: fileLabel, status: 'completed', updatedAt: stamp };
      }
    } else if (type === 'approval.requested') {
      const e = ensure();
      if (e.settled) return;
      e.activity = { kind: 'approval', label: '等待审批', status: 'waiting_approval', updatedAt: stamp };
      recordRecent('approval', e.activity);
    } else if (type === 'approval.resolved') {
      if (entry?.activity?.status !== 'waiting_approval') return;
      entry.activity = lastTool(entry.tools) ?? { kind: 'turn', label: '处理中', status: 'running', updatedAt: stamp };
      // Settle the approval entry itself; drop it if rotation already did.
      touchRecent('approval', { kind: 'approval', label: '等待审批', status: 'completed', updatedAt: stamp });
    } else if (type === 'error') {
      const e = ensure();
      if (e.settled) return;
      e.activity = { kind: 'error', label: '执行出错', status: 'error', updatedAt: stamp };
      recordRecent('error', e.activity);
    } else {
      return;
    }
    if (!entry) return;
    // Tool actions stay in activity/recentActivities, never in current work.
    // Refresh recency, then evict oldest beyond the bound.
    this.hotActivity.delete(threadId);
    this.hotActivity.set(threadId, entry);
    while (this.hotActivity.size > MAX_HOT_AGENTS) {
      const oldest = this.hotActivity.keys().next().value;
      if (oldest === undefined) break;
      this.hotActivity.delete(oldest);
    }
    this.invalidate();
  }

  hasLiveTurn(threadId: string): boolean {
    const hot = this.hotActivity.get(threadId);
    return Boolean(hot && !hot.settled && (hot.startedAt || hot.progress || hot.activity));
  }

  recentSuccessfulTurnAt(threadId: string, maxAgeMs: number, now = Date.now()): string | undefined {
    if (this.closed || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return;
    const hot = this.hotActivity.get(threadId);
    if (!hot?.settled || hot.activity?.kind !== 'turn' || hot.activity.status !== 'completed') return;
    const age = now - Date.parse(hot.activity.updatedAt);
    if (age >= 0 && age <= maxAgeMs) return hot.activity.updatedAt;
  }

  recentSuccessfulTurns(maxAgeMs: number) {
    const now = Date.now();
    const turns: { sessionId: string; updatedAt: string }[] = [];
    for (const sessionId of this.hotActivity.keys()) {
      const updatedAt = this.recentSuccessfulTurnAt(sessionId, maxAgeMs, now);
      if (updatedAt) turns.push({ sessionId, updatedAt });
    }
    return turns;
  }

  // Only directory displays need names and charters. Admission uses the
  // hot turn itself without loading every contact for each candidate.
  recentSuccessfulSessions(maxAgeMs: number): { sessionId: string; updatedAt: string; name?: string; charter?: string }[] {
    const turns = this.recentSuccessfulTurns(maxAgeMs);
    if (!turns.length) return [];
    const meRows = this.canUseRustStorage() ? this.meCache : this.loadMe();
    return turns.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(turn => {
      const me = this.meFor(meRows, turn.sessionId);
      return {
        ...turn,
        ...(me?.name ? { name: me.name } : {}),
        ...(me?.charter ? { charter: me.charter } : {}),
      };
    });
  }

  /** Public work follows event time, except a manual huddle_me report ('reported') pins this round's work line against inferred plan/commentary updates. */
  private setHotDoing(entry: HotAgentActivity, text: string | undefined, source: NonNullable<AgentActivity['progressSource']>, stamp = nowIso()): void {
    if (entry.settled || (entry.startedAt && Date.parse(stamp) < Date.parse(entry.startedAt)) ||
        (entry.progress && Date.parse(stamp) < Date.parse(entry.progress.updatedAt))) return;
    if (text && source !== 'reported' && entry.doingSource === 'reported' && entry.doing) return;
    entry.doing = text;
    entry.doingSource = text ? source : undefined;
    entry.progress = text ? { kind: 'progress', label: text, progressSource: source, status: 'running', updatedAt: stamp } : undefined;
  }

  private hotFor(...ids: Array<string | undefined>): HotAgentActivity | undefined {
    for (const id of ids) {
      if (!id) continue;
      const hit = this.hotActivity.get(id);
      if (hit) return hit;
    }
    return undefined;
  }

  /**
   * Newest-first projection (max 5) of one thread's same-turn timeline for
   * the local snapshot. Fresh copies only: callers can never mutate the
   * hot store, and no other projection calls this.
   */
  private recentActivitiesOf(hot: HotAgentActivity | undefined): AgentActivity[] | undefined {
    if (!hot?.recent?.length) return undefined;
    const out = hot.recent.slice(-MAX_RECENT_ACTIVITIES).reverse().map((item) => ({ ...item.activity }));
    return out.length ? out : undefined;
  }

  private doingOf(hot: HotAgentActivity | undefined, progress: AgentActivity | undefined): { doing?: string; doingSource?: AgentDoingSource } {
    if (hot?.settled) return {};
    // Manual huddle_me doing wins over inferred progress, and survives when the
    // status-gated port progress path yields nothing for this node.
    if (hot?.doing && hot.doingSource === 'reported') return { doing: hot.doing, doingSource: 'reported' };
    if (progress) return { doing: progress.label, doingSource: progress.progressSource ?? 'commentary' };
    if (hot?.doing) return { doing: hot.doing, ...(hot.doingSource ? { doingSource: hot.doingSource } : {}) };
    return {};
  }

  /**
   * One snapshot-only progress entry from the host port: only for an
   * actively running node, re-sanitized here regardless of what the port
   * returned, and never carried by any other projection.
   */
  private progressActivityOf(
    ids: Array<string | undefined>,
    status: AgentStatus,
    terminalState: TerminalState | undefined,
    fallbackStamp: string,
  ): AgentActivity | undefined {
    if (terminalState) return undefined;
    if (status !== 'running' && status !== 'waiting_approval' && status !== 'waiting_lease') return undefined;
    for (const id of [...new Set(ids.filter(Boolean) as string[])]) {
      let raw: AgentActivity | undefined;
      try {
        const hot = this.hotActivity.get(id);
        if (hot?.settled) continue;
        raw = this.port.threadProgress?.(id);
        if (hot?.startedAt && raw && Date.parse(raw.updatedAt) < Date.parse(hot.startedAt)) raw = undefined;
        if (hot?.progress && (!raw || !raw.updatedAt || Date.parse(hot.progress.updatedAt) >= Date.parse(raw.updatedAt))) raw = hot.progress;
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object') continue;
      const label = sanitizeProgressLabel(raw.label);
      if (!label) continue;
      const stampRaw = asText(raw.updatedAt);
      const updatedAt = stampRaw && !Number.isNaN(Date.parse(stampRaw)) ? stampRaw
        : fallbackStamp && !Number.isNaN(Date.parse(fallbackStamp)) ? fallbackStamp : nowIso();
      return { kind: 'progress', label, status: 'running', updatedAt, progressSource: raw.progressSource };
    }
    return undefined;
  }

  /** Newer of two ISO stamps (either may be empty/invalid); empty when neither parses. */
  private newerStamp(a: string, b: string): string {
    if (!a) return b;
    if (!b) return a;
    const ta = Date.parse(a);
    const tb = Date.parse(b);
    if (Number.isNaN(ta)) return b;
    if (Number.isNaN(tb)) return a;
    return tb > ta ? b : a;
  }

  /** Prepend the progress entry (newest) while keeping the 5-entry bound. */
  private recentWithProgress(recent: AgentActivity[] | undefined, progress: AgentActivity | undefined): AgentActivity[] | undefined {
    if (!progress) return recent;
    return [progress, ...(recent ?? [])].slice(0, MAX_RECENT_ACTIVITIES);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  invalidate(): void {
    this.snapshotCache = undefined;
    this.snapshotGeneration++;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A broken stream listener never blocks the mutation that woke it.
      }
    }
  }

  private readRevisionFromDb(): number {
    const row = this.database().prepare('SELECT value FROM huddle_meta WHERE key=?').get('revision') as { value: string } | undefined;
    const parsed = Number(row?.value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
  }

  private setRevisionFloor(next: number): number {
    if (!Number.isFinite(next) || next < 0) return this.revisionCache ?? 0;
    const value = Math.trunc(next);
    if (this.revisionCache === undefined || value > this.revisionCache) {
      this.revisionCache = value;
    }
    return this.revisionCache;
  }

  private revision(): number {
    if (this.closed) return this.revisionCache ?? 0;
    if (this.canUseRustStorage()) return this.revisionCache ?? 0;
    return this.setRevisionFloor(this.readRevisionFromDb());
  }

  private bumpRevision(): number {
    const next = this.transaction(() => {
      const value = this.readRevisionFromDb() + 1;
      this.database()
        .prepare('INSERT INTO huddle_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('revision', String(value));
      return value;
    });
    return this.setRevisionFloor(next);
  }

  private transaction<T>(operation: () => T): T {
    return runSqliteWriteSync('agentBus.transaction', () => {
      const db = this.database();
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = operation();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Already rolled back by a failed COMMIT; the original error wins.
        }
        throw error;
      }
    });
  }

  private async source<T>(name: string, load: () => Promise<T> | T, fallback: T, maxStaleMs: number): Promise<T> {
    try {
      const value = await load();
      this.lastGood.set(name, { at: Date.now(), value });
      return value;
    } catch {
      const cached = this.lastGood.get(name);
      if (cached && Date.now() - cached.at <= maxStaleMs) return cached.value as T;
      return fallback;
    }
  }

  private loadMe(): AgentMeRow[] {
    try {
      const rows = this.database().prepare('SELECT agentId,sessionId,participantId,name,charter FROM huddle_me').all() as unknown as AgentMeRow[];
      this.rememberMeRows(rows);
      return rows;
    } catch { return []; }
  }

  private rememberMeRows(rows: AgentMeRow[]): void {
    this.meCache = rows;
  }

  private rememberMeRow(row: AgentMeRow | undefined): void {
    if (!row) return;
    this.meCache = [...this.meCache.filter((item) => item.agentId !== row.agentId), row];
  }

  private rememberMeWrite(agentId: string, sessionId: string, participantId: string | null | undefined, name: string | null, charter: string | null): void {
    const existing = this.meCache.find((row) => row.agentId === agentId);
    this.rememberMeRow({
      agentId,
      sessionId: existing?.sessionId ?? sessionId,
      participantId: existing?.participantId ?? participantId ?? null,
      name,
      charter,
    });
  }

  private meFor(rows: AgentMeRow[], ...keys: Array<string | undefined>): AgentMeRow | undefined {
    const wanted = keys.filter(Boolean) as string[];
    if (!wanted.length) return undefined;
    return rows.find((row) => wanted.includes(row.agentId)
      || (row.sessionId !== null && wanted.includes(row.sessionId))
      || (row.participantId !== null && wanted.includes(row.participantId)));
  }

  private loadRoles(): Map<string, string | null> {
    const rows = this.database().prepare('SELECT agentId, role FROM huddle_roles').all() as { agentId: string; role: string | null }[];
    return new Map(rows.map((row) => [row.agentId, row.role]));
  }

  private async groupsForMutation(): Promise<HuddleGroupRow[]> {
    if (!this.canUseRustStorage()) return this.loadGroups();
    await this.ensureSchema();
    const rows = await rustRead<{groups:HuddleGroupRow[]}>('huddle_bus',{file:this.file,mode:'groups'});
    if (!rows || !Array.isArray(rows.groups)) throw new HuddleError(503, '协作组暂不可用，请重试');
    return rows.groups;
  }

  private loadGroups(): HuddleGroupRow[] {
    const rows = this.database().prepare('SELECT * FROM huddle_groups ORDER BY createdAt, groupId').all() as {
      groupId: string;
      title: string;
      status: string;
      memberAgentIds: string;
      grantLinks: string;
      requestId: string | null;
      createdAt: string;
      updatedAt: string;
    }[];
    return rows.map((row) => ({
      groupId: row.groupId,
      title: row.title,
      status: row.status,
      memberAgentIds: JSON.parse(row.memberAgentIds) as string[],
      grantLinks: JSON.parse(row.grantLinks || '[]') as HuddleGroupRow['grantLinks'],
      requestId: row.requestId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  private saveGroup(group: HuddleGroupRow): void {
    this.database()
      .prepare(
        `INSERT INTO huddle_groups(groupId,title,status,memberAgentIds,grantLinks,requestId,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(groupId) DO UPDATE SET title=excluded.title,status=excluded.status,memberAgentIds=excluded.memberAgentIds,
           grantLinks=excluded.grantLinks,updatedAt=excluded.updatedAt`,
      )
      .run(
        group.groupId,
        group.title,
        group.status,
        JSON.stringify(group.memberAgentIds),
        JSON.stringify(group.grantLinks),
        group.requestId,
        group.createdAt,
        group.updatedAt,
      );
  }

  private insertEvent(
    db: DatabaseSync,
    event: Omit<HuddleEventRow, 'seq'>,
  ): void {
    db.prepare(
      `INSERT INTO huddle_events(id,groupId,kind,fromAgentId,toAgentId,text,generation,clientRequestId,peerMessageId,createdAt)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      event.id,
      event.groupId,
      event.kind,
      event.fromAgentId,
      event.toAgentId,
      bound(event.text, TEXT_LIMIT),
      event.generation,
      event.clientRequestId,
      event.peerMessageId,
      event.createdAt,
    );
  }

  private async insertEventWithRevision(
    event: Omit<HuddleEventRow, 'seq'>,
    conflictMessage: string,
    recoverLocalConflict?: () => HuddleEventRow,
  ): Promise<{ duplicate: boolean; event?: HuddleEventRow }> {
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      let res: { duplicate: boolean; event?: HuddleEventRow; revision?: number };
      try {
        res = await this.getBusWriter().busWrite<{ duplicate: boolean; event?: HuddleEventRow; revision?: number }>({
          op: 'busWrite',
          action: 'insertEvent',
          event,
          conflictMessage,
        });
      } catch (error) {
        this.busWriteError(error);
      }
      if (res.duplicate && res.event) return { duplicate: true, event: res.event };
      if (typeof res.revision === 'number') this.setRevisionFloor(res.revision);
      return { duplicate: false };
    }
    try {
      this.transaction(() => this.insertEvent(this.database(), event));
    } catch (error) {
      if (!recoverLocalConflict) throw error;
      return { duplicate: true, event: recoverLocalConflict() };
    }
    this.bumpRevision();
    return { duplicate: false };
  }

  private loadMemberships(groupId: string): MembershipInterval[] {
    return this.database()
      .prepare('SELECT agentId,participantId,kind,parentId,projectPath,joinedAt,leftAt FROM huddle_memberships WHERE groupId=? ORDER BY joinedAt, agentId')
      .all(groupId) as unknown as MembershipInterval[];
  }

  private addMembership(groupId: string, participant: ParticipantInfo, stamp: string): void {
    this.database()
      .prepare('INSERT INTO huddle_memberships(groupId,agentId,participantId,kind,parentId,projectPath,joinedAt,leftAt) VALUES(?,?,?,?,?,?,?,NULL)')
      .run(groupId, participant.agentId, participant.participantId || '', participant.kind || '', participant.parentId || '', participant.projectPath || '', stamp);
  }

  private closeMemberships(groupId: string, agentIds: string[], stamp: string): void {
    for (const agentId of agentIds) {
      this.database().prepare('UPDATE huddle_memberships SET leftAt=? WHERE groupId=? AND agentId=? AND leftAt IS NULL').run(stamp, groupId, agentId);
    }
  }

  private hasTable(name: string): boolean {
    try {
      return Boolean(this.database().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    } catch {
      return false;
    }
  }

  /** Sort key of a timeline event id in either source table (shared (createdAt,id) order). */
  private eventSortKey(groupId: string, eventId: string): { createdAt: string; id: string } | undefined {
    const stored = this.database().prepare('SELECT createdAt,id FROM huddle_events WHERE id=? AND groupId=?').get(eventId, groupId) as { createdAt: string; id: string } | undefined;
    if (stored) return stored;
    if (!this.hasTable('peer_messages')) return undefined;
    return this.database().prepare('SELECT createdAt,id FROM peer_messages WHERE id=?').get(eventId) as { createdAt: string; id: string } | undefined;
  }

  private async resolveEventBoundary(groupId: string, eventId: string): Promise<{ createdAt: string; id: string } | undefined> {
    if (!this.canUseRustStorage()) {
      const stored = this.eventSortKey(groupId, eventId);
      if (stored) return stored;
    }
    // Workflow peer ids are peer_messages ids in production, but the port
    // is the authority for run mapping, so fall back to it when the row is
    // not in the local table view (e.g. an older gateway's run scope).
    if (groupId.startsWith('workflow:') && this.port.workflowMessages && this.port.workflowRuns) {
      const runId = groupId.slice('workflow:'.length);
      const runs = await this.source('workflowRuns', () => this.port.workflowRuns!(), [] as WorkflowRunSummary[], 30_000);
      if (runs.some((run) => run.runId === runId)) {
        const row = (await this.port.workflowMessages(runId, 200)).find((item) => item.id === eventId);
        if (row) return { createdAt: row.createdAt, id: row.id };
      }
    }
    return undefined;
  }

  /** Latest stored timeline rows strictly before the boundary key, newest first. */
  private storedEventsBefore(groupId: string, boundary: { createdAt: string; id: string } | undefined, limit: number): HuddleEventRow[] {
    const bounded = Math.max(1, Math.min(1000, limit));
    if (!boundary) {
      return this.database()
        .prepare('SELECT * FROM huddle_events WHERE groupId=? ORDER BY createdAt DESC, id DESC LIMIT ?')
        .all(groupId, bounded) as unknown as HuddleEventRow[];
    }
    return this.database()
      .prepare('SELECT * FROM huddle_events WHERE groupId=? AND (createdAt<? OR (createdAt=? AND id<?)) ORDER BY createdAt DESC, id DESC LIMIT ?')
      .all(groupId, boundary.createdAt, boundary.createdAt, boundary.id, bounded) as unknown as HuddleEventRow[];
  }

  private mirroredPeerIds(groupId: string): Set<string> {
    const rows = this.database().prepare('SELECT peerMessageId FROM huddle_events WHERE groupId=? AND peerMessageId IS NOT NULL').all(groupId) as { peerMessageId: string }[];
    return new Set(rows.map((row) => row.peerMessageId));
  }

  private async mirroredPeerIdsAsync(groupId: string): Promise<Set<string>> {
    if (!this.canUseRustStorage()) return this.mirroredPeerIds(groupId);
    await this.ensureSchema();
    const native = await rustRead<{ mirroredPeerIds?: string[] }>('huddle_bus', {
      file: this.file, mode: 'group_events', groupId, limit: 1,
    }).catch(() => undefined);
    if (native && Array.isArray(native.mirroredPeerIds)) return new Set(native.mirroredPeerIds);
    const backup = await this.busRead<{ mirroredPeerIds?: string[] }>({
      action: 'groupEvents', groupId, limit: 1,
    }).catch(() => undefined);
    if (!Array.isArray(backup?.mirroredPeerIds)) throw new HuddleError(503, '协作组暂不可用，请重试');
    return new Set(backup.mirroredPeerIds);
  }

  private findEventByClientRequest(groupId: string, clientRequestId: string): HuddleEventRow | undefined {
    return this.database()
      .prepare('SELECT * FROM huddle_events WHERE groupId=? AND clientRequestId=?')
      .get(groupId, clientRequestId) as HuddleEventRow | undefined;
  }

  /**
   * Idempotency replay lookup off the production path: file-backed buses
   * read through the Rust `event_by_request` mode (single indexed row, no
   * synchronous host read); `:memory:` buses keep the local table lookup.
   * A failed native read is a 503, never a silent local fallback, so a
   * replay verdict is never taken from a stale second source.
   */
  private async findEventByClientRequestAsync(groupId: string, clientRequestId: string): Promise<HuddleEventRow | undefined> {
    if (!this.canUseRustStorage()) return this.findEventByClientRequest(groupId, clientRequestId);
    await this.ensureSchema();
    const res = await rustRead<{ event?: HuddleEventRow | null }>('huddle_bus', {
      file: this.file, mode: 'event_by_request', groupId, clientRequestId,
    });
    if (!res || !('event' in res)) throw new HuddleError(503, '协作组暂不可用，请重试');
    return res.event ?? undefined;
  }

  /** Single `huddle_me` row for any identity key, via the Rust `me` mode. */
  private async meRowFor(...keys: Array<string | undefined>): Promise<AgentMeRow | undefined> {
    if (!this.canUseRustStorage()) return this.meFor(this.loadMe(), ...keys);
    const wanted = keys.filter(Boolean) as string[];
    if (!wanted.length) return undefined;
    await this.ensureSchema();
    const res = await rustRead<{ row?: AgentMeRow | null }>('huddle_bus', {
      file: this.file, mode: 'me', keys: wanted,
    });
    if (!res || !('row' in res)) throw new HuddleError(503, '协作组暂不可用，请重试');
    const row = res.row ?? undefined;
    this.rememberMeRow(row);
    return row;
  }

  // ---- Participant resolution -------------------------------------------

  private rememberParticipant(info: ParticipantInfo | undefined): ParticipantInfo | undefined {
    if (info?.agentId) this.participants.set(info.agentId, info);
    return info;
  }

  private async resolveAgent(agentId: string, purpose?: 'join' | 'inspect'): Promise<ParticipantInfo | undefined> {
    if (this.port.resolveAgent) {
      const resolved = await this.port.resolveAgent(agentId, purpose);
      if (resolved) return purpose === 'inspect' ? resolved : this.rememberParticipant({ ...resolved, agentId: resolved.agentId || agentId });
    }
    return this.participants.get(agentId);
  }

  // ---- Snapshot -----------------------------------------------------------

  async snapshot(force = false): Promise<HuddleSnapshot> {
    const ttl = this.options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
    // One shared build per generation, however many callers (mutations,
    // several SSE streams) ask at once. A build started before the latest
    // invalidation is never handed to a post-invalidation caller: the loop
    // waits for it, then rebuilds against the new generation.
    for (;;) {
      if (!force && this.snapshotCache && Date.now() - this.snapshotCache.at < ttl) return this.snapshotCache.value;
      if (this.snapshotInflight) {
        const inflight = this.snapshotInflight;
        await inflight.promise.catch(() => undefined);
        if (this.snapshotInflight === inflight) this.snapshotInflight = undefined;
        if (this.snapshotCache?.generation === this.snapshotGeneration) return this.snapshotCache.value;
        continue;
      }
      const generation = this.snapshotGeneration;
      const promise = this.buildSnapshot(generation).then((value) => {
        if (generation === this.snapshotGeneration) {
          this.snapshotCache = { at: Date.now(), generation, value };
        }
        return value;
      });
      this.snapshotInflight = { generation, promise };
      try {
        return await promise;
      } finally {
        if (this.snapshotInflight?.promise === promise) this.snapshotInflight = undefined;
      }
    }
  }

  private canUseRustStorage(): boolean {
    return !this.closed && Boolean(this.file) && this.file !== ':memory:';
  }

  private getBusWriter(): HuddleMailWriter {
    return (this.busWriter ??= new HuddleMailWriter(this.file));
  }

  // Read-only queries on the existing Bus write pipe, used only when the
  // dedicated reader fails on a file-backed bus. They run the same Rust
  // projections on the writer connection: no extra scan, no write replay.
  private busRead<T>(input: { action: 'snapshot' | 'groupEvents' | 'roomTasks' | 'blindRounds' | 'seatPolicies' | 'roomProposals' | 'approvalRules' | 'matchApprovalRule'; [key: string]: unknown }): Promise<T> {
    return this.getBusWriter().busWrite<T>({ op: 'busWrite', ...input });
  }

  private isConfirmedRollback(error: unknown): boolean {
    return error instanceof HuddleError || typeof (error as { statusCode?: unknown })?.statusCode === 'number';
  }

  private busWriteError(error: unknown): never {
    if (error instanceof HuddleError) throw error;
    const status = (error as { statusCode?: unknown })?.statusCode;
    if (typeof status === 'number' && error instanceof Error) {
      throw new HuddleError(status, error.message);
    }
    throw error;
  }

  private async readBusSnapshot(): Promise<{ revision?: number; roles: Map<string, string | null>; meRows: AgentMeRow[]; huddleRows: HuddleGroupRow[] } | undefined> {
    if (!this.canUseRustStorage()) return undefined;
    await this.ensureSchema();
    const meAtStart = this.meCache;
    type NativeSnapshot = {
      revision?: number;
      roles?: Record<string, string | null>;
      me?: AgentMeRow[];
      groups?: HuddleGroupRow[];
    };
    const parse = (native: NativeSnapshot | undefined) => {
      if (!native || !native.roles || !Array.isArray(native.me) || !Array.isArray(native.groups)) return undefined;
      // A concurrent huddle_me write may have refreshed the directory already.
      if (this.meCache === meAtStart) this.rememberMeRows(native.me);
      return {
        revision: typeof native.revision === 'number' && Number.isFinite(native.revision) && native.revision >= 0 ? Math.trunc(native.revision) : undefined,
        roles: new Map(Object.entries(native.roles)),
        meRows: native.me,
        huddleRows: native.groups,
      };
    };
    const native = await rustRead<NativeSnapshot>('huddle_bus', { file: this.file, mode: 'snapshot' }).catch(() => undefined);
    const parsed = parse(native);
    if (parsed) return parsed;
    // Reader pipe failed or answered malformed: one retry on the write
    // pipe. A second failure is a loud 503, never a synchronous table scan
    // or a fabricated empty snapshot.
    const backup = await this.busRead<NativeSnapshot>({ action: 'snapshot' }).catch(() => undefined);
    const backupParsed = parse(backup);
    if (backupParsed) return backupParsed;
    throw new HuddleError(503, '协作组暂不可用，请重试');
  }

  private async buildSnapshot(generation = this.snapshotGeneration): Promise<HuddleSnapshot> {
    const [runs, batches, live, rawPending, mail, busState] = await Promise.all([
      this.port.workflowRuns
        ? this.source('workflowRuns', () => this.port.workflowRuns!(), [] as WorkflowRunSummary[], 30_000)
        : Promise.resolve([] as WorkflowRunSummary[]),
      this.port.batchGroups
        ? this.source('batchGroups', () => this.port.batchGroups!(), [] as HuddleBatchGroupSummary[], 30_000)
        : Promise.resolve([] as HuddleBatchGroupSummary[]),
      this.port.liveAgents
        ? this.source('liveAgents', () => this.port.liveAgents!(), [] as LiveAgentSource[], 10_000)
        : Promise.resolve([] as LiveAgentSource[]),
      this.port.pendingInteractions
        ? this.source('pendingInteractions', () => this.port.pendingInteractions!(), [] as RawPendingInteraction[], 10_000)
        : Promise.resolve([] as RawPendingInteraction[]),
      this.port.externalMailPreviews
        ? this.source('externalMailPreviews', () => this.port.externalMailPreviews!(), [] as {sessionId:string|null;workspace:string;preview:string}[], 10_000)
        : Promise.resolve([] as {sessionId:string|null;workspace:string;preview:string}[]),
      this.readBusSnapshot(),
    ]);

    const roles = busState ? busState.roles : this.loadRoles();
    const meRows = busState ? busState.meRows : this.loadMe();
    const huddleRows = busState ? busState.huddleRows : this.loadGroups().filter((group) => group.status === 'active');
    const huddleByAgent = new Map<string, string>();
    for (const group of huddleRows) for (const member of group.memberAgentIds) huddleByAgent.set(member, group.groupId);

    const pendingByAgent = new Map<string, { count: number; earliest: string }>();
    for (const item of rawPending.slice(0, MAX_PENDING)) {
      const existing = pendingByAgent.get(item.agentId);
      if (!existing) pendingByAgent.set(item.agentId, { count: 1, earliest: item.createdAt });
      else {
        existing.count++;
        if (item.createdAt < existing.earliest) existing.earliest = item.createdAt;
      }
    }

    const agents = new Map<string, AgentNode>();
    const bySession = new Map<string, string>();
    const groups: WorkGroup[] = [];
    // Ordered (active + retained terminal) members per workflow/batch group,
    // group workspaces for collaboration projection, and host-resolved
    // lease-conflict hints keyed by agentId.
    const orderedByGroup = new Map<string, AgentNode[]>();
    const groupWorkspace = new Map<string, string>();
    const conflictHints = new Map<string, { blockedBy?: string; leaseId?: string; path?: string }>();
    const noteConflictHint = (agentId: string, source: { blockedBy?: string; blockedByLeaseId?: string; conflictPath?: string }) => {
      if (source.blockedBy || source.blockedByLeaseId || source.conflictPath) {
        conflictHints.set(agentId, { blockedBy: source.blockedBy, leaseId: source.blockedByLeaseId, path: source.conflictPath });
      }
    };
    const waitingReasonFor = (status: AgentStatus, rawLower: string, explicit: unknown): WaitingReason | undefined => {
      const valid = validWaitingReason(explicit);
      if (valid) return valid;
      if (status === 'waiting_approval') return 'waiting_approval';
      if (status === 'waiting_lease') return rawLower === 'queued' ? 'queued' : 'waiting_lease';
      return undefined;
    };
    const countStep = (steps: WorkGroupSteps, node: { terminalState?: TerminalState; waitingReason?: WaitingReason; status: AgentStatus }) => {
      if (node.terminalState === 'completed') steps.done++;
      else if (node.terminalState === 'failed' || node.terminalState === 'interrupted') steps.failed++;
      else if (node.terminalState === 'skipped') { /* total only, as before */ }
      else if (node.waitingReason === 'queued') steps.queued++;
      else if (node.waitingReason) steps.waiting++;
      else if (node.status === 'error') steps.failed++;
      else if (node.status === 'running') steps.running++;
      else if (node.status === 'waiting_approval' || node.status === 'waiting_lease') steps.waiting++;
    };

    // Workflow groups first: a running workflow node keeps its workflow
    // affiliation even if a stale Huddle row still names it. Terminal nodes
    // are retained in `members` (terminalState set, capped) for visibility
    // but stay out of `memberAgentIds`/`agents`, so every active-only
    // consumer (solo dedup, counts, discovery, addressing) is unchanged.
    for (const run of runs.slice(0, MAX_RUNS)) {
      const groupId = workflowGroupId(run.runId);
      const ordered: AgentNode[] = [];
      const steps: WorkGroupSteps = { done: 0, total: run.nodes.length, running: 0, waiting: 0, failed: 0, queued: 0 };
      groupWorkspace.set(groupId, run.projectPath);
      for (const node of run.nodes) {
        const rawLower = String(node.status || '').toLowerCase();
        const terminalState = terminalStateOf(node.status);
        let status = rawLower === 'queued' ? 'waiting_lease' : mapRawStatus(node.status);
        const agentId = node.threadId || workflowAgentId(run.runId, node.nodeId);
        const pending = node.threadId ? pendingByAgent.get(node.threadId) : undefined;
        if (!terminalState && pending && status === 'running') status = 'waiting_approval';
        const waitingReason = terminalState ? undefined : waitingReasonFor(status, rawLower, node.waitingReason);
        countStep(steps, { terminalState, waitingReason, status });
        noteConflictHint(agentId, node);
        const hot = this.hotFor(node.threadId, agentId);
        const progress = this.progressActivityOf([node.threadId, agentId], status, terminalState, hot?.activity?.updatedAt || run.updatedAt || run.createdAt || '');
        const recentActivities = this.recentWithProgress(this.recentActivitiesOf(hot), progress);
        const hotFiles = hot ? projectFiles(hot.files, run.projectPath) : undefined;
        const changedFiles = projectFiles(node.changedFiles ?? node.files ?? [], run.projectPath) || hotFiles;
        const resultSummary = bound(node.resultSummary || node.result || node.error, SUMMARY_LIMIT);
        const dependsOn = sanitizeDependsOn(node.dependsOn);
        const endedAt = terminalState ? (node.endedAt || null) : null;
        const durationMs = durationMsOf(node.startedAt, endedAt || node.endedAt, node.durationMs);
        const me = this.meFor(meRows, agentId, node.threadId || undefined);
        const doingParts = this.doingOf(terminalState ? undefined : hot, progress);
        const agent: AgentNode = {
          agentId,
          ...(node.threadId ? { sessionId: node.threadId } : {}),
          harness: harnessOfModel(node.model),
          workspace: run.projectPath,
          projectName: projectNameOf(run.projectPath),
          model: hot?.model || node.model,
          role: roles.get(agentId) ?? null,
          currentTask: bound(node.title, TASK_LIMIT) || null,
          status,
          availableActions: [],
          groupId,
          startedAt: hot?.startedAt || node.startedAt || null,
          waitingSince: terminalState ? null
            : status === 'waiting_approval' ? (pending?.earliest || node.waitingSince || node.startedAt || null)
            : waitingReason === 'queued' ? (node.waitingSince || node.startedAt || run.createdAt || null)
            : waitingReason === 'waiting_dependency' ? (node.waitingSince || node.startedAt || null)
            : (node.waitingSince || null),
          updatedAt: terminalState ? (endedAt || run.updatedAt || run.createdAt) : this.newerStamp(run.updatedAt || node.endedAt || run.createdAt || '', this.newerStamp(hot?.activity?.updatedAt || '', recentActivities?.[0]?.updatedAt || '')),
          ...((me?.name || bound(node.name || node.title, TASK_LIMIT)) ? { name: me?.name || bound(node.name || node.title, TASK_LIMIT) } : {}),
          ...(me?.charter ? { charter: me.charter } : {}),
          ...(doingParts.doing ? { doing: doingParts.doing, ...(doingParts.doingSource ? { doingSource: doingParts.doingSource } : {}) } : {}),
          ...(hot?.effort || sanitizeEffort(node.effort) ? { effort: hot?.effort || sanitizeEffort(node.effort) } : {}),
          ...(hot?.activity ? { activity: { ...hot.activity } } : {}),
          ...(recentActivities ? { recentActivities } : {}),
          ...(changedFiles ? { files: changedFiles, changedFiles } : {}),
          initiator: { kind: 'workflow', label: bound(run.title || run.goal || run.workflowId, TITLE_LIMIT) || run.workflowId },
          ...(waitingReason ? { waitingReason } : {}),
          ...(dependsOn ? { dependsOn } : {}),
          ...(bound(node.dependencyMode, 32) ? { dependencyMode: bound(node.dependencyMode, 32) } : {}),
          ...(node.queuePosition !== undefined && Number.isFinite(node.queuePosition) && node.queuePosition >= 0 ? { queuePosition: Math.floor(node.queuePosition) } : {}),
          ...(terminalState ? { terminalState, endedAt, ...(resultSummary ? { resultSummary } : {}), ...(durationMs !== undefined ? { durationMs } : {}) } : {}),
        };
        ordered.push(agent);
        if (terminalState) continue;
        agents.set(agentId, agent);
        if (node.threadId) bySession.set(node.threadId, agentId);
        this.rememberParticipant({
          agentId,
          participantId: node.threadId ? this.participants.get(agentId)?.participantId || agentId : agentId,
          childId: node.threadId || undefined,
          sessionId: node.threadId || undefined,
          projectPath: run.projectPath,
          model: node.model,
          harness: agent.harness,
          workflowRunId: run.runId,
          workflowNodeId: node.nodeId,
          kind: 'task',
          parentId: `workflow-run:${run.runId}`,
        });
      }
      const members = trimTerminalMembers(ordered);
      orderedByGroup.set(groupId, members);
      const active = members.filter((member) => !member.terminalState);
      const waiting = run.status === 'waiting_approval' || active.some((member) => member.status === 'waiting_approval');
      groups.push({
        groupId,
        kind: 'workflow',
        title: bound(run.title || run.goal || run.workflowId, TITLE_LIMIT) || run.workflowId,
        status: waiting ? 'waiting_approval' : run.status || 'running',
        memberAgentIds: active.map((member) => member.agentId),
        members,
        grantIds: [],
        steps,
        updatedAt: run.updatedAt || run.createdAt,
      });
    }

    // Conversation batches share the workflow topology: `batch:<batchId>`
    // groups with the same terminal retention, steps and solo dedup.
    for (const batch of batches.slice(0, MAX_BATCH_GROUPS)) {
      const batchId = bound(batch.batchId, 256);
      if (!batchId || groups.some((group) => group.groupId === batchGroupId(batchId))) continue;
      const groupId = batchGroupId(batchId);
      const groupWs = batch.projectPath || batch.members.find((member) => member.workspace)?.workspace || '';
      groupWorkspace.set(groupId, groupWs);
      const ordered: AgentNode[] = [];
      const steps: WorkGroupSteps = { done: 0, total: batch.members.length, running: 0, waiting: 0, failed: 0, queued: 0 };
      for (let index = 0; index < batch.members.length; index++) {
        const member = batch.members[index];
        const rawLower = String(member.status || '').toLowerCase();
        const terminalState = terminalStateOf(member.status);
        let status = rawLower === 'queued' ? 'waiting_lease' : mapRawStatus(member.status);
        const sessionId = member.sessionId || member.childId || undefined;
        const agentId = member.agentId || sessionId || batchAgentId(batchId, member.taskId || String(member.ordinal ?? index));
        const pending = pendingByAgent.get(agentId) || (sessionId ? pendingByAgent.get(sessionId) : undefined);
        if (!terminalState && pending && status === 'running') status = 'waiting_approval';
        const waitingReason = terminalState ? undefined : waitingReasonFor(status, rawLower, member.waitingReason);
        countStep(steps, { terminalState, waitingReason, status });
        noteConflictHint(agentId, member);
        if (index >= MAX_BATCH_MEMBERS) continue;
        const workspace = member.workspace || groupWs;
        const hot = this.hotFor(sessionId, agentId, member.childId);
        const progress = this.progressActivityOf([sessionId, member.childId, agentId], status, terminalState, hot?.activity?.updatedAt || member.updatedAt || batch.updatedAt || batch.createdAt || '');
        const recentActivities = this.recentWithProgress(this.recentActivitiesOf(hot), progress);
        const hotFiles = hot ? projectFiles(hot.files, workspace) : undefined;
        const changedFiles = projectFiles(member.changedFiles ?? member.files ?? [], workspace) || hotFiles;
        const resultSummary = bound(member.resultSummary || member.result || member.error, SUMMARY_LIMIT);
        const dependsOn = sanitizeDependsOn(member.dependsOn);
        const endedAt = terminalState ? (member.endedAt || null) : null;
        const durationMs = durationMsOf(member.startedAt, endedAt || member.endedAt, member.durationMs);
        const parentId = member.parentId || batch.parentId;
        const me = this.meFor(meRows, agentId, sessionId, member.childId || member.taskId || undefined);
        const doingParts = this.doingOf(terminalState ? undefined : hot, progress);
        const agent: AgentNode = {
          agentId,
          ...(sessionId ? { sessionId } : {}),
          harness: member.harness || harnessOfModel(member.model || ''),
          workspace,
          projectName: projectNameOf(workspace),
          model: hot?.model || member.model || '',
          role: roles.get(agentId) ?? (member.taskId ? roles.get(member.taskId) : undefined) ?? member.role ?? null,
          currentTask: bound(member.currentTask || member.label || member.name, TASK_LIMIT) || null,
          status,
          availableActions: [],
          groupId,
          startedAt: hot?.startedAt || member.startedAt || null,
          waitingSince: terminalState ? null
            : status === 'waiting_approval' ? (pending?.earliest || member.waitingSince || member.startedAt || null)
            : waitingReason === 'queued' ? (member.waitingSince || member.startedAt || batch.createdAt || null)
            : waitingReason === 'waiting_dependency' ? (member.waitingSince || member.startedAt || null)
            : (member.waitingSince || null),
          updatedAt: terminalState ? (endedAt || member.updatedAt || batch.updatedAt || batch.createdAt) : this.newerStamp(member.updatedAt || batch.updatedAt || batch.createdAt || '', this.newerStamp(hot?.activity?.updatedAt || '', recentActivities?.[0]?.updatedAt || '')),
          ...((me?.name || bound(member.name || member.label || member.currentTask, TASK_LIMIT)) ? { name: me?.name || bound(member.name || member.label || member.currentTask, TASK_LIMIT) } : {}),
          ...(me?.charter ? { charter: me.charter } : {}),
          ...(doingParts.doing ? { doing: doingParts.doing, ...(doingParts.doingSource ? { doingSource: doingParts.doingSource } : {}) } : {}),
          ...(hot?.effort || sanitizeEffort(member.effort) ? { effort: hot?.effort || sanitizeEffort(member.effort) } : {}),
          ...(hot?.activity ? { activity: { ...hot.activity } } : {}),
          ...(recentActivities ? { recentActivities } : {}),
          ...(changedFiles ? { files: changedFiles, changedFiles } : {}),
          initiator: initiateFromParent({
            parentId,
            parentTitle: member.parentTitle || batch.parentTitle,
            parentHarness: member.parentHarness || batch.parentHarness,
            selfIds: new Set([agentId, sessionId || '', member.taskId || ''].filter(Boolean)),
          }),
          ...(member.taskId ? { taskId: member.taskId } : {}),
          ...(waitingReason ? { waitingReason } : {}),
          ...(dependsOn ? { dependsOn } : {}),
          ...(bound(member.dependencyMode, 32) ? { dependencyMode: bound(member.dependencyMode, 32) } : {}),
          ...(member.queuePosition !== undefined && Number.isFinite(member.queuePosition) && member.queuePosition >= 0 ? { queuePosition: Math.floor(member.queuePosition) } : {}),
          ...(terminalState ? { terminalState, endedAt, ...(resultSummary ? { resultSummary } : {}), ...(durationMs !== undefined ? { durationMs } : {}) } : {}),
        };
        ordered.push(agent);
        if (terminalState) continue;
        if (agents.has(agentId)) continue;
        agents.set(agentId, agent);
        if (sessionId) bySession.set(sessionId, agentId);
        this.rememberParticipant({
          agentId,
          participantId: member.participantId || member.taskId || agentId,
          childId: member.childId || sessionId,
          sessionId,
          projectPath: workspace,
          model: member.model || undefined,
          harness: agent.harness,
          workflowRunId: null,
          workflowNodeId: null,
          kind: 'task',
          parentId,
          effort: member.effort ?? undefined,
          parentTitle: member.parentTitle || batch.parentTitle || undefined,
          parentHarness: member.parentHarness || batch.parentHarness || undefined,
          batchId,
        });
      }
      const members = trimTerminalMembers(ordered);
      orderedByGroup.set(groupId, members);
      const active = members.filter((member) => !member.terminalState);
      const waiting = batch.status === 'waiting_approval' || active.some((member) => member.status === 'waiting_approval');
      const groupStatus = waiting ? 'waiting_approval'
        : bound(batch.status, 64) || (active.length === 0 && members.length ? (steps.failed ? 'failed' : 'completed') : 'running');
      groups.push({
        groupId,
        kind: 'batch',
        title: bound(batch.title || batchId, TITLE_LIMIT) || batchId,
        status: groupStatus,
        memberAgentIds: active.map((member) => member.agentId),
        members,
        grantIds: [],
        steps,
        updatedAt: batch.updatedAt || batch.createdAt,
      });
    }

    // Live solo / Huddle agents. Workflow- and batch-owned sessions are
    // already in `agents` (keyed by session id), so they can never leak
    // into solo; `batchGroups` is the authority for batch membership.
    for (const source of live.slice(0, MAX_LIVE_AGENTS)) {
      const agentId = source.agentId;
      if (!agentId || agents.has(agentId)) continue;
      if (source.sessionId && bySession.has(source.sessionId)) continue;
      if (source.workflowRunId) continue;
      this.rememberParticipant({
        agentId,
        participantId: source.participantId || agentId,
        childId: source.childId || source.sessionId || agentId,
        sessionId: source.sessionId || agentId,
        projectPath: source.workspace,
        model: source.model || undefined,
        harness: source.harness,
        workflowRunId: source.workflowRunId ?? null,
        workflowNodeId: source.workflowNodeId ?? null,
        kind: source.kind,
        parentId: source.parentId,
        effort: source.effort ?? undefined,
        parentTitle: source.parentTitle ?? undefined,
        parentHarness: source.parentHarness ?? undefined,
        remoteParent: source.remoteParent,
        batchId: source.batchId ?? undefined,
      });
      let status = mapRawStatus(source.status);
      const pending = pendingByAgent.get(agentId);
      if (pending && status === 'running') status = 'waiting_approval';
      const groupId = huddleByAgent.get(agentId) ?? null;
      const hot = this.hotFor(source.sessionId, agentId, source.childId);
      const progress = this.progressActivityOf([source.sessionId, agentId, source.childId], status, undefined, hot?.activity?.updatedAt || source.updatedAt || '');
      const recentActivities = this.recentWithProgress(this.recentActivitiesOf(hot), progress);
      const hotFiles = hot ? projectFiles(hot.files, source.workspace) : undefined;
      const agentName = bound(source.name, TASK_LIMIT);
      const me = this.meFor(meRows, agentId, source.sessionId, source.childId);
      const doingParts = this.doingOf(hot, progress);
      const agentEffort = hot?.effort || sanitizeEffort(source.effort);
      const liveWaitingReason = waitingReasonFor(status, String(source.status || '').toLowerCase(), source.waitingReason);
      const liveDependsOn = sanitizeDependsOn(source.dependsOn);
      const agent: AgentNode = {
        agentId,
        sessionId: source.sessionId || agentId,
        harness: source.harness || harnessOfModel(source.model || ''),
        workspace: source.workspace,
        projectName: projectNameOf(source.workspace),
        model: hot?.model || source.model || '',
        role: roles.get(agentId) ?? source.role ?? null,
        currentTask: bound(source.currentTask || source.name, TASK_LIMIT) || null,
        status,
        availableActions: [],
        groupId,
        startedAt: hot?.startedAt || source.startedAt || null,
        waitingSince:
          status === 'waiting_approval' ? (pending?.earliest || source.waitingSince || null) : (source.waitingSince ?? null),
        updatedAt: this.newerStamp(source.updatedAt || '', this.newerStamp(hot?.activity?.updatedAt || '', recentActivities?.[0]?.updatedAt || '')) || nowIso(),
        ...((me?.name || agentName) ? { name: me?.name || agentName } : {}),
        ...(me?.charter ? { charter: me.charter } : {}),
        ...(doingParts.doing ? { doing: doingParts.doing, ...(doingParts.doingSource ? { doingSource: doingParts.doingSource } : {}) } : {}),
        ...(agentEffort ? { effort: agentEffort } : {}),
        ...(hot?.activity ? { activity: { ...hot.activity } } : {}),
        ...(recentActivities ? { recentActivities } : {}),
        ...(hotFiles ? { files: hotFiles } : {}),
        initiator: initiateFromParent({
          parentId: source.parentId,
          parentTitle: source.parentTitle,
          parentHarness: source.parentHarness,
          remoteParent: source.remoteParent,
          selfIds: new Set([agentId, source.sessionId || '', source.childId || ''].filter(Boolean)),
        }),
        ...(liveWaitingReason ? { waitingReason: liveWaitingReason } : {}),
        ...(liveDependsOn ? { dependsOn: liveDependsOn } : {}),
        ...(bound(source.dependencyMode, 32) ? { dependencyMode: bound(source.dependencyMode, 32) } : {}),
        ...(source.queuePosition !== undefined && Number.isFinite(source.queuePosition) && source.queuePosition >= 0 ? { queuePosition: Math.floor(source.queuePosition) } : {}),
      };
      agents.set(agentId, agent);
      if (agent.sessionId) bySession.set(agent.sessionId, agentId);
    }

    for (const row of huddleRows) {
      groups.push({
        groupId: row.groupId,
        kind: 'huddle',
        title: row.title,
        status: row.status,
        memberAgentIds: [...row.memberAgentIds],
        members: row.memberAgentIds.flatMap((id) => {
          const agent = agents.get(id);
          return agent ? [{ ...agent, groupId: row.groupId }] : [];
        }),
        grantIds: row.grantLinks.filter((link) => link.active !== false).map((link) => link.grantId),
        updatedAt: row.updatedAt,
      });
      for (const id of row.memberAgentIds) {
        const agent = agents.get(id);
        if (agent) agent.groupId = row.groupId;
      }
    }

    const soloAgents = [...agents.values()].filter((agent) => !agent.groupId);
    // Members embedded in workflow/batch groups carry their group id
    // already; keep the copies in `groups` in sync with the canonical map
    // while preserving retained terminal nodes in their original order.
    for (const group of groups) {
      if (group.kind !== 'workflow' && group.kind !== 'batch') continue;
      const ordered = orderedByGroup.get(group.groupId) || group.members;
      group.members = ordered.flatMap((member) => {
        if (member.terminalState) return [member];
        const agent = agents.get(member.agentId);
        return agent ? [agent] : [];
      });
    }

    await this.attachCollaborationProjection(groups, agents, groupWorkspace, conflictHints);

    // Realtime capability projection: every projected node (solo, group
    // copies and retained terminal members alike) carries an explicit
    // availableActions list from the same probe the action endpoint
    // re-derives at operation time. No agentAction port = all empty.
    const seenNodes = new Set<AgentNode>();
    for (const node of [...soloAgents, ...groups.flatMap((group) => group.members)]) {
      if (seenNodes.has(node)) continue;
      seenNodes.add(node);
      node.availableActions = await this.availableActionsFor(this.capabilityCtxOf(node));
    }

    const pendingInteractions: PendingInteraction[] = rawPending.slice(0, MAX_PENDING).map((item) => {
      const agent = agents.get(item.agentId) || (bySession.get(item.agentId) ? agents.get(bySession.get(item.agentId)!) : undefined);
      return {
        requestId: item.requestId,
        kind: item.kind,
        agentId: item.agentId,
        groupId: agent?.groupId ?? huddleByAgent.get(item.agentId) ?? null,
        projectName: item.projectName || agent?.projectName || '',
        summary: bound(item.summary, SUMMARY_LIMIT),
        createdAt: item.createdAt,
        ...(item.kind === 'question' && item.questions !== undefined ? { questions: item.questions } : {}),
      };
    });

    const running = [...agents.values()].filter(
      (agent) => agent.status === 'running' || agent.status === 'waiting_approval' || agent.status === 'waiting_lease',
    ).length;

    if(mail.length){
      for(const agent of [...soloAgents,...groups.flatMap(g=>g.members)]){
        if(!agent.sessionId||agent.terminalState)continue;
        const lines=mail.filter(row=>row.sessionId===agent.sessionId&&pathKey(row.workspace)===pathKey(agent.workspace)).slice(0,3).reverse();
        if(lines.length)agent.externalMail=lines.map(row=>row.preview);
      }
    }
    const snapshotRevision = busState?.revision !== undefined
      ? this.setRevisionFloor(busState.revision)
      : this.revision();
    const draft: HuddleSnapshot = {
      revision: snapshotRevision,
      groups,
      soloAgents,
      pendingInteractions,
      counts: { running, pendingInteractions: pendingInteractions.length },
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ groups, soloAgents, pendingInteractions }))
      .digest('hex');
    if (generation === this.snapshotGeneration && fingerprint !== this.lastFingerprint) {
      const first = !this.lastFingerprint;
      this.lastFingerprint = fingerprint;
      if (!first) {
        if (this.canUseRustStorage()) {
          try {
            const res = await this.getBusWriter().busWrite<{ revision: number }>({
              op: 'busWrite',
              action: 'bumpRevision',
            });
            if (typeof res.revision === 'number') draft.revision = this.setRevisionFloor(res.revision);
          } catch {
            // An unconfirmed bump must never replay through TS SQLite.
          }
        } else {
          draft.revision = this.bumpRevision();
        }
      }
    }
    // Keep the discovery registry topped up from the same sources the
    // snapshot projects (gateway restart re-report rides this path: the
    // first snapshot after boot re-registers every live agent).
    try { this.refreshRegistryFromSnapshot(draft); } catch { /* registry is best-effort */ }
    return draft;
  }

  /**
   * Project active write leases and latest shared artifacts into groups
   * and nodes. Group scopes: batch → `batch:<batchId>` (batchScopeKey);
   * workflow → `workflow:<runId>` plus its project scope; manual Huddle →
   * its own group id. Holder matching (task/session/participant ids)
   * additionally attaches a node's own leases regardless of scope, which
   * also covers solo agents. No source configured = fields stay absent.
   */
  private async attachCollaborationProjection(
    groups: WorkGroup[],
    agents: Map<string, AgentNode>,
    groupWorkspace: Map<string, string>,
    conflictHints: Map<string, { blockedBy?: string; leaseId?: string; path?: string }>,
  ): Promise<void> {
    const leaseSource = this.port.writeLeases;
    const artifactSource = this.port.artifactSummaries;
    if (!leaseSource && !artifactSource) return;
    const scopesOf = (group: WorkGroup): string[] => {
      if (group.kind === 'batch') return [batchScopeKey(group.groupId.slice('batch:'.length))];
      const scopes = [group.groupId];
      if (group.kind === 'workflow') {
        const workspace = groupWorkspace.get(group.groupId) || '';
        if (workspace) {
          try { scopes.push(projectScopeKey(workspace)); } catch { /* unresolvable workspace: workflow scope only */ }
        }
      }
      return scopes;
    };
    const allScopes = [...new Set(groups.flatMap((group) => scopesOf(group)))];
    let leases: CollaborationLeaseInput[] = [];
    if (leaseSource) {
      const src = leaseSource;
      leases = await this.source('writeLeases', async () => {
        if (typeof src === 'function') return [...(await src())];
        if (!allScopes.length) return [...src.listActive()];
        if (typeof src.listActiveScopes === 'function') return [...src.listActiveScopes(allScopes)];
        const out: CollaborationLeaseInput[] = [];
        for (const scope of allScopes) out.push(...src.listActive(scope));
        return out;
      }, [] as CollaborationLeaseInput[], 10_000);
      leases = leases.slice(0, 512);
    }
    const artifactsByScope = new Map<string, CollaborationArtifactInput[]>();
    if (artifactSource && allScopes.length) {
      const src = artifactSource;
      if (typeof src !== 'function' && typeof src.listLatestScopesAsync === 'function') {
        const batched = await this.source('artifacts:batch', () => src.listLatestScopesAsync!(allScopes, MAX_GROUP_ARTIFACTS), {} as Record<string, readonly CollaborationArtifactInput[]>, 10_000);
        for (const scope of allScopes) {
          artifactsByScope.set(scope, [...(batched[scope] ?? [])]);
        }
      } else {
        await Promise.all(allScopes.map(async (scope) => {
          const raw = await this.source(`artifacts:${scope}`, async () =>
            typeof src === 'function' ? [...(await src(scope))] : [...src.listLatest(scope)],
          [] as CollaborationArtifactInput[], 10_000);
          artifactsByScope.set(scope, raw);
        }));
      }
    }
    const holderIdsOf = (node: AgentNode): Set<string> => {
      const participant = this.participants.get(node.agentId);
      return new Set([node.agentId, node.sessionId || '', node.taskId || '', participant?.participantId || '', participant?.childId || '', participant?.sessionId || ''].filter(Boolean));
    };
    const nodes = [...agents.values()];
    const artifacts: CollaborationArtifactInput[] = [];
    type Matches = { groups: { leases: number[]; artifacts: number[] }[]; nodes: number[][] };
    let matches: Matches | undefined;
    if (this.canUseRustStorage() && (leases.length || artifactsByScope.size)) {
      const keys = [];
      for (const [scope, rows] of artifactsByScope) {
        for (const artifact of rows) {
          const revision = Number(artifact.revision);
          artifacts.push(artifact);
          keys.push([scope, artifact.scopeKey + '/' + artifact.artifactId, revision,
            bound(artifact.updatedAt || artifact.createdAt, 64),
            !!bound(artifact.artifactId, 256) && Number.isFinite(revision) && revision >= 1]);
        }
      }
      try {
        const result = await rustRead<Matches>('huddle_bus', {
          file: this.file, mode: 'collaboration_projection',
          leases: leases.map(row => [row.scopeKey, row.holderTaskId]),
          artifacts: keys, nodes: nodes.map(node => [...holderIdsOf(node)]),
          groups: groups.map(group => [scopesOf(group), [...new Set(group.members.flatMap(member =>
            member.terminalState ? [] : [...holderIdsOf(member)]))]]),
          groupLimit: MAX_GROUP_LEASES, nodeLimit: MAX_NODE_LEASES, artifactLimit: MAX_GROUP_ARTIFACTS,
        });
        if (result?.groups?.length === groups.length && result.nodes?.length === nodes.length) matches = result;
      } catch { /* The in-memory path also serves older readers. */ }
    }
    for (const [index, group] of groups.entries()) {
      const workspace = groupWorkspace.get(group.groupId) || group.members.find((member) => member.workspace)?.workspace || '';
      const scopes = scopesOf(group);
      const selected = matches?.groups[index];
      if (leases.length) {
        const matched = selected ? selected.leases.map(i => leases[i]) :
          leases.filter(lease => scopes.includes(lease.scopeKey) ||
            group.members.some(member => !member.terminalState && holderIdsOf(member).has(lease.holderTaskId)));
        if (matched.length) group.writeLeases = matched.slice(0, MAX_GROUP_LEASES).map((lease) => summarizeLease(lease, workspace));
      }
      if (artifactSource) {
        let rows: CollaborationArtifactInput[];
        if (selected) {
          rows = selected.artifacts.map(i => artifacts[i]);
        } else {
          const byArtifact = new Map<string, CollaborationArtifactInput>();
          for (const scope of scopes) {
            for (const artifact of artifactsByScope.get(scope) || []) {
              const key = artifact.scopeKey + '/' + artifact.artifactId;
              const existing = byArtifact.get(key);
              if (!existing || Number(artifact.revision) > Number(existing.revision)) byArtifact.set(key, artifact);
            }
          }
          rows = [...byArtifact.values()];
        }
        const summaries = rows
          .flatMap((artifact) => {
            const summary = summarizeArtifact(artifact, workspace);
            return summary ? [summary] : [];
          })
          .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : b.artifactId.localeCompare(a.artifactId)))
          .slice(0, MAX_GROUP_ARTIFACTS);
        if (summaries.length) group.artifacts = summaries;
      }
    }
    if (leases.length) {
      const groupById = new Map(groups.map((group) => [group.groupId, group]));
      for (const [index, node] of nodes.entries()) {
        const own = matches ? matches.nodes[index].map(i => leases[i]) :
          leases.filter(lease => holderIdsOf(node).has(lease.holderTaskId));
        if (own.length) node.writeLeases = own.slice(0, MAX_NODE_LEASES).map((lease) => summarizeLease(lease, node.workspace));
        if (node.waitingReason !== 'waiting_lease') continue;
        const scopes = node.groupId && groupById.get(node.groupId) ? scopesOf(groupById.get(node.groupId)!) : [];
        const hint = conflictHints.get(node.agentId);
        let conflict = hint?.leaseId ? leases.find((lease) => lease.leaseId === hint.leaseId) : undefined;
        if (!conflict && hint?.blockedBy) {
          conflict = leases.find((lease) => lease.holderTaskId === hint.blockedBy && (!scopes.length || scopes.includes(lease.scopeKey)))
            || leases.find((lease) => lease.holderTaskId === hint.blockedBy);
        }
        if (!conflict) {
          const ownHolders = holderIdsOf(node);
          conflict = leases.find((lease) => {
            if (ownHolders.has(lease.holderTaskId)) return false;
            if (scopes.length && !scopes.includes(lease.scopeKey)) return false;
            const relative = leaseDisplayPath(lease.path, node.workspace);
            return (node.files || []).some((file) => relative === file || relative.startsWith(`${file}/`) || file.startsWith(`${relative}/`));
          });
        }
        if (conflict) {
          node.leaseConflict = {
            leaseId: bound(conflict.leaseId, 128),
            holderTaskId: bound(conflict.holderTaskId, 512),
            holderLabel: bound(conflict.holderLabel || conflict.holderTaskId, 256),
            path: leaseDisplayPath(conflict.path, node.workspace),
            kind: bound(conflict.kind || 'write', 32),
            ...(bound(conflict.expiresAt, 64) ? { expiresAt: bound(conflict.expiresAt, 64) } : {}),
          };
        } else if (hint?.path) {
          node.leaseConflict = {
            ...(hint.blockedBy ? { holderTaskId: bound(hint.blockedBy, 512) } : {}),
            path: leaseDisplayPath(hint.path, node.workspace),
          };
        }
      }
      // Manual Huddle members are copies made before this projection;
      // refresh them from the canonical map so lease fields ride along.
      for (const group of groups) {
        if (group.kind !== 'huddle') continue;
        group.members = group.memberAgentIds.flatMap((id) => {
          const agent = agents.get(id);
          return agent ? [{ ...agent, groupId: group.groupId }] : [];
        });
      }
    }
  }

  // ---- Groups --------------------------------------------------------------

  private async groupSnapshot(groupId: string, force = false): Promise<WorkGroup | undefined> {
    const snapshot = await this.snapshot(force);
    return snapshot.groups.find((group) => group.groupId === groupId);
  }

  private async assertCanJoin(agentId: string, groups: HuddleGroupRow[], snapshot: HuddleSnapshot): Promise<ParticipantInfo> {
    if (!agentId || agentId.length > 512 || /[\u0000-\u001f]/.test(agentId)) throw new HuddleError(400, 'Agent 编号无效');
    if (agentId === 'human') throw new HuddleError(400, 'human 不是可加入的 Agent');
    const inSnapshot = snapshot.groups.flatMap((group) => group.members).find((member) => member.agentId === agentId && !member.terminalState);
    if (inSnapshot?.groupId?.startsWith('workflow:')) {
      throw new HuddleError(400, `Agent ${agentId} 正在工作流中运行，不能加入 Huddle`);
    }
    if (inSnapshot?.groupId?.startsWith('batch:')) {
      throw new HuddleError(400, `Agent ${agentId} 正在批次中运行，不能加入 Huddle`);
    }
    const owner = groups.find((group) => group.status === 'active' && group.memberAgentIds.includes(agentId));
    if (owner) throw new HuddleError(400, `Agent ${agentId} 已属于协作组 ${owner.groupId}`);
    const participant = await this.resolveAgent(agentId, 'join');
    if (!participant && !inSnapshot) throw new HuddleError(404, `Agent 不存在或未运行：${agentId}`);
    if (!participant && inSnapshot) {
      return {
        agentId,
        participantId: inSnapshot.sessionId || agentId,
        childId: inSnapshot.sessionId || agentId,
        sessionId: inSnapshot.sessionId,
        projectPath: inSnapshot.workspace,
        model: inSnapshot.model,
        harness: inSnapshot.harness,
      };
    }
    return participant!;
  }

  private needsGrant(left: ParticipantInfo, right: ParticipantInfo) {
    if (!sameProject(left.projectPath, right.projectPath)) return true;
    if (left.kind === 'live' || right.kind === 'live') return false;
    return !(left.kind === 'task' && right.kind === 'task' && left.parentId && left.parentId === right.parentId);
  }

  private async planGroupGrants(members: string[], participants: Map<string, ParticipantInfo>, added?: Set<string>) {
    if (!this.canUseRustStorage() || !this.port.prepareGroupGrants) return undefined;
    const pairs: GroupGrantPair[] = [];
    for (let i = 0; i < members.length; ++i) {
      for (let j = i + 1; j < members.length; ++j) {
        const leftAgentId = members[i], rightAgentId = members[j];
        if (added && !added.has(leftAgentId) && !added.has(rightAgentId)) continue;
        const left = participants.get(leftAgentId)!, right = participants.get(rightAgentId)!;
        if (!this.needsGrant(left, right)) continue;
        if (!left.participantId || !right.participantId || !left.childId || !right.childId) {
          throw new HuddleError(400, '成员尚未建立可授权的会话，不能加入同一 Huddle');
        }
        pairs.push({leftAgentId, rightAgentId, firstTaskId:left.participantId, secondTaskId:right.participantId,
          firstChild:left.childId, secondChild:right.childId,
          maxMessages:left.kind === 'live' && right.kind === 'live' ? 0 : GRANT_MAX_MESSAGES});
      }
    }
    return this.port.prepareGroupGrants(pairs);
  }

  /**
   * Ensure a real Huddle peer grant exists for a pair the historical peer
   * scopes do not already cover: cross-project pairs, and same-project
   * task pairs with different parents (block B's addHuddlePeerGrant).
   * Pairs already authorized — live-involved same-project, or sibling
   * tasks under one parent — keep their historical path and get no grant
   * row from the group. `owned` is true only when this call created the
   * grant: a grant that already existed (independent authorization) is
   * linked for visibility but never recorded as owned, so group
   * dissolution cannot revoke it. When the adapter does not report
   * `created`, ownership falls back to a before/after id comparison and,
   * without a grant listing, to the safe direction "not owned".
   */
  private async ensureGrant(
    left: ParticipantInfo,
    right: ParticipantInfo,
    // Only automatically paired live sessions use a rolling rate limit.
    maxMessages: number = left.kind === 'live' && right.kind === 'live' ? 0 : GRANT_MAX_MESSAGES,
  ): Promise<{ grantId: string; owned: boolean } | undefined> {
    if (!this.needsGrant(left,right)) return undefined;
    if (!this.port.createPeerGrant) {
      if (!sameProject(left.projectPath, right.projectPath)) throw new HuddleError(400, '跨项目 Huddle 需要本机 peer 授权，但网关适配器未提供授权创建');
      return undefined;
    }
    if (!left.participantId || !right.participantId || !left.childId || !right.childId) {
      throw new HuddleError(400, '成员尚未建立可授权的会话，不能加入同一 Huddle');
    }
    const beforeIds = this.port.listPeerGrants ? new Set((await this.port.listPeerGrants()).map((grant) => grant.id)) : undefined;
    const created = await this.port.createPeerGrant(left.participantId, right.participantId, maxMessages);
    const grantId = typeof created === 'string' ? created : created.id;
    if (!grantId) throw new HuddleError(400, 'peer 授权创建未返回编号');
    const createdFlag = typeof created === 'string' ? undefined : created.created;
    return { grantId, owned: createdFlag !== undefined ? createdFlag : beforeIds ? !beforeIds.has(grantId) : false };
  }

  private async revokeOwnedLinks(links: HuddleGroupRow['grantLinks']): Promise<void> {
    if (!this.port.revokePeerGrant) return;
    for (const link of links) {
      if (!link.owned) continue;
      try {
        await this.port.revokePeerGrant(link.grantId);
      } catch {
        // Revocation is best-effort at dissolve time; the link stays out of
        // the live group either way, and a later admin revoke can finish it.
      }
    }
  }

  async createGroup(input: {
    title: string;
    memberAgentIds?: string[];
    requestId?: string;
    operator?: string;
  }): Promise<WorkGroup> {
    const title = bound(input.title, TITLE_LIMIT);
    if (!title) throw new HuddleError(400, '协作组标题不能为空');
    const members = [...new Set((input.memberAgentIds || []).map((id) => String(id)))];
    if (members.length > MAX_MEMBERS) throw new HuddleError(400, `一个协作组最多 ${MAX_MEMBERS} 个成员`);
    const requestId = input.requestId ? bound(input.requestId, 160) : undefined;
    if (requestId && !/^[\w-]{1,160}$/.test(requestId)) throw new HuddleError(400, '请求编号无效');

    const existingRows = await this.groupsForMutation();
    if (requestId) {
      const replay = existingRows.find((row) => row.requestId === requestId);
      if (replay) {
        if (replay.title !== title || JSON.stringify([...replay.memberAgentIds].sort()) !== JSON.stringify([...members].sort())) {
          throw new HuddleError(400, '请求编号已用于其他协作组创建');
        }
        if (replay.status === 'active') {
          const group = await this.groupSnapshot(replay.groupId);
          if (group) return group;
        }
        throw new HuddleError(400, '该协作组已解散，不能用相同请求编号重建');
      }
    }

    const snapshot = await this.snapshot(true);
    const participants = new Map<string, ParticipantInfo>();
    for (const agentId of members) participants.set(agentId, await this.assertCanJoin(agentId, existingRows, snapshot));

    const createdLinks: HuddleGroupRow['grantLinks'] = [];
    const grantPlans = await this.planGroupGrants(members, participants);
    if (!grantPlans) try {
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const link = await this.ensureGrant(participants.get(members[i])!, participants.get(members[j])!);
          if (link) {
            createdLinks.push({ grantId: link.grantId, leftAgentId: members[i], rightAgentId: members[j], owned: link.owned });
          }
        }
      }
    } catch (error) {
      await this.revokeOwnedLinks(createdLinks);
      throw error;
    }

    const groupId = `huddle:${randomUUID()}`;
    const stamp = nowIso();
    const group: HuddleGroupRow = {
      groupId,
      title,
      status: 'active',
      memberAgentIds: members,
      grantLinks: createdLinks,
      requestId: requestId || null,
      createdAt: stamp,
      updatedAt: stamp,
    };
    const event: Omit<HuddleEventRow, 'seq'> = {
      id: `evt-${randomUUID()}`,
      groupId,
      kind: 'status',
      fromAgentId: input.operator || 'human',
      toAgentId: null,
      text: `已创建 Huddle「${title}」`,
      generation: 1,
      clientRequestId: null,
      peerMessageId: null,
      createdAt: stamp,
    };
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      let res: { duplicate: boolean; groupId: string; revision?: number };
      try {
        res = await this.getBusWriter().busWrite<{ duplicate: boolean; groupId: string; revision?: number }>({
          op: 'busWrite',
          action: 'createGroup',
          grantPlans,
          group,
          memberships: members.map((agentId) => {
            const p = participants.get(agentId)!;
            return {
              agentId: p.agentId,
              participantId: p.participantId || '',
              kind: p.kind || '',
              parentId: p.parentId || '',
              projectPath: p.projectPath || '',
            };
          }),
          event,
        });
      } catch (error) {
        // Only revoke links when the transaction is confirmed rolled back.
        // An unconfirmed timeout/disconnect must never replay or undo blindly.
        if (this.isConfirmedRollback(error)) await this.revokeOwnedLinks(createdLinks);
        this.busWriteError(error);
      }
      if (res.duplicate) {
        await this.revokeOwnedLinks(createdLinks);
        const existing = await this.groupSnapshot(res.groupId, true);
        if (existing) return existing;
        throw new HuddleError(500, '协作组创建后不可见');
      }
      if (typeof res.revision === 'number') this.setRevisionFloor(res.revision);
    } else {
      this.transaction(() => {
        this.saveGroup(group);
        for (const agentId of members) this.addMembership(groupId, participants.get(agentId)!, stamp);
        this.insertEvent(this.database(), event);
      });
      this.bumpRevision();
    }
    this.invalidate();
    const created = await this.groupSnapshot(groupId, true);
    if (!created) throw new HuddleError(500, '协作组创建后不可见');
    return created;
  }

  async patchMembers(
    groupId: string,
    input: { add?: string[]; remove?: string[] },
    operator?: string,
  ): Promise<WorkGroup> {
    const rows = await this.groupsForMutation();
    const current = rows.find((row) => row.groupId === groupId);
    if (!current) throw new HuddleError(404, '协作组不存在');
    if (current.status !== 'active') throw new HuddleError(400, '协作组已解散');
    const add = [...new Set((input.add || []).map((id) => String(id)))].filter((id) => !current.memberAgentIds.includes(id));
    const remove = [...new Set((input.remove || []).map((id) => String(id)))].filter((id) => current.memberAgentIds.includes(id));
    if (add.length + current.memberAgentIds.length - remove.length > MAX_MEMBERS) {
      throw new HuddleError(400, `一个协作组最多 ${MAX_MEMBERS} 个成员`);
    }
    if (!add.length && !remove.length) {
      const unchanged = await this.groupSnapshot(groupId);
      if (!unchanged) throw new HuddleError(404, '协作组不存在');
      return unchanged;
    }

    const snapshot = await this.snapshot(true);
    const addedParticipants = new Map<string, ParticipantInfo>();
    for (const agentId of add) addedParticipants.set(agentId, await this.assertCanJoin(agentId, rows, snapshot));

    const memberAfter = [...current.memberAgentIds.filter((id) => !remove.includes(id)), ...add];
    // Links touching a removed member stay as inactive history: their peer
    // messages remain attributable to this group, but they no longer count
    // as live grants and (when group-owned) are revoked below. A later
    // re-add reactivates the pair through ensureGrant, which returns the
    // still-valid pre-existing grant or creates a fresh one.
    const newLinks = current.grantLinks.map((link) =>
      remove.includes(link.leftAgentId) || remove.includes(link.rightAgentId) ? { ...link, active: false } : link,
    );
    const revokedLinks = current.grantLinks.filter(
      (link) => link.active !== false && (remove.includes(link.leftAgentId) || remove.includes(link.rightAgentId)),
    );
    const createdLinks: HuddleGroupRow['grantLinks'] = [];
    let grantPlans: object[] | undefined;
    const existingParticipants = new Map<string, ParticipantInfo>();
    try {
      for (const agentId of memberAfter) {
        existingParticipants.set(agentId, addedParticipants.get(agentId) || (await this.resolveAgent(agentId)) || {
          agentId,
          participantId: agentId,
          childId: agentId,
          projectPath: '',
        });
      }
      grantPlans = await this.planGroupGrants(memberAfter, existingParticipants, new Set(add));
      if (!grantPlans) for (const agentId of add) {
        for (const other of memberAfter) {
          if (other === agentId) continue;
          const existingLink = newLinks.find(
            (link) => (link.leftAgentId === agentId && link.rightAgentId === other) || (link.leftAgentId === other && link.rightAgentId === agentId),
          );
          if (existingLink && existingLink.active !== false) continue;
          const link = await this.ensureGrant(existingParticipants.get(agentId)!, existingParticipants.get(other)!);
          if (link) {
            const record = { grantId: link.grantId, leftAgentId: agentId, rightAgentId: other, owned: link.owned, active: true };
            if (existingLink) Object.assign(existingLink, record);
            else newLinks.push(record);
            createdLinks.push(record);
          }
        }
      }
    } catch (error) {
      await this.revokeOwnedLinks(createdLinks);
      throw error;
    }

    const stamp = nowIso();
    const event: Omit<HuddleEventRow, 'seq'> = {
      id: `evt-${randomUUID()}`,
      groupId,
      kind: 'status',
      fromAgentId: operator || 'human',
      toAgentId: null,
      text: [
        add.length ? `加入：${add.join('、')}` : '',
        remove.length ? `移除：${remove.join('、')}` : '',
      ]
        .filter(Boolean)
        .join('；'),
      generation: 1,
      clientRequestId: null,
      peerMessageId: null,
      createdAt: stamp,
    };
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      let res: { revision: number };
      try {
        res = await this.getBusWriter().busWrite<{ revision: number }>({
          op: 'busWrite',
          action: 'patchMembers',
          groupId,
          expectedUpdatedAt: current.updatedAt,
          expectedMembers: current.memberAgentIds,
          grantPlans,
          updatedAt: stamp,
          memberAgentIds: memberAfter,
          grantLinks: newLinks,
          added: add.map((agentId) => {
            const p = addedParticipants.get(agentId)!;
            return {
              agentId: p.agentId,
              participantId: p.participantId || '',
              kind: p.kind || '',
              parentId: p.parentId || '',
              projectPath: p.projectPath || '',
            };
          }),
          removed: remove,
          event,
        });
      } catch (error) {
        if (this.isConfirmedRollback(error)) await this.revokeOwnedLinks(createdLinks);
        this.busWriteError(error);
      }
      if (typeof res.revision === 'number') this.setRevisionFloor(res.revision);
    } else {
      this.transaction(() => {
        this.saveGroup({ ...current, memberAgentIds: memberAfter, grantLinks: newLinks, updatedAt: stamp });
        for (const agentId of add) this.addMembership(groupId, addedParticipants.get(agentId)!, stamp);
        this.closeMemberships(groupId, remove, stamp);
        this.insertEvent(this.database(), event);
      });
      this.bumpRevision();
    }
    if (!grantPlans) await this.revokeOwnedLinks(revokedLinks);
    this.invalidate();
    const updated = await this.groupSnapshot(groupId, true);
    if (!updated) throw new HuddleError(404, '协作组不存在');
    return updated;
  }

  async dissolveGroup(groupId: string, operator?: string): Promise<{ ok: true; groupId: string }> {
    if (groupId.startsWith('workflow:')) throw new HuddleError(400, '工作流协作组不能解散，请停止工作流运行');
    if (groupId.startsWith('batch:')) throw new HuddleError(400, '批次协作组不能解散，请停止批次运行');
    const rows = await this.groupsForMutation();
    const current = rows.find((row) => row.groupId === groupId);
    if (!current) throw new HuddleError(404, '协作组不存在');
    if (current.status === 'dissolved') return { ok: true, groupId };
    const stamp = nowIso();
    const event: Omit<HuddleEventRow, 'seq'> = {
      id: `evt-${randomUUID()}`,
      groupId,
      kind: 'status',
      fromAgentId: operator || 'human',
      toAgentId: null,
      text: '已解散 Huddle',
      generation: 1,
      clientRequestId: null,
      peerMessageId: null,
      createdAt: stamp,
    };
    let linksToRevoke: HuddleGroupRow['grantLinks'];
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      let res: { alreadyDissolved: boolean; grantLinks: HuddleGroupRow['grantLinks']; revision?: number };
      try {
        res = await this.getBusWriter().busWrite<{ alreadyDissolved: boolean; grantLinks: HuddleGroupRow['grantLinks']; revision?: number }>({
          op: 'busWrite',
          action: 'dissolveGroup',
          grantPlans: this.port.prepareGroupGrants ? [] : undefined,
          groupId,
          updatedAt: stamp,
          event,
        });
      } catch (error) {
        this.busWriteError(error);
      }
      if (res.alreadyDissolved) return { ok: true, groupId };
      if (typeof res.revision === 'number') this.setRevisionFloor(res.revision);
      linksToRevoke = res.grantLinks;
    } else {
      this.transaction(() => {
        this.saveGroup({ ...current, status: 'dissolved', updatedAt: stamp });
        this.closeMemberships(groupId, current.memberAgentIds, stamp);
        this.insertEvent(this.database(), event);
      });
      this.bumpRevision();
      linksToRevoke = current.grantLinks.filter((link) => link.active !== false);
    }
    // Only grants this group created are revoked; independent grants that
    // merely link (owned=false) survive dissolution untouched.
    await this.revokeOwnedLinks(linksToRevoke);
    this.invalidate();
    return { ok: true, groupId };
  }

  async setRole(agentId: string, role: string | null, actor?: string): Promise<AgentNode> {
    const clean = role === null ? null : bound(role, ROLE_LIMIT);
    if (role !== null && !clean) throw new HuddleError(400, '角色不能为空');
    if (!agentId || agentId.length > 512) throw new HuddleError(400, 'Agent 编号无效');
    const snapshot = await this.snapshot(true);
    const known =
      snapshot.soloAgents.find((agent) => agent.agentId === agentId) ||
      snapshot.groups.flatMap((group) => group.members).find((member) => member.agentId === agentId && !member.terminalState);
    if (!known && !(await this.resolveAgent(agentId))) throw new HuddleError(404, `Agent 不存在或未运行：${agentId}`);
    const stamp = nowIso();
    const groupId = known?.groupId;
    const event = groupId
      ? {
          id: `evt-${randomUUID()}`,
          groupId,
          kind: 'status' as const,
          fromAgentId: actor || agentId,
          toAgentId: agentId,
          text: clean ? `角色声明：${clean}` : '已清除角色声明',
          generation: 1,
          clientRequestId: null,
          peerMessageId: null,
          createdAt: stamp,
        }
      : undefined;
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      let res: { revision: number };
      try {
        res = await this.getBusWriter().busWrite<{ revision: number }>({
          op: 'busWrite',
          action: 'setRole',
          agentId,
          role: clean,
          updatedAt: stamp,
          ...(event ? { event } : {}),
        });
      } catch (error) {
        this.busWriteError(error);
      }
      if (typeof res.revision === 'number') this.setRevisionFloor(res.revision);
    } else {
      this.transaction(() => {
        this.database()
          .prepare('INSERT INTO huddle_roles(agentId,role,updatedAt) VALUES(?,?,?) ON CONFLICT(agentId) DO UPDATE SET role=excluded.role,updatedAt=excluded.updatedAt')
          .run(agentId, clean, stamp);
        if (event) this.insertEvent(this.database(), event);
      });
      this.bumpRevision();
    }
    this.invalidate();
    const refreshed = await this.snapshot(true);
    const agent =
      refreshed.soloAgents.find((item) => item.agentId === agentId) ||
      refreshed.groups.flatMap((group) => group.members).find((member) => member.agentId === agentId && !member.terminalState);
    // Return shape stays the pre-timeline node: recentActivities is
    // carried by snapshot() only, not by mutation/peer responses.
    if (agent) {
      const { recentActivities: _recentActivities, externalMail: _mail, ...nodeWithoutRecent } = agent;
      return nodeWithoutRecent;
    }
    const participant = await this.resolveAgent(agentId);
    if (!participant) throw new HuddleError(404, `Agent 不存在或未运行：${agentId}`);
    const fallbackHot = this.hotFor(participant.sessionId, agentId, participant.childId);
    const fallbackFiles = fallbackHot ? projectFiles(fallbackHot.files, participant.projectPath) : undefined;
    const fallbackEffort = fallbackHot?.effort || sanitizeEffort(participant.effort);
    return {
      agentId,
      sessionId: participant.sessionId || participant.childId,
      harness: participant.harness || harnessOfModel(participant.model || ''),
      workspace: participant.projectPath,
      projectName: projectNameOf(participant.projectPath),
      model: fallbackHot?.model || participant.model || '',
      role: clean,
      currentTask: null,
      status: 'idle',
      groupId: participant.workflowRunId ? workflowGroupId(participant.workflowRunId) : null,
      startedAt: null,
      waitingSince: null,
      updatedAt: stamp,
      availableActions: await this.availableActionsFor({
        agentId,
        sessionId: participant.sessionId || participant.childId,
        childId: participant.childId,
        participantId: participant.participantId,
        taskId: participant.participantId,
        groupId: participant.workflowRunId ? workflowGroupId(participant.workflowRunId) : null,
        harness: participant.harness || harnessOfModel(participant.model || ''),
        status: 'idle',
      }),
      ...(fallbackEffort ? { effort: fallbackEffort } : {}),
      ...(fallbackHot?.activity ? { activity: { ...fallbackHot.activity } } : {}),
      ...(fallbackFiles ? { files: fallbackFiles } : {}),
      initiator: participant.workflowRunId
        ? { kind: 'workflow', label: '工作流' }
        : initiateFromParent({
            parentId: participant.parentId,
            parentTitle: participant.parentTitle,
            parentHarness: participant.parentHarness,
            remoteParent: participant.remoteParent,
            selfIds: new Set([agentId, participant.sessionId || '', participant.childId || ''].filter(Boolean)),
          }),
    };
  }

  // ---- Messages ------------------------------------------------------------

  async sendGroupMessage(
    groupId: string,
    input: { toAgentId: string; text: string; requestId: string; replyTo?: string; fromAgentId?: string; operator?: string },
  ): Promise<{ event: GroupEvent; receipt: PeerReceipt; duplicate: boolean }> {
    const text = String(input.text ?? '').trim();
    if (!text) throw new HuddleError(400, '消息不能为空');
    if (text.length > TEXT_LIMIT) throw new HuddleError(400, `消息不能超过 ${TEXT_LIMIT} 字`);
    const requestId = bound(input.requestId, 160);
    if (!requestId) throw new HuddleError(400, '请求编号不能为空');
    const toAgentId = String(input.toAgentId || '');
    if (!toAgentId) throw new HuddleError(400, '目标 Agent 不能为空');

    const key = `${groupId}\0${requestId}`;
    const fromAgentId = input.fromAgentId || null;
    if (this.handoffInflight.has(key)) throw new HuddleError(400, '请求编号已用于工件交付');
    const inflight = this.groupSendInflight.get(key);
    if (inflight) {
      if (inflight.fromAgentId !== fromAgentId || inflight.toAgentId !== toAgentId || inflight.text !== text) {
        throw new HuddleError(400, '请求编号已用于其他群聊消息');
      }
      const res = await inflight.promise;
      return { event: res.event, receipt: { ...res.receipt, duplicate: true }, duplicate: true };
    }
    const promise = this.sendGroupMessageFresh(groupId, input, text, requestId, toAgentId);
    this.groupSendInflight.set(key, { promise, fromAgentId, toAgentId, text });
    try {
      return await promise;
    } finally {
      if (this.groupSendInflight.get(key)?.promise === promise) this.groupSendInflight.delete(key);
    }
  }

  private async sendGroupMessageFresh(
    groupId: string,
    input: { toAgentId: string; text: string; requestId: string; replyTo?: string; fromAgentId?: string; operator?: string },
    text: string,
    requestId: string,
    toAgentId: string,
  ): Promise<{ event: GroupEvent; receipt: PeerReceipt; duplicate: boolean }> {
    const existing = await this.findEventByClientRequestAsync(groupId, requestId);
    if (existing) {
      if (existing.kind !== 'peer_message' || existing.fromAgentId !== (input.fromAgentId || null) || existing.toAgentId !== toAgentId || existing.text !== text) {
        throw new HuddleError(400, '请求编号已用于其他群聊消息');
      }
      return {
        event: eventDto(existing),
        receipt: { messageId: existing.peerMessageId || existing.id, state: 'queued', duplicate: true },
        duplicate: true,
      };
    }

    const snapshot = await this.snapshot(true);
    const group = snapshot.groups.find((item) => item.groupId === groupId);
    if (!group) {
      const dissolved = this.canUseRustStorage()
        ? (await this.groupsForMutation()).find((row) => row.groupId === groupId)
        : this.loadGroups().find((row) => row.groupId === groupId);
      throw new HuddleError(dissolved ? 400 : 404, dissolved ? '协作组已解散' : '协作组不存在');
    }
    const memberIds = new Set(group.memberAgentIds);
    // `memberAgentIds` is the addressable set: for workflow/batch groups it
    // holds only non-terminal members (terminal nodes retained in
    // `members` for visibility are not addressable); a persisted Huddle
    // lists every member ever added.
    if (!memberIds.has(toAgentId) && !group.members.some((member) => member.agentId === toAgentId && !member.terminalState)) {
      throw new HuddleError(400, '目标 Agent 不在该协作组中');
    }
    const fromAgentId = input.fromAgentId || null;
    if (fromAgentId && !memberIds.has(fromAgentId) && !group.members.some((member) => member.agentId === fromAgentId && !member.terminalState)) {
      throw new HuddleError(400, '发送者 Agent 不在该协作组中');
    }
    if (fromAgentId === toAgentId) throw new HuddleError(400, '不能向自己发送消息');

    const workflow = groupId.startsWith('workflow:') ? { runId: groupId.slice('workflow:'.length), nodeId: '' } : undefined;
    const generation = workflow ? (this.port.workflowGeneration?.(workflow.runId) ?? 1) : 1;
    const toParticipant = await this.resolveAgent(toAgentId);
    if (!toParticipant) throw new HuddleError(400, '目标 Agent 尚未建立会话，不能接收消息');
    if (!toParticipant.childId && !toParticipant.sessionId) {
      throw new HuddleError(400, '目标 Agent 尚未建立会话，不能接收消息');
    }
    const fromParticipant = fromAgentId ? await this.resolveAgent(fromAgentId) : undefined;
    if (fromAgentId && !fromParticipant) throw new HuddleError(400, '发送者 Agent 尚未建立会话，不能发送消息');
    if (!this.port.sendMessage) {
      throw new HuddleError(400, '消息适配器未提供：需要 B 提供基于真实 peer 回执的发送适配');
    }
    const derived = createHash('sha256')
      .update(`${fromAgentId || 'human'}\0${groupId}\0${requestId}`)
      .digest('hex')
      .slice(0, 48);
    const toNode = parseWorkflowAgentId(toAgentId);
    const receipt = await this.port.sendMessage({
      groupId,
      kind: 'peer_message',
      fromAgentId,
      operator: input.operator,
      fromChildId: fromParticipant?.childId,
      fromParticipantId: fromParticipant?.participantId,
      toAgentId,
      toParticipantId: toParticipant.participantId,
      toChildId: toParticipant.childId,
      toSessionId: toParticipant.sessionId || toParticipant.childId,
      toWorkflow: toNode && toParticipant.childId ? { runId: toNode.runId, nodeId: toNode.nodeId } : undefined,
      text,
      requestId,
      replyTo: input.replyTo,
      peerClientRequestId: `huddle-${derived}`,
      deliveryRequestId: `huddle-${derived}`,
      generation,
    });

    const stamp = nowIso();
    const event: Omit<HuddleEventRow, 'seq'> = {
      id: `evt-${randomUUID()}`,
      groupId,
      kind: 'peer_message',
      fromAgentId,
      toAgentId,
      text,
      generation,
      clientRequestId: requestId,
      peerMessageId: receipt.messageId,
      createdAt: stamp,
    };
    const inserted = await this.insertEventWithRevision(event, '请求编号已用于其他群聊消息', () => {
      const raced = this.findEventByClientRequest(groupId, requestId);
      if (raced?.kind === 'peer_message' && raced.fromAgentId === fromAgentId && raced.toAgentId === toAgentId && raced.text === text) {
        return raced;
      }
      throw new HuddleError(400, '请求编号已用于其他群聊消息');
    });
    if (inserted.duplicate && inserted.event) {
      return { event: eventDto(inserted.event), receipt: { ...receipt, duplicate: true }, duplicate: true };
    }
    this.invalidate();
    return { event: eventDto(event), receipt: { ...receipt, duplicate: receipt.duplicate ?? false }, duplicate: receipt.duplicate ?? false };
  }

  /**
   * Human-operator direct message to one explicitly addressed, ungrouped
   * main session. The sender stays the fixed host operator (never an Agent),
   * no group/room is created, and the ordinary peer mailbox rechecks target
   * identity and delivery constraints. Ambiguous names are refused rather
   * than guessed.
   */
  async sendDirectMessage(input: { toAgentId: string; text: string; requestId: string }): Promise<PeerReceipt> {
    const text = String(input.text ?? '').trim();
    if (!text) throw new HuddleError(400, '消息不能为空');
    if (text.length > TEXT_LIMIT) throw new HuddleError(400, `消息不能超过 ${TEXT_LIMIT} 字`);
    const requestId = bound(input.requestId, 160);
    if (!requestId) throw new HuddleError(400, '请求编号不能为空');
    const token = bound(input.toAgentId, 200);
    if (!token) throw new HuddleError(400, '目标 Agent 不能为空');
    const snapshot = await this.snapshot(true);
    const solo = snapshot.soloAgents.filter((agent) => !agent.terminalState);
    const all = [...solo, ...snapshot.groups.flatMap((group) => group.members)]
      .filter((agent) => !agent.terminalState);
    const lower = token.toLowerCase();
    const byId = solo.filter((agent) => agent.agentId === token || (agent.sessionId && agent.sessionId === token));
    let target: AgentNode | undefined;
    if (byId.length === 1) target = byId[0];
    else if (byId.length > 1) throw new HuddleError(400, '目标编号不唯一，请使用会话编号');
    else {
      const byName = solo.filter((agent) => (agent.name || '').trim().toLowerCase() === lower);
      const soloIds = new Set(solo.flatMap((agent) => [agent.agentId, agent.sessionId].filter(Boolean) as string[]));
      const groupedSameName = all.some((agent) => !soloIds.has(agent.agentId) && (agent.name || '').trim().toLowerCase() === lower);
      if (byName.length === 1 && !groupedSameName) target = byName[0];
      else if (byName.length > 0) throw new HuddleError(400, '目标名称不唯一，请使用 Agent 编号');
    }
    if (!target) {
      const grouped = all.some((agent) => agent.agentId === token
        || (agent.sessionId && agent.sessionId === token)
        || (agent.name || '').trim().toLowerCase() === lower);
      if (grouped) throw new HuddleError(400, '目标属于协作组，请在组内使用 /huddle');
      throw new HuddleError(404, `未找到无组主会话：${token}`);
    }
    if (snapshot.groups.some((group) => group.memberAgentIds.includes(target!.agentId)
      || group.members.some((member) => member.agentId === target!.agentId && !member.terminalState))) {
      throw new HuddleError(400, '目标属于协作组，请在组内使用 /huddle');
    }
    if (!target.sessionId || target.agentId.startsWith('workflow:')) {
      throw new HuddleError(400, '目标尚未建立可直达的主会话');
    }
    const participant = await this.resolveAgent(target.agentId, 'inspect')
      || await this.resolveAgent(target.sessionId, 'inspect');
    if (!participant || participant.kind !== 'live' || participant.workflowRunId
      || (participant.parentId && !participant.parentId.startsWith('live:'))) {
      throw new HuddleError(400, '目标不是可直达的主会话');
    }
    if (!this.port.sendMessage) {
      throw new HuddleError(400, '消息适配器未提供：需要 B 提供基于真实 peer 回执的发送适配');
    }
    const derived = createHash('sha256')
      .update(`human\0direct\0${requestId}`)
      .digest('hex')
      .slice(0, 48);
    return this.port.sendMessage({
      groupId: `direct:${target.agentId}`,
      kind: 'peer_message',
      fromAgentId: null,
      operator: 'human',
      toAgentId: target.agentId,
      toParticipantId: participant.participantId || target.agentId,
      toChildId: participant.childId || target.sessionId,
      toSessionId: participant.sessionId || target.sessionId,
      text,
      requestId,
      peerClientRequestId: `huddle-${derived}`,
      deliveryRequestId: `huddle-${derived}`,
      generation: 1,
    });
  }

  /**
   * Real peer_messages rows that belong to this Huddle group, newest first.
   *
   * Agents normally talk through cross-harness peerSend directly, not
   * through sendGroupMessage, so those receipts live only in peer_messages.
   * A row belongs to the group when both participants were members at the
   * message time (membership intervals) and, for grant-carrying rows, the
   * grant is one this group ever linked; no-grant rows must match a scope
   * peerSend already authorized (live same-project or same-parent tasks).
   * Rows already mirrored by a huddle_events timeline entry (peerMessageId)
   * are excluded in SQL so a Huddle-sent message appears exactly once.
   */
  private projectPeerGroupRows(
    group: HuddleGroupRow,
    intervals: MembershipInterval[],
    rows: { id: string; senderTaskId: string; targetTaskId: string; text: string; createdAt: string; grantId: string | null }[],
  ): GroupEvent[] {
    const grantIdsEver = new Set(group.grantLinks.map((link) => link.grantId));
    const covering = (participantId: string, at: string) =>
      intervals.find((interval) => interval.participantId === participantId && interval.joinedAt <= at && (interval.leftAt === null || at <= interval.leftAt));
    const agentOfParticipant = (participantId: string): string => {
      const interval = intervals.find((item) => item.participantId === participantId);
      if (interval) return interval.agentId;
      for (const info of this.participants.values()) if (info.participantId === participantId) return info.agentId;
      return participantId;
    };
    return rows.flatMap((row) => {
      const sender = covering(row.senderTaskId, row.createdAt);
      const target = covering(row.targetTaskId, row.createdAt);
      if (!sender || !target) return [];
      if (row.grantId) {
        if (!grantIdsEver.has(row.grantId)) return [];
      } else {
        const sameProj = sameProject(sender.projectPath, target.projectPath);
        const liveScoped = sameProj && (sender.kind === 'live' || target.kind === 'live');
        const siblingScoped = sameProj && sender.kind === 'task' && target.kind === 'task' && Boolean(sender.parentId) && sender.parentId === target.parentId;
        if (!liveScoped && !siblingScoped) return [];
      }
      return [{
        id: row.id,
        groupId: group.groupId,
        kind: 'peer_message' as const,
        fromAgentId: agentOfParticipant(row.senderTaskId),
        toAgentId: agentOfParticipant(row.targetTaskId),
        text: bound(row.text, TEXT_LIMIT),
        generation: 1,
        createdAt: row.createdAt,
      }];
    });
  }

  private async completeMemberships(group: HuddleGroupRow, intervals: MembershipInterval[]): Promise<void> {
    const covered = new Set(intervals.map((interval) => interval.agentId));
    for (const agentId of group.memberAgentIds) {
      if (covered.has(agentId)) continue;
      const participant = this.participants.get(agentId) || (await this.resolveAgent(agentId));
      intervals.push({
        agentId,
        participantId: participant?.participantId || agentId,
        kind: participant?.kind || '',
        parentId: participant?.parentId || '',
        projectPath: participant?.projectPath || '',
        joinedAt: group.createdAt,
        leftAt: null,
      });
    }
  }

  private async peerGroupEvents(
    group: HuddleGroupRow,
    boundary: { createdAt: string; id: string } | undefined,
    limit: number,
  ): Promise<GroupEvent[]> {
    if (!this.hasTable('peer_messages')) return [];
    const intervals = this.loadMemberships(group.groupId);
    await this.completeMemberships(group, intervals);
    const participantIds = [...new Set(intervals.map((interval) => interval.participantId).filter(Boolean))];
    const grantIdsEver = [...new Set(group.grantLinks.map((link) => link.grantId))];
    if (!participantIds.length && !grantIdsEver.length) return [];
    const inList = (values: string[]) => values.map(() => '?').join(',');
    const scopes: string[] = [];
    const params: string[] = [];
    if (participantIds.length) {
      scopes.push(`(senderTaskId IN (${inList(participantIds)}) AND targetTaskId IN (${inList(participantIds)}))`);
      params.push(...participantIds, ...participantIds);
    }
    if (grantIdsEver.length) {
      scopes.push(`grantId IN (${inList(grantIdsEver)})`);
      params.push(...grantIdsEver);
    }
    let sql = `SELECT id,senderTaskId,targetTaskId,text,createdAt,grantId FROM peer_messages
      WHERE (${scopes.join(' OR ')}) AND state IN ('queued','sending','inboxed','read','delivered')
      AND NOT EXISTS (SELECT 1 FROM huddle_events e WHERE e.groupId=? AND e.peerMessageId=peer_messages.id)`;
    params.push(group.groupId);
    if (boundary) {
      sql += ' AND (createdAt<? OR (createdAt=? AND id<?))';
      params.push(boundary.createdAt, boundary.createdAt, boundary.id);
    }
    sql += ' ORDER BY createdAt DESC, id DESC LIMIT ?';
    params.push(String(Math.max(1, Math.min(1000, limit))));
    let rows: { id: string; senderTaskId: string; targetTaskId: string; text: string; createdAt: string; grantId: string | null }[];
    try {
      rows = this.database().prepare(sql).all(...params) as unknown as typeof rows;
    } catch {
      return [];
    }
    return this.projectPeerGroupRows(group, intervals, rows);
  }

  /**
   * Group timeline, latest page first.
   *
   * No cursor returns the newest `limit` events in ascending order;
   * `nextCursor` is the page's earliest event id and following it returns
   * the next older page (the desktop client's "更早的消息" button). Each
   * source is queried newest-first with LIMIT+1 under the shared
   * (createdAt,id) boundary, so a room with far more than one page still
   * shows its latest events first and paging neither repeats nor skips.
   */
  async groupEvents(groupId: string, options: { cursor?: string; limit?: number; callerAgentId?: string; includeUnrevealed?: boolean } = {}): Promise<{ events: GroupEvent[]; nextCursor: string | null }> {
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));
    const fetchLimit = limit + 1;
    const includeUnrevealed = options.includeUnrevealed ?? (!options.callerAgentId);
    type NativeGroupEvents = {
      cursorMissing?: boolean;
      boundary?: { createdAt: string; id: string } | null;
      missing?: boolean;
      group?: HuddleGroupRow;
      stored?: GroupEvent[];
      mirroredPeerIds?: string[];
      memberships?: MembershipInterval[];
      uncoveredMembers?: boolean;
      peerEvents?: GroupEvent[] | null;
    };
    let native: NativeGroupEvents | undefined;
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      const load = async (legacyMembers?: MembershipInterval[]) => {
        const query = {
          groupId,
          limit,
          cursor: options.cursor,
          legacyMembers,
          includeUnrevealed,
          ...(options.callerAgentId ? {callerAgentId: options.callerAgentId} : {}),
        };
        const primary = await rustRead<NativeGroupEvents>('huddle_bus', {
          file: this.file, mode: 'group_events', ...query,
        }).catch(() => undefined);
        if (Array.isArray(primary?.stored)) return primary;
        const backup = await this.busRead<NativeGroupEvents>({action: 'groupEvents', ...query}).catch(() => undefined);
        if (!Array.isArray(backup?.stored)) throw new HuddleError(503, '协作组暂不可用，请重试');
        return backup;
      };
      native = await load();
      if (native.uncoveredMembers && native.group && native.memberships) {
        const members = native.memberships.slice();
        await this.completeMemberships(native.group, members);
        native = await load(members.slice(native.memberships.length));
      }
    }
    let boundary: { createdAt: string; id: string } | undefined;
    let storedDesc: GroupEvent[];
    if (native && Array.isArray(native.stored)) {
      if (options.cursor) {
        if (native.boundary) boundary = native.boundary;
        else if (groupId.startsWith('workflow:')) {
          boundary = await this.resolveEventBoundary(groupId, options.cursor);
          if (!boundary) throw new HuddleError(400, '游标无效');
        } else {
          throw new HuddleError(400, '游标无效');
        }
      }
      storedDesc = native.stored;
    } else {
      if (options.cursor) {
        boundary = await this.resolveEventBoundary(groupId, options.cursor);
        if (!boundary) throw new HuddleError(400, '游标无效');
      }
      storedDesc = this.storedEventsBefore(groupId, boundary, fetchLimit).map(eventDto);
    }
    let peerDesc: GroupEvent[] = [];
    if (groupId.startsWith('workflow:')) {
      const runId = groupId.slice('workflow:'.length);
      const runs = this.port.workflowRuns ? await this.source('workflowRuns', () => this.port.workflowRuns!(), [] as WorkflowRunSummary[], 30_000) : [];
      const run = runs.find((item) => item.runId === runId);
      if (!run && !storedDesc.length && !boundary) throw new HuddleError(404, '协作组不存在');
      if (run && this.port.workflowMessages) {
        const byNode = new Map(run.nodes.map((node) => [node.nodeId, node.threadId || workflowAgentId(runId, node.nodeId)]));
        const generation = this.port.workflowGeneration?.(runId) ?? 1;
        const mirrored = native && Array.isArray(native.mirroredPeerIds) ? new Set(native.mirroredPeerIds) : await this.mirroredPeerIdsAsync(groupId);
        const peerRows = await this.port.workflowMessages(runId, 200);
        peerDesc = peerRows
          .filter((row) => byNode.has(row.from) && byNode.has(row.to) && !mirrored.has(row.id))
          .map((row) => ({
            id: row.id,
            groupId,
            kind: 'peer_message' as const,
            fromAgentId: byNode.get(row.from)!,
            toAgentId: byNode.get(row.to)!,
            text: bound(row.text, TEXT_LIMIT),
            generation,
            createdAt: row.createdAt,
          }))
          .filter((event) => !boundary || event.createdAt < boundary.createdAt || (event.createdAt === boundary.createdAt && event.id < boundary.id))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
          .slice(0, fetchLimit);
      }
    } else if (groupId.startsWith('batch:')) {
      // Batch groups share the workflow topology but keep no peer timeline
      // of their own here: stored Huddle events for the group id only.
      const snapshot = await this.snapshot();
      if (!snapshot.groups.some((group) => group.groupId === groupId) && !storedDesc.length && !boundary) throw new HuddleError(404, '协作组不存在');
    } else if (native && Array.isArray(native.stored)) {
      if (native.missing || !native.group) throw new HuddleError(404, '协作组不存在');
      if (native.uncoveredMembers || !Array.isArray(native.peerEvents))
        throw new HuddleError(503, '协作组成员已变化，请重试');
      peerDesc = native.peerEvents.map(event => ({...event, text: bound(event.text, TEXT_LIMIT)}));
    } else {
      const group = this.loadGroups().find((row) => row.groupId === groupId);
      if (!group) throw new HuddleError(404, '协作组不存在');
      peerDesc = await this.peerGroupEvents(group, boundary, fetchLimit);
    }
    const mergedDesc = [...storedDesc, ...peerDesc].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    const hasMore = mergedDesc.length > limit;
    const page = mergedDesc.slice(0, limit).reverse();
    return { events: page, nextCursor: hasMore && page.length ? page[0].id : null };
  }

  // ---- Interactions ----------------------------------------------------------

  async respondInteraction(
    requestId: string,
    payload: {
      decision?: 'accept' | 'decline';
      answers?: Record<string, { answers: string[] }>;
      scope?: 'once' | 'turn' | 'group';
      isDangerous?: boolean;
      isOutOfBounds?: boolean;
      pattern?: string;
      turnId?: string;
    },
  ): Promise<{ ok: true; requestId: string; appliedScope: 'once' | 'turn' | 'group'; rule?: HiveApprovalRule }> {
    const hasDecision = payload.decision !== undefined;
    const hasAnswers = payload.answers !== undefined;
    if (hasDecision === hasAnswers) throw new HuddleError(400, '请提供 decision 或 answers');
    if (hasDecision && payload.decision !== 'accept' && payload.decision !== 'decline') {
      throw new HuddleError(400, '处理决定无效');
    }
    if (!this.port.respondInteraction || !this.port.pendingInteractions) {
      throw new HuddleError(400, '审批适配器未提供');
    }
    const pending = await this.port.pendingInteractions();
    const target = pending.find((item) => item.requestId === requestId);
    if (!target) {
      throw new HuddleError(404, '待处理请求不存在或已处理');
    }
    await this.port.respondInteraction(requestId, {
      ...(hasDecision ? { decision: payload.decision } : {}),
      ...(hasAnswers ? { answers: payload.answers } : {}),
    });

    // Apply batch approval scope gate in synchronous WASM policy: dangerous
    // commands or out-of-bounds paths always force `once` (detected server-side
    // as well as honoring caller-supplied flags).
    const detectedDangerous = Boolean(payload.isDangerous) || isDangerousApprovalSummary(target.summary);
    const detectedOutOfBounds = Boolean(payload.isOutOfBounds) || isOutOfBoundsApprovalSummary(target.summary);
    const requestedCode = payload.scope === 'group' ? 2 : payload.scope === 'turn' ? 1 : 0;
    const allowedCode = gatewayPolicy.huddle_approval_scope_allowed(
      requestedCode,
      detectedDangerous ? 1 : 0,
      detectedOutOfBounds ? 1 : 0,
    );
    const appliedScope: 'once' | 'turn' | 'group' =
      hasDecision && allowedCode === 2 ? 'group' : hasDecision && allowedCode === 1 ? 'turn' : 'once';

    let rule: HiveApprovalRule | undefined;
    let effectiveScope: 'once' | 'turn' | 'group' = 'once';
    if (appliedScope !== 'once' && payload.decision && this.canUseRustStorage()) {
      try {
        await this.ensureSchema();
        const snapshot = appliedScope === 'group' ? await this.snapshot().catch(() => undefined) : undefined;
        const resolvedGroupId = appliedScope === 'group'
          ? (snapshot?.pendingInteractions.find((item) => item.requestId === requestId)?.groupId ?? null)
          : null;
        const resolvedTurnId = appliedScope === 'turn'
          ? (payload.turnId ?? (target as { turnId?: string | null }).turnId ?? null)
          : null;
        const resolvedPattern = (payload.pattern ?? target.summary.slice(0, 120)).trim();
        // 校验落库 pattern 本身，防止借安全审批写入危险、越界、过短或与当前摘要无关的宽泛规则。
        const patternSafe =
          resolvedPattern.length >= 3 &&
          !isDangerousApprovalSummary(resolvedPattern) &&
          !isOutOfBoundsApprovalSummary(resolvedPattern) &&
          (payload.pattern === undefined || target.summary.startsWith(resolvedPattern));
        const scopeComplete = (appliedScope === 'group' ? Boolean(resolvedGroupId) : Boolean(resolvedTurnId)) && patternSafe;
        if (scopeComplete) {
          const res = await this.getBusWriter().busWrite<{ rule?: HiveApprovalRule }>({
            op: 'busWrite',
            action: 'upsertApprovalRule',
            id: `rule-${randomUUID()}`,
            scope: appliedScope,
            groupId: resolvedGroupId,
            turnId: resolvedTurnId,
            agentId: target.agentId,
            approvalType: target.kind,
            pattern: resolvedPattern,
            decision: payload.decision,
          });
          rule = res.rule;
          if (rule) effectiveScope = appliedScope;
        }
      } catch {
        // 宿主审批已完成；降级返回 once，避免调用方误以为批量规则已落库。
        effectiveScope = 'once';
      }
    }
    this.invalidate();
    if (payload.scope === undefined && !rule) {
      return { ok: true, requestId } as { ok: true; requestId: string; appliedScope: 'once' | 'turn' | 'group' };
    }
    return { ok: true, requestId, appliedScope: effectiveScope, ...(rule ? { rule } : {}) };
  }

  // ---- Agent Hive (Phase 1–3) -----------------------------------------------

  private async hiveRead<T>(mode: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.ensureSchema();
    const primary = await rustRead<T>('huddle_bus', { file: this.file, mode, ...params }).catch(() => undefined);
    if (primary !== undefined) return primary;
    const actionMap: Record<string, 'roomTasks' | 'blindRounds' | 'seatPolicies' | 'roomProposals' | 'approvalRules' | 'matchApprovalRule'> = {
      room_tasks: 'roomTasks',
      blind_rounds: 'blindRounds',
      seat_policies: 'seatPolicies',
      room_proposals: 'roomProposals',
      approval_rules: 'approvalRules',
      match_approval_rule: 'matchApprovalRule',
    };
    const action = actionMap[mode];
    if (!action) throw new HuddleError(500, '未知协作台查询');
    return this.busRead<T>({ action, ...params });
  }

  /**
   * Broadcast a message into `huddle_events` (readable by every room member)
   * and only enqueue mailbox wakes for explicit `mentions[]` via the existing
   * `port.sendMessage` path so peer ACL, loop guard, halving budget and quotas
   * stay intact. Unmentioned members are never woken.
   */
  async postGroupBroadcast(
    groupId: string,
    input: {
      text: string;
      requestId: string;
      mentions?: string[];
      fromAgentId?: string;
      operator?: string;
      rootAskId?: string;
      parentAskId?: string;
      blindRoundId?: string;
    },
  ): Promise<{ event: GroupEvent; wakeTargets: string[]; receipts: PeerReceipt[]; duplicate: boolean; failedTargets?: Array<{ agentId: string; error: string }> }> {
    const text = String(input.text ?? '').trim();
    if (!text) throw new HuddleError(400, '消息不能为空');
    if (text.length > TEXT_LIMIT) throw new HuddleError(400, `消息不能超过 ${TEXT_LIMIT} 字`);
    const requestId = bound(input.requestId, 160);
    if (!requestId) throw new HuddleError(400, '请求编号不能为空');
    await this.ensureSchema();
    const stamp = nowIso();
    const eventId = `evt-${randomUUID()}`;
    let res: { event?: GroupEvent; wakeTargets?: string[]; duplicate?: boolean };
    try {
      res = await this.getBusWriter().busWrite<{ event?: GroupEvent; wakeTargets?: string[]; duplicate?: boolean }>({
        op: 'busWrite',
        action: 'postGroupBroadcast',
        mentions: input.mentions ?? [],
        event: {
          id: eventId,
          groupId,
          fromAgentId: input.fromAgentId || null,
          text,
          generation: 1,
          clientRequestId: requestId,
          blindRoundId: input.blindRoundId || null,
          createdAt: stamp,
        },
      });
    } catch (error) {
      this.busWriteError(error);
    }
    const event = res.event!;
    const wakeTargets = res.wakeTargets ?? [];
    const receipts: PeerReceipt[] = [];
    const failedTargets: Array<{ agentId: string; error: string }> = [];
    if (!res.duplicate && wakeTargets.length && this.port.sendMessage) {
      const fromParticipant = input.fromAgentId ? await this.resolveAgent(input.fromAgentId) : undefined;
      for (const targetId of wakeTargets) {
        try {
          const toParticipant = await this.resolveAgent(targetId);
          if (!toParticipant || (!toParticipant.childId && !toParticipant.sessionId)) continue;
          const derived = createHash('sha256')
            .update(`${input.fromAgentId || 'human'}\0${groupId}\0${requestId}\0${targetId}`)
            .digest('hex')
            .slice(0, 48);
          const receipt = await this.port.sendMessage({
            groupId,
            kind: 'peer_message',
            fromAgentId: input.fromAgentId || null,
            operator: input.operator,
            fromChildId: fromParticipant?.childId,
            fromParticipantId: fromParticipant?.participantId,
            toAgentId: targetId,
            toParticipantId: toParticipant.participantId,
            toChildId: toParticipant.childId,
            toSessionId: toParticipant.sessionId || toParticipant.childId,
            text: `[群播 @你] ${text}`,
            requestId,
            peerClientRequestId: `huddle-bc-${derived}`,
            deliveryRequestId: `huddle-bc-${derived}`,
            generation: 1,
            // Explicit wake: an @mention must wake an idle recipient immediately
            // instead of sitting behind the tellWakeThreshold=10 batch gate.
            peerKind: 'ask',
            rootAskId: input.rootAskId,
            parentAskId: input.parentAskId,
          });
          receipts.push(receipt);
        } catch (error) {
          failedTargets.push({ agentId: targetId, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    this.invalidate();
    return {
      event,
      wakeTargets,
      receipts,
      duplicate: Boolean(res.duplicate),
      ...(failedTargets.length ? { failedTargets } : {}),
    };
  }

  async listRoomTasks(groupId: string): Promise<HiveRoomTask[]> {
    const res = await this.hiveRead<{ tasks?: HiveRoomTask[] }>('room_tasks', { groupId });
    return res.tasks ?? [];
  }

  async createRoomTasks(groupId: string, tasks: Array<{ taskId?: string; title: string; files?: string[] }>): Promise<HiveRoomTask[]> {
    await this.ensureSchema();
    const prepared = tasks.map((t) => ({
      taskId: t.taskId || `rt-${randomUUID()}`,
      title: t.title,
      files: t.files ?? [],
    }));
    let res: { tasks?: HiveRoomTask[] };
    try {
      res = await this.getBusWriter().busWrite<{ tasks?: HiveRoomTask[] }>({
        op: 'busWrite',
        action: 'createRoomTasks',
        groupId,
        tasks: prepared,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    this.invalidate();
    return res.tasks ?? [];
  }

  async claimRoomTask(
    groupId: string,
    taskId: string,
    input: { assigneeAgentId: string; expectedRevision?: number; files?: string[] },
  ): Promise<HiveRoomTask> {
    await this.ensureSchema();
    let res: { task: HiveRoomTask };
    try {
      res = await this.getBusWriter().busWrite<{ task: HiveRoomTask }>({
        op: 'busWrite',
        action: 'claimRoomTask',
        groupId,
        taskId,
        assigneeAgentId: input.assigneeAgentId,
        expectedRevision: input.expectedRevision,
        files: input.files,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    // Mirror acquired files into the in-memory WriteLeaseRegistry using its real object contract.
    const leases = this.port.writeLeases as {
      acquire?: (input: { scopeKey: string; holderTaskId: string; holderLabel?: string; path: string }) => unknown;
    } | undefined;
    if (leases && typeof leases.acquire === 'function') {
      for (const file of res.task.files) {
        try {
          leases.acquire({ scopeKey: groupId, holderTaskId: taskId, holderLabel: input.assigneeAgentId, path: file });
        } catch { /* SQLite check already enforced */ }
      }
    }
    this.invalidate();
    return res.task;
  }

  async completeRoomTask(
    groupId: string,
    taskId: string,
    input: { actorAgentId?: string; expectedRevision?: number; files?: string[]; status?: 'done' | 'closed' | 'open' },
  ): Promise<{ task: HiveRoomTask; autoReviewRequired: boolean }> {
    await this.ensureSchema();
    let res: { task: HiveRoomTask; releasedFiles?: string[]; autoReviewRequired?: boolean };
    try {
      res = await this.getBusWriter().busWrite<{ task: HiveRoomTask; releasedFiles?: string[]; autoReviewRequired?: boolean }>({
        op: 'busWrite',
        action: 'completeRoomTask',
        groupId,
        taskId,
        actorAgentId: input.actorAgentId,
        expectedRevision: input.expectedRevision,
        files: input.files,
        status: input.status ?? 'done',
      });
    } catch (error) {
      this.busWriteError(error);
    }
    const leases = this.port.writeLeases as {
      releaseByHolder?: (holderTaskId: string, scopeKey?: string) => number;
    } | undefined;
    if (leases && typeof leases.releaseByHolder === 'function') {
      try { leases.releaseByHolder(taskId, groupId); } catch { /* best-effort mirror release */ }
    }
    const autoReviewRequired = Boolean(res.autoReviewRequired);
    if (autoReviewRequired) {
      await this.triggerRoomAutoReview(groupId, res.task.reviewRound);
    }
    this.invalidate();
    return { task: res.task, autoReviewRequired };
  }

  private async triggerRoomAutoReview(groupId: string, reviewRound: number): Promise<void> {
    const policies = await this.listSeatPolicies(groupId);
    const reviewers = policies
      .filter((p) => p.tier === 'readonly' || p.tier === 'plan')
      .map((p) => p.agentId);
    const canWake = Boolean(this.port.sendMessage) && reviewers.length > 0;
    await this.postGroupBroadcast(groupId, {
      text: canWake
        ? `全组看板任务已完成（第 ${reviewRound} 轮交叉审查），请只读/规划席位核对改动文件并给出审查结论。`
        : reviewers.length
          ? `全组看板任务已完成（第 ${reviewRound} 轮），唤醒适配器未就绪，请人工通知只读/规划席位审查。`
          : `全组看板任务已完成（第 ${reviewRound} 轮），当前房间无只读/规划席位，请人工指定交叉审查。`,
      requestId: `auto-review-${groupId}-${reviewRound}`,
      mentions: canWake ? reviewers : [],
      operator: 'human',
    }).catch(() => {});
  }

  /** Forward incremental cursor query for Phase 4 cross-host federation. */
  async federationEvents(
    groupId: string,
    options: { afterEventId?: string; limit?: number } = {},
  ): Promise<{ events: GroupEvent[]; lastEventId: string | null; hasMore: boolean; cursorMissing?: boolean }> {
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
    if (this.canUseRustStorage()) {
      await this.ensureSchema();
      const res = await rustRead<{
        events?: GroupEvent[];
        lastEventId?: string | null;
        hasMore?: boolean;
        cursorMissing?: boolean;
      }>('huddle_bus', {
        file: this.file,
        mode: 'federation_events',
        groupId,
        limit,
        ...(options.afterEventId ? { afterEventId: options.afterEventId } : {}),
      });
      return {
        events: res?.events ?? [],
        lastEventId: res?.lastEventId ?? options.afterEventId ?? null,
        hasMore: Boolean(res?.hasMore),
        ...(res?.cursorMissing ? { cursorMissing: true } : {}),
      };
    }
    const page = await this.groupEvents(groupId, { limit: Math.min(100, limit), includeUnrevealed: false });
    let rows = page.events;
    if (options.afterEventId) {
      const idx = rows.findIndex((e) => e.id === options.afterEventId);
      if (idx < 0) return { events: [], lastEventId: options.afterEventId, hasMore: false, cursorMissing: true };
      rows = rows.slice(idx + 1);
    }
    return {
      events: rows,
      lastEventId: rows.length ? rows[rows.length - 1].id : (options.afterEventId ?? null),
      hasMore: false,
    };
  }

  async listBlindRounds(groupId: string, includeUnrevealed = false): Promise<HiveBlindRound[]> {
    const res = await this.hiveRead<{ rounds?: HiveBlindRound[] }>('blind_rounds', { groupId, includeUnrevealed });
    return res.rounds ?? [];
  }

  async startBlindRound(
    groupId: string,
    input: { prompt: string; participantIds?: string[]; fromAgentId?: string; operator?: string },
  ): Promise<{ round: HiveBlindRound; wakeTargets: string[] }> {
    await this.ensureSchema();
    const roundId = `br-${randomUUID()}`;
    const promptEventId = `evt-${randomUUID()}`;
    let res: { round: HiveBlindRound; wakeTargets: string[] };
    try {
      res = await this.getBusWriter().busWrite<{ round: HiveBlindRound; wakeTargets: string[] }>({
        op: 'busWrite',
        action: 'startBlindRound',
        groupId,
        roundId,
        promptEventId,
        prompt: input.prompt,
        participantIds: input.participantIds,
        fromAgentId: input.fromAgentId,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    // Wake participants with the prompt ONLY; their answers stay isolated in
    // `huddle_events` until the round flips to `revealed`.
    if (res.wakeTargets.length && this.port.sendMessage) {
      const fromParticipant = input.fromAgentId ? await this.resolveAgent(input.fromAgentId) : undefined;
      for (const targetId of res.wakeTargets) {
        const toParticipant = await this.resolveAgent(targetId);
        if (!toParticipant || (!toParticipant.childId && !toParticipant.sessionId)) continue;
        const derived = createHash('sha256')
          .update(`blind\0${roundId}\0${targetId}`)
          .digest('hex')
          .slice(0, 48);
        await this.port.sendMessage({
          groupId,
          kind: 'peer_message',
          fromAgentId: input.fromAgentId || null,
          operator: input.operator,
          fromChildId: fromParticipant?.childId,
          fromParticipantId: fromParticipant?.participantId,
          toAgentId: targetId,
          toParticipantId: toParticipant.participantId,
          toChildId: toParticipant.childId,
          toSessionId: toParticipant.sessionId || toParticipant.childId,
          text: `[盲答轮次 ${roundId}] 请独立作答并用 hive_blind_answer 提交，揭晓前不要读取他人答案：\n${input.prompt}`,
          requestId: `blind-${roundId}`,
          peerClientRequestId: `huddle-br-${derived}`,
          deliveryRequestId: `huddle-br-${derived}`,
          generation: 1,
          peerKind: 'ask',
        }).catch(() => {});
      }
    }
    this.invalidate();
    return res;
  }

  async submitBlindAnswer(
    groupId: string,
    roundId: string,
    input: { fromAgentId: string; text: string },
  ): Promise<{ eventId: string; round: HiveBlindRound; revealedNow: boolean }> {
    await this.ensureSchema();
    let res: { eventId: string; round: HiveBlindRound; revealedNow: boolean };
    try {
      res = await this.getBusWriter().busWrite<{ eventId: string; round: HiveBlindRound; revealedNow: boolean }>({
        op: 'busWrite',
        action: 'submitBlindAnswer',
        groupId,
        roundId,
        fromAgentId: input.fromAgentId,
        eventId: `evt-${randomUUID()}`,
        text: input.text,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    this.invalidate();
    return res;
  }

  /**
   * Resolves the strictest active Huddle seat policy for `agentId` (if the agent
   * belongs to an active room with an explicit seat policy). Used at dispatch
   * and delivery time to narrow — never widen — the base SubagentPolicy.
   */
  async resolveEffectiveSeatPolicy(agentId: string, projectPath: string): Promise<SubagentPolicy | undefined> {
    if (!agentId || !projectPath) return undefined;
    const allPolicies = await this.listSeatPolicies().catch(() => [] as HiveSeatPolicy[]);
    if (!allPolicies.length) return undefined;
    const matching = allPolicies.filter((p) => p.agentId === agentId);
    if (!matching.length) return undefined;
    const snapshot = await this.snapshot(true).catch(() => undefined);
    const activeGroupIds = new Set(snapshot?.groups.filter((g) => g.members.some((m) => m.agentId === agentId && !m.terminalState)).map((g) => g.groupId) ?? []);
    const activePolicies = activeGroupIds.size ? matching.filter((p) => activeGroupIds.has(p.groupId)) : [];
    if (!activePolicies.length) return undefined;
    let combined: SubagentPolicy | undefined;
    for (const row of activePolicies) {
      const next = seatTierToPolicy(row.tier, projectPath, `hive-seat:${row.groupId}`);
      combined = combined ? intersectSubagentPolicies(combined, next) : next;
    }
    return combined;
  }

  async listSeatPolicies(groupId?: string): Promise<HiveSeatPolicy[]> {
    const res = await this.hiveRead<{ seatPolicies?: HiveSeatPolicy[] }>('seat_policies', groupId ? { groupId } : {});
    return res.seatPolicies ?? [];
  }

  async setSeatPolicy(
    groupId: string,
    agentId: string,
    tier: HiveSeatTier,
  ): Promise<{ seatPolicy: HiveSeatPolicy; capabilities: ReturnType<typeof seatTierCapabilities> }> {
    await this.ensureSchema();
    const snapshot = await this.snapshot(true);
    const group = snapshot.groups.find((g) => g.groupId === groupId);
    const member = group?.members.find((m) => m.agentId === agentId);
    if (!group || !member) throw new HuddleError(404, '目标 Agent 不在该协作组中');
    const harness = (member.harness || 'codex') as Agent;
    const workspace = member.workspace || process.cwd();
    // Fail-closed capability validation via Rust WASM policy + assertSubagentCapability.
    try {
      validateSeatTierForHarness(harness, tier, workspace);
    } catch (error) {
      throw new HuddleError(400, error instanceof Error ? error.message : '当前执行器不支持该席位权限档位');
    }
    let res: { seatPolicy: HiveSeatPolicy };
    try {
      res = await this.getBusWriter().busWrite<{ seatPolicy: HiveSeatPolicy }>({
        op: 'busWrite',
        action: 'setSeatPolicy',
        groupId,
        agentId,
        tier,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    this.invalidate();
    return { seatPolicy: res.seatPolicy, capabilities: seatTierCapabilities(harness, workspace) };
  }

  async listRoomProposals(status?: 'pending' | 'approved' | 'rejected'): Promise<HiveRoomProposal[]> {
    const res = await this.hiveRead<{ proposals?: HiveRoomProposal[] }>('room_proposals', status ? { status } : {});
    return res.proposals ?? [];
  }

  async proposeRoom(
    callerChildId: string,
    input: { title: string; mode: HiveRoomMode; memberAgentIds: string[]; seatPolicies?: Record<string, HiveSeatTier>; requestId?: string },
  ): Promise<HiveRoomProposal> {
    await this.ensureSchema();
    const caller = await this.resolveAgent(callerChildId);
    const callerAgentId = caller?.agentId || callerChildId;
    let res: { proposal: HiveRoomProposal };
    try {
      res = await this.getBusWriter().busWrite<{ proposal: HiveRoomProposal }>({
        op: 'busWrite',
        action: 'proposeRoom',
        proposalId: `prop-${randomUUID()}`,
        callerAgentId,
        title: input.title,
        mode: input.mode,
        memberAgentIds: input.memberAgentIds,
        seatPolicies: input.seatPolicies ?? {},
        requestId: input.requestId,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    this.invalidate();
    return res.proposal;
  }

  async decideRoomProposal(
    proposalId: string,
    decision: 'approved' | 'rejected',
  ): Promise<{ proposal: HiveRoomProposal; group?: WorkGroup }> {
    await this.ensureSchema();
    const proposals = await this.listRoomProposals();
    const target = proposals.find((p) => p.proposalId === proposalId);
    if (!target) throw new HuddleError(404, '建房提案不存在');
    if (target.status !== 'pending') throw new HuddleError(409, '该建房提案已处理');

    let createdGroup: WorkGroup | undefined;
    if (decision === 'approved') {
      createdGroup = await this.createGroup({
        title: target.title,
        memberAgentIds: target.memberAgentIds,
        requestId: `proposal-${proposalId}`,
        operator: 'human',
      });
      for (const [agentId, tier] of Object.entries(target.seatPolicies)) {
        await this.setSeatPolicy(createdGroup.groupId, agentId, tier).catch(() => {});
      }
    }
    let res: { proposal: HiveRoomProposal };
    try {
      res = await this.getBusWriter().busWrite<{ proposal: HiveRoomProposal }>({
        op: 'busWrite',
        action: 'decideRoomProposal',
        proposalId,
        decision,
        createdGroupId: createdGroup?.groupId ?? null,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    this.invalidate();
    return { proposal: res.proposal, ...(createdGroup ? { group: createdGroup } : {}) };
  }

  async listApprovalRules(groupId?: string): Promise<HiveApprovalRule[]> {
    const res = await this.hiveRead<{ rules?: HiveApprovalRule[] }>('approval_rules', groupId ? { groupId } : {});
    return res.rules ?? [];
  }

  /** Match a pending interaction against unexpired `turn`/`group` approval rules. */
  async matchApprovalRule(input: {
    groupId?: string | null;
    turnId?: string | null;
    agentId?: string | null;
    approvalType: string;
    summary: string;
  }): Promise<HiveApprovalRule | null> {
    if (isDangerousApprovalSummary(input.summary) || isOutOfBoundsApprovalSummary(input.summary)) {
      return null;
    }
    const res = await this.hiveRead<{ rule?: HiveApprovalRule | null }>('match_approval_rule', {
      groupId: input.groupId ?? undefined,
      turnId: input.turnId ?? undefined,
      agentId: input.agentId ?? undefined,
      approvalType: input.approvalType,
      summary: input.summary,
    });
    return res.rule ?? null;
  }

  async revokeApprovalRule(ruleId: string): Promise<{ deleted: true; id: string }> {
    await this.ensureSchema();
    let res: { deleted?: boolean; id?: string };
    try {
      res = await this.getBusWriter().busWrite<{ deleted?: boolean; id?: string }>({
        op: 'busWrite',
        action: 'deleteApprovalRule',
        id: ruleId,
      });
    } catch (error) {
      this.busWriteError(error);
    }
    this.invalidate();
    return { deleted: true, id: res.id ?? ruleId };
  }

  /** Rebuild in-memory WriteLeaseRegistry entries from durable `claimed` room tasks after restart. */
  async hydrateRoomLeases(groupId: string): Promise<number> {
    const leases = this.port.writeLeases as {
      acquire?: (input: { scopeKey: string; holderTaskId: string; holderLabel?: string; path: string }) => { acquired?: boolean };
    } | undefined;
    if (!leases || typeof leases.acquire !== 'function') return 0;
    const tasks = await this.listRoomTasks(groupId);
    let restored = 0;
    for (const task of tasks) {
      if (task.status !== 'claimed' || !task.assigneeAgentId) continue;
      for (const file of task.files) {
        try {
          const result = leases.acquire({
            scopeKey: groupId,
            holderTaskId: task.taskId,
            holderLabel: task.assigneeAgentId,
            path: file,
          });
          if (result?.acquired) restored += 1;
        } catch { /* ignore conflicting duplicate mirrors */ }
      }
    }
    return restored;
  }

  /** Rebuild in-memory WriteLeaseRegistry entries across all active huddle rooms after gateway restart. */
  async hydrateAllRoomLeases(): Promise<number> {
    if (!this.port.writeLeases) return 0;
    const snap = await this.snapshot();
    let total = 0;
    for (const group of snap.groups) {
      if (group.kind !== 'huddle') continue;
      total += await this.hydrateRoomLeases(group.groupId);
    }
    return total;
  }

  private capabilityCtxOf(node: AgentNode): AgentActionCapabilityInput {
    const participant = this.participants.get(node.agentId);
    return {
      agentId: node.agentId,
      sessionId: node.sessionId || participant?.sessionId,
      childId: participant?.childId,
      participantId: participant?.participantId,
      taskId: node.taskId || participant?.participantId,
      groupId: node.groupId,
      harness: node.harness,
      status: node.status,
      terminalState: node.terminalState,
      waitingReason: node.waitingReason,
    };
  }

  /**
   * Conservative derivation for hosts that configured only the forwarding
   * port (existing fixtures): a live turn can be guided or interrupted, a
   * queued round can only be cancelled, everything else has no actions.
   * Production hosts provide `agentActions` and never rely on this.
   */
  private fallbackAgentActions(input: AgentActionCapabilityInput): AgentActionKind[] {
    if (input.terminalState) return [];
    if ((input.status === 'running' || input.status === 'waiting_approval') && input.sessionId) return ['steer', 'cancel'];
    if (input.waitingReason === 'queued' && input.taskId) return ['cancel'];
    if (input.status === 'waiting_lease' && input.sessionId) return ['cancel'];
    return [];
  }

  /**
   * The one availability source shared by the snapshot projection and the
   * action endpoint re-check. A failing probe grants nothing.
   */
  private async availableActionsFor(input: AgentActionCapabilityInput): Promise<AgentActionKind[]> {
    if (!this.port.agentAction) return [];
    if (this.port.agentActions) {
      try {
        return sanitizeAgentActions(await this.port.agentActions(input));
      } catch {
        return [];
      }
    }
    return this.fallbackAgentActions(input);
  }

  /**
   * Human intervention for one agent (steer/pause/resume/retry/cancel),
   * forwarded to the host port with server-resolved identity context.
   * Without a configured `agentAction` port this is an explicit 501 —
   * never a silent no-op. With a port, availability is re-derived from
   * the same probe as the snapshot at operation time; an action the
   * host does not currently support for this node is a 501 and is never
   * forwarded (no pause-as-stop, no resume/retry-as-new-send). The
   * lookup includes retained terminal nodes so a host-native retry,
   * if one is ever probed, stays addressable.
   */
  async agentAction(
    agentIdRaw: string,
    actionRaw: string,
    options: { text?: string; operator?: string } = {},
  ): Promise<{ ok: true; agentId: string; action: AgentActionKind; result: unknown }> {
    const actions: AgentActionKind[] = ['steer', 'pause', 'resume', 'retry', 'cancel'];
    if (!(actions as string[]).includes(actionRaw)) throw new HuddleError(400, `介入动作无效：${String(actionRaw || '')}`);
    const action = actionRaw as AgentActionKind;
    const agentId = bound(agentIdRaw, 512);
    if (!agentId || /[\u0000-\u001f]/.test(agentId)) throw new HuddleError(400, 'Agent 编号无效');
    const text = options.text !== undefined ? String(options.text) : undefined;
    if (text !== undefined && text.length > TEXT_LIMIT) throw new HuddleError(400, `消息不能超过 ${TEXT_LIMIT} 字`);
    if (action === 'steer' && !text?.trim()) throw new HuddleError(400, 'steer 需要提供 text');
    if (!this.port.agentAction) throw new HuddleError(501, 'Agent 介入动作尚未配置底层适配器');
    const snapshot = await this.snapshot(true);
    const node =
      snapshot.soloAgents.find((item) => item.agentId === agentId) ||
      snapshot.groups.flatMap((group) => group.members).find((member) => member.agentId === agentId);
    const participant = await this.resolveAgent(agentId);
    if (!node && !participant) throw new HuddleError(404, `Agent 不存在或未运行：${agentId}`);
    // Same-source re-check: recompute availability now, never trust the
    // snapshot the client rendered its buttons from.
    const capabilityInput: AgentActionCapabilityInput = node
      ? this.capabilityCtxOf(node)
      : {
          agentId,
          sessionId: participant!.sessionId || participant!.childId,
          childId: participant!.childId,
          participantId: participant!.participantId,
          taskId: participant!.participantId,
          groupId: null,
          harness: participant!.harness || '',
          status: 'idle',
        };
    const availableActions = await this.availableActionsFor(capabilityInput);
    if (!availableActions.includes(action)) {
      throw new HuddleError(501, `Agent 不支持动作 ${action}（无原生支持）`);
    }
    const result = await this.port.agentAction({
      agentId,
      action,
      ...(action === 'steer' ? { text: text!.trim() } : {}),
      sessionId: participant?.sessionId || node?.sessionId,
      childId: participant?.childId,
      participantId: participant?.participantId,
      taskId: node?.taskId || participant?.participantId,
      groupId: node?.groupId ?? null,
      operator: options.operator,
    });
    this.invalidate();
    return { ok: true, agentId, action, result: result ?? null };
  }

  // ---- Internal MCP surface (actor always resolved server-side) -------------

  async declareRole(callerChildId: string, role: string): Promise<AgentNode> {
    const caller = await this.resolveAgent(callerChildId);
    if (!caller) throw new HuddleError(403, '当前会话未绑定，不能声明角色');
    return this.setRole(caller.agentId, role, caller.agentId);
  }

  /** Injected identity worker, or the bus's own lazily created one (closed in close()). */
  private async resolveIdentity(input: HuddleIdentityInput): Promise<HuddleIdentityResult> {
    if (this.port.identity) return this.port.identity(input);
    return (this.identityWorker ??= new HuddleSubagents()).identity(input);
  }

  /**
   * Serialize one agent's huddle_me read-merge-write: the merge base must be
   * re-read after any concurrent patch commits, or two overlapping calls
   * would each merge against the same stale row and the later write would
   * silently drop the earlier one's other field.
   */
  private async serializedMeWrite<T>(agentId: string, write: () => Promise<T>): Promise<T> {
    const prior = this.meWriteChains.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = prior.then(() => current, () => current);
    this.meWriteChains.set(agentId, tail);
    await prior;
    try {
      return await write();
    } finally {
      release();
      if (this.meWriteChains.get(agentId) === tail) this.meWriteChains.delete(agentId);
    }
  }

  /**
   * Explicit self-introduction for the bound caller: name/charter persist
   * (empty string clears), doing is current-round only (empty clears).
   * Identity always comes from resolveAgent, never from the patch.
   */
  async huddleMe(callerChildId: string, patch: { name?: string; charter?: string; doing?: string }): Promise<AgentNode | undefined> {
    const caller = await this.resolveAgent(callerChildId, Object.keys(patch).length ? undefined : 'inspect');
    if (!caller) return undefined;
    const sessionId = caller.sessionId || caller.childId || callerChildId;
    const { name, charter } = await this.serializedMeWrite(caller.agentId, async () => {
      const stamp = nowIso();
      const patchFields = {
        ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.charter === undefined ? {} : { charter: patch.charter }),
      };
      const writeRust = async (fields: { patch?: typeof patchFields; merged?: { name: string | null; charter: string | null }; nameLimit?: number; charterLimit?: number }) => {
        await this.ensureSchema();
        try {
          const res = await this.getBusWriter().busWrite<{ name: string | null; charter: string | null }>({
            op: 'busWrite',
            action: 'setMe',
            agentId: caller.agentId,
            sessionId,
            childId: caller.childId || null,
            participantId: caller.participantId || null,
            ...fields,
            updatedAt: stamp,
          });
          return { name: res.name ?? null, charter: res.charter ?? null };
        } catch (error) {
          this.busWriteError(error);
        }
      };
      if (this.canUseRustStorage() && !this.port.identity) {
        return writeRust({ patch: patchFields, nameLimit: TASK_LIMIT, charterLimit: SUMMARY_LIMIT });
      }
      const existing = await this.meRowFor(caller.agentId, sessionId, caller.childId, caller.participantId);
      // A doing-only patch needs no merge: stored values ride through
      // unchanged and the hot progress path never waits on the worker.
      const merged = patch.name === undefined && patch.charter === undefined
        ? { name: existing?.name ?? null, charter: existing?.charter ?? null }
        : await this.resolveIdentity({
            name: existing?.name ?? null,
            charter: existing?.charter ?? null,
            patch: patchFields,
            nameLimit: TASK_LIMIT,
            charterLimit: SUMMARY_LIMIT,
          });
      if (this.canUseRustStorage()) return writeRust({ merged });
      this.database()
        .prepare('INSERT INTO huddle_me(agentId,sessionId,participantId,name,charter,updatedAt) VALUES(?,?,?,?,?,?) ON CONFLICT(agentId) DO UPDATE SET sessionId=excluded.sessionId,participantId=excluded.participantId,name=excluded.name,charter=excluded.charter,updatedAt=excluded.updatedAt')
        .run(existing?.agentId || caller.agentId, sessionId, caller.participantId || null, merged.name, merged.charter, stamp);
      return merged;
    });
    if (this.canUseRustStorage()) this.rememberMeWrite(caller.agentId, sessionId, caller.participantId, name, charter);
    if (patch.doing !== undefined) this.reportDoing(sessionId, patch.doing);
    this.invalidate();
    const refreshed = await this.snapshot(true);
    const matches = (agent: AgentNode) => agent.agentId === caller.agentId
      || (sessionId !== '' && (agent.sessionId === sessionId || agent.agentId === sessionId));
    const agent = refreshed.soloAgents.find(matches)
      || refreshed.groups.flatMap((group) => group.members).find((member) => matches(member) && !member.terminalState);
    if (agent) {
      const { recentActivities: _recentActivities, externalMail: _mail, ...nodeWithoutRecent } = agent;
      return nodeWithoutRecent;
    }
    const hot = this.hotFor(sessionId, caller.childId, caller.agentId);
    return {
      agentId: caller.agentId,
      sessionId,
      harness: caller.harness || harnessOfModel(caller.model || ''),
      workspace: caller.projectPath,
      projectName: projectNameOf(caller.projectPath),
      model: hot?.model || caller.model || '',
      role: null,
      currentTask: null,
      status: 'idle',
      groupId: caller.workflowRunId ? workflowGroupId(caller.workflowRunId) : null,
      startedAt: null,
      waitingSince: null,
      updatedAt: nowIso(),
      availableActions: [],
      ...(name ? { name } : {}),
      ...(charter ? { charter } : {}),
      ...(hot?.doing ? { doing: hot.doing, ...(hot.doingSource ? { doingSource: hot.doingSource } : {}) } : {}),
      ...(hot?.effort || sanitizeEffort(caller.effort) ? { effort: hot?.effort || sanitizeEffort(caller.effort) } : {}),
      ...(hot?.activity ? { activity: { ...hot.activity } } : {}),
      initiator: caller.workflowRunId
        ? { kind: 'workflow', label: '工作流' }
        : initiateFromParent({
            parentId: caller.parentId,
            parentTitle: caller.parentTitle,
            parentHarness: caller.parentHarness,
            remoteParent: caller.remoteParent,
            selfIds: new Set([caller.agentId, sessionId, caller.childId || ''].filter(Boolean)),
          }),
    };
  }

  private reportDoing(sessionId: string, text: string) {
    let entry = this.hotActivity.get(sessionId);
    if (!entry || entry.settled) {
      entry = { tools: new Map(), files: [], recent: [] };
      this.hotActivity.set(sessionId, entry);
      if (this.hotActivity.size > MAX_HOT_AGENTS) this.hotActivity.delete(this.hotActivity.keys().next().value!);
    }
    this.setHotDoing(entry, sanitizeProgressLabel(text), 'reported');
  }

  /** A dispatched task can supply a missing activity without a profile lookup. */
  noteDispatch(sessionId: string, label: string): void {
    const hot = this.hotActivity.get(sessionId);
    if (!label || this.closed || hot?.settled || (hot?.doing && hot.doingSource !== 'observed')) return;
    const text = sanitizeProgressLabel(label);
    if (text) this.reportDoing(sessionId, '委派：' + text);
  }

  private discoveryFileOverlap(left: string[], right: string[]): number {
    const normalize = (value: string) => value.replace(/\\/g, '/').replace(/^\.\//, '');
    const rightSet = new Set(right.map(normalize));
    let score = 0;
    for (const file of left) if (rightSet.has(normalize(file))) score += 10;
    const moduleOf = (file: string) => {
      const parts = normalize(file).split('/').filter(Boolean);
      return parts.length > 1 ? parts.slice(0, 2).join('/') : null;
    };
    const leftModules = new Set(left.map(moduleOf).filter(Boolean));
    for (const covered of new Set(right.map(moduleOf).filter(Boolean))) if (leftModules.has(covered)) score += 2;
    return score;
  }

  private discoveryActive(status: string): boolean {
    return status === 'running' || status === 'waiting_approval' || status === 'waiting_lease';
  }

  /** Validate a native discover_rank reply against the candidate ids sent. */
  private discoverRowIndexes(native: unknown, ids: readonly string[]): number[] | undefined {
    const rows = (native as { rows?: unknown } | undefined)?.rows;
    if (!Array.isArray(rows)) return undefined;
    const seen = new Set<number>();
    const indexes: number[] = [];
    const ties: number[] = [];
    for (const row of rows) {
      const record = row as { index?: unknown; agentId?: unknown; tie?: number } | null;
      const index = record?.index;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= ids.length
        || seen.has(index) || record?.agentId !== ids[index]) return undefined;
      if (typeof record?.tie !== 'number') return undefined;
      seen.add(index);
      ties[index] = record.tie;
      indexes.push(index);
    }
    return indexes.sort((a,b)=>ties[a]-ties[b]||ids[a].localeCompare(ids[b]));
  }

  /**
   * Discovery for a bound caller: same-group members, plus members the
   * existing peer authorization already allows this caller to address
   * (port.peerAuthorizedAgents → CrossHarnessTasks.peerLiveTargets scopes:
   * same-parent siblings, same-project sessions, direct main contacts,
   * grants, one workflow run). Visibility never grants send rights:
   * send_peer_message still re-checks identity/scope/depth at send time.
   * An initiator outside the caller's group (and not the caller) is reduced
   * to kind + generic label; group peers still see role, live activity,
   * project-relative files and the initiator's addressable session id. The
   * snapshot-only `recentActivities` timeline is stripped here (and never
   * enters the discovery registry cards either).
   */
  async discoverAgents(callerChildId: string): Promise<AgentNode[]> {
    const caller = await this.resolveAgent(callerChildId, 'inspect');
    if (!caller) throw new HuddleError(403, '当前会话未绑定');
    const snapshot = await this.snapshot(true);
    const all = [...snapshot.soloAgents, ...snapshot.groups.flatMap((group) => group.members)].filter((agent) => !agent.terminalState);
    const mine = all.find((agent) => agent.agentId === caller.agentId || (caller.sessionId && agent.sessionId === caller.sessionId));
    const group = mine?.groupId ? snapshot.groups.find((item) => item.groupId === mine.groupId) : undefined;
    const groupMembers = (group?.members || []).filter((member) => !member.terminalState);
    const callerIds = new Set([caller.agentId, caller.participantId, caller.childId, caller.sessionId, mine?.agentId, mine?.sessionId].filter(Boolean) as string[]);
    const groupAgentIds = new Set(groupMembers.map((member) => member.agentId));
    const groupSessionIds = new Set(groupMembers.flatMap((member) => [member.agentId, member.sessionId || '']).filter(Boolean));
    const mineWorkspace = mine?.workspace ? pathKey(mine.workspace) : '';
    const discoverable = (node: AgentNode): AgentNode => {
      const copy: AgentNode = {
        ...node,
        availableActions: [...node.availableActions],
        ...(node.activity ? { activity: { ...node.activity } } : {}),
        ...(node.files ? { files: [...node.files] } : {}),
        ...(node.initiator ? { initiator: { ...node.initiator } } : {}),
      };
      // The recent timeline is a local-snapshot surface only: peer
      // discovery keeps the single current `activity`, never the history.
      delete copy.recentActivities;
      delete copy.externalMail;
      // Cross-project direct discovery exposes only the public identity needed
      // to address the peer; project file/activity/task detail stays local.
      const crossProject = Boolean(mineWorkspace && node.workspace && pathKey(node.workspace) !== mineWorkspace);
      if (crossProject && node.groupId !== (mine?.groupId ?? null)) {
        delete copy.files;
        delete copy.activity;
        copy.currentTask = '';
        delete copy.changedFiles;
        delete copy.resultSummary;
        delete copy.writeLeases;
        delete copy.leaseConflict;
        if (copy.initiator) copy.initiator = labelOnlyInitiator(copy.initiator);
      }
      const initiator = copy.initiator;
      if (initiator?.sessionId || initiator?.agentId) {
        const initiatorInScope =
          (initiator.sessionId && (callerIds.has(initiator.sessionId) || groupSessionIds.has(initiator.sessionId))) ||
          (initiator.agentId && (callerIds.has(initiator.agentId) || groupAgentIds.has(initiator.agentId)));
        if (!initiatorInScope) copy.initiator = labelOnlyInitiator(initiator);
      }
      return copy;
    };
    const authorized = await this.port.peerAuthorizedAgents?.(callerChildId);
    const wanted = new Map<string, boolean>();
    for (const row of authorized ?? []) {
      for (const id of [row.agentId, row.sessionId, row.participantId]) {
        if (id) wanted.set(id, Boolean(row.crossGroupGrant || wanted.get(id)));
      }
    }
    // Host-side realtime facts per candidate: identity/authorization lookups,
    // initiator association and pathKey comparisons stay here; only the
    // resulting scalar flags (plus ids/updatedAt/files needed to dedup, score
    // overlap and sort) go to the native pure ranking in huddle_bus.
    const candidates = [...groupMembers, ...all];
    const prepared = candidates.map((node) => {
      const participantId = this.participants.get(node.agentId)?.participantId;
      const address = (node.sessionId ? wanted.get(node.sessionId) : undefined) ?? wanted.get(node.agentId) ?? (participantId ? wanted.get(participantId) : undefined);
      const parent = node.initiator;
      const related = Boolean((parent?.sessionId && (callerIds.has(parent.sessionId) || groupSessionIds.has(parent.sessionId))) ||
        (parent?.agentId && (callerIds.has(parent.agentId) || groupAgentIds.has(parent.agentId))));
      return {
        node,
        skip: !node.sessionId || callerIds.has(node.agentId) || callerIds.has(node.sessionId ?? ''),
        address: authorized === undefined ? -2 : address === undefined ? -1 : +address,
        member: +groupAgentIds.has(node.agentId),
        equalGroup: +(node.groupId === (mine?.groupId ?? null)),
        preferred: +(!!mine?.groupId && node.groupId === mine.groupId),
        workflow: +!!node.groupId?.startsWith('workflow:'),
        child: +(parent?.kind === 'session'),
        related: +related,
        local: +!!(mine && pathKey(node.workspace) === mineWorkspace),
        active: +this.discoveryActive(node.status),
      };
    });
    if (this.canUseRustStorage()) {
      try {
        const native = await rustRead<unknown>('huddle_bus', {
          file: this.file,
          mode: 'discover_rank',
          wide: false,
          mineFiles: mine?.files || [],
          candidates: prepared.map((entry) => ({
            id: entry.node.agentId,
            updatedAt: entry.node.updatedAt,
            skip: entry.skip ? 1 : 0,
            address: entry.address,
            member: entry.member,
            equalGroup: entry.equalGroup,
            preferred: entry.preferred,
            workflow: entry.workflow,
            child: entry.child,
            related: entry.related,
            local: entry.local,
            active: entry.active,
            files: entry.skip ? [] : entry.node.files || [],
          })),
        });
        const indexes = this.discoverRowIndexes(native, candidates.map((node) => node.agentId));
        if (indexes) return indexes.map((index) => discoverable(candidates[index]));
      } catch { /* fall through to the JS ranking below */ }
    }
    const found = new Map<string, {node:AgentNode;rank:number;overlap:number}>();
    for (const entry of prepared) {
      const node = entry.node;
      if (entry.skip || found.has(node.agentId)) continue;
      const rank=gatewayPolicy.peer_rank(0,entry.address,entry.member,entry.equalGroup,entry.preferred,
        entry.workflow,entry.child,entry.related,entry.local,entry.active);
      if(rank>=0)found.set(node.agentId,{node:discoverable(node),rank,overlap:this.discoveryFileOverlap(mine?.files||[],node.files||[])});
    }
    // Compute overlap once per candidate. Same-group peers precede file
    // matches, then local/active peers, then most recent activity.
    return [...found.values()].sort((a,b)=>(a.rank>>2)-(b.rank>>2)||b.overlap-a.overlap||a.rank-b.rank||
      (a.node.updatedAt<b.node.updatedAt?1:a.node.updatedAt>b.node.updatedAt?-1:0)||a.node.agentId.localeCompare(b.node.agentId))
      .map(row=>row.node);
  }

  async readHandoff(callerChildId: string, handoffId: string, expectedGeneration?: number): Promise<GroupEvent> {
    const caller = await this.resolveAgent(callerChildId);
    if (!caller) throw new HuddleError(403, '当前会话未绑定');
    const forbidden = () => new HuddleError(404, '找不到工件或无权读取');
    const generationOk = (generation: number) => expectedGeneration === undefined || generation === expectedGeneration;
    const snapshot = await this.snapshot(true);
    const mine =
      snapshot.soloAgents.find((agent) => agent.agentId === caller.agentId) ||
      snapshot.groups.flatMap((group) => group.members).find((member) => member.agentId === caller.agentId && !member.terminalState);

    // 1. Timeline events recorded by this service, same-group only, with the
    // workflow generation check for reopened runs.
    const runId = mine?.groupId?.startsWith('workflow:') ? mine.groupId.slice('workflow:'.length) : undefined;
    let stored: GroupEvent | null | undefined;
    let message: RawWorkflowMessage | null | undefined;
    if (this.canUseRustStorage()) {
      const row = await rustRead<{stored: GroupEvent | null; hidden?: boolean; message?: RawWorkflowMessage | null; external?: boolean}>('huddle_bus', {
        file: this.file, mode: 'read_handoff', id: handoffId, runId, callerAgentId: caller.agentId, includeUnrevealed: false,
      });
      if (!row || !('stored' in row)) throw new HuddleError(503, '协作组暂不可用，请重试');
      if (row.hidden) throw forbidden();
      stored = row.stored;
      if (!row.external) message = row.message ?? null;
    } else {
      const row = this.database().prepare('SELECT * FROM huddle_events WHERE id=?').get(handoffId) as (HuddleEventRow & { blindRoundId?: string | null }) | undefined;
      if (row?.blindRoundId) {
        const round = this.database().prepare('SELECT status FROM huddle_blind_rounds WHERE roundId=?').get(row.blindRoundId) as { status?: string } | undefined;
        if (round?.status !== 'revealed' && row.fromAgentId !== caller.agentId) throw forbidden();
      }
      stored = row && eventDto(row);
    }
    if (stored) {
      const party = stored.fromAgentId === caller.agentId || stored.toAgentId === caller.agentId;
      if (!party && mine?.groupId !== stored.groupId) throw forbidden();
      if (stored.groupId.startsWith('workflow:')) {
        const runId = stored.groupId.slice('workflow:'.length);
        const current = this.port.workflowGeneration?.(runId);
        if (current !== undefined && stored.generation < current) throw forbidden();
      }
      if (!generationOk(stored.generation)) throw forbidden();
      return stored;
    }

    // A delivered workflow message must still map to both nodes in this run.
    if (runId && mine?.groupId && this.port.workflowMessages) {
      if (message === undefined) {
        message = (await this.port.workflowMessages(runId, 200)).find(row => row.id === handoffId);
        if (message && (await this.mirroredPeerIdsAsync(mine.groupId)).has(handoffId)) message = null;
      }
      if (message) {
        const runs = this.port.workflowRuns ? await this.source('workflowRuns', () => this.port.workflowRuns!(), [] as WorkflowRunSummary[], 30_000) : [];
        const run = runs.find(item => item.runId === runId);
        const {from: fromNode, to: toNode} = message;
        const from = run?.nodes.find(node => node.nodeId === fromNode);
        const to = run?.nodes.find(node => node.nodeId === toNode);
        if (from && to) {
          const generation = this.port.workflowGeneration?.(runId) ?? 1;
          if (!generationOk(generation)) throw forbidden();
          return {
            id: handoffId, groupId: mine.groupId, kind: 'peer_message',
            fromAgentId: from.threadId || workflowAgentId(runId, from.nodeId),
            toAgentId: to.threadId || workflowAgentId(runId, to.nodeId),
            text: bound(message.text, TEXT_LIMIT), generation, createdAt: message.createdAt,
          };
        }
      }
    }

    // 3. The caller's own peer history (party-only by construction).
    if (this.port.peerHistory) {
      const remote = caller.remoteParent || caller.parentId?.startsWith('gemini-remote:');
      const rows = (await this.port.peerHistory(callerChildId, 100, remote ? undefined : {messageId: handoffId})) as Record<string, unknown>[];
      const row = rows.find((item) => String(item.messageId || item.id || '') === handoffId);
      if (row) {
        const senderParticipant = String(row.senderTaskId || '');
        const targetParticipant = String(row.targetTaskId || '');
        const reverse = (participantId: string): string => {
          for (const info of this.participants.values()) if (info.participantId === participantId) return info.agentId;
          return participantId;
        };
        if (!generationOk(1)) throw forbidden();
        return {
          id: handoffId,
          groupId: mine?.groupId || '',
          kind: 'peer_message',
          fromAgentId: senderParticipant ? reverse(senderParticipant) : null,
          toAgentId: targetParticipant ? reverse(targetParticipant) : null,
          text: bound(row.text, TEXT_LIMIT),
          generation: 1,
          createdAt: String(row.createdAt || nowIso()),
        };
      }
    }
    throw forbidden();
  }

  // ---- Stage-3 discovery registry ----------------------------------------

  private registryNow(): number {
    return this.options.now?.() ?? Date.now();
  }

  private registryTtlMs(): number {
    const ttl = this.options.registryTtlMs ?? DEFAULT_REGISTRY_TTL_MS;
    return Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_REGISTRY_TTL_MS;
  }

  private cardFrom(input: RegisterAgentInput, stamp: string): AgentCard {
    const nowMs = this.registryNow();
    return {
      agentId: input.agentId,
      harness: input.harness,
      workspace: input.workspace,
      role: input.role === undefined ? null : input.role === null ? null : bound(input.role, ROLE_LIMIT) || null,
      capabilities: [...new Set((input.capabilities || []).map((c) => bound(c, 64)).filter(Boolean))].slice(0, 32),
      status: mapRawStatus(input.status || 'idle'),
      scope: bound(input.scope || '', 256),
      updatedAt: stamp,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.participantId ? { participantId: input.participantId } : {}),
      ...(input.childId ? { childId: input.childId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(bound(input.name, TASK_LIMIT) ? { name: bound(input.name, TASK_LIMIT) } : {}),
      ...(bound(input.charter, SUMMARY_LIMIT) ? { charter: bound(input.charter, SUMMARY_LIMIT) } : {}),
      ...(bound(input.doing, TASK_LIMIT) ? { doing: bound(input.doing, TASK_LIMIT), ...(['reported', 'plan', 'commentary', 'observed'] as const).includes(input.doingSource as AgentDoingSource) ? { doingSource: input.doingSource } : {} } : {}),
      ...(sanitizeEffort(input.effort) ? { effort: sanitizeEffort(input.effort) } : {}),
      ...(input.initiator
        ? {
            initiator: {
              kind: (['session', 'workflow', 'remote_mcp', 'unknown'] as const).includes(input.initiator.kind) ? input.initiator.kind : 'unknown',
              label: bound(input.initiator.label, TITLE_LIMIT) || genericInitiatorLabel(input.initiator.kind),
              ...(bound(input.initiator.sessionId, 512) && !/[\u0000-\u001f]/.test(bound(input.initiator.sessionId, 512)) ? { sessionId: bound(input.initiator.sessionId, 512) } : {}),
              ...(bound(input.initiator.agentId, 512) && !/[\u0000-\u001f]/.test(bound(input.initiator.agentId, 512)) ? { agentId: bound(input.initiator.agentId, 512) } : {}),
              ...(bound(input.initiator.harness, 128) ? { harness: bound(input.initiator.harness, 128) } : {}),
            } as AgentInitiator,
          }
        : {}),
      heartbeatAt: stamp,
      expiresAt: new Date(nowMs + this.registryTtlMs()).toISOString(),
    };
  }

  registerAgent(input: RegisterAgentInput): AgentCard {
    const agentId = bound(input?.agentId, 512);
    const harness = bound(input?.harness, 128);
    const workspace = bound(input?.workspace, 4096);
    if (!agentId || /[\u0000-\u001f]/.test(agentId)) throw new HuddleError(400, 'Agent 编号无效');
    if (!harness) throw new HuddleError(400, 'Agent harness 不能为空');
    if (!workspace) throw new HuddleError(400, 'Agent 工作区不能为空');
    const stamp = new Date(this.registryNow()).toISOString();
    const isNew = !this.registry.has(agentId);
    const card = this.cardFrom({ ...input, agentId, harness, workspace }, stamp);
    this.registry.set(agentId, card);
    if (isNew) this.publishBusEvent({ type: 'agent.registered', agentId, workspace, summary: harness });
    return { ...card, capabilities: [...card.capabilities] };
  }

  heartbeatAgent(agentId: string, patch: Partial<RegisterAgentInput> = {}): AgentCard | null {
    this.expireStaleAgents();
    const existing = this.registry.get(agentId);
    if (!existing) return null;
    const stamp = new Date(this.registryNow()).toISOString();
    const merged: RegisterAgentInput = {
      agentId,
      harness: patch.harness || existing.harness,
      workspace: patch.workspace || existing.workspace,
      role: patch.role !== undefined ? patch.role : existing.role,
      capabilities: patch.capabilities || existing.capabilities,
      status: patch.status || existing.status,
      scope: patch.scope !== undefined ? patch.scope : existing.scope,
      sessionId: patch.sessionId || existing.sessionId,
      participantId: patch.participantId || existing.participantId,
      childId: patch.childId || existing.childId,
      parentId: patch.parentId || existing.parentId,
      model: patch.model || existing.model,
      kind: patch.kind || existing.kind,
      name: patch.name !== undefined ? patch.name : existing.name,
      effort: patch.effort !== undefined ? patch.effort : existing.effort,
      initiator: patch.initiator !== undefined ? patch.initiator : existing.initiator,
    };
    const card = this.cardFrom(merged, stamp);
    this.registry.set(agentId, card);
    if (card.status !== existing.status) {
      this.publishBusEvent({ type: 'agent.status', agentId, workspace: card.workspace, summary: card.status });
    }
    return { ...card, capabilities: [...card.capabilities] };
  }

  unregisterAgent(agentId: string): boolean {
    const existed = this.registry.delete(agentId);
    if (existed) this.publishBusEvent({ type: 'agent.expired', agentId, summary: 'unregistered' });
    return existed;
  }

  expireStaleAgents(): string[] {
    const nowMs = this.registryNow();
    const removed: string[] = [];
    for (const [agentId, card] of [...this.registry]) {
      if (Date.parse(card.expiresAt) <= nowMs) {
        this.registry.delete(agentId);
        removed.push(agentId);
        this.publishBusEvent({ type: 'agent.expired', agentId, workspace: card.workspace, summary: 'heartbeat timeout' });
      }
    }
    return removed;
  }

  private matchingAgentCards(filter: AgentCardFilter = {}): AgentCard[] {
    this.expireStaleAgents();
    const workspacePrefix = filter.workspacePrefix ? pathKey(filter.workspacePrefix) : '';
    return [...this.registry.values()]
      .filter((card) => !filter.harness || card.harness === filter.harness)
      .filter((card) => !filter.status || card.status === filter.status)
      .filter((card) => !filter.scope || card.scope === filter.scope)
      .filter((card) => !workspacePrefix || pathKey(card.workspace).startsWith(workspacePrefix));
  }

  listAgentCards(filter: AgentCardFilter = {}): AgentCard[] {
    const limit = Math.max(1, Math.min(500, Number(filter.limit) || 200));
    return this.matchingAgentCards(filter)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.agentId.localeCompare(b.agentId)))
      .slice(0, limit)
      .map((card) => ({ ...card, capabilities: [...card.capabilities] }));
  }

  /**
   * Machine-wide discovery for a bound caller: every other live card,
   * optionally filtered. The caller is resolved server-side from its
   * child binding; an unbound caller gets 403, never an empty list that
   * could be mistaken for "no agents".
   */
  async discoverAgentsWide(callerChildId: string, filter: AgentCardFilter = {}): Promise<AgentCard[]> {
    const caller = await this.resolveAgent(callerChildId, 'inspect');
    if (!caller) throw new HuddleError(403, '当前会话未绑定');
    const callerIds = new Set([caller.agentId, caller.participantId, caller.childId, caller.sessionId].filter(Boolean) as string[]);
    // Machine-wide cards keep their historical fields (agent/workspace/
    // role/status/model and the addressable participant/child/session ids)
    // but never gain the new detail surface: no currentTask, no activity,
    // no files, no initiator ids or labels beyond generic kind/label, and
    // no parentId. Seeing a card still does not authorize sending.
    // Rank before applying the caller's limit: same-workspace and active
    // cards first (a workflow caller's cards carry the run id as scope),
    // then most recently updated; the historical registry stays searchable
    // through the same filters with a larger explicit limit.
    const wantedLimit = Math.max(1, Math.min(500, Number(filter.limit) || 200));
    const callerWorkspace = caller.projectPath ? pathKey(caller.projectPath) : '';
    const callerWorkflow = caller.workflowRunId || '';
    // Priority: same workflow (scope), then same-workspace active, other
    // active, continuable idle; cards carry no file surface, so the
    // file-overlap tier only exists in group discovery above.
    // Wide visibility: main sessions and workflow cards are public;
    // subordinates (real parentId or session initiator) stay hidden
    // unless an explicit grant pairs them with the caller or the caller
    // is their parent. Synthetic live:/workflow-run: parents are not
    // subordination (see initiateFromParent).
    const grantPartnerIds = new Set<string>();
    try {
      let resolved = false;
      if (this.canUseRustStorage()) {
        await this.ensureSchema();
        const native = await rustRead<{ grantPartnerIds?: string[] }>('huddle_bus', {
          file: this.file,
          mode: 'groups',
          callerIds: [...callerIds],
        });
        if (Array.isArray(native?.grantPartnerIds)) {
          for (const id of native.grantPartnerIds) grantPartnerIds.add(id);
          resolved = true;
        }
      }
      if (!resolved) {
        const groups = this.canUseRustStorage()
          ? (await this.readBusSnapshot())?.huddleRows ?? []
          : this.loadGroups();
        for (const groupRow of groups) for (const link of groupRow.grantLinks) {
          if (link.active === false) continue;
          if (callerIds.has(link.leftAgentId)) grantPartnerIds.add(link.rightAgentId);
          if (callerIds.has(link.rightAgentId)) grantPartnerIds.add(link.leftAgentId);
        }
      }
    } catch { /* grants are additive visibility, never a hard dependency */ }
    try {
      for (const row of ((await this.port.listPeerGrants?.()) ?? []) as Array<Record<string, unknown>>) {
        if (row.revokedAt) continue;
        const ids = [row.leftId, row.rightId, row.leftChild, row.rightChild].filter((v): v is string => typeof v === 'string' && Boolean(v));
        if (ids.some((id) => callerIds.has(id))) for (const id of ids) grantPartnerIds.add(id);
      }
    } catch { /* same as above */ }
    // Filter against the full matching registry before ranking or limiting:
    // a newer unrelated card must never push a same-workspace session out of
    // a pre-truncated window. Private child cards are removed here as well,
    // so their ids and flags never enter the native ranking payload.
    const cards = this.matchingAgentCards(filter);
    // Same split as group discovery: grant/self/parent association and the
    // workspace pathKey stay host-side; Rust ranks, sorts and truncates the
    // scalar flags. Parent/initiator detail never leaves this process.
    const prepared = cards.map((card) => {
      const ids = [card.agentId, card.participantId, card.childId, card.sessionId];
      const granted = ids.some((id) => id && grantPartnerIds.has(id));
      const related = [card.parentId, card.initiator?.sessionId, card.initiator?.agentId].some((id) => id && callerIds.has(id));
      const child = !!(card.parentId && !card.parentId.startsWith('live:') && !card.parentId.startsWith('workflow-run:')) || card.initiator?.kind === 'session';
      return {
        card,
        skip: ids.some((id) => id && callerIds.has(id)),
        address: granted ? 1 : -1,
        preferred: +(!!callerWorkflow && card.scope === callerWorkflow),
        workflow: +card.scope.startsWith('workflow:'),
        child: +child,
        related: +related,
        local: +(!!callerWorkspace && pathKey(card.workspace) === callerWorkspace),
        active: +this.discoveryActive(card.status),
      };
    });
    const present = (card: AgentCard) => {
      const { parentId: _parentId, initiator, ...publicCard } = card;
      return {
        ...publicCard,
        capabilities: [...card.capabilities],
        ...(initiator ? { initiator: labelOnlyInitiator(initiator) } : {}),
      };
    };
    // Mirror the wide branch of policy/peers.rs::peer_rank before IPC: only
    // public cards, visible related cards, workflow cards, and explicit grant
    // partners remain. The native side still computes the authoritative rank.
    const visible = prepared.filter((entry) => !entry.skip
      && (!entry.child || entry.workflow !== 0 || entry.related !== 0 || entry.address === 1));
    if (this.canUseRustStorage() && visible.length) {
      try {
        const native = await rustRead<unknown>('huddle_bus', {
          file: this.file,
          mode: 'discover_rank',
          wide: true,
          limit: wantedLimit,
          candidates: visible.map((entry) => ({
            id: entry.card.agentId,
            updatedAt: entry.card.updatedAt,
            skip: entry.skip ? 1 : 0,
            address: entry.address,
            preferred: entry.preferred,
            workflow: entry.workflow,
            child: entry.child,
            related: entry.related,
            local: entry.local,
            active: entry.active,
          })),
        });
        const indexes = this.discoverRowIndexes(native, visible.map((entry) => entry.card.agentId));
        if (indexes) return indexes.slice(0,wantedLimit).map((index) => present(visible[index].card));
      } catch { /* fall through to the JS ranking below */ }
    }
    return visible
      .flatMap((entry) => {
        const rank = gatewayPolicy.peer_rank(1, entry.address, 0, 0, entry.preferred, entry.workflow,
          entry.child, entry.related, entry.local, entry.active);
        return rank < 0 ? [] : [{ card: entry.card, rank }];
      })
      .sort((a, b) => a.rank - b.rank || (a.card.updatedAt < b.card.updatedAt ? 1 : a.card.updatedAt > b.card.updatedAt ? -1 : 0)
        || a.card.agentId.localeCompare(b.card.agentId))
      .slice(0, wantedLimit)
      .map(({ card }) => present(card));
  }

  /**
   * Ensure peer authorization for a discovered pair through the existing
   * Huddle grant path (human-confirmed groups already call this via
   * ensureGrant). Returns `scoped: true` when the pair is already covered
   * by the live/sibling scopes and needs no grant row. Callers on the
   * agent-facing surface must not expose this as self-service grant
   * creation without operator confirmation; admin/Huddle flows own it.
   */
  async grantPeerAccess(callerChildId: string, targetAgentId: string, maxMessages: number): Promise<{ grantId: string | null; owned: boolean; scoped: boolean }> {
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > GRANT_MAX_MESSAGES) {
      throw new HuddleError(400, `授权消息上限须为 1-${GRANT_MAX_MESSAGES}`);
    }
    const caller = await this.resolveAgent(callerChildId);
    if (!caller) throw new HuddleError(403, '当前会话未绑定');
    const target = await this.resolveAgent(targetAgentId);
    if (!target) throw new HuddleError(404, `Agent 不存在或未运行：${targetAgentId}`);
    const link = await this.ensureGrant(caller, target, maxMessages);
    if (!link) return { grantId: null, owned: false, scoped: true };
    return { grantId: link.grantId, owned: link.owned, scoped: false };
  }

  private refreshRegistryFromSnapshot(snapshot: HuddleSnapshot): number {
    const stamp = new Date(this.registryNow()).toISOString();
    let count = 0;
    const all = [...snapshot.soloAgents, ...snapshot.groups.flatMap((group) => group.members)].filter((agent) => !agent.terminalState);
    for (const agent of all) {
      const participant = this.participants.get(agent.agentId);
      const card = this.cardFrom({
        agentId: agent.agentId,
        harness: agent.harness,
        workspace: agent.workspace,
        role: agent.role,
        capabilities: this.registry.get(agent.agentId)?.capabilities || [],
        status: agent.status,
        scope: agent.groupId || '',
        sessionId: agent.sessionId,
        participantId: participant?.participantId,
        childId: participant?.childId,
        parentId: participant?.parentId || undefined,
        model: agent.model || participant?.model || undefined,
        kind: participant?.kind,
        name: agent.name,
        charter: agent.charter,
        doing: agent.doing,
        doingSource: agent.doingSource,
        effort: agent.effort,
        initiator: agent.initiator,
      }, agent.updatedAt && !Number.isNaN(Date.parse(agent.updatedAt)) ? agent.updatedAt : stamp);
      // Snapshot-derived cards keep the snapshot timestamp for display but
      // heartbeat freshness is the registry clock (expiry uses expiresAt).
      card.heartbeatAt = stamp;
      card.expiresAt = new Date(this.registryNow() + this.registryTtlMs()).toISOString();
      this.registry.set(agent.agentId, card);
      count++;
    }
    return count;
  }

  /**
   * Re-report mount point after a gateway restart: rebuild registry cards
   * from the port sources (workflow runs / live agents) that the snapshot
   * already aggregates. Best-effort and non-blocking by contract — hosts
   * must never fail because the bus could not re-report; returns the
   * number of cards refreshed (0 on any failure).
   */
  async reannounce(): Promise<number> {
    try {
      return this.refreshRegistryFromSnapshot(await this.snapshot(true));
    } catch {
      return 0;
    }
  }

  // ---- Stage-3 standardized bus events ------------------------------------

  publishBusEvent(input: Omit<BusEvent, 'id' | 'createdAt'>): BusEvent {
    if (!BUS_EVENT_TYPES.has(input.type)) throw new HuddleError(400, `未知事件类型：${String(input.type)}`);
    const event: BusEvent = {
      ...input,
      id: `bus-${randomUUID()}`,
      summary: input.summary ? bound(input.summary, SUMMARY_LIMIT) : undefined,
      createdAt: new Date(this.registryNow()).toISOString(),
    };
    this.busRing.push(event);
    if (this.busRing.length > BUS_RING_LIMIT) this.busRing.splice(0, this.busRing.length - BUS_RING_LIMIT);
    for (const { listener, filter } of [...this.busListeners]) {
      if (filter?.types && !filter.types.includes(event.type)) continue;
      if (filter?.agentId && event.agentId !== filter.agentId) continue;
      if (filter?.workspacePrefix && !(event.workspace && pathKey(event.workspace).startsWith(pathKey(filter.workspacePrefix)))) continue;
      try { listener(event); } catch { /* a broken subscriber never blocks the publisher */ }
    }
    return event;
  }

  /** Publish on behalf of a bound caller; sender identity is forced server-side. */
  async publishEventForCaller(callerChildId: string, input: { type: BusEventType; summary?: string; data?: unknown; generation?: number; agentId?: string }): Promise<BusEvent> {
    const caller = await this.resolveAgent(callerChildId);
    if (!caller) throw new HuddleError(403, '当前会话未绑定，不能发布事件');
    if (input.type === 'agent.status' && input.summary) {
      const doing = sanitizeProgressLabel(input.summary);
      if (doing && !['running', 'idle', 'error', 'waiting_approval', 'waiting_lease'].includes(doing)) {
        this.reportDoing(caller.sessionId || caller.childId || caller.agentId, doing);
        this.invalidate();
      }
    }
    return this.publishBusEvent({
      type: input.type,
      agentId: caller.agentId,
      threadId: caller.sessionId || caller.childId,
      workspace: caller.projectPath,
      summary: input.summary,
      data: input.data,
      generation: input.generation,
    });
  }

  subscribeBusEvents(listener: (event: BusEvent) => void, filter?: BusEventFilter): () => void {
    const entry = { listener, filter };
    this.busListeners.add(entry);
    return () => { this.busListeners.delete(entry); };
  }

  recentBusEvents(limit = 50): BusEvent[] {
    return this.busRing.slice(-Math.max(1, Math.min(BUS_RING_LIMIT, limit)));
  }

  // ---- Stage-3 bounded handoff --------------------------------------------

  /**
   * Bus-level bounded handoff: 8000-char cap (rejects, never truncates),
   * generation must match the current workflow generation when one is
   * supplied for a workflow group, and the sender is always the bound
   * caller. WorkflowStudio node_handoffs keep their own storage; this is
   * the shared contract shape both sides honor.
   */
  async putHandoff(callerChildId: string, input: PutHandoffInput): Promise<GroupEvent> {
    const caller = await this.resolveAgent(callerChildId);
    if (!caller) throw new HuddleError(403, '当前会话未绑定，不能交付工件');
    const text = String(input.text ?? '');
    if (!text.trim()) throw new HuddleError(400, '工件不能为空');
    if (text.length > TEXT_LIMIT) throw new HuddleError(400, `工件不能超过 ${TEXT_LIMIT} 字`);
    const toAgentId = input.toAgentId ? bound(input.toAgentId, 512) : undefined;
    if (toAgentId && toAgentId === caller.agentId) throw new HuddleError(400, '不能向自己交付工件');
    const groupId = bound(input.groupId || '', 256) || `direct:${caller.agentId}`;
    const directGroup = `direct:${caller.agentId}`;
    const snapshot = groupId !== directGroup || toAgentId ? await this.snapshot(true) : undefined;
    let group: WorkGroup | undefined;
    if (groupId !== directGroup) {
      group = snapshot!.groups.find((candidate) => candidate.groupId === groupId && candidate.memberAgentIds.includes(caller.agentId));
      if (!group) throw new HuddleError(403, '只能向自己当前所属的协作组交付工件');
    }
    if (toAgentId) {
      const sameGroup = Boolean(group && (group.memberAgentIds.includes(toAgentId) || group.members.some((member) => member.agentId === toAgentId && !member.terminalState)))
        || Boolean(!group && snapshot!.groups.some((candidate) => candidate.memberAgentIds.includes(caller.agentId)
          && (candidate.memberAgentIds.includes(toAgentId) || candidate.members.some((member) => member.agentId === toAgentId && !member.terminalState))));
      if (!sameGroup) {
        const authorized = await this.port.peerAuthorizedAgents?.(callerChildId);
        const ids = new Set<string>();
        for (const row of authorized ?? []) for (const id of [row.agentId, row.sessionId, row.participantId]) if (id) ids.add(id);
        if (!ids.has(toAgentId)) throw new HuddleError(403, '目标不在同组或未获 peer 授权');
      }
    }
    let generation = input.generation ?? 1;
    if (!Number.isInteger(generation) || generation < 1) throw new HuddleError(400, '工件代次无效');
    if (groupId.startsWith('workflow:')) {
      const runId = groupId.slice('workflow:'.length);
      const current = this.port.workflowGeneration?.(runId);
      if (current !== undefined) {
        if (input.generation !== undefined && input.generation !== current) throw new HuddleError(400, '工件代次已过时');
        generation = current;
      }
    }
    const requestId = input.requestId ? bound(input.requestId, 160) : undefined;
    if (requestId) {
      const existing = await this.findEventByClientRequestAsync(groupId, requestId);
      if (existing) {
        if (existing.kind !== 'handoff' || existing.fromAgentId !== caller.agentId || existing.text !== text || existing.toAgentId !== (toAgentId || null)) {
          throw new HuddleError(400, '请求编号已用于其他工件交付');
        }
        return eventDto(existing);
      }
      const key = `${groupId}\0${requestId}`;
      if (this.groupSendInflight.has(key)) throw new HuddleError(400, '请求编号已用于群聊消息');
      const inflight = this.handoffInflight.get(key);
      if (inflight) {
        if (inflight.fromAgentId !== caller.agentId || inflight.toAgentId !== (toAgentId || null) || inflight.text !== text) {
          throw new HuddleError(400, '请求编号已用于其他工件交付');
        }
        return inflight.promise;
      }
      const promise = this.putHandoffFresh(caller, groupId, toAgentId || null, text, generation, requestId);
      this.handoffInflight.set(key, { promise, fromAgentId: caller.agentId, toAgentId: toAgentId || null, text });
      try {
        return await promise;
      } finally {
        if (this.handoffInflight.get(key)?.promise === promise) this.handoffInflight.delete(key);
      }
    }
    return this.putHandoffFresh(caller, groupId, toAgentId || null, text, generation, null);
  }

  private async putHandoffFresh(
    caller: ParticipantInfo,
    groupId: string,
    toAgentId: string | null,
    text: string,
    generation: number,
    requestId: string | null,
  ): Promise<GroupEvent> {
    const event: Omit<HuddleEventRow, 'seq'> = {
      id: `evt-${randomUUID()}`,
      groupId,
      kind: 'handoff',
      fromAgentId: caller.agentId,
      toAgentId: toAgentId || null,
      text,
      generation,
      clientRequestId: requestId || null,
      peerMessageId: null,
      createdAt: new Date(this.registryNow()).toISOString(),
    };
    const inserted = await this.insertEventWithRevision(event, '请求编号已用于其他工件交付');
    if (inserted.duplicate && inserted.event) return eventDto(inserted.event);
    this.invalidate();
    this.publishBusEvent({
      type: 'artifact.ready',
      agentId: caller.agentId,
      threadId: caller.sessionId || caller.childId,
      workspace: caller.projectPath,
      summary: text.slice(0, SUMMARY_LIMIT),
      generation,
    });
    return eventDto(event);
  }
}
