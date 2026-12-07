import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { StateStore } from "../services/stateStore.js";

export const WEB_SESSION_COOKIE = "cmc_session";
export const WEB_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const WS_TICKET_TTL_MS = 60 * 1000;

export type AuthenticatedIdentity = {
  isAdmin: boolean;
  tokenHash: string;
  deviceId?: string;
  certificate?: string;
  sessionId?: string;
  authSource: "bearer" | "cookie" | "ticket" | "query";
};

type WebSessionEntry = {
  id: string;
  tokenHash: string;
  isAdmin: boolean;
  issuedAt: number;
  expiresAt: number;
};

type WsTicketEntry = {
  ticket: string;
  tokenHash: string;
  isAdmin: boolean;
  sessionId?: string;
  issuedAt: number;
  expiresAt: number;
};

export function tokenDigest(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Comparing digests instead of raw tokens keeps both length and content off
// the timing signal; every admin-token comparison goes through here.
export function constantTimeEquals(a: string, b: string): boolean {
  const da = crypto.createHash("sha256").update(a).digest();
  const db = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(da, db);
}

export function isAuthorized(request: FastifyRequest, token: string): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return false;
  }
  return constantTimeEquals(header.slice("Bearer ".length), token);
}

export function bearerToken(request: Pick<FastifyRequest, "headers"> | Pick<IncomingMessage, "headers">): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return null;
  }
  return header.slice("Bearer ".length);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function isAuthorizedWithDevices(
  request: FastifyRequest,
  adminToken: string,
  store: StateStore,
  queryToken?: string | null,
): boolean {
  const headerToken = bearerToken(request);
  const token = headerToken ?? queryToken ?? null;
  if (!token) {
    return false;
  }
  return constantTimeEquals(token, adminToken) || store.isValidDeviceToken(token);
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply, token: string): Promise<void> {
  if (!isAuthorized(request, token)) {
    await reply.code(401).send({ error: "unauthorized" });
  }
}

export class GatewayAuthManager {
  private readonly webSessions = new Map<string, WebSessionEntry>();
  private readonly wsTickets = new Map<string, WsTicketEntry>();

  constructor(
    private readonly adminToken: () => string,
    private readonly store: Pick<
      StateStore,
      "isValidDeviceTokenHash" | "certificateForTokenHash" | "deviceForTokenHash"
    >,
  ) {}

  private adminDigestCache?: { token: string; digest: Buffer };

  private adminDigest(): Buffer {
    const current = this.adminToken();
    if (this.adminDigestCache?.token !== current) {
      this.adminDigestCache = { token: current, digest: crypto.createHash("sha256").update(current).digest() };
    }
    return this.adminDigestCache.digest;
  }

  authenticateToken(
    token: string,
    authSource: AuthenticatedIdentity["authSource"] = "bearer",
  ): AuthenticatedIdentity | null {
    if (!token) return null;
    const digest = tokenDigest(token);
    // Streaming events authorize against this path on every message; compare
    // against a memoized admin digest instead of re-hashing the admin token.
    if (crypto.timingSafeEqual(Buffer.from(digest, "hex"), this.adminDigest())) {
      return { isAdmin: true, tokenHash: digest, authSource };
    }
    return this.authenticateTokenHash(digest, false, authSource);
  }

  authenticateTokenHash(
    tokenHash: string,
    isAdminHint?: boolean,
    authSource: AuthenticatedIdentity["authSource"] = "bearer",
  ): AuthenticatedIdentity | null {
    if (!tokenHash) return null;
    const currentAdminHash = tokenDigest(this.adminToken());
    if (tokenHash === currentAdminHash && isAdminHint !== false) {
      return { isAdmin: true, tokenHash, authSource };
    }
    if (isAdminHint === true) {
      return null;
    }
    if (!this.store.isValidDeviceTokenHash(tokenHash)) {
      return null;
    }
    const device = this.store.deviceForTokenHash(tokenHash);
    const certificate = this.store.certificateForTokenHash(tokenHash);
    return {
      isAdmin: false,
      tokenHash,
      deviceId: device?.id,
      certificate,
      authSource,
    };
  }

  private activeWebSession(sessionId: string, expectedTokenHash?: string, now = Date.now()): WebSessionEntry | null {
    const entry = this.webSessions.get(sessionId);
    if (!entry || entry.expiresAt <= now) {
      if (entry) this.webSessions.delete(sessionId);
      return null;
    }
    if (expectedTokenHash && entry.tokenHash !== expectedTokenHash) {
      return null;
    }
    return entry;
  }

  resolveWebSession(
    headers: IncomingMessage["headers"],
    now = Date.now(),
  ): AuthenticatedIdentity | null {
    const cookies = parseCookies(typeof headers.cookie === "string" ? headers.cookie : undefined);
    const sessionId = cookies[WEB_SESSION_COOKIE];
    if (!sessionId) return null;
    const entry = this.activeWebSession(sessionId, undefined, now);
    if (!entry) return null;
    const identity = this.authenticateTokenHash(entry.tokenHash, entry.isAdmin, "cookie");
    if (!identity) {
      this.webSessions.delete(sessionId);
      return null;
    }
    return { ...identity, sessionId };
  }

  isIdentityActive(
    identity: Pick<AuthenticatedIdentity, "tokenHash" | "isAdmin" | "authSource" | "sessionId">,
    now = Date.now(),
  ): boolean {
    if (identity.sessionId) {
      const session = this.activeWebSession(identity.sessionId, identity.tokenHash, now);
      if (!session) return false;
    }
    return Boolean(this.authenticateTokenHash(identity.tokenHash, identity.isAdmin, identity.authSource));
  }

  authenticateHttpRequest(
    request: Pick<FastifyRequest, "headers">,
    queryToken?: string | null,
    now = Date.now(),
  ): AuthenticatedIdentity | null {
    const header = request.headers.authorization;
    if (typeof header === "string") {
      const token = bearerToken(request);
      return token ? this.authenticateToken(token, "bearer") : null;
    }
    const cookieIdentity = this.resolveWebSession(request.headers, now);
    if (cookieIdentity) {
      return cookieIdentity;
    }
    if (queryToken) {
      return this.authenticateToken(queryToken, "query");
    }
    return null;
  }

  createWebSession(
    identity: AuthenticatedIdentity,
    options: { secure?: boolean; now?: number; ttlMs?: number } = {},
  ): { sessionId: string; cookie: string; expiresAt: number } {
    const now = options.now ?? Date.now();
    this.pruneExpired(now);
    const sessionId = crypto.randomBytes(32).toString("base64url");
    const ttlMs = options.ttlMs ?? WEB_SESSION_TTL_MS;
    const expiresAt = now + ttlMs;
    this.webSessions.set(sessionId, {
      id: sessionId,
      tokenHash: identity.tokenHash,
      isAdmin: identity.isAdmin,
      issuedAt: now,
      expiresAt,
    });
    const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000));
    const secureFlag = options.secure ? "; Secure" : "";
    const cookie = `${WEB_SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secureFlag}`;
    return { sessionId, cookie, expiresAt };
  }

  revokeWebSession(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    const removed = this.webSessions.delete(sessionId);
    for (const [ticket, item] of this.wsTickets) {
      if (item.sessionId === sessionId) this.wsTickets.delete(ticket);
    }
    return removed;
  }

  expiredCookieHeader(secure = false): string {
    return `${WEB_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
  }

  issueWsTicket(
    identity: AuthenticatedIdentity,
    options: { now?: number; ttlMs?: number } = {},
  ): { ticket: string; expiresAt: number } {
    const now = options.now ?? Date.now();
    this.pruneExpired(now);
    const ticket = crypto.randomBytes(32).toString("base64url");
    const ttlMs = options.ttlMs ?? WS_TICKET_TTL_MS;
    const expiresAt = now + ttlMs;
    this.wsTickets.set(ticket, {
      ticket,
      tokenHash: identity.tokenHash,
      isAdmin: identity.isAdmin,
      sessionId: identity.sessionId,
      issuedAt: now,
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  consumeWsTicket(ticket: string | null | undefined, now = Date.now()): AuthenticatedIdentity | null {
    if (!ticket) return null;
    const entry = this.wsTickets.get(ticket);
    // Single-use: remove immediately on any consumption attempt.
    this.wsTickets.delete(ticket);
    if (!entry || entry.expiresAt <= now) {
      return null;
    }
    if (entry.sessionId && !this.activeWebSession(entry.sessionId, entry.tokenHash, now)) {
      return null;
    }
    const identity = this.authenticateTokenHash(entry.tokenHash, entry.isAdmin, "ticket");
    if (!identity) return null;
    return { ...identity, sessionId: entry.sessionId };
  }

  authenticateWsUpgrade(
    request: Pick<IncomingMessage, "headers" | "url">,
    now = Date.now(),
  ): AuthenticatedIdentity | null {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const header = request.headers.authorization;
    if (typeof header === "string") {
      const token = bearerToken(request);
      return token ? this.authenticateToken(token, "bearer") : null;
    }
    const ticket = url.searchParams.get("ticket");
    if (ticket) {
      return this.consumeWsTicket(ticket, now);
    }
    const queryToken = url.searchParams.get("token");
    if (queryToken) {
      return this.authenticateToken(queryToken, "query");
    }
    return null;
  }

  pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.webSessions) {
      if (entry.expiresAt <= now) this.webSessions.delete(id);
    }
    for (const [ticket, entry] of this.wsTickets) {
      if (entry.expiresAt <= now) this.wsTickets.delete(ticket);
    }
  }

  clear(): void {
    this.webSessions.clear();
    this.wsTickets.clear();
  }
}
