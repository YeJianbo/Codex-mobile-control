import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticatedIdentity } from './auth.js';
import {gatewayPolicy} from '../services/gatewayPolicy.js';

export type GatewayRequest = FastifyRequest & {
  gatewayIdentity?: AuthenticatedIdentity;
};

export function getGatewayIdentity(request: FastifyRequest): AuthenticatedIdentity | undefined {
  return (request as GatewayRequest).gatewayIdentity;
}

export function readFlightIdentity(request:FastifyRequest){
  const id=getGatewayIdentity(request);
  return id?[id.tokenHash,id.deviceId,id.sessionId,id.authSource,id.isAdmin,id.access?.proxy]:undefined;
}

export function isLoopbackIp(ip: string | undefined): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export type RequireAdminOptions = {
  localOnly?: boolean;
  disallowPublicProxy?: boolean;
  message?: string;
  localMessage?: string;
};

// Ordinary controls a signed paired device may use without becoming an admin.
// Keep these exact method+route pairs: local-only routes, credentials, device
// management, raw config and approval settings stay admin/local guarded.
const PAIRED_DEVICE_DAILY_ROUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  GET: new Set([
    '/api/mobile-management/maintenance/report',
  ]),
  POST: new Set([
    '/api/mobile-management/sessions/delete-preview',
    '/api/mobile-management/sessions/change',
    '/api/mobile-management/assistant/tasks',
    '/api/mobile-management/assistant/tasks/:id/continue',
    '/api/mobile-management/assistant/tasks/:id/stop',
    '/api/mobile-management/assistant/tasks/:id/approve',
    '/api/mobile-management/statistics/index',
    '/api/mobile-management/statistics/request-retention',
    '/api/mobile-management/statistics/subagent-retention',
    '/api/mobile-management/statistics/quota/auto',
    '/api/mobile-management/statistics/quota/refresh',
    '/api/mobile-management/statistics/quotas/refresh',
    '/api/mobile-management/statistics/quota/warmup',
    '/api/mobile-management/maintenance/diagnose',
    '/api/automations',
    '/api/automations/:id/run',
  ]),
  PATCH: new Set(['/api/automations/:id']),
  DELETE: new Set(['/api/automations/:id']),
  PUT: new Set(['/api/settings/capacity-retry']),
};

export function isSignedPairedDevice(identity: AuthenticatedIdentity | undefined): boolean {
  return Boolean(identity && !identity.isAdmin && identity.deviceId && identity.certificate);
}

export function isPairedDeviceDailyRoute(request: FastifyRequest): boolean {
  const routes=PAIRED_DEVICE_DAILY_ROUTES[request.method.toUpperCase()];
  const route=(request as FastifyRequest & {routeOptions?:{url?:string}}).routeOptions?.url;
  return Boolean(routes && route && routes.has(route) && isSignedPairedDevice(getGatewayIdentity(request)));
}

export async function requireAdminOrPairedDevice(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RequireAdminOptions = {},
): Promise<AuthenticatedIdentity | null> {
  if (!options.localOnly && isPairedDeviceDailyRoute(request)) return getGatewayIdentity(request)!;
  return requireAdmin(request, reply, options);
}

/**
 * 统一的管理员角色检查：仅持有管理员主令牌（isAdmin）的会话允许执行
 * 会扩大访问权限或影响其他设备的配置写操作。
 */
export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RequireAdminOptions = {},
): Promise<AuthenticatedIdentity | null> {
  const identity = getGatewayIdentity(request);
  const access=identity?.access;
  // Host facts only; the 401/403 precedence is decided in Rust. Reply
  // statuses and messages stay here, unchanged. disallowPublicProxy code:
  // 0 = explicitly false, 1 = true, 2 = unset (defaults to disallow).
  const decision=gatewayPolicy.access_require_admin(
    identity?1:0,
    options.localOnly?1:0,
    options.disallowPublicProxy===false?0:options.disallowPublicProxy===true?1:2,
    access?1:0,
    access?.local?1:0,
    access?.proxy?1:0,
    access?.admin?1:0,
    access?.localAdmin?1:0,
    access?.allowProxyAdmin?1:0,
  );
  if (decision===1) {
    await reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  if (decision===2) {
    await reply.code(403).send({ error: options.localMessage ?? '请在本机控制台执行此操作' });
    return null;
  }
  if (decision===3) {
    await reply.code(403).send({ error: options.localMessage ?? '请在本机或内网管理员会话中执行此操作' });
    return null;
  }
  if (decision!==0) {
    await reply.code(403).send({ error: options.message ?? '需要管理员权限' });
    return null;
  }
  return identity!;
}

const OS_ERRNO_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOTDIR',
  'EISDIR',
  'EEXIST',
  'EBUSY',
  'EROFS',
  'EINVAL',
  'EMFILE',
  'ENOSPC',
]);

/** 对底层文件系统或解析异常脱敏，避免把宿主机路径或内部细节直接透传给客户端。 */
export function isSanitizableSystemError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; path?: unknown };
  if (typeof err.code === 'string' && OS_ERRNO_CODES.has(err.code)) return true;
  if (typeof err.path === 'string' && err.path.length > 0) return true;
  return error instanceof SyntaxError;
}
