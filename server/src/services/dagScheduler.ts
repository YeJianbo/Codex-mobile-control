import { gatewayPolicy } from './gatewayPolicy.js';
import type { CollaborationArtifact } from './collaborationArtifacts.js';

// DAG dependency scheduling, bounded auto-fix loops and context inheritance
// for multi-agent batches (Batch E / P0-5). This module is deliberately
// self-contained: it only reads artifact state through a structural
// ArtifactRegistry-shaped reader and never mutates nodes, tasks or artifacts.
// crossHarnessTasks.ts can drive it later by feeding mutation results back
// through `evaluateDagReadiness` state maps.
//
// Scheduling semantics summary:
//   all_success    every predecessor completed
//   all_settled    every predecessor reached a terminal outcome
//   any_success    at least one predecessor completed
//   artifact_ready required artifacts reached their minRevision (may be
//                  earlier than the producing task finishing)
//   manual         predecessors completed + explicit manual approval
// A node whose predecessor is blocked-derived (rather than directly failed)
// is reported `unreachable` so cascades stay distinguishable from root-cause
// failures. Invalid graphs (unknown refs, duplicates, cycles) make
// `evaluateDagReadiness` throw DagGraphError; use `validateDagGraph` to get
// the same findings as data.

export type { CollaborationArtifact };

/** Spec terminology alias for the registry's artifact record. */
export type ArtifactRecord = CollaborationArtifact;

/** Minimal structural view of ArtifactRegistry used for artifact lookups. */
export interface DagArtifactReader {
  get(
    scopeKey: string,
    artifactId: string,
    revision?: number,
  ): CollaborationArtifact | undefined;
}

export type DependencyMode =
  | 'all_success'
  | 'all_settled'
  | 'any_success'
  | 'artifact_ready'
  | 'manual';

export const DAG_DEPENDENCY_MODES: readonly DependencyMode[] = [
  'all_success',
  'all_settled',
  'any_success',
  'artifact_ready',
  'manual',
];

export type ContextInheritMode = 'none' | 'handoff' | 'selective' | 'resume';

export const CONTEXT_INHERIT_MODES: readonly ContextInheritMode[] = [
  'none',
  'handoff',
  'selective',
  'resume',
];

export type DagNodeKind =
  | 'agent'
  | 'build'
  | 'test'
  | 'diff'
  | 'verify'
  | 'review'
  | 'condition';

export const DAG_NODE_KINDS: readonly DagNodeKind[] = [
  'agent',
  'build',
  'test',
  'diff',
  'verify',
  'review',
  'condition',
];

export interface DagRequiredArtifact {
  scopeKey?: string;
  artifactId: string;
  minRevision?: number;
}

export interface DagSelectiveSource {
  messageIds?: string[];
  artifactIds?: string[];
  files?: string[];
}

export interface DagNodeInput {
  /** Graph identity. When omitted, `taskId` then `label` are used. */
  nodeId?: string;
  label?: string;
  taskId?: string;
  dependsOn?: string[];
  dependencyMode?: DependencyMode;
  requiredArtifacts?: DagRequiredArtifact[];
  inherit?: ContextInheritMode;
  selectiveSource?: DagSelectiveSource;
  maxFixRounds?: number;
  nodeKind?: DagNodeKind;
  /** Node this node rolls back to on failure (overrides chain inference). */
  fixResponsibleNodeId?: string;
  /** Exclusive resources this node currently holds (deadlock detection). */
  holds?: string[];
  heldResources?: string[];
  /** Resources this node is waiting to acquire (deadlock detection). */
  waitsFor?: string[];
  waitingFor?: string[];
}

export interface NormalizedDagNode {
  nodeId: string;
  label?: string;
  taskId?: string;
  dependsOn: string[];
  dependencyMode: DependencyMode;
  requiredArtifacts: DagRequiredArtifact[];
  inherit: ContextInheritMode;
  selectiveSource?: DagSelectiveSource;
  maxFixRounds?: number;
  nodeKind?: DagNodeKind;
  fixResponsibleNodeId?: string;
  holds: string[];
  waitsFor: string[];
}

// --- Graph validation ------------------------------------------------------

export type DagValidationErrorKind =
  | 'missing_node_id'
  | 'duplicate_node'
  | 'unknown_dependency'
  | 'self_dependency'
  | 'cycle'
  | 'invalid_dependency_mode'
  | 'invalid_inherit_mode'
  | 'invalid_node_kind'
  | 'invalid_depends_on'
  | 'invalid_required_artifact'
  | 'invalid_max_fix_rounds'
  | 'invalid_selective_source';

export interface DagValidationError {
  kind: DagValidationErrorKind;
  nodeId?: string;
  dependency?: string;
  /** Closed cycle path, e.g. ['A', 'B', 'A'] renders as "A -> B -> A". */
  cycle?: string[];
  message: string;
}

export interface DagValidationResult {
  valid: boolean;
  errors: DagValidationError[];
  /** Each cycle as a closed node path (first node repeated at the end). */
  cycles: string[][];
  /** Best-effort normalized nodes (missing-id entries dropped, first duplicate kept). */
  nodes: NormalizedDagNode[];
}

export class DagGraphError extends Error {
  readonly errors: DagValidationError[];
  readonly cycles: string[][];
  constructor(result: DagValidationResult) {
    const parts = result.errors.map((error) => error.message);
    if (result.cycles.length > 0) {
      parts.push(`cycles: ${result.cycles.map(formatCyclePath).join('; ')}`);
    }
    super(`Invalid DAG graph: ${parts.join('; ') || 'unknown error'}`);
    this.name = 'DagGraphError';
    this.errors = result.errors;
    this.cycles = result.cycles;
  }
}

export function formatCyclePath(cycle: string[]): string {
  return cycle.join(' -> ');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function stringArrayOrErrors(
  value: unknown,
  field: string,
  nodeId: string | undefined,
  errors: DagValidationError[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    errors.push({
      kind: 'invalid_depends_on',
      nodeId,
      message: `${nodeId ?? '<unknown>'}: ${field} must be an array of non-empty strings`,
    });
    return [];
  }
  return [...new Set(value)];
}

export function resolveDagNodeId(node: DagNodeInput): string | undefined {
  const candidate = node?.nodeId ?? node?.taskId ?? node?.label;
  return isNonEmptyString(candidate) ? candidate : undefined;
}

/**
 * Validate a DAG definition without throwing on graph problems (unknown
 * dependencies, duplicates, self-loops, cycles, malformed fields). Exact
 * cycle paths are returned, e.g. A depends on B and B on A -> ['A','B','A'].
 */
export function validateDagGraph(nodes: DagNodeInput[]): DagValidationResult {
  if (!Array.isArray(nodes)) throw new Error('nodes must be an array');
  const errors: DagValidationError[] = [];
  const normalized: NormalizedDagNode[] = [];
  const byId = new Map<string, NormalizedDagNode>();

  for (const raw of nodes) {
    const input = (raw ?? {}) as DagNodeInput;
    const nodeId = resolveDagNodeId(input);
    if (!nodeId) {
      errors.push({ kind: 'missing_node_id', message: 'node requires nodeId, taskId or label' });
      continue;
    }
    if (byId.has(nodeId)) {
      errors.push({ kind: 'duplicate_node', nodeId, message: `${nodeId}: duplicate node id` });
      continue;
    }

    const dependencyMode: DependencyMode =
      input.dependencyMode === undefined
        ? 'all_success'
        : DAG_DEPENDENCY_MODES.includes(input.dependencyMode)
          ? input.dependencyMode
          : 'all_success';
    if (input.dependencyMode !== undefined && !DAG_DEPENDENCY_MODES.includes(input.dependencyMode)) {
      errors.push({
        kind: 'invalid_dependency_mode',
        nodeId,
        message: `${nodeId}: dependencyMode must be one of ${DAG_DEPENDENCY_MODES.join(', ')}`,
      });
    }
    const inherit: ContextInheritMode =
      input.inherit === undefined
        ? 'handoff'
        : CONTEXT_INHERIT_MODES.includes(input.inherit)
          ? input.inherit
          : 'handoff';
    if (input.inherit !== undefined && !CONTEXT_INHERIT_MODES.includes(input.inherit)) {
      errors.push({
        kind: 'invalid_inherit_mode',
        nodeId,
        message: `${nodeId}: inherit must be one of ${CONTEXT_INHERIT_MODES.join(', ')}`,
      });
    }
    if (input.nodeKind !== undefined && !DAG_NODE_KINDS.includes(input.nodeKind)) {
      errors.push({
        kind: 'invalid_node_kind',
        nodeId,
        message: `${nodeId}: nodeKind must be one of ${DAG_NODE_KINDS.join(', ')}`,
      });
    }
    if (
      input.maxFixRounds !== undefined &&
      (!Number.isInteger(input.maxFixRounds) || input.maxFixRounds < 0)
    ) {
      errors.push({
        kind: 'invalid_max_fix_rounds',
        nodeId,
        message: `${nodeId}: maxFixRounds must be a non-negative integer`,
      });
    }

    const requiredArtifacts: DagRequiredArtifact[] = [];
    if (input.requiredArtifacts !== undefined) {
      if (!Array.isArray(input.requiredArtifacts)) {
        errors.push({
          kind: 'invalid_required_artifact',
          nodeId,
          message: `${nodeId}: requiredArtifacts must be an array`,
        });
      } else {
        for (const req of input.requiredArtifacts) {
          if (!req || !isNonEmptyString(req.artifactId)) {
            errors.push({
              kind: 'invalid_required_artifact',
              nodeId,
              message: `${nodeId}: requiredArtifacts entries require a non-empty artifactId`,
            });
            continue;
          }
          if (req.minRevision !== undefined && (!Number.isInteger(req.minRevision) || req.minRevision < 1)) {
            errors.push({
              kind: 'invalid_required_artifact',
              nodeId,
              message: `${nodeId}: required artifact ${req.artifactId} minRevision must be a positive integer`,
            });
            continue;
          }
          if (req.scopeKey !== undefined && !isNonEmptyString(req.scopeKey)) {
            errors.push({
              kind: 'invalid_required_artifact',
              nodeId,
              message: `${nodeId}: required artifact ${req.artifactId} scopeKey must be a non-empty string`,
            });
            continue;
          }
          requiredArtifacts.push({
            ...(isNonEmptyString(req.scopeKey) ? { scopeKey: req.scopeKey } : {}),
            artifactId: req.artifactId,
            ...(req.minRevision !== undefined ? { minRevision: req.minRevision } : {}),
          });
        }
      }
    }

    let selectiveSource: DagSelectiveSource | undefined;
    if (input.selectiveSource !== undefined) {
      const src = input.selectiveSource as DagSelectiveSource;
      const fields = ['messageIds', 'artifactIds', 'files'] as const;
      let bad = false;
      for (const field of fields) {
        const value = src[field];
        if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
          bad = true;
        }
      }
      if (bad) {
        errors.push({
          kind: 'invalid_selective_source',
          nodeId,
          message: `${nodeId}: selectiveSource messageIds/artifactIds/files must be string arrays`,
        });
      } else {
        selectiveSource = {
          ...(src.messageIds ? { messageIds: [...src.messageIds] } : {}),
          ...(src.artifactIds ? { artifactIds: [...src.artifactIds] } : {}),
          ...(src.files ? { files: [...src.files] } : {}),
        };
      }
    }

    const dependsOn = stringArrayOrErrors(input.dependsOn, 'dependsOn', nodeId, errors);
    const node: NormalizedDagNode = {
      nodeId,
      ...(isNonEmptyString(input.label) ? { label: input.label } : {}),
      ...(isNonEmptyString(input.taskId) ? { taskId: input.taskId } : {}),
      dependsOn,
      dependencyMode,
      requiredArtifacts,
      inherit,
      ...(selectiveSource ? { selectiveSource } : {}),
      ...(input.maxFixRounds !== undefined ? { maxFixRounds: input.maxFixRounds } : {}),
      ...(input.nodeKind !== undefined ? { nodeKind: input.nodeKind } : {}),
      ...(isNonEmptyString(input.fixResponsibleNodeId)
        ? { fixResponsibleNodeId: input.fixResponsibleNodeId }
        : {}),
      holds: [...new Set([...(input.holds ?? []), ...(input.heldResources ?? [])])],
      waitsFor: [...new Set([...(input.waitsFor ?? []), ...(input.waitingFor ?? [])])],
    };
    byId.set(nodeId, node);
    normalized.push(node);
  }

  for (const node of normalized) {
    for (const dep of node.dependsOn) {
      if (dep === node.nodeId) {
        errors.push({
          kind: 'self_dependency',
          nodeId: node.nodeId,
          dependency: dep,
          cycle: [node.nodeId, node.nodeId],
          message: `${node.nodeId}: node depends on itself (${formatCyclePath([node.nodeId, node.nodeId])})`,
        });
      } else if (!byId.has(dep)) {
        errors.push({
          kind: 'unknown_dependency',
          nodeId: node.nodeId,
          dependency: dep,
          message: `${node.nodeId}: unknown dependency '${dep}'`,
        });
      }
    }
  }

  const cycles = findDependencyCycles(normalized, byId);
  for (const cycle of cycles) {
    const isSelf = cycle.length === 2 && cycle[0] === cycle[1];
    if (!isSelf) {
      errors.push({
        kind: 'cycle',
        nodeId: cycle[0],
        cycle,
        message: `dependency cycle: ${formatCyclePath(cycle)}`,
      });
    }
  }

  return { valid: errors.length === 0, errors, cycles, nodes: normalized };
}

function findDependencyCycles(
  nodes: NormalizedDagNode[],
  byId: Map<string, NormalizedDagNode>,
): string[][] {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>(nodes.map((node) => [node.nodeId, WHITE]));
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seen = new Set<string>();

  const visit = (id: string): void => {
    color.set(id, GRAY);
    stack.push(id);
    const node = byId.get(id);
    for (const dep of node?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const depColor = color.get(dep) ?? WHITE;
      if (depColor === GRAY) {
        const start = stack.indexOf(dep);
        const cycle = [...stack.slice(start), dep];
        const key = cycle.join('\0');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      } else if (depColor === WHITE) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, BLACK);
  };

  for (const node of nodes) {
    if ((color.get(node.nodeId) ?? WHITE) === WHITE) visit(node.nodeId);
  }
  return cycles;
}

/** Normalized nodes or DagGraphError when the graph is invalid. */
export function assertValidDagGraph(nodes: DagNodeInput[]): NormalizedDagNode[] {
  const result = validateDagGraph(nodes);
  if (!result.valid) throw new DagGraphError(result);
  return result.nodes;
}

/** Dependency-first topological order (predecessors before dependents). */
export function dagTopologicalOrder(nodes: DagNodeInput[]): string[] {
  const normalized = assertValidDagGraph(nodes);
  return orderedIds(new Map(normalized.map((node) => [node.nodeId, node])));
}

function orderedIds(byId: Map<string, NormalizedDagNode>): string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
    order.push(id);
  };
  for (const id of byId.keys()) visit(id);
  return order;
}

export const topologicalOrder = dagTopologicalOrder;

// --- Resource wait-cycle (deadlock) detection ------------------------------

export interface DagResourceClaim {
  nodeId: string;
  holds?: string[];
  heldResources?: string[];
  holdsResources?: string[];
  waitsFor?: string[];
  waitingFor?: string[];
  waitForResources?: string[];
}

export interface DagResourceWaitEdge {
  from: string;
  to: string;
  via: 'dependency' | 'resource';
  resourceId?: string;
}

export interface DagResourceWaitCycleResult {
  hasCycle: boolean;
  /** Alias of hasCycle. */
  deadlock: boolean;
  cycle: string[] | null;
  cyclePath: string | null;
  cycles: string[][];
  nodes: string[];
  resources: string[];
  edges: DagResourceWaitEdge[];
}

function claimFields(claim: DagResourceClaim): { holds: string[]; waitsFor: string[] } {
  return {
    holds: [...new Set([...(claim.holds ?? []), ...(claim.heldResources ?? []), ...(claim.holdsResources ?? [])])],
    waitsFor: [...new Set([...(claim.waitsFor ?? []), ...(claim.waitingFor ?? []), ...(claim.waitForResources ?? [])])],
  };
}

/**
 * Merge task dependency edges with exclusive-resource contention edges
 * (waiter -> current holder) and report any wait cycle. Inline `holds` /
 * `waitsFor` on nodes and/or explicit claims are both accepted.
 */
export function detectResourceWaitCycle(
  nodes: DagNodeInput[],
  claims?: DagResourceClaim[] | { claims?: DagResourceClaim[]; resources?: DagResourceClaim[] },
): DagResourceWaitCycleResult {
  if (!Array.isArray(nodes)) throw new Error('nodes must be an array');
  const claimList: DagResourceClaim[] = Array.isArray(claims)
    ? claims
    : [...(claims?.claims ?? []), ...(claims?.resources ?? [])];

  const vertexOrder: string[] = [];
  const seenVertex = new Set<string>();
  const addVertex = (id: string): void => {
    if (!seenVertex.has(id)) {
      seenVertex.add(id);
      vertexOrder.push(id);
    }
  };
  const edges: DagResourceWaitEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (edge: DagResourceWaitEdge): void => {
    const key = `${edge.from}\0${edge.to}\0${edge.via}\0${edge.resourceId ?? ''}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(edge);
    addVertex(edge.from);
    addVertex(edge.to);
  };

  const holdsByNode = new Map<string, Set<string>>();
  const addHolds = (nodeId: string, resources: string[]): void => {
    addVertex(nodeId);
    const set = holdsByNode.get(nodeId) ?? new Set<string>();
    for (const resource of resources) set.add(resource);
    holdsByNode.set(nodeId, set);
  };

  for (const raw of nodes) {
    const id = resolveDagNodeId(raw ?? ({} as DagNodeInput));
    if (!id) continue;
    addVertex(id);
    for (const dep of raw.dependsOn ?? []) {
      if (isNonEmptyString(dep)) addEdge({ from: id, to: dep, via: 'dependency' });
    }
    addHolds(id, claimFields({ nodeId: id, holds: raw.holds, heldResources: raw.heldResources, waitsFor: raw.waitsFor, waitingFor: raw.waitingFor }).holds);
  }

  const waitsByNode = new Map<string, string[]>();
  const addWaits = (nodeId: string, resources: string[]): void => {
    addVertex(nodeId);
    const existing = waitsByNode.get(nodeId) ?? [];
    waitsByNode.set(nodeId, [...new Set([...existing, ...resources])]);
  };
  for (const raw of nodes) {
    const id = resolveDagNodeId(raw ?? ({} as DagNodeInput));
    if (!id) continue;
    addWaits(id, claimFields({ nodeId: id, holds: raw.holds, heldResources: raw.heldResources, waitsFor: raw.waitsFor, waitingFor: raw.waitingFor }).waitsFor);
  }
  for (const claim of claimList) {
    if (!claim || !isNonEmptyString(claim.nodeId)) continue;
    const fields = claimFields(claim);
    addHolds(claim.nodeId, fields.holds);
    addWaits(claim.nodeId, fields.waitsFor);
  }

  const holdersByResource = new Map<string, string[]>();
  for (const [holder, resources] of holdsByNode) {
    for (const resource of resources) {
      const holders = holdersByResource.get(resource) ?? [];
      holders.push(holder);
      holdersByResource.set(resource, holders);
    }
  }
  const involved = new Set<string>();
  for (const [waiter, resources] of waitsByNode) {
    for (const resource of resources) {
      for (const holder of holdersByResource.get(resource) ?? []) {
        if (holder === waiter) continue;
        involved.add(resource);
        addEdge({ from: waiter, to: holder, via: 'resource', resourceId: resource });
      }
    }
  }

  const adjacency = new Map<string, string[]>(vertexOrder.map((id) => [id, []]));
  for (const edge of edges) adjacency.get(edge.from)?.push(edge.to);

  const color = new Map<string, number>(vertexOrder.map((id) => [id, 0]));
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenCycles = new Set<string>();
  const visit = (id: string): void => {
    color.set(id, 1);
    stack.push(id);
    for (const next of adjacency.get(id) ?? []) {
      const nextColor = color.get(next) ?? 0;
      if (nextColor === 1) {
        const start = stack.indexOf(next);
        if (start >= 0) {
          const cycle = [...stack.slice(start), next];
          const key = cycle.join('\0');
          if (!seenCycles.has(key)) {
            seenCycles.add(key);
            cycles.push(cycle);
          }
        }
      } else if (nextColor === 0) {
        visit(next);
      }
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const id of vertexOrder) {
    if ((color.get(id) ?? 0) === 0) visit(id);
  }

  const primary = cycles[0] ?? null;
  const resources = primary
    ? [...new Set(primary.slice(0, -1).flatMap((id) => waitsByNode.get(id) ?? []))]
        .filter((resource) => involved.has(resource))
    : [];
  return {
    hasCycle: cycles.length > 0,
    deadlock: cycles.length > 0,
    cycle: primary,
    cyclePath: primary ? formatCyclePath(primary) : null,
    cycles,
    nodes: primary ? [...new Set(primary)] : [],
    resources,
    edges,
  };
}

// --- Readiness evaluation --------------------------------------------------

export type DagNodeStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled'
  | 'skipped';

export const DAG_TERMINAL_STATUSES: readonly DagNodeStatus[] = [
  'completed',
  'failed',
  'interrupted',
  'cancelled',
  'skipped',
];

export interface DagNodeState {
  status?: DagNodeStatus;
  state?: DagNodeStatus;
  manualApproved?: boolean;
  approved?: boolean;
  fixRound?: number;
}

export type DagNodeStateMap =
  | Map<string, DagNodeState | DagNodeStatus>
  | Record<string, DagNodeState | DagNodeStatus>;

export type DagSchedulingStatus =
  | 'ready'
  | 'waiting'
  | 'waiting_manual'
  | 'blocked_failed'
  | 'unreachable'
  | 'running'
  | 'already_finished';

export interface DagRequiredArtifactState {
  scopeKey?: string;
  artifactId: string;
  minRevision: number;
  satisfied: boolean;
  actualRevision?: number;
}

export interface DagNodeReadiness {
  nodeId: string;
  status: DagSchedulingStatus;
  /** Alias of status. */
  readiness: DagSchedulingStatus;
  /** Upstream-reported state of this node itself ('pending' when unknown). */
  nodeStatus: DagNodeStatus;
  dependencyMode: DependencyMode;
  dependsOn: string[];
  missingDependencies: string[];
  failedDependencies: string[];
  missingArtifacts: DagRequiredArtifactState[];
  satisfiedArtifacts: DagRequiredArtifactState[];
  manualApproved: boolean;
  waitingReason: string | null;
}

export interface DagReadinessResult {
  valid: true;
  nodes: DagNodeReadiness[];
  readyNodes: string[];
  unreachableNodes: string[];
  blockedNodes: string[];
  waitingNodes: string[];
  waitingManualNodes: string[];
}

export interface EvaluateDagReadinessOptions {
  artifactRegistry?: DagArtifactReader;
  /** In-memory artifacts (array, or Map keyed by `${scopeKey}/${artifactId}` or artifactId). */
  artifacts?: Iterable<CollaborationArtifact> | Map<string, CollaborationArtifact>;
  defaultScopeKey?: string;
  scopeKey?: string;
  manualApprovedNodeIds?: Iterable<string>;
  manualApproved?: Iterable<string> | Map<string, boolean> | Record<string, boolean>;
}

function stateMapToMap(input: DagNodeStateMap | undefined): Map<string, DagNodeState> {
  const out = new Map<string, DagNodeState>();
  if (!input) return out;
  const entries: Iterable<[string, DagNodeState | DagNodeStatus]> =
    input instanceof Map ? input.entries() : Object.entries(input);
  for (const [key, value] of entries) {
    if (typeof value === 'string') out.set(key, { status: value as DagNodeStatus });
    else if (value && typeof value === 'object') out.set(key, value);
  }
  return out;
}

function lookupState(
  states: Map<string, DagNodeState>,
  node: NormalizedDagNode,
): DagNodeState | undefined {
  return states.get(node.nodeId) ?? (node.taskId ? states.get(node.taskId) : undefined);
}

function stateStatus(state: DagNodeState | undefined): DagNodeStatus {
  const raw = state?.status ?? state?.state;
  return raw && (DAG_TERMINAL_STATUSES.includes(raw) || raw === 'pending' || raw === 'running')
    ? raw
    : 'pending';
}

function isTerminal(status: DagNodeStatus): boolean {
  return DAG_TERMINAL_STATUSES.includes(status);
}

function approvedSet(options: EvaluateDagReadinessOptions): Set<string> {
  const set = new Set<string>(options.manualApprovedNodeIds ?? []);
  const extra = options.manualApproved;
  if (extra instanceof Map) {
    for (const [key, value] of extra) if (value) set.add(key);
  } else if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [key, value] of Object.entries(extra)) if (value) set.add(key);
  } else if (extra) {
    for (const key of extra as Iterable<string>) set.add(key);
  }
  return set;
}

function artifactIndex(
  artifacts: EvaluateDagReadinessOptions['artifacts'],
): { byScope: Map<string, CollaborationArtifact>; byId: Map<string, CollaborationArtifact> } {
  const byScope = new Map<string, CollaborationArtifact>();
  const byId = new Map<string, CollaborationArtifact>();
  if (!artifacts) return { byScope, byId };
  const values: CollaborationArtifact[] =
    artifacts instanceof Map
      ? [...artifacts.values()]
      : [...(artifacts as Iterable<CollaborationArtifact>)];
  for (const artifact of values) {
    if (!artifact?.artifactId) continue;
    if (artifact.scopeKey) byScope.set(`${artifact.scopeKey}/${artifact.artifactId}`, artifact);
    if (!byId.has(artifact.artifactId)) byId.set(artifact.artifactId, artifact);
  }
  return { byScope, byId };
}

// Return codes of policy/dag.rs::dag_readiness.
const READINESS_STATES: readonly DagSchedulingStatus[] = [
  'ready', 'waiting', 'waiting_manual', 'blocked_failed', 'unreachable', 'running', 'already_finished',
];

export function evaluateDagReadiness(
  nodes: DagNodeInput[],
  stateMap: DagNodeStateMap = {},
  options: EvaluateDagReadinessOptions = {},
): DagReadinessResult {
  const normalized = assertValidDagGraph(nodes);
  const byId = new Map(normalized.map((node) => [node.nodeId, node]));
  const states = stateMapToMap(stateMap);
  const approved = approvedSet(options);
  const index = artifactIndex(options.artifacts);
  const defaultScope = options.defaultScopeKey ?? options.scopeKey;

  const lookupArtifact = (
    req: DagRequiredArtifact,
  ): DagRequiredArtifactState => {
    const minRevision = req.minRevision ?? 1;
    const scopeKey = req.scopeKey ?? defaultScope;
    let found: CollaborationArtifact | undefined;
    if (scopeKey && options.artifactRegistry) {
      found = options.artifactRegistry.get(scopeKey, req.artifactId);
    }
    if (!found && scopeKey) found = index.byScope.get(`${scopeKey}/${req.artifactId}`);
    if (!found) found = index.byId.get(req.artifactId);
    return {
      ...(scopeKey ? { scopeKey } : {}),
      artifactId: req.artifactId,
      minRevision,
      satisfied: found !== undefined && found.revision >= minRevision,
      ...(found ? { actualRevision: found.revision } : {}),
    };
  };

  const isApproved = (node: NormalizedDagNode, state: DagNodeState | undefined): boolean =>
    state?.manualApproved === true ||
    state?.approved === true ||
    approved.has(node.nodeId) ||
    (node.taskId !== undefined && approved.has(node.taskId));

  const order = orderedIds(byId);
  const readinessById = new Map<string, DagNodeReadiness>();

  for (const id of order) {
    const node = byId.get(id)!;
    const state = lookupState(states, node);
    const nodeStatus = stateStatus(state);
    const manualApproved = isApproved(node, state);

    const failed: string[] = [];
    const blocked: string[] = [];
    const incomplete: string[] = [];
    let completed = 0;
    for (const dep of node.dependsOn) {
      const predecessor = readinessById.get(dep)!;
      if (predecessor.status === 'blocked_failed' || predecessor.status === 'unreachable') blocked.push(dep);
      else if (predecessor.nodeStatus === 'completed') completed++;
      else if (isTerminal(predecessor.nodeStatus)) failed.push(dep);
      else incomplete.push(dep);
    }

    const own = nodeStatus === 'running' ? 1 : isTerminal(nodeStatus) ? 2 : 0;
    const mode = node.dependencyMode;
    const missingArtifacts: DagRequiredArtifactState[] = [];
    const satisfiedArtifacts: DagRequiredArtifactState[] = [];
    if (own === 0 && mode === 'artifact_ready') {
      for (const req of node.requiredArtifacts) {
        const entry = lookupArtifact(req);
        (entry.satisfied ? satisfiedArtifacts : missingArtifacts).push(entry);
      }
    }
    const status = READINESS_STATES[gatewayPolicy.dag_readiness(
      own, DAG_DEPENDENCY_MODES.indexOf(mode), completed, failed.length, blocked.length,
      incomplete.length, node.requiredArtifacts.length, missingArtifacts.length, +manualApproved,
    )];
    let missingDependencies: string[] = [];
    let waitingReason: string | null = null;
    if (status === 'running') {
      waitingReason = `${id} is already running`;
    } else if (status === 'already_finished') {
      waitingReason = `${id} already finished (${nodeStatus})`;
    } else if (status !== 'ready') {
      missingDependencies = incomplete;
      if (mode === 'any_success') {
        missingDependencies = [...node.dependsOn];
        waitingReason = status === 'blocked_failed'
          ? `All predecessors settled without success (mode=any_success): ${failed.join(', ')}`
          : status === 'unreachable'
            ? `All predecessors are unreachable (mode=any_success): ${node.dependsOn.join(', ')}`
            : `Waiting for any predecessor to succeed: ${node.dependsOn.join(', ')}`;
      } else if (missingArtifacts.length) {
        const missingText = missingArtifacts.map((entry) =>
          `${entry.scopeKey ? `${entry.scopeKey}/` : ''}${entry.artifactId} revision>=${entry.minRevision}` +
          (entry.actualRevision === undefined ? ' (not published)' : ` (actual revision ${entry.actualRevision})`),
        ).join(', ');
        waitingReason = status === 'waiting'
          ? `Waiting for artifact(s): ${missingText}`
          : `Upstream settled without producing required artifact(s): ${missingText}`;
      } else if (status === 'blocked_failed' || status === 'unreachable') {
        const cause = status === 'blocked_failed' ? failed : blocked;
        const reason = status === 'blocked_failed' ? 'finished without success' : 'can never succeed';
        const description = mode === 'artifact_ready' ? 'artifact_ready, no requiredArtifacts' : mode;
        missingDependencies = [...cause, ...incomplete];
        waitingReason = `Predecessor(s) ${cause.join(', ')} ${reason} (mode=${description})`;
      } else if (status === 'waiting_manual') {
        waitingReason = !incomplete.length ? 'Waiting for manual approval' : manualApproved
          ? `Waiting for predecessor(s): ${incomplete.join(', ')} (manual approval already granted)`
          : `Waiting for predecessor(s) ${incomplete.join(', ')} and manual approval`;
      } else {
        waitingReason = mode === 'all_settled'
          ? `Waiting for predecessor(s) to settle: ${incomplete.join(', ')}`
          : `Waiting for predecessor(s): ${incomplete.join(', ')}`;
      }
    }

    const readiness: DagNodeReadiness = {
      nodeId: id,
      status,
      readiness: status,
      nodeStatus,
      dependencyMode: node.dependencyMode,
      dependsOn: [...node.dependsOn],
      missingDependencies,
      failedDependencies: failed,
      missingArtifacts,
      satisfiedArtifacts,
      manualApproved,
      waitingReason,
    };
    readinessById.set(id, readiness);
  }

  // Present results in input order, not topological order.
  const ordered = normalized.map((node) => readinessById.get(node.nodeId)!);
  return {
    valid: true,
    nodes: ordered,
    readyNodes: ordered.filter((entry) => entry.status === 'ready').map((entry) => entry.nodeId),
    unreachableNodes: ordered.filter((entry) => entry.status === 'unreachable').map((entry) => entry.nodeId),
    blockedNodes: ordered.filter((entry) => entry.status === 'blocked_failed').map((entry) => entry.nodeId),
    waitingNodes: ordered.filter((entry) => entry.status === 'waiting').map((entry) => entry.nodeId),
    waitingManualNodes: ordered.filter((entry) => entry.status === 'waiting_manual').map((entry) => entry.nodeId),
  };
}

// --- Bounded fix controller ------------------------------------------------

export const DEFAULT_MAX_FIX_ROUNDS = 2;
export const DEFAULT_HARD_MAX_FIX_ROUNDS = 5;

export interface BoundedFixControllerOptions {
  nodes?: DagNodeInput[];
  defaultMaxFixRounds?: number;
  hardMaxFixRounds?: number;
  /** Explicit responsibility overrides, keyed by failed node id. */
  responsibleByNodeId?: Record<string, string>;
  /** Explicit responsibility overrides, keyed by failed node kind. */
  responsibleByNodeKind?: Partial<Record<DagNodeKind, string>>;
}

export interface BoundedFixFailureInput {
  failedNodeId: string;
  responsibleNodeId?: string;
  failureKind?: DagNodeKind | string;
  error?: string;
}

export type BoundedFixAction = 'rollback_to_responsible' | 'escalate_parent';

export interface BoundedFixDecision {
  action: BoundedFixAction;
  failedNodeId: string;
  responsibleNodeId: string;
  /** Fix round allocated by this decision (the max already used when escalating). */
  fixRound: number;
  maxFixRounds: number;
  escalateParent: boolean;
  /** Alias of escalateParent. */
  escalate: boolean;
  reason: string;
  failureKind?: string;
  error?: string;
}

export interface BoundedFixSnapshot {
  fixRounds: Record<string, number>;
  escalatedResponsibleNodeIds: string[];
  decisions: BoundedFixDecision[];
}

function boundedInteger(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
  return value;
}

/**
 * Finite auto-fix loop for chains like agent -> build/test/verify -> fix.
 * A deterministic failure rolls back to its responsible agent node and
 * increments that node's fixRound. Once the effective cap (node
 * maxFixRounds ?? default, clamped to the hard cap) is exhausted, further
 * failures escalate to the parent instead of looping forever.
 */
export class BoundedFixController {
  private readonly defaultMax: number;
  private readonly hardMax: number;
  private readonly responsibleByNodeId: Record<string, string>;
  private readonly responsibleByNodeKind: Partial<Record<DagNodeKind, string>>;
  private nodesById = new Map<string, NormalizedDagNode>();
  private readonly fixRounds = new Map<string, number>();
  private readonly escalated = new Set<string>();
  private readonly decisionHistory: BoundedFixDecision[] = [];

  constructor(options: BoundedFixControllerOptions = {}) {
    this.hardMax = boundedInteger(options.hardMaxFixRounds, DEFAULT_HARD_MAX_FIX_ROUNDS, 'hardMaxFixRounds');
    this.defaultMax = Math.min(
      boundedInteger(options.defaultMaxFixRounds, DEFAULT_MAX_FIX_ROUNDS, 'defaultMaxFixRounds'),
      this.hardMax,
    );
    this.responsibleByNodeId = { ...(options.responsibleByNodeId ?? {}) };
    this.responsibleByNodeKind = { ...(options.responsibleByNodeKind ?? {}) };
    if (options.nodes) this.registerNodes(options.nodes);
  }

  registerNodes(nodes: DagNodeInput[]): void {
    const next = new Map<string, NormalizedDagNode>();
    // Best-effort normalization for responsibility inference: cycles are a
    // validation concern (validateDagGraph), not a controller concern.
    const result = validateDagGraph(nodes);
    for (const node of result.nodes) {
      if (!next.has(node.nodeId)) next.set(node.nodeId, node);
    }
    this.nodesById = next;
  }

  get hardMaxFixRounds(): number {
    return this.hardMax;
  }

  get defaultMaxFixRounds(): number {
    return this.defaultMax;
  }

  /** Nearest upstream agent (BFS over dependsOn), else the failed node itself. */
  resolveResponsibleNodeId(failedNodeId: string, explicitResponsibleNodeId?: string): string {
    if (!isNonEmptyString(failedNodeId)) throw new Error('failedNodeId must be a non-empty string');
    if (isNonEmptyString(explicitResponsibleNodeId)) return explicitResponsibleNodeId;
    const byNode = this.responsibleByNodeId[failedNodeId];
    if (isNonEmptyString(byNode)) return byNode;
    const failedNode = this.nodesById.get(failedNodeId);
    if (failedNode?.fixResponsibleNodeId) return failedNode.fixResponsibleNodeId;
    if (failedNode?.nodeKind) {
      const byKind = this.responsibleByNodeKind[failedNode.nodeKind];
      if (isNonEmptyString(byKind)) return byKind;
    }
    if (failedNode?.nodeKind === 'agent') return failedNodeId;
    const queue: string[] = [...(failedNode?.dependsOn ?? [])];
    const visited = new Set<string>([failedNodeId]);
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const currentNode = this.nodesById.get(current);
      if (!currentNode) continue;
      if (currentNode.nodeKind === 'agent') return current;
      queue.push(...currentNode.dependsOn);
    }
    return failedNodeId;
  }

  private resolveWithKind(input: BoundedFixFailureInput): string {
    if (isNonEmptyString(input.responsibleNodeId)) return input.responsibleNodeId;
    const byNode = this.responsibleByNodeId[input.failedNodeId];
    if (isNonEmptyString(byNode)) return byNode;
    const kind = input.failureKind ?? this.nodesById.get(input.failedNodeId)?.nodeKind;
    if (kind) {
      const byKind = this.responsibleByNodeKind[kind as DagNodeKind];
      if (isNonEmptyString(byKind)) return byKind;
    }
    return this.resolveResponsibleNodeId(input.failedNodeId);
  }

  private effectiveMax(failedNodeId: string, responsibleNodeId: string): number {
    const candidate =
      this.nodesById.get(responsibleNodeId)?.maxFixRounds ??
      this.nodesById.get(failedNodeId)?.maxFixRounds ??
      this.defaultMax;
    return gatewayPolicy.dag_fix_limit(typeof candidate === 'number' ? candidate : NaN, this.defaultMax, this.hardMax);
  }

  getFixRound(nodeId: string): number {
    return this.fixRounds.get(this.resolveResponsibleNodeId(nodeId)) ?? 0;
  }

  canAutoFix(input: BoundedFixFailureInput | string): boolean {
    const parsed = typeof input === 'string' ? { failedNodeId: input } : input;
    const responsible = this.resolveWithKind(parsed);
    return gatewayPolicy.dag_fix_action(0, 0, this.fixRounds.get(responsible) ?? 0, this.effectiveMax(parsed.failedNodeId, responsible)) === 2;
  }

  recordFailure(input: BoundedFixFailureInput | string): BoundedFixDecision {
    const parsed: BoundedFixFailureInput =
      typeof input === 'string' ? { failedNodeId: input } : input;
    if (!parsed || !isNonEmptyString(parsed.failedNodeId)) {
      throw new Error('failedNodeId must be a non-empty string');
    }
    const responsibleNodeId = this.resolveWithKind(parsed);
    const maxFixRounds = this.effectiveMax(parsed.failedNodeId, responsibleNodeId);
    const used = this.fixRounds.get(responsibleNodeId) ?? 0;
    let decision: BoundedFixDecision;
    if (gatewayPolicy.dag_fix_action(0, 0, used, maxFixRounds) === 2) {
      const fixRound = used + 1;
      this.fixRounds.set(responsibleNodeId, fixRound);
      decision = {
        action: 'rollback_to_responsible',
        failedNodeId: parsed.failedNodeId,
        responsibleNodeId,
        fixRound,
        maxFixRounds,
        escalateParent: false,
        escalate: false,
        reason: `Roll back fix round ${fixRound}/${maxFixRounds} to ${responsibleNodeId} after ${parsed.failedNodeId} failed`,
        ...(parsed.failureKind ? { failureKind: parsed.failureKind } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    } else {
      this.escalated.add(responsibleNodeId);
      decision = {
        action: 'escalate_parent',
        failedNodeId: parsed.failedNodeId,
        responsibleNodeId,
        fixRound: used,
        maxFixRounds,
        escalateParent: true,
        escalate: true,
        reason: `Fix budget exhausted (${used}/${maxFixRounds}) for ${responsibleNodeId}; escalating to parent after ${parsed.failedNodeId} failed`,
        ...(parsed.failureKind ? { failureKind: parsed.failureKind } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    }
    this.decisionHistory.push({ ...decision });
    return decision;
  }

  /** A verify/build success closes the loop: clear that chain's fix budget. */
  recordSuccess(nodeId: string): { responsibleNodeId: string; previousFixRound: number; fixRound: 0 } {
    const responsibleNodeId = this.resolveResponsibleNodeId(nodeId);
    const previousFixRound = this.fixRounds.get(responsibleNodeId) ?? 0;
    this.fixRounds.delete(responsibleNodeId);
    this.escalated.delete(responsibleNodeId);
    return { responsibleNodeId, previousFixRound, fixRound: 0 };
  }

  reset(nodeId?: string): void {
    if (nodeId === undefined) {
      this.fixRounds.clear();
      this.escalated.clear();
      return;
    }
    const responsibleNodeId = this.resolveResponsibleNodeId(nodeId);
    this.fixRounds.delete(responsibleNodeId);
    this.escalated.delete(responsibleNodeId);
  }

  snapshot(): BoundedFixSnapshot {
    return {
      fixRounds: Object.fromEntries(this.fixRounds),
      escalatedResponsibleNodeIds: [...this.escalated],
      decisions: this.decisionHistory.map((decision) => ({ ...decision })),
    };
  }

  get history(): BoundedFixDecision[] {
    return this.decisionHistory.map((decision) => ({ ...decision }));
  }
}

// --- Context inheritance ---------------------------------------------------

export const DEFAULT_CONTEXT_CHAR_BUDGET = 4000;

export interface DagContextMessage {
  messageId?: string;
  id?: string;
  text?: string;
  content?: string;
  body?: string;
  [key: string]: unknown;
}

export interface DagFileExcerpt {
  path?: string;
  file?: string;
  content?: string;
  text?: string;
  excerpt?: string;
}

export interface ContextInheritanceInputs {
  currentTask?:
    | string
    | { nodeId?: string; taskId?: string; label?: string; prompt?: string; title?: string };
  node?: DagNodeInput;
  upstreamArtifacts?: CollaborationArtifact[];
  artifacts?: CollaborationArtifact[];
  changedFiles?: string[];
  contracts?: string[];
  remaining?: string[];
  verification?: Record<string, unknown>;
  messages?: DagContextMessage[];
  fileExcerpts?: Record<string, string> | DagFileExcerpt[];
  selectiveSource?: DagSelectiveSource;
  selective?: DagSelectiveSource;
  resumeChildId?: string;
  childId?: string;
  incrementalHint?: string;
  resumePrompt?: string;
  charBudget?: number;
  maxChars?: number;
  budget?: number;
}

export interface DagRequiredArtifactSelection {
  artifactId: string;
  scopeKey?: string;
}

export interface ContextInheritanceResult {
  mode: ContextInheritMode;
  text: string;
  includedUpstream: boolean;
  artifacts: CollaborationArtifact[];
  artifactIds: string[];
  changedFiles: string[];
  contracts: string[];
  remaining: string[];
  verification?: Record<string, unknown>;
  selectedMessageIds: string[];
  selectedFiles: string[];
  resumeChildId?: string;
  truncated: boolean;
  omitted: string[];
  charCount: number;
  charBudget: number;
}

function resolveBudget(inputs: ContextInheritanceInputs): number {
  const value = inputs.charBudget ?? inputs.maxChars ?? inputs.budget ?? DEFAULT_CONTEXT_CHAR_BUDGET;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('charBudget must be a positive integer');
  }
  return value;
}

function dedupeStrings(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function verificationText(verification: Record<string, unknown> | undefined): string | undefined {
  if (!verification) return undefined;
  const parts = Object.entries(verification)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

interface FitResult {
  text: string;
  truncated: boolean;
  omitted: string[];
}

/** Append lines while they fit; anything that does not fit is recorded omitted. */
function fitLines(
  headerLines: string[],
  items: Array<{ label: string; line: string }>,
  budget: number,
): FitResult {
  const lines = [...headerLines];
  const omitted: string[] = [];
  let truncated = false;
  for (const item of items) {
    const candidate = [...lines, item.line].join('\n');
    if (candidate.length <= budget) {
      lines.push(item.line);
    } else {
      truncated = true;
      omitted.push(item.label);
    }
  }
  let text = lines.join('\n');
  if (text.length > budget) {
    truncated = true;
    text = text.slice(0, budget);
  }
  return { text, truncated, omitted };
}

export function resolveContextInheritMode(node: DagNodeInput): ContextInheritMode {
  return node.inherit ?? 'handoff';
}

function collectArtifacts(inputs: ContextInheritanceInputs): CollaborationArtifact[] {
  const all = [...(inputs.upstreamArtifacts ?? []), ...(inputs.artifacts ?? [])];
  const seen = new Set<string>();
  const out: CollaborationArtifact[] = [];
  for (const artifact of all) {
    if (!artifact?.artifactId) continue;
    const key = `${artifact.scopeKey ?? ''}/${artifact.artifactId}@${artifact.revision ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(artifact);
  }
  return out;
}

function currentTaskText(inputs: ContextInheritanceInputs): string {
  const task = inputs.currentTask ?? inputs.node;
  if (typeof task === 'string') return task;
  if (task && typeof task === 'object') {
    const prompt = (task as { prompt?: unknown }).prompt;
    if (typeof prompt === 'string' && prompt.trim() !== '') return prompt;
    const id = resolveDagNodeId(task as DagNodeInput) ?? 'current task';
    return id;
  }
  return 'current task';
}

/**
 * Assemble the upstream context handed to a node, per inherit mode:
 *  none      current task only; upstream material is never included
 *  handoff   compact structured summary of upstream artifacts (no raw chat)
 *  selective only whitelisted artifacts / messages / file excerpts
 *  resume    resumeChildId + incremental hint only (no session dump)
 * Output text is guaranteed to fit the char budget (default 4000).
 */
export function buildContextInheritance(
  mode: ContextInheritMode,
  inputs: ContextInheritanceInputs = {},
): ContextInheritanceResult {
  if (!CONTEXT_INHERIT_MODES.includes(mode)) {
    throw new Error(`mode must be one of ${CONTEXT_INHERIT_MODES.join(', ')}`);
  }
  const budget = resolveBudget(inputs);
  const input = inputs ?? {};

  if (mode === 'none') {
    const header = ['[none]'];
    const taskLine = `Task: ${currentTaskText(input)}`;
    const fitted = fitLines(header, [{ label: 'task', line: taskLine }], budget);
    return {
      mode,
      text: fitted.text,
      includedUpstream: false,
      artifacts: [],
      artifactIds: [],
      changedFiles: [],
      contracts: [],
      remaining: [],
      selectedMessageIds: [],
      selectedFiles: [],
      truncated: fitted.truncated,
      omitted: fitted.omitted,
      charCount: fitted.text.length,
      charBudget: budget,
    };
  }

  if (mode === 'resume') {
    const resumeChildId =
      input.resumeChildId ?? input.childId ?? input.node?.taskId;
    if (!isNonEmptyString(resumeChildId)) {
      throw new Error('resume mode requires resumeChildId');
    }
    const hint = input.incrementalHint ?? input.resumePrompt;
    const items: Array<{ label: string; line: string }> = [
      { label: 'resumeChildId', line: `Resume session: ${resumeChildId}` },
    ];
    if (isNonEmptyString(hint)) items.push({ label: 'incrementalHint', line: `Incremental hint: ${hint}` });
    const fitted = fitLines(['[resume]'], items, budget);
    return {
      mode,
      text: fitted.text,
      includedUpstream: false,
      artifacts: [],
      artifactIds: [],
      changedFiles: [],
      contracts: [],
      remaining: [],
      selectedMessageIds: [],
      selectedFiles: [],
      resumeChildId,
      truncated: fitted.truncated,
      omitted: fitted.omitted,
      charCount: fitted.text.length,
      charBudget: budget,
    };
  }

  if (mode === 'selective') {
    const source = input.selectiveSource ?? input.selective ?? input.node?.selectiveSource ?? {};
    const wantedArtifacts = dedupeStrings(source.artifactIds ?? []);
    const wantedMessages = dedupeStrings(source.messageIds ?? []);
    const wantedFiles = dedupeStrings(source.files ?? []);
    const available = collectArtifacts(input);
    const omitted: string[] = [];

    const selectedArtifacts: CollaborationArtifact[] = [];
    for (const artifactId of wantedArtifacts) {
      const found = available.find((artifact) => artifact.artifactId === artifactId);
      if (found) selectedArtifacts.push(found);
      else omitted.push(`artifact:${artifactId}`);
    }

    const messagesById = new Map<string, DagContextMessage>();
    for (const message of input.messages ?? []) {
      const id = message.messageId ?? message.id;
      if (typeof id === 'string' && id !== '') messagesById.set(id, message);
    }
    const selectedMessages: Array<{ id: string; text: string }> = [];
    for (const messageId of wantedMessages) {
      const message = messagesById.get(messageId);
      if (!message) {
        omitted.push(`message:${messageId}`);
        continue;
      }
      selectedMessages.push({ id: messageId, text: String(message.text ?? message.content ?? message.body ?? '') });
    }

    const excerpts = new Map<string, string>();
    if (Array.isArray(input.fileExcerpts)) {
      for (const entry of input.fileExcerpts) {
        const file = entry.path ?? entry.file;
        if (file) excerpts.set(file, entry.content ?? entry.text ?? entry.excerpt ?? '');
      }
    } else if (input.fileExcerpts) {
      for (const [file, content] of Object.entries(input.fileExcerpts)) excerpts.set(file, content);
    }

    const items: Array<{ label: string; line: string }> = [];
    for (const artifact of selectedArtifacts) {
      items.push({
        label: `artifact:${artifact.artifactId}`,
        line: `- artifact ${artifact.scopeKey ? `${artifact.scopeKey}/` : ''}${artifact.artifactId}@${artifact.revision}: ${artifact.summary}`,
      });
    }
    for (const message of selectedMessages) {
      items.push({ label: `message:${message.id}`, line: `- message ${message.id}: ${message.text}` });
    }
    for (const file of wantedFiles) {
      const excerpt = excerpts.get(file);
      items.push({
        label: `file:${file}`,
        line: excerpt ? `- file ${file}: ${excerpt}` : `- file ${file}`,
      });
    }
    if (items.length === 0) items.push({ label: 'empty', line: '(no sources selected)' });
    const fitted = fitLines(['[selective]'], items, budget);
    return {
      mode,
      text: fitted.text,
      includedUpstream: selectedArtifacts.length > 0 || selectedMessages.length > 0 || wantedFiles.length > 0,
      artifacts: selectedArtifacts,
      artifactIds: selectedArtifacts.map((artifact) => artifact.artifactId),
      changedFiles: [],
      contracts: [],
      remaining: [],
      selectedMessageIds: selectedMessages.map((message) => message.id),
      selectedFiles: [...wantedFiles],
      truncated: fitted.truncated,
      omitted: [...omitted, ...fitted.omitted],
      charCount: fitted.text.length,
      charBudget: budget,
    };
  }

  // handoff
  const artifacts = collectArtifacts(input);
  const changedFiles = dedupeStrings(input.changedFiles ?? artifacts.flatMap((a) => a.files ?? []));
  const contracts = dedupeStrings(input.contracts ?? artifacts.flatMap((a) => a.contracts ?? []));
  const remaining = dedupeStrings(input.remaining ?? artifacts.flatMap((a) => a.remaining ?? []));
  const verification: Record<string, unknown> = { ...(input.verification ?? {}) };
  for (const artifact of artifacts) {
    if (artifact.verification) Object.assign(verification, artifact.verification);
  }
  const verifyText = verificationText(Object.keys(verification).length > 0 ? verification : undefined);

  const items: Array<{ label: string; line: string }> = [];
  for (const artifact of artifacts) {
    const artifactVerify = verificationText(artifact.verification as Record<string, unknown> | undefined);
    items.push({
      label: `artifact:${artifact.artifactId}`,
      line:
        `- ${artifact.scopeKey ? `${artifact.scopeKey}/` : ''}${artifact.artifactId}@${artifact.revision}` +
        ` (producer ${artifact.producerTaskId}): ${artifact.summary}` +
        (artifactVerify ? ` [verification: ${artifactVerify}]` : '') +
        (artifact.breaking ? ' [breaking]' : ''),
    });
  }
  if (verifyText) items.push({ label: 'verification', line: `Verification: ${verifyText}` });
  if (contracts.length > 0) items.push({ label: 'contracts', line: `Contracts: ${contracts.join(', ')}` });
  if (changedFiles.length > 0) items.push({ label: 'changedFiles', line: `Changed files: ${changedFiles.join(', ')}` });
  if (remaining.length > 0) items.push({ label: 'remaining', line: `Remaining: ${remaining.join('; ')}` });
  if (items.length === 0) items.push({ label: 'empty', line: '(no upstream artifacts)' });
  const fitted = fitLines(['[handoff]'], items, budget);

  return {
    mode,
    text: fitted.text,
    includedUpstream: artifacts.length > 0,
    artifacts,
    artifactIds: artifacts.map((artifact) => artifact.artifactId),
    changedFiles,
    contracts,
    remaining,
    ...(Object.keys(verification).length > 0 ? { verification } : {}),
    selectedMessageIds: [],
    selectedFiles: [],
    truncated: fitted.truncated,
    omitted: fitted.omitted,
    charCount: fitted.text.length,
    charBudget: budget,
  };
}

/** Build context for a node using its own `inherit` mode (default handoff). */
export function buildNodeContext(
  node: DagNodeInput,
  inputs: ContextInheritanceInputs = {},
): ContextInheritanceResult {
  return buildContextInheritance(resolveContextInheritMode(node), {
    node,
    selectiveSource: inputs.selectiveSource ?? inputs.selective ?? node.selectiveSource,
    ...inputs,
  });
}
