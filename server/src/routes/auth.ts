import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { StateStore } from "../services/stateStore.js";
import {constantTimeEquals} from "../services/constantTimeEquals.js";
import {gatewayPolicy} from "../services/gatewayPolicy.js";

export const WEB_SESSION_COOKIE = "cmc_session";
export const WEB_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const WS_TICKET_TTL_MS = 60 * 1000;
export const RUST_DIRECT_REQUEST_HEADER = "x-cmc-core-direct";
export const RUST_DIRECT_PERMIT_HEADER = "x-cmc-core-direct-permit";

export type AuthenticatedIdentity = {
  access?: {guard:'authenticated'|'admin'|'local';local:boolean;proxy:boolean;admin:boolean;localAdmin:boolean;allowProxyAdmin:boolean;device:boolean};
  isAdmin: boolean;
  tokenHash: string;
  deviceId?: string;
  certificate?: string;
  sessionId?: string;
  sessionExpiresAt?: number;
  sessionGeneration?: number;
  authSource: "bearer" | "cookie" | "ticket" | "query";
};

const credentialId = /^[A-Za-z0-9_-]{43}$/;

export function tokenDigest(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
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

// Only the authenticated loopback transport sets this symbol. A request
// header supplied by an external caller cannot create it.
export const verifiedPublicProxy = Symbol('verifiedPublicProxy');
export const verifiedWebSession = Symbol('verifiedWebSession');
export const verifiedWsTicket = Symbol('verifiedWsTicket');
export const verifiedDirectRead = Symbol('verifiedDirectRead');
type HeaderRecord = { [name: string]: unknown; [verifiedPublicProxy]?: boolean; [verifiedWebSession]?: unknown; [verifiedWsTicket]?: {ticket:string;grant:unknown}; [verifiedDirectRead]?: string };

export function isPublicProxyRequest(headers: HeaderRecord): boolean {
  return headers[verifiedPublicProxy] === true;
}

export function hasPublicProxyMarker(headers: HeaderRecord): boolean {
  return isPublicProxyRequest(headers) || headers['x-public-proxy-secret'] !== undefined;
}

// Runs after the route's normal authentication hooks. Rust receives only the
// nonce private permit and performs the fixed-index read when it matches this
// request; errors and rejections from Fastify are returned unchanged.
export function replyDirectReadPermit(request: FastifyRequest, reply: FastifyReply): boolean {
  const methodCode = request.method === "GET" ? 1 : request.method === "HEAD" ? 2 : 0;
  const nonce = (request.headers as HeaderRecord)[verifiedDirectRead];
  const nonceOk = typeof nonce === "string" && /^[0-9a-f]{16}$/.test(nonce) ? 1 : 0;
  if (gatewayPolicy.access_direct_read_permit(methodCode, nonceOk) !== 1) return false;
  reply.code(204).header(RUST_DIRECT_PERMIT_HEADER, nonce as string).send();
  return true;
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
  private readonly loggedOut = new Map<string, number>();

  constructor(
    private readonly adminToken: () => string,
    private readonly store: Pick<
      StateStore,
      "isValidDeviceTokenHash" | "certificateForTokenHash" | "deviceForTokenHash" | "deviceCredentialRevision" | "deviceCredentials"
    >,
    private readonly gateway: import("../transport/rustGateway.js").RustGateway,
  ) {}

  // The configured admin token can be replaced at runtime, so the entry is keyed
  // by the token itself. Raw digest and hex form are produced together: the raw
  // form keeps constant-time comparisons, the hex form matches already-hashed
  // credentials without re-hashing the admin token.
  private adminDigestCache?: { token: string; digest: Buffer; hex: string };

  private adminDigests(): { token: string; digest: Buffer; hex: string } {
    const current = this.adminToken();
    const cache = this.adminDigestCache;
    if (cache?.token === current) return cache;
    const digest = crypto.createHash("sha256").update(current).digest();
    return (this.adminDigestCache = { token: current, digest, hex: digest.toString("hex") });
  }

  authenticateToken(
    token: string,
    authSource: AuthenticatedIdentity["authSource"] = "bearer",
  ): AuthenticatedIdentity | null {
    if (!token) return null;
    // One hash of the presented token, compared against the memoized admin
    // digest; the hex form is only materialized for the non-admin path.
    const raw = crypto.createHash("sha256").update(token).digest();
    if (crypto.timingSafeEqual(raw, this.adminDigests().digest)) {
      return { isAdmin: true, tokenHash: raw.toString("hex"), authSource };
    }
    return this.authenticateTokenHash(raw.toString("hex"), false, authSource);
  }

  authenticateTokenHash(
    tokenHash: string,
    isAdminHint?: boolean,
    authSource: AuthenticatedIdentity["authSource"] = "bearer",
  ): AuthenticatedIdentity | null {
    if (!tokenHash) return null;
    // Host facts only: the admin comparison and the device-store lookup stay
    // here (the lookup is skipped on the paths the policy resolves earlier),
    // while the admin/hint precedence is decided in Rust.
    const adminMatches = tokenHash === this.adminDigests().hex;
    const hintCode = isAdminHint === true ? 1 : isAdminHint === false ? 2 : 0;
    const deviceValid = (adminMatches && hintCode !== 2) || hintCode === 1
      ? 0
      : this.store.isValidDeviceTokenHash(tokenHash) ? 1 : 0;
    const decision = gatewayPolicy.access_token_hash_identity(1, adminMatches ? 1 : 0, hintCode, deviceValid);
    if (decision === 1) {
      return { isAdmin: true, tokenHash, authSource };
    }
    if (decision !== 2) {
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

  private published?: { generation:number; devices:number; admin:string; revision:string; ready:Promise<unknown> };

  // Publish hashes only when credentials or the native process change. A
  // request racing a rotation can never reuse a different generation's grant.
  private async authorize(channel:'http'|'ws'|'desktop', headers:IncomingMessage['headers'],
    request:{method?:string;ip?:string;routeOptions?:{url?:string};params?:unknown},
    queryToken?:string|null, ticket?:string|null, now?:number):Promise<AuthenticatedIdentity|null>{
    const generation=this.gateway.authGeneration,admin=this.adminDigests().hex,devices=this.store.deviceCredentialRevision;
    let snapshot=this.published;
    if(!snapshot||snapshot.generation!==generation||snapshot.devices!==devices||snapshot.admin!==admin){
      const revision=crypto.randomUUID();
      const ready=this.gateway.webAuth({op:'credentials',revision,admin,devices:this.store.deviceCredentials()});
      this.published=snapshot={generation,devices,admin,revision,ready};
      try{
        if(await ready!==true)throw new Error('网关凭证同步失败');
      }catch(error){if(this.published===snapshot)this.published=undefined;throw error;}
    }else if(await snapshot.ready!==true)return null;
    if(this.published!==snapshot)return null;
    const hasHeader=typeof headers.authorization==='string';
    const token=bearerToken({headers});
    const sessionId=channel==='http'&&!hasHeader?parseCookies(headers.cookie)[WEB_SESSION_COOKIE]:undefined;
    const native=(headers as HeaderRecord)[verifiedWsTicket];
    if(channel==='ws'&&ticket&&native!==undefined)delete (headers as HeaderRecord)[verifiedWsTicket];
    const id=(request.params as {deviceId?:unknown}|undefined)?.deviceId;
    const value=await this.gateway.webAuth({
      op:'authorize',channel,revision:snapshot.revision,now,
      bearer:hasHeader?(token?tokenDigest(token):null):undefined,
      query:!hasHeader&&queryToken?tokenDigest(queryToken):undefined,
      ticket:ticket||undefined,consumed:ticket?native:undefined,
      sessionId:sessionId&&credentialId.test(sessionId)&&!this.loggedOut.has(sessionId)?sessionId:undefined,
      opaqueOrigin:headers.origin==='null',crossSite:typeof headers['sec-fetch-site']==='string'&&headers['sec-fetch-site'].toLowerCase()==='cross-site',
      proxy:hasPublicProxyMarker(headers),ip:request.ip??'',forwarded:Boolean(headers['x-forwarded-for']||headers.forwarded),
      method:request.method??'GET',route:request.routeOptions?.url??'',targetDevice:typeof id==='string'?id:undefined,
    }) as AuthenticatedIdentity|null;
    // Host facts for the Rust post-authorize decision. The active/device
    // facts are only read when every structural check passes, matching the
    // short-circuit order of the checks they replace.
    const guard=value?.access?.guard;
    const guardValid=(guard==='authenticated'||guard==='admin'||guard==='local')?1:0;
    const publishedSame=this.published===snapshot?1:0;
    const generationSame=generation===this.gateway.authGeneration?1:0;
    let identityActive=0;
    let deviceMatches=0;
    if(value&&publishedSame===1&&generationSame===1&&typeof value.isAdmin==='boolean'&&value.access&&guardValid===1){
      identityActive=this.isIdentityActive({...value,sessionGeneration:generation},now)?1:0;
      if(identityActive===1&&!value.isAdmin&&!!value.deviceId&&this.store.deviceForTokenHash(value.tokenHash)?.id===value.deviceId)deviceMatches=1;
    }
    if(gatewayPolicy.access_authorize_ok(
      value?1:0,publishedSame,generationSame,
      typeof value?.isAdmin==='boolean'?1:0,
      value?.access?1:0,guardValid,identityActive,
      value?.isAdmin===true?1:0,value?.deviceId?1:0,deviceMatches,
    )!==1)return null;
    if(!value)return null;
    if(value.sessionId)value.sessionGeneration=generation;
    if(!value.isAdmin){
      value.certificate=this.store.certificateForTokenHash(value.tokenHash);
    }
    return value;
  }

  async resolveWebSession(headers:IncomingMessage['headers'],now?:number){
    if(!headers.cookie)return null;
    return this.authorize('http',{cookie:headers.cookie,origin:headers.origin,'sec-fetch-site':headers['sec-fetch-site']},{},null,null,now);
  }

  // The Rust process owns all live sessions. Retain only logout notices so
  // active sockets and in-flight requests stop synchronously, without an IPC
  // request for every frame. A new gateway generation invalidates old grants.
  isIdentityActive(identity: AuthenticatedIdentity, now = Date.now()): boolean {
    return this.sessionActive(identity, now) && this.credentialActive(identity.tokenHash, identity.isAdmin);
  }

  private sessionActive(identity: AuthenticatedIdentity, now: number): boolean {
    return gatewayPolicy.access_session_active(
      identity.sessionId ? 1 : 0,
      identity.sessionGeneration ?? NaN,
      this.gateway.authGeneration,
      identity.sessionExpiresAt ?? NaN,
      now,
      identity.sessionId && this.loggedOut.has(identity.sessionId) ? 1 : 0,
    ) === 1;
  }

  // Streaming sockets call this path on every published frame, so it proves only
  // that the credential still exists: no device row is copied and neither
  // deviceForTokenHash nor certificateForTokenHash runs, which keeps the
  // synchronous device_certificates read off the broadcast path.
  private credentialActive(tokenHash: string, isAdmin: boolean): boolean {
    if (!tokenHash) return false;
    // A rotated admin token invalidates the identity without any hashing.
    // The admin comparison / device lookup stays on the host and only the
    // applicable fact is read; Rust decides which fact applies.
    const adminMatches = isAdmin ? tokenHash === this.adminDigests().hex : false;
    const deviceValid = isAdmin ? false : this.store.isValidDeviceTokenHash(tokenHash);
    return gatewayPolicy.access_credential_active(1, isAdmin ? 1 : 0, adminMatches ? 1 : 0, deviceValid ? 1 : 0) === 1;
  }

  async authenticateHttpRequest(
    request: Pick<FastifyRequest, "headers">,
    queryToken?: string | null,
    now?: number,
  ): Promise<AuthenticatedIdentity | null> {
    return this.authorize('http',request.headers,request as Partial<FastifyRequest>,queryToken,null,now);
  }

  async createWebSession(
    identity: AuthenticatedIdentity,
    options: { secure?: boolean; now?: number; ttlMs?: number } = {},
  ): Promise<{ sessionId: string; cookie: string; expiresAt: number }> {
    if (!this.isIdentityActive(identity, options.now)) throw new Error("Inactive credential");
    const {tokenHash, isAdmin} = identity;
    const ttlMs = options.ttlMs ?? WEB_SESSION_TTL_MS;
    const grant = await this.gateway.webAuth({ op: "createSession", tokenHash, isAdmin, now: options.now, ttlMs });
    const {sessionId, expiresAt} = (grant ?? {}) as Record<string, unknown>;
    const grantOk = gatewayPolicy.access_grant_ok(
      typeof sessionId === 'string' ? 1 : 0,
      typeof sessionId === 'string' && credentialId.test(sessionId) ? 1 : 0,
      typeof expiresAt === 'number' ? 1 : 0,
      typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) ? 1 : 0,
    ) === 1;
    if (!grantOk) throw new Error("Session issuance failed");
    const maxAgeSec = Math.max(1, Math.floor(ttlMs / 1000));
    const secureFlag = options.secure ? "; Secure" : "";
    const cookie = `${WEB_SESSION_COOKIE}=${sessionId as string}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secureFlag}`;
    return { sessionId: sessionId as string, cookie, expiresAt: expiresAt as number };
  }

  async revokeWebSession(sessionId: string | undefined): Promise<boolean> {
    if (!sessionId || !credentialId.test(sessionId)) return false;
    const now = Date.now();
    for (const [id, until] of this.loggedOut) {
      if (until > now) break;
      this.loggedOut.delete(id);
    }
    if (!this.loggedOut.has(sessionId)) this.loggedOut.set(sessionId, now + WEB_SESSION_TTL_MS);
    return await this.gateway.webAuth({op: "revokeSession", sessionId}) === true;
  }

  expiredCookieHeader(secure = false): string {
    return `${WEB_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
  }

  async issueWsTicket(
    identity: AuthenticatedIdentity, options: { now?: number; ttlMs?: number } = {},
  ): Promise<{ ticket: string; expiresAt: number }> {
    if (!this.isIdentityActive(identity, options.now)) throw new Error("Inactive credential");
    const {tokenHash, isAdmin, sessionId} = identity;
    const grant = await this.gateway.webAuth({ op: "issueTicket", tokenHash, isAdmin, sessionId,
      now: options.now, ttlMs: options.ttlMs ?? WS_TICKET_TTL_MS });
    const {ticket, expiresAt} = (grant ?? {}) as Record<string, unknown>;
    const grantOk = gatewayPolicy.access_grant_ok(
      typeof ticket === 'string' ? 1 : 0,
      typeof ticket === 'string' && credentialId.test(ticket) ? 1 : 0,
      typeof expiresAt === 'number' ? 1 : 0,
      typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) ? 1 : 0,
    ) === 1;
    if (!grantOk) throw new Error("Ticket issuance failed");
    return { ticket: ticket as string, expiresAt: expiresAt as number };
  }

  async consumeWsTicket(ticket: string | null | undefined, now?: number): Promise<AuthenticatedIdentity | null> {
    if (!ticket || !credentialId.test(ticket)) return null;
    return this.authorize('ws',{}, {},null,ticket,now);
  }

  async authenticateDesktop(token:string):Promise<AuthenticatedIdentity|null>{
    return token?this.authorize('desktop',{authorization:'Bearer '+token},{}):null;
  }

  async authenticateWsUpgrade(
    request: Pick<IncomingMessage, "headers" | "url">,
    now?: number,
  ): Promise<AuthenticatedIdentity | null> {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    return this.authorize('ws',request.headers,{},url.searchParams.get("token"),url.searchParams.get("ticket"),now);
  }

}
