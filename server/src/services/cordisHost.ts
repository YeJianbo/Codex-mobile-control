/**
 * Embedded lightweight Cordis host for DSH community plugins (stage 4).
 *
 * This is deliberately NOT the real Cordis runtime: the gateway process
 * hosts a minimal Context with four service adapters so DSH frontend
 * plugins can be validated, their tools bridged onto the gateway MCP
 * surface, and their RPC/file needs served through existing leases —
 * without executing plugin code in the gateway process and without ever
 * exposing raw fs/child_process/database handles to a plugin.
 *
 * Services provided on the context:
 * - `tools`: DshToolRegistry (register/list/call). Hosts register tools
 *   from plugins they have validated (see validateDshPluginManifest);
 *   `registerDshToolsOnMcp` bridges them onto an MCP server so Codex /
 *   Claude Code / Pi and friends can list and call them.
 * - `sessionController`: session listing + standardized bus-event
 *   publishing, backed by the stage-3 AgentBus when present.
 * - `workspaceController` / `workspaceFiles`: a factory for
 *   WorkspaceLease instances. Every path resolves inside the lease root;
 *   writes additionally require a writable-paths lease, and credential
 *   paths are denied outright. There is no raw fs surface.
 *
 * Plugins are rejected at manifest validation when they declare direct
 * access to DSH internal database tables or depend on the native model
 * provider page — those couplings cannot be served safely from here.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { canonicalPath, insidePath } from './subagentPolicy.js';
import type { AgentBus, BusEvent } from './agentBus.js';

// ---- Context --------------------------------------------------------------

export class CordisContext {
  private readonly services = new Map<string, unknown>();

  provide<T>(name: string, service: T): T {
    if (!name || typeof name !== 'string') throw new Error('Cordis service name is required');
    this.services.set(name, service);
    return service;
  }

  get<T>(name: string): T | undefined {
    return this.services.get(name) as T | undefined;
  }

  has(name: string): boolean {
    return this.services.has(name);
  }

  serviceNames(): string[] {
    return [...this.services.keys()];
  }
}

// ---- Tools registry ---------------------------------------------------------

export type DshToolHandler = (args: any) => Promise<unknown> | unknown;

export interface DshToolDef {
  name: string;
  description?: string;
  /** Zod raw shape (for MCP) or opaque JSON schema (listed as-is). */
  inputSchema?: Record<string, unknown>;
  readOnly?: boolean;
  handler: DshToolHandler;
}

export interface DshToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  readOnly: boolean;
}

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

export class DshToolRegistry {
  private readonly tools = new Map<string, DshToolDef>();

  /** Single source for tool admission checks, reused by batch pre-validation. */
  assertCanRegister(def: DshToolDef): void {
    if (!def || typeof def.name !== 'string' || !TOOL_NAME.test(def.name)) {
      throw new Error(`invalid DSH tool name: ${String(def?.name || '')}`);
    }
    if (typeof def.handler !== 'function') throw new Error(`DSH tool ${def.name} has no handler`);
    if (this.tools.has(def.name)) throw new Error(`DSH tool already registered: ${def.name}`);
  }

  register(def: DshToolDef): DshToolInfo {
    this.assertCanRegister(def);
    this.tools.set(def.name, def);
    return this.info(def.name)!;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  private info(name: string): DshToolInfo | undefined {
    const def = this.tools.get(name);
    if (!def) return undefined;
    return {
      name: def.name,
      description: def.description || '',
      ...(def.inputSchema ? { inputSchema: def.inputSchema } : {}),
      readOnly: def.readOnly === true,
    };
  }

  list(): DshToolInfo[] {
    return [...this.tools.keys()].sort().map((name) => this.info(name)!);
  }

  defs(): DshToolDef[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async call(name: string, args: unknown): Promise<unknown> {
    const def = this.tools.get(name);
    if (!def) throw new Error(`unknown DSH tool: ${name}`);
    return def.handler(args ?? {});
  }
}

// ---- Plugin manifest validation ---------------------------------------------

export const DSH_FORBIDDEN_DB_SERVICES = new Set([
  'database', 'db', 'dsh-db', 'state-store', 'statestore', 'sqlite', 'internal-db',
]);

export interface DshPluginValidation {
  ok: boolean;
  id?: string;
  reasons: string[];
}

/**
 * Reject plugins that cannot be served safely from the embedded host:
 * direct DSH internal table access, internal DB service dependencies, or
 * dependence on the native model provider page. All reasons are collected
 * and returned readably instead of failing obscurely at load time.
 */
export function validateDshPluginManifest(manifest: unknown): DshPluginValidation {
  const reasons: string[] = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, reasons: ['plugin manifest must be a JSON object'] };
  }
  const record = manifest as Record<string, any>;
  const id = typeof record.name === 'string' ? record.name.trim() : '';
  if (!id || !/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(id) || id.length > 214) {
    reasons.push('plugin manifest requires a valid package name');
  }
  const dsh = record.dsh && typeof record.dsh === 'object' ? record.dsh : {};
  for (const key of ['dbTables', 'tables', 'databaseTables', 'internalTables']) {
    if (Array.isArray(dsh[key]) && dsh[key].length) {
      reasons.push(`plugin declares direct DSH internal database tables (${key}); embedded cordis host cannot serve table-level access`);
    }
  }
  if (dsh.database || dsh.requiresInternalDatabase || dsh.internalDatabase) {
    reasons.push('plugin declares direct DSH database access; embedded cordis host cannot serve it');
  }
  const declaredServices: string[] = [
    ...(Array.isArray(dsh.services) ? dsh.services : []),
    // package.json `dependencies` is a JSON object keyed by package name;
    // an array form (if a manifest uses one) carries the names as values.
    ...(record.dependencies && typeof record.dependencies === 'object'
      ? (Array.isArray(record.dependencies) ? record.dependencies : Object.keys(record.dependencies))
      : []),
    ...(Array.isArray(dsh.inject) ? dsh.inject : []),
  ].map((v) => String(v));
  for (const service of declaredServices) {
    const base = service.replace(/\/client$/, '').split('/').at(-1)?.toLowerCase() || '';
    if (DSH_FORBIDDEN_DB_SERVICES.has(service.toLowerCase()) || DSH_FORBIDDEN_DB_SERVICES.has(base)) {
      reasons.push(`plugin depends on internal database service "${service}"; embedded cordis host refuses database coupling`);
    }
  }
  if (dsh.providerPage === true || dsh.nativeModelProviderPage === true || dsh.modelProviderPage === true || dsh.requiresModelProviderPage) {
    reasons.push('plugin depends on the native DSH model provider page; embedded cordis host cannot serve it');
  }
  return reasons.length ? { ok: false, id: id || undefined, reasons } : { ok: true, id, reasons };
}

export interface ScannedDshPlugin {
  id: string;
  dir: string;
  manifest: Record<string, any>;
}

export interface RejectedDshPlugin {
  dir: string;
  id?: string;
  reasons: string[];
}

/** Scan plugin roots for package.json manifests (depth <= 3, same walk discipline as preview-server). */
export function scanDshPluginManifests(roots: string[]): { plugins: ScannedDshPlugin[]; rejected: RejectedDshPlugin[] } {
  const plugins: ScannedDshPlugin[] = [];
  const rejected: RejectedDshPlugin[] = [];
  const seen = new Set<string>();
  const visit = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const subdir = path.join(dir, entry.name);
      const pkgFile = path.join(subdir, 'package.json');
      if (fs.existsSync(pkgFile)) {
        let manifest: unknown;
        try { manifest = JSON.parse(fs.readFileSync(pkgFile, 'utf8')); } catch {
          rejected.push({ dir: subdir, reasons: ['plugin package.json is not valid JSON'] });
          continue;
        }
        const validation = validateDshPluginManifest(manifest);
        if (!validation.ok) {
          rejected.push({ dir: subdir, id: validation.id, reasons: validation.reasons });
          continue;
        }
        if (validation.id && !seen.has(validation.id)) {
          seen.add(validation.id);
          plugins.push({ id: validation.id, dir: subdir, manifest: manifest as Record<string, any> });
        }
        continue;
      }
      visit(subdir, depth + 1);
    }
  };
  for (const root of roots) visit(root, 0);
  return { plugins, rejected };
}

// ---- Workspace lease (files) -------------------------------------------------

const CREDENTIAL_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.config']);
const CREDENTIAL_BASENAMES = /^\.env($|\.)|^credentials?($|\.)|^auth\.json$|^id_rsa|^id_ed25519|^\.local-token$|^\.npmrc$|\.(pem|key|p12|keystore)$/i;

/** Cross-product credential filter: paths that must never be read or written through a lease. */
export function isCredentialPath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((s) => CREDENTIAL_SEGMENTS.has(s.toLowerCase()))) return true;
  const base = segments.at(-1) || '';
  return CREDENTIAL_BASENAMES.test(base);
}

export interface WorkspaceLeaseOptions {
  /** Write roots (absolute or lease-relative); empty/omitted = read-only lease. */
  writablePaths?: string[];
}

export class WorkspaceLease {
  readonly root: string;
  private readonly writableRoots: string[];

  constructor(root: string, options: WorkspaceLeaseOptions = {}) {
    if (!root || !path.isAbsolute(root)) throw new Error('workspace lease root must be an absolute path');
    this.root = canonicalPath(root);
    this.writableRoots = (options.writablePaths || []).map((p) => (
      path.isAbsolute(p) ? canonicalPath(p) : canonicalPath(path.join(this.root, p))
    ));
  }

  /** Resolve a lease-relative path, enforcing containment + credential policy. */
  resolve(relativePath: string): string {
    if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.includes('\0')) {
      throw new Error('workspace path is invalid');
    }
    const slashNormalized = relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
    if (/^[a-zA-Z]:/.test(slashNormalized)) throw new Error('workspace path must be lease-relative');
    const segments = slashNormalized.split('/');
    if (segments.some((s) => s === '..')) throw new Error(`workspace path escapes the lease: ${relativePath}`);
    const resolved = canonicalPath(path.join(this.root, slashNormalized));
    if (!insidePath(this.root, resolved)) throw new Error(`workspace path escapes the lease: ${relativePath}`);
    // Filter on both the caller's path and the canonical root-relative path:
    // a link inside the lease must not relabel a credential-shaped target
    // with an innocent name.
    if (isCredentialPath(slashNormalized) || isCredentialPath(path.relative(this.root, resolved))) {
      throw new Error(`workspace path is a credential file and is filtered: ${relativePath}`);
    }
    return resolved;
  }

  private assertWritable(resolved: string): void {
    if (!this.writableRoots.length) throw new Error('workspace lease is read-only');
    if (!this.writableRoots.some((root) => insidePath(root, resolved))) {
      throw new Error('workspace write is outside the writable lease paths');
    }
  }

  async readText(relativePath: string): Promise<string> {
    return fsp.readFile(this.resolve(relativePath), 'utf8');
  }

  async writeText(relativePath: string, text: string): Promise<void> {
    const resolved = this.resolve(relativePath);
    this.assertWritable(resolved);
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    await fsp.writeFile(resolved, String(text), 'utf8');
  }
}

export function createWorkspaceLeaseFiles(root: string, options: WorkspaceLeaseOptions = {}) {
  const lease = new WorkspaceLease(root, options);
  return {
    lease,
    resolve: (p: string) => lease.resolve(p),
    readText: (p: string) => lease.readText(p),
    writeText: (p: string, text: string) => lease.writeText(p, text),
  };
}

// ---- Host ---------------------------------------------------------------------

export interface CordisHostDeps {
  agentBus?: AgentBus;
}

export interface SessionControllerAdapter {
  listSessions: () => Promise<{ agentId: string; sessionId?: string; harness: string; workspace: string; status: string; role: string | null }[]>;
  publishEvent: (event: Omit<BusEvent, 'id' | 'createdAt'>) => BusEvent;
}

export class CordisHost {
  readonly ctx = new CordisContext();
  readonly tools = new DshToolRegistry();
  private readonly agentBus?: AgentBus;

  constructor(deps: CordisHostDeps = {}) {
    this.agentBus = deps.agentBus;
    this.ctx.provide('tools', {
      register: (def: DshToolDef) => this.tools.register(def),
      list: () => this.tools.list(),
      call: (name: string, args: unknown) => this.tools.call(name, args),
    });
    const sessionController: SessionControllerAdapter = {
      listSessions: async () => {
        if (!this.agentBus) return [];
        // 优先直读阶段三内存发现注册表，避免每次插件列出都触发重快照；冷启动为空或兼容旧替身时再回退 snapshot()。
        if (typeof this.agentBus.listAgentCards === 'function') {
          const cards = this.agentBus.listAgentCards();
          if (cards.length > 0) {
            return cards.map((card) => ({
              agentId: card.agentId,
              sessionId: card.sessionId,
              harness: card.harness,
              workspace: card.workspace,
              status: card.status,
              role: card.role,
            }));
          }
        }
        const snapshot = await this.agentBus.snapshot().catch(() => undefined);
        if (!snapshot) return [];
        const byId = new Map<string, { agentId: string; sessionId?: string; harness: string; workspace: string; status: string; role: string | null }>();
        for (const agent of [...snapshot.soloAgents, ...snapshot.groups.flatMap((g) => g.members)]) {
          byId.set(agent.agentId, {
            agentId: agent.agentId,
            sessionId: agent.sessionId,
            harness: agent.harness,
            workspace: agent.workspace,
            status: agent.status,
            role: agent.role,
          });
        }
        return [...byId.values()];
      },
      publishEvent: (event) => {
        if (!this.agentBus) throw new Error('session controller is not configured (no agent bus)');
        return this.agentBus.publishBusEvent(event);
      },
    };
    this.ctx.provide('sessionController', sessionController);
    const createLease = (root: string, options: WorkspaceLeaseOptions = {}) => new WorkspaceLease(root, options);
    this.ctx.provide('workspaceController', { createLease });
    this.ctx.provide('workspaceFiles', { createLease, createWorkspaceLeaseFiles });
  }

  /**
   * Validate a plugin manifest, then register its host-provided tools.
   * Plugin JS itself is never executed in the gateway process — tools are
   * handler functions supplied by the (trusted) host embedding them.
   */
  registerPlugin(manifest: unknown, tools: DshToolDef[] = []): { id: string; tools: string[] } {
    const validation = validateDshPluginManifest(manifest);
    if (!validation.ok) throw new Error(`DSH plugin rejected: ${validation.reasons.join('; ')}`);
    // Admit the whole batch before writing anything: reuse the registry's
    // own checks (name, handler, global duplicates) and add the batch-local
    // duplicate check, so a rejected batch leaves prior registrations intact
    // and registers none of its own tools.
    const pending = new Set<string>();
    for (const def of tools) {
      this.tools.assertCanRegister(def);
      if (pending.has(def.name)) throw new Error(`DSH tool already registered: ${def.name}`);
      pending.add(def.name);
    }
    const registered: string[] = [];
    for (const def of tools) {
      this.tools.register(def);
      registered.push(def.name);
    }
    return { id: validation.id!, tools: registered };
  }

  /** Bridge registered tools onto an MCP server (duck-typed registerTool). */
  registerDshToolsOnMcp(server: { registerTool: (name: string, config: unknown, handler: (args: any, extra?: unknown) => Promise<unknown>) => unknown }): string[] {
    const registered: string[] = [];
    for (const def of this.tools.defs()) {
      const shape = def.inputSchema && typeof def.inputSchema === 'object' && 'shape' in (def.inputSchema as any)
        ? (def.inputSchema as any).shape
        : (def.inputSchema || {});
      server.registerTool(def.name, {
        description: def.description || '',
        inputSchema: shape,
        annotations: { readOnlyHint: def.readOnly === true, openWorldHint: false },
      }, async (args: any) => {
        try {
          const value = await def.handler(args ?? {});
          return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], structuredContent: value };
        } catch (error) {
          return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
      });
      registered.push(def.name);
    }
    return registered;
  }

}

export function createCordisHost(deps: CordisHostDeps = {}): CordisHost {
  return new CordisHost(deps);
}

// ---- HTTP RPC surface -----------------------------------------------------------

export interface CordisRouteDeps {
  /** Same admin guard the Huddle routes use; any truthy identity passes. */
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/**
 * Controlled plugin RPC routes under /api/dsh-plugins/* (gateway-auth
 * protected by the injected requireAdmin, same guard as Huddle routes).
 * The desktop main process allowlists exactly these shapes; the renderer
 * reaches the gateway only through that bridge, token never included.
 */
export function registerCordisHostRoutes(app: FastifyInstance, host: CordisHost, deps: CordisRouteDeps): void {
  app.get('/api/dsh-plugins/tools', async (request, reply) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    return reply.header('Cache-Control', 'no-store').send({ tools: host.tools.list() });
  });
  app.post('/api/dsh-plugins/tools/:name/call', async (request, reply) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    const { name } = request.params as { name: string };
    if (!host.tools.has(name)) return reply.code(404).send({ error: `unknown DSH tool: ${name}` });
    const body = (request.body ?? {}) as { args?: unknown };
    try {
      const result = await host.tools.call(name, body?.args ?? {});
      return reply.header('Cache-Control', 'no-store').send({ name, result });
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
