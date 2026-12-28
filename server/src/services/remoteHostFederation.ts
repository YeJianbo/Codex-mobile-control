/**
 * Phase 4 optional cross-host federation transport abstraction.
 *
 * Reuses existing mTLS/TLS certificates (aligned with tokio-rustls + ring in
 * cmc-gateway) or an SSH-forwarded loopback tunnel instead of pulling in an
 * extra Noise/snow dependency. Disabled by default: single-host gateways run
 * unchanged unless paired remote hosts are explicitly registered.
 */
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { AgentNode } from './agentBus.js';

export type RemoteTransportKind = 'mtls' | 'ssh_tunnel';

const MAX_REMOTE_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface FederatedHostConfig {
  hostId: string;
  label: string;
  endpoint: string;
  transport: RemoteTransportKind;
  /** Optional PEM client cert/key/CA for mTLS; omitted for SSH loopback tunnels. */
  caPem?: string;
  certPem?: string;
  keyPem?: string;
  enabled: boolean;
}

export interface FederatedPeerProof {
  hostId: string;
  childId: string;
  proof: string;
}

export interface FederatedEventFrame {
  eventId: string;
  hostId: string;
  groupId?: string;
  payload: unknown;
  createdAt: string;
}

/** Global federated agent identifier: `host:<hostId>:<agentId>`. */
export function formatFederatedAgentId(hostId: string, agentId: string): string {
  if (!hostId || hostId === 'local') return agentId;
  return `host:${hostId}:${agentId}`;
}

export function parseFederatedAgentId(raw: string): { hostId: string; agentId: string } {
  if (!raw.startsWith('host:')) return { hostId: 'local', agentId: raw };
  const rest = raw.slice('host:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return { hostId: 'local', agentId: raw };
  return { hostId: rest.slice(0, sep), agentId: rest.slice(sep + 1) };
}

export interface RemoteHostClient {
  readonly config: FederatedHostConfig;
  listAgents(): Promise<AgentNode[]>;
  sendPeerMessage(input: {
    sender: FederatedPeerProof;
    targetAgentId: string;
    text: string;
    requestId: string;
    rootAskId?: string;
    parentAskId?: string;
  }): Promise<{ messageId: string; state: string; duplicate?: boolean }>;
  fetchEventsSince(groupId: string, lastEventId: string | null, limit?: number): Promise<{
    events: FederatedEventFrame[];
    lastEventId: string | null;
    hasMore?: boolean;
    cursorMissing?: boolean;
  }>;
}

/**
 * Lightweight HTTPS/mTLS (or SSH-tunneled loopback) remote host adapter with
 * incremental `lastEventId` resume cursors.
 */
export class MtlsRemoteHostClient implements RemoteHostClient {
  readonly config: FederatedHostConfig;
  private readonly lastEventIds = new Map<string, string | null>();

  constructor(config: FederatedHostConfig) {
    this.config = config;
  }

  private requestJson<T>(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const url = new URL(pathname, this.config.endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return Promise.reject(new Error(`远端节点 ${this.config.hostId} 不支持的协议：${url.protocol}`));
    }
    const isHttp = url.protocol === 'http:';
    if (isHttp) {
      const loopback = url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === 'localhost' || url.hostname === '[::1]';
      if (this.config.transport !== 'ssh_tunnel' || !loopback) {
        return Promise.reject(new Error(`远端节点 ${this.config.hostId} 仅允许 SSH 环回隧道使用 HTTP，其余须使用 mTLS/HTTPS`));
      }
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const options: https.RequestOptions = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttp ? 80 : 443),
      path: url.pathname + url.search,
      headers: {
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
        ...headers,
      },
      ...(!isHttp && this.config.transport === 'mtls'
        ? {
            ca: this.config.caPem,
            cert: this.config.certPem,
            key: this.config.keyPem,
            rejectUnauthorized: true,
          }
        : {}),
      timeout: 15_000,
    };
    const transport = isHttp ? http : https;
    return new Promise<T>((resolve, reject) => {
      const req = transport.request(options, (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let aborted = false;
        res.on('error', reject);
        res.on('data', (chunk) => {
          if (aborted) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_REMOTE_RESPONSE_BYTES) {
            aborted = true;
            const err = new Error(`远端节点 ${this.config.hostId} 响应超过 ${MAX_REMOTE_RESPONSE_BYTES} 字节上限`);
            res.destroy(err);
            req.destroy(err);
            reject(err);
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (aborted) return;
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`远端节点 ${this.config.hostId} 返回 HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new Error(`远端节点 ${this.config.hostId} 响应不是合法 JSON`));
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error(`远端节点 ${this.config.hostId} 请求超时`)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async listAgents(): Promise<AgentNode[]> {
    const res = await this.requestJson<{
      agents?: AgentNode[];
      soloAgents?: AgentNode[];
      groups?: Array<{ members?: AgentNode[] }>;
    }>('GET', '/api/console-management/huddle/state?view=members');
    const seen = new Set<string>();
    const raw = Array.isArray(res.agents)
      ? res.agents
      : [
          ...(Array.isArray(res.soloAgents) ? res.soloAgents : []),
          ...(Array.isArray(res.groups) ? res.groups.flatMap((g) => (Array.isArray(g.members) ? g.members : [])) : []),
        ];
    return raw.flatMap((node) => {
      if (!node?.agentId || seen.has(node.agentId)) return [];
      seen.add(node.agentId);
      return [{
        ...node,
        agentId: formatFederatedAgentId(this.config.hostId, node.agentId),
        hostId: this.config.hostId,
      }];
    });
  }

  async sendPeerMessage(input: {
    sender: FederatedPeerProof;
    targetAgentId: string;
    text: string;
    requestId: string;
    rootAskId?: string;
    parentAskId?: string;
  }): Promise<{ messageId: string; state: string; duplicate?: boolean }> {
    const target = parseFederatedAgentId(input.targetAgentId);
    return this.requestJson('POST', '/api/cross-harness/peer/send', {
      childId: input.sender.childId,
      targetTaskId: target.agentId,
      text: input.text,
      clientRequestId: input.requestId,
      ...(input.rootAskId ? { rootAskId: input.rootAskId } : {}),
      ...(input.parentAskId ? { parentAskId: input.parentAskId } : {}),
    }, {
      'x-peer-host-id': input.sender.hostId,
      'x-peer-session-proof': input.sender.proof,
    });
  }

  async fetchEventsSince(groupId: string, lastEventId?: string | null, limit = 100): Promise<{
    events: FederatedEventFrame[];
    lastEventId: string | null;
    hasMore?: boolean;
    cursorMissing?: boolean;
  }> {
    if (!groupId || !groupId.trim()) {
      throw new Error(`远端节点 ${this.config.hostId} 拉取事件必须指定 groupId`);
    }
    const normalizedGroupId = groupId.trim();
    const cursor = lastEventId !== undefined ? lastEventId : (this.lastEventIds.get(normalizedGroupId) ?? null);
    const search = new URLSearchParams({
      groupId: normalizedGroupId,
      limit: String(Math.max(1, Math.min(200, limit))),
    });
    if (cursor) search.set('afterEventId', cursor);
    const res = await this.requestJson<{ events?: FederatedEventFrame[]; lastEventId?: string | null; hasMore?: boolean; cursorMissing?: boolean }>(
      'GET',
      `/api/cross-harness/federation/events?${search.toString()}`,
    );
    const events = Array.isArray(res.events) ? res.events : [];
    const rawCursor = typeof res.lastEventId === 'string' || res.lastEventId === null ? res.lastEventId : undefined;
    const nextCursor = rawCursor !== undefined
      ? rawCursor
      : (events.length ? events[events.length - 1].eventId : cursor);
    this.lastEventIds.set(normalizedGroupId, nextCursor);
    return {
      events,
      lastEventId: nextCursor,
      ...(typeof res.hasMore === 'boolean' ? { hasMore: res.hasMore } : {}),
      ...(res.cursorMissing ? { cursorMissing: true } : {}),
    };
  }
}

/** Registry managing paired remote hosts (empty/disabled by default). */
export class RemoteHostRegistry {
  private readonly clients = new Map<string, RemoteHostClient>();

  register(client: RemoteHostClient): void {
    if (!client.config.hostId || client.config.hostId === 'local') {
      throw new Error('远端节点 hostId 无效或与本机冲突');
    }
    this.clients.set(client.config.hostId, client);
  }

  unregister(hostId: string): void {
    this.clients.delete(hostId);
  }

  get(hostId: string): RemoteHostClient | undefined {
    return this.clients.get(hostId);
  }

  listEnabled(): RemoteHostClient[] {
    return [...this.clients.values()].filter((c) => c.config.enabled);
  }
}
