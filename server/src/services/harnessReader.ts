import type {ThreadRecord} from '../types.js';
import {modelAgent, threadAgent} from './agentProtocol.js';

/**
 * Shared pure selection and read rules for the two AgentHost consumers: the
 * gateway (`RemoteAgentSessions`) and the desktop sidecar
 * (`DesktopLocalAgentTransport`). Anything that decides *which host a thread
 * belongs to* or *how gateway-ledger rows become thread records* lives here
 * exactly once; caller-specific controls stay with the caller — scope
 * enablement asserts, delegation/gemini hosts and catalog merging in the
 * gateway, the agent allowlist and write gates in the sidecar.
 */

/** Every harness executed by an AgentHost process: all CLI agents except
 * codex, which has its own host. While the primary host is outdated (still
 * draining tasks started on the old build) new turns for these agents land
 * on their independent scope instead, so they run the current build without
 * killing or waiting for the draining host. Membership is explicit — never
 * `in` on a plain object, whose prototype chain would answer true for names
 * like 'toString'. */
export const AGENT_HOST_AGENTS: readonly string[] = [
  'claude', 'antigravity', 'grok', 'deepseek', 'hermes',
  'opencode', 'zcode', 'pi', 'commandcode', 'acp',
];
const SCOPED_HARNESS_AGENTS: ReadonlySet<string> = new Set(AGENT_HOST_AGENTS);

export function isScopedHarnessAgent(agent: string): boolean {
  return SCOPED_HARNESS_AGENTS.has(agent);
}

/**
 * Scope selection shared by both consumers: any AgentHost harness while the
 * primary host is outdated lands on its independent scope, everything else
 * (and any current primary) lands on the primary scope ''. Callers must
 * still route threads with a live turn to their owning host first; this
 * only decides where a new turn starts.
 */
export function resolveHarnessScope(agent: string | null | undefined, primaryOutdated: boolean): string {
  return primaryOutdated && agent && SCOPED_HARNESS_AGENTS.has(agent) ? agent : '';
}

/**
 * Which harness a thread/model targets. An explicit scoped-agent override
 * wins (the switch applies to the harness, not to whichever host happens to
 * be current); otherwise the model, then the thread id, decide.
 */
export function targetAgentForThread(threadId = '', model = '', agent?: string): string | null {
  if (agent && isScopedHarnessAgent(agent)) return agent;
  if (model) return modelAgent(model);
  if (threadId) return threadAgent(threadId);
  return null;
}

/** Owner-first lookup over (port, owned-thread-set) pairs: a thread already
 * owned by some host client always routes back to that client. */
export function findScopedOwner<T>(owners: Iterable<readonly [T, ReadonlySet<string>]>, threadId: string): T | undefined {
  for (const [client, owned] of owners) if (owned.has(threadId)) return client;
  return undefined;
}

/** Gateway-ledger thread row as returned by the Rust `sidebar_state`
 * `local_threads` snapshot (hidden and archived threads already excluded). */
export type GatewayThreadRow = {
  id: string; project_path: string | null; title: string;
  status: string; created_at: string; updated_at: string;
};

/**
 * Base ledger-row mapping shared by the gateway store and the sidecar:
 * raw title/status and an always-present `projectPath` (`undefined` when the
 * row has none). Callers layer their own rules on top — the gateway adds
 * source/subagent, the sidecar substitutes its title/status defaults.
 */
export function gatewayThreadRowBase(row: GatewayThreadRow): Omit<ThreadRecord, 'source' | 'subagent'> {
  return {
    id: row.id,
    projectPath: row.project_path ?? undefined,
    title: row.title,
    status: row.status as ThreadRecord['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Sidecar record from a ledger row: base mapping plus its defaults —
 * untitled rows become '新对话', empty paths are omitted entirely, and
 * statuses are normalized (unknown values read as idle). */
export function gatewayThreadRowToRecord(row: GatewayThreadRow): ThreadRecord {
  const base = gatewayThreadRowBase(row);
  const status = base.status.toLowerCase();
  return {
    id: base.id,
    title: base.title || '新对话',
    ...(base.projectPath ? {projectPath: base.projectPath} : {}),
    status: status === 'running' ? 'running' : status === 'completed' ? 'completed' : status === 'error' ? 'error' : status === 'interrupted' ? 'interrupted' : 'idle',
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
  };
}

/** Desktop-native mirror prefixes whose history never lives in
 * `agent_history`, excluded even when the harness is allowlisted. */
export const DESKTOP_NATIVE_EXCLUDED_THREAD_PREFIXES: readonly string[] = ['claude-desktop-'];

export function isExcludedDesktopNativeThread(threadId: string): boolean {
  return DESKTOP_NATIVE_EXCLUDED_THREAD_PREFIXES.some(prefix => threadId.startsWith(prefix));
}
